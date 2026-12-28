// read_whiteboard through the reader program (src-tauri/reader): hand-written board, Trash,
// hidden cards/hubs, paging, halving, schema errors, random board vs buildBoard, and both engines.

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { EntityAnswer } from '../src/agent/getEntity';
import { BOARD_NOT_FOUND, readWhiteboard, type BoardRelationAnswer, type CardAnswer, type ReadWhiteboardRequest, type WhiteboardAnswer, type WhiteboardListAnswer } from '../src/agent/readWhiteboard';
import { buildBoard, withHidden } from '../src/canvas/board';
import { loadBoardData } from '../src/canvas/boardData';
import { blockNode as block, chipNode, docOf, type JSONNode } from '../src/core/tiptap';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { visibleStore } from '../src/store/visibleStore';
import { openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const p = (id: string, ...content: Array<string | JSONNode>) => block('paragraph', id, content);
const chip = (targetId: string) => chipNode('', targetId);
const roles = (...targets: string[]) => targets.map((targetId, i) => ({ targetId, roleName: `r${i}` }));

function startReader(folder: string) {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const ready = client.connect(new StdioClientTransport({ command: readerProgram, args: [folder] }));
  const call = async (name: string, args?: Record<string, unknown>) => {
    await ready;
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError, text: (result.content as Array<{ text: string }>)[0].text };
  };
  const read = async <T = WhiteboardAnswer>(request: ReadWhiteboardRequest = {}) => {
    const { lastEdit: _, ...answer } = JSON.parse((await call('read_whiteboard', { ...request })).text);
    return answer as T;
  };
  return { call, read, listTools: async () => (await ready, (await client.listTools()).tools), stop: () => client.close() };
}

/** Collect every page of cards and relations, checking continuations answer only what they continue. */
async function readWhole(reader: ReturnType<typeof startReader>, board: string) {
  const first = await reader.read({ board });
  const cards: CardAnswer[] = [...first.cards!];
  const relations: BoardRelationAnswer[] = [...first.relations!];
  for (let more = first.moreCards; more; ) {
    const page = await reader.read(more.next);
    expect(page.relations).toBeUndefined();
    cards.push(...page.cards!);
    more = page.moreCards;
  }
  for (let more = first.moreRelations; more; ) {
    const page = await reader.read(more.next);
    expect(page.cards).toBeUndefined();
    relations.push(...page.relations!);
    more = page.moreRelations;
  }
  return { first, cards, relations };
}

/** QuickJS and Bun must agree on every page. */
async function expectSameInBothEngines(reader: ReturnType<typeof startReader>, transport: ReturnType<typeof openRustDatabase>, board?: string) {
  const here = visibleStore(transport);
  const queue: ReadWhiteboardRequest[] = [board ? { board } : {}];
  for (let req = queue.shift(); req; req = queue.shift()) {
    const expected = (await readWhiteboard(here, req))(0);
    expect(await reader.read<typeof expected>(req)).toEqual(expected);
    if ('moreCards' in expected && expected.moreCards) queue.push(expected.moreCards.next);
    if ('moreRelations' in expected && expected.moreRelations) queue.push(expected.moreRelations.next);
  }
}

const dir = tempDatabaseDir();
const dbPath = join(dir, 'axiomforge.sqlite');
const transport = openRustDatabase(dbPath);
const app = new TauriSqliteStore(transport, { staging: null });
let reader: ReturnType<typeof startReader>;
let mainBoard = '';
afterAll(() => reader?.stop());
beforeAll(() => { reader = startReader(dir); });

const place = (viewId: string, entityId: string, x: number, y: number, hidden = false) =>
  app.savePlacement({ viewId, entityId, x, y, styleJson: withHidden('{}', hidden) });

