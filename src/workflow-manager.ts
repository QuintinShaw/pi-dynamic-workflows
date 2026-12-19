/**
 * Workflow manager for background execution, pause/resume, and run management.
 */

import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { ModelRegistry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WorkflowAgent } from "./agent.js";
import {
  AGENT_FAILURE_MAX_RETRIES,
  agentFailureRetryDelayMs,
  isRetryableConnectionFailurePause,
  type PersistedAgentFailure,
  sanitizePersistedAgentFailures,
  upsertAgentFailure,
  WorkflowAgentFailureSuspensionError,
} from "./agent-failure.js";
import { type AgentUsage, createEmptyAgentUsage, sumAgentUsage } from "./agent-usage.js";
import { MAX_AGENTS_PER_RUN } from "./config.js";
import {
  emptyFleetSummary,
  preview,
  recomputeWorkflowSnapshot,
  type WorkflowAgentSnapshot,
  type WorkflowSnapshot,
} from "./display.js";
import { isProviderUsageLimit, WorkflowCheckpointSuspensionError, WorkflowError, WorkflowErrorCode } from "./errors.js";
import {
  agentHasNonTerminalStatus,
  createRunPersistence,
  generateRunId,
  INTERRUPTED_AGENT_CAUSE,
  journalReports,
  type PendingDeliveryMarker,
  type PersistedAgentState,
  type PersistedRunState,
  type RunLease,
  type RunPersistence,
  type RunStatus,
  sanitizeAgentFailureRetryAt,
  sanitizeAutoResumeAttempts,
  sanitizeResumeMode,
  settleInterruptedPersistedAgents,
  settleNonTerminalPersistedAgents,
  terminalRunInterruptCause,
  VALID_PERSISTED_AGENT_STATUSES,
} from "./run-persistence.js";
import { runSummary } from "./run-record-store.js";
import {
  cloneDurableJsonValue,
  type JournalEntry,
  parseWorkflowScript,
  runWorkflow,
  type WorkflowCheckpoint,
  type WorkflowResumeMode,
  type WorkflowRunResult,
} from "./workflow.js";

/** Per-execution identity for an abort initiated by pause()/stop(). */
interface LifecycleControl {
  action: "pause" | "stop";
  abortReason: object;
}

/** Per-execution identity for an abort received from the host/tool signal. */
interface ExternalAbort {
  abortReason: object;
}

// A human's checkpoint reply fails with "still settling" when the pause tail
// (a full-state persist on a slow/synced disk) exceeds this cap (audit2 #19).
// 10s bounds the attach wait without flaking on Dropbox-hosted projects.
const DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS = 10_000;
let pausedExecutionSettleTimeoutMs = DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS;

/** @internal test hook — shrink the settle grace without 10s-long tests. */
export function _setPausedExecutionSettleTimeoutForTests(ms: number | undefined): void {
  pausedExecutionSettleTimeoutMs = ms ?? DEFAULT_PAUSED_EXECUTION_SETTLE_TIMEOUT_MS;
}

async function waitForPausedExecutionSettlement(execution: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = execution.then(
    () => true,
    () => true,
  );
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), pausedExecutionSettleTimeoutMs);
    timer.unref?.();
  });
  const didSettle = await Promise.race([settled, timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  return didSettle;
}

export interface ManagedRun {
  runId: string;
  status: RunStatus;
  snapshot: WorkflowSnapshot;
  result?: WorkflowRunResult;
  error?: WorkflowError;
  controller: AbortController;
  startedAt: Date;
  /** The real script, kept so the run can be resumed. */
  script: string;
  args?: unknown;
  /** Accumulated agent results for resume (deterministic call index -> result). */
  journal: JournalEntry[];
  /** Latest durable checkpoint transition for this run. */
  checkpoint?: WorkflowCheckpoint;
  /** Cross-process execution lease for this run, when it is actively executing. */
  lease?: RunLease;
  /**
   * True when the run was started in the background (or resumed) and the caller is
   * not awaiting its result inline. Only background runs deliver their result back
   * into the conversation; a foreground sync run already returns it as the tool
   * result, so re-delivering would duplicate it.
   */
  background: boolean;
  /**
   * Pi session that owns delivery for this run (initially the session bound at
   * start, and intentionally changed only by adoptLiveRunsToSession()). It is
   * never re-read from the manager's current sessionId during execution.
   */
  sessionId?: string;
  /** Immutable parent session identity captured when this run started. */
  parentSessionId?: string;
  /** Immutable parent session file captured when this run started, if any. */
  parentSessionFile?: string;
  /**
   * Background result still waiting for session-routed conversation delivery.
   * Set before the send attempt and cleared only after a successful deliver so a
   * missing/suspended endpoint cannot lose the result (see task-panel delivery).
   */
  pendingDelivery?: PendingDeliveryMarker;
  /**
   * Auto-resume eligibility for this run (see ExecOptions.autoResume). Set once
   * at creation and carried through resume() so it survives pause/resume cycles.
   * Undefined means eligible (default-on); false opts out.
   */
  autoResume?: boolean;
  /**
   * Usage-limit auto-resume backoff counter, owned in-memory here and persisted
   * on every manager write — a raw side-channel persistence.save would be
   * erased by the next writeRunToDisk (#207). Written through
   * recordAutoResumeAttempts(); read on cold start by the scheduler.
   */
  autoResumeAttempts?: number;
  /**
   * Journal replay policy for this run's resumes (see ExecOptions.resumeMode).
   * Frozen at start from ExecOptions.resumeMode and re-resolved by resume()
   * from the explicit option or the persisted record; re-persisted on every
   * write, so later resumes keep the chosen policy unless they override it.
   * Undefined means "prefix" (default).
   */
  resumeMode?: WorkflowResumeMode;
  /** Unresolved logical-call failures persisted for retry. */
  agentFailures?: PersistedAgentFailure[];
  /** Connection retries consumed in this failure pause cycle. */
  agentFailureRetryAttempts?: number;
  /** Next auto-retry timestamp (ISO). */
  agentFailureRetryAt?: string;
  /** This execution was dispatched by automatic connection retry (counts only if it pauses). */
  autoAgentFailureRetry?: boolean;
  /**
   * A user-requested lifecycle transition that aborted this exact execution.
   *
   * `pause` and `stop` already emit their own semantic events synchronously.
   * Their later cooperative AbortError is teardown, not an unexpected workflow
   * failure, so executeRun() must not emit a second generic `error` event (which
   * would otherwise cause background-result delivery to start a new turn). The
   * reason identity is compared with AbortSignal.reason: a later lifecycle action
   * must never mask an error that had already escaped the workflow.
   * This is deliberately transient: the status is the durable lifecycle fact.
   */
  lifecycleControl?: LifecycleControl;
  /**
   * External abort that owns this execution. Its identity keeps a provider,
   * timeout, or other late agent result from reviving an already-aborted run.
   */
  externalAbort?: ExternalAbort;
  /**
   * Provider limit that escaped the top-level workflow before any manager
   * lifecycle control could race with runWorkflow's cooperative sibling drain.
   * This preserves the true terminal cause if pause()/stop() arrives later.
   */
  usageLimitEscapedBeforeLifecycleControl?: WorkflowError;
  /** A provider-limit pause accepted as this run's durable pause reason. */
  usageLimitPause?: WorkflowError;
  /**
   * The run's resolved hard token budget (per-run value, else the manager
   * default), fixed at run start and carried through resume() — a resumed run
   * must keep the budget it started with, not re-resolve against the current
   * default (an explicit `null` opt-out would otherwise regain a budget).
   */
  tokenBudget?: number | null;
  /**
   * Named toolset tag for this run (see WorkflowManagerOptions.toolsets).
   * ToolDefinitions are functions and can't be persisted, so the tag is what
   * survives on disk — resume() re-resolves it so e.g. a resumed
   * `/deep-research` run keeps its web tools instead of silently degrading to
   * the default coding tools.
   */
  toolset?: string;
  /**
   * Per-agent start/end timestamps keyed by the agent's snapshot id. Live rows
   * carry real onAgentStart/onAgentEnd captures; resume seeding (#206) carries
   * persisted values, and a ghost without a persisted startedAt gets the
   * settle wall-clock (documented fabrication, clamped to >= the record's
   * last write). A running agent has an entry with no endedAt; persistRun() reads from here instead of stamping
   * every agent with the run's startedAt / "now".
   */
  agentTimestamps: Map<number, { startedAt: string; endedAt?: string }>;
  /**
   * Live snapshot-agent lookup keyed by the agent CALL's unique id (see
   * WorkflowRunOptions.onAgentStart/onAgentEnd/onAgentHistory's `id` field in
   * workflow.ts — unique per call, never per label). onAgentEnd/onAgentHistory
   * must resolve the snapshot entry to update through this map, never by
   * scanning managed.snapshot.agents for a label match: two concurrent agents
   * routinely share a label (e.g. parallel()'s default `"${phase} agent N"`
   * labeling, or an author-supplied label reused across a fan-out), and a
   * label+status scan would update whichever same-label entry it happens to
   * find first — misattributing one agent's end/history event to a different,
   * still-running sibling.
   */
  agentsById: Map<string, WorkflowAgentSnapshot>;
  /** Session identity carried across journal replay for a resumed run. */
  agentSessionsByCallId: Map<string, { sessionId?: string; sessionFile?: string }>;
  /** Persisted per-agent details carried into replayed snapshot entries. */
  replayedAgentStatesByCallId: Map<string, PersistedAgentState>;
  /** Timestamps carried into replayed snapshot entries. */
  agentTimestampsByCallId: Map<string, { startedAt: string; endedAt?: string }>;
  /** Rows seeded from the persisted record at resume (#206): snapshot ids
   * 1..seededAgentCount are history; anything above ran (or was appended) in
   * this execution. Used to scope completion diagnostics to the current
   * execution rather than preserved history. */
  seededAgentCount?: number;
  /** Calls whose onAgentStart/onAgentEnd pair was journal replay, not a launch. */
  replayedAgentCalls: Set<string>;
  /**
   * The run's cap on total agents (per-run value, else left undefined so
   * runWorkflow applies its own MAX_AGENTS_PER_RUN default), fixed at run
   * start/resume and carried through resume() — mirrors ManagedRun.tokenBudget
   * exactly: a resumed run must keep the cap it started with, not silently
   * regain the (much larger) default because ExecOptions.maxAgents isn't
   * threaded through resume()'s executeRun() call.
   */
  maxAgents?: number;
  /**
   * The run's resolved per-agent timeout (per-run value, else the manager
   * default at the time), fixed at run start/resume — same rationale as
   * tokenBudget/maxAgents: resume() must not re-resolve against the manager's
   * CURRENT defaultAgentTimeoutMs.
   */
  agentTimeoutMs?: number | null;
  /**
   * The run's resolved concurrency (per-run value, else the manager's
   * concurrency at the time), fixed at run start/resume for the same reason
   * as tokenBudget.
   */
  concurrency?: number;
  /**
   * The run's resolved agent-retry count (per-run value, else the manager
   * default at the time), fixed at run start/resume for the same reason as
   * tokenBudget.
   */
  agentRetries?: number;
  /**
   * Per-phase sub-budgets declared so far in this run's lifetime, keyed by
   * `${frameRunId}:${phaseTitle}` — persisted so resume() can adopt the
   * original baselines instead of re-basing (audit2 #4). Written by the
   * onPhaseBudgets callback (merged — nested frames share the table); read
   * into initialPhaseBudgets at resume.
   */
  phaseBudgets?: Record<string, { budget: number; startSpent: number; warned?: boolean }>;
}

/** Per-execution options shared by sync, background, and resume runs. */
export interface ExecOptions {
  /**
   * Replay these journaled agent/checkpoint results for the unchanged prefix
   * (resume), keyed by `${runId}:${index}` — see
   * WorkflowRunOptions.resumeJournal in workflow.ts.
   */
  resumeJournal?: Map<string, JournalEntry>;
  /** Resume: unresolved failed calls to retry. */
  retryFailedAgents?: PersistedAgentFailure[];
  /** Reuse other completed journal entries around failed calls. */
  reuseCompletedOnRetry?: boolean;
  /** Durable checkpoint response being replayed by this execution. */
  resumeCheckpoint?: WorkflowCheckpoint;
  /**
   * Journal replay policy — see WorkflowRunOptions.resumeMode in workflow.ts.
   * resume() passes one for that execution; a start call may pass one as the
   * policy declaration for the run's FUTURE resumes (a start execution has no
   * journal to replay). An explicit valid choice is persisted on the run
   * record so subsequent resumes keep it; an invalid one is treated as absent
   * (the persisted policy stands). Omit to keep the run's persisted policy
   * (default "prefix").
   */
  resumeMode?: WorkflowResumeMode;

  /** Cap on total agents for this run. */
  maxAgents?: number;
  /** Per-agent timeout in milliseconds. null/omitted means no hard timeout. */
  agentTimeoutMs?: number | null;
  /** Host signal (e.g. tool/Esc) that should abort this run when fired. */
  externalSignal?: AbortSignal;
  /**
   * Grace (ms) bounding this run's drains (default 10_000; Infinity =
   * unbounded): the top-level terminal drain once the run's abort has fired,
   * and a nested frame's replay quiescence drain for its whole lifetime. Not
   * frozen/persisted — a host reliability knob, not run semantics. See
   * WorkflowRunOptions.drainAbortGraceMs.
   */
  drainAbortGraceMs?: number;
  /** Called with the live snapshot on every progress event. */
  onProgress?: (snapshot: WorkflowSnapshot) => void;
  /** Hard token budget for this run; once spent reaches it, agent() throws. */
  tokenBudget?: number | null;
  /**
   * Tool set for this run's subagents, replacing the default coding tools —
   * e.g. built-in `/deep-research` appends web tools. Omit for the default.
   * Not persistable (functions): pair with `toolset` so a resumed run can
   * re-resolve the same tools.
   */
  tools?: ToolDefinition[];
  /**
   * Named toolset tag, resolved via WorkflowManagerOptions.toolsets. Persisted
   * with the run and re-resolved on resume(). When both `tools` and `toolset`
   * are given, `tools` wins for this execution and `toolset` is what resumes use.
   */
  toolset?: string;
  /** Max concurrent agents for this execution. */
  concurrency?: number;
  /** Retry attempts after recoverable agent failures for this execution. */
  agentRetries?: number;
  /** Resolve a checkpoint() question with a human reply (only for UI-bearing runs). */
  confirm?: (promptText: string, options: unknown) => Promise<unknown>;
  /**
   * Whether this run is eligible for auto-resume when it pauses on a provider
   * usage limit. Default-on: omit or pass true to stay eligible, pass false to
   * opt out. Persisted on the run so a cold-start UsageLimitScheduler respects
   * it too. See usage-limit-scheduler.ts.
   */
  autoResume?: boolean;
  /**
   * Seed for the execution's cumulative token counters — passed through to
   * runWorkflow's WorkflowRunOptions.initialTokenUsage. Only resume() sets
   * this (from the persisted run's tokenUsage-at-pause), so the resumed
   * execution's fresh SharedRuntime starts counting from the already-spent
   * total instead of zero (see A2 in workflow-manager's resume()).
   */
  initialTokenUsage?: AgentUsage;
  /** resume() only: persisted per-phase sub-budgets adopted by the resumed execution (audit2 #4). */
  initialPhaseBudgets?: Record<string, { budget: number; startSpent: number; warned?: boolean }>;
}

export interface WorkflowResumeOptions {
  script?: string;
  args?: unknown;
  maxAgents?: number;
  checkpointId?: string;
  /**
   * "replay-completed" opts this resume into replaying completed journaled
   * calls across never-completed gaps (e.g. a parallel() fan-out paused
   * mid-flight), instead of re-running every call after the first gap. A
   * changed call still re-runs its whole suffix. An explicit choice is
   * persisted on the run and kept by later resumes; omit to keep the run's
   * persisted policy (default "prefix"). See WorkflowRunOptions.resumeMode in
   * workflow.ts for the batch scoping and store-staleness caveat.
   */
  resumeMode?: WorkflowResumeMode;
  /**
   * Grace (ms) bounding this execution's drains (default 10_000; Infinity =
   * unbounded). The same per-execution host reliability knob as
   * ExecOptions.drainAbortGraceMs — not persisted.
   */
  drainAbortGraceMs?: number;
  /** Internal: connection-failure automatic retry (resets no manual cycle). */
  autoAgentFailure?: boolean;
}

export interface WorkflowManagerOptions {
  cwd?: string;
  concurrency?: number;
  /** Resolve a saved-workflow name to its script, enabling nested `workflow('name')`. */
  loadSavedWorkflow?: (name: string) => string | undefined;
  /** Inject a custom agent runner (tests); defaults to a real subagent session. */
  agent?: Pick<WorkflowAgent, "run">;
  /** The session's main model (provider/id), for auto-tiering explore agents and inheritMainModel routing. */
  mainModel?: string;
  /**
   * Route untagged agents (no `model`/`tier`) to the session's main model
   * instead of the implicit medium tier / settings default. Mirrors the
   * inheritMainModel user setting; default false (legacy routing).
   */
  inheritMainModel?: boolean;
  /** Global behavior for exhausted agent failures (default true when omitted). */
  autoResumeAgentFailures?: boolean;
  /**
   * The host Pi session's model registry. When provided, workflow subagents
   * resolve models against the same registry as the main session, including
   * extension-registered providers such as ollama-cloud.
   */
  modelRegistry?: ModelRegistry;
  /** The pi session id to tag runs with (see setSessionId). */
  sessionId?: string;
  /** The current pi session file, used as the parent of persistent child sessions. */
  sessionFile?: string;
  /** Default per-agent timeout when a run does not pass agentTimeoutMs. null means no hard timeout. */
  defaultAgentTimeoutMs?: number | null;
  /** Default retry attempts after recoverable agent failures. */
  defaultAgentRetries?: number;
  /** Default hard token budget when a run does not pass tokenBudget. null/omitted means no budget. */
  defaultTokenBudget?: number | null;
  /**
   * Named toolsets resolvable by ExecOptions.toolset — e.g.
   * `{ "web-research": () => [...createCodingTools(cwd), ...createWebTools()] }`.
   * Called lazily per execution (including on resume). An unknown tag resolves
   * to the default coding tools.
   */
  toolsets?: Record<string, () => ToolDefinition[]>;
  /**
   * Extra tool NAMES to deny in every subagent session, on top of the always-on
   * `workflow`/`workflow_control` defaults (see DEFAULT_EXCLUDED_SUBAGENT_TOOLS).
   * Host wiring passes settings.excludeSubagentTools here so users can also block
   * other recursive-orchestration tools (#107).
   */
  excludeSubagentTools?: string[];
  /**
   * Trusted provider/auth middleware extensions and supported Pi builtin extensions allowed in child sessions.
   * Default [].
   * Codemode loads and activates only in children, with model APIs disabled.
   * Explicit child exclusions and SDK tool restrictions still win.
   * Unsupported hosts/identifiers and conflicting tools fail before prompting.
   */
  providerMiddlewareExtensions?: string[];
  /**
   * Persist each subagent transcript as a real pi session file under the
   * standard sessions directory. Default false (in-memory, discarded).
   */
  persistAgentSessions?: boolean;
  /**
   * How many terminal (completed/failed/aborted) runs to retain full
   * in-memory state for before the oldest is evicted from `runs` (see the
   * class-level doc comment on that field). Defaults to
   * DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY; exposed mainly for tests that want
   * to observe eviction without creating dozens of runs.
   */
  maxTerminalRunsInMemory?: number;
}

/** Options that a fresh extension generation may safely refresh on a live
 * manager handed across `/reload`. Execution identity (`cwd`, persistence,
 * injected agent, and in-memory runs) is intentionally excluded. */
export type WorkflowManagerReloadOptions = Pick<
  WorkflowManagerOptions,
  | "concurrency"
  | "loadSavedWorkflow"
  | "defaultAgentTimeoutMs"
  | "defaultAgentRetries"
  | "defaultTokenBudget"
  | "autoResumeAgentFailures"
  | "toolsets"
  | "excludeSubagentTools"
  | "providerMiddlewareExtensions"
  | "persistAgentSessions"
  | "inheritMainModel"
>;

/**
 * Statuses in which a run's execution has genuinely settled — no promise is
 * still pending, no lease is still held, nothing will asynchronously mutate
 * this ManagedRun again. "paused" is deliberately excluded: both a manual
 * pause() and a usage-limit checkpoint leave the run resumable and, from the
 * in-memory-retention question's point of view, still "the run the user is
 * looking at" — only completed/failed/aborted runs are eviction candidates.
 * See the `runs` field doc comment for the full eviction lifecycle contract.
 */
const IN_MEMORY_TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "aborted"]);

