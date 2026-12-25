import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Entity } from '../src/core/types';
import { describeChip } from '../src/editor/linkModel';
import { ConnectionsList } from '../src/inspector/ConnectionsList';
import { RoleInput } from '../src/inspector/RoleInput';
import { blockNode, docOf } from '../src/core/tiptap';
import {
  chipHolder,
  isBare,
  filterRoleNames,
  groupConnections,
  isBlockMissing,
  linkedBlockLabel,
  memberName,
  newMemberInput,
  relationModeLabel,
  relationName,
  restoredSlot,
  suggestRoleNames,
} from '../src/inspector/connections';
import { addEntity, newStore, typeLink } from './helpers';

describe('backlink grouping', () => {
  test('binary links by direction (incoming first), self-links, and N-ary relations', async () => {
    const store = await newStore();
    const x = await addEntity(store, 'X');
    const y = await addEntity(store, 'Y');
    const z = await addEntity(store, 'Z');
    // createBinaryLink, not typeLink: each typeLink rewrites X's body and would drop earlier chips.
    const out = await store.createBinaryLink(x, y);
    const incoming = await store.createBinaryLink(z, x);
    const self = await store.createBinaryLink(x, x);
    const unary = await store.createRelation({ title: 'Axiom', roles: [{ targetId: x, roleName: 'subject' }] });
    const nary = await store.createRelation({
      title: 'Claim',
      roles: [
        { targetId: x, roleName: 'claim' },
        { targetId: y, roleName: 'evidence' },
        { targetId: z, roleName: 'evidence' },
      ],
    });
    const custom = await store.createRelation({
      roles: [
        { targetId: x, roleName: 'parent' },
        { targetId: z, roleName: 'child' },
      ],
    });

    const { binary, nary: naryList } = groupConnections(x, await store.getEntityRelations(x));
    expect(binary.map((c) => [c.relation.id, c.direction])).toEqual([
      [incoming.id, 'in'],
      [out.id, 'out'],
      [self.id, 'self'],
      [custom.id, 'other'],
    ]);
    expect(binary.find((c) => c.direction === 'self')!.others).toHaveLength(0);
    expect(naryList.map((c) => c.relation.id).sort()).toEqual([unary.id, nary.id].sort());
    const claim = naryList.find((c) => c.relation.id === nary.id)!;
    expect(claim.others.map((r) => r.roleName)).toEqual(['evidence', 'evidence']);
  });

  test('relation labels, mode, removability, and role suggestions', async () => {
    const store = await newStore();
    const a = await addEntity(store, 'Alpha', { title: 'Alpha' });
    const b = await addEntity(store, 'Beta');
    const rel = await typeLink(store, a, b);
    const roles = await store.getRelationRoles(rel.id);
    const relation = (await store.getEntity(rel.id))!;
    expect(relationName(relation, roles)).toBe('Alpha → Beta');
    expect(relationModeLabel(relation)).toBe('Bare [[ ]] link');
    expect(isBare(relation)).toBe(true);
    expect(chipHolder(relation, roles)?.targetId).toBe(a);
    expect(relationName({ ...relation, title: 'supports' }, roles)).toBe('supports');

    const explicit: Entity = { ...relation, linkOrigin: 'explicit' };
    expect(relationModeLabel(explicit)).toBe('Relation');
    expect(isBare(explicit)).toBe(false);
    expect(chipHolder(explicit, roles)).toBeNull();
    expect(suggestRoleNames([{ roleName: 'evidence' }, { roleName: 'source' }])).toEqual([
      'evidence',
      'source',
      'target',
      'member',
    ]);
  });
});

describe('chip marker', () => {
  test('an upgraded (explicit) link is marked; a bare one is not', () => {
    const target: Entity = { id: 't', kind: 'note', title: 'T', content: '', props: {}, createdAt: 0, updatedAt: 0 };
    const relation: Entity = { ...target, id: 'r', kind: 'relation', title: undefined, linkOrigin: 'inline' };
    expect(describeChip(target, relation).upgraded).toBeUndefined();
    expect(describeChip(target, { ...relation, linkOrigin: 'explicit' }).upgraded).toBe(true);
  });
});

