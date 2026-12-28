// Left pane: search, kind filter, create buttons, and the entity list with its folders, or the Trash.

import { useCallback, useRef, useState } from 'react';
import type { EntityKind, EntitySummary } from '../core/types';
import type { MoveBlockRequest } from '../editor/blockMove';
import { hasAgentAccess } from '../platform/files';
import { isSearch, type SearchOptions } from '../search/searchOptions';
import type { MenuAnchor } from '../ui/menu';
import { AgentAccessPanel } from './AgentAccessPanel';
import { EntityRows, type FolderActions, type MoveTarget } from './EntityRows';
import { FolderPicker } from './FolderPicker';
import { SORT_LABELS, directionLabel, sortBy, type FolderView, type ListSort, type SortBy } from './listRows';
import { SearchBox } from './SearchBox';
import { TrashView } from './TrashView';
import type { TrashItem } from './trash';

export type KindFilter = 'all' | Extract<EntityKind, 'note' | 'relation'>;

export type BackupState = 'idle' | 'saving' | 'exporting' | 'restoring' | 'importing';

/** A picked folder, before it is imported. */
export interface FolderToImport {
  name: string;
  markdown: number;
  other: number;
}

const FILTERS: Array<{ value: KindFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'note', label: 'Notes' },
  { value: 'relation', label: 'Relations' },
];

interface EntityListProps {
  entities: EntitySummary[];
  selectedId: string | null;
  /** The note or relation just made, or null. */
  newId: string | null;
  search: SearchOptions;
  searchProblem: string | null;
  kindFilter: KindFilter;
  onSearchChange: (search: SearchOptions) => void;
  onKindFilterChange: (value: KindFilter) => void;
  sort: ListSort;
  onSortChange: (sort: ListSort) => void;
  folders: FolderView;
  /** A folder whose name is being typed. */
  renamingId: string | null;
  folderActions: FolderActions;
  /** Move to folder… is asking where this goes. */
  picking: MoveTarget | null;
  onPicked: (folderId: string | null) => void;
  onCancelPick: () => void;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onShowOnBoard: (entity: EntitySummary) => void;
  onCreate: (kind: 'note' | 'relation') => void;
  onDelete: (entity: EntitySummary) => void;
  onPin: (entity: EntitySummary, pinned: boolean) => void;
  /** A block of the open note was dropped on another row. */
  onDropBlock: (request: MoveBlockRequest) => void;
  showTrash: boolean;
  onShowTrash: (show: boolean) => void;
  onRestore: (item: TrashItem) => Promise<void>;
  onPurge: (ids: string[]) => Promise<void>;
  backupState: BackupState;
  onBackUp: () => void;
  onExport: () => void;
  onPickFolder: () => void;
  /** Asks whether to import it. */
  folder: FolderToImport | null;
  onImport: () => void;
  onCancelImport: () => void;
  /** null until the store is open. */
  onRestoreBackup: (() => void) | null;
  onError: (error: unknown) => void;
}

