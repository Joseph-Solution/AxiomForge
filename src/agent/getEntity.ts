// get_entity: one note or relation as an agent reads it, cut to size, with what to ask for the rest
// (docs/architecture/agent-access.md). Names, relations and Markdown are the app's own functions.

import { chipAlias, getDisplayName, parseContent, type JSONNode } from '../core/tiptap';
import type { Entity } from '../core/types';
import { memberName, relationName } from '../inspector/connections';
import { bodyToMarkdown, markdownBlockId } from '../markdown/body';
import { textToMarkdown } from '../markdown/inline';
import type { RoleWithTarget } from '../store/interface';
import { IN_THE_TRASH, type ReadingStore } from '../store/visibleStore';

export const LIMITS = { text: 12_000, relations: 50, members: 20 };

export interface GetEntityRequest {
  id: string;
  /** The `changed` of the answer being continued: a note changed since is answered from the start. */
  changed?: number;
  /** Start the text at this block; with `offset`, that far after where it starts. */
  block?: string;
  offset?: number;
  relationsFrom?: number;
  membersFrom?: number;
}

export interface Member {
  role: string;
  name: string;
  /** Both left out for one in the Trash. */
  id?: string;
  block?: string;
}

/** What is left of a list, and the request that answers it. */
export interface More {
  count: number;
  next: GetEntityRequest;
}

export interface RelationAnswer {
  id: string;
  name: string;
  members: Member[];
  moreMembers?: More;
}

export interface EntityAnswer {
  id: string;
  kind: Entity['kind'];
  name: string;
  changed: number;
  /** The note changed since the `changed` sent: this answer starts at the beginning. */
  noteChanged?: true;
  /** No such block in the text: it starts at the beginning. */
  noBlock?: true;
  text?: string;
  next?: GetEntityRequest;
  /** A relation's own members, in their order. */
  members?: Member[];
  moreMembers?: More;
  relations?: RelationAnswer[];
  moreRelations?: More;
}

export const NOT_FOUND = { error: 'There is no note or relation with that id.' };

export async function getEntity(store: ReadingStore, request: GetEntityRequest): Promise<EntityAnswer | typeof NOT_FOUND> {
  const entity = await store.getEntity(request.id);
  if (!entity || entity.deletedAt != null) return NOT_FOUND;
  const { id, kind, updatedAt: changed } = entity;
  const stale = request.changed != null && request.changed !== changed;
  const asked: GetEntityRequest = stale ? { id } : request;
  const own = kind === 'relation' ? (await store.getRelations([id]))[0].roles : null;
  const answer: EntityAnswer = { id, kind, name: own ? relationName(entity, own) : getDisplayName(entity), changed };
  if (stale) answer.noteChanged = true;

  // A continuation answers only what it continues.
  const moreText = asked.offset != null;
  const moreLists = !moreText && (asked.relationsFrom != null || asked.membersFrom != null);
  if (!moreLists) Object.assign(answer, page(await markdown(store, entity.content), entity.content, asked, changed));
  if (moreText) return answer;

  if (own && (!moreLists || asked.membersFrom != null)) {
    const from = asked.membersFrom ?? 0;
    answer.members = own.slice(from, from + LIMITS.members).map(member);
    const count = own.length - from - LIMITS.members;
    if (count > 0) answer.moreMembers = { count, next: { id, changed, membersFrom: from + LIMITS.members } };
  }
  if (!moreLists || asked.relationsFrom != null) {
    const from = asked.relationsFrom ?? 0;
    const all = await store.getEntityRelations(id);
    answer.relations = all.slice(from, from + LIMITS.relations).map(({ relation, roles }) => {
      const found: RelationAnswer = { id: relation.id, name: relationName(relation, roles), members: roles.slice(0, LIMITS.members).map(member) };
      const count = roles.length - LIMITS.members;
      if (count > 0) found.moreMembers = { count, next: { id: relation.id, changed: relation.updatedAt, membersFrom: LIMITS.members } };
      return found;
    });
    const count = all.length - from - LIMITS.relations;
    if (count > 0) answer.moreRelations = { count, next: { id, changed, relationsFrom: from + LIMITS.relations } };
  }
  return answer;
}

function member(role: RoleWithTarget): Member {
  if (role.target?.deletedAt != null) return { role: role.roleName, name: IN_THE_TRASH };
  const found: Member = { role: role.roleName, id: role.targetId, name: memberName(role) };
  if (role.targetBlockId) found.block = role.targetBlockId;
  return found;
}

