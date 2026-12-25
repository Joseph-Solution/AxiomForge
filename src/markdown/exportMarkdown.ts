// The graph as Markdown files that link each other the way Obsidian does. Pure: the same graph always
// gives the same files. The format is specified in docs/architecture/markdown.md.

import { blockLinkName, chipAlias, extractChips, findBlock, getDisplayName, type BlockRef, type JSONNode } from '../core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type EntitySummary, type Folder, type RelationRole } from '../core/types';
import type { BackupEntity, GraphBackup } from '../store/backup';
import { bodyToMarkdown, markdownBlockId } from './body';
import { textToMarkdown } from './inline';
import type { ZipFile } from './zip';

/** Where relations at the top level go. A folder of the user's with this name is given another at the top level. */
export const RELATIONS_FOLDER = 'Relations';

export interface MarkdownExport {
  files: ZipFile[];
  notes: number;
  relations: number;
}

/**
 * Every active note, and every relation that is more than a `[[ ]]` link in a note, as one file each.
 * `summaries` name the active entities (a name can come from another note, through a link).
 */
export function exportMarkdown(graph: GraphBackup, summaries: readonly EntitySummary[]): MarkdownExport {
  const entities = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const names = new Map(summaries.map(({ id, name }) => [id, name]));
  const slots = new Map<string, RelationRole[]>();
  for (const role of graph.roles) {
    const list = slots.get(role.relationId);
    if (list) list.push(role);
    else slots.set(role.relationId, [role]);
  }
  for (const list of slots.values()) list.sort((a, b) => a.sortOrder - b.sortOrder);
  const isActive = (id: string) => entities.get(id)?.deletedAt === null;

  const active = graph.entities.filter((entity) => isActive(entity.id));
  // A bare link is its chip, and needs no file unless something points at it.
  const activeRoles = graph.roles.filter((role) => isActive(role.relationId));
  const pointedAt = new Set(activeRoles.map((role) => role.targetId));
  const linkedBlocks = new Set(activeRoles.flatMap((role) => role.targetBlockId ?? []));
  for (const { content } of active) {
    if (!content.includes('"relationLink"')) continue;
    for (const { targetId, targetBlockId } of extractChips(content)) {
      pointedAt.add(targetId);
      if (targetBlockId) linkedBlocks.add(targetBlockId);
    }
  }
  const exported = active
    .filter((entity) => entity.kind !== 'relation' || entity.linkOrigin !== 'inline' || pointedAt.has(entity.id))
    .sort((a, b) => Number(a.kind === 'relation') - Number(b.kind === 'relation') || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

  const nameOf = (entity: BackupEntity): string => {
    const roles = slots.get(entity.id);
    if (entity.kind === 'relation' && !entity.title?.trim() && roles?.length === 2) {
      // "A → B", as the Inspector names an untitled link. Its ends by their own names: no loops.
      const end = (roleName: string) => entities.get(roles.find((role) => role.roleName === roleName)?.targetId ?? '');
      const [source, target] = [end(ROLE_SOURCE), end(ROLE_TARGET)];
      if (source && target) return `${plainName(source)} → ${plainName(target)}`;
    }
    return plainName(entity);
  };
  const plainName = (entity: BackupEntity) => (names.get(entity.id) ?? getDisplayName(entity)).replace(/\s+/g, ' ');

  const directoryOf = directories(graph.folders ?? []);
  const fileNames = new Map<string, string>();
  const uniqueName = fileNamer();
  for (const entity of exported) fileNames.set(entity.id, uniqueName(nameOf(entity)));

  const found = new Map<string, BlockRef | null>(); // a note's body is parsed once per linked block, not per link
  const blockOf = (target: BackupEntity, blockId: string): BlockRef | null => {
    const key = `${target.id} ${blockId}`;
    if (!found.has(key)) found.set(key, findBlock(target.content, blockId));
    return found.get(key)!;
  };

  /** A wikilink to the target, or its name as text if it is gone. */
  const link = (targetId: string, blockId: string | null | undefined, alias: string | null, broken: boolean): string => {
    const target = entities.get(targetId);
    const fileName = fileNames.get(targetId);
    const block = target && blockId ? blockOf(target, blockId) : null;
    const label = alias ?? (target ? (blockId ? blockLinkName(nameOf(target), block) : nameOf(target)) : 'Missing note');
    if (!fileName || broken) return textToMarkdown(label);
    return wikilink(block ? `${fileName}#^${markdownBlockId(block.blockId)}` : fileName, label);
  };
  const body = (entity: BackupEntity) =>
    bodyToMarkdown(entity.content, {
      isLinked: (blockId) => linkedBlocks.has(blockId),
      chip: (chip: JSONNode) => {
        const { relationId, targetId, targetBlockId } = chip.attrs ?? {};
        const relation = entities.get(String(relationId));
        return link(String(targetId), targetBlockId as string | null, chipAlias(chip), relation?.deletedAt != null);
      },
    });
  const member = (role: RelationRole) => {
    const gone = isActive(role.targetId) ? '' : ' (deleted)';
    return `- ${textToMarkdown(`${role.roleName}:`)} ${link(role.targetId, role.targetBlockId, null, false)}${gone}`;
  };

  const files = exported.map((entity): ZipFile => {
    const fileName = fileNames.get(entity.id)!;
    const isRelation = entity.kind === 'relation';
    const title = entity.title?.trim();
    const properties = [
      ...(isRelation ? ['axiomforge: relation'] : []),
      ...(title && title !== fileName ? [`title: ${JSON.stringify(title)}`] : []), // JSON is YAML
    ];
    const members = isRelation ? (slots.get(entity.id) ?? []).map(member).join('\n') : '';
    const sections = [
      properties.length ? ['---', ...properties, '---'].join('\n') : '',
      body(entity),
      members && `## Members\n\n${members}`,
    ].filter(Boolean);
    return {
      path: `${directoryOf(entity.folderId) ?? (isRelation ? `${RELATIONS_FOLDER}/` : '')}${fileName}.md`,
      text: sections.length ? `${sections.join('\n\n')}\n` : '',
      modifiedAt: entity.updatedAt,
    };
  });
  const relations = exported.filter((entity) => entity.kind === 'relation').length;
  return { files, notes: exported.length - relations, relations };
}

/**
 * Each live folder as a directory: "Work/Plans/". Names are unique among a folder's siblings (whatever
 * the case), and "Relations" at the top level is kept for relations. Null: not in a folder.
 */
function directories(folders: readonly Folder[]): (folderId: string | null | undefined) => string | null {
  const live = new Map(folders.filter((folder) => folder.deletedAt === null).map((folder) => [folder.id, folder]));
  const namers = new Map<string | null, (name: string) => string>();
  const paths = new Map<string, string>();
  const pathOf = (id: string, seen: Set<string>): string => {
    const known = paths.get(id);
    if (known !== undefined) return known;
    const folder = live.get(id)!;
    // A parent that is gone, or a loop, puts it at the top level, as the store would (repairFolders).
    const parentId = folder.parentId !== null && live.has(folder.parentId) && !seen.has(folder.parentId) ? folder.parentId : null;
    const parent = parentId === null ? '' : pathOf(parentId, seen.add(id));
    let namer = namers.get(parentId);
    if (!namer) {
      namer = fileNamer(notSkipped);
      if (parentId === null) namer(RELATIONS_FOLDER);
      namers.set(parentId, namer);
    }
    const path = `${parent}${namer(folder.name)}/`;
    paths.set(id, path);
    return path;
  };
  // In one order, whatever order the backup gives them: the same graph names its directories the same way.
  for (const folder of [...live.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))) pathOf(folder.id, new Set());
  return (folderId) => (folderId && paths.get(folderId)) || null;
}

