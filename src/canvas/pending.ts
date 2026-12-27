// What the board shows of its cards before the loaded data has it: per card and part, with the write that set
// it. A part goes when that write fails, or with data loaded after the write landed; values are never compared.
// The drag in progress is no part of it. See docs/architecture/canvas.md#data.

import type { PlacementPart } from '../store/interface';
import type { Point } from './board';

interface PartValues {
  at: Point;
  size: { width?: number; height?: number };
  style: string;
}

interface Held<T> {
  value: T;
  /** Which write set it: any object of its own. */
  write: object;
  landed?: boolean;
}

type PendingCard = { readonly [P in PlacementPart]?: Held<PartValues[P]> };
export type Pending = ReadonlyMap<string, PendingCard>;

/** The card a drag has hold of, and where. */
export interface Dragged {
  id: string;
  at: Point;
}

/** A write has been asked for: the card shows what it sets from here on, over an earlier write's. */
export function hold<P extends PlacementPart>(pending: Pending, id: string, part: P, value: PartValues[P], write: object): Pending {
  return new Map(pending).set(id, { ...pending.get(id), [part]: { value, write } });
}

export const writeLanded = (pending: Pending, write: object) => each(pending, (held) => (held.write === write ? { ...held, landed: true } : held));
export const writeFailed = (pending: Pending, write: object) => each(pending, (held) => (held.write === write ? null : held));
/** Fresh data: it has every write that had landed. */
export const dataLoaded = (pending: Pending) => each(pending, (held) => (held.landed ? null : held));

/** Where cards are shown instead of where the loaded data has them. */
export function shownPlaces(pending: Pending, dragged: Dragged | null): ReadonlyMap<string, Point> {
  const places = new Map<string, Point>();
  for (const [id, { at }] of pending) if (at) places.set(id, at.value);
  if (dragged) places.set(dragged.id, dragged.at);
  return places;
}

/** Changes every held part; one `change` gives null for goes. The same map if nothing did. */
function each(pending: Pending, change: (held: Held<unknown>) => Held<unknown> | null): Pending {
  let changed = false;
  const next = new Map<string, PendingCard>();
  for (const [id, card] of pending) {
    const parts = Object.entries(card).flatMap(([part, held]) => {
      const kept = change(held);
      if (kept !== held) changed = true;
      return kept ? [[part, kept] as const] : [];
    });
    if (parts.length > 0) next.set(id, Object.fromEntries(parts) as PendingCard);
  }
  return changed ? next : pending;
}
