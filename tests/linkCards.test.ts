import { describe, expect, test } from 'bun:test';
import { isDirectedWholeLink, isHiddenPlacement } from '../src/core/bareLink';
import { ROLE_SOURCE, ROLE_TARGET } from '../src/core/types';
import { LINK_CHOICES_LIMIT, drawnLinkStep, linkChoices } from '../src/canvas/linkCards';
import { StateChangedError, type BoardEntity, type IGraphStore } from '../src/store/interface';
import { UndoHistory } from '../src/ui/undoHistory';

const card = (id: string, label: string, plainText = '', title?: string) => ({
  id,
  shape: 'card' as const,
  label,
  entity: { id, kind: 'note', title, linkOrigin: null, updatedAt: 1, deletedAt: null, plainText } as BoardEntity,
});

const hub = (id: string, label: string) => ({
  id,
  shape: 'hub' as const,
  label,
  entity: { id, kind: 'relation', title: label, linkOrigin: 'explicit', updatedAt: 1, deletedAt: null, plainText: '' } as BoardEntity,
});

describe('isDirectedWholeLink and isHiddenPlacement', () => {
  test('matches exactly two whole-note source→target slots and rejects every other shape', () => {
    const src = { roleName: ROLE_SOURCE, targetId: 'a', targetBlockId: null };
    const tgt = { roleName: ROLE_TARGET, targetId: 'b', targetBlockId: null };
    expect(isDirectedWholeLink([src, tgt], 'a', 'b')).toBe(true);
    expect(isDirectedWholeLink([tgt, src], 'a', 'b')).toBe(true);
    expect(isDirectedWholeLink([src, tgt], 'b', 'a')).toBe(false); // reverse direction
    expect(isDirectedWholeLink([src, { ...tgt, targetBlockId: 'blk1' }], 'a', 'b')).toBe(false); // block target
    expect(isDirectedWholeLink([{ ...src, targetBlockId: 'blk1' }, tgt], 'a', 'b')).toBe(false); // block source
    expect(isDirectedWholeLink([src, tgt, { roleName: 'member', targetId: 'c', targetBlockId: null }], 'a', 'b')).toBe(false); // 3rd slot
    expect(isDirectedWholeLink([{ ...src, roleName: 'claim' }, tgt], 'a', 'b')).toBe(false); // custom role
    expect(isDirectedWholeLink([src], 'a', 'b')).toBe(false); // 1 slot
    expect(isDirectedWholeLink([{ ...src, targetId: 'a' }, { ...tgt, targetId: 'a' }], 'a', 'a')).toBe(false); // self
  });

  test('recognizes hidden placements safely', () => {
    expect(isHiddenPlacement({ styleJson: '{"hidden":true}' })).toBe(true);
    expect(isHiddenPlacement({ styleJson: '{"hidden":false}' })).toBe(false);
    expect(isHiddenPlacement({ styleJson: '{}' })).toBe(false);
    expect(isHiddenPlacement({ styleJson: 'not json' })).toBe(false);
    expect(isHiddenPlacement({ styleJson: '[]' })).toBe(false);
  });
});

describe('linkChoices', () => {
  test('offers only other note cards, sorted A–Z, narrowed by every search word', () => {
    const nodes = [
      card('a', 'Alpha'),
      card('c', 'Gamma Note'),
      card('b', 'Beta'),
      hub('h', 'Hub Relation'),
      card('u', 'Untitled Note'),
    ];
    expect(linkChoices(nodes, 'a', '').choices.map((c) => c.id)).toEqual(['b', 'c', 'u']);
    expect(linkChoices(nodes, 'a', 'note gamma').choices.map((c) => c.id)).toEqual(['c']);
    expect(linkChoices(nodes, 'a', 'hub').choices).toEqual([]);
    expect(linkChoices(nodes, 'a', 'alpha').choices).toEqual([]);
  });

  test('adds body preview hints only for duplicate names and handles untitled notes', () => {
    const nodes = [
      card('src', 'Source'),
      card('d1', 'Same', 'First body line', 'Same'),
      card('d2', 'Same', 'Second body line', 'Same'),
      card('u1', 'First untitled', 'First untitled\nSecond line of untitled'),
      card('u2', 'First untitled', 'First untitled\nOther second line'),
      card('uniq', 'Unique', 'Body should not show as hint', 'Unique'),
    ];
    const { choices } = linkChoices(nodes, 'src', '');
    expect(choices.find((c) => c.id === 'd1')?.hint).toBe('First body line');
    expect(choices.find((c) => c.id === 'd2')?.hint).toBe('Second body line');
    expect(choices.find((c) => c.id === 'u1')?.hint).toBe('Second line of untitled');
    expect(choices.find((c) => c.id === 'u2')?.hint).toBe('Other second line');
    expect(choices.find((c) => c.id === 'uniq')?.hint).toBeNull();
  });

  test('caps rendered choices and stays fast on 1,000 cards', () => {
    const nodes = Array.from({ length: 1000 }, (_, i) => card(`n${String(i).padStart(4, '0')}`, `Card ${String(i).padStart(4, '0')}`));
    const start = performance.now();
    const all = linkChoices(nodes, 'n0000', '');
    const narrowed = linkChoices(nodes, 'n0000', '0999');
    expect(performance.now() - start).toBeLessThan(100);
    expect(all.total).toBe(999);
    expect(all.choices).toHaveLength(LINK_CHOICES_LIMIT);
    expect(narrowed.choices.map((c) => c.id)).toEqual(['n0999']);
  });
});

describe('drawnLinkStep', () => {
  test('names link and both notes, deletes active link on undo, requires both active on redo, and forgets on purge', async () => {
    const calls: string[] = [];
    let refuseRedo = false;
    const store: Pick<IGraphStore, 'deleteEntity' | 'restoreEntity'> = {
      deleteEntity: async (id, opts) => {
        calls.push(`delete:${id}:${opts?.expect}`);
      },
      restoreEntity: async (id, opts) => {
        calls.push(`restore:${id}:${opts?.expect}:${opts?.active?.join(',')}`);
        if (refuseRedo) throw new StateChangedError(['b']);
      },
    };
    const history = new UndoHistory();
    const step = drawnLinkStep(store, { relationId: 'r1', sourceId: 'a', targetId: 'b' }, { source: 'Alpha', target: 'Beta' });
    expect(step.ids).toEqual(['r1', 'a', 'b']);
    history.record(step);

    expect((await history.undo()).kind).toBe('done');
    expect((await history.redo()).kind).toBe('done');
    expect(calls).toEqual(['delete:r1:active', 'restore:r1:deleted:a,b']);

    // Refused redo drops the step and never takes an older one.
    const older = drawnLinkStep(store, { relationId: 'r0', sourceId: 'x', targetId: 'y' }, { source: 'X', target: 'Y' });
    history.clear();
    history.record(older);
    history.record(step);
    expect((await history.undo()).kind).toBe('done');
    refuseRedo = true;
    expect((await history.redo()).kind).toBe('refused');
    expect(history.nextRedo()).toBeNull();
    expect(history.nextUndo()).toBe(older);

    // Purging either note forgets the step.
    history.forget(['y']);
    expect(history.nextUndo()).toBeNull();
  });
});
