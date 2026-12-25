// Which rows of the entity list are drawn (src/list/visibleRows.ts).

import { describe, expect, test } from 'bun:test';
import { OVERSCAN, ROW_HEIGHT, visibleRows } from '../src/list/visibleRows';

const height = ROW_HEIGHT * 10;
const span = (rows: number[]) => [rows[0], rows.at(-1), rows.length];

describe('the rows drawn of a long list', () => {
  test('a short list is drawn whole', () => {
    expect(visibleRows(0, { top: 0, height }, -1)).toEqual([]);
    expect(visibleRows(3, { top: 0, height }, -1)).toEqual([0, 1, 2]);
  });

  test('a long one: the rows in view and 8 beyond each edge, wherever it is scrolled', () => {
    expect(span(visibleRows(10_000, { top: 0, height }, -1))).toEqual([0, 18, 19]);
    expect(span(visibleRows(10_000, { top: 500, height }, -1))).toEqual([492, 518, 27]);
    expect(span(visibleRows(10_000, { top: 9_990, height }, -1))).toEqual([9_981, 9_999, 19]);
  });

  test('scrolled past the end (the list just got shorter): its last rows, never nothing', () => {
    expect(span(visibleRows(30, { top: 9_000, height }, -1))).toEqual([11, 29, 19]);
    expect(visibleRows(1, { top: 9_000, height }, -1)).toEqual([0]);
  });

  test('the focused row is drawn too, with 8 rows on each side, once, in their place', () => {
    expect(visibleRows(10_000, { top: 500, height }, 3).slice(0, 13)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 492]);
    expect(visibleRows(10_000, { top: 500, height }, 9_000).slice(-18)).toEqual([518, ...Array.from({ length: 17 }, (_, i) => 8_992 + i)]);
    expect(span(visibleRows(10_000, { top: 500, height }, 505))).toEqual([492, 518, 27]);
    expect(span(visibleRows(10_000, { top: 500, height }, 525))).toEqual([492, 533, 42]);
    expect(span(visibleRows(5, { top: 0, height }, 9))).toEqual([0, 4, 5]);
  });

  test('wherever the list is scrolled, Tab and Shift+Tab from the focused row find the next rows drawn (I-20)', () => {
    for (const count of [1, 2, 30, 1_000]) {
      for (const top of [0, 5, 40, 500, 990, 5_000]) {
        for (let pinned = -1; pinned < count; pinned += count > 100 ? 37 : 1) {
          const rows = visibleRows(count, { top, height }, pinned);
          expect(rows).toEqual([...new Set(rows)].sort((a, b) => a - b));
          expect(rows.every((row) => row >= 0 && row < count)).toBe(true);
          for (let step = -OVERSCAN; step <= OVERSCAN && pinned >= 0; step++) {
            const row = pinned + step;
            if (row >= 0 && row < count) expect(rows, `row ${row} beside ${pinned}, scrolled to ${top}`).toContain(row);
          }
        }
      }
    }
  });
});