/**
 * How many terminal (completed/failed/aborted) runs' full in-memory state
 * (agents array, journal, snapshot, agentTimestamps) to retain in `runs`
 * before the oldest is evicted. Kept small: a terminal run's data is fully
 * on disk (run-persistence.ts) by the time it's eviction-eligible, so the
 * in-memory copy exists only to serve a `getRun()`/`getSnapshot()` caller
 * that wants the LIVE object (vs. listRuns()'s persisted view) for a run
 * that *just* finished — a handful is enough for that; unbounded retention
 * is exactly the leak this bounds (run-level analog of the subagent
 * memory-retention mitigation in agent.ts).
 */
const DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY = 20;

export class WorkflowManager extends EventEmitter {
  /**
   * Lifecycle contract for `runs`:
   *
   *  - An entry is added when a run starts (startInBackground/runSync) or is
   *    resumed (resume()), always with a live AbortController and (usually)
   *    an active RunLease.
   *  - While status is "running" or "paused", the entry is NEVER evicted —
   *    its execution could still settle (a pending executeRun() promise) or
   *    it is mid-usage-limit-checkpoint/manually-paused and still considered
   *    "the current state of this run" by callers. Eviction only ever
   *    considers an entry AFTER executeRun() has fully settled it to
   *    "completed" | "failed" | "aborted" (see IN_MEMORY_TERMINAL_STATUSES)
   *    and persisted + released its lease — i.e. strictly after the same
   *    isCurrent()-gated persistRun()/releaseRunLease() calls in
   *    executeRun()'s success/catch tails.
   *  - Once terminal, an entry becomes eviction-ELIGIBLE (recordTerminalRun())
   *    but is not necessarily evicted immediately: up to
   *    maxTerminalRunsInMemory terminal entries are kept, oldest evicted
   *    first, so a `getRun()` call immediately after completion (e.g. the
   *    "complete" event's own synchronous listeners — task-panel's result
   *    delivery, `/workflows watch`) still sees the live object. Once
   *    evicted, the entry is simply removed from `runs`; nothing else reads
   *    or writes it again.
   *  - Every caller of getRun()/getSnapshot() must treat "undefined"/null as
   *    "no live in-memory copy right now" and fall back to listRuns() (backed
   *    by run-persistence.ts, which is what's authoritative for a run once
   *    the in-memory copy is gone) — this mirrors how those callers already
   *    treat any run this process never had in memory (e.g. one started by a
   *    different process and only ever seen via listRuns()). resume() never
   *    depends on `runs` for a run's state either: it always reloads from
   *    persistence, so an evicted runId resumes exactly like one from a
   *    prior process.
   *  - isCurrent(managed) composes with eviction the same way it composes
   *    with resume()/deleteRun() replacing or removing an entry: eviction
   *    removes the map entry outright, so a stale execution's later settle
   *    (isCurrent() check) sees `this.runs.get(runId) !== managed` (in fact
   *    undefined) and correctly no-ops, exactly as it would after
   *    resume()/deleteRun().
   */
  private runs = new Map<string, ManagedRun>();
  /**
   * FIFO of runIds that reached IN_MEMORY_TERMINAL_STATUSES, oldest first —
   * the eviction order for `runs` (see its doc comment). A runId can appear
   * more than once (e.g. resumed after eviction, then terminates again);
   * evicting is idempotent (recordTerminalRun() re-checks the CURRENT status
   * of the current map entry for that id before deleting), so duplicates
   * are harmless.
   */
  private terminalRunQueue: string[] = [];
  private maxTerminalRunsInMemory: number;

  /** Executions by managed run, so pause/resume can wait for settlement before overlapping. */
  private readonly executions = new WeakMap<ManagedRun, Promise<WorkflowRunResult>>();
  private readonly attemptedAgentFailures = new WeakMap<ManagedRun, Set<string>>();
  private persistence: RunPersistence;
  private cwd: string;
  private concurrency: number;
  private loadSavedWorkflow?: (name: string) => string | undefined;
  private agent?: Pick<WorkflowAgent, "run">;
  /** The session's main model (provider/id), for auto-tiering explore agents and inheritMainModel routing. */
  private mainModel?: string;
  /** The host Pi session's model registry, shared with subagents. */
  private modelRegistry?: ModelRegistry;
  /** The current pi session id; runs are stamped with it and listRuns() filters by it. */
  private sessionId?: string;
  /** The current host session file; copied to a run as immutable parent lineage. */
  private sessionFile?: string;
  private defaultAgentTimeoutMs: number | null;
  private defaultAgentRetries: number;
  private defaultTokenBudget: number | null;
  private toolsets?: Record<string, () => ToolDefinition[]>;
  private excludeSubagentTools?: string[];
  private providerMiddlewareExtensions?: string[];
  private persistAgentSessions: boolean;
  private inheritMainModel: boolean;
  private autoResumeAgentFailures: boolean;

  constructor(options: WorkflowManagerOptions = {}) {
    super();
    this.cwd = options.cwd ?? process.cwd();
    this.concurrency = options.concurrency ?? 8;
    this.loadSavedWorkflow = options.loadSavedWorkflow;
    this.agent = options.agent;
    this.mainModel = options.mainModel;
    this.modelRegistry = options.modelRegistry;
    this.sessionId = options.sessionId;
    this.sessionFile = options.sessionFile;
    this.defaultAgentTimeoutMs = options.defaultAgentTimeoutMs ?? null;
    this.defaultAgentRetries = options.defaultAgentRetries ?? 0;
    this.defaultTokenBudget = options.defaultTokenBudget ?? null;
    this.toolsets = options.toolsets;
    this.excludeSubagentTools = options.excludeSubagentTools;
    this.providerMiddlewareExtensions = options.providerMiddlewareExtensions;
    this.persistAgentSessions = options.persistAgentSessions ?? false;
    this.inheritMainModel = options.inheritMainModel ?? false;
    this.autoResumeAgentFailures = options.autoResumeAgentFailures ?? true;
    this.maxTerminalRunsInMemory = options.maxTerminalRunsInMemory ?? DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY;
    this.persistence = createRunPersistence(this.cwd);
    this.recoverStaleRuns();
  }

  /** Bind the manager to the current pi session, so new runs are tagged with it and
   * the navigator/task-panel show only this session's runs (set on session_start).
   * The optional file is retained as the immutable parent lineage for new runs.
   */
  setSessionId(id: string | undefined, sessionFile?: string): void {
    this.sessionId = id;
    this.sessionFile = sessionFile;
  }

  /** Currently bound pi session id (set on session_start), if any. */
  getSessionId(): string | undefined {
    return this.sessionId;
  }

  /** Currently bound pi session file (set on session_start), if any. */
  getSessionFile(): string | undefined {
    return this.sessionFile;
  }

  /** Project cwd this manager was constructed for (persistence + agent tools). */
  getCwd(): string {
    return this.cwd;
  }

  /** Whether subsequent workflow agents persist full transcripts as Pi sessions. */
  getPersistAgentSessions(): boolean {
    return this.persistAgentSessions;
  }

  /** Toggle transcript persistence for subsequent runs and resumes. */
  setPersistAgentSessions(enabled: boolean): void {
    this.persistAgentSessions = enabled === true;
  }

  /** Global runtime switch for agent-failure checkpoints (default true). */
  getAutoResumeAgentFailures(): boolean {
    return this.autoResumeAgentFailures;
  }

  setAutoResumeAgentFailures(enabled: boolean): void {
    if (this.autoResumeAgentFailures === enabled) return;
    this.autoResumeAgentFailures = enabled;
    this.emit("settings-changed", { autoResumeAgentFailures: enabled });
  }

  /**
   * Every live in-memory run, regardless of the navigator's session filter.
   * Stranded-pause / cross-session recovery must use this — listRuns() hides
   * runs whose frozen sessionId no longer matches the bound session.
   */
  listLiveRuns(): ManagedRun[] {
    return [...this.runs.values()];
  }

  /**
   * After an in-process session replacement keeps this manager, re-home work
   * that still needs this conversation onto `sessionId`:
   *  - still-running / paused-in-memory runs (panel, workflow_control, stranded-pause)
   *  - any run (live or disk-only) with an undelivered `pendingDelivery` marker
   *
   * Terminal runs *without* pending keep their original sessionId so history
   * stays with the session that ran them. This delivery-owner migration never
   * changes a run's parentSessionId or parentSessionFile. `previousSessionId` scopes disk-only
   * pending re-home so a parallel sibling in the same runsDir cannot steal
   * another session's undelivered work. No-op when `sessionId` is undefined.
   */
  adoptLiveRunsToSession(sessionId: string | undefined, previousSessionId?: string): number {
    if (!sessionId) return 0;
    const prev = previousSessionId !== undefined ? previousSessionId : this.sessionId;
    let adopted = 0;
    for (const managed of this.runs.values()) {
      const active = managed.status === "running" || managed.status === "paused";
      const undelivered = managed.pendingDelivery != null;
      if (!active && !undelivered) continue;
      if (managed.sessionId === sessionId) continue;
      managed.sessionId = sessionId;
      this.persistRun(managed);
      adopted++;
    }
    // Disk-only undelivered rows (terminal runs already evicted from memory).
    // Re-home markers tagged with the previous session id; never claim foreign
    // or null sessionIds here (null live rows are claimed at bind flush).
    try {
      for (const state of this.persistence.list()) {
        if (!state.pendingDelivery) continue;
        if (this.runs.has(state.runId)) continue;
        if (state.sessionId === sessionId) continue;
        if (prev == null || state.sessionId !== prev) continue;
        if (this.persistence.updateMetadata) {
          if (!this.persistence.updateMetadata(state.runId, { sessionId })) continue;
        } else this.persistence.save({ ...state, sessionId });
        adopted++;
      }
    } catch {
      // best-effort — live adopt above is the critical path
    }
    return adopted;
  }

