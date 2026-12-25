// The list's search box and, behind its button, where and when to search and the pattern switch
// (docs/architecture/list.md#search).

import { useId, useState } from 'react';
import { NO_SEARCH, hasOptions, type SearchOptions } from '../search/searchOptions';

interface SearchBoxProps {
  search: SearchOptions;
  onChange: (search: SearchOptions) => void;
  /** Why the list shows an earlier search's results, or null. */
  problem: string | null;
}

export function SearchBox({ search, onChange, problem }: SearchBoxProps) {
  const [open, setOpen] = useState(false);
  const optionsId = useId();
  const problemId = useId();
  const set = (change: Partial<SearchOptions>) => onChange({ ...search, ...change });
  const active = hasOptions(search);

  return (
    <div className="search-box">
      <div className="search-row">
        <input
          type="search"
          className="search"
          placeholder={search.pattern ? 'Search with a pattern…' : PLACEHOLDERS[search.searchIn]}
          value={search.text}
          onChange={(e) => set({ text: e.target.value })}
          aria-label="Search entities"
          aria-invalid={problem !== null}
          aria-describedby={problem ? problemId : undefined}
          spellCheck={!search.pattern}
        />
        <button
          className={active ? 'search-toggle active' : 'search-toggle'}
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-controls={optionsId}
          aria-label={active ? 'Search options (some are set)' : 'Search options'}
          title="Where and when to search"
        >
          <OptionsIcon />
        </button>
      </div>
      {problem && (
        <p id={problemId} className="search-problem" role="status">
          {problem}
        </p>
      )}
      {open && (
        <div id={optionsId} className="search-options" role="group" aria-label="Search options">
          <div className="search-option-row">
            <select value={search.searchIn} onChange={(e) => set({ searchIn: e.target.value as SearchOptions['searchIn'] })} aria-label="Search in">
              <option value="both">Titles and text</option>
              <option value="title">Titles only</option>
              <option value="text">Text only</option>
            </select>
            <button
              className="pattern-toggle"
              aria-pressed={search.pattern}
              onClick={() => set({ pattern: !search.pattern })}
              aria-label="Search with a pattern (regular expression)"
              title="Search with a pattern (regular expression)"
            >
              .*
            </button>
          </div>
          <div className="search-option-row">
            <select value={search.dateBy} onChange={(e) => set({ dateBy: e.target.value as SearchOptions['dateBy'] })} aria-label="Which date">
              <option value="edited">Edited</option>
              <option value="created">Created</option>
            </select>
            {active && (
              <button className="link-button" onClick={() => onChange({ ...NO_SEARCH, text: search.text })}>
                Reset
              </button>
            )}
          </div>
          <div className="search-dates">
            <span aria-hidden="true">from</span>
            <input type="date" value={search.from} max="9999-12-31" onChange={(e) => set({ from: e.target.value })} aria-label="From this day" />
            <span aria-hidden="true">to</span>
            <input type="date" value={search.to} max="9999-12-31" onChange={(e) => set({ to: e.target.value })} aria-label="To this day" title="This day included" />
          </div>
        </div>
      )}
    </div>
  );
}

const PLACEHOLDERS: Record<SearchOptions['searchIn'], string> = {
  both: 'Search titles and text…',
  title: 'Search titles…',
  text: 'Search text…',
};

function OptionsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M2 5h5.5M11.5 5H14M2 11h2.5M8.5 11H14" />
      <circle cx="9.5" cy="5" r="1.9" />
      <circle cx="6.5" cy="11" r="1.9" />
    </svg>
  );
}
