// The right-click menus' rules (docs/architecture/menus.md): what each offers, for what, and where it opens.

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { history, redo, undo } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Selection, type Transaction } from '@tiptap/pm/state';
import type { Board, BoardEdge, BoardLoop, BoardNode } from '../src/canvas/board';
import { boardMenuSubject, groupMenu, lineMenu, nodeMenu, spaceMenu } from '../src/canvas/boardMenu';
import type { Entity, EntitySummary, Folder } from '../src/core/types';
import { inLongerSelection, linkMenu, removeChip } from '../src/editor/chipMenu';
import { createEditorExtensions } from '../src/editor/extensions';
import { dispatchOwnStep } from '../src/editor/ownStep';
import { describeChip } from '../src/editor/linkModel';
import { groupConnections } from '../src/inspector/connections';
import { connectionMenu, connectionSubject, memberMenu } from '../src/inspector/inspectorMenu';
import { SPACE_MENU, entityMenu, folderMenu, menuSubject, trashMenu } from '../src/list/listMenu';
import type { RoleWithTarget } from '../src/store/interface';
import { MENU_MARGIN, MENU_WIDTH, placeMenu } from '../src/ui/menu';

const entity = (id: string, pinnedAt: number | null = null) => ({ id, name: id, kind: 'note', pinnedAt }) as EntitySummary;
const folder = (id: string) => ({ id, name: id, parentId: null }) as Folder;
const labels = (items: ReadonlyArray<{ label: string }>) => items.map(({ label }) => label);

describe('what a menu offers', () => {
  test('a note: Pin or Unpin, whichever applies, each its own action', () => {
    expect(labels(entityMenu(entity('a')))).toEqual(['Open', 'Show on the whiteboard', 'Pin to the top', 'Move to folder…', 'Delete']);
    expect(entityMenu(entity('a'))[2].action).toBe('pin');
    expect(entityMenu(entity('a', 0))[2]).toMatchObject({ action: 'unpin', label: 'Unpin' }); // pinned at 0 is pinned
  });

  test('a folder: Open or Close, and what goes in it', () => {
    expect(labels(folderMenu(false))).toEqual(['Open', 'New note in it', 'New folder in it', 'Rename', 'Move to folder…', 'Delete the folder (its notes stay)']);
    expect(folderMenu(true)[0].label).toBe('Close');
  });

  test('the list itself, and the Trash, where nothing can start while something runs', () => {
    expect(labels(SPACE_MENU)).toEqual(['New note', 'New relation', 'New folder']);
    expect(trashMenu(false).map(({ label, disabled }) => [label, disabled])).toEqual([['Restore', false], ['Delete forever…', false]]);
    expect(trashMenu(true).every(({ disabled }) => disabled)).toBe(true);
  });

  test('only what deletes is marked so, and a line sets it apart', () => {
    for (const menu of [entityMenu(entity('a')), folderMenu(true), trashMenu(false)]) {
      expect(menu.filter(({ danger }) => danger).map(({ action }) => action)).toEqual([menu.at(-1)!.action]);
      expect(menu.at(-1)!.separated).toBe(true);
    }
  });
});

describe('what a menu is for', () => {
  const data = { entities: [entity('a', 5)], folders: [folder('f')] };

  test('it is read again by id, so a rename or a pin made meanwhile shows', () => {
    expect(menuSubject({ kind: 'entity', id: 'a' }, data)).toEqual({ kind: 'entity', entity: data.entities[0] });
    expect(menuSubject({ kind: 'folder', id: 'f' }, data)).toEqual({ kind: 'folder', folder: data.folders[0] });
    expect(menuSubject({ kind: 'space' }, data)).toEqual({ kind: 'space' });
  });

  test('gone, or an id of the other kind: nothing', () => {
    for (const target of [{ kind: 'entity', id: 'b' }, { kind: 'folder', id: 'g' }, { kind: 'entity', id: 'f' }, { kind: 'folder', id: 'a' }] as const) {
      expect(menuSubject(target, data)).toBeNull();
    }
  });
});

