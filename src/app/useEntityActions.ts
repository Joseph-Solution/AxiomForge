// Entity create, delete, pin, restore, and permanent purge actions with undo integration.

import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Entity, EntitySummary } from '../core/types';
import type { TrashItem } from '../list/trash';
import { clearedFor, type SearchOptions } from '../search/searchOptions';
import { graphStore } from '../store';
import { activatedStep, deletedStep, pinnedStep, quoted } from '../ui/entitySteps';
import { UserNotice } from '../ui/notice';
import type { SwitchIntent } from '../ui/switchIntent';
import { isRefusal, type RecordUndo, type UndoHistory } from '../ui/undoHistory';
import type { CenterView } from '../ui/viewState';
import type { NewEntityKind, PendingDraft } from '../workspace/pendingDraft';
import { folderRefusal } from './useFolderActions';
import type { Toast } from './useNotifications';

/** A new note's card on the whiteboard, made with it ("New note here"): the board stays in view. */
export interface NewCard {
  id: string;
  placement: { viewId: string; x: number; y: number };
  /** Saves what was typed for it meanwhile; its undo waits for that. Never rejects. */
  made: () => Promise<void>;
  /** Whether it is still to be selected. */
  keeps: () => boolean;
}

interface EntityActionsOptions {
  intent: SwitchIntent;
  pendingSaved: () => Promise<boolean>;
  history: UndoHistory;
  offerUndo: RecordUndo;
  selectedIdRef: RefObject<string | null>;
  setSelectedEntity: (entity: Entity | null) => void;
  setJustCreatedId: (id: string | null) => void;
  setSearch: Dispatch<SetStateAction<SearchOptions>>;
  setShowTrash: (show: boolean) => void;
  setCenterView: (view: CenterView) => void;
  setFolderOpen: (id: string, open: boolean) => void;
  startDraft: (kind: NewEntityKind) => PendingDraft;
  refresh: () => Promise<void>;
  reportError: (error: unknown) => void;
  showToast: (request: Omit<Toast, 'timer'>, seconds?: number) => void;
  clearToast: () => void;
}

export function useEntityActions(options: EntityActionsOptions) {
  const {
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
  } = options;

  const create = useCallback(
    /** False if nothing was made (the failure is shown). */
    async (kind: 'note' | 'relation', folderId: string | null = null, card?: NewCard) => {
      // The new one is opened, or with a card selected, unless another is asked for meanwhile.
      const stillAsked = card ? intent.select(card.id) : intent.ask('');
      const draft = card ? null : startDraft(kind);
      if (!(await pendingSaved())) {
        draft?.failed();
        return false;
      }
      let entity: Entity;
      try {
        // Filled in once the write says the id: an undo waits for the write, so it has it by then.
        const ids: string[] = [];
        const done = (async () => {
          const made = await (kind === 'relation' ? graphStore.createRelation({}) : graphStore.createNote(card ? { id: card.id, placement: card.placement } : { folderId }));
          ids.push(made.id);
          await card?.made();
          await draft?.land(made.id, !stillAsked());
          return made;
        })();
        history.record(activatedStep(graphStore, ids, { label: `New ${kind}`, what: `the new ${kind}` }), done);
        entity = await done;
      } catch (e) {
        reportError(folderId ? folderRefusal(e, 'That folder') : e);
        draft?.failed();
        return false;
      }
      // The note is made, whatever the reads after it do.
      let opened = false;
      try {
        if (folderId) setFolderOpen(folderId, true);
        setSearch(clearedFor);
        setShowTrash(false);
        const fresh = await graphStore.getEntity(entity.id);
        if (stillAsked() && (!card || card.keeps())) {
          if (!card) {
            setCenterView('editor'); // a new entity is for typing into
            setJustCreatedId(entity.id);
          }
          setSelectedEntity(fresh);
          opened = !!fresh;
        }
      } catch (e) {
        reportError(e);
      }
      if (draft && !opened) await draft.abandon();
      await refresh().catch(reportError);
      return true;
    },
    [history, intent, pendingSaved, refresh, reportError, setCenterView, setFolderOpen, setJustCreatedId, setSearch, setSelectedEntity, setShowTrash, startDraft],
  );

  const remove = useCallback(
    async (entity: Pick<EntitySummary, 'id' | 'name'>) => {
      try {
        const step = deletedStep(graphStore, [entity.id], { label: `Deleted ${quoted(entity.name)}`, what: `the delete of ${quoted(entity.name)}` });
        const done = graphStore.deleteEntity(entity.id);
        history.record(step, done);
        await done;
        intent.gone([entity.id]); // a slow read asked for earlier must not bring it back
        if (selectedIdRef.current === entity.id) setSelectedEntity(null);
        showToast({ message: step.label, step, offer: 'undo' });
        await refresh();
      } catch (e) {
        reportError(e);
      }
    },
    [history, intent, refresh, reportError, selectedIdRef, setSelectedEntity, showToast],
  );

  const pin = useCallback(
    async (entity: EntitySummary, pinned: boolean) => {
      const unchanged = new Error('Already so');
      try {
        const done = graphStore.setPinned(entity.id, pinned).then((changed) => {
          if (!changed) throw unchanged; // a second click before the list showed the first: no step to undo
        });
        offerUndo(pinnedStep(graphStore, entity.id, entity.name, pinned), done, { toast: true });
        await done;
      } catch (e) {
        if (e === unchanged) return;
        reportError(isRefusal(e) ? new UserNotice(`${quoted(entity.name)} was deleted in another window.`) : e);
      }
    },
    [offerUndo, reportError],
  );

  const restore = useCallback(
    async ({ entity, name }: TrashItem) => {
      try {
        const step = activatedStep(graphStore, [entity.id], { label: `Restored ${quoted(name)}`, what: `the restore of ${quoted(name)}` });
        const done = graphStore.restoreEntity(entity.id).then(async () => {
          // Still deleted: nothing changed, so there is nothing to undo (the step goes away).
          if ((await graphStore.getEntity(entity.id))?.deletedAt != null) {
            throw new UserNotice(`“${name}” links to a deleted note. It comes back when that note is restored.`);
          }
        });
        history.record(step, done);
        await done;
      } catch (e) {
        reportError(e);
      }
    },
    [history, reportError],
  );

  const purge = useCallback(
    async (ids: string[]) => {
      // A save still pending for one of them would bring it back (SaveContentOptions.recreateAs).
      if (!(await pendingSaved())) return;
      try {
        const purged = await graphStore.purgeEntities(ids);
        intent.gone([...ids, ...purged]);
        // An undo that needs what is now gone can't be done.
        history.forget([...ids, ...purged]);
        clearToast();
      } catch (e) {
        reportError(e);
      }
    },
    [clearToast, history, intent, pendingSaved, reportError],
  );

  return { create, remove, pin, restore, purge };
}
