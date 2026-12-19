import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { AGENT_FAILURE_MAX_DELAY_MS, AGENT_FAILURE_MAX_RETRIES } from "../src/agent-failure.js";
import { AgentFailureScheduler, type AgentFailureTimerHandle } from "../src/agent-failure-scheduler.js";
import { WorkflowErrorCode } from "../src/errors.js";
import type { PersistedRunState } from "../src/run-persistence.js";

function fakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle: AgentFailureTimerHandle) => timers.delete(handle as number),
    delays: () => [...timers.values()].map((timer) => timer.ms),
    fireAll: () => {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, timer] of pending) timer.fn();
    },
    count: () => timers.size,
  };
}

const HASH = "a".repeat(64);

function pausedRun(overrides: Partial<PersistedRunState> = {}): PersistedRunState {
  return {
    runId: "run-1",
    workflowName: "demo",
    script: "return 1",
    status: "paused",
    pauseReason: "agent_failure",
    phases: [],
    agents: [],
    logs: [],
    startedAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    agentFailureRetryAt: new Date(1_000_000 + 30_000).toISOString(),
    agentFailures: [
      {
        callId: "run-1:0",
        frameRunId: "run-1",
        index: 0,
        hash: HASH,
        kind: "connection",
        outcome: "paused",
        diagnostic: "reset",
        digest: "",
      },
    ],
    ...overrides,
  };
}

class FakeManager extends EventEmitter {
  runs: PersistedRunState[] = [];
  resumes: string[] = [];
  enabled = true;
  result: boolean | (() => Promise<boolean>) = true;
  listAllRuns() {
    return this.runs;
  }
  resume(runId: string) {
    this.resumes.push(runId);
    return typeof this.result === "function" ? this.result() : Promise.resolve(this.result);
  }
  getAutoResumeAgentFailures() {
    return this.enabled;
  }
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test("scheduler scans only paused connection failures and arms at persisted time", () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  const sample = pausedRun().agentFailures?.[0];
  if (!sample) throw new Error("missing paused failure fixture");
  manager.runs = [
    pausedRun({ agentFailureRetryAt: new Date(clock.now() + 90_000).toISOString() }),
    pausedRun({
      runId: "run-agent",
      agentFailures: [{ ...sample, callId: "run-agent:0", frameRunId: "run-agent", kind: "agent" }],
    }),
    pausedRun({
      runId: "run-budget",
      agentFailureRetryAttempts: AGENT_FAILURE_MAX_RETRIES,
    }),
    pausedRun({ runId: "run-manual", agentFailureRetryAt: undefined }),
    pausedRun({ runId: "run-bad-time", agentFailureRetryAt: "not-a-date" }),
  ];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.deepEqual(clock.delays(), [90_000]);
  scheduler.dispose();
});

test("scheduler re-enabling arms only pauses with a persisted retry time", () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [
    pausedRun({ runId: "scheduled" }),
    pausedRun({ runId: "manual", agentFailureRetryAt: undefined }),
    pausedRun({ runId: "corrupt", agentFailureRetryAt: "bad" }),
  ];
  manager.enabled = false;
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.equal(clock.count(), 0);
  manager.enabled = true;
  manager.emit("settings-changed");
  assert.deepEqual(clock.delays(), [30_000]);
  scheduler.dispose();
});

test("scheduler fires auto resume at persisted retry time and clears after success", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [pausedRun()];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.equal(clock.delays().length, 1);
  clock.advance(clock.delays()[0]);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, ["run-1"]);
  assert.equal(manager.result, true);
  assert.equal(clock.count(), 0);
  scheduler.dispose();
});

test("scheduler handles paused events without duplicating timers", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [pausedRun({ agentFailureRetryAt: new Date(clock.now() + 5000).toISOString() })];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  manager.emit("paused", { runId: "run-1", reason: "agent_failure" });
  manager.emit("paused", { runId: "run-1", reason: "agent_failure" });
  assert.equal(clock.count(), 1);
  clock.advance(5000);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, ["run-1"]);
  scheduler.dispose();
});

test("scheduler retries refused resumes on a one-second timer and gives up", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.result = false;
  manager.runs = [pausedRun({ agentFailureRetryAt: new Date(clock.now()).toISOString() })];
  const diagnostics: string[] = [];
  const scheduler = new AgentFailureScheduler(manager, {
    ...clock,
    clearTimer: clock.clearTimer,
    maxRefusals: 1,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  clock.advance(0);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, ["run-1"]);
  assert.deepEqual(clock.delays(), [1000]);
  clock.advance(1000);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, ["run-1", "run-1"]);
  assert.match(diagnostics.at(-1) ?? "", /giving up/);
  assert.equal(clock.count(), 0);
  scheduler.dispose();
});

test("scheduler clears timers when disabled and rescans when enabled", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [pausedRun({ agentFailureRetryAt: new Date(clock.now() + 5000).toISOString() })];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.equal(clock.count(), 1);
  manager.enabled = false;
  manager.emit("settings-changed");
  assert.equal(clock.count(), 0);
  manager.enabled = true;
  manager.emit("settings-changed");
  assert.equal(clock.count(), 1);
  clock.advance(5000);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, ["run-1"]);
  scheduler.dispose();
});

test("scheduler bounds a corrupt far-future persisted retry time", () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [pausedRun({ agentFailureRetryAt: "9999-01-01T00:00:00.000Z" })];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.deepEqual(clock.delays(), [AGENT_FAILURE_MAX_DELAY_MS]);
  scheduler.dispose();
});

test("scheduler ignores connection markers when another failure also blocks the pause", () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  const connection = pausedRun().agentFailures?.[0];
  if (!connection) throw new Error("missing paused failure fixture");
  manager.runs = [
    pausedRun({
      agentFailures: [
        connection,
        { ...connection, callId: "run-1:1", index: 1, kind: "agent", diagnostic: "model failure" },
      ],
    }),
  ];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  assert.equal(clock.count(), 0);
  scheduler.dispose();
});

test("scheduler clears a stale timer when the run becomes a mixed failure pause", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  const connection = pausedRun().agentFailures?.[0];
  if (!connection) throw new Error("missing paused failure fixture");
  manager.runs = [pausedRun()];
  const scheduler = new AgentFailureScheduler(manager, { ...clock, clearTimer: clock.clearTimer });
  manager.runs = [
    pausedRun({
      agentFailures: [connection, { ...connection, callId: "run-1:1", index: 1, kind: "agent" }],
    }),
  ];
  clock.advance(clock.delays()[0]);
  clock.fireAll();
  await flush();
  assert.deepEqual(manager.resumes, []);
  assert.equal(clock.count(), 0);
  scheduler.dispose();
});

test("scheduler survives corrupt records and resume rejection", async () => {
  const clock = fakeClock();
  const manager = new FakeManager();
  manager.runs = [
    { ...pausedRun(), agentFailures: "bad" as never },
    pausedRun({ runId: "run-2", agentFailureRetryAt: "bad", agentFailureRetryAttempts: "bad" as never }),
    pausedRun({ runId: "run-3", agentFailureRetryAt: new Date(clock.now()).toISOString() }),
  ];
  const diagnostics: string[] = [];
  manager.result = () => Promise.reject(new WorkflowErrorCode.AGENT_EXECUTION_ERROR());
  const scheduler = new AgentFailureScheduler(manager, {
    ...clock,
    clearTimer: clock.clearTimer,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  assert.deepEqual(clock.delays(), [0]);
  clock.advance(0);
  clock.fireAll();
  await flush();
  assert.ok(diagnostics.some((message) => /resume failed/.test(message)));
  scheduler.dispose();
});
