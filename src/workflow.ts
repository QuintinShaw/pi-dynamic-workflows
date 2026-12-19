import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import type { Node } from "acorn";
import { parse } from "acorn";
import type { TSchema } from "typebox";
import { type AgentRunOptions, WorkflowAgent, type WorkflowAgentOptions } from "./agent.js";
import {
  agentFailureKind,
  buildRetryPrompt,
  makeAgentFailure,
  type PersistedAgentFailure,
  WorkflowAgentFailureSuspensionError,
} from "./agent-failure.js";
import type { AgentHistoryEntry } from "./agent-history.js";
import {
  type AgentDefinition,
  type AgentRegistry,
  agentDefinitionKey,
  loadAgentRegistry,
  resolveAgentType,
} from "./agent-registry.js";
import { type AgentUsage, createAgentCallUsageTracker, sumAgentUsage } from "./agent-usage.js";
import { DEFAULT_AGENT_TIMEOUT_MS, MAX_AGENT_RETRIES, MAX_AGENTS_PER_RUN, MAX_CONCURRENCY } from "./config.js";
import { WorkflowCheckpointSuspensionError, WorkflowError, WorkflowErrorCode, wrapError } from "./errors.js";
import { createWorkflowLogger } from "./logger.js";
import { parseModelRoutingFromMeta, resolveModelForPhase } from "./model-routing.js";
import { validateThinkingLevel } from "./model-spec.js";
import { createAgentStoreTools, SharedStore } from "./shared-store.js";
import { WORKFLOW_CAPABILITY_CONTRACT, type WorkflowRuntimeImplementations } from "./workflow-capability-contract.js";
import { createWorktree, removeWorktree, type Worktree } from "./worktree.js";

/**
 * Batch-scoped cancellation for a single parallel()/pipeline() fan-out. When a
 * fan-out's agent() calls reserve past maxAgents, the breaching call throws and
 * the whole fan-out rejects — but agents already reserved and queued behind the
 * limiter would otherwise keep draining and spending. parallel()/pipeline()
 * establish a fresh store per call via fanoutScope.run(); agent() captures the
 * nearest enclosing store synchronously (before suspending on the limiter) so a
 * still-queued agent can bail once ITS OWN fan-out breaches, without touching
 * sibling fan-outs running concurrently or an enclosing fan-out when this one is
 * nested inside it (each nesting level gets its own store via ALS scoping).
 *
 * Scope note: cancellation is bounded PER breaching fan-out, not run-global — a
 * deliberate tradeoff. Deep-sixing the earlier run-global flag was required
 * because it wrongly cancelled an innocent, independently-caught sibling batch.
 * The consequence: if one fan-out breaches while an unrelated in-cap sibling or
 * a nested inner fan-out is mid-flight, that other batch is NOT cancelled and
 * finishes its already-reserved agents (still capped at maxAgents total). Only
 * the breaching fan-out's own queue is short-circuited.
 *
 * The store doubles as the resume replay generation marker via `dispatchOpen`
 * and `frame` (see parallel()/pipeline()): the ALS context is inherited
 * transitively (nested workflow() frames, awaits inside a thunk), but only
 * calls dispatched by the SAME frame while the flag is still true were
 * genuinely concurrent fan-out siblings — the distinction replay-completed
 * gap-shadowing relies on.
 */
const fanoutScope = new AsyncLocalStorage<{
  cancelled: boolean;
  dispatchOpen: boolean;
  frame: string;
  firstAgent?: string;
}>();
const workflowNestingScope = new AsyncLocalStorage<number>();

export interface WorkflowMetaPhase {
  title: string;
  detail?: string;
  model?: string;
}

export interface WorkflowMeta {
  name: string;
  description: string;
  phases?: WorkflowMetaPhase[];
  /** Default model for agents whose phase has no route and that set no model/tier. */
  model?: string;
}

/** Journal replay policy for a resumed run — see WorkflowRunOptions.resumeMode. */
export type WorkflowResumeMode = "prefix" | "replay-completed";

/** One cached agent/checkpoint result, keyed by its deterministic workflow call identity. */
export interface JournalEntry {
  /** Set by the manager for persisted agent results; never part of the replay key. */
  agentId?: number;
  index: number;
  /**
   * The runId of the frame (top-level run, or a nested workflow()'s own run)
   * this entry's `index` is scoped to. A nested workflow() restarts its own
   * callSeq at 0, so `index` alone collides between a parent's and a child's
   * same-numbered calls — see `resumeJournal`'s key format, which namespaces
   * on this the same way SharedStore's deltaKey already does. Absent on
   * journal entries persisted before this field existed; such legacy entries
   * are treated as belonging to the run's own top-level runId (see
   * WorkflowManager.resume()). A legacy entry that ACTUALLY belonged to a
   * nested frame therefore collides with the top-level entry at the same
   * index (the resume-journal map is last-write-wins); the call hash is the
   * only guard against misapplication, so an identical parent call can
   * replay what was really the nested frame's result (bounded-impact
   * collision, pre-existing since namespacing was introduced).
   */
  runId?: string;
  /** sha256 of the call's identity (prompt + model + phase + agentType + schema). */
  hash: string;
  result: unknown;
  /**
   * Per-agent write delta (keys set by this agent) for additive replay on resume.
   * Replaces the former full-map snapshot to fix parallel-agent ordering: applying
   * deltas in callSeq order accumulates all agents' writes correctly regardless of
   * which agent finished first. Absent on older journal entries.
   */
  storeDelta?: Record<string, unknown>;
  /**
   * The model this call actually ran on, captured post-resolution so a replayed
   * cache hit displays what really ran instead of the pre-resolution guess.
   * Absent on journal entries persisted before this field existed (and on
   * checkpoints, which run no model) — those degrade to the old behavior.
   */
  model?: string;
}

/**
 * Global resources shared across a run and any workflow() nested inside it, so
 * the 16-concurrent / 1000-total caps and the token budget hold across nesting
 * instead of each level getting its own limiter and counters.
 */
export interface SharedRuntime {
  limiter: <T>(fn: () => Promise<T>) => Promise<T>;
  agentCount: number;
  spent: number;
  tokenUsage: AgentUsage;
  /** Set after the top-level drain seals abandoned agent callbacks. */
  agentCallbacksClosed?: boolean;
  /** Active attempts whose usage must be finalized when an abort drain abandons them. */
  pendingUsageFinalizers?: Set<() => void>;
  /** @deprecated Nesting depth is async-context scoped; retained for injected runtime compatibility. */
  depth: number;
  /**
   * Monotonic count of every workflow() call anywhere in this run tree,
   * regardless of nesting depth — used (instead of `depth`) to build each
   * nested run's runId suffix (see workflowFn below). `depth` alone is NOT
   * enough: it returns to 0 after each nested call finishes, so two
   * SEQUENTIAL nested workflow() calls at the same depth (`await
   * workflow('a'); await workflow('b')`) would otherwise both compute the
   * exact same `${runId}-nested1` suffix. That collision matters because a
   * child's own callSeq restarts at 0, so its deltaKey (`${childRunId}:
   * ${callIndex}`) — the same id used as SharedStore's delta key AND as the
   * onAgentStart/onAgentEnd/onAgentHistory event id (see item 2's identity
   * model) — would collide between the two children's same-callIndex calls.
   * That's a real, not just theoretical, collision risk: an un-awaited
   * stray agent() call from the first child (still in SharedRuntime.inFlight,
   * not yet drained — only the top-level frame drains) can still be pending
   * when the second child starts and mints the very same id.
   */
  nestedCallSeq: number;
  /** Exact durable checkpoint currently waiting or resuming across this run tree. */
  activeCheckpointId: string | null;
  /** Persisted response currently being consumed by exactly one checkpoint in the run tree. */
  activeCheckpointResponse: WorkflowCheckpoint | null;
  /** An accepted unresolved-agent pause must not be swallowed into a result. */
  agentFailureSuspension?: WorkflowAgentFailureSuspensionError;
  /** Every durable checkpoint ID encountered across outer and nested workflow frames. */
  seenCheckpointIds: Set<string>;
  /** A durably accepted suspension cannot be swallowed into a successful run. */
  checkpointSuspension?: WorkflowCheckpointSuspensionError;
  /**
   * Fires exactly once a run-fatal error is determined: an error that escaped
   * the TOP-level script's own execution completely uncaught (see runWorkflow's
   * catch below) — i.e. nothing anywhere in the call chain, at any nesting
   * depth, caught it, so the run really is failing. Shared (not per-nesting-
   * level) so a nested workflow()'s in-flight siblings wind down too, the
   * instant the fate of the WHOLE run is sealed — not the instant any single
   * fan-out rejects, which would break parallel()'s null-on-recoverable-error
   * contract and a script's own try/catch around agent()/workflow(). Every
   * agent() call (this level and any nested workflow()) links its per-attempt
   * AbortController to this signal, alongside the caller's own options.signal,
   * so already-in-flight sibling subagent sessions actually abort instead of
   * running to completion on a run whose outcome is already decided. Wrapped
   * in an AbortController (not a bare boolean) purely so workflow.ts never
   * needs write access to the caller-owned options.signal/AbortController.
   */
  runFatalController: AbortController;
  /**
   * Every agent() promise spawned anywhere in this run (this level's script
   * and any nested workflow()'s), added on call and removed on settle. Drained
   * (awaited to completion) by the TOP-level runWorkflow's finally, before the
   * SharedStore is disposed — so a script that forgets to `await agent(...)`
   * can never have that call still mutating the store (or reporting results)
   * after the run has been marked complete and torn down. See the drain below.
   */
  inFlight: Set<Promise<unknown>>;
  /** Named conversations currently executing anywhere in this run tree. */
  activeThreads: Set<string>;
  /** Whether a threaded call has invalidated journal replay for the remaining run tree. */
  resumeBarrierReached: boolean;
  /** Whether same-generation completed work may replay across a failed-agent gap. */
  reuseCompletedOnRetry: boolean;
}

/** Runtime instrumentation for workflow boundaries, quality helpers, and control attempts. */
export type WorkflowRuntimeEvent =
  | { type: "phase"; title: string; budget: number | null }
  | { type: "workflow"; stage: "start" | "end"; name: string; args: unknown }
  | { type: "quality"; stage: "start" | "end"; helper: "verify" | "judgePanel" | "completenessCheck" }
  | { type: "control-attempt"; helper: "retry" | "gate"; attempt: number; accepted: boolean };

/** Minimal injected agent surface used by the workflow runtime and deterministic tests. */
export interface WorkflowAgentRunner {
  run(prompt: string, options?: AgentRunOptions<TSchema>): Promise<unknown>;
}

export interface WorkflowCheckpointInput {
  readonly checkpointId: string;
  readonly kind: string;
  readonly payload: unknown;
}

export interface WorkflowCheckpoint extends WorkflowCheckpointInput {
  readonly version: 1;
  readonly status: "waiting" | "resuming" | "consumed";
  readonly response?: unknown;
  readonly createdAt: string;
  readonly consumedAt?: string;
}

