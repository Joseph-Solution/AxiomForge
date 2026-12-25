// Move to folder…: where a note or a folder goes, chosen with the keyboard or the mouse (T1.16,
// docs/architecture/list.md#folders). The choices are folderChoices.ts.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Folder } from '../core/types';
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
  const [active, setActive] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const moving = target.kind === 'folder' ? target.folder.id : null;
  const here = target.kind === 'folder' ? target.folder.parentId : target.entity.folderId;
  const name = target.kind === 'folder' ? target.folder.name : target.entity.name;
  const choices = useMemo(() => folderChoices(folders, search, moving), [folders, search, moving]);
  const at = Math.min(active, choices.length - 1);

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

  useEffect(() => {
    panel.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const count = choices.length;
    if (event.key === 'ArrowDown' && count > 0) setActive((at + 1) % count);
    else if (event.key === 'ArrowUp' && count > 0) setActive((at - 1 + count) % count);
    else if (event.key === 'Enter' && choices[at]) onPick(choices[at].id);
    else if (event.key === 'Escape') onCancel();
    else {
      event.stopPropagation(); // a key for the search box, never a shortcut's
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="folder-picker" role="dialog" aria-label="Move to folder" ref={panel}>
      <div className="folder-picker-title">Move “{name}” to…</div>
      <input
        type="text"
        className="move-picker-search"
        placeholder="Find a folder"
        aria-label="Find a folder"
        role="combobox"
        aria-expanded
        aria-controls="folder-picker-choices"
        aria-activedescendant={choices[at] ? `folder-choice-${choices[at].id ?? 'top'}` : undefined}
        autoFocus
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div id="folder-picker-choices" className="folder-picker-choices" role="listbox" aria-label="Folders">
        {choices.length === 0 && <div className="move-picker-empty">No folder matches.</div>}
        {choices.map((choice, i) => (
          <div
            key={choice.id ?? 'top'}
            id={`folder-choice-${choice.id ?? 'top'}`}
            role="option"
            aria-selected={i === at}
            className={i === at ? 'block-menu-item active' : 'block-menu-item'}
            style={{ '--depth': choice.depth } as React.CSSProperties}
            onMouseDown={(event) => event.preventDefault()} // the search box keeps the focus
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(choice.id)}
          >
            <span className="block-menu-title">{choice.name}</span>
            {choice.path && <span className="entity-path muted">{choice.path}</span>}
            {choice.id === (here ?? null) && <span className="muted folder-here">here</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
