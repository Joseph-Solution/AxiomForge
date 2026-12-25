import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { createEditorExtensions } from '../src/editor/extensions';
import {
  closeLinkBrackets,
  closedLinkBefore,
  deleteBracketPair,
  isOpenLinkText,
  hasFullWidthBracket,
  linkRange,
  normalizeFullWidth,
  replaceClosedLink,
  stepOverLinkBracket,
} from '../src/editor/linkBrackets';
import { NodeSelection } from '@tiptap/pm/state';
import { history, undo, undoDepth } from '@tiptap/pm/history';
import { RELATION_LINK_NODE } from '../src/core/tiptap';
import { dispatchOwnStep } from '../src/editor/ownStep';
import { selectedChipLink } from '../src/editor/relationLinkExt';

const schema = getSchema(createEditorExtensions());

/** A one-paragraph state; `|` marks the cursor. `block` picks the block type. */
function at(marked: string, block: 'paragraph' | 'codeBlock' = 'paragraph'): EditorState {
  const text = marked.replace('|', '');
  const doc = schema.nodeFromJSON({ type: 'doc', content: [{ type: block, content: text ? [{ type: 'text', text }] : [] }] });
  const state = EditorState.create({ schema, doc });
  return state.apply(state.tr.setSelection(TextSelection.create(doc, 1 + marked.indexOf('|'))));
}

/** The paragraph's text with `|` at the cursor, after applying `tr`. */
function show(state: EditorState, tr: Transaction | null): string {
  if (!tr) return 'null';
  const next = state.apply(tr);
  const text = next.doc.textContent;
  const offset = next.selection.from - 1;
  return text.slice(0, offset) + '|' + text.slice(offset);
}

/** Simulates typing one character the way handleTextInput sees it. */
function typeChar(state: EditorState, ch: string, rule = closeLinkBrackets) {
  const pos = state.selection.from;
  return show(state, rule(state, pos, pos, ch));
}

describe('[[ ]] auto-close', () => {
  test('the second [ inserts the closing ]] with the cursor between', () => {
    expect(typeChar(at('[|'), '[')).toBe('[[|]]');
    expect(typeChar(at('see [|'), '[')).toBe('see [[|]]');
    expect(typeChar(at('word[| more'), '[')).toBe('word[[|]] more');
  });

  test('input committed several characters at once that ends in [[ also closes', () => {
    expect(typeChar(at('|'), 'see [[')).toBe('see [[|]]');
    expect(typeChar(at('x [|'), '[')).toBe('x [[|]]');
    expect(typeChar(at('|'), 'a [[[')).toBe('null');
    expect(typeChar(at('|'), '[[x')).toBe('null');
  });

  test('a partly closed pair only gets the missing ]', () => {
    expect(typeChar(at('[|]'), '[')).toBe('[[|]]');
    expect(typeChar(at('[|]]'), '[')).toBe('null'); // already closed: type normally
  });

  test('a single [, a 3rd [, a replaced selection, and code blocks are left alone', () => {
    expect(typeChar(at('|'), '[')).toBe('null');
    expect(typeChar(at('[[|'), '[')).toBe('null');
    const state = at('[|ab');
    expect(closeLinkBrackets(state, 2, 4, '[')).toBeNull();
    expect(typeChar(at('[|', 'codeBlock'), '[')).toBe('null');
  });
});

describe('typing ] inside an open [[', () => {
  test('steps over the auto-inserted brackets one at a time', () => {
    expect(typeChar(at('[[Dev|]]'), ']', stepOverLinkBracket)).toBe('[[Dev]|]');
    expect(typeChar(at('[[Dev]|]'), ']', stepOverLinkBracket)).toBe('[[Dev]]|');
  });

  test('outside an open [[ it types normally', () => {
    expect(typeChar(at('a|]'), ']', stepOverLinkBracket)).toBe('null');
    expect(typeChar(at('[[done]] then|]'), ']', stepOverLinkBracket)).toBe('null');
    expect(typeChar(at('[[Dev|'), ']', stepOverLinkBracket)).toBe('null'); // nothing to step over
    expect(typeChar(at('[[Dev|]]', 'codeBlock'), ']', stepOverLinkBracket)).toBe('null');
  });
});

describe('Backspace between [ and ]', () => {
  test('deletes both, so backing out of [[|]] leaves nothing', () => {
    const first = at('[[|]]');
    expect(show(first, deleteBracketPair(first))).toBe('[|]');
    const second = at('[|]');
    expect(show(second, deleteBracketPair(second))).toBe('|');
  });

  test('otherwise Backspace works as usual', () => {
    for (const marked of ['a[|b', '[x|]', '|[]', '[]|']) expect(deleteBracketPair(at(marked))).toBeNull();
  });
});

