// get_entity: one note or relation as an agent reads it, cut to size, with what to ask for the rest
// (docs/architecture/agent-access.md). Names, relations and Markdown are the app's own functions.

import { chipAlias, getDisplayName, parseContent, RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';
import type { Entity } from '../core/types';
import { memberName, relationName } from '../inspector/connections';
import { bodyToMarkdown, markdownBlockId } from '../markdown/body';
import { textToMarkdown } from '../markdown/inline';
import type { RoleWithTarget } from '../store/interface';
import { IN_THE_TRASH, type ReadingStore } from '../store/visibleStore';

export const LIMITS = { text: 12_000, relations: 50, members: 20 };
export type Limits = typeof LIMITS;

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

/** One request at any size: what it needs of the store is read here, once, and the function only cuts. */
export async function readEntity(store: ReadingStore, request: GetEntityRequest): Promise<(limits: Limits) => EntityAnswer | typeof NOT_FOUND> {
  const entity = await store.getEntity(request.id);
  if (!entity || entity.deletedAt != null) return () => NOT_FOUND;
  const { id, kind, updatedAt: changed } = entity;
  const stale = request.changed != null && request.changed !== changed;
  const asked: GetEntityRequest = stale ? { id } : request;
  const own = kind === 'relation' ? (await store.getRelations([id]))[0].roles : null;
  const name = own ? relationName(entity, own) : getDisplayName(entity);

  // A continuation answers only what it continues.
  const moreText = asked.offset != null;
  const moreLists = !moreText && (asked.relationsFrom != null || asked.membersFrom != null);
  const body = moreLists ? null : await markdown(store, entity.content);
  const all = !moreText && (!moreLists || asked.relationsFrom != null) ? await store.getEntityRelations(id) : null;

  return (limits) => {
    const answer: EntityAnswer = { id, kind, name, changed };
    if (stale) answer.noteChanged = true;
    if (body) Object.assign(answer, page(body, asked, changed, limits.text));
    if (moreText) return answer;

    if (own && (!moreLists || asked.membersFrom != null)) {
      const from = asked.membersFrom ?? 0;
      answer.members = own.slice(from, from + limits.members).map(member);
      const count = own.length - from - limits.members;
      if (count > 0) answer.moreMembers = { count, next: { id, changed, membersFrom: from + limits.members } };
    }
    if (all) {
      const from = asked.relationsFrom ?? 0;
      answer.relations = all.slice(from, from + limits.relations).map(({ relation, roles }) => {
        const found: RelationAnswer = { id: relation.id, name: relationName(relation, roles), members: roles.slice(0, limits.members).map(member) };
        const count = roles.length - limits.members;
        if (count > 0) found.moreMembers = { count, next: { id: relation.id, changed: relation.updatedAt, membersFrom: limits.members } };
        return found;
      });
      const count = all.length - from - limits.relations;
      if (count > 0) answer.moreRelations = { count, next: { id, changed, relationsFrom: from + limits.relations } };
    }
    return answer;
  };
}

export const getEntity = async (store: ReadingStore, request: GetEntityRequest, limits: Limits = LIMITS) => (await readEntity(store, request))(limits);

export function member(role: RoleWithTarget<Pick<Entity, 'kind' | 'title' | 'plainText' | 'deletedAt'> & { content?: string }>): Member {
  if (role.target?.deletedAt != null) return { role: role.roleName, name: IN_THE_TRASH };
  const found: Member = { role: role.roleName, id: role.targetId, name: memberName(role) };
  if (role.targetBlockId) found.block = role.targetBlockId;
  return found;
}

/**
 * The reader's own sign before each `^id` the Markdown function writes. No note's text holds it: it is
 * taken out of the body and the names first, so a writer's own `^x` is never a block's marker.
 */
const SIGN = '\u0000';
const unsigned = (text: string) => text.replaceAll(SIGN, '');
const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);

/** Takes the sign out of a parsed body, and gathers the ids its chips point at. */
function prepare(node: JSONNode, targets: Set<string>): void {
  if (typeof node.text === 'string') node.text = unsigned(node.text);
  const marks = Array.isArray(node.marks) ? (node.marks as JSONNode[]) : [];
  for (const { attrs } of [node, ...marks]) {
    for (const key in attrs) {
      const value = attrs[key];
      if (typeof value === 'string') attrs[key] = unsigned(value);
    }
  }
  if (node.type === RELATION_LINK_NODE) targets.add(String(node.attrs?.targetId ?? ''));
  for (const child of childrenOf(node)) prepare(child, targets);
}