export interface WorkflowRunOptions extends WorkflowAgentOptions {
  args?: unknown;
  agent?: WorkflowAgentRunner;
  /** The session's main model (provider/id); the pre-resolution display guess and, with inheritMainModel on, the untagged routing target. */
  mainModel?: string;
  /**
   * Named subagent definitions for `agent({ agentType })`. Snapshotted once per
   * run for determinism. Defaults to scanning `.pi/agents` (project) +
   * `~/.pi/agent/agents` (user, primary) + `~/.pi/agents` (user, deprecated
   * fallback). Injectable for tests.
   */
  agentRegistry?: AgentRegistry;
  concurrency?: number;
  /** Retry attempts after a recoverable agent failure. Default 0. */
  agentRetries?: number;
  tokenBudget?: number | null;
  signal?: AbortSignal;
  /** Maximum number of agents allowed in this run. Default: 1000 */
  maxAgents?: number;
  /** Timeout per agent in milliseconds. null/omitted means no hard timeout. */
  agentTimeoutMs?: number | null;
  /**
   * Grace period (ms) bounding two different waits:
   *
   * - The TOP-LEVEL terminal drain, once this run is ABORT-SIGNALED (external
   *   abort or the run-fatal seal). A durable checkpoint suspension alone
   *   does not abort its paid siblings. Agents are signaled at abort,
   *   but the signal is cooperative — a signal-ignoring runner would otherwise
   *   wedge the drain, and with it the run's terminal transition, forever
   *   (audit2 #3). After the grace expires the drain stops waiting: the store is
   *   disposed below (late writes re-populate a store nobody reads), no journal
   *   can follow (the completion path's abort check precedes journaling), and
   *   the manager's persist/emit paths are staleness-gated.
   * - A NESTED frame's replay quiescence drain, for its whole lifetime —
   *   success path included, abort or not (#231 R8). That drain's only other
   *   release seals downstream of whatever error the drain could be blocking,
   *   so an unbounded wait could wedge the run. In replay-completed mode,
   *   an already-dispatched live gap/edit is recorded before provider
   *   execution and still forces post-child parent calls live. Grace expiry
   *   can let those calls run before the child's side effects finish. Work
   *   whose first miss is dispatched only after the child returns (such as
   *   independently deferred timer/I/O work) is outside this drain's guarantee.
   *
   * The top-level SUCCESS drain is NOT bounded — those results are still
   * wanted. Default 10_000; Infinity removes the time bound on tracked-agent drains.
   * Finite values in [1, 2^31-1] are rounded down; invalid
   * values (including NaN, 0, negatives, and overflow) use the default.
   */
  drainAbortGraceMs?: number;
  /** Whether to persist logs to disk. Default: true */
  persistLogs?: boolean;
  /** Run ID for persistence. Auto-generated if not provided. */
  runId?: string;
  /**
   * Resume: cached agent/checkpoint results keyed by `${runId}:${callIndex}`
   * — the same namespacing SharedStore's deltaKey uses — so a nested
   * workflow() call's callIndex-0 (its callSeq restarts at 0) can never
   * collide with the parent's own callIndex-0 entry. A legacy entry with no
   * `runId` (persisted before namespacing existed) is looked up under the
   * run's own top-level runId only; see `JournalEntry.runId`.
   *
   * The map is read both once at run start (the nested-frame reachability
   * scan) and live at every call dispatch; do not mutate it while a run is
   * active — an entry injected mid-run is honored by dispatches but invisible
   * to the start-time scan (#231 R22).
   */
  resumeJournal?: Map<string, JournalEntry>;
  /** Resume: unresolved failed calls to retry with bounded prior-attempt context. */
  retryFailedAgents?: PersistedAgentFailure[];
  /** Resume: reuse every other hash-matching completed journal entry around failures. */
  reuseCompletedOnRetry?: boolean;
  /** Default true: exhausted recoverable failures pause instead of returning null. */
  autoResumeAgentFailures?: boolean;
  /** Report a persisted unresolved failure (paused, failed, or completed-partial). */
  onAgentFailure?: (failure: PersistedAgentFailure) => void;
  /** Resume: the run being resumed (informational; enables resume mode). */
  resumeFromRunId?: string;
  /**
   * Journal replay policy for a resumed run. "prefix" (default): longest-
   * unchanged-prefix — the first call that misses the journal (changed, new,
   * or never completed) and every later call run live. "replay-completed":
   * an EXISTING-but-unusable entry (changed hash, empty cached result) still
   * ends replay for its whole suffix, but a never-completed gap (no journal
   * entry — e.g. a call paused mid-flight inside a parallel() fan-out) only
   * ends replay for its SEQUENTIAL downstream: completed calls dispatched in
   * the same fan-out's synchronous dispatch window as the gap still replay,
   * because those siblings were concurrent with the gap — their prompts were
   * fixed at dispatch, before the gap call could have produced anything.
   * Calls dispatched after an await in a thunk are NOT in that window and
   * count as sequential. A nested workflow() frame's calls are likewise
   * sequential relative to the PARENT frame's windows — the inherited batch
   * carries the parent's frame tag — except the child's OWN fan-out, whose
   * same-window cohort replays across a gap internal to that child. The
   * workflow() call itself follows the same dispatch-timing rule as any
   * other call: dispatched in the gap's own window it replays with its
   * child journal; dispatched later it re-executes live. The gap
   * position also hides prompt edits (no journaled hash to compare against),
   * which is exactly why downstream-of-gap calls must re-run live. A nested
   * frame's internal gap or edit likewise ends replay for the parent frame's
   * calls dispatched after that child returns. Caveat:
   * siblings that coordinated with the gap call through the shared store or
   * the filesystem can replay stale values — no hash observes those channels.
   */
  resumeMode?: WorkflowResumeMode;
  /** Called after each live agent completes so the caller can persist the journal. */
  onAgentJournal?: (entry: JournalEntry) => void;
  /**
   * Internal nested-frame plumbing (workflowFn): fired once per journal miss
   * (gap or edit) recorded by THIS frame's replay scan, replay-completed mode
   * only. A parent frame uses it to scope the outward gap/edit propagation to
   * the child's own misses — see workflowFn's post-child boundary advance.
   */
  onJournalMiss?: () => void;
  /**
   * Internal nested-frame plumbing (workflowFn): a live probe the zero-entry
   * sweep evaluates IN THIS CHILD'S FINALLY, answering "could a deferred miss
   * here still change a replay decision downstream of its return" — a later
   * journaled call of the parent frame, or another nested frame's entries.
   * Must be lazy: the parent's firstEdit, gaps and callSeq keep changing
   * between the workflow() call and this frame's settlement, and an eager
   * snapshot engages the hold for misses that can no longer matter. A plain
   * boolean is tolerated as a constant (the field's previous type), and hosts
   * can still reach the gate with one via the exported internals. Never set
   * by hosts directly.
   */
  replaySweepRelevant?: boolean | (() => boolean);
  /** Active durable checkpoint response supplied by WorkflowManager.resume(). */
  resumeCheckpoint?: WorkflowCheckpoint;
  /** Persist a durable checkpoint transition before it becomes externally observable. */
  onWorkflowCheckpoint?: (checkpoint: WorkflowCheckpoint) => void;
  /**
   * Called once per failed-and-retried attempt with that attempt's finalized token cost.
   * @deprecated Use `onAgentUsage` for per-agent display and `onTokenUsage` for
   * finalized run accounting. Do not combine those cumulative callbacks with this delta.
   */
  onRetrySpend?: (tokens: number) => void;
  /**
   * Backoff (ms) before retry attempt N (1-based — the attempt that just
   * failed). Default: min(250 * 2^(N-1), 2000) — immediate retries let a whole
   * parallel() batch hammer the provider synchronously. The retry keeps its
   * concurrency slot during the backoff. Return 0 to disable; negative,
   * NaN, or non-finite returns fall back to the default; a throwing callback
   * is ignored (default used). Finite positive values are honored up to
   * 2000ms (above that, clamped — a multi-day park would ignore aborts for
   * its whole duration); abort latency during the wait is bounded by the
   * effective value.
   */
  agentRetryBackoffMs?: (failedAttempt: number) => number;
  /** Internal: shared runtime inherited by a nested workflow() call. */
  sharedRuntime?: SharedRuntime;
  /**
   * Seed the FRESH SharedRuntime's cumulative spend/tokenUsage counters from a
   * previously-persisted total (resume()), instead of starting at zero. Used
   * only on the fresh-SharedRuntime branch below — never applied when
   * `sharedRuntime` is supplied (a nested workflow() call inherits the
   * parent's live, already-correct counters and must not be re-seeded).
   * Without this, a resumed run's tokenBudget cap silently resets: it would
   * enforce the ceiling against only what THIS execution spends, ignoring
   * whatever was already spent before the pause.
   */
  initialTokenUsage?: AgentUsage;
  /**
   * Shared store for this run. One instance is created per top-level run and
   * propagated into nested workflow() calls. Pass an existing instance to share
   * state across a parent and child run; omit to create a fresh isolated store.
   */
  sharedStore?: SharedStore;
  /** Resolve a saved-workflow name to its script, enabling `workflow('name', args)`. */
  loadSavedWorkflow?: (name: string) => string | undefined;
  /**
   * Ask the human a checkpoint() question and resolve to their reply. Threaded from
   * a UI-bearing tool context. Absent => headless: checkpoint() takes its declared
   * default (and journals it), so a detached/background run never hangs.
   */
  confirm?: (promptText: string, options: CheckpointOptions) => Promise<unknown>;
  onLog?: (message: string) => void;
  onPhase?: (title: string) => void;
  /**
   * Persisted per-phase sub-budgets from a previous execution (resume() only),
   * keyed by `${frameRunId}:${phaseTitle}` (a nested workflow()'s frame runId
   * is stable across resume — `${parentRunId}-nested${seq}`). Each frame adopts
   * only ITS slice on first re-declaration, so a phase ceiling holds
   * CUMULATIVELY across a pause/resume cycle (audit2 #4) instead of silently
   * re-granting the full allowance per resume — and frames can never
   * cross-contaminate each other's baselines.
   */
  initialPhaseBudgets?: Record<string, { budget: number; startSpent: number; warned?: boolean }>;
  /**
   * Fired whenever this frame's phase-budget table changes, so the manager can
   * persist it. Keys are already frame-namespaced (`${frameRunId}:${title}`).
   */
  onPhaseBudgets?: (budgets: Record<string, { budget: number; startSpent: number; warned: boolean }>) => void;
  /** Runtime behavior trace used by diagnostics and comprehension evidence. */
  onRuntimeEvent?: (event: WorkflowRuntimeEvent) => void;
  onAgentStart?: (event: {
    id: string;
    label: string;
    phase?: string;
    prompt: string;
    model?: string;
    /** True when this event is a journal replay, not a new child launch. */
    replayed?: boolean;
    replayedAgentId?: number;
    dispatchGroup?: string;
    /** Replay eligibility at dispatch, for preview only. */
    callHash?: string;
    replayBarrier?: boolean;
  }) => void;
  /** Called immediately after a child SessionManager is created. */
  onAgentSession?: (event: { callId: string; sessionId: string; sessionFile?: string }) => void;
  onAgentEnd?: (event: {
    /**
     * Unique per agent() CALL (not per label — concurrent agents routinely
     * share a label, e.g. parallel()'s default `"${phase} agent N"` labels or
     * an author-supplied label reused across a fan-out). Stable across this
     * call's start/end/history events. Callers must key any per-agent
     * bookkeeping on this, never on label, to avoid misattributing a
     * concurrent same-label agent's event to the wrong entry.
     */
    id: string;
    label: string;
    phase?: string;
    result: unknown;
    tokens?: number;
    tokenUsage?: AgentUsage;
    worktree?: string;
    model?: string;
    error?: string;
    errorCode?: WorkflowErrorCode;
    recoverable?: boolean;
  }) => void;
  /** Called with cumulative display usage and an exact delta whenever usage becomes committed. */
  onAgentUsage?: (event: {
    id: string;
    label: string;
    phase?: string;
    tokenUsage: AgentUsage;
    committedUsage?: AgentUsage;
  }) => void;
  onAgentHistory?: (event: { id: string; label: string; phase?: string; history: AgentHistoryEntry[] }) => void;
  /**
   * The agent's REAL model, pushed the moment WorkflowAgent resolves it — mid-run,
   * long before onAgentEnd. onAgentStart can only carry the pre-resolution guess
   * (this call's explicit/phase spec, else the session's main model), which is wrong
   * for every tier-routed agent: an explicit `tier` deliberately defers the choice to
   * the agent layer, and an untagged agent is implicitly routed through the "medium"
   * tier when model-tiers.json exists, or inherits the session's main model when the
   * inheritMainModel setting is on (see resolveAgentModelSpec). Without this channel
   * those agents display the main session model for their whole lifetime and only flip
   * to the truth once they finish — and when the implicit route DEGRADES to the
   * settings default (unavailable tier or inherited model), no spec resolves at
   * all, so nothing in this resolution path fires a correction. Fires once per ATTEMPT (and per turn for
   * a named thread), so treat it as idempotent, not once-per-agent. `id` is the same
   * per-CALL id as onAgentStart/onAgentEnd/onAgentHistory/onAgentUsage.
   */
  onAgentModel?: (event: { id: string; label: string; phase?: string; model: string }) => void;
  onTokenUsage?: (usage: {
    input: number;
    output: number;
    total: number;
    cost: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** True when the totals include character-heuristic estimates (#209). */
    estimated?: boolean;
  }) => void;
  /**
   * Top-level workflow error observed before runWorkflow drains in-flight agents.
   * This preserves error provenance for hosts whose own lifecycle control can race
   * with that cooperative drain. Observational only: callback failures (sync or
   * async) are ignored. A durable checkpoint suspension does NOT invoke this —
   * an intentional human-in-the-loop pause is not a fatal error (in-flight
   * siblings are waited out, not aborted).
   */
  onRunFatal?: (error: unknown) => void | PromiseLike<void>;
}

export interface WorkflowRunResult<T = unknown> {
  meta: WorkflowMeta;
  result: T;
  logs: string[];
  phases: string[];
  agentCount: number;
  durationMs: number;
  runId?: string;
  /** Completion diagnostics the caller should show alongside the result (e.g. an all-failed fleet). */
  warnings?: string[];
  tokenUsage?: {
    input: number;
    output: number;
    total: number;
    cost: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** True when the totals include character-heuristic estimates (#209). */
    estimated?: boolean;
  };
}

export interface AgentOptions<TSchemaDef extends TSchema | undefined = TSchema | undefined> {
  label?: string;
  phase?: string;
  schema?: TSchemaDef;
  /**
   * Run this agent on a specific model (`provider/modelId` or a bare `modelId`).
   * The workflow author chooses per-agent models per the routing policy in the
   * tool guidelines (e.g. a lighter model for exploration, the main model for
   * analysis). When omitted, the session's main model is used.
   */
  model?: string;
  /** Pi thinking level. Used when `model` has no `:thinking` suffix. */
  thinking?: import("./model-spec.js").ModelThinkingLevel;
  /**
   * Coarse model tier ("small" | "medium" | "big"), resolved from the user's
   * model-tiers config (see /workflows-models). An explicit `model` takes
   * precedence; a tier takes precedence over the phase model. When the tier has
   * no configured entry it falls back to the session's main model.
   */
  tier?: string;
  isolation?: "worktree" | false;
  /** Default true. False deletes the isolation worktree after the call (test runs). */
  keepWorktree?: boolean;
  /**
   * Bind this call to an existing absolute directory. The runtime resolves it
   * to its real path before dispatch so coding tools and agent identity agree.
   * Cannot be combined with worktree isolation.
   */
  cwd?: string;
  /**
   * Re-enter a named subagent conversation during this workflow invocation.
   * Calls using the same name must be sequential. Thread state is never resumed
   * across a later workflow-tool invocation.
   */
  thread?: string;
  /**
   * Name of a registered subagent definition (`.pi/agents/<name>.md`, project >
   * user). Binds that definition's tool allow/denylist, model, and body prompt
   * to this agent. An explicit `model` overrides the definition's model; the
   * definition's model overrides `tier`/phase. An unknown name logs a warning
   * and falls back to default tools/model (with the name as a prose hint).
   */
  agentType?: string;
  /**
   * Override timeout for this specific agent. null means no hard timeout.
   * Must be a finite number in [1, 2^31-1] — anything else (0, negatives,
   * NaN, Infinity) throws SCRIPT_VALIDATION_ERROR instead of
   * spawn-then-instantly-aborting a real session.
   */
  timeoutMs?: number | null;
  /** Retry attempts after a recoverable failure for this specific agent. */
  retries?: number;
}

/** Options for a human checkpoint() — a deterministic, journaled, replayable gate. */
export interface CheckpointOptions {
  /** Reply used when no UI is available (headless/background) and headless != "abort". */
  default?: unknown;
  /** Headless behavior: "default" (take `default`/true) or "abort" (throw). Default "default". */
  headless?: "default" | "abort";
  /** Confirm | free-text input | pick-one. Affects the hash and the UI widget. */
  kind?: "confirm" | "input" | "select";
  /** For kind "select". */
  choices?: string[];
  /** Per-checkpoint timeout in ms for the interactive prompt. */
  timeoutMs?: number;
}

interface RuntimeState {
  currentPhase?: string;
  /**
   * Per-phase soft sub-budgets carved from the run total: phase title -> the
   * ceiling and the run-wide spent at the moment the budget was declared. A phase
   * exceeding its ceiling throws TOKEN_BUDGET_EXHAUSTED while the run's overall
   * budget is untouched. Soft gate (like the global one): spent accrues after each
   * agent, so an in-flight wave may overshoot slightly.
   */
  phaseBudgets: Map<string, { budget: number; startSpent: number; warned: boolean }>;
  logs: string[];
  phases: string[];
  /** Monotonic, assigned at lexical agent() call time — the stable resume key. */
  callSeq: number;
  /**
   * Index of the first call that missed the resume journal (changed, new, or
   * never completed). Longest-unchanged-prefix resume: a cached result is
   * replayed only while callIndex < firstMiss; once a call misses, it AND
   * everything after run live.
   */
  firstMiss: number;
  /**
   * Index of the first call whose journal entry EXISTS but is unusable (hash
   * changed, or an unusable cached result such as empty output) — the edit
   * boundary. Differs from firstMiss at a gap (no journal entry at all: the
   * call never completed), which pins firstMiss but not firstEdit, and at the
   * nested-frame outward advance (a child's internal gap/edit moves this
   * frame's edit boundary to the child's callSeq position without touching
   * firstMiss — see workflowFn). Only "replay-completed" resume mode reads
   * this field: there, replay ends at the first edit everywhere, while gaps
   * are handled per-call via `gaps` below. A positional script edit
   * (insert/remove/reorder) still surfaces as an EXISTING entry with a
   * mismatched hash at the shifted indexes, i.e. as an edit.
   */
  firstEdit: number;
  /**
   * Never-completed gaps seen so far this execution (no journal entry at that
   * position), each with the replay generation that dispatched it: the
   * parallel()/pipeline() batch object, but ONLY when the call was dispatched
   * inside that fan-out's synchronous dispatch window (before any sibling
   * could have settled); undefined otherwise (top-level calls, calls after an
   * await in a thunk, and calls that sampled an ANCESTOR frame's window — a
   * nested workflow() frame's call outside the child's own fan-out sees the
   * inherited batch but its foreign frame tag; the child's own
   * parallel()/pipeline() opens a fresh window tagged with the child's
   * runId). Only
   * "replay-completed" mode reads this: a gap shadows every later call EXCEPT
   * same-generation siblings — see journalReplayAllowed for the rationale.
   */
  gaps: Array<{ index: number; gen: object | undefined }>;
  /**
   * This frame's own outstanding agent() calls — the frame-scoped subset of
   * SharedRuntime.inFlight (which tracks the whole run tree for the top-level
   * teardown drain). Read only by the nested-frame finally in "replay-completed"
   * mode: workflow() must not resolve while the child still has calls in
   * flight, because a journal miss noted after resolution would arrive too
   * late for the parent's post-child boundary advance (#231 R6).
   */
  inFlight: Set<Promise<unknown>>;
}

type AnyNode = Node & { [key: string]: any; start: number; end: number };

// Parse-time author hint (fast feedback). The real enforcement is DETERMINISM_GLOBALS.
const DETERMINISM_BLOCKLIST = /\bDate\s*\.\s*now\b|\bMath\s*\.\s*random\b|\bnew\s+Date\s*\(\s*\)/;

/**
 * Runtime determinism hardening, run inside the vm realm BEFORE the user script.
 * It neuters the nondeterministic builtins that would break resume (they'd make a
 * re-run produce different values than the cached journal):
 *   - Math.random()        -> throws
 *   - Date.now()           -> throws
 *   - Date() / new Date()  -> throws (no-arg); new Date(arg) still works
 * Using the vm realm's own Math/Date/Reflect (not host objects) means this adds
 * no host-`Function` escape. Note: vm is not a security sandbox — an injected
 * bridge function's `.constructor` is still the host Function, so a determined
 * script could bypass this. The guard is best-effort against ACCIDENTAL
 * nondeterminism from trusted (user / guided-LLM) scripts, not a security wall.
 */
const DETERMINISM_GLOBALS = new vm.Script(`
  (() => {
    "use strict";
    const descriptors = Object.getOwnPropertyDescriptors(Math);
    descriptors.random.value = () => {
      throw new Error("Math.random() is unavailable in a workflow (it breaks resume); pass randomness via args or vary by index");
    };
    const safeMath = Object.create(Object.getPrototypeOf(Math), descriptors);
    const RealDate = Date;
    const fail = (w) => { throw new Error(w + " is unavailable in a workflow (it breaks resume); pass a timestamp via args"); };
    const SafeDate = function (...a) {
      if (!new.target) fail("Date()");
      if (a.length === 0) fail("new Date()");
      return Reflect.construct(RealDate, a, SafeDate);
    };
    SafeDate.UTC = RealDate.UTC;
    SafeDate.parse = RealDate.parse;
    SafeDate.now = () => fail("Date.now()");
    SafeDate.prototype = RealDate.prototype;
    return { Math: safeMath, Date: SafeDate };
  })()
`);

export async function runWorkflow<T = unknown>(
  script: string,
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunResult<T>> {
  const started = Date.now();
  const { meta, body } = parseWorkflowScript(script);
  // Per-phase model routing from meta.phases[].model, with meta.model as the default.
  const routingConfig = parseModelRoutingFromMeta(meta.phases, meta.model);
  const maxAgents = options.maxAgents ?? MAX_AGENTS_PER_RUN;
  // A persisted legacy agentTimeoutMs of 0/NaN would make an old run
  // unresumable if rejected outright — coerce to the default and log instead.
  // Call-level timeoutMs IS rejected (see agent()); the run-level option is
  // also a persisted-resume surface, which the call level is not.
  let agentTimeoutMs = options.agentTimeoutMs !== undefined ? options.agentTimeoutMs : DEFAULT_AGENT_TIMEOUT_MS;
  if (
    agentTimeoutMs !== null &&
    (typeof agentTimeoutMs !== "number" ||
      !Number.isFinite(agentTimeoutMs) ||
      agentTimeoutMs < 1 ||
      agentTimeoutMs > 2_147_483_647)
  ) {
    options.onLog?.(
      `ignoring invalid agentTimeoutMs (${String(options.agentTimeoutMs)}); using the configured default instead`,
    );
    agentTimeoutMs = DEFAULT_AGENT_TIMEOUT_MS;
  }
  const runId = options.runId ?? `run-${started.toString(36)}`;
  const baseCwd = options.cwd ?? process.cwd();
  // Snapshot the agentType registry ONCE per run so two agent() calls can't
  // observe a mid-run edit (determinism); a later resume re-reads it.
  const agentRegistry = options.agentRegistry ?? loadAgentRegistry(baseCwd);

  // Initialize logger
  const logger = createWorkflowLogger({
    runId,
    cwd: options.cwd ?? process.cwd(),
    persist: options.persistLogs ?? true,
    onLog: options.onLog,
  });

  const state: RuntimeState = {
    logs: [],
    // When the script declares meta.phases, default the current phase to the
    // first one so agents created before any explicit phase() call still group
    // under a declared phase instead of an orphan "(no phase)" bucket. An
    // explicit phase() (or agent({ phase })) overrides this.
    phases: meta.phases?.[0]?.title ? [meta.phases[0].title] : [],
    currentPhase: meta.phases?.[0]?.title,
    // Adopt this frame's slice of the persisted table (keys are
    // `${frameRunId}:${title}` — a nested frame's own runId prefix selects its
    // entries, so frames never cross-contaminate). The slice keys are stripped
    // back to bare titles for the frame-local map.
    phaseBudgets: new Map(
      Object.entries(options.initialPhaseBudgets ?? {})
        .filter(([key]) => key.startsWith(`${runId}:`))
        .map(([key, pb]) => [
          key.slice(runId.length + 1),
          { budget: pb.budget, startSpent: pb.startSpent, warned: pb.warned ?? false },
        ]),
    ),
    callSeq: 0,
    firstMiss: Number.POSITIVE_INFINITY,
    firstEdit: Number.POSITIVE_INFINITY,
    gaps: [],
    inFlight: new Set<Promise<unknown>>(),
  };

  // This frame created `shared` fresh (rather than inheriting a parent
  // workflow()'s) — i.e. it's the true top-level run, the only frame allowed
  // to declare the run's fate sealed (see SharedRuntime.runFatalController) or
  // drain/dispose the SharedStore. A nested workflow() call always passes both
  // sharedRuntime and sharedStore together (see workflowFn below), so this is
  // equivalent to `!options.sharedStore` — used at both choke points below.
  const isTopLevelRun = !options.sharedRuntime;

  // An out-of-schema caller (plain JS, or a typo like "replay_completed")
  // must not silently get prefix semantics — warn once, then fall back.
  const requestedResumeMode = options.resumeMode as string | undefined;
  const resolvedResumeMode: WorkflowResumeMode =
    requestedResumeMode === "replay-completed" || requestedResumeMode === "prefix" ? requestedResumeMode : "prefix";
  if (isTopLevelRun && requestedResumeMode !== undefined && requestedResumeMode !== resolvedResumeMode) {
    // Warn at the run-tree root only: nested frames spread the same raw option
    // and re-resolve it, and each would otherwise repeat the identical line.
    options.onLog?.(`ignoring invalid resumeMode (${JSON.stringify(requestedResumeMode)}); using "prefix"`);
  }

  // The nested-frame quiescence machinery (frame-scoped in-flight registration
  // + the drain in the finally below) exists only for an actual REPLAY: a
  // fresh run has no journal, notes no misses, and draining would merely
  // serialize nested frames — an observable live-execution change that a
  // start-time policy declaration must not cause (#231 R8 F3). Nested frames
  // inherit the journal only while replay is intact (see workflowFn), which is
  // exactly when their late misses need the drain. The same holds per frame:
  // with zero journaled entries of its own (a run paused before this frame
  // journaled anything), every call notes its gap at dispatch, so the frame's
  // FIRST dispatch already advances the parent's post-child boundary and
  // draining could only ever serialize the fan-out (#231 R9 F1).
  const replayQuiescenceEnabled = (() => {
    if (resolvedResumeMode !== "replay-completed" || options.resumeJournal === undefined) return false;
    const framePrefix = `${runId}:`;
    for (const key of options.resumeJournal.keys()) if (key.startsWith(framePrefix)) return true;
    return false;
  })();

  // Per-run journal reachability, consumed by workflowFn to gate the
  // zero-entry sweep: the sweep's one-macrotask hold only buys anything when
  // a deferred miss in the child could still change a replay decision
  // DOWNSTREAM — a later journaled call of this frame, or another nested
  // frame's entries (whose journal inheritance depends on this frame's
  // boundary at ITS dispatch). Scanned once here rather than per workflow()
  // call; only the top frame ever runs workflowFn (nesting is one level).
  const journalReach = isTopLevelRun
    ? (() => {
        if (options.resumeJournal === undefined) return undefined;
        let maxOwnIndex = -1;
        const nestedFrames = new Set<string>();
        for (const key of options.resumeJournal.keys()) {
          const sep = key.lastIndexOf(":");
          if (sep < 0) continue;
          const indexText = key.slice(sep + 1);
          // Canonical decimal only: Number("") === 0, Number(" 1 ") === 1,
          // and Number("0x10") === 16 would all slip past Number.isInteger
          // and let a malformed key engage the sweep's hold (#231 R18).
          if (!/^\d+$/.test(indexText)) continue;
          const index = Number(indexText);
          const frame = key.slice(0, sep);
          if (frame === runId) {
            if (index > maxOwnIndex) maxOwnIndex = index;
          } else if (frame.startsWith(`${runId}-nested`)) {
            nestedFrames.add(frame);
          }
        }
        return { maxOwnIndex, nestedFrames };
      })()
    : undefined;

  // Replay eligibility + miss bookkeeping, shared by the agent() and
  // checkpoint() replay sites below so both modes stay consistent across the
  // two. "prefix" (default): replay while index < firstMiss — the first miss
  // of ANY kind ends replay. "replay-completed": replay while index <
  // firstEdit (a changed/unusable EXISTING entry ends replay everywhere) AND
  // the call is not in a gap's shadow. A gap shadows every later call EXCEPT
  // same-generation siblings: calls dispatched inside the SAME fan-out's
  // synchronous dispatch window (see parallel()/pipeline()) ran concurrently
  // with the gap call in the original run — their prompts were fixed at
  // dispatch, before the gap call could have produced anything — so replaying
  // them cannot serve a result derived from the gap call's (re-run) output.
  // Everything else carries no such proof: top-level calls, calls dispatched
  // after an await inside a thunk, and calls that sampled an ancestor
  // frame's window (a nested frame's call outside its own fan-out — the
  // child's own parallel()/pipeline() opens a fresh window tagged with the
  // child's runId, so the child's own same-window siblings DO replay across
  // its internal gap). Only dispatch inside the gap's own window proves a
  // prompt was fixed before the gap call could have produced anything; for
  // every other call the runtime cannot rule out dependence (a prompt built
  // after an await may incorporate the gap's output, a cross-frame result
  // may incorporate store state the gap's re-run changes) — and the gap
  // position also hides prompt EDITS (there is no journaled hash to compare
  // against) — so they must re-run live. Those calls all carry generation
  // `undefined`, and a batch-less gap therefore shadows everything after it.
  const isGapShadowed = (index: number, gen: object | undefined) =>
    state.gaps.some((gap) => gap.index < index && (gap.gen === undefined || gap.gen !== gen));
  const journalReplayAllowed = (index: number, gen: object | undefined) =>
    resolvedResumeMode === "replay-completed"
      ? index < state.firstEdit && !isGapShadowed(index, gen)
      : index < state.firstMiss;
  const noteJournalMiss = (missedIndex: number, entry: JournalEntry | null | undefined, gen: object | undefined) => {
    state.firstMiss = Math.min(state.firstMiss, missedIndex);
    // An entry that EXISTS but is unusable (changed hash, empty cached result)
    // is an edit: its whole suffix runs live in every mode. A gap (no entry —
    // the call never completed) ends the unchanged prefix and shadows its
    // sequential downstream; same-generation siblings may still replay across
    // it.
    if (entry != null) state.firstEdit = Math.min(state.firstEdit, missedIndex);
    else if (resolvedResumeMode === "replay-completed") state.gaps.push({ index: missedIndex, gen });
    // Per-FRAME hook (not a run-tree counter — a sibling frame's miss must not
    // advance this frame's parent's boundary, #231 R5): lets an awaiting
    // parent learn THIS child re-ran calls live across an internal gap/edit.
    // Replay-completed only: prefix reads neither state.gaps nor the hook, so
    // both stay unallocated/unfired there (base allocated nothing).
    if (resolvedResumeMode === "replay-completed") {
      try {
        options.onJournalMiss?.();
      } catch {
        // Instrumentation must never abort the call the miss belongs to — the
        // bookkeeping above is already committed by design.
      }
    }
  };

  const agentRunner = options.agent ?? new WorkflowAgent(options);
  const concurrency = normalizeConcurrency(
    options.concurrency ?? Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 8) - 2),
  );
  // Global caps + budget are shared with any nested workflow() so they hold across nesting.
  // options.initialTokenUsage (resume() only) seeds spent/tokenUsage so the
  // tokenBudget ceiling holds cumulatively across a pause/resume cycle instead
  // of resetting to zero (see WorkflowRunOptions.initialTokenUsage). Deliberately
  // NOT applied when options.sharedRuntime is supplied — that branch inherits a
  // parent workflow()'s already-live counters, which must not be re-seeded.
  //
  // agentCount is NOT seeded here, unlike spent/tokenUsage — and doesn't need
  // to be: resume() always replays the whole script from callIndex 0, and
  // agent()'s `shared.agentCount++` fires unconditionally for every call
  // (cache-hit replay or live) before the replay-vs-live branch runs. That
  // replay alone reconstructs the correct cumulative count in this fresh
  // SharedRuntime by the time any new live agent executes, so maxAgents stays
  // a genuine cumulative cap across resume with no extra seeding. Token spend
  // needs seeding precisely because its cache-hit branch deliberately does NOT
  // recommit usage (to avoid double-counting already-spent tokens) —
  // there is no replay-based reconstruction for it the way there is for count.
  const shared: SharedRuntime = options.sharedRuntime ?? {
    limiter: createLimiter(concurrency),
    agentCount: 0,
    spent: options.initialTokenUsage?.total ?? 0,
    tokenUsage: options.initialTokenUsage
      ? { ...options.initialTokenUsage }
      : { input: 0, output: 0, total: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
    depth: 0,
    nestedCallSeq: 0,
    activeCheckpointId: options.resumeCheckpoint?.checkpointId ?? null,
    activeCheckpointResponse: options.resumeCheckpoint ?? null,
    seenCheckpointIds: new Set<string>(),
    runFatalController: new AbortController(),
    inFlight: new Set<Promise<unknown>>(),
    activeThreads: new Set<string>(),
    resumeBarrierReached: false,
    reuseCompletedOnRetry: options.reuseCompletedOnRetry === true,
  };
  if (!shared.pendingUsageFinalizers) {
    shared.pendingUsageFinalizers = new Set<() => void>();
  }
  const pendingUsageFinalizers = shared.pendingUsageFinalizers;
  shared.agentCallbacksClosed ??= false;
  const limiter = shared.limiter;

  // One store instance per run; nested workflow() calls inherit the parent's store
  // so all agents across nesting levels share the same key-value space.
  const store: SharedStore = options.sharedStore ?? new SharedStore();

  const log = (message: string) => {
    const text = String(message);
    state.logs.push(text);
    logger.log(text);
  };

  const emitPhaseBudgets = () => {
    options.onPhaseBudgets?.(
      Object.fromEntries([...state.phaseBudgets].map(([title, pb]) => [`${runId}:${title}`, pb])),
    );
  };

  const phase = (title: string, phaseOptions?: { budget?: number }) => {
    state.currentPhase = title;
    if (!state.phases.includes(title)) state.phases.push(title);
    // Carve a soft sub-budget from the run total for work done under this phase.
    // First declaration wins for the run's whole lifetime (including across
    // resume, via the persisted initialPhaseBudgets seed): re-declaring a phase
    // keeps its original baseline so the ceiling is cumulative, not per-resume
    // (audit2 #4 — re-basing on resume silently re-granted the full allowance).
    if (typeof phaseOptions?.budget === "number" && phaseOptions.budget > 0 && !state.phaseBudgets.has(title)) {
      state.phaseBudgets.set(title, { budget: phaseOptions.budget, startSpent: shared.spent, warned: false });
      emitPhaseBudgets();
    }
    options.onPhase?.(title);
    options.onRuntimeEvent?.({
      type: "phase",
      title,
      budget: state.phaseBudgets.get(title)?.budget ?? null,
    });
  };

  const budget = Object.freeze({
    total: options.tokenBudget ?? null,
    spent: () => shared.spent,
    remaining: () => (options.tokenBudget == null ? Infinity : Math.max(0, options.tokenBudget - shared.spent)),
  });

  const agentLimitError = (requiredSlots = 1, helper?: string) => {
    const remainingSlots = Math.max(0, maxAgents - shared.agentCount);
    const preflight =
      helper === undefined
        ? ""
        : ` ${helper} requires ${requiredSlots} logical agent slot${requiredSlots === 1 ? "" : "s"}, but only ${remainingSlots} remain.`;
    return new WorkflowError(
      `Agent limit exceeded (${shared.agentCount}/${maxAgents}).${preflight} Re-call workflow with resumeFromRunId="${runId}", the same script, and maxAgents: N (N>${maxAgents}) — journaled prefix replays free. /workflows resume alone cannot raise the cap.`,
      WorkflowErrorCode.AGENT_LIMIT_EXCEEDED,
      { recoverable: false },
    );
  };

  /**
   * Check capacity for one or more logical agent() calls before a helper begins
   * its known fan-out. This intentionally does not mutate agentCount: the
   * helper's immediate synchronous agent() calls retain their existing stable
   * call order, journaling, and per-fan-out cancellation behavior. JavaScript
   * executes that expansion without yielding, so after this check passes each
   * logical slot is reserved by agent() before another workflow expression can
   * observe the shared counter.
   */
  const ensureAgentCapacity = (requiredSlots = 1, helper?: string) => {
    if (requiredSlots > maxAgents - shared.agentCount) {
      throw agentLimitError(requiredSlots, helper);
    }
  };

  /** Normalize every helper fan-out option once so preflight and execution cannot diverge. */
  const normalizeQualityFanout = (value: unknown, fallback: number, optionName: string) => {
    const count = value === undefined ? fallback : value;
    if (typeof count !== "number" || !Number.isFinite(count) || !Number.isInteger(count) || count < 1) {
      throw new TypeError(`${optionName} must be a finite integer greater than or equal to 1`);
    }
    return count;
  };

  /**
   * Normalize panel candidates once for both capacity and execution. Sparse holes
   * are absent candidates (and therefore consume no slots); populated entries
   * retain their original input index for the documented stable tie-break.
   */
  const normalizeJudgeCandidates = (attempts: unknown) => {
    if (!Array.isArray(attempts)) return [] as Array<{ attempt: unknown; index: number }>;
    const candidates: Array<{ attempt: unknown; index: number }> = [];
    for (let index = 0; index < attempts.length; index++) {
      if (Object.hasOwn(attempts, index)) candidates.push({ attempt: attempts[index], index });
    }
    return candidates;
  };

  // True on an intentional external abort (pause/stop/Esc, via options.signal)
  // OR once this run's fate has been sealed (shared.runFatalController — see
  // its doc comment). Every abort check in this file goes through this so the
  // two sources compose identically everywhere instead of only some call
  // sites remembering to check the second one.
  const isAborted = () => Boolean(options.signal?.aborted || shared.runFatalController.signal.aborted);

  const throwIfAborted = () => {
    if (!options.signal?.aborted && shared.checkpointSuspension) throw shared.checkpointSuspension;
    if (!options.signal?.aborted && shared.agentFailureSuspension) throw shared.agentFailureSuspension;
    if (isAborted()) {
      throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
    }
  };

  const agent = (prompt: string, agentOptions: AgentOptions = {}): Promise<unknown> => {
    if (
      agentOptions.timeoutMs !== undefined &&
      agentOptions.timeoutMs !== null &&
      (typeof agentOptions.timeoutMs !== "number" ||
        !Number.isFinite(agentOptions.timeoutMs) ||
        agentOptions.timeoutMs < 1 ||
        agentOptions.timeoutMs > 2_147_483_647)
    ) {
      // timeoutMs <= 0 / NaN / Infinity / overflow would spawn-then-instantly-
      // abort a real session on every retry attempt (#8) — fail fast instead of
      // burning sessions. Throw SYNCHRONOUSLY: a fire-and-forget `void
      // agent(...)` call must not surface this as an unhandled rejection.
      throw new WorkflowError(
        "agent() timeoutMs must be a finite number of milliseconds in [1, 2^31-1]",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    const rawThread = agentOptions.thread;
    const thread = rawThread === undefined ? undefined : typeof rawThread === "string" ? rawThread.trim() : "";
    let call: Promise<unknown>;
    if (rawThread !== undefined && !thread) {
      call = Promise.reject(
        new WorkflowError("agent() thread must be a non-empty string", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
          recoverable: false,
        }),
      );
    } else if (thread && shared.activeThreads.has(thread)) {
      call = Promise.reject(
        new WorkflowError(
          `agent thread "${thread}" is already running; same-thread calls must be sequential`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        ),
      );
    } else {
      if (thread) shared.activeThreads.add(thread);
      call = agentImpl(prompt, thread === rawThread ? agentOptions : { ...agentOptions, thread });
      if (thread) call = call.finally(() => shared.activeThreads.delete(thread));
    }
    // Track every call (awaited or not) so the top-level run can drain
    // outstanding calls before completing (see SharedRuntime.inFlight and the
    // drain in the finally below) — this is what stops a forgotten `await`
    // from letting an agent mutate state after the run is torn down. The
    // frame-scoped set additionally lets a NESTED frame reach quiescence
    // before resolving (actual replays only — see replayQuiescenceEnabled and
    // the finally below).
    shared.inFlight.add(call);
    if (replayQuiescenceEnabled) state.inFlight.add(call);
    // Attaching a handler here (independent of whatever the script itself does
    // with the returned promise) also means an un-awaited call's eventual
    // rejection never becomes a process-crashing unhandled rejection.
    call
      .catch(() => {})
      .finally(() => {
        shared.inFlight.delete(call);
        state.inFlight.delete(call);
      });
    return call;
  };

  const agentImpl = async (prompt: string, agentOptions: AgentOptions = {}) => {
    throwIfAborted();
    validateThinkingLevel(agentOptions.thinking);

    // Resolve the definition and validate cwd before reserving a logical agent
    // slot. Invalid local configuration must not perturb the run's capacity or
    // scheduling state.
    const agentDef = resolveAgentType(agentOptions.agentType, agentRegistry);
    const resolvedIsolation =
      agentOptions.isolation === false ? undefined : (agentOptions.isolation ?? agentDef?.isolation);
    const requestedCwd = resolveAgentCwd(agentOptions.cwd);
    if (requestedCwd && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        "agent cwd cannot be combined with worktree isolation",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }

    // Capture the enclosing parallel()/pipeline() fan-out's cancellation batch
    // (if any) synchronously, while the ALS context of the caller is still
    // active — i.e. before suspending on the limiter below. The limiter body
    // closes over this so a still-queued agent can bail once its OWN fan-out
    // breaches the cap, without affecting sibling or outer fan-outs.
    const batch = fanoutScope.getStore();
    // Replay generation for resume gap-shadowing: the batch ONLY while its
    // synchronous dispatch window is still open AND it belongs to THIS frame
    // (see parallel()/pipeline()). The ALS store is inherited transitively
    // into nested workflow() frames and across awaits inside a thunk — a
    // nested frame's synchronous prefix executes before the ancestor's window
    // closes — but the frame tag is not inherited as a generation: foreign
    // and post-window calls get `undefined` here and are treated as
    // sequential downstream.
    const replayGen = batch?.dispatchOpen === true && batch.frame === runId ? batch : undefined;

    // Check agent limit. A fan-out that overshoots the cap has already reserved
    // and queued up to `maxAgents` agents; the breaching call throws here, and
    // parallel()/pipeline() mark their own batch cancelled so the already-queued
    // agents short-circuit before their real API call (see the limiter body).
    ensureAgentCapacity();

    const assignedPhase = agentOptions.phase ?? state.currentPhase;

    const requestedLabel = agentOptions.label?.trim();

    if (agentOptions.thread && resolvedIsolation === "worktree") {
      throw new WorkflowError(
        `agent thread "${agentOptions.thread}" cannot use worktree isolation`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    if (agentOptions.agentType && !agentDef) {
      log(`unknown agentType "${agentOptions.agentType}"; using default tools/model`);
    }

    // Model precedence: explicit agentOptions.model > agentType.model > tier > phase model.
    // The "explicit-level" model is opts.model, else the definition's model — either
    // beats tier/phase. When only a tier is set, pass undefined here so the tier (not
    // the phase model) decides inside WorkflowAgent.run().
    const explicitModel = agentOptions.model ?? agentDef?.model;
    const modelSpec =
      explicitModel ?? (agentOptions.tier ? undefined : resolveModelForPhase(assignedPhase, routingConfig));
    // For display in /workflows: a PRE-RESOLUTION guess — this agent's explicit/phase
    // spec, else the session's main model. It is only a guess: a `tier` deliberately
    // leaves modelSpec undefined so the agent layer picks, and an untagged agent is
    // implicitly routed through the "medium" tier when model-tiers.json exists, or
    // inherits the main model when the inheritMainModel setting is on. The real
    // resolved id replaces it via onModelResolved below, which also pushes the
    // correction out on onAgentModel so a RUNNING agent's row stops showing the
    // guess. When the implicit route degrades to the settings default, no spec
    // resolves, so nothing in this resolution path fires a correction (the
    // degrade itself is still logged via onModelFallback).
    let displayModel = modelSpec ?? options.mainModel;

    // Deterministic resume key: assigned at lexical call time, before the limiter,
    // so parallel()/pipeline() fan-out is reproducible for a fixed script.
    const callIndex = state.callSeq++;
    const callHash = hashAgentCall(
      prompt,
      modelSpec,
      assignedPhase,
      agentOptions,
      agentDefinitionKey(agentDef),
      requestedCwd,
      resolvedIsolation,
    );
    // Store delta key: callIndex alone is NOT run-unique. A nested workflow()
    // call (see workflowFn below) shares this run's SharedStore instance but
    // restarts its own callSeq at 0, so a parent agent and a concurrently
    // running nested-run agent — or two SEQUENTIAL sibling nested runs, whose
    // depth alone would otherwise repeat — can both get callIndex 0 and
    // collide in SharedStore.agentDeltas — whichever commits last
    // steals/overwrites the other's journaled delta (and, via this same
    // deltaKey doubling as the onAgentStart/onAgentEnd/onAgentHistory event
    // id, misattributes one agent's events to the other — see item 2's
    // identity model). Composing the run's own runId (unique per top-level
    // run AND per nested run, see `${runId}-nested${++shared.nestedCallSeq}`
    // below) with callIndex makes the key unique across the whole store.
    const deltaKey = `${runId}:${callIndex}`;
    // Record the same synchronous dispatch window used for replay decisions.
    // The preview never drives cache eligibility.
    if (replayGen) replayGen.firstAgent ??= deltaKey;
    const dispatchGroup = replayGen?.firstAgent;

    // Reserve the agent slot synchronously (no await between this and the
    // capacity check) so a parallel() fan-out can't all observe the same
    // agentCount and overshoot maxAgents. The increment precedes the budget
    // gates deliberately: callIndex/agentCount must stay lexical for
    // replay-key stability, and a budget-blocked call consumes its slot
    // uniformly (resume replays count identically). (Token budget stays a
    // soft gate: spent accrues after each agent, matching Claude Code;
    // in-flight agents may push slightly past total, then further agent()
    // calls throw.)
    shared.agentCount++;
    const label = requestedLabel || defaultAgentLabel(assignedPhase, shared.agentCount);
    // Resume replay: a cached result replays only while journalReplayAllowed
    // holds for this call. "prefix" mode (default): replay ends at the first
    // miss of ANY kind — once a call misses, it AND everything after run live
    // (matching Claude Code's contract), so an edited upstream call never
    // leaves stale downstream results served from the journal.
    // "replay-completed" mode: replay ends at the first EDIT everywhere, and
    // a never-completed gap ends it only for the gap's sequential downstream
    // — completed siblings dispatched in the gap's own fan-out dispatch
    // window still replay.
    // Namespaced the same way as SharedStore's deltaKey (deltaKey IS this
    // exact `${runId}:${callIndex}` string) so a nested workflow()'s
    // callIndex-0 can never accidentally replay the parent's callIndex-0
    // entry, or vice versa (see JournalEntry.runId).
    if (agentOptions.thread) shared.resumeBarrierReached = true;
    // Capture before limiter admission: a later parallel thread may set the barrier.
    const replayBarrier = shared.resumeBarrierReached;
    const cached = agentOptions.thread ? undefined : options.resumeJournal?.get(deltaKey);
    const retryFailure = options.retryFailedAgents?.find((failure) => failure.callId === deltaKey);
    const retryingFailure = retryFailure !== undefined && retryFailure.hash === callHash;
    if (retryFailure && !retryingFailure) shared.reuseCompletedOnRetry = false;
    const reuseCompleted = shared.reuseCompletedOnRetry;
    const hashMatches = cached != null && cached.hash === callHash;
    const cachedEmptyOutput = hashMatches && isEmptyTextAgentResult(cached.result, agentOptions.schema);
    if (
      !retryingFailure &&
      (!shared.resumeBarrierReached || reuseCompleted) &&
      hashMatches &&
      !cachedEmptyOutput &&
      (reuseCompleted || journalReplayAllowed(callIndex, replayGen))
    ) {
      // Replay preserves the journaled model and historical session identity.
      const replayModel = cached.model ?? displayModel;
      options.onAgentStart?.({
        id: deltaKey,
        label,
        phase: assignedPhase,
        prompt,
        model: replayModel,
        replayed: true,
        replayedAgentId: cached.agentId,
        dispatchGroup,
        callHash,
        replayBarrier,
      });
      options.onAgentEnd?.({
        id: deltaKey,
        label,
        phase: assignedPhase,
        result: cached.result,
        tokens: 0,
        model: replayModel,
      });
      // Apply this agent's write delta so live agents later in the run see a
      // consistent store. Additive apply preserves parallel-agent writes that
      // came from higher-callIndex agents finishing before this one.
      if (cached.storeDelta) store.applyDelta(cached.storeDelta);
      return cached.result;
    }
    // A genuine miss (no journal entry, or the hash changed, or an unusable
    // cached result) marks where replay ends for this call's successors — see
    // noteJournalMiss for the gap-vs-edit distinction.
    if (!hashMatches || cachedEmptyOutput) {
      noteJournalMiss(callIndex, cached, replayGen);
    }

    // Budget gates, deliberately AFTER the replay lookup: a journaled cache hit
    // is free (replay commits no usage), so an exhausted budget must not strand
    // a resumable run at a replayable call (audit2 #1 — with the gate before
    // the lookup, a budgeted run paused past its cap was permanently
    // unresumable, since resume() cannot raise the budget). Both gates still
    // fire before every LIVE (paid) call.
    if (budget.total !== null && budget.remaining() <= 0) {
      throw new WorkflowError("workflow token budget exhausted", WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED, {
        recoverable: false,
      });
    }
    // Per-phase soft sub-budget gate: a noisy phase can exhaust its own ceiling
    // without touching the run's overall budget. Soft (spent accrues post-agent),
    // warns once at ~80%, throws at 100%. Scripts can try/catch around a phase's
    // work so later phases still proceed.
    if (assignedPhase) {
      const pb = state.phaseBudgets.get(assignedPhase);
      if (pb) {
        const phaseSpent = shared.spent - pb.startSpent;
        if (phaseSpent >= pb.budget) {
          throw new WorkflowError(
            `phase "${assignedPhase}" token sub-budget exhausted (${pb.budget})`,
            WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED,
            { recoverable: false },
          );
        }
        if (!pb.warned && phaseSpent >= pb.budget * 0.8) {
          pb.warned = true;
          emitPhaseBudgets();
          log(`phase "${assignedPhase}" at ${Math.round((phaseSpent / pb.budget) * 100)}% of its token sub-budget`);
        }
      }
    }

    return limiter(async () => {
      // A queued call can obtain its slot after the top-level abort drain has
      // already abandoned it. Do not create a worktree or announce a new agent
      // for an execution whose callbacks have been closed.
      if (shared.agentCallbacksClosed) {
        throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
      }
      const timeout = agentOptions.timeoutMs !== undefined ? agentOptions.timeoutMs : agentTimeoutMs;
      const retryAttempts = normalizeAgentRetries(agentOptions.retries ?? options.agentRetries ?? 0);
      const maxAttempts = retryAttempts + 1;
      // The retry context changes the delivered prompt but deliberately NOT callHash:
      // replay identity remains the original logical call, and the summary is local data.
      const effectivePrompt = retryingFailure ? buildRetryPrompt(prompt, retryFailure) : prompt;
      let lastHistory: AgentHistoryEntry[] = [];

      // Requested isolation is mandatory for this call; retained trees belong
      // to their original execution, not a later retry/resume.
      // Precedence: isolation: false opts out; else call-site isolation > agentDef isolation.
      let worktree: Worktree | undefined;
      if (resolvedIsolation === "worktree") {
        worktree = await createWorktree(baseCwd, `${runId}-${callIndex}-${label}`);
        if (!worktree.isolated) {
          throw new WorkflowError(
            `worktree isolation failed for "${label}": ${worktree.reason}`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
      }
      const runCwd = requestedCwd ?? (worktree?.isolated ? worktree.cwd : undefined);

      // The tracker keeps provisional estimates separate from committed usage,
      // accumulates retries, and rejects callbacks from attempts that already settled.
      const usageTracker = createAgentCallUsageTracker((update) => {
        if (shared.agentCallbacksClosed) return;
        if (update.committedUsage) {
          shared.tokenUsage = sumAgentUsage(shared.tokenUsage, update.committedUsage);
          shared.spent += update.committedUsage.total;
        }
        options.onAgentUsage?.({ id: deltaKey, label, phase: assignedPhase, ...update });
      });

      try {
        // Worktree creation above is asynchronous; abandonment may have
        // occurred while it was pending, before this first observer event.
        if (shared.agentCallbacksClosed) {
          throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
        }
        options.onAgentStart?.({
          id: deltaKey,
          label,
          phase: assignedPhase,
          prompt,
          model: displayModel,
          dispatchGroup,
          callHash,
          replayBarrier,
        });
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const attemptUsage = usageTracker.startAttempt();
          lastHistory = [];
          const finalizeAttemptUsage = () => attemptUsage.commitTerminalUsage();
          pendingUsageFinalizers.add(finalizeAttemptUsage);
          const externalSignal = options.signal;
          let onExternalAbort: (() => void) | undefined;
          let onRunFatal: (() => void) | undefined;
          let runPromise: Promise<unknown> | undefined;
          try {
            throwIfAborted();
            // This agent's own fan-out already breached maxAgents while this
            // call sat queued behind the limiter; bail before spending on the
            // real API call instead of draining the whole reserved queue.
            if (batch?.cancelled) throw agentLimitError();

            // Per-attempt abort: on timeout we abort THIS agent so its session is
            // disposed and its heavy state (messages, etc.) released, instead of
            // leaving it streaming in the background — retries would otherwise
            // stack live sessions on top of each other (#109). Linked to BOTH the
            // run's external signal (outer abort — pause/stop/Esc) AND
            // shared.runFatalController (this run's fate has been sealed by a
            // sibling's non-recoverable error escaping the top-level script — see
            // SharedRuntime.runFatalController) so an in-flight sibling actually
            // winds down instead of running to completion on a doomed run. Both
            // links are torn down per attempt in finally so listeners don't accrue.
            const agentController = new AbortController();
            if (isAborted()) {
              agentController.abort();
            } else {
              if (externalSignal) {
                onExternalAbort = () => agentController.abort();
                externalSignal.addEventListener("abort", onExternalAbort, { once: true });
              }
              onRunFatal = () => agentController.abort();
              shared.runFatalController.signal.addEventListener("abort", onRunFatal, { once: true });
            }
            runPromise = agentRunner.run(effectivePrompt, {
              label,
              // Identifiable name for persisted sessions (persistAgentSessions).
              sessionName: agentOptions.thread
                ? `workflow:${runId} thread:${agentOptions.thread}`
                : `workflow:${runId} ${label}`,
              schema: agentOptions.schema,
              signal: agentController.signal,
              instructions: buildAgentInstructions(assignedPhase, agentOptions, agentDef, resolvedIsolation),
              model: modelSpec,
              thinking: agentOptions.thinking ?? agentDef?.thinking,
              tier: agentOptions.tier,
              modelSource: agentOptions.model
                ? "explicit"
                : agentDef?.model
                  ? "explicit"
                  : agentOptions.tier
                    ? "tier"
                    : modelSpec
                      ? "phase"
                      : undefined,
              modelRegistry: options.modelRegistry,
              toolNames: agentDef?.tools,
              disallowedToolNames: agentDef?.disallowedTools,
              // Per-agent store tools track this agent's writes by the
              // run-unique agentId so the delta can be journaled and replayed
              // correctly on resume, even when a nested workflow() run shares
              // this store concurrently with the parent run.
              systemTools: createAgentStoreTools(store, deltaKey),
              cwd: runCwd,
              onModelResolved: (id: string) => {
                if (shared.agentCallbacksClosed) return;
                displayModel = id;
                // Correct what /workflows shows for an agent that is STILL RUNNING.
                // onAgentEnd keeps carrying the same value so late subscribers and
                // the persisted snapshot stay consistent with this push.
                options.onAgentModel?.({ id: deltaKey, label, phase: assignedPhase, model: id });
              },
              onModelFallback: ({
                tier,
                requestedSpec,
                source,
              }: {
                tier: string;
                requestedSpec: string;
                source: "medium-tier" | "inherit-main";
              }) => {
                if (shared.agentCallbacksClosed) return;
                // An untagged agent's implicit route degrading to the session
                // default must stay visible in the run's own log/event stream,
                // not just a console.warn (#131) — an explicit model/tier pin
                // instead throws MODEL_NOT_FOUND and never reaches this
                // callback. Name the route honestly: with inheritMainModel on
                // the unavailable spec is the inherited main model, not a tier.
                log(
                  source === "inherit-main"
                    ? `inherited main model "${requestedSpec}" unavailable — using the session default`
                    : `default "${tier}" tier model "${requestedSpec}" unavailable — using the session default`,
                );
              },
              onUsageProgress: attemptUsage.reportProgress,
              onUsage: attemptUsage.reportTerminal,
              onSessionCreated: ({ sessionId, sessionFile }: { sessionId: string; sessionFile?: string }) => {
                if (shared.agentCallbacksClosed) return;
                options.onAgentSession?.({ callId: deltaKey, sessionId, sessionFile });
              },
              onHistory: (history: AgentHistoryEntry[]) => {
                lastHistory = history;
                if (shared.agentCallbacksClosed) return;
                options.onAgentHistory?.({ id: deltaKey, label, phase: assignedPhase, history });
              },
              thread: agentOptions.thread,
            });
            // Attach a rejection handler immediately: a timed-out run can reject
            // before the timeout catch awaits its teardown for usage reconciliation.
            void runPromise.catch(() => undefined);
            const result = await withTimeout(runPromise, timeout, label, () => agentController.abort());

            // Abort-only check, deliberately NOT throwIfAborted(): the result is
            // paid for at this point, so a pending durable checkpoint suspension
            // must not discard it un-journaled (audit2 #2 — the suspension
            // re-checks at the next script-level gate and at the top level).
            if (isAborted()) {
              throw new WorkflowError("workflow aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
            }
            if (isEmptyTextAgentResult(result, agentOptions.schema)) {
              throw new WorkflowError("Subagent produced no assistant output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, {
                recoverable: true,
                agentLabel: label,
              });
            }

            const usageCommit = attemptUsage.commitWithFallback(() => estimateTokens(result) + estimateTokens(prompt));
            if (!agentOptions.thread) {
              options.onAgentJournal?.({
                index: callIndex,
                runId,
                hash: callHash,
                result,
                // displayModel is post-resolution here; recording it keeps a
                // resumed run's replayed rows from regressing to mainModel.
                // Deliberately NOT part of callHash (see hashAgentCall): the
                // cache key stays spec-level, so no cached agent is invalidated.
                model: displayModel,
                storeDelta: store.commitDelta(deltaKey),
              });
            } else {
              store.commitDelta(deltaKey);
            }
            options.onAgentEnd?.({
              id: deltaKey,
              label,
              phase: assignedPhase,
              result,
              tokens: usageCommit.tokens,
              tokenUsage: usageCommit.tokenUsage,
              worktree: worktree?.isolated ? worktree.cwd : undefined,
              model: displayModel,
            });
            return result;
          } catch (error) {
            // A named thread cannot start its next turn while an aborted wrapper
            // is still unwinding against the shared SessionManager. Wait for the
            // wrapper to restore its prior leaf before retrying or returning.
            if (agentOptions.thread && runPromise) await runPromise.catch(() => {});
            if (isAborted()) {
              attemptUsage.commitTerminalUsage();
              throw error;
            }

            const workflowError = wrapError(error, { agentLabel: label });
            if (workflowError.code === WorkflowErrorCode.AGENT_TIMEOUT && runPromise) {
              await runPromise.catch(() => undefined);
            }
            logger.error(`agent ${label} attempt ${attempt}/${maxAttempts} failed: ${workflowError.message}`);
            const usageCommit = attemptUsage.commitWithFallback(() => estimateTokens(prompt));
            // This attempt's store writes must not survive it — a failed
            // attempt shares this call's deltaKey with every other attempt
            // (retried or not), so without rolling back here its writes would
            // stay live in the store (visible to concurrently-running sibling
            // agents) and merge into whatever a later, successful attempt
            // commits — corrupting both the live run's state and the delta
            // that resume replay reconstructs from. Unconditional: this
            // covers the about-to-retry case AND the exhausted/non-recoverable
            // case, since neither leaves behind a call that "produced" a
            // result this attempt's writes should be attributed to.
            store.discardDelta(deltaKey);

            // A cancelled child can yield null to its caller, but must not be restarted.
            const cancelled = workflowError.code === WorkflowErrorCode.AGENT_ABORTED;
            if (workflowError.recoverable && !cancelled && attempt < maxAttempts) {
              log(
                `agent "${label}" attempt ${attempt}/${maxAttempts} failed: ${workflowError.code} ${workflowError.message}; retrying`,
              );
              // This attempt's spend already accrued into shared.spent/tokenUsage
              // above — but it will never reach onAgentEnd (only
              // the final attempt does), so report it on the dedicated channel
              // instead (see WorkflowRunOptions.onRetrySpend).
              options.onRetrySpend?.(usageCommit.tokens);
              // Small capped backoff between attempts (audit2 #7) — an
              // immediate retry storms the provider when a parallel() batch
              // fails together. The abort check after the wait keeps pause/stop
              // responsive (bounded by the 2s cap).
              const defaultBackoffMs = Math.min(250 * 2 ** (attempt - 1), 2_000);
              let backoffMs = defaultBackoffMs;
              if (options.agentRetryBackoffMs) {
                try {
                  const injected = options.agentRetryBackoffMs(attempt);
                  // 0 disables (documented); negative/NaN/Infinity fall back to
                  // the default — a non-finite value clamped to 2^31-1 would
                  // otherwise park the retry for ~24.8 days.
                  backoffMs =
                    injected === 0
                      ? 0
                      : typeof injected === "number" && Number.isFinite(injected) && injected > 0
                        ? Math.min(injected, 2_000) // capped: setTimeout overflows >2^31-1, and a
                        : // multi-day park would ignore aborts for its whole duration
                          defaultBackoffMs;
                } catch {
                  backoffMs = defaultBackoffMs; // a throwing callback must not abandon the retry
                }
              }
              if (backoffMs > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs));
              throwIfAborted();
              continue;
            }

            options.onAgentEnd?.({
              id: deltaKey,
              label,
              phase: assignedPhase,
              result: null,
              tokens: usageCommit.tokens,
              tokenUsage: usageCommit.tokenUsage,
              worktree: worktree?.isolated ? worktree.cwd : undefined,
              model: displayModel,
              error: workflowError.message,
              errorCode: workflowError.code,
              recoverable: workflowError.recoverable,
            });

            const autoPause = options.autoResumeAgentFailures === true;
            if (workflowError.recoverable) {
              if (cancelled) {
                log(`agent "${label}" cancelled: ${workflowError.code} ${workflowError.message}`);
                return null;
              }
              const failure = makeAgentFailure({
                frameRunId: runId,
                index: callIndex,
                hash: callHash,
                kind: agentFailureKind(workflowError),
                outcome: autoPause ? "paused" : "partial",
                error: workflowError,
                history: lastHistory,
              });
              options.onAgentFailure?.(failure);
              log(
                `agent "${label}" exhausted ${maxAttempts} attempt${maxAttempts === 1 ? "" : "s"}: ${workflowError.code} ${workflowError.message}`,
              );
              if (autoPause) {
                const suspension = new WorkflowAgentFailureSuspensionError(failure);
                shared.agentFailureSuspension ??= suspension;
                throw suspension;
              }
              return null;
            }
            const durableFailure =
              workflowError.code !== WorkflowErrorCode.PROVIDER_USAGE_LIMIT &&
              workflowError.code !== WorkflowErrorCode.WORKFLOW_ABORTED &&
              workflowError.code !== WorkflowErrorCode.AGENT_ABORTED &&
              workflowError.code !== WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED &&
              workflowError.code !== WorkflowErrorCode.AGENT_LIMIT_EXCEEDED;
            const failure = durableFailure
              ? makeAgentFailure({
                  frameRunId: runId,
                  index: callIndex,
                  hash: callHash,
                  kind: agentFailureKind(workflowError),
                  outcome: "failed",
                  error: workflowError,
                  history: lastHistory,
                })
              : undefined;
            if (failure) options.onAgentFailure?.(failure);
            throw new WorkflowError(workflowError.message, workflowError.code, {
              recoverable: workflowError.recoverable,
              agentLabel: workflowError.agentLabel,
              details: workflowError.details,
              resetHint: workflowError.resetHint,
              agentFailure: failure,
            });
          } finally {
            pendingUsageFinalizers.delete(finalizeAttemptUsage);
            // Drop this attempt's abort listeners so they don't accrue one entry
            // per attempt on the run's signal / runFatalController for the whole
            // run (#109 hygiene).
            if (onExternalAbort) externalSignal?.removeEventListener("abort", onExternalAbort);
            if (onRunFatal) shared.runFatalController.signal.removeEventListener("abort", onRunFatal);
          }
        }
        return null;
      } finally {
        if (worktree?.isolated) {
          if (agentOptions.keepWorktree === false) {
            await removeWorktree(worktree);
          } else {
            log(`worktree kept: ${worktree.cwd}${worktree.branch ? ` (${worktree.branch})` : ""}`);
          }
        }
      }
    });
  };

  const parallel = async (thunks: Array<() => Promise<unknown>>) => {
    throwIfAborted();
    if (!Array.isArray(thunks)) throw new TypeError("parallel() expects an array of functions");
    if (thunks.some((thunk) => typeof thunk !== "function")) {
      throw new TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
    }
    // Batch-scoped cancellation: agent() calls made (directly or transitively)
    // from these thunks see this store via fanoutScope.getStore(). A breach in
    // THIS fan-out flips `cancelled` so its own still-queued agents bail, without
    // touching a sibling fan-out running concurrently or an enclosing one.
    // `dispatchOpen` additionally marks the synchronous dispatch window: it
    // stays true only while the thunks below are being INVOKED (each runs its
    // synchronous prefix, so every call dispatched in that prefix is genuinely
    // concurrent with the others — none could have observed a sibling
    // settling). Calls dispatched later (after an await in a thunk, or inside
    // a nested workflow frame — the ALS store is inherited transitively, but
    // the window and the `frame` tag are not) sample a closed window or a
    // foreign frame and are treated as sequential for resume gap-shadowing
    // (see journalReplayAllowed).
    const batch = { cancelled: false, dispatchOpen: true, frame: runId };
    try {
      return fanoutScope.run(batch, () =>
        Promise.all(
          thunks.map(async (thunk, index) => {
            try {
              return await thunk();
            } catch (error) {
              if (error instanceof WorkflowCheckpointSuspensionError) throw error;
              if (error instanceof WorkflowAgentFailureSuspensionError) throw error;
              if (isAborted()) throw error;
              const workflowError = wrapError(error);
              // Non-recoverable failures (token budget / agent limit exhausted) must
              // halt the whole run, exactly like a directly-awaited agent() — not be
              // swallowed into a null in the result array.
              if (!workflowError.recoverable) {
                // Only a breached agent cap cancels the rest of this batch; the
                // token budget stays a soft gate by design (in-flight agents may
                // finish past it), and other non-recoverable errors don't imply
                // the rest of the batch is doomed.
                if (workflowError.code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) batch.cancelled = true;
                throw workflowError;
              }
              log(`parallel[${index}] failed: ${workflowError.message}`);
              return null;
            }
          }),
        ),
      );
    } finally {
      batch.dispatchOpen = false;
    }
  };

  const pipeline = async (
    items: unknown[],
    ...stages: Array<(prev: unknown, original: unknown, index: number) => unknown>
  ) => {
    throwIfAborted();
    if (!Array.isArray(items)) throw new TypeError("pipeline() expects an array as the first argument");
    if (stages.some((stage) => typeof stage !== "function")) {
      throw new TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)");
    }
    // Batch-scoped cancellation and the synchronous dispatch window — see
    // parallel() for the rationale. Only each item's FIRST stage dispatches
    // inside the window; later stages run after that item's stage settled, so
    // they correctly sample a closed window (sequential for gap-shadow).
    const batch = { cancelled: false, dispatchOpen: true, frame: runId };
    try {
      return fanoutScope.run(batch, () =>
        Promise.all(
          items.map(async (item, index) => {
            let value: unknown = item;
            for (const stage of stages) {
              try {
                throwIfAborted();
                value = await stage(value, item, index);
                throwIfAborted();
              } catch (error) {
                if (error instanceof WorkflowCheckpointSuspensionError) throw error;
                if (error instanceof WorkflowAgentFailureSuspensionError) throw error;
                if (isAborted()) throw error;
                const workflowError = wrapError(error);
                // Non-recoverable failures halt the whole run (see parallel()).
                if (!workflowError.recoverable) {
                  if (workflowError.code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) batch.cancelled = true;
                  throw workflowError;
                }
                log(`pipeline[${index}] failed: ${workflowError.message}`);
                return null;
              }
            }
            return value;
          }),
        ),
      );
    } finally {
      batch.dispatchOpen = false;
    }
  };

  // Nested workflow(): run a saved workflow (or a raw script) inline, sharing this
  // run's limiter/counters/budget so the global caps hold. One level deep only.
  const workflowFn = async (nameOrScript: string, childArgs?: unknown) => {
    throwIfAborted();
    // Nesting depth is async-context scoped (see SharedRuntime.depth's
    // deprecated note), so parallel sibling branches can each nest one level
    // without a shared counter tripping the second one. A parent-to-child
    // chain still increments per nesting level, so second-level throws keep.
    const nestingDepth = workflowNestingScope.getStore() ?? 0;
    if (nestingDepth >= 1) {
      throw new WorkflowError("workflow() can nest only one level deep", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
        recoverable: false,
      });
    }
    const resolved = options.loadSavedWorkflow?.(String(nameOrScript));
    const childScript = resolved ?? String(nameOrScript);
    const workflowName = String(nameOrScript);
    options.onRuntimeEvent?.({ type: "workflow", stage: "start", name: workflowName, args: childArgs });
    const workflowBatch = fanoutScope.getStore();
    // Same dispatch-window rule as agent(): this workflow() call counts as a
    // concurrent fan-out sibling ONLY when dispatched inside the batch's
    // synchronous window by THIS frame. Launched after an await in a thunk
    // (e.g. after a caught gap call settled), it is sequential downstream and
    // must not inherit the journal across that gap.
    const replayGen = workflowBatch?.dispatchOpen === true && workflowBatch.frame === runId ? workflowBatch : undefined;
    try {
      // Propagate the resumeJournal into the child frame ONLY while replay is
      // still open at the moment of this workflow() call — the same rule the
      // frame's own calls use: in "prefix" mode, no miss of any kind yet
      // (state.firstMiss === Infinity); in "replay-completed" mode, no EDIT
      // yet (state.firstEdit === Infinity) and no gap shadowing this call.
      // Namespacing alone (see JournalEntry.runId) is NOT sufficient:
      // SharedStore content itself is not part of any call's hash, so a
      // cached child result was computed against whatever store state the
      // UPSTREAM parent calls had written at the time it originally ran
      // live. A parent call that re-runs live (an edit — or a gap whose
      // re-run this child would follow sequentially) may write different
      // store values than it did originally, and a child cached under the
      // OLD store state would then replay a result stale with respect to the
      // NEW live state, even though the child's own hash still matches. A
      // gap in the SAME dispatch window as this workflow() call is the one
      // safe case: the child originally ran concurrently with it, before the
      // gap call could have produced anything (same argument as same-window
      // sibling replay — see journalReplayAllowed). Note the child's OWN
      // internal calls never inherit this generation — the batch is tagged
      // with the ancestor's frame, so they sample generation undefined in
      // their own frame (even though the child's synchronous prefix executes
      // before the ancestor's window closes), and a gap inside the child
      // still shadows the child's sequential downstream.
      const prefixIntact =
        resolvedResumeMode === "replay-completed"
          ? state.firstEdit === Number.POSITIVE_INFINITY && !isGapShadowed(state.callSeq, replayGen)
          : state.firstMiss === Number.POSITIVE_INFINITY;
      // Count THIS child's own journal misses via the per-frame hook: the
      // child is replay-isolated (own RuntimeState), and a run-tree-wide
      // signal would also fire for a concurrent SIBLING frame's misses,
      // forcing this child's clean post-return calls live (#231 R5 F1).
      let childOwnMisses = 0;
      // Whether a deferred miss in THIS child could still change a replay
      // decision downstream of its return: this frame has a journaled call
      // at a later index, or a nested frame has entries (its journal
      // inheritance is decided by this frame's boundary at ITS dispatch).
      // The child's zero-entry sweep holds one macrotask for exactly this;
      // when nothing downstream can replay, the hold is pure, observable
      // cost (it flips the parent's post-child ordering vs a prefix resume).
      // The probe is a CLOSURE evaluated in the child's finally (#231 R19/
      // R20): firstEdit, gaps and callSeq all change between here and the
      // child's settlement — a gap or edit dispatched in this window AFTER
      // the workflow() call, a post-window gap from a concurrent thunk, a
      // sibling frame's advance — and a snapshot of any of them (including
      // prefixIntact, whose firstEdit clause goes stale on a post-call
      // edit, which pushes no gap) wrongly engages the hold. Read lazily,
      // each conjunct is exact:
      // - firstEdit > callSeq ⟺ the edit boundary has not yet blocked the
      //   next dispatched call: a finite firstEdit is <= callSeq, so every
      //   future index is >= firstEdit and must run live regardless of this
      //   child.
      // - Any gap present at the finally shadows every future call (its
      //   index is below every later call's; no later call can sample a
      //   window open at that gap's dispatch).
      // - maxOwnIndex >= callSeq with the live callSeq counts only genuinely
      //   FUTURE journaled calls (in-window siblings are past decisions).
      // Conservative by construction: an EARLIER sibling frame's entries
      // also engage it (at worst re-adding the hold), and a miss that lands
      // only after the child resolves is unknowable here — the probe stays
      // engaged, the safe direction.
      // shared.nestedCallSeq, not shared.depth — see its doc comment: depth
      // returns to 0 between sequential sibling calls, which would otherwise
      // mint the same child runId (and hence colliding deltaKeys/event ids)
      // for two different children.
      const childRunId = `${runId}-nested${++shared.nestedCallSeq}`;
      const replaySweepRelevant = () =>
        state.firstEdit > state.callSeq &&
        state.gaps.length === 0 &&
        journalReach !== undefined &&
        (journalReach.maxOwnIndex >= state.callSeq || journalReach.nestedFrames.size > 0);
      const childRun = workflowNestingScope.run(nestingDepth + 1, () =>
        runWorkflow(childScript, {
          ...options,
          // After ...options so this frame's count is exact: the hook is
          // scoped to the frame it is passed to, so the wrapper REPLACES any
          // outer hook rather than chaining into it (a top-level hook must
          // not fire for child-frame misses, #231 R6).
          onJournalMiss: () => {
            childOwnMisses++;
          },
          replaySweepRelevant,
          args: childArgs,
          sharedRuntime: shared,
          // Propagate the parent's store so nested agents share the same key-value space.
          sharedStore: store,
          resumeJournal: prefixIntact || shared.reuseCompletedOnRetry ? options.resumeJournal : undefined,
          reuseCompletedOnRetry: shared.reuseCompletedOnRetry,
          resumeFromRunId: undefined,
          // Reuse the same runner so named threads span parent/child frames but
          // still die with this one top-level runWorkflow invocation.
          agent: agentRunner,
          runId: childRunId,
          // The registry is snapshotted ONCE per run (:500): forward the
          // already-loaded registry so a mid-run .md edit can't change
          // agentDefinitionKey for nested-frame calls only (those journal
          // entries would cache-miss on resume, nondeterministically).
          agentRegistry,
          persistLogs: false,
        }),
      );
      // A child that re-ran ANY call live across an internal gap or edit may
      // have changed the store/return values the rest of THIS frame depends
      // on, and this frame's own boundary never saw the child's per-frame
      // misses. Calls dispatched after the child returns are its sequential
      // downstream — advancing this frame's edit boundary forces them live
      // instead of replaying results computed against the old child state.
      // Same-window siblings already made their replay decision synchronously
      // at dispatch, before the child could have produced anything, so they
      // are unaffected. The advance must run on BOTH settle paths: a child
      // that re-ran calls live and then THREW still invalidates this frame's
      // journaled downstream (#231 R13 F2).
      //
      // It runs in a try/finally, never a .then/.finally on the child
      // promise: any wrapper adds a microtask tick between the child settling
      // and this frame resuming, and that tick is itself observable — it
      // flips the race between a microtask-deferred dispatch inside the
      // child and this frame's post-child call (#231 R12 F1). No mode
      // predicate is needed: in prefix the miss hook never fires (it is
      // replay-completed-gated at noteJournalMiss), so the advance is a
      // no-op there; in a fresh start that merely DECLARED replay-completed
      // the hook DOES fire and the advance does write firstEdit, but with
      // no journal the write is dead in effect — the reads that can change
      // behavior are gated by a cached entry, and the propagation read's
      // false branch (prefixIntact) yields the same undefined journal
      // either way — so the live execution stays observably identical to
      // prefix (invariant: a start-time declaration must not change the live
      // execution).
      const advanceForChildMisses = () => {
        if (childOwnMisses > 0) state.firstEdit = Math.min(state.firstEdit, state.callSeq);
      };
      let child: Awaited<typeof childRun>;
      try {
        child = await childRun;
      } finally {
        advanceForChildMisses();
      }
      return child.result;
    } finally {
      options.onRuntimeEvent?.({ type: "workflow", stage: "end", name: workflowName, args: childArgs });
    }
  };

  // ── Quality-pattern stdlib: reusable, deterministic helpers built purely on
  // agent()/parallel() (so callSeq ordering stays stable and resume keeps working).
  // Injected as globals so workflow scripts compose them directly. ──

  const VERIFY_SCHEMA = {
    type: "object",
    properties: { real: { type: "boolean" }, reason: { type: "string" } },
    required: ["real"],
  };
  const verify = async (
    item: unknown,
    opts: { reviewers?: number; threshold?: number; lens?: string | string[] } = {},
  ) => {
    throwIfAborted();
    const reviewerSlots = normalizeQualityFanout(opts.reviewers, 2, "verify() reviewers");
    ensureAgentCapacity(reviewerSlots, "verify()");
    options.onRuntimeEvent?.({ type: "quality", stage: "start", helper: "verify" });
    const threshold = opts.threshold ?? 0.5;
    const lenses = opts.lens ? (Array.isArray(opts.lens) ? opts.lens : [opts.lens]) : [];
    const claim = typeof item === "string" ? item : JSON.stringify(item);
    const votes = (
      await parallel(
        Array.from(
          { length: reviewerSlots },
          (_v, i) => () =>
            agent(
              `Adversarially review whether the following is REAL/correct. Try to refute it; default to real=false if unsure.${lenses.length ? ` Focus lens: ${lenses[i % lenses.length]}.` : ""}\n\n${claim}`,
              { label: `verify ${i + 1}`, schema: VERIFY_SCHEMA },
            ),
        ),
      )
    ).filter(Boolean) as Array<{ real?: boolean; reason?: string }>;
    const realCount = votes.filter((v) => v?.real).length;
    const verdict = {
      real: votes.length > 0 && realCount / votes.length >= threshold,
      realCount,
      total: votes.length,
      votes,
    };
    options.onRuntimeEvent?.({ type: "quality", stage: "end", helper: "verify" });
    return verdict;
  };

  const JUDGE_SCHEMA = {
    type: "object",
    properties: { score: { type: "number" }, reason: { type: "string" } },
    required: ["score"],
  };
  const judgePanel = async (attempts: unknown[], opts: { judges?: number; rubric?: string } = {}) => {
    throwIfAborted();
    const judgeSlots = normalizeQualityFanout(opts.judges, 3, "judgePanel() judges");
    const candidates = normalizeJudgeCandidates(attempts);
    ensureAgentCapacity(candidates.length * judgeSlots, "judgePanel()");
    options.onRuntimeEvent?.({ type: "quality", stage: "start", helper: "judgePanel" });
    const rubric = opts.rubric ?? "overall quality and correctness";
    const scored = (
      await parallel(
        candidates.map(({ attempt: att, index }) => async () => {
          const text = typeof att === "string" ? att : JSON.stringify(att);
          const js = (
            await parallel(
              Array.from(
                { length: judgeSlots },
                (_v, j) => () =>
                  agent(
                    `Score this candidate from 0 to 1 on: ${rubric}. Reply with the score.\n\nCandidate:\n${text}`,
                    {
                      label: `judge ${index + 1}.${j + 1}`,
                      schema: JUDGE_SCHEMA,
                    },
                  ),
              ),
            )
          ).filter(Boolean) as Array<{ score?: number }>;
          const score = js.length ? js.reduce((s, v) => s + (Number(v?.score) || 0), 0) / js.length : 0;
          return { index, attempt: att, score, judgments: js };
        }),
      )
    ).filter(Boolean) as Array<{ index: number; attempt: unknown; score: number; judgments: unknown[] }>;
    // Highest mean score; stable tie-break by input index.
    let best = scored[0];
    for (const s of scored) if (s.score > best.score || (s.score === best.score && s.index < best.index)) best = s;
    options.onRuntimeEvent?.({ type: "quality", stage: "end", helper: "judgePanel" });
    return best;
  };

  const loopUntilDry = async (opts: {
    round: (roundIndex: number) => Promise<unknown[]> | unknown[];
    key?: (item: unknown) => string;
    consecutiveEmpty?: number;
    maxRounds?: number;
  }) => {
    if (!opts || typeof opts.round !== "function")
      throw new TypeError("loopUntilDry requires { round: (i) => items[] }");
    const key = opts.key ?? ((x: unknown) => JSON.stringify(x));
    const consecutiveEmpty = Math.max(1, opts.consecutiveEmpty ?? 2);
    const maxRounds = opts.maxRounds ?? 50;
    const seen = new Set<string>();
    const all: unknown[] = [];
    let dry = 0;
    for (let r = 0; r < maxRounds && dry < consecutiveEmpty; r++) {
      let items: unknown[];
      try {
        items = (await opts.round(r)) ?? [];
      } catch (error) {
        // Budget / agent-limit exhaustion: return the partial result, don't abort.
        const code = (error as { code?: string })?.code;
        if (code === WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED || code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) break;
        throw error;
      }
      const fresh = (Array.isArray(items) ? items : []).filter((x) => x != null && !seen.has(key(x)));
      if (!fresh.length) {
        dry++;
        continue;
      }
      dry = 0;
      for (const x of fresh) {
        seen.add(key(x));
        all.push(x);
      }
    }
    return all;
  };

  const COMPLETENESS_SCHEMA = {
    type: "object",
    properties: { complete: { type: "boolean" }, missing: { type: "array", items: { type: "string" } } },
    required: ["complete"],
  };
  const completenessCheck = async (taskArgs: unknown, results: unknown) => {
    throwIfAborted();
    ensureAgentCapacity(1, "completenessCheck()");
    options.onRuntimeEvent?.({ type: "quality", stage: "start", helper: "completenessCheck" });
    const verdict = await agent(
      `Given the task and the results gathered so far, list what is still MISSING (modalities not covered, claims unverified, gaps). Be specific and concise.\n\nTask:\n${JSON.stringify(taskArgs)}\n\nResults so far:\n${JSON.stringify(results).slice(0, 4000)}`,
      { label: "completeness critic", schema: COMPLETENESS_SCHEMA },
    );
    options.onRuntimeEvent?.({ type: "quality", stage: "end", helper: "completenessCheck" });
    return verdict;
  };

  // Thin bounded-retry / validation-gate combinators. Sugar over the for-loop +
  // agent() pattern, but each attempt is a real agent() call so it auto-journals
  // under a stable callSeq (resume-safe). No backoff: there is no timer in the vm
  // and a delay has no resume value. NOTE: attempt N+1's call hash depends on N's
  // live result, so a retry/gate chain cache-miss-cascades on resume (correct).
  const retry = async (
    thunk: (attempt: number) => Promise<unknown> | unknown,
    opts: { attempts?: number; until?: (r: unknown) => boolean } = {},
  ) => {
    const attempts = Math.max(1, opts.attempts ?? 3);
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      last = await thunk(i);
      const accepted = !opts.until || opts.until(last);
      options.onRuntimeEvent?.({ type: "control-attempt", helper: "retry", attempt: i + 1, accepted });
      if (accepted) return last;
    }
    return last; // attempts exhausted — return the last result (caller inspects it)
  };
  const gate = async (
    thunk: (feedback: string | undefined, attempt: number) => Promise<unknown> | unknown,
    validator: (r: unknown) => Promise<{ ok: boolean; feedback?: string }> | { ok: boolean; feedback?: string },
    opts: { attempts?: number } = {},
  ) => {
    const attempts = Math.max(1, opts.attempts ?? 3);
    let feedback: string | undefined;
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      last = await thunk(feedback, i);
      const verdict = await validator(last);
      const accepted = Boolean(verdict?.ok);
      options.onRuntimeEvent?.({ type: "control-attempt", helper: "gate", attempt: i + 1, accepted });
      if (accepted) return { ok: true, value: last, attempts: i + 1 };
      feedback = verdict?.feedback; // fed into the next attempt
    }
    return { ok: false, value: last, attempts };
  };

