// Inline `[[ ]]` chip. The label is resolved live from the target note through IGraphStore and
// refreshes whenever the store reports a change to the target or the relation. A block link reads
// "Note › block text"; one that points at a block of the note being edited reads that block from
// the live document, whose newest blocks may not be saved yet.

import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { findBlock, type BlockRef } from '../core/tiptap';
import type { IGraphStore } from '../store/interface';
import { useLatest } from '../ui/useLatest';
import { findBlockPos } from './blockReveal';
import { setChipLabel } from './findExt';
import { describeChip, type ChipState } from './linkModel';
import { OPEN_LINK_EVENT, type OpenLinkDetail, type RelationLinkOptions } from './relationLinkExt';
import { OPEN_KEY } from './url';

interface ChipTarget {
  relationId: string;
  targetId: string;
  targetBlockId: string | null;
  /** The label typed after `|` (`[[Note|label]]`), shown instead of the name. */
  alias: string | null;
  /** The block from the live document, when the link points into the note being edited. */
  liveBlock: () => BlockRef | null | undefined;
}

function useChipState(store: IGraphStore | null, chip: ChipTarget): ChipState {
  const [state, setState] = useState<ChipState>({ status: 'loading', label: '…' });
  const { relationId, targetId, targetBlockId, alias } = chip;
  const liveBlock = useLatest(chip.liveBlock); // read at load time; a new closure is no reason to reload

  useEffect(() => {
    if (!store) return;
    let cancelled = false;
    const load = async () => {
      const [target, relation] = await Promise.all([
        targetId ? store.getEntity(targetId) : Promise.resolve(null),
        relationId ? store.getEntity(relationId) : Promise.resolve(null),
      ]);
      if (!cancelled) setState(describeChip(target, relation, targetBlockId, liveBlock.current(), alias));
    };
    void load();
    const unsubscribe = store.subscribe((ids) => {
      if (ids.has(targetId) || ids.has(relationId)) void load();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [store, relationId, targetId, targetBlockId, alias, liveBlock]);

  return state;
}

/** The block with `blockId` in the editor's current document, or undefined if it isn't there. */
function blockInEditor(editor: Editor, blockId: string): BlockRef | undefined {
  const pos = findBlockPos(editor.state.doc, blockId);
  const node = pos === null ? null : editor.state.doc.nodeAt(pos);
  if (!node) return undefined;
  // Only that block is serialized, read by the same rules as a stored body (findBlock).
  return findBlock(JSON.stringify({ type: 'doc', content: [node.toJSON()] }), blockId) ?? undefined;
}

/** The chip's tooltip: why it is broken, where an aliased chip points, and the gestures. */
function chipTitle(chip: ChipState): string {
  const reason = chip.reason ? `${chip.reason}. ` : '';
  const target = chip.target ?? chip.label;
  const via = chip.target ? `Links to “${chip.target}”. ` : '';
  return `${reason}${via}Click or Enter: inspect link · ${OPEN_KEY}+click or ${OPEN_KEY}+Enter: open “${target}”`;
}

export function RelationChip({ node, extension, selected, editor }: ReactNodeViewProps) {
  const relationId = String(node.attrs.relationId ?? '');
  const targetId = String(node.attrs.targetId ?? '');
  const targetBlockId = typeof node.attrs.targetBlockId === 'string' && node.attrs.targetBlockId ? node.attrs.targetBlockId : null;
  const alias = typeof node.attrs.alias === 'string' && node.attrs.alias.trim() ? node.attrs.alias.trim() : null;
  const options = extension.options as RelationLinkOptions;
  const chip = useChipState(options.store, {
    relationId,
    targetId,
    targetBlockId,
    alias,
    liveBlock: () =>
      targetBlockId && targetId === options.getHostId() && !editor.isDestroyed ? blockInEditor(editor, targetBlockId) : undefined,
  });

  // Find in this note looks at what the chip shows.
  const { label, status } = chip;
  useEffect(() => {
    if (status !== 'loading') setChipLabel(editor, node, label);
  }, [editor, node, label, status]);

  return (
    <NodeViewWrapper
      as="span"
      className={`relation-chip ${chip.status}${chip.upgraded ? ' upgraded' : ''}${selected ? ' is-selected' : ''}`}
      data-relation-id={relationId}
      data-target-id={targetId}
      data-target-block-id={targetBlockId ?? undefined}
      data-target-missing={chip.missing}
      title={chipTitle(chip)}
      role="link"
      onClick={(event: React.MouseEvent<HTMLElement>) => {
        const detail: OpenLinkDetail = { relationId, targetId, targetBlockId, openTarget: event.ctrlKey || event.metaKey };
        event.currentTarget.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT, { bubbles: true, detail }));
      }}
    >
      {chip.label}
    </NodeViewWrapper>
  );
}
