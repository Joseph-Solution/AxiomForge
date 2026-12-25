// A folder of Markdown files (an Obsidian vault, our own export unpacked) as notes, links and relations.
// Pure: it makes the batch the store writes. The rules are in docs/architecture/markdown.md (Import).

import { newId } from '../core/id';
import { chipNode, type JSONNode } from '../core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type EntitySummary, type Folder } from '../core/types';
import type { ImportBatch, ImportedEntity, ImportedFolder, ImportedRole } from '../store/interface';
import { RELATIONS_FOLDER, fileNamer, shownInWikilink } from './exportMarkdown';
import { keepAsText, readMarkdown, type MarkdownBlocks, type PendingLink } from './readMarkdown';

export interface MarkdownFile {
  /** Inside the picked folder, with / between folders. */
  path: string;
  text: string;
  modifiedAt: number;
}

export interface MarkdownImport extends ImportBatch {
  notes: number;
  relations: number;
  /** Empty notes made for links to notes that exist nowhere. */
  missing: number;
}

export interface ImportOptions {
  /** Paths of the folder's other files: a link to one stays text. */
  otherFiles: readonly string[];
  /** The graph's own entities, newest first: a link no file answers may name one. */
  existing: readonly EntitySummary[];
  /** Blocks as a stored body (blocksToBody). */
  toBody: (blocks: JSONNode[]) => string;
  /** The graph's live folders: a subfolder of the same name in the same place is that folder. */
  folders?: readonly Folder[];
}

const MARKDOWN_FILE = /\.(md|markdown)$/i;

/** Which of a folder's files to import. Hidden folders (.obsidian, .trash, .git) and node_modules are skipped. */
export function sortFolder<T>(files: readonly T[], pathOf: (file: T) => string): { markdown: T[]; other: T[] } {
  const shown = files.filter((file) => !/(^|\/)(\.[^/]*|node_modules)(\/|$)/i.test(pathOf(file)));
  const isMarkdown = (file: T) => MARKDOWN_FILE.test(pathOf(file));
  return { markdown: shown.filter(isMarkdown), other: shown.filter((file) => !isMarkdown(file)) };
}

/** A file being imported: one entity. */
interface Source extends MarkdownBlocks {
  id: string;
  /** Lower case, without the extension: "folder/note". */
  key: string;
  path: string;
  baseName: string;
  title: string;
  ownTitle: boolean;
  modifiedAt: number;
  /** A relation's members; null for a note. */
  members: Array<{ roleName: string; link: PendingLink }> | null;
}

