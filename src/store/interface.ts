// IGraphStore: the sole data boundary for UI, editor, and canvas code.
// Keep in sync with docs/architecture/store-api.md and lifecycle-rules.md.

import type { Entity, EntityKind, EntityPatch, EntitySummary, Folder, RelationRole, View, ViewPlacement } from '../core/types';
import type { BlockPlace } from '../core/blockMove';
import type { BlockEdit } from '../core/chipEdits';
import type { JSONNode } from '../core/tiptap';
import type { GraphBackup } from './backup';

/** Title of the whiteboard `init()` seeds when none exists. Every adapter seeds the same one. */
export const DEFAULT_WHITEBOARD_TITLE = 'Default Whiteboard';

/** The entity has no row: never saved, or deleted permanently (`purgeEntities`), maybe in another window. */
export class EntityNotFoundError extends Error {
  constructor(id: string) {
    super(`Entity not found: ${id}`);
    this.name = 'EntityNotFoundError';
  }
}

export interface RoleWithTarget<E = Entity> extends RelationRole {
  target: E | null; // null if the target row no longer exists
  active: boolean; // target exists and is not soft-deleted
}

export interface EntityRelationsResult<E = Entity> {
  relation: E;
  roles: RoleWithTarget<E>[];
}

/**
 * An entity as a whiteboard shows it. The board is read again after every write, so no body comes
 * with it: not an Entity, and never to be saved as one.
 */
export interface BoardEntity extends Pick<Entity, 'id' | 'kind' | 'title' | 'linkOrigin' | 'updatedAt' | 'deletedAt'> {
  /** The start of its text: the first line and what follows it, each cut at 300 characters. */
  plainText: string;
  /** Only for a member one of whose blocks a relation placed on the board points at (the relation may be named after it). */
  content?: string;
}

/** A value JSON can hold: what a UI setting is kept as (`IGraphStore.setUiState`). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** What a whiteboard shows: `IGraphStore.getBoard` (docs/architecture/canvas.md#loading-a-board). */
export interface BoardContents {
  /** Every placement of the view, hidden ones too, by entity id. */
  placements: ViewPlacement[];
  /** The placed entities that are active, by id. */
  entities: BoardEntity[];
  /**
   * Each relation it shows, once, newest first: the active ones placed on it or with a slot on a
   * placed entity, and those about them, a few levels deep (automatic hubs).
   */
  relations: EntityRelationsResult<BoardEntity>[];
}

export interface ListEntitiesFilter {
  kind?: EntityKind;
  /** Case-insensitive; every whitespace-separated term must appear in the title or body text. */
  search?: string;
  includeDeleted?: boolean;
}

export interface ListSummariesFilter extends Pick<ListEntitiesFilter, 'kind' | 'search'> {
  /** Leave out bare links (decision #80, #152): inline `[[ ]]` links and unnamed 2-slot source/target relations. */
  skipBareLinks?: boolean;
  /** Where `search` looks; unset: in both. An untitled entity's first line is its title, and its text too. */
  searchIn?: SearchIn;
  dates?: DateRange;
}

export type SearchIn = 'title' | 'text';

/** Entities last edited, or created, from `from` on and before `before` (milliseconds; either may be left out). */
export interface DateRange {
  by: 'edited' | 'created';
  from?: number;
  before?: number;
}

/** What a pattern is matched against: an entity's title, or the first line it is named after, and its text. */
export interface SummaryText extends EntitySummary {
  title: string;
  text: string;
}

export interface CreateNoteInput {
  /** Defaults to a new ULID; one already in use throws StateChangedError. */
  id?: string;
  title?: string;
  /** The folder it is made in, in the same write. One that is deleted or missing throws StateChangedError, and nothing is written. */
  folderId?: string | null;
  /**
   * Its card on a board, in the same write: the card's top left corner. A view that doesn't exist throws
   * StateChangedError, a place that is not a finite number an Error, and nothing is written.
   */
  placement?: { viewId: string; x: number; y: number };
}

export interface CreateRelationInput {
  title?: string;
  content?: string;
  props?: Record<string, unknown>;
  roles?: Array<{ targetId: string; targetBlockId?: string | null; roleName: string; sortOrder?: number }>;
}

/** A link drawn between two note cards on a board (decision #153). */
export interface CreateDrawnLinkInput { id?: string; viewId: string; sourceId: string; targetId: string; }
export interface DrawnLinkResult { relation: Entity; created: boolean; }

