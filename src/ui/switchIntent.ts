// Whether a requested switch of the center still stands. A switch saves and reads before it happens,
// and meanwhile the user can ask for another one, or type. No React: tests/switchIntent.test.ts.

export class SwitchIntent {
  /** Moves on with every request, and every edit that calls one off. */
  private count = 0;
  /** What the newest request will open in the center's editor, if anything. */
  private opening: string | null = null;

  /** A new request: only the last one counts. The returned check says whether this one still stands. */
  ask(opening: string | null = null): () => boolean {
    this.opening = opening;
    const asked = ++this.count;
    return () => asked === this.count;
  }

  /** An edit in the center, which keeps the view. */
  typed = (): void => {
    this.count++;
  };

  /** An edit in the Inspector keeps the view only if the switch would open that one in the editor. */
  typedInInspector = (id: string): void => {
    if (id !== this.opening) return;
    this.opening = null;
    this.count++;
  };

  /** For opening a note: typing in the center, which is in another one, doesn't call that off. */
  stillOpening(id: string): boolean {
    return this.opening === id;
  }
}
