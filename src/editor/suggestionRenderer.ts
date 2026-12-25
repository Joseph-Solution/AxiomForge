// Glue between @tiptap/suggestion and the React SuggestionMenu popup.

import { ReactRenderer } from '@tiptap/react';
import { exitSuggestion, type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion';
import type { PluginKey } from '@tiptap/pm/state';
import { SuggestionMenu, type MenuItem, type SuggestionMenuHandle, type SuggestionMenuProps } from './SuggestionMenu';
import { SuggestionSelection } from './suggestionSelection';

/** Builds the `render` option of a Suggestion plugin that shows `SuggestionMenu`. */
export function createSuggestionRenderer<I>(options: {
  pluginKey: PluginKey;
  toMenuItem: (item: I) => MenuItem;
  emptyText?: string;
}): NonNullable<SuggestionOptions<I, I>['render']> {
  return () => {
    let renderer: ReactRenderer<SuggestionMenuHandle, SuggestionMenuProps> | null = null;
    let unmount: (() => void) | null = null;
    // Enter/Tab are answered from the plugin's newest props, not from what React last drew.
    const selection = new SuggestionSelection<I>((item) => options.toMenuItem(item).key);

    const toProps = (props: SuggestionProps<I, I>): SuggestionMenuProps => ({
      items: props.items.map(options.toMenuItem),
      onSelect: (index) => {
        const item = props.items[index];
        if (item !== undefined) props.command(item);
      },
      emptyText: options.emptyText ?? 'No results',
    });

    return {
      onStart: (props) => {
        selection.update(props);
        renderer = new ReactRenderer(SuggestionMenu, { props: toProps(props), editor: props.editor });
        unmount = props.mount(renderer.element as HTMLElement);
      },
      onUpdate: (props) => {
        selection.update(props);
        renderer?.updateProps(toProps(props));
      },
      onKeyDown: ({ event, view }) => {
        if (event.key === 'Escape') {
          exitSuggestion(view, options.pluginKey);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          return selection.confirm(renderer?.ref?.activeKey() ?? null);
        }
        selection.cancelPending();
        return renderer?.ref?.onKeyDown(event) ?? false;
      },
      onExit: () => {
        selection.reset();
        unmount?.();
        renderer?.destroy();
        renderer = null;
        unmount = null;
      },
    };
  };
}