export function EntityList(props: EntityListProps) {
  const { entities, selectedId, search, kindFilter, sort } = props;
  const [agentAnchor, setAgentAnchor] = useState<MenuAnchor | null>(null);
  const agentBtn = useRef<HTMLButtonElement>(null);
  const skipAgent = useRef(false);
  const closeAgents = useCallback(() => setAgentAnchor(null), []);
  const cancelAgents = useCallback(() => { setAgentAnchor(null); agentBtn.current?.focus({ preventScroll: true }); }, []);
  const nearAgents = useCallback(() => agentBtn.current, []);
  return (
    <aside className="pane list-pane" aria-label="Entities">
      <div className="list-header">
        <h1 className="brand">AxiomForge</h1>
        <div className="create-row">
          <button onClick={() => props.onCreate('note')} title="New note">
            + Note
          </button>
          <button className="ghost" onClick={() => props.onCreate('relation')} title="New relation">
            + Relation
          </button>
          <button className="ghost" onClick={() => props.folderActions.create(null)} title="New folder">
            + Folder
          </button>
        </div>
        {!props.showTrash && (
          <>
            <SearchBox search={search} onChange={props.onSearchChange} problem={props.searchProblem} />
            <div className="segmented" role="tablist" aria-label="Filter by kind">
              {FILTERS.map((f) => (
                <button
                  key={f.value}
                  role="tab"
                  aria-selected={kindFilter === f.value}
                  className={kindFilter === f.value ? 'active' : ''}
                  onClick={() => props.onKindFilterChange(f.value)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="sort-row">
              <select value={sort.by} onChange={(e) => props.onSortChange(sortBy(e.target.value as SortBy))} aria-label="Sort by">
                {(Object.keys(SORT_LABELS) as SortBy[]).map((by) => (
                  <option key={by} value={by}>
                    {SORT_LABELS[by]}
                  </option>
                ))}
              </select>
              <button onClick={() => props.onSortChange({ ...sort, descending: !sort.descending })} title="Turn the order round">
                {directionLabel(sort)}
              </button>
            </div>
          </>
        )}
      </div>

      {props.showTrash ? (
        <TrashView
          onBack={() => props.onShowTrash(false)}
          onRestore={props.onRestore}
          onPurge={props.onPurge}
          onError={props.onError}
        />
      ) : (
        <>
          <EntityRows
            entities={entities}
            sort={sort}
            folders={props.folders}
            renamingId={props.renamingId}
            folderActions={props.folderActions}
            selectedId={selectedId}
            newId={props.newId}
            emptyText={isSearch(search) ? 'No matches.' : 'Nothing here yet. Create a note to start.'}
            emptyAction={
              // Only where it can work: a backup restores into an empty graph.
              !isSearch(search) && kindFilter === 'all' && props.onRestoreBackup ? (
                <button className="link-button restore-backup" onClick={props.onRestoreBackup} disabled={props.backupState !== 'idle'}>
                  {props.backupState === 'restoring' ? 'Restoring…' : 'Restore a backup…'}
                </button>
              ) : null
            }
            onSelect={props.onSelect}
            onOpen={props.onOpen}
            onShowOnBoard={props.onShowOnBoard}
            onCreate={props.onCreate}
            onDelete={props.onDelete}
            onPin={props.onPin}
            onDropBlock={props.onDropBlock}
          />
          {props.picking && <FolderPicker target={props.picking} folders={props.folders.folders} onPick={props.onPicked} onCancel={props.onCancelPick} />}
          {props.folder && <ImportQuestion folder={props.folder} onImport={props.onImport} onCancel={props.onCancelImport} />}
          <div className="list-footer">
            <button className="footer-button" onClick={() => props.onShowTrash(true)}>
              Trash
            </button>
            <button
              className="footer-button"
              onClick={props.onPickFolder}
              disabled={props.backupState !== 'idle' || !props.onRestoreBackup}
              title="Add the notes in a folder of Markdown files, such as an Obsidian vault"
            >
              {props.backupState === 'importing' ? 'Importing…' : 'Import…'}
            </button>
            <button
              className="footer-button"
              onClick={props.onExport}
              disabled={props.backupState !== 'idle' || !props.onRestoreBackup}
              title="Save the notes as Markdown files, in one .zip"
            >
              {props.backupState === 'exporting' ? 'Exporting…' : 'Export…'}
            </button>
            <button
              className="footer-button"
              onClick={props.onBackUp}
              disabled={props.backupState !== 'idle' || !props.onRestoreBackup}
              title="Save everything to one file"
            >
              {props.backupState === 'saving' ? 'Backing up…' : 'Back up…'}
            </button>
            {hasAgentAccess() && (
              <button
                ref={agentBtn} className="footer-button" aria-expanded={agentAnchor !== null}
                title="Let AI agents on this computer read your notes"
                onMouseDown={() => { if (agentAnchor) skipAgent.current = true; }}
                onClick={() => {
                  if (skipAgent.current) { skipAgent.current = false; return; }
                  const r = agentBtn.current?.getBoundingClientRect();
                  if (r) setAgentAnchor({ left: r.left, top: r.top, bottom: r.bottom });
                }}
              >
                AI agents…
              </button>
            )}
          </div>
          {agentAnchor && <AgentAccessPanel anchor={agentAnchor} near={nearAgents} onClose={closeAgents} onCancel={cancelAgents} />}
        </>
      )}
    </aside>
  );
}

/** A folder is easy to mistake (Documents, for one), so the count comes before the import. */
function ImportQuestion({ folder, onImport, onCancel }: { folder: FolderToImport; onImport: () => void; onCancel: () => void }) {
  const files = folder.markdown === 1 ? '1 Markdown file' : `${folder.markdown.toLocaleString('en')} Markdown files`;
  return (
    <div className="import-question" role="group" aria-label="Import a folder">
      <p>
        Import {files} from “{folder.name}”?
        {folder.other > 0 && <span className="muted"> Images and other files ({folder.other.toLocaleString('en')}) are not imported.</span>}
      </p>
      <div className="create-row">
        <button onClick={onImport}>Import</button>
        <button className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
