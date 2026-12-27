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
import type { StagedEdits, StagedLayout, StagedPlacements } from './staging';
import { ALL_PARTS, newNoteRow, putPlacements, stampView, writtenParts } from './storeHelpers';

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
 * What the database says of a staged call. 'landed': it was written (its own stamp is there, and a
 * call is written whole), only its staged copy stayed. 'spent': it can never be written whole, a card
 * of it being gone for good or a part it sets written by a newer call. 'open': neither.
 */
async function fate(tx: GraphTx, { viewId, writes, stamp }: StagedPlacements): Promise<'landed' | 'spent' | 'open'> {
  let newer = false;
  for (const part of [undefined, ...ALL_PARTS]) {
    const set = part ? writes.filter((w) => writtenParts(w).includes(part)) : writes;
    const stored = await tx.getPlacementStamps(stampView(viewId, part), set.map((w) => w.entityId));
    if (stored.includes(stamp)) return 'landed';
    newer ||= stored.some((other) => other > stamp);
  }
  const ids = writes.map((w) => w.entityId);
  const existing = await tx.existingIds(ids);
  return newer || ids.some((id) => !existing.has(id)) ? 'spent' : 'open';
}

/**
 * Write the card placements and view settings a reload or close cut off, oldest first, each call
 * whole or not at all. What no longer fits (a part written since, a card moved since an undo was
 * staged, an entity or board gone) is dropped; what fails stays staged for the next start. Neither
 * blocks this one. Other windows go on writing meanwhile, so whether something newer has landed is
 * asked in the very transaction that writes, of the stamps the database keeps: what is staged can't
 * tell for sure. Returns how many dropped calls were of several cards.
 */
export async function replayStagedLayout(host: ReplayHost): Promise<number> {
  host.stagedLayout.tidy();
  let dropped = 0;
  // It goes by itself: what else is staged for its cards is judged on its own.
  const refuse = (call: StagedPlacements) => {
    host.stagedLayout.dropPlacements(call);
    if (call.writes.length > 1) dropped++;
  };
  for (const call of host.stagedLayout.placements()) {
    try {
      const done = await host.write(async (tx) => {
        const onBoard = (await tx.listViews()).some((view) => view.id === call.viewId);
        const now = host.stagedLayout.current(call); // another window may have settled it meanwhile
        if (!now) return null;
        if (!onBoard) return { call: now, outcome: 'no board' as const };
        const found = await fate(tx, now);
        if (found !== 'open') return { call: now, outcome: found };
        await putPlacements(tx, now.viewId, now.writes, now.stamp, null); // open: nothing is newer
        return { call: now, outcome: 'landed' as const };
      });
      if (done?.outcome === 'landed') host.stagedLayout.settlePlacements(done.call);
      else if (done?.outcome === 'spent') refuse(done.call);
      else if (done) host.stagedLayout.dropPlacements(done.call);
    } catch (error) {
      if (error instanceof StateChangedError) {
        // The undo of a move that couldn't be saved waits with it: dropped, the move would come back.
        if (!host.stagedLayout.followsAnother(call)) refuse(call);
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
  return dropped;
}
