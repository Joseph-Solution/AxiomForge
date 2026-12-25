// AxiomForge domain model. Keep in sync with docs/architecture/data-model.md.

export type EntityKind = 'note' | 'relation' | 'doc';

/**
 * Lifecycle mode of a relation (relations only; missing means 'explicit').
 * 'inline' = a bare `[[ ]]` link that may be auto-deleted with its chip. The store promotes it to
 * 'explicit' the first time it is upgraded (title, notes, props, or a slot beyond source/target)
 * and it never reverts, so clearing the title later cannot make it auto-deletable again.
 */
export type LinkOrigin = 'inline' | 'explicit';

/** Fields that can be changed without touching the body (use saveContent for the body). */
export type EntityPatch = Partial<Pick<Entity, 'title' | 'props' | 'parentId'>>;

export interface Entity {
  id: string; // ULID
  kind: EntityKind;
  title?: string; // Optional for notes (display name falls back to the first line)
  parentId?: string | null; // Parent entity in an outline/document hierarchy (e.g. a note inside a doc)
  content: string; // Serialized Tiptap JSON ('' = empty). Never Markdown.
  props: Record<string, unknown>; // Custom structured properties (relation type lives in props.type)
  linkOrigin?: LinkOrigin | null; // Relations only: 'inline' = bare [[ ]] link, 'explicit' = upgraded or Inspector/API
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null; // Soft-delete timestamp; null/undefined = active
  pinnedAt?: number | null; // When it was pinned to the top of the list; null/undefined = not. Changed only by setPinned
  folderId?: string | null; // The folder it is in (T1.16); null/undefined = none. Changed only by setFolder and folder deletes
  /**
   * Derived by the store, never written: the body as plain text, one line per block, each `[[ ]]`
   * chip read as its target's name. Search and display names use it. Ignored on writes.
   */
  plainText?: string;
}

/** What a list, the `[[` menu or a node picker shows of an active entity: never its body. */
export interface EntitySummary {
  id: string;
  kind: EntityKind;
  /** Its display name (getDisplayName). A name taken from the body's first line is cut at 300 characters. */
  name: string;
  /** It has a title of its own, rather than a name taken from its body. */
  titled: boolean;
  createdAt: number;
  updatedAt: number;
  /** When it was pinned to the top of the list; null = not. */
  pinnedAt: number | null;
  /** The folder it is in; null = none. */
  folderId: string | null;
}

/**
 * A folder of the list (T1.16, docs/architecture/list.md#folders). Not an entity: never in search,
 * links or whiteboards. A deleted one is kept, marked, and nothing points at it any more.
 */
export interface Folder {
  id: string; // ULID
  name: string; // never blank
  parentId: string | null; // the folder it is in; null = the top level
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface RelationRole {
  id: string; // ULID — own primary key so self-references and repeated roles never collide
  relationId: string; // Points to an entity where kind === 'relation'
  targetId: string; // Points to a connected note or another relation entity
  /**
   * null/undefined = the slot targets the whole entity. Set = it targets one block (by its Tiptap
   * `blockId`) inside that entity's body: a `[[Note#block]]` link's target slot (T1.3,
   * docs/architecture/linking.md#block-links). No schema migration was needed.
   */
  targetBlockId?: string | null;
  roleName: string; // 'source' | 'target' for binary links; custom roles for N-ary
  sortOrder: number;
}

export type ViewType = 'whiteboard' | 'outline' | 'table';

export interface View {
  id: string;
  viewType: ViewType;
  title: string;
  queryJson: string; // Defaults to '{}' (same default as SQL)
}

export interface ViewPlacement {
  viewId: string;
  entityId: string;
  x: number;
  y: number;
  width?: number | null;
  height?: number | null;
  styleJson: string; // Defaults to '{}' (same default as SQL)
}

export const ROLE_SOURCE = 'source';
export const ROLE_TARGET = 'target';
export const EMPTY_JSON = '{}';
