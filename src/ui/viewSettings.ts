// The app's one writer of view settings (viewState.ts), over the app's store.

import { graphStore } from '../store';
import { SettingsWriter } from './viewState';

export const viewSettings = new SettingsWriter(graphStore);
