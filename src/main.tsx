import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { AlreadyOpen } from './app/AlreadyOpen.tsx';
import { tabLock } from './store';
import { AppErrorBoundary } from './ui/AppErrorBoundary.tsx';

const root = createRoot(document.getElementById('root')!);
const show = (screen: ReactNode) => root.render(<StrictMode>{screen}</StrictMode>);

// Claimed once, outside React: strict mode runs effects twice, and a tab must never wait for itself.
// Nothing of the store runs until App mounts: no opening, migration, replay or exit listeners.
void tabLock.claim(() => show(<AlreadyOpen />)).then(() =>
  show(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>,
  ),
);
