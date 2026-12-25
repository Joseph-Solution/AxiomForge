import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { RELATION_LINK_NODE, blockNode, chipNode, docOf, extractChips, extractPlainText, getDisplayName, textDoc, textNode } from '../src/core/tiptap';
import type { Entity, EntitySummary } from '../src/core/types';
import { createEditorExtensions } from '../src/editor/extensions';
import * as linkModel from '../src/editor/linkModel';
import { blockNote, cleanLinkQuery, describeChip, parseBlockQuery, scoreName, splitAlias } from '../src/editor/linkModel';
import { bodyWithChips } from './helpers';

/** An entity that is its own summary, as listSummaries would give it. */
type Listed = Entity & EntitySummary;

const entity = (id: string, title: string, extra: Partial<Entity> = {}): Listed => {
  const full: Entity = { id, kind: 'note', title, content: '', props: {}, createdAt: 0, updatedAt: 0, ...extra };
  return { ...full, name: getDisplayName(full), titled: !!full.title?.trim(), pinnedAt: null, folderId: null };
};

/** The body the app loads for a `Note#text` query: the live one for the current note, else the stored one. */
const blockBody = (query: string, list: readonly Listed[], currentId: string | null, live?: string) => {
  const note = blockNote(query, list, currentId);
  return note && note.id === currentId && live !== undefined ? live : list.find((e) => e.id === note?.id)?.content;
};
const buildLinkItems = (query: string, list: readonly Listed[], currentId: string | null, limit = 8, live?: string) =>
  linkModel.buildLinkItems(query, list, currentId, limit, blockBody(query, list, currentId, live));
const completeLink = (query: string, list: readonly Listed[], currentId: string | null, live?: string) =>
  linkModel.completeLink(query, list, currentId, blockBody(query, list, currentId, live));

const names = (items: ReturnType<typeof buildLinkItems>) =>
  items.map((i) => (i.kind === 'create' ? `+${i.title}` : i.name));

describe('link search ranking', () => {
  test('exact > prefix > word prefix > substring > subsequence', () => {
    expect(scoreName('Graph theory', 'graph theory')).toBe(100);
    expect(scoreName('Graph theory', 'gra')).toBe(80);
    expect(scoreName('Hyper graph', 'gra')).toBe(60);
    expect(scoreName('Paragraph', 'gra')).toBe(40);
    expect(scoreName('Graph theory', 'gtr')).toBe(20);
    expect(scoreName('Graph theory', 'xyz')).toBe(0);
    expect(scoreName('anything', '')).toBe(1);
  });

  test('builds ranked items; self-link last; untitled relations are hidden', () => {
    const list = [
      entity('1', 'Paragraph ideas'),
      entity('2', 'Graph theory'),
      entity('self', 'Graph notes'),
      entity('3', 'Hyper graph'),
      entity('r1', '', { kind: 'relation' }),
      entity('r2', 'Graph claim', { kind: 'relation' }),
    ];
    expect(names(buildLinkItems('gra', list, 'self'))).toEqual([
      'Graph theory',
      'Graph claim',
      'Hyper graph',
      'Paragraph ideas',
      'Graph notes', // the current note: allowed (self-link) but last
      '+gra',
    ]);
  });

  test('"Create" appears only when no entity has exactly that name; a typed "]]" is ignored', () => {
    const list = [entity('1', 'Graph theory')];
    expect(names(buildLinkItems('graph THEORY]]', list, null))).toEqual(['Graph theory']);
    expect(names(buildLinkItems('New idea', list, null))).toEqual(['+New idea']);
    expect(cleanLinkQuery('  Foo ]]')).toBe('Foo');
  });

  test('an empty query lists recent notes (input order) without a Create item, up to the limit', () => {
    const list = Array.from({ length: 12 }, (_, i) => entity(String(i), `Note ${i}`));
    const items = buildLinkItems('', list, null);
    expect(items).toHaveLength(8);
    expect(names(items).slice(0, 2)).toEqual(['Note 0', 'Note 1']);
  });
});

