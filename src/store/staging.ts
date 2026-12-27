// Staged edits: last-chance durability for an edit that may not finish saving because the page or
// window is going away (IGraphStore.stageEdit), and for card placements and view settings, which are
// staged by every call that writes them (StagedLayout). Kept in synchronous key-value storage (the webview's
// localStorage in the app), which survives a refresh or a closed window; the next init() replays
// them. See docs/architecture/store-api.md (Staged edits) and decision #50.

import { contentVersion } from '../core/version';
import type { PlacementWrite, StagedEdit } from './interface';
import { PLACEMENT_PARTS } from './storeHelpers';

/** The synchronous subset of Web Storage that staging needs. */
export interface SyncKeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function memoryKeyValue(): SyncKeyValue {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/**
 * The webview's localStorage, or null when there is none or it can't be reached (e.g. storage
 * disabled, or headless). Memory is never a fallback: it would die with the page it must outlive.
 */
export function defaultStagingStorage(): SyncKeyValue | null {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
  } catch {
    // Access can throw (e.g. storage disabled).
  }
  return null;
}

/** Thrown by stageEdit when there is no storage that outlives the page. */
export class StagingUnavailableError extends Error {
  constructor() {
    super('No durable storage for staged edits (localStorage is unavailable)');
    this.name = 'StagingUnavailableError';
  }
}

export type StagedField = 'title' | 'content';

interface StagedValue {
  value: string;
  /**
   * StagedLayout.nextStamp, when it was staged (a body), or of the edit itself (a title). A save with
   * a later one replaces it.
   */
  at: number;
  /** For a body: the versions it was made from (StagedEdit.baseVersions). */
  bases?: string[];
}

type StagedMap = Record<string, Partial<Record<StagedField, StagedValue>>>;

/**
 * The place in the order of what was staged without one, by an older build: before everything that has
 * a stamp, and after everything saved before there were stamps (0).
 */
const UNKNOWN_STAMP = 1;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isStamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const parse = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? 'null');
  } catch {
    return null;
  }
};

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** A staged title or body as this build reads it; null if it holds no text. */
function toStagedValue(value: unknown): StagedValue | null {
  if (!isObject(value) || typeof value.value !== 'string') return null;
  const bases = Array.isArray(value.bases) ? value.bases.filter((base) => typeof base === 'string') : null;
  return { value: value.value, at: isStamp(value.at) ? value.at : UNKNOWN_STAMP, ...(bases ? { bases } : {}) };
}

export interface StagedEntry {
  entityId: string;
  title?: { value: string; at: number };
  content?: string;
  baseVersions?: string[];
}

export class StagedEdits {
  private readonly storage: SyncKeyValue | null;
  private readonly key: string;

  /** `storage` must outlive the page (localStorage); null when there is none. */
  constructor(storage: SyncKeyValue | null, key: string) {
    this.storage = storage;
    this.key = key;
  }

  /**
   * Throws if the edit can't be kept durably: no storage (StagingUnavailableError), or the storage
   * refuses the write (e.g. over quota). Callers then know only a completed save can keep it.
   * `at`: the stamp of what comes without its own (StagedEdit.titleStamp).
   */
  stage(edit: StagedEdit, at: number): void {
    if (!this.storage) throw new StagingUnavailableError();
    const map = this.read();
    const entry = (map[edit.entityId] ??= {});
    const titleAt = edit.titleStamp ?? at;
    // Every window shares this storage: a newer title another one staged stays.
    if (edit.title !== undefined && !(entry.title && entry.title.at > titleAt)) entry.title = { value: edit.title, at: titleAt };
    if (edit.content !== undefined) {
      entry.content = { value: edit.content, at, ...(edit.baseVersions ? { bases: [...edit.baseVersions] } : {}) };
    }
    this.write(map);
  }

  entries(): StagedEntry[] {
    return Object.entries(this.read()).map(([entityId, fields]) => ({
      entityId,
      ...(fields.title ? { title: { value: fields.title.value, at: fields.title.at } } : {}),
      ...(fields.content ? { content: fields.content.value } : {}),
      ...(fields.content?.bases ? { baseVersions: fields.content.bases } : {}),
    }));
  }

