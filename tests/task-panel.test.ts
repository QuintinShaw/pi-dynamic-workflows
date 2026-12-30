import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  AgentSession,
  createAgentSession,
  type ExtensionAPI,
  type ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { runtimeOf } from "../src/agent.js";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { UsageLimitScheduler } from "../src/usage-limit-scheduler.js";
import { WorkflowManager } from "../src/workflow-manager.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";
import { fauxRegistry } from "./helpers/faux-registry.js";

type DeliveryCall = { content: string; customType?: string; triggerTurn?: boolean };
type StableSend = (
  msg: { customType?: string; content?: string; display?: boolean; details?: { deliveryId?: string } },
  opts?: { triggerTurn?: boolean; deliverAs?: string },
) => unknown;

const lifecycleScript = `export const meta = { name: 'lifecycle_delivery', description: 'delivery lifecycle test' }
const result = await agent('wait for control')
return { result }`;

function controlledAgent() {
  const resolvers: Array<(value: unknown) => void> = [];
  let calls = 0;
  return {
    runner: {
      async run() {
        calls++;
        return new Promise<unknown>((resolve) => resolvers.push(resolve));
      },
    },
    calls: () => calls,
    resolve(index: number, value = "done") {
      resolvers[index]?.(value);
    },
    async waitForCalls(expected: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (calls >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail(`agent did not reach ${expected} calls (saw ${calls})`);
    },
  };
}

const fatalControlRaceScript = `export const meta = { name: 'fatal_control_race', description: 'run-fatal lifecycle race' }
await parallel([
  () => agent('fatal', { label: 'fatal' }),
  () => agent('sibling', { label: 'sibling' }),
])
return 'unreachable'`;

function fatalThenDrainAgent() {
  let siblingAbortObserved = false;
  let rejectSibling: ((reason?: unknown) => void) | undefined;
  return {
    runner: {
      async run(prompt: string, options: { signal?: AbortSignal } = {}) {
        if (prompt === "fatal") {
          throw new WorkflowError("fatal sibling failure", WorkflowErrorCode.AGENT_EXECUTION_ERROR, {
            recoverable: false,
          });
        }
        return new Promise<unknown>((_resolve, reject) => {
          rejectSibling = reject;
          options.signal?.addEventListener(
            "abort",
            () => {
              siblingAbortObserved = true;
            },
            { once: true },
          );
        });
      },
    },
    async waitForSiblingAbort() {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (siblingAbortObserved) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail("run-fatal signal did not reach the sibling");
    },
    settleSibling() {
      rejectSibling?.(new Error("sibling drained after run-fatal"));
    },
  };
}

const usageLimitControlRaceScript = `export const meta = { name: 'usage_limit_control_race', description: 'usage-limit lifecycle race' }
await parallel([
  () => agent('quota', { label: 'quota' }),
  () => agent('sibling', { label: 'sibling' }),
])
return 'unreachable'`;

function usageLimitThenDrainAgent() {
  let siblingAbortObserved = false;
  let rejectSibling: ((reason?: unknown) => void) | undefined;
  return {
    runner: {
      async run(prompt: string, options: { signal?: AbortSignal } = {}) {
        if (prompt === "quota") {
          throw new WorkflowError("quota exhausted", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
            recoverable: false,
            resetHint: "Resets in 1m",
          });
        }
        return new Promise<unknown>((_resolve, reject) => {
          rejectSibling = reject;
          options.signal?.addEventListener(
            "abort",
            () => {
              siblingAbortObserved = true;
            },
            { once: true },
          );
        });
      },
    },
    async waitForSiblingAbort() {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (siblingAbortObserved) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail("usage-limit fatal signal did not reach the sibling");
    },
    settleSibling() {
      rejectSibling?.(new Error("sibling drained after usage limit"));
    },
  };
}

function lateUsageLimitAgent() {
  let rejectAgent: ((reason?: unknown) => void) | undefined;
  return {
    runner: {
      async run() {
        return new Promise<unknown>((_resolve, reject) => {
          rejectAgent = reject;
        });
      },
    },
    async waitForStart() {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (rejectAgent) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail("late provider-limit agent did not start");
    },
    rejectWithUsageLimit() {
      rejectAgent?.(
        new WorkflowError("late quota exhausted", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
          recoverable: false,
          resetHint: "Resets in 1m",
        }),
      );
    },
  };
}

function lateErrorAgent() {
  let rejectAgent: ((reason?: unknown) => void) | undefined;
  return {
    runner: {
      async run() {
        return new Promise<unknown>((_resolve, reject) => {
          rejectAgent = reject;
        });
      },
    },
    async waitForStart() {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (rejectAgent) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail("late-error agent did not start");
    },
    rejectWith(error: Error) {
      rejectAgent?.(error);
    },
  };
}

type TaskPanelModule = {
  WORKFLOW_LIFECYCLE_EVENT: string;
  installResultDelivery: (pi: ExtensionAPI, manager: unknown, opts?: unknown) => void;
  installHostSessionCapture: (sessionClass: typeof AgentSession) => void;
  bindSessionDelivery: (
    sessionId: string,
    pi: ExtensionAPI,
    opts?: {
      loadSettings?: () => unknown;
      manager?: unknown;
      stableSend?: StableSend;
      sessionManager?: {
        getSessionId?: () => string;
        appendCustomMessageEntry?: (
          customType: string,
          content: string | unknown[],
          display: boolean,
          details?: unknown,
        ) => string;
      };
    },
  ) => void;
  dropSessionDelivery: (sessionId: string | undefined) => void;
  suspendResultDelivery: (manager: unknown) => void;
  resumeResultDelivery: (manager: unknown) => void;
  _isProbedForTests: (sessionId: string) => boolean;
  suspendSessionDelivery: (sessionId: string | undefined) => void;
  resumeSessionDelivery: (sessionId: string | undefined, manager?: unknown) => void;
  _resetDeliveryRegistriesForTests: () => void;
  _registerBoundSessionSendForTests: (sessionId: string, send: StableSend) => void;
  _registerHostSessionForTests: (session: object) => void;
  DELIVERY_PROBE_CUSTOM_TYPE: string;
  _getStealMapForTests: () => ReadonlyMap<string, StableSend>;
  _getSessionDeliveryEndpointForTests: (
    sessionId: string,
  ) => { suspended: boolean; generation: number; hasSend: boolean; hasAppend: boolean } | undefined;
  installTaskPanel: (pi: ExtensionAPI | null, manager: unknown, ui: unknown) => void;
};

// Loaded once before all tests
let mod: TaskPanelModule;

before(async () => {
  mod = (await import("../src/task-panel.js")) as TaskPanelModule;
});

// ─── Session-routed background result delivery ─────────────────────────────────

