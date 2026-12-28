// The graph rules, shared by every IGraphStore adapter (decision #48): chip reconciliation and
// ownership, link promotion, soft-delete cascades and restore, and the change feed. Storage is a
// StorageBackend (IndexedDB in the browser, Rust/SQLite in Tauri). Implements
// docs/architecture/store-api.md and lifecycle-rules.md (pure rules in ./lifecycle.ts).

import { isDirectedWholeLink, isHiddenPlacement } from '../core/bareLink';
import { newId } from '../core/id';
import type { BlockPlace } from '../core/blockMove';
import { extractPlainText } from '../core/tiptap';
import {
  EMPTY_JSON,
  ROLE_SOURCE,
  ROLE_TARGET,
  type Entity,
  type EntityPatch,
  type EntitySummary,
  type Folder,
  type RelationRole,
  type View,
  type ViewPlacement,
} from '../core/types';
import { isEmptyWriteSet, newestFirst, type EntityRow, type StorageBackend } from './backend';
import { toBackup, type GraphBackup } from './backup';
import { moveBlocksTx, relocateBlocksTx, saveConflictCopy, writeBody } from './bodyWrites';
import { purge, restoreCascade, softDeleteCascade } from './cascades';
import { bringBackFolders, createFolderTx, removeFolders, renameFolderTx, setFolderTx } from './folderWrites';
import { importEntitiesTx, restoreGraphTx } from './graphTransfer';
import { GraphTx } from './graphTx';
import {
  EntityNotFoundError,
  StateChangedError,
  type BoardContents,
  type CreateBinaryLinkOptions,
  type CreateDrawnLinkInput,
  type CreateFolderInput,
  type CreateNoteInput,
  type CreateRelationInput,
  type DeleteEntitiesOptions,
  type DeleteEntityOptions,
  type DrawnLinkResult,
  type EntityRelationsResult,
  type FolderMove,
  type FolderMoved,
  type GraphChangeListener,
  type IGraphStore,
  type ImportBatch,
  type InitReport,
  type JsonValue,
  type LinkRoleInput,
  type ListEntitiesFilter,
  type ListSummariesFilter,
  type MoveBlocksInput,
  type MoveBlocksResult,
  type PatchOptions,
  type PlacementWrite,
  type RelocateBlocksInput,
  type RemovedLink,
  type RenameFolderOptions,
  type RestoreEntitiesOptions,
  type RestoreEntityOptions,
  type RoleCheck,
  type RolePatch,
  type RoleWithTarget,
  type SaveContentOptions,
  type SaveContentResult,
  type SetPinnedOptions,
  type StagedEdit,
  type SummaryText,
  type SwapMemberInput,
  type SwapMemberOptions,
  type SwappedMember,
  type UnlinkRoleOptions,
} from './interface';
import { isLive } from './folders';
import { LinkNames } from './linkNames';
import { isActive, shouldAutoDelete } from './lifecycle';
import { removeLinkTx, restoreLinkTx, swapMemberTx } from './memberWrites';
import {
  ANNOTATION_KEY,
  ANNOTATION_VERSION,
  LINK_NAMES_KEY,
  LINK_NAMES_VERSION,
  replayStagedEdits,
  replayStagedLayout,
  replayStagedTitle,
  type ReplayHost,
} from './stagedReplay';
import { defaultStagingStorage, StagedEdits, StagedLayout, type StagedPlacements, type SyncKeyValue } from './staging';
import {
  checkState,
  countActive,
  isActiveId,
  isSameBinaryLink,
  isStaleSave,
  listQuery,
  newNoteRow,
  normalizeAnnotation,
  parseUiState,
  promoteIfUpgraded,
  putNewNote,
  putPlacements,
  requireActive,
  rolesOf,
  rolesWithTargets,
  seedWhiteboard,
  storedPlacement,
  summaryQuery,
  toBoardEntity,
  toEntity,
  toSummary,
  writeBinaryLink,
} from './storeHelpers';

export { parseUiState, toEntity };

/**
 * How many levels of relations about relations a board loads beyond those touching its cards:
 * such chains are short (docs/architecture/canvas.md#loading-a-board).
 */
export const BOARD_RELATION_DEPTH = 3;

export interface GraphStoreOptions {
  now?: () => number;
  /**
   * Where staged edits live; it must outlive the page. Default: the webview's localStorage. null,
   * or no localStorage, means none: stageEdit then throws.
   */
  staging?: SyncKeyValue | null;
  /** Storage key for this store's staged edits; one per database. */
  stagingKey?: string;
}

