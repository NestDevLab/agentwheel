import { execFile } from "../helpers/child-process.js";
import { childTreeScript } from "./child-tree.js";
import { promisify } from "node:util";
import { join } from "node:path";
import { it } from "vitest";

it("runs until its ancestor runner is cancelled", async () => {
  await promisify(execFile)(process.execPath, ["-e", childTreeScript(join(process.env.AGENTWHEEL_CHILD_PIDS_DIR!, "nested"))]);
}, 30_000);
