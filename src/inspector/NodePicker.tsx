// Combobox for picking a node to add to a relation, or to swap a member for: the `[[` ranking (linkModel.ts) in the same
// SuggestionMenu popup, including "Create" for a new note.

import { useEffect, useRef, useState } from 'react';
import type { EntitySummary } from '../core/types';
import { blockNote, buildLinkItems, type LinkItem } from '../editor/linkModel';
import { SuggestionMenu, type MenuItem, type SuggestionMenuHandle } from '../editor/SuggestionMenu';
import { graphStore } from '../store';
import { useLatest } from '../ui/useLatest';

interface NodePickerProps {
  /** The relation being edited: never offered as its own member. */
  excludeId: string;
  picked: LinkItem | null;
  onPick: (item: LinkItem | null) => void;
  /** Enter with a node already picked. */
  onSubmit: () => void;
  onError: (error: unknown) => void;
  label?: string;
  /** Opened for one pick (a swap): it takes the focus, and Esc or leaving it ends it. */
  onCancel?: () => void;
}

function toMenuItem(item: LinkItem): MenuItem {
  return item.kind === 'create'
    ? { key: '__create', title: `Create “${item.title}”`, description: 'New note', icon: '+' }
    : {
        key: item.kind === 'block' ? `block:${item.block.blockId}` : item.entity.id,
        title: item.name,
        description: item.entity.kind === 'relation' ? 'Relation' : 'Note',
        icon: item.entity.kind === 'relation' ? '⟷' : '▤',
      };
}

export function NodePicker({ excludeId, picked, onPick, onSubmit, onError, label = 'Node to add', onCancel }: NodePickerProps) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  /** Read each time the menu opens; null until it is here. */
  const [entities, setEntities] = useState<EntitySummary[] | null>(null);
  /** The body of the note a `Note#text` query asks for. */
  const [blockBody, setBlockBody] = useState<{ noteId: string; content: string } | null>(null);
  const menuRef = useRef<SuggestionMenuHandle>(null);

  const latest = useLatest({ onError });

  useEffect(() => {
    if (!open) return;
    let stale = false;
    graphStore.listSummaries().then(
      (list) => !stale && setEntities(list),
      (error: unknown) => latest.current.onError(error),
    );
    return () => {
      stale = true;
      setEntities(null);
      setBlockBody(null);
    };
  }, [open, latest]);

  const noteId = entities && (blockNote(query, entities, null)?.id ?? null);
  useEffect(() => {
    if (!open || !noteId) return;
    let stale = false;
    graphStore.getEntity(noteId).then(
      (note) => !stale && setBlockBody({ noteId, content: note?.content ?? '' }),
      (error: unknown) => latest.current.onError(error),
    );
    return () => {
      stale = true;
    };
  }, [open, noteId, latest]);

  // Nothing to pick until both are here: without the list, Enter would create a second note with an
  // existing name; without the body, it would take a note where a block was asked for.
  const loading = !entities || (noteId !== null && blockBody?.noteId !== noteId);
  const items = loading
    ? []
    : buildLinkItems(query, entities, null, 8, blockBody?.content).filter(
        (item) => item.kind === 'create' || item.entity.id !== excludeId,
      );

  const choose = (index: number) => {
    const item = items[index];
    if (!item) return;
    onPick(item);
    setQuery(item.kind === 'create' ? item.title : item.name);
    setOpen(false);
  };

  return (
    <div className="node-picker">
      <input
        className="field"
        value={query}
        placeholder="Find or create a node…"
        aria-label={label}
        autoFocus={!!onCancel}
        role="combobox"
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          if (document.hasFocus()) onCancel?.(); // not when another window came to the front
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          if (picked) onPick(null);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
            onCancel?.();
            return;
          }
          if (open && menuRef.current?.onKeyDown(e.nativeEvent)) {
            e.preventDefault();
            return;
          }
          if (e.key === 'Enter' && picked) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === 'ArrowDown' && !open) {
            setOpen(true);
          }
        }}
      />
      {open && (
        <div className="node-picker-menu">
          <SuggestionMenu
            ref={menuRef}
            items={items.map(toMenuItem)}
            onSelect={choose}
            emptyText={loading ? 'Loading…' : 'Type a name to find or create a node'}
          />
        </div>
      )}
    </div>
  );
}
