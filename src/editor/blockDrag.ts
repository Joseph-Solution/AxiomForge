// Pure DOM drag-and-drop constants and event helpers for dragging blocks onto list rows.
// Kept separate from blockMove.ts (zero @tiptap imports) so the list and app shell stay out of the editor chunk.

/** Drag data of a block dragged by its ⋮⋮ (what the list's rows take). */
export const BLOCK_DRAG_TYPE = 'application/x-axiomforge-block';

export interface BlockDragData {
  noteId: string;
  /** In order; a folded heading's section is not named (the editor takes it along). */
  blockIds: string[];
}

/** Asks the open editor of `fromId` to move blocks of its note (a drop on a list row, App.tsx). */
export const MOVE_BLOCK_EVENT = 'axiomforge:move-block';

export interface MoveBlockRequest {
  fromId: string;
  blockIds: readonly string[];
  toId: string;
}

export function requestBlockMove(detail: MoveBlockRequest, target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent<MoveBlockRequest>(MOVE_BLOCK_EVENT, { detail }));
}

export function readBlockDrag(dataTransfer: DataTransfer): BlockDragData | null {
  try {
    const data = JSON.parse(dataTransfer.getData(BLOCK_DRAG_TYPE)) as Partial<BlockDragData>;
    const { noteId, blockIds } = data;
    const valid = typeof noteId === 'string' && Array.isArray(blockIds) && blockIds.length > 0 && blockIds.every((id) => typeof id === 'string' && id);
    return valid ? { noteId, blockIds } : null;
  } catch {
    return null;
  }
}
