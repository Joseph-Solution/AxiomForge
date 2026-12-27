// Link to…: chooser by name over the note cards on this board (decision #153). Reuses MenuFrame + ChoicePicker.

import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { DrawLink } from '../app/useEntityActions';
import { ChoicePicker } from '../ui/ChoicePicker';
import { MenuFrame } from '../ui/ContextMenu';
import type { MenuAnchor } from '../ui/menu';
import type { Viewport } from '../ui/viewState';
import type { BoardNode } from './board';
import { linkChoices } from './linkCards';

export interface LinkPickState { sourceId: string; anchor: MenuAnchor; viewport: Viewport; }

interface LinkPickerProps {
  pick: LinkPickState; nodes: readonly BoardNode[]; nodesById: ReadonlyMap<string, BoardNode>;
  viewId: string; viewport: Viewport; far: boolean; boardRef: RefObject<HTMLDivElement | null>;
  near: () => Element | null; onDone: () => void; onLink: (link: DrawLink) => void;
}

export function LinkPicker({ pick, nodes, nodesById, viewId, viewport, far, boardRef, near, onDone, onLink }: LinkPickerProps) {
  const [search, setSearch] = useState('');
  const source = pick.viewport === viewport ? nodesById.get(pick.sourceId) : undefined;
  const valid = !!source && source.shape === 'card';
  useEffect(() => {
    if (valid) return;
    onDone();
    if (!source) queueMicrotask(() => { if (!document.activeElement || document.activeElement === document.body) boardRef.current?.focus({ preventScroll: true }); });
  }, [valid, source, onDone, boardRef]);

  const { choices, total } = useMemo(() => (valid ? linkChoices(nodes, source.id, search) : { choices: [], total: 0 }), [valid, nodes, source, search]);
  if (!valid) return null;

  const focusBack = () => {
    const id = source.id;
    queueMicrotask(() => {
      const card = !far ? boardRef.current?.querySelector<HTMLElement>(`[data-board-id="${CSS.escape(id)}"]`) : null;
      (card ?? boardRef.current)?.focus({ preventScroll: true });
    });
  };
  const more = total - choices.length;

  return (
    <MenuFrame label={`Link ${source.label} to`} anchor={pick.anchor} near={near} searching role="dialog" onClose={onDone} onCancel={() => { onDone(); focusBack(); }}>
      <div className="move-picker link-picker">
        <div className="folder-picker-title" title={source.label}>Link “{source.label}” to…</div>
        <ChoicePicker
          idPrefix="link-picker" placeholder="Find a card on this board" inputLabel="Link to note" listLabel="Cards on this board"
          emptyText={search.trim() ? 'No cards match.' : 'No other note cards on this board.'} listClassName="link-picker-choices"
          search={search} onSearch={setSearch} choices={choices} keyOf={(c) => c.id} titleOf={(c) => c.name}
          renderChoice={(c) => (<><span className="block-menu-title">{c.name}</span>{c.hint && <span className="link-picker-hint muted">{c.hint}</span>}</>)}
          footer={more > 0 ? <div className="move-picker-empty">{more} more — type to narrow</div> : undefined}
          onPick={(c) => { onDone(); focusBack(); onLink({ viewId, sourceId: source.id, targetId: c.id, sourceName: source.label, targetName: c.name }); }}
          onCancel={() => { onDone(); focusBack(); }}
        />
      </div>
    </MenuFrame>
  );
}
