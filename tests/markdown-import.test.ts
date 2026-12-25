// Reading Markdown (src/markdown/readMarkdown.ts): what the exporter writes comes back the same, and
// whatever else a file holds, no text is lost.

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { blockNode, chipNode, docOf, extractChips, findBlock, textDoc, textNode, type JSONNode } from '../src/core/tiptap';
import { createEditorExtensions } from '../src/editor/extensions';
import { blocksToBody } from '../src/editor/markdownBlocks';
import { bodyToMarkdown } from '../src/markdown/body';
import { exportMarkdown } from '../src/markdown/exportMarkdown';
import { importMarkdown, sortFolder, type MarkdownFile } from '../src/markdown/importMarkdown';
import { keepAsText, readMarkdown } from '../src/markdown/readMarkdown';
import type { IGraphStore } from '../src/store/interface';
import { addEntity, newStore, typeLink } from './helpers';
import { randomBody, randomPicker } from './randomBodies';
import { readBody } from './markdownReader';

const schema = getSchema(createEditorExtensions());

/** A file's body, with its links left as text. */
function read(markdown: string, linked = true): JSONNode {
  const result = readMarkdown(markdown, { linked });
  result.links.forEach(keepAsText);
  return JSON.parse(blocksToBody(schema, result.blocks) || '{"type":"doc","content":[]}') as JSONNode;
}
const lines = (markdown: string, linked = true) => readBody(read(markdown, linked));

describe('reading back', () => {
  test('5,000 random bodies: every character, its marks and its place', () => {
    for (let seed = 0; seed < 5000; seed++) {
      // A bare URL becomes a link when read, and code has no other marks in the editor.
      const body = JSON.parse(JSON.stringify(randomBody(seed, 1 + (seed % 6))), (key, value: unknown) => {
        if (key === 'text') return (value as string).replaceAll('https://', 'https:/');
        if (key !== 'marks') return value;
        const marks = value as JSONNode[];
        return marks.length > 1 ? marks.filter((mark) => mark.type !== 'code') : marks;
      }) as JSONNode;
      const markdown = bodyToMarkdown(JSON.stringify(body), { chip: () => '', isLinked: () => false });
      const meant = readBody(body);
      const got = lines(markdown);
      if (JSON.stringify(got) !== JSON.stringify(meant)) {
        throw new Error(`seed ${seed}: ${JSON.stringify(body)}\n--- markdown\n${markdown}\n--- meant\n${meant.join('\n')}\n--- read\n${got.join('\n')}`);
      }
    }
  });
});

describe('any Markdown', () => {
  test('3,000 random files: each is a valid body, and no word is lost', () => {
    const SYNTAX = (
      '\n|\n|\n|\n\n|\n\n|\n\n|  \n|    |  |\t|> |- |* |+ |1. |- [ ] |- [x] |# |### |---|***|===|```|~~~|`|``|**|*|_|__|~~|[|]|[[|]]|![[|](|)|](https://u.v/|](x.md|: |[^|]: |<|</|>|' +
      '<b>|</b>|<u>|</u>|<!--|-->|<div>|</div>|<br>|$|$$|\n$$\n|\\|&amp;|==|%%|^| ^|#|"|https://u.v/|!'
    ).split('|').concat('|', '|---|');
    for (let seed = 0; seed < 3000; seed++) {
      const { pick, times, next } = randomPicker(seed);
      let words = 0;
      const markdown = times(30, () => (next() < 0.5 ? `w${words++}z` : pick(SYNTAX)), 5).join('');
      for (const linked of [false, true]) {
        const result = readMarkdown(markdown, { linked });
        const kept = `${JSON.stringify(result)}${[...result.blockIds.keys()].join(' ')}`;
        for (let i = 0; i < words; i++) {
          if (!kept.includes(`w${i}z`)) throw new Error(`seed ${seed}, linked ${linked}: w${i}z is lost from ${JSON.stringify(markdown)}
${kept}`);
        }
        result.links.forEach(keepAsText);
        blocksToBody(schema, result.blocks);
      }
    }
  });
});

