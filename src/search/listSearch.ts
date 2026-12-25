// The list's search: the store answers a plain one; a pattern is matched here, against the texts the
// store gives. A pattern that is wrong (often only half typed) or never ends shows what is the matter
// and keeps the results of the last search that worked. docs/architecture/list.md#patterns

import type { EntitySummary } from '../core/types';
import type { IGraphStore, ListSummariesFilter } from '../store/interface';
import { compilePattern } from './pattern';
import { PatternMatcher, PatternStopped } from './patternMatcher';
import { storeFilter, type SearchOptions } from './searchOptions';

export interface SearchResult {
  entities: EntitySummary[];
  /** Why these are the last search's, or null. */
  problem: string | null;
}

type What = Pick<SearchOptions, 'text' | 'pattern' | 'searchIn'>;
type Scope = Pick<ListSummariesFilter, 'kind' | 'skipBareLinks'>;
const NOTHING: What = { text: '', pattern: false, searchIn: 'both' };

export class ListSearch {
  private readonly store: Pick<IGraphStore, 'listSummaries' | 'listSummaryTexts'>;
  private readonly matcher: PatternMatcher;
  /** The last search that worked. */
  private good: What = NOTHING;
  /** The search stopped for taking too long: not tried again until something about it changes. */
  private endless: string | null = null;
  private turn = 0;
  /** How long the last search took, if it was a pattern's; else 0. Reloading after a change waits as long. */
  cost = 0;

  constructor(store: Pick<IGraphStore, 'listSummaries' | 'listSummaryTexts'>, matcher = new PatternMatcher()) {
    this.store = store;
    this.matcher = matcher;
  }

  /** Stop what runs now: its answer is no longer wanted. Call it before asking for another search. */
  cancel(): void {
    this.turn++;
    this.matcher.cancel();
  }

  /** Null if it was cancelled. */
  async run(options: SearchOptions, scope: Scope): Promise<SearchResult | null> {
    const turn = this.turn;
    const { text, pattern, searchIn } = options;
    let problem: string | null = null;
    if (this.endless !== keyOf(options, scope)) this.endless = null;
    for (const what of [{ text, pattern, searchIn }, this.good, NOTHING]) {
      const found = await this.find({ ...options, ...what }, scope, turn);
      if (found === null) return null;
      if (Array.isArray(found)) {
        this.good = what;
        return { entities: found, problem };
      }
      problem ??= found.problem;
    }
    throw new Error('unreachable: an empty search always works');
  }

  private async find(options: SearchOptions, scope: Scope, turn: number): Promise<EntitySummary[] | { problem: string } | null> {
    const filter = { ...storeFilter(options), ...scope };
    if (!options.pattern || options.text === '') {
      const entities = await this.store.listSummaries(filter);
      this.cost = 0;
      return turn === this.turn ? entities : null;
    }
    const compiled = compilePattern(options.text);
    if ('error' in compiled) return { problem: `This pattern isn’t complete or valid: ${compiled.error}.` };
    const key = keyOf(options, scope);
    const tooLong = { problem: 'This pattern takes too long, so it was stopped. Try a simpler one.' };
    if (this.endless === key) return tooLong;
    const start = performance.now();
    const rows = await this.store.listSummaryTexts(filter);
    if (turn !== this.turn) return null;
    try {
      const request = { source: options.text, searchIn: options.searchIn, rows: rows.map(({ id, title, text }) => ({ id, title, text })) };
      const ids = new Set(await this.matcher.match(request));
      this.cost = performance.now() - start;
      return rows.flatMap(({ title: _title, text: _text, ...entity }) => (ids.has(entity.id) ? [entity] : []));
    } catch (error) {
      if (!(error instanceof PatternStopped)) return { problem: `This pattern can’t be searched for: ${error instanceof Error ? error.message : String(error)}` };
      if (error.cancelled) return null;
      this.endless = key;
      return tooLong;
    }
  }
}

const keyOf = (options: SearchOptions, scope: Scope) => JSON.stringify([options, scope]);
