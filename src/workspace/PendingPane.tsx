// Plain-text body overlay shown from a "+ Note" / "+ Relation" click until the real editor mounts
// (docs/architecture/editor.md#typing-right-after-create).

import { useLayoutEffect, useRef } from 'react';
import type { PendingDraft } from './pendingDraft';

export function PendingPane({ draft }: { draft: PendingDraft }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const isRelation = draft.kind === 'relation';

  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    draft.bindField(() => {
      const [start, end] = [field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length];
      const back = field.selectionDirection === 'backward';
      return { value: field.value, anchor: back ? end : start, head: back ? start : end, focused: document.activeElement === field };
    });
    return () => draft.bindField(null);
  }, [draft]);

  return (
    <section
      className="pane pending-pane"
      aria-label={isRelation ? 'New relation' : 'New note'}
      onMouseDown={(event) => event.target !== ref.current && event.preventDefault()}
    >
      <div className="editor-meta">
        <span className={`kind kind-${draft.kind}`}>{draft.kind}</span>
      </div>
      <div className="title-space" aria-hidden="true">
        {isRelation ? 'Relation title (e.g. “supports”)' : 'Title (optional)'}
      </div>
      <textarea
        ref={ref}
        className="pending-body"
        aria-label={isRelation ? 'Relation notes' : 'Note text'}
        placeholder={isRelation ? "Notes about this relation: type '/' for commands, '[[' to link…" : "Start writing: type '/' for commands, '[[' to link…"}
        defaultValue={draft.value}
        onChange={(event) => draft.type(event.target.value)}
        onCompositionStart={() => draft.setComposing(true)}
        onCompositionEnd={(event) => {
          draft.type(event.currentTarget.value);
          draft.setComposing(false);
        }}
        onBlur={() => document.activeElement !== ref.current && draft.leave()}
      />
    </section>
  );
}
