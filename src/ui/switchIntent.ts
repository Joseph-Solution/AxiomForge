// Whether a request to switch the view, or for an entity, still stands. It saves and reads before it happens,
// and meanwhile the user can ask for something else, or type. No React: tests/switchIntent.test.ts.

export class SwitchIntent {
  /** The newest switch of the view, while it stands. */
  private view: object | null = null;
  /** The newest request for an entity, while it stands. `opens`: it switches the view too. */
  private entity: { id: string | null; opens: boolean } | null = null;

  /**
   * A switch of the view (null), or an entity opened in a view (its id; '' for a new one, which has none yet).
   * Only the last one counts. The returned check says whether this one still stands.
   */
  ask(opens: string | null = null): () => boolean {
    if (opens !== null) return this.askFor(opens, true);
    if (this.entity?.opens) this.entity = null;
    const request = (this.view = {});
    return () => this.view === request;
  }

  /** An entity selected where it is shown: it replaces an older request for an entity, not a switch of the view. */
  select(id: string): () => boolean {
    return this.askFor(id, false);
  }

  /** `ids` are deleted or purged; none given: the graph changed under every request (undo, redo, restore). */
  gone(ids?: readonly string[]): void {
    if (!ids || (this.entity?.id != null && ids.includes(this.entity.id))) this.entity = null;
  }

  private askFor(id: string, opens: boolean): () => boolean {
    if (opens) this.view = null;
    const request = (this.entity = { id, opens });
    return () => this.entity === request;
  }

  /** An edit in the center: calls off a switch of the view. An entity asked for goes ahead: the edit is in another one. */
  typed = (): void => {
    this.view = null;
  };

  /** An edit in the Inspector, in `id`: calls off a switch of the view, and a request for `id`. */
  typedInInspector = (id: string): void => {
    this.view = null;
    if (this.entity?.id === id) this.entity = null;
  };
}
