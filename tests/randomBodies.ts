// Random editor bodies, full of what Markdown could misread, for the Markdown tests.

import type { JSONNode } from '../src/core/tiptap';

export const t = (text: string, ...marks: string[]): JSONNode => ({
  type: 'text',
  text,
  ...(marks.length ? { marks: marks.map((type) => (type === 'link' ? { type, attrs: { href: 'https://e.org/a_(b)?x=1&amp;y' } } : { type })) } : {}),
});
export const node = (type: string, content: JSONNode[] = [], attrs: Record<string, unknown> = {}): JSONNode => ({ type, attrs, content });
export const br: JSONNode = { type: 'hardBreak' };
export const doc = (...content: JSONNode[]): JSONNode => ({ type: 'doc', content });

// A small seeded generator (mulberry32): the same bodies on every run.
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
export const BITS = ('a|b1|word|中文|。|“|é|😀|€|1|.|)|(|,|"|:| | |  |\t|*|**|_|__|~|~~|`|``|[|]|[[|]]|[ ] |](x)|<|<b>|</b>|>|> |#|# |## |-|- |+ |--|---|=|==|===|' +
  '1. |2) |!|![|$|$$|%|%%|\\|\\\\|&|&amp;|&#35;|^|^id| ^id|https://a.b/c_d|<!--|\n|{|}|/|;').split('|').concat('|', ' | ');
const MARK_SETS = [[], [], [], [], ['bold'], ['italic'], ['strike'], ['underline'], ['code'], ['link'], ['bold', 'italic'], ['bold', 'strike'], ['italic', 'strike'],
  ['link', 'bold'], ['link', 'code'], ['bold', 'italic', 'strike', 'underline']];

export function randomPicker(seed: number) {
  const next = random(seed);
  return {
    next,
    pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)],
    times: <T,>(max: number, make: () => T, min = 0): T[] => Array.from({ length: min + Math.floor(next() * (max - min + 1)) }, make),
  };
}

export function randomBody(seed: number, size: number): JSONNode {
  const { next, pick, times } = randomPicker(seed);
  const text = (marks: string[]) => {
    const joined = times(4, () => pick(BITS), 1).join('');
    return t(marks.includes('code') ? joined.replace(/\n/g, ' ') : joined, ...marks);
  };
  const inline = () => times(size, () => (next() < 0.08 ? br : text(pick(MARK_SETS))));
  const block = (depth: number): JSONNode => {
    const kind = next();
    if (depth === 0 || kind < 0.45) return node('paragraph', inline());
    if (kind < 0.52) return node('heading', inline().filter((n) => n !== br && !n.text!.includes('\n')), { level: pick([1, 2, 3, 6]) });
    if (kind < 0.58) return node('codeBlock', [t(times(6, () => pick(BITS), 1).join(''))], { language: pick([null, 'ts', 'a`b c']) });
    if (kind < 0.62) return { type: 'horizontalRule' };
    const inner = () => times(2, () => block(depth - 1));
    if (kind < 0.7) return node('blockquote', [block(depth - 1), ...inner()]);
    const type = pick(['bulletList', 'orderedList', 'taskList']);
    return node(
      type,
      times(3, () => node(type === 'taskList' ? 'taskItem' : 'listItem', [node('paragraph', inline()), ...inner()], { checked: next() < 0.5 }), 1),
      { start: pick([1, 1, 7]) },
    );
  };
  return doc(...times(4, () => block(2), 1));
}
