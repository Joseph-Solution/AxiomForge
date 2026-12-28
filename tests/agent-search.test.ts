// search_graph through the reader program (QuickJS MCP) and Bun: ranking on 50 questions,
// protocol errors, limits, kind, CJK+EN, signs & FTS5 special chars, Trash hiding, passages
// in lists/tables/code blocks/relations, and exact parity between both engines.

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { EntityAnswer } from '../src/agent/getEntity';
import { searchGraph, type SearchAnswer, type SearchGraphRequest } from '../src/agent/searchGraph';
import { blockNode as block, chipNode, docOf, type JSONNode } from '../src/core/tiptap';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { visibleStore } from '../src/store/visibleStore';
import { ALL_QUESTIONS, DEV_QUESTIONS, HOLDOUT_QUESTIONS, seedCorpus } from './fixtures/agentSearchCorpus';
import { openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

const dir = tempDatabaseDir();
const path = join(dir, 'axiomforge.sqlite');
const transport = openRustDatabase(path);
const app = new TauriSqliteStore(transport, { staging: null });
const here = visibleStore(transport);
let client: Client;
afterAll(() => client?.close());

const p = (id: string, ...content: Array<string | JSONNode>) => block('paragraph', id, content);
const chip = (targetId: string, alias?: string) => chipNode('', targetId, undefined, alias);

async function callRaw(name: string, args: object) {
  const res = await client.callTool({ name, arguments: { ...args } });
  return { isError: !!res.isError, text: (res.content as Array<{ text: string }>)[0].text };
}

async function searchMcp(request: SearchGraphRequest): Promise<SearchAnswer> {
  const { isError, text } = await callRaw('search_graph', request);
  expect(isError).toBe(false);
  const { lastEdit, ...answer } = JSON.parse(text) as SearchAnswer & { lastEdit?: string };
  expect(lastEdit).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  return answer;
}

async function expectSameEngines(request: SearchGraphRequest): Promise<SearchAnswer> {
  const [mcp, bun] = await Promise.all([searchMcp(request), searchGraph(here, request)]);
  expect(mcp).toEqual(bun);
  return mcp;
}

beforeAll(async () => {
  await app.init();
  await seedCorpus(app);

  // Extra edge-case fixtures: signs/quotes, list, table, code block, long block, Trash chain, bare explicit link.
  await app.createNote({ id: 'edge-signs', title: 'Signs and quotes' });
  await app.saveContent('edge-signs', docOf(
    p('es1', 'Literal markers ??? and a"b * (AND) OR NOT ^col:1 stay searchable.'),
    block('bulletList', 'es-ul', [
      block('listItem', 'es-li1', [p('es-lip1', 'First bullet item')]),
      block('listItem', 'es-li2', [p('es-lip2', 'Zirconia catalyst checklist inside a list item')]),
    ]),
    block('table', 'es-tbl', [
      { type: 'tableRow', content: [{ type: 'tableHeader', content: [p('es-thp1', 'Metric')] }, { type: 'tableHeader', content: [p('es-thp2', 'Measurement')] }] },
      { type: 'tableRow', content: [{ type: 'tableCell', content: [p('es-tdp1', 'QuasarFlux')] }, { type: 'tableCell', content: [p('es-tdp2', '88.4 megajoules')] }] },
    ]),
    block('codeBlock', 'es-code', ['function hypernovaSweep(x) {\n  return x * 42;\n}'], { language: 'ts' }),
    p('es-long', `${'prefix '.repeat(25)}🙂 needleCobaltMarker 🙂${' suffix'.repeat(30)}`),
  ));

  await app.createNote({ id: 'phrase-exact', title: 'Alpha note' });
  await app.saveContent('phrase-exact', docOf(p('pe1', 'Contains obsidian lantern compass exactly as written.')));
  await app.createNote({ id: 'phrase-scattered', title: 'Obsidian compass and lantern' });
  await app.saveContent('phrase-scattered', docOf(p('ps1', 'Has obsidian, lantern, and compass scattered apart.')));

  await app.createNote({ id: 'trash-secret', title: 'XYLOPHONE99' });
  await app.saveContent('trash-secret', docOf(p('ts1', 'VELVET88')));
  await app.createNote({ id: 'trash-linker', title: 'Living linker' });
  await app.saveContent('trash-linker', docOf(p('tl1', 'See ', chip('trash-secret'), ' and ', chip('trash-secret', 'QUARTZ77'))));
  await app.createNote({ id: 'veil-end', title: 'COBALT66' });
  await app.createNote({ id: 'veil-mid' });
  await app.saveContent('veil-mid', docOf(p('vm1', 'middle ', chip('veil-end'))));
  await app.createNote({ id: 'veil-top' });
  await app.saveContent('veil-top', docOf(p('vt1', 'top ', chip('veil-mid'))));

  const viewId = (await app.listViews())[0].id;
  await app.createDrawnLink({ viewId, sourceId: 'edge-signs', targetId: 'phrase-exact' });

  // Clear entity_link_targets via a child process before deleting, simulating an older DB.
  runSql(path, 'DELETE FROM entity_link_targets');
  await app.deleteEntities(['trash-secret', 'veil-end']);

  client = new Client({ name: 'search-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StdioClientTransport({ command: readerProgram, args: [dir] }));
});

describe('search_graph through the reader', () => {
  test('meets the ranking benchmark on all 50 questions (dev, holdout, and app baseline)', async () => {
    const score = async (qs: typeof ALL_QUESTIONS) => {
      let top1 = 0, top3 = 0, top10 = 0, appTop1 = 0;
      for (const q of qs) {
        const res = await searchGraph(here, { query: q.query, limit: 10 });
        const at = res.hits.findIndex((h) => h.id === q.target);
        if (at === 0) top1++;
        if (at >= 0 && at < 3) top3++;
        if (at >= 0 && at < 10) top10++;
        const appHits = await app.listSummaries({ search: q.query, skipBareLinks: true });
        if (appHits[0]?.id === q.target) appTop1++;
      }
      return { top1, top3, top10, appTop1 };
    };
    const dev = await score(DEV_QUESTIONS);
    const holdout = await score(HOLDOUT_QUESTIONS);
    expect(dev).toEqual({ top1: 20, top3: 25, top10: 25, appTop1: 11 });
    expect(holdout).toEqual({ top1: 24, top3: 25, top10: 25, appTop1: 16 });
    expect(dev.top1 + holdout.top1).toBe(44);
    expect(dev.top3 + holdout.top3).toBe(50);
  });

  test('validates schema errors, limits, kind filter, phrase order, and engine parity', async () => {
    for (const [args, want] of [
      [{}, '`query`'],
      [{ query: '' }, '`query`'],
      [{ query: '字'.repeat(201) }, '1 to 200'],
      [{ query: 'ok', kind: 'doc' }, '`kind`'],
      [{ query: 'ok', limit: 0 }, '`limit`'],
      [{ query: 'ok', limit: 31 }, '`limit`'],
      [{ query: 'ok', extra: 1 }, 'no field `extra`'],
    ] as const) {
      expect(await callRaw('search_graph', args)).toMatchObject({ isError: true, text: expect.stringContaining(want) });
    }

    const def = await expectSameEngines({ query: 'project' });
    expect(def.hits).toHaveLength(10);
    expect(def.total).toBeGreaterThan(50);
    const small = await expectSameEngines({ query: 'project', limit: 3 });
    expect(small.hits).toHaveLength(3);
    const big = await expectSameEngines({ query: 'project', limit: 30 });
    expect(big.hits).toHaveLength(30);

    const notesOnly = await expectSameEngines({ query: 'backup migration', kind: 'note' });
    expect(notesOnly.hits.length).toBeGreaterThan(0);
    expect(notesOnly.hits.every((h) => h.kind === 'note')).toBe(true);
    const relsOnly = await expectSameEngines({ query: 'backup migration', kind: 'relation' });
    expect(relsOnly.hits.length).toBeGreaterThan(0);
    expect(relsOnly.hits.every((h) => h.kind === 'relation')).toBe(true);

    // Whole query as it stands ranks ahead of scattered words (even in a title).
    const phrase = await expectSameEngines({ query: 'obsidian lantern compass' });
    expect(phrase.hits.map((h) => h.id).slice(0, 2)).toEqual(['phrase-exact', 'phrase-scattered']);
  });

  test('handles CJK+EN, single CJK char, signs-only, quotes and FTS5 special characters', async () => {
    const mixed = await expectSameEngines({ query: 'Redis 缓存雪崩 互斥锁' });
    expect(mixed.hits.slice(0, 2).map((h) => h.id)).toContain('p-zh-04');
    const singleZh = await expectSameEngines({ query: '盐' });
    expect(singleZh.hits.length).toBeGreaterThan(0);
    expect((await expectSameEngines({ query: '   ' }))).toEqual({ hits: [], total: 0 });
    expect((await expectSameEngines({ query: '???' })).hits[0]?.id).toBe('edge-signs');
    expect((await expectSameEngines({ query: '"""' })).hits).toEqual([]);
    expect((await expectSameEngines({ query: 'a"b * (AND) OR NOT ^col:1' })).hits[0]?.id).toBe('edge-signs');
  });

  test('hides Trash and trashed names, and leaves bare links out', async () => {
    for (const q of ['XYLOPHONE99', 'VELVET88', 'QUARTZ77', 'COBALT66']) {
      expect(await expectSameEngines({ query: q })).toEqual({ hits: [], total: 0 });
    }
    const linker = await expectSameEngines({ query: 'Living linker' });
    expect(linker.hits[0]).toMatchObject({ id: 'trash-linker', name: 'Living linker', passage: 'See in the Trash and in the Trash' });
    for (const secret of ['XYLOPHONE99', 'VELVET88', 'QUARTZ77', 'COBALT66']) expect(JSON.stringify(linker)).not.toContain(secret);
    const veil = await expectSameEngines({ query: 'top middle' });
    expect(veil.hits.find((h) => h.id === 'veil-top')?.name).toBe('top middle in the Trash');
    expect(JSON.stringify(veil)).not.toContain('COBALT66');

    // Bare inline and bare drawn links never appear in search results.
    const allRels = await expectSameEngines({ query: 'Harbor', kind: 'relation', limit: 30 });
    for (const h of allRels.hits) expect(h.id.startsWith('rel-')).toBe(true);
  });

  test('returns cited passages (<=200 chars) in lists, tables, code blocks, long blocks, and relation text', async () => {
    const getBlock = async (id: string, blockId: string) => {
      const { isError, text } = await callRaw('get_entity', { id, block: blockId });
      expect(isError).toBe(false);
      return JSON.parse(text) as EntityAnswer;
    };

    const listHit = (await expectSameEngines({ query: 'Zirconia catalyst checklist' })).hits[0];
    expect(listHit).toMatchObject({ id: 'edge-signs', block: 'es-li2', passage: expect.stringContaining('Zirconia catalyst') });
    expect((await getBlock(listHit.id, listHit.block!)).noBlock).toBeUndefined();

    const tableHit = (await expectSameEngines({ query: 'QuasarFlux 88.4 megajoules' })).hits[0];
    expect(tableHit).toMatchObject({ id: 'edge-signs', block: 'es-tdp1', passage: 'QuasarFlux | 88.4 megajoules' });
    expect((await getBlock(tableHit.id, tableHit.block!)).noBlock).toBeUndefined();

    const codeHit = (await expectSameEngines({ query: 'hypernovaSweep' })).hits[0];
    expect(codeHit).toMatchObject({ id: 'edge-signs', block: 'es-code', passage: expect.stringContaining('hypernovaSweep') });
    expect((await getBlock(codeHit.id, codeHit.block!)).noBlock).toBeUndefined();

    const longHit = (await expectSameEngines({ query: 'needleCobaltMarker' })).hits[0];
    expect(longHit.block).toBe('es-long');
    expect(longHit.passage!.length).toBeLessThanOrEqual(200);
    expect(longHit.passage).toContain('needleCobaltMarker');
    expect(longHit.passage).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);

    const relHit = (await expectSameEngines({ query: 'telemetry slow query sampling 250 ms' })).hits[0];
    expect(relHit).toMatchObject({ id: 'rel-en-20', kind: 'relation', block: 're20a', passage: expect.stringContaining('250 ms') });
    expect((await getBlock(relHit.id, relHit.block!)).noBlock).toBeUndefined();
  });
});
