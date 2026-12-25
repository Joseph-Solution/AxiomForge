// What the code and the documents must agree on (docs/guides/dev-process.md#checks-on-the-docs): the feature
// matrix with the e2e flows, and every link with what it points at. Pure: each takes texts and returns what is
// wrong, one line each. tests/docs.test.ts runs them on the real files.

import { posix } from 'node:path';

/** What a check needs of a flow (scripts/e2e/flows.ts). */
export interface FlowFacts {
  id: string;
  platforms: readonly string[];
}

/** The cells of a Markdown table row, without the outer pipes; `\|` is a pipe inside a cell. Null: not a row. */
export function cells(line: string): string[] | null {
  const row = line.trim();
  if (!row.startsWith('|') || !row.endsWith('|')) return null;
  return row.slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
}

interface MatrixRow {
  id: string;
  /** Status by platform; an R row has only the desktop's. */
  browser: string | null;
  desktop: string;
}

const CHECKED = '✅';
const NOT_THERE = 'n/a';
const STATUSES = [CHECKED, '🚧', '⬜', '❌', NOT_THERE];

/** Every F, D and R row of the feature matrix, twice if it is there twice. */
export function matrixRows(matrix: string): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const line of matrix.split(/\r?\n/)) {
    const [id, , first, second] = cells(line) ?? [];
    if (!id || !/^[FDR]\d+$/.test(id)) continue;
    rows.push(id.startsWith('R') ? { id, browser: null, desktop: first ?? '' } : { id, browser: first ?? '', desktop: second ?? '' });
  }
  return rows;
}

const duplicates = (ids: readonly string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

/** The feature matrix against the flows: the same F and D ids, each once, on the same platforms. */
export function matrixProblems(matrix: string, flows: readonly FlowFacts[]): string[] {
  const problems: string[] = [];
  const rows = matrixRows(matrix);
  for (const id of duplicates(rows.map((row) => row.id))) problems.push(`${id} has more than one row in the feature matrix`);
  for (const id of duplicates(flows.map((flow) => flow.id))) problems.push(`${id} is more than one flow`);
  for (const row of rows) {
    for (const status of [row.browser, row.desktop]) {
      if (status !== null && !STATUSES.includes(status)) problems.push(`${row.id} has the status "${status}", not one of ${STATUSES.join(' ')}`);
    }
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const flow of flows) {
    const row = byId.get(flow.id);
    if (!row) {
      problems.push(`flow ${flow.id} has no row in the feature matrix`);
      continue;
    }
    for (const platform of ['browser', 'desktop'] as const) {
      const runs = flow.platforms.includes(platform);
      if (runs && row[platform] === NOT_THERE) problems.push(`${flow.id} runs on the ${platform}, but its row says n/a`);
      if (!runs && row[platform] !== NOT_THERE) problems.push(`${flow.id} doesn't run on the ${platform}, but its row says ${row[platform]}, not n/a`);
    }
  }
  const run = new Set(flows.map((flow) => flow.id));
  for (const { id } of rows) if (!id.startsWith('R') && !run.has(id)) problems.push(`${id} is in the feature matrix, but no flow has that id`);
  return problems;
}

/** The anchors a Markdown file has, as GitHub makes them from its headings, and its `<a id>`s. */
export function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  const text = markdown.replace(/^(```|~~~)[\s\S]*?^\1/gm, '');
  for (const [, heading] of text.matchAll(/^#{1,6} +(.+?)\s*$/gm)) {
    const words = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase();
    const slug = words.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let unique = slug;
    for (let n = 1; found.has(unique); n++) unique = `${slug}-${n}`;
    found.add(unique);
  }
  for (const [, id] of text.matchAll(/<a id="([^"]+)">/g)) found.add(id);
  return found;
}

/**
 * Links in the docs, and paths of docs in code comments, that lead nowhere: a missing file, or a missing
 * heading in a doc. `docs` and `code` are texts by path from the repository's root; `exists` answers for any path.
 */
export function linkProblems(docs: ReadonlyMap<string, string>, code: ReadonlyMap<string, string>, exists: (path: string) => boolean): string[] {
  const problems: string[] = [];
  const known = new Map([...docs].map(([path, text]) => [path, anchors(text)]));
  const check = (from: string, link: string, path: string, anchor: string | undefined) => {
    if (!docs.has(path) && !exists(path)) problems.push(`${from}: ${link} leads to no file`);
    else if (anchor && known.has(path) && !known.get(path)!.has(anchor)) problems.push(`${from}: ${link} leads to no heading`);
  };
  for (const [from, text] of docs) {
    // Not in code, where `[text](url)` is an example.
    const prose = text.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').replace(/`[^`\n]*`/g, '');
    for (const [, target] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue; // http:, mailto:
      const [path, anchor] = target.split('#');
      check(from, target, path ? posix.normalize(posix.join(posix.dirname(from), path)) : from, anchor);
    }
  }
  for (const [from, text] of code) {
    for (const [link, path, anchor] of text.matchAll(/\b(docs\/[\w/-]+\.md)(?:#([\p{L}\p{N}_-]+))?/gu)) check(from, link, path, anchor);
  }
  return problems;
}