describe('where a menu opens', () => {
  const window = { width: 1000, height: 700 };
  const at = (left: number, top: number, bottom = top) => ({ left, top, bottom });

  test('just below what it is for, and never under the pointer', () => {
    expect(placeMenu(at(100, 200), 300, window)).toEqual({ left: 100, top: 204 });
    expect(placeMenu(at(100, 200, 238), 300, window)).toEqual({ left: 100, top: 242 }); // a row, from the keyboard
  });

  test('above it where there is no room below', () => {
    expect(placeMenu(at(100, 600), 300, window)).toEqual({ left: 100, top: 296 });
    expect(placeMenu(at(100, 600, 638), 300, window)).toEqual({ left: 100, top: 296 });
  });

  test('inside the window at every edge, and from its top when it fits neither way', () => {
    expect(placeMenu(at(990, 10), 100, window).left).toBe(window.width - MENU_WIDTH - MENU_MARGIN);
    expect(placeMenu(at(-20, 10), 100, window).left).toBe(MENU_MARGIN);
    expect(placeMenu(at(100, 350), 600, window).top).toBe(MENU_MARGIN);
    expect(placeMenu(at(100, -500, -462), 300, window).top).toBe(MENU_MARGIN); // a row scrolled out of view
    expect(placeMenu(at(100, 2000, 2038), 300, window).top).toBe(window.height - 300 - MENU_MARGIN);
    expect(placeMenu(at(200, 10), 100, { width: 200, height: 700 }).left).toBe(MENU_MARGIN); // narrower than a menu
  });
});

describe('the menu of a [[ ]] link', () => {
  const schema = getSchema(createEditorExtensions());
  const chip = (relationId: string) => ({ type: 'relationLink', attrs: { relationId, targetId: 't' } });
  const doc = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ab' }, chip('r1'), { type: 'text', text: 'cd' }, chip('r2')] }] });
  const [first, second] = [3, 6];
  const state = (selection: (doc: PMNode) => Selection) => EditorState.create({ doc, selection: selection(doc), plugins: [history()] });

  test('nothing to open once its note is gone for good, nothing to remove where the note takes no edits', () => {
    expect(labels(linkMenu({ missing: false, editable: true }))).toEqual(['Inspect link', 'Open the note', 'Remove link']);
    expect(linkMenu({ missing: true, editable: false }).map(({ disabled }) => !!disabled)).toEqual([false, true, true]);
    expect(describeChip(null, null).missing).toBe(true);
    expect(describeChip({ id: 't', title: 'T', deletedAt: 1, content: '', plainText: '' } as Entity, null).missing).toBeUndefined(); // in the Trash: it opens
  });

  test('inside a longer selection the system’s menu stays, to copy it; a chip selected alone has ours', () => {
    const text = (from: number, to: number) => state((d) => TextSelection.create(d, from, to));
    expect(inLongerSelection(text(1, 5), first)).toBe(true);
    expect(inLongerSelection(text(first, first + 1), first)).toBe(true); // dragged over: text, as the user sees it
    expect(inLongerSelection(text(1, 5), second)).toBe(false);
    expect(inLongerSelection(text(1, first), first)).toBe(false); // ends just before it
    expect(inLongerSelection(text(first, first), first)).toBe(false); // a cursor
    expect(inLongerSelection(state((d) => NodeSelection.create(d, first)), first)).toBe(false);
    expect(inLongerSelection(state((d) => NodeSelection.create(d, 0)), first)).toBe(true); // its block selected
  });

  test('Remove takes that chip alone, as a step of its own, and leaves the cursor', () => {
    const view = { state: state((d) => TextSelection.create(d, first)), dispatch: (tr: Transaction) => void (view.state = view.state.apply(tr)) };
    const text = () => view.state.doc.textBetween(0, view.state.doc.content.size, '', (n) => `[${n.attrs.relationId}]`);
    // All at one moment, and touching: the history would join them.
    const type = (typed: string) => view.dispatch(view.state.tr.insertText(typed).setTime(1000));
    type('x');
    dispatchOwnStep(view, removeChip(view.state, first + 1)!.setTime(1000));
    expect(text()).toBe('abxcd[r2]');
    expect(view.state.selection.from).toBe(first + 1);
    type('y');
    type('z'); // what is typed on still joins
    const steps = [text()];
    while (undo(view.state, view.dispatch)) steps.push(text());
    expect(steps).toEqual(['abxyzcd[r2]', 'abxcd[r2]', 'abx[r1]cd[r2]', 'ab[r1]cd[r2]']);
    const back = [text()];
    while (redo(view.state, view.dispatch)) back.push(text());
    expect(back).toEqual(steps.reverse());
    expect(removeChip(view.state, 1)).toBeNull(); // text
  });
});

