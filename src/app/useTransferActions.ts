// Backup, restore, Markdown zip export, and Markdown folder import.
// Markdown and Tiptap modules are dynamically imported on demand so they stay out of the entry chunk.

import { useCallback, useState } from 'react';
import type { BackupState } from '../list/EntityList';
import type { MarkdownFile } from '../markdown/importMarkdown';
import { openFolder, openTextFile, saveFile, type FolderFile } from '../platform/files';
import { graphStore } from '../store';
import { BackupError, backupFileName, countEntities, describeBackup, fileStamp, parseBackup } from '../store/backup';
import { activatedStep } from '../ui/entitySteps';
import { UserNotice } from '../ui/notice';
import type { UndoHistory } from '../ui/undoHistory';
import type { Toast } from './useNotifications';

/** "a.md, b.md, c.md and 4 more" */
const listNames = (names: string[]) => names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');

interface TransferActionsOptions {
  pendingSaved: () => Promise<boolean>;
  history: UndoHistory;
  clearSelected: () => void;
  reportError: (error: unknown) => void;
  showToast: (request: Omit<Toast, 'timer'>, seconds?: number) => void;
}

export function useTransferActions(options: TransferActionsOptions) {
  const { pendingSaved, history, clearSelected, reportError, showToast } = options;
  /** A large graph takes seconds to back up, export or restore. */
  const [backupState, setBackupState] = useState<BackupState>('idle');
  /** A picked folder, waiting for a yes to import it. */
  const [folder, setFolder] = useState<{ name: string; markdown: FolderFile[]; other: FolderFile[] } | null>(null);
  /** A restore replaces the whiteboard too, so an open board starts over. */
  const [restores, setRestores] = useState(0);

  const backUp = useCallback(async () => {
    setBackupState('saving');
    try {
      if (!(await pendingSaved())) return; // never a backup without the latest edits
      const name = backupFileName(new Date());
      const saved = await saveFile(name, JSON.stringify(await graphStore.exportGraph()));
      if (saved) showToast({ message: saved.path ? `Backup saved to ${saved.path}` : `Downloading ${name}` });
    } catch (e) {
      reportError(e);
    } finally {
      setBackupState('idle');
    }
  }, [pendingSaved, reportError, showToast]);

  const exportNotes = useCallback(async () => {
    setBackupState('exporting');
    try {
      if (!(await pendingSaved())) return;
      const [{ exportMarkdown }, { zip }] = await Promise.all([import('../markdown/exportMarkdown'), import('../markdown/zip')]);
      const { files, notes, relations } = exportMarkdown(await graphStore.exportGraph(), await graphStore.listSummaries());
      if (files.length === 0) throw new UserNotice('There are no notes to export.');
      const name = `axiomforge-markdown-${fileStamp(new Date())}.zip`;
      const saved = await saveFile(name, zip(files));
      if (saved) showToast({ message: saved.path ? `Exported ${countEntities(notes, relations)} to ${saved.path}` : `Downloading ${name}` });
    } catch (e) {
      reportError(e);
    } finally {
      setBackupState('idle');
    }
  }, [pendingSaved, reportError, showToast]);

  const restoreBackup = useCallback(async () => {
    try {
      const file = await openTextFile('.json');
      if (file === null || !(await pendingSaved())) return;
      setBackupState('restoring');
      await new Promise((resolve) => setTimeout(resolve, 50)); // shown before parsing blocks the page
      const backup = parseBackup(file);
      clearSelected(); // at most a note that is gone
      await graphStore.restoreGraph(backup);
      history.clear(); // nothing before a restore can be undone
      setRestores((n) => n + 1);
      showToast({ message: `Restored ${describeBackup(backup)}.` }); // replaces an Undo that no longer applies
    } catch (e) {
      reportError(e instanceof BackupError ? new UserNotice(e.message) : e);
    } finally {
      setBackupState('idle');
    }
  }, [clearSelected, history, pendingSaved, reportError, showToast]);

  const pickFolder = useCallback(async () => {
    setFolder(null);
    try {
      const picked = await openFolder();
      if (!picked) return;
      const { sortFolder } = await import('../markdown/importMarkdown');
      const { markdown, other } = sortFolder(picked.files, ({ path }) => path);
      if (markdown.length === 0) throw new UserNotice(`There are no Markdown files (.md) in ${picked.name ? `“${picked.name}”` : 'that folder'}.`);
      setFolder({ name: picked.name, markdown, other });
    } catch (e) {
      reportError(e);
    }
  }, [reportError]);

  const importFolder = useCallback(async () => {
    if (!folder) return;
    setFolder(null);
    setBackupState('importing');
    try {
      if (!(await pendingSaved())) return;
      const files: MarkdownFile[] = [];
      const unreadable: string[] = [];
      for (let i = 0; i < folder.markdown.length; i += 100) {
        const texts = await Promise.all(folder.markdown.slice(i, i + 100).map((file) => file.readText()));
        texts.forEach((text, n) => {
          const { path, modifiedAt } = folder.markdown[i + n];
          if (text === null) unreadable.push(path);
          else files.push({ path, text, modifiedAt });
        });
      }
      const [{ importMarkdown }, { getSchema }, { createEditorExtensions }, { blocksToBody }] = await Promise.all([
        import('../markdown/importMarkdown'),
        import('@tiptap/core'),
        import('../editor/extensions'),
        import('../editor/markdownBlocks'),
      ]);
      const schema = getSchema(createEditorExtensions());
      const [existing, folders] = await Promise.all([graphStore.listSummaries(), graphStore.listFolders()]);
      const batch = importMarkdown(files, {
        otherFiles: folder.other.map(({ path }) => path),
        existing,
        folders,
        toBody: (blocks) => blocksToBody(schema, blocks),
      });
      const ids = batch.entities.map(({ id }) => id);
      const done = graphStore.importEntities(batch);
      // Its folders go and come back with it (folders it used that were there already stay).
      const made = (batch.folders ?? []).map(({ id }) => id);
      const imported = activatedStep(graphStore, ids, { label: `Imported “${folder.name}”`, what: `the import of “${folder.name}”` }, made);
      history.record(imported, done);
      await done;
      const missing = batch.missing ? ` Links to notes that don’t exist made ${batch.missing} empty ${batch.missing === 1 ? 'one' : 'ones'}.` : '';
      // Links are relations too: "0 relations" beside a list full of them would read as a mistake.
      const added = batch.relations ? countEntities(batch.notes, batch.relations) : `${batch.notes} ${batch.notes === 1 ? 'note' : 'notes'}`;
      showToast({ message: `Imported ${added}.${missing}`, step: imported, offer: 'undo' }, 30);
      if (unreadable.length) throw new UserNotice(`Not imported, because ${unreadable.length === 1 ? 'it isn’t' : 'they aren’t'} UTF-8 text: ${listNames(unreadable)}`);
    } catch (e) {
      reportError(e);
    } finally {
      setBackupState('idle');
    }
  }, [folder, history, pendingSaved, reportError, showToast]);

  const cancelImport = useCallback(() => setFolder(null), []);

  return { backupState, folder, restores, backUp, exportNotes, restoreBackup, pickFolder, importFolder, cancelImport };
}
