// Title field + Tiptap body for one entity. Used by the center pane and, compact, by the
// Inspector's relation view. Mount with `key={entity.id}`.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Entity } from '../core/types';
import { BlockEditor, type BlockRevealRequest } from '../editor/BlockEditor';
import type { OpenLinkDetail } from '../editor/relationLinkExt';
import type { BlockMove, MovedBlocks } from '../ui/blockMoveSteps';
import { graphStore } from '../store';
import { useLatest } from '../ui/useLatest';
import { TitleSaver } from './titleSaver';

interface EntityEditorProps {
  entity: Entity;
  autofocus?: boolean;
  compact?: boolean;
  /** Optional override for the title input placeholder (display-only, never saved). */
  titlePlaceholder?: string;
  onError: (error: unknown) => void;
  onOpenLink: (link: OpenLinkDetail) => void;
  /** Show one block of the body (a block link was opened). */
  reveal?: BlockRevealRequest | null;
  /** A block starts to move to the end of another note (BlockEditor). */
  onMove?: (move: BlockMove, moved: Promise<MovedBlocks>) => void;
  /** The user edited the title or the body. */
  onEdit?: () => void;
}

export function EntityEditor({ entity, autofocus = false, compact = false, titlePlaceholder, onError, onOpenLink, reveal = null, onMove, onEdit }: EntityEditorProps) {
  const entityId = entity.id;
  const [title, setTitle] = useState(entity.title ?? '');
  const titleRef = useLatest(title);
  const callbacks = useLatest({ onError });
  const titleSaverRef = useRef<TitleSaver | null>(null);

  const showTitle = (value: string) => {
    titleRef.current = value; // a body save may name the note before the next render (recreateAs)
    setTitle(value);
  };
  /** Created on first edit (an event handler), reused until unmount. */
  const titleSaver = () =>
    (titleSaverRef.current ??= new TitleSaver({
      store: graphStore,
      entityId,
      onError: (error) => callbacks.current.onError(error),
      onReplaced: showTitle,
    }));

  /** If the body is saved after a permanent delete elsewhere, the note comes back with this title. */
  const recreateAs = useCallback(() => ({ title: titleRef.current }), [titleRef]);

  // Failures are reported through onError and kept for retry by flushPendingSaves().
  const flushTitle = () => void titleSaverRef.current?.flush().catch(() => {});
  useEffect(() => () => void titleSaverRef.current?.flush().catch(() => {}), []);

  const isRelation = entity.kind === 'relation';

  return (
    <>
      <input
        className={compact ? 'title-input compact' : 'title-input'}
        value={title}
        placeholder={titlePlaceholder ?? (isRelation ? 'Relation title (e.g. “supports”)' : 'Title (optional)')}
        aria-label={isRelation ? 'Relation title' : 'Title'}
        onChange={(e) => {
          onEdit?.();
          showTitle(e.target.value);
          titleSaver().edit(e.target.value);
        }}
        onBlur={flushTitle}
      />
      <BlockEditor
        key={entityId}
        entityId={entityId}
        initialContent={entity.content}
        recreateAs={recreateAs}
        autofocus={autofocus}
        compact={compact}
        placeholder={
          isRelation
            ? "Notes about this relation: type '/' for commands, '[[' to link…"
            : "Start writing: type '/' for commands, '[[' to link…"
        }
        onError={onError}
        onOpenLink={onOpenLink}
        reveal={reveal}
        onMove={onMove}
        onEdit={onEdit}
      />
    </>
  );
}

/**
 * The Inspector's editor of a link. An editor reads its title and notes once, on mount, and the Inspector's own
 * copy can be old by then, so they are read here, when it is about to mount (decision #139).
 */
export function InspectorEditor({ id, copy, ...props }: Omit<EntityEditorProps, 'entity' | 'compact'> & { id: string; copy: Entity }) {
  const [entity, setEntity] = useState<Entity | null>(); // undefined while reading
  const found = entity != null && entity.deletedAt == null;
  // A link found deleted or missing may be restored since: it is read again then, and whenever the Inspector's
  // own copy changes. One that was found is not read again.
  const again = entity === undefined || found ? null : copy;
  useEffect(() => {
    if (found) return;
    let wanted = true;
    graphStore.getEntity(id).then(
      (read) => wanted && setEntity(read),
      // Thrown while rendering, to the boundary around it, which reports it and offers Retry.
      (error: unknown) => wanted && setEntity(() => { throw error; }),
    );
    return () => void (wanted = false);
  }, [id, found, again]);

  // Its place is held meanwhile, at the size of an empty editor, so what is below doesn't move.
  if (entity === undefined) {
    return (
      <>
        <div className="title-space compact">&nbsp;</div>
        <div className="editor-shell compact"><div className="block-editor" /></div>
      </>
    );
  }
  if (!entity || entity.deletedAt != null) return null;
  return <EntityEditor {...props} entity={entity} compact />; // no await between the read and this mount
}
