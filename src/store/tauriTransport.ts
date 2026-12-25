// Tauri IPC transport for TauriSqliteStore: each request is one `store_call` command
// (src-tauri/src/main.rs). Only the store layer may import this (guardrail: UI never touches IPC).

import { invoke } from '@tauri-apps/api/core';
import type { SqliteRequest, SqliteResponse, SqliteTransport } from './tauriSqliteStore';

export function tauriTransport(): SqliteTransport {
  return {
    async call(request: SqliteRequest): Promise<SqliteResponse> {
      const reply = await invoke<string>('store_call', { request: JSON.stringify(request) });
      return JSON.parse(reply) as SqliteResponse;
    },
  };
}
