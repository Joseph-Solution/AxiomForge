// A large whiteboard, for the bench (scripts/bench/whiteboard.ts) and the flows on a large board (F76, F77).
// It has every shape the whiteboard draws: plain links, titled ones, parallel links, self-links, and N-ary
// relations as automatic hubs. The same numbers always give the same board.

export const COLUMN = 260;
export const ROW = 150;

/** The id of the default whiteboard, asked of the page's own database. */
export const VIEW_ID = {
  browser: `new Promise((resolve, reject) => {
    const open = indexedDB.open('axiomforge');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const all = open.result.transaction('views').objectStore('views').getAll();
      all.onsuccess = () => { open.result.close(); resolve(all.result[0].id); };
    };
  })`,
  desktop: `window.__TAURI_INTERNALS__.invoke('store_call', { request: '{"op":"listViews"}' }).then((reply) => JSON.parse(reply).data[0].id)`,
};

/** What the callers read of a row, and the rest of it. */
type Row<T> = T & Record<string, unknown>;

/** Rows as the stores keep them: `cards` cards in a square from `origin`, `id`-0 named "`name` 0" and so on, and twice as many connections. */
export function boardRows(viewId: string, cards: number, { id: prefix = 'card', name = 'Card', origin = { x: 0, y: 0 } } = {}) {
  let seed = 11;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const columns = Math.ceil(Math.sqrt(cards));
  const entity = (id: string, at: number, extra: object) => ({
    id, kind: 'note', title: null, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: at, updatedAt: at,
    deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
  });
  const entities: Row<{ id: string }>[] = [];
  const summaries: Row<{ id: string }>[] = [];
  const roles: Row<{ id: string; relationId: string }>[] = [];
  const placements: Row<{ viewId: string; entityId: string; x: number; y: number }>[] = [];
  for (let i = 0; i < cards; i++) {
    entities.push(entity(`${prefix}-${i}`, i + 1, { title: `${name} ${i}`, plainText: `What card ${i} says, in a line long enough to fill both lines of its snippet on the board.` }));
    summaries.push({ id: `${prefix}-${i}`, kind: 'note', title: `${name} ${i}`, updatedAt: i + 1, deleted: false, inline: false });
    placements.push({ viewId, entityId: `${prefix}-${i}`, x: origin.x + (i % columns) * COLUMN, y: origin.y + Math.floor(i / columns) * ROW, width: null, height: null, styleJson: '{}' });
  }
  /** A card near this one, as boards are usually laid out; one in twenty is anywhere. */
  const near = (i: number) => {
    if (next(20) === 0) return next(cards);
    const other = i + (next(5) - 2) + (next(5) - 2) * columns;
    return other >= 0 && other < cards && other !== i ? other : (i + 1) % cards;
  };
  for (let r = 0; r < cards * 2; r++) {
    const from = next(cards);
    const shape = next(100);
    const target = near(from);
    // 7% N-ary (3 members), 3% self-links, 5% a second link between the same two, 15% titled.
    const members = shape < 7 ? [from, target, near(target)] : shape < 10 ? [from, from] : [from, target];
    const copies = shape >= 10 && shape < 15 ? 2 : 1;
    for (let copy = 0; copy < copies; copy++) {
      const id = `${prefix}-rel-${r}-${copy}`;
      const inline = shape >= 30;
      entities.push(entity(id, 1, { kind: 'relation', linkOrigin: inline ? 'inline' : 'explicit', title: inline ? null : `Relation ${r}` }));
      summaries.push({ id, kind: 'relation', title: inline ? null : `Relation ${r}`, firstLine: '', updatedAt: 1, deleted: false, inline });
      members.forEach((member, slot) =>
        roles.push({ id: `${id}-${slot}`, relationId: id, targetId: `${prefix}-${member}`, targetBlockId: null, roleName: members.length > 2 ? `role ${slot}` : slot ? 'target' : 'source', sortOrder: slot }),
      );
    }
  }
  return { entities, summaries, roles, placements };
}
