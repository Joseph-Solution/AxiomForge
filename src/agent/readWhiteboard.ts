// read_whiteboard: list whiteboards, or read one whiteboard's cards and drawn relations as the app
// builds it (buildBoard), cut to size, with what to ask for the rest (docs/architecture/agent-access.md).

import { buildBoard, nodeCenter } from '../canvas/board';
import { loadBoardData } from '../canvas/boardData';
import { getDisplayName } from '../core/tiptap';
import type { Entity } from '../core/types';
import { relationName } from '../inspector/connections';
import type { ReadingStore } from '../store/visibleStore';
import { member, type Member } from './getEntity';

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
  otherMembers?: number;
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

const middleOf = (node: Parameters<typeof nodeCenter>[0]) => {
  const { x, y } = nodeCenter(node);
  return { x: Math.round(x) || 0, y: Math.round(y) || 0 };
};
const readingOrder = (a: Pick<CardAnswer, 'id' | 'x' | 'y'>, b: typeof a) =>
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
  const cardsFrom = continuation ? request.cardsFrom : 0;
  const relationsFrom = continuation ? request.relationsFrom : 0;
  const cards = board.nodes.filter((node) => node.shape === 'card')
    .map((node) => ({ id: node.id, ...middleOf(node) })).sort(readingOrder);
  const relationIds = data.relations.map(({ relation }) => relation.id).filter((id) => drawn.has(id));
  const cardPage = cardsFrom == null ? [] : cards.slice(cardsFrom, cardsFrom + BOARD_LIMITS.cards);
  const relationPage = relationsFrom == null ? [] : relationIds.slice(relationsFrom, relationsFrom + BOARD_LIMITS.relations);
  const namedCards = (await store.getEntities(cardPage.map(({ id }) => id)))
    .map((entity, i) => ({ ...cardPage[i], kind: entity!.kind, name: getDisplayName(entity!) }));
  const byId = new Map((await store.getRelations(relationPage)).map((row) => [row.relation.id, row]));
  const namedRelations = relationPage.map((id) => {
    const { relation, roles } = byId.get(id)!;
    const members = roles.filter((role) => nodeIds.has(role.targetId)).slice(0, BOARD_LIMITS.members).map(member);
    return { id, name: relationName(relation, roles), ...hubs.get(id), members, total: roles.length };
  });

  return (halvings = 0) => {
    const [cardLimit, relationLimit, memberLimit] = [BOARD_LIMITS.cards, BOARD_LIMITS.relations, BOARD_LIMITS.members].map((n) => Math.max(1, n >> halvings));
    const answer: WhiteboardAnswer = { id: view.id, title: view.title };
    if (cardsFrom != null) {
      answer.cards = namedCards.slice(0, cardLimit);
      const count = cards.length - cardsFrom - cardLimit;
      if (count > 0) answer.moreCards = { count, next: { board: view.id, cardsFrom: cardsFrom + cardLimit } };
    }
    if (relationsFrom != null) {
      answer.relations = namedRelations.slice(0, relationLimit).map(({ total, members, ...relation }) => {
        const shown = members.slice(0, memberLimit);
        const otherMembers = total - shown.length;
        return { ...relation, members: shown, ...(otherMembers > 0 && { otherMembers }) };
      });
      const count = relationIds.length - relationsFrom - relationLimit;
      if (count > 0) answer.moreRelations = { count, next: { board: view.id, relationsFrom: relationsFrom + relationLimit } };
    }
    return answer;
  };
}
