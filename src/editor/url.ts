/** Accepts http(s)/mailto URLs as-is and bare domains (example.com/path) as https; else null. */
export function normalizeUrl(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (/^(https?:|mailto:)/i.test(value)) return value;
  if (/^[\w.-]+\.[a-z]{2,}([/?#].*)?$/i.test(value)) return `https://${value}`;
  return null;
}

/** The modifier that opens a link (a chip's note, a web link's page): ⌘ on Apple, else Ctrl. */
export const OPEN_KEY =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * The URL a web link in a note may open, or null. Only absolute http(s) and mailto URLs: never
 * `javascript:`, `file:`, `data:` or a relative path, which would run or navigate inside the app.
 * See docs/architecture/linking.md (Web links).
 */
export function openableUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return null; // relative or malformed
  }
  return OPENABLE_PROTOCOLS.has(url.protocol) ? url.href : null;
}

export interface LinkClick {
  /** The `href` of the `<a>` under the pointer, or null when the click wasn't on a web link. */
  href: string | null;
  ctrlKey: boolean;
  metaKey: boolean;
}

/** What a click on a web link opens: Ctrl/⌘-click opens it; a plain click only edits. */
export function linkToOpen(click: LinkClick): string | null {
  if (!click.ctrlKey && !click.metaKey) return null;
  return openableUrl(click.href);
}
