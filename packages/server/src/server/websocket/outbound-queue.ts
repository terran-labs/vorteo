export type OutboundFramePriority = "control" | "normal";

interface OutboundQueueEntry {
  priority: OutboundFramePriority;
  frameBytes: number;
  send: () => void | Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * Per-socket prioritized outbound scheduler.
 *
 * Keeps at most one logical frame write in flight on the underlying socket at a
 * time so queued bulk responses stay in user space while high-priority control
 * frames (pong, server_info, hello.rejected) jump ahead of waiting normal frames.
 */
export class OutboundFrameQueue {
  private readonly controlQueue: OutboundQueueEntry[] = [];
  private readonly normalQueue: OutboundQueueEntry[] = [];
  private inFlight = false;
  private queuedBytes = 0;
  private activeBytes = 0;
  private closed = false;
  private closeError: Error | null = null;

  /** Bytes waiting in user space behind any currently active send. */
  get queuedByteLength(): number {
    return this.queuedBytes;
  }

  /** Bytes belonging to the currently in-flight frame, if any. */
  get activeByteLength(): number {
    return this.activeBytes;
  }

  get isDraining(): boolean {
    return this.inFlight;
  }

  enqueue(input: {
    priority: OutboundFramePriority;
    frameBytes: number;
    send: () => void | Promise<void>;
  }): Promise<void> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("Source is closed"));
    }

    return new Promise<void>((resolve, reject) => {
      const entry: OutboundQueueEntry = {
        priority: input.priority,
        frameBytes: input.frameBytes,
        send: input.send,
        resolve,
        reject,
      };
      if (input.priority === "control") {
        this.controlQueue.push(entry);
      } else {
        this.normalQueue.push(entry);
      }
      this.queuedBytes += entry.frameBytes;
      if (!this.inFlight) {
        this.drain();
      }
    });
  }

  dispose(error: Error = new Error("Source is closed")): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    const pending = [...this.controlQueue, ...this.normalQueue];
    this.controlQueue.length = 0;
    this.normalQueue.length = 0;
    this.queuedBytes = 0;
    for (const entry of pending) {
      entry.reject(error);
    }
  }

  private dequeueNext(): OutboundQueueEntry | undefined {
    const next = this.controlQueue.shift() ?? this.normalQueue.shift();
    if (!next) return undefined;
    this.queuedBytes = Math.max(0, this.queuedBytes - next.frameBytes);
    return next;
  }

  private drain(): void {
    while (!this.closed) {
      const entry = this.dequeueNext();
      if (!entry) {
        this.inFlight = false;
        this.activeBytes = 0;
        return;
      }

      this.inFlight = true;
      this.activeBytes = entry.frameBytes;
      let result: void | Promise<void>;
      try {
        result = entry.send();
      } catch (error) {
        this.activeBytes = 0;
        this.inFlight = false;
        entry.reject(error);
        continue;
      }

      if (result && typeof result.then === "function") {
        void result.then(
          () => {
            this.activeBytes = 0;
            this.inFlight = false;
            entry.resolve();
            if (!this.closed) {
              this.drain();
            }
            return undefined;
          },
          (error) => {
            this.activeBytes = 0;
            this.inFlight = false;
            entry.reject(error);
            if (!this.closed) {
              this.drain();
            }
            return undefined;
          },
        );
        return;
      }

      this.activeBytes = 0;
      this.inFlight = false;
      entry.resolve();
    }
  }
}
