// search_graph through the reader program (QuickJS MCP) and Bun: ranking on 50 questions,
// protocol errors, limits, `more` flag, kind & IDF scope, CJK+EN/non-BMP tokenization, word-boundary
// phrases, signs-only queries, Trash hiding & refill, bare links, single-block passages, body budget,
// and exact parity between both engines.

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { EntityAnswer } from '../src/agent/getEntity';
import { searchGraph, tokenize, type SearchAnswer, type SearchGraphRequest, type SearchHit } from '../src/agent/searchGraph';
import { blockNode as block, chipNode, docOf, type JSONNode } from '../src/core/tiptap';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { visibleStore } from '../src/store/visibleStore';
import { ALL_QUESTIONS, seedCorpus } from './fixtures/agentSearchCorpus';
import { allowAgents, openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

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
  expect(answer).not.toHaveProperty('total');
  expect(answer).not.toHaveProperty('incomplete');
  return answer;
}

async function expectSameEngines(request: SearchGraphRequest): Promise<SearchAnswer> {
  const [mcp, bun] = await Promise.all([searchMcp(request), searchGraph(here, request)]);
  expect(mcp).toEqual(bun);
  return mcp;
}

async function expectBlockContains(hit: SearchHit, snippet: string) {
  expect(hit.block).toBeTruthy();
  const { isError, text } = await callRaw('get_entity', { id: hit.id, block: hit.block });
  expect(isError).toBe(false);
  const page = JSON.parse(text) as EntityAnswer;
  expect(page.noBlock).toBeUndefined();
  expect(page.text).toContain(snippet);
}

