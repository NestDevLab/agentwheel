import { processScope } from "./process-scope.js";
import { spawn as nativeSpawn, type ChildProcess, type ExecFileException, type ExecFileOptions, type SpawnOptions, type execFile as NodeExecFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createProcessCensus, processMarker as marker, processTicks } from "./process-census.js";
import { promisify } from "node:util";
import { getCurrentTest } from "vitest/suite";

const census = createProcessCensus();
function environment(env: NodeJS.ProcessEnv | undefined, token: string): NodeJS.ProcessEnv {
  // Retain every ancestor token, including when a caller supplies a reduced env.
  const chain = new Set([process.env[marker], env?.[marker]].flatMap(value => value?.split(",") ?? [])
    .filter(value => /^[a-f0-9-]{36}$/.test(value)));
  chain.add(token);
  return { ...(env ?? process.env), [marker]: [...chain].join(",") };
}
const lifetimes = new WeakMap<ChildProcess, () => Promise<void>>();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function signalOwned(token: string, floor: string, signal: NodeJS.Signals): Promise<number> {
  const processes = await census.owned(token, floor);
  for (const observed of processes) {
    const current = await census.identify(observed.pid, token, floor);
    if (!current || current.ticks !== observed.ticks || current.command !== observed.command) continue;
    try { process.kill(current.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  return processes.length;
}

/** Test-only ownership token follows even detached descendants. No shared group signals. */
function supervise(child: ChildProcess, token: string, signals: (AbortSignal | undefined)[], timeout: number,
  onAbort?: (error: ExecFileException) => void): void {
  // Capture before yielding to the event loop; a short-lived root may disappear later.
  // A missing root retains the conservative full-census fallback, never an invented clock rate.
  let floor = "0";
  if (process.platform === "linux" && child.pid) {
    try { floor = processTicks(readFileSync(`/proc/${child.pid}/stat`, "utf8")); }
    catch { /* Unknown floor: keep the conservative token-only fallback. */ }
  }
  const ready = new Promise<void>(resolve => { child.once("spawn", () => resolve()); child.once("error", () => resolve()); });
  let stopping: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const listeners: (() => void)[] = [];
  const stop = (): Promise<void> => stopping ??= (async () => {
    try {
      await ready; // A successful exec has installed the ownership marker in /proc.
      if (!child.pid) return; // Failed spawn cannot have created descendants.
      if (process.platform !== "linux") {
        // Linux /proc is required to prove ownership of independently detached descendants.
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        return;
      }
      if (await signalOwned(token, floor, "SIGTERM")) await pause(100);
      let emptyPasses = 0;
      for (let attempt = 0; attempt < 6; attempt++) {
        const found = await signalOwned(token, floor, "SIGKILL");
        emptyPasses = found ? 0 : emptyPasses + 1;
        if (emptyPasses === 2) return;
        // Refresh even after an empty pass: a detached descendant may have just forked.
        await pause(found ? 25 : 0);
      }
      if ((await census.owned(token, floor)).length) throw new Error("Test-owned child cleanup did not complete");
    } finally {
      if (timer) clearTimeout(timer);
      for (const remove of listeners) remove();
    }
  })();
  lifetimes.set(child, stop);
  const scope = processScope();
  scope?.stops.add(stop);
  const cancel = (reason: unknown, timeout = false) => {
    onAbort?.(Object.assign(new Error(timeout ? "Test child process timed out" : "Test child process aborted", { cause: reason }), {
      name: timeout ? "Error" : "AbortError", code: timeout ? "ETIMEDOUT" : "ABORT_ERR", killed: true,
    }));
    void stop().catch(() => undefined); // Teardown and close await the same promise.
  };
  const task = getCurrentTest();
  if (task) {
    try { task.context.onTestFinished(async () => { await stop(); }, 2_000); }
    catch (error) {
      // Vitest forbids registration from hooks; those callers must await a bounded command.
      if (!(error instanceof Error) || !error.message.includes("inside a test hook")) {
        void stop().catch(() => undefined);
        throw error;
      }
    }
  }
  for (const signal of new Set([...signals, task?.context.signal, scope?.controller.signal])) {
    if (!signal) continue;
    const abort = () => cancel(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    listeners.push(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  }
  if (timeout > 0 && !stopping) timer = setTimeout(() => cancel(undefined, true), timeout);
  child.once("exit", () => { void stop().catch(() => undefined); });
  child.once("error", () => { void stop().catch(() => undefined); });
}
export async function stopChild(child: ChildProcess): Promise<void> { await lifetimes.get(child)?.(); }

/** Callback and util.promisify-compatible execFile contract, implemented with isolated spawn. */
export const execFile: typeof NodeExecFile = ((file: string, ...parameters: unknown[]) => {
  const callback = typeof parameters.at(-1) === "function" ? parameters.pop() as (error: ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => void : undefined;
  const args = Array.isArray(parameters[0]) ? parameters.shift() as string[] : [];
  const options = (parameters[0] ?? {}) as ExecFileOptions;
  processScope()?.controller.signal.throwIfAborted();
  options.signal?.throwIfAborted();
  const token = randomUUID();
  const child = nativeSpawn(file, args, { ...options, signal: undefined, timeout: 0,
    env: environment(options.env, token), detached: process.platform !== "win32", stdio: "pipe" });
  let failure: ExecFileException | undefined;
  const output: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  const lengths = { stdout: 0, stderr: 0 };
  const maximum = options.maxBuffer ?? 1024 * 1024;
  supervise(child, token, [options.signal], options.timeout ?? 30_000, error => { failure ??= error; });
  for (const channel of ["stdout", "stderr"] as const) child[channel]!.on("data", (chunk: Buffer) => {
    const remaining = Math.max(0, maximum - lengths[channel]);
    output[channel].push(chunk.subarray(0, remaining)); lengths[channel] += chunk.length;
    if (lengths[channel] > maximum) {
      failure ??= Object.assign(new Error(`${channel} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      void stopChild(child).catch(() => undefined);
    }
  });
  child.once("error", error => { failure ??= error; });
  child.once("close", (code, signal) => {
    const decode = (channel: "stdout" | "stderr") => {
      const bytes = Buffer.concat(output[channel]);
      if (options.encoding === "buffer" || options.encoding === null) return bytes;
      const encoding = options.encoding ?? "utf8";
      return Buffer.isEncoding(encoding) ? bytes.toString(encoding) : bytes;
    };
    const stdout = decode("stdout"), stderr = decode("stderr");
    const cmd = [file, ...args].join(" ");
    if (code !== 0 || signal) failure ??= Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { code: code ?? undefined, signal: signal ?? undefined, killed: child.killed });
    if (failure) failure.cmd = cmd;
    void stopChild(child).then(() => callback?.(failure ?? null, stdout, stderr), error => callback?.(error, stdout, stderr));
  });
  return child;
}) as typeof NodeExecFile;
Object.defineProperty(execFile, promisify.custom, { value: (file: string, ...parameters: unknown[]) => {
  let child: ChildProcess;
  const promise = new Promise((resolve, reject) => {
    child = execFile(file, ...(parameters as [string[], ExecFileOptions]), (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
  return Object.assign(promise, { child: child! });
} });

/** Streaming children receive cancellation and end-of-test teardown as well. */
export const spawn: typeof nativeSpawn = ((command: string, args: string[] = [], options: SpawnOptions = {}) => {
  processScope()?.controller.signal.throwIfAborted();
  options.signal?.throwIfAborted();
  const token = randomUUID();
  const child = nativeSpawn(command, args, { ...options, signal: undefined, timeout: 0,
    env: environment(options.env, token), detached: process.platform !== "win32" });
  supervise(child, token, [options.signal], options.timeout ?? 30_000);
  return child;
}) as typeof nativeSpawn;