describe('chip status', () => {
  const target = entity('t', 'Target');
  const relation = entity('r', '', { kind: 'relation' });

  test('ok, broken, and the just-inserted case', () => {
    expect(describeChip(target, relation)).toEqual({ status: 'ok', label: 'Target' });
    expect(describeChip(target, null).status).toBe('ok'); // relation not written yet
    expect(describeChip(null, relation)).toMatchObject({ status: 'broken', label: 'Missing note' });
    expect(describeChip({ ...target, deletedAt: 1 }, relation)).toMatchObject({ status: 'broken', label: 'Target' });
    expect(describeChip(target, { ...relation, deletedAt: 1 })).toMatchObject({ status: 'broken', reason: 'This link was removed' });
  });
});

describe('chip node schema', () => {
  test('relationLink is an inline atom whose JSON the store can read', () => {
    const schema = getSchema(createEditorExtensions());
    const type = schema.nodes[RELATION_LINK_NODE];
    expect(type.isInline).toBe(true);
    expect(type.isAtom).toBe(true);
    const doc = schema.nodeFromJSON(JSON.parse(bodyWithChips(['R1', 'T1'])));
    expect(extractChips(JSON.stringify(doc.toJSON()))).toEqual([{ relationId: 'R1', targetId: 'T1', targetBlockId: null }]);
    expect(doc.textContent).toBe('see ');
    expect(textDoc('x')).toContain('paragraph');
  });
});

