// Writes a backup file holding a large whiteboard, to restore into a scratch database and check by hand (R36):
//   bun scripts/bench/boardBackup.ts [cards]     → e2e-artifacts/board-<cards>.json
// A dev tool; the app never imports it. A restore refuses a database that has notes, so it can't mix with real ones.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chipNode, textDoc, textNode } from '../../src/core/tiptap';
import type { EntityRow, GraphRows } from '../../src/store/backend';
import { parseBackup, toBackup } from '../../src/store/backup';
import { boardRows } from '../e2e/boardRows';

const cards = Number(process.argv[2] ?? 1000);
if (!Number.isInteger(cards) || cards < 1) throw new Error(`not a number of cards: ${process.argv[2]}`);

const { entities, roles, placements } = boardRows('board', cards);
const now = new Date();

/** What each bare link joins. In the app it exists only as a `[[ ]]` chip in the note it starts from, so it does here too. */
const ends = new Map<string, { source: string; target: string }>();
for (const role of roles) {
  const { source = '', target = '' } = ends.get(role.relationId) ?? {};
  ends.set(role.relationId, role.roleName === 'source' ? { source: String(role.targetId), target } : { source, target: String(role.targetId) });
}
const hostOf = (row: { id: string; linkOrigin?: unknown }) => (row.linkOrigin === 'inline' ? ends.get(row.id)!.source : null);
const chips = new Map<string, ReturnType<typeof chipNode>[]>();
for (const row of entities) {
  const host = hostOf(row);
  if (host) chips.set(host, [...(chips.get(host) ?? []), chipNode(row.id, ends.get(row.id)!.target)]);
}
const bodyOf = (row: { id: string; plainText?: unknown }) => {
  if (!row.plainText) return '';
  const linked = (chips.get(row.id) ?? []).flatMap((chip) => [chip, textNode(' ')]);
  return linked.length ? textDoc(String(row.plainText), linked) : textDoc(String(row.plainText));
};
const rows = {
  // A card's text comes from the note's body, which a seeded row leaves out.
  entities: entities.map((row) => ({ ...row, content: bodyOf(row), hostId: hostOf(row), createdAt: now.getTime(), updatedAt: now.getTime() })) as unknown as EntityRow[],
  roles,
  views: [{ id: 'board', viewType: 'whiteboard', title: 'Whiteboard', queryJson: '{}' }],
  placements,
  folders: [],
} as unknown as GraphRows;

const file = path.resolve('e2e-artifacts', `board-${cards}.json`);
const text = JSON.stringify(toBackup(rows, now));
parseBackup(text); // what the app refuses is refused here
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, text);
console.log(`${file}\n${cards} cards, ${entities.length - cards} connections`);
