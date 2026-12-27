// Plain text typed into a new note or relation while its store write is still in flight
// (docs/architecture/editor.md#typing-right-after-create). Pure: no React or DOM; tests/pendingDraft.test.ts.

import { newId } from '../core/id';
import { blockNode, docOf, textNode } from '../core/tiptap';
import { UserNotice } from '../ui/notice';

export type NewEntityKind = 'note' | 'relation';
export interface FieldSnapshot {
  value: string;
  anchor: number;
  head: number;
  focused: boolean;
}
export interface DraftTarget {
  insertPlainText: (lines: string[], anchorPos: number, headPos: number, focus: boolean) => void;
}
export interface PendingDraftOptions {
  kind: NewEntityKind;
  saveBody: (entityId: string, content: string) => Promise<unknown>;
  onError: (error: unknown) => void;
  onClose: () => void;
}

export const normalizeDraftText = (text: string): string => text.replace(/\r\n?/g, '\n');

/** Map a UTF-16 offset in plain text (`\n`-separated paragraphs) to a ProseMirror doc position. */
export function textOffsetToPmPos(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let newlines = 0;
  for (let i = 0; i < clamped; i++) if (text[i] === '\n') newlines++;
  return 1 + clamped + newlines;
}

/** Build a Tiptap JSON body where each line of `text` is one plain-text paragraph. */
export function plainTextDoc(text: string, makeId: () => string = newId): string {
  const lines = normalizeDraftText(text).split('\n');
  return docOf(...lines.map((line) => blockNode('paragraph', makeId(), line ? [textNode(line)] : [])));
}

let nextDraftKey = 0;

export class PendingDraft {
  readonly key = ++nextDraftKey;
  readonly kind: NewEntityKind;
  value = '';
  entityId: string | null = null;
  private readonly options: PendingDraftOptions;
  private composing = false;
  private left = false;
  private settled = false;
  private target: DraftTarget | null = null;
  private readField: (() => FieldSnapshot) | null = null;

  constructor(options: PendingDraftOptions) {
    this.kind = options.kind;
    this.options = options;
  }

  type(value: string): void {
    this.value = value;
  }
  bindField(read: (() => FieldSnapshot) | null): void {
    this.readField = read;
  }
  setComposing(composing: boolean): void {
    this.composing = composing;
    if (!composing && this.target) this.handOver();
  }
  /** User clicked elsewhere in the page (not a window blur) or started another create. */
  leave(): void {
    if (this.settled) return;
    this.left = true;
    this.options.onClose();
    if (this.target) this.handOver();
  }
  /** Creating failed (or pendingSaved refused): close field and name any typed text. */
  failed(): void {
    if (this.settled) return;
    this.settled = true;
    this.options.onClose();
    if (this.value) this.options.onError(new UserNotice(`“${this.value}” wasn’t saved: the ${this.kind} couldn’t be created.`));
  }
  /** Called right after the entity write lands (inside the undo step's promise). */
  async land(entityId: string, overtaken: boolean): Promise<void> {
    this.entityId = entityId;
    if (this.left || overtaken) await this.saveDirectly();
  }
  /** Called if the new entity is never opened in the editor. */
  async abandon(): Promise<void> {
    this.left = true;
    this.options.onClose();
    if (!this.settled && this.entityId) await this.saveDirectly();
  }
  /** Called when the new entity's BlockEditor is ready to receive the draft. */
  attach(target: DraftTarget): () => void {
    if (this.settled) return () => {};
    this.target = target;
    if (!this.composing) this.handOver();
    return () => {
      if (this.target === target) this.target = null;
    };
  }

  private handOver(): void {
    if (this.settled || !this.target) return;
    const snap = this.readField?.() ?? { value: this.value, anchor: this.value.length, head: this.value.length, focused: !this.left };
    this.settled = true;
    const text = normalizeDraftText(snap.value);
    const target = this.target;
    this.target = null;
    target.insertPlainText(text ? text.split('\n') : [], textOffsetToPmPos(text, snap.anchor), textOffsetToPmPos(text, snap.head), snap.focused && !this.left);
    this.options.onClose();
  }

  private async saveDirectly(): Promise<void> {
    if (this.settled || !this.entityId) return;
    this.settled = true;
    this.options.onClose();
    if (!this.value) return;
    try {
      await this.options.saveBody(this.entityId, plainTextDoc(this.value));
    } catch (error) {
      this.options.onError(error);
    }
  }
}
