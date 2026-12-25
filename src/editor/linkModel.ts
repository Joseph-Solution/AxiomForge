// Pure logic behind `[[ ]]` links (docs/architecture/linking.md): search ranking, menu items,
// and chip status. No editor or store access, so it is unit-tested headless.

import { blockLinkName, findBlock, getDisplayName, listBlocks, type BlockRef } from '../core/tiptap';
import type { Entity, EntitySummary } from '../core/types';

/**
 * One item of the `[[` menu. `alias` is the label typed after a `|` (`[[Note|label`): the chip shows
 * it instead of the target's name (docs/architecture/linking.md#aliases).
 */
export type LinkItem =
  | { kind: 'entity'; entity: EntitySummary; name: string; isSelf: boolean; alias?: string }
  | { kind: 'block'; entity: EntitySummary; block: BlockRef; name: string; noteName: string; isSelf: boolean; alias?: string }
  | { kind: 'create'; title: string; alias?: string };

/** The typed query, without a closing `]]` the user may have typed out of habit. */
export function cleanLinkQuery(query: string): string {
  return query.replace(/\]+$/, '').trim();
}

/**
 * Fuzzy score of a display name against a query: exact > prefix > word prefix > substring >
 * in-order characters (subsequence). 0 = no match. An empty query matches everything with 1.
 */
export function scoreName(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  if (n === q) return 100;
  if (n.startsWith(q)) return 80;
  if (n.split(/[\s\-_/.:]+/).some((word) => word.startsWith(q))) return 60;
  if (n.includes(q)) return 40;
  let i = 0;
  for (const ch of n) if (ch === q[i]) i++;
  return i === q.length ? 20 : 0;
}

/** Notes and docs, plus relations that have a title (bare links are untitled and would flood results). */
function isLinkable(entity: EntitySummary): boolean {
  return entity.kind !== 'relation' || entity.titled;
}

/**
 * Menu items for a `[[` query. `entities` should be newest-first (as listSummaries returns them),
 * which is the tie-breaker. `blockBody` is the body of the note a `Note#text` query asks for
 * (blockNote): summaries carry none. Linking to the current note is allowed (self-link) but ranked last.
 * A "Create" item is added when the query names no existing entity exactly.
 */
export function buildLinkItems(
  rawQuery: string,
  entities: readonly EntitySummary[],
  currentId: string | null,
  limit = 8,
  blockBody?: string,
): LinkItem[] {
  const query = cleanLinkQuery(rawQuery);
  const { target, alias } = splitAlias(query, entities);
  if (alias === null) return buildTargetItems(target, entities, currentId, limit, blockBody);
  // `Note|label`: the items for `Note`, each carrying the label. A note whose name holds the "|"
  // and starts with the whole query is listed first, without a label (as for a "#" in a name), and
  // only there.
  const named = entities
    .filter(isLinkable)
    .map((entity, index) => ({ entity, name: entity.name, index }))
    .filter((x) => scoreName(x.name, query) >= 80)
    .sort((a, b) => scoreName(b.name, query) - scoreName(a.name, query) || a.index - b.index)
    .slice(0, 3)
    .map(({ entity, name }): LinkItem => ({ kind: 'entity', entity, name, isSelf: entity.id === currentId }));
  const listed = new Set(named.map((item) => (item.kind === 'entity' ? item.entity.id : '')));
  const labelled = target
    ? buildTargetItems(target, entities, currentId, limit, blockBody)
        .filter((item) => item.kind !== 'entity' || !listed.has(item.entity.id))
        .map((item) => ({ ...item, alias: alias || undefined }))
    : [];
  return [...named, ...labelled].slice(0, limit);
}

/**
 * A typed link query split at its `|`: the target (a note name, or `Note#text`) and the label to
 * show (`alias`; '' for a "|" with nothing after it yet; null for no "|"). A note's name may hold a
 * "|": when one is named exactly by the whole query, there is no label.
 */
export function splitAlias(query: string, entities: readonly EntitySummary[]): { target: string; alias: string | null } {
  const bar = query.indexOf('|');
  if (bar === -1) return { target: query, alias: null };
  const whole = query.toLowerCase();
  if (entities.some((e) => isLinkable(e) && e.name.toLowerCase() === whole)) return { target: query, alias: null };
  return { target: query.slice(0, bar).trim(), alias: query.slice(bar + 1).trim() };
}