describe('a file', () => {
  test('blocks: headings, lists in lists, to-dos among items, numbers, code, quotes and line breaks', () => {
    expect(lines('# T\r\n\r\na\r\nb\r\n\r\n- x\r\n  1. y\r\n- [ ] open\r\n- [X] done\r\n- z\r\n\r\n> q\r\n\r\n~~~js\r\ncode\r\n\r\n  more\r\n~~~\r\n\r\n---')).toEqual([
      'h1|T', '|a', '|b', 'ul/li|x', 'ul/li/ol/li|y', 'ul/todo|open', 'ul/done|done', 'ul/li|z', 'blockquote|q', 'pre|code', 'pre|more', '|---',
    ]);
    expect(read('7. a\n8. b').content![0].attrs).toMatchObject({ start: 7 });
  });

  test('what the editor has no block or mark for stays as it was written', () => {
    for (const text of [
      '| a | b |', '<div class="x">', '==marked== %%comment%% #tag', '[^1]: https:/note', '[info]: started', '$a*b*c$ and $x_1 \\| y_2$', '![alt](img/a.png "t")', '[mail](zotero://select/1)', '[run](javascript:alert(1))',
      '<b>open', 'a<!-- b -->', '> [!note]',
    ]) {
      expect(lines(text, false).join('\n')).toBe(text.startsWith('>') ? 'blockquote|[!note]' : `|${text}`);
    }
    expect(lines('$$\na * b * c\n\n- d\n$$')).toEqual(['|$$', '|a * b * c', '|- d', '|$$']);
    expect(lines('- [info]: started\n- x')).toEqual(['ul/li|[info]: started', 'ul/li|x']);
  });

  // A wikilink is found by a scan that stops at the first bracket or line break, so a long one is
  // read whole and a line of brackets that never close takes linear time (a 2,000-character window did both).
  test('a wikilink of any length on one line, and lines of brackets that never close, are read quickly', () => {
    const long = `L${'y'.repeat(49_999)}`;
    const found = readMarkdown(`see [[${long}|${long}]] and ![[x]]`, { linked: true }).links;
    expect(found.map((link) => [link.target.length, link.label.length])).toEqual([[50_000, 50_000], [1, 0]]);
    // A long run of spaces took 37 s, in the check for a block id that ends a line.
    const spaces = ' '.repeat(200_000);
    for (const line of ['[['.repeat(100_000), `[[${'a'.repeat(200_000)}`, `${'[[a '.repeat(50_000)}]]`, `[[${spaces}]]`, `x${spaces}y`, `${'^a '.repeat(60_000)}x`, `text${spaces}^abc  `]) {
      const started = performance.now();
      readMarkdown(line, { linked: true });
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    const idAfterSpaces = readMarkdown(`text${spaces}^abc  `, { linked: true }).blockIds;
    expect([...idAfterSpaces.keys()]).toEqual(['abc']);
    expect(readMarkdown('x^abc', { linked: true }).blockIds.size).toBe(0);
    expect(readMarkdown('[[ ]] [[a]](https://x.y) [[ok]] [[x\ny]]', { linked: true }).links.map((link) => link.target)).toEqual(['ok']);
  });

  test('bold text with a long run of spaces is written quickly, and read back the same', () => {
    const text = `x${' '.repeat(200_000)}y`;
    const body = docOf(blockNode('paragraph', 'b', [{ type: 'text', text: ` ${text} `, marks: [{ type: 'bold' }] }]));
    const started = performance.now();
    const markdown = bodyToMarkdown(body, { isLinked: () => false, chip: () => '' });
    expect(performance.now() - started).toBeLessThan(1_000); // 37 s as one regex
    expect(markdown.trim()).toBe(`**${text}**`);
    expect(read(markdown).content![0].content).toEqual([{ type: 'text', text, marks: [{ type: 'bold' }] }]);
  });

  test('web links: bare, named, by reference, on code and on an image', () => {
    const hrefs = (markdown: string) => JSON.stringify(read(markdown)).match(/"text":"[^"]*"|"href":"[^"]*"/g)!.join(' ');
    expect(hrefs('https://a.b/c_d_e.')).toBe('"href":"https://a.b/c_d_e" "text":"https://a.b/c_d_e" "text":"."');
    expect(hrefs('[[1]](https://a.b) ![pic](https://a.b/p.png)')).toBe('"href":"https://a.b" "text":"[1]" "text":" " "href":"https://a.b/p.png" "text":"pic"');
    expect(hrefs('[](https://a.b)')).toBe('"href":"https://a.b" "text":"https://a.b"');
    expect(hrefs('[`x`][r]\n\n[r]: https://a.b')).toBe('"href":"https://a.b" "text":"x"');
  });
});

const files = (contents: Record<string, string>): MarkdownFile[] => Object.entries(contents).map(([path, text], i) => ({ path, text, modifiedAt: 1000 + i }));

/** Import into a store, as the app does. */
async function importInto(store: IGraphStore, contents: Record<string, string>, otherFiles: string[] = []) {
  const result = importMarkdown(files(contents), {
    otherFiles,
    existing: await store.listSummaries(),
    folders: await store.listFolders(),
    toBody: (blocks) => blocksToBody(schema, blocks),
  });
  await store.importEntities(result);
  return result;
}

/** Each note's chips as "Target", "Target › block" or "Target|label". */
async function chipsByTitle(store: IGraphStore): Promise<Record<string, string[]>> {
  const entities = await store.listEntities();
  const byId = new Map(entities.map((e) => [e.id, e]));
  const out: Record<string, string[]> = {};
  for (const entity of entities) {
    const aliases = [...entity.content.matchAll(/"type":"relationLink","attrs":(\{[^}]*\})/g)].map((m) => (JSON.parse(m[1]) as { alias: string | null }).alias);
    const chips = extractChips(entity.content).map(({ relationId, targetId, targetBlockId }, i) => {
      expect(byId.get(relationId)?.kind).toBe('relation'); // a real link, never text that looks like one
      const target = byId.get(targetId)!;
      return `${target.title}${targetBlockId ? ` › ${findBlock(target.content, targetBlockId)!.text}` : ''}${aliases[i] ? `|${aliases[i]}` : ''}`;
    });
    if (chips.length) out[entity.title ?? ''] = chips;
  }
  return out;
}

