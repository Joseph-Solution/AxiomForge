// The bar of find in this note (findExt.ts, docs/architecture/editor.md#find-in-note).

import { useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { endFind, find, findState, goToMatch, isFindKey, selectedText } from './findExt';

/** Opens on Ctrl+F, wherever the focus is, while the note is open; the browser's own find then stays away. */
export function FindBar({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const { current, count } = useEditorState({
    editor,
    selector: ({ editor: { state } }) => ({ current: findState(state).current, count: findState(state).matches.length }),
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isFindKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || document.activeElement?.closest('.pending-pane')) return;
      // Only text selected in the note itself: the selection stays there when the focus goes to the bar.
      const selected = editor.view.hasFocus() ? selectedText(editor.state) : '';
      setOpen(true);
      if (selected) setQuery(selected);
      if (selected || inputRef.current?.value) find(editor.view, selected || inputRef.current!.value, matchCase);
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [editor, matchCase]);

  // Opened: the field is there now.
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  if (!open) return null;

  const search = (text: string, exact: boolean) => {
    setQuery(text);
    setMatchCase(exact);
    find(editor.view, text, exact);
  };
  const close = () => {
    setOpen(false);
    setQuery('');
    endFind(editor.view);
  };

  return (
    <div
      className="find-bar"
      role="search"
      aria-label="Find in this note"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        close();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="find-input"
        placeholder="Find in this note…"
        aria-label="Find in this note"
        value={query}
        spellCheck={false}
        onChange={(event) => search(event.target.value, matchCase)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return; // an input method's Enter picks a word
          event.preventDefault();
          goToMatch(editor.view, event.shiftKey ? -1 : 1);
        }}
      />
      <span className="find-count" role="status">
        {query && (count > 0 ? `${current + 1} of ${count}` : 'No matches')}
      </span>
      <button className="find-button" onClick={() => goToMatch(editor.view, -1)} disabled={count === 0} aria-label="Previous match" title="Previous (Shift+Enter)">
        ↑
      </button>
      <button className="find-button" onClick={() => goToMatch(editor.view, 1)} disabled={count === 0} aria-label="Next match" title="Next (Enter)">
        ↓
      </button>
      <button className="find-button" aria-pressed={matchCase} onClick={() => search(query, !matchCase)} aria-label="Match case" title="Match case">
        Aa
      </button>
      <button className="find-button" onClick={close} aria-label="Close find" title="Close (Esc)">
        ×
      </button>
    </div>
  );
}