/**
 * The link typing `]]` makes (docs/architecture/linking.md#completing-with-): the note named exactly
 * by the query (case-insensitive; another note before a self-link, then the newest), or a new note
 * when none is; for `Note#text`, the one block whose text is exactly `text`, or else the only block
 * that matches (two blocks with the same text are ambiguous). Null when nothing is unambiguous (the menu stays open for a pick) or the query is empty.
 */
export function completeLink(
  rawQuery: string,
  entities: readonly EntitySummary[],
  currentId: string | null,
  blockBody?: string,
): LinkItem | null {
  const query = cleanLinkQuery(rawQuery);
  const { target, alias } = splitAlias(query, entities);
  if (!target) return null;
  const items = buildTargetItems(target, entities, currentId, Number.POSITIVE_INFINITY, blockBody);
  const withAlias = (item: LinkItem): LinkItem => (alias ? { ...item, alias } : item);
  const exact = target.toLowerCase();
  const named = items.find((item) => item.kind === 'entity' && item.name.toLowerCase() === exact);
  if (named) return withAlias(named);
  const blockQuery = parseBlockQuery(target, entities, currentId);
  if (blockQuery) {
    // One block, or none: two blocks with the same text leave the choice to the menu.
    const blocks = items.filter((item) => item.kind === 'block');
    const text = blockQuery.text.toLowerCase();
    if (!text) return null;
    const same = blocks.filter((item) => item.block.text.toLowerCase() === text);
    const block = same.length > 0 ? (same.length === 1 ? same[0] : undefined) : blocks.length === 1 ? blocks[0] : undefined;
    return block ? withAlias(block) : null;
  }
  const create = items.find((item) => item.kind === 'create');
  return create ? withAlias(create) : null;
}

/** The menu for a query without a label: notes (or a note's blocks, after a "#"). */
function buildTargetItems(
  query: string,
  entities: readonly EntitySummary[],
  currentId: string | null,
  limit: number,
  blockBody: string | undefined,
): LinkItem[] {
  const blockQuery = parseBlockQuery(query, entities, currentId);
  if (blockQuery) return buildBlockItems(query, blockQuery, entities, currentId, limit, blockBody);
  const scored = entities
    .filter(isLinkable)
    .map((entity, index) => {
      const name = entity.name;
      const base = scoreName(name, query);
      const isSelf = entity.id === currentId;
      return { entity, name, isSelf, index, score: base === 0 ? 0 : base - (isSelf ? 50 : 0) };
    })
    .filter((x) => x.score !== 0)
    .sort((a, b) => Number(a.isSelf) - Number(b.isSelf) || b.score - a.score || a.index - b.index)
    .slice(0, limit);

  const items: LinkItem[] = scored.map(({ entity, name, isSelf }) => ({ kind: 'entity', entity, name, isSelf }));
  const exists = entities.some((e) => isLinkable(e) && e.name.toLowerCase() === query.toLowerCase());
  if (query && !exists) items.push({ kind: 'create', title: query });
  return items;
}

/** A `[[Note#text` query: the note whose blocks to list, and the text to filter them by. */
export interface BlockQuery {
  entity: EntitySummary;
  text: string;
}

/** How well a note name must match the part before `#` to list that note's blocks: a word prefix. */
const BLOCK_NOTE_MIN_SCORE = 60;

/**
 * Block mode of the `[[` menu (docs/architecture/linking.md#block-links). `Note#text` lists the
 * blocks of the note best named by `Note` (exact, then prefix, then word prefix; newest on a tie),
 * and `#text` alone lists the current note's. A name can hold a "#" ("C# notes"), so every `#` is
 * tried and the one whose name matches best wins (the later one on a tie): `C# notes#text` lists
 * the blocks of "C# notes". Null when no `#` names a note: a plain note search.
 */
export function parseBlockQuery(query: string, entities: readonly EntitySummary[], currentId: string | null): BlockQuery | null {
  let best: { entity: EntitySummary; text: string; score: number } | null = null;
  for (let i = query.indexOf('#'); i !== -1; i = query.indexOf('#', i + 1)) {
    const name = query.slice(0, i).trim();
    const text = query.slice(i + 1).trim();
    let here: { entity: EntitySummary; text: string; score: number } | null = null;
    if (!name) {
      const current = entities.find((e) => e.id === currentId);
      if (current) here = { entity: current, text, score: 100 };
    } else {
      for (const entity of entities) {
        if (!isLinkable(entity)) continue;
        const score = scoreName(entity.name, name);
        if (score >= BLOCK_NOTE_MIN_SCORE && (!here || score > here.score)) here = { entity, text, score };
      }
    }
    if (here && (!best || here.score >= best.score)) best = here;
  }
  return best && { entity: best.entity, text: best.text };
}