describe("installResultDelivery", () => {
  const SESSION = "sess-test";
  const deliveryHistoryRoots: string[] = [];

  function createPersistedDeliveryHistory() {
    const root = mkdtempSync(join(tmpdir(), "pi-delivery-history-"));
    deliveryHistoryRoots.push(root);
    const sessionFile = join(root, "session.jsonl");
    writeFileSync(sessionFile, "\n");
    type Entry = { id: string; type: string; customType: string; details?: unknown };
    const branch: Entry[] = [];
    return {
      branch,
      sessionFile,
      append(entry: Entry) {
        branch.push(entry);
        appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
      },
    };
  }
  type DeliveryHistory = ReturnType<typeof createPersistedDeliveryHistory>;

  after(() => {
    for (const root of deliveryHistoryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    mod._resetDeliveryRegistriesForTests();
  });

  function createMockManager(run?: Record<string, unknown>, runsDir?: string) {
    let sessionId: string | undefined = SESSION;
    const runs = new Map<string, Record<string, unknown>>();
    if (run) runs.set(String(run.runId ?? "test-run-1"), run);

    const disk = new Map<string, Record<string, unknown>>();

    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (id: string) => unknown;
      getPersistence?: () => {
        getRunsDir: () => string;
        load: (id: string) => Record<string, unknown> | null;
        save: (state: Record<string, unknown>) => void;
        list: () => Record<string, unknown>[];
      };
      getSessionId: () => string | undefined;
      setSessionId: (id: string | undefined) => void;
      adoptLiveRunsToSession: (newId: string | undefined, previousSessionId?: string) => number;
      listLiveRuns: () => unknown[];
      __deliveryInstalled?: boolean;
      listRuns?: () => unknown[];
    };
    manager.getRun = (id: string) => runs.get(id);
    manager.getSessionId = () => sessionId;
    manager.setSessionId = (id) => {
      sessionId = id;
    };
    manager.adoptLiveRunsToSession = (newId, previousSessionId) => {
      if (!newId) return 0;
      const prev = previousSessionId !== undefined ? previousSessionId : sessionId;
      let adopted = 0;
      for (const managed of runs.values()) {
        const status = managed.status as string | undefined;
        const active = status === "running" || status === "paused";
        const undelivered = managed.pendingDelivery != null;
        if (!active && !undelivered) continue;
        if (managed.sessionId === newId) continue;
        managed.sessionId = newId;
        const existing = disk.get(String(managed.runId));
        if (existing) disk.set(String(existing.runId), { ...existing, sessionId: newId });
        adopted++;
      }
      for (const state of [...disk.values()]) {
        if (!state.pendingDelivery) continue;
        if (runs.has(String(state.runId))) continue;
        if (state.sessionId === newId) continue;
        if (prev == null || state.sessionId !== prev) continue;
        disk.set(String(state.runId), { ...state, sessionId: newId });
        adopted++;
      }
      return adopted;
    };
    manager.listLiveRuns = () => [...runs.values()];
    manager.getPersistence = () => ({
      getRunsDir: () => runsDir ?? "/runs",
      load: (id: string) => disk.get(id) ?? null,
      save: (state: Record<string, unknown>) => {
        disk.set(String(state.runId), { ...state });
        const live = runs.get(String(state.runId));
        if (live && "pendingDelivery" in state) {
          live.pendingDelivery = state.pendingDelivery;
        }
      },
      list: () => [...disk.values()],
    });
    return manager;
  }

  function createMockPi(): ExtensionAPI & {
    _calls: DeliveryCall[];
    emit?: (event: string, ...args: unknown[]) => void;
    _onCount: (event: string) => number;
  } {
    const calls: DeliveryCall[] = [];
    const events = new EventEmitter();
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const registrations = new Map<string, number>();
    const obj = {
      events: {
        emit: (channel: string, data: unknown) => events.emit(channel, data),
        on: (channel: string, handler: (data: unknown) => void) => {
          events.on(channel, handler);
          return () => events.off(channel, handler);
        },
      },
      sendMessage(msg: unknown, _opts?: unknown) {
        calls.push({
          content: (msg as { content?: string }).content ?? "",
          customType: (msg as { customType?: string }).customType,
        });
      },
      registerTool: () => {},
      on: (event: string, handler: (...args: unknown[]) => void) => {
        registrations.set(event, (registrations.get(event) ?? 0) + 1);
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {
          const idx = list.indexOf(handler);
          if (idx !== -1) list.splice(idx, 1);
        };
      },
      emit: (event: string, ...args: unknown[]) => {
        for (const handler of handlers.get(event) ?? []) {
          handler(...args);
        }
      },
      _onCount: (event: string) => registrations.get(event) ?? 0,
      getActiveTools: () => [],
      setActiveTools: () => {},
      reload: () => Promise.resolve(),
      _calls: calls,
    };
    return obj as unknown as ExtensionAPI & {
      _calls: DeliveryCall[];
      emit?: (event: string, ...args: unknown[]) => void;
    };
  }

  /** Session-stable thenable send that records like the old sendMessage spy. */
  function recordingStableSend(pi: { _calls: DeliveryCall[] }): StableSend {
    return function recordingStableSend(this: unknown, msg, opts) {
      pi._calls.push({
        content: msg.content ?? "",
        customType: msg.customType,
        triggerTurn: opts?.triggerTurn,
      });
      const fixture = this as {
        __deliveryEntries?: Array<Record<string, unknown>>;
        __deliveryHistory?: DeliveryHistory;
      };
      const deliveryId = msg.details?.deliveryId;
      if (deliveryId && fixture.__deliveryHistory) {
        fixture.__deliveryHistory.append({
          id: `entry-${fixture.__deliveryHistory.branch.length}`,
          type: "custom_message",
          customType: msg.customType ?? "workflow-result",
          details: msg.details,
        });
      }
      if (deliveryId && fixture.__deliveryEntries) {
        fixture.__deliveryEntries.push({
          type: "custom_message",
          customType: msg.customType,
          details: msg.details,
        });
      }
      return Promise.resolve();
    };
  }

  type ExactSendCall = {
    message: { customType?: string; content?: string; display?: boolean; details?: { deliveryId?: string } };
    options: { triggerTurn?: boolean; deliverAs?: string } | undefined;
  };
  /** Record the FULL message + options so tests can assert the exact payload
   *  the delivery path hands to the captured host send (T1). */
  function recordingSendExact(calls: ExactSendCall[]): StableSend {
    return function recordingSendExact(this: unknown, msg, opts) {
      calls.push({ message: { ...msg }, options: opts ? { ...opts } : undefined });
      const fixture = this as {
        __deliveryEntries?: Array<Record<string, unknown>>;
        __deliveryHistory?: DeliveryHistory;
      };
      const deliveryId = msg.details?.deliveryId;
      if (deliveryId && fixture.__deliveryHistory) {
        fixture.__deliveryHistory.append({
          id: `entry-${fixture.__deliveryHistory.branch.length}`,
          type: "custom_message",
          customType: msg.customType ?? "workflow-result",
          details: msg.details,
        });
      }
      if (deliveryId && fixture.__deliveryEntries) {
        fixture.__deliveryEntries.push({
          type: "custom_message",
          customType: msg.customType,
          details: msg.details,
        });
      }
      return Promise.resolve();
    };
  }

  /**
   * Drive the armed AgentSession.sendCustomMessage capture patch with a fake
   * `this` to exercise the steal filter. The patched forward runs the REAL
   * sendCustomMessage, so an untriggered call is used: the non-trigger branch
   * only needs `agent.state.messages` and `sessionManager.appendCustomMessageEntry`,
   * both provided below — avoiding `_runAgentPrompt`'s internal fields.
   */
  function invokePatchedSendCustomMessage(
    session: object,
    message?: { customType: string; content: string; display: boolean },
  ): void {
    const patched = (AgentSession.prototype as unknown as { sendCustomMessage?: unknown }).sendCustomMessage;
    assert.equal(typeof patched, "function", "sendCustomMessage patch must be armed");
    // Pi 0.85.1 moved custom-message persistence behind private prototype
    // helpers. Use the real prototype while retaining explicit own fake state.
    Object.setPrototypeOf(session, AgentSession.prototype);
    const fixture = session as {
      __deliveryEntries?: Array<Record<string, unknown>>;
      __deliveryHistory?: DeliveryHistory;
      isIdle?: boolean;
      subscribe?: () => () => void;
      sessionManager?: Record<string, unknown>;
    };
    const entries = fixture.__deliveryEntries ?? [];
    fixture.__deliveryEntries = entries;
    const history = fixture.__deliveryHistory ?? createPersistedDeliveryHistory();
    fixture.__deliveryHistory = history;
    if (fixture.isIdle == null) fixture.isIdle = true;
    if (!Object.hasOwn(session, "_isAgentRunActive")) {
      Object.assign(session, { _isAgentRunActive: false });
    }
    if (!Object.hasOwn(session, "subscribe")) fixture.subscribe = () => () => {};
    if (!Object.hasOwn(session, "agent")) {
      Object.assign(session, { agent: { state: { messages: [] } } });
    }
    if (!Object.hasOwn(session, "sessionManager")) {
      Object.assign(session, {
        sessionManager: {
          appendCustomMessageEntry: () => "",
          getEntries: () => entries,
          getBranch: () => history.branch,
          getSessionFile: () => history.sessionFile,
          // Pi 1.0 rebuilds agent.state.messages in _appendCustomMessage via
          // SessionManager.buildSessionProjection(); the fake host holds no
          // entries, so project an empty session (fresh object per call —
          // agent.state.messages aliases the returned array).
          buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "medium", model: null }),
        },
      });
    } else {
      const sm = (session as { sessionManager?: Record<string, unknown> }).sessionManager;
      if (!sm || !("appendCustomMessageEntry" in sm)) {
        // Never inherit a host-shaped sessionManager from the real prototype: a
        // fake session must carry exactly the fields the untriggered forward
        // touches, and never the real session's identity (T2). MERGE the
        // appendCustomMessageEntry onto the test-provided sessionManager so we
        // do not destroy its persist/getSessionId/isPersisted shape (T6).
        Object.assign(sm ?? (session as { sessionManager: Record<string, unknown> }).sessionManager, {
          appendCustomMessageEntry: () => "",
        });
      }
      if (!sm || !("getEntries" in sm)) {
        Object.assign(sm ?? (session as { sessionManager: Record<string, unknown> }).sessionManager, {
          getEntries: () => entries,
        });
      }
      if (!sm || !("getBranch" in sm)) {
        Object.assign(sm ?? (session as { sessionManager: Record<string, unknown> }).sessionManager, {
          getBranch: () => history.branch,
        });
      }
      if (!sm || !("getSessionFile" in sm)) {
        Object.assign(sm ?? (session as { sessionManager: Record<string, unknown> }).sessionManager, {
          getSessionFile: () => history.sessionFile,
        });
      }
      if (!sm || !("buildSessionProjection" in sm)) {
        Object.assign(sm ?? (session as { sessionManager: Record<string, unknown> }).sessionManager, {
          buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "medium", model: null }),
        });
      }
    }
    if (!Object.hasOwn(session, "_emit")) {
      Object.assign(session, { _emit: () => {} });
    }
    const state = session as { _isAgentRunActive?: boolean; _pendingCustomMessages?: unknown[] };
    if (state._isAgentRunActive == null) state._isAgentRunActive = false;
    if (state._pendingCustomMessages == null) state._pendingCustomMessages = [];
    void (patched as (msg: unknown, opts: unknown) => unknown).call(
      session,
      message ?? { customType: "workflow-result", content: "x", display: true },
      {},
    );
    // The capture call itself is only a fixture arm; it must not leave the
    // fake host marked streaming before the later delivery under test.
    state._isAgentRunActive = false;
  }

  /**
   * Drive the armed AgentSession._bindExtensionCore capture patch with a fake
   * `this`. The wrapper captures BEFORE forwarding to the REAL
   * `_bindExtensionCore`, which a fake session cannot fully satisfy — the
   * forward's throw is irrelevant (capture already happened) and is swallowed.
   */
  function invokePatchedBindExtensionCore(session: object): void {
    const proto = AgentSession.prototype as unknown as { _bindExtensionCore?: unknown };
    const patched = proto._bindExtensionCore;
    assert.equal(typeof patched, "function", "_bindExtensionCore patch must be armed");
    try {
      (patched as (runner: unknown) => unknown).call(session, {
        bindCore: () => {},
        getRegisteredCommands: () => [],
      });
    } catch {
      // The real bindCore body may touch internals a fake session lacks.
    }
  }
  /**
   * Wrap a fake host send so the delivery path's captured-send invocation runs
   * with the internals the REAL AgentSession.sendCustomMessage touches
   * (the fix forwards on the live receiver). The wrapped send is the function
   * under test. The stub's job is only to make `this` look like a real host
   * session — it must NEVER overwrite the fakes the test installed (T3).
   */
  function captureStub(send: StableSend): StableSend {
    return function captureStub(this: unknown, msg, opts) {
      const s = this as {
        agent?: { state: { messages: unknown[] }; followUp?: () => void };
        sessionManager?: { appendCustomMessageEntry?: () => unknown };
        _isAgentRunActive?: boolean;
        _pendingNextTurnMessages?: unknown[];
        _followUpMessages?: unknown[];
        _emit?: (e: unknown) => void;
      };
      if (s.agent == null) s.agent = { state: { messages: [] }, followUp: () => {} };
      if (s.sessionManager == null) s.sessionManager = { appendCustomMessageEntry: () => "" };
      if (s._pendingNextTurnMessages == null) s._pendingNextTurnMessages = [];
      if (s._followUpMessages == null) s._followUpMessages = [];
      if (s._emit == null) s._emit = () => {};
      // Streaming route: the real sendCustomMessage queues via agent.followUp
      // (never _runAgentPrompt) when isStreaming — avoids the prompt internals
      // while still exercising the live-receiver forward.
      if (s._isAgentRunActive == null) s._isAgentRunActive = true;
      return send.call(this, msg, opts);
    };
  }

  function piCalls(pi: ExtensionAPI): DeliveryCall[] {
    // The session_start probe rides the same sendMessage spy; only result
    // deliveries count.
    return (pi as unknown as { _calls: DeliveryCall[] })._calls.filter(
      (c) => c.customType !== mod.DELIVERY_PROBE_CUSTOM_TYPE,
    );
  }

  function makeRun(overrides: Record<string, unknown> = {}) {
    return {
      runId: "test-run-1",
      background: true,
      sessionId: SESSION,
      snapshot: {
        name: "test-workflow",
        agentCount: 3,
        agents: [
          { id: "a1", status: "done", step: "agent 1", phase: "phase-1" },
          { id: "a2", status: "done", step: "agent 2", phase: "phase-1" },
          { id: "a3", status: "done", step: "agent 3", phase: "phase-2" },
        ],
        phases: [{ title: "phase-1" }, { title: "phase-2" }],
        currentPhase: "phase-2",
        startedAt: new Date(),
        completedAt: new Date(),
      },
      result: {
        agentCount: 3,
        durationMs: 1500,
        tokenUsage: { total: 50000, input: 25000, output: 25000 },
        result: { verdict: "## All tests passed\n\nEverything looks good!" },
      },
      ...overrides,
    };
  }

  function setup(
    pi: ExtensionAPI,
    manager: ReturnType<typeof createMockManager>,
    sessionId = SESSION,
    bindOpts: { stableSend?: StableSend; loadSettings?: () => unknown } = {},
  ) {
    mod.installResultDelivery(pi, manager, bindOpts.loadSettings ? { loadSettings: bindOpts.loadSettings } : undefined);
    manager.setSessionId(sessionId);
    const stableSend = bindOpts.stableSend ?? recordingStableSend(pi as unknown as { _calls: DeliveryCall[] });
    mod.bindSessionDelivery(sessionId, pi, { manager, ...bindOpts, stableSend });
  }

  // ── deliverText: verdict path ──

  it("delivers verdict when result.result has verdict", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].customType, "workflow-result");
    assert.ok(calls[0].content.includes("All tests passed"), "should contain All tests passed");
    assert.ok(calls[0].content.includes("test-workflow"), "should contain test-workflow");
    assert.ok(calls[0].content.includes("3 agents"), "should contain 3 agents");
    // deliverText shows "N tok"; the cached segment is omitted with no cache reads.
    assert.ok(calls[0].content.includes("50.0K tok"), "should show the token count (input+output)");
    assert.ok(!calls[0].content.includes("cached"), "omits the cached segment when cacheRead is 0");
    assert.ok(calls[0].content.includes("1.5s"), "should contain 1.5s");
  });

  it("shows the fresh/cache split and cost in the delivery line", () => {
    const pi = createMockPi();
    // A caching model: little fresh input+output, most of the tokens are cheap cache reads.
    const manager = createMockManager(
      makeRun({
        result: {
          agentCount: 2,
          durationMs: 1000,
          tokenUsage: { input: 80000, output: 20000, total: 6100000, cacheRead: 6000000, cacheWrite: 0, cost: 6.7 },
          result: { verdict: "done" },
        },
      }),
    );

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(content.includes("100.0K tok"), `fresh (input+output) should read as tok; got: ${content}`);
    assert.ok(content.includes("6.0M cached"), `cacheRead should read as cached; got: ${content}`);
    assert.ok(content.includes("$6.70"), `cost should be shown; got: ${content}`);
  });

  it("falls back to the estimated total when the provider reported no usage (#57 regression)", () => {
    const pi = createMockPi();
    // Estimate-only run: onUsage never fired, so the breakdown is all-zero while
    // run-level `total` carries the scalar estimate.
    const manager = createMockManager(
      makeRun({
        result: {
          agentCount: 2,
          durationMs: 1000,
          tokenUsage: { input: 0, output: 0, total: 800, cacheRead: 0, cacheWrite: 0, cost: 0 },
          result: { verdict: "done" },
        },
      }),
    );

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(content.includes("800 tok"), `the estimate should survive as the token count; got: ${content}`);
    assert.ok(!/\b0 tok/.test(content), `must not render a zero breakdown; got: ${content}`);
  });

  it("suppresses the token segment when the run-level aggregate is all-zero (#57 regression)", () => {
    const pi = createMockPi();
    // e.g. a fully journal-replayed resume: every agent came from cache, nothing accrued.
    const manager = createMockManager(
      makeRun({
        result: {
          agentCount: 3,
          durationMs: 1500,
          tokenUsage: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
          result: { verdict: "done" },
        },
      }),
    );

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(!/\b0 tok/.test(content), `an all-zero aggregate must not render "0 tok"; got: ${content}`);
    assert.ok(content.includes("3 agents"), "the rest of the line is intact");
  });

  // ── deliverText: fallback chain ──

  it("includes run warnings (e.g. an all-failed fleet's errors) in the delivery", () => {
    const pi = createMockPi();
    const run = makeRun({
      result: { result: null, warnings: ["⚠  Workflow produced no usable results\n   solo: prompt-capture: boom"] },
    });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(content.includes("solo: prompt-capture: boom"), `should surface the agent error; got: ${content}`);
  });

  it("falls back to report when verdict is absent", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { report: "Report body", verdict: "" } } });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.ok(calls[0].content.includes("Report body"), "should contain Report body");
  });

  it("falls back to summary when verdict and report are absent", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { summary: "Short summary" } } });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.ok(calls[0].content.includes("Short summary"), "should contain Short summary");
  });

  it("falls back to string result when result is a plain string", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: "Plain string result" } });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.ok(calls[0].content.includes("Plain string result"), "should contain Plain string result");
  });

  it("falls back to synthesis when present", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { synthesis: "Synth body" } } });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.ok(calls[0].content.includes("Synth body"), "should contain Synth body");
  });

  it("JSON-dumps object results without preferred fields", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { ok: true, n: 2 } } });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.ok(calls[0].content.includes('"ok": true'), "should dump JSON");
  });

  it("truncates long JSON dumps and appends the result pointer", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { note: "z".repeat(500) } } });
    const manager = createMockManager(run, "/runs");

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(content.includes("truncated"), "long dump is truncated");
    assert.ok(content.includes(join("/runs", "test-run-1.json")), "pointer still appended");
  });

  it("honours deliveredResultMaxChars from settings", () => {
    const pi = createMockPi();
    const run = makeRun({ result: { result: { note: "z".repeat(200) } } });
    const manager = createMockManager(run, "/runs");

    setup(pi as unknown as ExtensionAPI, manager, SESSION, {
      loadSettings: () => ({ deliveredResultMaxChars: 40 }),
    });
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi)[0].content;
    assert.ok(content.includes("truncated"), "settings threshold is applied");
    assert.ok(!content.includes("z".repeat(200)), "the body is cut at the configured threshold");
    assert.ok(content.includes(join("/runs", "test-run-1.json")), "pointer still appended");
  });

  // ── installResultDelivery: guard / session routing ──

  it("installs delivery only once — second call skips listener registration", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi, manager);
    // Second call: should not add another listener
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);

    manager.emit("complete", { runId: "test-run-1" });
    const calls = piCalls(pi);
    assert.equal(calls.length, 1); // exactly once, not twice
  });

  it("emits background lifecycle events through the latest extension runtime after reload", () => {
    const stalePi = createMockPi();
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());
    const staleEvents: unknown[] = [];
    const freshEvents: unknown[] = [];
    stalePi.events.on(mod.WORKFLOW_LIFECYCLE_EVENT, (event) => staleEvents.push(event));
    freshPi.events.on(mod.WORKFLOW_LIFECYCLE_EVENT, (event) => freshEvents.push(event));

    setup(stalePi, manager);
    mod.installResultDelivery(freshPi, manager);
    for (const event of ["started", "resumed", "paused", "complete", "error", "stopped"]) {
      manager.emit(event, { runId: "test-run-1" });
    }

    assert.deepEqual(staleEvents, []);
    assert.deepEqual(
      freshEvents,
      ["started", "resumed", "paused", "completed", "failed", "stopped"].map((status) => ({
        status,
        runId: "test-run-1",
        name: "test-workflow",
        sessionId: SESSION,
      })),
    );
  });

  it("emits a stopped lifecycle event for a persisted-only run through the latest runtime", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-cold-stop-event-"));
    const manager = new WorkflowManager({ cwd });
    const stalePi = createMockPi();
    const freshPi = createMockPi();
    const staleEvents: unknown[] = [];
    const freshEvents: unknown[] = [];
    const runId = "cold-start-stop-paused-1";
    stalePi.events.on(mod.WORKFLOW_LIFECYCLE_EVENT, (event) => staleEvents.push(event));
    freshPi.events.on(mod.WORKFLOW_LIFECYCLE_EVENT, (event) => freshEvents.push(event));

    try {
      manager.getPersistence().save({
        runId,
        workflowName: "cold_start_stop",
        script: lifecycleScript,
        sessionId: SESSION,
        status: "paused",
        phases: [],
        agents: [],
        logs: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      mod.installResultDelivery(stalePi, manager);
      mod.installResultDelivery(freshPi, manager);

      assert.equal(manager.getRun(runId), undefined);
      assert.equal(manager.stop(runId), true);
      assert.deepEqual(staleEvents, []);
      assert.deepEqual(freshEvents, [{ status: "stopped", runId, name: "cold_start_stop", sessionId: SESSION }]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not emit lifecycle events for foreground runs", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ background: false }));
    const events: unknown[] = [];
    pi.events.on(mod.WORKFLOW_LIFECYCLE_EVENT, (event) => events.push(event));

    setup(pi, manager);
    for (const event of ["started", "resumed", "paused", "complete", "error", "stopped"]) {
      manager.emit(event, { runId: "test-run-1" });
    }

    assert.deepEqual(events, []);
  });

  it("does not crash when sendMessage throws (stale ctx); queues and flushes on rebind", async () => {
    const stalePi = {
      sendMessage: (_msg: unknown, _opts?: unknown) => {
        throw new Error("This extension ctx is stale");
      },
      registerTool: () => {},
      on: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      reload: () => Promise.resolve(),
    };
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());

    mod.installResultDelivery(stalePi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, stalePi as unknown as ExtensionAPI, {
      manager,
      stableSend: () => {
        throw new Error("This extension ctx is stale");
      },
    });
    // Must not throw — the failed send leaves disk/memory pending.
    manager.emit("complete", { runId: "test-run-1" });
    // Sync throw still ACKs via a rejected/false thenable; wait out in-flight.
    await Promise.resolve();
    await Promise.resolve();

    // Factory-time install only refreshes; session_start rebinds + flushes.
    mod.installResultDelivery(freshPi as unknown as ExtensionAPI, manager);
    assert.equal(piCalls(freshPi).length, 0, "install alone must not flush — runtime may still be unbound");
    mod.bindSessionDelivery(SESSION, freshPi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(freshPi),
    });
    const calls = piCalls(freshPi);
    assert.equal(calls.length, 1, "rebind must flush onto the fresh pi");
    assert.ok(calls[0].content.includes("test-workflow"));
  });

  it("suspends live sends and flushes the queue when the next generation binds", () => {
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi1, manager);
    mod.suspendResultDelivery(manager);
    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(piCalls(pi1).length, 0, "suspended delivery must not call the dying pi");

    mod.installResultDelivery(pi2 as unknown as ExtensionAPI, manager);
    assert.equal(piCalls(pi2).length, 0, "install alone must not flush before runtime bind");
    mod.bindSessionDelivery(SESSION, pi2 as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(pi2),
    });
    const calls = piCalls(pi2);
    assert.equal(calls.length, 1, "bind must deliver pending completion into the new session");
    assert.ok(calls[0].content.includes("All tests passed"));
  });

  it("re-queues an async sendMessage rejection and flushes it on the next bind", async () => {
    let rejectSend: ((err: Error) => void) | undefined;
    const failingPi = {
      sendMessage: (_msg: unknown, _opts?: unknown) =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
      registerTool: () => {},
      on: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      reload: () => Promise.resolve(),
    };
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(failingPi as unknown as ExtensionAPI, manager, SESSION, {
      stableSend: () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    });
    manager.emit("complete", { runId: "test-run-1" });
    assert.ok(rejectSend, "stableSend should have returned a pending promise");
    rejectSend?.(new Error("network blip"));
    // Let the rejection microtask run and re-queue.
    await Promise.resolve();
    await Promise.resolve();

    mod.bindSessionDelivery(SESSION, freshPi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(freshPi),
    });
    const calls = piCalls(freshPi);
    assert.equal(calls.length, 1, "async failure must be retried on the fresh pi after rebind");
  });

  it("flushes immediately when an in-flight send rejects AFTER the next generation bound", async () => {
    // The real race: generation N's promise is still pending when generation
    // N+1 binds and flushes (empty queue). N's rejection must not leave the
    // content stranded until some later N+2 bind.
    let rejectSend: ((err: Error) => void) | undefined;
    const failingPi = {
      sendMessage: (_msg: unknown, _opts?: unknown) =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
      registerTool: () => {},
      on: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      reload: () => Promise.resolve(),
    };
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(failingPi as unknown as ExtensionAPI, manager, SESSION, {
      stableSend: () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    });
    manager.emit("complete", { runId: "test-run-1" });
    assert.ok(rejectSend);

    // Next generation binds BEFORE the rejection lands.
    mod.bindSessionDelivery(SESSION, freshPi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(freshPi),
    });
    assert.equal(piCalls(freshPi).length, 0, "nothing queued yet — the in-flight send has not rejected");

    rejectSend?.(new Error("late network blip"));
    await Promise.resolve();
    await Promise.resolve();

    const calls = piCalls(freshPi);
    assert.equal(calls.length, 1, "late rejection must self-flush onto the already-bound generation");
    assert.ok(calls[0].content.includes("test-workflow"));
  });

  it("flushes pending delivery when an old generation succeeds after a new generation binds", async () => {
    let resolveSend: (() => void) | undefined;
    const oldPi = createMockPi();
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(oldPi, manager, SESSION, {
      stableSend: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    });
    manager.emit("complete", { runId: "test-run-1" });
    assert.ok(resolveSend, "old generation owns the in-flight send");

    mod.bindSessionDelivery(SESSION, freshPi, { manager, stableSend: recordingStableSend(freshPi) });
    assert.equal(piCalls(freshPi).length, 0, "the pending old send still owns the lock before it settles");

    resolveSend?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(piCalls(freshPi).length, 1, "old-generation success hands pending delivery to the new endpoint");
    assert.equal(
      manager.getPersistence?.().load("test-run-1")?.pendingDelivery,
      undefined,
      "the fresh endpoint clears its flushed pending marker",
    );
  });

  it("hands a disk-only delivery to its persisted owner after an old send settles", async () => {
    const oldSession = "old-session";
    const newSession = "new-session";
    let resolveOld: (() => void) | undefined;
    const oldPi = createMockPi();
    const newPi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: oldSession }));

    setup(oldPi, manager, oldSession, {
      stableSend: () =>
        new Promise<void>((resolve) => {
          resolveOld = resolve;
        }),
    });
    manager.emit("complete", { runId: "test-run-1" });
    assert.ok(resolveOld, "the old owner has an in-flight delivery");

    const persistence = manager.getPersistence?.();
    const state = persistence?.load("test-run-1");
    assert.ok(state?.pendingDelivery, "the marker is durable before ownership changes");
    persistence?.save({ ...state, sessionId: newSession });
    manager.getRun = () => undefined;

    mod.bindSessionDelivery(newSession, newPi, { manager, stableSend: recordingStableSend(newPi) });
    mod.dropSessionDelivery(oldSession);
    assert.equal(piCalls(newPi).length, 0, "the old in-flight lock prevents an early duplicate");

    resolveOld?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(piCalls(newPi).length, 1, "old settlement flushes to the persisted disk-only owner");
    assert.equal(persistence?.load("test-run-1")?.pendingDelivery, undefined);
  });

  it("a failed send overlapping a re-bind cannot double-deliver", async () => {
    // Generation N's send fails; the generation-change retry re-arms the lock
    // (new token) and starts send 2. N's stale .finally must NOT release the
    // lock T2 holds — otherwise a third caller could start a duplicate send.
    const resolvers: Array<(err: Error) => void> = [];
    let sends = 0;
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: SESSION, runId: "run-double" }));
    const stableSend: StableSend = () => {
      sends++;
      return new Promise<never>((_resolve, reject) => {
        resolvers.push(reject);
      });
    };
    setup(pi, manager, SESSION, { stableSend });
    manager.emit("complete", { runId: "run-double" });
    assert.equal(sends, 1, "first in-flight send");

    mod.bindSessionDelivery(SESSION, pi, { manager, stableSend }); // generation bump
    resolvers[0](new Error("send failed")); // fail send 1 → release + generation retry
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sends, 2, "generation-change flush retries the send exactly once");

    manager.emit("complete", { runId: "run-double" });
    assert.equal(sends, 2, "the retried send keeps its lock — no third delivery");
    resolvers[1]?.(new Error("test cleanup"));
  });

  it("retries a transient rejection without waiting for another session bind", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    let sends = 0;

    setup(pi, manager, SESSION, {
      stableSend: () => {
        sends++;
        return sends === 1 ? Promise.reject(new Error("temporary send failure")) : Promise.resolve();
      },
    });
    manager.emit("complete", { runId: "test-run-1" });

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(sends, 2, "the live endpoint retries once without a rebind");
    assert.equal(run.pendingDelivery, undefined, "the successful retry clears pending delivery");
  });

  it("does not send until the pending marker is durable", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    const getPersistence = manager.getPersistence;
    let failSave = true;
    let sends = 0;
    manager.getPersistence = () => {
      const persistence = getPersistence?.();
      assert.ok(persistence);
      return {
        ...persistence,
        save: (state: Record<string, unknown>) => {
          if (failSave) {
            failSave = false;
            throw new Error("disk temporarily unavailable");
          }
          persistence.save(state);
        },
      };
    };

    setup(pi, manager, SESSION, {
      stableSend: () => {
        sends++;
        return Promise.resolve();
      },
    });
    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(sends, 0, "an unpersisted marker is never sent");

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(sends, 1, "delivery resumes after marker persistence recovers");
    assert.equal(run.pendingDelivery, undefined);
  });

  it("keeps a bind without work TUI-safe and reports only when a delivery remains pending", () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    const reports: string[] = [];
    const originalWarn = console.warn;
    const startupWarnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => startupWarnings.push(args);
    try {
      mod.installResultDelivery(pi, manager);
      manager.setSessionId(SESSION);
      mod.bindSessionDelivery(SESSION, pi, {
        manager,
        reportWarning: (message) => reports.push(message),
      });

      assert.deepEqual(startupWarnings, [], "bind must not write raw startup diagnostics over the TUI");
      assert.deepEqual(reports, [], "no warning before there is a pending delivery");

      manager.emit("complete", { runId: "test-run-1" });
      assert.ok(run.pendingDelivery, "completion persists its marker before delivery is attempted");
      assert.equal(reports.length, 1, "a deferred pending delivery is surfaced through the UI-safe reporter");
      assert.deepEqual(startupWarnings, [], "delivery diagnostics must not use console.warn");
    } finally {
      console.warn = originalWarn;
    }
  });

  it("waits for an idle host, ignores queue_update, and ACKs only durable history", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    const history = createPersistedDeliveryHistory();
    const sent: Array<{ customType: string; content: string; display: boolean; details?: { deliveryId?: string } }> =
      [];
    const listeners = new Set<
      (event: {
        type?: string;
        message?: { role?: string; customType?: string; details?: unknown };
        followUp?: unknown[];
      }) => void
    >();
    const emit = (event: {
      type?: string;
      message?: { role?: string; customType?: string; details?: unknown };
      followUp?: unknown[];
    }) => {
      for (const listener of listeners) listener(event);
    };

    const session = {
      isStreaming: true,
      isIdle: false,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getBranch: () => history.branch,
        getSessionFile: () => history.sessionFile,
      },
      subscribe: (
        next: (event: { type?: string; message?: { role?: string; customType?: string; details?: unknown } }) => void,
      ) => {
        listeners.add(next);
        return () => listeners.delete(next);
      },
      sendCustomMessage: (message: (typeof sent)[number]) => {
        assert.equal(session.isStreaming, false, "busy hosts must not receive a custom follow-up");
        sent.push(message);
        return Promise.resolve();
      },
    };
    mod._registerHostSessionForTests(session);
    mod.installResultDelivery(pi, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();

    assert.equal(sent.length, 0, "busy host receives no result send");
    emit({ type: "queue_update", followUp: [] });
    await Promise.resolve();
    assert.equal(sent.length, 0, "queue_update is not an idle or retry signal");
    session.isStreaming = false;
    session.isIdle = true;
    emit({ type: "agent_settled" });
    await Promise.resolve();
    assert.equal(sent.length, 1, "idle host receives exactly one result send");
    assert.ok(run.pendingDelivery, "send acceptance alone must not clear the marker");
    const details = sent[0].details;
    emit({ type: "message_end", message: { role: "custom", customType: "workflow-result", details } });
    history.append({ id: "delivery-entry", type: "custom_message", customType: "workflow-result", details });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(run.pendingDelivery, undefined, "matching durable message_end ACKs the delivery");
  });

  it("fails closed when idle-host message persistence cannot be inspected", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    mod._registerHostSessionForTests({
      isStreaming: true,
      isIdle: false,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getEntries: () => {
          throw new Error("history unavailable");
        },
      },
      subscribe: () => () => {},
      sendCustomMessage: () => Promise.resolve(),
    });
    mod.installResultDelivery(pi, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.ok(run.pendingDelivery, "an unverifiable message_end cannot ACK delivery");
  });

  it("suspending an unsent idle waiter leaves its durable marker for the replacement", async () => {
    const oldPi = createMockPi();
    const freshPi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    let sent = 0;

    mod._registerHostSessionForTests({
      isStreaming: true,
      isIdle: false,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getEntries: () => [],
      },
      subscribe: () => () => {},
      sendCustomMessage: () => {
        sent++;
        return Promise.resolve();
      },
    });
    mod.installResultDelivery(oldPi, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, oldPi, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();
    assert.equal(sent, 0, "the busy generation owns no custom queue item");
    assert.ok(run.pendingDelivery, "the unsent marker remains durable");

    mod.suspendSessionDelivery(SESSION);
    mod.bindSessionDelivery(SESSION, freshPi, { manager, stableSend: recordingStableSend(freshPi) });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(piCalls(freshPi).length, 1, "the replacement session receives the pending result");
    assert.equal(run.pendingDelivery, undefined);
  });

  it("retries a failed marker clear without delivering the result twice", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    const getPersistence = manager.getPersistence;
    let failClear = true;
    let sends = 0;
    manager.getPersistence = () => {
      const persistence = getPersistence?.();
      assert.ok(persistence);
      return {
        ...persistence,
        save: (state: Record<string, unknown>) => {
          if (failClear && !("pendingDelivery" in state)) {
            failClear = false;
            throw new Error("disk temporarily unavailable");
          }
          persistence.save(state);
        },
      };
    };

    setup(pi, manager, SESSION, {
      stableSend: () => {
        sends++;
        return Promise.resolve();
      },
    });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();
    assert.ok(run.pendingDelivery, "failed clear keeps the marker until persistence recovers");

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(sends, 1, "clear retries never resend an already delivered result");
    assert.equal(run.pendingDelivery, undefined);
  });

  it("deduplicates a stale marker against the originating session history", async () => {
    const deliveryId = "existing-delivery";
    const pi = createMockPi();
    const run = makeRun({ pendingDelivery: { kind: "complete", deliveryId } });
    const manager = createMockManager(run);
    let sends = 0;
    const history = createPersistedDeliveryHistory();
    history.append({
      id: "persisted-delivery",
      type: "custom_message",
      customType: "workflow-result",
      details: { deliveryId },
    });

    mod._registerHostSessionForTests({
      isStreaming: false,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getBranch: () => history.branch,
        getSessionFile: () => history.sessionFile,
      },
      sendCustomMessage: () => {
        sends++;
        return Promise.resolve();
      },
    });
    mod.installResultDelivery(pi, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi, { manager });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(sends, 0, "an already persisted delivery is not sent twice");
    assert.equal(run.pendingDelivery, undefined, "the stale marker is cleared");
  });

  it("does not let an older ACK clear a newer delivery marker", async () => {
    const resolvers: Array<() => void> = [];
    const sent: Array<{ details?: { deliveryId?: string } }> = [];
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);

    setup(pi, manager, SESSION, {
      stableSend: (message) => {
        sent.push(message);
        return new Promise<void>((resolve) => resolvers.push(resolve));
      },
    });
    manager.emit("complete", { runId: "test-run-1" });
    const firstId = run.pendingDelivery?.deliveryId;
    manager.emit("error", { runId: "test-run-1", error: { message: "newer failure" } });
    const newer = run.pendingDelivery;
    assert.equal(newer?.kind, "text");
    assert.notEqual(newer?.deliveryId, firstId);

    resolvers[0]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 2, "the newer marker is flushed after the older ACK settles");
    assert.equal(run.pendingDelivery?.deliveryId, newer?.deliveryId, "the old ACK cannot clear the newer marker");

    resolvers[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(run.pendingDelivery, undefined);
  });

  it("cancels active streaming waiters on suspend so they cannot ACK a later generation", async () => {
    const pi = createMockPi();
    const freshPi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);
    let gen1Listener:
      | ((event: { type?: string; message?: { role?: string; customType?: string; details?: unknown } }) => void)
      | undefined;

    mod._registerHostSessionForTests({
      isStreaming: true,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getEntries: () => [],
      },
      subscribe: (next: typeof gen1Listener) => {
        gen1Listener = next;
        return () => {
          if (gen1Listener === next) gen1Listener = undefined;
        };
      },
      sendCustomMessage: () => {
        return Promise.resolve();
      },
    });

    mod.installResultDelivery(pi, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();
    assert.ok(run.pendingDelivery);

    // Suspend generation 1
    mod.suspendSessionDelivery(SESSION);

    // Generation 1's subscriber should have been unsubscribed by suspend
    assert.equal(gen1Listener, undefined, "streaming waiter was unsubscribed on suspend");

    // Bind generation 2
    mod.bindSessionDelivery(SESSION, freshPi, { manager, stableSend: recordingStableSend(freshPi) });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(piCalls(freshPi).length, 1, "generation 2 received the pending delivery");
    assert.equal(run.pendingDelivery, undefined);
  });

  it("ignores late ACK if the endpoint generation has changed", async () => {
    let resolveSend: (() => void) | undefined;
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);

    setup(pi, manager, SESSION, {
      stableSend: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();
    const deliveryId = run.pendingDelivery?.deliveryId;
    assert.ok(deliveryId);

    // Rebind session (bumps endpoint generation)
    mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: () => Promise.resolve() });

    // Old send resolves late
    resolveSend?.();
    await Promise.resolve();
    await Promise.resolve();

    // The stale send resolution must not have cleared the pending marker
    assert.equal(run.pendingDelivery?.deliveryId, deliveryId, "stale generation send cannot ACK");
  });

  it("registers turn_end once per process and dispatches to the CURRENT manager (audit2 #33)", async () => {
    const pi = createMockPi();
    // m1 = the OLD project's manager; m2 = current after a cross-project
    // session_start rebuild. Per-manager registration would stack one handler
    // per rebuild, each closing over its own (stale) manager.
    const m1 = createMockManager(makeRun());
    m1.setSessionId("sess-old");
    const m2 = createMockManager(makeRun());
    m2.setSessionId("sess-new");

    mod.installResultDelivery(pi, m1);
    mod.installResultDelivery(pi, m2);

    // Stolen sends for BOTH sessions: any handler that fires and resolves a
    // sid will bind an endpoint for it. A stacked stale handler would bind
    // sess-old too; the single process-wide dispatch must bind ONLY sess-new.
    const stableSend: StableSend = () => Promise.resolve();
    mod._registerBoundSessionSendForTests("sess-old", stableSend);
    mod._registerBoundSessionSendForTests("sess-new", stableSend);

    pi.emit?.("turn_end", {}, {});
    await Promise.resolve();

    assert.ok(mod._getSessionDeliveryEndpointForTests("sess-new"), "turn_end dispatched to the current manager");
    assert.equal(
      mod._getSessionDeliveryEndpointForTests("sess-old"),
      undefined,
      "no stacked stale handler binding the old manager's session",
    );
  });

  it("registers turn_end per ExtensionAPI generation, not once per process (audit2 #33 r1)", async () => {
    // r1 MAJOR 2: the built dist module is cached across pi session
    // generations while pi re-runs the factory with a NEW ExtensionAPI — a
    // bare module-level boolean would leave generations 2+ with NO turn_end
    // handler (fail-closed deliveries never re-probed until session_start).
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    const m1 = createMockManager(makeRun());
    m1.setSessionId("sess-g1");
    const m2 = createMockManager(makeRun());
    m2.setSessionId("sess-g2");

    mod.installResultDelivery(pi1, m1);
    mod.installResultDelivery(pi2, m2); // generation 2: same module, NEW pi

    const stableSend: StableSend = () => Promise.resolve();
    mod._registerBoundSessionSendForTests("sess-g2", stableSend);

    pi2.emit?.("turn_end", {}, {});
    await Promise.resolve();

    assert.ok(mod._getSessionDeliveryEndpointForTests("sess-g2"), "generation-2 pi must have its own turn_end handler");
  });

  it("keeps A/B/A turn_end handlers per instance and dispatches each to its latest manager", async () => {
    const piA = createMockPi();
    const piB = createMockPi();
    const oldA = createMockManager(makeRun());
    oldA.setSessionId("sess-a-old");
    const managerB = createMockManager(makeRun());
    managerB.setSessionId("sess-b");
    const latestA = createMockManager(makeRun());
    latestA.setSessionId("sess-a-new");

    mod.installResultDelivery(piA, oldA);
    mod.installResultDelivery(piB, managerB);
    mod.installResultDelivery(piA, latestA);

    assert.equal(piA._onCount("turn_end"), 1, "A registers turn_end once across A/B/A installs");
    assert.equal(piB._onCount("turn_end"), 1, "B registers turn_end once");

    const stableSend: StableSend = () => Promise.resolve();
    mod._registerBoundSessionSendForTests("sess-a-old", stableSend);
    mod._registerBoundSessionSendForTests("sess-a-new", stableSend);
    mod._registerBoundSessionSendForTests("sess-b", stableSend);

    // No ctx means each callback must obtain the manager stored for ITS pi.
    piA.emit?.("turn_end", {}, {});
    piB.emit?.("turn_end", {}, {});
    await Promise.resolve();

    assert.ok(mod._getSessionDeliveryEndpointForTests("sess-a-new"), "A uses A's newest manager");
    assert.ok(mod._getSessionDeliveryEndpointForTests("sess-b"), "B keeps B's own manager");
    assert.equal(
      mod._getSessionDeliveryEndpointForTests("sess-a-old"),
      undefined,
      "A's stale manager is never consulted",
    );
  });

  it("refreshes a live same-pi endpoint to a newly installed manager without rebinding transport", async () => {
    const pi = createMockPi();
    const first = createMockManager(makeRun({ sessionId: SESSION }));
    first.setSessionId(SESSION);
    let sends = 0;
    const stableSend: StableSend = () => {
      sends++;
      return Promise.resolve();
    };
    mod.installResultDelivery(pi, first);
    mod.bindSessionDelivery(SESSION, pi, { manager: first, stableSend });
    const endpointBefore = mod._getSessionDeliveryEndpointForTests(SESSION);
    assert.ok(endpointBefore?.hasSend, "first manager binds the live session transport");

    const second = createMockManager(
      makeRun({ sessionId: SESSION, pendingDelivery: { kind: "text", text: "second-manager pending" } }),
    );
    second.setSessionId(SESSION);
    mod.installResultDelivery(pi, second);

    // No bind follows: turn_end must use the replacement manager but leave the
    // current session endpoint's transport/generation/suspension untouched.
    pi.emit?.("turn_end", {}, {});
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(sends, 1, "turn_end flushes the replacement manager's pending run");
    assert.equal(second.getRun("test-run-1")?.pendingDelivery, undefined, "replacement manager receives the ACK");
    assert.deepEqual(mod._getSessionDeliveryEndpointForTests(SESSION), endpointBefore);
  });

  it("recovers and flushes pending delivery on turn_end when sender becomes available", async () => {
    let sends = 0;
    const pi = createMockPi();
    const run = makeRun({ sessionId: SESSION });
    const manager = createMockManager(run);
    manager.setSessionId(SESSION);

    // Initial install: endpoint has NO thenable send function (fail-closed)
    mod.installResultDelivery(pi, manager);
    mod.bindSessionDelivery(SESSION, pi, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await Promise.resolve();

    assert.equal(sends, 0, "no send while sender is unavailable");
    assert.ok(run.pendingDelivery, "delivery stays pending");

    // Sender becomes available without session_start
    const stableSend: StableSend = () => {
      sends++;
      return Promise.resolve();
    };
    mod._registerBoundSessionSendForTests(SESSION, stableSend);

    // A normal conversation turn ends
    pi.emit?.("turn_end", {}, { sessionManager: { getSessionId: () => SESSION } });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(sends, 1, "pending delivery flushed on turn_end idle recovery");
    assert.equal(run.pendingDelivery, undefined, "pending delivery cleared");
  });

  it("never silently drops pending deliveries when the queue grows past the soft cap", () => {
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    // Distinct run ids so each complete has its own pending marker.
    const runs = Array.from({ length: 40 }, (_, i) =>
      makeRun({ runId: `run-${i}`, result: { result: { verdict: `v-${i}` }, agentCount: 1, durationMs: 1 } }),
    );
    const manager = createMockManager(runs[0]);
    // Inject all runs into getRun/listLiveRuns
    const byId = new Map(runs.map((r) => [r.runId as string, r]));
    manager.getRun = (id: string) => byId.get(id);
    manager.listLiveRuns = () => [...byId.values()];

    setup(pi1, manager);
    mod.suspendResultDelivery(manager);
    for (const r of runs) {
      manager.emit("complete", { runId: r.runId });
    }

    mod.bindSessionDelivery(SESSION, pi2 as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(pi2),
    });
    const calls = piCalls(pi2);
    assert.equal(calls.length, 40, "soft-cap must warn, never shift() away a queued result");
  });

  it("keeps delivery suspended across factory install until bindSessionDelivery", () => {
    const unboundPi = {
      sendMessage: () => {
        throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
      },
      registerTool: () => {},
      on: () => {},
      getActiveTools: () => [],
      setActiveTools: () => {},
      reload: () => Promise.resolve(),
    };
    const boundPi = createMockPi();
    const manager = createMockManager(makeRun());

    // Simulate extension factory: install only (no endpoint yet — fail closed).
    mod.installResultDelivery(unboundPi as unknown as ExtensionAPI, manager);
    manager.emit("complete", { runId: "test-run-1" });
    // Re-install as a fresh factory would (still pre-bindCore).
    mod.installResultDelivery(unboundPi as unknown as ExtensionAPI, manager);
    assert.equal(piCalls(boundPi).length, 0, "must not attempt send while runtime unbound");

    // session_start: bind the session endpoint with the live pi.
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, boundPi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(boundPi),
    });
    const calls = piCalls(boundPi);
    assert.equal(calls.length, 1, "session_start bind flushes the pre-bind disk pending");
  });

  // ── Only background runs are delivered ──

  it("skips delivery for foreground runs (background=false)", () => {
    const pi = createMockPi();
    const run = makeRun({ background: false });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("complete", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.equal(calls.length, 0);
  });

  // ── Error event ──

  it("delivers error message on error event for background runs", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi, manager);
    manager.emit("error", { runId: "test-run-1", error: { message: "Something went wrong" } });

    const calls = piCalls(pi);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].content.includes("failed"), "should contain failed");
    assert.ok(calls[0].content.includes("Something went wrong"), "should contain Something went wrong");
  });

  it("skips error delivery for foreground runs", () => {
    const pi = createMockPi();
    const run = makeRun({ background: false });
    const manager = createMockManager(run);

    setup(pi, manager);
    manager.emit("error", { runId: "test-run-1", error: { message: "fail" } });

    const calls = piCalls(pi);
    assert.equal(calls.length, 0);
  });

  // ── Paused (usage-limit checkpoint) event ──

  it("delivers a resumable checkpoint message on a usage-limit paused event", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi, manager);
    manager.emit("paused", {
      runId: "test-run-1",
      reason: "usage_limit",
      error: { message: "Codex usage limit reached (plus plan)." },
      resetHint: "Resets in ~3h",
    });

    const calls = piCalls(pi);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].content.includes("paused"), "should say paused");
    assert.ok(calls[0].content.includes("/workflows resume test-run-1"), "should name the resume command");
    assert.ok(calls[0].content.includes("Resets in ~3h"), "should include the reset hint");
    assert.ok(!calls[0].content.includes("failed"), "should not say failed");
  });

  it("ignores a manual pause (no reason) — no delivery", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi, manager);
    manager.emit("paused", { runId: "test-run-1" });

    const calls = piCalls(pi);
    assert.equal(calls.length, 0);
  });

  it("does not deliver or trigger a turn when a real background run is manually paused, then resumes only explicitly", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-pause-delivery-"));
    const agent = controlledAgent();
    const manager = new WorkflowManager({ cwd, agent: agent.runner });
    const pi = createMockPi();
    const errors: unknown[] = [];
    manager.on("error", (event) => errors.push(event));

    try {
      mod.installResultDelivery(pi, manager);
      manager.setSessionId(SESSION);
      mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

      const { runId, promise } = manager.startInBackground(lifecycleScript);
      await agent.waitForCalls(1);

      assert.equal(manager.pause(runId), true);
      agent.resolve(0);
      await promise.catch(() => {});
      await Promise.resolve();

      assert.equal(manager.getRun(runId)?.status, "paused");
      assert.equal(agent.calls(), 1, "pause must not restart the workflow");
      assert.equal(errors.length, 0, "manual pause teardown is not an unexpected error");
      assert.equal(piCalls(pi).length, 0, "manual pause must not deliver a failed background result");

      assert.equal(await manager.resume(runId), true, "only an explicit resume restarts the workflow");
      await agent.waitForCalls(2);
      agent.resolve(1, "resumed");
      await new Promise((resolve) => setTimeout(resolve, 10));

      const calls = piCalls(pi);
      assert.equal(calls.length, 1, "the explicitly resumed completion is delivered once");
      assert.equal(calls[0].triggerTurn, true, "only the real completion continues the conversation");
      assert.match(calls[0].content, /finished/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not deliver or trigger a turn when a real background run is manually stopped", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-stop-delivery-"));
    const agent = controlledAgent();
    const manager = new WorkflowManager({ cwd, agent: agent.runner });
    const pi = createMockPi();
    const errors: unknown[] = [];
    manager.on("error", (event) => errors.push(event));

    try {
      mod.installResultDelivery(pi, manager);
      manager.setSessionId(SESSION);
      mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

      const { runId, promise } = manager.startInBackground(lifecycleScript);
      await agent.waitForCalls(1);

      assert.equal(manager.stop(runId), true);
      agent.resolve(0);
      await promise.catch(() => {});
      await Promise.resolve();

      assert.equal(manager.getRun(runId)?.status, "aborted");
      assert.equal(errors.length, 0, "manual stop teardown is not an unexpected error");
      assert.equal(piCalls(pi).length, 0, "manual stop must not deliver a failed background result");
      assert.equal(await manager.resume(runId), false, "a stopped run remains non-resumable");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("still delivers an external abort when a later manual pause races its teardown", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-external-abort-delivery-"));
    const agent = controlledAgent();
    const manager = new WorkflowManager({ cwd, agent: agent.runner });
    const pi = createMockPi();
    const errors: unknown[] = [];
    manager.on("error", (event) => errors.push(event));
    const external = new AbortController();

    try {
      mod.installResultDelivery(pi, manager);
      manager.setSessionId(SESSION);
      mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

      const { runId, promise } = manager.startInBackground(lifecycleScript, undefined, {
        externalSignal: external.signal,
      });
      await agent.waitForCalls(1);

      external.abort();
      assert.equal(manager.pause(runId), true, "a late pause must not reclassify the external abort");
      agent.resolve(0);
      await promise.catch(() => {});
      await Promise.resolve();

      assert.equal(manager.getRun(runId)?.status, "aborted");
      assert.equal(errors.length, 1, "an external abort remains observable as an error");
      const calls = piCalls(pi);
      assert.equal(calls.length, 1, "an external abort remains visible to the originating conversation");
      assert.equal(calls[0].triggerTurn, true);
      assert.match(calls[0].content, /failed: workflow aborted/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  for (const lateError of [
    new WorkflowError("late quota exhausted", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
      recoverable: false,
      resetHint: "Resets in 1m",
    }),
    new WorkflowError("late fatal failure", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { recoverable: false }),
    new WorkflowError("late timeout", WorkflowErrorCode.AGENT_TIMEOUT, { recoverable: true }),
  ]) {
    it(`keeps an external abort terminal when a non-cooperative agent later returns ${lateError.code}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), `pi-dw-external-before-${lateError.code}-`));
      const agent = lateErrorAgent();
      const manager = new WorkflowManager({ cwd, agent: agent.runner });
      const pi = createMockPi();
      const external = new AbortController();
      const errors: Array<{ error?: WorkflowError }> = [];
      manager.on("error", (event) => errors.push(event));

      try {
        mod.installResultDelivery(pi, manager);
        manager.setSessionId(SESSION);
        mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

        const { runId, promise } = manager.startInBackground(lifecycleScript, undefined, {
          externalSignal: external.signal,
        });
        await agent.waitForStart();
        external.abort();
        agent.rejectWith(lateError);
        await promise.catch(() => {});
        await Promise.resolve();

        assert.equal(manager.getRun(runId)?.status, "aborted");
        assert.equal(manager.getPersistence().load(runId)?.pauseReason, undefined);
        assert.equal(errors.length, 1);
        assert.equal(errors[0]?.error?.code, WorkflowErrorCode.WORKFLOW_ABORTED);
        const calls = piCalls(pi);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].triggerTurn, true);
        assert.match(calls[0].content, /failed: workflow aborted/i);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  for (const action of ["pause", "stop"] as const) {
    it(`does not let a late ${action} hide a run-fatal error while a sibling drains`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), `pi-dw-fatal-${action}-`));
      const agent = fatalThenDrainAgent();
      const manager = new WorkflowManager({ cwd, agent: agent.runner });
      const pi = createMockPi();
      const errors: Array<{ error?: WorkflowError }> = [];
      manager.on("error", (event) => errors.push(event));

      try {
        mod.installResultDelivery(pi, manager);
        manager.setSessionId(SESSION);
        mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

        const { runId, promise } = manager.startInBackground(fatalControlRaceScript);
        await agent.waitForSiblingAbort();
        assert.equal(manager[action](runId), true, `late ${action} request is accepted while the sibling drains`);

        agent.settleSibling();
        await promise.catch(() => {});
        await Promise.resolve();

        assert.equal(manager.getRun(runId)?.status, "failed", "the earlier run-fatal error wins the lifecycle state");
        assert.equal(errors.length, 1, "the earlier run-fatal error remains observable");
        assert.equal(errors[0]?.error?.code, WorkflowErrorCode.AGENT_EXECUTION_ERROR);
        const calls = piCalls(pi);
        assert.equal(calls.length, 1, "the real failure is delivered to the originating conversation");
        assert.equal(calls[0].triggerTurn, true);
        assert.match(calls[0].content, /fatal sibling failure/);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  for (const action of ["pause", "stop"] as const) {
    it(`keeps an earlier usage-limit checkpoint through a late ${action}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), `pi-dw-usage-before-${action}-`));
      const agent = usageLimitThenDrainAgent();
      const manager = new WorkflowManager({ cwd, agent: agent.runner });
      const pi = createMockPi();
      const errors: unknown[] = [];
      let arms = 0;
      const scheduler = new UsageLimitScheduler(manager, {
        setTimer: () => {
          arms++;
          return {};
        },
        clearTimer: () => {},
      });
      manager.on("error", (event) => errors.push(event));

      try {
        mod.installResultDelivery(pi, manager);
        manager.setSessionId(SESSION);
        mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

        const { runId, promise } = manager.startInBackground(usageLimitControlRaceScript);
        await agent.waitForSiblingAbort();
        assert.equal(manager[action](runId), true, `late ${action} is accepted while the sibling drains`);

        agent.settleSibling();
        await promise.catch(() => {});
        await Promise.resolve();

        assert.equal(manager.getRun(runId)?.status, "paused", "the earlier quota checkpoint wins the final state");
        assert.equal(errors.length, 0, "a usage limit is not delivered as a generic error");
        const persisted = manager.getPersistence().load(runId);
        assert.equal(persisted?.pauseReason, "usage_limit");
        assert.equal(persisted?.resetHint, "Resets in 1m");
        assert.equal(arms, 1, "the usage-limit scheduler is armed after the final pause");
        const calls = piCalls(pi);
        assert.equal(calls.length, 1, "the quota checkpoint is delivered once");
        assert.equal(calls[0].triggerTurn, true);
        assert.match(calls[0].content, /paused.*Resets in 1m/i);
      } finally {
        scheduler.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  for (const action of ["pause", "stop"] as const) {
    it(`does not let a late usage-limit result revive an earlier ${action}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), `pi-dw-${action}-before-usage-`));
      const agent = lateUsageLimitAgent();
      const manager = new WorkflowManager({ cwd, agent: agent.runner });
      const pi = createMockPi();
      let arms = 0;
      const scheduler = new UsageLimitScheduler(manager, {
        setTimer: () => {
          arms++;
          return {};
        },
        clearTimer: () => {},
      });

      try {
        mod.installResultDelivery(pi, manager);
        manager.setSessionId(SESSION);
        mod.bindSessionDelivery(SESSION, pi, { manager, stableSend: recordingStableSend(pi) });

        const { runId, promise } = manager.startInBackground(lifecycleScript);
        await agent.waitForStart();
        assert.equal(manager[action](runId), true);

        agent.rejectWithUsageLimit();
        await promise.catch(() => {});
        await Promise.resolve();

        const expectedStatus = action === "pause" ? "paused" : "aborted";
        assert.equal(manager.getRun(runId)?.status, expectedStatus);
        assert.equal(manager.getPersistence().load(runId)?.pauseReason, undefined);
        assert.equal(arms, 0, "a late quota result after user control must not arm auto-resume");
        assert.equal(piCalls(pi).length, 0, "a late quota result after user control must not trigger a turn");
      } finally {
        scheduler.dispose();
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  it("skips usage-limit pause delivery for foreground runs", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ background: false }));

    setup(pi, manager);
    manager.emit("paused", { runId: "test-run-1", reason: "usage_limit", error: { message: "usage limit" } });

    const calls = piCalls(pi);
    assert.equal(calls.length, 0);
  });

  // ── Session routing (#147) ──

  it("session_start shape: steal map send without bind stableSend delivers + triggerTurn", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    // Production session_start never passes stableSend — only the steal map.
    mod._registerBoundSessionSendForTests(SESSION, recordingStableSend(pi));
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });

    manager.emit("complete", { runId: "test-run-1" });
    const calls = piCalls(pi);
    assert.equal(calls.length, 1, "stolen send is the production ACK path");
    assert.equal(calls[0].triggerTurn, true, "host sendCustomMessage must triggerTurn");
    assert.ok(calls[0].content.includes("All tests passed"));
  });

  it("parallel sessions: last bindCore must not steal the other session's send", async () => {
    const piA = createMockPi();
    const piB = createMockPi();
    const managerA = createMockManager(makeRun({ sessionId: "sess-A", runId: "run-A" }));
    const managerB = createMockManager(
      makeRun({
        sessionId: "sess-B",
        runId: "run-B",
        result: { result: { verdict: "from-B" }, agentCount: 1, durationMs: 1 },
      }),
    );
    managerA.setSessionId("sess-A");
    managerB.setSessionId("sess-B");

    // Two host-shaped sessions, B last — steal map must stay per-session.
    // Seams (mirroring the source patch) now drive the *capture* arm, not the
    // dead bindCore hook: invoke the patched sendCustomMessage on each fake
    // session; the wrapper's host filter decides what (if anything) is stolen.
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => "sess-A",
        getSessionName: () => "host-A",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(piA),
    });
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => "sess-B",
        getSessionName: () => "host-B",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(piB),
    });
    assert.ok(mod._getStealMapForTests().has("sess-A"), "fixture captures A host send");
    assert.ok(mod._getStealMapForTests().has("sess-B"), "fixture captures B host send");

    mod.installResultDelivery(piA as unknown as ExtensionAPI, managerA);
    // No stableSend — same as production session_start.
    mod.bindSessionDelivery("sess-A", piA as unknown as ExtensionAPI, { manager: managerA });
    mod.installResultDelivery(piB as unknown as ExtensionAPI, managerB);
    mod.bindSessionDelivery("sess-B", piB as unknown as ExtensionAPI, { manager: managerB });
    assert.equal(mod._getSessionDeliveryEndpointForTests("sess-A")?.hasSend, true);
    assert.equal(mod._getSessionDeliveryEndpointForTests("sess-B")?.hasSend, true);

    managerA.emit("complete", { runId: "run-A" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(piCalls(piA).length, 1, "origin A receives");
    assert.equal(piCalls(piB).length, 0, "sibling B must not receive A's result");
    assert.ok(piCalls(piA)[0].content.includes("All tests passed"));

    managerB.emit("complete", { runId: "run-B" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(piCalls(piA).length, 1, "A must not receive B's result");
    assert.equal(piCalls(piB).length, 1, "origin B receives its own result");
    assert.ok(piCalls(piB)[0].content.includes("from-B"));
  });

  it("steal accepts an isSessionOnDisk-only host (omp session shape)", async () => {
    // omp's SessionManager has neither isPersisted() nor a `persist` field —
    // only isSessionOnDisk(). Without this branch the host is never stolen and
    // completion stays pendingDelivery forever (#109).
    const pi = createMockPi();
    const manager = createMockManager(
      makeRun({
        sessionId: "sess-omp",
        runId: "run-omp",
        result: { result: { verdict: "delivered" }, agentCount: 1, durationMs: 1 },
      }),
    );
    manager.setSessionId("sess-omp");
    invokePatchedSendCustomMessage({
      sessionManager: {
        getSessionId: () => "sess-omp",
        getSessionName: () => "host-omp",
        isSessionOnDisk: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(pi),
    });
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    mod.bindSessionDelivery("sess-omp", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-omp" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(piCalls(pi).length, 1, "omp-shaped host receives its result");
    assert.ok(piCalls(pi)[0].content.includes("delivered"));
    const stealKeys = () => [...mod._getStealMapForTests().keys()];
    assert.ok(stealKeys().includes("sess-omp"), "omp-shaped host is stolen");
  });

  it("quiet host: bind probes once via pi.sendMessage, captures send, delivers", async () => {
    const pi = createMockPi();
    const manager = createMockManager(
      makeRun({
        sessionId: "sess-quiet",
        runId: "run-quiet",
        result: { result: { verdict: "delivered" }, agentCount: 1, durationMs: 1 },
      }),
    );
    let probeCalls = 0;
    // Emulate the real host wiring: the void extension wrapper synchronously
    // routes through AgentSession.sendCustomMessage, where the prototype patch
    // captures the live session.
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      probeCalls++;
      invokePatchedSendCustomMessage({
        sessionManager: {
          getSessionId: () => "sess-quiet",
          getSessionName: () => "host-quiet",
          isSessionOnDisk: () => true,
        },
        _resourceLoader: { noExtensions: false },
        sendCustomMessage: recordingStableSend(pi),
      });
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-quiet");
    mod.bindSessionDelivery("sess-quiet", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-quiet" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(probeCalls, 1, "exactly one probe per session");
    assert.equal(piCalls(pi).length, 1, "delivery flows after probe capture");
    assert.ok(piCalls(pi)[0].content.includes("delivered"));
  });

  it("explicit-extension host: probe captures when automatic discovery is disabled", async () => {
    const pi = createMockPi();
    const manager = createMockManager(
      makeRun({
        sessionId: "sess-explicit",
        runId: "run-explicit",
        result: { result: { verdict: "delivered" }, agentCount: 1, durationMs: 1 },
      }),
    );
    let probeCalls = 0;
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      probeCalls++;
      invokePatchedSendCustomMessage(
        {
          sessionManager: {
            getSessionId: () => "sess-explicit",
            getSessionName: () => "host-explicit",
            isSessionOnDisk: () => true,
          },
          _resourceLoader: { noExtensions: true },
          sendCustomMessage: recordingStableSend(pi),
        },
        { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
      );
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-explicit");
    mod.bindSessionDelivery("sess-explicit", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-explicit" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(probeCalls, 1, "probe attempted");
    assert.equal(piCalls(pi).length, 1, "explicitly loaded host receives its result");
    assert.ok(piCalls(pi)[0].content.includes("delivered"));
  });

  for (const persistence of [
    { isPersisted: () => false },
    { persist: false },
    {
      isPersisted: () => {
        throw new Error("unavailable");
      },
    },
  ]) {
    it("explicit-extension probe rejects disabled or unreadable persistence", async () => {
      const pi = createMockPi();
      const manager = createMockManager(makeRun({ sessionId: "sess-no-disk", runId: "run-no-disk" }));
      (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
        invokePatchedSendCustomMessage(
          {
            sessionManager: {
              getSessionId: () => "sess-no-disk",
              getSessionName: () => "host-explicit",
              isSessionOnDisk: () => false,
              ...persistence,
            },
            _resourceLoader: { noExtensions: true },
            sendCustomMessage: recordingStableSend(pi),
          },
          { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
        );
      };
      mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
      manager.setSessionId("sess-no-disk");
      mod.bindSessionDelivery("sess-no-disk", pi as unknown as ExtensionAPI, { manager });
      manager.emit("complete", { runId: "run-no-disk" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(piCalls(pi).length, 0, "no unacknowledgeable result may enter the host");
      assert.ok(manager.getPersistence?.().load("run-no-disk")?.pendingDelivery);
    });
  }

  it("omp print-mode host: probe captures despite isSessionOnDisk false at session_start", async () => {
    const pi = createMockPi();
    const manager = createMockManager(
      makeRun({
        sessionId: "sess-omp",
        runId: "run-omp",
        result: { result: { verdict: "delivered" }, agentCount: 1, durationMs: 1 },
      }),
    );
    let probeCalls = 0;
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      probeCalls++;
      invokePatchedSendCustomMessage(
        {
          sessionManager: {
            getSessionId: () => "sess-omp",
            getSessionName: () => "host-omp",
            // omp persists lazily AFTER bind — the on-disk gate must not
            // reject a probe-bearing send (root cause of the E2E failure).
            isSessionOnDisk: () => false,
          },
          _resourceLoader: { noExtensions: false },
          sendCustomMessage: recordingStableSend(pi),
        },
        { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
      );
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-omp");
    mod.bindSessionDelivery("sess-omp", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-omp" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(probeCalls, 1, "probe attempted");
    assert.equal(piCalls(pi).length, 1, "delivery flows after probe capture");
    assert.ok(piCalls(pi)[0].content.includes("delivered"));
  });

  it("probe bypass never captures workflow: child sessions", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: "sess-child", runId: "run-child" }));
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      invokePatchedSendCustomMessage(
        {
          sessionManager: {
            getSessionId: () => "sess-child",
            getSessionName: () => "workflow:run-child",
            isSessionOnDisk: () => false,
          },
          _resourceLoader: { noExtensions: false },
          sendCustomMessage: recordingStableSend(pi),
        },
        { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
      );
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-child");
    mod.bindSessionDelivery("sess-child", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-child" });

    assert.equal(piCalls(pi).length, 0, "child session probe is rejected by the name gate");
  });

  it("probe failure keeps bind fail-closed with pending on disk", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: "sess-throws", runId: "run-throws" }));
    let probeCalls = 0;
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      probeCalls++;
      throw new Error("Extension runtime not initialized.");
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-throws");
    mod.bindSessionDelivery("sess-throws", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-throws" });

    assert.equal(probeCalls, 1, "probe attempted");
    assert.equal(piCalls(pi).length, 0, "no delivery without a captured send");
    assert.ok(manager.getPersistence?.().load("run-throws")?.pendingDelivery, "pending stays on disk");
  });

  it("no probe when the steal map already holds the send", async () => {
    const pi = createMockPi();
    const manager = createMockManager(
      makeRun({
        sessionId: "sess-map",
        runId: "run-map",
        result: { result: { verdict: "delivered" }, agentCount: 1, durationMs: 1 },
      }),
    );
    let probeCalls = 0;
    (pi as unknown as { sendMessage: (m: unknown, o: unknown) => void }).sendMessage = () => {
      probeCalls++;
    };

    invokePatchedSendCustomMessage({
      sessionManager: {
        getSessionId: () => "sess-map",
        getSessionName: () => "host-map",
        isSessionOnDisk: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(pi),
    });
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-map");
    mod.bindSessionDelivery("sess-map", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-map" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(probeCalls, 0, "map hit skips the probe");
    assert.equal(piCalls(pi).length, 1, "delivery uses the pre-captured send");
  });

  it("probe is capture-only: never forwarded to the session's sendCustomMessage", () => {
    let spyCalls = 0;
    const messages: unknown[] = ["pre-existing"];
    invokePatchedSendCustomMessage(
      {
        agent: { state: { messages } },
        sessionManager: {
          getSessionId: () => "sess-probe-only",
          getSessionName: () => "host-probe-only",
          // probe-bearing sends bypass the persistence gate — omit isSessionOnDisk
        },
        _resourceLoader: { noExtensions: false },
        sendCustomMessage: () => {
          spyCalls++;
          return Promise.resolve();
        },
      },
      { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
    );

    assert.equal(spyCalls, 0, "probe must never reach the host session's send");
    assert.equal(messages.length, 1, "probe must never append to agent.state.messages");
    assert.ok(mod._getStealMapForTests().has("sess-probe-only"), "capture happened despite the swallow");
  });

  it("failed probe is retried on the next bind (no pre-marked probed set)", async () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: "sess-retry", runId: "run-retry" }));
    let sendMessageCalls = 0;
    const throwingPi = pi as unknown as { sendMessage: (m: unknown, o: unknown) => void };
    throwingPi.sendMessage = () => {
      sendMessageCalls++;
      throw new Error("Extension runtime not initialized.");
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-retry");
    mod.bindSessionDelivery("sess-retry", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-retry" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sendMessageCalls, 1);
    assert.equal(piCalls(pi).length, 0, "first bind fail-closed");
    assert.ok(manager.getPersistence?.().load("run-retry")?.pendingDelivery, "pending stays on disk");

    // Second bind: a working pi whose probe routes through the capture patch.
    const recoveringPi = pi as unknown as { sendMessage: (m: unknown, o: unknown) => void };
    recoveringPi.sendMessage = () => {
      sendMessageCalls++;
      invokePatchedSendCustomMessage(
        {
          sessionManager: {
            getSessionId: () => "sess-retry",
            getSessionName: () => "host-retry",
            isSessionOnDisk: () => false,
          },
          _resourceLoader: { noExtensions: false },
          sendCustomMessage: recordingStableSend(pi),
        },
        { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
      );
    };
    mod.bindSessionDelivery("sess-retry", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "run-retry" });

    assert.equal(sendMessageCalls, 2, "the failed probe was retried, not skipped");
    assert.equal(piCalls(pi).length, 1, "delivery flows after the retried probe captures");
    assert.equal(piCalls(pi)[0].triggerTurn, true);
  });

  it("dropSessionDelivery clears probed state: a new bind probes again", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun({ sessionId: "sess-dropped", runId: "run-dropped" }));
    let probeCalls = 0;
    const override = pi as unknown as { sendMessage: (m: unknown, o: unknown) => void };
    override.sendMessage = () => {
      probeCalls++;
      invokePatchedSendCustomMessage(
        {
          sessionManager: {
            getSessionId: () => "sess-dropped",
            getSessionName: () => "host-dropped",
            isSessionOnDisk: () => false,
          },
          _resourceLoader: { noExtensions: false },
          sendCustomMessage: recordingStableSend(pi),
        },
        { customType: mod.DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false },
      );
    };

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("sess-dropped");
    mod.bindSessionDelivery("sess-dropped", pi as unknown as ExtensionAPI, { manager });
    assert.equal(probeCalls, 1, "first bind probes");
    assert.equal(mod._isProbedForTests("sess-dropped"), true, "successful probe marks the session");

    mod.dropSessionDelivery("sess-dropped");
    assert.equal(mod._isProbedForTests("sess-dropped"), false, "drop forgets the probe mark");
    mod.bindSessionDelivery("sess-dropped", pi as unknown as ExtensionAPI, { manager });
    assert.equal(probeCalls, 2, "post-drop bind probes again");
  });

  it("bindCore capture path captures a persisted host without any probe", () => {
    const pi = createMockPi();
    invokePatchedBindExtensionCore({
      sessionManager: {
        getSessionId: () => "sess-bindcore",
        getSessionName: () => "host-bindcore",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(pi),
    });

    assert.ok(mod._getStealMapForTests().has("sess-bindcore"), "bindCore captured the send");
    assert.equal(
      (pi as unknown as { _calls: DeliveryCall[] })._calls.length,
      0,
      "no probe needed: capture happened at bindCore",
    );
  });

  it("steal map pins only the host session; drop releases the host closure", () => {
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: false,
        getSessionId: () => "child-mem",
        getSessionName: () => "",
      },
      sendCustomMessage: async () => {},
    });
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => "child-noext",
        getSessionName: () => "",
      },
      _resourceLoader: { noExtensions: true },
      sendCustomMessage: async () => {},
    });
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => "child-named",
        getSessionName: () => "workflow:run-1 agent",
      },
      sendCustomMessage: async () => {},
    });
    const hostSend: StableSend = async () => {};
    mod._registerBoundSessionSendForTests("host-1", hostSend);

    const stealKeys = () => [...mod._getStealMapForTests().keys()];
    assert.ok(!stealKeys().includes("child-mem"), "in-memory child must not pin");
    assert.ok(!stealKeys().includes("child-noext"), "noExtensions child must not pin");
    assert.ok(!stealKeys().includes("child-named"), "workflow: child must not pin");
    assert.ok(stealKeys().includes("host-1"), "host session is stolen");
    // The captured value must be the EXACT send the host registered — the steal
    // map holds the session-stable original, never a wrapper or a stale copy
    // from an earlier session (T5).
    assert.equal(mod._getStealMapForTests().get("host-1"), hostSend, "steal map holds the exact original send");

    mod.dropSessionDelivery("host-1");
    assert.ok(!stealKeys().includes("host-1"), "drop releases the host send closure");
    assert.equal(mod._getStealMapForTests().get("host-1"), undefined, "drop clears the map entry entirely");
    assert.equal(mod._getSessionDeliveryEndpointForTests("host-1"), undefined, "drop clears the endpoint too");
  });

  it("live sendCustomMessage capture: host session send is used for delivery end to end", async () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    // Production capture path: a live host AgentSession's sendCustomMessage is
    // wrapped by the patch, so invoking it steals the session-stable send.
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingStableSend(pi),
    });

    assert.ok(mod._getStealMapForTests().has(SESSION), "host send captured into steal map");

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    // Production session_start: steal map is the only send source.
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const calls = piCalls(pi);
    assert.equal(calls.length, 1, "captured send delivers the result");
    assert.equal(calls[0].triggerTurn, true, "captured send must triggerTurn");
    assert.ok(calls[0].content.includes("All tests passed"));
  });

  it("captured host send receives the exact production payload (T1)", async () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());
    const exact: ExactSendCall[] = [];

    // A live host AgentSession send is captured; the delivery path must invoke
    // the captured send with EXACTLY the arguments tryDeliverEndpoint sends:
    // {customType:"workflow-result", content, display:true} and
    // {triggerTurn:true, deliverAs:"followUp"}.
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: recordingSendExact(exact),
    });

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });

    await Promise.resolve();
    await Promise.resolve();

    assert.equal(exact.length, 1, "captured host send is invoked exactly once");
    assert.equal(exact[0].message.customType, "workflow-result");
    assert.equal(exact[0].message.display, true);
    assert.ok(exact[0].message.content?.includes("All tests passed"), "content is the delivered result text");
    assert.equal(exact[0].options?.triggerTurn, true, "delivery must triggerTurn");
    assert.equal(exact[0].options?.deliverAs, "followUp", "delivery must be queued as followUp");
    // ACK cleared the pending marker.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(
      manager.getPersistence?.().load("test-run-1")?.pendingDelivery,
      undefined,
      "cleared after thenable ACK",
    );
  });

  it("triggerTurn non-streaming starts a real faux-provider host turn (T4)", { timeout: 10_000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "pi-delivery-host-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "pi-delivery-host-cwd-"));
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let releaseFauxResponse = () => {};

    try {
      await withFakeHomeAsync(home, async () => {
        let resolveStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          resolveStarted = resolve;
        });
        const released = new Promise<void>((resolve) => {
          releaseFauxResponse = resolve;
        });
        const core = createFauxCore({
          provider: "fauxtest-host-delivery",
          models: [{ id: "faux-model", name: "Faux Model", contextWindow: 128000, maxTokens: 4096 }],
        });
        core.setResponses([
          async () => {
            resolveStarted();
            await released;
            return fauxAssistantMessage("deterministic host response", { stopReason: "stop" });
          },
        ]);
        const registry = await fauxRegistry(home, "fauxtest-host-delivery", core);
        const model = registry.find("fauxtest-host-delivery", "faux-model");
        assert.ok(model, "the faux registry must expose the deterministic model");
        const modelRuntime = runtimeOf(registry) as ModelRuntime;

        // Install the same prototype capture used by extensions/workflow.ts
        // before constructing the persistent host session. The test helper below
        // also registers the live object explicitly, keeping this test robust if
        // a host SDK moves capture earlier or later in session construction.
        mod.installHostSessionCapture(AgentSession);
        const sessionManager = SessionManager.create(cwd, join(home, "sessions"));
        session = (
          await createAgentSession({
            cwd,
            agentDir: home,
            model,
            modelRuntime,
            sessionManager,
            tools: [],
          })
        ).session;

        const settled: string[] = [];
        session.subscribe((event) => {
          if (event.type === "agent_settled") settled.push(event.type);
        });
        const sendCalls: Array<{
          message: { customType?: string; content?: unknown; display?: boolean };
          options?: { triggerTurn?: boolean; deliverAs?: string };
        }> = [];
        let realSendCompletion: Promise<void> | undefined;
        const realSend = session.sendCustomMessage.bind(session);
        session.sendCustomMessage = ((message, options) => {
          sendCalls.push({
            message: { customType: message.customType, content: message.content, display: message.display },
            options,
          });
          realSendCompletion = realSend(message, options);
          return realSendCompletion;
        }) as typeof session.sendCustomMessage;

        const pi = createMockPi();
        const manager = createMockManager(makeRun({ sessionId: session.sessionId }));
        mod._registerHostSessionForTests(session);
        mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
        manager.setSessionId(session.sessionId);
        mod.bindSessionDelivery(session.sessionId, pi as unknown as ExtensionAPI, { manager });
        manager.emit("complete", { runId: "test-run-1" });

        await started;
        assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pendingDelivery stays before ACK");
        assert.ok(realSendCompletion, "delivery must have entered the real sendCustomMessage");
        releaseFauxResponse();
        await realSendCompletion;
        await session.waitForIdle();
        await Promise.resolve();
        await Promise.resolve();

        assert.equal(core.state.callCount, 1, "delivery must start exactly one deterministic faux-provider turn");
        assert.equal(sendCalls.length, 1, "delivery must invoke the live host sendCustomMessage once");
        assert.equal(sendCalls[0].message.customType, "workflow-result");
        assert.equal(sendCalls[0].message.display, true);
        assert.equal(sendCalls[0].options?.triggerTurn, true, "delivery must trigger a new host turn");
        assert.equal(sendCalls[0].options?.deliverAs, "followUp");
        const resultEntry = session.sessionManager
          .getBranch()
          .find((entry) => entry.type === "custom_message" && entry.customType === "workflow-result") as
          | { content?: unknown; display?: boolean }
          | undefined;
        assert.ok(resultEntry, "the workflow-result must be persisted by the real SessionManager");
        assert.equal(typeof resultEntry.content, "string");
        assert.equal(resultEntry.content, sendCalls[0].message.content, "persist the exact delivered content");
        assert.equal(resultEntry.display, true, "persist the display flag");
        assert.match(String(resultEntry.content), /All tests passed/);
        assert.ok(settled.includes("agent_settled"), "the real host turn must settle");
        assert.equal(
          manager.getPersistence?.().load("test-run-1")?.pendingDelivery,
          undefined,
          "pendingDelivery clears only after the real send ACK",
        );
        assert.ok(
          session.sessionFile?.startsWith(join(home, "sessions")),
          "host persistence stays in the isolated home",
        );
      });
    } finally {
      releaseFauxResponse();
      session?.dispose();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("child session sendCustomMessage is not captured and never delivers", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    // A workflow child (in-memory SessionManager) invoking sendCustomMessage
    // must not be pinned — it is not the host session.
    invokePatchedSendCustomMessage({
      sessionManager: {
        persist: false,
        getSessionId: () => "child-mem",
        getSessionName: () => "",
      },
      sendCustomMessage: recordingStableSend(pi),
    });
    assert.ok(!mod._getStealMapForTests().has("child-mem"), "child must not be stolen");

    // Even if the child's id were somehow bound, a delivery routed to it has no
    // host endpoint — fail closed, nothing sent, marker stays pending.
    mod._registerBoundSessionSendForTests("child-mem", recordingStableSend(pi));
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId("child-mem");
    mod.bindSessionDelivery("child-mem", pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });

    assert.equal(piCalls(pi).length, 0, "child send must never be used for delivery");
    assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pending stays for a real host bind");
  });

  it("non-thenable captured send fails closed: pending stays (no false ACK)", async () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());
    const history = createPersistedDeliveryHistory();

    // A captured host send that does not return a thenable (fire-and-forget)
    // must not be trusted as an ACK — content stays pending on disk.
    const nonThenable = () => {
      pi._calls.push({ content: "fired", customType: "workflow-result" });
      return undefined;
    };
    mod._registerHostSessionForTests({
      isStreaming: false,
      isIdle: true,
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
        getBranch: () => history.branch,
        getSessionFile: () => history.sessionFile,
      },
      subscribe: () => () => {},
      _resourceLoader: { noExtensions: false },
      // The delivery path invokes the captured host send with a real host
      // receiver (the fix forwards on the live session), so the stub needs the
      // internals sendCustomMessage touches; the send itself is still the
      // non-thenable function under test.
      sendCustomMessage: captureStub(nonThenable),
    });
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The captured send IS attempted (through the live receiver), but because it
    // returns no thenable it must not be trusted as an ACK — no triggerTurn, and
    // the marker stays pending on disk.
    assert.equal(piCalls(pi).length, 1, "captured non-thenable send is attempted");
    assert.equal(piCalls(pi)[0].triggerTurn, undefined, "non-thenable send never ACKs (fail closed)");
    assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pending stays (fail closed)");
  });

  it("failed captured send leaves pending; next bind flushes", async () => {
    const pi = createMockPi();
    const freshPi = createMockPi();
    const manager = createMockManager(makeRun());

    // A captured host send that returns a rejecting thenable: no ACK, marker
    // stays pending until a healthy generation binds and flushes. The captured
    // send runs with a real host receiver (fix: forward on the live session),
    // so the stub supplies the internals sendCustomMessage touches.
    const failingSend = () => Promise.reject(new Error("network blip"));
    mod._registerHostSessionForTests({
      sessionManager: {
        persist: true,
        getSessionId: () => SESSION,
        getSessionName: () => "chat",
        isPersisted: () => true,
      },
      _resourceLoader: { noExtensions: false },
      sendCustomMessage: captureStub(failingSend),
    });
    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });

    // Let the failing send settle (reject + in-flight release) before rebinding,
    // so the next generation's flush picks the run up cleanly.
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pending stays after failed send");

    // Rebind with a healthy send: flush retries the delivery and clears pending.
    mod.bindSessionDelivery(SESSION, freshPi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(freshPi),
    });
    const calls = piCalls(freshPi);
    assert.equal(calls.length, 1, "healthy generation flushes the pending delivery");
    assert.ok(calls[0].content.includes("All tests passed"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, undefined, "cleared after ACK");
  });

  it("append-only is not an ACK; pending stays until a thenable send exists", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());
    const appended: string[] = [];

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, {
      manager,
      sessionManager: {
        getSessionId: () => SESSION,
        appendCustomMessageEntry: (_customType, content) => {
          appended.push(typeof content === "string" ? content : JSON.stringify(content));
          return "entry";
        },
      },
    });
    manager.emit("complete", { runId: "test-run-1" });

    assert.equal(piCalls(pi).length, 0, "never fall back to pi.sendMessage");
    assert.equal(appended.length, 0, "append must not be treated as delivery");
    assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pending stays on disk");
    assert.equal(mod._getSessionDeliveryEndpointForTests(SESSION)?.hasSend, false);
  });

  it("no endpoint → disk pending; later session_start bind flushes", async () => {
    const pi = createMockPi();
    const run = makeRun();
    const manager = createMockManager(run);

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    // No bindSessionDelivery yet.
    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(piCalls(pi).length, 0, "fail closed without endpoint");

    const disk = manager.getPersistence?.().load("test-run-1");
    assert.ok(disk?.pendingDelivery, "pending marker persisted to disk");

    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(pi),
    });
    assert.equal(piCalls(pi).length, 1, "bind flushes disk pending");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, undefined, "cleared after flush");
  });

  const allFailScript = `export const meta = { name: 'all_fail_cold', description: 'all agents fail' }
return await agent('x', { label: 'solo' })`;

  const failingAgent = {
    async run() {
      throw new WorkflowError("prompt-capture: boom", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { recoverable: true });
    },
  };

  /** Complete an all-failed background run with no endpoint bound, leaving delivery pending on disk. */
  async function completeAllFailedUndelivered(cwd: string): Promise<{ runId: string; manager: WorkflowManager }> {
    const manager = new WorkflowManager({ cwd, agent: failingAgent });
    mod.installResultDelivery(createMockPi(), manager);
    manager.setSessionId(SESSION);
    const { runId, promise } = manager.startInBackground(allFailScript);
    await promise;
    assert.ok(manager.getPersistence().load(runId)?.pendingDelivery, "delivery is left pending on disk");
    return { runId, manager };
  }

  /** A fresh manager on the same cwd, as after a process restart, bound to SESSION. */
  function deliverFromFreshManager(cwd: string): DeliveryCall[] {
    const pi = createMockPi();
    const fresh = new WorkflowManager({ cwd });
    mod.installResultDelivery(pi, fresh);
    fresh.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi, { manager: fresh, stableSend: recordingStableSend(pi) });
    return piCalls(pi);
  }

  it("cold reload delivers the empty-fleet warning of a pending completed run", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-cold-warning-"));
    try {
      await completeAllFailedUndelivered(cwd);
      mod._resetDeliveryRegistriesForTests();

      const calls = deliverFromFreshManager(cwd);
      assert.equal(calls.length, 1, "the fresh manager flushes the pending delivery");
      assert.match(calls[0].content, /no usable results/);
      assert.match(calls[0].content, /solo: prompt-capture: boom/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("cold reload never promotes log lines to completion warnings", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-cold-logs-"));
    try {
      const { runId, manager } = await completeAllFailedUndelivered(cwd);
      // A record written before warnings were persisted: the warning text survives
      // only as a log line, which must not be re-read as a current warning.
      const persistence = manager.getPersistence();
      const state = persistence.load(runId);
      assert.ok(state);
      assert.ok(state.logs.some((line) => line.includes("no usable results")));
      delete (state as { warnings?: unknown }).warnings;
      persistence.save(state);
      mod._resetDeliveryRegistriesForTests();

      const calls = deliverFromFreshManager(cwd);
      assert.equal(calls.length, 1);
      assert.doesNotMatch(calls[0].content, /no usable results/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("a resumed run that succeeds carries no warning from its failed earlier execution", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-resume-warning-"));
    const controlled = controlledAgent();
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string) {
          if (prompt.includes("fail")) return failingAgent.run();
          return controlled.runner.run();
        },
      },
    });
    manager.on("error", () => {});
    try {
      mod.installResultDelivery(createMockPi(), manager);
      manager.setSessionId(SESSION);
      const { runId, promise } = manager.startInBackground(`export const meta = { name: 'resume_ok', description: 'r' }
const a = await agent('fail', { label: 'a' })
const b = await agent('wait', { label: 'b' })
return { a, b }`);
      await controlled.waitForCalls(1);
      assert.equal(manager.pause(runId), true);
      controlled.resolve(0);
      await promise.catch(() => {});

      assert.equal(await manager.resume(runId), true);
      await controlled.waitForCalls(2);
      controlled.resolve(1, "ok");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(manager.getRun(runId)?.status, "completed");
      assert.equal(manager.getPersistence().load(runId)?.warnings, undefined);
      mod._resetDeliveryRegistriesForTests();

      const calls = deliverFromFreshManager(cwd);
      assert.equal(calls.length, 1);
      assert.doesNotMatch(calls[0].content, /no usable results/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("bind without stableSend stays fail-closed and keeps pending", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());

    mod.installResultDelivery(pi as unknown as ExtensionAPI, manager);
    manager.setSessionId(SESSION);
    // Registered fail-closed: steal map empty, no stableSend (and append is not ACK).
    mod.bindSessionDelivery(SESSION, pi as unknown as ExtensionAPI, { manager });
    manager.emit("complete", { runId: "test-run-1" });

    assert.equal(piCalls(pi).length, 0, "no stableSend → never fall back to pi.sendMessage");
    assert.ok(manager.getPersistence?.().load("test-run-1")?.pendingDelivery, "pending stays on disk");
  });

  it("suspended endpoint never sends", () => {
    const pi = createMockPi();
    const manager = createMockManager(makeRun());
    setup(pi, manager);
    mod.suspendSessionDelivery(SESSION);
    assert.equal(mod._getSessionDeliveryEndpointForTests(SESSION)?.suspended, true);

    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(piCalls(pi).length, 0);
  });

  it("sessionId mismatch never sends to the wrong endpoint", () => {
    const piA = createMockPi();
    const piB = createMockPi();
    // Run belongs to A, but only B is bound.
    const manager = createMockManager(makeRun({ sessionId: "sess-A" }));
    manager.setSessionId("sess-B");
    mod.installResultDelivery(piB as unknown as ExtensionAPI, manager);
    mod.bindSessionDelivery("sess-B", piB as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(piB),
    });

    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(piCalls(piB).length, 0, "B must not get A's run");
    assert.equal(piCalls(piA).length, 0);

    // Later A binds and receives the pending delivery.
    mod.bindSessionDelivery("sess-A", piA as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(piA),
    });
    assert.equal(piCalls(piA).length, 1, "origin A flushes pending");
  });

  it("#143 suspend/resume still delivers after replacement bind", () => {
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi1, manager);
    // session_shutdown
    mod.suspendResultDelivery(manager);
    manager.emit("complete", { runId: "test-run-1" });
    assert.equal(piCalls(pi1).length, 0);

    // New generation session_start: adopt then rebind (do not poke run.sessionId).
    const newSession = "sess-replaced";
    const previous = manager.getSessionId();
    if (typeof manager.adoptLiveRunsToSession === "function") {
      manager.adoptLiveRunsToSession(newSession, previous);
    }
    manager.setSessionId(newSession);
    mod.bindSessionDelivery(newSession, pi2 as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(pi2),
    });

    assert.equal(piCalls(pi2).length, 1, "replacement session receives pending");
    assert.equal(piCalls(pi1).length, 0, "old session stays silent");
  });

  // ── Holder refresh on re-call ──

  it("rebinds send on bindSessionDelivery for stale ctx recovery", () => {
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    const manager = createMockManager(makeRun());

    setup(pi1, manager);
    // Re-bind with second pi (fresh after reload)
    mod.bindSessionDelivery(SESSION, pi2 as unknown as ExtensionAPI, {
      manager,
      stableSend: recordingStableSend(pi2),
    });

    manager.emit("complete", { runId: "test-run-1" });

    assert.equal(piCalls(pi1).length, 0, "pi1 should not be used after rebind");
    assert.equal(piCalls(pi2).length, 1, "pi2 should receive the delivery");
  });

  it("refreshes the live delivery settings loader across reload generations", () => {
    const pi1 = createMockPi();
    const pi2 = createMockPi();
    const manager = createMockManager(makeRun({ result: { result: { note: "z".repeat(200) } } }));

    mod.installResultDelivery(pi1 as unknown as ExtensionAPI, manager, {
      loadSettings: () => ({ deliveredResultMaxChars: 400 }),
    });
    manager.setSessionId(SESSION);
    mod.bindSessionDelivery(SESSION, pi1 as unknown as ExtensionAPI, {
      manager,
      loadSettings: () => ({ deliveredResultMaxChars: 400 }),
      stableSend: recordingStableSend(pi1),
    });
    mod.bindSessionDelivery(SESSION, pi2 as unknown as ExtensionAPI, {
      manager,
      loadSettings: () => ({ deliveredResultMaxChars: 40 }),
      stableSend: recordingStableSend(pi2),
    });
    manager.emit("complete", { runId: "test-run-1" });

    const content = piCalls(pi2)[0]?.content ?? "";
    assert.match(content, /truncated/, "the reused listener reads settings from the fresh generation");
  });
});

// ─── installTaskPanel ─────────────────────────────────────────────────────────

describe("installTaskPanel", () => {
  it("registers a widget named workflow-tasks with belowEditor placement", () => {
    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (...args: unknown[]) => unknown;
      listRuns: () => unknown[];
    };
    manager.getRun = () => null;
    manager.listRuns = () => [];

    let registeredName = "";
    let registeredPlacement = "";
    const ui = {
      setWidget: (name: string, _factory: unknown, opts: { placement?: string }) => {
        registeredName = name;
        registeredPlacement = opts.placement ?? "";
      },
    };

    mod.installTaskPanel(null, manager, ui);
    assert.equal(registeredName, "workflow-tasks");
    assert.equal(registeredPlacement, "belowEditor");
  });

  it("repaints on agentModel, so a running agent's corrected model reaches the panel", () => {
    // The manager corrects agent.model IN PLACE on the live snapshot, so without a
    // repaint subscription the panel keeps showing the pre-resolution model until
    // some unrelated event happens to fire.
    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (...args: unknown[]) => unknown;
      listRuns: () => unknown[];
    };
    manager.getRun = () => undefined;
    manager.listRuns = () => [];

    let factory: ((tui: { requestRender(): void }, theme: unknown) => { dispose?(): void }) | undefined;
    const ui = {
      setWidget: (_name: string, registeredFactory: typeof factory) => {
        factory = registeredFactory;
      },
    };

    mod.installTaskPanel(null, manager, ui);
    let renders = 0;
    const component = factory?.(
      { requestRender: () => renders++ },
      {
        fg: (_c: string, t: string) => t,
        bold: (t: string) => t,
      },
    );

    manager.emit("agentModel", { runId: "a", agentId: 1, id: "a:0", label: "x", model: "prov/real-model" });
    assert.equal(renders, 1, "agentModel must be in RUN_EVENTS");

    component?.dispose?.();
    manager.emit("agentModel", { runId: "a", agentId: 1, id: "a:0", label: "x", model: "prov/real-model" });
    assert.equal(renders, 1, "dispose must unsubscribe it again (symmetric with RUN_EVENTS)");
  });

  it("passes the render width through to the task panel", () => {
    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (...args: unknown[]) => unknown;
      listRuns: () => unknown[];
    };
    manager.getRun = () => undefined;
    manager.listRuns = () => [
      {
        runId: "a",
        workflowName: "handle_gh_issues_11_12_with_a_long_suffix",
        status: "running",
        agents: [{ status: "done" }, { status: "running" }],
        logs: [],
      },
    ];

    let factory:
      | ((
          tui: { requestRender(): void },
          theme: { fg(color: string, text: string): string; bold(text: string): string },
        ) => { render(width: number): string[] })
      | undefined;
    const ui = {
      setWidget: (_name: string, registeredFactory: typeof factory) => {
        factory = registeredFactory;
      },
    };
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

    mod.installTaskPanel(null, manager, ui);
    const component = factory?.({ requestRender: () => {} }, theme);
    const lines = component?.render(24) ?? [];

    assert.ok(lines.length > 0, "panel should render active runs");
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 24, `line exceeds width: ${visibleWidth(line)} > 24`);
    }
  });
});

describe("renderPanel", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

  it("hints that finished runs are kept in /workflows history", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const manager = {
      listRuns: () => [
        { runId: "a", workflowName: "live", status: "running", agents: [{ status: "done" }], logs: [] },
        { runId: "b", workflowName: "old", status: "completed", agents: [], logs: [] },
        { runId: "c", workflowName: "older", status: "aborted", agents: [], logs: [] },
      ],
      getRun: () => undefined,
    };
    const lines = renderPanel(manager as never, theme as never);
    assert.ok(
      lines.some((l) => /2 finished kept in history/.test(l)),
      "hint should report the finished-run count",
    );
    assert.ok(
      lines.some((l) => l.includes("/workflows")),
      "hint should point at /workflows",
    );
  });

  it("renders nothing when no run is active", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const manager = {
      listRuns: () => [{ runId: "b", workflowName: "old", status: "completed", agents: [], logs: [] }],
      getRun: () => undefined,
    };
    assert.deepEqual(renderPanel(manager as never, theme as never), []);
  });

  it("renders each pending delivery row with its actual terminal status", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const manager = {
      listRuns: () => [
        {
          runId: "p",
          workflowName: "pending-completed",
          status: "completed",
          pendingDelivery: { kind: "complete" },
          agents: [],
          logs: [],
        },
        {
          runId: "f",
          workflowName: "pending-failed",
          status: "failed",
          pendingDelivery: { kind: "error" },
          agents: [],
          logs: [],
        },
        {
          runId: "a",
          workflowName: "pending-aborted",
          status: "aborted",
          pendingDelivery: { kind: "text" },
          agents: [],
          logs: [],
        },
      ],
      getRun: () => undefined,
    };
    const lines = renderPanel(manager as never, theme as never);
    assert.ok(lines.some((l) => l.includes("completed, result delivery pending")));
    assert.ok(lines.some((l) => l.includes("failed, result delivery pending")));
    assert.ok(lines.some((l) => l.includes("aborted, result delivery pending")));
    assert.ok(lines.some((l) => l.includes("Workflows pending delivery (3):")));
  });

  it("truncates every rendered line to the requested visible width", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const ansiTheme = {
      fg: (_c: string, t: string) => `\x1b[2m${t}\x1b[22m`,
      bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
    };
    const manager = {
      listRuns: () => [
        {
          runId: "a",
          workflowName: "handle_gh_issues_11_12_中文_🙂_very_long_workflow_name",
          status: "running",
          agents: [{ status: "done" }, { status: "running" }],
          logs: [],
        },
        { runId: "b", workflowName: "old", status: "completed", agents: [], logs: [] },
      ],
      getRun: () => ({
        snapshot: {
          currentPhase: "Issue implementation phase with a very long suffix",
          agents: [{ status: "done" }, { status: "running" }],
        },
      }),
    };

    const lines = renderPanel(manager as never, ansiTheme as never, 42);

    assert.ok(lines.length > 0, "panel should render active runs");
    assert.ok(
      lines.some((line) => line.includes("...")),
      "at least one line should be truncated",
    );
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 42, `line exceeds width: ${visibleWidth(line)} > 42`);
    }
  });
});

// ─── token/s rolling-window math ────────────────────────────────────────────────

describe("token rate", () => {
  it("returns 0 with fewer than two samples and after clearing", async () => {
    const { sampleTokens, tokensPerSecond, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("rate-a");
    assert.equal(tokensPerSecond("rate-a"), 0);
    sampleTokens("rate-a", 100, 1000);
    assert.equal(tokensPerSecond("rate-a"), 0);
    sampleTokens("rate-a", 1100, 2000);
    assert.equal(tokensPerSecond("rate-a"), 1000, "1000 tokens over 1s = 1000 tok/s");
    clearTokenSamples("rate-a");
    assert.equal(tokensPerSecond("rate-a"), 0, "cleared samples reset the rate");
  });

  it("computes the rate over the oldest-to-newest window", async () => {
    const { sampleTokens, tokensPerSecond, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("rate-b");
    sampleTokens("rate-b", 0, 1000);
    sampleTokens("rate-b", 1000, 2000);
    sampleTokens("rate-b", 1500, 3000);
    // (1500 - 0) tokens over (3000 - 1000) ms = 750 tok/s
    assert.equal(tokensPerSecond("rate-b"), 750);
  });

  it("decays to 0 when the total plateaus (stall detection)", async () => {
    const { sampleTokens, tokensPerSecond, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("rate-c");
    sampleTokens("rate-c", 0, 0);
    sampleTokens("rate-c", 1000, 1000);
    assert.equal(tokensPerSecond("rate-c"), 1000);
    // A stall: same total sampled > 10s later ages out the growth window → 0 tok/s.
    sampleTokens("rate-c", 1000, 12000);
    assert.equal(tokensPerSecond("rate-c"), 0, "stalled agent shows 0 tok/s");
  });
});

// ─── detailed progress panel ─────────────────────────────────────────────────────

describe("renderPanelDetailed", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

  // `blueTokens` drives the first agent's live token count; the run aggregate and
  // token/s are summed from per-agent tokens (the run-level tokenUsage aggregate is
  // not live — see renderPanelDetailed), so growing blueTokens grows the rate.
  function detailedManager(blueTokens: number, status = "running", estimated = false) {
    const snapshot = {
      name: "auth_audit",
      phases: ["Scan", "Review"],
      currentPhase: "Scan",
      logs: [],
      agents: [
        {
          id: 1,
          label: "discover_routes",
          status: "done",
          phase: "Scan",
          tokens: blueTokens,
          ...(estimated
            ? {
                tokenUsage: {
                  input: 0,
                  output: blueTokens,
                  total: blueTokens,
                  cacheRead: 0,
                  cacheWrite: 0,
                  cost: 0,
                  estimated: true,
                },
              }
            : {}),
          model: "anthropic/claude-haiku-4-5",
        },
        { id: 2, label: "audit_auth", status: "running", phase: "Scan", tokens: 1800 },
        { id: 3, label: "scan_middleware", status: "queued", phase: "Scan" },
        { id: 4, label: "cross_check", status: "queued", phase: "Review" },
      ],
      // Only `cost` is read from the run-level aggregate (it lands when the run ends).
      tokenUsage: { total: 0, input: 0, output: 0, cost: 0.02 },
    };
    return {
      listRuns: () => [
        { runId: "r1", workflowName: "auth_audit", status, agents: snapshot.agents, tokenUsage: snapshot.tokenUsage },
      ],
      getRun: (id: string) => (id === "r1" ? { snapshot, status } : undefined),
    };
  }

  it("renders a per-agent fresh/cache split when tokenUsage is present", async () => {
    const { renderPanelDetailed } = await import("../src/task-panel.js");
    const snapshot = {
      name: "wf",
      phases: ["Scan"],
      currentPhase: "Scan",
      logs: [],
      agents: [
        {
          id: 1,
          label: "cached_agent",
          status: "done",
          phase: "Scan",
          tokens: 3100000,
          // Opus-style: little fresh input+output, most of it cheap cache reads.
          tokenUsage: { input: 80000, output: 20000, total: 3100000, cacheRead: 3000000, cacheWrite: 0, cost: 0.4 },
          model: "github-copilot/claude-opus-4.8",
        },
      ],
      tokenUsage: { total: 0, input: 0, output: 0, cost: 0 },
    };
    const manager = {
      listRuns: () => [
        {
          runId: "r2",
          workflowName: "wf",
          status: "running",
          agents: snapshot.agents,
          tokenUsage: snapshot.tokenUsage,
        },
      ],
      getRun: (id: string) => (id === "r2" ? { snapshot, status: "running" } : undefined),
    };
    const lines = renderPanelDetailed(manager as never, theme as never, undefined, 8, 1000);
    assert.ok(
      lines.some((l) => l.includes("[1] ✓ cached_agent") && /100\.0K tok/.test(l) && /3\.0M cached/.test(l)),
      `expected a per-agent tok/cached row, got:\n${lines.join("\n")}`,
    );
  });

  it("keeps the scalar estimate for cost-only agents instead of a zero breakdown (#57 regression)", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("r3");
    const snapshot = {
      name: "wf3",
      phases: ["P"],
      currentPhase: "P",
      logs: [],
      agents: [
        {
          id: 1,
          label: "cost_only",
          status: "done",
          phase: "P",
          tokens: 384,
          // Provider billed cost but reported zero token counts.
          tokenUsage: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
        },
      ],
      tokenUsage: { total: 0, input: 0, output: 0, cost: 0.02 },
    };
    const manager = {
      listRuns: () => [
        {
          runId: "r3",
          workflowName: "wf3",
          status: "running",
          agents: snapshot.agents,
          tokenUsage: snapshot.tokenUsage,
        },
      ],
      getRun: (id: string) => (id === "r3" ? { snapshot, status: "running" } : undefined),
    };
    const lines = renderPanelDetailed(manager as never, theme as never, undefined, 8, 1000);
    assert.ok(
      lines.some((l) => l.includes("[1] ✓ cost_only") && /384 tok/.test(l)),
      `cost-only agent should show its scalar estimate, got:\n${lines.join("\n")}`,
    );
    // The run header guard must agree with the value it gates (no "0 tok" beside a real cost).
    assert.ok(
      lines.some((l) => /wf3/.test(l) && /384 tok/.test(l) && /\$0\.02/.test(l)),
      `run header should show the estimate and the cost, got:\n${lines.join("\n")}`,
    );
    assert.ok(!lines.some((l) => /\b0 tok/.test(l)), `no zero breakdown anywhere:\n${lines.join("\n")}`);
  });

  it("renders aggregate tokens, cost, phases, and per-agent rows", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("r1");
    // discover_routes 2100 + audit_auth 1800 = 3900 → "3.9K tok" aggregate.
    const lines = renderPanelDetailed(detailedManager(2100) as never, theme as never, undefined, 8, 1000);
    const text = lines.join("\n");

    assert.ok(/auth_audit/.test(text), "shows the run name");
    assert.ok(/1\/4 agents/.test(text), "shows done/total agents");
    assert.ok(/3\.9K tok/.test(text), "shows aggregate tokens summed from per-agent tokens");
    assert.ok(/\$0\.02/.test(text), "shows cost");
    // Phase headers
    assert.ok(
      lines.some((l) => l.includes("▶ Scan") && /1\/3 agents/.test(l) && /3\.9K tok/.test(l)),
      "Scan phase header with subtotal",
    );
    assert.ok(
      lines.some((l) => l.includes("Review") && /0\/1 agents/.test(l)),
      "Review phase header",
    );
    // Agent rows: status icons + label + tokens + model
    assert.ok(
      lines.some((l) => l.includes("[1] ✓ discover_routes") && /2\.1K tok/.test(l) && /claude-haiku-4-5/.test(l)),
      "done agent row with model",
    );
    assert.ok(
      lines.some((l) => l.includes("[2] ● audit_auth") && /1\.8K tok/.test(l)),
      "running agent row",
    );
    assert.ok(
      lines.some((l) => l.includes("[3] ○ scan_middleware")),
      "queued agent row",
    );
  });

  it("shows a live token/s after two growing samples", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("r1");
    // aggregate goes 3900 → 5900 over 1s = 2000 tok/s
    renderPanelDetailed(detailedManager(2100) as never, theme as never, undefined, 8, 1000);
    const lines = renderPanelDetailed(detailedManager(4100) as never, theme as never, undefined, 8, 2000);
    assert.ok(
      lines.some((l) => /2000 tok\/s/.test(l)),
      `expected a tok/s readout, got:\n${lines.join("\n")}`,
    );
  });

  it("keeps token-rate estimate provenance for its rolling-window endpoints", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");

    clearTokenSamples("r1");
    renderPanelDetailed(detailedManager(2100, "running", true) as never, theme as never, undefined, 8, 1000);
    let lines = renderPanelDetailed(
      detailedManager(4100, "running", true) as never,
      theme as never,
      undefined,
      8,
      2000,
    );
    assert.ok(
      lines.some((line) => /~2000 tok\/s/.test(line)),
      "estimated → estimated rate is marked",
    );

    clearTokenSamples("r1");
    renderPanelDetailed(detailedManager(2100, "running", true) as never, theme as never, undefined, 8, 1000);
    lines = renderPanelDetailed(detailedManager(4100) as never, theme as never, undefined, 8, 2000);
    assert.ok(
      lines.some((line) => /~2000 tok\/s/.test(line)),
      "estimated → exact rate remains marked",
    );

    // The initial estimated endpoint ages out, leaving two exact endpoints for
    // the rate. The marker must then clear rather than sticking to the run.
    lines = renderPanelDetailed(detailedManager(6100) as never, theme as never, undefined, 8, 12001);
    assert.ok(
      lines.some((line) => /200 tok\/s/.test(line)),
      "two exact endpoints still render a rate",
    );
    assert.ok(!lines.some((line) => /~\d+ tok\/s/.test(line)), "two exact endpoints clear the estimate marker");

    // A duplicate render can correct its provenance without changing either
    // timestamp or total; retain one sample, but replace its marker.
    clearTokenSamples("r1");
    renderPanelDetailed(detailedManager(2100, "running", true) as never, theme as never, undefined, 8, 1000);
    renderPanelDetailed(detailedManager(2100) as never, theme as never, undefined, 8, 1000);
    lines = renderPanelDetailed(detailedManager(4100) as never, theme as never, undefined, 8, 2000);
    assert.ok(!lines.some((line) => /~\d+ tok\/s/.test(line)), "same-timestamp correction updates the endpoint marker");
  });

  it("caps agents per phase and reports the overflow", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("r1");
    const lines = renderPanelDetailed(detailedManager(12400) as never, theme as never, undefined, 2, 1000);
    const text = lines.join("\n");
    // Scan has 3 agents, cap 2 → most recent 2 shown + "… 1 earlier agents"
    assert.ok(/… 1 earlier agents/.test(text), "overflow line present");
    assert.ok(!/discover_routes/.test(text), "oldest agent hidden when capped");
    assert.ok(/audit_auth/.test(text) && /scan_middleware/.test(text), "most recent agents shown");
  });

  it("suppresses tok/s for paused runs", async () => {
    const { renderPanelDetailed, clearTokenSamples } = await import("../src/task-panel.js");
    clearTokenSamples("r1");
    renderPanelDetailed(detailedManager(1000, "paused") as never, theme as never, undefined, 8, 1000);
    const lines = renderPanelDetailed(detailedManager(3000, "paused") as never, theme as never, undefined, 8, 2000);
    assert.ok(!lines.some((l) => /tok\/s/.test(l)), "paused run shows no token rate");
  });

  it("renders actual terminal statuses for pending delivery rows in detailed mode", async () => {
    const { renderPanelDetailed } = await import("../src/task-panel.js");
    const manager = {
      listRuns: () => [
        {
          runId: "p",
          workflowName: "pending-completed",
          status: "completed",
          pendingDelivery: { kind: "complete" },
          agents: [],
          logs: [],
        },
        {
          runId: "f",
          workflowName: "pending-failed",
          status: "failed",
          pendingDelivery: { kind: "error" },
          agents: [],
          logs: [],
        },
        {
          runId: "a",
          workflowName: "pending-aborted",
          status: "aborted",
          pendingDelivery: { kind: "text" },
          agents: [],
          logs: [],
        },
      ],
      getRun: () => undefined,
    };
    const lines = renderPanelDetailed(manager as never, theme as never, undefined, 8, 1000);
    assert.ok(lines.some((l) => l.includes("completed, result delivery pending")));
    assert.ok(lines.some((l) => l.includes("failed, result delivery pending")));
    assert.ok(lines.some((l) => l.includes("aborted, result delivery pending")));
  });
});

// ─── mode selection in installTaskPanel ───────────────────────────────────────────

describe("installTaskPanel mode selection", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

  function activeManager() {
    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (id: string) => unknown;
      listRuns: () => unknown[];
    };
    const snapshot = {
      name: "wf",
      phases: ["P1"],
      currentPhase: "P1",
      logs: [],
      agents: [{ id: 1, label: "a", status: "running", phase: "P1", tokens: 500 }],
      tokenUsage: { total: 500, input: 250, output: 250 },
    };
    manager.listRuns = () => [
      { runId: "r1", workflowName: "wf", status: "running", agents: snapshot.agents, tokenUsage: snapshot.tokenUsage },
    ];
    manager.getRun = (id: string) => (id === "r1" ? { snapshot, status: "running" } : undefined);
    return manager;
  }

  function captureRender(loadSettings?: () => Record<string, unknown>) {
    const manager = activeManager();
    let factory:
      | ((tui: { requestRender(): void }, theme: unknown) => { render(w: number): string[]; dispose?(): void })
      | undefined;
    const ui = {
      setWidget: (_n: string, f: typeof factory) => {
        factory = f;
      },
    };
    mod.installTaskPanel(null, manager as never, ui as never, { loadSettings } as never);
    const comp = factory?.({ requestRender: () => {} }, theme);
    const lines = comp?.render(120) ?? [];
    comp?.dispose?.();
    return lines;
  }

  it("uses compact rendering when no loadSettings is provided", () => {
    const lines = captureRender();
    assert.ok(
      lines.some((l) => /1 agents/.test(l)),
      "compact one-liner",
    );
    assert.ok(!lines.some((l) => /▶ P1/.test(l)), "no per-phase detail in compact");
  });

  it("uses compact rendering when the mode is compact", () => {
    const lines = captureRender(() => ({ progressPanelMode: "compact" }));
    assert.ok(!lines.some((l) => /▶ P1/.test(l)), "no per-phase detail in compact");
  });

  it("uses detailed rendering when the mode is detailed", () => {
    const lines = captureRender(() => ({ progressPanelMode: "detailed" }));
    assert.ok(
      lines.some((l) => /▶ P1/.test(l)),
      "per-phase detail in detailed mode",
    );
    assert.ok(
      lines.some((l) => /\[1\] ● a/.test(l)),
      "per-agent row in detailed mode",
    );
  });
});

// ─── deliverText: pointer + truncation threshold ─────────────────────────────────

describe("deliverText", () => {
  function makeResult(result: unknown) {
    return { snapshot: { name: "wf", agentCount: 1 }, result: { agentCount: 1, result } };
  }

  it("appends the Full result pointer to a verdict result without altering it", async () => {
    const { deliverText } = await import("../src/task-panel.js");
    // A verdict longer than the default cap must still pass through in full: the
    // verdict branch is never subject to the JSON-dump truncation.
    const verdict = "V".repeat(600);
    const text = deliverText(makeResult({ verdict }) as never, { resultPath: "/r/x.json" });
    assert.ok(text.includes(verdict), "long verdict passed through in full");
    assert.ok(text.includes("↳ Full result: /r/x.json"), "pointer appended");
    assert.ok(!/truncated/.test(text), "verdict branch bypasses truncation");
  });

  it("does not append a pointer when no resultPath is given", async () => {
    const { deliverText } = await import("../src/task-panel.js");
    const text = deliverText(makeResult("plain string") as never);
    assert.ok(text.includes("plain string"), "string result passed through");
    assert.ok(!text.includes("Full result:"), "no pointer without a resultPath");
  });

  it("leaves a small JSON dump untouched (no truncation marker)", async () => {
    const { deliverText } = await import("../src/task-panel.js");
    const text = deliverText(makeResult({ ok: true, changed: 2 }) as never, { resultPath: "/r/x.json" });
    assert.ok(text.includes('"ok": true'), "full JSON shown");
    assert.ok(!/truncated/.test(text), "no truncation under the threshold");
    assert.ok(text.includes("↳ Full result: /r/x.json"), "pointer still appended");
  });

  it("truncates the JSON dump at maxChars and reports the dropped size", async () => {
    const { deliverText } = await import("../src/task-panel.js");
    const text = deliverText(makeResult({ note: "x".repeat(500) }) as never, {
      resultPath: "/r/x.json",
      maxChars: 100,
    });
    assert.ok(/…\(truncated [\d.]+ (B|KB|MB)\)/.test(text), "size hint present");
    assert.ok(text.includes("↳ Full result: /r/x.json"), "pointer still appended");
    // Body is capped near maxChars, so the 500-char tail is not delivered in full.
    assert.ok(!text.includes("x".repeat(500)), "the full tail is not inlined");
  });

  it("defaults the JSON-dump threshold to 400 chars", async () => {
    const { deliverText } = await import("../src/task-panel.js");
    // JSON length is note length + 16, so 380 → 396 (under 400) and 390 → 406 (over),
    // bracketing the default threshold tightly around 400.
    const under = deliverText(makeResult({ note: "y".repeat(380) }) as never);
    assert.ok(!/truncated/.test(under), "a 396-char dump is under the default 400");
    const over = deliverText(makeResult({ note: "y".repeat(390) }) as never);
    assert.ok(/…\(truncated/.test(over), "a 406-char dump exceeds the default 400");
  });
});

it("sessionFileContainsEntry finds entries before AND after the incremental scan offset (audit2 #29)", async () => {
  const { sessionFileContainsEntry } = await import("../src/task-panel.js");
  const dir = mkdtempSync(join(tmpdir(), "pdw-scan-"));
  const file = join(dir, "session.jsonl");
  const entry1 = { id: "e1", type: "custom_message", customType: "workflow-result", details: { deliveryId: "d1" } };
  const entry2 = { id: "e2", type: "custom_message", customType: "workflow-result", details: { deliveryId: "d2" } };
  // A header line first: the needle carries a leading \n, so a first-line
  // entry is unmatchable by design (production session files always have one).
  writeFileSync(file, `${JSON.stringify({ id: "header" })}\n${JSON.stringify(entry1)}\n`);
  // First scan caches the offset at EOF (miss for an absent needle is fine).
  assert.equal(sessionFileContainsEntry(file, { id: "absent" }), false);
  // New content appended AFTER the cached offset: found via the tail scan.
  appendFileSync(file, `${JSON.stringify(entry2)}\n`);
  assert.equal(sessionFileContainsEntry(file, entry2), true, "appended entry found from the resumed offset");
  // Content written BEFORE the cached offset (interleaved delivery): head fallback.
  assert.equal(sessionFileContainsEntry(file, entry1), true, "pre-offset entry found via the head fallback");
  assert.equal(sessionFileContainsEntry(file, { id: "never" }), false);
  // REPEAT the same needle with nothing appended (the delivery-ACK poll
  // loop). NOTE: this pins CORRECTNESS only — the head fallback masks the
  // off-by-one cost regression (r1 M1) at the boolean level; the tail-window
  // sizing was verified by read-count probe in review.
  assert.equal(sessionFileContainsEntry(file, entry2), true, "repeat check of the last entry still finds it");
});

it("sessionFileContainsEntry finds a needle that crosses the 64 KiB scan boundary", async () => {
  const { sessionFileContainsEntry } = await import("../src/task-panel.js");
  const dir = mkdtempSync(join(tmpdir(), "pdw-scan-boundary-"));
  const file = join(dir, "session.jsonl");
  const entry = { id: "boundary", type: "custom_message", customType: "workflow-result" };
  const header = `${JSON.stringify({ type: "session", cwd: dir })}\n`;
  const boundary = 64 * 1024;
  const prefixLength = boundary - 2 - Buffer.byteLength(header) - 1;
  assert.ok(prefixLength > 0);
  writeFileSync(file, `${header}${"x".repeat(prefixLength)}\n${JSON.stringify(entry)}\n`);

  assert.equal(sessionFileContainsEntry(file, entry), true, "the record starts just before the 64 KiB boundary");
  rmSync(dir, { recursive: true, force: true });
});

it("sessionFileContainsEntry rescans from the head after a cached file offset becomes stale on truncate", async () => {
  const { sessionFileContainsEntry } = await import("../src/task-panel.js");
  const dir = mkdtempSync(join(tmpdir(), "pdw-scan-truncate-"));
  const file = join(dir, "session.jsonl");
  const entry = { id: "kept-after-truncate", type: "custom_message", customType: "workflow-result" };
  const header = `${JSON.stringify({ type: "session", cwd: dir })}\n`;
  const retained = `${header}${JSON.stringify(entry)}\n`;
  writeFileSync(file, `${retained}${"z".repeat(70 * 1024)}\n`);

  assert.equal(sessionFileContainsEntry(file, { id: "absent" }), false, "cache the original larger offset");
  truncateSync(file, Buffer.byteLength(retained));
  assert.equal(sessionFileContainsEntry(file, entry), true, "the retained record remains discoverable after shrink");
  rmSync(dir, { recursive: true, force: true });
});

it("sessionFileContainsEntry invalidates a same-path rename replacement", async () => {
  const { sessionFileContainsEntry } = await import("../src/task-panel.js");
  const dir = mkdtempSync(join(tmpdir(), "pdw-scan-rename-"));
  const file = join(dir, "session.jsonl");
  const replacement = join(dir, "session.replacement.jsonl");
  const header = `${JSON.stringify({ type: "session", cwd: dir })}\n`;
  const oldEntry = { id: "old-record", type: "custom_message", customType: "workflow-result" };
  const newEntry = { id: "new-record", type: "custom_message", customType: "workflow-result" };
  writeFileSync(file, `${header}${JSON.stringify(oldEntry)}\n`);
  assert.equal(sessionFileContainsEntry(file, oldEntry), true);

  writeFileSync(replacement, `${header}${JSON.stringify(newEntry)}\n`);
  renameSync(replacement, file);
  assert.equal(sessionFileContainsEntry(file, newEntry), true, "the replacement file's record is found");
  assert.equal(sessionFileContainsEntry(file, oldEntry), false, "the old file's record is not retained by the cache");
  rmSync(dir, { recursive: true, force: true });
});

it("sessionFileContainsEntry requires the complete record and rejects other substrings", async () => {
  const { sessionFileContainsEntry } = await import("../src/task-panel.js");
  const dir = mkdtempSync(join(tmpdir(), "pdw-scan-record-"));
  const file = join(dir, "session.jsonl");
  const entry = { id: "duplicate-record", type: "custom_message", customType: "workflow-result" };
  const header = `${JSON.stringify({ type: "session", cwd: dir })}\n`;
  writeFileSync(file, `${header}${JSON.stringify(entry)}\n${JSON.stringify(entry)}\n`);

  assert.equal(sessionFileContainsEntry(file, entry), true, "a duplicated complete record matches");
  assert.equal(
    sessionFileContainsEntry(file, { id: "duplicate", type: "custom_message", customType: "workflow-result" }),
    false,
    "a similar substring is not treated as the full record",
  );
  rmSync(dir, { recursive: true, force: true });
});

// ─── live elapsed time in the task panel ──────────────────────────────────────

describe("task panel live elapsed time", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const liveSnapshot = (startedAtMs: number) => ({
    name: "wf",
    phases: ["P1"],
    currentPhase: "P1",
    logs: [],
    agents: [{ id: 1, label: "a", status: "running", phase: "P1" }],
    agentCount: 1,
    runningCount: 1,
    doneCount: 0,
    errorCount: 0,
    startedAtMs,
  });

  it("shows elapsed time in the compact row for a live run", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const snapshot = liveSnapshot(1_000_000);
    const manager = {
      listRuns: () => [{ runId: "r1", workflowName: "wf", status: "running", agents: snapshot.agents, logs: [] }],
      getRun: () => ({ status: "running", snapshot }),
    };
    const lines = renderPanel(manager as never, theme as never, undefined, 1_102_000);
    assert.ok(
      lines.some((l) => l.includes("1m42s")),
      `compact row should show elapsed time (got: ${lines.join(" | ")})`,
    );
  });

  it("shows elapsed time in the detailed header for a live run", async () => {
    const { renderPanelDetailed } = await import("../src/task-panel.js");
    const snapshot = liveSnapshot(1_000_000);
    const manager = {
      listRuns: () => [{ runId: "r1", workflowName: "wf", status: "running", agents: snapshot.agents, logs: [] }],
      getRun: () => ({ status: "running", snapshot }),
    };
    const lines = renderPanelDetailed(manager as never, theme as never, undefined, 8, 1_102_000);
    assert.ok(
      lines.some((l) => l.includes("1m42s")),
      `detailed header should show elapsed time (got: ${lines.join(" | ")})`,
    );
  });

  it("falls back to the persisted startedAt when the live snapshot has no clock", async () => {
    const { renderPanel } = await import("../src/task-panel.js");
    const snapshot = { ...liveSnapshot(0), startedAtMs: undefined };
    const manager = {
      listRuns: () => [
        {
          runId: "r1",
          workflowName: "wf",
          status: "running",
          agents: snapshot.agents,
          logs: [],
          startedAt: new Date(1_000_000).toISOString(),
        },
      ],
      getRun: () => ({ status: "running", snapshot }),
    };
    const lines = renderPanel(manager as never, theme as never, undefined, 1_102_000);
    assert.ok(
      lines.some((l) => l.includes("1m42s")),
      `persisted startedAt should feed the counter (got: ${lines.join(" | ")})`,
    );
  });

  it("ticks the compact panel while a run is active so elapsed keeps counting", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const manager = new EventEmitter() as ReturnType<typeof EventEmitter> & {
      getRun: (id: string) => unknown;
      listRuns: () => unknown[];
    };
    const snapshot = liveSnapshot(1_000_000);
    manager.listRuns = () => [
      { runId: "r1", workflowName: "wf", status: "running", agents: snapshot.agents, logs: [] },
    ];
    manager.getRun = (id: string) => (id === "r1" ? { status: "running", snapshot } : undefined);

    let factory:
      | ((tui: { requestRender(): void }, theme: unknown) => { render(w: number): string[]; dispose?(): void })
      | undefined;
    const ui = {
      setWidget: (_n: string, f: typeof factory) => {
        factory = f;
      },
    };
    let renders = 0;
    mod.installTaskPanel(null, manager as never, ui as never);
    const comp = factory?.({ requestRender: () => renders++ }, theme);
    comp?.render(120);
    t.mock.timers.tick(1000);
    assert.ok(renders > 0, "compact mode must re-render on the tick so elapsed advances");
    comp?.dispose?.();
    const settled = renders;
    t.mock.timers.tick(5000);
    assert.equal(renders, settled, "dispose must clear the tick timer");
  });
});
