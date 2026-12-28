// search_graph: ranked search over notes and relations for AI agents (docs/architecture/agent-access.md).
// Uses the store's existing FTS5 indexes via `searchRanked`, then resolves hit names and passages through
// `visibleStore` so trashed names never appear and a note matching only by a trashed name is dropped.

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
  /** True when total reached the 1,000 bound or more matches exist. */
  more?: true;
  /** True when candidate scoring was capped to stay within the 2-second limit. */
  incomplete?: true;
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const TOKEN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]+|[\p{L}\p{N}_]+/gu;
const ITEM_TYPES = new Set(['listItem', 'taskItem']);
const INLINE_TYPES = new Set(['text', 'hardBreak', RELATION_LINK_NODE]);

/** Split a query into unique lowercased search terms (CJK runs -> overlapping pairs; single CJK stays one). */
export function tokenize(query: string): { terms: string[]; phrase?: string } {
  const cleaned = query.replaceAll('\u0000', '').toLowerCase();
  const trimmed = cleaned.trim();
  if (!trimmed) return { terms: [] };
  const raw = cleaned.match(TOKEN_RE) ?? [];
  const expand = (minLatin: number) =>
    raw.flatMap((part) => {
      if (CJK.test(part)) {
        return part.length <= 2 ? [part] : Array.from({ length: part.length - 1 }, (_, i) => part.slice(i, i + 2));
      }
      return part.length >= minLatin ? [part] : [];
    });
  let list = expand(2);
  if (list.length === 0) list = expand(1);
  if (list.length === 0) list = trimmed.split(/\s+/).filter(Boolean); // signs-only query
  const terms = [...new Set(list)].slice(0, SEARCH_LIMITS.maxTerms);
  const phrase = terms.length > 1 || (terms.length === 1 && trimmed !== terms[0]) ? trimmed : undefined;
  return { terms, phrase };
}

export async function searchGraph(store: ReadingStore, request: SearchGraphRequest): Promise<SearchAnswer> {
  const limit = Math.min(SEARCH_LIMITS.maxLimit, Math.max(1, request.limit ?? SEARCH_LIMITS.defaultLimit));
  const { terms, phrase } = tokenize(request.query);
  if (terms.length === 0) return { hits: [], total: 0 };

  const ranked = await store.searchRanked({ terms, phrase, kind: request.kind, limit: Math.max(limit * 3, 60) });
  if (ranked.ids.length === 0) {
    return { hits: [], total: 0, ...(ranked.incomplete ? { incomplete: true as const } : {}) };
  }

  const hits: SearchHit[] = [];
  const targetCache = new Map<string, Entity | null>();
  let dropped = 0;

  for (let at = 0; at < ranked.ids.length && hits.length < limit; ) {
    const step = at === 0 ? limit : Math.max(limit, 20);
    const batchIds = ranked.ids.slice(at, at + step);
    at += step;

    const entities = (await store.getEntities(batchIds)).filter((e): e is Entity => e != null && e.deletedAt == null);
    const relIds = entities.filter((e) => e.kind === 'relation').map((e) => e.id);
    const relMap = new Map(relIds.length ? (await store.getRelations(relIds)).map((r) => [r.relation.id, r.roles]) : []);

    const chipTargets = new Set<string>();
    for (const entity of entities) {
      for (const chip of extractChips(entity.content)) {
        if (chip.targetId && !targetCache.has(chip.targetId)) chipTargets.add(chip.targetId);
      }
    }
    if (chipTargets.size > 0) {
      const missing = [...chipTargets];
      const loaded = await store.getEntities(missing);
      missing.forEach((id, i) => targetCache.set(id, loaded[i]));
    }

    for (const entity of entities) {
      if (hits.length >= limit) break;
      const own = relMap.get(entity.id);
      const name = own ? relationName(entity, own) : getDisplayName(entity);
      const blocks = extractVisibleBlocks(entity.content, targetCache, terms);
      const nameLower = name.toLowerCase();
      const visibleMatch =
        terms.some((t) => nameLower.includes(t)) ||
        blocks.some((b) => {
          const lower = b.text.toLowerCase();
          return terms.some((t) => lower.includes(t));
        });
      if (!visibleMatch) {
        dropped++;
        continue;
      }
      const chosen = pickBestBlock(blocks, terms, ranked.idfs, phrase);
      const hit: SearchHit = { id: entity.id, kind: entity.kind, name, changed: entity.updatedAt };
      if (chosen) {
        hit.passage = cutPassage(chosen.text, terms, ranked.idfs, phrase, SEARCH_LIMITS.passage);
        if (chosen.blockId) hit.block = markdownBlockId(chosen.blockId);
      }
      hits.push(hit);
    }
  }

  const total = hits.length === 0 ? 0 : Math.max(hits.length, ranked.total - dropped);
  const answer: SearchAnswer = { hits, total };
  if (ranked.more && hits.length > 0) answer.more = true;
  if (ranked.incomplete) answer.incomplete = true;
  return answer;
}

interface VisibleBlock {
  blockId?: string;
  text: string;
}

const idOf = (node: JSONNode | undefined) => (typeof node?.attrs?.blockId === 'string' && node.attrs.blockId ? node.attrs.blockId : undefined);
const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);