export interface CreateBinaryLinkOptions {
  /** Relation id to use (the editor mints it so the chip can be inserted before the write lands). */
  id?: string;
  /** A non-blank label becomes the relation title, so the link is born 'explicit'. */
  label?: string;
  /** The block of the target the link points at (its `blockId`); unset = the whole target. */
  targetBlockId?: string | null;
}

/**
 * An edit the editor has not saved yet, staged when the page or window is going away. Each field
 * is replayed on the next `init()`: `title` over an older one only, `content` with `saveContent`.
 */
export interface StagedEdit {
  entityId: string;
  title?: string;
  /** For `title`: when it was edited (PatchOptions.titleStamp). Unset: now. */
  titleStamp?: number;
  content?: string;
  /** For `content`: the body versions it was made from, as for `saveContent` (SaveContentOptions). */
  baseVersions?: readonly string[];
}

export interface PatchOptions {
  /**
   * For `title`: the edit's stamp (`editStamp`), taken when the user made it and given with every
   * attempt to save it. If a later edit of the title has landed, of any window, that one stays, and
   * the entity returned has it. Unset: an edit made now.
   */
  titleStamp?: number;
}

/**
 * How a body save checks that it was made from the body still stored (docs/architecture/store-api.md#stale-saves).
 */
export interface SaveContentOptions {
  /**
   * The versions (`contentVersion`) of the stored body this one was made from: the one the editor
   * loaded or last saved, and any of its own saves whose outcome it hasn't heard yet. If the stored
   * body is none of them, and differs from this one, another window saved it meanwhile: the stored
   * body is kept, and this one is saved as a new note (a conflict copy). Unset: no check.
   */
  baseVersions?: readonly string[];
  /**
   * For an editor: if the entity was deleted permanently (in another window) while being edited, keep
   * the text by saving it as a note under the same id, with this title. Unset: EntityNotFoundError.
   */
  recreateAs?: { title?: string };
}

/**
 * Why `moveBlocks` moved nothing, in words for the user (the note changed elsewhere, the target is in
 * the Trash, …). Nothing was written.
 */
export class MoveBlocksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoveBlocksError';
  }
}

/**
 * What an undo or redo expects to find (docs/architecture/undo.md): every id `'active'`, or every id
 * `'deleted'` (in the Trash, or gone with something in it). Checked in the same write, so a change
 * made meanwhile, in another window or the Trash, is never overwritten: the call throws
 * StateChangedError and writes nothing.
 */
export interface StateCheck {
  expect?: 'active' | 'deleted';
}

export interface DeleteEntityOptions extends StateCheck {
  /** StateChangedError unless the relation has this many slots. */
  slots?: number;
}

/** A StateCheck failed: these ids are not as the undo or redo expects (or are gone). Nothing was written. */
export class StateChangedError extends Error {
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super(`Changed since: ${ids.join(', ')}`);
    this.name = 'StateChangedError';
    this.ids = ids;
  }
}

/** Blocks the editor takes out of one body, for the end of another (docs/architecture/store-api.md#moving-blocks). */
export interface MoveBlocksInput {
  fromId: string;
  toId: string;
  /** The blocks, in order, as nodes that can stand at the top of a body (a list item comes in its list). */
  blocks: readonly JSONNode[];
  /** `fromId`'s body without them. */
  fromContent: string;
  /**
   * The versions of `fromId`'s stored body that `fromContent` was made from, as for saveContent. If
   * the stored body is none of them (another window saved it), nothing moves: MoveBlocksError.
   */
  baseVersions: readonly string[];
}

export interface MoveBlocksResult {
  /** The bodies as stored now. */
  fromContent: string;
  toContent: string;
  /** What undoes it (relocateBlocks): the moved blocks' ids, and where they were in `fromId`. */
  blockIds: string[];
  place: BlockPlace;
}

/** Moved blocks put back, or moved again (docs/architecture/undo.md#moved-blocks). */
export interface RelocateBlocksInput {
  /** The note they are in now. */
  fromId: string;
  toId: string;
  /** From moveBlocks. */
  blockIds: readonly string[];
  /** Where in `toId`: what moveBlocks, or the relocateBlocks before this one, returned. */
  place: BlockPlace;
}

export type GraphChangeListener =(changedIds: ReadonlySet<string>) => void;

