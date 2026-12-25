// A role-name field with suggestions in the app's own SuggestionMenu, positioned under the field.
// It replaces a native <datalist>, whose popup some embedded browsers draw far from the field
// (and which ignores the app's theme). See docs/architecture/inspector.md#members-and-upgrading.
//
// The list opens on typing (filtered), on ↓, or on ▾ (`showToggle`, every suggestion). While it is
// open, ↑/↓ move, Enter/Tab pick, and Esc closes it; otherwise keys reach `onKeyDown` (so Enter
// can still submit a form).

import { useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { SuggestionMenu, type SuggestionMenuHandle } from '../editor/SuggestionMenu';
import { filterRoleNames } from './connections';

interface RoleInputProps {
  value: string;
  onChange: (value: string) => void;
  suggestions: readonly string[];
  /** A suggestion was picked (after `onChange` with it). */
  onPick?: (name: string) => void;
  onBlur?: (event: FocusEvent<HTMLInputElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  /** Show a ▾ button that lists every suggestion. */
  showToggle?: boolean;
  className?: string;
  wrapperClassName?: string;
  placeholder?: string;
  title?: string;
  size?: number;
  'aria-label': string;
}

export function RoleInput({
  value,
  onChange,
  suggestions,
  onPick,
  onBlur,
  onKeyDown,
  showToggle,
  className,
  wrapperClassName,
  ...inputProps
}: RoleInputProps) {
  const [open, setOpen] = useState(false);
  // What the list is filtered by: the typed text, or '' when opened with ↓ or ▾ (show all).
  const [filter, setFilter] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<SuggestionMenuHandle>(null);

  const items = filterRoleNames(suggestions, filter);
  const showing = open && items.length > 0;

  const openAll = () => {
    setFilter('');
    setOpen(true);
  };

  const choose = (index: number) => {
    const name = items[index];
    if (name === undefined) return;
    onChange(name);
    setOpen(false);
    onPick?.(name);
  };

  return (
    <span className={['role-combobox', wrapperClassName].filter(Boolean).join(' ')}>
      <input
        {...inputProps}
        ref={inputRef}
        className={className}
        value={value}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showing}
        autoComplete="off"
        onChange={(e) => {
          onChange(e.target.value);
          setFilter(e.target.value);
          setOpen(true);
        }}
        onBlur={(e) => {
          setOpen(false);
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          if (showing) {
            if (e.key === 'Escape') {
              e.preventDefault();
              setOpen(false);
              return;
            }
            if (menuRef.current?.onKeyDown(e.nativeEvent)) {
              e.preventDefault();
              return;
            }
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            openAll();
            return;
          }
          onKeyDown?.(e);
        }}
      />
      {showToggle && (
        <button
          type="button"
          className="role-toggle"
          tabIndex={-1}
          aria-label="Show role suggestions"
          title="Role suggestions"
          onMouseDown={(e) => e.preventDefault()} // keep focus in the field
          onClick={() => {
            inputRef.current?.focus();
            if (showing) setOpen(false);
            else openAll();
          }}
        >
          ▾
        </button>
      )}
      {showing && (
        <div className="role-menu">
          <SuggestionMenu
            ref={menuRef}
            items={items.map((name) => ({ key: name, title: name }))}
            onSelect={choose}
            emptyText=""
          />
        </div>
      )}
    </span>
  );
}