  /**
   * On startup, any persisted run still marked "running" belongs to a process
   * that died mid-run (this fresh manager has it nowhere in memory). Reconcile it
   * to "paused" — never "failed" — so its journal is preserved and resume() can
   * replay the completed prefix and finish the rest.
   */
  private recoverStaleRuns(): void {
    try {
      for (const p of this.listAllRuns()) {
        if (this.runs.has(p.runId)) continue;
        const staleRunning = p.status === "running";
        const pausedWithGhostAgents = p.status === "paused" && runSummary(p).active > 0;
        if (!staleRunning && !pausedWithGhostAgents) continue;
        const lease = this.persistence.acquireRunLease(p.runId);
        if (!lease) continue;
        try {
          if (this.persistence.recoverInterrupted) {
            this.persistence.recoverInterrupted(p.runId);
            continue;
          }
          const fresh = this.persistence.load(p.runId);
          if (!fresh || (fresh.status !== "running" && fresh.status !== "paused")) continue;
          const endedAt = new Date().toISOString();
          this.persistence.save({
            ...fresh,
            status: "paused",
            updatedAt: endedAt,
            agents: settleInterruptedPersistedAgents(fresh.agents, INTERRUPTED_AGENT_CAUSE, endedAt),
          });
        } finally {
          this.persistence.releaseRunLease(lease);
        }
      }
    } catch {
      // Recovery is best-effort; never let it block manager construction.
    }
  }

  /**
   * Refresh host configuration after Pi reloads the extension while retaining
   * this manager's live runs, controllers, leases, and event listeners.
   * Existing executions keep the options they captured at start; subsequent
   * runs and resumes use these refreshed defaults.
   */
  reconfigureAfterReload(options: WorkflowManagerReloadOptions): void {
    this.concurrency = options.concurrency ?? 8;
    this.loadSavedWorkflow = options.loadSavedWorkflow;
    this.defaultAgentTimeoutMs = options.defaultAgentTimeoutMs ?? null;
    this.defaultAgentRetries = options.defaultAgentRetries ?? 0;
    this.defaultTokenBudget = options.defaultTokenBudget ?? null;
    this.toolsets = options.toolsets;
    this.excludeSubagentTools = options.excludeSubagentTools;
    this.providerMiddlewareExtensions = options.providerMiddlewareExtensions;
    this.persistAgentSessions = options.persistAgentSessions ?? false;
    this.inheritMainModel = options.inheritMainModel ?? false;
    if (typeof options.autoResumeAgentFailures === "boolean") {
      this.setAutoResumeAgentFailures(options.autoResumeAgentFailures);
    }
  }

  /** Set the session's main model (provider/id). Used to auto-tier explore agents. */
  setMainModel(spec: string | undefined): void {
    this.mainModel = spec;
  }

  /** Set the host session's model registry so subagents resolve models consistently. */
  setModelRegistry(registry: ModelRegistry): void {
    this.modelRegistry = registry;
  }

  /**
   * Expose the host session's model registry to integrations sharing this
   * manager. Workflow execution reads the same registry internally.
   */
  getModelRegistry(): ModelRegistry | undefined {
    return this.modelRegistry;
  }

