// One attempt of a store call: reads go to the backend, writes are buffered and read back
// (read-your-writes), and the changed ids are collected for the change feed. The backend commits
// `writeSet()` atomically. Keep in sync with docs/architecture/store-api.md (Storage backends).

import type { Entity, Folder, RelationRole, View, ViewPlacement } from '../core/types';
import { isEmptyWriteSet } from './backend';
import type { EntityFolderQuery } from './interface';
import type { BackendReader, BoardQuery, BoardRows, EntityFolder, EntityQuery, EntityRow, GraphRows, ListQuery, NameLinks, NameLinksQuery, PlacementStamp, RelationQuery, RelationRows, RoleQuery, SummaryQuery, SummaryRow, WriteSet } from './backend';

const placementKey = (viewId: string, entityId: string) => JSON.stringify([viewId, entityId]);

export class GraphTx {
  private readonly reader: BackendReader;
  private readonly entities = new Map<string, EntityRow | null>(); // null = deleted permanently
  /**
   * Rows as stored, each read from the backend once per attempt (one snapshot, so they can't go
   * stale): a rename re-derives every note that links to it without a round trip per note.
   */
  private readonly stored = new Map<string, EntityRow | null>();
  private readonly roles = new Map<string, RelationRole | null>(); // null = deleted
  /** Slots as stored, by relation and by member, for what loadForDelete read. */
  private readonly storedSlots = { relationId: new Map<string, RelationRole[]>(), targetId: new Map<string, RelationRole[]>() };
  private readonly views = new Map<string, View | null>(); // null = deleted
  private readonly placements = new Map<string, ViewPlacement | null>(); // null = deleted
  /** Placements as stored, each read once per attempt, like `stored`: changing many cards asks for none of them again. */
  private readonly storedPlacements = new Map<string, ViewPlacement | null>();
  private readonly placementStamps = new Map<string, PlacementStamp>();
  private readonly meta = new Map<string, number>();
  /** Every folder as stored, read once per attempt. */
  private storedFolders: Promise<Folder[]> | null = null;
  private readonly folderWrites = new Map<string, Folder | null>(); // null = deleted permanently
  /** Entities moved to another folder whose rows this attempt doesn't write: only that column is. */
  private readonly movedEntities = new Map<string, string | null>();
  /** Ids to announce once the writes commit (see IGraphStore.subscribe). */
  readonly changedIds = new Set<string>();

  constructor(reader: BackendReader) {
    this.reader = reader;
  }

  // ---------------------------------------------------------------- entities

  async getEntity(id: string): Promise<EntityRow | null> {
    return (await this.getEntities([id]))[0];
  }

  async getEntities(ids: readonly string[]): Promise<Array<EntityRow | null>> {
    const stored = await this.storedEntities(ids.filter((id) => !this.entities.has(id)));
    let next = 0;
    return ids.map((id) => (this.entities.has(id) ? this.entities.get(id)! : this.withFolder(stored[next++])));
  }

  /** A stored row with the folder this attempt moved it to. */
  private withFolder(row: EntityRow | null): EntityRow | null {
    return row && this.movedEntities.has(row.id) ? { ...row, folderId: this.movedEntities.get(row.id)! } : row;
  }

  async queryEntities(query: EntityQuery): Promise<EntityRow[]> {
    const matches = (row: EntityRow) =>
      'all' in query
        ? true
        : 'kind' in query
          ? row.kind === query.kind
          : 'hostId' in query
            ? (row.hostId ?? null) === query.hostId
            : 'deleteCause' in query
              ? row.deleteCause === query.deleteCause
              : (row.linkTargets ?? []).some((id) => query.linkTargetIds.includes(id));
    return overlay(await this.reader.queryEntities(query), this.entities, (row) => row.id, matches).map((row) => this.withFolder(row)!);
  }

  /** Only in read-only calls: the backend answers it, so it can't see this attempt's writes. */
  listEntities(query: ListQuery): Promise<Entity[]> {
    if (this.entities.size > 0) throw new Error('listEntities cannot run inside a write');
    return this.reader.listEntities(query);
  }