describe('backlinks with a deleted member', () => {
  test('a deleted co-member is listed but marked deleted, in N-ary and binary rows', async () => {
    const store = await newStore();
    const x = await addEntity(store, 'X', { title: 'X' });
    const kept = await addEntity(store, 'Kept', { title: 'Kept' });
    const gone = await addEntity(store, 'Gone', { title: 'Gone' });
    await store.createRelation({
      title: 'Claim',
      roles: [
        { targetId: x, roleName: 'cause' },
        { targetId: kept, roleName: 'source' },
        { targetId: gone, roleName: 'target' },
      ],
    });
    // An explicit 2-slot relation keeps its slot when a member is deleted (keep rule).
    await store.createRelation({
      title: 'Pair',
      roles: [
        { targetId: x, roleName: 'parent' },
        { targetId: gone, roleName: 'child' },
      ],
    });
    await store.deleteEntity(gone);

    const results = await store.getEntityRelations(x);
    const entity = (await store.getEntity(x))!;
    const html = renderToStaticMarkup(
      createElement(ConnectionsList, { entity, results, onInspect: () => {}, onOpen: () => {} }),
    );
    // "Gone" appears twice (both relations), struck through and badged each time; "Kept" doesn't.
    expect(html.match(/<span class="member-deleted">Gone<\/span><span class="badge-deleted"> deleted<\/span>/g)).toHaveLength(2);
    expect(html).toContain('<span>Kept</span>');
    expect(html.match(/badge-deleted/g)).toHaveLength(2);
  });
});