export interface LinkRoleInput {
  relationId: string;
  targetId: string;
  targetBlockId?: string | null; // null (default) = whole entity; set = one block inside it
  roleName: string;
  sortOrder?: number; // Defaults to (max existing sortOrder + 1)
  id?: string; // Defaults to a new ULID; one already in use throws StateChangedError
  /**
   * Put back a slot whose member is soft-deleted (undoing `unlinkRole`): the slot returns inactive
   * and the member stays deleted. Default: the member must be active.
   */
  allowDeletedTarget?: boolean;
  /**
   * An undo or redo putting a slot back (docs/architecture/undo.md). A relation its removal
   * auto-deleted comes back with it, in the same write. Anything else not as expected throws
   * StateChangedError, and nothing is written: the relation deleted by the user or for good, the
   * member gone (or in the Trash, without `allowDeletedTarget`).
   */
  undoing?: boolean;
  /**
   * The member is a new note, made in the same write under `targetId`, with this title. An id already
   * in use throws StateChangedError.
   */
  newTarget?: { title: string };
  /**
   * With `undoing`, the redo of an addition that made its member (`newTarget`): a member in the
   * Trash comes back in the same write, as restoreEntity does. One that is active is left as it is.
   */
  restoreTarget?: boolean;
  /**
   * The member is added once: if it has a slot for the whole entity already, under whatever role, that slot is
   * returned and nothing is written. For a user's own addition; not to be combined with `undoing` or `restoreTarget`. A relation or member that
   * has gone is refused with StateChangedError.
   */
  keepExisting?: boolean;
}

/** What an undo or redo of a slot expects to find (docs/architecture/undo.md), as StateCheck does for entities. */
export interface RoleCheck {
  /**
   * `'present'`: the slot exists; `{ roleName }`: it exists, in an active relation, with this name, and with the
   * member and block given (`targetBlockId` null: the whole entity).
   */
  expect?: 'present' | { roleName: string; targetId?: string; targetBlockId?: string | null };
}

export interface SetPinnedOptions {
  /** An undo or redo: an entity that already is so, or isn't active, throws StateChangedError. */
  undoing?: boolean;
}

/** Where the entities this asks about are: by id, or every one in these folders. */
export type EntityFolderQuery = { ids: readonly string[] } | { folderIds: readonly string[] };

/** What a folder call can't do, in words for the user: a blank name, a folder into itself. Nothing was written. */
export class FolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FolderError';
  }
}

export interface CreateFolderInput {
  /** Defaults to a new ULID; one already in use throws StateChangedError. */
  id?: string;
  name: string;
  /** The folder it goes in; null or left out: the top level. */
  parentId?: string | null;
}

export interface RenameFolderOptions {
  /** An undo or redo: the name it must have now, else StateChangedError. */
  expect?: string;
}

/** An entity or a folder to put in a folder (docs/architecture/store-api.md#folders). */
export interface FolderMove {
  /** An entity's id, or a folder's. */
  id: string;
  /** null: the top level. */
  folderId: string | null;
  /** An undo or redo: the folder it must be in now (null: none), else StateChangedError. Left out: no check. */
  expect?: string | null;
}

/** Something a folder delete moved up: what an undo puts back. */
export interface FolderMoved {
  /** An entity's id, or a folder's. */
  id: string;
  /** The deleted folder it was in. */
  from: string;
  /** Where it went: the nearest folder above that wasn't deleted with it, or null for the top level. */
  to: string | null;
}

export interface DeleteEntitiesOptions extends StateCheck {
  /** Folders deleted in the same write, as by deleteFolders: the undo of an import that made them. */
  folders?: readonly string[];
}

export interface RestoreEntityOptions extends StateCheck {
  /** Entities that must be active for the restore to proceed, else StateChangedError. */
  active?: readonly string[];
}

export interface RestoreEntitiesOptions extends RestoreEntityOptions {
  /** Folders brought back in the same write, as by restoreFolders: the redo of such an import. */
  folders?: readonly string[];
  /** What deleteEntities returned. */
  moved?: readonly FolderMoved[];
}