  /**
   * Start a workflow in the background.
   * Returns immediately with a run ID; the workflow executes asynchronously.
   */
  startInBackground(
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
  ): { runId: string; promise: Promise<WorkflowRunResult> } {
    const parsed = parseWorkflowScript(script);
    const slug = parsed.meta.name
      ? parsed.meta.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40) || "workflow"
      : "";
    const runId = slug ? `${slug}-${generateRunId()}` : generateRunId();
    const controller = new AbortController();
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) throw new Error(`Could not acquire workflow run lease for ${runId}`);

    const managed: ManagedRun = {
      runId,
      status: "running",
      snapshot: {
        name: parsed.meta.name,
        description: parsed.meta.description,
        phases: parsed.meta.phases?.map((p) => p.title) ?? [],
        logs: [],
        agents: [],
        agentCount: 0,
        runningCount: 0,
        doneCount: 0,
        errorCount: 0,
      },
      controller,
      startedAt: new Date(),
      script,
      args,
      journal: [],
      background: true,
      sessionId: this.sessionId,
      parentSessionId: this.sessionId,
      parentSessionFile: this.sessionFile,
      lease,
      autoResume: exec.autoResume,
      // A start-time resumeMode is a policy declaration for this run's FUTURE
      // resumes (the start execution itself has no journal to replay): freeze
      // and persist it like tokenBudget so resume() honors it (#231 R6).
      resumeMode: sanitizeResumeMode(exec.resumeMode),
      // Resolve the budget once at start and freeze it on the run (see
      // ManagedRun.tokenBudget) so resume keeps start-time semantics.
      tokenBudget: exec.tokenBudget !== undefined ? exec.tokenBudget : this.defaultTokenBudget,
      toolset: exec.toolset,
      // Same freeze-at-start pattern as tokenBudget, for the same reason: a
      // resumed run must keep these values, not re-resolve against the
      // manager's current defaults (see ManagedRun doc comments).
      maxAgents: exec.maxAgents,
      agentTimeoutMs: exec.agentTimeoutMs !== undefined ? exec.agentTimeoutMs : this.defaultAgentTimeoutMs,
      concurrency: exec.concurrency !== undefined ? exec.concurrency : this.concurrency,
      agentRetries: exec.agentRetries !== undefined ? exec.agentRetries : this.defaultAgentRetries,
      agentTimestamps: new Map(),
      agentsById: new Map(),
      agentSessionsByCallId: new Map(),
      replayedAgentStatesByCallId: new Map(),
      agentTimestampsByCallId: new Map(),
      replayedAgentCalls: new Set(),
    };

    this.runs.set(runId, managed);

    try {
      // Persist initial state
      this.persistence.save({
        runId,
        workflowName: parsed.meta.name,
        script,
        args,
        sessionId: managed.sessionId,
        parentSessionId: managed.parentSessionId,
        parentSessionFile: managed.parentSessionFile,
        status: "running",
        phases: managed.snapshot.phases,
        agents: [],
        logs: [],
        startedAt: managed.startedAt.toISOString(),
        updatedAt: managed.startedAt.toISOString(),
        autoResume: managed.autoResume,
        // The start-declared replay policy (see ManagedRun.resumeMode) — the
        // hand-built initial save must include it or the first persistRun has
        // already lost it to a crash in between.
        resumeMode: managed.resumeMode,
        // autoResumeAttempts deliberately omitted: the scheduler's counter
        // cannot exist before the run starts (ids are minted here).
        tokenBudget: managed.tokenBudget,
        toolset: managed.toolset,
        maxAgents: managed.maxAgents,
        agentTimeoutMs: managed.agentTimeoutMs,
        concurrency: managed.concurrency,
        agentRetries: managed.agentRetries,
      });
    } catch (err) {
      this.releaseRunLease(managed);
      this.runs.delete(runId);
      throw err;
    }

    this.emit("started", { runId });

    // Run workflow asynchronously.
    // Attach a side-channel catch to prevent Node.js unhandled-rejection crashes
    // when a workflow is aborted/paused/stopped — executeRun()'s catch block
    // already records status/event/persist, but the promise still rejects.
    // The original promise is returned so callers can await it in try/catch.
    const promise = this.executeRun(managed, script, args, exec);
    this.executions.set(managed, promise);
    promise.catch(() => {});

    return { runId, promise };
  }

  /**
   * Execute a workflow synchronously (blocking) while still tracking it like a
   * background run, so the `/workflows` navigator and the live task panel see it.
   * `onProgress` fires on every progress event with the current snapshot, letting
   * a caller (e.g. the workflow tool) drive its own inline display.
   */
  async runSync(script: string, args?: unknown, exec: ExecOptions = {}): Promise<WorkflowRunResult> {
    const managed = this.createManaged(script, args);
    const lease = this.persistence.acquireRunLease(managed.runId);
    if (!lease) throw new Error(`Could not acquire workflow run lease for ${managed.runId}`);
    managed.lease = lease;
    managed.autoResume = exec.autoResume;
    // Same freeze-at-start as startInBackground (see ManagedRun.resumeMode).
    managed.resumeMode = sanitizeResumeMode(exec.resumeMode);
    managed.tokenBudget = exec.tokenBudget !== undefined ? exec.tokenBudget : this.defaultTokenBudget;
    managed.toolset = exec.toolset;
    // Same freeze-at-start pattern as tokenBudget (see startInBackground/ManagedRun).
    managed.maxAgents = exec.maxAgents;
    managed.agentTimeoutMs = exec.agentTimeoutMs !== undefined ? exec.agentTimeoutMs : this.defaultAgentTimeoutMs;
    managed.concurrency = exec.concurrency !== undefined ? exec.concurrency : this.concurrency;
    managed.agentRetries = exec.agentRetries !== undefined ? exec.agentRetries : this.defaultAgentRetries;
    this.runs.set(managed.runId, managed);
    // Persist the initial state immediately so listRuns()/the task panel can see
    // the run the moment it starts, not only after the first agent journals.
    this.persistRun(managed);
    this.emit("started", { runId: managed.runId });
    const execution = this.executeRun(managed, script, args, exec);
    this.executions.set(managed, execution);
    return execution;
  }

  /** Build a fresh managed run with an empty snapshot. */
  private createManaged(script: string, args?: unknown): ManagedRun {
    const parsed = parseWorkflowScript(script);
    const slug = parsed.meta.name
      ? parsed.meta.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 40) || "workflow"
      : "";
    const runId = slug ? `${slug}-${generateRunId()}` : generateRunId();
    return {
      runId,
      status: "running",
      snapshot: {
        name: parsed.meta.name,
        description: parsed.meta.description,
        phases: parsed.meta.phases?.map((p) => p.title) ?? [],
        logs: [],
        agents: [],
        agentCount: 0,
        runningCount: 0,
        doneCount: 0,
        errorCount: 0,
      },
      controller: new AbortController(),
      startedAt: new Date(),
      script,
      args,
      journal: [],
      background: false,
      sessionId: this.sessionId,
      parentSessionId: this.sessionId,
      parentSessionFile: this.sessionFile,
      agentTimestamps: new Map(),
      agentsById: new Map(),
      agentSessionsByCallId: new Map(),
      replayedAgentStatesByCallId: new Map(),
      agentTimestampsByCallId: new Map(),
      replayedAgentCalls: new Set(),
    };
  }

  private async executeRun(
    managed: ManagedRun,
    script: string,
    args?: unknown,
    exec: ExecOptions = {},
  ): Promise<WorkflowRunResult> {
    const {
      resumeJournal,
      resumeCheckpoint,
      resumeMode,
      maxAgents,
      agentTimeoutMs,
      externalSignal,
      onProgress,
      tokenBudget,
      concurrency,
      agentRetries,
      confirm,
      tools,
      initialTokenUsage,
      drainAbortGraceMs,
      initialPhaseBudgets,
    } = exec;
    // Adopted baselines belong on the managed record even if no NEW phase
    // declares in this execution — otherwise the next persist would drop them.
    managed.phaseBudgets ??= initialPhaseBudgets;
    // maxAgents/agentTimeoutMs/concurrency/agentRetries were resolved (per-run
    // value, else the manager default at the time) and frozen on the managed
    // run at start/resume (see ManagedRun doc comments) — read them from there
    // first, exactly like resolvedTokenBudget below, so a resumed run keeps the
    // values it started with instead of re-resolving against the manager's
    // CURRENT defaults. The exec.* fallbacks are a safety net for direct
    // executeRun callers that skipped the start paths (same rationale as
    // resolvedTokenBudget's tokenBudget fallback).
    const resolvedMaxAgents = managed.maxAgents !== undefined ? managed.maxAgents : maxAgents;
    const resolvedAgentTimeoutMs =
      managed.agentTimeoutMs !== undefined
        ? managed.agentTimeoutMs
        : agentTimeoutMs !== undefined
          ? agentTimeoutMs
          : this.defaultAgentTimeoutMs;
    const resolvedConcurrency =
      managed.concurrency !== undefined ? managed.concurrency : (concurrency ?? this.concurrency);
    const resolvedAgentRetries =
      managed.agentRetries !== undefined ? managed.agentRetries : (agentRetries ?? this.defaultAgentRetries);
    // The budget was resolved (per-run value, else defaultTokenBudget) and frozen
    // on the managed run at start/resume — read it from there so a resumed run
    // keeps the budget it started with. exec.tokenBudget is a safety net for
    // direct executeRun callers that skipped the start paths.
    const resolvedTokenBudget = managed.tokenBudget !== undefined ? managed.tokenBudget : (tokenBudget ?? null);
    // Explicit tools win for this execution; else re-resolve the run's persisted
    // toolset tag (how a resumed /deep-research keeps its web tools); else the
    // agent layer's default coding tools.
    const resolvedTools = tools ?? (managed.toolset ? this.toolsets?.[managed.toolset]?.() : undefined);
    // Gated the same way as this.emitLive() below (see isCurrent()) — a stale
    // execution's progress callback would otherwise keep driving live UI
    // (task panel, etc.) for a run that's been superseded or deleted.
    const progress = () => {
      if (this.isCurrent(managed)) onProgress?.(managed.snapshot);
    };
    // Live per-call display updates are keyed by the same unique `id` upstream
    // events carry (see managed.agentsById) — the manager keeps no separate map.
    // Let a host abort (e.g. Esc during a blocking tool call) cancel this run.
    // Own this listener for exactly this executeRun() invocation: a reused host
    // signal must not retain a settled manager/run closure or abort it later.
    const replayedRows = new Set<number>();
    this.attemptedAgentFailures.set(managed, new Set());
    let dispatchOrder = managed.snapshot.agents.reduce(
      (max, row) => (Number.isSafeInteger(row.dispatchOrder) ? Math.max(max, row.dispatchOrder ?? 0) : max),
      0,
    );
    let externalAbortListener: (() => void) | undefined;
    try {
      if (externalSignal) {
        externalAbortListener = () => this.abortForExternalSignal(managed);
        if (externalSignal.aborted) {
          externalAbortListener();
        } else {
          try {
            externalSignal.addEventListener("abort", externalAbortListener, { once: true });
          } catch (error) {
            throw new WorkflowError(
              `Failed to register external abort listener: ${error instanceof Error ? error.message : String(error)}`,
              WorkflowErrorCode.AGENT_EXECUTION_ERROR,
              { recoverable: false, details: error },
            );
          }
        }
      }
      const result = await runWorkflow(script, {
        cwd: this.cwd,
        args,
        // Use the managed run's persisted id as the workflow runId so the value
        // returned in result.runId matches the id that listRuns()/resume() use.
        // Otherwise runWorkflow mints an ephemeral `run-<ts>` id and the sync
        // path would surface a non-resumable id to the model.
        runId: managed.runId,
        agent: this.agent,
        mainModel: this.mainModel,
        modelRegistry: this.modelRegistry,
        persistAgentSessions: this.persistAgentSessions,
        inheritMainModel: this.inheritMainModel,
        parentSessionFile: managed.parentSessionFile,
        signal: managed.controller.signal,
        concurrency: resolvedConcurrency,
        agentRetries: resolvedAgentRetries,
        maxAgents: resolvedMaxAgents,
        agentTimeoutMs: resolvedAgentTimeoutMs,
        drainAbortGraceMs,
        tokenBudget: resolvedTokenBudget,
        tools: resolvedTools,
        excludeTools: this.excludeSubagentTools,
        providerMiddlewareExtensions: this.providerMiddlewareExtensions,
        confirm,
        loadSavedWorkflow: this.loadSavedWorkflow,
        resumeJournal,
        retryFailedAgents: managed.agentFailures,
        reuseCompletedOnRetry: exec.reuseCompletedOnRetry === true && (managed.agentFailures?.length ?? 0) > 0,
        autoResumeAgentFailures: this.autoResumeAgentFailures,
        resumeFromRunId: resumeJournal ? managed.runId : undefined,
        resumeMode,
        resumeCheckpoint,
        onWorkflowCheckpoint: (checkpoint) => {
          const previousCheckpoint = managed.checkpoint;
          const previousStatus = managed.status;
          managed.checkpoint = checkpoint;
          if (checkpoint.status === "waiting") managed.status = "paused";
          try {
            this.persistRun(managed, true);
          } catch (error) {
            managed.checkpoint = previousCheckpoint;
            managed.status = previousStatus;
            throw error;
          }
        },
        // Seed the fresh SharedRuntime's spend counter from the persisted total
        // (resume()) so the hard tokenBudget cap holds cumulatively across a
        // pause/resume cycle instead of resetting to zero each time (see A2 —
        // runWorkflow only applies this on the fresh-SharedRuntime branch, never
        // overriding an inherited options.sharedRuntime from a nested workflow()).
        initialTokenUsage,
        initialPhaseBudgets: initialPhaseBudgets ?? managed.phaseBudgets,
        onPhaseBudgets: (budgets) => {
          // Merge, don't replace: nested workflow() frames share this flat
          // table, and a child's first declaration carries only ITS entries —
          // replacing would drop the parent's (re-introducing the per-resume
          // re-base audit2 #4 fixes).
          managed.phaseBudgets = { ...managed.phaseBudgets, ...budgets };
        },
        onAgentFailure: (failure) => {
          this.attemptedAgentFailures.get(managed)?.add(failure.callId);
          managed.agentFailures = upsertAgentFailure(managed.agentFailures ?? [], failure);
          if (this.isCurrent(managed)) this.persistRun(managed);
        },
        onAgentJournal: (entry) => {
          // Append (crash-safe-ish): keep the latest entry per (runId, index)
          // pair, then persist. Matching on index ALONE would let a nested
          // workflow()'s callIndex-0 entry evict the parent's own
          // callIndex-0 entry (and vice versa) — they're only distinguished
          // by runId (see JournalEntry.runId). This is the high-frequency
          // progress persist (fires once per completed agent, can burst
          // under concurrency) — throttled (trailing edge). Every
          // lifecycle-critical persist below (status transitions, run end,
          // pause/resume/stop) still calls persistRun() directly and flushes this.
          managed.journal = managed.journal.filter(
            (e) => !(e.index === entry.index && (e.runId ?? managed.runId) === (entry.runId ?? managed.runId)),
          );
          const owner = managed.agentsById.get(`${entry.runId ?? managed.runId}:${entry.index}`);
          managed.journal.push(owner ? { ...entry, agentId: owner.id } : entry);
          const resolvedCallId = `${entry.runId ?? managed.runId}:${entry.index}`;
          if (managed.agentFailures?.some((failure) => failure.callId === resolvedCallId)) {
            managed.agentFailures = managed.agentFailures.filter((failure) => failure.callId !== resolvedCallId);
            if (managed.agentFailures.length === 0) {
              managed.agentFailureRetryAt = undefined;
              managed.agentFailureRetryAttempts = undefined;
            }
          }
          this.schedulePersist(managed);
        },
        onLog: (message) => {
          managed.snapshot.logs.push(message);
          this.emitLive(managed, "log", { runId: managed.runId, message });
          progress();
        },
        onPhase: (title) => {
          managed.snapshot.currentPhase = title;
          if (!managed.snapshot.phases.includes(title)) {
            managed.snapshot.phases.push(title);
          }
          this.emitLive(managed, "phase", { runId: managed.runId, title });
          progress();
        },
        onAgentStart: (event) => {
          // A replayed journaled call whose entry was seeded from the persisted
          // snapshot (see resume(), #206) updates THAT entry in place — pushing
          // a fresh one would duplicate every pre-pause agent in the record.
          // Prefer the journal owner. Legacy entries have only the positional
          // callId, so fall back to the last matching seeded execution.
          let seeded: WorkflowAgentSnapshot | undefined;
          if (event.replayed) {
            for (let i = managed.snapshot.agents.length - 1; i >= 0; i--) {
              const candidate = managed.snapshot.agents[i];
              if (
                candidate.callId === event.id &&
                candidate.status !== "error" &&
                (event.replayedAgentId === undefined || candidate.id === event.replayedAgentId)
              ) {
                seeded = candidate;
                break;
              }
            }
          }
          let agentSnapshot: WorkflowAgentSnapshot;
          if (seeded) {
            // Keep the row's identity/history, refresh presentation fields from
            // the replayed call — label is not part of the call hash, so a
            // label-only script edit still replays and must not leave a stale
            // label (or model) behind.
            seeded.label = event.label;
            seeded.phase = event.phase;
            seeded.prompt = event.prompt;
            if (event.model) seeded.model = event.model;
            agentSnapshot = seeded;
          } else {
            const prior = event.replayed ? managed.replayedAgentStatesByCallId.get(event.id) : undefined;
            const priorSession = event.replayed ? managed.agentSessionsByCallId.get(event.id) : undefined;
            agentSnapshot = {
              id: managed.snapshot.agents.length + 1,
              callId: event.id,
              label: event.label,
              phase: event.phase,
              prompt: event.prompt,
              status: "running",
              model: event.model ?? prior?.model,
              sessionId: priorSession?.sessionId,
              sessionFile: priorSession?.sessionFile,
              tokens: prior?.tokens,
              tokenUsage: prior?.tokenUsage,
            };
            managed.snapshot.agents.push(agentSnapshot);
          }
          agentSnapshot.dispatchGroup = event.dispatchGroup;
          agentSnapshot.callHash = event.callHash;
          agentSnapshot.dispatchOrder = ++dispatchOrder;
          agentSnapshot.replayBarrier = event.replayBarrier;
          const id = agentSnapshot.id;
          // Index by the call's unique id (never label — see agentsById's doc
          // comment) so onAgentEnd/onAgentHistory/onAgentUsage can resolve back
          // to exactly THIS entry even when a concurrent sibling shares its
          // label.
          managed.agentsById.set(event.id, agentSnapshot);
          // Journal replay does not launch a child. Preserve the original
          // launch/completion timestamps; live calls capture a fresh launch.
          const priorTimestamp = seeded
            ? managed.agentTimestamps.get(seeded.id)
            : event.replayed
              ? managed.agentTimestampsByCallId.get(event.id)
              : undefined;
          const timestamp = priorTimestamp ?? { startedAt: new Date().toISOString() };
          managed.agentTimestamps.set(id, { ...timestamp });
          // A replayed event is ALWAYS a replay (journal hit) — arm it even
          // when the call left no persisted timestamp, so onAgentEnd never
          // treats it as live and erases seeded endedAt/tokens.
          if (event.replayed) {
            managed.replayedAgentCalls.add(event.id);
            replayedRows.add(id);
          }
          managed.agentTimestampsByCallId.set(event.id, { ...timestamp });
          this.emitLive(managed, "agentStart", { runId: managed.runId, ...event });
          progress();
        },
        onAgentModel: (event) => {
          // The ONLY mid-run correction of a running agent's displayed model.
          // agentsById is keyed by the per-CALL id (never the label), so a
          // concurrent same-label sibling can't be misattributed.
          const agent = managed.agentsById.get(event.id);
          if (!agent) {
            return;
          }
          agent.model = event.model;
          // No persistRun() here: this fires once per attempt, and the throttled
          // progress persist plus every terminal persist already pick the field up.
          this.emitLive(managed, "agentModel", { runId: managed.runId, agentId: agent.id, ...event });
          progress();
        },
        onAgentUsage: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (!agent) {
            return;
          }

          agent.tokens = event.tokenUsage.total;
          agent.tokenUsage = event.tokenUsage;
          if (event.committedUsage) {
            this.commitFinalizedAgentUsage(managed, event.committedUsage);
          }
          this.emitLive(managed, "agentUsage", { runId: managed.runId, ...event });
          // Detailed displays aggregate live per-agent usage; this event triggers
          // their refresh without committing estimates into persisted run totals.
          this.emitLive(managed, "tokenUsage", { runId: managed.runId, usage: managed.snapshot.tokenUsage });
          progress();
        },
        onAgentSession: (event) => {
          const agent = managed.agentsById.get(event.callId);
          if (!agent) return;
          agent.sessionId = event.sessionId;
          agent.sessionFile = event.sessionFile;
          managed.agentSessionsByCallId.set(event.callId, {
            sessionId: event.sessionId,
            sessionFile: event.sessionFile,
          });
          // Session identity is available before the first prompt. Flush it so
          // an immediate pause or process failure still leaves the child link.
          this.persistRun(managed);
          this.emitLive(managed, "agentSession", { runId: managed.runId, agentId: agent.id, ...event });
          progress();
        },
        onAgentEnd: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (agent) {
            agent.status = event.result === null ? "error" : "done";
            // Keep the full value for the interactive pager; compact surfaces
            // continue to use resultPreview.
            agent.result = event.result;
            agent.resultPreview = preview(event.result);
            agent.error = event.error;
            agent.errorCode = event.errorCode;
            agent.recoverable = event.recoverable;
            const replayed = managed.replayedAgentCalls.has(event.id);
            if (!replayed) {
              if (event.tokenUsage) {
                agent.tokenUsage = event.tokenUsage;
                agent.tokens = event.tokenUsage.total;
              } else if (event.tokens !== undefined) {
                agent.tokens = event.tokens;
              }
            }
            if (event.model) agent.model = event.model;
            // Real per-agent end time — only terminal agents get one; a still-
            // running agent's entry keeps endedAt undefined. Replayed entries
            // retain the original completion time.
            const ts = managed.agentTimestamps.get(agent.id);
            if (ts && !replayed) {
              ts.endedAt = new Date().toISOString();
              managed.agentTimestampsByCallId.set(event.id, { ...ts });
            }
            managed.replayedAgentCalls.delete(event.id);
            managed.agentsById.delete(event.id);
          }
          this.emitLive(managed, "agentEnd", { runId: managed.runId, ...event });
          progress();
        },
        onAgentHistory: (event) => {
          const agent = managed.agentsById.get(event.id);
          if (agent) {
            agent.history = event.history;
          }
          this.emitLive(managed, "agentHistory", { runId: managed.runId, agentId: agent?.id, ...event });
          progress();
        },
        onRunFatal: (error) => {
          // Capture only provider limits that escaped BEFORE a manager lifecycle
          // action. runWorkflow calls this before draining run-fatal siblings;
          // a later pause()/stop() must not erase the quota checkpoint.
          if (
            isProviderUsageLimit(error) &&
            !managed.controller.signal.aborted &&
            managed.lifecycleControl === undefined
          ) {
            managed.usageLimitEscapedBeforeLifecycleControl = error;
          }
        },
        onTokenUsage: (usage) => {
          managed.snapshot.tokenUsage = usage;
          this.emitLive(managed, "tokenUsage", { runId: managed.runId, usage });
          progress();
        },
      });

      // A stop during the terminal drain already committed "aborted" and
      // released the lease. Do not let the settled script overwrite it with a
      // late "completed" result.
      if (managed.status === "aborted") {
        throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
      }

      // Guard against the "empty fleet" footgun: agent() resolves an exhausted
      // recoverable failure (e.g. AGENT_EMPTY_OUTPUT) to null rather than
      // throwing, so a run whose every agent came back null still reaches this
      // completed branch. Surface it loudly so an all-null result can't
      // masquerade as a successful fleet (the single per-agent log line is easy
      // to miss under concurrency). Emitted before the "complete" event.
      // Scope to THIS execution: rows seeded from the persisted record at
      // resume are history (#206) — a stale done row must not suppress the
      // all-empty warning when every live/replayed call returned null.
      const currentAgents = managed.snapshot.agents.filter(
        (agent) => agent.id > (managed.seededAgentCount ?? 0) || replayedRows.has(agent.id),
      );
      const fleet = emptyFleetSummary(currentAgents);
      if (fleet.allEmpty) {
        const labels = fleet.emptyLabels.join(", ");
        const overflow =
          fleet.emptyCount > fleet.emptyLabels.length ? ` (+${fleet.emptyCount - fleet.emptyLabels.length} more)` : "";
        const warning = [
          `⚠  Workflow produced no usable results: all ${fleet.emptyCount} agent(s) returned nothing (${labels}${overflow}).`,
          ...fleet.emptyErrors.map((line) => `   - ${line}`),
          ...(currentAgents.some((a) => a.errorCode === WorkflowErrorCode.AGENT_ABORTED)
            ? ["   Cancelled child sessions return null without retrying. Check the cancellation reason above."]
            : [
                `   agent() resolves recoverable failures (e.g. an empty model response) to null once retries are exhausted, so the run reports "completed" even though nothing was produced.`,
                `   Common fixes: set agentRetries: 1-2 for models that occasionally return empty, check the model's max output tokens, and read the per-agent errors above.`,
              ]),
        ].join("\n");
        result.warnings = [...(result.warnings ?? []), warning];
        managed.snapshot.logs.push(warning);
        this.emitLive(managed, "log", { runId: managed.runId, message: warning });
        console.warn(`[workflow] ${warning.replace(/\n\s*/g, " ")}`);
      }

      // A pause() requested while the terminal drain was settling (the run's
      // script had already returned, so the drain was the only thing keeping
      // it non-terminal) owns the lifecycle: keep the run paused/resumable
      // instead of overwriting to completed — the result is already in
      // managed.result below and the journal carries the work, so a later
      // resume replays instantly and completes (audit2 #3 drain-grace makes
      // this window reachable for hung-then-abandoned agents).
      if (managed.status === "paused") {
        managed.result = result;
        // Fail-closed display: the drain's abandoned/slow siblings never get an
        // onAgentEnd post-abort — without this they would sit at "running"
        // forever on a settled, paused run (mirrors the catch-branch pause tail).
        this.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
        this.persistRun(managed);
        if (this.isCurrent(managed)) this.releaseRunLease(managed);
        return result;
      }

      managed.status = "completed";
      managed.result = result;
      // A marker for a call that no longer exists in an edited script was not
      // encountered by this execution; only current partial failures remain.
      const attemptedFailures = this.attemptedAgentFailures.get(managed);
      if (managed.agentFailures && attemptedFailures) {
        managed.agentFailures = managed.agentFailures.filter((failure) => attemptedFailures.has(failure.callId));
        if (managed.agentFailures.length === 0) managed.agentFailures = undefined;
      }
      managed.agentFailureRetryAt = undefined;
      managed.agentFailureRetryAttempts = undefined;
      // Gated the same way as disk/lease below (see emitLive()): a stale
      // execution's "complete" would otherwise still deliver a result for a
      // run that's been superseded or deleted (e.g. background result
      // delivery into the conversation) even though it's no longer current.
      this.emitLive(managed, "complete", { runId: managed.runId, result });

      // Persist final state. persistRun()/writeRunToDisk() already no-op if
      // `managed` has been superseded (resume()/deleteRun() took over this
      // runId) — see isCurrent(). Guard the lease release the same way: a
      // stale execution settling after resume() has already acquired a NEW
      // lease for this runId must not touch that newer lease's bookkeeping.
      this.persistRun(managed);
      if (this.isCurrent(managed)) {
        this.releaseRunLease(managed);
        // Now (and only now — after the run's data is safely on disk and its
        // lease released) does this run become eviction-eligible; see the
        // `runs` field doc comment.
        this.recordTerminalRun(managed.runId);
      }

      return result;
    } catch (error) {
      if (error instanceof WorkflowCheckpointSuspensionError && !managed.controller.signal.aborted) {
        managed.status = "paused";
        managed.error = undefined;
        this.persistRun(managed);
        if (this.isCurrent(managed)) {
          this.releaseRunLease(managed);
          this.emitLive(managed, "paused", {
            runId: managed.runId,
            reason: "workflow_checkpoint",
            checkpoint: managed.checkpoint,
          });
        }
        throw error;
      }

      if (error instanceof WorkflowAgentFailureSuspensionError && !managed.controller.signal.aborted) {
        managed.status = "paused";
        managed.error = undefined;
        managed.agentFailures = upsertAgentFailure(managed.agentFailures ?? [], {
          ...error.failure,
          outcome: "paused",
        });
        if (managed.autoAgentFailureRetry) {
          managed.agentFailureRetryAttempts = (sanitizeAutoResumeAttempts(managed.agentFailureRetryAttempts) ?? 0) + 1;
        }
        const retryAttempts = sanitizeAutoResumeAttempts(managed.agentFailureRetryAttempts) ?? 0;
        const waitsForConnection =
          this.autoResumeAgentFailures &&
          retryAttempts < AGENT_FAILURE_MAX_RETRIES &&
          isRetryableConnectionFailurePause(managed.agentFailures ?? []);
        managed.agentFailureRetryAt = waitsForConnection
          ? new Date(Date.now() + agentFailureRetryDelayMs(retryAttempts + 1)).toISOString()
          : undefined;
        this.persistRun(managed);
        if (this.isCurrent(managed)) {
          this.releaseRunLease(managed);
          this.emitLive(managed, "paused", {
            runId: managed.runId,
            reason: "agent_failure",
            failure: error.failure,
          });
        }
        throw error;
      }

      const workflowError =
        error instanceof WorkflowCheckpointSuspensionError && managed.controller.signal.aborted
          ? new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true })
          : error instanceof WorkflowError
            ? error
            : new WorkflowError(
                error instanceof Error ? error.message : String(error),
                WorkflowErrorCode.WORKFLOW_ABORTED,
                { recoverable: true },
              );

      const escapedUsageLimit = managed.usageLimitEscapedBeforeLifecycleControl;
      const usageLimitPaused =
        isProviderUsageLimit(workflowError) &&
        (escapedUsageLimit === workflowError ||
          (!managed.controller.signal.aborted && managed.lifecycleControl === undefined));
      const lifecycleControlOwnsExecution =
        managed.lifecycleControl !== undefined &&
        managed.controller.signal.reason === managed.lifecycleControl.abortReason;
      const externalAbortOwnsExecution =
        managed.externalAbort !== undefined && managed.controller.signal.reason === managed.externalAbort.abortReason;
      const lifecycleControlledAbort =
        workflowError.code === WorkflowErrorCode.WORKFLOW_ABORTED && lifecycleControlOwnsExecution;
      const lateUsageLimitAfterLifecycleControl =
        isProviderUsageLimit(workflowError) && lifecycleControlOwnsExecution && !usageLimitPaused;
      const externalAbortError = externalAbortOwnsExecution
        ? new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true })
        : undefined;
      const terminalError = externalAbortError ?? workflowError;
      if (usageLimitPaused) {
        // A provider limit that escaped before a later pause()/stop() remains a
        // quota checkpoint. Preserve its reset hint and scheduler path instead
        // of letting the later control reclassify it as an ordinary failure.
        managed.status = "paused";
        managed.usageLimitPause = workflowError;
      } else if (externalAbortOwnsExecution) {
        // The host signal happened first. Its cancellation remains the terminal
        // cause; a non-cooperative agent's late provider/fatal/timeout result
        // must not turn the aborted run into a failure or quota checkpoint.
        managed.status = "aborted";
      } else if (lifecycleControlledAbort || lateUsageLimitAfterLifecycleControl) {
        // pause()/stop() already announced the requested state. Suppress only
        // their own AbortError, plus a provider result that arrived AFTER this
        // control cancelled the execution. The latter cannot revive a stop or
        // arm quota auto-resume after a human intentionally paused/stopped.
      } else if (managed.controller.signal.aborted && workflowError.code === WorkflowErrorCode.WORKFLOW_ABORTED) {
        // A host/external abort remains observable, but is not a failed workflow.
        managed.status = "aborted";
      } else {
        // A real failure wins even when the user requested pause/stop after it
        // escaped (for example, while runWorkflow is cooperatively draining a
        // run-fatal sibling). Never let a late control marker hide that failure.
        managed.status = "failed";
      }
      managed.error = terminalError;
      // Both branches gated via emitLive() (see its doc comment) — a stale
      // execution's "paused"/"error" is equally misleading once superseded.
      if (usageLimitPaused) {
        this.emitLive(managed, "paused", {
          runId: managed.runId,
          reason: "usage_limit",
          error: workflowError,
          resetHint: workflowError.resetHint,
        });
      } else if (!lifecycleControlledAbort && !lateUsageLimitAfterLifecycleControl && this.listenerCount("error") > 0) {
        // Guarded: EventEmitter throws on an unlistened "error" emit, which
        // would abort this catch block mid-way — skipping the final persist,
        // the lease release, and the real error rethrow below. Only the
        // AbortError proven to originate from pause()/stop() is excluded;
        // failures that raced with a later lifecycle control still surface.
        this.emitLive(managed, "error", { runId: managed.runId, error: terminalError });
      }

      // Persist final state (see the success-path comment above for the
      // isCurrent() rationale — same guard, same reason). Drain has finished,
      // so leftover queued/running agents are no longer in flight even when
      // pause() kept the run resumable.
      if (managed.status === "paused") {
        this.settleManagedInterruptedAgents(managed, INTERRUPTED_AGENT_CAUSE, new Date());
      }
      this.persistRun(managed);
      if (this.isCurrent(managed)) {
        this.releaseRunLease(managed);
        // "paused" (manual pause() or a usage-limit checkpoint) is
        // deliberately NOT eviction-eligible — only a genuinely settled
        // terminal status is (see IN_MEMORY_TERMINAL_STATUSES / the `runs`
        // field doc comment). recordTerminalRun() itself re-checks this too,
        // but skip the call entirely here so a paused run never even enters
        // the eviction queue.
        if (IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) this.recordTerminalRun(managed.runId);
      }

      throw workflowError;
    } finally {
      // AbortSignal's once listener is removed when it fires, but explicit
      // removal is still required for normal/failing/paused executions where
      // it never fires. removeEventListener is idempotent for already-fired
      // listeners, so this is also safe across every terminal path.
      if (externalSignal && externalAbortListener) {
        try {
          externalSignal.removeEventListener("abort", externalAbortListener);
        } catch (error) {
          // Cleanup must never replace the workflow's real result/error. Keep a
          // diagnostic for broken host signal implementations without changing
          // lifecycle state, persistence, lease handling, or delivery.
          console.warn("[workflow-manager] Failed to remove external abort listener:", error);
        }
      }
    }
  }

  /**
   * True when `managed` is still the live, current entry for its runId in
   * `this.runs` — false once resume() has replaced it with a new ManagedRun
   * object for the same runId, or deleteRun() has removed it entirely. A
   * superseded ManagedRun's async completion (executeRun's promise settling
   * well after something else already took over or tore down that runId)
   * must not write to disk or touch lease state on the newer execution's
   * behalf — see writeRunToDisk() and executeRun()'s post-await persist calls.
   */
  private isCurrent(managed: ManagedRun): boolean {
    return this.runs.get(managed.runId) === managed;
  }

  /**
   * Emit an event on behalf of `managed`, but only while it's still the
   * current entry for its runId (see isCurrent()) — mirrors the disk/lease
   * guard for the observer-facing side of the same problem. A superseded
   * execution's progress/terminal events (log, phase, agentStart/End,
   * tokenUsage, complete, error, paused) are not just stale-but-harmless:
   * "complete" in particular can drive background result delivery into the
   * conversation, so letting a deleted/superseded run's stale settle still
   * fire it would deliver a result for a run that, from the caller's POV, no
   * longer exists (or has since been superseded by a newer execution whose
   * own events already tell the true story). No event in this set has a
   * legitimate reason to still reach listeners once superseded — unlike
   * disk writes there's no "expected race, harmless no-op" nuance here, it's
   * simply wrong to notify twice (or for a run that's gone). Events emitted
   * directly by pause()/stop()/resume()/deleteRun() themselves are NOT routed
   * through this helper — those methods own the transition and ARE current
   * at the moment they fire, same precedent as their persist/lease calls.
   */
  private emitLive(managed: ManagedRun, event: string, payload: unknown): void {
    if (this.isCurrent(managed)) this.emit(event, payload);
  }

  /**
   * Mark `runId` as eviction-eligible now that its execution has genuinely
   * settled to a terminal status (completed/failed/aborted — see
   * IN_MEMORY_TERMINAL_STATUSES), and evict the oldest eligible entries
   * beyond maxTerminalRunsInMemory. Callers must only invoke this after the
   * same isCurrent()-gated persistRun()/releaseRunLease() sequence executeRun()
   * already uses (see the `runs` field doc comment for the full contract) —
   * this method itself re-validates the CURRENT entry's status before
   * deleting anything, so it never evicts a run that isn't (or is no longer)
   * genuinely terminal, including one resumed back to "running" after being
   * queued here but before its turn to be evicted came up.
   */
  private recordTerminalRun(runId: string): void {
    this.terminalRunQueue.push(runId);
    while (this.terminalRunQueue.length > this.maxTerminalRunsInMemory) {
      const oldest = this.terminalRunQueue.shift();
      if (oldest === undefined) break;
      const current = this.runs.get(oldest);
      // Re-check the CURRENT entry for this id (not the ManagedRun object
      // that was terminal when queued) — resume() may have since replaced
      // it with a fresh, live execution, which must never be evicted here.
      if (current && IN_MEMORY_TERMINAL_STATUSES.has(current.status)) {
        this.runs.delete(oldest);
      }
    }
  }

  /** Add one settled logical agent's exact usage to the persisted run aggregate. */
  private commitFinalizedAgentUsage(managed: ManagedRun, usage: AgentUsage): void {
    const prior = managed.snapshot.tokenUsage;
    const priorUsage: AgentUsage = prior
      ? {
          input: prior.input,
          output: prior.output,
          total: prior.total,
          cost: prior.cost ?? 0,
          cacheRead: prior.cacheRead ?? 0,
          cacheWrite: prior.cacheWrite ?? 0,
          estimated: prior.estimated,
        }
      : createEmptyAgentUsage();
    managed.snapshot.tokenUsage = sumAgentUsage(priorUsage, usage);
  }

  /** Abort this execution for a host/tool signal, retaining provenance so a
   * non-cooperative agent's late result cannot overwrite the external abort. */
  private abortForExternalSignal(managed: ManagedRun): void {
    if (managed.controller.signal.aborted) return;
    const abortReason = {};
    managed.externalAbort = { abortReason };
    managed.controller.abort(abortReason);
  }

  /** Abort this execution for an explicit user lifecycle action.
   *
   * AbortSignal.reason is an execution-scoped identity token. If the controller
   * had already been aborted externally, do not replace or annotate it: the
   * original external failure must remain observable when executeRun() settles.
   */
  private abortForLifecycleControl(managed: ManagedRun, action: LifecycleControl["action"]): void {
    if (managed.controller.signal.aborted) return;
    const abortReason = {};
    managed.lifecycleControl = { action, abortReason };
    managed.controller.abort(abortReason);
  }

  private releaseRunLease(managed: ManagedRun): void {
    if (!managed.lease) return;
    this.persistence.releaseRunLease(managed.lease);
    managed.lease = undefined;
  }

  /** Trailing-edge throttle window for high-frequency progress persists (see schedulePersist). */
  private static readonly PERSIST_THROTTLE_MS = 400;

  /** Pending trailing-edge persist timers for high-frequency progress events, keyed by runId. */
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Coalesce rapid progress persists (currently: onAgentJournal, which fires
   * once per completed agent and can burst under concurrency) to at most one
   * disk write per PERSIST_THROTTLE_MS (trailing edge) instead of one write
   * per tick. Delta persistence still compares the current state and performs
   * synchronous log/head writes, so concurrent completions should share work.
   *
   * Lifecycle-critical writes (status transitions, run end, pause/resume/stop)
   * must NOT use this — call persistRun() directly, which flushes (and cancels)
   * any pending timer first so a stale trailing write can never fire after, and
   * resurrect, a terminal state.
   */
  private schedulePersist(managed: ManagedRun): void {
    if (this.persistTimers.has(managed.runId)) return; // already scheduled; the trailing write reads live state
    const timer = setTimeout(() => {
      this.persistTimers.delete(managed.runId);
      this.writeRunToDisk(managed);
    }, WorkflowManager.PERSIST_THROTTLE_MS);
    // A pending progress persist should never keep the process alive on its own.
    timer.unref?.();
    this.persistTimers.set(managed.runId, timer);
  }

  /**
   * Fail-closed: leftover queued/running agents are display-only after the
   * execution that owned them has gone. Replay is journal-keyed.
   */
  private settleManagedInterruptedAgents(
    managed: ManagedRun,
    cause: { error: string; errorCode?: WorkflowErrorCode },
    endedAt: Date,
  ): void {
    const endedAtIso = endedAt.toISOString();
    for (const agent of managed.snapshot.agents) {
      if (agent.status !== "running" && agent.status !== "queued") continue;
      agent.status = "skipped";
      agent.error = cause.error;
      agent.errorCode = cause.errorCode;
      agent.recoverable = false;
      const ts = managed.agentTimestamps.get(agent.id);
      if (ts) ts.endedAt ??= endedAtIso;
      else managed.agentTimestamps.set(agent.id, { startedAt: endedAtIso, endedAt: endedAtIso });
    }
    managed.snapshot = recomputeWorkflowSnapshot(managed.snapshot);
  }

  private settleManagedAgentsForTerminalRun(managed: ManagedRun, endedAt: Date): void {
    if (!IN_MEMORY_TERMINAL_STATUSES.has(managed.status)) return;
    this.settleManagedInterruptedAgents(
      managed,
      terminalRunInterruptCause(managed.status, {
        message: managed.error?.message,
        code: managed.error?.code,
      }),
      endedAt,
    );
  }

  /**
   * Persist immediately and synchronously. Cancels any pending throttled write
   * for this run first, so the write that lands is always the caller's current
   * (final) state — never superseded by a stale deferred write. Use this for
   * every lifecycle-critical persist: run start, status transitions, run end,
   * pause()/resume()/stop().
   */
  private persistRun(managed: ManagedRun, required = false): void {
    // A superseded execution's persist call must not touch the CURRENT
    // execution's pending-timer bookkeeping for this runId (see isCurrent()).
    // writeRunToDisk() below re-checks this too (it's the sole choke point
    // schedulePersist()'s deferred timer also funnels through), so this is a
    // belt-and-suspenders early-out specifically for the timer-clearing side
    // effect, which writeRunToDisk() alone wouldn't prevent.
    if (!this.isCurrent(managed)) return;
    const timer = this.persistTimers.get(managed.runId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(managed.runId);
    }
    this.writeRunToDisk(managed, required);
  }

  private writeRunToDisk(managed: ManagedRun, required = false) {
    // The sole choke point for every disk write (both persistRun()'s direct
    // calls and schedulePersist()'s deferred timer funnel through here) — skip
    // silently when `managed` is no longer the current entry for its runId
    // (see isCurrent()). This is an expected race outcome (resume() replaced
    // it, or deleteRun() removed it), not an error: writing anyway would
    // resurrect a torn-down run's file, or clobber a newer execution's
    // in-progress/completed state with this stale one's.
    //
    // This check is redundant with persistRun()'s own early-return for every
    // CURRENT call site — it earns its keep solely for schedulePersist()'s
    // deferred setTimeout callback, the one path into this method that skips
    // persistRun() entirely. That callback only fires from onAgentJournal, and
    // onAgentJournal only fires for a call that got PAST agent()'s
    // throwIfAborted() check (see workflow.ts) — which, since run-fatal abort
    // (SharedRuntime.runFatalController) now seals every top-level run's
    // shared runtime the instant any error escapes it uncaught, means a
    // genuinely superseded-but-never-aborted execution (the only kind that
    // could previously still journal a stray call after resume() replaced it)
    // is structurally impossible to construct anymore — see the "unreachable
    // defense-in-depth (#2)" test in workflow-manager.test.ts for the worked
    // example and its own note. This check is KEPT anyway: it costs nothing,
    // and removing it would silently reopen a stale-write path the moment any
    // future change (e.g. a new way to journal without throwIfAborted()'s
    // gate) reintroduces a producer for it.
    if (!this.isCurrent(managed)) return;
    try {
      const now = new Date();
      const terminal = IN_MEMORY_TERMINAL_STATUSES.has(managed.status);
      if (terminal) this.settleManagedAgentsForTerminalRun(managed, now);
      // Resumable states need their journal; completed/aborted states need rich
      // agent details. Persist exactly one full copy of each agent result instead
      // of writing it to both agents[].result and journal[].result.
      const keepsResumeJournal = managed.status !== "completed" || (managed.agentFailures?.length ?? 0) > 0;
      const journalOwners = new Set(managed.journal.map((entry) => entry.agentId));
      const persistError = terminal && managed.status !== "completed" ? managed.error : undefined;
      this.persistence.save({
        runId: managed.runId,
        workflowName: managed.snapshot.name,
        // Persist the real script + journal so the run can be resumed. Runs live
        // in workflow run storage — protect via directory permissions, not blanking.
        script: managed.script,
        args: managed.args,
        // Always the run's own delivery owner — never this.sessionId. A
        // mid-flight setSessionId() must not re-home it implicitly; only the
        // explicit adoptLiveRunsToSession() path may do so.
        sessionId: managed.sessionId,
        // Immutable lineage — unlike sessionId, these are never re-homed by a
        // session replacement or adoptLiveRunsToSession().
        parentSessionId: managed.parentSessionId,
        parentSessionFile: managed.parentSessionFile,
        // Fail-closed delivery marker — survives endpoint gaps / process restart.
        pendingDelivery: managed.pendingDelivery,
        journal: keepsResumeJournal ? managed.journal : undefined,
        status: managed.status,
        error: persistError?.message,
        errorCode: persistError?.code,
        checkpoint: managed.checkpoint,
        // Persisted every write (not just at pause) so a stale read during the
        // "paused" event race (see UsageLimitScheduler) is still correct — this
        // is fixed at run-start and doesn't change over the run's lifetime.
        autoResume: managed.autoResume,
        // The scheduler's backoff counter — must round-trip or restarts reset
        // the give-up cap (#207).
        autoResumeAttempts: managed.autoResumeAttempts,
        agentFailures: managed.agentFailures?.length ? managed.agentFailures : undefined,
        agentFailureRetryAttempts: managed.agentFailureRetryAttempts,
        agentFailureRetryAt: managed.agentFailureRetryAt,
        // The resume-chosen journal replay policy — must round-trip or a cold
        // resume silently falls back to "prefix" and re-spends the gap suffix.
        resumeMode: managed.resumeMode,
        // Start-time execution context, re-read by resume() (see ManagedRun).
        tokenBudget: managed.tokenBudget,
        toolset: managed.toolset,
        maxAgents: managed.maxAgents,
        agentTimeoutMs: managed.agentTimeoutMs,
        concurrency: managed.concurrency,
        agentRetries: managed.agentRetries,
        pauseReason:
          managed.status === "paused"
            ? managed.usageLimitPause
              ? // usageLimitPause is only ever set when the escaping error is
                // genuinely PROVIDER_USAGE_LIMIT, so it is unambiguous and wins:
                // a checkpoint in ANY status (waiting/resuming/consumed) must
                // never mask it — coldStartRearm filters on this value.
                "usage_limit"
              : managed.checkpoint
                ? "workflow_checkpoint"
                : (managed.agentFailures?.some((failure) => failure.outcome === "paused") ?? false)
                  ? "agent_failure"
                  : undefined
            : undefined,
        resetHint:
          managed.status === "paused" && managed.usageLimitPause ? managed.usageLimitPause.resetHint : undefined,
        phases: managed.snapshot.phases,
        currentPhase: managed.snapshot.currentPhase,
        phaseBudgets: managed.phaseBudgets,
        // Real per-agent timestamps only (see agentTimestamps) — never the run's
        // own startedAt or "now" stamped onto every agent on every write. A
        // still-running agent on a live/paused run is persisted with no endedAt;
        // terminal persist stamps leftover in-flight agents first.
        agents: managed.snapshot.agents.map((a) => {
          const { result, ...summary } = a;
          const ts = managed.agentTimestamps.get(a.id);
          return {
            ...summary,
            // Only the owning execution can rely on the journal. Older attempts
            // and non-journaled calls need their own full result even while paused.
            ...(result === undefined || (keepsResumeJournal && journalOwners.has(a.id)) ? {} : { result }),
            startedAt: ts?.startedAt,
            endedAt: ts?.endedAt,
          };
        }),
        logs: managed.snapshot.logs,
        result: managed.result?.result,
        warnings: managed.result?.warnings,
        tokenUsage: managed.snapshot.tokenUsage
          ? {
              input: managed.snapshot.tokenUsage.input,
              output: managed.snapshot.tokenUsage.output,
              total: managed.snapshot.tokenUsage.total,
              cost: managed.snapshot.tokenUsage.cost,
              cacheRead: managed.snapshot.tokenUsage.cacheRead,
              cacheWrite: managed.snapshot.tokenUsage.cacheWrite,
              estimated: managed.snapshot.tokenUsage.estimated,
            }
          : undefined,
        startedAt: managed.startedAt.toISOString(),
        updatedAt: now.toISOString(),
        completedAt: terminal ? now.toISOString() : undefined,
        durationMs: managed.result?.durationMs ?? (terminal ? now.getTime() - managed.startedAt.getTime() : undefined),
      });
    } catch (err) {
      if (required) throw err;
      // Ordinary progress persistence remains best-effort. Durable checkpoint
      // transitions pass required=true and fail closed instead.
      console.warn("[workflow-manager] Persist run failed:", err);
    }
  }

  /**
   * Pause a running workflow.
   */
  pause(runId: string): boolean {
    const managed = this.runs.get(runId);
    if (managed?.status !== "running") return false;

    managed.status = "paused";
    this.abortForLifecycleControl(managed, "pause");
    this.emit("paused", { runId });
    // Persist the requested lifecycle state immediately, but retain the lease
    // until executeRun settles and writes exact abort-teardown usage.
    this.persistRun(managed);
    return true;
  }

  /**
   * Attach a human/controller response to a durable checkpoint that is waiting
   * (or resuming). Fail-closed: the response is durable on disk before this
   * resolves, so it survives a process restart.
   *
   * While the suspended execution is still draining its in-flight siblings (the
   * run is deliberately not sealed), the response is written through the LIVE
   * managed record with a fail-closed persist (the manager owns this run's
   * lease via the draining execution) — so attach works immediately instead of
   * blocking on the 1s settle guard. resume() still refuses until the drain
   * settles; hosts should attach first and resume on the "paused" event (the
   * documented flow).
   */
  async attachCheckpointResponse(runId: string, checkpointId: string, responseValue: unknown): Promise<void> {
    const response = cloneDurableJsonValue(responseValue, "checkpoint response");
    const buildResuming = (checkpoint: NonNullable<ManagedRun["checkpoint"]>) => {
      if (checkpoint.checkpointId !== checkpointId) {
        throw new Error(
          `stale checkpoint response: expected ${JSON.stringify(checkpoint.checkpointId)}, received ${JSON.stringify(checkpointId)}`,
        );
      }
      if (checkpoint.status !== "waiting") {
        if (isDeepStrictEqual(checkpoint.response, response)) return undefined;
        throw new Error(`conflicting response for checkpoint ${JSON.stringify(checkpointId)}`);
      }
      return { ...checkpoint, status: "resuming" as const, response };
    };

    const active = this.runs.get(runId);
    const settlingExecution = active ? this.executions.get(active) : undefined;
    // Settled-execution probe: a .then handler attached to an already-settled
    // promise runs on the very next microtask, while one attached to a pending
    // promise does not. (Promise.race can't express this — a wrapped settled
    // entry still needs two hops.) Post-drain attaches keep the lease+disk path
    // so resume() sees the response on disk immediately; only a genuinely
    // draining execution takes the live-write path below.
    let executionPending = false;
    if (settlingExecution) {
      let settled = false;
      void settlingExecution.then(
        () => (settled = true),
        () => (settled = true),
      );
      await Promise.resolve();
      executionPending = !settled;
    }
    if (settlingExecution && executionPending) {
      // The suspension's sibling drain (the run is deliberately not sealed, so
      // in-flight siblings finish and journal) can take as long as the slowest
      // agent — far past the 1s settle guard. The draining execution's final
      // persist happens strictly after the drain, so writing the response onto
      // the LIVE managed record is durable: that persist carries it to disk.
      // Attaching here keeps the documented host flow (attach, then resume on
      // the "paused" event) usable while siblings still settle.
      if (active?.lease && this.isCurrent(active)) {
        if (!active.checkpoint) throw new Error("run has no durable checkpoint");
        const next = buildResuming(active.checkpoint);
        if (next === undefined) return;
        const previousCheckpoint = active.checkpoint;
        active.checkpoint = next;
        try {
          // Fail-closed durable write NOW: the manager owns this run's lease via
          // the draining execution, and the checkpoint contract ("the response
          // survives process restart") must hold even if the process dies
          // mid-drain. The draining execution's later final persist reads
          // managed.checkpoint live, so it carries this same resuming state.
          this.persistRun(active, true);
        } catch (error) {
          // Roll the live record back: the caller is told the attach failed, so
          // the in-memory state must not keep a response that never reached
          // disk (a retry with a different response must not conflict, and the
          // drain's final persist must not silently write it).
          active.checkpoint = previousCheckpoint;
          throw error;
        }
        return;
      }
      if (!(await waitForPausedExecutionSettlement(settlingExecution))) {
        throw new Error(`workflow run ${JSON.stringify(runId)} is still settling`);
      }
    }

    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) throw new Error(`workflow run ${JSON.stringify(runId)} is busy`);
    try {
      const persisted = this.persistence.load(runId);
      if (!persisted?.checkpoint) throw new Error("run has no durable checkpoint");
      const next = buildResuming(persisted.checkpoint);
      if (next === undefined) return;
      this.persistence.save({ ...persisted, checkpoint: next });
      if (active && this.isCurrent(active)) {
        active.checkpoint = next;
      }
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }

  /**
   * Resume an interrupted run: replay journaled results for the unchanged prefix
   * and run the rest live. Returns false if there is nothing resumable.
   *
   * `opts.script` lets the orchestrating model resume with an EDITED script
   * (cached-prefix reuse / iteration): unchanged agent() calls whose content
   * hash still matches the journal entry at their run-qualified call identity
   * replay from cache, while the first changed or newly inserted call — including
   * downstream nested workflows — and everything after it re-runs live. When
   * `opts.script` is omitted, resume behaves
   * exactly as before and uses the persisted script (auto-resume, TUI resume);
   * this keeps the existing single-arg `resume(runId)` callers (e.g. the
   * UsageLimitScheduler) unchanged. `opts.args` overrides the persisted args
   * only when provided; otherwise the persisted args are kept.
   */
  async resume(runId: string, opts?: WorkflowResumeOptions): Promise<boolean> {
    const active = this.runs.get(runId);
    if (active?.status === "running") return false;

    const settlingExecution = active ? this.executions.get(active) : undefined;
    if (settlingExecution) {
      if (!(await waitForPausedExecutionSettlement(settlingExecution))) return false;
      const current = this.runs.get(runId);
      if (current !== active || current?.status === "running") return false;
    }

    const persisted = this.persistence.load(runId);
    const resumeCheckpoint = persisted?.checkpoint;
    if (opts?.checkpointId !== undefined) {
      if (!resumeCheckpoint) throw new Error("run has no durable checkpoint");
      if (resumeCheckpoint.checkpointId !== opts.checkpointId) {
        throw new Error(
          `stale checkpoint response: expected ${JSON.stringify(resumeCheckpoint.checkpointId)}, received ${JSON.stringify(opts.checkpointId)}`,
        );
      }
      if (resumeCheckpoint.status === "waiting") {
        throw new Error(`checkpoint ${JSON.stringify(opts.checkpointId)} has no attached response`);
      }
      if (resumeCheckpoint.status === "consumed" && persisted?.status === "completed") return true;
    } else if (resumeCheckpoint?.status === "waiting" || resumeCheckpoint?.status === "resuming") {
      throw new Error(
        `run is waiting at checkpoint ${JSON.stringify(resumeCheckpoint.checkpointId)}; resume requires its exact checkpoint ID`,
      );
    }

    const persistedFailures = sanitizePersistedAgentFailures(persisted?.agentFailures);
    const resumableStatus =
      persisted?.status === "paused" ||
      persisted?.status === "failed" ||
      persisted?.status === "aborted" ||
      (persisted?.status === "completed" && persistedFailures.length > 0);
    if (!persisted?.script || !resumableStatus) return false;
    if (opts?.autoAgentFailure) {
      if (
        opts.script !== undefined ||
        opts.args !== undefined ||
        opts.maxAgents !== undefined ||
        opts.checkpointId !== undefined ||
        opts.resumeMode !== undefined ||
        opts.drainAbortGraceMs !== undefined
      )
        return false;
      if (!this.autoResumeAgentFailures) return false;
      if (persisted.status !== "paused" || persisted.pauseReason !== "agent_failure") return false;
      if (!isRetryableConnectionFailurePause(persistedFailures)) return false;
      if ((sanitizeAutoResumeAttempts(persisted.agentFailureRetryAttempts) ?? 0) >= AGENT_FAILURE_MAX_RETRIES)
        return false;
      const retryAt = sanitizeAgentFailureRetryAt(persisted.agentFailureRetryAt);
      if (!retryAt || Date.parse(retryAt) > Date.now()) return false;
    }
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return false;
    // The pre-lease read is stale the moment it returns: another process could
    // have stopped/deleted or otherwise updated the run in the window. Re-load
    // under the lease and fail closed on ANY change: resuming from the stale
    // snapshot could overwrite newer journal, agent, or checkpoint metadata.
    let fresh: PersistedRunState | null;
    try {
      fresh = this.persistence.load(runId);
    } catch (error) {
      this.persistence.releaseRunLease(lease);
      throw error;
    }
    if (!isDeepStrictEqual(fresh, persisted)) {
      this.persistence.releaseRunLease(lease);
      return false;
    }
    const script = opts?.script ?? persisted.script;
    const args = opts?.args !== undefined ? opts.args : persisted.args;
    const persistedAgents = Array.isArray(persisted.agents) ? persisted.agents : [];
    const priorRetryAttempts = sanitizeAutoResumeAttempts(persisted.agentFailureRetryAttempts);
    const agentFailureRetryAttempts = opts?.autoAgentFailure ? priorRetryAttempts : undefined;

    // Normalize the persisted total-at-pause once: PersistedRunState.tokenUsage
    // has optional cost/cacheRead/cacheWrite (legacy runs may lack them), but
    // both the seeded snapshot and initialTokenUsage need concrete numbers.
    const priorTokenUsage = persisted.tokenUsage
      ? {
          input: persisted.tokenUsage.input,
          output: persisted.tokenUsage.output,
          total: persisted.tokenUsage.total,
          cost: persisted.tokenUsage.cost ?? 0,
          cacheRead: persisted.tokenUsage.cacheRead ?? 0,
          cacheWrite: persisted.tokenUsage.cacheWrite ?? 0,
          // The estimate flag is part of the value — an estimated prior total
          // must stay flagged through resume (#209).
          estimated: persisted.tokenUsage.estimated,
        }
      : undefined;

    // maxAgents: omit keeps the persisted cap (undefined means runWorkflow's
    // MAX_AGENTS_PER_RUN default). A finite opts.maxAgents is increase-only vs
    // that effective prior — never pin a lower ceiling onto a never-set run.
    // A non-raise request refuses the whole resume so callers don't think
    // recovery worked.
    const priorMaxAgents = persisted.maxAgents;
    const requestedMaxAgents = opts?.maxAgents;
    let resolvedMaxAgents = priorMaxAgents;
    if (typeof requestedMaxAgents === "number" && Number.isFinite(requestedMaxAgents)) {
      const raised = Math.floor(requestedMaxAgents);
      const effectivePrior = priorMaxAgents ?? MAX_AGENTS_PER_RUN;
      if (raised <= effectivePrior) {
        this.persistence.releaseRunLease(lease);
        return false;
      }
      resolvedMaxAgents = raised;
    }

    const controller = new AbortController();
    // Seed the live snapshot from the persisted agents so the record never
    // regresses to an empty fleet across resume (#206): the persistRun below
    // would otherwise rewrite the run file with agents: [], and /workflows +
    // the task panel would lose every prior agent (permanently, for calls an
    // edited script never replays). Ghost entries (still queued/running when
    // the owning execution died) settle to "skipped" with the interrupt cause
    // and a wall-clock endedAt, mirroring settleManagedInterruptedAgents.
    // Replayed journaled calls update their seeded entry in place (see
    // onAgentStart) instead of pushing duplicates. Non-object entries (corrupt
    // or legacy records, #110-hardened everywhere else) are skipped.
    // Shape-guard the persisted journal, container AND elements: a corrupt
    // entry (null, non-object, index-less) must not throw AFTER the run lease
    // is acquired and the managed run registered (lease leak + phantom run).
    const persistedJournal = (Array.isArray(persisted.journal) ? persisted.journal : []).filter(
      (entry) => entry && typeof entry === "object" && typeof entry.index === "number",
    );
    const reports = journalReports({ runId, agents: persistedAgents, journal: persistedJournal });
    // Reassign journal ownership after filtering/renumbering. Legacy entries
    // belong to the last successful execution, never a later failed retry.
    const seededOwners = new Map<JournalEntry, number>();
    const seededAgentTimestamps = new Map<number, { startedAt: string; endedAt?: string }>();
    // Settle ghosts at wall-clock, but never BEFORE the record's last write:
    // a backwards clock jump must not produce endedAt < updatedAt.
    const settledAt = new Date(Math.max(Date.now(), Date.parse(persisted.updatedAt) || 0)).toISOString();
    const seededAgents: WorkflowAgentSnapshot[] = [];
    // callId -> timestamp index, built alongside the rows (M3): ghosts carry
    // their SETTLE time here too, so a replayed journaled call on a ghost row
    // keeps those timestamps (recognition itself is the unconditional
    // replayedAgentCalls.add in onAgentStart; this map picks WHICH timestamps
    // survive the replay).
    const seededTimestampsByCallId = new Map<string, { startedAt: string; endedAt?: string }>();
    for (const agent of persistedAgents) {
      // Corrupt/legacy-entry guard (M1): only well-shaped rows seed — a plain
      // object with a valid status union member and string label/prompt.
      // Anything else (null, arrays, fieldless objects, unknown statuses) is
      // dropped instead of being seeded as a garbage row and re-persisted.
      if (
        !agent ||
        typeof agent !== "object" ||
        Array.isArray(agent) ||
        !VALID_PERSISTED_AGENT_STATUSES.has(agent.status as PersistedAgentState["status"]) ||
        typeof agent.label !== "string" ||
        typeof agent.prompt !== "string"
      ) {
        continue;
      }
      const id = seededAgents.length + 1;
      const report = reports.get(agent);
      if (report) seededOwners.set(report, id);
      const { startedAt: rawStartedAt, endedAt: rawEndedAt, callId: rawCallId, ...snapshotFields } = agent;
      // Per-field type hygiene (corrupt records): non-string timestamps/callIds
      // are dropped from the seeded row rather than re-persisted as garbage.
      const startedAt = typeof rawStartedAt === "string" ? rawStartedAt : undefined;
      const endedAt = typeof rawEndedAt === "string" ? rawEndedAt : undefined;
      const callId =
        typeof rawCallId === "string" ? rawCallId : report ? `${report.runId ?? runId}:${report.index}` : undefined;
      const ghost = agentHasNonTerminalStatus(agent.status);
      const rowTimestamps = startedAt
        ? { startedAt, endedAt: endedAt ?? (ghost ? settledAt : undefined) }
        : ghost
          ? { startedAt: settledAt, endedAt: settledAt }
          : // Terminal row with only an endedAt (the codebase's own settle paths
            // produce these): keep it, anchored as both ends, rather than
            // dropping the only timing provenance the record has.
            endedAt
            ? { startedAt: endedAt, endedAt }
            : undefined;
      if (callId !== undefined) {
        // Duplicate callIds: the LAST row wins, matching the onAgentStart
        // reverse-scan "latest row is the most recent execution" rule — even
        // when that last row has no usable timestamps (delete the stale entry:
        // the replay must not borrow a DIFFERENT execution's timestamps).
        if (rowTimestamps) seededTimestampsByCallId.set(callId, rowTimestamps);
        else seededTimestampsByCallId.delete(callId);
      }
      if (rowTimestamps) {
        seededAgentTimestamps.set(id, rowTimestamps);
      }
      seededAgents.push(
        ghost
          ? {
              ...snapshotFields,
              id,
              callId,
              // Align with settleInterruptedPersistedAgents: the interrupt cause
              // overwrites unconditionally — a ghost's stale error field is not
              // meaningful provenance.
              status: "skipped",
              error: INTERRUPTED_AGENT_CAUSE.error,
              errorCode: INTERRUPTED_AGENT_CAUSE.errorCode,
              recoverable: false,
            }
          : {
              ...snapshotFields,
              id,
              callId,
              result: agent.result === undefined ? report?.result : agent.result,
            },
      );
    }
    for (const entry of persistedJournal) entry.agentId = seededOwners.get(entry);
    const managed: ManagedRun = {
      runId,
      status: "running",
      snapshot: recomputeWorkflowSnapshot({
        name: persisted.workflowName,
        phases: Array.isArray(persisted.phases) ? persisted.phases : [],
        currentPhase: persisted.currentPhase,
        logs: Array.isArray(persisted.logs) ? persisted.logs : [],
        agents: seededAgents,
        agentCount: 0,
        runningCount: 0,
        doneCount: 0,
        errorCount: 0,
        // Seed the live snapshot's aggregate from the persisted total-at-pause
        // (see A2) so a pause that lands before this resume's first agent
        // completes doesn't lose the prior spend — committed onAgentUsage
        // deltas accumulate on top of this rather than starting from scratch.
        tokenUsage: priorTokenUsage,
      }),
      controller,
      startedAt: new Date(),
      // The (possibly edited) script + args become the run's own — persistRun()
      // writes them below, so a later resume of this run sees the edited script.
      script,
      args,
      journal: persistedJournal,
      checkpoint: resumeCheckpoint,
      background: true,
      // Prefer the frozen owner on disk; fall back to the manager's current
      // session only for legacy runs that predate per-run sessionId. Resuming
      // may change the delivery owner, but never the run's parent lineage.
      sessionId: persisted.sessionId ?? this.sessionId,
      parentSessionId: persisted.parentSessionId ?? persisted.sessionId ?? this.sessionId,
      parentSessionFile: persisted.parentSessionFile,
      // Reopening a terminal partial/stopped run supersedes its old result marker.
      pendingDelivery:
        persisted.status === "completed" || persisted.status === "failed" || persisted.status === "aborted"
          ? undefined
          : persisted.pendingDelivery,
      lease,
      // Carry the original opt-out forward across resumes; it's fixed at
      // run-start and persistRun() re-persists it on every subsequent write.
      autoResume: persisted.autoResume,
      // Same for the usage-limit backoff counter — it must survive manager
      // persists and process restarts or the give-up cap resets (#207).
      autoResumeAttempts: sanitizeAutoResumeAttempts(persisted.autoResumeAttempts),
      // Journal replay policy: an explicit choice wins and persistRun() writes
      // it below; otherwise the run keeps its previously chosen policy so a
      // cold resume (e.g. workflow_control after a restart) replays the same
      // way the resume that picked the policy did. Sanitize BOTH sides — and
      // treat an out-of-schema explicit value as ABSENT (fall through to the
      // persisted policy), never as "prefix": silently downgrading a valid
      // persisted policy would mis-replay this resume and re-persist the
      // downgrade (#231 R6).
      resumeMode: sanitizeResumeMode(opts?.resumeMode) ?? sanitizeResumeMode(persisted.resumeMode),
      agentFailures: persistedFailures,
      agentFailureRetryAttempts,
      autoAgentFailureRetry: opts?.autoAgentFailure === true,
      agentFailureRetryAt: undefined,
      // Restore start-time execution context: the budget the run started with
      // (legacy runs without one resume unbudgeted — never re-apply the current
      // default to a run that predates it) and the toolset tag executeRun
      // re-resolves so e.g. a resumed /deep-research keeps its web tools.
      tokenBudget: persisted.tokenBudget !== undefined ? persisted.tokenBudget : null,
      toolset: persisted.toolset,
      // Restore the same start-time execution context for the other four
      // per-run knobs (see ManagedRun doc comments) — same rationale as
      // tokenBudget: never re-resolve against the manager's CURRENT defaults.
      // maxAgents: omit keeps the persisted cap (undefined means runWorkflow's
      // MAX_AGENTS_PER_RUN default). A finite opts.maxAgents is increase-only vs
      // that effective prior — never pin a lower ceiling onto a never-set run.
      // A non-raise request refuses the whole resume so callers don't think
      // recovery worked.
      maxAgents: resolvedMaxAgents,
      // agentTimeoutMs: unlike tokenBudget, a legacy run's real timeout at
      // start was never "no timeout" by omission — it was always
      // this.defaultAgentTimeoutMs, because pre-A1 resume() never threaded
      // agentTimeoutMs through at all and unconditionally fell back to the
      // manager default (see executeRun's resolvedAgentTimeoutMs fallback
      // chain). Falling back to null here would change what a legacy run's
      // resume actually does versus both its original start AND pre-fix
      // resume behavior. So — deliberately unlike tokenBudget's null
      // fallback — legacy runs resume with the manager's CURRENT default,
      // matching the only semantics such a run ever had.
      agentTimeoutMs: persisted.agentTimeoutMs !== undefined ? persisted.agentTimeoutMs : this.defaultAgentTimeoutMs,
      // concurrency/agentRetries have no "explicit opt-out sentinel" the way
      // tokenBudget's null does — a legacy run without a persisted value falls
      // back to the manager's current values, matching how this execution
      // resolved unset concurrency/agentRetries before this fix ever existed.
      concurrency: persisted.concurrency !== undefined ? persisted.concurrency : this.concurrency,
      agentRetries: persisted.agentRetries !== undefined ? persisted.agentRetries : this.defaultAgentRetries,
      // Seeded above from persisted agents: replayed journaled calls update
      // their seeded snapshot entry in place; live calls append. Replayed
      // calls do not recreate a child session, so carry their prior identities into the new snapshot.
      agentTimestamps: seededAgentTimestamps,
      agentsById: new Map(),
      agentSessionsByCallId: new Map(
        persistedAgents
          .filter(
            (agent) => agent && typeof agent === "object" && agent.callId && (agent.sessionId || agent.sessionFile),
          )
          .map(
            (agent) =>
              [agent.callId as string, { sessionId: agent.sessionId, sessionFile: agent.sessionFile }] as const,
          ),
      ),
      replayedAgentStatesByCallId: new Map(
        persistedAgents
          .filter((agent) => agent && typeof agent === "object" && agent.callId)
          .map((agent) => [agent.callId as string, agent] as const),
      ),
      agentTimestampsByCallId: seededTimestampsByCallId,
      seededAgentCount: seededAgents.length,
      replayedAgentCalls: new Set(),
      // Carry the persisted budgets into the managed record immediately —
      // otherwise the persistRun below would write the field as undefined
      // (a crash/load in that window loses the table).
      phaseBudgets: persisted.phaseBudgets,
    };
    this.runs.set(runId, managed);
    // Persist before notifying renderers: listRuns() is their source of truth for
    // lifecycle status, while getRun() supplies the live in-memory snapshot.
    this.persistRun(managed);
    // Namespace by (runId, index) exactly like the live onAgentJournal dedup
    // above and like SharedStore's deltaKey — see JournalEntry.runId. A
    // legacy entry persisted before namespacing existed has no `runId`; it is
    // assumed to belong to this run's own top-level runId (the only frame
    // that existed before nested workflow() journaling was namespaced). If it
    // REALLY belonged to a nested frame, it collides with the top-level entry
    // at the same index (last write wins) and the call hash is the only guard
    // — an identical top-level call can replay the nested frame's result.
    const resumeJournal = new Map(persistedJournal.map((e) => [`${e.runId ?? runId}:${e.index}`, e] as const));
    this.emit("resumed", { runId });
    // Run in the background; executeRun records status/errors on the managed run.
    // initialTokenUsage seeds the resumed execution's fresh SharedRuntime.spent
    // (A2) from the persisted total-at-pause, so the tokenBudget cap holds
    // cumulatively instead of resetting to zero. Note: shared.agentCount is
    // deliberately NOT seeded the same way — it doesn't need to be. Unlike
    // token spend (whose cache-hit replay branch skips committing usage to avoid
    // double-counting already-spent tokens), agent()'s shared.agentCount++
    // fires unconditionally for EVERY call, cache-hit or live, before the
    // replay check runs (see workflow.ts). Because resume() always replays the
    // whole script from callIndex 0, that replay alone reconstructs the
    // correct cumulative count inside this fresh SharedRuntime by the time any
    // new live agent runs — so maxAgents (via A1) is already a genuine
    // cumulative cap across resume with no extra seeding required.
    const execution = this.executeRun(managed, script, args, {
      resumeJournal,
      retryFailedAgents: managed.agentFailures,
      reuseCompletedOnRetry: (managed.agentFailures?.length ?? 0) > 0 && script === persisted.script,
      resumeCheckpoint: resumeCheckpoint?.status === "resuming" ? resumeCheckpoint : undefined,
      resumeMode: managed.resumeMode,
      // Per-execution host knob (see WorkflowResumeOptions); undefined falls
      // back to runWorkflow's default grace.
      drainAbortGraceMs: opts?.drainAbortGraceMs,
      initialTokenUsage: priorTokenUsage,
      // Adopt the persisted phase sub-budget baselines so a phase ceiling
      // holds cumulatively across this resume (audit2 #4).
      initialPhaseBudgets: persisted?.phaseBudgets,
    });
    this.executions.set(managed, execution);
    void execution.catch(() => {});
    return true;
  }

  /**
   * Stop a running workflow.
   *
   * Fast path: the run is live in this process (`this.runs`) — abort its
   * controller and persist "aborted" as before. Fallback: the run is not in
   * memory but is persisted as "running" or "paused" — e.g. it belongs to a
   * prior pi session that this process's recoverStaleRuns() flipped to
   * "paused" on disk without repopulating this.runs (see workflow-control-tool's
   * findRun(), which resolves candidates from disk via listRuns()). There is no
   * live controller to abort in that case — the run simply isn't executing in
   * this process — so mark it aborted on disk directly, mirroring resume()'s
   * persisted-fallback lease handling.
   */
  stop(runId: string): boolean {
    const managed = this.runs.get(runId);
    if (managed) {
      if (managed.status !== "running" && managed.status !== "paused") return false;
      // Whether this run's OWN executeRun() promise has already fully settled
      // matters for whether stop() itself must be the one to call
      // recordTerminalRun(): a usage-limit checkpoint runs executeRun()'s
      // catch tail to completion before "paused" is ever observable (it
      // deliberately skipped recordTerminalRun() then, since "paused" isn't
      // terminal) — so there is no FUTURE tail left that will ever call it
      // for this managed object. A manual pause() sets "paused" while its
      // cooperative abort may still be settling; in that narrow window the
      // tail later settles this object to "aborted" (terminal) and records a
      // SECOND time — a tolerated duplicate: recordTerminalRun() is
      // idempotent-safe under duplicates (re-validates the current entry),
      // the lease was already cleared here, and the worst case is the
      // stopped run leaving memory earlier than FIFO order (persistence
      // fallback covers every consumer). A "running" run, by contrast,
      // always still has that tail pending;
      // it (not stop()) is what calls recordTerminalRun() once it actually
      // settles to "aborted" — see the `runs` field doc comment's rule that
      // eviction eligibility must wait for the real settle, not a request to
      // abort. Without this, stopping an already-paused run left it in
      // `runs` forever (no future tail to mark it eviction-eligible) — a
      // small leak in exactly the class this manager otherwise bounds.
      const hadNoPendingSettle = managed.status === "paused";
      managed.status = "aborted";
      managed.error ??= new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, {
        recoverable: true,
      });
      this.abortForLifecycleControl(managed, "stop");
      this.emit("stopped", { runId });
      this.persistRun(managed);
      this.releaseRunLease(managed);
      if (hadNoPendingSettle) this.recordTerminalRun(runId);
      return true;
    }

    const persisted = this.persistence.load(runId);
    if (!persisted || (persisted.status !== "running" && persisted.status !== "paused")) return false;
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return false;
    try {
      const endedAt = new Date().toISOString();
      const errorMessage = persisted.error ?? "workflow aborted";
      const errorCode = persisted.errorCode ?? WorkflowErrorCode.WORKFLOW_ABORTED;
      this.persistence.save({
        ...persisted,
        status: "aborted",
        updatedAt: endedAt,
        completedAt: persisted.completedAt ?? endedAt,
        error: errorMessage,
        errorCode,
        agents: settleNonTerminalPersistedAgents(
          persisted.agents,
          "aborted",
          { message: errorMessage, code: errorCode },
          endedAt,
        ),
      });
    } finally {
      this.persistence.releaseRunLease(lease);
    }
    this.emit("stopped", { runId });
    return true;
  }

  /**
   * Get status of a specific run.
   */
  getRun(runId: string): ManagedRun | undefined {
    return this.runs.get(runId);
  }

  /**
   * List all runs (active + persisted).
   */
  /**
   * Runs for the navigator/task panel. Once bound to a session (setSessionId), only
   * that session's runs are returned — runs from other sessions stay on disk and
   * reappear when you switch back. Unbound (tests/legacy) returns everything.
   */
  listRuns(): PersistedRunState[] {
    const all = this.persistence.list();
    return this.sessionId ? all.filter((r) => r.sessionId === this.sessionId) : all;
  }

  /** All persisted runs regardless of session (used by cross-session recovery). */
  listAllRuns(): PersistedRunState[] {
    return this.persistence.list();
  }

  /**
   * Get snapshot of a run.
   */
  getSnapshot(runId: string): WorkflowSnapshot | null {
    return this.runs.get(runId)?.snapshot ?? null;
  }

  /**
   * Delete a persisted run.
   *
   * If `runId` is still live in this process (running or paused-in-memory),
   * abort its controller FIRST, before any teardown below — a live run left
   * un-aborted would otherwise keep executing in the background indefinitely
   * (burning API calls/tokens/holding a worktree) after its record is gone.
   * Aborting first, while `managed` is still `this.runs.get(runId)`, costs
   * nothing extra: the abort signal is fire-and-forget (cooperative — the
   * execution winds down on its own schedule), so the exact instant we flip
   * `this.runs`/release the lease/delete files relative to it doesn't matter
   * for correctness. What DOES matter is that once this method returns, the
   * aborted execution's eventual settle (executeRun's success/catch path,
   * asynchronously, possibly much later) must be a harmless no-op rather than
   * a resurrection — that's what isCurrent() guarantees: `this.runs.delete()`
   * below means executeRun's later persistRun()/releaseRunLease() calls on
   * this same `managed` object find `this.runs.get(runId) !== managed` (in
   * fact `undefined`, since the entry is gone) and skip writing/releasing.
   */
  deleteRun(runId: string): boolean {
    const managed = this.runs.get(runId);
    // Lease ownership gate (audit2 #16, r1 MAJOR 1): only skip the acquire
    // when the managed entry ACTUALLY owns its lease. A paused/terminal
    // in-memory entry released its lease at pause settle (:1144) — a foreign
    // process that resumed the run holds it, and an ungated delete here would
    // be resurrected by that process's next persist.
    let heldLease: RunLease | undefined;
    if (managed) {
      if (!managed.controller.signal.aborted) managed.controller.abort();
      if (managed.lease) {
        // Hold across the delete (r1 MINOR 4): releasing before the unlink
        // opens a window for a foreign acquire whose next persist resurrects
        // the run after a "successful" delete. Release below; deleteRunFiles
        // already unlinks the lock sidecar, making that release a harmless
        // no-op.
        heldLease = managed.lease;
        managed.lease = undefined;
      } else {
        heldLease = this.tryAcquireDeleteLease(runId);
        if (!heldLease) return false;
      }
    } else {
      // Cross-process delete (audit2 #16): the owning process's next persist
      // would silently resurrect a deleted run. Refuse while another live
      // process holds the run lease — mirroring stop()'s persisted-fallback
      // path.
      heldLease = this.tryAcquireDeleteLease(runId);
      if (!heldLease) return false;
    }
    this.runs.delete(runId);
    // Cancel any pending throttled write so a deferred persist can't fire after
    // deletion and resurrect the run's file on disk.
    const timer = this.persistTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(runId);
    }
    try {
      const deleted = this.persistence.delete(runId);
      // Notify watchers (watchRun subscribes to "deleted"): without an event, a
      // /workflows watch on a deleted run leaks all of its listeners and strands
      // the status-bar entry forever (audit2 #34). Emit when the run existed in
      // memory even if the file was already gone out-of-band — the lifecycle
      // fact is what watchers need.
      if (deleted || managed) this.emit("deleted", { runId });
      return deleted;
    } finally {
      if (heldLease) this.persistence.releaseRunLease(heldLease);
    }
  }

  /** Best-effort lease probe for deleteRun: any fs failure means REFUSE the
   * delete (r1 MINOR 1 — deleteRun must keep its no-throw contract; a probe
   * failure cannot prove ownership). */
  private tryAcquireDeleteLease(runId: string): RunLease | undefined {
    try {
      return this.persistence.acquireRunLease(runId) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Record the usage-limit scheduler's auto-resume backoff counter for a run.
   * Only a live run that still holds its lease goes through managed state (so
   * the next persistRun carries it). Disk-only rows and stale in-memory rows
   * whose execution released its lease merge the current persisted record under
   * a fresh lease — skipped on contention, since the owner persists
   * authoritatively. Never write this field via a raw persistence.save
   * side-channel — writeRunToDisk would erase it (#207).
   */
  recordAutoResumeAttempts(runId: string, attempts: number): void {
    // A corrupt/foreign value must never reach the record: NaN/negative would
    // defeat the scheduler's give-up cap and produce NaN timer delays.
    if (sanitizeAutoResumeAttempts(attempts) === undefined) return;
    const managed = this.runs.get(runId);
    // Only an actively leased ManagedRun is authoritative. Paused and terminal
    // entries remain in `runs` after their execution releases its lease; another
    // process may then have resumed and rewritten the disk record. Persisting a
    // whole stale ManagedRun from here would clobber that newer status/journal.
    if (managed?.lease) {
      if ((managed.autoResumeAttempts ?? 0) === attempts) return;
      managed.autoResumeAttempts = attempts;
      this.persistRun(managed);
      return;
    }
    const lease = this.persistence.acquireRunLease(runId);
    if (!lease) return;
    try {
      const current = this.persistence.loadPreview ? this.persistence.loadPreview(runId) : this.persistence.load(runId);
      if (!current) return;
      if ((current.autoResumeAttempts ?? 0) !== attempts) {
        if (this.persistence.updateMetadata) {
          if (!this.persistence.updateMetadata(runId, { autoResumeAttempts: attempts })) return;
        } else this.persistence.save({ ...current, autoResumeAttempts: attempts });
      }
      // A local entry without a lease is only a cache. Once the lease-guarded
      // merge succeeds, bring that cache up to date without making it an
      // authority for any other persisted field.
      if (managed) managed.autoResumeAttempts = attempts;
    } finally {
      this.persistence.releaseRunLease(lease);
    }
  }

  /** Get the persistence layer (for saving workflows). */
  getPersistence(): RunPersistence {
    return this.persistence;
  }
}
