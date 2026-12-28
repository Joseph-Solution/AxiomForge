// What the whiteboard draws: cards, hubs, edges, labels and loops, in world coordinates. Each piece
// is drawn again only when it changed, so dragging a card or panning costs the same on any board
// (docs/architecture/canvas.md#large-boards). The rules are in board.ts; what happens on a click or
// a drag, in Whiteboard.tsx.

import { memo, useMemo, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import type { BoardEntity } from '../store/interface';
import { loopGeometry, snippetLines, type BoardEdge, type BoardLoop, type BoardNode, type EdgeGeometry, type Point } from './board';
import { togglesGroup } from './selection';
import type { DrawnBoard } from './visibleBoard';

/** Never change while the board shows, so a piece isn't drawn again for them. */
export interface BoardActions {
  select: (id: string) => void;
  open: (id: string) => void;
  nodeDown: (event: PointerEvent<HTMLDivElement>, node: BoardNode) => void;
  nodeMove: (event: PointerEvent<HTMLDivElement>) => void;
  nodeUp: (event: PointerEvent<HTMLDivElement>, node: BoardNode) => void;
  nodeKey: (event: KeyboardEvent<HTMLDivElement>, node: BoardNode) => void;
  linkFrom: (node: BoardNode, handle: Element) => void;
  remove: (node: BoardNode) => void;
  showHidden: (hub: BoardNode) => void;
  expand: (edge: BoardEdge, at: Point) => void;
}

interface BoardLayerProps {
  drawn: DrawnBoard;
  /** Highlighted: the group, or with none the selected entity and the relation focused in the Inspector. */
  outlined: ReadonlySet<string>;
  /** The group: its cards say that they are pressed. */
  members: ReadonlySet<string>;
  /** Outlined: what the open menu is for, by its data-board-id. */
  menuId: string | null;
  /** Over a painted board (FarLayer.tsx): too small to read, so what is pointed at says its name. */
  far: boolean;
  /** The root's text size in px, which the lines on a card go with. */
  font: number;
  actions: BoardActions;
}

export const BoardLayer = memo(function BoardLayer({ drawn, outlined, members, menuId, far, font, actions }: BoardLayerProps) {
  const highlighted = (id: string) => outlined.has(id);
  return (
    <>
      <svg className="canvas-edges" width="1" height="1" aria-hidden="true">
        <defs>
          <marker id="af-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-head" />
          </marker>
        </defs>
        {drawn.edges.map(({ edge, geometry }) => (
          <EdgeLine key={edge.id} edge={edge} geometry={geometry} active={highlighted(edge.relationId)} />
        ))}
        {drawn.loops.map(({ loop, node }) => (
          <LoopLine key={loop.id} loop={loop} node={node} active={highlighted(loop.relationId)} />
        ))}
      </svg>
      {drawn.labels.map(({ edge, geometry }) => (
        <EdgeLabel key={edge.id} edge={edge} geometry={geometry} active={highlighted(edge.relationId)} asked={edge.id === menuId} far={far} actions={actions} />
      ))}
      {drawn.loops.map(({ loop, node }) => (
        <LoopLabel key={loop.id} loop={loop} node={node} active={highlighted(loop.relationId)} asked={loop.id === menuId} far={far} actions={actions} />
      ))}
      {drawn.nodes.map((node) => (
        <NodeView key={node.id} node={node} active={highlighted(node.id)} pressed={members.has(node.id) || undefined} asked={node.id === menuId} far={far} font={font} actions={actions} />
      ))}
    </>
  );
});

const EdgeLine = memo(function EdgeLine({ edge, geometry, active }: { edge: BoardEdge; geometry: EdgeGeometry; active: boolean }) {
  return (
    <path d={geometry.path} className={`edge edge-${edge.kind}${active ? ' active' : ''}`} markerEnd={edge.directed ? 'url(#af-arrow)' : undefined} />
  );
});

const LoopLine = memo(function LoopLine({ loop, node, active }: { loop: BoardLoop; node: BoardNode; active: boolean }) {
  return <path d={loopGeometry(node, loop.index).path} className={`edge edge-loop${active ? ' active' : ''}`} markerEnd="url(#af-arrow)" />;
});

interface EdgeLabelProps {
  edge: BoardEdge;
  geometry: EdgeGeometry;
  active: boolean;
  asked: boolean;
  far: boolean;
  actions: BoardActions;
}

/** A tooltip, after the name of a piece too small to read. */
const tipOf = (far: boolean, name: string, tip: string) => (far && name ? `${name}\n${tip}` : tip);

const EdgeLabel = memo(function EdgeLabel({ edge, geometry: { mid }, active, asked, far, actions }: EdgeLabelProps) {
  const bare = edge.label === '';
  return (
    <div
      className={`edge-label ${edge.kind}${bare ? ' bare' : ''}${active ? ' active' : ''}${asked ? ' menu-target' : ''}`}
      style={{ left: mid.x, top: mid.y }}
      data-board-id={edge.id}
    >
      <button onClick={() => actions.select(edge.relationId)} title={tipOf(far, edge.label, edge.kind === 'spoke' ? 'Select relation' : 'Select link')}>
        {bare ? <span className="dot" aria-label="Select link" /> : edge.label}
      </button>
      {edge.expandable && (
        <button className="expand" onClick={() => actions.expand(edge, mid)} title="Show as a hub card" aria-label="Show as a hub card">
          ⤢
        </button>
      )}
    </div>
  );
});

const LoopLabel = memo(function LoopLabel({ loop, node, active, asked, far, actions }: { loop: BoardLoop; node: BoardNode; active: boolean; asked: boolean; far: boolean; actions: BoardActions }) {
  const { label } = loopGeometry(node, loop.index);
  return (
    <button
      className={`loop-label${loop.label ? '' : ' bare'}${active ? ' active' : ''}${asked ? ' menu-target' : ''}`}
      style={{ left: label.x, top: label.y }}
      onClick={() => actions.select(loop.relationId)}
      title={tipOf(far, loop.label, 'Select self-link')}
      data-board-id={loop.id}
    >
      {loop.label || '↻'}
    </button>
  );
});

const NodeView = memo(function NodeView({ node, active, pressed, asked, far, font, actions }: { node: BoardNode; active: boolean; pressed?: boolean; asked: boolean; far: boolean; font: number; actions: BoardActions }) {
  return (
    <div
      className={`board-node ${node.shape}${node.placed ? '' : ' auto'}${active ? ' active' : ''}${asked ? ' menu-target' : ''}`}
      style={{ left: node.x, top: node.y, width: node.w, height: node.h }}
      data-board-id={node.id}
      tabIndex={0}
      role="button"
      aria-label={node.label}
      aria-pressed={pressed}
      title={tipOf(
        far,
        node.label,
        node.shape === 'hub'
          ? node.placed
            ? 'Click to select · double-click to open · drag to move'
            : 'Shown for its members · click to select · double-click to open · drag to pin it here'
          : 'Click to select · double-click to open',
      )}
      onPointerDown={(e) => actions.nodeDown(e, node)}
      onPointerMove={actions.nodeMove}
      onPointerUp={(e) => actions.nodeUp(e, node)}
      onDoubleClick={(e) => {
        // Two quick toggles are not an opening, and nor are two presses on the handle.
        if (!togglesGroup(e) && !(e.target as Element).closest('.node-resize, .node-link')) actions.open(node.id);
      }}
      onKeyDown={(e) => actions.nodeKey(e, node)}
    >
      {node.shape === 'card' ? <CardBody node={node} font={font} /> : <span className="hub-label">{node.label}</span>}
      {node.hidden.length > 0 && (
        <button className="hidden-badge" onClick={() => actions.showHidden(node)} title="Place the hidden members on the board">
          +{node.hidden.length} hidden
        </button>
      )}
      {(node.placed || node.hideOnRemove) && (
        <button
          className="node-remove"
          onClick={() => actions.remove(node)}
          aria-label={`${node.hideOnRemove ? 'Hide' : 'Remove'} ${node.label} ${node.hideOnRemove ? 'on' : 'from'} the board`}
          title={
            node.hideOnRemove
              ? 'Hide on this board (keeps the relation; drag it from the list to show it again)'
              : node.shape === 'hub'
                ? 'Remove from board (keeps the relation)'
                : 'Remove from board (keeps the note)'
          }
        >
          ×
        </button>
      )}
      {node.shape === 'card' && <span className="node-resize" aria-hidden="true" />}
      {node.shape === 'card' && (
        // A pointer's press and drag are the board's (useCardDrag.ts); a click with no pointer is a key's.
        <button
          className="node-link"
          onClick={(e) => e.detail === 0 && actions.linkFrom(node, e.currentTarget)}
          aria-label={`Link ${node.label}: drag onto a card or a relation`}
          title="Drag onto a card or a relation to link it"
        />
      )}
    </div>
  );
});

function CardBody({ node, font }: { node: BoardNode; font: number }) {
  const snippet = useMemo(() => cardSnippet(node.entity), [node.entity]);
  const lines = snippetLines(node.h, font);
  return (
    <>
      <span className="card-title">{node.label}</span>
      {snippet && lines > 0 && (
        <span className="card-snippet muted" style={{ '--lines': lines } as CSSProperties}>
          {snippet}
        </span>
      )}
    </>
  );
}

/**
 * Body text under the card's name (without the first line when that line is the name). Links read
 * as their targets' names, from the store's plainText (docs/architecture/linking.md#link-names).
 */
function cardSnippet(entity: BoardEntity): string {
  const lines = entity.plainText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (entity.title?.trim() ? lines : lines.slice(1)).join(' ');
}
