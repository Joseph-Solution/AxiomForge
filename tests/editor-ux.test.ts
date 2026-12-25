import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { BLOCK_ID_ATTR, assignBlockIds } from '../src/editor/blockIdExt';
import { findBlockAt, insertBlockBelow, type VerticalRect } from '../src/editor/blockHandleUtils';
import { createEditorExtensions } from '../src/editor/extensions';
import { SLASH_ITEMS, filterSlashItems, plusSlashKey } from '../src/editor/slashCommands';
import { linkToOpen, normalizeUrl, openableUrl } from '../src/editor/url';
import { editorRefusesDrag } from '../src/editor/fileDropExt';

const schema = getSchema(createEditorExtensions());
const p = (text: string) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const item = (text: string, nested?: unknown) => ({ type: 'listItem', content: nested ? [p(text), nested] : [p(text)] });
const doc = (...content: unknown[]) => schema.nodeFromJSON({ type: 'doc', content });

describe('slash command items', () => {
  test('empty query lists every block type in menu order', () => {
    expect(filterSlashItems('').map((i) => i.id)).toEqual(SLASH_ITEMS.map((i) => i.id));
  });

  test('matches titles, ids and aliases case-insensitively, prefix matches first', () => {
    expect(filterSlashItems('h1')[0].id).toBe('h1');
    expect(filterSlashItems('Head').map((i) => i.id)).toEqual(['h1', 'h2', 'h3']);
    expect(filterSlashItems('task')[0].id).toBe('todo');
    expect(filterSlashItems('todo')[0].id).toBe('todo');
    expect(filterSlashItems('list').map((i) => i.id)).toEqual(['bullet', 'numbered', 'todo']);
    expect(filterSlashItems('hr')[0].id).toBe('divider');
    expect(filterSlashItems('nothing-like-this')).toEqual([]);
  });
});

describe('editor schema', () => {
  test('includes to-do lists, and to-do items get block IDs like every other block', () => {
    expect(schema.nodes.taskList).toBeDefined();
    expect(schema.nodes.taskItem).toBeDefined();
    const state = EditorState.create({
      schema,
      doc: doc({ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p('ship it')] }] }),
    });
    const next = state.apply(assignBlockIds(state)!);
    const ids: Array<[string, unknown]> = [];
    next.doc.descendants((n) => {
      ids.push([n.type.name, n.attrs[BLOCK_ID_ATTR]]);
      return true;
    });
    expect(ids.filter(([, id]) => typeof id === 'string').map(([t]) => t)).toEqual(['taskList', 'taskItem', 'paragraph']);
  });
});

/** Fake layout: every textblock is a 20px line; containers span their children. */
function layout(root: PMNode): Map<number, VerticalRect> {
  const rects = new Map<number, VerticalRect>();
  let y = 0;
  const visit = (node: PMNode, pos: number): VerticalRect => {
    const top = y;
    if (node.isTextblock || node.isLeaf) {
      y += 20;
    } else {
      node.forEach((child, offset) => void visit(child, pos + 1 + offset));
    }
    const rect = { top, bottom: y };
    rects.set(pos, rect);
    return rect;
  };
  root.forEach((child, offset) => void visit(child, offset));
  return rects;
}

describe('block handle hit-testing', () => {
  const d = doc(
    p('intro'), // y 0-20
    { type: 'bulletList', content: [item('a', { type: 'bulletList', content: [item('a.1')] }), item('b')] }, // a 20-60 (a.1 40-60), b 60-80
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'H' }] }, // 80-100
  );
  const rects = layout(d);
  const at = (y: number) => {
    const hit = findBlockAt(d, y, (pos) => rects.get(pos) ?? null);
    return hit ? `${hit.node.type.name}:${hit.node.textContent}` : null;
  };

  test('targets top-level blocks, list items, and nested list items, never a whole list', () => {
    expect(at(10)).toBe('paragraph:intro');
    expect(at(30)).toBe('listItem:aa.1'); // item "a" (its text line)
    expect(at(50)).toBe('listItem:a.1'); // nested item
    expect(at(70)).toBe('listItem:b');
    expect(at(90)).toBe('heading:H');
    expect(at(500)).toBeNull();
  });
});

