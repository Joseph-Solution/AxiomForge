import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { hasBareLinkSlots, isBareLinkCandidate, isListBareLink } from '../src/core/bareLink';
import { docOf, textNode } from '../src/core/tiptap';
import { listRows, DEFAULT_SORT } from '../src/list/listRows';
import { listRelationName, loadRelationNames, overlayRelationName, parseRelationKey, relationKey, visibleUntitledRelationIds } from '../src/list/relationNames';
import { trashName } from '../src/list/trash';
import { EntityEditor } from '../src/workspace/EntityEditor';
import { addEntity, newStore } from './helpers';

describe('bareLink predicate (src/core/bareLink.ts)', () => {
  test('matches inline links and unnamed 2-slot whole-note source/target explicit relations only', () => {
    const two = [
      { roleName: 'source', targetBlockId: null },
      { roleName: 'target', targetBlockId: null },
    ];
    expect(isListBareLink({ kind: 'relation', linkOrigin: 'inline' }, [])).toBe(true);
    expect(isListBareLink({ kind: 'relation', linkOrigin: 'explicit' }, two)).toBe(true);
    expect(isListBareLink({ kind: 'relation', linkOrigin: 'explicit', title: 'Named' }, two)).toBe(false);
    expect(isListBareLink({ kind: 'relation', linkOrigin: 'explicit', text: 'Note' }, two)).toBe(false);
    expect(isListBareLink({ kind: 'relation', linkOrigin: 'explicit', deletedAt: 1 }, two)).toBe(false);
    expect(isListBareLink({ kind: 'note', linkOrigin: null }, two)).toBe(false);
    expect(hasBareLinkSlots(two)).toBe(true);
    expect(hasBareLinkSlots([...two, { roleName: 'member', targetBlockId: null }])).toBe(false);
    expect(hasBareLinkSlots([{ roleName: 'source', targetBlockId: null }])).toBe(false);
    expect(hasBareLinkSlots([])).toBe(false);
    expect(hasBareLinkSlots([{ roleName: 'source', targetBlockId: null }, { roleName: 'target', targetBlockId: 'b1' }])).toBe(false);
    expect(hasBareLinkSlots([{ roleName: 'member', targetBlockId: null }, { roleName: 'member', targetBlockId: null }])).toBe(false);
    expect(hasBareLinkSlots([{ roleName: 'source', targetBlockId: null }, { roleName: 'source', targetBlockId: null }])).toBe(false);
    expect(isBareLinkCandidate({ kind: 'relation', linkOrigin: 'explicit', title: '   ', text: '' })).toBe(true);
  });
});