function renderInline(node: JSONNode, targets: Map<string, Entity | null>): string {
  const parts: string[] = [];
  const walk = (n: JSONNode) => {
    if (n.type === 'text') {
      parts.push(typeof n.text === 'string' ? n.text : '');
    } else if (n.type === 'hardBreak') {
      parts.push(' ');
    } else if (n.type === RELATION_LINK_NODE) {
      const targetId = typeof n.attrs?.targetId === 'string' ? n.attrs.targetId : '';
      const target = targets.get(targetId) ?? null;
      const alias = chipAlias(n);
      if (target?.deletedAt != null) parts.push(IN_THE_TRASH);
      else if (alias) parts.push(alias);
      else if (target) {
        const targetBlockId = typeof n.attrs?.targetBlockId === 'string' ? n.attrs.targetBlockId : null;
        parts.push(memberName({ target, targetBlockId }));
      }
    } else if (Array.isArray(n.content)) {
      for (const child of n.content) walk(child);
      if (n !== node && !INLINE_TYPES.has(n.type ?? '')) parts.push(' ');
    }
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function firstBlockId(node: JSONNode): string | undefined {
  const own = idOf(node);
  if (own) return own;
  for (const child of childrenOf(node)) {
    const found = firstBlockId(child);
    if (found) return found;
  }
  return undefined;
}

function extractVisibleBlocks(content: string, targets: Map<string, Entity | null>, terms: readonly string[]): VisibleBlock[] {
  const root = parseContent(content);
  if (!root) {
    if (!content || content.trim().startsWith('{')) return [];
    return content
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .map((text) => ({ text }));
  }
  const out: VisibleBlock[] = [];
  const walk = (node: JSONNode, parent: JSONNode | null, index: number, enclosingId?: string) => {
    const children = childrenOf(node);
    const ownId = idOf(node);
    if (node.type === 'tableRow') {
      const cells = children
        .map((cell) => ({ text: renderInline(cell, targets), blockId: firstBlockId(cell) }))
        .filter((cell) => cell.text);
      if (cells.length > 0) {
        const matched = cells.find((c) => {
          const lower = c.text.toLowerCase();
          return terms.some((t) => lower.includes(t));
        });
        out.push({ blockId: matched?.blockId ?? cells[0].blockId ?? ownId ?? enclosingId, text: cells.map((c) => c.text).join(' | ') });
      }
      return;
    }
    if (node.type === 'codeBlock') {
      const text = renderInline(node, targets);
      if (text) out.push({ blockId: ownId ?? enclosingId, text });
      return;
    }
    if (children.length > 0 && node.type !== 'doc' && children.every((c) => INLINE_TYPES.has(c.type ?? ''))) {
      const text = renderInline(node, targets);
      if (text) {
        const itemId = parent && ITEM_TYPES.has(parent.type ?? '') && index === 0 ? idOf(parent) : undefined;
        out.push({ blockId: itemId ?? ownId ?? enclosingId, text });
      }
      return;
    }
    const nextEnclosing = ownId ?? enclosingId;
    children.forEach((child, i) => walk(child, node, i, nextEnclosing));
  };
  walk(root, null, 0);
  return out;
}

function pickBestBlock(blocks: readonly VisibleBlock[], terms: readonly string[], idfs: readonly number[], phrase?: string): VisibleBlock | undefined {
  if (blocks.length === 0) return undefined;
  const fullIdf = idfs.reduce((sum, v) => sum + v, 0);
  let best = blocks[0];
  let bestScore = -1;
  for (const block of blocks) {
    const lower = block.text.toLowerCase();
    let score = 0;
    for (let i = 0; i < terms.length; i++) {
      if (lower.includes(terms[i])) score += idfs[i] ?? 1;
    }
    if (phrase && lower.includes(phrase)) score += 2 * fullIdf;
    if (score > bestScore) {
      bestScore = score;
      best = block;
    }
  }
  return best;
}

function cutPassage(text: string, terms: readonly string[], idfs: readonly number[], phrase: string | undefined, max: number): string {
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  let matchAt = phrase ? lower.indexOf(phrase) : -1;
  if (matchAt < 0) {
    let bestIdf = -1;
    for (let i = 0; i < terms.length; i++) {
      const at = lower.indexOf(terms[i]);
      if (at >= 0 && (idfs[i] ?? 1) > bestIdf) {
        bestIdf = idfs[i] ?? 1;
        matchAt = at;
      }
    }
  }
  if (matchAt < 0) matchAt = 0;

  let start = Math.max(0, matchAt - 50);
  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space > start && space < matchAt && space - start <= 15) start = space + 1;
  }
  const lead = start > 0 ? 1 : 0;
  if (start + (max - lead) >= text.length) {
    start = Math.max(0, text.length - (max - 1));
    if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
    return `${start > 0 ? '…' : ''}${text.slice(start)}`;
  }
  let end = start + max - lead - 1;
  const back = text.lastIndexOf(' ', end);
  if (back > start + 20 && end - back <= 15) end = back;
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  if (end > start && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trimEnd()}…`;
}
