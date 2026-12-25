// The list's search options, patterns, and what is shown when a pattern fails (src/search/).

import { describe, expect, test } from 'bun:test';
import type { EntitySummary } from '../src/core/types';
import type { ListSummariesFilter, SummaryText } from '../src/store/interface';
import { ListSearch } from '../src/search/listSearch';
import { compilePattern, matchPattern, type PatternReply, type PatternRequest } from '../src/search/pattern';
import { PatternMatcher, PatternStopped, type PatternWorker } from '../src/search/patternMatcher';
import { NO_SEARCH, clearedFor, dateRange, hasOptions, isSearch, startOfDate, storeFilter, type SearchOptions } from '../src/search/searchOptions';
import { addEntity, newStore } from './helpers';

const options = (change: Partial<SearchOptions>): SearchOptions => ({ ...NO_SEARCH, ...change });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('search options', () => {
  test('a day range is whole local days, both ends included, whichever is given first', () => {
    const at = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();
    expect(dateRange(options({ from: '2026-12-18', to: '2026-12-20' }))).toEqual({ by: 'edited', from: at(2026, 12, 18), before: at(2026, 12, 21) });
    expect(dateRange(options({ from: '2026-12-20', to: '2026-12-18', dateBy: 'created' }))).toEqual({ by: 'created', from: at(2026, 12, 18), before: at(2026, 12, 21) });
    expect(dateRange(options({ from: '2026-12-31' }))).toEqual({ by: 'edited', from: at(2026, 12, 31) });
    expect(dateRange(options({ to: '2026-12-31' }))).toEqual({ by: 'edited', before: at(2027, 1, 1) });
    expect(dateRange(NO_SEARCH)).toBeNull();
    // Days of 23 and 25 hours, where there are any: the end is midnight, not 24 hours on.
    for (let d = 1; d <= 366; d++) {
      const day = new Date(2026, 0, d);
      const text = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      expect([startOfDate(text), startOfDate(text, 1)]).toEqual([day.getTime(), new Date(2026, 0, d + 1).getTime()]);
    }
  });

  test('a year still being typed is that year, not 19xx; anything else is no day', () => {
    expect(new Date(startOfDate('0020-12-01')!).getFullYear()).toBe(20);
    for (const odd of ['', '2026', '2026-12', 'x']) expect(startOfDate(odd)).toBeNull();
  });

  test('what goes to the store: a pattern never does, and a search with nothing in it asks for everything', () => {
    expect(storeFilter(NO_SEARCH)).toEqual({});
    expect(storeFilter(options({ text: '  ', searchIn: 'title' }))).toEqual({});
    expect(storeFilter(options({ text: 'a b' }))).toEqual({ search: 'a b' });
    expect(storeFilter(options({ text: 'a b', searchIn: 'text' }))).toEqual({ search: 'a b', searchIn: 'text' });
    expect(storeFilter(options({ text: 'a.b', pattern: true, searchIn: 'text', from: '2026-01-01' }))).toEqual({ dates: { by: 'edited', from: startOfDate('2026-01-01')! } });
  });

  test('says when something is set, and what a new note clears', () => {
    expect([NO_SEARCH, options({ text: 'a' }), options({ dateBy: 'created' })].map(hasOptions)).toEqual([false, false, false]);
    expect([options({ pattern: true }), options({ searchIn: 'title' }), options({ to: '2026-01-01' })].map(hasOptions)).toEqual([true, true, true]);
    expect([NO_SEARCH, options({ text: ' ' }), options({ pattern: true })].map(isSearch)).toEqual([false, false, false]);
    expect([options({ text: 'a' }), options({ text: ' ', pattern: true }), options({ from: '2026-01-01' })].map(isSearch)).toEqual([true, true, true]);
    expect(clearedFor(options({ text: 'a', from: '2026-01-01', to: '2026-01-02', pattern: true, searchIn: 'text' }))).toEqual(options({ pattern: true, searchIn: 'text' }));
  });
});