describe('the menus of the whiteboard', () => {
  const node = (over: Partial<BoardNode> = {}) => ({ id: 'n', entity: { kind: 'note' }, hidden: [], placed: true, hideOnRemove: false, ...over }) as BoardNode;

  test('a card, a hub that comes back by itself, and one with members off the board', () => {
    expect(labels(nodeMenu(node()))).toEqual(['Open', 'Show in the Inspector', 'Link to…', 'Remove from the board', 'Delete the note']);
    const hub = node({ entity: { kind: 'relation' } as BoardNode['entity'], placed: false, hideOnRemove: true });
    expect(labels(nodeMenu({ ...hub, hidden: ['a'] }))).toEqual(['Open', 'Show in the Inspector', 'Show the hidden member', 'Hide on the board', 'Delete the relation']);
    expect(labels(nodeMenu({ ...hub, hidden: ['a'] }))).not.toContain('Link to…');
    expect(labels(nodeMenu({ ...hub, hidden: ['a', 'b'] }))).toContain('Show the 2 hidden members');
  });

  test('a line, and the board itself', () => {
    expect(labels(lineMenu(false))).toEqual(['Show in the Inspector', 'Open']);
    expect(labels(lineMenu(true))).toEqual(['Show in the Inspector', 'Open', 'Show as a hub card', 'Delete the link']);
    expect(labels(lineMenu(false, true))).toEqual(['Show in the Inspector', 'Open', 'Delete the link']); // a link to itself
    expect(lineMenu(true).at(-1)).toMatchObject({ danger: true, separated: true });
    expect(spaceMenu(true).map(({ label, disabled }) => [label, !!disabled])).toEqual([['New note here', false], ['Add the selected note here', false], ['Fit', false], ['Zoom to 100%', false]]);
    expect(spaceMenu(false).map(({ disabled }) => !!disabled)).toEqual([false, true, false, false]); // a new note needs nothing selected
  });

  test('a card of the group: all of it off the board, or no group, and nothing for one card', () => {
    expect(groupMenu(5).map(({ label, hint }) => [label, hint])).toEqual([['Remove 5 from the board', 'Del'], ['Clear selection', undefined]]);
  });

  test('what it is for is read again by id; a line that became a hub is the same relation; gone is nothing', () => {
    const edge = { id: 'e', relationId: 'e' } as BoardEdge;
    const loop = { id: 'l', relationId: 'l' } as BoardLoop;
    const board = { nodes: [node()], edges: [edge], loops: [loop] } as unknown as Board;
    expect(boardMenuSubject(null, board)).toEqual({ kind: 'space' });
    expect(boardMenuSubject('n', board)).toMatchObject({ kind: 'node' });
    expect(boardMenuSubject('e', board)).toEqual({ kind: 'edge', edge });
    expect(boardMenuSubject('l', board)).toEqual({ kind: 'loop', loop });
    expect(boardMenuSubject('e', { ...board, nodes: [node({ id: 'e' })], edges: [] })).toMatchObject({ kind: 'node' });
    expect(boardMenuSubject('gone', board)).toBeNull();
  });
});