  /** Only in read-only calls, like listEntities. */
  listSummaries(query: SummaryQuery): Promise<SummaryRow[]> {
    if (this.entities.size > 0) throw new Error('listSummaries cannot run inside a write');
    return this.reader.listSummaries(query);
  }

  /** Ids of the entities this attempt wrote so far. */
  writtenEntityIds(): string[] {
    return [...this.entities.keys()];
  }

  /** The rows as stored before this attempt (its own writes not applied). */
  async storedEntities(ids: readonly string[]): Promise<Array<EntityRow | null>> {
    const missing = [...new Set(ids.filter((id) => !this.stored.has(id)))];
    if (missing.length > 0) {
      const rows = await this.reader.getEntities(missing);
      missing.forEach((id, i) => this.stored.set(id, rows[i] ?? null));
    }
    return ids.map((id) => this.stored.get(id)!);
  }

  /** Which of these exist, without loading them. */
  async existingIds(ids: readonly string[]): Promise<Set<string>> {
    const known = (id: string) => (this.entities.has(id) ? this.entities.get(id) : this.stored.get(id));
    const unknown = [...new Set(ids)].filter((id) => known(id) === undefined);
    const found = new Set(unknown.length > 0 ? await this.reader.getExistingIds(unknown) : []);
    return new Set(ids.filter((id) => known(id) || found.has(id)));
  }

  /** Stored rows only: the caller names those this attempt wrote as `known`. */
  followNameLinks(query: NameLinksQuery): Promise<NameLinks[]> {
    return this.reader.followNameLinks(query);
  }

  /** A row read in this attempt carries the folder it was moved to, if it was. */
  putEntity(row: EntityRow): void {
    this.entities.set(row.id, row);
    this.movedEntities.delete(row.id);
    this.changedIds.add(row.id);
  }

  /** Move an entity to another folder (null: none). Writes only that, unless its row is written anyway. */
  setEntityFolder(id: string, folderId: string | null): void {
    const written = this.entities.get(id);
    if (written === null) return; // deleted permanently in this attempt
    if (written) this.entities.set(id, { ...written, folderId });
    else this.movedEntities.set(id, folderId);
    this.changedIds.add(id);
  }

  /** BackendReader.entityFolders, with this attempt's writes. */
  async entityFolders(query: EntityFolderQuery): Promise<EntityFolder[]> {
    const found = new Map((await this.reader.entityFolders(query)).map(({ id, folderId }) => [id, folderId]));
    for (const [id, row] of this.entities) {
      if (row) found.set(id, row.folderId ?? null);
      else found.delete(id);
    }
    for (const [id, folderId] of this.movedEntities) found.set(id, folderId);
    const wanted = new Set('ids' in query ? query.ids : query.folderIds);
    const asked = 'ids' in query ? (id: string) => wanted.has(id) : (_: string, folderId: string | null) => folderId !== null && wanted.has(folderId);
    return [...found].flatMap(([id, folderId]) => (asked(id, folderId) ? [{ id, folderId }] : []));
  }

  /** Delete the row itself. Its slots, placements and links are the caller's (GraphStore.purge). */
  deleteEntity(id: string): void {
    this.entities.set(id, null);
    this.changedIds.add(id);
  }

  /** Merge `changes` into the current row; a missing row is left alone. */
  async updateEntity(id: string, changes: Partial<EntityRow>): Promise<void> {
    const row = await this.getEntity(id);
    if (row) this.putEntity({ ...row, ...changes });
  }

  // ---------------------------------------------------------------- roles

  async getRole(id: string): Promise<RelationRole | null> {
    if (this.roles.has(id)) return this.roles.get(id)!;
    return this.reader.getRole(id);
  }

  async queryRoles(query: RoleQuery): Promise<RelationRole[]> {
    const matches = (role: RelationRole) =>
      'relationId' in query ? role.relationId === query.relationId : role.targetId === query.targetId;
    const known = 'relationId' in query ? this.storedSlots.relationId.get(query.relationId) : this.storedSlots.targetId.get(query.targetId);
    return overlay(known ?? (await this.reader.queryRoles(query)), this.roles, (role) => role.id, matches);
  }