describe('patterns', () => {
  const rows = [
    { id: 'a', title: 'Meeting 12', text: 'first line\nTOTAL: 40' },
    { id: 'b', title: 'Budget', text: 'meeting\n😀 done' },
    { id: 'c', title: '', text: '' },
  ];
  const found = (source: string, searchIn: SearchOptions['searchIn'] = 'both') => matchPattern({ source, searchIn, rows });

  test('match whatever the case, line by line, in titles, text or both', () => {
    expect(found('^meeting')).toEqual(['a', 'b']);
    expect(found('^meeting', 'title')).toEqual(['a']);
    expect(found('^meeting', 'text')).toEqual(['b']);
    expect(found('^total: \\d+$')).toEqual(['a']);
    expect(found('12\\nfirst')).toEqual([]); // not from the title into the text
    expect(found('^$', 'title')).toEqual(['c']);
    expect(found('^.\\sdone')).toEqual(['b']); // an emoji is one character
    expect(found('\\p{L}+ \\d')).toEqual(['a']);
  });

  test('escapes that mean nothing are read as the character; what needs the strict reading never is read otherwise', () => {
    expect('regex' in compilePattern('2026\\-12')).toBe(true);
    expect(matchPattern({ source: 'a\\-b\\_c', searchIn: 'text', rows: [{ id: 'x', title: '', text: 'a-b_c' }] })).toEqual(['x']);
    expect('error' in compilePattern('\\p{L}\\-')).toBe(true); // else \p would mean the letter p
  });

  test('a wrong one says why, without repeating itself', () => {
    for (const source of ['(', '[a', '*', 'a{2,1}', '(?<n>a', '/(/']) {
      const compiled = compilePattern(source);
      const error = 'error' in compiled ? compiled.error : '';
      expect(error.length).toBeGreaterThan(5);
      expect(error).not.toContain('Invalid regular expression');
    }
  });
});

/** A worker driven by the test. */
class FakeWorker implements PatternWorker {
  onmessage: PatternWorker['onmessage'] = null;
  onerror: PatternWorker['onerror'] = null;
  requests: PatternRequest[] = [];
  terminated = false;
  postMessage(request: PatternRequest) {
    this.requests.push(request);
  }
  terminate() {
    this.terminated = true;
  }
  say(data: PatternReply) {
    this.onmessage?.({ data } as MessageEvent<PatternReply>);
  }
}
/** A matcher and the workers it started. `auto`: they answer by themselves, but for patterns holding "forever". */
function matcher({ timeoutMs = 20, auto = false } = {}) {
  const workers: FakeWorker[] = [];
  const start = () => {
    const worker = new FakeWorker();
    if (auto) {
      worker.postMessage = (request) => {
        worker.requests.push(request);
        setTimeout(() => {
          worker.say({ started: true });
          if (!request.source.includes('forever')) worker.say({ ids: matchPattern(request) });
        }, 0);
      };
    }
    workers.push(worker);
    return worker;
  };
  return { workers, matcher: new PatternMatcher(start, timeoutMs) };
}
const outcome = (run: Promise<unknown>) => run.then((value) => value, (error: unknown) => (error instanceof PatternStopped ? (error.cancelled ? 'cancelled' : 'too long') : String(error)));
const request: PatternRequest = { source: 'a', searchIn: 'both', rows: [] };

describe('PatternMatcher', () => {
  test('a real worker answers', async () => {
    const real = new PatternMatcher();
    expect(await real.match({ source: '^b', searchIn: 'both', rows: [{ id: '1', title: 'ab', text: 'x\nBy' }, { id: '2', title: 'a', text: '' }] })).toEqual(['1']);
    expect(await outcome(real.match({ ...request, source: '(' }))).toContain('Error');
  });

  test('one that never ends is stopped, and the next one gets a new worker; one that answers keeps it', async () => {
    const { workers, matcher: m } = matcher();
    const endless = outcome(m.match(request));
    workers[0].say({ started: true });
    expect(await endless).toBe('too long');
    expect(workers[0].terminated).toBe(true);
    const next = m.match(request);
    workers[1].say({ started: true });
    workers[1].say({ ids: ['x'] });
    expect(await next).toEqual(['x']);
    await new Promise((resolve) => setTimeout(resolve, 40)); // its time limit went with its answer
    const again = m.match(request);
    workers[1].say({ ids: [] });
    expect(await again).toEqual([]);
    expect([workers.length, workers[1].terminated]).toEqual([2, false]);
  });

  test('the time to hand over the texts doesn’t count', async () => {
    const { workers, matcher: m } = matcher();
    const run = m.match(request);
    await new Promise((resolve) => setTimeout(resolve, 40));
    workers[0].say({ started: true });
    workers[0].say({ ids: ['x'] });
    expect(await run).toEqual(['x']);
  });

  test('another search cancels it at once, and its late answer is nobody’s', async () => {
    const { workers, matcher: m } = matcher();
    const first = outcome(m.match(request));
    const second = m.match({ ...request, source: 'b' });
    expect(await first).toBe('cancelled');
    workers[0].say({ ids: ['late'] });
    m.cancel(); // the late answer didn't take the second one for done
    expect(await outcome(second)).toBe('cancelled');
    const third = m.match(request);
    workers[2].say({ ids: ['x'] });
    expect(await third).toEqual(['x']);
  });
});

