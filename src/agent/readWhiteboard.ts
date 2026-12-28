// read_whiteboard: list whiteboards, or read one whiteboard's cards and drawn relations as the app
// builds it (buildBoard), cut to size, with what to ask for the rest (docs/architecture/agent-access.md).

import { buildBoard, nodeCenter } from '../canvas/board';
import { loadBoardData } from '../canvas/boardData';
import type { Entity } from '../core/types';
import { relationName } from '../inspector/connections';
import type { ReadingStore } from '../store/visibleStore';
import { member, type GetEntityRequest, type Member } from './getEntity';

export const BOARD_LIMITS = { cards: 200, relations: 200, members: 20 };

export interface ReadWhiteboardRequest {
  board?: string;
  cardsFrom?: number;
  relationsFrom?: number;
}

export interface CardAnswer {
  id: string;
  kind: Entity['kind'];
  name: string;
  x: number;
  y: number;
}

export interface BoardRelationAnswer {
  id: string;
  name: string;
  x?: number;
  y?: number;
  members: Member[];
  notOnBoard?: number;
  moreMembers?: { count: number; next: GetEntityRequest };
}

export interface WhiteboardAnswer {
  id: string;
  title: string;
  cards?: CardAnswer[];
  moreCards?: { count: number; next: ReadWhiteboardRequest };
  relations?: BoardRelationAnswer[];
  moreRelations?: { count: number; next: ReadWhiteboardRequest };
}

export interface WhiteboardListAnswer {
  boards: Array<{ id: string; title: string }>;
}

export const BOARD_NOT_FOUND = { error: 'There is no whiteboard with that id.' };

const whole = (n: number) => Math.round(n) || 0;
const middleOf = (node: Parameters<typeof nodeCenter>[0]) => {
  const { x, y } = nodeCenter(node);
  return { x: whole(x), y: whole(y) };
};
const readingOrder = (a: CardAnswer, b: CardAnswer) =>
  a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** One request at any size: reads once from the store, then cuts to `halvings`. */
export async function readWhiteboard(
  store: ReadingStore,
  request: ReadWhiteboardRequest,
): Promise<(halvings?: number) => WhiteboardListAnswer | WhiteboardAnswer | typeof BOARD_NOT_FOUND> {
  const whiteboards = (await store.listViews()).filter((view) => view.viewType === 'whiteboard');
  if (request.board == null) {
    const boards = whiteboards.map(({ id, title }) => ({ id, title }));
    return () => ({ boards });
  }
  const view = whiteboards.find((v) => v.id === request.board);
  if (!view) return () => BOARD_NOT_FOUND;

  const data = await loadBoardData(store, view.id);
  const board = buildBoard(data);
  const nodeIds = new Set(board.nodes.map((node) => node.id));
  const hubs = new Map(board.nodes.filter((node) => node.shape === 'hub').map((node) => [node.id, middleOf(node)]));
  const drawn = new Set([...hubs.keys(), ...board.edges.map((e) => e.relationId), ...board.loops.map((l) => l.relationId)]);
  const continuation = request.cardsFrom != null || request.relationsFrom != null;
  const wantCards = !continuation || request.cardsFrom != null;
  const wantRelations = !continuation || request.relationsFrom != null;

  const cards = wantCards
    ? board.nodes
        .filter((node) => node.shape === 'card')
        .map((node): CardAnswer => ({ id: node.id, kind: node.entity.kind, name: node.label, ...middleOf(node) }))
        .sort(readingOrder)
    : [];
  const relations = wantRelations
    ? data.relations
        .filter(({ relation }) => drawn.has(relation.id))
        .map(({ relation, roles }) => {
          const onBoard = roles.filter((role) => nodeIds.has(role.targetId));
          return { id: relation.id, name: relationName(relation, roles), changed: relation.updatedAt, at: hubs.get(relation.id), members: onBoard.map(member), notOnBoard: roles.length - onBoard.length };
        })
    : [];

  return (halvings = 0) => {
    const [cardLimit, relationLimit, memberLimit] = [BOARD_LIMITS.cards, BOARD_LIMITS.relations, BOARD_LIMITS.members].map((n) => Math.max(1, n >> halvings));
    const answer: WhiteboardAnswer = { id: view.id, title: view.title };
    if (wantCards) {
      const from = request.cardsFrom ?? 0;
      answer.cards = cards.slice(from, from + cardLimit);
      const count = cards.length - from - cardLimit;
      if (count > 0) answer.moreCards = { count, next: { board: view.id, cardsFrom: from + cardLimit } };
    }
    if (wantRelations) {
      const from = request.relationsFrom ?? 0;
      answer.relations = relations.slice(from, from + relationLimit).map(({ id, name, changed, at, members, notOnBoard }) => {
        const found: BoardRelationAnswer = { id, name, ...(at ?? {}), members: members.slice(0, memberLimit) };
        if (notOnBoard > 0) found.notOnBoard = notOnBoard;
        const count = members.length - memberLimit;
        if (count > 0) found.moreMembers = { count, next: { id, changed, membersFrom: notOnBoard > 0 ? 0 : memberLimit } };
        return found;
      });
      const count = relations.length - from - relationLimit;
      if (count > 0) answer.moreRelations = { count, next: { board: view.id, relationsFrom: from + relationLimit } };
    }
    return answer;
  };
}
