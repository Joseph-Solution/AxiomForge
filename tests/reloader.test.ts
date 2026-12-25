// When a view loads again as the graph changes (src/ui/reloader.ts).
import { describe, expect, test } from 'bun:test';
import { Reloader } from '../src/ui/reloader';

const DELAY = 5;
const wait = (ms = DELAY * 6) => new Promise((resolve) => setTimeout(resolve, ms));

/** Loads end only when the test ends them. */
function setup() {
  const loads: Array<{ resolve(value: string): void; reject(error: Error): void }> = [];
  const shown: string[] = [];
  const errors: string[] = [];
  const reloader = new Reloader<string>({
    load: () => new Promise((resolve, reject) => loads.push({ resolve, reject })),
    publish: (value) => shown.push(value),
    onError: (error) => errors.push((error as Error).message),
    delayMs: DELAY,
  });
  return { loads, shown, errors, reloader };
}

describe('Reloader', () => {
  test('loads at once, then once for a burst of changes', async () => {
    const { loads, shown, reloader } = setup();
    expect(loads).toHaveLength(1);
    loads[0].resolve('first');
    await wait();
    for (let i = 0; i < 5; i++) reloader.changed();
    await wait();
    expect(loads).toHaveLength(2);
    loads[1].resolve('second');
    await wait();
    expect(shown).toEqual(['first', 'second']);
    expect(loads).toHaveLength(2);
  });

  test('changes during a slow load start no second one beside it; one follows it, and only that is shown', async () => {
    const { loads, shown, reloader } = setup();
    for (let i = 0; i < 4; i++) {
      reloader.changed();
      await wait();
    }
    expect(loads).toHaveLength(1);
    loads[0].resolve('outdated');
    await wait();
    expect(loads).toHaveLength(2);
    expect(shown).toEqual([]);
    loads[1].resolve('current');
    await wait();
    expect(shown).toEqual(['current']);
    expect(loads).toHaveLength(2);
  });

  test('a load that ends inside the debounce of a change waits for it', async () => {
    const { loads, shown, reloader } = setup();
    reloader.changed();
    loads[0].resolve('outdated');
    await Promise.resolve();
    await Promise.resolve();
    expect(loads).toHaveLength(1);
    await wait();
    expect(loads).toHaveLength(2);
    loads[1].resolve('current');
    await wait();
    expect(shown).toEqual(['current']);
  });

  test("an outdated load's error is dropped; a current one's is reported, and the next change loads again", async () => {
    const { loads, shown, errors, reloader } = setup();
    reloader.changed();
    await wait();
    loads[0].reject(new Error('outdated'));
    await wait();
    expect(errors).toEqual([]);
    loads[1].reject(new Error('current'));
    await wait();
    expect(errors).toEqual(['current']);
    reloader.changed();
    await wait();
    loads[2].resolve('back');
    await wait();
    expect(shown).toEqual(['back']);
  });

  test('once stopped (another note was opened), nothing is shown, reported or loaded', async () => {
    const { loads, shown, errors, reloader } = setup();
    reloader.changed();
    reloader.stop();
    reloader.changed();
    await wait();
    loads[0].resolve('late');
    await wait();
    const failing = setup();
    failing.reloader.stop();
    failing.loads[0].reject(new Error('late'));
    await wait();
    expect([loads.length, shown, errors, failing.errors]).toEqual([1, [], [], []]);
  });
});
