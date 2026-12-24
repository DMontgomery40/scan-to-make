/** A printer MCP operation cannot start while its install is being updated. */
export class PrinterUpdatingError extends Error {
  constructor(message = "The printer's software is updating. Try again in a minute.") { super(message); this.name = 'PrinterUpdatingError'; }
}

/**
 * PRD §8.10: one admission point for prints, design/cleanup passes, and MCP updates. A print holds its printer from
 * admission until its dispatch ends (the project's `printing` state covers the monitored part after that);
 * design passes hold only their selected destination (or `current` when none is configured) through cleanup so
 * updates to another MCP package do not wait on unrelated passes. An update marks every printer sharing its install
 * before checking for prints, so neither kind of work can slip in under it.
 */
export class PrintGate {
  #restartUntil = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Reserve the gap between the Mac's last idle check and stopping the agent.
   * A failed or cancelled restart releases itself without a second request. */
  prepareRestart(): boolean {
    if (this.busy()) return false;
    this.#restartUntil = this.now() + 20_000;
    return true;
  }

  restarting(): boolean { return this.now() < this.#restartUntil; }

  readonly #holds = new Map<string, number>();
  readonly #updating = new Set<string>();

  /** Admit all the installs a single operation uses, or leave every count untouched. */
  hold(destinationId: string, ...related: string[]): () => void {
    const ids = new Set([destinationId, ...related]);
    if (this.restarting()) throw new PrinterUpdatingError('Counterpart is restarting. Try again in a moment.');
    for (const id of ids) if (this.#updating.has(id)) throw new PrinterUpdatingError();
    for (const id of ids) this.#holds.set(id, (this.#holds.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const left = (this.#holds.get(id) ?? 1) - 1;
        if (left > 0) this.#holds.set(id, left); else this.#holds.delete(id);
      }
    };
  }
  held(destinationId: string): boolean { return (this.#holds.get(destinationId) ?? 0) > 0; }
  updating(destinationId: string): boolean { return this.#updating.has(destinationId); }
  /** MCP work admitted on any printer now (a send, a slice, a design pass, an answer), not counting update marks. */
  holding(): boolean { return this.#holds.size > 0; }
  /** Any MCP work admitted anywhere (a send, a slice, a design pass, an answer), or any printer marked as updating. */
  busy(): boolean { return this.#holds.size > 0 || this.#updating.size > 0; }

  /** Marks these printers as updating, unless admitted MCP work holds one now. */
  beginUpdate(destinationIds: string[]): boolean {
    if (this.restarting() || destinationIds.some(id => this.held(id) || this.#updating.has(id))) return false;
    for (const id of destinationIds) this.#updating.add(id);
    return true;
  }
  endUpdate(destinationIds: string[]): void { for (const id of destinationIds) this.#updating.delete(id); }
}