/** One placement in a setPlacements call (docs/architecture/store-api.md#card-placements-and-view-settings). */
export interface PlacementWrite {
  entityId: string;
  /** Saved (its `viewId` and `entityId` are the call's), or removed with `null`. */
  placement: ViewPlacement | null;
  /**
   * An undo or redo (docs/architecture/undo.md): the placement that must be stored now, `null` for
   * none. Left out: no check. Anything else, or a member gone for good, throws StateChangedError.
   */
  expect?: ViewPlacement | null;
  /**
   * Left out: `placement` is written whole. Else only these parts of it are taken (and compared with
   * `expect`) over the stored card, and the rest stays. Ignored for a removal.
   */
  only?: readonly PlacementPart[];
  /**
   * With `only`: the write puts the card on the board, so one that isn't stored there is written whole.
   * Left out, the write changes a card: one that isn't stored there throws StateChangedError.
   */
  adds?: boolean;
}

/** What a placement holds: where (`x`, `y`), how large (`width`, `height`) and how it looks (`styleJson`). */
export type PlacementPart = 'at' | 'size' | 'style';

export interface UnlinkRoleOptions extends RoleCheck {
  /**
   * Undoing the slot's addition: the relation is left as it was before it, so it is not
   * auto-deleted when no member is left (a new relation with its only member taken back).
   */
  undoingAdd?: boolean;
  /**
   * The member goes to the Trash in the same write, as deleteEntity does: the undo of an addition that
   * made it (LinkRoleInput.newTarget). One that isn't active is left as it is.
   */
  deleteTarget?: boolean;
}

/** Why a member can't be changed as asked, in words for the user. Nothing was written. */
export class MemberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemberError';
  }
}

export interface SwapMemberInput {
  targetId: string;
  targetBlockId?: string | null;
  /** Make the note `targetId` with this title, in the same write. An id in use throws StateChangedError. */
  newTarget?: { title: string };
}

/** For an undo or redo (docs/architecture/undo.md). */
export interface SwapMemberOptions {
  /** What the slot must point at now. */
  expect?: Pick<SwapMemberInput, 'targetId' | 'targetBlockId'>;
  /** The member may be in the Trash, and comes back inactive. Never for a bare link, which needs both ends. */
  allowDeletedTarget?: boolean;
  /** What the slot pointed at goes to the Trash: the note a swap made. */
  deleteReplaced?: boolean;
  /** `targetId` comes back from the Trash first. */
  restoreTarget?: boolean;
}

export interface SwappedMember {
  /** The slot as it was. */
  replaced: RelationRole;
  /** The note whose text changed: the one with the `[[ ]]` that shows this member. */
  hostId: string | null;
}

/** What removeLink took out, for restoreLink. */
export interface RemovedLink {
  relationId: string;
  /** The note its chip was in; null when no text showed it. */
  hostId: string | null;
  edits: BlockEdit[];
}

/** Editable fields of a role slot. A non-source/target role name upgrades an inline link. */
export type RolePatch = Partial<Pick<RelationRole, 'roleName' | 'sortOrder' | 'targetBlockId'>>;

export interface ChipRemap {
  occurrence: number; // Index of the chip in document order (among all chips)
  /**
   * Index among the chips that carry `from`, in document order. The editor patches the nth chip
   * with `from`, which stays correct even if the user edited elsewhere while the save was in flight.
   */
  nth: number;
  from: string; // relationId the chip carried
  to: string; // relationId it now binds to
}

export interface SaveContentResult {
  content: string; // Persisted content (chip attrs rewritten for remapped chips)
  remapped: ChipRemap[];
  created: string[]; // Relations created for pasted/duplicated/missing chips
  /** Chip restores still active after pruning and cascades, in restoration order. */
  restored: string[];
  softDeleted: string[]; // Bare links soft-deleted because their chip was removed
  /** Non-empty chip IDs left unbound after pruning and cascades, once each in first-occurrence document order. */
  unresolved: string[];
  /**
   * Set when the save was stale (SaveContentOptions.baseVersions): the new note that holds this
   * save's body. `content` is then the body still stored for the entity, `remapped` is empty, and
   * `created` / `unresolved` describe the copy's links.
   */
  conflictCopyId?: string;
  /** Set when the entity was gone and this save brought it back as a note (SaveContentOptions.recreateAs). */
  recreated?: true;
}

/** A note or relation read from a file. Its id is new (newId), and so are the ids of the links its chips carry. */
export type ImportedEntity = Pick<Entity, 'id' | 'kind' | 'title' | 'content' | 'props' | 'createdAt' | 'updatedAt'> & {
  /** One of the batch's folders, or one that exists; null or left out: the top level. */
  folderId?: string | null;
};

