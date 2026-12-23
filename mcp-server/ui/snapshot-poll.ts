import { SNAPSHOT_IDLE_MAX_MS, UI_REFRESH_MS } from "../src/ui/contract.js";

const IDLE_DELAYS = [UI_REFRESH_MS, 1_600, 3_200, SNAPSHOT_IDLE_MAX_MS] as const;

export interface SnapshotPollReply {
  readonly version?: string;
  readonly unchanged?: boolean;
  readonly nextRefreshMs?: number;
}

/** Scheduler state for one mounted MCP App view; independent of timers and DOM. */
export class SnapshotPolling {
  version: string | undefined;
  private idleRounds = 0;
  private failures = 0;
  private deadline: number | undefined;
  private interacted = false;

  reset(): void {
    this.version = undefined;
    this.idleRounds = this.failures = 0;
    this.deadline = undefined;
    this.interacted = false;
  }

  activate(): void {
    this.idleRounds = this.failures = 0;
    this.interacted = true;
  }

  success(reply: SnapshotPollReply, requestStartedAt = Date.now()): void {
    this.version = reply.version;
    this.failures = 0;
    this.idleRounds = reply.unchanged === true && !this.interacted
      ? Math.min(this.idleRounds + 1, IDLE_DELAYS.length - 1) : 0;
    this.interacted = false;
    // Charge the full request time so a delayed reply cannot overrun a server deadline.
    this.deadline = reply.nextRefreshMs === undefined ? undefined : requestStartedAt + reply.nextRefreshMs;
  }

  failure(): void {
    this.idleRounds = 0;
    this.failures++;
    this.version = undefined;
    this.deadline = undefined; // The last success cannot cap retries after losing its version.
  }

  delay(now = Date.now()): number {
    const base = this.failures === 0 ? IDLE_DELAYS[this.idleRounds]!
      : Math.min(6_000, 1_200 * 2 ** (this.failures - 1));
    if (this.deadline === undefined) return base;
    const remaining = this.deadline - now;
    // Revalidate once at the foreground cadence when a deadline has already
    // passed in flight or while the tab was suspended; do not spin at zero.
    if (remaining <= 0) return UI_REFRESH_MS;
    return Math.min(base, remaining);
  }
}
