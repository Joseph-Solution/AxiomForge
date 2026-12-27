// 3-pane layout: List | Editor or Whiteboard (one-click toggle) | Inspector (relations, backlinks).

import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import type { ShowRequest } from './canvas/boardData';
import type { Entity, EntitySummary, Folder } from './core/types';
import type { BlockRevealRequest } from './editor/BlockEditor';
import { requestBlockMove } from './editor/blockDrag';
import type { OpenLinkDetail } from './editor/relationLinkExt';
import { flushPendingSaves } from './editor/saveScheduler';
import { InspectorPanel } from './inspector/InspectorPanel';
import { EntityList, type KindFilter } from './list/EntityList';
import { DEFAULT_SORT, LIST_SORT_KEY, parseSort } from './list/listRows';
import { ListSearch } from './search/listSearch';
import { NO_SEARCH, type SearchOptions } from './search/searchOptions';
import { graphStore } from './store';
import { quoted } from './ui/entitySteps';
import { latestRun } from './ui/latestRun';
import { UserNotice, damagedEditsNotice } from './ui/notice';
import { SwitchIntent } from './ui/switchIntent';
import { useKeptSetting } from './ui/useKeptSetting';
import { useLatest } from './ui/useLatest';
import { CENTER_VIEW_KEY, DEFAULT_CENTER_VIEW, parseCenterView, type CenterView } from './ui/viewState';
import { installWindowGuards } from './ui/windowGuards';
import { LazyBoundary } from './app/LazyBoundary';
import { useEntityActions } from './app/useEntityActions';
import { useFolderActions, useOpenFolders } from './app/useFolderActions';
import { useGraphUndo } from './app/useGraphUndo';
import { useNotifications } from './app/useNotifications';
import { useTransferActions } from './app/useTransferActions';
import { guardUnsavedEdits } from './app/unsavedGuard';
import { PendingPane } from './workspace/PendingPane';
import { PendingDraft, type NewEntityKind } from './workspace/pendingDraft';
import './App.css';

const loadWhiteboard = () => import('./canvas/Whiteboard').then((m) => ({ default: m.Whiteboard }));
const loadEntityPane = () => import('./workspace/EntityPane').then((m) => ({ default: m.EntityPane }));

const LOADING_VIEW = (
  <section className="pane editor-pane empty-state">
    <p className="muted">Loading…</p>
  </section>
);

