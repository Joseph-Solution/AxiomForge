// What the list is searched for, as the user sets it (docs/architecture/list.md#search). Pure.

import type { DateRange, ListSummariesFilter } from '../store/interface';
import { agentCodeOf } from './agentCode';

export interface SearchOptions {
  text: string;
  /** `text` is a regular expression. */
  pattern: boolean;
  searchIn: 'both' | 'title' | 'text';
  dateBy: DateRange['by'];
  /** Days as a date field gives them, "2026-12-20"; '' for none. The last one is included. */
  from: string;
  to: string;
}

export const NO_SEARCH: SearchOptions = { text: '', pattern: false, searchIn: 'both', dateBy: 'edited', from: '', to: '' };

/** The start of a local day, or of one after it; null if it isn't a day. */
export function startOfDate(day: string, daysAfter = 0): number | null {
  const parts = /^(\d{4,6})-(\d{2})-(\d{2})$/.exec(day);
  if (!parts) return null;
  const date = new Date(2000, 0, 1);
  // Not the constructor: it reads the years 0 to 99, which are there while a year is typed, as 19xx.
  date.setFullYear(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + daysAfter);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

/** The whole local days from one to the other, whichever was given first. */
export function dateRange({ dateBy, from, to }: SearchOptions): DateRange | null {
  const [first, last] = from && to && startOfDate(from)! > startOfDate(to)! ? [to, from] : [from, to];
  const start = startOfDate(first);
  const before = startOfDate(last, 1);
  if (start === null && before === null) return null;
  return { by: dateBy, ...(start === null ? {} : { from: start }), ...(before === null ? {} : { before }) };
}

/** Whether the dates or where to search differ from a plain search: shown on the button that opens them. */
export const hasOptions = (options: SearchOptions) => options.pattern || options.searchIn !== 'both' || dateRange(options) !== null;

/** Whether it leaves anything out. */
export const isSearch = (options: SearchOptions) =>
  (options.pattern ? options.text : agentCodeOf(options) ? '' : options.text.trim()) !== '' || dateRange(options) !== null;

/** Without what could hide a note just made. Where to search and how stay chosen. */
export const clearedFor = (options: SearchOptions): SearchOptions => ({ ...options, text: '', from: '', to: '' });

/** The store's part of it; a pattern is matched here (listSearch.ts). */
export function storeFilter(options: SearchOptions): ListSummariesFilter {
  const dates = dateRange(options);
  return {
    ...(options.pattern || !options.text.trim() || agentCodeOf(options)
      ? {}
      : { search: options.text, ...(options.searchIn === 'both' ? {} : { searchIn: options.searchIn }) }),
    ...(dates ? { dates } : {}),
  };
}