  /**
   * The title of the call with stamp `stamp` has landed, or something newer had: what is staged goes,
   * unless it is newer still. By stamps alone: a replay writes an old title now, and the same text can
   * have been typed again since.
   */
  settleTitle(entityId: string, stamp: number): void {
    const map = this.read();
    const staged = map[entityId]?.title;
    if (staged && staged.at <= stamp) this.drop(entityId, 'title', map);
  }

  /**
   * A save of the body that started at `startedAt` with `value` has committed (in place, or in a
   * conflict copy). It replaces the staged body if it saved that same body, or if it is a newer
   * edit from the same editor:
   * - a body staged with its base versions is replaced only by a save whose `baseVersions` list it,
   *   i.e. made by the editor that took it. Staged edits are shared by every window of the app (one
   *   localStorage), so another window's save must not drop it: the next start saves it, or keeps
   *   it as a conflict copy (docs/architecture/store-api.md#stale-saves);
   * - one without is replaced by a save that started after it was staged. An older save still in
   *   flight when the body was staged replaces nothing.
   */
  settleContent(entityId: string, value: string, startedAt: number, baseVersions?: readonly string[]): void {
    const map = this.read();
    const staged = map[entityId]?.content;
    if (!staged) return;
    const replaced =
      staged.value === value ||
      (staged.bases ? !!baseVersions?.includes(contentVersion(staged.value)) : staged.at <= startedAt);
    if (replaced) this.drop(entityId, 'content', map);
  }

  drop(entityId: string, field?: StagedField, map: StagedMap = this.read()): void {
    const entry = map[entityId];
    if (!entry) return;
    if (field) delete entry[field];
    if (!field || Object.keys(entry).length === 0) delete map[entityId];
    try {
      this.write(map);
    } catch {
      // Removing can only shrink the map; a failure here just means a harmless replay later.
    }
  }

