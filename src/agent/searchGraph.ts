// search_graph: ranked search over notes and relations for AI agents (docs/architecture/agent-access.md).
// Ranks via the store's FTS5 indexes (`searchRanked`), then resolves hit names and passages through
// `visibleStore` so trashed names never appear and a note matching only by one is dropped.

import { chipAlias, getDisplayName, parseContent, RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';
import type { Entity } from '../core/types';
import { memberName, relationName } from '../inspector/connections';
import { markdownBlockId } from '../markdown/body';
import { IN_THE_TRASH, type ReadingStore } from '../store/visibleStore';

export const SEARCH_LIMITS = { defaultLimit: 10, maxLimit: 30, passage: 200, maxTerms: 64, maxRanked: 1_000, maxBodyBytes: 2 << 20 };

export interface SearchGraphRequest {
  query: string;
  kind?: 'note' | 'relation';
  limit?: number;
}
export interface SearchHit {
  id: string;
  kind: Entity['kind'];
  name: string;
  changed: number;
  passage?: string;
  block?: string;
}
export interface SearchAnswer {
  hits: SearchHit[];
  more?: true;
}

const CJK_RANGE = '\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\u{20000}-\\u{3ffff}';
const CJK = new RegExp(`[${CJK_RANGE}]`, 'u');
const TOKEN_RE = new RegExp(`[${CJK_RANGE}]+|(?:(?![${CJK_RANGE}])[\\p{L}\\p{N}_])+`, 'gu');
const WORD = new RegExp(`^(?![${CJK_RANGE}])[\\p{L}\\p{N}]`, 'u');
const TRASH_MASK = '\u0000'.repeat(IN_THE_TRASH.length);
const ITEM_TYPES = new Set(['listItem', 'taskItem']);
const INLINE_TYPES = new Set(['text', 'hardBreak', RELATION_LINK_NODE]);
const idOf = (node: JSONNode | undefined) => (typeof node?.attrs?.blockId === 'string' && node.attrs.blockId ? node.attrs.blockId : undefined);
const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);
const prevChar = (s: string, i: number) =>
  i <= 0 ? '' : s.slice(i >= 2 && s.charCodeAt(i - 1) >= 0xdc00 && s.charCodeAt(i - 1) <= 0xdfff ? i - 2 : i - 1, i);

/** Whole-query match requiring non-CJK word boundaries where the phrase begins or ends with one. */
export function findPhrase(haystack: string, phrase: string): number {
  const left = WORD.test(phrase);
  const right = WORD.test(prevChar(phrase, phrase.length));
  if (!left && !right) return haystack.indexOf(phrase);
  for (let from = 0; ; ) {
    const at = haystack.indexOf(phrase, from);
    if (at < 0) return -1;
    if ((!left || !WORD.test(prevChar(haystack, at))) && (!right || !WORD.test(haystack.slice(at + phrase.length, at + phrase.length + 2)))) return at;
    from = at + 1;
  }
}

/** Unique lowercased terms: CJK runs -> overlapping pairs (1 char stays 1), else words; signs-only falls back to chunks. */
export function tokenize(query: string): { terms: string[]; phrase?: string; truncated: boolean } {
  const cleaned = query.replaceAll('\u0000', '').toLowerCase();
  const trimmed = cleaned.trim();
  if (!trimmed) return { terms: [], truncated: false };
  const raw = cleaned.match(TOKEN_RE) ?? [];
  const expand = (minLen: number) =>
    raw.flatMap((part) => {
      const chars = Array.from(part);
      if (CJK.test(part)) return chars.length <= 2 ? [part] : Array.from({ length: chars.length - 1 }, (_, i) => chars[i] + chars[i + 1]);
      return chars.length >= minLen ? [part] : [];
    });
  const list = expand(2).length ? expand(2) : expand(1).length ? expand(1) : trimmed.split(/\s+/).filter(Boolean);
  const unique = [...new Set(list)];
  const truncated = unique.length > SEARCH_LIMITS.maxTerms;
  const terms = truncated ? unique.slice(0, SEARCH_LIMITS.maxTerms) : unique;
  const phrase = terms.length > 1 || (terms.length === 1 && trimmed !== terms[0]) ? trimmed : undefined;
  return { terms, phrase, truncated };
}

