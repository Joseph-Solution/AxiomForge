// Drag-and-drop payload type for an entity dragged from the list onto the whiteboard.
// Kept separate from boardData.ts so EntityRows does not pull the whiteboard model into the entry chunk.

/** Drag-and-drop payload type for an entity dragged from the list: JSON `{ id, kind, name }`. */
export const ENTITY_DRAG_TYPE = 'application/x-axiomforge-entity';