describe('block links in the [[ menu (T1.3)', () => {
  const body = docOf(
    blockNode('heading', 'H', ['Method'], { level: 2 }),
    blockNode('paragraph', 'P1', ['We measured the graph twice']),
    blockNode('paragraph', 'P2', ['Results were stable']),
  );
  const alpha = entity('a', 'Alpha study', { content: body, updatedAt: 2 });
  const alpine = entity('al', 'Alpine', { content: docOf(blockNode('paragraph', 'X', ['alpine block'])), updatedAt: 1 });
  const cSharp = entity('c', 'C# notes', { content: docOf(blockNode('paragraph', 'C1', ['about C sharp'])) });
  const self = entity('self', 'Here', { content: docOf(blockNode('paragraph', 'S1', ['stored line'])) });
  const list = [alpha, alpine, cSharp, self];
  const blockIds = (items: ReturnType<typeof buildLinkItems>) => items.map((i) => (i.kind === 'block' ? i.block.blockId : i.kind === 'entity' ? `note:${i.name}` : `+${i.title}`));

  test('Note#text lists the note’s blocks, filtered by every typed term, in document order; no Create item', () => {
    expect(blockIds(buildLinkItems('Alpha study#', list, 'self'))).toEqual(['H', 'P1', 'P2']);
    expect(blockIds(buildLinkItems('Alpha study#graph', list, 'self'))).toEqual(['P1']);
    expect(blockIds(buildLinkItems('alpha STUDY# twice  measured', list, 'self'))).toEqual(['P1']);
    expect(blockIds(buildLinkItems('Alpha study#nothing like it', list, 'self'))).toEqual([]);
    const [item] = buildLinkItems('Alpha study#results', list, 'self');
    expect(item).toMatchObject({ kind: 'block', noteName: 'Alpha study', name: 'Results were stable', isSelf: false });
  });

  test('the note part matches like a name: exact, then prefix, then word prefix; newest on a tie', () => {
    expect(parseBlockQuery('alp#x', list, null)?.entity.id).toBe('a'); // both start with "alp": newest first
    expect(parseBlockQuery('Alpine#', list, null)?.entity.id).toBe('al'); // exact beats prefix
    expect(parseBlockQuery('study#', list, null)?.entity.id).toBe('a'); // word prefix
    expect(parseBlockQuery('tud#', list, null)).toBeNull(); // a substring is too loose to pick a note
    expect(parseBlockQuery('Alpha study', list, null)).toBeNull(); // no #: a plain note search
  });

  test('#text alone lists the current note’s blocks, from the live document when given', () => {
    expect(blockIds(buildLinkItems('#', list, 'self'))).toEqual(['S1']);
    const live = docOf(blockNode('paragraph', 'S1', ['stored line']), blockNode('paragraph', 'S2', ['typed just now']));
    const items = buildLinkItems('#just', list, 'self', 8, live);
    expect(blockIds(items)).toEqual(['S2']);
    expect(items[0]).toMatchObject({ kind: 'block', isSelf: true });
    expect(buildLinkItems('#', list, null).some((i) => i.kind === 'block')).toBe(false); // no current note
  });

  test('a "#" in a note’s name: the whole name still finds the note, listed first', () => {
    expect(blockIds(buildLinkItems('C# notes', list, null))[0]).toBe('note:C# notes');
    expect(blockIds(buildLinkItems('C# notes#sharp', list, null))).toEqual(['C1']);
  });

  test('a block link chip reads "Note › block", and is broken once the block is gone', () => {
    const relation = entity('r', '', { kind: 'relation' });
    expect(describeChip(alpha, relation, 'P2')).toEqual({ status: 'ok', label: 'Alpha study › Results were stable' });
    expect(describeChip(alpha, relation, 'GONE')).toEqual({
      status: 'broken',
      label: 'Alpha study › missing block',
      reason: 'The linked block is no longer in “Alpha study”',
    });
    // A block found in the live document (a link into the note being edited) counts.
    expect(describeChip(alpha, relation, 'NEW', { blockId: 'NEW', type: 'paragraph', text: 'just typed' })).toMatchObject({
      status: 'ok',
      label: 'Alpha study › just typed',
    });
    // A deleted note or link still wins: its reason says why.
    expect(describeChip({ ...alpha, deletedAt: 1 }, relation, 'P2').reason).toBe('The linked note was deleted');
  });

  test('the chip node keeps its block in HTML (copy/paste) and in JSON', () => {
    const schema = getSchema(createEditorExtensions());
    const type = schema.nodes[RELATION_LINK_NODE];
    const chip = type.create({ relationId: 'R', targetId: 'T', targetBlockId: 'BLK' });
    const [, attrs] = type.spec.toDOM!(chip) as [string, Record<string, string>];
    expect(attrs).toMatchObject({ 'data-relation-id': 'R', 'data-target-id': 'T', 'data-target-block-id': 'BLK' });
    const plain = type.spec.toDOM!(type.create({ relationId: 'R', targetId: 'T' })) as [string, Record<string, string>];
    expect(plain[1]).not.toHaveProperty('data-target-block-id');
    const html: Record<string, string> = { 'data-relation-id': 'R', 'data-target-id': 'T', 'data-target-block-id': 'BLK' };
    const element = { getAttribute: (name: string) => html[name] ?? null } as unknown as HTMLElement;
    const rule = type.spec.parseDOM![0]!;
    const parsed = typeof rule.getAttrs === 'function' ? rule.getAttrs(element) : {};
    expect(parsed).toMatchObject({ targetBlockId: 'BLK' });
    expect(extractChips(JSON.stringify(schema.node('doc', null, [schema.node('paragraph', null, [chip])]).toJSON()))[0]?.targetBlockId).toBe('BLK');
  });
});