/**
 * The body as the app exports it, with every block's id as `^id` (a writer's own reads `\^`), and each
 * link as `[[id|name]]`, `[[id#^block|name]]`, `[[in the Trash]]` or `[[missing]]`.
 */
async function markdown(store: ReadingStore, content: string): Promise<string> {
  const chips: JSONNode[] = [];
  bodyToMarkdown(content, { chip: (chip) => (chips.push(chip), ''), isLinked: () => false });
  const targets = new Map<string, Entity | null>();
  for (const chip of chips) {
    const targetId = String(chip.attrs?.targetId ?? '');
    if (!targets.has(targetId)) targets.set(targetId, await store.getEntity(targetId));
  }
  return bodyToMarkdown(content, {
    isLinked: () => true,
    chip: (chip) => {
      const targetId = String(chip.attrs?.targetId ?? '');
      const target = targets.get(targetId) ?? null;
      const alias = chipAlias(chip);
      if (!target) return alias ? `[[missing|${textToMarkdown(alias)}]]` : '[[missing]]';
      if (target.deletedAt != null) return `[[${IN_THE_TRASH}]]`;
      const targetBlockId = typeof chip.attrs?.targetBlockId === 'string' ? chip.attrs.targetBlockId : null;
      const anchor = targetBlockId ? `#^${markdownBlockId(targetBlockId)}` : '';
      return `[[${targetId}${anchor}|${textToMarkdown(alias ?? memberName({ target, targetBlockId }))}]]`;
    },
  });
}

/** Where a block's part of the text starts, and its marker ends. */
interface Segment {
  id: string;
  start: number;
  end: number;
}

/** The text cut at the `^id` markers: one segment per marker, from where the one before it ended. */
function segments(text: string, ids: ReadonlySet<string>): Segment[] {
  const found: Segment[] = [];
  let start = 0;
  for (const match of text.matchAll(/(?<=^|[ \t])\^([A-Za-z0-9-]+)$/gm)) {
    if (!ids.has(match[1])) continue;
    const end = match.index + match[0].length;
    found.push({ id: match[1], start, end });
    start = skipNewlines(text, end);
  }
  return found;
}

function skipNewlines(text: string, at: number): number {
  while (text[at] === '\n') at++;
  return at;
}

/** The block ids at and under `node`; with `block`, only those of the first node that has it. */
function blockIds(node: JSONNode | null, block?: string, inside = !block, ids = new Set<string>()): Set<string> {
  if (!node) return ids;
  const id = typeof node.attrs?.blockId === 'string' ? markdownBlockId(node.attrs.blockId) : '';
  const here = inside || (ids.size === 0 && id === block);
  if (here && id) ids.add(id);
  for (const child of Array.isArray(node.content) ? node.content : []) blockIds(child, block, here, ids);
  return ids;
}

/** At most LIMITS.text characters from where the request starts, cut after a block where one fits. */
function page(text: string, content: string, asked: GetEntityRequest, changed: number): Pick<EntityAnswer, 'text' | 'next' | 'noBlock'> {
  const root = parseContent(content);
  const all = segments(text, blockIds(root));
  // A block id can be there twice: only its first place is named.
  const anchors = all.filter((segment, i) => all.findIndex((other) => other.id === segment.id) === i);
  let from = 0;
  let noBlock = false;
  if (asked.block) {
    const block = markdownBlockId(asked.block);
    // To start at a block is to start at the first marker under it; a continuation names a segment.
    const wanted = asked.offset == null ? blockIds(root, block) : new Set([block]);
    const segment = anchors.find(({ id }) => wanted.has(id));
    if (segment) from = segment.start;
    else noBlock = true;
  }
  if (!noBlock) from = Math.min(text.length, from + Math.max(0, asked.offset ?? 0));

  let cut = text.length;
  if (cut - from > LIMITS.text) {
    cut = all.findLast(({ end }) => end > from && end <= from + LIMITS.text)?.end ?? from + LIMITS.text;
    if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--; // never inside a character
  }
  const answer: Pick<EntityAnswer, 'text' | 'next' | 'noBlock'> = { text: text.slice(from, cut) };
  if (noBlock) answer.noBlock = true;
  const rest = skipNewlines(text, cut);
  if (rest < text.length) {
    const anchor = anchors.findLast(({ start }) => start <= rest);
    answer.next = { id: asked.id, changed, ...(anchor ? { block: anchor.id, offset: rest - anchor.start } : { offset: rest }) };
  }
  return answer;
}
