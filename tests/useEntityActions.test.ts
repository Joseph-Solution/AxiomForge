// remove() in useEntityActions: line-only refusal notice and expect: 'active' with slots.

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as react from 'react';
import type { useEntityActions as UseEntityActions } from '../src/app/useEntityActions';
import * as storeModule from '../src/store/index';
import { StateChangedError } from '../src/store/interface';
import { UserNotice } from '../src/ui/notice';
import { SwitchIntent } from '../src/ui/switchIntent';
import { UndoHistory } from '../src/ui/undoHistory';

const real = { react: { ...react }, store: { ...storeModule } };
let entityActions: typeof UseEntityActions;
let deleteImpl: (id: string, options?: unknown) => Promise<void> = async () => {};

beforeAll(async () => {
  mock.module('react', () => ({ ...real.react, useCallback: (fn: unknown) => fn }));
  mock.module('../src/store/index', () => ({
    ...real.store,
    graphStore: {
      ...real.store.graphStore,
      deleteEntity: (id: string, options?: unknown) => deleteImpl(id, options),
    },
  }));
  entityActions = (await import('../src/app/useEntityActions')).useEntityActions;
});

afterAll(() => {
  mock.module('react', () => real.react);
  mock.module('../src/store/index', () => real.store);
});

function setup() {
  const errors: unknown[] = [];
  const toasts: unknown[] = [];
  const history = new UndoHistory();
  const actions = entityActions({
    history,
    intent: new SwitchIntent(),
    selectedIdRef: { current: null },
    setSelectedEntity: () => {},
    setShowTrash: () => {},
    setCenterView: () => {},
    setSearch: () => {},
    setJustCreatedId: () => {},
    setFolderOpen: () => {},
    pendingSaved: async () => true,
    refresh: async () => {},
    showToast: (t) => toasts.push(t),
    clearToast: () => {},
    offerUndo: () => {},
    reportError: (e) => errors.push(e),
  });
  return { actions, errors, toasts, history };
}

describe('useEntityActions remove()', () => {
  test('without slots: passes undefined options and reports a refusal unchanged (never "no longer that line")', async () => {
    const calls: Array<{ id: string; options: unknown }> = [];
    const refusal = new StateChangedError(['n1']);
    deleteImpl = async (id, options) => {
      calls.push({ id, options });
      throw refusal;
    };
    const { actions, errors } = setup();
    await actions.remove({ id: 'n1', name: 'Plain Note' });
    expect(calls).toEqual([{ id: 'n1', options: undefined }]);
    expect(errors).toEqual([refusal]);
    expect(errors[0]).not.toBeInstanceOf(UserNotice);
  });

  test('with slots: passes expect active + slots, reports the line notice on refusal, and leaves other errors alone', async () => {
    const calls: Array<{ id: string; options: unknown }> = [];
    deleteImpl = async (id, options) => {
      calls.push({ id, options });
      throw new StateChangedError([id]);
    };
    const { actions, errors, toasts, history } = setup();
    await actions.remove({ id: 'r1', name: 'Alpha → Beta' }, 2);
    expect(calls).toEqual([{ id: 'r1', options: { expect: 'active', slots: 2 } }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(UserNotice);
    expect((errors[0] as UserNotice).message).toContain('no longer that line');
    expect(toasts).toHaveLength(0);
    expect((await history.undo()).kind).toBe('empty');

    const diskErr = new Error('disk full');
    deleteImpl = async () => {
      throw diskErr;
    };
    await actions.remove({ id: 'r1', name: 'Alpha → Beta' }, 2);
    expect(errors[1]).toBe(diskErr);
  });
});
