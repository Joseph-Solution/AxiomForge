// Loads everything a whiteboard renders, through IGraphStore only.

import type { Entity, ViewPlacement } from '../core/types';
import type { BoardEntity, EntityRelationsResult, IGraphStore } from '../store/interface';
import { CARD_H, CARD_W, HUB_H, HUB_W, freeSpot, isHiddenPlacement, nodeCenter, whereDrawn, withHidden, type Board, type Point } from './board';
export { ENTITY_DRAG_TYPE } from './dragType';

export interface BoardData {
  placements: ViewPlacement[];
  entities: Map<string, BoardEntity>;
  relations: EntityRelationsResult<BoardEntity>[];
}

/** The default whiteboard seeded by `IGraphStore.init` (the first one, if several exist). */
export async function defaultWhiteboardId(store: IGraphStore): Promise<string> {
  const board = (await store.listViews()).find((view) => view.viewType === 'whiteboard');
  if (!board) throw new Error('No whiteboard found');
  return board.id;
}

/** Everything the board renders, in one store read whatever its size (T1.11, docs/architecture/canvas.md#loading-a-board). */
export async function loadBoardData(store: IGraphStore, viewId: string): Promise<BoardData> {
  const { placements, entities, relations } = await store.getBoard(viewId);
  return { placements, entities: new Map(entities.map((entity) => [entity.id, entity])), relations };
}

/**
 * Place (or move) an entity so its card (or hub, for a relation) is centered on a world point.
 * Moving an existing placement keeps its size and style; placing a hidden entity shows it again.
 */
export function placementAt(
  viewId: string,
  entity: Pick<Entity, 'id' | 'kind'>,
  center: { x: number; y: number },
  existing?: ViewPlacement,
): ViewPlacement {
  const [defaultW, defaultH] = entity.kind === 'relation' ? [HUB_W, HUB_H] : [CARD_W, CARD_H];
  const w = existing?.width ?? defaultW;
  const h = existing?.height ?? defaultH;
  return {
    viewId,
    entityId: entity.id,
    x: Math.round(center.x - w / 2),
    y: Math.round(center.y - h / 2),
    width: existing?.width,
    height: existing?.height,
    styleJson: withHidden(existing?.styleJson, false),
  };
}

/** Show on the whiteboard, asked for in the list. */
export type ShowRequest = Pick<Entity, 'id' | 'kind'> & { name: string };

/**
 * What Show on the whiteboard does: `at` goes to the middle of the view. With `placement`, nothing stands
 * for it on the board yet, and that is to be written first: in the free place nearest to `middle`, or, for
 * one hidden on this board (`hidden`), where it was.
 */
export function showOnBoard(
  viewId: string,
  request: ShowRequest,
  { placements }: Pick<BoardData, 'placements'>,
  board: Board,
  middle: Point,
): { at: Point; placement?: ViewPlacement; hidden?: boolean } {
  const at = whereDrawn(board, request.id);
  if (at) return { at };
  const [w, h] = request.kind === 'relation' ? [HUB_W, HUB_H] : [CARD_W, CARD_H];
  const centerOf = ({ x, y, width, height }: ViewPlacement) => nodeCenter({ x, y, w: width ?? w, h: height ?? h });
  const existing = placements.find((p) => p.entityId === request.id);
  if (existing) {
    // Not hidden, and still not drawn: back from the Trash, and the board hasn't read it again yet.
    if (!isHiddenPlacement(existing)) return { at: centerOf(existing) };
    return { at: centerOf(existing), placement: { ...existing, styleJson: withHidden(existing.styleJson, false) }, hidden: true };
  }
  const placement = placementAt(viewId, request, freeSpot(board.nodes, middle, { w, h }));
  return { at: centerOf(placement), placement };
}

/**
 * The data as if these automatic hubs were placed: what dragging one does, before it is dropped.
 * Where they are placed is the drag's to say (`moveNodes`).
 */
export function withPinned(data: BoardData, ids: readonly string[]): BoardData {
  const relations = new Map(data.relations.map(({ relation }) => [relation.id, relation]));
  const hubs = ids.flatMap((id) => relations.get(id) ?? []);
  if (hubs.length === 0) return data;
  return {
    ...data,
    placements: [...data.placements, ...hubs.map(({ id }) => ({ viewId: '', entityId: id, x: 0, y: 0, styleJson: '{}' }))],
    entities: new Map([...data.entities, ...hubs.map((relation): [string, BoardEntity] => [relation.id, relation])]),
  };
}
