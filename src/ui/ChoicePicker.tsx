// Shared searchable option list (used by FolderPicker and board LinkPicker).

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';

interface ChoicePickerProps<T> {
  idPrefix: string; placeholder: string; inputLabel: string; listLabel: string; emptyText: string;
  search: string; onSearch: (value: string) => void; choices: readonly T[];
  keyOf: (choice: T) => string; renderChoice: (choice: T) => ReactNode;
  styleOf?: (choice: T) => CSSProperties | undefined; titleOf?: (choice: T) => string | undefined;
  footer?: ReactNode; listClassName?: string; autoFocus?: boolean;
  onPick: (choice: T) => void; onCancel: () => void;
}

/** ↑/↓ move, Enter chooses once, Esc cancels; all keys stop here and never reach the pane behind. */
export function ChoicePicker<T>({ idPrefix, placeholder, inputLabel, listLabel, emptyText, search, onSearch, choices, keyOf, styleOf, titleOf, renderChoice, footer, listClassName, autoFocus, onPick, onCancel }: ChoicePickerProps<T>) {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const picked = useRef(false);
  const at = choices.length > 0 ? Math.min(active, choices.length - 1) : -1;

  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [at]);

  const choose = (choice: T) => { if (!picked.current) { picked.current = true; onPick(choice); } };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
    const n = choices.length;
    if (event.key === 'ArrowDown' && n > 0) setActive((at + 1) % n);
    else if (event.key === 'ArrowUp' && n > 0) setActive((at - 1 + n) % n);
    else if (event.key === 'Enter') { if (at >= 0 && !event.repeat) choose(choices[at]); }
    else if (event.key === 'Escape') onCancel();
    else { event.stopPropagation(); return; }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <>
      <input
        type="text" className="move-picker-search" placeholder={placeholder} aria-label={inputLabel}
        role="combobox" aria-expanded aria-controls={`${idPrefix}-choices`}
        aria-activedescendant={at >= 0 ? `${idPrefix}-choice-${keyOf(choices[at])}` : undefined}
        autoFocus={autoFocus} value={search} onKeyDown={onKeyDown}
        onChange={(e) => { onSearch(e.target.value); setActive(0); }}
      />
      <div id={`${idPrefix}-choices`} className={listClassName} role="listbox" aria-label={listLabel} ref={listRef}>
        {choices.length === 0 && <div className="move-picker-empty">{emptyText}</div>}
        {choices.map((c, i) => (
          <div
            key={keyOf(c)} id={`${idPrefix}-choice-${keyOf(c)}`} role="option" aria-selected={i === at}
            className={i === at ? 'block-menu-item active' : 'block-menu-item'} style={styleOf?.(c)} title={titleOf?.(c)}
            onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => choose(c)}
          >
            {renderChoice(c)}
          </div>
        ))}
        {footer}
      </div>
    </>
  );
}