  // Deterministic, journaled checkpoint overloads. String prompts retain the
  // foreground/headless helper. Object checkpoints suspend the workflow until
  // WorkflowManager persists and supplies an exact response.
  const checkpoint = async (
    promptOrCheckpoint: string | WorkflowCheckpointInput,
    checkpointOptions: CheckpointOptions = {},
  ) => {
    throwIfAborted();
    if (typeof promptOrCheckpoint !== "string" && !isWorkflowCheckpointInput(promptOrCheckpoint)) {
      throw new TypeError(
        "checkpoint(object) needs exactly { kind, checkpointId, payload } with valid string identifiers",
      );
    }
    ensureAgentCapacity();

    const callIndex = state.callSeq++;
    const promptText = typeof promptOrCheckpoint === "string" ? promptOrCheckpoint : null;
    const durableInput =
      promptText === null
        ? {
            ...(promptOrCheckpoint as WorkflowCheckpointInput),
            payload: cloneDurableJsonValue(
              (promptOrCheckpoint as WorkflowCheckpointInput).payload,
              "checkpoint payload",
            ),
          }
        : null;
    if (durableInput !== null) {
      if (shared.seenCheckpointIds.has(durableInput.checkpointId)) {
        throw new WorkflowError(
          `durable checkpoint ID ${JSON.stringify(durableInput.checkpointId)} must be unique within the run`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      }
      shared.seenCheckpointIds.add(durableInput.checkpointId);
    }
    const activeResumeCheckpoint = shared.activeCheckpointResponse;
    // Replay generation — same dispatch-window + frame rule as agent() (see
    // there).
    const batch = fanoutScope.getStore();
    const replayGen = batch?.dispatchOpen === true && batch.frame === runId ? batch : undefined;
    const callHash =
      promptText === null
        ? hashWorkflowCheckpoint(durableInput as WorkflowCheckpointInput)
        : hashCheckpoint(promptText, checkpointOptions);
    const journalKey = `${runId}:${callIndex}`;
    const cached = options.resumeJournal?.get(journalKey);
    const replayingActiveCheckpoint =
      durableInput !== null && activeResumeCheckpoint?.checkpointId === durableInput.checkpointId;
    if (
      !shared.resumeBarrierReached &&
      cached != null &&
      cached.hash === callHash &&
      journalReplayAllowed(callIndex, replayGen) &&
      !replayingActiveCheckpoint
    ) {
      shared.agentCount++;
      return cached.result;
    }
    if (cached == null || cached.hash !== callHash) {
      noteJournalMiss(callIndex, cached, replayGen);
    }
    shared.agentCount++;

    if (durableInput !== null) {
      if (activeResumeCheckpoint) {
        if (shared.activeCheckpointId !== durableInput.checkpointId) {
          throw new WorkflowError(
            `durable checkpoint ${JSON.stringify(durableInput.checkpointId)} does not own the active reservation`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
      } else if (shared.activeCheckpointId !== null) {
        throw new WorkflowError(
          `durable checkpoint ${JSON.stringify(shared.activeCheckpointId)} is already active`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        );
      } else {
        shared.activeCheckpointId = durableInput.checkpointId;
      }
      if (activeResumeCheckpoint) {
        const active = activeResumeCheckpoint;
        if (
          active.version !== 1 ||
          active.status !== "resuming" ||
          active.checkpointId !== durableInput.checkpointId ||
          active.kind !== durableInput.kind ||
          !isDeepStrictEqual(active.payload, durableInput.payload) ||
          !Object.hasOwn(active, "response")
        ) {
          throw new WorkflowError(
            `durable checkpoint ${JSON.stringify(durableInput.checkpointId)} does not match the persisted response`,
            WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
            { recoverable: false },
          );
        }
        options.onAgentJournal?.({ index: callIndex, runId, hash: callHash, result: active.response });
        const consumed: WorkflowCheckpoint = {
          ...active,
          status: "consumed",
          consumedAt: new Date().toISOString(),
        };
        options.onWorkflowCheckpoint?.(consumed);
        shared.activeCheckpointResponse = null;
        shared.activeCheckpointId = null;
        return active.response;
      }

      const waiting: WorkflowCheckpoint = {
        version: 1,
        ...durableInput,
        status: "waiting",
        createdAt: new Date().toISOString(),
      };
      options.onWorkflowCheckpoint?.(waiting);
      shared.checkpointSuspension = new WorkflowCheckpointSuspensionError(waiting.checkpointId);
      throw shared.checkpointSuspension;
    }

    if (promptText === null) throw new Error("unreachable durable checkpoint branch");
    let reply: unknown;
    if (options.confirm) {
      reply = await options.confirm(promptText, checkpointOptions);
    } else if (checkpointOptions.headless === "abort") {
      throw new WorkflowError(
        `checkpoint "${promptText}" needs human input but none is available (headless run)`,
        WorkflowErrorCode.WORKFLOW_ABORTED,
        { recoverable: false },
      );
    } else {
      reply = checkpointOptions.default ?? true;
    }
    throwIfAborted();
    options.onAgentJournal?.({ index: callIndex, runId, hash: callHash, result: reply });
    return reply;
  };

  const runtimeImplementations = {
    agent,
    parallel,
    pipeline,
    workflow: workflowFn,
    verify,
    judgePanel,
    loopUntilDry,
    completenessCheck,
    retry,
    gate,
    checkpoint,
    log,
    phase,
    args: options.args,
    cwd: options.cwd ?? process.cwd(),
    process: Object.freeze({ cwd: () => options.cwd ?? process.cwd() }),
    budget,
    console: {
      log,
      info: log,
      warn: (m: unknown) => log(`[warn] ${String(m)}`),
      error: (m: unknown) => log(`[error] ${String(m)}`),
    },
  } satisfies WorkflowRuntimeImplementations;
  const { globals: projectGlobals, diagnostics: bindingDiagnostics } =
    WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(runtimeImplementations);
  for (const diagnostic of bindingDiagnostics) logger.warn(diagnostic.message);
  const context = vm.createContext({ ...projectGlobals });
  const wrapped = `"use strict";\n(async () => {\n${body}\n})()`;
  let runSucceeded = false;
  // The returned object is captured so the finally can refresh its tokenUsage
  // AFTER the drain — agents settling during the drain commit usage last, and
  // the result payload must reflect the true final total (audit2 #5).
  let successResult: WorkflowRunResult<T> | undefined;
  try {
    // Build the guards in this realm, then bind them via its context object.
    // Pi-Bolt freezes the realm's intrinsic Math and Date globals.
    Object.assign(context, DETERMINISM_GLOBALS.runInContext(context));
    const result = await new vm.Script(wrapped, { filename: `${meta.name || "workflow"}.js` }).runInContext(context);
    // Even a script-level catch must not convert an accepted durable pause to
    // completion. External cancellation retains priority over suspension.
    if (shared.checkpointSuspension || shared.agentFailureSuspension) throwIfAborted();

    // Persist logs
    const logFile = logger.persist();
    if (logFile) {
      log(`Logs persisted to ${logFile}`);
    }

    runSucceeded = true;
    successResult = {
      meta,
      result: result as T,
      logs: state.logs,
      phases: state.phases,
      agentCount: shared.agentCount,
      durationMs: Date.now() - started,
      runId,
      tokenUsage: shared.tokenUsage,
    };
    return successResult;
  } catch (error) {
    // This error just escaped THIS frame's own vm script execution completely
    // uncaught. For the top-level frame that means nothing anywhere in the
    // whole call chain (this script, any enclosing try/catch around a nested
    // workflow()/parallel()/agent()) caught it — the run's fate is genuinely
    // sealed now (see SharedRuntime.runFatalController). Sealing it here, not
    // inside agent()/parallel(), is what preserves parallel()'s "a thrown
    // thunk resolves to null without failing the others" contract and a
    // script's own try/catch around agent()/workflow(): both those cases are
    // swallowed well before an error would ever reach this catch. A NESTED
    // frame reaching here does NOT seal anything — the parent script may still
    // catch workflow()'s rejection and continue, so only isTopLevelRun acts.
    // Idempotent: if this is already an intentional pause/stop (options.signal
    // aborted) or a second escape after the fatal signal already fired,
    // aborting an already-aborted controller is a no-op.
    //
    // This also fires on a PROVIDER_USAGE_LIMIT escape (a quota/rate-limit
    // hit), not just a genuine bug — that error is non-recoverable too (see
    // errors.ts), so it escapes exactly like any other run-fatal error and
    // seals the same way. Deliberate tradeoff: any sibling still in flight
    // when the quota was hit gets aborted rather than allowed to finish and
    // journal — this stops burning an already-exhausted budget right now, at
    // the cost of that sibling's work being thrown away and re-run live when
    // the paused run resumes (it was never journaled, so it isn't cached).
    // A durable checkpoint suspension is an intentional pause, not a fatal
    // error: do NOT seal the run for it. Sealing would abort every in-flight
    // sibling mid-call — their paid work is discarded un-journaled and re-run
    // (double-paid) on resume. The finally drain below waits them out so their
    // results journal for free before the suspension propagates.
    const isCheckpointSuspension = shared.checkpointSuspension !== undefined && error === shared.checkpointSuspension;
    const isAgentFailureSuspension =
      shared.agentFailureSuspension !== undefined && error === shared.agentFailureSuspension;
    if (isTopLevelRun && !isCheckpointSuspension && !isAgentFailureSuspension) {
      // Notify the host before the cooperative drain below. A pause/stop can be
      // requested while siblings settle, but it must not erase a provider-limit
      // error that had already escaped this top-level workflow.
      try {
        const observation = options.onRunFatal?.(error);
        // The hook is observational, but consumers can still accidentally
        // return a rejecting thenable. Explicitly consume it so it cannot turn
        // a workflow's own failure into an unhandled rejection.
        if (observation != null && typeof (observation as { then?: unknown }).then === "function") {
          void Promise.resolve(observation).catch(() => {});
        }
      } catch {
        // Instrumentation must never mask the workflow's own terminal error.
      }
      shared.runFatalController.abort();
    }
    throw error;
  } finally {
    // Grace applied by BOTH drains below (the nested quiescence drain and the
    // top-level terminal drain). Normalized once: NaN/0/negative/overflow →
    // the 10s default; Infinity = unbounded.
    const graceOption = options.drainAbortGraceMs;
    const drainAbortGraceMs =
      graceOption === undefined
        ? 10_000
        : graceOption === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : typeof graceOption === "number" && graceOption >= 1 && graceOption <= 2_147_483_647
            ? Math.floor(graceOption)
            : 10_000;
    // Replay only (see replayQuiescenceEnabled): a nested frame must reach
    // quiescence before resolving, so every journal miss its in-flight agent()
    // calls — and the replay continuations they unblock — will ever note is
    // committed BEFORE workflowFn's post-child finally reads the frame's miss
    // count. An un-awaited fan-out in the child can otherwise dispatch a call
    // after the child script returned, note its gap/edit too late, and leave
    // the parent's post-return calls replaying stale results (#231 R6). Loop
    // because a settling call can schedule further work.
    //
    // Two independent bounds keep the wait from wedging the run. (1) The abort
    // wake (R7): allSettled on a signal-ignoring call never settles, and
    // isAborted() is only re-read between iterations — the race makes
    // pause/stop unwind the frame promptly (no nested grace period: once
    // aborted no further dispatches happen, and the top-level drain still
    // gives the same calls its grace). (2) The drain-lifetime grace (R8): the
    // only OTHER release is shared.runFatalController, and it seals in the
    // top-level catch — DOWNSTREAM of whatever error this drain could be
    // blocking (a usage limit thrown by a sibling of the hung call, a later
    // parent failure). An unbounded wait would hold that error path hostage
    // forever: run never settles, manager keeps it "running", resume()
    // refuses. Grace expiry abandons only the nested wait, not the live call.
    // A live gap/edit was already recorded at dispatch and still invalidates
    // the parent's post-child replay boundary, but the parent can run before
    // that call's side effects finish. Independently deferred work whose FIRST
    // miss occurs after the child returns is outside the guarantee. Infinity
    // removes the time bound; it cannot track arbitrary future timer/I/O work.
    // Prefix mode deliberately never waits: its one-way frame boundary is
    // byte-for-byte base behavior.
    if (!isTopLevelRun && replayQuiescenceEnabled) {
      let wakeAbort: () => void = () => {};
      const abortWake = new Promise<"aborted">((resolve) => {
        wakeAbort = () => resolve("aborted");
      });
      const externalWake = () => wakeAbort();
      const fatalWake = () => wakeAbort();
      options.signal?.addEventListener("abort", externalWake, { once: true });
      shared.runFatalController.signal.addEventListener("abort", fatalWake, { once: true });
      // Deliberately ref'd (no unref), like the top-level drain's grace timer:
      // when the only pending work is this drain and a hung, handle-less call,
      // the timer is what keeps the process alive to fire.
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const graceWake =
        drainAbortGraceMs === Number.POSITIVE_INFINITY
          ? new Promise<"grace">(() => {})
          : new Promise<"grace">((resolve) => {
              graceTimer = setTimeout(() => resolve("grace"), drainAbortGraceMs);
            });
      try {
        while (!isAborted()) {
          if (state.inFlight.size > 0) {
            // Safe to race unconditionally: the loop guard keeps an
            // already-aborted drain from spinning on a resolved abortWake.
            const winner = await Promise.race([
              Promise.allSettled(Array.from(state.inFlight)).then(() => "settled" as const),
              abortWake,
              graceWake,
            ]);
            if (winner === "grace") {
              log(
                `nested frame drain abandoned ${state.inFlight.size} in-flight agent() call(s) after ${drainAbortGraceMs}ms; recorded misses still invalidate parent replay, but child side effects may finish after the parent continues`,
              );
              break;
            }
            continue;
          }
          // The set is empty, but a replay chain can still be mid-microtask: a
          // replayed call settles several hops before the script continuation
          // it unblocks dispatches the frame's next call (possibly a gap/edit
          // miss). One macrotask flushes every pending microtask-only chain;
          // anything dispatched afterwards is registered and caught by the
          // re-check. Work scheduled off a live call is covered because the
          // call itself was awaited above. If the grace fires during the
          // yield, the next iteration's race resolves it immediately.
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (state.inFlight.size === 0) break;
        }
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
        options.signal?.removeEventListener("abort", externalWake);
        shared.runFatalController.signal.removeEventListener("abort", fatalWake);
      }
    } else if (
      !isTopLevelRun &&
      resolvedResumeMode === "replay-completed" &&
      (typeof options.replaySweepRelevant === "function"
        ? options.replaySweepRelevant()
        : options.replaySweepRelevant === true)
    ) {
      // Zero-entry frame (replayQuiescenceEnabled is false because the journal
      // has no keys for this frame): every call here is a gap noted
      // SYNCHRONOUSLY at dispatch (noteJournalMiss precedes the limiter), so
      // pre-existing in-flight calls already advanced the parent's post-child
      // boundary and waiting for them would only serialize the fan-out (#231
      // R9 F1). But the frame's FIRST dispatch can itself be deferred past
      // this finally — an un-awaited `(async () => { await gate; await agent(...)
      // })()` whose gate resolves on a microtask chain — and then nothing has
      // noted a miss when the parent's post-child finally reads this frame's
      // count: the parent's calls replay stale, the exact R6 defect (#231 R11
      // F1). One macrotask flushes every pending microtask-only chain, so any
      // such deferred first dispatch happens — and notes its gap — before the
      // parent reads. A dispatch deferred behind a real timer/I-O is out of
      // scope for any bounded drain, exactly as in the full drain above. And
      // unlike an entry-having frame, nothing here can note a miss LATE (no
      // call replays, so no replay continuation exists to dispatch a gap after
      // its root settled) — a call reached within the sweep notes its gap at
      // dispatch, so the sweep never waits for a settlement and needs no
      // abort/grace race.
      //
      // The relevance probe gates the cost: when no deferred miss here could
      // still change a downstream replay decision, the one macrotask is pure,
      // observable cost — it delays this frame's settlement past a deferred
      // dispatch and flips the parent's post-child ordering vs a prefix
      // resume, so those shapes fall back to prefix timing (#231 R16/R17).
      // The parent passes it as a closure evaluated HERE (the child frame
      // cannot compute the parent's reachability from its own state) — see
      // workflowFn for why every input must be read lazily.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // Only the top-level frame drains/disposes (see isTopLevelRun) — a nested
    // workflow()'s in-flight agents are still tracked in this SAME shared set
    // and get drained once, here, when the whole run finishes.
    if (isTopLevelRun) {
      // Wait out every agent() call spawned anywhere in this run — including
      // ones the script never awaited — before the store goes away. Without
      // this, a forgotten `await agent(...)` could keep mutating store/journal
      // state after the run is marked complete/failed and torn down. Loop
      // (not a single Promise.allSettled) because draining can itself let a
      // still-running call schedule further work that adds to the set.
      //
      // Caveat: without an abort the SUCCESS drain still blocks indefinitely —
      // those results are wanted, including paid siblings at a checkpoint.
      // Once the run's abort has fired the wait is bounded by
      // drainAbortGraceMs (default 10s): a run-fatal abort (see the catch
      // above) aborts the AbortSignal passed to each in-flight agent, but that
      // is cooperative — an agent runner that ignores its signal (or one still
      // waiting out a real subagent process that won't die) never settles on
      // its own. Combined with agentTimeoutMs: null (no hard timeout, the
      // default), a single hung, signal-ignoring, un-awaited agent() call would
      // otherwise wedge this drain — and therefore the whole run's completion —
      // forever (audit2 #3).
      if (shared.inFlight.size > 0) {
        log(`waiting for ${shared.inFlight.size} outstanding agent() call(s) to settle before this run completes`);
      }
      // Wakes the drain loop the moment the run aborts (either source), so a
      // drain that started un-aborted re-enters promptly and the grace clock
      // starts instead of blocking on allSettled forever.
      let wakeAbort: () => void = () => {};
      const abortWake = new Promise<void>((resolve) => {
        wakeAbort = resolve;
      });
      const externalWake = () => wakeAbort();
      const fatalWake = () => wakeAbort();
      options.signal?.addEventListener("abort", externalWake, { once: true });
      shared.runFatalController.signal.addEventListener("abort", fatalWake, { once: true });
      try {
        while (shared.inFlight.size > 0) {
          const pending = Array.from(shared.inFlight);
          if (!isAborted() || drainAbortGraceMs === Number.POSITIVE_INFINITY) {
            // Not aborted: wait, but wake promptly if the abort fires
            // mid-wait. Already-aborted with an unbounded grace: plain wait —
            // racing the (already-resolved) abortWake here would busy-spin
            // the microtask queue and starve the event loop (r1 B1).
            if (isAborted()) {
              await Promise.allSettled(pending);
            } else {
              await Promise.race([Promise.allSettled(pending), abortWake]);
            }
            continue;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const grace = new Promise<"timeout">((resolve) => {
            // Deliberately ref'd (no unref): this timer is load-bearing for
            // the run's terminal transition — an unref'd one would let the
            // process exit before the run settles when nothing else holds the
            // loop open.
            timer = setTimeout(() => resolve("timeout"), drainAbortGraceMs);
          });
          const winner = await Promise.race([Promise.allSettled(pending).then(() => "settled" as const), grace]);
          if (timer) clearTimeout(timer);
          if (winner === "timeout") {
            // Leave the calls behind. No rejection-swallowing needed here:
            // every inFlight promise already carries a noop catch from its
            // creation site (:712), so a late rejection is handled. The store
            // disposes below; no journal can follow (the completion path's
            // abort check precedes journaling); manager persists are
            // staleness-gated.
            log(
              `abandoning ${pending.length} outstanding agent() call(s) that did not settle within ${drainAbortGraceMs}ms of the drain's abort grace`,
            );
            break;
          }
        }
      } finally {
        options.signal?.removeEventListener("abort", externalWake);
        shared.runFatalController.signal.removeEventListener("abort", fatalWake);
      }
      // A bounded abort drain can intentionally leave a signal-ignoring runner
      // in flight. Reconcile the latest terminal/provisional usage while the
      // manager is still live, then seal every callback retained by that runner.
      for (const finalizeUsage of pendingUsageFinalizers) {
        try {
          finalizeUsage();
        } catch {
          // A finalizer is best-effort; one broken callback cannot leave later
          // attempts open or prevent the terminal drain from completing.
        }
      }
      pendingUsageFinalizers.clear();
      shared.agentCallbacksClosed = true;
      // Final token-usage flush, deliberately AFTER the drain: agents that
      // settle during the drain commit their usage last, and a pre-drain flush
      // would silently drop them from the run's final accounting (audit2 #5).
      // Success path only — error/abort accounting is owned by the catch
      // paths (e.g. the provisional-usage rollback), and firing here would
      // clobber their deliberately-empty records.
      if (runSucceeded) {
        // Refresh the result payload to the post-drain totals too — it was
        // captured before the drain (audit2 #5's result-payload half).
        if (successResult) successResult.tokenUsage = { ...shared.tokenUsage };
        try {
          options.onTokenUsage?.(shared.tokenUsage);
        } catch {
          // Instrumentation must never break teardown (dispose below) or mask
          // the run's own outcome.
        }
      }
      store.dispose();
    }
  }
}

export function parseWorkflowScript(script: string): { meta: WorkflowMeta; body: string } {
  if (DETERMINISM_BLOCKLIST.test(script)) {
    throw new WorkflowError(
      "Workflow scripts must be deterministic: Date.now()/Math.random()/new Date() are unavailable",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  const ast = parse(script, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    ranges: false,
  }) as AnyNode;

  const first = ast.body?.[0] as AnyNode | undefined;
  if (first?.type !== "ExportNamedDeclaration") {
    throw new WorkflowError(
      "`export const meta = { name, description, phases }` must be the first statement in the script",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  const declaration = first.declaration as AnyNode | null;
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {
    throw new WorkflowError(
      "meta export must be `export const meta = ...`",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      {
        recoverable: false,
      },
    );
  }
  if (declaration.declarations.length !== 1) {
    throw new WorkflowError("meta export must declare only `meta`", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }

  const declarator = declaration.declarations[0] as AnyNode;
  if (declarator.id?.type !== "Identifier" || declarator.id.name !== "meta") {
    throw new WorkflowError("meta export must declare `meta`", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }
  if (!declarator.init)
    throw new WorkflowError("meta must have a literal value", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });

  const meta = evaluateLiteral(declarator.init, "meta");
  validateMeta(meta);

  return {
    meta,
    body: script.slice(0, first.start) + script.slice(first.end),
  };
}

function evaluateLiteral(node: AnyNode, path: string): unknown {
  switch (node.type) {
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const prop of node.properties as AnyNode[]) {
        if (prop.type === "SpreadElement") throw new Error(`spread not allowed in ${path}`);
        if (prop.type !== "Property") throw new Error(`only plain properties allowed in ${path}`);
        if (prop.computed) throw new Error(`computed keys not allowed in ${path}`);
        if (prop.kind !== "init" || prop.method) throw new Error(`methods/accessors not allowed in ${path}`);
        const key = propertyKey(prop.key as AnyNode, path);
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          throw new Error(`reserved key name not allowed in ${path}: ${key}`);
        }
        out[key] = evaluateLiteral(prop.value as AnyNode, `${path}.${key}`);
      }
      return out;
    }
    case "ArrayExpression":
      return (node.elements as Array<AnyNode | null>).map((element, index) => {
        if (!element) throw new Error(`sparse arrays not allowed in ${path}`);
        if (element.type === "SpreadElement") throw new Error(`spread not allowed in ${path}`);
        return evaluateLiteral(element, `${path}[${index}]`);
      });
    case "Literal":
      return node.value;
    case "TemplateLiteral":
      if (node.expressions.length > 0) throw new Error(`template interpolation not allowed in ${path}`);
      return node.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? quasi.value.raw).join("");
    case "UnaryExpression":
      if (node.operator === "-" && node.argument?.type === "Literal" && typeof node.argument.value === "number") {
        return -node.argument.value;
      }
      throw new Error(`only negative-number unary allowed in ${path}`);
    default:
      throw new Error(`non-literal node type in ${path}: ${node.type}`);
  }
}

function propertyKey(node: AnyNode, path: string): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number"))
    return String(node.value);
  throw new Error(`unsupported key type in ${path}: ${node.type}`);
}

function validateMeta(meta: unknown): asserts meta is WorkflowMeta {
  if (!meta || typeof meta !== "object") throw new Error("meta must be an object");
  const value = meta as WorkflowMeta;
  if (typeof value.name !== "string" || !value.name.trim()) throw new Error("meta.name must be a non-empty string");
  if (typeof value.description !== "string" || !value.description.trim())
    throw new Error("meta.description must be a non-empty string");
  if (value.model !== undefined && typeof value.model !== "string") throw new Error("meta.model must be a string");
  if (value.phases !== undefined) {
    if (!Array.isArray(value.phases)) throw new Error("meta.phases must be an array");
    for (const phase of value.phases) {
      if (!phase || typeof phase !== "object" || typeof (phase as WorkflowMetaPhase).title !== "string") {
        throw new Error("each meta phase must have a title string");
      }
    }
  }
}

function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

function defaultAgentLabel(phase: string | undefined, index: number): string {
  return phase ? `${phase} agent ${index}` : `agent ${index}`;
}

/**
 * Stable identity hash for a checkpoint() call — a cache miss on resume when
 * anything that could change its outcome changes. Must cover every
 * CheckpointOptions field that participates in the outcome, not just
 * promptText/kind/choices:
 *   - `default` and `headless` decide the reply in the headless (no `confirm`
 *     threaded in) path — a script edited to change either must not resume
 *     with the OLD default/behavior's stale journaled reply.
 *   - `timeoutMs` bounds the interactive prompt; a host `confirm` may itself
 *     fall back to `default` when the human doesn't answer in time, so it can
 *     also affect the outcome and is included for the same reason.
 * NOTE: widening this hash is a one-time invalidation of any checkpoint
 * answers already persisted under the old (narrower) hash — on the first
 * resume after upgrading, those checkpoints will cache-miss and re-prompt (or
 * re-apply the default) once, live. That's intentional: a silently-stale
 * cached decision from before the identity surface was fixed is worse than a
 * one-time re-ask.
 */
function hashCheckpoint(promptText: string, options: CheckpointOptions): string {
  const identity = JSON.stringify({
    promptText,
    kind: options.kind ?? "confirm",
    choices: options.choices ?? null,
    default: options.default ?? null,
    headless: options.headless ?? "default",
    timeoutMs: options.timeoutMs ?? null,
  });
  return createHash("sha256").update(identity).digest("hex");
}

function isWorkflowCheckpointInput(value: unknown): value is WorkflowCheckpointInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return (
    Object.keys(input).length === 3 &&
    Object.hasOwn(input, "payload") &&
    typeof input.checkpointId === "string" &&
    /^[A-Za-z0-9._:-]{1,200}$/u.test(input.checkpointId) &&
    typeof input.kind === "string" &&
    /^[A-Za-z0-9._:-]{1,200}$/u.test(input.kind)
  );
}

export function cloneDurableJsonValue(value: unknown, label: string): unknown {
  const active = new WeakSet<object>();
  const invalid = (cause?: unknown): never => {
    throw new TypeError(`${label} must be a lossless JSON value`, cause === undefined ? undefined : { cause });
  };
  const clone = (item: unknown, depth: number): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : invalid();
    if (typeof item !== "object" || depth > 100) return invalid();
    if (active.has(item)) return invalid();
    active.add(item);
    try {
      if (Array.isArray(item)) {
        const ownKeys = Reflect.ownKeys(item);
        if (
          ownKeys.some(
            (key) =>
              typeof key !== "string" ||
              (key !== "length" && (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= item.length)),
          )
        ) {
          return invalid();
        }
        const arrayCopy: unknown[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return invalid();
          arrayCopy.push(clone(descriptor.value, depth + 1));
        }
        return arrayCopy;
      }

      const prototype = Object.getPrototypeOf(item);
      const objectConstructor =
        prototype === null ? Object : Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
      if (prototype !== null && (typeof objectConstructor !== "function" || objectConstructor.name !== "Object")) {
        return invalid();
      }
      const copy: Record<string, unknown> = {};
      for (const key of Reflect.ownKeys(item)) {
        if (typeof key !== "string") return invalid();
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return invalid();
        Object.defineProperty(copy, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: clone(descriptor.value, depth + 1),
        });
      }
      return copy;
    } catch (error) {
      return invalid(error);
    } finally {
      active.delete(item);
    }
  };
  return clone(value, 0);
}

function hashWorkflowCheckpoint(input: WorkflowCheckpointInput): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function hashAgentCall(
  prompt: string,
  model: string | undefined,
  phase: string | undefined,
  options: AgentOptions,
  agentDefKey: string | null,
  cwd: string | undefined,
  resolvedIsolation?: "worktree",
): string {
  const identity = JSON.stringify({
    prompt,
    model: model ?? null,
    tier: options.tier ?? null,
    ...(options.thinking ? { thinking: options.thinking } : {}),
    phase: phase ?? null,
    agentType: options.agentType ?? null,
    ...(options.thread ? { thread: options.thread } : {}),
    // Resolved definition (tools/model/prompt) so editing an agent .md invalidates
    // this call's cached result on a later resume.
    agentDef: agentDefKey,
    schema: options.schema ?? null,
    // Omit the field entirely when cwd was not supplied so journals generated by
    // older releases retain their exact hash and resume behavior.
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
    ...(resolvedIsolation === "worktree" ? { keepWorktree: options.keepWorktree !== false } : {}),
  });
  return createHash("sha256").update(identity).digest("hex");
}

/** Validate a script-supplied agent cwd without allocating an agent slot. */
function resolveAgentCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new WorkflowError(
      "agent cwd must be a non-empty absolute directory",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      {
        recoverable: false,
      },
    );
  }
  const cwd = value;
  if (!isAbsolute(cwd)) {
    throw new WorkflowError("agent cwd must be an absolute directory", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
      recoverable: false,
    });
  }
  try {
    const resolved = realpathSync(cwd);
    if (!statSync(resolved).isDirectory()) {
      throw new Error("not a directory");
    }
    return resolved;
  } catch {
    throw new WorkflowError(
      `agent cwd must be an existing directory: ${cwd}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

function buildAgentInstructions(
  phase: string | undefined,
  options: AgentOptions,
  def: AgentDefinition | undefined,
  resolvedIsolation?: "worktree",
): string | undefined {
  const lines: string[] = [];
  // A resolved agentType binds a real role prompt (the definition body). Only
  // fall back to the prose hint when the agentType named no known definition.
  if (def?.prompt) lines.push(def.prompt);
  else if (options.agentType) lines.push(`Act as workflow subagent type: ${options.agentType}`);
  if (phase) lines.push(`Workflow phase: ${phase}`);
  // Use resolvedIsolation so the annotation fires whether isolation came from
  // the call site or from the agentDef's isolation field.
  if (resolvedIsolation) lines.push(`Requested isolation: ${resolvedIsolation}`);
  // Note: options.model is applied for real via the session, not injected as prose.
  return lines.length ? lines.join("\n\n") : undefined;
}

function isEmptyTextAgentResult(result: unknown, schema: TSchema | undefined): boolean {
  return schema === undefined && typeof result === "string" && result.trim().length === 0;
}

function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

function normalizeConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 1;
  return Math.min(MAX_CONCURRENCY, Math.floor(value));
}

function normalizeAgentRetries(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(MAX_AGENT_RETRIES, Math.floor(value));
}

/**
 * Run a promise with a timeout.
 *
 * `onTimeout` fires when the deadline hits, BEFORE the timeout rejection wins the
 * race — the caller uses it to abort the underlying work (e.g. the subagent
 * session) so it can release its resources instead of streaming on in the
 * background with the whole session graph (messages, etc.) retained (#109). The
 * losing promise still settles later; the caller must await its teardown before
 * committing usage or starting a retry.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number | null,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (ms === null) return promise;

  let timeoutId: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // Best-effort cleanup; never let it mask the timeout error.
      }
      reject(
        new WorkflowError(
          `Agent "${label}" timed out after ${ms}ms; raise or omit timeoutMs/agentTimeoutMs to allow longer runs`,
          WorkflowErrorCode.AGENT_TIMEOUT,
          { recoverable: true },
        ),
      );
    }, ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
