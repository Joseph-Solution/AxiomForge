// The reader program (src-tauri/reader) against the app: made-up notes written with the app's store, read
// back through the program. See docs/architecture/agent-access.md (How the comparison works).

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getEntity, NOT_FOUND, type EntityAnswer, type GetEntityRequest } from '../src/agent/getEntity';
import { blockNode as block, chipNode, docOf, getDisplayName, type JSONNode } from '../src/core/tiptap';
import { memberName, relationName } from '../src/inspector/connections';
import { bodyToMarkdown, markdownBlockId } from '../src/markdown/body';
import { textToMarkdown } from '../src/markdown/inline';
import { readMarkdown } from '../src/markdown/readMarkdown';
import { contentVersion } from '../src/core/version';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { visibleStore } from '../src/store/visibleStore';
import { openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

function startReader(folder: string) {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const ready = client.connect(new StdioClientTransport({ command: readerProgram, args: [folder] }));
  /** The tool's text, without `lastEdit`, which the app's functions don't give. */
  const ask = async (request: GetEntityRequest) => {
    await ready;
    const result = await client.callTool({ name: 'get_entity', arguments: { ...request } });
    const { text } = (result.content as Array<{ text: string }>)[0];
    if (!text.startsWith('{')) return text;
    const { lastEdit: _, ...answer } = JSON.parse(text);
    return JSON.stringify(answer);
  };
  return { get: async (request: GetEntityRequest) => JSON.parse(await ask(request)) as EntityAnswer, ask, stop: () => client.close() };
}
const dir = tempDatabaseDir();
const path = join(dir, 'axiomforge.sqlite');
const transport = openRustDatabase(path);
const app = new TauriSqliteStore(transport, { staging: null });
let reader: ReturnType<typeof startReader>;
afterAll(() => reader?.stop());

const p = (id: string, ...content: Array<string | JSONNode>) => block('paragraph', id, content);
const chip = (targetId: string, targetBlockId?: string, alias?: string) => chipNode('', targetId, targetBlockId, alias);
async function note(id: string, title: string | undefined, ...blocks: JSONNode[]) {
  await app.createNote({ id, title });
  if (blocks.length) await app.saveContent(id, docOf(...blocks));
}
const roles = (...targets: string[]) => targets.map((targetId, i) => ({ targetId, roleName: `r${i}` }));
const many = Array.from({ length: 60 }, (_, i) => `m${String(i).padStart(2, '0')}`);
// 39,999 UTF-16 units, emoji from an odd place on: a cut at a multiple of 12,000 after it falls inside one.
const huge = '长'.repeat(19_999) + '🙂'.repeat(10_000);
// As a code block, the first cut falls right before these empty lines.
const gapped = `a${'a'.repeat(11_995)}\n\n\n\nb`;
const ids = { named: '', drawn: '', three: '', sixty: '', outer: '', twice: '', secret: '', half: '' };

beforeAll(async () => {
  await app.init();
  writeFileSync(join(dir, 'agent-access.json'), '{"on":true}\n');
  await note('beta', 'Beta', p('b1', 'Second'), p('b2', 'The linked block'));
  await note('gone', 'SECRET-TITLE', p('g1', 'SECRET-BODY'));
  await note('blank', undefined, p('k1', 'SECRET-LINE'));
  await note('purged', 'SECRET-PURGED');
  for (const id of many) await note(id, id.toUpperCase());
  await note('alpha', 'Alpha',
    block('heading', 'h', ['Head ^not-an-id'], { level: 2 }),
    p('p', 'to ', chip('beta'), { type: 'hardBreak' }, 'and ', chip('beta', 'b2'), ' own ^p'),
    block('bulletList', 'ul', [block('listItem', 'li', [p('lip', 'item'), block('orderedList', 'ol', [block('listItem', 'oli', [p('olp', 'nested')])])])]),
    block('taskList', 'tl', [block('taskItem', 'ti', [p('tip', 'done')], { checked: true })]),
    block('blockquote', 'q', [p('qp', 'quoted')]),
    block('codeBlock', 'code', ['x = 1'], { language: 'py' }),
    block('horizontalRule', 'hr'),
  );
  await note('u', undefined, p('u1', 'see ', chip('gone'), ' today'));
  await note('c3', undefined, p('c31', 'three ', chip('gone')));
  await note('c2', undefined, p('c21', 'two ', chip('c3')));
  await note('c1', undefined, p('c11', 'one ', chip('c2')));
  await note('d1', undefined, p('d11', 'ping'));
  await note('d2', undefined, p('d21', 'pong ', chip('d1')));
  await app.saveContent('d1', docOf(p('d11', 'ping ', chip('d2'))));
  await note('aliased', undefined, p('a1', chip('beta', undefined, 'the second one'), ' ', chip('gone', 'g1', 'SECRET-ALIAS'), ' ', chip('blank'), ' ', chip('purged')));
  await note('cjk', undefined, p('z1', '知识图谱 🧠 笔记'), p('z2', '第二行'));
  await note('long', 'Long', p('small', 'first'), p('huge', huge), p('after', 'last'));
  await note('gaps', 'Gaps', block('codeBlock', 'gc', [gapped]));
  await note('todo', 'Todo', block('taskList', 'etl', [block('taskItem', 'et', [p('etp')], { checked: false })]));
  const marked = (text: string, type: string, attrs?: object): JSONNode => ({ type: 'text', text, marks: [{ type, attrs }] });
  await note('rich', undefined, p('r1', marked('粗', 'bold'), ' ', marked('code', 'code'), ' ', marked('site', 'link', { href: 'https://example.com' }), ' 中文'));
  // A label whose key is written with an escape, as a hand-edited backup may hold it.
  await note('escaped', undefined);
  const escaped = docOf(p('e1', chip('gone', undefined, 'SECRET-ESCAPED'))).replace('"alias"', '"\\u0061lias"');
  await app.upsertEntity({ ...(await app.getEntity('escaped'))!, content: escaped });
  // Untitled notes named after each other, down to one that goes to the Trash.
  await note('veiled', 'SECRET-VEILED');
  await note('veil2', undefined, p('v21', 'two ', chip('veiled')));
  await note('veil1', undefined, p('v11', 'one ', chip('veil2')));
  await note('from', 'From', p('stay', 'stays'), p('moved', 'moves ', chip('beta')));
  await note('to', 'To', p('dup', 'once'), p('dup', 'twice'));
  const from = (await app.getEntity('from'))!.content;
  await app.moveBlocks({ fromId: 'from', toId: 'to', blocks: [JSON.parse(from).content[1]], fromContent: docOf(p('stay', 'stays')), baseVersions: [contentVersion(from)] });

  ids.named = (await app.createBinaryLink('alpha', 'cjk', { label: 'Named link' })).id;
  ids.drawn = (await app.createDrawnLink({ viewId: (await app.listViews())[0].id, sourceId: 'beta', targetId: 'cjk' })).relation.id;
  const slots = [{ targetId: 'beta', targetBlockId: 'b2', roleName: 'claim' }, { targetId: 'gone', targetBlockId: 'g1', roleName: 'source' }, { targetId: 'blank', roleName: 'note' }];
  ids.three = (await app.createRelation({ title: 'Three', roles: slots })).id;
  ids.sixty = (await app.createRelation({ title: 'Sixty', roles: roles(...many) })).id;
  ids.outer = (await app.createRelation({ roles: roles(ids.three, 'alpha') })).id;
  ids.twice = (await app.createRelation({ title: 'Twice', roles: roles('cjk', 'cjk') })).id;
  ids.secret = (await app.createRelation({ title: 'SECRET-RELATION', roles: roles('beta', 'alpha') })).id;
  ids.half = (await app.createRelation({ roles: [{ targetId: 'beta', roleName: 'source' }, { targetId: 'gone', targetBlockId: 'g1', roleName: 'target' }] })).id;
  await app.createRelation({ title: 'Holds a secret', roles: roles(ids.secret, 'u') });
  for (let i = 0; i < 55; i++) await app.createRelation({ title: `Hub ${i}`, roles: roles('m00', 'm01') });
  reader = startReader(dir);
});

const everyId = async () => (await app.listEntities({ includeDeleted: true })).map((entity) => entity.id);

/** Every page of one answer: the pieces of text, and all members and relations. */
async function readAll(id: string) {
  const first = await reader.get({ id });
  const whole = { ...first, pieces: [first.text!], members: first.members, relations: first.relations! };
  for (let next = first.next; next; ) {
    const page = await reader.get(next);
    whole.pieces.push(page.text!);
    next = page.next;
  }
  for (let more = first.moreMembers; more; ) {
    const page = await reader.get(more.next);
    whole.members!.push(...page.members!);
    more = page.moreMembers;
  }
  for (let more = first.moreRelations; more; ) {
    const page = await reader.get(more.next);
    whole.relations.push(...page.relations!);
    more = page.moreRelations;
  }
  return whole;
}

/** The answer the app's own functions give, on the app's own store: true only while nothing is in the Trash. */
async function expectAsTheApp(id: string) {
  const entity = (await app.getEntity(id))!;
  const got = await readAll(id);
  const own = entity.kind === 'relation' ? (await app.getRelations([id]))[0].roles : undefined;
  expect([got.kind, got.name, got.changed]).toEqual([entity.kind, own ? relationName(entity, own) : getDisplayName(entity), entity.updatedAt]);
  const member = (role: NonNullable<typeof own>[number]) => ({ role: role.roleName, id: role.targetId, name: memberName(role), ...(role.targetBlockId ? { block: role.targetBlockId } : {}) });
  expect(got.members).toEqual(own?.map(member));
  const relations = await app.getEntityRelations(id);
  expect(got.relations.map(({ id, name, members }) => [id, name, members])).toEqual(
    relations.map(({ relation, roles }) => [relation.id, relationName(relation, roles), roles.slice(0, 20).map(member)]),
  );
  const targets = new Map(await Promise.all((await everyId()).map(async (other) => [other, (await app.getEntity(other))!] as const)));
  const markdown = bodyToMarkdown(entity.content, {
    isLinked: () => true,
    chip: ({ attrs }) => {
      const { targetId, targetBlockId, alias } = attrs as { targetId: string; targetBlockId?: string; alias?: string };
      const anchor = targetBlockId ? `#^${markdownBlockId(targetBlockId)}` : '';
      return `[[${targetId}${anchor}|${textToMarkdown(alias ?? memberName({ target: targets.get(targetId)!, targetBlockId }))}]]`;
    },
  });
  let at = 0;
  let afterBlock = false;
  for (const piece of got.pieces) {
    expect(piece.length).toBeLessThanOrEqual(12_000);
    expect(piece).not.toMatch(/[\uD800-\uDBFF]$/); // no character cut in two
    const found = markdown.indexOf(piece, at);
    expect(found).toBeGreaterThanOrEqual(at);
    // Between two pages only the line breaks after a block are left out.
    expect(markdown.slice(at, found)).toMatch(afterBlock ? /^\n+$/ : /^$/);
    at = found + piece.length;
    afterBlock = /(^|\s)\^[\w-]+$/.test(piece);
  }
  expect(at).toBe(markdown.length);
}

/** The program's QuickJS must answer what the same code answers in Bun. */
async function expectSameInBothEngines() {
  const here = visibleStore(transport);
  for (const id of await everyId()) {
    const asked: GetEntityRequest[] = [{ id }];
    for (let request = asked.shift(); request; request = asked.shift()) {
      const answer = (await getEntity(here, request)) as EntityAnswer;
      expect(await reader.get(request)).toEqual(answer);
      for (const next of [answer.next, answer.moreMembers?.next, answer.moreRelations?.next]) if (next) asked.push(next);
    }
  }
}

describe('the reader program', () => {
  test('answers every note and relation as the app does', async () => {
    for (const id of await everyId()) await expectAsTheApp(id);
    await expectSameInBothEngines();
  });

  test('after deleting: the answers written down beforehand, and nothing of what is in the Trash', async () => {
    // An old database whose index of links was never filled: the app renames nothing through it.
    runSql(path, 'DELETE FROM entity_link_targets');
    await app.deleteEntities(['gone', 'blank', 'purged', 'veiled', ids.secret]);
    expect((await app.getEntity('veil1'))!.plainText).toContain('SECRET');
    expect((await visibleStore(transport).getRelations([ids.secret]))[0].roles).toEqual([]);
    await app.purgeEntities(['purged']);
    await expectSameInBothEngines();
    const everything: string[] = [];
    for (const id of await everyId()) everything.push(JSON.stringify(await readAll(id)));
    for (const secret of ['SECRET', '"gone"', '[[gone', '"blank"', '[[blank', ids.secret, '#^g1']) expect(everything.join()).not.toContain(secret);

    const text = async (id: string) => {
      const { name, text } = await reader.get({ id });
      return [name, text];
    };
    expect(await text('veil1')).toEqual(['one two in the Trash', 'one [[veil2|two in the Trash]] ^v11']);
    expect(await text('rich')).toEqual(['粗 code site 中文', '**粗** `code` [site](https://example.com) 中文 ^r1']);
    const link = [
      { role: 'source', id: 'alpha', name: 'Alpha' },
      { role: 'target', id: 'cjk', name: '知识图谱 🧠 笔记' },
    ];
    expect(await reader.get({ id: ids.named })).toMatchObject({ kind: 'relation', name: 'Named link', members: link });
    const drawn = [{ role: 'source', id: 'beta', name: 'Beta' }, link[1]];
    expect(await reader.get({ id: ids.drawn })).toMatchObject({ kind: 'relation', name: 'Beta → 知识图谱 🧠 笔记', members: drawn });
    for (const id of ['gone', 'blank', 'purged', ids.secret, 'never']) expect(await reader.ask({ id })).toBe(JSON.stringify(NOT_FOUND));
    expect(await text('alpha')).toEqual([
      'Alpha',
      '## Head \\^not-an-id ^h\n\nto [[beta|Beta]]  \nand [[beta#^b2|Beta › The linked block]] own \\^p ^p\n\n- item ^li\n  1. nested ^oli\n\n  ^ol\n\n^ul\n\n' +
        '- [x] done ^ti\n\n^tl\n\n> quoted ^qp\n\n^q\n\n```py\nx = 1\n```\n\n^code\n\n***\n\n^hr',
    ]);
    expect(await text('u')).toEqual(['see in the Trash today', 'see [[in the Trash]] today ^u1']);
    expect(await text('c1')).toEqual(['one two three in the Trash', 'one [[c2|two three in the Trash]] ^c11']);
    expect(await text('d1')).toEqual(['ping pong', 'ping [[d2|pong ping]] ^d11']);
    expect(await text('aliased')).toEqual(['the second one in the Trash in the Trash', '[[beta|the second one]] [[in the Trash]] [[in the Trash]] [[missing]] ^a1']);
    expect(await text('cjk')).toEqual(['知识图谱 🧠 笔记', '知识图谱 🧠 笔记 ^z1\n\n第二行 ^z2']);
    expect((await text('to'))[1]).toBe('once ^dup\n\ntwice ^dup\n\nmoves [[beta|Beta]] ^moved');
    const hidden = { name: 'in the Trash' };
    expect((await reader.get({ id: ids.three })).members).toEqual([
      { role: 'claim', id: 'beta', name: 'Beta › The linked block', block: 'b2' },
      { role: 'source', ...hidden },
      { role: 'note', ...hidden },
    ]);
    expect((await reader.get({ id: ids.half })).name).toBe('Beta → in the Trash');
    const sixty = await reader.get({ id: ids.sixty });
    expect([sixty.members!.length, sixty.members![19], sixty.moreMembers]).toEqual([
      20,
      { role: 'r19', id: 'm19', name: 'M19' },
      { count: 40, next: { id: ids.sixty, changed: sixty.changed, membersFrom: 20 } },
    ]);
    expect((await reader.get({ id: ids.three })).relations).toEqual([
      { id: ids.outer, name: 'Untitled Relation', members: [{ role: 'r0', id: ids.three, name: 'Three' }, { role: 'r1', id: 'alpha', name: 'Alpha' }] },
    ]);
    expect((await reader.get({ id: 'cjk' })).relations![0]).toEqual({
      id: ids.twice,
      name: 'Twice',
      members: [{ role: 'r0', id: 'cjk', name: '知识图谱 🧠 笔记' }, { role: 'r1', id: 'cjk', name: '知识图谱 🧠 笔记' }],
    });
  });

  test('cuts a long text, continues it, starts at a block, and starts again when the note changed', async () => {
    const first = await reader.get({ id: 'long' });
    const changed = first.changed;
    expect([first.text, first.next]).toEqual(['first ^small', { id: 'long', changed, block: 'huge', offset: 0 }]);
    const second = await reader.get(first.next!);
    expect([second.text, second.next, second.relations]).toEqual([huge.slice(0, 12_000), { id: 'long', changed, block: 'huge', offset: 12_000 }, undefined]);
    expect((await reader.get({ id: 'long', block: 'after' })).text).toBe('last ^after');
    expect((await reader.get({ id: 'alpha', block: 'ul' })).text).toStartWith('- item ^li\n');
    expect(await reader.get({ id: 'long', block: 'nowhere' })).toMatchObject({ noBlock: true, text: 'first ^small' });
    // The first paragraph of an item or a task is the item.
    expect((await reader.get({ id: 'alpha', block: 'lip' })).text).toStartWith('- item ^li\n');
    expect((await reader.get({ id: 'alpha', block: 'tip' })).text).toStartWith('- [x] done ^ti\n');
    expect((await reader.get({ id: 'todo', block: 'et' })).text).toStartWith('- [ ] \u00a0 ^et');
    const exported = bodyToMarkdown((await app.getEntity('todo'))!.content, { chip: () => '', isLinked: (id) => id === 'et' });
    expect(exported).toBe('- [ ] \u00a0 ^et');
    expect(readMarkdown(exported, { linked: true }).blockIds.get('et')?.type).toBe('taskItem');

    // A writer's own marker, in code or behind the reader's sign, is text.
    await note('spoof', 'Spoof', block('codeBlock', 'cb', [`line\n^real\n${'x'.repeat(12_500)}`]), p('real', 'REAL TARGET'));
    expect((await reader.get({ id: 'spoof' })).text).toHaveLength(12_000);
    expect((await reader.get({ id: 'spoof', block: 'real' })).text).toBe('REAL TARGET ^real');
    await note('signed', 'Sign\u0000ed');
    await note('signs', 'Signs', block('codeBlock', 'sc', ['a \u0000^s2']), p('s2', 'b \u0000 ', chip('signed')));
    expect((await reader.get({ id: 'signs' })).text).toBe('```\na ^s2\n```\n\n^sc\n\nb  [[signed|Signed]] ^s2');
    const hub = await reader.get({ id: 'm00' });
    expect([hub.relations!.length, hub.moreRelations]).toEqual([50, { count: 6, next: { id: 'm00', changed: hub.changed, relationsFrom: 50 } }]);

    await app.saveContent('long', docOf(p('small', 'edited'), p('huge', huge)));
    expect(await reader.get(second.next!)).toMatchObject({ noteChanged: true, text: 'edited ^small' });
  });

  test('reads while the app writes, each answer from one state', async () => {
    await note('busy', 'Busy');
    const save = (n: number) => app.saveContent('busy', docOf(p('w', ...Array.from({ length: n }, () => chip('beta')))));
    let done = 0;
    const reads = Array.from({ length: 150 }, () => reader.get({ id: 'busy' }).finally(() => done++));
    let writes = 0;
    while (done < reads.length) {
      await save(1 + (writes++ % 5));
      await Bun.sleep(1);
    }
    // One commit writes the body and its links: an answer with both sides has as many of each.
    const seen = (await Promise.all(reads)).map((answer) => [answer.text!.split('[[').length - 1, answer.relations!.length]);
    for (const [links, relations] of seen) expect(relations).toBe(links);
    expect(new Set(seen.map(([links]) => links)).size).toBeGreaterThan(1); // the reads did meet the writes
  });

  test('leaves the file and its version as they were, and names no path when it cannot read', async () => {
    const version = async () => {
      const database = openRustDatabase(path);
      const reply = await database.call({ op: 'getMeta', key: 'x' });
      database.close!();
      return 'version' in reply ? reply.version : -1;
    };
    const before = await version();
    expect(before).toBeGreaterThan(0);
    transport.close?.();
    const bytes = readFileSync(path);
    for (const id of ['alpha', 'u', ids.sixty]) await reader.get({ id });
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(await version()).toBe(before);

    const nowhere = startReader(join(dir, 'no-such-folder'));
    expect(await nowhere.ask({ id: 'alpha' })).toBe('Reading by AI agents is switched off. The user can switch it on in AxiomForge, under AI agents.');
    nowhere.stop();

    const emptyDir = join(dir, 'empty-on');
    mkdirSync(emptyDir);
    writeFileSync(join(emptyDir, 'agent-access.json'), '{"on":true}\n');
    const missing = startReader(emptyDir);
    expect(await missing.ask({ id: 'alpha' })).toBe('There is no notes database in this folder.');
    missing.stop();
  });
});
