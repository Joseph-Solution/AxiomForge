// A view setting the user changes, kept with the database (docs/architecture/store-api.md#ui-state).

import { useCallback, useEffect, useRef, useState } from 'react';
import { graphStore } from '../store';
import type { JsonValue } from '../store/interface';
import { viewSettings } from './viewSettings';
import { readSetting } from './viewState';

/**
 * Returns the value, `choose` and `load`. `parse` and `fallback` must be constants. `load` reads the stored one, once the store is open. A choice made before that (the controls work
 * while the graph opens) wins over it, and nothing is written before it: the default would replace it.
 */
export function useKeptSetting<T extends NonNullable<JsonValue>>(key: string, parse: (value: JsonValue | null) => T | null, fallback: T) {
  const [value, setValue] = useState(fallback);
  const [loaded, setLoaded] = useState(false);
  /** What the database holds, as far as this window knows, as JSON. */
  const kept = useRef<string | null>(null);
  const chosen = useRef(false);

  const choose = useCallback((next: T) => {
    chosen.current = true;
    setValue(next);
  }, []);

  const load = useCallback(async () => {
    const stored = await readSetting(graphStore, key, parse, fallback);
    kept.current = JSON.stringify(stored);
    if (!chosen.current) setValue(stored);
    setLoaded(true);
  }, [key, parse, fallback]);

  useEffect(() => {
    const json = JSON.stringify(value);
    if (!loaded || kept.current === json) return;
    kept.current = json;
    viewSettings.set(key, value);
  }, [key, value, loaded]);

  return [value, choose, load] as const;
}