describe('the menus of the Inspector', () => {
  const note = (id: string, content = '') => ({ id, kind: 'note', title: id, plainText: '', content, deletedAt: null }) as Entity;
  const slot = (id: string, target: Entity | null, roleName: string, targetBlockId: string | null = null) =>
    ({ id, targetId: target?.id ?? 'gone', roleName, targetBlockId, target, active: !!target }) as RoleWithTarget;
  const relation = (id: string) => ({ id, kind: 'relation', title: null, plainText: '', content: '', deletedAt: null }) as unknown as Entity;
  const me = note('me');
  const rows = (...roles: RoleWithTarget[]) => {
    const { binary, nary } = groupConnections('me', [{ relation: relation('r'), roles }]);
    return [...binary, ...nary];
  };
  const row = { relationId: 'r', roleId: null };

  test('a member: nothing to open once it is gone; the note with the [[ ]] can’t be swapped; either end of a bare link removes it', () => {
    expect(labels(memberMenu({ missing: false, bare: false, fixed: false }))).toEqual(['Open', 'Rename the role', 'Swap for another note…', 'Remove from the relation']);
    expect(memberMenu({ missing: true, bare: true, fixed: true }).map(({ label, disabled }) => [label, !!disabled])).toEqual([
      ['Open', true],
      ['Rename the role', false],
      ['Swap for another note…', true],
      ['Remove the link', false],
    ]);
  });

  test('a backlink opens the note at the other end, at its block, and shows the block of this one it points at', () => {
    const incoming = connectionSubject(row, me, rows(slot('s', note('a'), 'source'), slot('t', me, 'target', 'b1')))!;
    expect(incoming).toMatchObject({ kind: 'link', opens: { id: 'a' }, blockId: 'b1', missing: false });
    expect(labels(connectionMenu(incoming))).toEqual(['Open', 'Show the linked block', 'Inspect link']);
    const outgoing = connectionSubject(row, me, rows(slot('s', me, 'source'), slot('t', note('a'), 'target', 'b2')))!;
    expect(outgoing).toMatchObject({ opens: { id: 'a', blockId: 'b2' }, blockId: null });
    expect(labels(connectionMenu(outgoing))).toEqual(['Open', 'Inspect link']);
    const self = connectionSubject(row, me, rows(slot('s', me, 'source'), slot('t', me, 'target', 'b3')))!;
    expect(self).toMatchObject({ opens: { id: 'me', blockId: 'b3' }, blockId: null });
    const gone = connectionSubject(row, me, rows(slot('s', me, 'source'), slot('t', null, 'target')))!;
    expect(connectionMenu(gone)[0]).toMatchObject({ action: 'open', disabled: true });
  });

  test('an N-ary relation’s row is the relation; a member in it, that member; gone, nothing', () => {
    const three = rows(slot('1', me, 'x'), slot('2', note('a'), 'y'), slot('3', note('b'), 'z', 'b4'));
    expect(connectionSubject(row, me, three)).toMatchObject({ kind: 'relation', opens: { id: 'r' } });
    expect(labels(connectionMenu({ kind: 'relation', missing: false, blockId: null }))).toEqual(['Inspect the relation', 'Open the relation']);
    const member = connectionSubject({ relationId: 'r', roleId: '3' }, me, three)!;
    expect(member).toMatchObject({ kind: 'member', opens: { id: 'b', blockId: 'b4' }, relationId: 'r' });
    expect(labels(connectionMenu(member))).toEqual(['Open', 'Inspect the relation']);
    expect(connectionSubject({ relationId: 'r', roleId: '9' }, me, three)).toBeNull();
    expect(connectionSubject({ relationId: 'q', roleId: null }, me, three)).toBeNull();
  });
});
