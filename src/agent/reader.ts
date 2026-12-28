// What the reader program runs (src-tauri/reader), bundled by scripts/build-reader.ts. The program
// defines `__read`, the only way out: one request to its read-only store, and the reply.

import './noIds';
import { LIMITS, readEntity, type GetEntityRequest } from './getEntity';
import { searchGraph, type SearchGraphRequest } from './searchGraph';
import { readWhiteboard, type ReadWhiteboardRequest } from './readWhiteboard';
import { visibleStore } from '../store/visibleStore';

declare const __read: (request: string) => string;

const store = visibleStore({ call: async (request) => JSON.parse(__read(JSON.stringify(request))) });
/** Names, titles and roles have no length of their own, so an answer cuts them. */
const cut = (key: string, value: unknown) =>
  (key === 'name' || key === 'role' || key === 'title') && typeof value === 'string' && value.length > 500
    ? `${value.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')}…`
    : value;

// The app reads a body it can't parse as an empty one. Text that isn't JSON may be that; a body nested too
// deep for the engine, or too large for it, must not: the call fails instead.
let broke: unknown;
const parse = JSON.parse;
JSON.parse = (...args) => {
  try {
    return parse(...args);
  } catch (error) {
    if (!(error instanceof SyntaxError)) broke = error;
    throw error;
  }
};

/**
 * Reads what the call needs, and gives the answer at a size: 0 is the full one, each step half as much.
 */
type Tool = (request: unknown) => Promise<(halvings: number) => object>;

const tools: Record<string, Tool> = {
  get_entity: async (request) => {
    const at = await readEntity(store, request as GetEntityRequest);
    return (halvings) =>
      at({
        text: Math.max(100, LIMITS.text >> halvings),
        relations: Math.max(1, LIMITS.relations >> halvings),
        members: Math.max(1, LIMITS.members >> halvings),
      });
  },
  search_graph: async (request) => {
    const answer = await searchGraph(store, request as SearchGraphRequest);
    return (halvings) => {
      const kept = halvings === 0 ? answer.hits : answer.hits.slice(0, Math.max(1, answer.hits.length >> halvings));
      return kept.length < answer.hits.length ? { hits: kept, more: true as const } : answer;
    };
  },
  read_whiteboard: (request) => readWhiteboard(store, request as ReadWhiteboardRequest),
};

/** The call in hand, between its attempts. */
let sized: ((halvings: number) => object) | undefined;

Object.assign(globalThis, {
  /**
   * One tool call, its arguments already checked. The program asks again with one more halving while the
   * answer is too large to send; what is left out comes with the request for it, as for any long answer.
   * Only the first attempt reads.
   */
  answer: async (tool: string, request: string, halvings: number, lastEdit?: string) => {
    if (halvings === 0) {
      const run = Object.hasOwn(tools, tool) ? tools[tool] : undefined;
      if (!run) throw new Error(`Unknown tool: ${tool}`);
      sized = undefined; // what the last call read makes room for this one
      broke = undefined;
      sized = await run(JSON.parse(request));
    }
    const answer = sized!(halvings);
    if (broke) throw broke;
    return JSON.stringify({ ...answer, lastEdit }, cut);
  },
});
