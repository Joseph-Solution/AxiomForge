import { describe, expect, test } from 'bun:test';
import {
  blockLinkName,
  blockNode,
  blockSnippet,
  chipNode,
  docOf,
  extractChips,
  findBlock,
  listBlocks,
  extractPlainText,
  getDisplayName,
  rewriteChips,
  textDoc,
  textNode,
} from '../src/core/tiptap';

describe('extractPlainText', () => {
  test('one line per block node, blank lines dropped, chips contribute no text', () => {
    const content = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title line' }] },
        { type: 'paragraph', content: [] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'first' },
            { type: 'hardBreak' },
            { type: 'text', text: 'second ' },
            chipNode('R1', 'B1'),
          ],
        },
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item' }] }] }],
        },
      ],
    });
    expect(extractPlainText(content)).toBe('Title line\nfirst\nsecond\nitem');
  });

  test('with chip names, each chip reads as its target’s name, on one line', () => {
    const content = textDoc(
      [textNode('see '), chipNode('R1', 'B'), textNode(' and '), chipNode('R2', 'missing'), textNode('!')],
      [chipNode('R3', 'B')],
    );
    const names: Record<string, string> = { B: 'Two\nlines  wide' };
    const text = extractPlainText(content, (id) => names[id] ?? null);
    expect(text).toBe('see Two lines wide and !\nTwo lines wide'); // a missing target adds nothing
    expect(extractPlainText(content)).toBe('see  and !'); // without names: chips are no text
  });

  test('empty and malformed content yield empty text', () => {
    expect(extractPlainText('')).toBe('');
    expect(extractPlainText('{not json')).toBe('');
    expect(extractPlainText(textDoc(''))).toBe('');
  });
});

describe('getDisplayName', () => {
  test('title, then first non-empty line, then kind fallback', () => {
    expect(getDisplayName({ kind: 'note', title: '  My card ', content: textDoc('body') })).toBe('My card');
    expect(getDisplayName({ kind: 'note', title: '   ', content: textDoc('', 'Second para', 'x') })).toBe(
      'Second para',
    );
    expect(getDisplayName({ kind: 'note', content: '' })).toBe('Untitled Note');
    expect(getDisplayName({ kind: 'relation', content: '' })).toBe('Untitled Relation');
    expect(getDisplayName({ kind: 'doc', content: textDoc('') })).toBe('Untitled Doc');
  });

  test('a first line is cut at 300 characters, never inside one; a title never is', () => {
    const named = (text: string) => getDisplayName({ kind: 'note', content: '' }, text);
    expect(named('x'.repeat(300))).toBe('x'.repeat(300));
    expect(named('x'.repeat(301))).toBe('x'.repeat(300));
    expect(named(`${'𝒳'.repeat(299)}x𝒳`)).toBe(`${'𝒳'.repeat(299)}x`);
    expect(named(`${'x'.repeat(299)} y`)).toBe('x'.repeat(299)); // no space left at the cut
    expect(named(`${'𝒳'.repeat(300)}\nsecond`)).toBe('𝒳'.repeat(300));
    expect(named('short\nsecond')).toBe('short');
    expect(getDisplayName({ kind: 'note', title: 't'.repeat(400), content: '' })).toBe('t'.repeat(400));
  });

  test("the store's plainText (links as names) wins over the body's own text", () => {
    const content = textDoc([textNode('about '), chipNode('R', 'B')]);
    expect(getDisplayName({ kind: 'note', content })).toBe('about');
    expect(getDisplayName({ kind: 'note', content, plainText: 'about Beta' })).toBe('about Beta');
    expect(getDisplayName({ kind: 'note', title: 'Kept', content, plainText: 'about Beta' })).toBe('Kept');
  });
});

describe('chips', () => {
  test('extracts every occurrence in document order and rewrites by occurrence', () => {
    const content = textDoc(
      [textNode('a '), chipNode('R1', 'B'), textNode(' b '), chipNode('R1', 'B')],
      [chipNode('R2', 'C')],
    );
    expect(extractChips(content)).toEqual([
      { relationId: 'R1', targetId: 'B', targetBlockId: null },
      { relationId: 'R1', targetId: 'B', targetBlockId: null },
      { relationId: 'R2', targetId: 'C', targetBlockId: null },
    ]);
    const rewritten = rewriteChips(content, new Map([[1, { relationId: 'R9' }]]));
    expect(extractChips(rewritten).map((c) => c.relationId)).toEqual(['R1', 'R9', 'R2']);
    expect(rewriteChips(content, new Map())).toBe(content);
  });
});

