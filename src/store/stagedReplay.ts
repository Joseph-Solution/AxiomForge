// Startup migrations metadata and replay of staged edits, placements, and view settings.

import { newId } from '../core/id';
import { contentVersion } from '../core/version';
import { docOf, getDisplayName, isBody, textNode } from '../core/tiptap';
import type { Entity, EntityPatch } from '../core/types';
import type { StorageBackend } from './backend';
import { writeBody } from './bodyWrites';
import type { GraphTx } from './graphTx';
import {
  EntityNotFoundError,
  StateChangedError,
  type DamagedEdit,
  type PatchOptions,
  type SaveContentOptions,
  type SaveContentResult,
} from './interface';
import { isActive } from './lifecycle';
import type { StagedEdits, StagedLayout } from './staging';
import { newNoteRow, putPlacements } from './storeHelpers';

/**
 * Store meta key: the link-name rule existing bodies were derived under. Bodies saved before T1.2
 * read chips as no text (1: names; 2: linkTargets too; 3: names cut at NAME_LINE_MAX; 4: every
 * note of a loop follows its closing and opening); `init()` re-derives them once (see LinkNames).
 */
export const LINK_NAMES_KEY = 'linkNamesVersion';
export const LINK_NAMES_VERSION = 4;
export const ANNOTATION_KEY = 'relationAnnotationVersion';
export const ANNOTATION_VERSION = 1;

export interface ReplayHost {
  readonly backend: StorageBackend;
  readonly staged: StagedEdits;
  readonly stagedLayout: StagedLayout;
  now(): number;
  write<T>(body: (tx: GraphTx) => Promise<T>, options?: { deriveNames?: boolean }): Promise<T>;
  getEntity(id: string): Promise<Entity | null>;
  patchEntity(id: string, patch: EntityPatch, options?: PatchOptions): Promise<Entity>;
  saveContent(entityId: string, content: string, options?: SaveContentOptions): Promise<SaveContentResult>;
  replayStagedTitle(id: string, title: string, stamp: number): Promise<void>;
}

/**
 * A new note that holds `stored`, what is left of an unsaved edit to the note `entityId` called `name`, as
 * it is. Its id follows from both, so a window that starts at the same moment, or the next start after a
 * crash right here, finds it rather than making another.
 */
export function keepDamagedEdit(
  host: ReplayHost,
  entityId: string | null,
  name: string | null,
  stored: string,
): Promise<string> {
  const id = `damaged-${entityId ?? 'edits'}-${contentVersion(stored).replace('.', '-')}`;
  const about = name === null ? 'The notes they were made in were left as they were' : `“${name}” was left as it was`;
  const what = name === null ? 'These edits were' : 'This edit was';
  const content = docOf(
    { type: 'paragraph', content: [textNode(`${what} not saved yet when the app last closed, and what was kept is damaged. ${about}. This is what is left:`)] },
    { type: 'codeBlock', content: [textNode(stored)] },
  );
  const now = () => host.now();
  return host.write(async (tx) => {
    const kept = await tx.getEntity(id);
    if (kept && isActive(kept)) return id;
    const copy = newNoteRow(now, kept ? newId() : id, name === null ? 'Damaged unsaved edits' : `${name} (damaged edit)`);
    tx.putEntity(copy);
    await writeBody(tx, now, copy, content);
    return copy.id;
  });
}

/** With the stamp of the edit itself: other windows go on saving meanwhile, and a newer title stays. */
export async function replayStagedTitle(host: ReplayHost, id: string, title: string, stamp: number): Promise<void> {
  try {
    await host.patchEntity(id, { title }, { titleStamp: stamp });
  } catch (error) {
    if (!(error instanceof EntityNotFoundError)) throw error; // purged meanwhile: the next start drops it
  }
}

/**
 * Save the edits staged before the last refresh or close (stageEdit). Each successful save drops
 * its staged field (see replayStagedTitle / saveContent). One that fails stays staged for the next
 * start and never blocks this one. A body that is no longer a document never reaches saveContent: it
 * would replace the note's, and take its links for removed. It is kept in a note of its own instead.
 */
