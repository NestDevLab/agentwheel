import { describe, expect, it, vi } from "vitest";
import { createProcessCensus, type CensusIO } from "./helpers/process-census.js";

function stat(ticks: number, ppid = 1): string {
  return `1 (fixture) S ${ppid} ${Array(17).fill("0").join(" ")} ${ticks} 0`;
}
function fixture() {
  const files = new Map<string, string>([
    ["/proc/1/stat", stat(10)], ["/proc/2/stat", stat(100)], ["/proc/3/stat", stat(120, 1)],
    ["/proc/1/environ", "unrelated=secret"],
    ["/proc/2/environ", "AGENTWHEEL_TEST_PROCESS_TOKEN=outer"],
    ["/proc/3/environ", "AGENTWHEEL_TEST_PROCESS_TOKEN=outer,inner"],
    ["/proc/2/cmdline", "fixture-root\0"], ["/proc/3/cmdline", "fixture-detached\0"],
  ]);
  const io: CensusIO = { list: vi.fn(async () => ["1", "2", "3"]), read: vi.fn(async path => {
    if (!files.has(path)) throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
    return files.get(path)!;
  }) };
  return { files, io, census: createProcessCensus(io) };
}
describe("test process census cost and freshness", () => {
  it("never reads environ for processes older than the command", async () => {
    const f = fixture();
    expect((await f.census.owned("outer", "100")).map(item => item.pid).sort()).toEqual([2, 3]);
    expect(f.io.read).not.toHaveBeenCalledWith("/proc/1/environ");
    expect(f.io.read).not.toHaveBeenCalledWith("/proc/1/cmdline");
    expect((await f.census.owned("inner", "120")).map(item => item.pid)).toEqual([3]);
    // Reparented/detached descendants remain eligible; no ancestry-only filter.
    expect(f.io.read).toHaveBeenCalledWith("/proc/3/environ");
  });
  it("shares concurrent stat snapshots but takes a fresh snapshot in the next pass", async () => {
    const f = fixture();
    await Promise.all([f.census.owned("outer", "100"), f.census.owned("inner", "120")]);
    expect(f.io.list).toHaveBeenCalledTimes(1);
    f.files.set("/proc/3/stat", stat(130));
    f.files.set("/proc/4/stat", stat(140));
    f.files.set("/proc/4/environ", "AGENTWHEEL_TEST_PROCESS_TOKEN=outer,inner");
    f.files.set("/proc/4/cmdline", "new-detached-descendant\0");
    vi.mocked(f.io.list).mockResolvedValue(["1", "2", "3", "4"]);
    expect((await f.census.owned("inner", "120")).map(item => item.ticks).sort()).toEqual(["130", "140"]);
    expect(f.io.list).toHaveBeenCalledTimes(2);
  });
  it("rereads identity and rejects a reused PID from the snapshot", async () => {
    const f = fixture(), read = f.io.read;
    let rootStatReads = 0;
    f.io.read = vi.fn(async path => {
      if (path === "/proc/2/stat" && ++rootStatReads > 1) return stat(200);
      return read(path);
    });
    expect((await f.census.owned("outer", "100")).map(item => item.pid)).toEqual([3]);
  });
});
