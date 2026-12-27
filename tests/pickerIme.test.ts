// IME composing keys in ChoicePicker and MovePicker: ignored by the picker and never bubble out.

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as react from 'react';

const realReact = { ...react };

let ChoicePicker: typeof import('../src/ui/ChoicePicker').ChoicePicker;
let MovePicker: typeof import('../src/editor/BlockMenu').MovePicker;

beforeAll(async () => {
  mock.module('react', () => ({
    ...realReact,
    useRef: (current: unknown) => ({ current }),
    useState: (value: unknown) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
  }));
  ({ ChoicePicker } = await import('../src/ui/ChoicePicker'));
  ({ MovePicker } = await import('../src/editor/BlockMenu'));
});

afterAll(() => {
  mock.module('react', () => realReact);
});

/** Finds the first rendered React element of type `'input'`. */
function findInput(node: unknown): { props: { onKeyDown?: (e: unknown) => void } } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findInput(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as { type?: unknown; props?: { children?: unknown; onKeyDown?: (e: unknown) => void } };
  if (el.type === 'input') return el as { props: { onKeyDown?: (e: unknown) => void } };
  return findInput(el.props?.children);
}

function keyEvent(key: string, extra: { isComposing?: boolean; keyCode?: number } = {}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key,
    keyCode: extra.keyCode ?? 0,
    repeat: false,
    nativeEvent: { isComposing: !!extra.isComposing },
    preventDefault: () => (prevented = true),
    stopPropagation: () => (stopped = true),
  };
  return { event, prevented: () => prevented, stopped: () => stopped };
}

describe('IME composition in pickers', () => {
  test('ChoicePicker leaves composing keys to the IME and stops propagation', () => {
    const picked: string[] = [];
    let cancelled = false;
    const tree = ChoicePicker({
      idPrefix: 'test',
      placeholder: 'Search',
      inputLabel: 'Search',
      listLabel: 'Choices',
      emptyText: 'Empty',
      search: '',
      onSearch: () => {},
      choices: [{ id: 'b', name: 'Beta' }],
      keyOf: (c) => c.id,
      renderChoice: (c) => c.name,
      onPick: (c) => picked.push(c.id),
      onCancel: () => (cancelled = true),
    });
    const onKeyDown = findInput(tree)!.props.onKeyDown!;

    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      const enter = keyEvent('Enter', extra);
      onKeyDown(enter.event);
      expect(picked).toEqual([]);
      expect(enter.prevented()).toBe(false);
      expect(enter.stopped()).toBe(true);

      const esc = keyEvent('Escape', extra);
      onKeyDown(esc.event);
      expect(cancelled).toBe(false);
      expect(esc.prevented()).toBe(false);
      expect(esc.stopped()).toBe(true);
    }
  });

  test('MovePicker leaves composing keys to the IME and stops propagation', () => {
    const picked: string[] = [];
    let cancelled = false;
    // Stub useState so `found` holds one candidate note.
    let call = 0;
    mock.module('react', () => ({
      ...realReact,
      useRef: (current: unknown) => ({ current }),
      useState: (value: unknown) => {
        call++;
        if (call === 2) return [[{ id: 'n2', kind: 'note', name: 'Beta' }], () => {}];
        return [typeof value === 'function' ? value() : value, () => {}];
      },
      useEffect: () => {},
      useLayoutEffect: () => {},
    }));
    const tree = MovePicker({
      targets: { noteId: 'n1', find: async () => [], move: async () => {} },
      onPick: (id) => picked.push(id),
      onCancel: () => (cancelled = true),
    });
    const onKeyDown = findInput(tree)!.props.onKeyDown!;

    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      const enter = keyEvent('Enter', extra);
      onKeyDown(enter.event);
      expect(picked).toEqual([]);
      expect(enter.prevented()).toBe(false);
      expect(enter.stopped()).toBe(true);

      const esc = keyEvent('Escape', extra);
      onKeyDown(esc.event);
      expect(cancelled).toBe(false);
      expect(esc.prevented()).toBe(false);
      expect(esc.stopped()).toBe(true);
    }
  });
});