/** A folder read from a directory. Its id is new; `parentId` is another of the batch's, or one that exists. */
export type ImportedFolder = Pick<Folder, 'id' | 'name' | 'parentId'>;

/** A slot of an imported relation. */
export type ImportedRole = Omit<RelationRole, 'id'>;

export interface ImportBatch {
  entities: ImportedEntity[];
  roles: ImportedRole[];
  /** Parents before the folders in them. */
  folders?: ImportedFolder[];
}

/** An edit left staged that is no longer a document: its note was left as it was, and the edit kept in a new note. */
export interface DamagedEdit {
  /** The name of the note it was made in; null when what was staged is too damaged to tell. */
  name: string | null;
  copyId: string;
}

/** What `init()` did that the user should know. */
export interface InitReport {
  damagedEdits: DamagedEdit[];
}

export interface IGraphStore {
  // Lifecycle
  /** Open storage, seed the default whiteboard if none exists, and save what was left staged. Idempotent. */
  init(): Promise<InitReport>;
  /**
   * Called after every committed write with the ids of entities whose row or role slots changed
   * (a relation's id and its members' ids when slots change), or whose whiteboard placement changed.
   * Returns an unsubscribe function.
   */
  subscribe(listener: GraphChangeListener): () => void;
  /**
   * Last-chance durability for an edit that may not finish saving (a refresh or window close is
   * under way). Synchronous, and survives the page going away. The next `init()` saves each staged
   * field, unless a later `patchEntity` (title, of any window) or `saveContent` (body) already
   * replaced it. Throws if the edit can't be kept durably (storage full, or no storage that outlives the page).
   */
  stageEdit(edit: StagedEdit): void;
  /**
   * The place of an edit made now among all edits: higher than any before it, in every window and
   * across reloads. Synchronous. An edit keeps its stamp through failed saves, retries and staging.
   */
  editStamp(): number;

  /** Waits for every queued graph write to settle (used before closing the desktop window). */
  flushWrites(): Promise<void>;

  // Entity CRUD
  /** Returns soft-deleted entities too; check `deletedAt`. */
  getEntity(id: string): Promise<Entity | null>;
  /**
   * Active entities as lists show them, newest `updatedAt` first. No bodies are loaded or sent, so it
   * stays cheap on a large graph: UI that lists or searches entities uses this.
   */
  listSummaries(filter?: ListSummariesFilter): Promise<EntitySummary[]>;
  /**
   * The same with each one's whole text, in one request: for a search the store can't do, a regular
   * expression (src/search/). Large: only while there is such a search.
   */
  listSummaryTexts(filter?: ListSummariesFilter): Promise<SummaryText[]>;
  /** Active entities with their bodies, newest `updatedAt` first. */
  listEntities(filter?: ListEntitiesFilter): Promise<Entity[]>;
  /**
   * A new, empty note. There is no call that writes a whole entity: an old copy would overwrite what was
   * saved since (decision #120). An id already in use throws StateChangedError, and nothing is written.
   */
  createNote(input?: CreateNoteInput): Promise<Entity>;
  /** Atomic partial update of title / props / parentId. Never touches the body. */
  patchEntity(id: string, patch: EntityPatch, options?: PatchOptions): Promise<Entity>;
  /**
   * Pin an active entity to the top of the list, or unpin it. Not an edit: `updatedAt` stays, and a
   * plain link isn't upgraded. Returns whether it changed. One in the Trash throws StateChangedError.
   */
  setPinned(id: string, pinned: boolean, options?: SetPinnedOptions): Promise<boolean>;

