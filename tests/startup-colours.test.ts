// The desktop window paints --bg before any CSS loads (src-tauri/src/main.rs), so the colour is written
// there too. This holds the two together. See docs/architecture/desktop-shell.md (First paint).

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');

/** `--bg` of the first rule after `start`. */
function cssBg(css: string, start: string): string {
  const at = css.indexOf(start);
  const found = at < 0 ? null : /^[^}]*?--bg:\s*(#[0-9a-f]{6})\s*;/i.exec(css.slice(at));
  if (!found) throw new Error(`no --bg after "${start}"`);
  return found[1].toLowerCase();
}

function rustColour(rust: string, name: string): string {
  const found = new RegExp(`const ${name}: Color = Color\\(0x(\\w{2}), 0x(\\w{2}), 0x(\\w{2}), 0xff\\);`, 'i').exec(rust);
  if (!found) throw new Error(`no opaque ${name}`);
  return `#${found.slice(1).join('')}`.toLowerCase();
}

function mismatches(css: string, rust: string): string[] {
  const light = rustColour(rust, 'BACKGROUND_LIGHT');
  const dark = rustColour(rust, 'BACKGROUND_DARK');
  const places: [string, string][] = [
    [':root {', light],
    ['@media (prefers-color-scheme: dark)', dark],
    [":root[data-theme='dark']", dark],
  ];
  return places.flatMap(([start, window]) => (cssBg(css, start) === window ? [] : [`${start} ${cssBg(css, start)}, the window ${window}`]));
}

const css = read('src/index.css');
const rust = read('src-tauri/src/main.rs');

test('the window’s first colour is --bg, in light and dark', () => {
  expect(mismatches(css, rust)).toEqual([]);
});

test('a colour changed in one place only is found', () => {
  expect(mismatches(css.replace('--bg: #f7f7f5', '--bg: #fafafa'), rust)).toEqual([':root { #fafafa, the window #f7f7f5']);
  expect(mismatches(css.replaceAll('--bg: #161615', '--bg: #101010'), rust)).toHaveLength(2);
  expect(mismatches(css, rust.replace('Color(0x16,', 'Color(0x17,'))).toHaveLength(2);
});