/** Whether a slot is as an undo or redo expects it (RoleCheck). */
function isAsExpected(role: RelationRole, expect: NonNullable<RoleCheck['expect']>): boolean {
  if (expect === 'present') return true;
  const { roleName, targetId = role.targetId, targetBlockId = role.targetBlockId } = expect;
  return role.roleName === roleName && role.targetId === targetId && (role.targetBlockId || null) === (targetBlockId || null);
}

export class GraphStore implements IGraphStore {
  protected readonly backend: StorageBackend;
  private readonly clock: () => number;
  private lastTs = 0;
  private ready: Promise<InitReport> | null = null;
  private readonly listeners = new Set<GraphChangeListener>();
  /** Writes run one at a time, so this store never conflicts with itself. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly staged: StagedEdits;
  private readonly stagedLayout: StagedLayout;
  /** UI settings are written one at a time, in call order, apart from the graph's writes. */
  private uiWrites: Promise<unknown> = Promise.resolve();

  constructor(backend: StorageBackend, options: GraphStoreOptions = {}) {
    this.backend = backend;
    this.clock = options.now ?? Date.now;
    const staging = options.staging === undefined ? defaultStagingStorage() : options.staging;
    const stagingKey = options.stagingKey ?? 'axiomforge:staged';
    this.staged = new StagedEdits(staging, stagingKey);
    this.stagedLayout = new StagedLayout(staging, `${stagingKey}:layout`);
  }

  stageEdit(edit: StagedEdit): void {
    this.staged.stage(edit, this.nextStamp());
  }

  editStamp(): number {
    return this.nextStamp();
  }

  subscribe(listener: GraphChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.backend.close();
  }

  async flushWrites(): Promise<void> {
    for (let pending = this.writeQueue; ; pending = this.writeQueue) {
      await pending;
      if (this.writeQueue === pending) return;
    }
  }

  /**
   * Strictly increasing whole milliseconds, so each delete cascade has a unique, restorable stamp.
   * Whole numbers: SQLite stores timestamps as INTEGER, and both backends must return the same.
   */
  private now(): number {
    this.lastTs = Math.max(Math.floor(this.clock()), this.lastTs + 1);
    return this.lastTs;
  }

  /** Orders what is staged and saved across windows (StagedLayout.nextStamp), unlike now(), which only this store knows. */
  private nextStamp(): number {
    return this.stagedLayout.nextStamp(this.clock());
  }

  /** A read-only call over one consistent snapshot. */
  private read<T>(body: (tx: GraphTx) => Promise<T>): Promise<T> {
    return this.backend.run(async (reader) => ({ result: await body(new GraphTx(reader)), writes: null }));
  }

