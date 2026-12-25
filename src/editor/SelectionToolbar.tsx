// Floating toolbar on text selection: bold, italic, strike, inline code, link.

import { useState } from 'react';
import { useEditorState, type Editor } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { NodeSelection } from '@tiptap/pm/state';
import { BlocksSelection } from './blocksSelection';
import { normalizeUrl } from './url';

export function SelectionToolbar({ editor }: { editor: Editor | null }) {
  const [linkDraft, setLinkDraft] = useState<string | null>(null);
  const marks = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      e
        ? {
            bold: e.isActive('bold'),
            italic: e.isActive('italic'),
            strike: e.isActive('strike'),
            code: e.isActive('code'),
            link: e.isActive('link'),
          }
        : null,
  });

  if (!editor || !marks) return null;

  const applyLink = () => {
    const href = normalizeUrl(linkDraft ?? '');
    if (href) editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    setLinkDraft(null);
  };

  const button = (label: string, title: string, active: boolean, onClick: () => void, className = '') => (
    <button
      type="button"
      className={`toolbar-button ${active ? 'active' : ''} ${className}`}
      title={title}
      aria-label={title}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()} // keep the selection
      onClick={onClick}
    >
      {label}
    </button>
  );

  return (
    <BubbleMenu
      editor={editor}
      className="selection-toolbar"
      shouldShow={({ editor: e, state, from, to }) =>
        from !== to && e.isEditable && !(state.selection instanceof NodeSelection) && !(state.selection instanceof BlocksSelection) && !e.isActive('codeBlock')
      }
    >
      {linkDraft !== null ? (
        <input
          className="toolbar-link-input"
          autoFocus
          placeholder="Paste a link and press Enter"
          value={linkDraft}
          onChange={(e) => setLinkDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              applyLink();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setLinkDraft(null);
              editor.commands.focus();
            }
          }}
          onBlur={() => setLinkDraft(null)}
        />
      ) : (
        <>
          {button('B', 'Bold (Ctrl+B)', marks.bold, () => editor.chain().focus().toggleBold().run(), 'bold')}
          {button('I', 'Italic (Ctrl+I)', marks.italic, () => editor.chain().focus().toggleItalic().run(), 'italic')}
          {button('S', 'Strikethrough (Ctrl+Shift+S)', marks.strike, () => editor.chain().focus().toggleStrike().run(), 'strike')}
          {button('</>', 'Inline code (Ctrl+E)', marks.code, () => editor.chain().focus().toggleCode().run())}
          {button('Link', marks.link ? 'Remove link' : 'Add link', marks.link, () =>
            marks.link ? editor.chain().focus().extendMarkRange('link').unsetLink().run() : setLinkDraft(''),
          )}
        </>
      )}
    </BubbleMenu>
  );
}
