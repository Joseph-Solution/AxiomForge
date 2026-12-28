// What an agent may see of the database (docs/architecture/agent-access.md). Every row passes here on
// its way out of the backend: whatever is in the Trash has no title, text or block, so the app's own
// functions name it "in the Trash" wherever something living refers to it. A living entity's stored
// plainText may still hold such a name, so names that come from the text are derived again.

import { extractChips, rewriteChips, type ChipRef } from '../core/tiptap';
import type { Entity, EntityKind } from '../core/types';
import type { BackendReader, EntityRow, StorageBackend } from './backend';
import { GraphStore } from './graphStore';
import { GraphTx } from './graphTx';
import type { IGraphStore } from './interface';
import { LinkNames } from './linkNames';
import { toEntity } from './storeHelpers';
import { SqliteBackend, type SqliteTransport } from './tauriSqliteStore';

export const IN_THE_TRASH = 'in the Trash';

export interface RankedSearchQuery {
  terms: readonly string[];
  phrase?: string;
  kind?: EntityKind;
  limit: number;
}

export interface RankedSearchResult {
  ids: string[];
  sizes: number[];
  idfs: number[];
  more: boolean;
}

export type ReadingStore = Pick<IGraphStore, 'getEntity' | 'getRelations' | 'getEntityRelations' | 'listViews' | 'getBoard'> & {
  getEntities(ids: readonly string[]): Promise<Array<Entity | null>>;
  searchRanked(query: RankedSearchQuery): Promise<RankedSearchResult>;
};

const trashed = (row: { deletedAt?: number | null } | null | undefined) => row?.deletedAt != null;

function blank(row: EntityRow): EntityRow {
  return { ...row, title: IN_THE_TRASH, content: '', plainText: IN_THE_TRASH, props: {}, linkTargets: [], hostId: null, parentId: null };
}

/** The rows with trashed ones blanked, and without the labels of chips that point at trashed ones. */
async function blanked(reader: BackendReader, rows: ReadonlyArray<EntityRow | null>): Promise<Array<EntityRow | null>> {
  const chips = rows.map((row) => (row && !trashed(row) ? extractChips(row.content) : []));
  const targets = [...new Set(chips.flat().map((chip) => chip.targetId))];
  const hidden = new Set((await reader.getEntities(targets)).filter((row) => trashed(row)).map((row) => row!.id));
  return rows.map((row, at) => {
    if (!row || trashed(row)) return row && blank(row);
    const unlabel = { alias: null } as Partial<ChipRef>;
    const patches = new Map(chips[at].flatMap((chip, i) => (hidden.has(chip.targetId) ? [[i, unlabel] as const] : [])));
    return { ...row, content: rewriteChips(row.content, patches) };
  });
}

/**
 * The rows, with the text of each untitled one (which names it) derived from blanked rows only. What
 * it is named after is read from the chips themselves: an old database's index of links may be empty.
 */
async function named(source: BackendReader, rows: Array<EntityRow | null>): Promise<Array<EntityRow | null>> {
  const untitled = rows.flatMap((row) => (row && !row.title?.trim() ? [row.id] : []));
  if (untitled.length === 0) return rows;
  // Never committed: LinkNames buffers its writes here, and they are read back.
  const tx = new GraphTx(source);
  const chain = new Map<string, EntityRow>();
  for (let ids = untitled; ids.length > 0; ) {
    const found = (await tx.getEntities(ids)).filter((row) => row !== null);
    for (const row of found) chain.set(row.id, row);
    const next = found.flatMap((row) => (row.title?.trim() ? [] : extractChips(row.content).map((chip) => chip.targetId)));
    ids = [...new Set(next)].filter((id) => id && !chain.has(id));
  }
  await new LinkNames(tx).deriveAll([...chain.values()]);
  const derived = await tx.getEntities(untitled);
  const byId = new Map(untitled.map((id, i) => [id, derived[i]]));
  return rows.map((row) => row && (byId.get(row.id) ?? row));
}

/** Only the reads a ReadStore answers (src-tauri/store/src/read.rs); any other one is a TypeError. */
function visibleReader(reader: BackendReader): BackendReader {
  const source = {
    getEntities: async (ids: readonly string[]) => blanked(reader, await reader.getEntities(ids)),
    followNameLinks: reader.followNameLinks.bind(reader),
  } as BackendReader;
  return {
    followNameLinks: source.followNameLinks,
    getEntities: async (ids: readonly string[]) => named(source, await source.getEntities(ids)),
    queryRelations: async (query: Parameters<BackendReader['queryRelations']>[0]) => {
      const rows = await reader.queryRelations(query);
      const hidden = new Set(rows.entities.filter(trashed).map((row) => row.id));
      const entities = (await named(source, await blanked(reader, rows.entities))) as EntityRow[];
      // A hidden relation has no slots, and a slot's block is part of the hidden entity too.
      const roles = rows.roles.filter((role) => !hidden.has(role.relationId)).map((role) => (hidden.has(role.targetId) ? { ...role, targetBlockId: null } : role));
      return { ...rows, entities, roles };
    },
    listViews: reader.listViews.bind(reader),
    queryBoard: async (query: Parameters<BackendReader['queryBoard']>[0]) => {
      const rows = await reader.queryBoard(query);
      const entities = rows.entities.map(({ id, kind, linkOrigin, updatedAt, deletedAt }) => ({ id, kind, linkOrigin, updatedAt, deletedAt, plainText: '' }));
      return { ...rows, entities };
    },
  } as BackendReader;
}

/** The app's store over that view. It only reads: no staging, no init. */
export function visibleStore(transport: SqliteTransport): ReadingStore {
  const inner = new SqliteBackend(transport);
  const backend = {
    run: (attempt: Parameters<StorageBackend['run']>[0]) => inner.run((reader) => attempt(visibleReader(reader))),
  } as StorageBackend;
  const store = new GraphStore(backend, { staging: null });
  return {
    getEntity: (id) => store.getEntity(id),
    getRelations: (ids) => store.getRelations(ids),
    getEntityRelations: (id) => store.getEntityRelations(id),
    getEntities: (ids) =>
      ids.length === 0
        ? Promise.resolve([])
        : inner.run(async (reader) => ({
            result: (await visibleReader(reader).getEntities(ids)).map((row) => (row ? toEntity(row) : null)),
            writes: null,
          })),
    searchRanked: async (query) => {
      const reply = await transport.call({ op: 'searchRanked', ...query });
      if (!reply.ok) throw new Error(`SQLite store: ${'error' in reply ? reply.error : 'unexpected conflict'}`);
      return reply.data as RankedSearchResult;
    },
    listViews: () => store.listViews(),
    getBoard: (id) => store.getBoard(id),
  };
}
