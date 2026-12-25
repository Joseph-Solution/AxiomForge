// Pure helpers over serialized Tiptap (ProseMirror) JSON. No editor dependency, so the
// store and tests can use them headless. See docs/architecture/data-model.md and linking.md.

import type { Entity, EntityKind } from './types';

/** Node type name of the inline `[[ ]]` chip. The editor extension (T0.3) must use this name. */
export const RELATION_LINK_NODE = 'relationLink';

export interface ChipRef {
  relationId: string;
  targetId: string;
  /** Set when the link points at one block of the target (by its `blockId`); null = the whole note. */
  targetBlockId: string | null;
}

export interface JSONNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: JSONNode[];
  [key: string]: unknown;
}

export function parseContent(content: string): JSONNode | null {
  if (!content || !content.trim()) return null;
  try {
    const value: unknown = JSON.parse(content);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as JSONNode) : null;
  } catch {
    return null;
  }
}

const BLOCKS = ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'horizontalRule'];
const INLINES = ['text', 'hardBreak', RELATION_LINK_NODE];
/**
 * What each node of a body may hold: the editor's schema, for code that runs without an editor. A test
 * (tests/body-schema.test.ts) holds the two together.
 */
export const BODY_NODES: Readonly<Record<string, readonly string[]>> = {
  doc: BLOCKS,
  paragraph: INLINES,
  heading: INLINES,
  bulletList: ['listItem'],
  orderedList: ['listItem'],
  taskList: ['taskItem'],
  listItem: BLOCKS,
  taskItem: BLOCKS,
  blockquote: BLOCKS,
  codeBlock: ['text'],
  horizontalRule: [],
  text: [],
  hardBreak: [],
  [RELATION_LINK_NODE]: [],
};
export const BODY_MARKS: readonly string[] = ['bold', 'italic', 'strike', 'underline', 'code', 'link'];

/**
 * An attribute's value: `text` must be given; the others may also be left out. `text?` may be null;
 * `number?` too, which is what a number the editor read as NaN is saved as (a pasted list's `start=""`).
 * `from HTML` is what Tiptap reads an attribute as when it has no reader of its own: text, a number or
 * yes/no where the text looks like one, or null (I-22).
 */
type AttrValue = 'text' | 'text?' | 'number?' | 'from HTML' | 'heading level' | 'yes or no';
const BLOCK_ID: Readonly<Record<string, AttrValue>> = { blockId: 'text?' };
/**
 * The attributes of each node and mark, and what they may hold: every value the editor itself writes,
 * however it came (typed, pasted, a command; I-22), and nothing it can't draw (a web link's address
 * that is a number stopped the app, I-19). Others are dropped when it opens a body.
 */
export const BODY_ATTRS: Readonly<Record<string, Readonly<Record<string, AttrValue>>>> = {
  doc: {},
  text: {},
  hardBreak: {},
  paragraph: BLOCK_ID,
  blockquote: BLOCK_ID,
  bulletList: BLOCK_ID,
  taskList: BLOCK_ID,
  listItem: BLOCK_ID,
  horizontalRule: BLOCK_ID,
  heading: { ...BLOCK_ID, level: 'heading level' },
  codeBlock: { ...BLOCK_ID, language: 'text?' },
  orderedList: { ...BLOCK_ID, start: 'number?', type: 'text?' },
  taskItem: { ...BLOCK_ID, checked: 'yes or no' },
  [RELATION_LINK_NODE]: { relationId: 'text', targetId: 'text', targetBlockId: 'text?', alias: 'text?' },
  link: { href: 'text?', target: 'from HTML', rel: 'from HTML', class: 'from HTML', title: 'from HTML' },
  bold: {},
  italic: {},
  strike: {},
  underline: {},
  code: {},
};
/** The editor's heading levels. */
export const HEADING_LEVELS: readonly number[] = [1, 2, 3, 4, 5, 6];