describe('when the popup may open', () => {
  test('while typing a link and right after a typed ]], but not once the link is closed', () => {
    expect(isOpenLinkText('[[')).toBe(true);
    expect(isOpenLinkText('[[Dev eff')).toBe(true);
    expect(isOpenLinkText('[[Dev]')).toBe(true);
    expect(isOpenLinkText('[[Dev]]')).toBe(true); // Enter can still link it
    expect(isOpenLinkText('[[plain]] ')).toBe(false); // Esc'd earlier, typing continued
    expect(isOpenLinkText('[[plain]] more text')).toBe(false);
  });
});

describe('the range a picked link replaces', () => {
  /** Range from the [[ to the cursor, as the popup reports it; returns the replaced text. */
  function replaced(marked: string) {
    const state = at(marked);
    const from = 1 + marked.indexOf('[[');
    const range = linkRange(state, { from, to: state.selection.from });
    return state.doc.textBetween(range.from, range.to);
  }

  test('includes the closing brackets after the cursor, never more than two in all', () => {
    expect(replaced('see [[Dev|]] end')).toBe('[[Dev]]');
    expect(replaced('[[Dev]|]')).toBe('[[Dev]]');
    expect(replaced('[[Dev]]|]]')).toBe('[[Dev]]');
    expect(replaced('[[Dev| x')).toBe('[[Dev');
    expect(replaced('[[|]]')).toBe('[[]]');
  });
});

describe('a CJK input method’s brackets (T1.4)', () => {
  // The input method's text is already in the document (its commit can't be cancelled), and the
  // cursor after it: normalizeFullWidth corrects it.
  const fix = (marked: string, block: 'paragraph' | 'codeBlock' = 'paragraph') => {
    const state = at(marked, block);
    return show(state, normalizeFullWidth(state));
  };

  test('two opening brackets, at least one full-width, become [[ and close it', () => {
    expect(fix('【【|')).toBe('[[|]]');
    expect(fix('see ［［|')).toBe('see [[|]]');
    expect(fix('[【|')).toBe('[[|]]');
    expect(fix('【[|')).toBe('[[|]]');
    expect(fix('看【【|')).toBe('看[[|]]');
    expect(fix('【【|]]')).toBe('[[|]]'); // already closed after it
  });

  test('a single full-width bracket stays as typed, and so does a third, and ASCII is left to typing', () => {
    expect(fix('【|')).toBe('null');
    expect(fix('标题【|')).toBe('null');
    expect(fix('[[【|')).toBe('null');
    expect(fix('【【【|')).toBe('null');
    expect(fix('[[|')).toBe('null');
    expect(fix('【【|', 'codeBlock')).toBe('null');
  });

  test('a closing one inside an open link is a ]: steps over the next ], or becomes ]', () => {
    expect(fix('[[Dev】|]]')).toBe('[[Dev]|]');
    expect(fix('[[Dev]］|]')).toBe('[[Dev]]|');
    expect(fix('[[Dev】|')).toBe('[[Dev]|');
    // Committed together, as an input method may: each acts as one typed ].
    expect(fix('[[Dev】】|]]')).toBe('[[Dev]]|');
    expect(fix('[[Dev]】|]')).toBe('[[Dev]]|');
    expect(fix('[[Dev】】|')).toBe('[[Dev]]|');
    expect(fix('[[Dev】】】|]]')).toBe('[[Dev]]]|');
    expect(fix('outside】|')).toBe('null');
    expect(fix('[[done]] then】|')).toBe('null');
  });

  test('which input goes this way', () => {
    expect(hasFullWidthBracket('【')).toBe(true);
    expect(hasFullWidthBracket('看】')).toBe(true);
    expect(hasFullWidthBracket('[x]')).toBe(false);
  });
});

describe('the link a typed ]] closes (T1.4)', () => {
  const closed = (marked: string, block: 'paragraph' | 'codeBlock' = 'paragraph') => {
    const state = at(marked, block);
    const link = closedLinkBefore(state, state.selection.from);
    return link && { query: link.query, text: state.doc.textBetween(link.from, link.to) };
  };

  test('the [[query]] that ends at the cursor', () => {
    expect(closed('see [[Beta]]| more')).toEqual({ query: 'Beta', text: '[[Beta]]' });
    // `|` marks the cursor in these strings, so the alias bar is typed in after.
    const typing = at('[[a]] and [[Beta|');
    const state = typing.apply(typing.tr.insertText('|x]]'));
    const link = closedLinkBefore(state, state.selection.from)!;
    expect({ query: link.query, text: state.doc.textBetween(link.from, link.to) }).toEqual({ query: 'Beta|x', text: '[[Beta|x]]' });
  });

  test('nothing for an empty or closed query, a third ], or in a code block', () => {
    expect(closed('[[]]|')).toBeNull();
    expect(closed('[[  ]]|')).toBeNull();
    expect(closed('[[Beta]]]|')).toBeNull();
    expect(closed('[[Beta]] x]]|')).toBeNull();
    expect(closed('Beta]]|')).toBeNull();
    expect(closed('[[Beta]]|', 'codeBlock')).toBeNull();
  });

  test('nothing when the query holds a chip', () => {
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: '[[a ' },
        { type: RELATION_LINK_NODE, attrs: { relationId: 'R', targetId: 'T' } },
        { type: 'text', text: ' b]]' },
      ] }],
    });
    const state = EditorState.create({ schema, doc });
    expect(closedLinkBefore(state, doc.content.size - 1)).toBeNull();
  });
});