  /** All that is staged, if it is cut off or otherwise no JSON, so it can't be told whose edits are in it. */
  unreadable(): string | null {
    try {
      const raw = this.storage?.getItem(this.key) ?? null;
      return raw !== null && !isJson(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  /**
   * What can't be read goes from the storage too, so no later start meets it again. Call it once
   * `unreadable` is kept elsewhere.
   */
  tidy(): void {
    try {
      if (this.storage?.getItem(this.key) != null) this.write(this.read());
    } catch {
      // Harmless: it is left out of every read.
    }
  }

  /** Everything staged that holds text (store-api.md#the-stored-format). */
  private read(): StagedMap {
    let raw: string | null = null;
    try {
      raw = this.storage?.getItem(this.key) ?? null;
    } catch {
      // Unreachable: nothing staged.
    }
    const parsed = parse(raw);
    const map: StagedMap = {};
    for (const [id, fields] of isObject(parsed) ? Object.entries(parsed) : []) {
      if (!isObject(fields)) continue;
      const [title, content] = [toStagedValue(fields.title), toStagedValue(fields.content)];
      if (title || content) map[id] = { ...(title ? { title } : {}), ...(content ? { content } : {}) };
    }
    return map;
  }

  private write(map: StagedMap): void {
    if (!this.storage) return;
    if (Object.keys(map).length === 0) this.storage.removeItem(this.key);
    else this.storage.setItem(this.key, JSON.stringify(map));
  }
}

/** One setPlacements call that may not have landed. */
export interface StagedPlacements {
  id: string;
  /** StagedLayout.nextStamp: the later call, of any window, has the higher one. */
  stamp: number;
  viewId: string;
  writes: readonly PlacementWrite[];
}

interface LayoutMap {
  placements: StagedPlacements[];
  /** By setting: its JSON text. */
  settings: Record<string, StagedSetting>;
}

interface StagedSetting {
  stamp: number;
  text: string;
}

/**
 * The form the layout is staged in. Raise it when an older build could no longer read it, and read the
 * older forms in toLayoutMap (store-api.md#the-stored-format). 1, unwritten: before calls had stamps.
 */
const LAYOUT_VERSION = 2;

const isFromNewerBuild = (parsed: unknown): boolean => isObject(parsed) && typeof parsed.version === 'number' && parsed.version > LAYOUT_VERSION;

/** What can be read of a staged layout, also one an older build left: a form it can't have written is left out. */
function toLayoutMap(parsed: unknown): LayoutMap {
  const map: LayoutMap = { placements: [], settings: {} };
  if (!isObject(parsed) || isFromNewerBuild(parsed)) return map;
  // Version 1 kept a move's time as `at`, from the same clock. Its settings had none, and null to forget one.
  for (const call of Array.isArray(parsed.placements) ? parsed.placements : []) {
    if (!isObject(call) || typeof call.id !== 'string' || typeof call.viewId !== 'string' || !Array.isArray(call.writes)) continue;
    const { id, viewId, writes } = call;
    const stamp = [call.stamp, call.at].find(isStamp) ?? UNKNOWN_STAMP;
    // A card named twice is refused when written (setPlacements), so such a call is not one.
    if (writes.every((write) => isPlacementWrite(write, viewId)) && new Set(writes.map((w) => w.entityId)).size === writes.length) map.placements.push({ id, stamp, viewId, writes });
  }
  for (const [key, setting] of Object.entries(parsed.settings ?? {})) {
    if (!isObject(setting)) continue;
    const text = setting.text === null ? 'null' : setting.text;
    if (typeof text !== 'string' || !isJson(text)) continue;
    map.settings[key] = { stamp: isStamp(setting.stamp) ? setting.stamp : UNKNOWN_STAMP, text };
  }
  return map;
}

function isPlacementWrite(write: unknown, viewId: string): write is PlacementWrite {
  if (!isObject(write) || typeof write.entityId !== 'string') return false;
  const size = (value: unknown) => value == null || Number.isFinite(value);
  const isPlacement = (p: unknown) =>
    p === null ||
    (isObject(p) && p.viewId === viewId && p.entityId === write.entityId && Number.isFinite(p.x) && Number.isFinite(p.y) && size(p.width) && size(p.height) && typeof p.styleJson === 'string' && isJson(p.styleJson));
  const { only, adds } = write;
  const parts = only === undefined || (Array.isArray(only) && only.every((part) => (PLACEMENT_PARTS as unknown[]).includes(part)));
  return parts && (adds === undefined || typeof adds === 'boolean') && isPlacement(write.placement) && (write.expect === undefined || isPlacement(write.expect));
}

/** Where the last stamp given out is kept. One for every database: it only has to go up. */
const LAST_STAMP_KEY = 'axiomforge:last-stamp';

/**
 * Card placements and view settings asked for but not landed yet. The page shows both at once, so a
 * reload before the database answers must not lose them. Staging is best effort: where it can't be
 * kept, the write itself still goes ahead.
 */
export class StagedLayout {
  private readonly storage: SyncKeyValue | null;
  /** Settings, and the calls older builds staged. */
  private readonly key: string;
  /**
   * The calls this build stages (decision #143): an older build would write them whole, so it must not see
   * them. Those it staged itself are read and finished from `key`.
   */
  private readonly callsKey: string;
  private lastStamp = 0;

  constructor(storage: SyncKeyValue | null, key: string) {
    this.storage = storage;
    this.key = key;
    this.callsKey = `${key}:calls`;
  }

  /**
   * The order of layout calls and edits across windows and reloads: the machine's clock in milliseconds, or one
   * more than the last stamp any window took when the clock isn't past it (two calls within a
   * millisecond, a clock set back). Kept apart from what is staged, which comes and goes: the database
   * keeps the stamps of what landed, and a later call must be above those.
   */
  nextStamp(now: number): number {
    this.lastStamp = Math.max(Math.floor(now), this.latest() + 1);
    try {
      this.storage?.setItem(LAST_STAMP_KEY, String(this.lastStamp));
    } catch {
      // A full storage: nothing can be staged either.
    }
    return this.lastStamp;
  }

  /**
   * Whether what landed with stamp `landed` is at least as new as an edit with `stamp`. A stamp beyond
   * the clock and every stamp known here is from an order that was lost (the storage was cleared and the
   * clock set back): it says nothing, or nothing could be saved until the clock has caught up.
   */
  isAsNew(landed: number, stamp: number, now: number): boolean {
    return landed >= stamp && landed <= Math.max(now, this.latest());
  }

  /** The last stamp any window gave out, as far as this one can tell. */
  private latest(): number {
    try {
      return Math.max(this.lastStamp, Number(this.storage?.getItem(LAST_STAMP_KEY)) || 0);
    } catch {
      return this.lastStamp; // unreadable: this window's own order still holds
    }
  }

  /** What can't be read goes from the storage too. What a newer build left is its own to read. */
  tidy(): void {
    for (const key of [this.key, this.callsKey]) {
      try {
        const raw = this.storage?.getItem(key) ?? null;
        if (raw !== null && !isFromNewerBuild(parse(raw))) this.update(key, () => {});
      } catch {
        // Harmless: it is left out of every read.
      }
    }
  }

  stagePlacements(call: StagedPlacements): void {
    this.update(this.callsKey, (map) => void map.placements.push(call));
  }

  stageSetting(key: string, setting: StagedSetting): void {
    this.update(this.key, (map) => void (map.settings[key] = setting));
  }

  /** Oldest first. */
  placements(): StagedPlacements[] {
    return [...this.read(this.key).placements, ...this.read(this.callsKey).placements].sort((a, b) => a.stamp - b.stamp);
  }

  settings(): Array<[key: string, setting: StagedSetting]> {
    return Object.entries(this.read(this.key).settings);
  }

  /** What is still staged of this call; null once it has landed or was refused. */
  current({ id }: StagedPlacements): StagedPlacements | null {
    return this.placements().find((call) => call.id === id) ?? null;
  }

  /** Whether an older call is still staged for one of this call's cards. */
  followsAnother({ viewId, stamp, writes }: StagedPlacements): boolean {
    const ids = new Set(writes.map((w) => w.entityId));
    return this.placements().some((call) => call.viewId === viewId && call.stamp < stamp && call.writes.some((w) => ids.has(w.entityId)));
  }

  /** This call was refused, or makes no sense any more. */
  dropPlacements({ id }: StagedPlacements): void {
    this.keepPlacements((call) => call.id !== id);
  }

  /**
   * This call has landed: it goes, and so does every older call that shares a card with it, as a whole:
   * half a call must never be written. Also after a replay: an older call whose replay failed is still here.
   */
  settlePlacements(landed: StagedPlacements): void {
    const ids = new Set(landed.writes.map((w) => w.entityId));
    this.keepPlacements((call) => call.id !== landed.id && (call.viewId !== landed.viewId || call.stamp > landed.stamp || !call.writes.some((w) => ids.has(w.entityId))));
  }

  /** This setting has landed: it goes, unless a newer one, of any window, has taken its place. */
  settleSetting(key: string, { stamp }: StagedSetting): void {
    this.update(this.key, (map) => {
      if (map.settings[key]?.stamp === stamp) delete map.settings[key];
    });
  }

  private keepPlacements(keep: (call: StagedPlacements) => boolean): void {
    for (const key of [this.key, this.callsKey]) {
      if (!this.read(key).placements.every(keep)) this.update(key, (map) => void (map.placements = map.placements.filter(keep)));
    }
  }

  private read(key: string): LayoutMap {
    try {
      return toLayoutMap(parse(this.storage?.getItem(key) ?? null));
    } catch {
      return { placements: [], settings: {} }; // unreachable: nothing staged
    }
  }

  private update(key: string, change: (map: LayoutMap) => void): void {
    if (!this.storage) return;
    const map = this.read(key);
    change(map);
    try {
      if (map.placements.length > 0 || Object.keys(map.settings).length > 0) this.storage.setItem(key, JSON.stringify({ version: LAYOUT_VERSION, ...map }));
      // What a newer build wrote reads as empty here: it is not this one's to remove.
      else if (!isFromNewerBuild(parse(this.storage.getItem(key)))) this.storage.removeItem(key);
    } catch (error) {
      console.warn('[AxiomForge] could not stage a layout change; a reload before it is saved would lose it', error);
    }
  }
}
