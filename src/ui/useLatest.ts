import { useLayoutEffect, useRef } from 'react';

/** Ref that always holds the latest value, for reading inside callbacks/effects (never during render). */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