const ATTR_CHECKS: Record<AttrValue, (value: unknown) => boolean> = {
  text: (value) => typeof value === 'string',
  'text?': (value) => value === undefined || value === null || typeof value === 'string',
  'number?': (value) => value === undefined || value === null || typeof value === 'number',
  'from HTML': (value) => value === undefined || value === null || ['string', 'number', 'boolean'].includes(typeof value),
  'heading level': (value) => value === undefined || HEADING_LEVELS.includes(value as number),
  'yes or no': (value) => value === undefined || typeof value === 'boolean',
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether `content` is a body the editor can open: no text at all (a new note), or a document made of the
 * nodes it knows, each where it may be. The editor shows anything else as an empty note, and its links
 * would read as removed, so what comes from outside the editor is checked with this first.
 */
export function isBody(content: string): boolean {
  if (content === '') return true;
  const root = parseContent(content);
  // An empty document says so; one without its content has lost it.
  if (root?.type !== 'doc' || !Array.isArray(root.content)) return false;
  const open: JSONNode[] = [root];
  for (let node = open.pop(); node; node = open.pop()) {
    if (!hasAttrs(node)) return false;
    if (node.marks != null && !(Array.isArray(node.marks) && node.marks.every((mark) => isObject(mark) && BODY_MARKS.includes(mark.type as string) && hasAttrs(mark)))) return false;
    if (node.type === 'text' && (typeof node.text !== 'string' || !node.text)) return false;
    if (node.content == null) continue;
    if (!Array.isArray(node.content)) return false;
    const allowed = BODY_NODES[node.type!];
    for (const child of node.content as unknown[]) {
      if (!isObject(child) || !allowed.includes(child.type as string)) return false;
      open.push(child);
    }
  }
  return true;
}

/** Whether a node's or a mark's attributes are none, or each what it may hold. Its type is a known one. */
function hasAttrs({ type, attrs }: { type?: unknown; attrs?: unknown }): boolean {
  if (attrs != null && !isObject(attrs)) return false;
  return Object.entries(BODY_ATTRS[type as string]).every(([name, value]) => ATTR_CHECKS[value](attrs?.[name]));
}

/**
 * A `[[ ]]` chip's text in its host's plain text: the target's name, or null for no text (a target
 * that doesn't exist). See docs/architecture/linking.md (Link names).
 */
export type ChipName = (targetId: string) => string | null;

/**
 * Plain text of a body: one line per block-level node, blank lines dropped. Without `chipName`,
 * chips contribute no text (lifecycle counts chips separately). With it, each
 * chip reads as its alias if it has one, else as its target's name (what search and display names use).
 */
export function extractPlainText(content: string, chipName?: ChipName): string {
  const root = parseContent(content);
  if (!root) {
    // Content is locked to Tiptap JSON; tolerate stray raw text rather than losing it from search.
    return content && !content.trim().startsWith('{') ? normalizeLines(content) : '';
  }
  const parts: string[] = [];
  const walk = (node: JSONNode) => {
    if (node.type === 'text') {
      parts.push(typeof node.text === 'string' ? node.text : '');
      return;
    }
    if (node.type === 'hardBreak') {
      parts.push('\n');
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
      // Any node with children (paragraph, heading, list item, ...) ends a line.
      if (node.type !== 'doc') parts.push('\n');
    }
    if (node.type === RELATION_LINK_NODE && chipName) {
      // An aliased chip (`[[Note|label]]`) reads as its label, as it shows; otherwise as its target's name.
      const targetId = node.attrs?.targetId;
      const alias = chipAlias(node);
      const name = alias ?? (typeof targetId === 'string' && targetId ? chipName(targetId) : null);
      if (name) parts.push(name.replace(/\s+/g, ' '));
    }
    // Other inline atoms contribute no text.
  };
  walk(root);
  return normalizeLines(parts.join(''));
}

function normalizeLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

const UNTITLED: Record<EntityKind, string> = {
  note: 'Untitled Note',
  relation: 'Untitled Relation',
  doc: 'Untitled Doc',
};

/**
 * How much of a body's first line names its note, in code points, so the cut never falls inside one.
 * Without a limit, untitled notes that start by linking each other multiply their names (decision
 * #75). The Rust store cuts summaries at the same length (`SUMMARY_LINE_MAX`).
 */
export const NAME_LINE_MAX = 300;

/** The first line of a plain text, at most NAME_LINE_MAX characters. */
export function nameLine(plainText: string): string {
  // At most two UTF-16 units per code point: a huge text is never split up whole.
  const line = plainText.slice(0, NAME_LINE_MAX * 2).split('\n', 1)[0];
  return line.length <= NAME_LINE_MAX ? line : Array.from(line).slice(0, NAME_LINE_MAX).join('');
}

/**
 * Title if non-blank, else first non-empty body line (cut at NAME_LINE_MAX), else "Untitled <Kind>".
 * The body line comes from the store's `plainText` (links read as their targets' names) when the
 * entity carries it.
 */
export function getDisplayName(
  entity: Pick<Entity, 'kind' | 'title' | 'plainText'> & { content?: string },
  plainText?: string,
): string {
  const title = entity.title?.trim();
  if (title) return title;
  const text = plainText ?? entity.plainText ?? extractPlainText(entity.content ?? '');
  return nameLine(text).trim() || UNTITLED[entity.kind];
}

/** Every chip occurrence in depth-first document order (duplicates included). */
export function extractChips(content: string): ChipRef[] {
  const root = parseContent(content);
  if (!root) return [];
  const chips: ChipRef[] = [];
  visitChips(root, (node) => {
    const relationId = node.attrs?.relationId;
    const targetId = node.attrs?.targetId;
    const targetBlockId = node.attrs?.targetBlockId;
    chips.push({
      relationId: typeof relationId === 'string' ? relationId : '',
      targetId: typeof targetId === 'string' ? targetId : '',
      targetBlockId: typeof targetBlockId === 'string' && targetBlockId ? targetBlockId : null,
    });
  });
  return chips;
}

/**
 * Returns content with chip attrs patched by occurrence index (same order as extractChips).
 * Returns the input unchanged when there is nothing to patch.
 */
export function rewriteChips(content: string, patches: Map<number, Partial<ChipRef>>): string {
  if (patches.size === 0) return content;
  const root = parseContent(content);
  if (!root) return content;
  let index = 0;
  visitChips(root, (node) => {
    const patch = patches.get(index++);
    if (patch) node.attrs = { ...node.attrs, ...patch };
  });
  return JSON.stringify(root);
}

/** A chip's alias (`[[Note|label]]`, docs/architecture/linking.md#aliases), or null for none. */
export function chipAlias(node: JSONNode): string | null {
  const alias = node.attrs?.alias;
  return typeof alias === 'string' && alias.trim() ? alias.trim() : null;
}

function visitChips(node: JSONNode, visit: (chip: JSONNode) => void): void {
  if (node.type === RELATION_LINK_NODE) visit(node);
  if (Array.isArray(node.content)) for (const child of node.content) visitChips(child, visit);
}

// ---- Blocks (docs/architecture/linking.md#block-links) ----

/** One block of a body that a link can point at. */
export interface BlockRef {
  blockId: string;
  /** The block's node type: paragraph, heading, codeBlock, listItem, taskItem, … */
  type: string;
  /** Its text on one line, chips read as no text (a block's text never depends on other notes). */
  text: string;
}

/** Item nodes whose first paragraph is shown, and linked, as the item itself. */
const ITEM_TYPES = new Set(['listItem', 'taskItem']);

function blockIdOf(node: JSONNode): string | null {
  const id = node.attrs?.blockId;
  return typeof id === 'string' && id ? id : null;
}

/** A node's text on one line: text and hard breaks, nothing for chips and other atoms. */
function inlineText(node: JSONNode): string {
  const parts: string[] = [];
  const walk = (n: JSONNode) => {
    if (n.type === 'text') parts.push(typeof n.text === 'string' ? n.text : '');
    else if (n.type === 'hardBreak') parts.push(' ');
    else if (Array.isArray(n.content)) {
      for (const child of n.content) walk(child);
      if (n !== node && !isInline(n)) parts.push(' ');
    }
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function isInline(node: JSONNode): boolean {
  return node.type === 'text' || node.type === 'hardBreak' || node.type === RELATION_LINK_NODE;
}

/**
 * The blocks a link can point at, in document order: every text block (paragraph, heading, code
 * block) with text and a blockId. A list or to-do item's first paragraph stands for the item, so the
 * item's id is linked and its nested items stay with it. Blocks without an id (never opened in the
 * editor) are left out.
 */
export function listBlocks(content: string): BlockRef[] {
  const root = parseContent(content);
  if (!root) return [];
  const blocks: BlockRef[] = [];
  const walk = (node: JSONNode, parent: JSONNode | null, index: number) => {
    if (!Array.isArray(node.content) || isInline(node)) return;
    const isTextblock = node.content.every(isInline);
    if (isTextblock && node.type !== 'doc') {
      const stand = parent && ITEM_TYPES.has(parent.type ?? '') && index === 0 ? parent : node;
      const blockId = blockIdOf(stand);
      const text = inlineText(node);
      if (blockId && text) blocks.push({ blockId, type: stand.type ?? '', text });
      return;
    }
    node.content.forEach((child, i) => walk(child, node, i));
  };
  walk(root, null, 0);
  return blocks;
}

/**
 * The block with this id in a body, at any depth, or null. A list or quote reads as all its text; an
 * item, as its first line (as listBlocks shows it). Duplicated ids: the first in document order
 * wins, as in the editor.
 */
export function findBlock(content: string, blockId: string): BlockRef | null {
  const root = parseContent(content);
  if (!root || !blockId) return null;
  let found: BlockRef | null = null;
  const walk = (node: JSONNode) => {
    if (found || isInline(node)) return;
    if (blockIdOf(node) === blockId) {
      const first = ITEM_TYPES.has(node.type ?? '') ? node.content?.[0] : undefined;
      found = { blockId, type: node.type ?? '', text: inlineText(first ?? node) };
      return;
    }
    if (Array.isArray(node.content)) for (const child of node.content) walk(child);
  };
  walk(root);
  return found;
}

/** A block's text cut to `max` characters for a chip or a list row; "…" marks the cut. */
export function blockSnippet(text: string, max = 40): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** How a block link reads: "Note › block text". */
export function blockLinkName(noteName: string, block: Pick<BlockRef, 'text'> | null): string {
  return `${noteName} › ${block ? blockSnippet(block.text) || 'empty block' : 'missing block'}`;
}

// ---- Small builders, used by tests and seed data ----

export function textDoc(...paragraphs: Array<string | JSONNode[]>): string {
  return JSON.stringify({
    type: 'doc',
    content: paragraphs.map((p) => ({
      type: 'paragraph',
      content: typeof p === 'string' ? (p ? [{ type: 'text', text: p }] : []) : p,
    })),
  });
}

export function chipNode(relationId: string, targetId: string, targetBlockId?: string, alias?: string): JSONNode {
  const attrs: Record<string, unknown> = { relationId, targetId };
  if (targetBlockId) attrs.targetBlockId = targetBlockId;
  if (alias) attrs.alias = alias;
  return { type: RELATION_LINK_NODE, attrs };
}

/** A block node with a blockId, for tests and seed data. */
export function blockNode(type: string, blockId: string, content: Array<string | JSONNode> = [], attrs: Record<string, unknown> = {}): JSONNode {
  return {
    type,
    attrs: { ...attrs, blockId },
    content: content.map((c) => (typeof c === 'string' ? { type: 'text', text: c } : c)),
  };
}

export function docOf(...blocks: JSONNode[]): string {
  return JSON.stringify({ type: 'doc', content: blocks });
}

export function textNode(text: string): JSONNode {
  return { type: 'text', text };
}