export function importMarkdown(files: readonly MarkdownFile[], { otherFiles, existing, toBody, folders = [] }: ImportOptions): MarkdownImport {
  const sources = files.map(readFile);
  const folderOf = folderMaker(folders);
  const byName = new Map<string, Source[]>();
  for (const source of sources) {
    const name = lastPart(source.key);
    const list = byName.get(name);
    if (list) list.push(source);
    else byName.set(name, [source]);
  }
  const attachments = new Set(otherFiles.map((path) => keyOf(lastPart(path))));
  const named = new Map<string, EntitySummary>();
  for (const entity of existing) {
    if ((entity.kind !== 'relation' || entity.titled) && !named.has(keyOf(entity.name))) named.set(keyOf(entity.name), entity);
  }
  const missing = new Map<string, ImportedEntity>();

  /**
   * As Obsidian finds a file: by path or name, the linking file's own folder first, then the shortest
   * path. `[[README.md]]` is README.md, or else README.md.md.
   */
  const findSource = (target: string, from: Source): Source | null =>
    findKey(keyOf(target).replace(MARKDOWN_FILE, ''), from) ?? (MARKDOWN_FILE.test(target) ? findKey(keyOf(target), from) : null);
  const findKey = (key: string, from: Source): Source | null => {
    const folder = from.key.slice(0, from.key.length - lastPart(from.key).length);
    const beside = joinPath(folder, key);
    const path = joinPath('', key);
    const rank = (source: Source) =>
      source.key === beside ? 0 : source.key === path ? 1 : source.key.startsWith(folder) ? 2 : 3;
    return (
      (byName.get(lastPart(path)) ?? [])
        .filter((source) => source.key === beside || source.key === path || source.key.endsWith(`/${path}`))
        .sort((a, b) => rank(a) - rank(b) || a.key.length - b.key.length)[0] ?? null
    );
  };

  /** What a link points at; null = it stays text. A wikilink to a note that doesn't exist makes it, as typing one does. */
  const resolve = ({ kind, target, part }: PendingLink, from: Source): { id: string; name: string; blockId?: string } | null => {
    const source = target ? findSource(target, from) : from;
    if (source) return { id: source.id, name: source.title, blockId: part ? findPart(source, part) : undefined };
    const name = lastPart(target.replace(MARKDOWN_FILE, '')).trim();
    if (kind === 'path' || !name || attachments.has(keyOf(lastPart(target))) || ATTACHMENT.test(target)) return null;
    const known = named.get(keyOf(target)) ?? named.get(keyOf(name));
    if (known) return { id: known.id, name: known.name };
    let note = missing.get(keyOf(name));
    if (!note) {
      note = { id: newId(), kind: 'note', title: name, content: '', props: {}, createdAt: from.modifiedAt, updatedAt: from.modifiedAt };
      missing.set(keyOf(name), note);
    }
    return { id: note.id, name: note.title! };
  };

  const entities: ImportedEntity[] = [];
  const roles: ImportedRole[] = [];
  for (const source of sources) {
    const members = (source.members ?? []).flatMap(({ roleName, link }) => {
      const target = resolve(link, source);
      return target ? [{ roleName, target }] : [];
    });
    members.forEach(({ roleName, target }, sortOrder) =>
      roles.push({ relationId: source.id, targetId: target.id, targetBlockId: target.blockId ?? null, roleName, sortOrder }),
    );
    const isMember = new Set(source.members?.map(({ link }) => link));
    for (const link of source.links) {
      if (isMember.has(link)) continue;
      const target = resolve(link, source);
      if (!target) {
        keepAsText(link);
        continue;
      }
      // A label that only repeats the chip's own name isn't one.
      const name = shownInWikilink(target.name);
      const label = link.label === name || (target.blockId && link.label.startsWith(`${name} › `)) ? '' : link.label;
      Object.assign(link.node, chipNode(newId(), target.id, target.blockId, label || undefined));
    }
    const untitled = source.members !== null && !source.ownTitle && isNamedByEnds(source.baseName, members);
    entities.push({
      id: source.id,
      kind: source.members ? 'relation' : 'note',
      folderId: folderOf(source),
      ...(untitled ? {} : { title: source.title }),
      content: toBody(source.blocks),
      props: source.members ? {} : { importedFrom: source.path },
      createdAt: source.modifiedAt,
      updatedAt: source.modifiedAt,
    });
  }
  const relations = sources.filter((source) => source.members).length;
  return {
    entities: [...entities, ...missing.values()],
    roles,
    folders: folderOf.made,
    notes: sources.length - relations,
    relations,
    missing: missing.size,
  };
}

/**
 * The folder a file goes in: its subfolders, as folders of the graph (docs/architecture/markdown.md#import).
 * One that is already there, by name (whatever the case) and place, is used; the others are made, parents
 * first. Relations in the top-level "Relations" folder of an export go to the top level.
 */
function folderMaker(existing: readonly Folder[]): ((source: Source) => string | null) & { made: ImportedFolder[] } {
  const known = new Map<string, string>(); // "parent id/name" (lower case): folder id
  for (const folder of existing) {
    if (folder.deletedAt !== null) continue;
    const key = `${folder.parentId ?? ''}/${keyOf(folder.name)}`;
    if (!known.has(key)) known.set(key, folder.id);
  }
  const made: ImportedFolder[] = [];
  const folderOf = (source: Source): string | null => {
    const parts = source.path.normalize('NFC').split('/').slice(0, -1).map((part) => part.trim()).filter(Boolean);
    if (source.members && parts.length === 1 && keyOf(parts[0]) === keyOf(RELATIONS_FOLDER)) return null;
    let parentId: string | null = null;
    for (const name of parts) {
      const key = `${parentId ?? ''}/${keyOf(name)}`;
      let id = known.get(key);
      if (!id) {
        id = newId();
        known.set(key, id);
        made.push({ id, name, parentId });
      }
      parentId = id;
    }
    return parentId;
  };
  return Object.assign(folderOf, { made });
}

// ---------------------------------------------------------------- one file

function readFile({ path, text, modifiedAt }: MarkdownFile): Source {
  const { properties, body } = splitProperties(text);
  const read = readMarkdown(body, { linked: true });
  const withoutExtension = path.normalize('NFC').replace(MARKDOWN_FILE, '');
  const baseName = lastPart(withoutExtension);
  const ownTitle = titleOf(properties);
  // Properties have no place in the app yet: they stay in the note, as text that search finds.
  const isRelation = properties.includes('axiomforge: relation');
  const members = isRelation ? takeMembers(read) : null;
  const left = properties.filter((line) => !(members && line === 'axiomforge: relation') && !(ownTitle && line.startsWith('title:')));
  if (left.some((line) => line.trim())) {
    read.blocks.unshift({ type: 'codeBlock', attrs: { language: 'yaml' }, content: [{ type: 'text', text: left.join('\n') }] });
  }
  giveBlockIds(read.blocks);
  return { ...read, id: newId(), key: keyOf(withoutExtension), path, baseName, title: ownTitle ?? baseName, ownTitle: !!ownTitle, modifiedAt, members };
}

