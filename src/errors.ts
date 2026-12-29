/**
 * Workflow-specific error types.
 */

import type { PersistedAgentFailure } from "./agent-failure.js";

/** Dependency-neutral diagnostic payload retained by capability contract failures. */
export interface CapabilityErrorDiagnostic {
  code: string;
  severity: "error" | "warning" | "information";
  subject: string;
  message: string;
}

/** Dependency-neutral skill-loading payload retained by generation failures. */
export interface ModelGenerationSkillLoadingEvidence {
  discovered: boolean;
  loaded: boolean;
  toolCalls: Array<{ tool: string; path?: string }>;
}

/** Dependency-neutral provider-usage payload retained by generation failures. */
export interface ModelGenerationTokenUsage {
  input: number;
  output: number;
  total: number;
  cost: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Stable runtime and persistence failure codes exposed to callers and UI surfaces. */
export enum WorkflowErrorCode {
  /** Agent exceeded timeout. */
  AGENT_TIMEOUT = "AGENT_TIMEOUT",
  /** Workflow was aborted by user. */
  WORKFLOW_ABORTED = "WORKFLOW_ABORTED",
  /** Agent limit exceeded. */
  AGENT_LIMIT_EXCEEDED = "AGENT_LIMIT_EXCEEDED",
  /** Token budget exhausted. */
  TOKEN_BUDGET_EXHAUSTED = "TOKEN_BUDGET_EXHAUSTED",
  /**
   * The provider's subscription/usage/quota/rate limit was hit. Distinct from the
   * user's self-imposed TOKEN_BUDGET_EXHAUSTED: a provider limit refills on its own,
   * so the run is checkpointed (paused) and replayed by resume() rather than failed.
   */
  PROVIDER_USAGE_LIMIT = "PROVIDER_USAGE_LIMIT",
  /** Script validation failed. */
  SCRIPT_VALIDATION_ERROR = "SCRIPT_VALIDATION_ERROR",
  /** A schema agent never produced valid structured_output (after repair + extraction). */
  SCHEMA_NONCOMPLIANCE = "SCHEMA_NONCOMPLIANCE",
  /** The child session was cancelled independently of workflow lifecycle controls. */
  AGENT_ABORTED = "AGENT_ABORTED",
  /** A non-schema agent completed without any assistant text output. */
  AGENT_EMPTY_OUTPUT = "AGENT_EMPTY_OUTPUT",
  /**
   * An agent()'s `model`/`tier` spec did not resolve to any known model. Never
   * silently substituted for the session default — resolution is deterministic,
   * so retrying the same spec would fail identically every time.
   */
  MODEL_NOT_FOUND = "MODEL_NOT_FOUND",
  /**
   * A host preSpawnModel policy rejected this agent before createAgentSession.
   * Distinct from MODEL_NOT_FOUND: the model may be available; the policy refused spawn.
   */
  MODEL_SPAWN_REJECTED = "MODEL_SPAWN_REJECTED",
  /** Agent execution failed. */
  AGENT_EXECUTION_ERROR = "AGENT_EXECUTION_ERROR",
  /** Structured transport/connection failure eligible for persistent backoff. */
  AGENT_CONNECTION_FAILURE = "AGENT_CONNECTION_FAILURE",
  /** Run state persistence failed. */
  PERSISTENCE_ERROR = "PERSISTENCE_ERROR",
  /** Unknown error. */
  UNKNOWN = "UNKNOWN",
}

/** Classified workflow failure with recoverability and optional agent/provider context. */
export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  readonly recoverable: boolean;
  readonly agentLabel?: string;
  readonly details?: unknown;
  /** For PROVIDER_USAGE_LIMIT: the provider's human reset hint, e.g. "Resets in ~3h" (verbatim). */
  readonly resetHint?: string;
  /** Safe failure record for same-run manual resume (never raw transcripts). */
  readonly agentFailure?: PersistedAgentFailure;

  constructor(
    message: string,
    code: WorkflowErrorCode,
    options: {
      recoverable?: boolean;
      agentLabel?: string;
      details?: unknown;
      resetHint?: string;
      agentFailure?: PersistedAgentFailure;
    } = {},
  ) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    this.recoverable = options.recoverable ?? false;
    this.agentLabel = options.agentLabel;
    this.details = options.details;
    this.resetHint = options.resetHint;
    this.agentFailure = options.agentFailure;
  }
}

/** Internal control signal used to suspend a run at a durable workflow checkpoint. */
export class WorkflowCheckpointSuspensionError extends Error {
  readonly checkpointId: string;

  constructor(checkpointId: string) {
    super(`workflow checkpoint ${JSON.stringify(checkpointId)} is waiting for a response`);
    this.name = "WorkflowCheckpointSuspensionError";
    this.checkpointId = checkpointId;
  }
}

/** Contract failure that retains every definition or assembly diagnostic. */
export class WorkflowCapabilityContractError extends Error {
  readonly diagnostics: readonly CapabilityErrorDiagnostic[];

  constructor(message: string, diagnostics: readonly CapabilityErrorDiagnostic[]) {
    super(message);
    this.name = "WorkflowCapabilityContractError";
    this.diagnostics = diagnostics;
  }
}

/** Generation failure that retains loading and token evidence for diagnosis. */
export class ModelGenerationError extends Error {
  readonly skillLoadingEvidence: ModelGenerationSkillLoadingEvidence;
  readonly tokenUsage: ModelGenerationTokenUsage;

  constructor(
    message: string,
    skillLoadingEvidence: ModelGenerationSkillLoadingEvidence,
    tokenUsage: ModelGenerationTokenUsage,
  ) {
    super(message);
    this.name = "ModelGenerationError";
    this.skillLoadingEvidence = skillLoadingEvidence;
    this.tokenUsage = tokenUsage;
  }
}

