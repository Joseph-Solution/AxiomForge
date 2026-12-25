// A link's chips changed or taken out of a stored body, and put back (src/core/chipEdits.ts).

import { describe, expect, test } from 'bun:test';
import { putChipsBack, retargetChips, takeChips } from '../src/core/chipEdits';
import { chipNode, extractChips, textNode, type JSONNode } from '../src/core/tiptap';

const para = (id: string | null, ...content: JSONNode[]): JSONNode => ({ type: 'paragraph', attrs: { blockId: id }, ...(content.length ? { content } : {}) });
const body = (...blocks: JSONNode[]) => JSON.stringify({ type: 'doc', content: blocks });
const bold = [{ type: 'bold' }];

describe('chips of one link', () => {
  test('retargeted: only that link’s, and a label the user typed stays', () => {
    const labelled = { ...chipNode('r1', 'b'), attrs: { ...chipNode('r1', 'b').attrs, alias: 'my words' } };
    const next = retargetChips(body(para('p', labelled, chipNode('r2', 'b'))), 'r1', { targetId: 'c', targetBlockId: 'x' });
    expect(extractChips(next)).toEqual([
      { relationId: 'r1', targetId: 'c', targetBlockId: 'x' },
      { relationId: 'r2', targetId: 'b', targetBlockId: null },
    ]);
    expect(next).toContain('my words');
  });

  test('taken out: the text around it joins when its marks are the same, and an emptied block has no content', () => {
    const plain = takeChips(body(para('p', textNode('a '), chipNode('r1', 'b'), textNode(' c'))), 'r1')!;
    expect(JSON.parse(plain.content).content).toEqual([para('p', { type: 'text', text: 'a  c' })]);
    const marked = takeChips(body(para('p', { type: 'text', text: 'a', marks: bold }, chipNode('r1', 'b'), textNode('c'))), 'r1')!;
    expect(JSON.parse(marked.content).content[0].content).toHaveLength(2);
    const alone = takeChips(body(para('p', chipNode('r1', 'b'))), 'r1')!;
    expect(JSON.parse(alone.content).content).toEqual([para('p')]);
    expect(takeChips(plain.content, 'r1')).toBeNull();
  });

  test('put back in its block, wherever that is now, with what was written elsewhere kept', () => {
    const before = [para('p', textNode('see '), chipNode('r1', 'b')), para('q', textNode('other'))];
    const { edits } = takeChips(body(...before), 'r1')!;
    const now = body(para('new', textNode('typed since')), para('q', textNode('other, edited')), para('p', textNode('see ')));
    expect(JSON.parse(putChipsBack(now, edits)!).content).toEqual([para('new', textNode('typed since')), para('q', textNode('other, edited')), before[0]]);
  });

  test('not put back into a block that reads differently now, or is gone', () => {
    const { edits } = takeChips(body(para('p', textNode('see '), chipNode('r1', 'b'))), 'r1')!;
    expect(putChipsBack(body(para('p', textNode('seen '))), edits)).toBeNull();
    expect(putChipsBack(body(para('q', textNode('see '))), edits)).toBeNull();
  });

  test('a nested block, and one no editor gave an id yet, which gets one meanwhile', () => {
    const list = (id: string | null) => ({ type: 'bulletList', content: [{ type: 'listItem', content: [para(id, chipNode('r1', 'b'))] }] });
    const { edits } = takeChips(body(list(null)), 'r1')!;
    const now = body({ type: 'bulletList', content: [{ type: 'listItem', content: [para('given')] }] });
    expect(JSON.parse(putChipsBack(now, edits)!)).toEqual(JSON.parse(body(list('given'))));
  });

  test('a body of another shape is left alone', () => {
    expect(takeChips('', 'r1')).toBeNull();
    expect(takeChips('not json', 'r1')).toBeNull();
    expect(putChipsBack('', [])).toBeNull();
  });
});
