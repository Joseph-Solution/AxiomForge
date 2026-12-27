// What one gesture writes for one card or many (docs/architecture/canvas.md#selecting-several). Pure, and linear
// in the number of cards.

import type { ViewPlacement } from '../core/types';
import { withHidden, type BoardNode, type Point, type StoredSize } from './board';
import type { PlacementChange } from './placementSteps';

export type Places = ReadonlyMap<string, Point>;

/** Every place shifted by `by`. */
export function shifted(places: Places, by: Point): Map<string, Point> {
  const to = new Map<string, Point>();
  for (const [id, { x, y }] of places) to.set(id, { x: x + by.x, y: y + by.y });
  return to;
}

/** Where a drop puts them: the card in hand on a whole number, as one card alone, and the rest shifted as far. */
export function dropped(places: Places, held: string, by: Point): Map<string, Point> {
  const from = places.get(held)!;
  const at = { x: Math.round(from.x + by.x), y: Math.round(from.y + by.y) };
  return shifted(places, { x: at.x - from.x, y: at.y - from.y }).set(held, at);
}

/** The write of a move: the place of each card, and nothing else of it. */
export function moveChanges(
  viewId: string,
  nodes: readonly Pick<BoardNode, 'id' | 'hideOnRemove'>[],
  to: Places,
  placements: readonly ViewPlacement[],
): PlacementChange[] {
  const stored = new Map(placements.map((p) => [p.entityId, p]));
  return nodes.map(({ id, hideOnRemove }) => {
    const before = stored.get(id);
    const { x, y } = to.get(id)!;
    // Moving an automatic hub pins it: from now on it has its own placement.
    const placement: ViewPlacement = { viewId, entityId: id, x, y, width: before?.width, height: before?.height, styleJson: before?.styleJson ?? '{}' };
    // An N-ary hub is on the board whether it has a placement or not: moving one that has none pins it.
    return { entityId: id, placement, only: ['at'], adds: hideOnRemove };
  });
}

/** The write of a resize: the size of one card, and nothing else of it. An empty `size` takes its own away. */
export function sizeChange(
  viewId: string,
  { id, x, y }: Pick<BoardNode, 'id' | 'x' | 'y'>,
  { width, height }: StoredSize,
  placements: readonly ViewPlacement[],
): PlacementChange {
  const before = placements.find((p) => p.entityId === id);
  const placement: ViewPlacement = { viewId, entityId: id, x: Math.round(x), y: Math.round(y), width, height, styleJson: before?.styleJson ?? '{}' };
  return { entityId: id, placement, only: ['size'] };
}

/**
 * The write that takes cards off the board: what each one's own × does. An N-ary hub, which would come straight back,
 * is hidden; another card loses its placement, and with none stored it has nothing to lose and is left out.
 */
export function removeChanges(
  viewId: string,
  nodes: readonly Pick<BoardNode, 'id' | 'x' | 'y' | 'hideOnRemove'>[],
  placements: readonly ViewPlacement[],
): PlacementChange[] {
  const stored = new Map(placements.map((p) => [p.entityId, p]));
  return nodes.flatMap(({ id, x, y, hideOnRemove }): PlacementChange[] => {
    const before = stored.get(id);
    if (!hideOnRemove) return before ? [{ entityId: id, placement: null }] : [];
    const placement: ViewPlacement = { viewId, entityId: id, x: Math.round(x), y: Math.round(y), width: before?.width, height: before?.height, styleJson: withHidden(before?.styleJson, true) };
    return [{ entityId: id, placement, only: ['style'], adds: true }];
  });
}
