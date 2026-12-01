import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function withCodexConfigRpc<T>(
  use: (call: (method: string, params: object) => Promise<unknown>, pid: number) => Promise<T>,
): Promise<T> {
  const child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const reader = createInterface({ input: child.stdout });
  let failure: Error | undefined;
  child.on("error", (error) => { failure = error; reader.close(); });
  child.stdin.on("error", (error) => { failure = error; reader.close(); });
  const lines = reader[Symbol.asyncIterator]();
  let nextId = 0;
  async function call(method: string, params: object): Promise<unknown> {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    const timeout = setTimeout(() => reader.close(), 30_000);
    try {
      for (;;) {
        const { done, value } = await lines.next();
        if (done) throw failure ?? new Error(`No Codex response to ${method}; check state before retrying.`);
        const response = JSON.parse(value);
        if (response.id !== id) continue;
        if ("error" in response) {
          throw new Error(`Codex rejected ${method} (code ${Number(response.error?.code) || "unknown"}).`);
        }
        return response.result;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  try {
    await call("initialize", { clientInfo: { name: "agentwheel", version: "1" } });
    child.stdin.write('{"method":"initialized"}\n');
    if (!child.pid) throw new Error("Codex did not start.");
    return await use(call, child.pid);
  } finally {
    reader.close();
    child.stdin.end();
    child.kill();
    const terminate = setTimeout(() => child.kill("SIGKILL"), 2000);
    try { await closed; } finally { clearTimeout(terminate); }
  }
}
