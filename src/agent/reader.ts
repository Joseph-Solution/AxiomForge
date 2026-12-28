// What the reader program runs (src-tauri/reader), bundled by scripts/build-reader.ts. The program
// defines `__read`, the only way out: one request to its read-only store, and the reply.

import './noIds';
import { getEntity, type GetEntityRequest } from './getEntity';
import { visibleStore } from '../store/visibleStore';

declare const __read: (request: string) => string;

const store = visibleStore({ call: async (request) => JSON.parse(__read(JSON.stringify(request))) });

Object.assign(globalThis, {
  /** One line in, its answer out. */
  answer: async (line: string) => JSON.stringify(await getEntity(store, JSON.parse(line) as GetEntityRequest)),
});
