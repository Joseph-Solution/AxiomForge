// Regular expressions in the list's search (docs/architecture/list.md#patterns). One engine on both
// platforms, JavaScript's, so a pattern finds the same notes on both. Pure.

import type { SearchOptions } from './searchOptions';

/** A pattern as typed, ready to use, or why it can't be. */
export type Compiled = { regex: RegExp } | { error: string };

/**
 * Case doesn't matter, as in the plain search, and ^ and $ are the ends of a line. Characters are
 * whole ones (`u`), but that mode also refuses escapes that mean nothing, such as `\-`, which people
 * do write: a pattern it refuses is read without it, unless it uses what only that mode has.
 */
export function compilePattern(source: string): Compiled {
  try {
    return { regex: new RegExp(source, 'imu') };
  } catch (error) {
    if (!/\\(p|P|k|u\{)/.test(source)) {
      try {
        return { regex: new RegExp(source, 'im') };
      } catch {
        // Wrong either way: say what the first said.
      }
    }
    return { error: reason(error) };
  }
}

/** "Invalid regular expression: /(/imu: Unterminated group" → "Unterminated group" */
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Invalid regular expression: (\/[\s\S]*\/[a-z]*: )?/, '');
}

export interface PatternRow {
  id: string;
  title: string;
  text: string;
}

export interface PatternRequest {
  source: string;
  searchIn: SearchOptions['searchIn'];
  rows: PatternRow[];
}

/** The rows with a match, in the same order. Title and text apart: no match runs from one into the other. */
export function matchPattern({ source, searchIn, rows }: PatternRequest): string[] {
  const compiled = compilePattern(source);
  if ('error' in compiled) throw new Error(compiled.error);
  const { regex } = compiled;
  return rows.flatMap((row) => ((searchIn !== 'text' && regex.test(row.title)) || (searchIn !== 'title' && regex.test(row.text)) ? [row.id] : []));
}

export type PatternReply = { started: true } | { ids: string[] } | { error: string };
