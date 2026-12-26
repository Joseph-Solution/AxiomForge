// Right pane (T0.4). Shows the inspected entity: the selected one, or a relation focused by
// clicking a [[ ]] chip or a backlink. Relations get members + "+ Add node"; a focused relation
// also gets its title and notes editor here. Every entity lists its backlinks.

import { lazy, useCallback, useState, type LazyExoticComponent } from 'react';
import { LazyBoundary } from '../app/LazyBoundary';
import type { Entity } from '../core/types';
import { getDisplayName } from '../core/tiptap';
import type { OpenLinkDetail } from '../editor/relationLinkExt';
import { graphStore, type EntityRelationsResult, type RoleWithTarget } from '../store';
import { useGraphQuery } from '../ui/useGraphQuery';
import { ConnectionsList } from './ConnectionsList';
import { relationModeLabel } from './connections';
import type { RecordUndo } from '../ui/undoHistory';
import { RelationMembers } from './RelationMembers';

const loadEntityEditor = () => import('../workspace/EntityEditor').then((m) => ({ default: m.EntityEditor }));

interface InspectorData {
  entity: Entity | null;
  roles: RoleWithTarget[];
  connections: EntityRelationsResult[];
}

async function loadInspected(id: string): Promise<InspectorData> {
  const entity = await graphStore.getEntity(id);
  if (!entity) return { entity: null, roles: [], connections: [] };
  const [roles, connections] = await Promise.all([
    entity.kind === 'relation' ? graphStore.getRelationRoles(id) : Promise.resolve([]),
    graphStore.getEntityRelations(id),
  ]);
  return { entity, roles, connections };
}

interface InspectorPanelProps {
  /** The entity selected in the list (open in the center pane when `editorOpen`). */
  selected: Entity | null;
  /** false while the center pane shows the whiteboard: a selected relation is then edited here. */
  editorOpen: boolean;
  /** A relation focused from a chip or backlink; null = inspect `selected`. */
  focusId: string | null;
  /** The selected entity as a switch just read it: the editor mounted for it starts from this. */
  handoff: Entity | null;
  /** The editor here has read its entity, so the handoff is spent. */
  onHandoffRead: () => void;
  /** The user edited the title or the body of this relation here. */
  onEdit: (relationId: string) => void;
  onInspect: (relationId: string | null) => void;
  /** Open a node; with a block, show that block (a block link). */
  onOpen: (id: string, blockId?: string | null) => void;
  /** "Open in editor ↗": select it and switch the center pane to the editor. */
  onOpenInEditor: (id: string) => void;
  onOpenLink: (link: OpenLinkDetail) => void;
  onError: (error: unknown) => void;
  onUndoable: RecordUndo;
}

export function InspectorPanel(props: InspectorPanelProps) {
  const { selected, editorOpen, focusId, onInspect, onOpen, onError } = props;
  const focused = focusId != null && focusId !== selected?.id;
  const inspectedId = focused ? focusId : (selected?.id ?? null);
  const data = useGraphQuery(inspectedId, loadInspected, onError);
  const entity = data?.entity ?? null;
  // Kept here, where it stays mounted: a new wrapper shows “Loading…” for 300 ms, though the code
  // is there, and the editor then pushes the members down.
  const [EntityEditor, setEntityEditor] = useState(() => lazy(loadEntityEditor));
  const retryEntityEditor = useCallback(() => setEntityEditor(() => lazy(loadEntityEditor)), []);

  return (
    <aside className="pane inspector-pane" aria-label="Inspector">
      <h2 className="pane-title">Inspector</h2>
      {focused && selected && (
        <button className="link-button back-button" onClick={() => onInspect(null)}>
          ← Back to “{getDisplayName(selected)}”
        </button>
      )}
      {!inspectedId ? (
        <p className="muted">Select a note to see its links.</p>
      ) : !data ? (
        <p className="muted small">Loading…</p>
      ) : !entity ? (
        <p className="muted">This link hasn’t been saved yet, or no longer exists.</p>
      ) : (
        <>
          {entity.kind === 'relation' && (
            <RelationView
              {...props}
              relation={entity}
              roles={data.roles}
              editable={focused || !editorOpen}
              EntityEditor={EntityEditor}
              retryEntityEditor={retryEntityEditor}
            />
          )}
          {entity.kind !== 'relation' && (
            <h3 className="inspected-name">
              {editorOpen && !focused ? (
                getDisplayName(entity)
              ) : (
                <button className="link-button" onClick={() => props.onOpenInEditor(entity.id)} title="Open in editor">
                  {getDisplayName(entity)} ↗
                </button>
              )}
            </h3>
          )}
          <ConnectionsList entity={entity} results={data.connections} onInspect={onInspect} onOpen={onOpen} />
          <Details entity={entity} />
        </>
      )}
    </aside>
  );
}

interface RelationViewProps extends InspectorPanelProps {
  relation: Entity;
  roles: RoleWithTarget[];
  /** Title + notes are edited here when the relation isn't already open in the center pane. */
  editable: boolean;
  EntityEditor: LazyExoticComponent<Awaited<ReturnType<typeof loadEntityEditor>>['default']>;
  retryEntityEditor: () => void;
}

function RelationView(props: RelationViewProps) {
  const { relation, roles, editable, onOpen, onOpenInEditor, onOpenLink, onError, onUndoable, EntityEditor, retryEntityEditor } = props;
  const { handoff, onHandoffRead, onEdit } = props;
  const edited = useCallback(() => onEdit(relation.id), [onEdit, relation.id]);
  const deleted = relation.deletedAt != null;
  return (
    <div className="relation-view">
      <div className="editor-meta">
        <span className="kind kind-relation">{relationModeLabel(relation)}</span>
        <span className="muted small">
          {roles.length} {roles.length === 1 ? 'member' : 'members'}
        </span>
        {deleted && <span className="badge-deleted">removed</span>}
      </div>
      {deleted ? (
        <p className="muted small">This link was removed. Undo in the note (Ctrl+Z), or restore it or its note from the Trash, to bring it back.</p>
      ) : (
        <>
          {editable && (
            <div className="inspector-editor">
              <LazyBoundary key={relation.id} compact fallback={<p className="muted small">Loading…</p>} onError={onError} onRetry={retryEntityEditor}>
                <EntityEditor
                  key={relation.id}
                  entity={handoff?.id === relation.id ? handoff : relation}
                  compact
                  onError={onError}
                  onOpenLink={onOpenLink}
                  onRead={onHandoffRead}
                  onEdit={edited}
                />
              </LazyBoundary>
              <button className="link-button small" onClick={() => onOpenInEditor(relation.id)}>
                Open in editor ↗
              </button>
            </div>
          )}
          <RelationMembers relation={relation} roles={roles} onOpen={onOpen} onError={onError} onUndoable={onUndoable} />
        </>
      )}
    </div>
  );
}

function Details({ entity }: { entity: Entity }) {
  return (
    <details className="inspector-details">
      <summary className="muted small">Details</summary>
      <dl className="details">
        <dt>Kind</dt>
        <dd>{entity.kind}</dd>
        <dt>Created</dt>
        <dd>{new Date(entity.createdAt).toLocaleString()}</dd>
        <dt>Updated</dt>
        <dd>{new Date(entity.updatedAt).toLocaleString()}</dd>
        <dt>ID</dt>
        <dd>
          <code>{entity.id}</code>
        </dd>
      </dl>
    </details>
  );
}
