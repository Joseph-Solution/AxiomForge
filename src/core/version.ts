// Body versions: a short, stable token for one exact body string, so a save can say which version it
// was made from without carrying whole copies (docs/architecture/store-api.md#stale-saves).

/**
 * The version of a body: its length and a 53-bit hash (cyrb53) of its UTF-16 code units. Equal
 * bodies always share a version; different ones practically never do.
 */
export function contentVersion(content: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${content.length.toString(36)}.${hash.toString(36)}`;
}
