import { useEffect, useState } from 'react';

/** The start of the local day, as a number. The component draws again when a new day begins, also while the app is left open or the computer sleeps. */
export function useToday(): number {
  const [today, setToday] = useState(startOfToday);
  useEffect(() => {
    const check = () => setToday(startOfToday());
    // Not one timer for midnight: it would be late by as long as the computer slept.
    const timer = setInterval(check, 30_000);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, []);
  return today;
}

const startOfToday = () => new Date().setHours(0, 0, 0, 0);
