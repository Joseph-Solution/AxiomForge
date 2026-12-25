// The backup file: the whole graph as JSON (docs/architecture/store-api.md#backups). Pure: what a file
// holds, and how one is read back. The store exports and restores it (GraphStore).

import { EMPTY_JSON, type Entity, type Folder, type RelationRole, type View, type ViewPlacement } from '../core/types';
import type { EntityRow, GraphRows } from './backend';
import type { DeleteCause } from './lifecycle';

export const BACKUP_FORMAT = 'axiomforge-backup';
/**
 * Raise it when an older build could no longer restore the file correctly. 2: pins (T1.14), which a
 * build before it would drop. 3: folders (T1.16).
 */
export const BACKUP_VERSION = 3;

/** An entity with what the lifecycle rules need, without what the store derives from its body. */
export interface BackupEntity extends Omit<Entity, 'plainText'> {
  deleteCause: DeleteCause | null;
  hostId: string | null;
}

export interface GraphBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  entities: BackupEntity[]; // the Trash too
  roles: RelationRole[];
  views: View[];
  placements: ViewPlacement[];
  /** Deleted ones too. None before version 3. */
  folders: Folder[];
}

/** A backup that can't be restored, or not here. The message is for the user. */
export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

/** The same graph always gives the same backup, whichever store holds it. */
export function toBackup(rows: GraphRows, exportedAt: Date): GraphBackup {
  const by =
    <T>(key: (row: T) => string) =>
    (a: T, b: T) =>
      key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: exportedAt.toISOString(),
    entities: rows.entities.map(toBackupEntity).sort(by((e) => e.id)),
    roles: rows.roles.map(toRole).sort(by((r) => r.id)),
    views: rows.views.map(toView).sort(by((v) => v.id)),
    placements: rows.placements.map(toPlacement).sort(by((p) => `${p.viewId} ${p.entityId}`)),
    folders: rows.folders.map(toFolder).sort(by((f) => f.id)),
  };
}

function toBackupEntity(row: BackupEntity | EntityRow): BackupEntity {
  return {
    id: row.id,
    kind: row.kind,
    ...(row.title != null ? { title: row.title } : {}),
    parentId: row.parentId ?? null,
    content: row.content,
    props: row.props ?? {},
    linkOrigin: row.linkOrigin ?? null,
    createdAt: Math.round(row.createdAt),
    updatedAt: Math.round(row.updatedAt),
    deletedAt: row.deletedAt == null ? null : Math.round(row.deletedAt),
    deleteCause: row.deleteCause ?? null,
    hostId: row.hostId ?? null,
    pinnedAt: row.pinnedAt == null ? null : Math.round(row.pinnedAt),
    folderId: row.folderId ?? null,
  };
}

const toFolder = (f: Folder): Folder => ({
  id: f.id,
  // A blank name can't be typed; one in a file is given one.
  name: f.name.trim() ? f.name : 'Folder',
  parentId: f.parentId ?? null,
  createdAt: Math.round(f.createdAt),
  updatedAt: Math.round(f.updatedAt),
  deletedAt: f.deletedAt == null ? null : Math.round(f.deletedAt),
});

const toRole = (r: RelationRole): RelationRole => ({
  id: r.id,
  relationId: r.relationId,
  targetId: r.targetId,
  targetBlockId: r.targetBlockId ?? null,
  roleName: r.roleName,
  sortOrder: finite(r.sortOrder) ?? 0,
});

const toView = (v: View): View => ({ id: v.id, viewType: v.viewType, title: v.title, queryJson: v.queryJson || EMPTY_JSON });

const toPlacement = (p: ViewPlacement): ViewPlacement => ({
  viewId: p.viewId,
  entityId: p.entityId,
  x: finite(p.x) ?? 0,
  y: finite(p.y) ?? 0,
  width: finite(p.width),
  height: finite(p.height),
  styleJson: p.styleJson || EMPTY_JSON,
});

/** JSON has no NaN or Infinity (they become null): one odd card must not make a backup unreadable. */
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// ---------------------------------------------------------------- reading a file

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const text: Check = (v) => typeof v === 'string';
const id: Check = (v) => typeof v === 'string' && v !== '';
const time: Check = (v) => typeof v === 'number' && Number.isSafeInteger(Math.round(v));
const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf =
  (...values: string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v);
const optional =
  (check: Check): Check =>
  (v) =>
    v == null || check(v);

const ENTITY: Record<keyof BackupEntity, Check> = {
  id,
  kind: oneOf('note', 'relation', 'doc'),
  title: optional(text),
  parentId: optional(text),
  content: text,
  props: isObject,
  linkOrigin: optional(oneOf('inline', 'explicit')),
  createdAt: time,
  updatedAt: time,
  deletedAt: optional(time),
  deleteCause: optional(oneOf('user', 'chip', 'auto')),
  hostId: optional(text),
  pinnedAt: optional(time), // none in version 1
  folderId: optional(text), // none before version 3
};
const FOLDER: Record<keyof Folder, Check> = { id, name: text, parentId: optional(text), createdAt: time, updatedAt: time, deletedAt: optional(time) };
const anything: Check = () => true; // normalized by toRole / toPlacement
const ROLE: Record<keyof RelationRole, Check> = { id, relationId: id, targetId: id, targetBlockId: optional(text), roleName: text, sortOrder: anything };
const VIEW: Record<keyof View, Check> = { id, viewType: oneOf('whiteboard', 'outline', 'table'), title: text, queryJson: optional(text) };
const PLACEMENT: Record<keyof ViewPlacement, Check> = {
  viewId: id,
  entityId: id,
  x: anything,
  y: anything,
  width: anything,
  height: anything,
  styleJson: optional(text),
};

