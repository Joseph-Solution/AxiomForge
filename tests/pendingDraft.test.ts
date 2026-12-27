// Plain text typed into a new note or relation while its store write is in flight (src/workspace/pendingDraft.ts).

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { extractPlainText, isBody, parseContent } from '../src/core/tiptap';
import { createEditorExtensions } from '../src/editor/extensions';
import { PendingDraft, plainTextDoc, textOffsetToPmPos, type DraftTarget, type FieldSnapshot, type NewEntityKind } from '../src/workspace/pendingDraft';

function makeDraft(kind: NewEntityKind = 'note', saveError?: Error) {
  const saved: Array<{ id: string; content: string }> = [];
  const errors: string[] = [];
  let closed = 0;
  const draft = new PendingDraft({
    kind,
    saveBody: async (id, content) => {
      if (saveError) throw saveError;
      saved.push({ id, content });
    },
    onError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    onClose: () => {
      closed++;
    },
  });
  return { draft, saved, errors, closed: () => closed };
}

describe('textOffsetToPmPos & plainTextDoc', () => {
  test('maps plain-text offsets to exact ProseMirror positions across paragraphs, empty lines, and surrogate pairs', () => {
    const schema = getSchema(createEditorExtensions());
    const cases = ['', '\n', 'abc', 'first\nsecond', 'ab\n\ncd', '🎉a\n日本'];
    for (const text of cases) {
      const lines = text.split('\n');
      const doc = schema.topNodeType.create(
        null,
        lines.map((line) => schema.nodes.paragraph.create(null, line ? schema.text(line) : null)),
      );
      for (let offset = 0; offset <= text.length; offset++) {
        const pos = textOffsetToPmPos(text, offset);
        const sel = TextSelection.create(doc, pos, pos);
        expect(sel.from).toBe(pos);
        // Text before the ProseMirror position matches text.slice(0, offset) with '\n' between paragraphs.
        expect(doc.textBetween(0, pos, '\n')).toBe(text.slice(0, offset));
      }
    }
  });

  test('plainTextDoc produces a valid body with blockIds and keeps markdown/link tokens as plain text', () => {
    let n = 0;
    const json = plainTextDoc('- item\r\n# heading\n[[link\n', () => `b${++n}`);
    expect(isBody(json)).toBe(true);
    const parsed = parseContent(json)!;
    expect(parsed.content?.map((p) => p.type)).toEqual(['paragraph', 'paragraph', 'paragraph', 'paragraph']);
    expect(parsed.content?.map((p) => p.attrs?.blockId)).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(extractPlainText(json)).toBe('- item\n# heading\n[[link');
  });
});