/** Narrow an unknown failure to WorkflowError. */
export function isWorkflowError(error: unknown): error is WorkflowError {
  return error instanceof WorkflowError;
}

/** Report whether an unknown failure is a provider usage-limit checkpoint condition. */
export function isProviderUsageLimit(error: unknown): error is WorkflowError {
  return isWorkflowError(error) && error.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT;
}

/**
 * Detect a provider subscription/usage/quota/rate-limit exhaustion from free-form
 * error text, and extract the provider's human reset hint when present.
 *
 * The pi SDK does NOT throw these — it records them as an assistant message with
 * stopReason "error" and an errorMessage like "Codex usage limit reached (plus
 * plan). Resets in ~3h.". Callers reading message metadata MUST gate on
 * stopReason === "error" before trusting this, so a task whose own output merely
 * mentions "rate limit" is never misclassified. Patterns mirror the SDK's own
 * non-retryable-limit table. Deliberately excludes transient overloaded/5xx
 * errors, which stay recoverable and keep retrying.
 */
export function classifyProviderLimit(text: string | undefined): { matched: boolean; resetHint?: string } {
  if (!text) return { matched: false };
  const matched =
    /usage limit|limit reached|insufficient[_\s]?quota|quota exceeded|exceeded your current quota|out of budget|out of\s+(?:your\s+)?(?:extra|included)\s+usage|available balance|\bquota\b|rate.?limit|too many requests|\b429\b|GoUsageLimitError|FreeUsageLimitError|\bbilling\b/i.test(
      text,
    );
  // "out of (your) extra/included usage" covers Anthropic subscription wording
  // ("You've run out of extra usage"). Deliberately requires extra|included so
  // benign text like "ran out of usage examples" never matches.
  if (!matched) return { matched: false };
  // "Resets in ~3h", "reset at 2026-09-17 13:20:54 +0800", and the pi-ai
  // Codex form "Try again in ~299 min" (audit2 #10 — the extraction must reach
  // the scheduler verbatim; parseResetHintMs understands all three shapes).
  const reset = text.match(/(?:resets?\s+(?:in|at)|try again\s+in)\s+[^.\n]+/i);
  return { matched: true, resetHint: reset?.[0]?.trim() };
}

/** Recognize abort-like Error messages without assuming a provider-specific class. */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\babort(?:ed)?\b/i.test(error.message);
}

/** Recognize timeout-like errors by name or message. */
export function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\btimeout\b/i.test(error.message) || error.name === "TimeoutError";
}

const CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "APICONNECTIONERROR",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
]);

/** Classify a terminal assistant diagnostic, including the SDK's explicit transport failure type. */
export function classifyAssistantDiagnosticFailure(diagnostic: unknown): { code: string } | undefined {
  if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) return undefined;
  const value = diagnostic as { type?: unknown; error?: unknown };
  if (value.type === "provider_transport_failure") {
    return classifyConnectionFailure(value.error) ?? { code: "PROVIDER_TRANSPORT_FAILURE" };
  }
  return classifyConnectionFailure(value.error);
}

/** Classify only structured transport failures (code/name/errno), never prose. */
export function classifyConnectionFailure(error: unknown): { code: string } | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || seen.has(current)) break;
    seen.add(current);
    const value = current as Record<string, unknown>;
    for (const field of ["code", "errno", "name"] as const) {
      let candidate: unknown;
      try {
        candidate = value[field];
      } catch {
        continue;
      }
      if (typeof candidate === "string" && CONNECTION_CODES.has(candidate.toUpperCase())) {
        return { code: candidate };
      }
    }
    try {
      current = value.cause;
    } catch {
      break;
    }
  }
  return undefined;
}

/**
 * Wrap an unknown error into a WorkflowError with appropriate classification.
 */
export function wrapError(error: unknown, context?: { agentLabel?: string }): WorkflowError {
  if (isWorkflowError(error)) return error;

  if (isAbortError(error)) {
    return new WorkflowError(
      error instanceof Error ? error.message : "Workflow was aborted",
      WorkflowErrorCode.WORKFLOW_ABORTED,
      { recoverable: true },
    );
  }

  const connection = classifyConnectionFailure(error);
  if (connection) {
    return new WorkflowError(
      error instanceof Error ? error.message : `Connection failed (${connection.code})`,
      WorkflowErrorCode.AGENT_CONNECTION_FAILURE,
      { recoverable: true, agentLabel: context?.agentLabel, details: { code: connection.code } },
    );
  }

  if (isTimeoutError(error)) {
    return new WorkflowError(
      error instanceof Error ? error.message : "Agent timed out",
      WorkflowErrorCode.AGENT_TIMEOUT,
      { recoverable: true, agentLabel: context?.agentLabel },
    );
  }

  // Defense-in-depth: today the SDK buries provider usage/quota limits in an
  // assistant message (detected in agent.ts), but a future SDK might throw them.
  // Classify a thrown limit here too — recoverable:false so the run checkpoints
  // (paused) instead of being retried into the same wall or silently nulled.
  if (error instanceof Error) {
    const limit = classifyProviderLimit(error.message);
    if (limit.matched) {
      return new WorkflowError(error.message, WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
        recoverable: false,
        agentLabel: context?.agentLabel,
        resetHint: limit.resetHint,
      });
    }
  }

  return new WorkflowError(
    error instanceof Error ? error.message : String(error),
    WorkflowErrorCode.AGENT_EXECUTION_ERROR,
    { recoverable: true, agentLabel: context?.agentLabel, details: error },
  );
}