describe('a folder', () => {
  test('wikilinks: any case, by path, by the nearest folder, to a heading, a block, the note itself and a missing note', async () => {
    const store = await newStore();
    const { notes, missing } = await importInto(
      store,
      {
        'Home.md': '[[beta]] [[Beta|label]] [[Beta.md]] ![[Beta]] [[2023/Index]] [[Beta#Part two!]] [[Beta#One#same home]] [[Beta#^b1]] [[Beta#^list]] [[Beta#gone]] [[#Own]]\n\n# Own\n\n| [[Beta\\|in a table]] |',
        'Beta.md': '# One\n\n## Other\n\n## Same [[Home]]\n\n# Part two\n\n- item ^b1\n\n^list',
        '2023/Index.md': '[[Index]] [[New note]] [[folder/New Note]] [up](../Beta.md#One) [x](../No.md) [**b** c](Index%20two.md)',
        '2024/Index.md': '[[Index]]',
        '2023/Index two.md': '[[pic.png]] ![[scan.xyz]] [[v1.2 plan]]',
      },
      ['img/scan.xyz'],
    );
    expect([notes, missing]).toEqual([5, 2]);
    const chips = await chipsByTitle(store);
    expect(chips.Home).toEqual([
      'Beta', 'Beta|label', 'Beta', 'Beta', 'Index', 'Beta › Part two', 'Beta › Same', 'Beta › item', 'Beta › item', 'Beta', 'Home › Own', 'Beta|in a table',
    ]);
    expect(chips['Index two']).toEqual(['v1.2 plan']);
    const indexes = (await store.listEntities()).filter((e) => e.title === 'Index');
    const [of2023, of2024] = ['2023/Index.md', '2024/Index.md'].map((path) => indexes.find((e) => e.props.importedFrom === path)!);
    expect(extractChips(of2023.content).map((c) => c.targetId === of2023.id)).toEqual([true, false, false, false, false]);
    expect(of2023.plainText).toBe('Index New note New note up [x](../No.md) b c');
    expect(extractChips(of2024.content)[0].targetId).toBe(of2024.id);
  });

  test('a link no file answers names a note that is already there', async () => {
    const store = await newStore();
    const mine = await addEntity(store, '', { title: 'Mine' });
    expect((await importInto(store, { 'A.md': '[[mine]] [[B]]', 'B.md': '' })).missing).toBe(0);
    expect((await store.getEntityRelations(mine)).length).toBe(1);
  });

  test('properties: a title names the note, the rest stays as text; a rule at the top is no properties', async () => {
    const store = await newStore();
    await importInto(store, {
      'a.md': '﻿---\ntitle: "Real: name"\n---\nbody [[b]]',
      'b.md': '---\r\ntags:\r\n  - x\r\ntitle: \'It\'\'s\'\r\n---\r\nbody',
      'c.md': '---\nnot properties\n\n---\nbody',
      'd.md': '---\n---\nbody',
    });
    const texts = Object.fromEntries((await store.listEntities({ kind: 'note' })).map((e) => [e.title, e.plainText]));
    expect(texts).toEqual({ 'Real: name': "body It's", "It's": 'tags:\n- x\nbody', c: 'not properties\nbody', d: 'body' });
  });

  test('hidden folders and node_modules are skipped; other files are counted', () => {
    const paths = ['a.md', 'B.MD', 'x/c.markdown', '.obsidian/p.md', 'x/.trash/d.md', 'node_modules/e/README.md', 'img.png', '.hidden.md'];
    expect(sortFolder(paths, (path) => path)).toEqual({ markdown: ['a.md', 'B.MD', 'x/c.markdown'], other: ['img.png'] });
  });

  test('our own export comes back: titles, links, labels, blocks and relations', async () => {
    const store = await newStore();
    const beta = await addEntity(store, '', { title: 'Beta [x]: 1', content: docOf(blockNode('paragraph', 'blk_1', ['a block']), blockNode('codeBlock', 'code', ['x'])) });
    const twin = await addEntity(store, 'twin', { title: 'beta (x): 1' });
    const host = await addEntity(store, '', { title: 'Host' });
    const chip = async (target: string, block?: string, alias?: string) => chipNode((await store.createBinaryLink(host, target, { targetBlockId: block })).id, target, block, alias);
    await store.saveContent(host, textDoc([await chip(beta), textNode('(see) *not* ^marked'), await chip(beta, 'blk_1'), await chip(beta, 'code', 'label'), await chip(twin), await chip(host)]));
    const upgraded = await typeLink(store, twin, host);
    await store.saveContent(upgraded.id, textDoc('why'));
    const hub = await store.createRelation({ title: 'Meeting', content: textDoc('notes'), roles: [{ targetId: beta, targetBlockId: 'blk_1', roleName: 'who: *' }, { targetId: upgraded.id, roleName: 'what' }] });
    await store.createRelation({ title: 'Empty' });
    expect(hub.linkOrigin).toBe('explicit');
    const exported = Object.fromEntries(exportMarkdown(await store.exportGraph(), await store.listSummaries()).files.map((f) => [f.path, f.text]));

    const copy = await newStore();
    expect(await importInto(copy, exported)).toMatchObject({ notes: 3, relations: 3, missing: 0 });
    expect(await chipsByTitle(copy)).toEqual(await chipsByTitle(store));
    const relations = async (s: IGraphStore) =>
      (
        await Promise.all(
          (await s.listEntities({ kind: 'relation' }))
            .filter((r) => r.linkOrigin === 'explicit')
            .map(async (r) => [r.title ?? '', r.plainText, ...(await s.getRelationRoles(r.id)).map((role) => `${role.roleName}=${role.target!.title}${role.targetBlockId ? '#' : ''}`)].join('; ')),
        )
      ).sort();
    expect(await relations(copy)).toEqual(await relations(store));
    const names = async (s: IGraphStore) => (await s.listEntities({ kind: 'note' })).map((e) => `${e.title}: ${e.plainText}`).sort();
    expect(await names(copy)).toEqual(await names(store));
  });

  test('a relation file someone changed into something else is a note with all its text', async () => {
    const store = await newStore();
    await importInto(store, { 'R.md': '---\naxiomforge: relation\n---\n\n## Members\n\n- who: [[A]] and more' });
    expect((await store.listEntities({ search: 'and more' })).map((e) => [e.kind, e.title, e.plainText])).toEqual([['note', 'R', 'axiomforge: relation\nMembers\nwho: A and more']]);
  });
});