export async function searchGraph(store: ReadingStore, request: SearchGraphRequest): Promise<SearchAnswer> {
  const limit = Math.min(SEARCH_LIMITS.maxLimit, Math.max(1, request.limit ?? SEARCH_LIMITS.defaultLimit));
  const { terms, phrase, truncated } = tokenize(request.query);
  if (terms.length === 0) return { hits: [] };
  const ranked = await store.searchRanked({ terms, phrase, kind: request.kind, limit: SEARCH_LIMITS.maxRanked });

  const hits: SearchHit[] = [];
  const targets = new Map<string, Entity | null>();
  let checked = 0;
  let bodyBytes = 0;
  for (let at = 0; at < ranked.ids.length && hits.length < limit; ) {
    const end = Math.min(ranked.ids.length, at + (at === 0 ? limit : Math.max(limit, 20)));
    const batch: string[] = [];
    while (at < end) {
      const size = ranked.sizes[at] ?? 0;
      if (bodyBytes + size > SEARCH_LIMITS.maxBodyBytes && (hits.length > 0 || batch.length > 0 || bodyBytes > 0)) break;
      bodyBytes += size;
      batch.push(ranked.ids[at++]);
    }
    if (batch.length === 0) break;
    const fetched = await store.getEntities(batch);
    const parsed = fetched.map((e) => (e && e.deletedAt == null ? parseContent(e.content) : null));
    const relIds = fetched.flatMap((e) => (e && e.deletedAt == null && e.kind === 'relation' ? [e.id] : []));
    const relMap = new Map(relIds.length ? (await store.getRelations(relIds)).map((r) => [r.relation.id, r.roles]) : []);
    const missing = [...new Set(parsed.flatMap(chipTargets).filter((id) => id && !targets.has(id)))];
    if (missing.length) (await store.getEntities(missing)).forEach((e, i) => targets.set(missing[i], e));

    for (let i = 0; i < fetched.length; i++) {
      if (hits.length >= limit) break;
      checked++;
      const entity = fetched[i];
      if (!entity || entity.deletedAt != null) continue;
      const own = relMap.get(entity.id);
      const name = own ? relationName(entity, own) : getDisplayName(entity);
      const blocks = visibleBlocks(parsed[i], entity.content, targets);
      const hasTerm = (text: string) => terms.some((t) => text.toLowerCase().includes(t));
      const matchName = entity.title?.trim() ? entity.title : blocks[0]?.matchText ?? '';
      if (!hasTerm(matchName) && !blocks.some((b) => hasTerm(b.matchText))) continue;
      const best = pickBlock(blocks, terms, ranked.idfs, phrase);
      const hit: SearchHit = { id: entity.id, kind: entity.kind, name, changed: entity.updatedAt };
      if (best) {
        hit.passage = cutPassage(best, terms, ranked.idfs, phrase, SEARCH_LIMITS.passage);
        if (best.blockId) hit.block = markdownBlockId(best.blockId);
      }
      hits.push(hit);
    }
  }
  return truncated || ranked.more || checked < ranked.ids.length ? { hits, more: true } : { hits };
}

type VisibleBlock = { blockId?: string; text: string; matchText: string };

function chipTargets(root: JSONNode | null): string[] {
  const ids: string[] = [];
  const walk = (n: JSONNode) => {
    if (n.type === RELATION_LINK_NODE && typeof n.attrs?.targetId === 'string') ids.push(n.attrs.targetId);
    for (const c of childrenOf(n)) walk(c);
  };
  if (root) walk(root);
  return ids;
}

