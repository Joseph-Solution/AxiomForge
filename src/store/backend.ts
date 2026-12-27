// Storage backends under the shared graph rules (GraphStore). A backend only stores rows: it answers
// primitive reads and commits a whole write set atomically. Every graph rule lives in graphStore.ts
// and the modules it calls (bodyWrites.ts, cascades.ts, folderWrites.ts, …).
// Keep in sync with docs/architecture/store-api.md (Storage backends) and decision #48.

import { nameLine, NAME_LINE_MAX } from '../core/tiptap';
import type { Entity, EntityKind, Folder, LinkOrigin, RelationRole, View, ViewPlacement } from '../core/types';
import type { DateRange, EntityFolderQuery, SearchIn } from './interface';
import type { DeleteCause } from './lifecycle';

/** Stored entity row: the domain Entity plus store-internal columns. */
export interface EntityRow extends Entity {
  /**
   * Derived from `content` by the graph rules: chips read as their targets' names (link names,
   * docs/architecture/linking.md). Used for search and display names; shown on Entity, read-only.
   */
  plainText: string;
  deleteCause: DeleteCause | null;
  /**
   * Relations made from a `[[ ]]` chip: the entity whose body holds the chip, i.e. which body owns
   * the link (keeps it, restores it, or auto-deletes it with the chip). Never derived from role
   * names, which the user may rename. null for relations made in the Inspector or the API.
   */
  hostId?: string | null;
  /**
   * The ids the body's chips point at (unique, sorted), derived with plainText. Indexed, so the
   * bodies that link to a renamed entity are one query, whatever happened to their links' slots.
   * Absent on rows no body rule has derived yet: read as none.
   */
  linkTargets?: string[];
  /**
   * The order of the call that last wrote the title (StagedLayout.nextStamp), across windows and
   * reloads: a staged title is written only over a lower one (decision #102). Absent: 0, older than
   * anything staged.
   */
  titleStamp?: number;
}

export type EntityQuery =
  | { all: true }
  | { kind: EntityKind }
  | { hostId: string }
  | { deleteCause: DeleteCause }
  /** Bodies whose linkTargets include any of these ids, each once. */
  | { linkTargetIds: readonly string[] };

/** The note list and `[[` search (IGraphStore.listEntities), answered by the backend. */
export interface ListQuery {
  kind?: EntityKind;
  includeDeleted: boolean;
  /** Lowercased; every one must appear in the lowercased title or body text. */
  terms: string[];
}
export interface SummaryQuery extends Omit<ListQuery, 'includeDeleted'> {
  /** Leave out bare links (inline links, and explicit unnamed 2-slot source/target links to a whole note or relation). */
  skipBareLinks?: boolean;
  /** Where the terms must appear; unset: in the title or the text, each in either. */
  searchIn?: SearchIn;
  dates?: DateRange;
  /** Answer each row's plainText too, as `text`. */
  withText?: boolean;
}

/** What a summary (EntitySummary) is made from. */
export interface SummaryRow {
  id: string;
  kind: EntityKind;
  title?: string | null;
  /** The first line of plainText, at most NAME_LINE_MAX characters. Left out when the title is the name. */
  firstLine?: string | null;
  /** With `withText` only. */
  text?: string;
  createdAt: number;
  updatedAt: number;
  pinnedAt?: number | null;
  folderId?: string | null;
}

/** Which folder an entity is in (null: none): what moving it writes, without the rest of its row. */
export interface EntityFolder {
  id: string;
  folderId: string | null;
}

/**
 * What names lead to (docs/architecture/linking.md#link-names): the untitled entities among `ids`, and
 * every untitled one reached from them through the chips of untitled ones, deleted ones too. `known`
 * are neither answered nor followed: the caller knows where they lead, or wrote them in this call.
 */
export interface NameLinksQuery {
  ids: readonly string[];
  known: readonly string[];
}

/** An untitled entity's stored linkTargets. */
export interface NameLinks {
  id: string;
  targets: string[];
}

export type RoleQuery = { relationId: string } | { targetId: string };

/** These relations (deleted ones too), or the active relations with a slot on any of these members. */
export type RelationQuery = { ids: readonly string[] } | { memberIds: readonly string[] };

/** Relations with everything needed to show them. Each row once, in any order. */
export interface RelationRows {
  /** The ids of the relations found. */
  relationIds: string[];
  /** Every slot of those relations. */
  roles: RelationRole[];
  /** The relations and their members, deleted members too. */
  entities: EntityRow[];
}

/**
 * A whiteboard: its placements, and what it shows (T1.11). The relations found are the active ones
 * placed on it, the active ones with a slot on an active placed entity, then, `depth` times over, the
 * active ones with a slot on a relation found the step before that wasn't asked about yet.
 */