/**
 * The body as the app exports it, with every block's id as `^id` behind the sign, and each link as
 * `[[id|name]]`, `[[id#^block|name]]`, `[[in the Trash]]` or `[[missing]]`.
 */
async function markdown(store: ReadingStore, content: string): Promise<Body> {
  const root = parseContent(content);
  const ids = new Set<string>();
  if (root) prepare(root, ids);
  const targets = new Map<string, Entity | null>();
  for (const targetId of ids) targets.set(targetId, await store.getEntity(targetId));
  const signed = bodyToMarkdown(root ?? unsigned(content), {
    sign: SIGN,
    isLinked: () => true,
    chip: (chip) => {
      const targetId = String(chip.attrs?.targetId ?? '');
      const target = targets.get(targetId) ?? null;
      const alias = chipAlias(chip);
      if (!target) return alias ? `[[missing|${textToMarkdown(alias)}]]` : '[[missing]]';
      if (target.deletedAt != null) return `[[${IN_THE_TRASH}]]`;
      const targetBlockId = typeof chip.attrs?.targetBlockId === 'string' ? chip.attrs.targetBlockId : null;
      const anchor = targetBlockId ? `#^${markdownBlockId(targetBlockId)}` : '';
      return `[[${targetId}${anchor}|${unsigned(textToMarkdown(alias ?? memberName({ target, targetBlockId })))}]]`;
    },
  });
  return { ...segments(signed), root };
}

/** A body as text, cut into its blocks' segments. */
interface Body {
  text: string;
  all: Segment[];
  root: JSONNode | null;
}

/** Where a block's part of the text starts, and its marker ends. */
interface Segment {
  id: string;
  start: number;
  end: number;
}

/** The text without its signs, and one segment per marker, from where the one before it ended. */
function segments(signed: string): { text: string; all: Segment[] } {
  const parts = signed.split(SIGN);
  const all: Segment[] = [];
  let at = parts[0].length;
  let start = 0;
  for (const part of parts.slice(1)) {
    const [marker, id] = /^\^([A-Za-z0-9-]*)/.exec(part)!;
    all.push({ id, start, end: at + marker.length });
    start = at + skipNewlines(part, marker.length);
    at += part.length;
  }
  return { text: parts.join(''), all };
}

function skipNewlines(text: string, at: number): number {
  while (text[at] === '\n') at++;
  return at;
}

const blockIdOf = (node: JSONNode | undefined) => (typeof node?.attrs?.blockId === 'string' ? markdownBlockId(node.attrs.blockId) : '');

/** The block ids of the first node that has `block`, and under it. An item's first paragraph is the item. */
function blockIds(node: JSONNode | null, block: string, inside = false, ids = new Set<string>()): Set<string> {
  if (!node) return ids;
  const id = blockIdOf(node);
  const item = node.type === 'listItem' || node.type === 'taskItem';
  const here = inside || (ids.size === 0 && (id === block || (item && blockIdOf(childrenOf(node)[0]) === block)));
  if (here && id) ids.add(id);
  for (const child of childrenOf(node)) blockIds(child, block, here, ids);
  return ids;
}

/** At most `most` characters from where the request starts, cut after a block where one fits. */
function page({ text, all, root }: Body, asked: GetEntityRequest, changed: number, most: number): Pick<EntityAnswer, 'text' | 'next' | 'noBlock'> {
  // A block id can be there twice: only its first place is named.
  const named = new Set<string>();
  const anchors = all.filter(({ id }) => !named.has(id) && named.add(id));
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
  if (cut - from > most) {
    cut = all.findLast(({ end }) => end > from && end <= from + most)?.end ?? from + most;
    if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--; // never inside a character
  }
  const answer: Pick<EntityAnswer, 'text' | 'next' | 'noBlock'> = { text: text.slice(from, cut) };
  if (noBlock) answer.noBlock = true;
  // Only the line breaks between two blocks are left out; a cut inside one keeps every character.
  const rest = all.some(({ end }) => end === cut) ? skipNewlines(text, cut) : cut;
  if (rest < text.length) {
    const anchor = anchors.findLast(({ start }) => start <= rest);
    answer.next = { id: asked.id, changed, ...(anchor ? { block: anchor.id, offset: rest - anchor.start } : { offset: rest }) };
  }
  return answer;
}