  /**
   * A write: `body` reads and buffers writes, the backend commits them atomically (rerunning `body`
   * on a conflict), and the changed ids are announced only after the commit. `deriveNames: false`:
   * `body` derived the link names itself.
   */
  private write<T>(body: (tx: GraphTx) => Promise<T>, { deriveNames = true } = {}): Promise<T> {
    const run = async () => {
      let changed: ReadonlySet<string> = new Set();
      const result = await this.backend.run(async (reader) => {
        const tx = new GraphTx(reader);
        const value = await body(tx);
        if (deriveNames) await new LinkNames(tx).refresh();
        const writes = tx.writeSet();
        changed = tx.changedIds;
        return { result: value, writes: isEmptyWriteSet(writes) ? null : writes };
      });
      this.announce(changed);
      return result;
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private announce(changed: ReadonlySet<string>): void {
    if (changed.size === 0) return;
    // After the commit, outside the backend's transaction.
    setTimeout(() => {
      for (const listener of [...this.listeners]) {
        try {
          listener(changed);
        } catch (error) {
          console.error('[AxiomForge] change listener failed', error);
        }
      }
    }, 0);
  }

  private replayHost(): ReplayHost {
    return {
      backend: this.backend,
      staged: this.staged,
      stagedLayout: this.stagedLayout,
      now: () => this.now(),
      write: (body, options) => this.write(body, options),
      getEntity: (id) => this.getEntity(id),
      patchEntity: (id, patch, options) => this.patchEntity(id, patch, options),
      saveContent: (entityId, content, options) => this.saveContent(entityId, content, options),
      replayStagedTitle: (id, title, stamp) => this.replayStagedTitle(id, title, stamp),
    };
  }

  private replayStagedTitle(id: string, title: string, stamp: number): Promise<void> {
    return replayStagedTitle(this.replayHost(), id, title, stamp);
  }

  private replayStagedLayout(): Promise<void> {
    return replayStagedLayout(this.replayHost());
  }

  // ---------------------------------------------------------------- lifecycle

  init(): Promise<InitReport> {
    this.ready ??= (async () => {
      await this.backend.open();
      await this.write((tx) => seedWhiteboard(tx));
      await this.deriveExistingLinkNames();
      await this.write(async (tx) => {
        if (((await tx.getMeta(ANNOTATION_KEY)) ?? 0) >= ANNOTATION_VERSION) return;
        for (const row of await tx.queryEntities({ kind: 'relation' })) {
          const normalized = normalizeAnnotation(row);
          if (normalized !== row) tx.putEntity(normalized);
        }
        tx.putMeta(ANNOTATION_KEY, ANNOTATION_VERSION);
      }, { deriveNames: false });
      const damagedEdits = await replayStagedEdits(this.replayHost());
      await this.replayStagedLayout();
      return { damagedEdits };
    })();
    return this.ready;
  }

  /**
   * Once per database and link-name rule: re-derive every body that holds a chip. Nothing is
   * re-dated (updatedAt is kept), so the list order doesn't change.
   */
  private async deriveExistingLinkNames(): Promise<void> {
    await this.write(async (tx) => {
      if (((await tx.getMeta(LINK_NAMES_KEY)) ?? 0) >= LINK_NAMES_VERSION) return;
      await new LinkNames(tx).deriveAll(await tx.queryEntities({ all: true }));
      tx.putMeta(LINK_NAMES_KEY, LINK_NAMES_VERSION);
    });
  }

  // ---------------------------------------------------------------- entities

  async getEntity(id: string): Promise<Entity | null> {
    const row = await this.read((tx) => tx.getEntity(id));
    return row ? toEntity(row) : null;
  }

  async listSummaries(filter: ListSummariesFilter = {}): Promise<EntitySummary[]> {
    const rows = await this.read((tx) => tx.listSummaries(summaryQuery(filter)));
    return rows.map(toSummary);
  }

  async listSummaryTexts(filter: ListSummariesFilter = {}): Promise<SummaryText[]> {
    const rows = await this.read((tx) => tx.listSummaries({ ...summaryQuery(filter), withText: true }));
    return rows.map((row) => ({ ...toSummary(row), title: row.title?.trim() ? row.title : (row.firstLine ?? ''), text: row.text ?? '' }));
  }

  async listEntities(filter: ListEntitiesFilter = {}): Promise<Entity[]> {
    return this.read((tx) => tx.listEntities({ ...listQuery(filter), includeDeleted: !!filter.includeDeleted }));
  }

  async createNote({ id = newId(), title, folderId = null, placement }: CreateNoteInput = {}): Promise<Entity> {
    if (placement && !(Number.isFinite(placement.x) && Number.isFinite(placement.y))) throw new Error('createNote: a place is two finite numbers');
    const titleStamp = this.nextStamp();
    return this.write(async (tx) => {
      if (folderId !== null && !isLive((await tx.folders()).get(folderId))) throw new StateChangedError([folderId]);
      if (placement && !(await tx.listViews()).some((view) => view.id === placement.viewId)) throw new StateChangedError([placement.viewId]);
      const row = await putNewNote(tx, () => this.now(), id, title, titleStamp, folderId);
      if (placement) {
        const { viewId, x, y } = placement;
        tx.putPlacement(storedPlacement({ viewId, entityId: id, x, y, styleJson: '{}' }));
        tx.putPlacementStamp(viewId, id, titleStamp);
      }
      return toEntity(row);
    });
  }

  /**
   * Raw write of a whole entity: stamps `updatedAt`, keeps `createdAt` / `deletedAt` / `pinnedAt`, no chip
   * reconciliation. Not on IGraphStore, so the app can't call it: it is how tests put any entity in place.
   */
  async upsertEntity(entity: Entity): Promise<void> {
    const titleStamp = this.nextStamp();
    await this.write(async (tx) => {
      const existing = await tx.getEntity(entity.id);
      if (existing && existing.kind !== entity.kind) {
        throw new Error(`Cannot change kind of ${entity.id} from ${existing.kind} to ${entity.kind}`);
      }
      const now = this.now();
      const content = entity.content ?? '';
      const row: EntityRow = {
        id: entity.id,
        kind: entity.kind,
        parentId: entity.parentId ?? null,
        content,
        props: entity.props ?? {},
        linkOrigin:
          entity.kind !== 'relation'
            ? null
            : existing?.linkOrigin === 'explicit'
              ? 'explicit' // never reverts to a bare link
              : (entity.linkOrigin ?? existing?.linkOrigin ?? 'explicit'),
        createdAt: existing?.createdAt ?? (entity.createdAt != null ? Math.round(entity.createdAt) : now),
        updatedAt: now,
        // Only deleteEntity / restoreEntity may change these: stale writes never resurrect.
        deletedAt: existing?.deletedAt ?? null,
        deleteCause: existing?.deleteCause ?? null,
        hostId: existing?.hostId ?? null,
        pinnedAt: existing?.pinnedAt ?? null, // only setPinned changes it
        folderId: existing?.folderId ?? null, // only setFolder and folder deletes change it
        plainText: extractPlainText(content),
        titleStamp,
      };
      if (entity.title !== undefined) row.title = entity.title;
      tx.putEntity(row);
      await promoteIfUpgraded(tx, row.id);
    });
  }

  async patchEntity(id: string, patch: EntityPatch, options: PatchOptions = {}): Promise<Entity> {
    const { title } = patch;
    const titleStamp = title === undefined ? 0 : (options.titleStamp ?? this.nextStamp());
    let late = false;
    const entity = await this.write(async (tx) => {
      const row = await tx.getEntity(id);
      if (!row) throw new EntityNotFoundError(id);
      // Asked in the transaction that writes, of the stamp the database keeps: an attempt that comes late
      // (a retry, a slow save, a replay) never takes the place of a newer title.
      late = title !== undefined && this.stagedLayout.isAsNew(row.titleStamp ?? 0, titleStamp, this.clock());
      if (late && patch.props === undefined && patch.parentId === undefined) return toEntity(row);
      const next: EntityRow = { ...row, updatedAt: this.now() };
      if (title !== undefined && !late) [next.title, next.titleStamp] = [title, titleStamp];
      if (patch.props !== undefined) next.props = patch.props ?? {};
      if (patch.parentId !== undefined) next.parentId = patch.parentId ?? null;
      tx.putEntity(next);
      await promoteIfUpgraded(tx, id);
      return toEntity((await tx.getEntity(id))!);
    });
    if (title !== undefined) this.staged.settleTitle(id, titleStamp);
    if (late) this.announce(new Set([id])); // another window renamed it, and nothing here has heard of it
    return entity;
  }

  async setPinned(id: string, pinned: boolean, { undoing = false }: SetPinnedOptions = {}): Promise<boolean> {
    return this.write(async (tx) => {
      const row = await tx.getEntity(id);
      if (!row) throw new EntityNotFoundError(id);
      const same = (row.pinnedAt != null) === pinned;
      if (!isActive(row) || (undoing && same)) throw new StateChangedError([id]);
      if (!same) tx.putEntity({ ...row, pinnedAt: pinned ? this.now() : null });
      return !same;
    });
  }

  // ---------------------------------------------------------------- folders

  async listFolders(): Promise<Folder[]> {
    const folders = await this.read((tx) => tx.folders());
    return [...folders.values()].filter(isLive);
  }

  async createFolder(input: CreateFolderInput): Promise<Folder> {
    return this.write((tx) => createFolderTx(tx, () => this.now(), input));
  }

  async renameFolder(id: string, name: string, options: RenameFolderOptions = {}): Promise<Folder> {
    return this.write((tx) => renameFolderTx(tx, () => this.now(), id, name, options));
  }

  async setFolder(moves: readonly FolderMove[]): Promise<Array<string | null>> {
    return this.write((tx) => setFolderTx(tx, () => this.now(), moves));
  }

  async deleteFolders(ids: readonly string[]): Promise<FolderMoved[]> {
    return this.write((tx) => removeFolders(tx, () => this.now(), ids));
  }

  async restoreFolders(ids: readonly string[], moved: readonly FolderMoved[]): Promise<void> {
    await this.write((tx) => bringBackFolders(tx, () => this.now(), ids, moved));
  }

  // ---------------------------------------------------------------- bodies & blocks

  async saveContent(entityId: string, content: string, options: SaveContentOptions = {}): Promise<SaveContentResult> {
    const startedAt = this.nextStamp();
    const now = () => this.now();
    const saved = await this.write(async (tx) => {
      const entity = await tx.getEntity(entityId);
      if (!entity) {
        if (!options.recreateAs) throw new EntityNotFoundError(entityId);
        const note = { ...newNoteRow(now, entityId, options.recreateAs.title), titleStamp: startedAt };
        tx.putEntity(note);
        return { ...(await writeBody(tx, now, note, content)), recreated: true as const };
      }
      if (isStaleSave(entity.content, content, options.baseVersions)) return saveConflictCopy(tx, now, entity, content);
      return writeBody(tx, now, entity, content);
    });
    // A stale save is kept too (in its copy), so it settles a staged edit like any other.
    this.staged.settleContent(entityId, content, startedAt, options.baseVersions);
    return saved;
  }

  async moveBlocks(input: MoveBlocksInput): Promise<MoveBlocksResult> {
    const startedAt = this.nextStamp();
    const moved = await this.write((tx) => moveBlocksTx(tx, () => this.now(), input));
    // Like a save of `fromId`'s body: a staged edit it replaces is no longer replayed.
    this.staged.settleContent(input.fromId, input.fromContent, startedAt, input.baseVersions);
    return moved;
  }

  async relocateBlocks(input: RelocateBlocksInput): Promise<{ place: BlockPlace }> {
    return this.write((tx) => relocateBlocksTx(tx, () => this.now(), input));
  }

  // ---------------------------------------------------------------- delete / restore / trash

  async deleteEntity(id: string, options: DeleteEntityOptions = {}): Promise<void> {
    await this.write(async (tx) => {
      await checkState(tx, [id], options);
      if (options.slots !== undefined && (await rolesOf(tx, id)).length !== options.slots) throw new StateChangedError([id]);
      await softDeleteCascade(tx, id, 'user', this.now());
    });
  }

  async deleteEntities(ids: readonly string[], { folders = [], ...options }: DeleteEntitiesOptions = {}): Promise<FolderMoved[]> {
    return this.write(async (tx) => {
      await tx.loadForDelete(ids);
      await checkState(tx, ids, options);
      for (const id of ids) await softDeleteCascade(tx, id, 'user', this.now());
      return removeFolders(tx, () => this.now(), folders);
    });
  }

  async restoreEntity(id: string, options: RestoreEntityOptions = {}): Promise<void> {
    await this.restoreEntities([id], options);
  }

  async restoreEntities(ids: readonly string[], { folders = [], moved = [], active, ...options }: RestoreEntitiesOptions = {}): Promise<void> {
    await this.write(async (tx) => {
      const now = () => this.now();
      await checkState(tx, ids, options);
      if (active?.length) await checkState(tx, active, { expect: 'active' });
      await bringBackFolders(tx, now, folders, moved);
      for (const id of ids) await restoreCascade(tx, now, id);
    });
  }

  async listTrash(): Promise<Entity[]> {
    const rows = await this.read((tx) => tx.queryEntities({ deleteCause: 'user' }));
    return rows.sort((a, b) => b.deletedAt! - a.deletedAt! || (a.id < b.id ? 1 : -1)).map(toEntity);
  }

  async purgeEntities(ids: readonly string[]): Promise<string[]> {
    const purged = await this.write((tx) => purge(tx, ids));
    for (const id of purged) this.staged.drop(id);
    return purged;
  }

  // ---------------------------------------------------------------- relations

  async createBinaryLink(sourceId: string, targetId: string, options: CreateBinaryLinkOptions = {}): Promise<Entity> {
    return this.write(async (tx) => {
      if (options.id) {
        const existing = await tx.getEntity(options.id);
        if (existing) {
          const roles = await rolesOf(tx, options.id);
          const same =
            existing.kind === 'relation' &&
            existing.hostId === sourceId &&
            isSameBinaryLink(roles, sourceId, targetId, options.targetBlockId || null);
          if (!same) throw new Error(`Relation id already in use: ${options.id}`);
          return toEntity(existing); // idempotent: a save already recreated it from the chip
        }
      }
      await requireActive(tx, sourceId);
      await requireActive(tx, targetId);
      return toEntity(
        writeBinaryLink(tx, () => this.now(), options.id ?? newId(), sourceId, { targetId, targetBlockId: options.targetBlockId || null }, options.label),
      );
    });
  }

  async createRelation(input: CreateRelationInput): Promise<Entity> {
    return this.write(async (tx) => {
      const roles = input.roles ?? [];
      for (const role of roles) await requireActive(tx, role.targetId);
      const now = this.now();
      const content = input.content ?? '';
      const row: EntityRow = {
        id: newId(),
        kind: 'relation',
        parentId: null,
        content,
        props: input.props ?? {},
        linkOrigin: 'explicit',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        deleteCause: null,
        hostId: null, // no chip owns it
        plainText: extractPlainText(content),
      };
      if (input.title !== undefined) row.title = input.title;
      tx.putEntity(row);
      roles.forEach((role, index) =>
        tx.putRole({
          id: newId(),
          relationId: row.id,
          targetId: role.targetId,
          targetBlockId: role.targetBlockId ?? null,
          roleName: role.roleName,
          sortOrder: role.sortOrder ?? index,
        }),
      );
      return toEntity(row);
    });
  }

  async createDrawnLink({ id = newId(), viewId, sourceId, targetId }: CreateDrawnLinkInput): Promise<DrawnLinkResult> {
    return this.write(async (tx) => {
      if (sourceId === targetId) throw new StateChangedError([sourceId]);
      const [existing, source, target] = await tx.getEntities([id, sourceId, targetId]);
      if (existing) throw new StateChangedError([id]);
      const bad = [sourceId, targetId].filter((_, i) => { const r = i === 0 ? source : target; return !r || !isActive(r) || r.kind !== 'note'; });
      if (bad.length > 0) throw new StateChangedError(bad);
      const srcRels = new Set((await tx.queryRoles({ targetId: sourceId })).filter((r) => r.roleName === ROLE_SOURCE && !r.targetBlockId).map((r) => r.relationId));
      const cands = [...new Set((await tx.queryRoles({ targetId: targetId })).filter((r) => r.roleName === ROLE_TARGET && !r.targetBlockId && srcRels.has(r.relationId)).map((r) => r.relationId))];
      if (cands.length > 0) {
        const [rows, places] = [await tx.getEntities(cands), await tx.getPlacements(viewId, cands)];
        const live = rows.filter((r, i): r is EntityRow => !!r && r.kind === 'relation' && isActive(r) && !(places[i] && isHiddenPlacement(places[i]))).sort(newestFirst);
        for (const rel of live) {
          if (isDirectedWholeLink(await rolesOf(tx, rel.id), sourceId, targetId)) return { relation: toEntity(rel), created: false };
        }
      }
      const now = this.now();
      const row: EntityRow = {
        id, kind: 'relation', parentId: null, content: '', props: {}, linkOrigin: 'explicit',
        createdAt: now, updatedAt: now, deletedAt: null, deleteCause: null, hostId: null, plainText: '',
      };
      tx.putEntity(row);
      tx.putRole({ id: newId(), relationId: id, targetId: sourceId, targetBlockId: null, roleName: ROLE_SOURCE, sortOrder: 0 });
      tx.putRole({ id: newId(), relationId: id, targetId: targetId, targetBlockId: null, roleName: ROLE_TARGET, sortOrder: 1 });
      return { relation: toEntity(row), created: true };
    });
  }

  async linkRole(input: LinkRoleInput): Promise<RelationRole> {
    const titleStamp = input.newTarget ? this.nextStamp() : 0;
    return this.write(async (tx) => {
      const now = () => this.now();
      // The member first; a check below that throws leaves it unwritten too.
      if (input.newTarget) await putNewNote(tx, now, input.targetId, input.newTarget.title, titleStamp);
      if (input.undoing && input.restoreTarget) await restoreCascade(tx, now, input.targetId);
      if (input.keepExisting) {
        for (const id of [input.relationId, input.targetId]) if (!(await isActiveId(tx, id))) throw new StateChangedError([id]);
      }
      let revive = false;
      if (input.undoing) {
        const found = await tx.getEntity(input.relationId);
        if (!found || (!isActive(found) && found.deleteCause !== 'auto')) throw new StateChangedError([input.relationId]);
        revive = !isActive(found);
        const target = await tx.getEntity(input.targetId);
        if (!target || (!isActive(target) && !input.allowDeletedTarget)) throw new StateChangedError([input.targetId]);
      }
      const rel = revive ? (await tx.getEntity(input.relationId))! : await requireActive(tx, input.relationId);
      if (rel.kind !== 'relation') throw new Error(`Not a relation: ${input.relationId}`);
      if (input.allowDeletedTarget) {
        if (!(await tx.getEntity(input.targetId))) throw new EntityNotFoundError(input.targetId);
      } else {
        await requireActive(tx, input.targetId);
      }
      if (input.id && (await tx.getRole(input.id))) throw new StateChangedError([input.id]); // already back
      const existing = await rolesOf(tx, rel.id);
      const held = input.keepExisting && existing.find((r) => r.targetId === input.targetId && !r.targetBlockId);
      if (held) return held;
      const role: RelationRole = {
        id: input.id ?? newId(),
        relationId: rel.id,
        targetId: input.targetId,
        targetBlockId: input.targetBlockId ?? null,
        roleName: input.roleName,
        sortOrder: input.sortOrder ?? Math.max(-1, ...existing.map((r) => r.sortOrder)) + 1,
      };
      tx.putRole(role);
      if (revive) await restoreCascade(tx, now, rel.id); // with its slot back, it passes the keep rule
      else await tx.updateEntity(rel.id, { updatedAt: this.now() });
      await promoteIfUpgraded(tx, rel.id);
      return role;
    });
  }

  async patchRole(roleId: string, patch: RolePatch, { expect }: RoleCheck = {}): Promise<RelationRole> {
    return this.write(async (tx) => {
      const role = await tx.getRole(roleId);
      if (expect && (!role || !(await isActiveId(tx, role.relationId)) || !isAsExpected(role, expect))) throw new StateChangedError([roleId]);
      if (!role) throw new Error(`Role not found: ${roleId}`);
      await requireActive(tx, role.relationId);
      const changes: RolePatch = {};
      if (patch.roleName !== undefined) {
        const roleName = patch.roleName.trim();
        if (!roleName) throw new Error('Role name cannot be empty');
        changes.roleName = roleName;
      }
      if (patch.sortOrder !== undefined) changes.sortOrder = patch.sortOrder;
      if (patch.targetBlockId !== undefined) changes.targetBlockId = patch.targetBlockId;
      const updated = { ...role, ...changes };
      tx.putRole(updated, role);
      await tx.updateEntity(role.relationId, { updatedAt: this.now() });
      await promoteIfUpgraded(tx, role.relationId);
      return updated;
    });
  }

  async unlinkRole(roleId: string, { expect, undoingAdd, deleteTarget }: UnlinkRoleOptions = {}): Promise<RelationRole | null> {
    return this.write(async (tx) => {
      const role = await tx.getRole(roleId);
      if (expect && (!role || !(await isActiveId(tx, role.relationId)) || !isAsExpected(role, expect))) throw new StateChangedError([roleId]);
      if (!role) return null;
      tx.deleteRole(role);
      const rel = await tx.getEntity(role.relationId);
      if (rel && isActive(rel)) {
        const ts = this.now();
        await tx.updateEntity(rel.id, { updatedAt: ts });
        const roles = await rolesOf(tx, rel.id);
        if (!undoingAdd && shouldAutoDelete(rel, roles, await countActive(tx, roles))) {
          await softDeleteCascade(tx, rel.id, 'auto', ts);
        }
      }
      if (deleteTarget) await softDeleteCascade(tx, role.targetId, 'user', this.now());
      return role;
    });
  }

  async swapMember(roleId: string, to: SwapMemberInput, options: SwapMemberOptions = {}): Promise<SwappedMember> {
    const titleStamp = to.newTarget ? this.nextStamp() : 0;
    return this.write((tx) => swapMemberTx(tx, () => this.now(), roleId, to, options, titleStamp));
  }

  async removeLink(relationId: string): Promise<RemovedLink> {
    return this.write((tx) => removeLinkTx(tx, () => this.now(), relationId));
  }

  async restoreLink(removed: RemovedLink): Promise<void> {
    return this.write((tx) => restoreLinkTx(tx, () => this.now(), removed));
  }

  async getRelationRoles(relationId: string): Promise<RoleWithTarget[]> {
    const rows = await this.read((tx) => tx.queryRelations({ ids: [relationId] }));
    return rolesWithTargets(rows.roles, rows.entities.map(toEntity)).get(relationId) ?? [];
  }

  async getRelations(ids: readonly string[]): Promise<EntityRelationsResult[]> {
    if (ids.length === 0) return [];
    const rows = await this.read((tx) => tx.queryRelations({ ids }));
    const byId = new Map(rows.entities.map((row) => [row.id, toEntity(row)]));
    const roles = rolesWithTargets(rows.roles, [...byId.values()]);
    return rows.relationIds.flatMap((id) => (byId.has(id) ? [{ relation: byId.get(id)!, roles: roles.get(id) ?? [] }] : []));
  }

  async getEntityRelations(entityId: string): Promise<EntityRelationsResult[]> {
    const rows = await this.read((tx) => tx.queryRelations({ memberIds: [entityId] }));
    const found = new Set(rows.relationIds);
    const roles = rolesWithTargets(rows.roles, rows.entities.map(toEntity));
    return rows.entities
      .filter((row) => found.has(row.id))
      .sort(newestFirst)
      .map((row) => ({ relation: toEntity(row), roles: roles.get(row.id) ?? [] }));
  }

  // ---------------------------------------------------------------- views

  async listViews(): Promise<View[]> {
    const views = await this.read((tx) => tx.listViews());
    return views.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async upsertView(view: View): Promise<void> {
    await this.write(async (tx) => tx.putView({ ...view, queryJson: view.queryJson || EMPTY_JSON }));
  }

  async getPlacements(viewId: string): Promise<ViewPlacement[]> {
    const placements = await this.read((tx) => tx.queryPlacements(viewId));
    return placements.sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
  }

  async getBoard(viewId: string): Promise<BoardContents> {
    const rows = await this.read((tx) => tx.queryBoard({ viewId, depth: BOARD_RELATION_DEPTH }));
    const byId = new Map(rows.entities.map((row) => [row.id, row]));
    const placements = [...rows.placements].sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
    const entities = placements.flatMap(({ entityId }) => {
      const row = byId.get(entityId);
      return row && isActive(row) ? [toBoardEntity(row)] : [];
    });
    const roles = rolesWithTargets(rows.roles, rows.entities.map(toBoardEntity));
    const relations = [...new Set(rows.relationIds)]
      .flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
      .sort(newestFirst)
      .map((row) => ({ relation: toBoardEntity(row), roles: roles.get(row.id) ?? [] }));
    return { placements, entities, relations };
  }

  // ---------------------------------------------------------------- UI state & placements

  async getUiState(key: string): Promise<JsonValue | null> {
    await this.uiWrites; // what this store set last, even if that call wasn't awaited
    return parseUiState(await this.backend.getUiState(key));
  }

  setUiState(key: string, value: JsonValue | null): Promise<void> {
    const setting = { text: JSON.stringify(value), stamp: this.nextStamp() };
    this.stagedLayout.stageSetting(key, setting); // until it lands: the page may go first
    const run = async () => {
      await this.backend.setUiState(key, setting.text, setting.stamp);
      this.stagedLayout.settleSetting(key, setting);
    };
    const next = this.uiWrites.then(run, run);
    this.uiWrites = next.catch(() => undefined);
    return next;
  }

  async savePlacement(placement: ViewPlacement): Promise<void> {
    const stamp = this.nextStamp();
    await this.write(async (tx) => {
      tx.putPlacement(storedPlacement(placement));
      tx.putPlacementStamp(placement.viewId, placement.entityId, stamp);
    });
  }

  async setPlacements(viewId: string, writes: readonly PlacementWrite[]): Promise<Array<ViewPlacement | null>> {
    if (new Set(writes.map((w) => w.entityId)).size !== writes.length) throw new Error('setPlacements: an entity written twice');
    for (const w of writes) {
      if (w.placement && (w.placement.viewId !== viewId || w.placement.entityId !== w.entityId)) {
        throw new Error(`setPlacements: a placement for ${w.placement.viewId}/${w.placement.entityId} under ${viewId}/${w.entityId}`);
      }
    }
    // Staged before anything is awaited: the board shows the change already, and a reload may come
    // before the database answers.
    const call: StagedPlacements = { id: newId(), stamp: this.nextStamp(), viewId, writes };
    this.stagedLayout.stagePlacements(call);
    try {
      const before = await this.write((tx) => putPlacements(tx, viewId, writes, call.stamp));
      this.stagedLayout.settlePlacements(call);
      return before;
    } catch (error) {
      this.stagedLayout.dropPlacements(call); // the caller is told, and shows the stored placement
      throw error;
    }
  }

  async removePlacement(viewId: string, entityId: string): Promise<void> {
    const stamp = this.nextStamp();
    await this.write(async (tx) => {
      await tx.deletePlacement(viewId, entityId);
      tx.putPlacementStamp(viewId, entityId, stamp);
    });
  }

  // ---------------------------------------------------------------- backups & import

  async exportGraph(): Promise<GraphBackup> {
    return toBackup(await this.read((tx) => tx.readAll()), new Date(this.clock()));
  }

  async restoreGraph(backup: GraphBackup): Promise<void> {
    await this.write((tx) => restoreGraphTx(tx, backup), { deriveNames: false });
  }

  async importEntities(batch: ImportBatch): Promise<void> {
    await this.write((tx) => importEntitiesTx(tx, () => this.now(), batch), { deriveNames: false });
  }
}