describe('ListSearch', () => {
  const setUp = async () => {
    const store = await newStore();
    const ids = { one: await addEntity(store, 'plain words', { title: 'Alpha 1' }), two: await addEntity(store, 'see alpha 22', { title: 'Beta' }) };
    const calls: string[] = [];
    const watched = {
      listSummaries: (filter?: ListSummariesFilter): Promise<EntitySummary[]> => (calls.push('names'), store.listSummaries(filter)),
      listSummaryTexts: (filter?: ListSummariesFilter): Promise<SummaryText[]> => (calls.push('texts'), store.listSummaryTexts(filter)),
    };
    const { workers, matcher: m } = matcher({ auto: true });
    const search = new ListSearch(watched, m);
    const names = async (change: Partial<SearchOptions>, scope: Pick<ListSummariesFilter, 'kind' | 'skipBareLinks'> = {}) => {
      const result = await search.run(options(change), scope);
      return result && { names: result.entities.map((e) => e.name).sort(), problem: result.problem };
    };
    return { store, ids, calls, workers, search, names };
  };

  test('the same rows as the store’s, texts left out, whichever way it is searched', async () => {
    const { store, search, names, calls } = await setUp();
    expect((await names({ text: 'alpha' }))!.names).toEqual(['Alpha 1', 'Beta']);
    expect(calls).toEqual(['names']); // a plain search never reads the texts
    const result = await search.run(options({ text: 'alpha \\d', pattern: true }), {});
    expect(result!.entities).toEqual(await store.listSummaries());
    expect((await names({ text: 'alpha \\d\\d', pattern: true }))!.names).toEqual(['Beta']);
    expect((await names({ text: 'alpha', pattern: true, searchIn: 'title' }))!.names).toEqual(['Alpha 1']);
    expect((await names({ text: '', pattern: true }))!.names).toEqual(['Alpha 1', 'Beta']);
    expect((await names({ text: 'alpha', pattern: true, to: '2001-01-01' }))!.names).toEqual([]);
    expect((await names({ text: 'alpha', pattern: true }, { kind: 'relation' }))!.names).toEqual([]);
  });

  test('a wrong pattern keeps the last search’s results, kept up to date', async () => {
    const { store, ids, names } = await setUp();
    const wrong = { text: 'alpha (', pattern: true };
    expect(await names(wrong)).toMatchObject({ names: ['Alpha 1', 'Beta'], problem: expect.stringContaining('valid: ') });
    expect(await names({ text: 'beta' })).toEqual({ names: ['Beta'], problem: null });
    expect((await names(wrong))!.names).toEqual(['Beta']);
    await addEntity(store, 'beta too', { title: 'Gamma' });
    await store.deleteEntity(ids.two);
    expect(await names(wrong)).toMatchObject({ names: ['Gamma'], problem: expect.any(String) });
    expect(await names({ text: 'alpha', pattern: true })).toEqual({ names: ['Alpha 1'], problem: null });
  });

  test('an endless pattern keeps them too, and isn’t tried again on every change, only when it changes', async () => {
    const { names, workers } = await setUp();
    await names({ text: 'beta', pattern: true });
    const asked = () => workers.flatMap((w) => w.requests).filter((r) => r.source.includes('forever')).length;
    const endless = { text: 'forever', pattern: true };
    expect(await names(endless)).toMatchObject({ names: ['Beta'], problem: expect.stringContaining('too long') });
    expect(await names(endless)).toMatchObject({ names: ['Beta'], problem: expect.stringContaining('too long') });
    expect(asked()).toBe(1);
    await names({ ...endless, searchIn: 'title' });
    expect(asked()).toBe(2);
    expect(await names({ text: 'alpha 1', pattern: true })).toEqual({ names: ['Alpha 1'], problem: null });
    await names({ ...endless, searchIn: 'title' }); // asked for again after another: tried again
    expect(asked()).toBe(3);
  });

  test('cancelled, it answers nothing: while the store reads, and while the pattern runs', async () => {
    const { search, workers } = await setUp();
    const reading = search.run(options({ text: 'alpha', pattern: true }), {});
    search.cancel();
    expect(await reading).toBeNull();
    expect(workers.length).toBe(0); // the pattern never started
    const running = search.run(options({ text: 'forever', pattern: true }), {});
    while (workers.length === 0) await tick();
    search.cancel();
    expect(await running).toBeNull();
    const plain = search.run(options({ text: 'alpha' }), {});
    search.cancel();
    expect(await plain).toBeNull();
    expect((await search.run(options({ text: 'forever', pattern: true }), {}))!.problem).toContain('too long'); // a cancelled one isn't an endless one
  });
});

