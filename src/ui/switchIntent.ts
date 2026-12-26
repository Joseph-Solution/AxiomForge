// Whether a request to switch the view, or to open an entity, still stands. It saves and reads before it
// happens, and meanwhile the user can ask for something else, or type. No React: tests/switchIntent.test.ts.

export class SwitchIntent {
  /** The newest request, while it stands. `opens`: what it opens in the editor; null to switch the view. */
  private standing: { opens: string | null } | null = null;

  /** A new request: only the last one counts. The returned check says whether this one still stands. */
  ask(opens: string | null = null): () => boolean {
    const request = (this.standing = { opens });
    return () => this.standing === request;
  }

  /** An edit in the center: calls off a switch of the view. Opening goes ahead: the edit is in another entity. */
  typed = (): void => {
    if (this.standing?.opens === null) this.standing = null;
  };

  /** An edit in the Inspector, in `id`: calls off a switch of the view, and the opening of `id`. */
  typedInInspector = (id: string): void => {
    if ((this.standing?.opens ?? id) === id) this.standing = null;
  };
}