/** The note whose body a typed query needs (`Note#text`, with or without a `|label`), or null for none. */
export function blockNote(rawQuery: string, entities: readonly EntitySummary[], currentId: string | null): EntitySummary | null {
  const { target } = splitAlias(cleanLinkQuery(rawQuery), entities);
  return parseBlockQuery(target, entities, currentId)?.entity ?? null;
}

/** Every whitespace-separated term appears in the block's text (case-insensitive). */
function blockMatches(block: BlockRef, text: string): boolean {
  const haystack = block.text.toLowerCase();
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}

/**
 * The menu for a block query: the note's matching blocks in document order. Notes whose name
 * matches the whole query (a "#" can be part of a name) are listed too: first when one starts with
 * it, so typing a note's full name never links a block instead; after the blocks otherwise. No
 * "Create" item: `#` asks for a block of a note that exists.
 */
function buildBlockItems(
  query: string,
  { entity, text }: BlockQuery,
  entities: readonly EntitySummary[],
  currentId: string | null,
  limit: number,
  blockBody: string | undefined,
): LinkItem[] {
  const isSelf = entity.id === currentId;
  const noteName = entity.name;
  const blocks: LinkItem[] = listBlocks(blockBody ?? '')
    .filter((block) => blockMatches(block, text))
    .map((block) => ({ kind: 'block', entity, block, name: block.text, noteName, isSelf }));
  const notes = entities
    .filter(isLinkable)
    .map((e, index) => ({ entity: e, name: e.name, index, score: scoreName(e.name, query) }))
    .filter((x) => x.score >= BLOCK_NOTE_MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 3);
  const noteItems: LinkItem[] = notes.map(({ entity: e, name }) => ({ kind: 'entity', entity: e, name, isSelf: e.id === currentId }));
  const notesFirst = notes.some((x) => x.score >= 80);
  return (notesFirst ? [...noteItems, ...blocks] : [...blocks, ...noteItems]).slice(0, limit);
}

export type ChipStatus = 'loading' | 'ok' | 'broken';

export interface ChipState {
  status: ChipStatus;
  label: string;
  reason?: string;
  /** The target is gone for good: there is nothing to open. */
  missing?: true;
  /** The link was upgraded (titled, annotated, or N-ary): the chip shows a marker. */
  upgraded?: true;
  /** An aliased chip's target, as it would read without the alias ("Note" or "Note › block"). */
  target?: string;
}

/**
 * What a chip shows. The label is always live from the target. A relation row that doesn't exist
 * yet is fine: the chip was just inserted and the write (or the next save) will create it.
 *
 * A block link (`targetBlockId`) reads "Note › block text". `block` is that block when the caller
 * found it elsewhere (the live editor, for a link to the note being edited, whose newest blocks may
 * not be saved yet); otherwise it is looked up in the target's stored body. A block no longer in
 * the note leaves the link in place but marks the chip broken; undoing its removal heals it.
 * An `alias` (`[[Note|label]]`) is shown instead of the name, whatever the state.
 */
export function describeChip(
  target: Entity | null,
  relation: Entity | null,
  targetBlockId: string | null = null,
  block?: BlockRef | null,
  alias: string | null = null,
): ChipState {
  const state = describeTarget(target, relation, targetBlockId, block);
  // An alias replaces the label, never the status; the target's name moves to `target`.
  return alias ? { ...state, label: alias, target: state.label } : state;
}

function describeTarget(
  target: Entity | null,
  relation: Entity | null,
  targetBlockId: string | null,
  block: BlockRef | null | undefined,
): ChipState {
  if (!target) return { status: 'broken', label: 'Missing note', reason: 'The linked note no longer exists', missing: true };
  const name = getDisplayName(target);
  const found = targetBlockId ? (block ?? findBlock(target.content, targetBlockId)) : null;
  const label = targetBlockId ? blockLinkName(name, found) : name;
  if (target.deletedAt != null) return { status: 'broken', label, reason: 'The linked note was deleted' };
  if (relation && relation.deletedAt != null) return { status: 'broken', label, reason: 'This link was removed' };
  if (targetBlockId && !found) return { status: 'broken', label, reason: `The linked block is no longer in “${name}”` };
  if (relation?.linkOrigin === 'explicit') return { status: 'ok', label, upgraded: true };
  return { status: 'ok', label };
}