describe('PendingDraft', () => {
  test('hands over plain text, exact selection, and focus to the editor once mounted', async () => {
    const { draft, saved, closed } = makeDraft();
    let snap: FieldSnapshot = { value: 'hello\nworld', anchor: 2, head: 8, focused: true };
    draft.bindField(() => snap);
    draft.type(snap.value);
    await draft.land('n1', false);
    expect(saved).toEqual([]);
    expect(closed()).toBe(0);

    const handed: Array<{ lines: string[]; anchorPos: number; headPos: number; focus: boolean }> = [];
    const target: DraftTarget = {
      insertPlainText: (lines, anchorPos, headPos, focus) => handed.push({ lines, anchorPos, headPos, focus }),
    };
    draft.attach(target);
    expect(handed).toEqual([{ lines: ['hello', 'world'], anchorPos: 3, headPos: 10, focus: true }]);
    expect(closed()).toBe(1);
    // Idempotent: attaching again does nothing.
    draft.attach(target);
    expect(handed.length).toBe(1);
  });

  test('waits for IME composition to finish before handing over', async () => {
    const { draft, closed } = makeDraft();
    let snap: FieldSnapshot = { value: 'にほ', anchor: 2, head: 2, focused: true };
    draft.bindField(() => snap);
    draft.setComposing(true);
    draft.type('にほ');
    await draft.land('n1', false);

    const handed: Array<{ lines: string[]; anchorPos: number; headPos: number; focus: boolean }> = [];
    draft.attach({ insertPlainText: (lines, anchorPos, headPos, focus) => handed.push({ lines, anchorPos, headPos, focus }) });
    expect(handed).toEqual([]);
    expect(closed()).toBe(0);

    snap = { value: '日本', anchor: 2, head: 2, focused: true };
    draft.type('日本');
    draft.setComposing(false);
    expect(handed).toEqual([{ lines: ['日本'], anchorPos: 3, headPos: 3, focus: true }]);
    expect(closed()).toBe(1);
  });

  test('empty draft focuses the editor without inserting lines', async () => {
    const { draft } = makeDraft();
    draft.bindField(() => ({ value: '', anchor: 0, head: 0, focused: true }));
    await draft.land('n1', false);
    const handed: Array<{ lines: string[]; focus: boolean }> = [];
    draft.attach({ insertPlainText: (lines, _a, _h, focus) => handed.push({ lines, focus }) });
    expect(handed).toEqual([{ lines: [], focus: true }]);
  });

  test('clicking elsewhere before the write lands closes immediately and saves body when the write lands', async () => {
    const { draft, saved, closed } = makeDraft();
    draft.type('typed before leaving\nline 2');
    draft.leave();
    expect(closed()).toBe(1);
    expect(saved).toEqual([]);

    await draft.land('n1', false);
    expect(saved.length).toBe(1);
    expect(saved[0].id).toBe('n1');
    expect(extractPlainText(saved[0].content)).toBe('typed before leaving\nline 2');

    // If the editor still mounts afterwards (e.g. user clicked search box), attach does not overwrite or steal focus.
    const handed: unknown[] = [];
    draft.attach({ insertPlainText: (...args) => handed.push(args) });
    expect(handed).toEqual([]);
  });

  test('overtaken before or after land saves the body directly and closes', async () => {
    const first = makeDraft();
    first.draft.type('first note');
    await first.draft.land('n1', true);
    expect(first.saved.length).toBe(1);
    expect(extractPlainText(first.saved[0].content)).toBe('first note');

    const second = makeDraft();
    second.draft.type('overtaken during read');
    await second.draft.land('n2', false);
    expect(second.saved).toEqual([]);
    await second.draft.abandon();
    expect(second.saved.length).toBe(1);
    expect(extractPlainText(second.saved[0].content)).toBe('overtaken during read');
  });

  test('leaving during read hands over without stealing focus when the editor mounts', async () => {
    const { draft, saved } = makeDraft();
    draft.type('kept quietly');
    await draft.land('n1', false);
    draft.leave();
    expect(saved).toEqual([]);

    const handed: Array<{ lines: string[]; focus: boolean }> = [];
    draft.attach({ insertPlainText: (lines, _a, _h, focus) => handed.push({ lines, focus }) });
    expect(handed).toEqual([{ lines: ['kept quietly'], focus: false }]);
  });

  test('create failure closes the field and names typed text for both note and relation, silent when empty', () => {
    const note = makeDraft('note');
    note.draft.type('lost note');
    note.draft.failed();
    expect(note.errors).toEqual(['“lost note” wasn’t saved: the note couldn’t be created.']);
    expect(note.closed()).toBe(1);

    const rel = makeDraft('relation');
    rel.draft.type('lost rel');
    rel.draft.failed();
    expect(rel.errors).toEqual(['“lost rel” wasn’t saved: the relation couldn’t be created.']);
    expect(rel.closed()).toBe(1);

    const empty = makeDraft('note');
    empty.draft.failed();
    expect(empty.errors).toEqual([]);
    expect(empty.closed()).toBe(1);
  });

  test('reports an error if direct body save fails without throwing', async () => {
    const { draft, errors } = makeDraft('note', new Error('disk full'));
    draft.type('unsavable');
    draft.leave();
    await draft.land('n1', false);
    expect(errors).toEqual(['disk full']);
  });
});
