// Folder open-state persistence and folder CRUD / move actions (T1.16).

import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { newId } from '../core/id';
import type { Folder } from '../core/types';
import type { FolderActions, MoveTarget } from '../list/EntityRows';
import { NO_OPEN_FOLDERS, OPEN_FOLDERS_KEY, parseOpenFolders, type FolderView } from '../list/listRows';
import { clearedFor, isSearch, type SearchOptions } from '../search/searchOptions';
import { graphStore } from '../store';
import { FolderError, type FolderMoved } from '../store/interface';
import { quoted } from '../ui/entitySteps';
import { createdFolderStep, deletedFolderStep, movedStep, renamedFolderStep } from '../ui/folderSteps';
import { UserNotice } from '../ui/notice';
import { isRefusal, type RecordUndo, type UndoHistory } from '../ui/undoHistory';
import { useKeptSetting } from '../ui/useKeptSetting';
import { useLatest } from '../ui/useLatest';
import type { Toast } from './useNotifications';

/** Why a folder change was refused, in words for the user. */
export function folderRefusal(error: unknown, what: string): unknown {
  if (error instanceof FolderError) return new UserNotice(error.message);
  return isRefusal(error) ? new UserNotice(`${what} was changed or deleted in another window.`) : error;
}

/** Kept list of expanded folder ids, with a helper safe across concurrent writes. */
export function useOpenFolders() {
  const [openFolders, setOpenFolders, loadOpenFolders] = useKeptSetting(OPEN_FOLDERS_KEY, parseOpenFolders, NO_OPEN_FOLDERS);
  /** The open folders as they are when it is called: a write comes between the choice and the opening. */
  const openNow = useLatest(openFolders);
  const setFolderOpen = useCallback(
    (id: string, open: boolean) => {
      const others = openNow.current.filter((other) => other !== id);
      setOpenFolders(open ? [...others, id] : others);
    },
    [openNow, setOpenFolders],
  );
  return { openFolders, setFolderOpen, loadOpenFolders };
}

interface FolderActionsOptions {
  folders: Folder[];
  openFolders: readonly string[];
  setFolderOpen: (id: string, open: boolean) => void;
  search: SearchOptions;
  setSearch: Dispatch<SetStateAction<SearchOptions>>;
  setShowTrash: (show: boolean) => void;
  create: (kind: 'note' | 'relation', folderId?: string | null) => Promise<unknown>;
  history: UndoHistory;
  offerUndo: RecordUndo;
  reportError: (error: unknown) => void;
  showToast: (request: Omit<Toast, 'timer'>, seconds?: number) => void;
}

export function useFolderActions(options: FolderActionsOptions) {
  const { folders, openFolders, setFolderOpen, search, setSearch, setShowTrash, create, history, offerUndo, reportError, showToast } = options;
  /** A folder whose name is being typed. */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /** Move to folder… is asking where this goes. */
  const [picking, setPicking] = useState<MoveTarget | null>(null);

  const cancelPick = useCallback(() => setPicking(null), []);
  /** A search shows one list, with each item's folder. */
  const folderView = useMemo<FolderView>(() => ({ folders, open: new Set(openFolders), flat: isSearch(search) }), [folders, openFolders, search]);

  const moveToFolder = useCallback(
    async (target: MoveTarget, folderId: string | null) => {
      const [id, name] = target.kind === 'entity' ? [target.entity.id, target.entity.name] : [target.folder.id, target.folder.name];
      const where = folderId === null ? 'the top level' : quoted(folders.find((folder) => folder.id === folderId)?.name ?? 'a folder');
      const moves = [{ id, folderId }];
      const previous: Array<string | null> = [];
      const unchanged = new Error('Already there');
      const done = graphStore.setFolder(moves).then((before) => {
        if (before[0] === folderId) throw unchanged; // nothing to undo
        previous.push(...before);
      });
      const step = movedStep(graphStore, moves, previous, `Moved ${quoted(name)} to ${where}`, `the move of ${quoted(name)}`);
      history.record(step, done);
      try {
        await done;
        showToast({ message: step.label, step, offer: 'undo' });
      } catch (e) {
        if (e !== unchanged) reportError(folderRefusal(e, 'That folder'));
      }
    },
    [folders, history, reportError, showToast],
  );

  const onPicked = useCallback(
    (folderId: string | null) => {
      setPicking(null);
      if (picking) void moveToFolder(picking, folderId);
    },
    [moveToFolder, picking],
  );

  const folderActions = useMemo<FolderActions>(
    () => ({
      toggle: (id) => setFolderOpen(id, !openFolders.includes(id)),
      open: (id) => setFolderOpen(id, true),
      createNote: (folderId) => void create('note', folderId),
      create: (parentId) => {
        const id = newId();
        const name = 'New folder';
        const done = graphStore.createFolder({ id, name, parentId });
        offerUndo(createdFolderStep(graphStore, id, name), done);
        done.then(
          () => {
            // Where it shows: not in the Trash, nor in a search's one list.
            setShowTrash(false);
            setSearch(clearedFor);
            if (parentId) setFolderOpen(parentId, true);
            setRenamingId(id);
          },
          (e) => reportError(folderRefusal(e, 'That folder')),
        );
      },
      rename: (folder, name) => {
        setRenamingId(null);
        const named = name?.replace(/\s+/g, ' ').trim();
        if (!named || named === folder.name) return;
        const done = graphStore.renameFolder(folder.id, named);
        offerUndo(renamedFolderStep(graphStore, folder.id, folder.name, named), done);
        done.catch((e) => reportError(folderRefusal(e, quoted(folder.name))));
      },
      startRename: (folder) => setRenamingId(folder.id),
      remove: (folder) => {
        const moved = { current: [] as FolderMoved[] };
        const done = graphStore.deleteFolders([folder.id]).then((what) => {
          moved.current = what;
          return what;
        });
        const step = deletedFolderStep(graphStore, folder.id, folder.name, moved);
        history.record(step, done);
        done.then(
          (what) => showToast({ message: what.length > 0 ? `${step.label}. What was in it moved up.` : step.label, step, offer: 'undo' }),
          (e) => reportError(folderRefusal(e, quoted(folder.name))),
        );
      },
      pick: (target) => setPicking(target),
      moveTo: (target, folderId) => void moveToFolder(target, folderId),
    }),
    [create, history, moveToFolder, offerUndo, openFolders, reportError, setFolderOpen, setSearch, setShowTrash, showToast],
  );

  return { renamingId, picking, onPicked, cancelPick, folderView, folderActions };
}
