// Citations written by AI agents (`axiomforge:<note id>` or `axiomforge:<note id>#<block id>`)
// pasted into the list's search box (docs/architecture/list.md#search). Pure.

import type { SearchOptions } from './searchOptions';

export interface AgentCode {
  entityId: string;
  blockId: string | null;
}

export const MISSING_CODE_MESSAGE = 'This note isn’t here. It may be in the Trash.';

const WRAP_START = /^[\s([{<"'`“‘（【]+/;
const WRAP_END = /[\s)\]}>"'`”’）】.,;:!?。]+$/;
const CODE = /^axiomforge:([^\s#]+)(?:#([^\s#]+))?$/;

/** An agent citation with optional surrounding whitespace, brackets, quotes or punctuation; else null. */
export function parseAgentCode(text: string): AgentCode | null {
  const trimmed = text.replace(WRAP_START, '').replace(WRAP_END, '');
  const match = CODE.exec(trimmed);
  return match ? { entityId: match[1], blockId: match[2] ?? null } : null;
}

/** The citation in `search`, or null when pattern search (`.*`) is on or the text isn't a citation. */
export const agentCodeOf = (search: Pick<SearchOptions, 'text' | 'pattern'>): AgentCode | null =>
  search.pattern ? null : parseAgentCode(search.text);