describe('aliases: [[Note|label]] (T1.4)', () => {
  const beta = entity('b', 'Beta');
  const piped = entity('p', 'A|B notes');
  const list = [beta, piped];
  const view = (items: ReturnType<typeof buildLinkItems>) =>
    items.map((i) => `${i.kind === 'create' ? `+${i.title}` : i.kind === 'block' ? i.block.blockId : i.name}${i.alias ? `|${i.alias}` : ''}`);

  test('a "|" splits the target from the label; a note named with a "|" keeps it', () => {
    expect(splitAlias('Beta|the B', list)).toEqual({ target: 'Beta', alias: 'the B' });
    expect(splitAlias('Beta| ', list)).toEqual({ target: 'Beta', alias: '' });
    expect(splitAlias('Beta', list)).toEqual({ target: 'Beta', alias: null });
    expect(splitAlias('a|b notes', list)).toEqual({ target: 'a|b notes', alias: null }); // exact name
    expect(splitAlias('x|y|z', list)).toEqual({ target: 'x', alias: 'y|z' }); // only the first "|" splits
  });

  test('the items for the target carry the label; an empty label is no label', () => {
    expect(view(buildLinkItems('Beta|the B', list, null))).toEqual(['Beta|the B']);
    expect(view(buildLinkItems('New|shown', list, null))).toEqual(['+New|shown']);
    expect(view(buildLinkItems('Beta|', list, null))).toEqual(['Beta']);
    expect(view(buildLinkItems('|label', list, null))).toEqual([]); // no target yet
  });

  test('a note whose name starts with the whole query (a "|" in its name) is listed first, unlabelled', () => {
    expect(view(buildLinkItems('A|B', list, null))).toEqual(['A|B notes', 'Beta|B', '+A|B']);
  });

  test('block links take a label too', () => {
    const alpha = entity('a', 'Alpha', { content: docOf(blockNode('paragraph', 'P1', ['the method'])) });
    expect(view(buildLinkItems('Alpha#method|see method', [alpha], null))).toEqual(['P1|see method']);
  });

  test('the chip shows the label, keeps its status, and names its target', () => {
    const relation = entity('r', '', { kind: 'relation' });
    expect(describeChip(beta, relation, null, undefined, 'the B')).toEqual({ status: 'ok', label: 'the B', target: 'Beta' });
    expect(describeChip({ ...beta, deletedAt: 1 }, relation, null, undefined, 'the B')).toMatchObject({ status: 'broken', label: 'the B', target: 'Beta' });
    expect(describeChip(null, relation, null, undefined, 'the B')).toMatchObject({ status: 'broken', label: 'the B', target: 'Missing note' });
  });

  test('a note’s text reads an aliased chip as its label; without a name resolver the chip contributes no text', () => {
    const body = textDoc([textNode('see '), chipNode('R', 'b', undefined, 'the B'), textNode(' and '), chipNode('R2', 'b')]);
    expect(extractPlainText(body, () => 'Beta')).toBe('see the B and Beta');
    expect(extractPlainText(body)).toBe('see  and');
  });

  test('the chip node keeps its label in HTML (copy/paste) and in JSON; none when it has none', () => {
    const schema = getSchema(createEditorExtensions());
    const type = schema.nodes[RELATION_LINK_NODE];
    const chip = type.create({ relationId: 'R', targetId: 'T', alias: 'shown' });
    expect((type.spec.toDOM!(chip) as [string, Record<string, string>])[1]).toMatchObject({ 'data-alias': 'shown' });
    expect((type.spec.toDOM!(type.create({ relationId: 'R', targetId: 'T' })) as [string, Record<string, string>])[1]).not.toHaveProperty('data-alias');
    const html: Record<string, string> = { 'data-relation-id': 'R', 'data-target-id': 'T', 'data-alias': 'shown' };
    const element = { getAttribute: (name: string) => html[name] ?? null } as unknown as HTMLElement;
    const rule = type.spec.parseDOM![0]!;
    expect(typeof rule.getAttrs === 'function' ? rule.getAttrs(element) : {}).toMatchObject({ alias: 'shown' });
    const json = JSON.stringify(schema.node('doc', null, [schema.node('paragraph', null, [chip])]).toJSON());
    expect(extractPlainText(json, () => 'Target')).toBe('shown');
  });
});

