/**
 * The state of one hosting-check run (#3369), held outside React so the web
 * modal reads it during render (`useServerCardChecks`) instead of mirroring it
 * into component state.
 *
 * One run at a time: starting another, or cancelling, aborts the one in
 * flight, and a superseded run's result is dropped rather than overwriting the
 * newer one. The runner is injected, so this module knows nothing about which
 * fetch, probe or comparison a client uses.
 *
 * Browser-safe; no I/O of its own.
 */

import { TypedEventTarget } from "../../mcp/typedEventTarget.js";
import type { HostingCheckReport } from "./checks.js";

/** Where a run stands. Each change replaces the object, so it is a stable snapshot. */
export type HostingChecksState =
  | { status: "idle" }
  | { status: "running"; target: string }
  | { status: "done"; target: string; report: HostingCheckReport }
  | { status: "error"; target: string; message: string };

/** Runs the checks for `target`; rejects when `signal` aborts. */
export type HostingChecksRunner = (
  target: string,
  signal: AbortSignal,
) => Promise<HostingCheckReport>;

interface HostingChecksEvents {
  stateChange: HostingChecksState;
}

const IDLE: HostingChecksState = { status: "idle" };

/** The run store one modal reads. */
export class HostingChecksStore extends TypedEventTarget<HostingChecksEvents> {
  private state: HostingChecksState = IDLE;
  private controller: AbortController | undefined;
  private readonly runner: HostingChecksRunner;

  // Assigned by hand: `erasableSyntaxOnly` rules out parameter properties.
  constructor(runner: HostingChecksRunner) {
    super();
    this.runner = runner;
  }

  getState(): HostingChecksState {
    return this.state;
  }

  /**
   * Starts a run for `target`, aborting any run in flight. Settles when the run
   * does; its outcome is in the state, never a rejection.
   */
  async run(target: string): Promise<void> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.setState({ status: "running", target });
    try {
      const report = await this.runner(target, controller.signal);
      if (this.controller !== controller) return;
      this.setState({ status: "done", target, report });
    } catch (error) {
      if (this.controller !== controller) return;
      this.setState({
        status: "error",
        target,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }

  /** Runs the last target again; nothing to do when nothing has run. */
  rerun(): Promise<void> {
    return this.state.status === "idle"
      ? Promise.resolve()
      : this.run(this.state.target);
  }

  /** Aborts the run in flight, if any, and returns to idle. */
  reset(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.setState(IDLE);
  }

  private setState(state: HostingChecksState): void {
    this.state = state;
    this.dispatchTypedEvent("stateChange", state);
  }
}
