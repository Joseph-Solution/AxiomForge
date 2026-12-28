// What the reader program runs (src-tauri/reader), bundled by scripts/build-reader.ts. The program
// defines `__read`, the only way out: one request to its read-only store, and the reply.

import './noIds';
import { getEntity, LIMITS, type GetEntityRequest } from './getEntity';
import { visibleStore } from '../store/visibleStore';

declare const __read: (request: string) => string;

const store = visibleStore({ call: async (request) => JSON.parse(__read(JSON.stringify(request))) });
const full = { ...LIMITS };

/** Names and roles have no length of their own, so an answer cuts them. */
const cut = (key: string, value: unknown) =>
  (key === 'name' || key === 'role') && typeof value === 'string' && value.length > 500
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

Object.assign(globalThis, {
  /**
   * One get_entity, its arguments already checked. The program asks again with one more halving while the
   * answer is too large to send; what is left out comes with the request for it, as for any long answer.
   */
  answer: async (request: string, halvings: number, lastEdit?: string) => {
    LIMITS.text = Math.max(100, full.text >> halvings);
    LIMITS.relations = Math.max(1, full.relations >> halvings);
    LIMITS.members = Math.max(1, full.members >> halvings);
    const asked: GetEntityRequest = JSON.parse(request);
    broke = undefined;
    const answer = await getEntity(store, asked);
    if (broke) throw broke;
    return JSON.stringify({ ...answer, lastEdit }, cut);
  },
});
