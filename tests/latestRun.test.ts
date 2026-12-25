import { describe, expect, test } from 'bun:test';
import { latestRun } from '../src/ui/latestRun';

/** Runs that end when told to, each reading `state.query` as it starts. */
function setup() {
  const state = { query: '', shown: [] as string[], started: [] as string[], atOnce: 0, most: 0 };
  const ends: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  const inTurn = latestRun();
  const search = async (isLatest: () => boolean) => {
    const query = state.query;
    state.started.push(query);
    state.most = Math.max(state.most, ++state.atOnce);
    try {
      await new Promise<void>((resolve, reject) => ends.push({ resolve, reject }));
    } finally {
      state.atOnce--;
    }
    if (isLatest()) state.shown.push(query);
  };
  const type = (query: string) => {
    state.query = query;
    return inTurn(search);
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { state, ends, type, tick };
}

describe('latestRun', () => {
  test('typing while a search runs starts one more, for the newest text; the first one’s result is dropped', async () => {
    const { state, ends, type, tick } = setup();
    const calls = ['知', '知识', '知识库', '知识库 a'].map(type);
    await tick();
    expect(state.started).toEqual(['知']);
    ends[0].resolve();
    await tick();
    expect(state.started).toEqual(['知', '知识库 a']);
    expect(state.shown).toEqual([]);
    ends[1].resolve();
    await Promise.all(calls);
    expect(state.shown).toEqual(['知识库 a']);
    expect(state.most).toBe(1);
  });

  test('a call settles with a run that started after it', async () => {
    const { state, ends, type, tick } = setup();
    const first = type('a');
    let done = false;
    const second = type('b').then(() => (done = true));
    ends[0].resolve();
    await first;
    await tick();
    expect(done).toBe(false);
    expect(state.started).toEqual(['a', 'b']);
    ends[1].resolve();
    await second;
    const third = type('c'); // nothing is running any more: it starts at once
    expect(state.started).toEqual(['a', 'b', 'c']);
    ends[2].resolve();
    await third;
    expect(state.shown).toEqual(['b', 'c']);
  });

  test('of the runs asked for while one is going, the last one given is the one that runs', async () => {
    const inTurn = latestRun();
    const ran: string[] = [];
    const run = (name: string) => async () => void ran.push(name);
    await Promise.all(['first', 'second', 'third'].map((name) => inTurn(run(name))));
    expect(ran).toEqual(['first', 'third']);
  });

  test('a failed run is its caller’s, and the waiting one still runs', async () => {
    const { state, ends, type, tick } = setup();
    const first = type('a').then(() => 'ok', (e: Error) => e.message);
    const second = type('b');
    ends[0].reject(new Error('store closed'));
    expect(await first).toBe('store closed');
    await tick();
    ends[1].resolve();
    await second;
    expect(state.shown).toEqual(['b']);
  });
});
