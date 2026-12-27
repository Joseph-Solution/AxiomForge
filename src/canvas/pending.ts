// What the board shows of its cards before the loaded data has it: per card and part, with the write that set
// it. A part goes when that write fails, or with data loaded after the write landed; values are never compared.
// The drag in progress is no part of it. See docs/architecture/canvas.md#data.

import type { Point, Size, StoredSize } from './board';

interface PartValues {
  at: Point;
  size: StoredSize;
  style: string;
  /** Its removal or hiding has been asked for: draws nothing, but it isn't asked for twice. */
  removed: true;
}

interface Held<T> {
  value: T;
  /** Which write set it: any object of its own. */
  write: object;
  landed?: boolean;
}

type Part = keyof PartValues;
type PendingCard = { readonly [P in Part]?: Held<PartValues[P]> };
export type Pending = ReadonlyMap<string, PendingCard>;

/** The cards a drag has hold of, and where; `id` is the one under the pointer. With `size`, its handle is dragged. */
export interface Dragged {
  id: string;
  places: ReadonlyMap<string, Point>;
  size?: Size;
}

/** A write has been asked for: the card shows what it sets from here on, over an earlier write's. */
export const hold = <P extends Part>(pending: Pending, id: string, part: P, value: PartValues[P], write: object): Pending =>
  holdAll(pending, part, [[id, value]], write);

/** `hold` for the many cards of one write, with one copy of the map however many there are. */
export function holdAll<P extends Part>(pending: Pending, part: P, values: Iterable<readonly [string, PartValues[P]]>, write: object): Pending {
  const next = new Map(pending);
  for (const [id, value] of values) next.set(id, { ...next.get(id), [part]: { value, write } });
  return next;
}

export const writeLanded = (pending: Pending, write: object) => each(pending, (held) => (held.write === write ? { ...held, landed: true } : held));
export const writeFailed = (pending: Pending, write: object) => each(pending, (held) => (held.write === write ? null : held));
/** Fresh data: it has every write that had landed. */
export const dataLoaded = (pending: Pending) => each(pending, (held) => (held.landed ? null : held));

/** Where cards are shown instead of where the loaded data has them. */
export function shownPlaces(pending: Pending, dragged: Dragged | null): ReadonlyMap<string, Point> {
  const places = new Map<string, Point>();
  for (const [id, { at }] of pending) if (at) places.set(id, at.value);
  for (const [id, at] of dragged?.places ?? []) places.set(id, at);
  return places;
}

/** The sizes cards are shown at instead of the loaded ones; an empty one is the default. */
export function shownSizes(pending: Pending, dragged: Dragged | null): ReadonlyMap<string, StoredSize> {
  const sizes = new Map<string, StoredSize>();
  for (const [id, { size }] of pending) if (size) sizes.set(id, size.value);
  if (dragged?.size) sizes.set(dragged.id, { width: dragged.size.w, height: dragged.size.h });
  return sizes;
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
