// Pasting Markdown (src/editor/markdownPaste.ts): what is converted, what stays text, and where it lands.

import { expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { AllSelection, EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { JSONNode } from '../src/core/tiptap';
import { createEditorExtensions } from '../src/editor/extensions';
import { pasteMarkdown } from '../src/editor/markdownPaste';
import { mightBeMarkdown } from '../src/editor/markdownPasteExt';
import { readBody } from './markdownReader';

const schema = getSchema(createEditorExtensions());
const p = (text: string): JSONNode => ({ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) });

/** Pastes into `block` at its "|" (or over "|…|"); the lines of the result, or null for a plain paste. */
function paste(text: string, at = '|', wrap: (block: JSONNode) => JSONNode = (block) => block, isMarkdown = false): string[] | null {
  const doc = schema.nodeFromJSON({ type: 'doc', content: [wrap(p(at.replaceAll('|', '')))] });
  let start = 0;
  doc.descendants((node, pos) => void (node.isTextblock && (start = pos + 1)));
  const selection = TextSelection.create(doc, start + at.indexOf('|'), start + at.lastIndexOf('|') - (at.indexOf('|') === at.lastIndexOf('|') ? 0 : 1));
  const tr = pasteMarkdown(EditorState.create({ schema, doc, selection }), text, isMarkdown);
  tr?.doc.check();
  return tr && readBody(tr.doc.toJSON() as JSONNode);
}
const link = (text: string) => [...text].map((c) => `<l:${c}>`).join('');

test('blocks and named links are converted', () => {
  expect(paste('# T\n\n- a\n  - b\n- [x] c')).toEqual(['h1|T', 'ul/li|a', 'ul/li/ul/li|b', 'ul/done|c']);
  expect(paste('## T')).toEqual(['h2|T']);
  expect(paste('1. a\n2. b')).toEqual(['ol/li|a', 'ol/li|b']);
  expect(paste('```js\na\n```')).toEqual(['pre|a']);
  expect(paste('see [ab](https://c.d)')).toEqual([`|see ${link('ab')}`]);
  expect(paste('a\n\n- b [[Note]]\n\nc')).toEqual(['|a', 'ul/li|b [[Note]]', '|c']); // only typing links notes
});

test('plain text is not: what it looks like, alone, is not enough', () => {
  for (const text of ['', ' ', 'text', 'two\nlines', '-', '#', '1.', '>', '***', '-5', '#tag', '    indented\n      text', 'a * b * c', 'https://a.b/c', '[x] y', '| a | b |', '$5', '[a](b.md)']) {
    expect([text, paste(text)]).toEqual([text, null]);
  }
});

test('one line pasted into text stays in it; several lines keep every word, in order', () => {
  for (const text of ['# 1', '- 5', '1. x', '> y']) expect(paste(text, 'ab|cd')).toBeNull();
  expect(paste(' [x](https://c.d) ', 'ab|cd')).toEqual([`|ab ${link('x')} cd`]);
  expect(paste('[x](https://c.d)', 'a|b|c')).toEqual([`|a${link('x')}c`]);
  for (const wrap of [
    (block: JSONNode) => block,
    (block: JSONNode) => ({ type: 'blockquote', content: [block] }),
    (block: JSONNode) => ({ type: 'bulletList', content: [{ type: 'listItem', content: [block] }] }),
    (block: JSONNode) => ({ type: 'taskList', content: [{ type: 'taskItem', content: [block] }] }),
    (block: JSONNode) => ({ ...block, type: 'heading', attrs: { level: 1 } }),
  ]) {
    for (const text of ['- w1\n- w2\n\nw3', '# w1\n\nw2\n\n1. w3', 'w1\n\n> w2\n\n---\n\n- [ ] w3', '```\nw1\n```\n\nw2\n\n```\nw3\n```']) {
      const words = paste(text, 'left|right', wrap)!.join(' ').match(/left|right|w\d/g);
      expect([text, words]).toEqual([text, ['left', 'w1', 'w2', 'w3', 'right']]);
    }
  }
});

test('over everything, or over a divider', () => {
  const doc = schema.nodeFromJSON({ type: 'doc', content: [p('a'), { type: 'horizontalRule' }, p('b')] });
  const over = (selection: AllSelection | NodeSelection) => {
    const tr = pasteMarkdown(EditorState.create({ schema, doc, selection }), '# T\n\n- x')!;
    tr.doc.check();
    return readBody(tr.doc.toJSON() as JSONNode);
  };
  expect(over(new AllSelection(doc))).toEqual(['h1|T', 'ul/li|x']);
  expect(over(NodeSelection.create(doc, 3))).toEqual(['|a', 'h1|T', 'ul/li|x', '|b']);
});

test('in code nothing is converted; copied from a Markdown file, everything is', () => {
  expect(paste('# T\n\n- a', 'x|', (block) => ({ ...block, type: 'codeBlock' }))).toBeNull();
  expect(paste('**b**', '|', undefined, true)).toEqual(['|<b:b>']);
  expect(paste('- 5', 'ab|cd', undefined, true)).toEqual(['|ab- 5cd']);
});

test('mightBeMarkdown fast pre-check has zero false negatives and skips plain text / bare URLs', () => {
  const positives = [
    '# T\n\n- a\n  - b\n- [x] c',
    '## T',
    '1. a\n2. b',
    '```js\na\n```',
    '~~~\na\n~~~',
    'see [ab](https://c.d)',
    'a\n\n- b [[Note]]\n\nc',
    ' [x](https://c.d) ',
    '[x](https://c.d)',
    '- w1\n- w2\n\nw3',
    '# w1\n\nw2\n\n1. w3',
    'w1\n\n> w2\n\n---\n\n- [ ] w3',
    '```\nw1\n```\n\nw2\n\n```\nw3\n```',
    '# T\n\n- x',
    'Title\n===',
    'Title\n---',
    'Title\r===',
    'Title\r---',
    '-\r  item',
    '1.\r   item',
    '> quote',
    '* item',
    '+ item',
    '1) ordered',
    'see [ref][1]\n\n[1]: https://example.com',
    'see [ref]\n\n[ref]: https://example.com',
    '![alt](https://example.com/a.png)',
    'contact <user@example.com>',
  ];
  for (const text of positives) {
    expect([text, mightBeMarkdown(text)]).toEqual([text, true]);
    expect([text, paste(text)]).not.toEqual([text, null]);
  }
  const plain = [
    '',
    ' ',
    'hello world',
    'two\nlines of plain text',
    'https://example.com/path?a=1&b=2',
    'http://localhost:5173/notes',
    'arr[0] = 1',
    '[x] y',
    '-5',
    '#tag',
    '    indented\n      text',
    'a * b * c',
    '$5',
  ];
  for (const text of plain) {
    expect([text, mightBeMarkdown(text)]).toEqual([text, false]);
    expect([text, paste(text)]).toEqual([text, null]);
  }
});
