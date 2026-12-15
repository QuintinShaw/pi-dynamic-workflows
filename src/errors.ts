/**
 * Workflow-specific error types.
 */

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
  /**
   * The provider rejected the request with an account-balance / payment-required wall
   * (e.g. HTTP 402 Insufficient balance). Unlike PROVIDER_USAGE_LIMIT, an account
   * balance does not refill on a timer, so the run pauses once without auto-resume
   * until the operator tops up and resumes manually.
   */
  PROVIDER_INSUFFICIENT_BALANCE = "PROVIDER_INSUFFICIENT_BALANCE",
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
  /** Provider/model route associated with this failure, when known (e.g. "opencode-go/qwen3.7-plus"). */
  readonly model?: string;
  /** Actionable top-up or billing remedy extracted from a provider balance error, when present. */
  readonly remedy?: string;

  constructor(
    message: string,
    code: WorkflowErrorCode,
    options: {
      recoverable?: boolean;
      agentLabel?: string;
      details?: unknown;
      resetHint?: string;
      model?: string;
      remedy?: string;
    } = {},
  ) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
    this.recoverable = options.recoverable ?? false;
    this.agentLabel = options.agentLabel;
    this.details = options.details;
    this.resetHint = options.resetHint;
    this.model = options.model;
    this.remedy = options.remedy;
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

/** Report whether an unknown failure is a provider insufficient-balance / 402 pause condition. */
export function isProviderInsufficientBalance(error: unknown): error is WorkflowError {
  return isWorkflowError(error) && error.code === WorkflowErrorCode.PROVIDER_INSUFFICIENT_BALANCE;
}

/** Report whether an unknown failure should pause the run as a provider limit/balance checkpoint. */
export function isProviderPauseError(error: unknown): error is WorkflowError {
  return isProviderUsageLimit(error) || isProviderInsufficientBalance(error);
}

/** Classification returned by {@link classifyProviderLimit}. */
export interface ProviderLimitClassification {
  matched: boolean;
  kind?: "usage_limit" | "balance_exhausted";
  resetHint?: string;
  remedy?: string;
}

/**
 * Unwrap an embedded JSON error envelope (e.g. `402 {"error":{"message":"..."}}`)
 * into a clean human-readable message while keeping any leading status prefix.
 */
export function extractProviderErrorMessage(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(braceStart, braceEnd + 1)) as {
        message?: unknown;
        error?: { message?: unknown };
      };
      const inner =
        typeof parsed?.error?.message === "string"
          ? parsed.error.message.trim()
          : typeof parsed?.message === "string"
            ? parsed.message.trim()
            : undefined;
      if (inner) {
        const prefix = trimmed
          .slice(0, braceStart)
          .trim()
          .replace(/[:-]+$/, "")
          .trim();
        if (prefix && !inner.startsWith(prefix)) {
          return `${prefix} ${inner}`;
        }
        return inner;
      }
    } catch {
      // Malformed JSON envelope — fall back to the trimmed raw string.
    }
  }
  return trimmed;
}

/**
 * Extract an actionable top-up / billing remedy clause or URL from a provider
 * insufficient-balance error message, stripping trailing sentence punctuation.
 */