  /**
   * Reads what deleting many entities looks at in a few requests, not several per entity: their rows, the
   * active relations they are in, the relations those are in, and so on. From then on `queryRoles` by one
   * of these members leaves out slots of deleted relations, so only a delete, which skips them, may use it.
   */
  async loadForDelete(ids: readonly string[]): Promise<void> {
    const { relationId: byRelation, targetId: byMember } = this.storedSlots;
    await this.storedEntities(ids);
    for (let members = [...new Set(ids)]; members.length > 0; ) {
      const { relationIds, roles, entities } = await this.reader.queryRelations({ memberIds: members });
      for (const row of entities) if (!this.stored.has(row.id)) this.stored.set(row.id, row);
      const fresh = new Set(relationIds.filter((id) => !byRelation.has(id)));
      for (const id of fresh) byRelation.set(id, []);
      for (const id of members) byMember.set(id, []);
      const asked = new Set(members);
      for (const role of roles) {
        if (fresh.has(role.relationId)) byRelation.get(role.relationId)!.push(role);
        if (asked.has(role.targetId)) byMember.get(role.targetId)!.push(role);
      }
      members = relationIds.filter((id) => !byMember.has(id));
    }
  }

  /** Only in read-only calls, like listEntities. */
  queryRelations(query: RelationQuery): Promise<RelationRows> {
    if (this.entities.size > 0 || this.roles.size > 0) throw new Error('queryRelations cannot run inside a write');
    return this.reader.queryRelations(query);
  }

  /** Only in read-only calls, like queryRelations. */
  queryBoard(query: BoardQuery): Promise<BoardRows> {
    if (this.entities.size > 0 || this.roles.size > 0 || this.placements.size > 0) throw new Error('queryBoard cannot run inside a write');
    return this.reader.queryBoard(query);
  }

  putRole(role: RelationRole, previous?: RelationRole | null): void {
    this.roles.set(role.id, role);
    this.track(role.relationId, role.targetId, previous?.targetId);
  }

  deleteRole(role: RelationRole): void {
    this.roles.set(role.id, null);
    this.track(role.relationId, role.targetId);
  }

  // ---------------------------------------------------------------- views

  async listViews(): Promise<View[]> {
    return overlay(await this.reader.listViews(), this.views, (view) => view.id, () => true);
  }

  /** Views announce nothing: no subscriber shows a view's own row. */
  putView(view: View): void {
    this.views.set(view.id, view);
  }

  /** Delete the view's row. Its placements are the caller's. */
  deleteView(id: string): void {
    this.views.set(id, null);
  }

  async queryPlacements(viewId: string): Promise<ViewPlacement[]> {
    const stored = await this.reader.queryPlacements(viewId);
    this.rememberPlacements(stored);
    return overlay(
      stored,
      this.placements,
      (p) => placementKey(p.viewId, p.entityId),
      (p) => p.viewId === viewId,
    );
  }

  putPlacement(placement: ViewPlacement): void {
    this.placements.set(placementKey(placement.viewId, placement.entityId), placement);
    this.track(placement.entityId);
  }

  async getPlacement(viewId: string, entityId: string): Promise<ViewPlacement | null> {
    return (await this.getPlacements(viewId, [entityId]))[0];
  }

  async getPlacements(viewId: string, entityIds: readonly string[]): Promise<Array<ViewPlacement | null>> {
    const known = (key: string) => this.placements.has(key) || this.storedPlacements.has(key);
    const missing = [...new Set(entityIds)].filter((id) => !known(placementKey(viewId, id)));
    if (missing.length > 0) {
      const rows = await this.reader.getPlacements(viewId, missing);
      missing.forEach((id, i) => this.storedPlacements.set(placementKey(viewId, id), rows[i] ?? null));
    }
    return entityIds.map((id) => {
      const key = placementKey(viewId, id);
      return (this.placements.has(key) ? this.placements.get(key) : this.storedPlacements.get(key)) ?? null;
    });
  }

  private rememberPlacements(rows: readonly ViewPlacement[]): void {
    for (const row of rows) this.storedPlacements.set(placementKey(row.viewId, row.entityId), row);
  }

  /** Removing a placement that doesn't exist writes and announces nothing. */
  async deletePlacement(viewId: string, entityId: string): Promise<void> {
    const key = placementKey(viewId, entityId);
    const existing = await this.getPlacement(viewId, entityId);
    if (!existing) return;
    this.placements.set(key, null);
    this.track(entityId);
  }

