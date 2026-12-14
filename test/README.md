# CLI subprocess tests

Run the suite with `pnpm test`. Vitest defaults to one worker because CLI integration
tests launch subprocesses of their own. Avoid overlapping full-suite runs.

Import asynchronous `execFile` and `spawn` from `./helpers/child-process.js` in test
files. They preserve command output and errors, cancel on test timeout, and await
cleanup at teardown. On Linux, an inherited ownership token identifies even detached
descendants; each PID's token, start time, and command are rechecked before a signal.
Cleanup escalates from SIGTERM to SIGKILL without signaling shared process groups.
Other platforms can terminate the direct child only.

For subprocesses started by a suite's `beforeAll`, import that hook from
`./helpers/process-scope.js`. It supplies a matching abort deadline and registers
suite teardown during collection, including when the hook itself times out.
Keep fixture programs' native child-process imports: those intentionally exercise
descendant cleanup.

`pnpm exec vitest run test/child-process.test.ts --maxWorkers=1` exercises actual
nested runner timeouts, hook timeouts, and external cancellation. Linux regressions
assert that both child and detached grandchild have stopped, including processes
that ignore SIGTERM.
