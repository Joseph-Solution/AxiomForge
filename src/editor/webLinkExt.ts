// Ctrl/⌘-click opens a web link in a note, as it opens a `[[ ]]` chip's note. A plain click only
// places the cursor (the Link mark keeps openOnClick off). The page opens with window.open: a new tab
// in a browser; in the desktop app the shell sends it to the user's browser (on_new_window).
// See docs/architecture/linking.md (Web links) and docs/architecture/desktop-shell.md.

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { linkToOpen } from './url';

export interface WebLinkOpenOptions {
  /** Opens the URL. Default: window.open in a new browsing context, without an opener. */
  open: (url: string) => void;
}

export const WebLinkOpen = Extension.create<WebLinkOpenOptions>({
  name: 'webLinkOpen',

  addOptions() {
    return {
      open: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin({
        key: new PluginKey('axiomforgeWebLinkOpen'),
        props: {
          handleDOMEvents: {
            click: (view, event) => {
              const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
              if (!anchor || !view.dom.contains(anchor)) return false;
              const url = linkToOpen({ href: anchor.getAttribute('href'), ctrlKey: event.ctrlKey, metaKey: event.metaKey });
              if (!url) return false;
              // Ours alone: the webview must not also follow or open the link itself.
              event.preventDefault();
              options.open(url);
              return true;
            },
          },
        },
      }),
    ];
  },
});