export interface BoardQuery {
  viewId: string;
  depth: number;
}

/** What a board shows of an entity (BoardEntity). Of its text only the start, so a board of long notes loads like one of short ones. */
export interface BoardEntityRow {
  id: string;
  kind: EntityKind;
  title?: string | null;
  linkOrigin?: LinkOrigin | null;
  updatedAt: number;
  deletedAt?: number | null;
  /** boardText(plainText). */
  plainText: string;
  /** Only for a member one of whose blocks a relation placed on the board points at: that relation may be named after the block. */
  content?: string | null;
}

/** A board's rows: its placements, the relations found with all their slots, and the rows of the placed entities (deleted ones too), those relations and their members. */
export interface BoardRows {
  placements: ViewPlacement[];
  relationIds: string[];
  roles: RelationRole[];
  entities: BoardEntityRow[];
}

/**
 * The last call that landed for a card, on one board: StagedLayout.nextStamp. A staged call is
 * replayed only over an older one. Kept when the card is taken off the board, gone with its entity,
 * and never in a backup.
 */
export interface PlacementStamp {
  viewId: string;
  entityId: string;
  stamp: number;
}

/** Every stored row but meta and placement stamps: what a backup is made from. */
export interface GraphRows {
  entities: EntityRow[];
  roles: RelationRole[];
  views: View[];
  placements: ViewPlacement[];
  /** Deleted ones too. */
  folders: Folder[];
}

/** Primitive reads. Rows may come back in any order; the rules layer sorts what it shows. */
export interface BackendReader {
  getEntities(ids: readonly string[]): Promise<Array<EntityRow | null>>;
  queryEntities(query: EntityQuery): Promise<EntityRow[]>;
  /** Which of these ids are stored entities, deleted ones too, without reading the entities. */
  getExistingIds(ids: readonly string[]): Promise<string[]>;
  /** One request however far the names lead. Ids only: no body, title or text. */
  followNameLinks(query: NameLinksQuery): Promise<NameLinks[]>;
  /**
   * Matching entities, newest `updatedAt` first (ties: id descending), without the store-internal
   * columns. The backend filters, so only matching rows cross IPC. Read-only calls only.
   */
  listEntities(query: ListQuery): Promise<Entity[]>;
  /** The same rows and order as listEntities (active ones only), without their bodies. Read-only calls only. */
  listSummaries(query: SummaryQuery): Promise<SummaryRow[]>;
  getRole(id: string): Promise<RelationRole | null>;
  queryRoles(query: RoleQuery): Promise<RelationRole[]>;
  /**
   * One request however many relations there are. On desktop, a read made of several requests starts
   * over whenever a save lands between two of them. Read-only calls only.
   */
  queryRelations(query: RelationQuery): Promise<RelationRows>;
  /** A whiteboard and everything it shows, in one request however many cards it has. Read-only calls only. */
  queryBoard(query: BoardQuery): Promise<BoardRows>;
  listViews(): Promise<View[]>;
  /** Every folder, deleted ones too (there are few, and they have no bodies). */
  listFolders(): Promise<Folder[]>;
  /** Which folder each entity asked about is in (deleted ones too; unknown ids are left out), without its body, title or text. */
  entityFolders(query: EntityFolderQuery): Promise<EntityFolder[]>;
  /** These entities' placements on one view, in the order asked; null = not placed. One request however many there are. */
  getPlacements(viewId: string, entityIds: readonly string[]): Promise<Array<ViewPlacement | null>>;
  queryPlacements(viewId: string): Promise<ViewPlacement[]>;
  /** The PlacementStamp of each, in the order asked; 0 = none. */
  getPlacementStamps(viewId: string, entityIds: readonly string[]): Promise<number[]>;
  /** The whole graph, in one request. Not after a write of the same call. */
  readAll(): Promise<GraphRows>;
  /** A store meta value (e.g. which derivation rule the stored rows follow), or null if unset. */
  getMeta(key: string): Promise<number | null>;
}

/** The final state of every row a store call wrote. A backend applies it all or nothing. */
export interface WriteSet {
  entities: EntityRow[]; // upserts (a soft delete is one too)
  deletedEntities: string[]; // permanent deletes (purgeEntities), placement stamps too; applied last
  roles: RelationRole[]; // upserts
  deletedRoles: string[];
  views: View[]; // upserts
  deletedViews: string[]; // restoring a backup replaces the seeded whiteboard; applied after the placements
  placements: ViewPlacement[]; // upserts
  deletedPlacements: Array<[viewId: string, entityId: string]>;
  placementStamps: PlacementStamp[]; // upserts
  meta: Array<{ key: string; value: number }>; // upserts
  folders: Folder[]; // upserts (a delete is one too)
  deletedFolders: string[]; // permanent deletes: only restoring a backup, which replaces them all
  /** Entities moved to another folder, whose rows aren't in `entities`: only that column changes. Applied after `entities`. */
  entityFolders: EntityFolder[];
}