describe('relation display names in lists (decision #152)', () => {
  test('names untitled source/target links from current titles, untitled notes, trashed notes and renames', async () => {
    const store = await newStore();
    const alpha = await addEntity(store, '', { title: 'Alpha' });
    const beta = await addEntity(store, '', { title: 'Beta' });
    const untitledEmpty = await addEntity(store, '');
    const untitledText = await addEntity(store, 'First line');

    const bothTitled = await store.createRelation({ roles: [{ targetId: alpha, roleName: 'source' }, { targetId: beta, roleName: 'target' }] });
    const oneEmpty = await store.createRelation({ roles: [{ targetId: untitledEmpty, roleName: 'source' }, { targetId: beta, roleName: 'target' }] });
    const oneText = await store.createRelation({ roles: [{ targetId: untitledText, roleName: 'source' }, { targetId: beta, roleName: 'target' }] });
    const customRoles = await store.createRelation({ roles: [{ targetId: alpha, roleName: 'member' }, { targetId: beta, roleName: 'member' }] });
    const unary = await store.createRelation({ roles: [{ targetId: alpha, roleName: 'source' }] });
    const empty = await store.createRelation({});
    const noted = await store.createRelation({ content: docOf({ type: 'paragraph', content: [textNode('My relation note')] }), roles: [{ targetId: alpha, roleName: 'source' }, { targetId: beta, roleName: 'target' }] });

    const resolved = await loadRelationNames(store, [bothTitled.id, oneEmpty.id, oneText.id, customRoles.id, unary.id, empty.id, noted.id]);
    expect(resolved.get(bothTitled.id)).toBe('Alpha → Beta');
    expect(resolved.get(oneEmpty.id)).toBe('Untitled Note → Beta');
    expect(resolved.get(oneText.id)).toBe('First line → Beta');
    expect(resolved.get(customRoles.id)).toBe('Untitled Relation');
    expect(resolved.get(unary.id)).toBe('Untitled Relation');
    expect(resolved.get(empty.id)).toBe('Untitled Relation');
    expect(resolved.get(noted.id)).toBe('My relation note');
    // Board entities (without content) follow the same rule, including annotation first lines.
    const boardRoles = (await store.getRelationRoles(noted.id)).map((r) => ({ ...r, target: r.target && { id: r.target.id, kind: r.target.kind, title: r.target.title, linkOrigin: r.target.linkOrigin, updatedAt: r.target.updatedAt, deletedAt: r.target.deletedAt, plainText: r.target.plainText } }));
    expect(listRelationName({ kind: 'relation', plainText: 'My relation note\nsecond' }, boardRoles)).toBe('My relation note');
    expect(listRelationName({ kind: 'relation', plainText: '' }, boardRoles)).toBe('Alpha → Beta');

    // Matches Trash naming for an untitled note and a trashed note.
    const emptyRel = (await store.getEntity(oneEmpty.id))!;
    const emptyRoles = await store.getRelationRoles(oneEmpty.id);
    expect(listRelationName(emptyRel, emptyRoles)).toBe(trashName(emptyRel, emptyRoles));

    // One note in the Trash: still shows its name, matching Trash.
    await store.deleteEntity(beta);
    const afterTrash = await loadRelationNames(store, [bothTitled.id]);
    expect(afterTrash.get(bothTitled.id)).toBe('Alpha → Beta');
    const trashedRel = (await store.getEntity(bothTitled.id))!;
    const trashedRoles = await store.getRelationRoles(bothTitled.id);
    expect(listRelationName(trashedRel, trashedRoles)).toBe(trashName(trashedRel, trashedRoles));

    // Renaming a note updates the resolved name immediately without writing a title into the store.
    await store.patchEntity(alpha, { title: 'Apex' });
    const afterRename = await loadRelationNames(store, [bothTitled.id]);
    expect(afterRename.get(bothTitled.id)).toBe('Apex → Beta');
    expect((await store.getEntity(bothTitled.id))!.title).toBeUndefined();
  });

  test('looks up only visible untitled relation rows, in one store query', async () => {
    const store = await newStore();
    const a = await addEntity(store, '', { title: 'Alpha' });
    const b = await addEntity(store, '', { title: 'Beta' });
    const rels: string[] = [];
    for (let i = 0; i < 6; i++) {
      rels.push((await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id);
    }
    const named = (await store.createRelation({ title: 'Named', roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id;
    const summaries = await store.listSummaries({ kind: 'relation' });
    const rows = listRows(summaries, DEFAULT_SORT, new Date());
    const itemIndices = rows.flatMap((r, i) => (r.kind === 'item' ? [i] : []));
    // Only the first 3 rows on screen.
    const visibleIds = visibleUntitledRelationIds(rows, itemIndices.slice(0, 3));
    expect(visibleIds.length).toBeLessThanOrEqual(3);
    expect(visibleIds).not.toContain(named);

    let calls = 0;
    const spy = {
      getRelations: (ids: readonly string[]) => {
        calls++;
        return store.getRelations(ids);
      },
    };
    const names = await loadRelationNames(spy, visibleIds);
    expect(calls).toBe(1);
    expect([...names.values()]).toEqual(visibleIds.map(() => 'Alpha → Beta'));
    expect(await loadRelationNames(spy, [])).toEqual(new Map());
    expect(calls).toBe(1);
  });

  test('Inspector title field stays empty while showing the relation name as placeholder', () => {
    const html = renderToStaticMarkup(
      createElement(EntityEditor, {
        entity: { id: 'r1', kind: 'relation', content: '', props: {}, createdAt: 1, updatedAt: 1 },
        compact: true,
        titlePlaceholder: 'Alpha → Beta',
        onError: () => {},
        onOpenLink: () => {},
      }),
    );
    expect(html).toContain('value=""');
    expect(html).toContain('placeholder="Alpha → Beta"');
  });

  test('overlayRelationName never covers a titled summary and comma-containing IDs round-trip through the key', async () => {
    const titled = { id: 'r1', kind: 'relation' as const, name: 'Real title', titled: true, createdAt: 1, updatedAt: 1, pinnedAt: null, folderId: null };
    const untitled = { id: 'r1', kind: 'relation' as const, name: 'Untitled Relation', titled: false, createdAt: 1, updatedAt: 1, pinnedAt: null, folderId: null };
    const cached = new Map([['r1', 'Alpha → Beta']]);
    expect(overlayRelationName(titled, cached).name).toBe('Real title');
    expect(overlayRelationName(untitled, cached).name).toBe('Alpha → Beta');

    const store = await newStore();
    const a = await addEntity(store, '', { title: 'Alpha' });
    const b = await addEntity(store, '', { title: 'Beta' });
    await store.importEntities({
      entities: [{ id: 'comma,rel', kind: 'relation', content: '', props: {}, createdAt: 1, updatedAt: 1 }],
      roles: [
        { relationId: 'comma,rel', targetId: a, targetBlockId: null, roleName: 'source', sortOrder: 0 },
        { relationId: 'comma,rel', targetId: b, targetBlockId: null, roleName: 'target', sortOrder: 1 },
      ],
    });
    const key = relationKey(['comma,rel']);
    expect(key).not.toBeNull();
    const names = await loadRelationNames(store, parseRelationKey(key!));
    expect(names.get('comma,rel')).toBe('Alpha → Beta');
  });
});