describe('typing ]] completes the link (T1.4)', () => {
  const body = docOf(
    blockNode('paragraph', 'P1', ['We measured the graph twice']),
    blockNode('paragraph', 'P2', ['Results were stable']),
    blockNode('paragraph', 'P3', ['graph results']),
  );
  const alpha = entity('a', 'Alpha', { content: body });
  const what = (item: ReturnType<typeof completeLink>) =>
    !item ? null : item.kind === 'create' ? `+${item.title}` : item.kind === 'block' ? `block:${item.block.blockId}` : `${item.entity.id}`;

  test('the note named exactly (any case), or a new note when none is', () => {
    const list = [entity('b2', 'Beta'), entity('b1', 'Beta'), entity('bt', 'Beta test'), alpha];
    expect(what(completeLink('beta', list, null))).toBe('b2'); // the newest of two
    expect(what(completeLink('Bet', list, null))).toBe('+Bet'); // a prefix is not a name
    expect(what(completeLink('  Gamma  ]]', list, null))).toBe('+Gamma');
  });

  test('another note before the current one; the current one when it is the only match', () => {
    expect(what(completeLink('Here', [entity('self', 'Here'), entity('other', 'Here')], 'self'))).toBe('other');
    expect(what(completeLink('Here', [entity('self', 'Here')], 'self'))).toBe('self');
  });

  test('an untitled relation is never linked by its text: a new note is made', () => {
    const relation = entity('r', '', { kind: 'relation', plainText: 'Claim' });
    expect(relation.name).toBe('Claim');
    expect(what(completeLink('Claim', [relation], null))).toBe('+Claim');
  });

  test('nothing for an empty query or a label alone', () => {
    expect(completeLink('', [alpha], null)).toBeNull();
    expect(completeLink('   ', [alpha], null)).toBeNull();
    expect(completeLink('|label', [alpha], null)).toBeNull();
  });

  test('a block: the one whose text is exactly typed, or the only match; otherwise the menu decides', () => {
    expect(what(completeLink('Alpha#graph results', [alpha], null))).toBe('block:P3'); // exact beats two matches
    expect(what(completeLink('Alpha#stable', [alpha], null))).toBe('block:P2'); // the only match
    expect(completeLink('Alpha#graph', [alpha], null)).toBeNull(); // two match: pick in the menu
    expect(completeLink('Alpha#nothing', [alpha], null)).toBeNull();
    expect(completeLink('Alpha#', [alpha], null)).toBeNull(); // no text: never "the only block"
  });

  test('two blocks with exactly the typed text are ambiguous: the menu stays open for a pick', () => {
    const twice = entity('n', 'Note', {
      content: docOf(blockNode('paragraph', 'T1', ['TODO']), blockNode('paragraph', 'T2', ['TODO']), blockNode('paragraph', 'X', ['TODO later'])),
    });
    expect(completeLink('Note#TODO', [twice], null)).toBeNull();
    expect(completeLink('Note#todo|label', [twice], null)).toBeNull();
    // The menu still lists both, so either can be picked.
    expect(buildLinkItems('Note#TODO', [twice], null).map(what)).toEqual(['block:T1', 'block:T2', 'block:X']);
    expect(what(completeLink('Note#TODO later', [twice], null))).toBe('block:X');
  });

  test('a block of the current note is read from the live document', () => {
    const self = entity('self', 'Here', { content: docOf(blockNode('paragraph', 'OLD', ['stored'])) });
    const live = docOf(blockNode('paragraph', 'NEW', ['just typed']));
    expect(what(completeLink('#just typed', [self], 'self', live))).toBe('block:NEW');
  });

  test('the label goes with the completed link', () => {
    const item = completeLink('Beta|the B', [entity('b', 'Beta')], null);
    expect(item).toMatchObject({ kind: 'entity', alias: 'the B' });
    expect(completeLink('New one|x', [], null)).toMatchObject({ kind: 'create', title: 'New one', alias: 'x' });
    expect(completeLink('Alpha#stable|see', [alpha], null)).toMatchObject({ kind: 'block', alias: 'see' });
  });
});
