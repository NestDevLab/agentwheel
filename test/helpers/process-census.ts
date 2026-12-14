import { readFile, readdir } from "node:fs/promises";

export const processMarker = "AGENTWHEEL_TEST_PROCESS_TOKEN";
export interface ProcessIdentity { pid: number; ticks: string; command: string; }
export interface CensusIO { list(): Promise<string[]>; read(path: string): Promise<string>; }
const filesystem: CensusIO = { list: () => readdir("/proc"), read: path => readFile(path, "utf8") };
function vanished(error: unknown): boolean {
  return ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}
export function processTicks(stat: string): string {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!;
}
function alive(stat: string): boolean { return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z"; }

export function createProcessCensus(io: CensusIO = filesystem) {
  // Coalesce only overlapping snapshots. No cache survives a cleanup pass.
  let pending: Promise<{ pid: number; ticks: string }[]> | undefined;
  async function snapshot() {
    if (!pending) pending = (async () => {
      const pids = (await io.list()).filter(name => /^\d+$/.test(name));
      const result: { pid: number; ticks: string }[] = [];
      // Bound open descriptors even on hosts with many unrelated processes.
      for (let offset = 0; offset < pids.length; offset += 64) await Promise.all(pids.slice(offset, offset + 64).map(async name => {
        try {
          const stat = await io.read(`/proc/${name}/stat`);
          if (alive(stat)) result.push({ pid: Number(name), ticks: processTicks(stat) });
        } catch (error) { if (!vanished(error)) throw error; }
      }));
      return result;
    })().finally(() => { pending = undefined; });
    return pending;
  }
  async function identify(pid: number, token: string, floor = "0"): Promise<ProcessIdentity | undefined> {
    try {
      const stat = await io.read(`/proc/${pid}/stat`), ticks = processTicks(stat);
      if (!alive(stat) || BigInt(ticks) < BigInt(floor)) return;
      const env = await io.read(`/proc/${pid}/environ`);
      if (!env.split("\0").find(value => value.startsWith(`${processMarker}=`))?.slice(processMarker.length + 1).split(",").includes(token)) return;
      return { pid, ticks, command: await io.read(`/proc/${pid}/cmdline`) };
    } catch (error) { if (!vanished(error)) throw error; }
  }
  return {
    identify,
    async owned(token: string, floor: string): Promise<ProcessIdentity[]> {
      const candidates = (await snapshot()).filter(item => BigInt(item.ticks) >= BigInt(floor));
      const result: ProcessIdentity[] = [];
      for (let offset = 0; offset < candidates.length; offset += 64) await Promise.all(candidates.slice(offset, offset + 64).map(async item => {
        const current = await identify(item.pid, token, floor);
        if (current && current.ticks === item.ticks) result.push(current);
      }));
      return result;
    },
  };
}
