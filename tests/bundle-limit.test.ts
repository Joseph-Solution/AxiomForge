// Proves the build-time bundle size limit check (scripts/bundleLimit.ts) passes on valid entry
// chunks and FAILS on oversize raw size, oversize gzip size, missing entry, and forbidden modules
// (including modules pulled in via static sibling imports).

import { describe, expect, test } from 'bun:test';
import { ENTRY_BUNDLE_LIMITS, FORBIDDEN_IN_ENTRY, checkBundle, type BundleChunk } from '../scripts/bundleLimit';

const validChunks = (): BundleChunk[] => [
  {
    fileName: 'assets/index-abc123.js',
    isEntry: true,
    bytes: 490_000,
    gzipBytes: 152_000,
    moduleIds: ['/repo/src/main.tsx', '/repo/src/App.tsx', '/repo/src/list/EntityRows.tsx'],
    imports: ['assets/shared-000.js'],
  },
  {
    fileName: 'assets/shared-000.js',
    isEntry: false,
    bytes: 13_000,
    gzipBytes: 5_000,
    moduleIds: ['/repo/src/ui/undoKeys.ts'],
  },
  {
    fileName: 'assets/EntityPane-def456.js',
    isEntry: false,
    bytes: 530_000,
    gzipBytes: 170_000,
    moduleIds: ['/repo/node_modules/@tiptap/core/dist/index.js', '/repo/src/workspace/EntityPane.tsx'],
  },
  {
    fileName: 'assets/Whiteboard-ghi789.js',
    isEntry: false,
    bytes: 25_000,
    gzipBytes: 8_000,
    moduleIds: ['/repo/src/canvas/Whiteboard.tsx'],
  },
];

describe('checkBundle', () => {
  test('passes when initial bundle (entry + static imports) is within limits and free of forbidden modules', () => {
    expect(checkBundle(validChunks(), ENTRY_BUNDLE_LIMITS)).toEqual([]);
  });

  test('fails when no entry chunk is present', () => {
    const nonEntries = validChunks().map((c) => ({ ...c, isEntry: false }));
    const violations = checkBundle(nonEntries, ENTRY_BUNDLE_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('no entry chunk');
  });

  test('fails when initial raw byte size exceeds maxEntryBytes', () => {
    const chunks = validChunks();
    chunks[0].bytes = ENTRY_BUNDLE_LIMITS.maxEntryBytes;
    // Plus 13_000 in shared-000.js exceeds maxEntryBytes.
    const violations = checkBundle(chunks, ENTRY_BUNDLE_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('exceeding max raw limit');
  });

  test('fails when initial gzip byte size exceeds maxEntryGzipBytes', () => {
    const chunks = validChunks();
    chunks[0].gzipBytes = ENTRY_BUNDLE_LIMITS.maxEntryGzipBytes;
    const violations = checkBundle(chunks, ENTRY_BUNDLE_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('exceeding max gzip limit');
  });

  test.each(FORBIDDEN_IN_ENTRY)('fails when forbidden module %s leaks into the entry chunk', (forbidden) => {
    const chunks = validChunks();
    // Use Windows-style backslashes too to verify path normalization.
    chunks[0].moduleIds = [...chunks[0].moduleIds, `C:\\repo\\node_modules\\${forbidden.replaceAll('/', '\\')}`];
    const violations = checkBundle(chunks, ENTRY_BUNDLE_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(forbidden);
  });

  test('fails when a forbidden module leaks via a statically imported sibling chunk', () => {
    const chunks = validChunks();
    chunks[1].moduleIds = [...chunks[1].moduleIds, '/repo/node_modules/markdown-it/index.mjs'];
    const violations = checkBundle(chunks, ENTRY_BUNDLE_LIMITS);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('markdown-it');
    expect(violations[0]).toContain('assets/shared-000.js');
  });

  test('allows forbidden-in-entry modules inside non-entry lazy chunks', () => {
    const chunks = validChunks();
    chunks[2].moduleIds = FORBIDDEN_IN_ENTRY.map((m) => `/repo/${m}`);
    expect(checkBundle(chunks, ENTRY_BUNDLE_LIMITS)).toEqual([]);
  });
});
