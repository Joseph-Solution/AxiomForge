// Build-time bundle budget (Step 7): guards the first-load JS size (entry chunk + its static
// imports, raw + gzip) and keeps lazy views, Markdown I/O, markdown-it, and the Tiptap editor
// out of the first-load bundle graph.

import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

export interface BundleChunk {
  fileName: string;
  isEntry: boolean;
  /** Raw UTF-8 JS byte length. */
  bytes: number;
  /** Gzipped JS byte length. */
  gzipBytes: number;
  /** Forward-slash normalized module IDs bundled into this chunk. */
  moduleIds: readonly string[];
  /** Static chunk fileNames imported by this chunk (not dynamic imports). */
  imports?: readonly string[];
}

export interface BundleLimits {
  maxEntryBytes: number;
  maxEntryGzipBytes: number;
  /** Substrings (forward-slash normalized) forbidden from appearing in the initial-load bundle. */
  forbiddenInEntry: readonly string[];
}

export const FORBIDDEN_IN_ENTRY = [
  'src/canvas/Whiteboard.tsx',
  'src/canvas/boardData.ts',
  'src/editor/BlockEditor.tsx',
  'src/markdown/exportMarkdown.ts',
  'src/markdown/importMarkdown.ts',
  'src/markdown/readMarkdown.ts',
  'src/markdown/zip.ts',
  'markdown-it',
  '@tiptap/core',
  '@tiptap/pm',
] as const;

// Measured first-load JS (entry + static imports): ~502.6 kB raw / ~156.8 kB gzip (~14-15% headroom).
export const ENTRY_BUNDLE_LIMITS: BundleLimits = {
  maxEntryBytes: 575_000,
  maxEntryGzipBytes: 180_000,
  forbiddenInEntry: FORBIDDEN_IN_ENTRY,
};

const formatKb = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB (${bytes} B)`;
const normalize = (id: string) => id.replaceAll('\\', '/');

/** Collects `entry` and every chunk it reaches through static `imports`. */
function collectStaticGraph(entry: BundleChunk, byName: ReadonlyMap<string, BundleChunk>): BundleChunk[] {
  const seen = new Set<string>();
  const graph: BundleChunk[] = [];
  const visit = (chunk: BundleChunk) => {
    if (seen.has(chunk.fileName)) return;
    seen.add(chunk.fileName);
    graph.push(chunk);
    for (const imported of chunk.imports ?? []) {
      const target = byName.get(imported);
      if (target) visit(target);
    }
  };
  visit(entry);
  return graph;
}

/**
 * Pure check over emitted JS chunks. Returns a list of human-readable violations (empty = pass).
 */
export function checkBundle(chunks: readonly BundleChunk[], limits: BundleLimits): string[] {
  const entries = chunks.filter((chunk) => chunk.isEntry);
  if (entries.length === 0) return ['Bundle budget check failed: no entry chunk found.'];

  const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const violations: string[] = [];

  for (const entry of entries) {
    const initial = collectStaticGraph(entry, byName);
    const totalBytes = initial.reduce((sum, chunk) => sum + chunk.bytes, 0);
    const totalGzipBytes = initial.reduce((sum, chunk) => sum + chunk.gzipBytes, 0);

    if (totalBytes > limits.maxEntryBytes) {
      violations.push(
        `Initial bundle for ${entry.fileName} is ${formatKb(totalBytes)}, exceeding max raw limit ${formatKb(limits.maxEntryBytes)}.`,
      );
    }
    if (totalGzipBytes > limits.maxEntryGzipBytes) {
      violations.push(
        `Initial bundle for ${entry.fileName} is ${formatKb(totalGzipBytes)} gzip, exceeding max gzip limit ${formatKb(limits.maxEntryGzipBytes)}.`,
      );
    }

    for (const forbidden of limits.forbiddenInEntry) {
      const needle = normalize(forbidden);
      for (const chunk of initial) {
        const hit = chunk.moduleIds.map(normalize).find((id) => id.includes(needle));
        if (hit) {
          violations.push(
            `Initial bundle for ${entry.fileName} statically includes forbidden module "${forbidden}" via ${chunk.fileName} (matched ${hit}).`,
          );
          break;
        }
      }
    }
  }
  return violations;
}

/** Vite plugin that enforces `limits` during `vite build` (`generateBundle`). */
export function bundleLimitPlugin(limits: BundleLimits = ENTRY_BUNDLE_LIMITS): Plugin {
  return {
    name: 'axiomforge-bundle-limit',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks: BundleChunk[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        chunks.push({
          fileName: output.fileName,
          isEntry: output.isEntry,
          bytes: Buffer.byteLength(output.code, 'utf8'),
          gzipBytes: gzipSync(output.code).byteLength,
          moduleIds: Object.keys(output.modules).map(normalize),
          imports: output.imports,
        });
      }
      const violations = checkBundle(chunks, limits);
      if (violations.length > 0) {
        this.error(`Bundle size limit check failed:\n- ${violations.join('\n- ')}`);
      }
    },
  };
}
