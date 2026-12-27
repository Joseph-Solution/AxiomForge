// Pure chooser list and undo step for linking two note cards on a whiteboard (decision #153).

import type { BoardEntity, IGraphStore } from '../store/interface';
import { quoted } from '../ui/entitySteps';
import type { UndoStep } from '../ui/undoHistory';
import type { BoardNode } from './board';

export const LINK_CHOICES_LIMIT = 50;
export interface LinkChoice { id: string; name: string; hint: string | null; }

const compareNames = new Intl.Collator(undefined, { sensitivity: 'base' }).compare;

function previewOf(entity: Pick<BoardEntity, 'title' | 'plainText'>): string | null {
  const lines = entity.plainText.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = entity.title?.trim() ? lines[0] : lines[1];
  return line ? line.slice(0, 60) : null;
}

/** Note cards on the board other than `sourceId`, filtered by every search word, A–Z. */
export function linkChoices(nodes: readonly Pick<BoardNode, 'id' | 'shape' | 'label' | 'entity'>[], sourceId: string, search: string): { choices: LinkChoice[]; total: number } {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = nodes.filter((n) => n.shape === 'card' && n.id !== sourceId && (words.length === 0 || words.every((w) => n.label.toLowerCase().includes(w))));
  matched.sort((a, b) => compareNames(a.label, b.label) || (a.id < b.id ? -1 : 1));
  const shown = matched.slice(0, LINK_CHOICES_LIMIT);
  const counts = new Map<string, number>();
  for (const n of shown) counts.set(n.label, (counts.get(n.label) ?? 0) + 1);
  return { total: matched.length, choices: shown.map((n) => ({ id: n.id, name: n.label, hint: (counts.get(n.label) ?? 0) > 1 ? previewOf(n.entity) : null })) };
}

/** Undo sends the drawn link to the Trash; Redo brings it back only while both notes are active. */
export function drawnLinkStep(store: Pick<IGraphStore, 'deleteEntity' | 'restoreEntity'>, ids: { relationId: string; sourceId: string; targetId: string }, names: { source: string; target: string }): UndoStep {
  const { relationId, sourceId, targetId } = ids;
  const pair = `${quoted(names.source)} to ${quoted(names.target)}`;
  return {
    label: `Linked ${pair}`, what: `linking ${pair}`, ids: [relationId, sourceId, targetId],
    undo: () => store.deleteEntity(relationId, { expect: 'active' }),
    redo: () => store.restoreEntity(relationId, { expect: 'deleted', active: [sourceId, targetId] }),
  };
}
