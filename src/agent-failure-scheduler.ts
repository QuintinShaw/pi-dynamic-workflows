/** Persistent exponential retry for connection-failure agent pauses. */

import {
  AGENT_FAILURE_MAX_DELAY_MS,
  AGENT_FAILURE_MAX_RETRIES,
  isRetryableConnectionFailurePause,
  sanitizePersistedAgentFailures,
} from "./agent-failure.js";
import { sanitizeAgentFailureRetryAt, sanitizeAutoResumeAttempts } from "./run-persistence.js";

export type AgentFailureTimerHandle = unknown;

export interface AgentFailureSchedulableManager {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  listAllRuns(): import("./run-persistence.js").PersistedRunState[];
  resume(runId: string, opts?: { autoAgentFailure?: boolean }): Promise<boolean>;
  getAutoResumeAgentFailures?(): boolean;
}

export interface AgentFailureSchedulerOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => AgentFailureTimerHandle;
  clearTimer?: (handle: AgentFailureTimerHandle) => void;
  maxRefusals?: number;
  onDiagnostic?: (message: string, detail?: unknown) => void;
}

interface TimerState {
  timer?: AgentFailureTimerHandle;
  refusals: number;
}

export class AgentFailureScheduler {
  private readonly manager: AgentFailureSchedulableManager;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => AgentFailureTimerHandle;
  private readonly clearTimer: (handle: AgentFailureTimerHandle) => void;
  private readonly maxRefusals: number;
  private readonly diagnostic: (message: string, detail?: unknown) => void;
  private readonly timers = new Map<string, TimerState>();
  private disposed = false;

  private readonly onPaused = (event: { runId?: string; reason?: string }): void => {
    this.safe(() => {
      if (!event?.runId) return;
      if (event.reason !== "agent_failure") return;
      this.armFromDisk(event.runId);
    });
  };
  private readonly onTerminal = (event: { runId?: string }): void => {
    this.safe(() => this.clear(event?.runId));
  };
  private readonly onResumed = (event: { runId?: string }): void => {
    this.safe(() => this.clear(event?.runId));
  };
  private readonly onSettings = (): void => {
    this.safe(() => {
      if (this.enabled()) this.scan();
      else for (const runId of [...this.timers.keys()]) this.clear(runId);
    });
  };

  constructor(manager: AgentFailureSchedulableManager, options: AgentFailureSchedulerOptions = {}) {
    this.manager = manager;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.maxRefusals = options.maxRefusals ?? 10;
    this.diagnostic = options.onDiagnostic ?? ((message, detail) => console.warn(message, detail ?? ""));
    this.manager.on("paused", this.onPaused);
    this.manager.on("resumed", this.onResumed);
    this.manager.on("complete", this.onTerminal);
    this.manager.on("error", this.onTerminal);
    this.manager.on("stopped", this.onTerminal);
    this.manager.on("settings-changed", this.onSettings);
    this.safe(() => this.scan());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.manager.off("paused", this.onPaused);
    this.manager.off("resumed", this.onResumed);
    this.manager.off("complete", this.onTerminal);
    this.manager.off("error", this.onTerminal);
    this.manager.off("stopped", this.onTerminal);
    this.manager.off("settings-changed", this.onSettings);
    for (const runId of [...this.timers.keys()]) this.clear(runId);
  }

  private enabled(): boolean {
    return this.manager.getAutoResumeAgentFailures?.() ?? false;
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.diagnostic("[agent-failure-scheduler] operation failed", error);
    }
  }

  private clear(runId: string | undefined): void {
    if (!runId) return;
    const state = this.timers.get(runId);
    if (!state) return;
    if (state.timer !== undefined) this.clearTimer(state.timer);
    this.timers.delete(runId);
  }

  private scan(): void {
    if (!this.enabled()) return;
    for (const run of this.manager.listAllRuns()) {
      if (run.status === "paused" && run.pauseReason === "agent_failure") this.arm(run);
    }
  }

  private armFromDisk(runId: string): void {
    const run = this.manager.listAllRuns().find((candidate) => candidate.runId === runId);
    if (run) this.arm(run);
  }

  private arm(run: import("./run-persistence.js").PersistedRunState): void {
    if (!this.enabled() || run.status !== "paused" || run.pauseReason !== "agent_failure") return;
    const failures = sanitizePersistedAgentFailures(run.agentFailures);
    if (!isRetryableConnectionFailurePause(failures)) return;
    const attempts = sanitizeAutoResumeAttempts(run.agentFailureRetryAttempts) ?? 0;
    if (attempts >= AGENT_FAILURE_MAX_RETRIES) return;
    const retryAt = sanitizeAgentFailureRetryAt(run.agentFailureRetryAt);
    if (!retryAt) return;
    const target = Date.parse(retryAt);
    const existing = this.timers.get(run.runId);
    if (existing?.timer !== undefined) this.clearTimer(existing.timer);
    const state: TimerState = { refusals: existing?.refusals ?? 0 };
    this.timers.set(run.runId, state);
    const arm = (delay: number) => {
      const bounded = Number.isFinite(delay)
        ? Math.max(0, Math.min(AGENT_FAILURE_MAX_DELAY_MS, delay))
        : AGENT_FAILURE_MAX_DELAY_MS;
      state.timer = this.setTimer(() => {
        state.timer = undefined;
        this.safe(() => void this.fire(run.runId, state));
      }, bounded);
    };
    arm(target - this.now());
  }

  private async fire(runId: string, state: TimerState): Promise<void> {
    if (this.disposed) return;
    const run = this.manager.listAllRuns().find((candidate) => candidate.runId === runId);
    if (!run || !this.enabled() || run.status !== "paused" || run.pauseReason !== "agent_failure") {
      this.clear(runId);
      return;
    }
    const failures = sanitizePersistedAgentFailures(run.agentFailures);
    if (
      !isRetryableConnectionFailurePause(failures) ||
      (sanitizeAutoResumeAttempts(run.agentFailureRetryAttempts) ?? 0) >= AGENT_FAILURE_MAX_RETRIES
    ) {
      this.clear(runId);
      return;
    }
    const retryAt = sanitizeAgentFailureRetryAt(run.agentFailureRetryAt);
    if (!retryAt) {
      this.clear(runId);
      return;
    }
    const remaining = Date.parse(retryAt) - this.now();
    if (remaining > 0) {
      const bounded = Math.min(AGENT_FAILURE_MAX_DELAY_MS, remaining);
      const timerState = this.timers.get(runId) ?? state;
      timerState.timer = this.setTimer(() => {
        timerState.timer = undefined;
        this.safe(() => void this.fire(runId, timerState));
      }, bounded);
      this.timers.set(runId, timerState);
      return;
    }
    let resumed = false;
    try {
      resumed = await this.manager.resume(runId, { autoAgentFailure: true });
    } catch (error) {
      this.diagnostic(`[agent-failure-scheduler] ${runId}: resume failed`, error);
    }
    if (resumed) {
      if (this.timers.get(runId) === state) this.clear(runId);
      return;
    }
    if (this.timers.get(runId) !== state || this.disposed) return;
    state.refusals++;
    if (state.refusals > this.maxRefusals) {
      this.clear(runId);
      this.diagnostic(`[agent-failure-scheduler] ${runId}: auto-resume refused repeatedly; giving up`);
      return;
    }
    state.timer = this.setTimer(() => {
      state.timer = undefined;
      this.safe(() => void this.fire(runId, state));
    }, 1_000);
  }
}
