// search_graph: ranked search over notes and relations for AI agents (docs/architecture/agent-access.md).
// Ranks via the store's FTS5 indexes (`searchRanked`), then resolves hit names and passages through
// `visibleStore` so trashed names never appear and a note matching only by one is dropped.

import { chipAlias, extractChips, getDisplayName, parseContent, RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';
import type { Entity } from '../core/types';
import { memberName, relationName } from '../inspector/connections';
import { markdownBlockId } from '../markdown/body';
import { IN_THE_TRASH, type ReadingStore } from '../store/visibleStore';

export const SEARCH_LIMITS = { defaultLimit: 10, maxLimit: 30, passage: 200, maxTerms: 16 };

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
  total: number;
  more?: true;
  incomplete?: true;
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const TOKEN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]+|[\p{L}\p{N}_]+/gu;
const ITEM_TYPES = new Set(['listItem', 'taskItem']);
const INLINE_TYPES = new Set(['text', 'hardBreak', RELATION_LINK_NODE]);
const idOf = (node: JSONNode | undefined) => (typeof node?.attrs?.blockId === 'string' && node.attrs.blockId ? node.attrs.blockId : undefined);
const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);

/** Unique lowercased terms: CJK runs -> overlapping pairs (1 char stays 1), else words; signs-only falls back to chunks. */
export function tokenize(query: string): { terms: string[]; phrase?: string } {
  const cleaned = query.replaceAll('\u0000', '').toLowerCase();
  const trimmed = cleaned.trim();
  if (!trimmed) return { terms: [] };
  const raw = cleaned.match(TOKEN_RE) ?? [];
  const expand = (minLen: number) =>
    raw.flatMap((part) =>
      CJK.test(part)
        ? part.length <= 2 ? [part] : Array.from({ length: part.length - 1 }, (_, i) => part.slice(i, i + 2))
        : part.length >= minLen ? [part] : [],
    );
  const list = expand(2).length ? expand(2) : expand(1).length ? expand(1) : trimmed.split(/\s+/).filter(Boolean);
  const terms = [...new Set(list)].slice(0, SEARCH_LIMITS.maxTerms);
  const phrase = terms.length > 1 || (terms.length === 1 && trimmed !== terms[0]) ? trimmed : undefined;
  return { terms, phrase };
}

export async function searchGraph(store: ReadingStore, request: SearchGraphRequest): Promise<SearchAnswer> {
  const limit = Math.min(SEARCH_LIMITS.maxLimit, Math.max(1, request.limit ?? SEARCH_LIMITS.defaultLimit));
  const { terms, phrase } = tokenize(request.query);
  if (terms.length === 0) return { hits: [], total: 0 };
  const ranked = await store.searchRanked({ terms, phrase, kind: request.kind, limit: Math.max(limit * 3, 60) });
  if (ranked.ids.length === 0) return { hits: [], total: 0, ...(ranked.incomplete ? { incomplete: true as const } : {}) };

  const hits: SearchHit[] = [];
  const targets = new Map<string, Entity | null>();
  let dropped = 0;
  for (let at = 0; at < ranked.ids.length && hits.length < limit; ) {
    const step = at === 0 ? limit : Math.max(limit, 20);
    const entities = (await store.getEntities(ranked.ids.slice(at, (at += step)))).filter((e): e is Entity => e != null && e.deletedAt == null);
    const relIds = entities.filter((e) => e.kind === 'relation').map((e) => e.id);
    const relMap = new Map(relIds.length ? (await store.getRelations(relIds)).map((r) => [r.relation.id, r.roles]) : []);
    const missing = [...new Set(entities.flatMap((e) => extractChips(e.content).map((c) => c.targetId)).filter((id) => id && !targets.has(id)))];
    if (missing.length) (await store.getEntities(missing)).forEach((e, i) => targets.set(missing[i], e));

    for (const entity of entities) {
      if (hits.length >= limit) break;
      const own = relMap.get(entity.id);
      const name = own ? relationName(entity, own) : getDisplayName(entity);
      const blocks = visibleBlocks(entity.content, targets, terms);
      const hasTerm = (text: string) => terms.some((t) => text.toLowerCase().includes(t));
      const matchName = entity.title?.trim() ? entity.title : blocks[0]?.matchText ?? '';
      if (!hasTerm(matchName) && !blocks.some((b) => hasTerm(b.matchText))) {
        dropped++;
        continue;
      }
      const best = pickBlock(blocks, terms, ranked.idfs, phrase);
      const hit: SearchHit = { id: entity.id, kind: entity.kind, name, changed: entity.updatedAt };
      if (best) {
        hit.passage = cutPassage(best.text, terms, ranked.idfs, phrase, SEARCH_LIMITS.passage);
        if (best.blockId) hit.block = markdownBlockId(best.blockId);
      }
      hits.push(hit);
    }
  }
  const total = hits.length === 0 ? 0 : Math.max(hits.length, ranked.total - dropped);
  return { hits, total, ...(ranked.more && hits.length > 0 ? { more: true as const } : {}), ...(ranked.incomplete ? { incomplete: true as const } : {}) };
}