export async function replayStagedEdits(host: ReplayHost): Promise<DamagedEdit[]> {
  const damaged: DamagedEdit[] = [];
  const cutOff = host.staged.unreadable();
  try {
    if (cutOff !== null) damaged.push({ name: null, copyId: await keepDamagedEdit(host, null, null, cutOff) });
    host.staged.tidy();
  } catch (error) {
    console.error('[AxiomForge] could not keep damaged staged edits; will retry on next start', error);
  }
  for (const edit of host.staged.entries()) {
    if (!(await host.getEntity(edit.entityId))) {
      host.staged.drop(edit.entityId); // gone for good: nothing to save into
      continue;
    }
    try {
      if (edit.title !== undefined) await host.replayStagedTitle(edit.entityId, edit.title.value, edit.title.at);
      if (edit.content !== undefined && !isBody(edit.content)) {
        const name = getDisplayName((await host.getEntity(edit.entityId))!);
        damaged.push({ name, copyId: await keepDamagedEdit(host, edit.entityId, name, edit.content) });
        host.staged.settleContent(edit.entityId, edit.content, 0);
      } else if (edit.content !== undefined) {
        const saved = await host.saveContent(edit.entityId, edit.content, { baseVersions: edit.baseVersions });
        if (saved.conflictCopyId) {
          console.warn('[AxiomForge] a staged edit was older than the saved note; kept it as a conflict copy', saved.conflictCopyId);
        }
      }
    } catch (error) {
      console.error('[AxiomForge] could not save a staged edit; will retry on next start', error);
    }
  }
  return damaged;
}

/**
 * Write the card placements and view settings a reload or close cut off, oldest first, each call
 * whole or not at all. What no longer fits (a card of it written since, moved since an undo was
 * staged, or no longer on the board; its entity or board gone) is dropped, that call only; what
 * fails stays staged for the next start. Neither blocks this one. Other windows go on writing
 * meanwhile, so whether something newer has landed is asked in the very transaction that writes,
 * of the stamps the database keeps: what is staged can't tell for sure.
 */
export async function replayStagedLayout(host: ReplayHost): Promise<void> {
  host.stagedLayout.tidy();
  for (const call of host.stagedLayout.placements()) {
    try {
      const done = await host.write(async (tx) => {
        const onBoard = (await tx.listViews()).some((view) => view.id === call.viewId);
        const now = host.stagedLayout.current(call); // another window may have settled it meanwhile
        if (!now) return null;
        const ids = now.writes.map((w) => w.entityId);
        const landed = await tx.getPlacementStamps(now.viewId, ids);
        const existing = await tx.existingIds(ids);
        // It landed itself (only its staged copy stayed), something newer did, or a card is gone for good.
        if (!onBoard || ids.some((id, i) => landed[i] >= now.stamp || !existing.has(id))) return { call: now, written: false };
        await putPlacements(tx, now.viewId, now.writes, now.stamp);
        return { call: now, written: true };
      });
      if (done?.written) host.stagedLayout.settlePlacements(done.call);
      else if (done) host.stagedLayout.dropPlacements(done.call);
    } catch (error) {
      if (error instanceof StateChangedError) {
        // The undo of a move that couldn't be saved waits with it: dropped, the move would come back.
        if (!host.stagedLayout.followsAnother(call)) host.stagedLayout.dropPlacements(call);
        continue;
      }
      console.error('[AxiomForge] could not save a staged card placement; will retry on next start', error);
    }
  }
  for (const [key, setting] of host.stagedLayout.settings()) {
    try {
      await host.backend.setUiState(key, setting.text, setting.stamp, { ifNewer: true });
      host.stagedLayout.settleSetting(key, setting);
    } catch (error) {
      console.warn('[AxiomForge] could not keep a staged view setting; will retry on next start', key, error);
    }
  }
}
