// Keyboard-driven popup list for @tiptap/suggestion: the `/` command menu and `[[ ]]` search.
// Wire it to a Suggestion plugin with createSuggestionRenderer (suggestionRenderer.ts).

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

export interface MenuItem {
  key: string;
  title: string;
  description?: string;
  icon?: string;
}

export interface SuggestionMenuProps {
  items: MenuItem[];
  onSelect: (index: number) => void;
  emptyText: string;
}

export interface SuggestionMenuHandle {
  onKeyDown: (event: KeyboardEvent) => boolean;
  /** Key of the highlighted item, or null when the list is empty. */
  activeKey: () => string | null;
}

export const SuggestionMenu = forwardRef<SuggestionMenuHandle, SuggestionMenuProps>(function SuggestionMenu(
  { items, onSelect, emptyText },
  ref,
) {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const activeIndex = items.length === 0 ? 0 : Math.min(active, items.length - 1);

  // New query, new results: start from the top again.
  useEffect(() => setActive(0), [items]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  useImperativeHandle(ref, () => ({
    onKeyDown: (event) => {
      if (items.length === 0) return false;
      if (event.key === 'ArrowDown') {
        setActive((activeIndex + 1) % items.length);
        return true;
      }
      if (event.key === 'ArrowUp') {
        setActive((activeIndex - 1 + items.length) % items.length);
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        onSelect(activeIndex);
        return true;
      }
      return false;
    },
    activeKey: () => items[activeIndex]?.key ?? null,
  }));

  return (
    <div className="suggestion-menu" role="listbox" ref={listRef}>
      {items.length === 0 ? (
        <div className="suggestion-empty">{emptyText}</div>
      ) : (
        items.map((item, index) => (
          <button
            key={item.key}
            type="button"
            role="option"
            data-index={index}
            aria-selected={index === activeIndex}
            className={index === activeIndex ? 'suggestion-item active' : 'suggestion-item'}
            onMouseDown={(e) => e.preventDefault()} // keep editor focus
            onMouseEnter={() => setActive(index)}
            onClick={() => onSelect(index)}
          >
            {item.icon && <span className="suggestion-icon">{item.icon}</span>}
            <span className="suggestion-text">
              <span className="suggestion-title">{item.title}</span>
              {item.description && <span className="suggestion-description">{item.description}</span>}
            </span>
          </button>
        ))
      )}
    </div>
  );
});
