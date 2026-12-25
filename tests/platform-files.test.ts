// The text of a file picked for import: src/platform/files.ts (docs/architecture/markdown.md#import).
import { describe, expect, test } from 'bun:test';
import { decodeText } from '../src/platform/files';

const utf16 = (bom: number[], text: string, littleEndian: boolean) => {
  const bytes = [...bom];
  for (const unit of text.split('').map((c) => c.charCodeAt(0))) bytes.push(...(littleEndian ? [unit & 0xff, unit >> 8] : [unit >> 8, unit & 0xff]));
  return new Uint8Array(bytes);
};

describe('decodeText', () => {
  test('reads UTF-8, with or without its mark', () => {
    expect(decodeText(new TextEncoder().encode('# Café ✓'))).toBe('# Café ✓');
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe('a');
    expect(decodeText(new Uint8Array())).toBe('');
  });

  test('reads UTF-16 marked as such, in either byte order', () => {
    expect(decodeText(utf16([0xff, 0xfe], 'Café', true))).toBe('Café');
    expect(decodeText(utf16([0xfe, 0xff], 'Café', false))).toBe('Café');
  });

  test('refuses anything else rather than garble it', () => {
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBeNull(); // "café" in Latin-1
    expect(decodeText(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeNull(); // a JPEG
  });
});