describe('blocks a link can point at (T1.3)', () => {
  const body = docOf(
    blockNode('heading', 'H1', ['Title'], { level: 1 }),
    blockNode('paragraph', 'P1', ['see ', chipNode('R', 'B'), ' here']),
    blockNode('paragraph', 'EMPTY'),
    blockNode('paragraph', 'EMPTY2', []),
    { type: 'paragraph', content: [{ type: 'text', text: 'no id yet' }] },
    blockNode('bulletList', 'UL', [
      blockNode('listItem', 'LI1', [blockNode('paragraph', 'LIP1', ['first item']), blockNode('bulletList', 'UL2', [blockNode('listItem', 'LI2', [blockNode('paragraph', 'LIP2', ['nested'])])])]),
    ]),
    blockNode('taskList', 'TL', [blockNode('taskItem', 'TI', [blockNode('paragraph', 'TIP', ['do it'])], { checked: false })]),
    blockNode('blockquote', 'Q', [blockNode('paragraph', 'QP', ['quoted'])]),
    blockNode('codeBlock', 'CODE', ['x = 1']),
    blockNode('horizontalRule', 'HR'),
  );

  test('listBlocks: text blocks with text and an id, in order; an item stands for its first line', () => {
    expect(listBlocks(body)).toEqual([
      { blockId: 'H1', type: 'heading', text: 'Title' },
      { blockId: 'P1', type: 'paragraph', text: 'see here' },
      { blockId: 'LI1', type: 'listItem', text: 'first item' },
      { blockId: 'LI2', type: 'listItem', text: 'nested' },
      { blockId: 'TI', type: 'taskItem', text: 'do it' },
      { blockId: 'QP', type: 'paragraph', text: 'quoted' },
      { blockId: 'CODE', type: 'codeBlock', text: 'x = 1' },
    ]);
    expect(listBlocks('')).toEqual([]);
    expect(listBlocks('not json')).toEqual([]);
  });

  test('findBlock: any block by id, at any depth; an item reads as its first line', () => {
    expect(findBlock(body, 'LI1')).toEqual({ blockId: 'LI1', type: 'listItem', text: 'first item' });
    expect(findBlock(body, 'LIP2')?.text).toBe('nested');
    expect(findBlock(body, 'Q')?.text).toBe('quoted');
    expect(findBlock(body, 'EMPTY')).toEqual({ blockId: 'EMPTY', type: 'paragraph', text: '' });
    expect(findBlock(body, 'GONE')).toBeNull();
    expect(findBlock(body, '')).toBeNull();
    // Duplicated ids: the first in document order wins, as in the editor.
    expect(findBlock(docOf(blockNode('paragraph', 'D', ['one']), blockNode('paragraph', 'D', ['two'])), 'D')?.text).toBe('one');
  });

  test('snippets and block link names', () => {
    expect(blockSnippet('  short   text ')).toBe('short text');
    expect(blockSnippet('x'.repeat(50), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(blockLinkName('Beta', { text: 'a block' })).toBe('Beta › a block');
    expect(blockLinkName('Beta', { text: '' })).toBe('Beta › empty block');
    expect(blockLinkName('Beta', null)).toBe('Beta › missing block');
  });

  test('chips carry their block; a chip without one, or with an empty one, links the whole note', () => {
    const content = textDoc([chipNode('R1', 'B', 'BLK'), chipNode('R2', 'B'), { type: 'relationLink', attrs: { relationId: 'R3', targetId: 'B', targetBlockId: '' } }]);
    expect(extractChips(content).map((c) => c.targetBlockId)).toEqual(['BLK', null, null]);
    // A block link reads as its note's name in the host's text (not the block's: a block edit never renames notes).
    expect(extractPlainText(content, () => 'Beta')).toBe('BetaBetaBeta');
  });
});