describe('insert block below (+)', () => {
  const textAround = (state: EditorState) => state.doc.resolve(state.selection.from).parent.textContent;

  test('after a paragraph: new paragraph with "/" and the cursor after it', () => {
    const state = EditorState.create({ schema, doc: doc(p('first'), p('last')) });
    const next = state.apply(insertBlockBelow(state, 0)!);
    next.doc.check();
    expect(next.doc.child(1).textContent).toBe('/');
    expect(textAround(next)).toBe('/');
    expect(next.selection.$from.parentOffset).toBe(1);
  });

  test('on an empty paragraph: reuses it instead of adding another', () => {
    const state = EditorState.create({ schema, doc: doc(p('x'), p('')) });
    const pos = state.doc.child(0).nodeSize;
    const next = state.apply(insertBlockBelow(state, pos)!);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.child(1).textContent).toBe('/');
  });

  test('after a list item or to-do item: a sibling item of the same type', () => {
    const bullets = EditorState.create({ schema, doc: doc({ type: 'bulletList', content: [item('one')] }) });
    const afterBullet = bullets.apply(insertBlockBelow(bullets, 1)!);
    afterBullet.doc.check();
    expect(afterBullet.doc.child(0).childCount).toBe(2);
    expect(textAround(afterBullet)).toBe('/');

    const todos = EditorState.create({
      schema,
      doc: doc({ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p('done')] }] }),
    });
    const afterTodo = todos.apply(insertBlockBelow(todos, 1)!);
    afterTodo.doc.check();
    const added = afterTodo.doc.child(0).child(1);
    expect(added.type.name).toBe('taskItem');
    expect(added.attrs.checked).toBe(false);
  });

  test('marks the "/" it typed, so closing the menu without a pick can remove it', () => {
    const cases: [EditorState, number][] = [
      [EditorState.create({ schema, doc: doc(p('first'), p('last')) }), 0],
      [EditorState.create({ schema, doc: doc(p('x'), p('')) }), 3],
      [EditorState.create({ schema, doc: doc({ type: 'bulletList', content: [item('one')] }) }), 1],
    ];
    for (const [state, pos] of cases) {
      const tr = insertBlockBelow(state, pos)!;
      const slash = tr.getMeta(plusSlashKey) as number;
      expect(tr.doc.textBetween(slash, slash + 1)).toBe('/');
      expect(slash).toBe(tr.selection.from - 1);
    }
  });
});

describe('normalizeUrl', () => {
  test('keeps full URLs, upgrades bare domains, rejects junk', () => {
    expect(normalizeUrl('https://a.dev/x')).toBe('https://a.dev/x');
    expect(normalizeUrl('mailto:me@example.com')).toBe('mailto:me@example.com');
    expect(normalizeUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeUrl('not a url')).toBeNull();
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('   ')).toBeNull();
  });
});

describe('web links: what a click opens', () => {
  const click = (href: string | null, mods: { ctrlKey?: boolean; metaKey?: boolean } = {}) =>
    linkToOpen({ href, ctrlKey: mods.ctrlKey ?? false, metaKey: mods.metaKey ?? false });

  test('Ctrl-click or ⌘-click opens http(s) and mailto links', () => {
    expect(click('https://example.com/a?b#c', { ctrlKey: true })).toBe('https://example.com/a?b#c');
    expect(click('http://example.com', { metaKey: true })).toBe('http://example.com/');
    expect(click('mailto:me@example.com', { ctrlKey: true })).toBe('mailto:me@example.com');
  });

  test('a plain click only edits', () => {
    expect(click('https://example.com')).toBeNull();
  });

  test('never opens a link that would run or navigate inside the app', () => {
    for (const href of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,<b>x</b>',
      'file:///C:/Windows/win.ini',
      'vbscript:x',
      '/relative/path',
      '#anchor',
      'example.com',
      '',
      null,
    ]) {
      expect(click(href, { ctrlKey: true })).toBeNull();
    }
  });

  test('openableUrl normalizes what it accepts', () => {
    expect(openableUrl('  HTTPS://Example.com/x  ')).toBe('https://example.com/x');
    expect(openableUrl('https://')).toBeNull();
  });
});

describe('editor file drops', () => {
  test('refuses files from the OS, keeps text and its own block drags', () => {
    expect(editorRefusesDrag(['Files'])).toBe(true);
    expect(editorRefusesDrag(['text/uri-list', 'Files'])).toBe(true);
    expect(editorRefusesDrag(['text/plain', 'text/html'])).toBe(false);
    expect(editorRefusesDrag([])).toBe(false);
    expect(editorRefusesDrag(null)).toBe(false);
  });
});