describe('folders through Markdown (T1.16)', () => {
  /** Each entity as "Work/Plans: Name", by its folders' names. */
  async function placed(store: IGraphStore): Promise<string[]> {
    const folders = new Map((await store.listFolders()).map((folder) => [folder.id, folder]));
    const path = (id: string | null | undefined): string => {
      const folder = id ? folders.get(id) : undefined;
      return folder ? `${folder.parentId ? `${path(folder.parentId)}/` : ''}${folder.name}` : '';
    };
    return (await store.listSummaries({ skipBareLinks: true })).map((e) => `${path(e.folderId)}: ${e.name}`).sort();
  }

  test('folders become directories, and come back as folders; names stay unique among siblings, and "Relations" is kept for relations', async () => {
    const store = await newStore();
    const work = await store.createFolder({ name: 'Work' });
    const plans = await store.createFolder({ name: 'Plans: 2027', parentId: work.id });
    const twin = await store.createFolder({ name: 'plans: 2027', parentId: work.id });
    const mine = await store.createFolder({ name: 'Relations' });
    await store.createFolder({ name: 'Empty' });
    const a = await addEntity(store, '', { title: 'A' });
    const b = await addEntity(store, '', { title: 'B' });
    const c = await addEntity(store, '', { title: 'C' });
    const top = await addEntity(store, '', { title: 'Top' });
    const filed = await store.createRelation({ title: 'Filed', roles: [{ targetId: a, roleName: 'x' }] });
    await store.createRelation({ title: 'Loose', roles: [{ targetId: top, roleName: 'x' }] });
    await store.setFolder([{ id: a, folderId: plans.id }, { id: b, folderId: twin.id }, { id: c, folderId: mine.id }, { id: filed.id, folderId: work.id }]);
    await store.saveContent(top, textDoc([chipNode((await store.createBinaryLink(top, a)).id, a), textNode(' '), chipNode((await store.createBinaryLink(top, b)).id, b)]));

    const exported = exportMarkdown(await store.exportGraph(), await store.listSummaries()).files;
    expect(exported.map((f) => f.path).sort()).toEqual([
      'Relations 2/C.md', 'Relations/Loose.md', 'Top.md', 'Work/Filed.md', 'Work/Plans 2027/A.md', 'Work/plans 2027 2/B.md',
    ]);
    const copy = await newStore();
    await importInto(copy, Object.fromEntries(exported.map((f) => [f.path, f.text])));
    expect(await placed(copy)).toEqual([': Loose', ': Top', 'Relations 2: C', 'Work/Plans 2027: A', 'Work/plans 2027 2: B', 'Work: Filed']);
    // Links still find their notes, wherever they are.
    expect(await chipsByTitle(copy)).toEqual({ Top: ['A', 'B'] });
  });

  test('a folder that is there already, whatever the case, is used; one deleted is not; undo takes away only the folders it made', async () => {
    const store = await newStore();
    const work = await store.createFolder({ name: 'Work' });
    const gone = await store.createFolder({ name: 'Old' });
    await store.deleteFolders([gone.id]);
    const result = await importInto(store, { 'work/A.md': 'a', 'WORK/inner/B.md': 'b', 'Old/C.md': 'c', 'D.md': '[[Missing]]', 'Relations/E.md': 'a note' });
    expect(result.folders!.map((f) => f.name).sort()).toEqual(['Old', 'Relations', 'inner']);
    expect(await placed(store)).toEqual([': D', ': Missing', 'Old: C', 'Relations: E', 'Work/inner: B', 'Work: A']);
    expect((await store.listFolders()).find((f) => f.id === work.id)?.name).toBe('Work');
    // A deleted folder given in the options, too, is never used.
    const deleted = { ...gone, deletedAt: 1 };
    const batch = importMarkdown(files({ 'old/F.md': 'f' }), { otherFiles: [], existing: [], folders: [deleted], toBody: (blocks) => blocksToBody(schema, blocks) });
    expect(batch.folders!.map((f) => [f.name, f.id === gone.id])).toEqual([['old', false]]);

    const ids = result.entities.map((e) => e.id);
    const made = result.folders!.map((f) => f.id);
    const moved = await store.deleteEntities(ids, { expect: 'active', folders: made });
    expect((await store.listFolders()).map((f) => f.name)).toEqual(['Work']);
    await store.restoreEntities(ids, { expect: 'deleted', folders: made, moved });
    expect(await placed(store)).toEqual([': D', ': Missing', 'Old: C', 'Relations: E', 'Work/inner: B', 'Work: A']);
  });

  /** Exports a store and imports the files into a new one. */
  async function roundTrip(store: IGraphStore) {
    const exported = exportMarkdown(await store.exportGraph(), await store.listSummaries()).files;
    const copy = await newStore();
    const result = await importInto(copy, Object.fromEntries(exported.map((f) => [f.path, f.text])));
    return { paths: exported.map((f) => f.path), copy, result };
  }

  test('a name ending in .md or .markdown is no file name: links still find their notes, and none is made up', async () => {
    for (const names of [['README', 'README.md', 'notes.MARKDOWN', 'Spec.md.'], ['README.md']]) {
      const store = await newStore();
      const ids = await Promise.all(names.map((title) => addEntity(store, '', { title })));
      const links = await addEntity(store, '', { title: 'Links' });
      const chips = [];
      for (const id of ids) chips.push(chipNode((await store.createBinaryLink(links, id)).id, id), textNode(' '));
      await store.saveContent(links, textDoc(chips));

      const { paths, copy, result } = await roundTrip(store);
      expect(paths.filter((path) => /\.(md|markdown)\.md$/i.test(path))).toEqual([]);
      expect(result.missing).toBe(0);
      expect((await copy.listSummaries({ skipBareLinks: true })).map((e) => e.name).sort()).toEqual([...names, 'Links'].sort());
      expect(await chipsByTitle(copy)).toEqual({ Links: names });
    }
  });

  test('a link written with .md finds a file named so, as Obsidian does, before making a note', async () => {
    const store = await newStore();
    const result = await importInto(store, { 'README.md.md': 'x', 'L.md': '[[README.md]] [[Other.md]]', 'Other.md': 'o' });
    expect(result.missing).toBe(0);
    expect(await chipsByTitle(store)).toEqual({ L: ['README.md', 'Other'] });
  });

  test('no folder name becomes one import skips once it is cleaned: every note comes back', async () => {
    const names = ['node_modules', '.node_modules', 'node_modules.', 'node_modules?', 'Node_modules #', '...node_modules..', ' NODE_MODULES ', 'node_modules:', '_node_modules', '.git', '..', '#', '?'];
    // Each alone: beside another, a name cleaned into the same one would be made unique ("node_modules 2").
    for (const name of names) {
      const store = await newStore();
      const parent = await store.createFolder({ name: 'Parent' });
      const top = await store.createFolder({ name });
      const inner = await store.createFolder({ name, parentId: parent.id });
      const placedNotes = [
        { id: await addEntity(store, '', { title: 'Top child' }), folderId: top.id },
        { id: await addEntity(store, '', { title: 'Inner child' }), folderId: inner.id },
      ];
      await store.setFolder(placedNotes);
      await addEntity(store, '', { title: 'Root' });

      const { paths, copy, result } = await roundTrip(store);
      expect([name, paths.filter((path) => !sortFolder([path], (p) => p).markdown.length)]).toEqual([name, []]);
      expect(result.missing).toBe(0);
      expect(await placed(copy)).toEqual(
        [': Root', `${paths.find((p) => p.endsWith('/Inner child.md'))!.slice(0, -'/Inner child.md'.length)}: Inner child`, `${paths.find((p) => p.endsWith('/Top child.md'))!.split('/')[0]}: Top child`].sort(),
      );
    }
  });

  test('a link of any length comes back a link: a long title is the label of an exported wikilink', async () => {
    for (const length of [1_800, 1_895, 1_896, 2_000, 20_000]) {
      const store = await newStore();
      const title = `T${'x'.repeat(length - 1)}`;
      const target = await addEntity(store, '', { title });
      const from = await addEntity(store, '', { title: 'From' });
      await store.saveContent(from, textDoc([textNode('see '), chipNode((await store.createBinaryLink(from, target)).id, target)]));
      const { copy, result } = await roundTrip(store);
      expect(result.missing).toBe(0);
      expect(await chipsByTitle(copy)).toEqual({ From: [title] });
    }
  });

  test('every exported path can be unpacked and imported: no file where a directory is, no directory import skips', async () => {
    const store = await newStore();
    const spec = await store.createFolder({ name: 'Spec.md' });
    const md = await store.createFolder({ name: 'spec.MD.', parentId: null });
    const modules = await store.createFolder({ name: 'node_modules' });
    const hidden = await store.createFolder({ name: '.git' });
    const inner = await store.createFolder({ name: 'Node_Modules', parentId: spec.id });
    await addEntity(store, '', { title: 'Spec' });
    const notes = [];
    for (const [title, folder] of [['Child', spec], ['Twin', md], ['Package', modules], ['Hidden', hidden], ['Deep', inner]] as const) {
      const id = await addEntity(store, '', { title });
      notes.push({ id, folderId: folder.id });
    }
    await store.setFolder(notes);

    const { paths, copy } = await roundTrip(store);
    const lower = paths.map((path) => path.toLowerCase());
    for (const path of lower) expect(lower.filter((other) => other.startsWith(`${path}/`))).toEqual([]);
    expect(sortFolder(paths, (path) => path).markdown).toHaveLength(paths.length);
    expect((await copy.listSummaries({ skipBareLinks: true })).map((e) => e.name).sort()).toEqual(['Child', 'Deep', 'Hidden', 'Package', 'Spec', 'Twin']);
    // Each note is in a folder of its own still, under the same parent.
    const placedCopy = await placed(copy);
    expect(placedCopy.filter((line) => line.startsWith(': '))).toEqual([': Spec']);
    expect(new Set(placedCopy.map((line) => line.split(': ')[0])).size).toBe(6);
    expect(placedCopy.find((line) => line.endsWith(': Deep'))!.split('/')).toHaveLength(2);
  });
});