describe('read_whiteboard', () => {
  test('lists zero, one and two whiteboards, handles an empty board, non-whiteboard views, and schema errors', async () => {
    await app.upsertView({ id: 'tbl', viewType: 'table', title: 'Table', queryJson: '{}' });
    expect(await reader.read<WhiteboardListAnswer>()).toEqual({ boards: [] });
    await expectSameInBothEngines(reader, transport);
    expect(await reader.call('read_whiteboard', { board: 'tbl' })).toMatchObject({ isError: true, text: JSON.stringify(BOARD_NOT_FOUND) });
    expect(await reader.call('read_whiteboard', { board: 'missing' })).toMatchObject({ isError: true, text: JSON.stringify(BOARD_NOT_FOUND) });

    const tool = (await reader.listTools()).find((t) => t.name === 'read_whiteboard')!;
    expect(tool.description).toContain('get_entity');
    for (const [args, part] of [[{ board: '' }, '`board`'], [{ board: 'x', zoom: 2 }, 'no field `zoom`'], [{ board: 'x', cardsFrom: -1 }, '`cardsFrom`'], [{ cardsFrom: 1 }, '`board`']] as const) {
      expect(await reader.call('read_whiteboard', args)).toMatchObject({ isError: true, text: expect.stringContaining(part) });
    }

    await app.init();
    mainBoard = (await app.listViews()).find((v) => v.viewType === 'whiteboard')!.id;
    expect(await reader.read<WhiteboardListAnswer>()).toEqual({ boards: [{ id: mainBoard, title: 'Default Whiteboard' }] });
    expect(await reader.read({ board: mainBoard })).toEqual({ id: mainBoard, title: 'Default Whiteboard', cards: [], relations: [] });

    await app.upsertView({ id: 'second', viewType: 'whiteboard', title: 'Second Board', queryJson: '{}' });
    const expectedList = [{ id: mainBoard, title: 'Default Whiteboard' }, { id: 'second', title: 'Second Board' }].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(await reader.read<WhiteboardListAnswer>()).toEqual({ boards: expectedList });
    await expectSameInBothEngines(reader, transport);
  });

  test('matches a hand-written board with cards, lines, loops, hubs, hidden items and Trash', async () => {
    for (const [id, title] of [['a', 'Alpha'], ['b', 'Beta'], ['off', 'Off'], ['hid', 'Hidden'], ['gone', 'SECRET-CARD']] as const) await app.createNote({ id, title });
    await app.createNote({ id: 'u' });
    await app.saveContent('u', docOf(p('u1', 'see ', chip('gone'))));

    const line = (await app.createBinaryLink('a', 'b', { label: 'Line' })).id;
    const loop = (await app.createBinaryLink('a', 'a', { label: 'Loop' })).id;
    const placedHub = (await app.createRelation({ title: 'Placed Hub', roles: [{ targetId: 'a', roleName: 'p' }, { targetId: 'off', roleName: 'q' }] })).id;
    const autoHub = (await app.createRelation({ title: 'Auto Hub', roles: roles('a', 'b', 'off') })).id;
    const hiddenHub = (await app.createRelation({ title: 'Hidden Hub', roles: roles('a', 'b', 'off') })).id;
    const outer = (await app.createRelation({ title: 'About Hub', roles: roles(autoHub, 'b') })).id;
    await app.createBinaryLink('a', 'gone', { label: 'SECRET-LINK' });
    const trashHub = (await app.createRelation({ title: 'Trash Hub', roles: roles('a', 'b', 'gone') })).id;
    await app.createBinaryLink('a', 'hid', { label: 'To Hidden' });

    await place(mainBoard, 'b', 200, 100); // middle (300, 138)
    await place(mainBoard, 'a', 0, 100); // middle (100, 138)
    await place(mainBoard, 'u', 50, 0); // middle (150, 38)
    await place(mainBoard, 'hid', 400, 0, true);
    await place(mainBoard, 'gone', 500, 0);
    await place(mainBoard, placedHub, 10, 300); // hub middle (90, 322)
    await place(mainBoard, hiddenHub, 0, 0, true);

    runSql(dbPath, 'DELETE FROM entity_link_targets'); // old database: names still derived from chips
    await app.deleteEntity('gone');
    expect((await app.getEntity('u'))!.plainText).toContain('SECRET-CARD');

    const got = await reader.read({ board: mainBoard });
    for (const secret of ['SECRET', '"gone"']) expect(JSON.stringify(got)).not.toContain(secret);
    await expectSameInBothEngines(reader, transport, mainBoard);
    expect(got).toEqual({
      id: mainBoard,
      title: 'Default Whiteboard',
      cards: [
        { id: 'u', kind: 'note', name: 'see in the Trash', x: 150, y: 38 },
        { id: 'a', kind: 'note', name: 'Alpha', x: 100, y: 138 },
        { id: 'b', kind: 'note', name: 'Beta', x: 300, y: 138 },
      ],
      relations: [
        { id: trashHub, name: 'Trash Hub', x: 200, y: 214, members: [{ role: 'r0', id: 'a', name: 'Alpha' }, { role: 'r1', id: 'b', name: 'Beta' }], notOnBoard: 1 },
        { id: outer, name: 'About Hub', members: [{ role: 'r0', id: autoHub, name: 'Auto Hub' }, { role: 'r1', id: 'b', name: 'Beta' }] },
        { id: autoHub, name: 'Auto Hub', x: 200, y: 214, members: [{ role: 'r0', id: 'a', name: 'Alpha' }, { role: 'r1', id: 'b', name: 'Beta' }], notOnBoard: 1 },
        { id: placedHub, name: 'Placed Hub', x: 90, y: 322, members: [{ role: 'p', id: 'a', name: 'Alpha' }], notOnBoard: 1 },
        { id: loop, name: 'Loop', members: [{ role: 'source', id: 'a', name: 'Alpha' }, { role: 'target', id: 'a', name: 'Alpha' }] },
        { id: line, name: 'Line', members: [{ role: 'source', id: 'a', name: 'Alpha' }, { role: 'target', id: 'b', name: 'Beta' }] },
      ],
    });
  });

  test('pages >200 cards/relations and >20 members, and halves an oversized answer', async () => {
    await app.upsertView({ id: 'big', viewType: 'whiteboard', title: 'Big', queryJson: '{}' });
    const notes = Array.from({ length: 215 }, (_, i) => `n${String(i).padStart(3, '0')}`);
    for (const id of notes) await app.createNote({ id, title: id });
    await app.setPlacements('big', notes.map((id, i) => ({ entityId: id, placement: { viewId: 'big', entityId: id, x: (i % 10) * 220, y: Math.floor(i / 10) * 100, styleJson: '{}' } })));
    for (let i = 0; i < 210; i++) await app.createBinaryLink(notes[i], notes[i + 1], { label: `E${i}` });
    const bigHub = (await app.createRelation({ title: 'Big Hub', roles: roles(...notes.slice(0, 25)) })).id;

    const { first, cards, relations } = await readWhole(reader, 'big');
    expect([first.cards!.length, first.moreCards, first.relations!.length, first.moreRelations]).toEqual([
      200, { count: 15, next: { board: 'big', cardsFrom: 200 } }, 200, { count: 11, next: { board: 'big', relationsFrom: 200 } },
    ]);
    expect([cards.length, new Set(cards.map((c) => c.id)).size, relations.length, new Set(relations.map((r) => r.id)).size]).toEqual([215, 215, 211, 211]);
    const hub = relations.find((r) => r.id === bigHub)!;
    expect([hub.members.length, hub.moreMembers!.count]).toEqual([20, 5]);
    const rest = JSON.parse((await reader.call('get_entity', { ...hub.moreMembers!.next })).text) as EntityAnswer;
    expect(rest.members!.length).toBe(5);
    await expectSameInBothEngines(reader, transport, 'big');

    // Halving: 120 cards with 600-char CJK names (~180 KB) must fit under 100 KB and reassemble whole.
    await app.upsertView({ id: 'wide', viewType: 'whiteboard', title: 'Wide', queryJson: '{}' });
    const wide = Array.from({ length: 120 }, (_, i) => `w${String(i).padStart(3, '0')}`);
    for (const id of wide) await app.createNote({ id, title: '名'.repeat(600) });
    await app.setPlacements('wide', wide.map((id, i) => ({ entityId: id, placement: { viewId: 'wide', entityId: id, x: i * 10, y: 0, styleJson: '{}' } })));
    const child = Bun.spawn([readerProgram, dir], { stdin: 'pipe', stdout: 'pipe' });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_whiteboard', arguments: { board: 'wide' }, _meta: META } })}\n`);
    child.stdin.end();
    const line = (await new Response(child.stdout).text()).trim();
    expect([await child.exited, Buffer.byteLength(line) < 100_000]).toEqual([0, true]);
    const halved = JSON.parse(JSON.parse(line).result.content[0].text) as WhiteboardAnswer;
    expect([halved.cards![0].name, halved.cards!.length < 120, halved.moreCards!.count]).toEqual([`${'名'.repeat(500)}…`, true, 120 - halved.cards!.length]);
    expect((await readWhole(reader, 'wide')).cards.map((c) => c.id)).toEqual(wide);
  }, 30_000);

  test('matches buildBoard in the app on a random board (cards, hubs, lines and loops)', async () => {
    let seed = 20261228;
    const rand = (n: number) => ((seed = (seed * 1664525 + 1013904223) >>> 0) % n);
    await app.upsertView({ id: 'rnd', viewType: 'whiteboard', title: 'Random', queryJson: '{}' });
    const notes = Array.from({ length: 24 }, (_, i) => `rn${i}`);
    for (const id of notes) await app.createNote({ id, title: `Note ${id}` });
    const relIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const arity = rand(4) === 0 ? 3 + rand(3) : 2;
      const pool = i > 5 && rand(5) === 0 ? [...notes, ...relIds] : notes;
      const picked = Array.from({ length: arity }, (_, k) => ({ targetId: pool[rand(pool.length)], roleName: arity === 2 ? (k === 0 ? 'source' : 'target') : `r${k}` }));
      relIds.push((await app.createRelation({ title: rand(2) ? `Rel ${i}` : undefined, roles: picked })).id);
    }
    await app.setPlacements('rnd', [...notes, ...relIds].filter(() => rand(3) > 0).map((entityId) => ({
      entityId,
      placement: { viewId: 'rnd', entityId, x: rand(1000) - 500, y: rand(1000) - 500, styleJson: withHidden('{}', rand(5) === 0) },
    })));

    const appBoard = buildBoard(await loadBoardData(app, 'rnd'));
    const { cards, relations } = await readWhole(reader, 'rnd');
    const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
    const appHubs = new Set(appBoard.nodes.filter((n) => n.shape === 'hub').map((n) => n.id));
    expect(sorted(cards.map((c) => c.id))).toEqual(sorted(appBoard.nodes.filter((n) => n.shape === 'card').map((n) => n.id)));
    expect(sorted(relations.filter((r) => r.x !== undefined).map((r) => r.id))).toEqual(sorted(appHubs));
    const appLines = [...appBoard.edges.filter((e) => e.kind === 'link').map((e) => e.relationId), ...appBoard.loops.filter((l) => !appHubs.has(l.relationId)).map((l) => l.relationId)];
    expect(sorted(relations.filter((r) => r.x === undefined).map((r) => r.id))).toEqual(sorted(appLines));
    await expectSameInBothEngines(reader, transport, 'rnd');
  });
});
