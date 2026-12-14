import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, beforeAll as registerBeforeAll } from "vitest";

interface ProcessScope { controller: AbortController; stops: Set<() => Promise<void>>; cleanup?: Promise<void>; }
const context = new AsyncLocalStorage<ProcessScope>();
export const processScope = () => context.getStore();
function cleanup(scope: ProcessScope): Promise<void> {
  scope.controller.abort(new Error("Test hook scope finished"));
  return scope.cleanup ??= Promise.all([...scope.stops].map(stop => stop())).then(() => undefined);
}

/** Suite hooks have no TestContext signal. Register their cleanup during collection,
 * so Vitest's afterAll path also covers a hook which fails or times out mid-await. */
export function beforeAll(callback: Parameters<typeof registerBeforeAll>[0], timeout = 10_000): void {
  const scopes = new Set<ProcessScope>();
  afterAll(async () => { await Promise.all([...scopes].map(cleanup)); }, 3_000);
  registerBeforeAll(async (...args) => {
    const scope: ProcessScope = { controller: new AbortController(), stops: new Set() };
    scopes.add(scope);
    // Same deadline as the real hook: abort child work even if user code stays pending.
    const timer = setTimeout(() => { void cleanup(scope).catch(() => undefined); }, timeout);
    try { return await context.run(scope, () => callback(...args)); }
    finally { clearTimeout(timer); await cleanup(scope); }
  }, timeout);
}