/** The lines between a file's first `---` and the next, if they are properties (YAML), and the text after them. */
function splitProperties(text: string): { properties: string[]; body: string } {
  const source = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const match = /^---[ \t]*\n(?:([^]*?)\n)??(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
  const properties = match?.[1]?.split('\n') ?? [];
  const first = properties.find((line) => line.trim() && !line.startsWith('#'));
  if (!match || (first && !/^[^\s:][^:]*:(\s|$)/.test(first))) return { properties: [], body: source };
  return { properties, body: source.slice(match[0].length) };
}

/** A title written on one line. */
function titleOf(properties: readonly string[]): string | null {
  const value = properties.find((line) => line.startsWith('title:'))?.slice('title:'.length).trim() ?? '';
  if (value.startsWith('"')) {
    try {
      return String(JSON.parse(value)).trim() || null;
    } catch {
      return null;
    }
  }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'").trim() || null;
  return /^[[\]{}|>&*!%@`'#]/.test(value) ? null : value || null;
}

/**
 * Takes the `## Members` list an exported relation ends with out of its blocks. Null if something else
 * is there: the file is then a note, with all its text. A deleted member has no link, and is left out.
 */
function takeMembers({ blocks, links }: MarkdownBlocks): Source['members'] {
  const [heading, list] = blocks.slice(-2);
  const isMembers = heading?.type === 'heading' && heading.attrs?.level === 2 && heading.content?.[0]?.text === 'Members' && list?.type === 'bulletList';
  if (!isMembers) return blocks.some((block) => block.content?.[0]?.text === 'Members') ? null : [];
  const members: NonNullable<Source['members']> = [];
  for (const item of list.content!) {
    const line = item.content!.length === 1 ? (item.content![0].content ?? []) : [];
    const last = line.at(-1);
    const link = links.find(({ node }) => node === last);
    const role = line.slice(0, link ? -1 : undefined).map((node) => node.text ?? '').join('');
    if (link && role.endsWith(': ')) members.push({ roleName: role.slice(0, -2).trim() || 'member', link });
    else if (link || !role.endsWith(' (deleted)')) return null;
  }
  blocks.splice(-2);
  return members;
}

/** Whether an untitled relation's file was named after its two ends: "A → B", or "A → B 2". */
function isNamedByEnds(baseName: string, members: Array<{ roleName: string; target: { name: string } }>): boolean {
  const end = (roleName: string) => members.find((member) => member.roleName === roleName)?.target.name;
  const [source, target] = [end(ROLE_SOURCE), end(ROLE_TARGET)];
  if (members.length !== 2 || source === undefined || target === undefined) return false;
  const name = fileNamer()(`${source} → ${target}`);
  return baseName === name || (baseName.startsWith(`${name} `) && /^\d+$/.test(baseName.slice(name.length + 1)));
}

/** Every block gets its id now: links need them, and opening a note without them would save it. */
function giveBlockIds(blocks: readonly JSONNode[]): void {
  for (const block of blocks) {
    block.attrs = { ...block.attrs, blockId: newId() };
    if (!['paragraph', 'heading', 'codeBlock'].includes(block.type!)) giveBlockIds(block.content ?? []);
  }
}

// ---------------------------------------------------------------- names

/** Files other Markdown apps link to that are not notes. */
const ATTACHMENT = /\.(png|jpe?g|gif|svg|webp|bmp|avif|heic|pdf|mp3|wav|m4a|ogg|flac|3gp|mp4|webm|ogv|mov|mkv|canvas|base|excalidraw|docx?|xlsx?|pptx?|csv|zip)$/i;

const keyOf = (name: string) => name.normalize('NFC').toLowerCase();
const lastPart = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function joinPath(folder: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${path.startsWith('/') ? '' : folder}${path}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part.trim());
  }
  return parts.join('/');
}

/** The block a link's `#…` names: `^id`, or a heading (`Chapter#Section`: the section in that chapter). */
function findPart({ blockIds, headings }: Source, part: string): string | undefined {
  let node: JSONNode | undefined;
  if (part.startsWith('^')) {
    node = blockIds.get(part.slice(1));
  } else {
    // Obsidian leaves out what a link can't hold (# ^ [ ] |): only letters and digits count.
    const plain = (text: string) => keyOf(text).replace(/[^\p{L}\p{N}\p{S}]+/gu, ' ').trim();
    let at = -1;
    for (const name of part.split('#').filter((name) => plain(name))) {
      at = headings.findIndex((heading, i) => i > at && plain(heading.text) === plain(name));
      if (at === -1) return undefined;
    }
    node = headings[at]?.node;
  }
  return node?.attrs?.blockId as string | undefined;
}
