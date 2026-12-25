// Error banner and undoable action toast state, with timer cleanup on unmount.

import { useCallback, useEffect, useRef, useState } from 'react';
import { UserNotice } from '../ui/notice';
import type { UndoStep } from '../ui/undoHistory';

/** What was done, with Undo (or, after an undo, Redo) while that step is the next one. */
export interface Toast {
  message: string;
  step?: UndoStep;
  /** What the button does to `step`. */
  offer?: 'undo' | 'redo';
  timer: ReturnType<typeof setTimeout>;
}

export function useNotifications() {
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const reportError = useCallback((e: unknown) => {
    if (!(e instanceof UserNotice)) console.error(e);
    setError(e instanceof Error ? e.message : String(e));
  }, []);

  const showToast = useCallback((request: Omit<Toast, 'timer'>, seconds = 6) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const timer = setTimeout(() => {
      timerRef.current = null;
      setToast(null);
    }, seconds * 1000);
    timerRef.current = timer;
    setToast({ ...request, timer });
  }, []);

  const clearToast = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setToast(null);
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return { error, toast, reportError, showToast, clearToast, clearError };
}
