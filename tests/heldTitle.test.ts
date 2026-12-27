// A title typed while its entity is still being made (src/workspace/heldTitle.ts).

import { describe, expect, test } from 'bun:test';
import { stagePendingSaves } from '../src/editor/saveScheduler';
import type { Entity } from '../src/core/types';
import { HeldTitle, type HeldTitleOptions } from '../src/workspace/heldTitle';

/** A held title whose entity is made when `finish` says, and a store that records what it is asked. */
function held(store: { fail?: boolean; keeps?: string; wait?: Promise<void> } = {}) {
  let stamp = 0;
  const saved: Array<[string, number]> = [];
  const staged: string[] = [];
  const errors: string[] = [];
  let made!: (ok: boolean) => void;
  const asked = new Promise<boolean>((resolve) => (made = resolve));
  const fake: HeldTitleOptions['store'] = {
    editStamp: () => ++stamp,
    patchEntity: async (_id, patch, options) => {
      await store.wait;
      if (store.fail) throw new Error('the disk is full');
      saved.push([patch.title!, options!.titleStamp!]);
      return { title: store.keeps ?? patch.title } as Entity;
    },
    stageEdit: (edit) => void staged.push('title' in edit ? String(edit.title) : ''),
  };
  let landed: Promise<void> | undefined;
  const title = new HeldTitle({
    store: fake,
    entityId: 'n1',
    onError: (error) => errors.push((error as Error).message),
    make: async (land) => {
      if (!(await asked)) return false;
      stamp += 100; // the note's own write, later than what was typed until then
      await (landed = land());
      return true;
    },
  });
  const result = title.make();
  const finish = (ok = true) => {
    made(ok);
    return result;
  };
  return { title, store, saved, staged, errors, finish, landed: () => landed };
}

describe('HeldTitle', () => {
  test('what is typed before the entity is there waits, and is saved once, newer than the entity', async () => {
    const { title, saved, finish } = held();
    title.type('Fi');
    title.type('First');
    await title.flush(); // nothing to save yet
    expect(saved).toEqual([]);
    await finish();
    expect(saved).toEqual([['First', 101]]);
    title.type('First words');
    await title.flush();
    expect(saved[1]).toEqual(['First words', 102]);
  });

  test('left empty, no title is written', async () => {
    const { saved, errors, finish } = held();
    expect(await finish()).toBe(true);
    expect([saved, errors]).toEqual([[], []]);
  });

  test('not made: what was typed is named, and nothing is said of an empty one', async () => {
    const typed = held();
    typed.title.type('Kept words');
    expect(await typed.finish(false)).toBe(false);
    expect(typed.errors).toEqual(['“Kept words” wasn’t saved: the note couldn’t be created.']);
    const empty = held();
    await empty.finish(false);
    expect([empty.errors, empty.saved, typed.saved]).toEqual([[], [], []]);
  });

  test('a title that can’t be saved leaves the entity made, and a flush tries again', async () => {
    const { title, store, saved, errors, finish } = held({ fail: true });
    title.type('Stubborn');
    expect(await finish()).toBe(true);
    expect(errors).toEqual(['the disk is full']);
    await expect(title.flush()).rejects.toThrow('the disk is full');
    store.fail = false;
    await title.flush();
    expect(saved.map(([text]) => text)).toEqual(['Stubborn']);
  });

  test('a newer title kept instead is shown', async () => {
    const { title, errors, finish } = held({ keeps: 'Theirs' });
    const shown: string[] = [];
    title.showAs((text) => shown.push(text));
    title.type('Mine');
    await finish();
    expect([title.value, shown, errors.length]).toEqual(['Theirs', ['Theirs'], 1]);
  });

  test('once the entity is there, a title not yet saved is staged as the page goes', async () => {
    let answer!: () => void;
    const { title, staged, saved, finish } = held({ wait: new Promise<void>((resolve) => (answer = resolve)) });
    title.type('Going');
    stagePendingSaves();
    expect(staged).toEqual([]); // no entity to stage it for
    const done = finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    stagePendingSaves();
    expect(staged).toEqual(['Going']);
    answer(); // nothing is left unsaved for the tests that follow
    await done;
    expect(saved.map(([text]) => text)).toEqual(['Going']);
  });
});