beforeAll(async () => {
  await app.init();
  await seedCorpus(app);

  // Signs/quotes, list, table (including 70 KB first cell), code block with spacing, long block, CJK+EN & non-BMP.
  await app.createNote({ id: 'edge-signs', title: 'Signs and quotes' });
  await app.saveContent('edge-signs', docOf(
    p('es1', 'Literal markers ??? and "^:()*" stay searchable.'),
    block('bulletList', 'es-ul', [
      block('listItem', 'es-li1', [p('es-lip1', 'First bullet item')]),
      block('listItem', 'es-li2', [p('es-lip2', 'Zirconia catalyst checklist inside a list item')]),
    ]),
    block('table', 'es-tbl', [
      { type: 'tableRow', content: [{ type: 'tableHeader', content: [p('es-thp1', 'Metric')] }, { type: 'tableHeader', content: [p('es-thp2', 'Measurement')] }] },
      { type: 'tableRow', content: [{ type: 'tableCell', content: [p('es-tdp1', `migration ${'filler '.repeat(10_000)}`)] }, { type: 'tableCell', content: [p('es-tdp2', 'Chalcedony ledger')] }] },
    ]),
    block('codeBlock', 'es-code', ['function hypernovaSweep(x) {\n  const pair = "a  b";\n  return x * 42;\n}'], { language: 'ts' }),
    p('es-long', `${'prefix '.repeat(25)}🙂 needleCobaltMarker 🙂${' suffix'.repeat(30)}`),
    p('es-mix', '我们用Redis做缓存，并整理了API设计文档，也在𠮷野家讨论过方案。'),
  ));

  // Phrase order & non-CJK word boundary ("Plan B" vs "Plan Basic").
  await app.createNote({ id: 'phrase-exact', title: 'Alpha note' });
  await app.saveContent('phrase-exact', docOf(p('pe1', 'Contains obsidian lantern compass exactly as written.')));
  await app.createNote({ id: 'phrase-scattered', title: 'Obsidian compass and lantern' });
  await app.saveContent('phrase-scattered', docOf(p('ps1', 'Has obsidian, lantern, and compass scattered apart.')));
  await app.createNote({ id: 'plan-basic', title: 'Plan Basic' });
  await app.saveContent('plan-basic', docOf(p('pb1', 'Initial overview.')));
  await app.createNote({ id: 'plan-b', title: 'Decision note' });
  await app.saveContent('plan-b', docOf(p('pb2', `${'Plan Basic was skipped; '.repeat(15)}we chose Plan B yesterday.`)));

  // Clean 7-match set for `more` flag check.
  for (let i = 0; i < 7; i++) {
    await app.createNote({ id: `seven-${i}`, title: `SevenMatch ${i}` });
    await app.saveContent(`seven-${i}`, docOf(p(`s7-${i}`, 'sevenfoldToken')));
  }

  // IDF scope check (Finding 3): 10 cardiology notes, 1 nebula note, 20 nebula relations.
  for (let i = 0; i < 10; i++) {
    await app.createNote({ id: `cardio-${i}`, title: `Cardio ${i}` });
    await app.saveContent(`cardio-${i}`, docOf(p(`c-${i}`, 'cardiology')));
  }
  await app.createNote({ id: 'nebula-note', title: 'Nebula note' });
  await app.saveContent('nebula-note', docOf(p('nn1', 'nebula')));
  for (let i = 0; i < 20; i++) {
    await app.createRelation({ title: `NebRel ${i}`, content: docOf(p(`nr-${i}`, 'nebula')) });
  }

  // Trash hiding, chain derivation, trashed-chip passage selection & cut, and 64-note ghost refill (Finding 1).
  await app.createNote({ id: 'trash-secret', title: 'XYLOPHONE99' });
  await app.saveContent('trash-secret', docOf(p('ts1', 'VELVET88')));
  await app.createNote({ id: 'trash-linker', title: 'Living linker' });
  await app.saveContent('trash-linker', docOf(p('tl1', 'See ', chip('trash-secret'), ' and ', chip('trash-secret', 'QUARTZ77'))));
  await app.createNote({ id: 'trash-pick', title: 'Host with trashed chip' });
  await app.saveContent('trash-pick', docOf(
    p('tp1', 'needle trace here'),
    p('tp2', 'See ', chip('trash-secret')),
  ));
  await app.createNote({ id: 'trash-cut', title: 'Long block with trashed chip' });
  await app.saveContent('trash-cut', docOf(
    p('tc1', 'Start ', chip('trash-secret'), ' ', 'padding '.repeat(40), 'amberBeaconTarget at end'),
  ));
  await app.createNote({ id: 'veil-end', title: 'COBALT66' });
  await app.createNote({ id: 'veil-mid' });
  await app.saveContent('veil-mid', docOf(p('vm1', 'middle ', chip('veil-end'))));
  await app.createNote({ id: 'veil-top' });
  await app.saveContent('veil-top', docOf(p('vt1', 'top ', chip('veil-mid'))));

  await app.createNote({ id: 'ghost-live-title', title: 'ghostcount' });
  await app.saveContent('ghost-live-title', docOf(p('glt1', 'Real live note for ghostcount.')));
  await app.createNote({ id: 'ghost-live-body', title: 'Real body note' });
  await app.saveContent('ghost-live-body', docOf(p('glb1', 'Real body holding ghostcrowd.')));
  await app.createNote({ id: 'ghost-target', title: 'Ghost target' });
  for (let i = 0; i < 64; i++) {
    await app.createNote({ id: `ghost-alias-${i}` });
    await app.saveContent(`ghost-alias-${i}`, docOf(p(`ga-${i}`, chip('ghost-target', 'ghostcount ghostcrowd'))));
  }

  // Long notes for 2 MB stored body cap (3 notes of ~1.1 MB JSON each, plus 1 giant ~2.4 MB JSON note).
  const bigPara = 'longbody '.repeat(140); // ~1,260 B per paragraph
  for (let i = 0; i < 3; i++) {
    await app.createNote({ id: `big-multi-${i}`, title: `Big note ${i}` });
    const blocks = Array.from({ length: 850 }, (_, j) => p(`bm-${i}-${j}`, j === 0 ? `megaBodyToken ${bigPara}` : bigPara));
    await app.saveContent(`big-multi-${i}`, docOf(...blocks));
  }
  await app.createNote({ id: 'big-single', title: 'Single giant note' });
  await app.saveContent('big-single', docOf(...Array.from({ length: 1_900 }, (_, j) => p(`bs-${j}`, j === 0 ? `singleGiantToken ${bigPara}` : bigPara))));

  // Live note sharing a token with a matching bare inline link; plus a drawn bare explicit link.
  await app.createNote({ id: 'bare-live-note', title: 'BareSignalNote' });
  await app.saveContent('bare-live-note', docOf(p('bln1', 'BareInlineSignal99')));
  const viewId = (await app.listViews())[0].id;
  await app.createDrawnLink({ viewId, sourceId: 'edge-signs', targetId: 'phrase-exact' });

  // Clear entity_link_targets before deleting (simulates an older DB), and insert matching doc + inline bare link rows.
  runSql(path, 'DELETE FROM entity_link_targets');
  runSql(
    path,
    "INSERT INTO entities (id, kind, title, content, plain_text, link_origin, created_at, updated_at) VALUES ('doc-pay', 'doc', 'Payment reference', '', 'Payment reference body', NULL, 1, 1)",
  );
  runSql(path, "INSERT INTO entity_search (rowid, text) SELECT rowid, 'payment reference\npayment reference body' FROM entities WHERE id = 'doc-pay'");
  runSql(
    path,
    "INSERT INTO entities (id, kind, title, content, plain_text, link_origin, created_at, updated_at) VALUES ('bare-inline-hit', 'relation', 'BareInlineSignal99', '', 'BareInlineSignal99', 'inline', 1, 9999999999999)",
  );
  runSql(path, "INSERT INTO entity_search (rowid, text) SELECT rowid, 'bareinlinesignal99\nbareinlinesignal99' FROM entities WHERE id = 'bare-inline-hit'");

  await app.deleteEntities(['trash-secret', 'veil-end', 'ghost-target']);

  allowAgents(dir);
  client = new Client({ name: 'search-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StdioClientTransport({ command: readerProgram, args: [dir] }));
});

describe('search_graph through the reader', () => {
  test('meets the ranking benchmark on all 50 questions', async () => {
    let top1 = 0, top3 = 0;
    for (const q of ALL_QUESTIONS) {
      const res = await searchGraph(here, { query: q.query, limit: 10 });
      const at = res.hits.findIndex((h) => h.id === q.target);
      if (at === 0) top1++;
      if (at >= 0 && at < 3) top3++;
    }
    expect(top3).toBeGreaterThanOrEqual(48);
    expect(top1).toBeGreaterThanOrEqual(40);
  });

  test('validates schema errors, limits, `more` flag, kind/doc/IDF filtering, phrase order & boundaries, and engine parity', async () => {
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
    expect(def.more).toBe(true);
    const big = await expectSameEngines({ query: 'project', limit: 30 });
    expect(big.hits).toHaveLength(30);
    expect(big.more).toBe(true);

    // `more` flag on 7 clean matches at limit 2 vs limit 7.
    const two = await expectSameEngines({ query: 'sevenfoldToken', limit: 2 });
    expect(two.hits).toHaveLength(2);
    expect(two.more).toBe(true);
    const allSeven = await expectSameEngines({ query: 'sevenfoldToken', limit: 7 });
    expect(allSeven.hits).toHaveLength(7);
    expect(allSeven.more).toBeUndefined();

    // Kind filtering, IDF computed over eligible kind, and `doc` never returned unfiltered.
    const notesOnly = await expectSameEngines({ query: 'backup migration', kind: 'note' });
    expect(notesOnly.hits.length).toBeGreaterThan(0);
    expect(notesOnly.hits.every((h) => h.kind === 'note')).toBe(true);
    const relsOnly = await expectSameEngines({ query: 'backup migration', kind: 'relation' });
    expect(relsOnly.hits.length).toBeGreaterThan(0);
    expect(relsOnly.hits.every((h) => h.kind === 'relation')).toBe(true);
    const idfScope = await expectSameEngines({ query: 'cardiology nebula', kind: 'note', limit: 15 });
    expect(idfScope.hits[0]?.id).toBe('nebula-note');
    expect((await expectSameEngines({ query: 'Payment reference' })).hits.some((h) => h.id === 'doc-pay')).toBe(false);

    // Whole query ranks ahead of scattered words, with non-CJK word boundaries ("Plan B" vs "Plan Basic").
    const phrase = await expectSameEngines({ query: 'obsidian lantern compass' });
    expect(phrase.hits.map((h) => h.id).slice(0, 2)).toEqual(['phrase-exact', 'phrase-scattered']);
    const planB = await expectSameEngines({ query: 'Plan B' });
    expect(planB.hits.map((h) => h.id).slice(0, 2)).toEqual(['plan-b', 'plan-basic']);
    expect(planB.hits[0]?.passage).toContain('Plan B yesterday');
  });

  test('tokenizes CJK+EN and non-BMP cleanly, supports up to 64 terms, and handles signs-only queries', async () => {
    expect(tokenize('API设计').terms).toEqual(['api', '设计']);
    expect(tokenize('用Redis做缓存').terms).toEqual(['用', 'redis', '做缓', '缓存']);
    expect(tokenize('𠮷野家').terms).toEqual(['𠮷野', '野家']);

    expect((await expectSameEngines({ query: 'API设计' })).hits[0]?.id).toBe('edge-signs');
    expect((await expectSameEngines({ query: '用Redis做缓存' })).hits[0]?.id).toBe('edge-signs');
    expect((await expectSameEngines({ query: '𠮷野家' })).hits[0]?.id).toBe('edge-signs');
    const mixed = await expectSameEngines({ query: 'Redis 缓存雪崩 互斥锁' });
    expect(mixed.hits.slice(0, 2).map((h) => h.id)).toContain('p-zh-04');
    expect((await expectSameEngines({ query: '盐' })).hits.length).toBeGreaterThan(0);
    expect(await expectSameEngines({ query: '   ' })).toEqual({ hits: [] });

    // Signs-only queries with zero ordinary words must match literal markers without FTS5 errors.
    expect((await expectSameEngines({ query: '???' })).hits[0]?.id).toBe('edge-signs');
    expect((await expectSameEngines({ query: '"^:()*' })).hits[0]?.id).toBe('edge-signs');
    expect(await expectSameEngines({ query: '"""' })).toEqual({ hits: [] });

    // Up to 64 terms (term #20 matches); >64 terms sets `more: true` even with zero hits.
    const q20 = `${Array.from({ length: 19 }, (_, i) => `z${String(i).padStart(2, '0')}`).join(' ')} sevenfoldToken`;
    expect((await expectSameEngines({ query: q20 })).hits.length).toBe(7);
    const q65 = 'ァィゥェォカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲンガギグゲゴザジズゼゾダヂヅデドバビブベボパピプペポ';
    expect(tokenize(q65).truncated).toBe(true);
    expect(await expectSameEngines({ query: q65 })).toEqual({ hits: [], more: true });
  });

  test('hides Trash, refills past 64 trash-only matches, and excludes matching bare links', async () => {
    for (const q of ['XYLOPHONE99', 'VELVET88', 'QUARTZ77', 'COBALT66']) {
      expect(await expectSameEngines({ query: q })).toEqual({ hits: [] });
    }
    const linker = await expectSameEngines({ query: 'Living linker' });
    expect(linker.hits[0]).toMatchObject({ id: 'trash-linker', name: 'Living linker', passage: 'See in the Trash and in the Trash' });
    for (const secret of ['XYLOPHONE99', 'VELVET88', 'QUARTZ77', 'COBALT66']) expect(JSON.stringify(linker)).not.toContain(secret);
    const veil = await expectSameEngines({ query: 'top middle' });
    expect(veil.hits.find((h) => h.id === 'veil-top')?.name).toBe('top middle in the Trash');
    expect(JSON.stringify(veil)).not.toContain('COBALT66');

    // Finding 1: 64 newer untitled trash-only alias notes must not hide real hits.
    const gc = await expectSameEngines({ query: 'ghostcount', limit: 1 });
    expect(gc).toEqual({ hits: [expect.objectContaining({ id: 'ghost-live-title' })] });
    const gcr = await expectSameEngines({ query: 'ghostcrowd', limit: 1 });
    expect(gcr).toEqual({ hits: [expect.objectContaining({ id: 'ghost-live-body' })] });

    // Matching bare inline link is excluded (and bare drawn links never appear).
    expect(await expectSameEngines({ query: 'BareInlineSignal99', kind: 'relation' })).toEqual({ hits: [] });
    const bareAll = await expectSameEngines({ query: 'BareInlineSignal99' });
    expect(bareAll.hits.map((h) => h.id)).toEqual(['bare-live-note']);
  });

  test('returns single-block cited passages (<=200 chars), preserves code whitespace, ignores trashed chips, and enforces the 2 MB body cap', async () => {
    const listHit = (await expectSameEngines({ query: 'Zirconia catalyst checklist' })).hits[0];
    expect(listHit).toMatchObject({ id: 'edge-signs', block: 'es-li2', passage: expect.stringContaining('Zirconia catalyst') });
    await expectBlockContains(listHit, 'Zirconia catalyst checklist');

    // Finding 4: table cell is its own block; 70 KB first cell does not hijack citation of the second cell.
    const tableHit = (await expectSameEngines({ query: 'migration Chalcedony ledger' })).hits[0];
    expect(tableHit).toMatchObject({ id: 'edge-signs', block: 'es-tdp2', passage: 'Chalcedony ledger' });
    await expectBlockContains(tableHit, 'Chalcedony ledger');

    // Finding 5a: code block preserves double spaces and line breaks.
    const codeHit = (await expectSameEngines({ query: 'hypernovaSweep' })).hits[0];
    expect(codeHit).toMatchObject({ id: 'edge-signs', block: 'es-code' });
    expect(codeHit.passage).toContain('"a  b"');
    expect(codeHit.passage).toContain('\n  return x * 42;');
    await expectBlockContains(codeHit, 'hypernovaSweep');

    // Finding 5b: trashed chip placeholder does not win block choice or cut position.
    const trashPick = (await expectSameEngines({ query: 'needle trace trash' })).hits.find((h) => h.id === 'trash-pick')!;
    expect(trashPick).toMatchObject({ block: 'tp1', passage: 'needle trace here' });
    await expectBlockContains(trashPick, 'needle trace here');
    const trashCut = (await expectSameEngines({ query: 'amberBeaconTarget trash' })).hits[0];
    expect(trashCut.id).toBe('trash-cut');
    expect(trashCut.passage).toContain('amberBeaconTarget');
    expect(trashCut.passage).not.toContain('in the Trash');
    await expectBlockContains(trashCut, 'amberBeaconTarget');

    const longHit = (await expectSameEngines({ query: 'needleCobaltMarker' })).hits[0];
    expect(longHit.block).toBe('es-long');
    expect(longHit.passage!.length).toBeLessThanOrEqual(200);
    expect(longHit.passage).toContain('needleCobaltMarker');
    expect(longHit.passage).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    await expectBlockContains(longHit, 'needleCobaltMarker');

    const relHit = (await expectSameEngines({ query: 'telemetry slow query sampling 250 ms' })).hits[0];
    expect(relHit).toMatchObject({ id: 'rel-en-20', kind: 'relation', block: 're20a', passage: expect.stringContaining('250 ms') });
    await expectBlockContains(relHit, '250 ms');

    // Item 6: 2 MB stored body cap stops after fitting bodies and sets `more: true`, always returning >= 1 hit.
    const multiBig = await expectSameEngines({ query: 'megaBodyToken', limit: 10 });
    expect(multiBig.hits.length).toBeGreaterThanOrEqual(1);
    expect(multiBig.hits.length).toBeLessThan(3);
    expect(multiBig.more).toBe(true);
    const singleBig = await expectSameEngines({ query: 'singleGiantToken', limit: 10 });
    expect(singleBig.hits.map((h) => h.id)).toEqual(['big-single']);
    expect(singleBig.more).toBeUndefined();
  });
});
