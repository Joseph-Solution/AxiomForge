// Markdown export (src/markdown/): bodies, read back by a parser that isn't ours; the files and links of a
// graph; the .zip, unpacked by the OS.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockNode, chipNode, docOf, textDoc, type JSONNode } from '../src/core/tiptap';
import { bodyToMarkdown } from '../src/markdown/body';
import { exportMarkdown, fileNamer } from '../src/markdown/exportMarkdown';
import { zip } from '../src/markdown/zip';
import type { IGraphStore } from '../src/store/interface';
import { addEntity, newStore, typeLink } from './helpers';
import { readBody, readMarkdown } from './markdownReader';
import { br, doc, node, randomBody, t } from './randomBodies';

const p = (...content: Array<JSONNode | string>) => node('paragraph', content.map((c) => (typeof c === 'string' ? t(c) : c)));
const convert = (root: JSONNode) => bodyToMarkdown(JSON.stringify(root), { chip: () => '[[N]]', isLinked: (id) => id.startsWith('linked') });

/** The other parser reads the same text, marks and structure. */
function expectSame(root: JSONNode): string {
  const markdown = convert(root);
  const read = readMarkdown(markdown);
  const meant = readBody(root);
  if (JSON.stringify(read) !== JSON.stringify(meant)) {
    throw new Error(`${JSON.stringify(root)}\n--- markdown\n${markdown}\n--- meant\n${meant.join('\n')}\n--- read\n${read.join('\n')}`);
  }
  return markdown;
}

describe('random bodies', () => {
  test('read the same in another parser: text, marks, lists, quotes and code', () => {
    for (let seed = 0; seed < 5000; seed++) expectSame(randomBody(seed, 1 + (seed % 6)));
  });
});

