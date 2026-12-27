// Move to folder…: where a note or a folder goes, chosen with the keyboard or the mouse (T1.16,
// docs/architecture/list.md#folders). The choices are folderChoices.ts; the combobox is ChoicePicker.tsx.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Folder } from '../core/types';
import { ChoicePicker } from '../ui/ChoicePicker';
import { folderChoices } from './folderChoices';
import type { MoveTarget } from './EntityRows';

interface FolderPickerProps {
  target: MoveTarget;
  folders: readonly Folder[];
  onPick: (folderId: string | null) => void;
  onCancel: () => void;
}

/** ↑/↓ choose, Enter moves, Esc or a click elsewhere gives up; the focus then goes back where it was. */
export function FolderPicker({ target, folders, onPick, onCancel }: FolderPickerProps) {
  const [search, setSearch] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const moving = target.kind === 'folder' ? target.folder.id : null;
  const here = target.kind === 'folder' ? target.folder.parentId : target.entity.folderId;
  const name = target.kind === 'folder' ? target.folder.name : target.entity.name;
  const choices = useMemo(() => folderChoices(folders, search, moving), [folders, search, moving]);

  // The focus goes back to what had it. Read before the search box is there: it takes the focus as it is
  // added, before any effect of this runs.
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useLayoutEffect(() => {
    return () => {
      // Once the panel is gone; unless the user put the focus somewhere else meanwhile.
      queueMicrotask(() => {
        const now = document.activeElement;
        if (before?.isConnected && (!now || now === document.body)) before.focus();
      });
    };
  }, [before]);

  useEffect(() => {
    const away = (event: MouseEvent) => {
      if (!panel.current?.contains(event.target as Node)) onCancel();
    };
    document.addEventListener('mousedown', away, true);
    return () => document.removeEventListener('mousedown', away, true);
  }, [onCancel]);

  return (
    <div className="folder-picker" role="dialog" aria-label="Move to folder" ref={panel} onMouseDown={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}>
      <div className="folder-picker-title">Move “{name}” to…</div>
      <ChoicePicker
        idPrefix="folder-picker"
        placeholder="Find a folder"
        inputLabel="Find a folder"
        listLabel="Folders"
        emptyText="No folder matches."
        listClassName="folder-picker-choices"
        autoFocus
        search={search}
        onSearch={setSearch}
        choices={choices}
        keyOf={(c) => c.id ?? 'top'}
        styleOf={(c) => ({ '--depth': c.depth }) as React.CSSProperties}
        renderChoice={(c) => (
          <>
            <span className="block-menu-title">{c.name}</span>
            {c.path && <span className="entity-path muted">{c.path}</span>}
            {c.id === (here ?? null) && <span className="muted folder-here">here</span>}
          </>
        )}
        onPick={(c) => onPick(c.id)}
        onCancel={onCancel}
      />
    </div>
  );
}