  // Folders (T1.16, docs/architecture/store-api.md#folders). Not edits: no entity's `updatedAt` changes.
  /** Every folder that isn't deleted, in any order. */
  listFolders(): Promise<Folder[]>;
  /**
   * A new folder. A blank name throws FolderError; a parent that is deleted or missing throws
   * StateChangedError. Nothing is written either way.
   */
  createFolder(input: CreateFolderInput): Promise<Folder>;
  /** A blank name throws FolderError; a deleted or missing folder, or one not named `expect`, StateChangedError. */
  renameFolder(id: string, name: string, options?: RenameFolderOptions): Promise<Folder>;
  /**
   * Put entities (deleted ones too) and folders in a folder, in one atomic write. Returns the folder
   * each was in before (null: none), in order: what an undo puts back. A folder into itself or one
   * inside it throws FolderError; a target folder that is deleted or missing, a folder that is, or
   * one not where `expect` says, StateChangedError; an unknown id, EntityNotFoundError. Nothing is
   * written then.
   */
  setFolder(moves: readonly FolderMove[]): Promise<Array<string | null>>;
  /**
   * Delete folders, in one atomic write. Nothing in them is deleted: every entity in one, the Trash
   * too, and every folder in one that isn't deleted with it, goes to the nearest folder above that
   * stays (or the top level). Returns what moved. One that is deleted or missing throws StateChangedError.
   */
  deleteFolders(ids: readonly string[]): Promise<FolderMoved[]>;
  /**
   * The undo of deleteFolders: they come back where they were (at the top level if that folder is
   * deleted now), and what moved goes back in, unless it was moved again since. One that isn't
   * deleted throws StateChangedError.
   */
  restoreFolders(ids: readonly string[], moved: readonly FolderMoved[]): Promise<void>;
  /**
   * Editor save path: persist a body and reconcile its `[[ ]]` chips against the graph. With
   * `options.baseVersions`, a save made from an older body than the stored one never overwrites it
   * (see SaveContentOptions).
   */
  saveContent(entityId: string, content: string, options?: SaveContentOptions): Promise<SaveContentResult>;
  /**
   * Move blocks to the end of another entity's body, in one atomic write. They keep their `blockId`s;
   * the links their chips make go with them (`toId` holds them, as their source), and so do the links
   * to them, chips included, in whatever body those are. Both bodies are reconciled as saveContent
   * does. Throws MoveBlocksError (nothing written) when `fromId`'s body changed meanwhile, or either
   * end is in the Trash or is the same entity.
   */
  moveBlocks(input: MoveBlocksInput): Promise<MoveBlocksResult>;
  /**
   * The undo and redo of moveBlocks: these blocks go from the note they are in now to `place` in the
   * other, with the text they hold now, and their links follow as in moveBlocks, in one atomic write.
   * Returns the place they left, for the way back. Throws StateChangedError (nothing written) when one of
   * them is no longer in `fromId`, or either note is in the Trash or gone.
   */
  relocateBlocks(input: RelocateBlocksInput): Promise<{ place: BlockPlace }>;
  /** Soft delete with auto-delete cascade. With `expect`, see StateCheck. */
  deleteEntity(id: string, options?: DeleteEntityOptions): Promise<void>;
  /**
   * deleteEntity for many, in one atomic write: each can be restored from the Trash on its own. With
   * `folders`, they are deleted too (deleteFolders), and what that moved is returned.
   */
  deleteEntities(ids: readonly string[], options?: DeleteEntitiesOptions): Promise<FolderMoved[]>;
  /**
   * Undo a soft delete, and bring back every auto-deleted relation that can be active again with it.
   * A bare link whose other end is still deleted stays deleted, and comes back with that end. With
   * `expect`, see StateCheck.
   */
  restoreEntity(id: string, options?: RestoreEntityOptions): Promise<void>;
  /** restoreEntity for many, in one atomic write (the redo of an import, with the folders it made). */
  restoreEntities(ids: readonly string[], options?: RestoreEntitiesOptions): Promise<void>;
  /** What the user deleted (not what went with it, or with a chip), newest delete first. */
  listTrash(): Promise<Entity[]>;
  /**
   * Delete soft-deleted entities permanently, with their slots, placements and the links that can't
   * exist without them. Atomic. Active and missing ids are left alone. Can't be undone. Returns every
   * id deleted for good (the links that went with them too), so an undo history can forget them.
   */
  purgeEntities(ids: readonly string[]): Promise<string[]>;

