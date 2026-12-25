// isBody (src/core/tiptap.ts) checks a body without an editor: what it knows must be what the editor's
// schema allows, or an edit to a note could be taken for damage, or damage for an edit (decision #105).

import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'bun:test';
import { BODY_ATTRS, BODY_MARKS, BODY_NODES, chipNode, extractPlainText, HEADING_LEVELS, isBody, textDoc, type JSONNode } from '../src/core/tiptap';
import { createEditorExtensions } from '../src/editor/extensions';
import { bodyToMarkdown } from '../src/markdown/body';
import { randomBody, randomPicker } from './randomBodies';

const schema = getSchema(createEditorExtensions());

/** What the editor does with a body as it opens it: reads it into its schema and draws every node and mark. */
function draw(content: string): void {
  const doc = schema.nodeFromJSON(JSON.parse(content));
  doc.descendants((node) => {
    node.type.spec.toDOM?.(node);
    for (const mark of node.marks) mark.type.spec.toDOM?.(mark, true);
  });
  // And what the rest of the app reads it as.
  extractPlainText(content, () => 'name');
  bodyToMarkdown(content, { chip: () => '[[name]]', isLinked: () => true });
}

describe('isBody and the editor’s schema', () => {
  test('know the same nodes and marks, and the same places for them', () => {
    expect(Object.keys(BODY_NODES).sort()).toEqual(Object.keys(schema.nodes).sort());
    expect([...BODY_MARKS].sort()).toEqual(Object.keys(schema.marks).sort());
    for (const [parent, type] of Object.entries(schema.nodes)) {
      // Every node some state of the parent's content expression takes, not only as its first child.
      const taken = new Set<string>();
      const states = [type.contentMatch];
      for (const match of states) {
        for (let i = 0; i < match.edgeCount; i++) {
          const edge = match.edge(i);
          taken.add(edge.type.name);
          if (!states.includes(edge.next)) states.push(edge.next);
        }
      }
      expect([...BODY_NODES[parent]].sort(), `what ${parent} holds`).toEqual([...taken].sort());
    }
  });

  test('know the same attributes, and the same heading levels', () => {
    const attrsOf = (spec: { attrs?: object }) => Object.keys(spec.attrs ?? {}).sort();
    for (const [name, type] of [...Object.entries(schema.nodes), ...Object.entries(schema.marks)]) {
      expect(Object.keys(BODY_ATTRS[name] ?? {}).sort(), `the attributes of ${name}`).toEqual(attrsOf(type.spec));
    }
    expect(Object.keys(BODY_ATTRS).sort()).toEqual([...Object.keys(schema.nodes), ...Object.keys(schema.marks)].sort());
    expect(schema.nodes.heading.spec.parseDOM!.map((rule) => rule.tag)).toEqual(HEADING_LEVELS.map((level) => `h${level}`));
  });

  test('what the editor writes is a body', () => {
    for (let seed = 0; seed < 300; seed++) {
      const body = schema.nodeFromJSON(randomBody(seed, 5));
      expect(isBody(JSON.stringify(body.toJSON())), `seed ${seed}`).toBe(true);
    }
    expect(isBody('')).toBe(true);
    expect(isBody(textDoc('a', [chipNode('r', 't', 'b', 'label')]))).toBe(true);
  });

  test('a body with one random fault is either refused, or opens in the editor with all its text', () => {
    let [refused, opened] = [0, 0];
    for (let seed = 0; seed < 3000; seed++) {
      const { pick, next } = randomPicker(seed);
      const root = JSON.parse(JSON.stringify(schema.nodeFromJSON(randomBody(seed, 4)).toJSON())) as JSONNode;
      const nodes: JSONNode[] = [];
      const walk = (node: JSONNode) => {
        nodes.push(node);
        node.content?.forEach(walk);
      };
      walk(root);
      const node = pick(nodes) as Record<string, unknown>;
      const junk = pick([null, 5, 'x', '', [], {}, [null], [5], [{}], [{ type: 'x' }], 'doc', 'text', 'paragraph', 'listItem', 'relationLink', undefined]);
      node[pick(['type', 'content', 'text', 'attrs', 'marks'])] = junk;
      const text = JSON.stringify(root);
      if (next() < 0.1 ? isBody(text.slice(0, Math.floor(next() * (text.length - 1)) + 1)) : false) throw new Error(`cut off, yet a body: seed ${seed}`);
      if (!isBody(text)) {
        refused++;
        continue;
      }
      opened++;
      const written: string[] = [];
      const collect = (n: JSONNode) => (n.type === 'text' ? void written.push(n.text!) : n.content?.forEach(collect));
      collect(JSON.parse(text) as JSONNode);
      expect(schema.nodeFromJSON(JSON.parse(text)).textContent, `seed ${seed}`).toBe(written.join(''));
    }
    expect(Math.min(refused, opened)).toBeGreaterThan(300);
  });

  test('a body with one attribute gone wrong is either refused, or drawn by the editor without failing (I-19)', () => {
    let [refused, drawn, failing] = [0, 0, 0];
    for (let seed = 0; seed < 3000; seed++) {
      const { pick } = randomPicker(seed);
      const root = JSON.parse(JSON.stringify(schema.nodeFromJSON(randomBody(seed, 4)).toJSON())) as JSONNode;
      const first = root.content![0];
      if (first.type === 'paragraph') first.content = [...(first.content ?? []), chipNode('r', 't', 'b', 'label')];
      const owners: Array<Record<string, unknown>> = [];
      const walk = (node: JSONNode) => {
        owners.push(node, ...((node.marks as Array<Record<string, unknown>> | undefined) ?? []));
        node.content?.forEach(walk);
      };
      walk(root);
      const owner = pick(owners.filter((o) => Object.keys(BODY_ATTRS[o.type as string]).length));
      const attrs = ((owner.attrs as Record<string, unknown> | undefined) ??= {});
      attrs[pick([...Object.keys(BODY_ATTRS[owner.type as string]), 'other'])] = pick([null, undefined, 5, 0, -1, 1.5, 7, 'x', '', true, [], {}, ['x'], { a: 1 }]);
      const text = JSON.stringify(root);
      let fails = false;
      try {
        draw(text);
      } catch {
        fails = true;
      }
      if (!isBody(text)) {
        refused++;
        if (fails) failing++;
        continue;
      }
      drawn++;
      expect(fails, `seed ${seed}: ${JSON.stringify(owner)}`).toBe(false);
    }
    expect(Math.min(refused, drawn)).toBeGreaterThan(300);
    // The check is not idle: without it, some of what it refuses would stop the editor.
    expect(failing).toBeGreaterThan(20);
  });
});