/**
 * Import skips a node_modules directory (sortFolder), and the desktop doesn't read it (files.rs). Checked
 * on the name as it is written, cleaned: ".node_modules" and "node_modules?" become it there. A hidden
 * one can't be written: a name never starts with a dot.
 */
const notSkipped = (name: string) => (name.toLowerCase() === 'node_modules' ? `_${name}` : name);

/** Nothing is escaped inside a wikilink, so a label can't hold brackets. */
export const shownInWikilink = (label: string) => label.replace(/\[/g, '(').replace(/\]/g, ')').replace(/\s+/g, ' ').trim();

/** `[[file]]`, or `[[file|label]]` when they differ. */
function wikilink(target: string, label: string): string {
  const shown = shownInWikilink(label);
  return shown && shown !== target ? `[[${target}|${shown}]]` : `[[${target}]]`;
}

/** Not allowed in a Windows file name, or with a meaning in a wikilink (# ^ [ ]); half an emoji, which UTF-8 can't hold. */
const NOT_IN_FILE_NAMES = /[\\/:*?"<>|#^[\]\p{Cc}\p{Cs}]+/gu;
const RESERVED_ON_WINDOWS = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Windows limits a whole path to 260 characters, Linux a name to 255 bytes. */
const MAX_CHARACTERS = 100;
const MAX_BYTES = 200;

/**
 * Names files after entities. Unique in all folders, since a wikilink gives no folder, and whatever the
 * case. `adjust` changes a name once it is cleaned, before it is made unique.
 */
export function fileNamer(adjust: (name: string) => string = (name) => name): (name: string) => string {
  const taken = new Set<string>();
  const next = new Map<string, number>();
  const keyOf = (name: string) => name.normalize('NFC').toUpperCase().toLowerCase();
  return (name) => {
    const base = adjust(toFileName(name));
    const baseKey = keyOf(base);
    let unique = base;
    for (let n = next.get(baseKey) ?? 2; taken.has(keyOf(unique)); n++) {
      unique = `${base} ${n}`;
      next.set(baseKey, n + 1);
    }
    taken.add(keyOf(unique));
    return unique;
  };
}

function toFileName(name: string): string {
  const clean = name.replace(NOT_IN_FILE_NAMES, ' ').replace(/\s+/g, ' ').trim();
  let cut = '';
  let bytes = 0;
  for (const char of clean) {
    bytes += new TextEncoder().encode(char).length;
    if (cut.length + char.length > MAX_CHARACTERS || bytes > MAX_BYTES) break;
    cut += char;
  }
  cut = cut.replace(/^[. ]+|[. ]+$/g, ''); // a leading dot hides a file; Windows drops trailing ones
  // "README.md" would be the file README.md.md, which a link [[README.md]] doesn't name (it names
  // README.md), and a directory "Spec.md" would be where the file Spec.md is: neither ends so.
  cut = cut.replace(/[. ]*\.(md|markdown)$/i, ' $1');
  // Windows reserves "con" with any extension too: "con.txt".
  return RESERVED_ON_WINDOWS.test(cut.split('.')[0].trim()) ? `_${cut}` : cut || 'Untitled';
}