function renderBlock(children: readonly JSONNode[], targets: Map<string, Entity | null>): { text: string; matchText: string } {
  const shown: string[] = [];
  const match: string[] = [];
  const add = (s: string, m = s) => { shown.push(s); match.push(m); };
  for (const n of children) {
    if (n.type === 'text') add(typeof n.text === 'string' ? n.text : '');
    else if (n.type === 'hardBreak') add(' ');
    else if (n.type === RELATION_LINK_NODE) {
      const target = targets.get(String(n.attrs?.targetId ?? '')) ?? null;
      const targetBlockId = typeof n.attrs?.targetBlockId === 'string' ? n.attrs.targetBlockId : null;
      if (target?.deletedAt != null) add(IN_THE_TRASH, TRASH_MASK);
      else add(chipAlias(n) ?? (target ? memberName({ target, targetBlockId }) : ''));
    }
  }
  const clean = (parts: string[]) => parts.join('').replace(/\s+/g, ' ').trim();
  return { text: clean(shown), matchText: clean(match) };
}

function visibleBlocks(root: JSONNode | null, content: string, targets: Map<string, Entity | null>): VisibleBlock[] {
  if (!root) return content && !content.trim().startsWith('{') ? content.split(/\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).map((text) => ({ text, matchText: text })) : [];
  const out: VisibleBlock[] = [];
  const walk = (node: JSONNode, parent: JSONNode | null, index: number, enclosing?: string) => {
    const children = childrenOf(node);
    const own = idOf(node);
    const itemId = parent && ITEM_TYPES.has(parent.type ?? '') && index === 0 ? idOf(parent) : undefined;
    if (node.type === 'codeBlock') {
      const text = children.map((c) => (c.type === 'hardBreak' ? '\n' : typeof c.text === 'string' ? c.text : '')).join('');
      if (text.trim()) out.push({ blockId: itemId ?? own ?? enclosing, text, matchText: text });
      return;
    }
    if (children.length > 0 && node.type !== 'doc' && children.every((c) => INLINE_TYPES.has(c.type ?? ''))) {
      const rendered = renderBlock(children, targets);
      if (rendered.text) out.push({ blockId: itemId ?? own ?? enclosing, ...rendered });
      return;
    }
    children.forEach((child, i) => walk(child, node, i, own ?? enclosing));
  };
  walk(root, null, 0);
  return out;
}

function pickBlock(blocks: readonly VisibleBlock[], terms: readonly string[], idfs: readonly number[], phrase?: string): VisibleBlock | undefined {
  const fullIdf = idfs.reduce((a, b) => a + b, 0);
  let best = blocks[0];
  let bestScore = -1;
  for (const block of blocks) {
    const lower = block.matchText.toLowerCase();
    let score = phrase && findPhrase(lower, phrase) >= 0 ? 2 * fullIdf : 0;
    for (let i = 0; i < terms.length; i++) if (lower.includes(terms[i])) score += idfs[i] ?? 1;
    if (score > bestScore) [best, bestScore] = [block, score];
  }
  return best;
}

function cutPassage(block: VisibleBlock, terms: readonly string[], idfs: readonly number[], phrase: string | undefined, max: number): string {
  const { text } = block;
  if (text.length <= max) return text;
  const lower = block.matchText.toLowerCase();
  let at = phrase ? findPhrase(lower, phrase) : -1;
  if (at < 0) {
    let bestIdf = -1;
    for (let i = 0; i < terms.length; i++) {
      const pos = lower.indexOf(terms[i]);
      if (pos >= 0 && (idfs[i] ?? 1) > bestIdf) [at, bestIdf] = [pos, idfs[i] ?? 1];
    }
  }
  let start = Math.max(0, (at < 0 ? 0 : at) - 50);
  const sp = start > 0 ? text.indexOf(' ', start) : -1;
  if (sp > start && sp < at && sp - start <= 15) start = sp + 1;
  const tail = start + max - (start > 0 ? 1 : 0) >= text.length;
  if (tail) start = Math.max(0, text.length - (max - 1));
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  if (tail) return `${start > 0 ? '…' : ''}${text.slice(start)}`;
  let end = start + max - (start > 0 ? 2 : 1);
  const back = text.lastIndexOf(' ', end);
  if (back > start + 20 && end - back <= 15) end = back;
  if (end > start && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trimEnd()}…`;
}