describe('a body as Markdown', () => {
  test('ordinary text stays as it was typed', () => {
    for (const text of ['Plain text, with (some) punctuation: 50% off!', 'snake_case and C:\\Users\\me', '2 * 3 = 6, about ~5 min', 'a - b', 'R&D & more', '#todo', '中文，标点。']) {
      expect(expectSame(doc(p(text)))).toBe(text);
    }
  });

  test('text that looks like Markdown is escaped, also for Obsidian', () => {
    expect(expectSame(doc(p('# not a heading'), p('- no list'), p('1. no list'), p('> no quote')))).toBe('\\# not a heading\n\n\\- no list\n\n1\\. no list\n\n\\> no quote');
    expect(expectSame(doc(p('[[no link]] *x* <b>'), p('a', br, '---')))).toBe('\\[\\[no link\\]\\] \\*x\\* \\<b>\n\na  \n\\---');
    expect(expectSame(doc(p('==no highlight== %%no comment%% $no math$'), p('no block id ^abc')))).toBe(
      '\\=\\=no highlight\\=\\= \\%\\%no comment\\%\\% \\$no math\\$\n\nno block id \\^abc',
    );
  });

  test('marks, with tags where Markdown has no way to write them', () => {
    expect(expectSame(doc(p('a ', t('bold ', 'bold'), t('both', 'bold', 'italic'), ' ', t('old', 'strike'), ' ', t('x`y', 'code'))))).toBe('a **bold *both*** ~~old~~ ``x`y``');
    expect(expectSame(doc(p(t('“中文”', 'bold'), '很常见', t('u', 'underline'))))).toBe('<strong>“中文”</strong>很常见<u>u</u>');
    expect(expectSame(doc(p('a', br, 'b', br, br, 'c')))).toBe('a  \nb  \n<br>c');
    const url = (text: string, href: string) => p({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
    expect(convert(doc(url('https://a.b/c_d', 'https://a.b/c_d'), url('site', 'https://a.b/x (1)'), url('bad', 'javascript:alert(1)')))).toBe(
      '<https://a.b/c_d>\n\n[site](https://a.b/x%20%281%29)\n\nbad',
    );
  });

  test('blocks: lists in lists, to-dos, two lists in a row, quotes, code and rules', () => {
    const li = (...content: JSONNode[]) => node('listItem', content);
    const todo = (checked: boolean, text: string) => node('taskItem', text ? [p(text)] : [p()], { checked });
    expect(expectSame(doc(node('bulletList', [li(p('a'), node('orderedList', [li(p('one')), li(p('two'))])), li(p('b'))]), node('bulletList', [li(p('other list'))])))).toBe(
      '- a\n  1. one\n  2. two\n- b\n\n* other list',
    );
    expect(expectSame(doc(node('taskList', [todo(true, 'done'), todo(false, 'open'), todo(false, '')])))).toBe('- [x] done\n- [ ] open\n- [ ] \u00a0');
    expect(expectSame(doc({ type: 'horizontalRule' }, node('blockquote', [p('q'), p('r')]), node('codeBlock', [t('a\n\n```\n')], { language: 'ts' })))).toBe(
      '***\n\n> q\n>\n> r\n\n````ts\na\n\n```\n\n````',
    );
  });

  test('a link right after "!" is not an embed', () => {
    expect(convert(doc(p('wow!', chipNode('r', 't'))))).toBe('wow\\![[N]]');
    expect(expectSame(doc(p('wow!', t('link', 'link'))))).toStartWith('wow\\![link](');
  });

  test('linked blocks carry their id; other blocks none', () => {
    const item = blockNode('listItem', 'linked-i', [blockNode('paragraph', 'x', ['item'])]);
    const blocks = [blockNode('paragraph', 'linked_1', ['text']), blockNode('paragraph', 'other', ['none']), blockNode('heading', 'linked-h', ['H'], { level: 2 })];
    expect(convert(doc(...blocks, blockNode('bulletList', 'l', [item]), blockNode('codeBlock', 'linked-c', ['x'])))).toBe(
      'text ^linked-1\n\nnone\n\n## H ^linked-h\n\n- item ^linked-i\n\n```\nx\n```\n\n^linked-c',
    );
  });

  test('an empty or unreadable body is empty; stray raw text is kept', () => {
    const options = { chip: () => '', isLinked: () => false };
    expect(['', '{"broken', textDoc(''), 'raw *text*'].map((content) => bodyToMarkdown(content, options))).toEqual(['', '', '', 'raw \\*text\\*']);
  });
});

describe('a graph as files', () => {
  const filesOf = async (store: IGraphStore) =>
    Object.fromEntries(exportMarkdown(await store.exportGraph(), await store.listSummaries()).files.map((file) => [file.path, file.text]));

  test('links: by name, by label, to a block, to an odd or a shared name, and to what is gone', async () => {
    const store = await newStore();
    const beta = await addEntity(store, '', { title: 'Beta', createdAt: 1, content: docOf(blockNode('paragraph', 'blk1', ['a block'])) });
    const twin = await addEntity(store, 'the other', { title: 'beta', createdAt: 2 });
    const odd = await addEntity(store, '', { title: 'C# notes: a/b [x]', createdAt: 3 });
    const gone = await addEntity(store, 'x', { title: 'Gone *', createdAt: 4 });
    const host = await addEntity(store, '', { title: 'Host', createdAt: 5 });
    const untitled = await addEntity(store, '', { createdAt: 6 });
    await typeLink(store, untitled, beta);
    const chip = async (target: string, block?: string, alias?: string) => chipNode((await store.createBinaryLink(host, target, { targetBlockId: block })).id, target, block, alias);
    const line = [await chip(beta), await chip(beta, undefined, 'a [label]'), await chip(beta, 'blk1'), await chip(beta, 'lost'), await chip(twin), await chip(odd), await chip(gone), await chip(untitled)];
    await store.saveContent(host, textDoc(...line.map((c) => [c]), [chipNode('no-link', 'no-note')]));
    await store.deleteEntity(gone);
    expect(await filesOf(store)).toEqual({
      'Beta.md': 'a block ^blk1\n',
      'beta 2.md': '---\ntitle: "beta"\n---\n\nthe other\n',
      'C notes a b x.md': '---\ntitle: "C# notes: a/b [x]"\n---\n',
      'see Beta.md': 'see [[Beta]]\n',
      'Host.md': [
        '[[Beta]]', '[[Beta|a (label)]]', '[[Beta#^blk1|Beta › a block]]', '[[Beta|Beta › missing block]]', '[[beta 2|beta]]', '[[C notes a b x|C# notes: a/b (x)]]', 'Gone \\*', '[[see Beta]]', 'Missing note\n',
      ].join('\n\n'),
    });
  });

  test('a relation that says more than a link is a file with its members; a bare link is not', async () => {
    const store = await newStore();
    const [a, b, gone] = await Promise.all(['A', 'B', 'Gone'].map((title) => addEntity(store, 'x', { title })));
    await typeLink(store, a, b);
    const upgraded = await typeLink(store, b, a);
    await store.saveContent(upgraded.id, textDoc('why'));
    const roles = [a, b, gone].map((targetId, i) => ({ targetId, roleName: ['- who', 'what', 'where'][i] }));
    const hub = await store.createRelation({ title: 'Meeting', content: textDoc('notes'), roles });
    await store.createRelation({ title: 'About', roles: [{ targetId: hub.id, roleName: 'subject' }] });
    await store.deleteEntity(gone);
    const files = await filesOf(store);
    expect(Object.keys(files).sort()).toEqual(['A.md', 'B.md', 'Relations/About.md', 'Relations/B → A.md', 'Relations/Meeting.md']);
    expect(files['Relations/B → A.md']).toBe('---\naxiomforge: relation\n---\n\nwhy\n\n## Members\n\n- source: [[B]]\n- target: [[A]]\n');
    expect(files['Relations/Meeting.md']).toBe('---\naxiomforge: relation\n---\n\nnotes\n\n## Members\n\n- \\- who: [[A]]\n- what: [[B]]\n- where: Gone (deleted)\n');
    expect(files['Relations/About.md']).toEndWith('- subject: [[Meeting]]\n');
  });

  test('a bare link that a relation points at gets a file, so the link to it works', async () => {
    const store = await newStore();
    const [a, b] = [await addEntity(store, '', { title: 'A' }), await addEntity(store, '', { title: 'B' })];
    const link = await typeLink(store, a, b);
    await store.createRelation({ title: 'On a link', roles: [{ targetId: link.id, roleName: 'subject' }] });
    const files = await filesOf(store);
    expect(files['Relations/On a link.md']).toContain('- subject: [[A → B]]');
    expect(files['Relations/A → B.md']).toContain('- target: [[B]]');
  });
});

describe('file names', () => {
  test('work on Windows, macOS and Linux, and are unique whatever the case', () => {
    const name = fileNamer();
    const given = ['a/b:c', '???', '', ' .hidden. ', 'CON', 'con.txt', 'Same', 'same', 'SAME', 'Same 2', 'é', 'e\u0301', 'line\nbreak', 'half \ud83d emoji'];
    expect(given.map(name)).toEqual(['a b c', 'Untitled', 'Untitled 2', 'hidden', '_CON', '_con.txt', 'Same', 'same 2', 'SAME 3', 'Same 2 2', 'é', 'e\u0301 2', 'line break', 'half emoji']);
    for (const long of ['x'.repeat(5000), '中'.repeat(300), '😀'.repeat(300)]) {
      const cut = name(long);
      expect(cut.length).toBeLessThanOrEqual(100);
      expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(200);
      expect(cut).not.toMatch(/\p{Cs}/u);
      expect(name(long)).toBe(`${cut} 2`);
    }
  });

  test('10,000 notes with one name take no time', () => {
    const name = fileNamer();
    const started = performance.now();
    for (let i = 0; i < 10_000; i++) name('Untitled Note');
    expect(name('untitled note')).toBe('untitled note 10001');
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

test('the OS unpacks the .zip: names, text and dates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axiomforge-zip-'));
  try {
    const modifiedAt = new Date(2026, 11, 9, 13, 14, 16).getTime();
    const text = 'text 中文 😀\n';
    const paths = ['A → B 中文 😀.md', 'empty.md', 'old.md'];
    const bytes = zip([{ path: paths[0], text, modifiedAt }, { path: paths[1], text: '', modifiedAt }, { path: paths[2], text, modifiedAt: 0 }, { path: 'Relations/R.md', text, modifiedAt }]);
    const file = join(dir, 'x.zip');
    writeFileSync(file, bytes);
    const out = join(dir, 'out');
    // .NET itself, not Expand-Archive: started from PowerShell 7 (as on CI), Windows PowerShell loads the
    // newer one's module for it, and fails.
    const command =
      process.platform === 'win32'
        ? ['powershell', '-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; [void][Reflection.Assembly]::LoadWithPartialName('System.IO.Compression.FileSystem'); [IO.Compression.ZipFile]::ExtractToDirectory('${file}', '${out}')`]
        : ['unzip', '-q', file, '-d', out];
    const { exitCode, stderr } = Bun.spawnSync(command);
    expect(`${exitCode} ${stderr.toString()}`).toBe('0 ');
    expect(readdirSync(out).sort()).toEqual([...paths, 'Relations'].sort());
    expect([paths[0], 'empty.md', 'Relations/R.md'].map((path) => readFileSync(join(out, path), 'utf8'))).toEqual([text, '', text]);
    // A .zip holds local time, and `bun test` runs in UTC: the same clock time, some time zone away.
    expect(Math.abs(statSync(join(out, paths[0])).mtimeMs - modifiedAt) % (15 * 60_000)).toBe(0);
    expect(Math.abs(statSync(join(out, 'old.md')).mtimeMs - Date.UTC(1980, 0, 1))).toBeLessThanOrEqual(86_400_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
