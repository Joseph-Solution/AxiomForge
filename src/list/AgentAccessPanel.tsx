// Desktop-only switch for AI agent access (docs/architecture/agent-access.md#the-switch).
// Reads `agent-access.json` fresh each time it opens; never caches the setting in the app.

import { useEffect, useId, useRef, useState } from 'react';
import { readAgentAccess, setAgentAccess } from '../platform/files';
import { MenuFrame } from '../ui/ContextMenu';
import type { MenuAnchor } from '../ui/menu';

interface AgentAccessContentProps { on: boolean | null; busy: boolean; error: string | null; onToggle: () => void; }

export function AgentAccessContent({ on, busy, error, onToggle }: AgentAccessContentProps) {
  const labelId = useId();
  const noteId = useId();
  const checked = on === true;
  return (
    <div className="agent-access">
      <div className="agent-access-header">
        <span id={labelId} className="agent-access-label">Let AI agents on this computer read your notes</span>
        <button
          type="button" role="switch" className={checked ? 'agent-switch on' : 'agent-switch'}
          aria-checked={checked} aria-labelledby={labelId} aria-describedby={noteId} aria-disabled={busy || on === null} onClick={onToggle}
        >
          <span className="agent-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      <p id={noteId} className="agent-access-note">
        Agents such as Claude Code, Codex and Cursor can search and read everything except the Trash, and change nothing.
        What an agent reads goes to the company behind it. This setting applies to this computer only.
      </p>
      {error && <p className="agent-access-error" role="alert">{error}</p>}
    </div>
  );
}

interface AgentAccessPanelProps {
  anchor: MenuAnchor;
  near: () => Element | null;
  onClose: () => void;
  onCancel: () => void;
  /** The app's error notice, for a save that fails after the panel was closed. */
  onError: (error: unknown) => void;
}

export function AgentAccessPanel({ anchor, near, onClose, onCancel, onError }: AgentAccessPanelProps) {
  const open = useRef(false);
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    open.current = true;
    readAgentAccess().then((v) => { if (open.current) setOn(v); }, () => { if (open.current) setOn(false); });
    return () => { open.current = false; };
  }, []);

  const toggle = async () => {
    if (busy || on === null) return;
    setBusy(true);
    setError(null);
    try {
      setOn(await setAgentAccess(!on));
    } catch (e) {
      if (open.current) setError(e instanceof Error ? e.message : String(e));
      else onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MenuFrame label="AI agents" anchor={anchor} near={near} toggledThere role="dialog" width={340} onClose={onClose} onCancel={onCancel}>
      <AgentAccessContent on={on} busy={busy} error={error} onToggle={() => void toggle()} />
    </MenuFrame>
  );
}