  /** Stored ones only: nothing asks after writing one. */
  getPlacementStamps(viewId: string, entityIds: readonly string[]): Promise<number[]> {
    return this.reader.getPlacementStamps(viewId, entityIds);
  }

  /** Goes with every write of a placement, and stays when it is removed. Announces nothing. */
  putPlacementStamp(viewId: string, entityId: string, stamp: number): void {
    this.placementStamps.set(placementKey(viewId, entityId), { viewId, entityId, stamp });
  }

  // ---------------------------------------------------------------- folders

  /** Every folder by id, deleted ones too, with this attempt's writes. */
  async folders(): Promise<Map<string, Folder>> {
    this.storedFolders ??= this.reader.listFolders();
    const all = new Map((await this.storedFolders).map((folder) => [folder.id, folder]));
    for (const [id, folder] of this.folderWrites) {
      if (folder) all.set(id, folder);
      else all.delete(id);
    }
    return all;
  }

  putFolder(folder: Folder): void {
    this.folderWrites.set(folder.id, folder);
    this.changedIds.add(folder.id);
  }

  /** Only restoring a backup deletes folders for good. */
  deleteFolderRow(id: string): void {
    this.folderWrites.set(id, null);
    this.changedIds.add(id);
  }

  // ---------------------------------------------------------------- everything

  /** Before this attempt writes anything, like listEntities. */
  async readAll(): Promise<GraphRows> {
    if (!isEmptyWriteSet(this.writeSet())) throw new Error('readAll cannot run after a write');
    const rows = await this.reader.readAll();
    this.rememberPlacements(rows.placements);
    return rows;
  }

  // ---------------------------------------------------------------- meta

  async getMeta(key: string): Promise<number | null> {
    return this.meta.has(key) ? this.meta.get(key)! : this.reader.getMeta(key);
  }

  /** Meta announces nothing. */
  putMeta(key: string, value: number): void {
    this.meta.set(key, value);
  }

  // ---------------------------------------------------------------- commit

  writeSet(): WriteSet {
    const writes: WriteSet = {
      entities: [...this.entities.values()].filter((row) => row !== null),
      deletedEntities: [...this.entities].flatMap(([id, row]) => (row ? [] : [id])),
      roles: [],
      deletedRoles: [],
      views: [...this.views.values()].filter((view) => view !== null),
      deletedViews: [...this.views].flatMap(([id, view]) => (view ? [] : [id])),
      placements: [],
      deletedPlacements: [],
      placementStamps: [...this.placementStamps.values()],
      meta: [...this.meta].map(([key, value]) => ({ key, value })),
      folders: [...this.folderWrites.values()].filter((folder) => folder !== null),
      deletedFolders: [...this.folderWrites].flatMap(([id, folder]) => (folder ? [] : [id])),
      entityFolders: [...this.movedEntities].map(([id, folderId]) => ({ id, folderId })),
    };
    for (const [id, role] of this.roles) {
      if (role) writes.roles.push(role);
      else writes.deletedRoles.push(id);
    }
    for (const [key, placement] of this.placements) {
      if (placement) writes.placements.push(placement);
      else writes.deletedPlacements.push(JSON.parse(key) as [string, string]);
    }
    return writes;
  }

  private track(...ids: Array<string | null | undefined>): void {
    for (const id of ids) if (id) this.changedIds.add(id);
  }
}

/** Backend rows with this attempt's writes applied: replaced, deleted (null), or newly matching. */
function overlay<T>(
  stored: T[],
  written: ReadonlyMap<string, T | null>,
  keyOf: (row: T) => string,
  matches: (row: T) => boolean,
): T[] {
  if (written.size === 0) return stored;
  const result: T[] = [];
  const seen = new Set<string>();
  for (const row of stored) {
    const key = keyOf(row);
    seen.add(key);
    const current = written.has(key) ? written.get(key) : row;
    if (current && matches(current)) result.push(current);
  }
  for (const [key, row] of written) {
    if (!seen.has(key) && row && matches(row)) result.push(row);
  }
  return result;
}