/** Reads a backup file. Throws BackupError, with nothing restored, if any of it isn't what a backup holds. */
export function parseBackup(file: string): GraphBackup {
  let data: unknown;
  try {
    data = JSON.parse(file);
  } catch {
    throw new BackupError('This file is not a complete AxiomForge backup: it is damaged, cut short, or something else.');
  }
  if (!isObject(data) || data.format !== BACKUP_FORMAT || !Number.isInteger(data.version) || (data.version as number) < 1) {
    throw new BackupError('This file is not an AxiomForge backup.');
  }
  const version = data.version as number;
  if (version > BACKUP_VERSION) {
    throw new BackupError('This backup was made by a newer version of AxiomForge. Update the app, then restore it.');
  }
  if (LONE_SURROGATE_ESCAPE.test(file)) data = wellFormed(data);
  const { entities, roles, views, placements, folders, exportedAt } = data as Fields;
  const key = (row: Fields) => row.id as string;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: typeof exportedAt === 'string' ? exportedAt : '',
    entities: rowsOf<BackupEntity>('entities', entities, ENTITY, key).map(toBackupEntity),
    roles: rowsOf<RelationRole>('roles', roles, ROLE, key).map(toRole),
    views: rowsOf<View>('views', views, VIEW, key).map(toView),
    placements: rowsOf<ViewPlacement>('placements', placements, PLACEMENT, (p) => JSON.stringify([p.viewId, p.entityId])).map(toPlacement),
    folders: version < 3 ? [] : rowsOf<Folder>('folders', folders, FOLDER, key).map(toFolder),
  };
}

function rowsOf<T>(name: string, rows: unknown, checks: Record<string, Check>, keyOf: (row: Fields) => string): T[] {
  if (!Array.isArray(rows)) throw new BackupError(`This backup is damaged: it has no ${name}.`);
  const keys = new Set<string>();
  rows.forEach((row: unknown, i) => {
    const bad = isObject(row) ? Object.keys(checks).find((field) => !checks[field](row[field])) : 'row';
    if (bad) throw new BackupError(`This backup is damaged: ${name}, row ${i + 1}, has a wrong ${bad}.`);
    keys.add(keyOf(row as Fields));
  });
  if (keys.size < rows.length) throw new BackupError(`This backup is damaged: ${name} holds a row twice.`);
  return rows as T[];
}

// Half of a surrogate pair (a broken emoji) is legal in a JavaScript string and IndexedDB, but not in
// SQLite's UTF-8: the desktop store would refuse the whole restore over one character. JSON.stringify
// writes whole pairs as they are and only halves as escapes, so files without one skip the walk.
const LONE_SURROGATE_ESCAPE = /\\u[dD][89a-fA-F]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `value` with every half pair read as U+FFFD, also inside bodies, which are JSON themselves. */
function wellFormed(value: unknown): unknown {
  if (typeof value === 'string') {
    if (LONE_SURROGATE_ESCAPE.test(value)) {
      try {
        const inner: unknown = JSON.parse(value);
        if (typeof inner === 'object' && inner !== null) return JSON.stringify(wellFormed(inner));
      } catch {
        // Not JSON: text that only looks like an escape.
      }
    }
    return value.replace(LONE_SURROGATE, '�');
  }
  if (Array.isArray(value)) return value.map(wellFormed);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [wellFormed(k), wellFormed(v)]));
  return value;
}

// ---------------------------------------------------------------- for the user

/** e.g. axiomforge-backup-2026-12-08-1430.json (local time). */
export const backupFileName = (now: Date) => `${BACKUP_FORMAT}-${fileStamp(now)}.json`;

/** 2026-12-08-1430, in local time. */
export function fileStamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  return `${day}-${two(now.getHours())}${two(now.getMinutes())}`;
}

/** What it brings back, as the list will show it: "2 notes, 1 relation and 3 items in the Trash". */
export function describeBackup({ entities }: GraphBackup): string {
  const active = entities.filter((e) => e.deletedAt == null);
  const trash = entities.filter((e) => e.deletedAt != null && e.deleteCause === 'user').length;
  const relations = active.filter((e) => e.kind === 'relation').length;
  const notes = active.length - relations;
  if (trash === 0) return countEntities(notes, relations);
  return `${count(notes, 'note')}, ${count(relations, 'relation')} and ${count(trash, 'item')} in the Trash`;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "2 notes and 1 relation". */
export const countEntities = (notes: number, relations: number) => `${count(notes, 'note')} and ${count(relations, 'relation')}`;