type VisibleBlock = { blockId?: string; text: string; matchText: string };

function renderInline(node: JSONNode, targets: Map<string, Entity | null>, omitTrashed = false): string {
  const parts: string[] = [];
  const walk = (n: JSONNode) => {
    if (n.type === 'text') parts.push(typeof n.text === 'string' ? n.text : '');
    else if (n.type === 'hardBreak') parts.push(' ');
    else if (n.type === RELATION_LINK_NODE) {
      const target = targets.get(String(n.attrs?.targetId ?? '')) ?? null;
      const alias = chipAlias(n);
      const targetBlockId = typeof n.attrs?.targetBlockId === 'string' ? n.attrs.targetBlockId : null;
      parts.push(target?.deletedAt != null ? (omitTrashed ? '' : IN_THE_TRASH) : alias ?? (target ? memberName({ target, targetBlockId }) : ''));
    } else if (Array.isArray(n.content)) {
      for (const child of n.content) walk(child);
      if (n !== node && !INLINE_TYPES.has(n.type ?? '')) parts.push(' ');
    }
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

const firstBlockId = (node: JSONNode): string | undefined => idOf(node) ?? childrenOf(node).reduce<string | undefined>((a, c) => a ?? firstBlockId(c), undefined);

function visibleBlocks(content: string, targets: Map<string, Entity | null>, terms: readonly string[]): VisibleBlock[] {
  const root = parseContent(content);
  if (!root) return content && !content.trim().startsWith('{') ? content.split(/\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).map((text) => ({ text, matchText: text })) : [];
  const out: VisibleBlock[] = [];
  const walk = (node: JSONNode, parent: JSONNode | null, index: number, enclosing?: string) => {
    const children = childrenOf(node);
    const own = idOf(node);
    if (node.type === 'tableRow') {
      const cells = children.map((c) => ({ text: renderInline(c, targets), matchText: renderInline(c, targets, true), blockId: firstBlockId(c) })).filter((c) => c.text);
      if (cells.length) {
        const hit = cells.find((c) => terms.some((t) => c.matchText.toLowerCase().includes(t)));
        out.push({ blockId: hit?.blockId ?? cells[0].blockId ?? own ?? enclosing, text: cells.map((c) => c.text).join(' | '), matchText: cells.map((c) => c.matchText).join(' | ') });
      }
      return;
    }
    if (node.type === 'codeBlock' || (children.length > 0 && node.type !== 'doc' && children.every((c) => INLINE_TYPES.has(c.type ?? '')))) {
      const text = renderInline(node, targets);
      const itemId = parent && ITEM_TYPES.has(parent.type ?? '') && index === 0 ? idOf(parent) : undefined;
      if (text) out.push({ blockId: itemId ?? own ?? enclosing, text, matchText: renderInline(node, targets, true) });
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
    const lower = block.text.toLowerCase();
    let score = phrase && lower.includes(phrase) ? 2 * fullIdf : 0;
    for (let i = 0; i < terms.length; i++) if (lower.includes(terms[i])) score += idfs[i] ?? 1;
    if (score > bestScore) [best, bestScore] = [block, score];
  }
  return best;
}

function cutPassage(text: string, terms: readonly string[], idfs: readonly number[], phrase: string | undefined, max: number): string {
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  let at = phrase ? lower.indexOf(phrase) : -1;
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
  if (start + max - (start > 0 ? 1 : 0) >= text.length) {
    start = Math.max(0, text.length - (max - 1));
    if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
    return `${start > 0 ? '…' : ''}${text.slice(start)}`;
  }
  let end = start + max - (start > 0 ? 2 : 1);
  const back = text.lastIndexOf(' ', end);
  if (back > start + 20 && end - back <= 15) end = back;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  if (end > start && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trimEnd()}…`;
}
