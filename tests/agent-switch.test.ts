// Agent citation parsing, block reveal for every block type `get_entity` names, and the AI agents panel.

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getEntity, type EntityAnswer } from '../src/agent/getEntity';
import { blockNode as block, docOf } from '../src/core/tiptap';
import type { ReadingStore } from '../src/store/visibleStore';
import { findBlockPos } from '../src/editor/blockReveal';
import { createEditorExtensions } from '../src/editor/extensions';
import { AgentAccessContent } from '../src/list/AgentAccessPanel';
import { agentCodeOf, parseAgentCode } from '../src/search/agentCode';
import { isSearch, NO_SEARCH, storeFilter, type SearchOptions } from '../src/search/searchOptions';
import { newStore } from './helpers';

const opts = (change: Partial<SearchOptions>): SearchOptions => ({ ...NO_SEARCH, ...change });

describe('agent citation codes in the search box', () => {
  const NOTE = '01K5Z0AGENTN0TE00000000000';

  test('parses bare and wrapped codes, and leaves ordinary searches alone', () => {
    for (const raw of [
      `axiomforge:${NOTE}#01JBLK`,
      `  (axiomforge:${NOTE}#01JBLK).  `,
      `[axiomforge:${NOTE}#01JBLK]`,
      `"axiomforge:${NOTE}#01JBLK."`,
      `“axiomforge:${NOTE}#01JBLK”`,
      `\`axiomforge:${NOTE}#01JBLK\`,`,
      `【axiomforge:${NOTE}#01JBLK】。`,
      `axiomforge:${NOTE}#01JBLK，`,
      `axiomforge:${NOTE}#01JBLK…`,
      `axiomforge:${NOTE}#^01JBLK`,
    ]) {
      expect(parseAgentCode(raw)).toEqual({ entityId: NOTE, blockId: '01JBLK' });
    }
    expect(parseAgentCode(`  <axiomforge:${NOTE}>. `)).toEqual({ entityId: NOTE, blockId: null });
    const code = `axiomforge:${NOTE}`;
    for (const plain of ['', 'hello', 'axiomforge:', 'axiomforge:#b1', 'axiomforge:open-link', 'axiomforge:n1#b1', `${code}0`, `${code.slice(0, -1)}`,
      `${code}#b1#b2`, `${code}#b_1`, `see ${code}`, `${code} more`]) {
      expect(parseAgentCode(plain)).toBeNull();
    }
  });

  test('skipped by normal search options, kept as a search when pattern mode is on', () => {
    const code = opts({ text: `(axiomforge:${NOTE}#b1).` });
    expect(agentCodeOf(code)).toEqual({ entityId: NOTE, blockId: 'b1' });
    expect(isSearch(code)).toBe(false);
    expect(storeFilter(code)).toEqual({});
    const pattern = opts({ text: `axiomforge:${NOTE}#b1`, pattern: true });
    expect(agentCodeOf(pattern)).toBeNull();
    expect(isSearch(pattern)).toBe(true);
  });

  test('every block id get_entity names leads to the right block in the editor', async () => {
    const store = await newStore();
    const p = (id: string, text?: string) => block('paragraph', id, text ? [text] : []);
    const content = docOf(
      block('heading', 'h1', ['Section heading'], { level: 2 }),
      p('p_dot.1', 'Punctuated id paragraph'),
      block('bulletList', 'ul1', [
        block('listItem', 'li1', [p('lip1', 'Bullet item'), block('orderedList', 'ol1', [block('listItem', 'oli1', [p('olp1', 'Ordered item')])])]),
      ]),
      block('taskList', 'tl1', [
        block('taskItem', 'ti1', [p('tip1', 'Checked task')], { checked: true }),
        block('taskItem', 'ti2', [p('tip2')], { checked: false }),
      ]),
      block('codeBlock', 'code1', ['const x = 1;'], { language: 'ts' }),
      p('tbl1', '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |'),
      block('blockquote', 'q1', [p('qp1', 'Quoted thought')]),
      block('horizontalRule', 'hr1'),
    );
    const { id: noteId } = await store.createNote({ title: 'Every block kind' });
    await store.saveContent(noteId, content);
    const answer = (await getEntity(store as unknown as ReadingStore, { id: noteId })) as EntityAnswer;
    const ids = [...answer.text!.matchAll(/(?:^|\s)\^([A-Za-z0-9-]+)(?=\s|$)/g)].map((m) => m[1]);
    expect(ids).toEqual(['h1', 'p-dot-1', 'li1', 'oli1', 'ol1', 'ul1', 'ti1', 'ti2', 'tl1', 'code1', 'tbl1', 'qp1', 'q1', 'hr1']);

    const doc = getSchema(createEditorExtensions()).nodeFromJSON(JSON.parse(content));
    const expectedTypes: Record<string, string> = {
      h1: 'heading', 'p-dot-1': 'paragraph', li1: 'listItem', oli1: 'listItem', ol1: 'orderedList', ul1: 'bulletList',
      ti1: 'taskItem', ti2: 'taskItem', tl1: 'taskList', qp1: 'paragraph', q1: 'blockquote', code1: 'codeBlock', tbl1: 'paragraph', hr1: 'horizontalRule',
    };
    for (const blockId of ids) {
      const parsed = parseAgentCode(`(axiomforge:${noteId}#${blockId}).`);
      expect(parsed).toEqual({ entityId: noteId, blockId });
      const pos = findBlockPos(doc, parsed!.blockId!);
      expect(pos).not.toBeNull();
      expect(doc.nodeAt(pos!)!.type.name).toBe(expectedTypes[blockId]);
    }
  });
});

describe('AgentAccessContent', () => {
  test('renders the switch, plain notice (at most four sentences), and error alert', () => {
    const html = renderToStaticMarkup(createElement(AgentAccessContent, { on: false, busy: false, error: 'Could not save', onToggle: () => {} }));
    expect(html).toContain('Let AI agents on this computer read your notes');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('Claude Code, Codex and Cursor');
    expect(html).toContain('Trash');
    expect(html).toContain('company behind it');
    expect(html).toContain('this computer only');
    expect(html).toContain('role="alert">Could not save<');
    const noteText = /class="agent-access-note">([^<]+)</.exec(html)![1];
    expect(noteText.split(/\.\s+/).length).toBeLessThanOrEqual(4);
  });
});