  // Hyperedge Relation Operations
  /**
   * Inline `[[ ]]` link: relation with `source` + `target` slots. sourceId === targetId is allowed.
   * With `options.id`, the call is idempotent: if that relation already exists with the same
   * source and target, each in its own slot (e.g. a save recreated it from the chip first), it is
   * returned as-is; any other relation under that id is an error.
   */
  createBinaryLink(sourceId: string, targetId: string, options?: CreateBinaryLinkOptions): Promise<Entity>;
  /** Explicit relation with 0..N slots (unary, self-referential, N-ary). */
  createRelation(input: CreateRelationInput): Promise<Entity>;
  /** Explicit 2-slot source→target link between two active notes on a board (decision #153). */
  createDrawnLink(input: CreateDrawnLinkInput): Promise<DrawnLinkResult>;
  linkRole(input: LinkRoleInput): Promise<RelationRole>;
  /** Rename / reorder a slot (role name must be non-blank). Promotes an upgraded inline link. */
  patchRole(roleId: string, patch: RolePatch, options?: RoleCheck): Promise<RelationRole>;
  /**
   * Hard-deletes the slot row, then applies the auto-delete rule to the relation. Returns the slot
   * as it was stored (what an undo puts back), or null if there was none.
   */
  unlinkRole(roleId: string, options?: UnlinkRoleOptions): Promise<RelationRole | null>;
  /**
   * Point a slot at another entity (or block), keeping its id, role name and place. The `[[ ]]` that shows
   * this member changes with it, in the same write, whatever note it is in. The
   * slot of the note that holds a bare link's chip throws MemberError; a slot, relation or target that is
   * gone or deleted, or not as `expect` says, StateChangedError. Nothing is written then.
   */
  swapMember(roleId: string, to: SwapMemberInput, options?: SwapMemberOptions): Promise<SwappedMember>;
  /** Delete a bare link and take its `[[ ]]` out of the text, in one write. One that isn't bare, or is deleted, throws StateChangedError. */
  removeLink(relationId: string): Promise<RemovedLink>;
  /**
   * The undo of removeLink: the text blocks it changed read as before, wherever they are in the note now, and
   * the link is back under its id. A block that changed since, or an end in the Trash, throws StateChangedError.
   */
  restoreLink(removed: RemovedLink): Promise<void>;
  /** All slots of a relation, ordered by sortOrder. */
  getRelationRoles(relationId: string): Promise<RoleWithTarget[]>;
  /** Relations by id (deleted ones too) with their slots and members, in one read. */
  getRelations(ids: readonly string[]): Promise<EntityRelationsResult[]>;
  /** Active relations in which the entity holds at least one slot. */
  getEntityRelations(entityId: string): Promise<EntityRelationsResult[]>;

  // View Projection Operations
  listViews(): Promise<View[]>;
  upsertView(view: View): Promise<void>;
  getPlacements(viewId: string): Promise<ViewPlacement[]>;
  /** A whiteboard and everything it shows, in one read whatever its size (T1.11). */
  getBoard(viewId: string): Promise<BoardContents>;
  savePlacement(placement: ViewPlacement): Promise<void>;
  removePlacement(viewId: string, entityId: string): Promise<void>;
  /**
   * Several placements on one view in one write, each saved or removed. Returns what each was
   * before, as stored (`null`: none), in order: what an undo puts back. Placing an entity that
   * doesn't exist throws EntityNotFoundError (StateChangedError with `expect`), writing nothing.
   * Survives the page going away from the moment of the call: the next `init()` finishes it.
   */
  setPlacements(viewId: string, writes: readonly PlacementWrite[]): Promise<Array<ViewPlacement | null>>;

  // UI state (docs/architecture/store-api.md#ui-state)
  /**
   * A view setting kept with this database, such as which view the center pane shows or a
   * whiteboard's pan and zoom; null when unset or unreadable. Never part of the graph: no change is
   * announced to `subscribe`, it is not in a backup, and it is no undo step. Sees every earlier
   * `setUiState` of this store.
   */
  getUiState(key: string): Promise<JsonValue | null>;
  /**
   * Keep a view setting (null: forget it). Calls land in the order they were made, so the last one
   * wins. Like `setPlacements`, it survives the page going away. Independent of graph writes:
   * neither waits for the other, and on the desktop it never makes a graph write start over.
   */
  setUiState(key: string, value: JsonValue | null): Promise<void>;

  // Backups (docs/architecture/store-api.md#backups)
  /** The whole graph at one moment, the Trash and the whiteboards included. */
  exportGraph(): Promise<GraphBackup>;
  /**
   * Put a backup's graph into this store, with its ids, dates, Trash and whiteboards. Atomic. Only into
   * an empty graph: with any active entity or anything in the Trash, it throws BackupError and changes nothing.
   */
  restoreGraph(backup: GraphBackup): Promise<void>;
  /**
   * Add notes and relations read from files, keeping their dates, beside what is there. Atomic. Each
   * chip gets its link, dated as its note. Throws if an id is already in use.
   */
  importEntities(batch: ImportBatch): Promise<void>;
}
