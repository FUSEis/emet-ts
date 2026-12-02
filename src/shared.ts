/**
 * State shared by every copy of the SDK in one process. A bundler may load the SDK more than once: Next.js puts one
 * copy in its instrumentation bundle and another in each route's. Module variables would then split the turn store
 * from the processor, so the state lives on globalThis instead, as OpenTelemetry's API keeps its own.
 */

// Raise the version when a slot's shape changes, so copies of different releases never read each other's state
const KEY = Symbol.for("emet-sdk.shared.v1");

type Slots = Record<string, unknown>;

/** The process-wide slot of this name, created by init on first use. */
export function shared<T extends object>(name: string, init: () => T): T {
  const holder = globalThis as typeof globalThis & { [KEY]?: Slots };
  holder[KEY] ??= {};
  const slots = holder[KEY];
  if (!(name in slots)) slots[name] = init();
  return slots[name] as T;
}
