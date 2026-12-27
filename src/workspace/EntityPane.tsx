// Center pane: the selected entity's title and body. Mount with `key={entity.id}`.
// List and Inspector refresh themselves from the store's change feed (IGraphStore.subscribe).

import type { Entity } from '../core/types';
import type { BlockRevealRequest } from '../editor/BlockEditor';
import type { OpenLinkDetail } from '../editor/relationLinkExt';
import type { BlockMove, MovedBlocks } from '../ui/blockMoveSteps';
import { EntityEditor } from './EntityEditor';
import type { PendingDraft } from './pendingDraft';

interface EntityPaneProps {
  entity: Entity;
  autofocus?: boolean;
  draft?: PendingDraft | null;
  onError: (error: unknown) => void;
  onOpenLink: (link: OpenLinkDetail) => void;
  reveal?: BlockRevealRequest | null;
  /** A block starts to move to the end of another note. */
  onMove?: (move: BlockMove, moved: Promise<MovedBlocks>) => void;
  /** The user edited the title or the body. */
  onEdit: () => void;
}

export function EntityPane({ entity, autofocus = false, draft = null, onError, onOpenLink, reveal = null, onMove, onEdit }: EntityPaneProps) {
  return (
    <section className="pane editor-pane" aria-label="Editor">
      <div className="editor-meta">
        <span className={`kind kind-${entity.kind}`}>{entity.kind}</span>
        {entity.deletedAt != null && <span className="badge-deleted">deleted</span>}
      </div>
      <EntityEditor entity={entity} autofocus={autofocus} draft={draft} onError={onError} onOpenLink={onOpenLink} reveal={reveal} onMove={onMove} onEdit={onEdit} />
    </section>
  );
}
