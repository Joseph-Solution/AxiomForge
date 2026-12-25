import { describe, expect, test } from 'bun:test';
import { SuggestionSelection, type SelectionSource } from '../src/editor/suggestionSelection';

// Props as the suggestion plugin sends them: one object per query, each with its own command
// (the command replaces that query's range).
function props(query: string, items: string[], loading = false) {
  const picked: string[] = [];
  const source: SelectionSource<string> = { items, loading, command: (item) => picked.push(`${query}→${item}`) };
  return { source, picked };
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('suggestion popup: what Enter picks', () => {
  test('Enter while the current query is loading waits for its items, then picks the top one', async () => {
    const selection = new SuggestionSelection<string>((item) => item);
    const loading = props('Quantum compute', [], true);
    selection.update(loading.source);
    expect(selection.confirm(null)).toBe(true); // swallowed: no new line

    const loaded = props('Quantum compute', ['Create Quantum compute', 'Quantum computing']);
    selection.update(loaded.source);
    await flush();
    expect(loaded.picked).toEqual(['Quantum compute→Create Quantum compute']);
    expect(loading.picked).toEqual([]);
  });

  test('a key typed after a waiting Enter cancels it', async () => {
    const selection = new SuggestionSelection<string>((item) => item);
    selection.update(props('Dev', [], true).source);
    expect(selection.confirm(null)).toBe(true);
    selection.cancelPending();
    const loaded = props('Deve', ['Development']);
    selection.update(loaded.source);
    await flush();
    expect(loaded.picked).toEqual([]);
  });

  test('Enter uses the newest items and range, not the ones the popup last drew', () => {
    const selection = new SuggestionSelection<string>((item) => item);
    const older = props('Quantum comput', ['Create Quantum comput']);
    const newer = props('Quantum compute', ['Create Quantum compute']);
    selection.update(older.source);
    selection.update(newer.source);
    // The popup still highlights the previous query's item, which the newest items don't contain.
    expect(selection.confirm('Create Quantum comput')).toBe(true);
    expect(newer.picked).toEqual(['Quantum compute→Create Quantum compute']);
    expect(older.picked).toEqual([]);
  });

  test('the highlighted item is kept when it is still among the newest items', () => {
    const selection = new SuggestionSelection<string>((item) => item);
    const current = props('a', ['Alpha', 'Beta', 'Gamma']);
    selection.update(current.source);
    expect(selection.confirm('Gamma')).toBe(true);
    expect(current.picked).toEqual(['a→Gamma']);
  });

  test('Enter passes through (a new line) with no items, before the popup starts, and after it exits', () => {
    const selection = new SuggestionSelection<string>((item) => item);
    expect(selection.confirm(null)).toBe(false);
    selection.update(props('zzz', []).source);
    expect(selection.confirm(null)).toBe(false);
    const current = props('a', ['Alpha']);
    selection.update(current.source);
    selection.reset();
    expect(selection.confirm('Alpha')).toBe(false);
    expect(current.picked).toEqual([]);
  });

  test('loaded items without a waiting Enter pick nothing', async () => {
    const selection = new SuggestionSelection<string>((item) => item);
    const loaded = props('a', ['Alpha']);
    selection.update(props('a', [], true).source);
    selection.update(loaded.source);
    await flush();
    expect(loaded.picked).toEqual([]);
  });
});
