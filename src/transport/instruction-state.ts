import { createHash } from "node:crypto";
import { join } from "node:path";
import { runProcess } from "../mutation/process.js";
import type { InstructionHealthStateStorage, InstructionStateNamespace } from "./types.js";

export function instructionStatePath(root: string, namespace: InstructionStateNamespace, key: string): string {
  if (!["instruction-quality", "instruction-remediation"].includes(namespace) || !/^[a-f0-9]{64}$/u.test(key)) throw new Error("Invalid instruction state identity.");
  return join(root, namespace, `${key}.json`);
}
export const instructionStateDigest = (record: unknown): string => createHash("sha256").update(JSON.stringify(record)).digest("hex");

/** Structured stdin only; the same restricted filesystem implementation runs on both hosts. */
export const instructionStateProgram = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const raw = fs.readFileSync(0, 'utf8'); if (Buffer.byteLength(raw) > 1048576) throw Error('Instruction state payload too large.');
const {operation, root, namespace, key, value, expected} = JSON.parse(raw);
if (!['instruction-quality', 'instruction-remediation'].includes(namespace) || !/^[a-f0-9]{64}$/.test(key)
    || !path.isAbsolute(root) || path.resolve(root) !== root || path.basename(root) !== '.agentwheel') throw Error('Unsupported instruction state identity.');
if (!['write', 'claim'].includes(operation) || (operation === 'claim' && namespace !== 'instruction-remediation')) throw Error('Unsupported instruction state operation.');
if (JSON.stringify(value) === undefined) throw Error('Instruction state requires JSON data.');
if (typeof process.geteuid !== 'function') throw Error('Private instruction state requires POSIX ownership checks.');
const uid = process.geteuid(), target = path.dirname(root), directory = path.join(root, namespace), destination = path.join(directory, key + '.json');
function inspect(dir) {
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.uid !== 0 && info.uid !== uid)
      || ((info.mode & 0o022) && !(info.mode & 0o1000))) throw Error('Untrusted instruction state ancestor.');
  if ((dir === target || dir === root || dir === directory) && (info.uid !== uid || (info.mode & 0o022))) throw Error('Instruction state root must be owner-writable only.');
  if (dir === directory && (info.mode & 0o077)) throw Error('Instruction state directories must be private.');
}
function ensure(dir) {
  if (dir !== path.dirname(dir)) ensure(path.dirname(dir));
  if (!fs.existsSync(dir) && (dir === root || dir === directory)) {let created = false; try {fs.mkdirSync(dir, {mode: 0o700}); created = true;} catch (error) {if (error.code !== 'EEXIST') throw error;} if (created) {fs.chmodSync(dir, 0o700); const fd = fs.openSync(path.dirname(dir), 'r'); try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}}}
  inspect(dir);
}
function read() {
  try {const info = fs.lstatSync(destination); if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077)) throw Error('Untrusted instruction state file.'); return JSON.parse(fs.readFileSync(destination, 'utf8'));}
  catch (error) {if (error.code === 'ENOENT') return undefined; throw error;}
}
function syncDir() {const fd = fs.openSync(directory, 'r'); try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}}
ensure(directory);
const temporary = path.join(directory, '.instruction-state-' + crypto.randomUUID());
const descriptor = fs.openSync(temporary, 'wx', 0o600);
try {fs.fchmodSync(descriptor, 0o600); fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(descriptor);}
finally {fs.closeSync(descriptor);}
let lock;
try {
  if (operation === 'claim') {
    let claimed = false;
    try {fs.linkSync(temporary, destination); claimed = true; syncDir();}
    catch (error) {if (error.code !== 'EEXIST') throw error;}
    process.stdout.write(JSON.stringify({claimed, record: read()}));
  } else {
    const lockPath = destination + '.lock'; fs.mkdirSync(lockPath, {mode: 0o700}); lock = lockPath;
    const current = read();
    if (namespace === 'instruction-remediation' && (!expected || current?.status !== 'pending'
      || !expected.operationId || current.operationId !== expected.operationId || value?.operationId !== expected.operationId
      || !['pr-created', 'delivery-unknown', 'not-dispatched'].includes(value?.status))) throw Error('Remediation completion requires an exact pending precondition.');
    if (expected) {
      const digest = current === undefined ? null : crypto.createHash('sha256').update(JSON.stringify(current)).digest('hex');
      if (digest !== expected.digest || (expected.operationId && current?.operationId !== expected.operationId)) throw Error('Instruction state CAS failed.');
    }
    inspect(directory); fs.renameSync(temporary, destination); syncDir();
    process.stdout.write('{}');
  }
} finally {
  try {fs.unlinkSync(temporary);} catch (error) {if (error.code !== 'ENOENT') throw error;}
  if (lock) {fs.rmdirSync(lock); syncDir();}
}
`;

export const localInstructionHealthStateStorage: InstructionHealthStateStorage = {
  async write(root, namespace, key, value, expected) {
    await runProcess(process.execPath, ["-e", instructionStateProgram], {
      input: JSON.stringify({ operation: "write", root, namespace, key, value, expected }), includeFailureOutput: false,
    });
  },
  async claim(root, namespace, key, value) {
    const result = await runProcess(process.execPath, ["-e", instructionStateProgram], {
      input: JSON.stringify({ operation: "claim", root, namespace, key, value }), includeFailureOutput: false,
    });
    return JSON.parse(result.stdout.toString("utf8"));
  },
};
