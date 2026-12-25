// Load data for a key from the graph store, and reload it whenever the store reports a change.

import { useEffect, useState } from 'react';
import { graphStore } from '../store';
import { Reloader } from './reloader';
import { useLatest } from './useLatest';

interface Loaded<T> {
  key: string | null;
  data: T;
}

/**
 * `load(key)` runs on mount, when `key` changes, and (debounced) after every committed store
 * write. Returns undefined while the first load for the current key is pending, or if key is null.
 * One load runs at a time, and one that started before the latest change is discarded, with any
 * error: the load that follows it decides what is shown (reloader.ts).
 */
export function useGraphQuery<T>(
  key: string | null,
  load: (key: string) => Promise<T>,
  onError: (error: unknown) => void,
): T | undefined {
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);
  const latest = useLatest({ load, onError });

  useEffect(() => {
    if (!key) return;
    const reloader = new Reloader({
      load: () => latest.current.load(key),
      publish: (data) => setLoaded({ key, data }),
      onError: (error) => latest.current.onError(error),
    });
    const unsubscribe = graphStore.subscribe(() => reloader.changed());
    return () => {
      reloader.stop();
      unsubscribe();
      // Nothing keeps it current from here on: coming back to this key before another has loaded
      // would show it again, and a view that reads it once (an editor) would keep it.
      setLoaded(null);
    };
  }, [key, latest]);

  return loaded && loaded.key === key ? loaded.data : undefined;
}
