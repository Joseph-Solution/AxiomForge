// A graph with one of everything a backup must keep, for the store contract and tests/backup.test.ts.

import { blockNode, chipNode, docOf, textDoc, textNode } from '../src/core/tiptap';
import type { GraphBackup } from '../src/store/backup';
import { addEntity, bodyWithChips, typeLink, type SeedableStore } from './helpers';

export interface SampleGraph {
  alpha: string;
  beta: string;
  /** Alpha links to it; deleted by the user, so the link went with it. */
  trashed: string;
  /** Alpha's link to `trashed`. */
  trashedLink: string;
  /** A link whose chip was removed from `host`, and the body that held it. */
  removed: { host: string; link: string; body: string };
  hub: string;
  untitled: string;
}

export async function buildSampleGraph(store: SeedableStore): Promise<SampleGraph> {
  const beta = await addEntity(store, '', { title: 'Beta', content: docOf(blockNode('paragraph', 'blk1', ['a block 😀'])), props: { z: 1, a: { deep: [null, 'x'] } } });
  const alpha = await addEntity(store, '', { title: 'Alpha “quoted” \\ 中文' });
  const trashed = await addEntity(store, 'gone', { title: 'Trashed' });
  const block = await store.createBinaryLink(alpha, beta, { targetBlockId: 'blk1' });
  const trashedLink = (await store.createBinaryLink(alpha, trashed)).id;
  await store.saveContent(alpha, textDoc([textNode('see '), chipNode(block.id, beta, 'blk1', 'a label'), chipNode(trashedLink, trashed)]));
  const untitled = await addEntity(store, '');
  await typeLink(store, untitled, beta); // named through its link: "see Beta"
  const host = await addEntity(store, '', { title: 'Host' });
  const link = (await typeLink(store, host, beta)).id;
  const body = (await store.getEntity(host))!.content;
  await store.saveContent(host, textDoc('no chip now'));
  const hub = (
    await store.createRelation({
      title: 'Meeting',
      content: bodyWithChips(),
      props: { type: 'event' },
      roles: [alpha, beta, alpha].map((targetId, i) => ({ targetId, roleName: `role ${i}`, sortOrder: i + 0.5 })),
    })
  ).id;
  await store.createRelation({ title: 'About a relation', roles: [{ targetId: hub, roleName: 'subject' }] });
  const [board] = await store.listViews();
  await store.upsertView({ id: 'second-board', viewType: 'whiteboard', title: 'Second', queryJson: '{"a":1}' });
  await store.savePlacement({ viewId: board.id, entityId: alpha, x: 10.25, y: -20, styleJson: '' });
  await store.savePlacement({ viewId: 'second-board', entityId: hub, x: 1, y: 2, width: 300, height: 120.5, styleJson: '{"c":"red"}' });
  await store.setPinned(beta, true);
  // Folders: nested, one deleted (kept, marked), and a note that went to the Trash from one.
  const work = await store.createFolder({ name: 'Work' });
  const inner = await store.createFolder({ name: 'Inner', parentId: work.id });
  const old = await store.createFolder({ name: 'Old', parentId: work.id });
  await store.setFolder([
    { id: beta, folderId: inner.id },
    { id: trashed, folderId: work.id },
    { id: hub, folderId: old.id },
  ]);
  await store.deleteFolders([old.id]); // the hub moves up, to Work
  await store.deleteEntity(trashed);
  return { alpha, beta, trashed, trashedLink, removed: { host, link, body }, hub, untitled };
}

/** What two backups of the same graph share: all but when they were made. */
export const graphOf = ({ exportedAt: _exportedAt, ...graph }: GraphBackup) => graph;
