// Staged edits: last-chance durability for an edit that may not finish saving because the page or
// window is going away (IGraphStore.stageEdit), and for card placements and view settings, which are
// staged by every call that writes them (StagedLayout). Kept in synchronous key-value storage (the webview's
// localStorage in the app), which survives a refresh or a closed window; the next init() replays
// them. See docs/architecture/store-api.md (Staged edits) and decision #50.

import { contentVersion } from '../core/version';
import type { PlacementWrite, StagedEdit } from './interface';
import { ALL_PARTS, writtenParts } from './storeHelpers';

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
 * The layout is staged under two keys (store-api.md#the-stored-format, decision #143): settings, and
 * the calls older builds staged, under the key they know; this build's calls under one they don't, so
 * they can neither drop them nor read them as whole writes. Raise a key's version when an older build
 * could no longer read it, and read the older forms in toLayoutMap. 1, unwritten: before calls had
 * stamps.
 */
const LAYOUT_VERSION = 2;
const CALLS_VERSION = 3;

const isFromNewerBuild = (parsed: unknown, version: number): boolean => isObject(parsed) && typeof parsed.version === 'number' && parsed.version > version;

/** What can be read of a staged layout, also one an older build left: a form it can't have written is left out. */
function toLayoutMap(parsed: unknown, version: number): LayoutMap {
  const map: LayoutMap = { placements: [], settings: {} };
  if (!isObject(parsed) || isFromNewerBuild(parsed, version)) return map;
  // Version 1 kept a move's time as `at`, from the same clock. Its settings had none, and null to forget one.
  for (const call of Array.isArray(parsed.placements) ? parsed.placements : []) {
    if (!isObject(call) || typeof call.id !== 'string' || typeof call.viewId !== 'string' || !Array.isArray(call.writes)) continue;
    const { id, viewId, writes } = call;
    const stamp = [call.stamp, call.at].find(isStamp) ?? UNKNOWN_STAMP;
    if (writes.every((write) => isPlacementWrite(write, viewId))) map.placements.push({ id, stamp, viewId, writes });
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
  const { only } = write;
  const parts = only === undefined || (Array.isArray(only) && only.every((part) => (ALL_PARTS as readonly unknown[]).includes(part)));
  return parts && isPlacement(write.placement) && (write.expect === undefined || isPlacement(write.expect));
}

const merged = (older: LayoutMap, calls: LayoutMap): LayoutMap => ({
  placements: [...older.placements, ...calls.placements].sort((a, b) => a.stamp - b.stamp),
  settings: older.settings,
});

/** Where the last stamp given out is kept. One for every database: it only has to go up. */
const LAST_STAMP_KEY = 'axiomforge:last-stamp';

/**
 * Card placements and view settings asked for but not landed yet. The page shows both at once, so a
 * reload before the database answers must not lose them. Staging is best effort: where it can't be
 * kept, the write itself still goes ahead.
 */
export class StagedLayout {
  private readonly storage: SyncKeyValue | null;
  private readonly key: string;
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

  /**
   * Whether a stored stamp must stay rather than give way to `stamp`. Null when no stamp has been given
   * out since, so none stored can be newer and there is nothing to read.
   */
  newerThan(stamp: number, now: number): ((stored: number) => boolean) | null {
    return this.latest() > stamp ? (stored) => this.isAsNew(stored, stamp, now) : null;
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
    this.update(() => {});
  }

  stagePlacements(call: StagedPlacements): void {
    this.update((map) => void map.placements.push(call));
  }

  stageSetting(key: string, setting: StagedSetting): void {
    this.update((map) => void (map.settings[key] = setting));
  }

  placements(): StagedPlacements[] {
    return this.read().placements;
  }

  settings(): Array<[key: string, setting: StagedSetting]> {
    return Object.entries(this.read().settings);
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

  /** This call has landed, was refused, or makes no sense any more. */
  dropPlacements({ id }: StagedPlacements): void {
    this.update((map) => void (map.placements = map.placements.filter((call) => call.id !== id)));
  }

  /**
   * This call has landed: it goes, and so does every older call it covers, each part of each card of
   * it having been written since. One it covers in part stays whole, for the next start to judge
   * against the database's stamps: a call is written whole or not at all.
   */
  settlePlacements(landed: StagedPlacements): void {
    const set = new Map(landed.writes.map((w) => [w.entityId, writtenParts(w)]));
    const covered = (w: PlacementWrite) => writtenParts(w).every((part) => set.get(w.entityId)?.includes(part));
    this.update((map) => {
      map.placements = map.placements.filter((call) => !(call.viewId === landed.viewId && call.stamp <= landed.stamp && call.writes.every(covered)));
    });
  }

  /** This setting has landed: it goes, unless a newer one, of any window, has taken its place. */
  settleSetting(key: string, { stamp }: StagedSetting): void {
    this.update((map) => {
      if (map.settings[key]?.stamp === stamp) delete map.settings[key];
    });
  }

  /** Both keys as one, the calls in the order of their stamps. */
  private read(): LayoutMap {
    return merged(this.readKey(this.key, LAYOUT_VERSION), this.readKey(this.callsKey, CALLS_VERSION));
  }

  private readKey(key: string, version: number): LayoutMap {
    try {
      return toLayoutMap(parse(this.storage?.getItem(key) ?? null), version);
    } catch {
      return { placements: [], settings: {} }; // unreachable: nothing staged
    }
  }

  /** `change` sees both keys as one. A call it adds is this build's; each call stays under its key. */
  private update(change: (map: LayoutMap) => void): void {
    if (!this.storage) return;
    const older = this.readKey(this.key, LAYOUT_VERSION);
    const map = merged(older, this.readKey(this.callsKey, CALLS_VERSION));
    change(map);
    const theirs = new Set(older.placements.map((call) => call.id));
    const ofTheirs = map.placements.filter((call) => theirs.has(call.id));
    const ofOurs = map.placements.filter((call) => !theirs.has(call.id));
    this.put(this.key, LAYOUT_VERSION, { placements: ofTheirs, settings: map.settings });
    this.put(this.callsKey, CALLS_VERSION, { placements: ofOurs, settings: {} });
  }

  private put(key: string, version: number, map: LayoutMap): void {
    try {
      if (map.placements.length > 0 || Object.keys(map.settings).length > 0) this.storage!.setItem(key, JSON.stringify({ version, ...map }));
      else {
        // Only what is there: a removal could overtake what another tab is still handing over.
        const raw = this.storage!.getItem(key);
        if (raw !== null && !isFromNewerBuild(parse(raw), version)) this.storage!.removeItem(key);
      }
    } catch (error) {
      console.warn('[AxiomForge] could not stage a layout change; a reload before it is saved would lose it', error);
    }
  }
}
