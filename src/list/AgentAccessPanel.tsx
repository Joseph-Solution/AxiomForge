// Desktop-only switch for AI agent access (docs/architecture/agent-access.md#the-switch).
// Reads `agent-access.json` fresh each time it opens; never caches the setting in the app.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { readAgentAccess, setAgentAccess } from '../platform/files';
import { MenuFrame } from '../ui/ContextMenu';
import type { MenuAnchor } from '../ui/menu';

interface AgentAccessContentProps { on: boolean | null; busy: boolean; error: string | null; onToggle: () => void; children?: ReactNode; }

export function AgentAccessContent({ on, busy, error, onToggle, children }: AgentAccessContentProps) {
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
      {children}
    </div>
  );
}

function SetupEntry({ name, command, undo }: { name: string; command: string; undo: ReactNode }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), 1500);
    return () => window.clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setStatus('Copied');
    } catch {
      setStatus('Could not copy');
    }
  };
  return (
    <div className="agent-setup-entry">
      <div className="agent-access-header">
        <strong>{name}</strong>
        <button type="button" aria-label={`${status === 'Copied' ? 'Copied' : 'Copy'} ${name} setup`} onClick={() => void copy()}>
          {status === 'Copied' ? status : 'Copy'}
        </button>
        <span role="status">{status === 'Could not copy' && status}</span>
      </div>
      <code>{command}</code>
      <p className="agent-access-note">{undo}</p>
    </div>
  );
}

function AgentSetup({ reader }: { reader: string }) {
  const quoted = `"${reader.startsWith('/') ? reader.replace(/["\\$`]/g, '\\$&') : reader}"`;
  return (
    <>
      <p className="agent-access-note">Copy the setup for your agent. Run the command or add the Cursor entry to your configuration.</p>
      <SetupEntry name="Claude Code" command={`claude mcp add --scope user axiomforge -- ${quoted}`}
        undo={<>To undo, run <code>claude mcp remove --scope user axiomforge</code>.</>} />
      <SetupEntry name="Codex" command={`codex mcp add axiomforge -- ${quoted}`}
        undo={<>To undo, run <code>codex mcp remove axiomforge</code>.</>} />
      <SetupEntry name="Cursor" command={JSON.stringify({ mcpServers: { axiomforge: { command: reader } } })}
        undo={<>Add to <code>~/.cursor/mcp.json</code> in your home folder. Remove the <code>axiomforge</code> entry to undo.</>} />
    </>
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
  const [reader, setReader] = useState<string | null | undefined>(undefined);
  const on = reader === undefined ? null : reader !== null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    open.current = true;
    readAgentAccess().then((v) => { if (open.current) setReader(v); }, () => { if (open.current) setReader(null); });
    return () => { open.current = false; };
  }, []);

  const toggle = async () => {
    if (busy || on === null) return;
    setBusy(true);
    setError(null);
    try {
      setReader(await setAgentAccess(!on));
    } catch (e) {
      if (open.current) setError(e instanceof Error ? e.message : String(e));
      else onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MenuFrame label="AI agents" anchor={anchor} near={near} toggledThere role="dialog" width={460} onClose={onClose} onCancel={onCancel}>
      <AgentAccessContent on={on} busy={busy} error={error} onToggle={() => void toggle()}>
        {reader && <AgentSetup reader={reader} />}
      </AgentAccessContent>
    </MenuFrame>
  );
}
