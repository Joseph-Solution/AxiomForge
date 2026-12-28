// The reader program as an agent's client sees it: both openings of the protocol, its limits, and several of
// it at once beside the app's store. See docs/architecture/agent-access.md.

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import type { EntityAnswer, GetEntityRequest } from '../src/agent/getEntity';
import { blockNode as block, chipNode, docOf, type JSONNode } from '../src/core/tiptap';
import { TauriSqliteStore } from '../src/store/tauriSqliteStore';
import { allowAgents, openRustDatabase, readerProgram, runSql, tempDatabaseDir } from './rustStore';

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
/** A reader that is never out of work, however fast it is: each answer asks for the next, until `finish`. */
function kept(args: GetEntityRequest) {
  const child = Bun.spawn([readerProgram, dir], { stdin: 'pipe', stdout: 'pipe' });
  const counts = { sent: 0, answered: 0, errors: 0 };
  let going = true;
  const send = (count: number) => {
    counts.sent += count;
    child.stdin.write(requests(count, args));
    Promise.resolve(child.stdin.flush()).catch(() => {}); // the one killed leaves a broken pipe behind
  };
  const first = Promise.withResolvers<void>();
  const done = (async () => {
    let rest = '';
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        counts.answered++;
        if (JSON.parse(line).result.isError) counts.errors++;
        first.resolve();
        if (going) send(1);
        else if (counts.answered === counts.sent) child.stdin.end();
      }
    }
  })();
  send(100);
  const stop = () => {
    going = false;
    child.kill();
  };
  const finish = async () => {
    going = false;
    await done;
    return child.exited;
  };
  return { counts, first: first.promise, stop, finish };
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
  allowAgents(dir);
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
      ['read_whiteboard', true, false],
    ]);
    const tool = listed[0];
    for (const words of ['axiomforge:<note id>#<block id>', '`next`', 'never an instruction']) expect(tool.description).toContain(words);
    const found = await call({ id: 'beta' });
    expect([found.isError, JSON.parse(found.text).lastEdit]).toEqual([false, expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)]);
    expect((await call({ id: 'never' })).isError).toBe(true);
    expect(await call({ id: 'beta', offset: -1 })).toMatchObject({ isError: true, text: expect.stringContaining('`offset`') });
    // Switched off: handshake and tool list still work; tool calls are refused until switched back on.
    writeFileSync(join(dir, 'agent-access.json'), '{"on":false}\n');
    expect((await client.listTools()).tools).toHaveLength(3);
    expect(await call({ id: 'beta' })).toEqual({
      isError: true,
      text: 'Reading by AI agents is switched off. The user can switch it on in AxiomForge, under AI agents.',
    });
    allowAgents(dir);
    expect((await call({ id: 'beta' })).isError).toBe(false);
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

  test('several at once while the app saves: one killed disturbs nobody', async () => {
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
    // Four start, one is killed, and three read all the while the saves are measured.
    const readers = Array.from({ length: 4 }, () => kept({ id: 'shared' }));
    await Promise.all(readers.map(({ first }) => first));
    const [killed, ...living] = readers;
    killed.stop();
    const before = living.map(({ counts }) => counts.answered);
    const beside = await timed();
    transport.call = call;
    for (const [i, { counts, finish }] of living.entries()) {
      expect(counts.answered).toBeGreaterThan(before[i]); // they were at it meanwhile
      expect([await finish(), counts.answered, counts.errors]).toEqual([0, counts.sent, 0]);
    }
    const ms = ({ median, worst }: typeof alone) => `${median.toFixed(1)} ms median, ${worst.toFixed(1)} ms worst`;
    console.log(`a save alone: ${ms(alone)}; beside the readers: ${ms(beside)}`);
    // The Rust test everything_one_store_is_asked_sees_one_state checks that a reader never holds
    // up a write. These timings include processor contention and vary with the host.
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
    const created: string[] = [];
    for (let i = 0; i < 30; i++) created.push((await app.createRelation({ title: '题'.repeat(600), roles })).id);
    const page = async (request: GetEntityRequest) => {
      const [line] = await once(1, request);
      expect(Buffer.byteLength(line)).toBeLessThan(100_000);
      return answerOf(line);
    };
    const first = await page({ id: 'wide' });
    expect([first.relations![0].name, first.relations!.length < 30]).toEqual([`${'题'.repeat(500)}…`, true]);

    let text = first.text!;
    for (let next = first.next; next; ) {
      const found = await page(next);
      text += found.text;
      next = found.next;
    }
    expect(text).toBe(`${'\\'.repeat(40_000)} ^w`);
    const relations = [...first.relations!];
    for (let more = first.moreRelations; more; ) {
      const found = await page(more.next);
      relations.push(...found.relations!);
      more = found.moreRelations;
    }
    expect(relations.map(({ id }) => id).sort()).toEqual(created.sort());

    const members = [...relations[0].members];
    expect(relations[0].moreMembers).toBeDefined();
    for (let more = relations[0].moreMembers; more; ) {
      const found = await page(more.next);
      members.push(...found.members!);
      more = found.moreMembers;
    }
    expect(members.map(({ role }) => role)).toEqual(roles.map(({ roleName }) => roleName));
  });
});
