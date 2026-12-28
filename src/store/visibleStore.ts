// What an agent may see of the database (docs/architecture/agent-access.md). Every row passes here on
// its way out of the backend: whatever is in the Trash has no title, text or block, so the app's own
// functions name it "in the Trash" wherever something living refers to it. A living entity's stored
// plainText may still hold such a name, so names that come from the text are derived again.

import { extractChips, rewriteChips, type ChipRef } from '../core/tiptap';
import type { BackendReader, EntityRow, StorageBackend } from './backend';
import { GraphStore } from './graphStore';
import { GraphTx } from './graphTx';
import type { IGraphStore } from './interface';
import { LinkNames } from './linkNames';
import { SqliteBackend, type SqliteTransport } from './tauriSqliteStore';

export const IN_THE_TRASH = 'in the Trash';

export type ReadingStore = Pick<IGraphStore, 'getEntity' | 'getRelations' | 'getEntityRelations'>;

const trashed = (row: EntityRow | null | undefined) => row?.deletedAt != null;

function blank(row: EntityRow): EntityRow {
  return { ...row, title: IN_THE_TRASH, content: '', plainText: IN_THE_TRASH, props: {}, linkTargets: [], hostId: null, parentId: null };
}

/** The rows with trashed ones blanked, and without the labels of chips that point at trashed ones. */
async function blanked(reader: BackendReader, rows: ReadonlyArray<EntityRow | null>): Promise<Array<EntityRow | null>> {
  const labelled = rows.filter((row): row is EntityRow => !!row && !trashed(row) && row.content.includes('"alias"'));
  const targets = [...new Set(labelled.flatMap((row) => extractChips(row.content).map((chip) => chip.targetId)))];
  const hidden = new Set((await reader.getEntities(targets)).filter((row) => trashed(row)).map((row) => row!.id));
  return rows.map((row) => {
    if (!row || trashed(row)) return row && blank(row);
    if (!labelled.includes(row)) return row;
    const unlabel = { alias: null } as Partial<ChipRef>;
    const patches = new Map(extractChips(row.content).flatMap((chip, i) => (hidden.has(chip.targetId) ? [[i, unlabel] as const] : [])));
    return { ...row, content: rewriteChips(row.content, patches) };
  });
}

/** The rows, with the text of each untitled one (which names it) derived from blanked rows only. */
async function named(source: BackendReader, rows: Array<EntityRow | null>): Promise<Array<EntityRow | null>> {
  const untitled = rows.flatMap((row) => (row && !row.title?.trim() ? [row.id] : []));
  if (untitled.length === 0) return rows;
  // Never committed: LinkNames buffers its writes here, and they are read back.
  const tx = new GraphTx(source);
  const chain = await tx.followNameLinks({ ids: untitled, known: [] });
  const all = await tx.getEntities(chain.map((link) => link.id));
  await new LinkNames(tx).deriveAll(all.filter((row) => row !== null));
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
      // A slot's block is part of the hidden entity too.
      const roles = rows.roles.map((role) => (hidden.has(role.targetId) ? { ...role, targetBlockId: null } : role));
      return { ...rows, entities, roles };
    },
  } as BackendReader;
}

/** The app's store over that view. It only reads: no staging, no init. */
export function visibleStore(transport: SqliteTransport): ReadingStore {
  const inner = new SqliteBackend(transport);
  const backend = {
    run: (attempt: Parameters<StorageBackend['run']>[0]) => inner.run((reader) => attempt(visibleReader(reader))),
  } as StorageBackend;
  return new GraphStore(backend, { staging: null });
}