export default function App() {
  const [Whiteboard, setWhiteboard] = useState(() => lazy(loadWhiteboard));
  const [EntityPane, setEntityPane] = useState(() => lazy(loadEntityPane));
  const retryWhiteboard = useCallback(() => setWhiteboard(() => lazy(loadWhiteboard)), []);
  const retryEntityPane = useCallback(() => setEntityPane(() => lazy(loadEntityPane)), []);
  const [ready, setReady] = useState(false);
  const [entities, setEntities] = useState<EntitySummary[]>([]);
  const [search, setSearch] = useState<SearchOptions>(NO_SEARCH);
  const [searchProblem, setSearchProblem] = useState<string | null>(null);
  const [listSearch] = useState(() => new ListSearch(graphStore));
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [showTrash, setShowTrash] = useState(false);
  const [selected, setSelected] = useState<Entity | null>(null);
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  /** Relation focused in the Inspector (chip or backlink click); null = inspect the selection. */
  const [focusId, setFocusId] = useState<string | null>(null);
  /** Kept with the database (T1.8): the app opens on the view it was left on. */
  const [centerView, setCenterView, loadCenterView] = useKeptSetting<CenterView>(CENTER_VIEW_KEY, parseCenterView, DEFAULT_CENTER_VIEW);
  const [sort, setSort, loadSort] = useKeptSetting(LIST_SORT_KEY, parseSort, DEFAULT_SORT);
  /** The live folders (T1.16), read with the list. */
  const [folders, setFolders] = useState<Folder[]>([]);
  /** A block to show in the open note (a block link was opened); cleared when the selection changes. */
  const [reveal, setReveal] = useState<(BlockRevealRequest & { entityId: string }) | null>(null);
  const revealCount = useRef(0);
  /** Show on the whiteboard, asked for in the list: until something else is selected, or the view is switched. */
  const [toShow, setToShow] = useState<ShowRequest | null>(null);
  /** The whiteboard's group of cards (canvas/selection.ts): each ordinary selection ends it; the Inspector counts it. */
  const [picks, setPicks] = useState(0);
  const [groupCount, setGroupCount] = useState(0);
  const filters = useLatest({ search, kindFilter });
  const selectedId = selected?.id ?? null;
  // Updated together with `selected` (not during render) so refresh() never sees a stale id.
  const selectedIdRef = useRef<string | null>(null);
  const [pending, setPending] = useState<PendingDraft | null>(null);
  const [pendingOpen, setPendingOpen] = useState(false);
  const pendingRef = useRef<PendingDraft | null>(null);

  const setSelectedEntity = useCallback((entity: Entity | null) => {
    if (pendingRef.current?.entityId && pendingRef.current.entityId !== entity?.id) void pendingRef.current.abandon();
    selectedIdRef.current = entity?.id ?? null;
    setSelected(entity);
    if (entity) setPicks((n) => n + 1); // one deleted only drops out
    setFocusId(null);
    setToShow(null);
  }, []);

  // A switch or an opening happens only if it still stands after its save and read: the last one asked
  // for wins, and typing keeps the view.
  const [intent] = useState(() => new SwitchIntent());
  const clearSelected = useCallback(() => {
    intent.gone();
    setSelectedEntity(null);
  }, [intent, setSelectedEntity]);

  const { error, toast, reportError, showToast, clearToast, clearError } = useNotifications();
  const { openFolders, setFolderOpen, loadOpenFolders } = useOpenFolders();

  const readList = useCallback(
    async (isLatest: () => boolean) => {
      const { search: options, kindFilter: kind } = filters.current;
      // A linked vault has more plain links than notes: only Relations lists them.
      const [found, live] = await Promise.all([listSearch.run(options, kind === 'all' ? { skipBareLinks: true } : { kind }), graphStore.listFolders()]);
      if (isLatest()) setFolders(live);
      if (found && isLatest()) {
        setEntities(found.entities);
        setSearchProblem(found.problem);
      }
      const id = selectedIdRef.current;
      if (id) {
        const fresh = await graphStore.getEntity(id);
        if (selectedIdRef.current === id) setSelected(fresh);
      }
    },
    [filters, listSearch],
  );
  /**
   * Re-read the list (respecting filters) and the selected entity's metadata. One read at a time:
   * typing a search asks for one per key, and a short term can match most of a large database.
   */
  const [inTurn] = useState(latestRun);
  const refresh = useCallback(() => inTurn(readList), [inTurn, readList]);

  // Editors read their content once, on mount: save pending edits (e.g. in the Inspector) before
  // another editor mounts. If a save fails, stay put: unmounting now could lose the latest edits
  // (the failure is already shown, and the next attempt retries it).
  const pendingSaved = useCallback(async () => {
    try {
      await flushPendingSaves();
      return true;
    } catch {
      return false;
    }
  }, []);

  const { history, offerUndo, moving, stepInOrder } = useGraphUndo({
    pendingSaved,
    selectedIdRef,
    clearSelected,
    refresh,
    reportError,
    showToast,
  });

  const startDraft = useCallback(
    (kind: NewEntityKind) => {
      pendingRef.current?.leave();
      const draft = new PendingDraft({
        kind,
        saveBody: (id, content) => graphStore.saveContent(id, content),
        onError: reportError,
        onClose: () => {
          if (pendingRef.current === draft) setPendingOpen(false);
        },
      });
      pendingRef.current = draft;
      setPending(draft);
      setPendingOpen(true);
      return draft;
    },
    [reportError],
  );

  const { create, remove, pin, restore, purge } = useEntityActions({
    intent,
    pendingSaved,
    history,
    offerUndo,
    selectedIdRef,
    setSelectedEntity,
    setJustCreatedId,
    setSearch,
    setShowTrash,
    setCenterView,
    setFolderOpen,
    startDraft,
    refresh,
    reportError,
    showToast,
    clearToast,
  });

  const { renamingId, picking, onPicked, cancelPick, folderView, folderActions } = useFolderActions({
    folders,
    openFolders,
    setFolderOpen,
    search,
    setSearch,
    setShowTrash,
    create,
    history,
    offerUndo,
    reportError,
    showToast,
  });

  const { backupState, folder, restores, backUp, exportNotes, restoreBackup, pickFolder, importFolder, cancelImport } = useTransferActions({
    pendingSaved,
    history,
    clearSelected,
    reportError,
    showToast,
  });

  // Refreshing or closing the page or window keeps what isn't saved yet.
  useEffect(() => guardUnsavedEdits(reportError), [reportError]);
  // A stray drop never navigates the page away; no browser page menu in the desktop app.
  useEffect(() => installWindowGuards(), []);

  useEffect(() => {
    graphStore
      .init()
      .then(async ({ damagedEdits }) => {
        const notice = damagedEditsNotice(damagedEdits);
        if (notice) reportError(notice);
        // Before the first draw, so the app never shows the editor, or another order, and then switches.
        await Promise.all([loadCenterView(), loadSort(), loadOpenFolders()]);
        setReady(true);
      })
      .catch(reportError);
  }, [loadCenterView, loadSort, loadOpenFolders, reportError]);

  useEffect(() => {
    if (!ready) return;
    listSearch.cancel(); // a pattern still running is for another search
    refresh().catch(reportError);
  }, [ready, search, kindFilter, listSearch, refresh, reportError]);

  // Any committed write (saves, titles, links, new notes from `[[`) refreshes list + Inspector.
  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = graphStore.subscribe(() => {
      if (timer) clearTimeout(timer);
      // A pattern over a large graph takes a while: no more than half the time while someone types.
      timer = setTimeout(() => refresh().catch(reportError), Math.max(50, listSearch.cost));
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [ready, listSearch, refresh, reportError]);

  /** Select an entity; false if it was overtaken, or pending edits couldn't be saved first (nothing changes then). */
  const select = useCallback(
    async (id: string, stillAsked = intent.select(id)) => {
      if (!(await pendingSaved())) return false;
      let entity: Entity | null;
      try {
        entity = await graphStore.getEntity(id);
      } catch (e) {
        if (stillAsked()) reportError(e);
        return false;
      }
      if (!stillAsked()) return false;
      setJustCreatedId(null);
      setReveal(null); // a block shown earlier is not shown again when its note is opened later
      setSelectedEntity(entity);
      return true;
    },
    [intent, pendingSaved, reportError, setSelectedEntity],
  );

  const switchView = useCallback(
    async (view: CenterView) => {
      const stillAsked = intent.ask();
      if (!(await pendingSaved())) return;
      const id = selectedIdRef.current;
      const fresh = id ? await graphStore.getEntity(id) : null;
      // No await from this check to the switch: an edit typed in between would be left behind.
      if (!stillAsked()) return;
      if (selectedIdRef.current === id) setSelected(fresh);
      if (view !== 'editor' && pendingRef.current?.entityId) void pendingRef.current.abandon();
      setToShow(null); // the board opened again later stays where it was left
      setCenterView(view);
    },
    [intent, pendingSaved, setCenterView],
  );

  /** Open an entity in the editor; with a block, show that block (a block link). */
  const openInEditor = useCallback(
    async (id: string, blockId?: string | null) => {
      // Off once something newer is asked for, a selection too, or this note is typed in in the Inspector.
      if (!(await select(id, intent.ask(id)))) return;
      setCenterView('editor');
      if (blockId) setReveal({ entityId: id, blockId, nonce: ++revealCount.current });
    },
    [intent, select, setCenterView],
  );

  /** Select it and show it on the whiteboard, which adds it if it isn't there (Whiteboard.tsx). */
  const showOnBoard = useCallback(
    async ({ id, kind, name }: EntitySummary) => {
      // It asks for the entity and for the view: typing in the open note calls the view off, and so all of it.
      const [entityAsked, viewAsked] = [intent.select(id), intent.ask()];
      const stillAsked = () => entityAsked() && viewAsked();
      try {
        const entity = await graphStore.getEntity(id);
        if (!entity || entity.deletedAt != null) throw new UserNotice(`${quoted(name)} was deleted in another window.`);
        if (!(await select(id, stillAsked))) return;
        setCenterView('whiteboard');
        setToShow({ id, kind, name });
      } catch (e) {
        if (stillAsked()) reportError(e);
      }
    },
    [intent, reportError, select, setCenterView],
  );

  /** Inspect a link, or the selection again (null): after pending edits are saved, as `select` does. */
  const inspect = useCallback(
    async (relationId: string | null) => {
      if (await pendingSaved()) setFocusId(relationId);
    },
    [pendingSaved],
  );

  // Chip click: inspect the relation. Ctrl/⌘-click: open the target note.
  const openLink = useCallback(
    (link: OpenLinkDetail) => {
      if (link.openTarget) void openInEditor(link.targetId, link.targetBlockId);
      else void inspect(link.relationId);
    },
    [inspect, openInEditor],
  );

  return (
    <div className="app-shell">
      <EntityList
        entities={entities}
        selectedId={selectedId}
        newId={justCreatedId}
        search={search}
        searchProblem={searchProblem}
        kindFilter={kindFilter}
        onSearchChange={setSearch}
        onKindFilterChange={setKindFilter}
        sort={sort}
        onSortChange={setSort}
        folders={folderView}
        renamingId={renamingId}
        folderActions={folderActions}
        picking={picking}
        onPicked={onPicked}
        onCancelPick={cancelPick}
        onSelect={(id) => void select(id)}
        onOpen={(id) => void openInEditor(id)}
        onShowOnBoard={(entity) => void showOnBoard(entity)}
        onCreate={(kind) => void create(kind)}
        onDelete={(entity) => void remove(entity)}
        onPin={(entity, pinned) => void pin(entity, pinned)}
        onDropBlock={requestBlockMove}
        showTrash={showTrash}
        onShowTrash={setShowTrash}
        onRestore={restore}
        onPurge={purge}
        backupState={backupState}
        onBackUp={() => void backUp()}
        onExport={() => void exportNotes()}
        onPickFolder={() => void pickFolder()}
        folder={folder && { name: folder.name, markdown: folder.markdown.length, other: folder.other.length }}
        onImport={() => void importFolder()}
        onCancelImport={cancelImport}
        onRestoreBackup={ready ? () => void restoreBackup() : null}
        onError={reportError}
      />

      <main className="center-pane">
        <div className="center-bar">
          <div className="segmented view-switch" role="tablist" aria-label="Center view">
            {(['editor', 'whiteboard'] as const).map((view) => (
              <button
                key={view}
                role="tab"
                aria-selected={centerView === view}
                className={centerView === view ? 'active' : ''}
                onClick={() => void switchView(view).catch(reportError)}
              >
                {view === 'editor' ? 'Editor' : 'Whiteboard'}
              </button>
            ))}
          </div>
        </div>
        <div className="center-body">
          {!ready ? (
            <section className="pane editor-pane empty-state">
              <p className="muted">Opening your graph…</p>
            </section>
          ) : centerView === 'whiteboard' ? (
            <LazyBoundary key={`whiteboard-${restores}`} fallback={LOADING_VIEW} onError={reportError} onRetry={retryWhiteboard}>
              <Whiteboard
                key={restores}
                selected={selected}
                focusId={focusId}
                onSelect={(id) => void select(id)}
                onOpen={(id) => void openInEditor(id)}
                onDelete={(entity) => void remove(entity)}
                onError={reportError}
                onUndoable={offerUndo}
                onNewNote={(card) => create('note', null, card)}
                show={toShow}
                picks={picks}
                onGroup={setGroupCount}
              />
            </LazyBoundary>
          ) : selected ? (
            <LazyBoundary key={selected.id} fallback={LOADING_VIEW} onError={reportError} onRetry={retryEntityPane}>
              <EntityPane
                key={selected.id}
                entity={selected}
                draft={pending?.entityId === selected.id ? pending : null}
                onError={reportError}
                onOpenLink={openLink}
                reveal={reveal?.entityId === selected.id ? reveal : null}
                onMove={moving}
                onEdit={intent.typed}
              />
            </LazyBoundary>
          ) : (
            <section className="pane editor-pane empty-state">
              <p className="muted">Select a note, or create one with + Note.</p>
            </section>
          )}
          {pending && pendingOpen && <PendingPane key={pending.key} draft={pending} />}
        </div>
      </main>

      <InspectorPanel
        selected={selected}
        editorOpen={centerView === 'editor'}
        groupCount={groupCount}
        focusId={focusId}
        onEdit={intent.typedInInspector}
        onInspect={(id) => void inspect(id)}
        onOpen={(id, blockId) => void openInEditor(id, blockId)}
        onOpenInEditor={(id) => void openInEditor(id)}
        onOpenLink={openLink}
        onError={reportError}
        onUndoable={offerUndo}
      />

      <div className="toasts" aria-live="polite">
        {error && (
          <div className="toast toast-error" role="alert">
            <span>{error}</span>
            <button className="ghost" onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}
        {toast && (
          <div className="toast">
            <span>{toast.message}</span>
            {toast.step && toast.offer === 'undo' && history.nextUndo() === toast.step && <button onClick={() => stepInOrder('undo', toast.step)}>Undo</button>}
            {toast.step && toast.offer === 'redo' && history.nextRedo() === toast.step && <button onClick={() => stepInOrder('redo', toast.step)}>Redo</button>}
          </div>
        )}
      </div>
    </div>
  );
}
