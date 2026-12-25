// When to load again what a view shows, as the graph changes (useGraphQuery). No React: unit-tested
// in tests/reloader.test.ts.

export const RELOAD_DEBOUNCE_MS = 30;

export interface ReloaderOptions<T> {
  load: () => Promise<T>;
  publish: (data: T) => void;
  onError: (error: unknown) => void;
  delayMs?: number;
}

/**
 * Loads once on creation, then (debounced) after every `changed()`. One load runs at a time: a title
 * saves on every keystroke, and starting a load for each made slow ones pile up and slow each other
 * down. A change during a load makes it outdated: its data or its error is dropped, and one more
 * load follows it.
 */
export class Reloader<T> {
  private readonly options: ReloaderOptions<T>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loading = false;
  private outdated = false;
  private stopped = false;

  constructor(options: ReloaderOptions<T>) {
    this.options = options;
    void this.run();
  }

  changed(): void {
    if (this.stopped) return;
    this.outdated = true;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.loading) void this.run(); // else the running load starts the next one when it ends
    }, this.options.delayMs ?? RELOAD_DEBOUNCE_MS);
  }

  private async run(): Promise<void> {
    const { load, publish, onError } = this.options;
    this.loading = true;
    this.outdated = false;
    let deliver: () => void;
    try {
      const data = await load();
      deliver = () => publish(data);
    } catch (error) {
      deliver = () => onError(error);
    }
    this.loading = false;
    if (this.stopped) return;
    if (!this.outdated) deliver();
    else if (!this.timer) void this.run(); // the debounce already passed
  }
}
