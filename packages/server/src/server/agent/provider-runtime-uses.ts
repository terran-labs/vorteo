/**
 * Counts every call on a provider session, and on the service objects it exposes or returns, as a
 * use of its runtime: started before the call, pending until the call's promise settles or its
 * async iterator finishes or is closed. A provider can start, restart or replace its process from
 * any of these calls, and a stop answer belongs only to the process that gave it, so an idle
 * release that sees a use start or still pending must not stop the session.
 *
 * A Proxy rather than a decorator class, because a decorator forwards only the methods it names:
 * provider-specific methods, nested objects such as `goals` and objects returned by a call, such
 * as an out-of-band command handler, would escape it. Every method runs with the raw object as
 * `this`, so private fields and getters behave as without the proxy; wrappers are cached per
 * object and property, so a method read twice is the same function; the call's own promise is
 * returned, so no await or microtask is added.
 */

/**
 * Returns the function that marks this use settled; calling it more than once has no effect.
 * `method` names a method called on the session itself; it is absent for a call on an object the
 * session exposes or returns and for a step of a history stream.
 */
export type BeginRuntimeUse = (method?: string) => () => void;

interface CachedMethod {
  original: (...args: unknown[]) => unknown;
  wrapped: (...args: unknown[]) => unknown;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> & AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { next?: unknown }).next === "function" &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

/** JavaScript's own value objects; wrapping them would break their internal-slot checks. */
function isBuiltInValue(value: object): boolean {
  return (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof Error ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof URL ||
    value instanceof URLSearchParams ||
    value instanceof AbortSignal ||
    value instanceof AbortController
  );
}

/** An object with methods of its own, such as a class instance or a handler; not plain data. */
function isServiceObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (isThenable(value) || isAsyncIterator(value) || isBuiltInValue(value)) return false;
  for (
    let level: object | null = value;
    level && level !== Object.prototype;
    level = Object.getPrototypeOf(level) as object | null
  ) {
    for (const key of Object.getOwnPropertyNames(level)) {
      if (key === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(level, key);
      if (descriptor && "value" in descriptor && typeof descriptor.value === "function")
        return true;
    }
  }
  return false;
}

function settleWith(result: PromiseLike<unknown>, end: () => void): void {
  result.then(end, end);
}

/**
 * Pending from the first next, return or throw until a step reports done, rejects or throws, so an
 * iterator that is created and never consumed holds nothing.
 */
function countIterator(
  iterator: AsyncIterator<unknown> & AsyncIterable<unknown>,
  begin: BeginRuntimeUse,
): AsyncIterator<unknown> & AsyncIterable<unknown> {
  let end: (() => void) | undefined;
  function step(take: () => Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown>> {
    end ??= begin();
    const finish = end;
    let result: Promise<IteratorResult<unknown>>;
    try {
      result = take();
    } catch (error) {
      finish();
      throw error;
    }
    result.then((outcome) => (outcome.done ? finish() : undefined), finish);
    return result;
  }
  const counted: AsyncIterator<unknown> & AsyncIterable<unknown> = {
    next: (...args: [] | [unknown]) => step(() => iterator.next(...args)),
    return(value?: unknown) {
      const { return: close } = iterator;
      if (!close) {
        end?.();
        return Promise.resolve({ done: true as const, value });
      }
      return step(() => close.call(iterator, value));
    },
    throw(error?: unknown) {
      const { throw: fail } = iterator;
      if (!fail) {
        end?.();
        return Promise.reject(error);
      }
      return step(() => fail.call(iterator, error));
    },
    [Symbol.asyncIterator]() {
      return counted;
    },
  };
  return counted;
}

/** Calls the method with the raw object as `this`, counting the call unless it is exempt. */
function callCounted(
  target: object,
  method: (...args: unknown[]) => unknown,
  args: unknown[],
  begin: BeginRuntimeUse,
  wrap: (value: object) => object,
  name?: string,
): unknown {
  const end = begin(name);
  let result: unknown;
  try {
    result = Reflect.apply(method, target, args);
  } catch (error) {
    end();
    throw error;
  }
  if (isThenable(result)) {
    settleWith(result, end);
    return result;
  }
  if (isAsyncIterator(result)) {
    end();
    return countIterator(result, begin);
  }
  end();
  return isServiceObject(result) ? wrap(result) : result;
}

/**
 * Returns a counting view of `target`. Calls of the named top-level methods are not counted: they
 * are reads the idle check itself makes and cannot start or replace a process.
 */
export function countRuntimeUses<T extends object>(
  target: T,
  begin: BeginRuntimeUse,
  exempt: ReadonlySet<PropertyKey>,
): T {
  const views = new WeakMap<object, object>();
  const methods = new WeakMap<object, Map<PropertyKey, CachedMethod>>();

  function view(object: object, topLevel: boolean): object {
    const existing = views.get(object);
    if (existing) return existing;
    // An empty stand-in carries the prototype, so a read-only property of the provider's object
    // can still be answered with a counting view: proxy invariants apply to the stand-in.
    const standIn = Object.create(Object.getPrototypeOf(object) as object | null) as object;
    const proxy = new Proxy(standIn, {
      get(_standIn, property) {
        const value: unknown = Reflect.get(object, property, object);
        if (typeof property === "symbol") return value;
        if (typeof value === "function")
          return method(object, property, value as (...args: unknown[]) => unknown, topLevel);
        return isServiceObject(value) ? view(value, false) : value;
      },
      set: (_standIn, property, value) => Reflect.set(object, property, value, object),
      has: (_standIn, property) => Reflect.has(object, property),
      deleteProperty: (_standIn, property) => Reflect.deleteProperty(object, property),
      defineProperty: (_standIn, property, descriptor) =>
        Reflect.defineProperty(object, property, descriptor),
      ownKeys: () => Reflect.ownKeys(object),
      getOwnPropertyDescriptor(_standIn, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(object, property);
        return descriptor && { ...descriptor, configurable: true };
      },
      getPrototypeOf: () => Reflect.getPrototypeOf(object),
    });
    views.set(object, proxy);
    return proxy;
  }

  function method(
    raw: object,
    property: PropertyKey,
    original: (...args: unknown[]) => unknown,
    topLevel: boolean,
  ): unknown {
    let cache = methods.get(raw);
    if (!cache) {
      cache = new Map();
      methods.set(raw, cache);
    }
    const cached = cache.get(property);
    if (cached?.original === original) return cached.wrapped;
    const counts = !(topLevel && exempt.has(property));
    const name = topLevel && typeof property === "string" ? property : undefined;
    const wrapped = counts
      ? (...args: unknown[]) =>
          callCounted(raw, original, args, begin, (value) => view(value, false), name)
      : (...args: unknown[]) => Reflect.apply(original, raw, args);
    cache.set(property, { original, wrapped });
    return wrapped;
  }

  return view(target, true) as T;
}
