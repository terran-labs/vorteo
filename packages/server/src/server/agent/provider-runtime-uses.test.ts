import { describe, expect, test } from "vitest";
import { countRuntimeUses } from "./provider-runtime-uses.js";

function counter() {
  const state = { started: 0, pending: 0 };
  const begin = () => {
    state.started += 1;
    state.pending += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      state.pending -= 1;
    };
  };
  return { state, begin };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class Goals {
  reads = 0;
  get state() {
    return { goal: null };
  }
  async read() {
    this.reads += 1;
    return this.state;
  }
}

class FakeSession {
  declare readonly frozenGoals: Goals;
  constructor() {
    // A read-only, non-configurable property, as a provider may define its goals.
    Object.defineProperty(this, "frozenGoals", { value: new Goals(), writable: false });
  }
  readonly id = "session-1";
  readonly capabilities = { supportsStreaming: true };
  readonly goals = new Goals();
  #secret = "raw";
  closed = false;
  answer = deferred<boolean>();
  history: string[] = ["a", "b"];

  secret() {
    return this.#secret;
  }
  async close() {
    this.closed = true;
  }
  canStopRuntime() {
    return this.answer.promise;
  }
  failNow(): never {
    throw new Error("sync failure");
  }
  async failLater(): Promise<void> {
    throw new Error("async failure");
  }
  handler() {
    return { run: async () => "ran" };
  }
  async *streamHistory() {
    for (const item of this.history) yield item;
  }
  createdAt = new Date("2026-12-20T00:00:00Z");
  builtIns = {
    map: new Map([["a", 1]]),
    set: new Set(["a"]),
    pattern: /idle/,
    error: new Error("kept"),
    bytes: new Uint8Array(2),
    address: new URL("https://example.test/"),
    signal: new AbortController().signal,
  };
  stamp() {
    return this.createdAt;
  }
  /** A hand-written iterator whose next throws before returning a promise. */
  brokenIterator() {
    const iterator = {
      next(): Promise<IteratorResult<string>> {
        throw new Error("iterator broke");
      },
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };
    return iterator;
  }
  /** A hand-written iterator whose return() does not finish it, as a generator yielding in finally. */
  stubbornIterator() {
    let finished = false;
    const iterator = {
      next: async (): Promise<IteratorResult<string>> =>
        finished ? { done: true, value: undefined } : { done: false, value: "a" },
      return: async (): Promise<IteratorResult<string>> => {
        finished = true;
        return { done: false, value: "cleanup" };
      },
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };
    return iterator;
  }
}

function counted(session = new FakeSession()) {
  const { state, begin } = counter();
  const view = countRuntimeUses(session, begin, new Set(["canStopRuntime"]));
  return { session, view, state };
}

describe("countRuntimeUses", () => {
  test("a method the boundary does not know is counted, pending until it settles", async () => {
    const { session, view, state } = counted();
    const extra = deferred<string>();
    Object.assign(session, { addedLater: () => extra.promise });
    const call = (view as unknown as { addedLater: () => Promise<string> }).addedLater();
    expect(state).toEqual({ started: 1, pending: 1 });
    extra.resolve("done");
    expect(await call).toBe("done");
    expect(state).toEqual({ started: 1, pending: 0 });
  });

  test("a call on a nested service object such as goals is counted", async () => {
    const { session, view, state } = counted();
    const read = view.goals.read();
    expect(state).toEqual({ started: 1, pending: 1 });
    await read;
    expect(state.pending).toBe(0);
    expect(session.goals.reads).toBe(1);
    expect(view.goals.state).toEqual({ goal: null });
    expect(state.started).toBe(1);
    await view.frozenGoals.read();
    expect(state).toEqual({ started: 2, pending: 0 });
  });

  test("an object a call returns, such as a command handler, counts its own calls", async () => {
    const { view, state } = counted();
    const handler = view.handler();
    expect(state).toEqual({ started: 1, pending: 0 });
    const run = handler.run();
    expect(state).toEqual({ started: 2, pending: 1 });
    expect(await run).toBe("ran");
    expect(state.pending).toBe(0);
  });

  test("an async iterator stays pending until it is done", async () => {
    const { view, state } = counted();
    const seen: string[] = [];
    const history = view.streamHistory();
    expect(state).toEqual({ started: 1, pending: 0 });
    for await (const item of history) {
      seen.push(item);
      expect(state.pending).toBe(1);
    }
    expect(seen).toEqual(["a", "b"]);
    expect(state.pending).toBe(0);
  });

  test("an async iterator closed early stops being pending", async () => {
    const { view, state } = counted();
    for await (const item of view.streamHistory()) {
      expect(item).toBe("a");
      break;
    }
    // The call counts once, and consuming the iterator counts again.
    expect(state).toEqual({ started: 2, pending: 0 });
  });

  test("an async iterator that is created but never consumed holds nothing pending", () => {
    const { view, state } = counted();
    view.streamHistory();
    expect(state).toEqual({ started: 1, pending: 0 });
  });

  test("an async iterator whose next throws synchronously is no longer pending", () => {
    const { view, state } = counted();
    const iterator = view.brokenIterator();
    expect(() => iterator.next()).toThrow("iterator broke");
    expect(state.pending).toBe(0);
  });

  test("an async iterator whose return does not finish it stays pending until it is done", async () => {
    const { view, state } = counted();
    const iterator = view.stubbornIterator();
    await iterator.next();
    expect(state.pending).toBe(1);
    expect(await iterator.return()).toEqual({ done: false, value: "cleanup" });
    expect(state.pending).toBe(1);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(state.pending).toBe(0);
  });

  test("built-in values such as dates, maps and signals are never wrapped", () => {
    const { session, view } = counted();
    expect(view.createdAt).toBe(session.createdAt);
    expect(view.stamp()).toBe(session.createdAt);
    expect(view.builtIns).toBe(session.builtIns);
    for (const value of Object.values(session.builtIns)) {
      const viaView = countRuntimeUses({ value }, () => () => {}, new Set()).value;
      expect(viaView).toBe(value);
    }
  });

  test("an exempt read is not counted", async () => {
    const { view, state, session } = counted();
    const answer = view.canStopRuntime();
    session.answer.resolve(true);
    expect(await answer).toBe(true);
    expect(state).toEqual({ started: 0, pending: 0 });
  });

  test("plain reads, identity and this are those of the provider's own object", () => {
    const { session, view, state } = counted();
    expect(view.id).toBe("session-1");
    expect(view.capabilities).toBe(session.capabilities);
    expect(view.history).toBe(session.history);
    expect(view.close).toBe(view.close);
    expect(view.goals).toBe(view.goals);
    expect(view.secret()).toBe("raw");
    expect(view).toBeInstanceOf(FakeSession);
    expect(state.started).toBe(1);
  });

  test("a call that throws or rejects is no longer pending and still fails", async () => {
    const { view, state } = counted();
    expect(() => view.failNow()).toThrow("sync failure");
    expect(state).toEqual({ started: 1, pending: 0 });
    await expect(view.failLater()).rejects.toThrow("async failure");
    expect(state).toEqual({ started: 2, pending: 0 });
  });

  test("a call returns the provider's own promise, with no added step", async () => {
    const { session, view } = counted();
    const original = deferred<void>();
    Object.assign(session, { wait: () => original.promise });
    expect((view as unknown as { wait: () => Promise<void> }).wait()).toBe(original.promise);
  });
});