export function extractTopUpRemedy(text: string | undefined): string | undefined {
  const clean = extractProviderErrorMessage(text);
  if (!clean) return undefined;
  const actionClause = clean.match(
    /(?:\b(?:top\s+up|add\s+(?:more\s+)?(?:credits?|funds?|balance)|purchase\s+(?:more\s+)?(?:credits?|funds?|balance)|recharge|please\s+(?:check|update|add)[^.\n]*(?:billing|credits?|balance|payment))\b[^\n]*)/i,
  );
  if (actionClause) {
    // Strip trailing sentence punctuation/delimiters without truncating dots inside URLs.
    const normalized = actionClause[0]
      .trim()
      .replace(/[.!?;,"'\]})]+$/, "")
      .trim();
    if (normalized) return normalized;
  }
  const urlMatch = clean.match(/https?:\/\/[^\s"'<>}\]]+/i);
  if (urlMatch) {
    return urlMatch[0].replace(/[.!?;,"'\])}]+$/, "");
  }
  return undefined;
}

/**
 * Format a clean, single-sentence detail string for an insufficient-balance pause,
 * combining the unwrapped provider message and the extracted top-up remedy
 * without duplicating the remedy clause or leaving raw JSON/double periods.
 */
export function formatInsufficientBalanceDetail(options: { message?: string; remedy?: string }): string {
  const cleanMessage = extractProviderErrorMessage(options.message) ?? "provider reported insufficient balance";
  const action = options.remedy ?? extractTopUpRemedy(cleanMessage) ?? "Top up your provider balance";
  const trimmedCause = cleanMessage.replace(/[.!?]+$/, "");
  if (cleanMessage.toLowerCase().includes(action.toLowerCase())) {
    return trimmedCause;
  }
  return `${trimmedCause}. ${action.replace(/[.!?]+$/, "")}`;
}

const BALANCE_STATUS_402_RE =
  /(?:^|(?:https?:\/\/\S*\s+)?(?:http|status(?:\s*code)?|error|returned|got)\s*[:=]?\s*|:\s+)402\b|\b402\s+(?:payment\s+required|\{|error|insufficient|credit|balance|account)/i;

const BALANCE_EXHAUSTED_PHRASE_RE =
  /\bpayment\s+required\b|\binsufficient[_\s-]?(?:account\s+)?(?:balance|credits?|funds?)\b|\b(?:credit\s+)?balance\s+(?:is\s+)?(?:too\s+low|exhausted|depleted|empty|zero)\b|\bout\s+of\s+(?:credits?|balance|funds?|budget)\b|\b(?:no|zero)\s+(?:remaining\s+)?(?:credits?|balance)\b|\bavailable\s+balance\b|\btop\s+up\b|\b(?:add|purchase)\s+(?:more\s+)?(?:credits?|funds?|balance)\b/i;

const USAGE_LIMIT_RE =
  /usage limit|limit reached|insufficient[_\s]?quota|quota exceeded|exceeded your current quota|out of budget|out of\s+(?:your\s+)?(?:extra|included)\s+usage|\bquota\b|rate.?limit|too many requests|\b429\b|GoUsageLimitError|FreeUsageLimitError|\bbilling\b/i;

/**
 * Detect a provider account-balance wall (HTTP 402 / insufficient balance) or a
 * subscription/usage/quota/rate-limit exhaustion from free-form error text, and
 * extract either the top-up remedy or the provider's human reset hint.
 *
 * The pi SDK does NOT throw these — it records them as an assistant message with
 * stopReason "error" and an errorMessage like "Codex usage limit reached (plus
 * plan). Resets in ~3h." or "402 {...Insufficient balance...}". Callers reading
 * message metadata MUST gate on stopReason === "error" before trusting this, so a
 * task whose own output merely mentions "rate limit" or "402" is never misclassified.
 * Deliberately excludes transient overloaded/5xx errors, which stay recoverable and
 * keep retrying.
 */
export function classifyProviderLimit(text: string | undefined): ProviderLimitClassification {
  if (!text) return { matched: false };
  const unwrapped = extractProviderErrorMessage(text) ?? text;
  if (BALANCE_STATUS_402_RE.test(text) || BALANCE_EXHAUSTED_PHRASE_RE.test(unwrapped)) {
    return {
      matched: true,
      kind: "balance_exhausted",
      remedy: extractTopUpRemedy(unwrapped),
    };
  }
  const matched = USAGE_LIMIT_RE.test(unwrapped);
  // "out of (your) extra/included usage" covers Anthropic subscription wording
  // ("You've run out of extra usage"). Deliberately requires extra|included so
  // benign text like "ran out of usage examples" never matches.
  if (!matched) return { matched: false };
  // "Resets in ~3h", "reset at 2026-09-17 13:20:54 +0800", and the pi-ai
  // Codex form "Try again in ~299 min" (audit2 #10 — the extraction must reach
  // the scheduler verbatim; parseResetHintMs understands all three shapes).
  const reset = unwrapped.match(/(?:resets?\s+(?:in|at)|try again\s+in)\s+[^.\n]+/i);
  return { matched: true, kind: "usage_limit", resetHint: reset?.[0]?.trim() };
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

/**
 * Wrap an unknown error into a WorkflowError with appropriate classification.
 */
export function wrapError(error: unknown, context?: { agentLabel?: string; model?: string }): WorkflowError {
  if (isWorkflowError(error)) return error;

  if (isAbortError(error)) {
    return new WorkflowError(
      error instanceof Error ? error.message : "Workflow was aborted",
      WorkflowErrorCode.WORKFLOW_ABORTED,
      { recoverable: true },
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
      if (limit.kind === "balance_exhausted") {
        return new WorkflowError(error.message, WorkflowErrorCode.PROVIDER_INSUFFICIENT_BALANCE, {
          recoverable: false,
          agentLabel: context?.agentLabel,
          model: context?.model,
          remedy: limit.remedy,
        });
      }
      return new WorkflowError(error.message, WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
        recoverable: false,
        agentLabel: context?.agentLabel,
        model: context?.model,
        resetHint: limit.resetHint,
      });
    }
  }

  return new WorkflowError(
    error instanceof Error ? error.message : String(error),
    WorkflowErrorCode.AGENT_EXECUTION_ERROR,
    { recoverable: true, agentLabel: context?.agentLabel, model: context?.model, details: error },
  );
}
