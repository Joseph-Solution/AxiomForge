// Tiptap extension for pasting plain-text Markdown (docs/architecture/editor.md#pasting-markdown).
// Preloads ./markdownPaste (and markdown-it) once the lazy editor mounts so normal pastes are
// synchronous, while keeping markdown-it out of the entry chunk. Plain text and bare URLs return
// false synchronously without touching markdown-it.

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';

type PasteMarkdownFn = typeof import('./markdownPaste').pasteMarkdown;

let cachedPaste: PasteMarkdownFn | null = null;
let loadingPaste: Promise<PasteMarkdownFn> | null = null;

function loadPasteMarkdown(): Promise<PasteMarkdownFn> {
  if (cachedPaste) return Promise.resolve(cachedPaste);
  return (loadingPaste ??= import('./markdownPaste').then(
    (mod) => {
      cachedPaste = mod.pasteMarkdown;
      return mod.pasteMarkdown;
    },
    (error) => {
      loadingPaste = null;
      throw error;
    },
  ));
}

/**
 * Fast synchronous pre-check for plain-text pastes (`isMarkdown = false`).
 * Must have ZERO false negatives for anything `pasteMarkdown` converts (headings, setext headings,
 * blockquotes, lists, fenced code, named Markdown links, reference links, and `<email>` autolinks),
 * while returning `false` for plain text and bare URLs so Tiptap handles them without loading markdown-it.
 */
export function mightBeMarkdown(text: string): boolean {
  if (!text.trim()) return false;
  // ATX heading, blockquote, unordered/task list, ordered list, or fenced code block.
  if (/^[ \t]{0,3}(?:#{1,6}[ \t]|>)|^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|\r\n|\r|\n)|^[ \t]*(?:```|~~~)/m.test(text)) return true;
  // Setext heading underline (second line of `===` or `---`).
  if (/(?:\r\n|\r|\n)[ \t]{0,3}(?:=+|-+)[ \t]*(?:\r\n|\r|\n|$)/.test(text)) return true;
  // Named Markdown links `[text](url)`, reference links `[text][ref]` / `[ref]: url`, images `![alt](url)`.
  if (text.includes('[') && /\]\s*[(:[]/.test(text)) return true;
  // Autolinked email `<a@b.c>` produces a link mark whose href (`mailto:...`) differs from its text.
  if (/<[^>\s]+@[^>\s]+>/.test(text)) return true;
  return false;
}

/** Copied from a Markdown file in VS Code: its HTML only colours the source. */
function isMarkdownSource(data: DataTransfer): boolean {
  try {
    return (JSON.parse(data.getData('vscode-editor-data') || '{}') as { mode?: unknown }).mode === 'markdown';
  } catch {
    return false;
  }
}

export const MarkdownPaste = Extension.create({
  name: 'markdownPaste',
  priority: 1000, // before CodeBlock, which makes anything copied in VS Code a code block

  onCreate() {
    // Warm the markdown-it chunk once the already-lazy editor mounts so pastes run synchronously.
    void loadPasteMarkdown().catch(() => {});
  },

  addProseMirrorPlugins() {
    let asPlainText = false;
    let pending: Promise<void> = Promise.resolve();
    let busy = 0;

    return [
      new Plugin({
        key: new PluginKey('axiomforgeMarkdownPaste'),
        props: {
          // Ctrl+Shift+V: the text parser is the one place ProseMirror says so.
          transformPastedText: (text, plain) => ((asPlainText = plain), text),
          handlePaste: (view, event, slice) => {
            const plain = asPlainText;
            asPlainText = false;
            const data = event.clipboardData;
            if (!data) return false;
            // Not marked as paste events: the editor's paste rules would read the result as Markdown (again).
            const insert = (tr: Transaction) => (view.dispatch(tr), true);
            const asIs = () => view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('paste', true);
            const enqueue = (task: () => Promise<void> | void) => {
              busy++;
              pending = pending
                .then(task)
                .catch(() => {
                  if (!view.isDestroyed) view.dispatch(asIs().setMeta('uiEvent', 'paste'));
                })
                .finally(() => {
                  busy--;
                });
              return true;
            };
            if (plain) {
              if (busy > 0) return enqueue(() => void (!view.isDestroyed && view.dispatch(asIs())));
              return insert(asIs());
            }
            const isMarkdown = isMarkdownSource(data);
            if (data.getData('text/html') && !isMarkdown) return false;
            const text = data.getData('text/plain');
            const { $from, $to } = view.state.selection;
            const skipConvert = !text.trim() || $from.parent.type.spec.code || $to.parent.type.spec.code || (!isMarkdown && !mightBeMarkdown(text));
            if (skipConvert) {
              // Keep ordering if an earlier cold-cache Markdown paste is still loading.
              if (busy > 0) return enqueue(() => void (!view.isDestroyed && view.dispatch(asIs().setMeta('uiEvent', 'paste'))));
              // Tiptap would make "1. x" a list even in the middle of a line.
              return /^\s*\w+[.)]\s/.test(text) && insert(asIs().setMeta('uiEvent', 'paste'));
            }
            if (cachedPaste && busy === 0) {
              const tr = cachedPaste(view.state, text, isMarkdown);
              if (tr) return insert(tr);
              return /^\s*\w+[.)]\s/.test(text) && insert(asIs().setMeta('uiEvent', 'paste'));
            }
            // Pre-warm window (or queued behind one): load markdown-it and serialize per view.
            return enqueue(async () => {
              const paste = cachedPaste ?? (await loadPasteMarkdown());
              if (view.isDestroyed) return;
              const tr = paste(view.state, text, isMarkdown);
              // Null means not Markdown after all: uiEvent:'paste' lets Tiptap paste rules (e.g. autolink) run.
              view.dispatch(tr ?? asIs().setMeta('uiEvent', 'paste'));
            });
          },
        },
      }),
    ];
  },
});
