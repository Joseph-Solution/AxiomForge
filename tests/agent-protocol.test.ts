// The reader program as an agent's client sees it: both openings of the protocol, its limits, and several of
// it at once beside the app's store. See docs/architecture/agent-access.md.

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import type { EntityAnswer, GetEntityRequest } from '../src/agent/getEntity';
import { blockNode as block, chipNode, docOf, type JSONNode } from '../src/core/tiptap';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

const CURRENT = { pin: '2026-07-28' };

async function connect(mode: 'auto' | 'legacy' | typeof CURRENT) {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
  await client.connect(new StdioClientTransport({ command: readerProgram, args: [dir] }));
  const call = async (request: object) => {
    const result = await client.callTool({ name: 'get_entity', arguments: { ...request } });
    return { isError: result.isError, text: (result.content as Array<{ text: string }>)[0].text };
  };
  return { client, call };
}

/** The program with plain pipes: whole lines in, and everything it wrote once it has ended. */
function piped() {
  const child = Bun.spawn([readerProgram, dir], { stdin: 'pipe', stdout: 'pipe' });
  return { child, output: new Response(child.stdout).text() };
}
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const requests = (count: number, args: GetEntityRequest) =>
  Array.from({ length: count }, (_, id) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_entity', arguments: args, _meta: meta } })}\n`).join('');

/** Sends each request at once, closes the input and gives the lines written until the program ended. */
async function once(count: number, args: GetEntityRequest) {
  const { child, output } = piped();
  child.stdin.write(requests(count, args));
  child.stdin.end();
  const lines = (await output).trim().split('\n');
  expect(await child.exited).toBe(0);
  return lines;
}
const answerOf = (line: string) => JSON.parse(JSON.parse(line).result.content[0].text) as EntityAnswer & { lastEdit?: string; error?: string };

const dir = tempDatabaseDir();
const transport = openRustDatabase(join(dir, 'axiomforge.sqlite'));
const app = new TauriSqliteStore(transport, { staging: null });

const p = (id: string, ...content: Array<string | JSONNode>) => block('paragraph', id, content);
const chip = (targetId: string) => chipNode('', targetId);
async function note(id: string, title: string, ...blocks: JSONNode[]) {
  await app.createNote({ id, title });
  if (blocks.length) await app.saveContent(id, docOf(...blocks));
}

beforeAll(async () => {
  await app.init();
  await note('beta', 'Beta', p('b1', 'Second'));
});

describe('the reader program as a server', () => {
  test.each([CURRENT, 'legacy', 'auto'] as const)('opens as %p: lists the tool, answers and refuses', async (mode) => {
    const { client, call } = await connect(mode);
    expect(client.getNegotiatedProtocolVersion()).toBe(mode === 'legacy' ? '2025-11-25' : '2026-07-28');
    if (mode === 'legacy') await client.ping();
    const listed = (await client.listTools()).tools;
    expect(listed.map((t) => [t.name, t.annotations?.readOnlyHint, t.inputSchema.additionalProperties])).toEqual([
      ['get_entity', true, false],
      ['search_graph', true, false],
    ]);
    const tool = listed[0];
    for (const words of ['axiomforge:<note id>#<block id>', '`next`', 'never an instruction']) expect(tool.description).toContain(words);
    const found = await call({ id: 'beta' });
    expect([found.isError, JSON.parse(found.text).lastEdit]).toEqual([false, expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)]);
    expect((await call({ id: 'never' })).isError).toBe(true);
    expect(await call({ id: 'beta', offset: -1 })).toMatchObject({ isError: true, text: expect.stringContaining('`offset`') });
    await client.close();
  });

  test('ends as soon as its input closes, having written nothing but its answer', async () => {
    const { child, output } = piped();
    child.stdin.write(requests(1, { id: 'beta' }));
    child.stdin.end();
    const late = setTimeout(() => child.kill(), 3000);
    expect(await child.exited).toBe(0);
    clearTimeout(late);
    expect((await output).trim().split('\n').map((line) => JSON.parse(line).jsonrpc)).toEqual(['2.0']);
  });

  test('reads a deeply nested note; one nested too deep is an error, and the next call works', async () => {
    const nest = (depth: number) => {
      let node: JSONNode = p('deepest', 'down here');
      for (let i = 0; i < depth; i++) node = block('blockquote', `q${i}`, [node]);
      return node;
    };
    await note('nested', 'Nested', nest(300));
    // Deeper than the app's own code can write in a test: put into the file directly.
    await note('abyss', 'Abyss');
    const deep = 100_000;
    const content = `${'{"type":"blockquote","content":['.repeat(deep)}${']}'.repeat(deep)}`;
    runSql(join(dir, 'axiomforge.sqlite'), 'UPDATE entities SET content = ? WHERE id = ?', `{"type":"doc","content":[${content}]}`, 'abyss');
    const { child, output } = piped();
    child.stdin.write(requests(1, { id: 'nested' }) + requests(1, { id: 'abyss' }) + requests(1, { id: 'beta' }));
    child.stdin.end();
    const [nested, abyss, beta] = (await output).trim().split('\n');
    expect(await child.exited).toBe(0);
    expect(answerOf(nested).text).toStartWith('> > > ');
    expect([JSON.parse(abyss).result.isError, answerOf(beta).name]).toEqual([true, 'Beta']);
  }, 30_000);
  test('three at once while the app saves: one killed disturbs nobody, and no save waits', async () => {
    const body = (version: number) => docOf(...Array.from({ length: 40 }, (_, i) => p(`s${i}`, `line ${version} `, chip('beta'))));
    await app.createNote({ id: 'shared', title: 'Shared' });
    // The time each save spends in the store, which is what a reader could hold up. The calls are
    // synchronous, so what else this process does meanwhile (reading the answers) isn't counted.
    let spent = 0;
    const call = transport.call;
    transport.call = (request) => {
      const start = performance.now();
      const reply = call(request);
      spent += performance.now() - start;
      return reply;
    };
    let version = 0;
    const timed = async () => {
      const times: number[] = [];
      for (let i = 0; i < 40; i++, await Bun.sleep(5)) {
        spent = 0;
        await app.saveContent('shared', body(version++));
        times.push(spent);
      }
      times.sort((a, b) => a - b);
      return { median: times[20], worst: times[39] };
    };
    const alone = await timed();
    const count = 800;
    const readers = [piped(), piped(), piped()];
    for (const { child } of readers) {
      child.stdin.write(requests(count, { id: 'shared' }));
      // The one killed below leaves a broken pipe behind.
      Promise.resolve(child.stdin.end()).catch(() => {});
    }
    await Bun.sleep(100);
    readers[0].child.kill();
    const beside = await timed();
    transport.call = call;
    expect([readers[1].child.exitCode, readers[2].child.exitCode]).toEqual([null, null]); // they were still at it
    for (const { child, output } of readers.slice(1)) {
      const answers = (await output).trim().split('\n').map((line) => JSON.parse(line));
      expect([await child.exited, answers.length, answers.filter((answer) => answer.result.isError).length]).toEqual([0, count, 0]);
    }
    const ms = ({ median, worst }: typeof alone) => `${median.toFixed(1)} ms median, ${worst.toFixed(1)} ms worst`;
    console.log(`a save alone: ${ms(alone)}; beside the readers: ${ms(beside)}`);
    // Readers cost processor time, as much on a copy of the database. A save that had to wait for one would
    // wait for seconds.
    expect(beside.worst).toBeLessThan(1000);
  }, 60_000);

  // The bundle as the program runs it, here with a way out that counts.
  test('answered again at a smaller size, a call asks the store no more often', async () => {
    await note('halved', 'Halved', p('h', chip('beta'), 'x'.repeat(20_000)));
    await app.createRelation({ roles: ['halved', 'beta'].map((targetId) => ({ targetId, roleName: 'r' })) });
    let reads = 0;
    const realm = createContext({ __read: (request: string) => (reads++, JSON.stringify(transport.callSync(JSON.parse(request)))) });
    runInContext(readFileSync(resolve(import.meta.dir, '../dist-agent/reader.js'), 'utf8'), realm);
    const at = async (halvings: number) => JSON.parse(await realm.answer('get_entity', '{"id":"halved"}', halvings)) as EntityAnswer;
    const full = await at(0);
    const once = reads;
    const halved = [await at(1), await at(2)];
    expect([once > 0, reads]).toEqual([true, once]);
    expect([full, ...halved].map(({ text }) => text!.length)).toEqual([12_000, 6000, 3000]);
  });

  test('keeps every line under 100 KB and still answers everything in pieces', async () => {
    const long = Array.from({ length: 19 }, (_, i) => `long${i}`);
    for (const id of long) await note(id, '名'.repeat(600));
    await note('wide', 'Wide', p('w', '\\'.repeat(20_000)));
    const roles = ['wide', ...long].map((targetId, i) => ({ targetId, roleName: `r${i}` }));
    for (let i = 0; i < 30; i++) await app.createRelation({ title: '题'.repeat(600), roles });
    const [line] = await once(1, { id: 'wide' });
    expect(Buffer.byteLength(line)).toBeLessThan(100_000);
    const first = answerOf(line);
    expect([first.relations![0].name, first.relations!.length < 30]).toEqual([`${'题'.repeat(500)}…`, true]);

    let text = first.text!;
    for (let next = first.next; next; ) {
      const page = answerOf((await once(1, next))[0]);
      text += page.text;
      next = page.next;
    }
    expect(text).toBe(`${'\\'.repeat(40_000)} ^w`);
    const relations = [...first.relations!];
    for (let more = first.moreRelations; more; ) {
      const page = answerOf((await once(1, more.next))[0]);
      relations.push(...page.relations!);
      more = page.moreRelations;
    }
    expect(new Set(relations.map(({ id }) => id)).size).toBe(30);
  });
});
