import { beforeAll } from "../helpers/process-scope.js";
import { execFile } from "../helpers/child-process.js";
import { childTreeScript } from "./child-tree.js";
import { promisify } from "node:util";
import { join } from "node:path";
import { it } from "vitest";

beforeAll(async () => {
  await promisify(execFile)(process.execPath, ["-e", childTreeScript(join(process.env.AGENTWHEEL_CHILD_PIDS_DIR!, "hook"))]);
}, 1_000);
it("cannot run after timed out build hook", () => { throw new Error("must be skipped"); });