/** What one attempt of a store call returns to its backend. */
export interface Attempt<T> {
  result: T;
  /** null when the call only read. */
  writes: WriteSet | null;
}

export interface StorageBackend {
  open(): Promise<void>;
  close(): void;
  /**
   * Run `attempt` against a consistent snapshot and commit its writes atomically, only if what it
   * read is still current. On a conflict the backend runs `attempt` again from scratch, so it must
   * have no side effects beyond its return value. An error thrown by `attempt` commits nothing.
   */
  run<T>(attempt: (reader: BackendReader) => Promise<Attempt<T>>): Promise<T>;
  /**
   * A UI setting's stored JSON text, or null (IGraphStore.getUiState). Outside the graph: not read
   * or written by `run`, not in a backup.
   */
  getUiState(key: string): Promise<string | null>;
  /**
   * Store a UI setting's JSON text and stamp, on its own: it never waits for `run`'s writes, and
   * never changes what `run` sees as current, so it can't make a graph write start over. `ifNewer`:
   * only over a lower stamp (0 for one stored before stamps), checked in the transaction that writes.
   */
  setUiState(key: string, value: string, stamp: number, options?: { ifNewer: boolean }): Promise<void>;
}

export function isEmptyWriteSet(writes: WriteSet): boolean {
  return (
    writes.entities.length === 0 &&
    writes.deletedEntities.length === 0 &&
    writes.roles.length === 0 &&
    writes.deletedRoles.length === 0 &&
    writes.views.length === 0 &&
    writes.deletedViews.length === 0 &&
    writes.placements.length === 0 &&
    writes.deletedPlacements.length === 0 &&
    writes.placementStamps.length === 0 &&
    writes.meta.length === 0 &&
    writes.folders.length === 0 &&
    writes.deletedFolders.length === 0 &&
    writes.entityFolders.length === 0
  );
}

/** ListQuery over rows already in memory (IndexedDB). The Rust store does the same in SQL + Rust. */
export function filterListed(rows: readonly EntityRow[], query: ListQuery & Pick<SummaryQuery, 'searchIn' | 'dates'>): EntityRow[] {
  return rows
    .filter((row) => (!query.kind || row.kind === query.kind) && (query.includeDeleted || row.deletedAt == null) && inDates(row, query.dates))
    .filter((row) => query.terms.length === 0 || holdsTerms(searchedText(row, query.searchIn), query.terms))
    .sort(newestFirst);
}

export const holdsTerms = (text: string, terms: readonly string[]) => {
  const haystack = text.toLowerCase();
  return terms.every((term) => haystack.includes(term));
};

function searchedText({ title, plainText }: EntityRow, searchIn?: SearchIn): string {
  if (searchIn === 'text') return plainText;
  if (searchIn === 'title') return title?.trim() ? title : nameLine(plainText);
  return `${title ?? ''}\n${plainText}`;
}

export function inDates(row: { createdAt: number; updatedAt: number }, dates?: DateRange): boolean {
  if (!dates) return true;
  const date = dates.by === 'created' ? row.createdAt : row.updatedAt;
  return date >= (dates.from ?? -Infinity) && date < (dates.before ?? Infinity);
}

export function newestFirst(a: { id: string; updatedAt: number }, b: { id: string; updatedAt: number }): number {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** How much of an entity's text a board gets: the first line, as a name is cut, and as much of the rest. The Rust store cuts it the same way. */
export function boardText(plainText: string): string {
  const end = plainText.indexOf('\n');
  const rest = end === -1 ? '' : plainText.slice(end + 1, end + 1 + NAME_LINE_MAX * 2);
  return rest === '' ? nameLine(plainText) : `${nameLine(plainText)}\n${Array.from(rest).slice(0, NAME_LINE_MAX).join('')}`;
}

export function toBoardEntityRow({ id, kind, title, linkOrigin, updatedAt, deletedAt, plainText, content }: EntityRow, withContent: boolean): BoardEntityRow {
  return { id, kind, title, linkOrigin, updatedAt, deletedAt, plainText: boardText(plainText), ...(withContent ? { content } : {}) };
}

export function toSummaryRow({ id, kind, title, plainText, createdAt, updatedAt, pinnedAt, folderId }: EntityRow): SummaryRow {
  const dates = { createdAt, updatedAt, pinnedAt: pinnedAt ?? null, folderId: folderId ?? null };
  return title?.trim() ? { id, kind, title, ...dates } : { id, kind, firstLine: nameLine(plainText), ...dates };
}
