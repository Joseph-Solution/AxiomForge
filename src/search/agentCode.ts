// Citations written by AI agents (`axiomforge:<note id>` or `axiomforge:<note id>#<block id>`)
// pasted into the list's search box (docs/architecture/list.md#search). Pure.

import type { SearchOptions } from './searchOptions';

export interface AgentCode {
  entityId: string;
  blockId: string | null;
}

export const MISSING_CODE_MESSAGE = 'This note isn’t here. It may be in the Trash.';

// Around it, anything that is neither a letter nor a digit. The note id is a ULID, as `newId()` makes them;
// a block id may have the `^` that agents see before it in the text.
const CODE = /^[^\p{L}\p{N}]*axiomforge:([0-9A-HJKMNP-TV-Z]{26})(?:#\^?([A-Za-z0-9-]+))?[^\p{L}\p{N}]*$/u;

/** The citation `text` is, with whatever brackets, quotes or punctuation surround it; else null. */
export function parseAgentCode(text: string): AgentCode | null {
  const match = CODE.exec(text);
  return match ? { entityId: match[1], blockId: match[2] ?? null } : null;
}

/** The citation in `search`, or null when pattern search (`.*`) is on or the text isn't a citation. */
export const agentCodeOf = (search: Pick<SearchOptions, 'text' | 'pattern'>): AgentCode | null =>
  search.pattern ? null : parseAgentCode(search.text);
