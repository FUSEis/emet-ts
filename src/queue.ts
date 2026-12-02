/** The send queue: builds and sends finished turns one at a time, off the call that finished them. */
import { type DeliveryResult, newResult } from "./delivery.js";
import { log } from "./log.js";
import type { CapturedTurn } from "./turn.js";

export const MAX_QUEUED_TURNS = 1000;

/** Builds and sends one turn; null when there is nothing to report. */
export type Handle = (captured: CapturedTurn) => Promise<DeliveryResult | null>;

export class SendQueue {
  private readonly queue: CapturedTurn[] = [];
  private readonly maxQueued: number;
  private running = false;
  private delivering = false;
  private idle: (() => void)[] = [];

  constructor(
    private readonly handle: Handle,
    private readonly deliver: (result: DeliveryResult) => void,
    { maxQueued = MAX_QUEUED_TURNS } = {},
  ) {
    this.maxQueued = maxQueued;
  }

  /** Queues a finished turn. Returns "" when queued, or the reason it was dropped. Never throws. */
  submit(captured: CapturedTurn): "" | "queue_full" {
    if (this.queue.length >= this.maxQueued) {
      log.warn(`Emet dropped a turn: ${this.maxQueued} turns are already waiting to be sent`);
      return "queue_full";
    }
    this.queue.push(captured);
    if (!this.running) {
      this.running = true;
      // Started on a later task, so the span's end() returns before anything is built
      setImmediate(() => void this.drain());
    }
    return "";
  }

  /** Whether the caller is inside onDelivery, where waiting for the queue would wait for itself. */
  inDelivery(): boolean {
    return this.delivering;
  }

  /**
   * Resolves true once every queued turn has been sent and reported, or false at the timeout. Called from onDelivery
   * it resolves false at once, since the queue cannot finish while it waits for onDelivery to return.
   */
  flush(timeoutMs: number): Promise<boolean> {
    if (this.delivering) return Promise.resolve(false);
    if (!this.running) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(
        () => {
          this.idle = this.idle.filter((waiter) => waiter !== done);
          resolve(false);
        },
        Math.max(0, timeoutMs),
      );
      this.idle.push(done);
    });
  }

  private async drain(): Promise<void> {
    for (let captured = this.queue.shift(); captured; captured = this.queue.shift()) {
      let result: DeliveryResult | null;
      try {
        result = await this.handle(captured);
      } catch (error) {
        log.error("Emet failed to send a turn", error);
        result = newResult("stopped", "sdk_error");
      }
      if (!result) continue;
      this.delivering = true;
      try {
        this.deliver(result);
      } catch (error) {
        log.error("Emet failed to report a turn", error);
      } finally {
        this.delivering = false;
      }
    }
    this.running = false;
    const waiters = this.idle;
    this.idle = [];
    for (const waiter of waiters) waiter();
  }
}
