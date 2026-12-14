import { childTreeScript } from "./child-tree.js";
import { execFile, spawn } from "../helpers/child-process.js";
import { it } from "vitest";
import { promisify } from "node:util";
import { join } from "node:path";

const exec = promisify(execFile);
const root = process.env.AGENTWHEEL_CHILD_PIDS_DIR!;

it("cleans a tree after passing", async () => {
  spawn(process.execPath, ["-e", childTreeScript(join(root, "pass"))], { stdio: "ignore" });
  await new Promise(resolve => setTimeout(resolve, 150));
});
it("cleans a tree after failure", async () => {
  spawn(process.execPath, ["-e", childTreeScript(join(root, "fail"))], { stdio: "ignore" });
  await new Promise(resolve => setTimeout(resolve, 150));
  throw new Error("Deliberate fixture failure");
});
it("cleans a tree on a real Vitest timeout", async () => {
  await exec(process.execPath, ["-e", childTreeScript(join(root, "timeout"))]);
}, 1_000);