describe('role name suggestions', () => {
  test('filtered by what is typed: prefix matches first, then substrings, case-insensitive', () => {
    const names = ['evidence', 'source', 'target', 'member', 'counter-evidence'];
    expect(filterRoleNames(names, '')).toEqual(names);
    expect(filterRoleNames(names, '  ')).toEqual(names);
    expect(filterRoleNames(names, 'EVI')).toEqual(['evidence', 'counter-evidence']);
    expect(filterRoleNames(names, 'r')).toEqual(['source', 'target', 'member', 'counter-evidence']);
    expect(filterRoleNames(names, 'm')).toEqual(['member']);
    expect(filterRoleNames(names, 'zzz')).toEqual([]);
  });

  test('the role field is the app combobox, not a native datalist', () => {
    const html = renderToStaticMarkup(
      createElement(RoleInput, {
        value: '',
        onChange: () => {},
        suggestions: ['source', 'target'],
        showToggle: true,
        'aria-label': 'Role of the new node',
      }),
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Show role suggestions"');
    expect(html).not.toContain('datalist');
    expect(html).not.toContain(' list=');
  });
});

describe('block links in the Inspector (T1.3)', () => {
  test('a member pointing at a block reads "Note › block"; a removed block is said so', async () => {
    const store = await newStore();
    const body = docOf(blockNode('paragraph', 'B1', ['the claim']), blockNode('paragraph', 'B2', ['other']));
    const a = await addEntity(store, 'A', { title: 'Alpha' });
    const b = await addEntity(store, 'B', { title: 'Beta', content: body });
    const link = await store.createBinaryLink(a, b, { targetBlockId: 'B1' });
    const roles = await store.getRelationRoles(link.id);
    const target = roles.find((r) => r.targetId === b)!;
    expect(memberName(target)).toBe('Beta › the claim');
    expect(isBlockMissing(target)).toBe(false);
    expect(memberName(roles.find((r) => r.targetId === a)!)).toBe('Alpha');
    expect(relationName(link, roles)).toBe('Alpha → Beta › the claim');

    await store.saveContent(b, docOf(blockNode('paragraph', 'B2', ['other'])));
    const after = (await store.getRelationRoles(link.id)).find((r) => r.targetId === b)!;
    expect(memberName(after)).toBe('Beta › missing block');
    expect(isBlockMissing(after)).toBe(true);
  });

  test('backlinks say which block of the note a link points at, and the linking note names the block', async () => {
    const store = await newStore();
    const body = docOf(blockNode('paragraph', 'B1', ['the claim']));
    const a = await addEntity(store, 'A', { title: 'Alpha' });
    const b = await addEntity(store, 'B', { title: 'Beta', content: body });
    await store.createBinaryLink(a, b, { targetBlockId: 'B1' });
    const render = async (id: string) =>
      renderToStaticMarkup(
        createElement(ConnectionsList, {
          entity: (await store.getEntity(id))!,
          results: await store.getEntityRelations(id),
          onInspect: () => {},
          onOpen: () => {},
        }),
      );
    const incoming = await render(b);
    expect(incoming).toContain('Alpha');
    expect(incoming).toContain('to ¶ the claim');
    const outgoing = await render(a);
    expect(outgoing).toContain('Beta › the claim');
    expect(outgoing).not.toContain('to ¶');
    expect(linkedBlockLabel((await store.getEntity(b))!, 'GONE')).toBe('¶ missing block');
    expect(linkedBlockLabel((await store.getEntity(b))!, null)).toBeNull();
  });
});

describe('"+ Add node" and Undo in the members list', () => {
  test('a picked block keeps its block in the new slot; a note or a new note points at the whole note', async () => {
    const store = await newStore();
    const body = docOf(blockNode('paragraph', 'B1', ['the claim']));
    const b = await addEntity(store, 'B', { title: 'Beta', content: body });
    const note = (await store.listSummaries()).find((s) => s.id === b)!;
    const block = { kind: 'block', entity: note, block: { blockId: 'B1', type: 'paragraph', text: 'the claim' }, name: 'Beta › the claim', noteName: 'Beta', isSelf: false } as const;
    expect(newMemberInput('R', block, b, '  ')).toEqual({ relationId: 'R', targetId: b, targetBlockId: 'B1', roleName: 'member' });
    expect(newMemberInput('R', { kind: 'entity', entity: note, name: 'Beta', isSelf: false }, b, 'claim')).toMatchObject({ targetBlockId: null, roleName: 'claim' });
    expect(newMemberInput('R', { kind: 'create', title: 'New' }, 'NEW', '')).toMatchObject({ targetId: 'NEW', targetBlockId: null });

    // Through the store: the member opens at that block.
    const a = await addEntity(store, 'A', { title: 'Alpha' });
    const rel = await store.createRelation({ title: 'R', roles: [{ targetId: a, roleName: 'member' }] });
    await store.linkRole(newMemberInput(rel.id, block, b, ''));
    const added = (await store.getRelationRoles(rel.id)).find((r) => r.targetId === b)!;
    expect(added.targetBlockId).toBe('B1');
    expect(memberName(added)).toBe('Beta › the claim');
  });

  test('undo puts back a removed member that is deleted, and it stays deleted', async () => {
    const store = await newStore();
    const a = await addEntity(store, 'A', { title: 'Alpha' });
    const c = await addEntity(store, 'C', { title: 'Gamma' });
    const rel = await store.createRelation({
      title: 'R',
      roles: [
        { targetId: a, roleName: 'member' },
        { targetId: c, roleName: 'member', targetBlockId: 'X' },
      ],
    });
    await store.deleteEntity(c);
    const removed = (await store.getRelationRoles(rel.id)).find((r) => r.targetId === c)!;
    await store.unlinkRole(removed.id);
    await store.linkRole(restoredSlot(removed));
    const back = (await store.getRelationRoles(rel.id)).find((r) => r.id === removed.id)!;
    expect(back).toMatchObject({ targetId: c, targetBlockId: 'X', roleName: 'member', sortOrder: removed.sortOrder, active: false });
    expect((await store.getEntity(c))!.deletedAt).toBeNumber();
  });
});