describe('the chip replacing a typed [[query]] after the store read (T1.4)', () => {
  const chip = schema.nodes[RELATION_LINK_NODE]!.create({ relationId: 'R', targetId: 'T' });
  /** The paragraph with chips as ⟦c⟧ and the cursor as |. */
  const showDoc = (state: EditorState) => {
    const para = state.doc.firstChild!;
    const cursor = state.selection.from - 1;
    let out = '';
    para.forEach((node, offset) => {
      if (offset === cursor) out += '|';
      out += node.isText ? node.text! : '⟦c⟧';
      if (node.isText && cursor > offset && cursor < offset + node.nodeSize) {
        out = out.slice(0, out.length - node.text!.length + (cursor - offset)) + '|' + node.text!.slice(cursor - offset);
      }
    });
    return cursor === para.content.size ? `${out}|` : out;
  };

  test('replaces only the brackets: text typed after the ]] meanwhile stays, with the cursor', () => {
    const state = at('see [[Beta]]|');
    const link = closedLinkBefore(state, state.selection.from)!;
    const typedOn = state.apply(state.tr.insertText(' and more'));
    const tr = replaceClosedLink(typedOn, link, chip)!;
    expect(showDoc(typedOn.apply(tr))).toBe('see ⟦c⟧ and more|');
  });

  test('nothing when the text changed meanwhile, or is gone', () => {
    const state = at('see [[Beta]]|');
    const link = closedLinkBefore(state, state.selection.from)!;
    expect(replaceClosedLink(state.apply(state.tr.insertText('X', 1)), link, chip)).toBeNull(); // typed before it
    expect(replaceClosedLink(state.apply(state.tr.delete(5, 7)), link, chip)).toBeNull();
    expect(replaceClosedLink(at('x|'), link, chip)).toBeNull(); // a shorter document
  });

  test('is its own undo step: undo gives back the typed [[query]]', () => {
    let state = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph' }] }), plugins: [history()] });
    state = state.apply(state.tr.insertText('see [[Beta]]'));
    const link = closedLinkBefore(state, state.selection.from)!;
    state = state.apply(replaceClosedLink(state, link, chip)!);
    expect(undoDepth(state)).toBe(2); // the typing, then the chip
    let restored = state;
    undo(state, (tr) => (restored = state.apply(tr)));
    expect(restored.doc.textContent).toBe('see [[Beta]]');
  });

  test('apart from what is typed right after it, at the same moment', () => {
    const view = { state: at('see [[Beta]]|'), dispatch: (tr: Transaction) => void (view.state = view.state.apply(tr)) };
    view.state = EditorState.create({ doc: view.state.doc, selection: view.state.selection, plugins: [history()] });
    dispatchOwnStep(view, replaceClosedLink(view.state, closedLinkBefore(view.state, view.state.selection.from)!, chip)!.setTime(1000));
    view.dispatch(view.state.tr.insertText('x').setTime(1000));
    const shown = [showDoc(view.state)];
    while (undo(view.state, view.dispatch)) shown.push(showDoc(view.state).replace('|', ''));
    expect(shown).toEqual(['see ⟦c⟧x|', 'see ⟦c⟧', 'see [[Beta]]']);
  });
});

describe('Enter on a selected chip (T1.4)', () => {
  test('reads the selected chip’s link; nothing for a text selection', () => {
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'see ' },
        { type: RELATION_LINK_NODE, attrs: { relationId: 'R', targetId: 'T', targetBlockId: 'B' } },
      ] }],
    });
    const state = EditorState.create({ schema, doc });
    const onChip = state.apply(state.tr.setSelection(NodeSelection.create(doc, 5)));
    expect(selectedChipLink(onChip, false)).toEqual({ relationId: 'R', targetId: 'T', targetBlockId: 'B', openTarget: false });
    expect(selectedChipLink(onChip, true)?.openTarget).toBe(true);
    expect(selectedChipLink(state.apply(state.tr.setSelection(TextSelection.create(doc, 5))), false)).toBeNull();
  });
});
