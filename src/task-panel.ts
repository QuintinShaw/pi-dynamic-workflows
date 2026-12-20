/**
 * Background-run UX, mirroring Claude Code:
 *  - A live task panel below the input lists in-progress runs while you keep working.
 *    It is informational; run /workflows to open the full navigator.
 *  - When a background run finishes, its result is delivered back into the
 *    conversation so the paused task continues with the outcome.
 */

import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { AgentSession, type ExtensionAPI, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import packageJson from "../package.json" with { type: "json" };
import {
  type ActiveStreamingWaiter,
  acquireDeliveryState,
  type CaptureMethodRecord,
  DEFAULT_STREAMING_ACK_TIMEOUT_MS,
  type DeliveryRetry,
  type DeliverySend,
  type RecoveryContext,
  type SessionDeliveryEndpoint,
  type StealCandidate,
} from "./delivery-state.js";
import {
  aggregateAgentUsage,
  fmtCost,
  fmtTokenSegment,
  shorten,
  statusIcon,
  tokenFigures,
  type WorkflowAgentSnapshot,
  type WorkflowSnapshot,
} from "./display.js";
import { extractProviderErrorMessage, formatInsufficientBalanceDetail } from "./errors.js";
import type { PendingDeliveryMarker, PersistedRunState } from "./run-persistence.js";
import { runSummary } from "./run-record-store.js";
import type { ManagedRun, WorkflowManager } from "./workflow-manager.js";
import type { WorkflowStorage } from "./workflow-saved.js";
import type { WorkflowSettings } from "./workflow-settings.js";
import { shortModel } from "./workflow-ui.js";

// `tokenUsage` is included so the detailed panel's live token/s counter refreshes
// as tokens accrue (not only on agent start/end). It is harmless in compact mode —
// it redraws identical content.
const RUN_EVENTS = [
  "agentStart",
  "agentModel",
  "agentEnd",
  "phase",
  "log",
  "tokenUsage",
  "complete",
  "error",
  "stopped",
  "paused",
  "resumed",
];
/** Events after which a run is gone and its token-rate samples can be dropped. */
const RUN_END_EVENTS = ["complete", "error", "stopped"] as const;

export interface TaskPanelOptions {
  storage?: WorkflowStorage;
  cwd?: string;
  /**
   * Live settings loader. When provided, the panel reads it fresh (with a short
   * TTL cache) on each render so `/workflows-progress` takes effect without a
   * restart. Omitted in tests / minimal hosts → always compact.
   */
  loadSettings?: () => WorkflowSettings;
}

/** Default cap on the JSON-dump fallback in a delivered result summary. Overridable
 *  via the `deliveredResultMaxChars` setting in ~/.pi/workflows/settings.json. */
const DEFAULT_DELIVERED_MAX_CHARS = 400;

/** Human-readable byte size for the dropped-tail hint: 512 B, 3.2 KB, 1.4 MB. */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Pick a clean human-readable summary from a workflow result, in order of
 * preference: a `verdict`/`report`/`summary`/`synthesis` string field, a bare
 * string result, else a JSON dump capped at `maxChars`. When the dump is truncated the
 * dropped size is reported (the full result is still reachable via the pointer
 * that {@link deliverText} appends).
 */
function summarizeResult(result: unknown, maxChars: number = DEFAULT_DELIVERED_MAX_CHARS): string {
  if (typeof result === "string") return result;
  if (result == null) return "null";
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    // `synthesis` is what the built-in multi-perspective workflow returns.
    for (const key of ["verdict", "report", "summary", "synthesis"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) return val;
    }
  }
  const json = JSON.stringify(result, null, 2);
  if (json.length <= maxChars) return json;
  // Slice once (the kept head); derive the dropped size by byte-length subtraction
  // so we don't also allocate the (potentially large) truncated tail to measure it.
  const kept = json.slice(0, maxChars);
  const droppedBytes = Buffer.byteLength(json, "utf8") - Buffer.byteLength(kept, "utf8");
  return `${kept}\n…(truncated ${formatBytes(droppedBytes)})`;
}

function fitLine(line: string, width?: number): string {
  if (typeof width !== "number" || !Number.isFinite(width)) return line;
  const maxWidth = Math.max(0, Math.floor(width));
  if (visibleWidth(line) <= maxWidth) return line;
  return truncateToWidth(line, maxWidth);
}

export function deliverText(run: ManagedRun, opts: { resultPath?: string; maxChars?: number } = {}): string {
  const summary = summarizeResult(run.result?.result, opts.maxChars);
  const tu = run.result?.tokenUsage;
  const cost = tu?.cost ? ` · ${fmtCost(tu.cost)}` : "";
  const segment = fmtTokenSegment(tokenFigures(tu), fmtTokensShort);
  const tokens = `${segment ? ` · ${segment}` : ""}${cost}`;
  const agents = run.result?.agentCount ?? run.snapshot.agentCount;
  const duration = run.result?.durationMs ? ` · ${(run.result.durationMs / 1000).toFixed(1)}s` : "";
  const lines = [
    `✓ Background workflow "${run.snapshot.name}" finished (${agents} agents${tokens}${duration}).`,
    "",
    summary,
  ];
  if (run.result?.warnings?.length) lines.push("", ...run.result.warnings);
  // Always point at the full persisted result so the tail is never lost — even when
  // the summary above is a complete verdict/summary field or an untruncated dump.
  if (opts.resultPath) lines.push("", `↳ Full result: ${opts.resultPath}`);
  return lines.join("\n");
}

/** Absolute path to a run's persisted result JSON. Undefined if the persistence
 *  layer can't be resolved — delivery must never throw in the complete handler. */
function persistedResultPath(manager: WorkflowManager, runId: string, result?: unknown): string | undefined {
  try {
    const persistence = manager.getPersistence();
    return persistence.exportResult
      ? persistence.exportResult(runId, result)
      : join(persistence.getRunsDir(), `${runId}.json`);
  } catch {
    return undefined;
  }
}

/** Delivered JSON-dump truncation threshold from settings (already normalized),
 *  defaulting to 400 when unset or unreadable. */
function deliveredMaxChars(opts: { loadSettings?: () => WorkflowSettings }): number {
  try {
    return opts.loadSettings?.().deliveredResultMaxChars ?? DEFAULT_DELIVERED_MAX_CHARS;
  } catch {
    return DEFAULT_DELIVERED_MAX_CHARS;
  }
}

/**
 * Session-routed background result delivery.
 *
 * Root cause (#147): pi-coding-agent's ExtensionRunner.bindCore() writes
 * `runtime.sendMessage` on a shared runtime object (last-bindCore-wins). Calling
 * `pi.sendMessage` at completion time therefore delivers into whichever session
 * was constructed last — not the session that started the workflow. #143 only
 * covered same-manager session *replacement*; parallel sibling sessions steal
 * the route without any shutdown on the origin.
 *
 * Fix: process-wide endpoint registry keyed by sessionId. Each session_start
 * registers a session-stable send captured from the *host* AgentSession's
 * sendCustomMessage (returns a real Promise — unlike actions.sendMessage
 * which is void and swallows rejects). Completions resolve `run.sessionId`,
 * persist a pending marker first, then deliver only via that session's
 * endpoint. Clear the marker only after the send Promise settles successfully.
 * Missing/suspended endpoint or non-thenable send → leave pending (fail
 * closed). Never fall back to shared `pi.sendMessage` / runtime.sendMessage,
 * and never ACK on a durable append (that writes history without triggerTurn).
 */

// Acquire at evaluation time: an incompatible protocol must fail before manager claim.
const deliveryState = acquireDeliveryState(AgentSession);
const OWNER_VERSION = packageJson.version;
const {
  sessionEndpoints,
  boundSessionSends,
  inFlightDeliveries,
  activeStreamingWaiters,
  deliveryRetries,
  deliveredAwaitingClear,
  probedSessionIds,
} = deliveryState;

function ownsManager(manager: WorkflowManager): boolean {
  return deliveryState.managerVersions.get(manager) === OWNER_VERSION;
}

function claimDeliveryManager(manager: WorkflowManager): void {
  const owner = deliveryState.managerVersions.get(manager);
  if (owner && owner !== OWNER_VERSION) {
    throw new Error(
      "Workflow delivery cannot adopt a manager from a different package version; restart or use journal recovery.",
    );
  }
  deliveryState.managerVersions.set(manager, OWNER_VERSION);
}

function currentSender(sessionId: string): DeliverySend | undefined {
  return deliveryState.senderVersions.get(sessionId) === OWNER_VERSION ? boundSessionSends.get(sessionId) : undefined;
}

function warnDelivery(sessionId: string | undefined, message: string): void {
  const endpoint = sessionId ? sessionEndpoints.get(sessionId) : undefined;
  if (!endpoint || endpoint.warned || !endpoint.reportWarning) return;
  endpoint.warned = true;
  try {
    endpoint.reportWarning(message);
  } catch {
    // Diagnostics must never affect delivery or write raw stderr over the TUI.
  }
}

const DELIVERY_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

/**
 * Custom type for the session bind probe (see probeHostSessionSend). Sent
 * through pi.sendMessage ONLY so the sendCustomMessage capture patch can
 * identify the live host session. Capture-only: the patched sendCustomMessage
 * swallows probe messages — nothing is appended, persisted, or turned.
 */
export const DELIVERY_PROBE_CUSTOM_TYPE = "workflow-delivery-probe";
export const WORKFLOW_RESULT_TYPE = "workflow-result";

/**
 * Quiet hosts (omp never sends custom messages itself) never trip the
 * AgentSession.prototype patch, so no thenable send is ever captured. One
 * capture-only probe through pi.sendMessage forces it: the host's void wrapper
 * calls the live session's sendCustomMessage synchronously, the prototype patch
 * captures the receiver (never forwarding the probe), and boundSessionSends is
 * populated by the time this returns.
 *
 * Retry-correct: the session is marked probed only when the probe actually
 * captured a send. A host whose pi.sendMessage throws (e.g. "Extension runtime
 * not initialized" during early startup) stays unmarked, so the next
 * bindSessionDelivery probes again instead of being permanently silent.
 */
function probeHostSessionSend(pi: ExtensionAPI, sessionId: string): void {
  if (probedSessionIds.has(sessionId) && currentSender(sessionId)) return;
  try {
    pi.sendMessage({ customType: DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false }, { triggerTurn: false });
  } catch {
    // Probe is best-effort; bind stays fail-closed without a captured send.
    // Not marked probed — the next bindSessionDelivery retries.
    return;
  }
  if (currentSender(sessionId)) probedSessionIds.add(sessionId);
}

/** Bind delivery capture to the host loader's class, not a sibling SDK peer. */
export function installHostSessionCapture(sessionClass: typeof AgentSession): void {
  deliveryState.hostAgentSession = sessionClass;
  patchAgentSessionCapture();
}

function hostSessionIdToSteal(session: StealCandidate, probe?: boolean): string | undefined {
  const sm = session.sessionManager;
  if (!sm) return undefined;
  try {
    const name = sm.getSessionName?.();
    if (typeof name === "string" && name.startsWith("workflow:")) return undefined;
  } catch {
    // getSessionName unavailable — keep evaluating
  }
  if (typeof session.sendCustomMessage !== "function") return undefined;
  const sid = sm.getSessionId?.();
  // Explicitly disabled persistence cannot produce the durable delivery ACK.
  // This applies even to a probe; lazy on-disk creation is a different state.
  try {
    if (sm.persist === false || (typeof sm.isPersisted === "function" && !sm.isPersisted())) return undefined;
  } catch {
    return undefined;
  }
  // A probe is sent only through the pi.sendMessage of the session running
  // this extension, so it cannot reach a foreign or child session. Bypass the
  // noExtensions flag because hosts started with `--no-extensions -e <path>`
  // still load this extension explicitly. Also bypass the on-disk check because
  // omp print-mode hosts persist lazily after session_start (#109).
  if (!probe) {
    if (session._resourceLoader?.noExtensions === true) return undefined;
    try {
      if (typeof sm.isPersisted === "function") {
        if (!sm.isPersisted()) return undefined;
      } else if (typeof sm.isSessionOnDisk === "function") {
        if (!sm.isSessionOnDisk()) return undefined;
      } else if (sm.persist !== true) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }
  return sid;
}

function deliveryIdFromDetails(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const deliveryId = (details as { deliveryId?: unknown }).deliveryId;
  return typeof deliveryId === "string" && deliveryId ? deliveryId : undefined;
}

/** Scan the SDK's JSONL record without allocating the entire session history. */
export function sessionFileContainsEntry(path: string, entry: object): boolean {
  const needle = Buffer.from(`\n${JSON.stringify(entry)}\n`);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    // Incremental scan (audit2 #29): the session file is append-only and the
    // delivery-ACK path re-scans it per check — resume from the last scanned
    // offset (with a needle-length overlap) instead of offset 0. On a tail
    // miss, fall back to one head scan: an entry can precede the cached offset
    // when two deliveries interleave.
    // - needle.length (NOT needle.length-1): the cached offset is one past
    // the last scanned byte and a needle straddling it can start at offset-1,
    // so the tail window must span needle.length bytes from resumeFrom. One
    // byte narrower and a repeat check for an already-present entry always
    // misses the tail and degenerates to a full head scan (r1 M1). An entry
    // followed by later writes still falls back to one head scan — acceptable.
    const resumeFrom = Math.max(0, (sessionScanOffsets.get(path) ?? 0) - needle.length);
    const foundInTail = scanRegion(fd, needle, resumeFrom);
    const end = lseekEnd(fd);
    rememberScanOffset(path, end);
    if (foundInTail) return true;
    if (resumeFrom > 0) return scanRegion(fd, needle, 0, resumeFrom + needle.length - 1);
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Last fully-scanned byte offset per session file (append-only). Bounded:
 * one entry per touched session file; LRU-evicted past 128 (delete+set on
 * every hit keeps the ACK hot path's entries resident). */
const sessionScanOffsets = new Map<string, number>();
const SESSION_SCAN_OFFSETS_CAP = 128;

function rememberScanOffset(path: string, end: number): void {
  sessionScanOffsets.delete(path);
  sessionScanOffsets.set(path, end);
  if (sessionScanOffsets.size > SESSION_SCAN_OFFSETS_CAP) {
    const oldest = sessionScanOffsets.keys().next().value;
    if (oldest !== undefined) sessionScanOffsets.delete(oldest);
  }
}

function lseekEnd(fd: number): number {
  try {
    return fstatSync(fd).size;
  } catch {
    return 0;
  }
}

function scanRegion(fd: number, needle: Buffer, start: number, end?: number): boolean {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let position = start;
  let tail: Buffer = Buffer.alloc(0);
  for (;;) {
    const budget = end === undefined ? chunk.length : Math.min(chunk.length, end - position);
    if (budget <= 0) return false;
    const count = readSync(fd, chunk, 0, budget, position);
    if (count === 0) return false;
    position += count;
    const window = Buffer.concat([tail, chunk.subarray(0, count)]);
    if (window.indexOf(needle) !== -1) return true;
    tail = window.subarray(Math.max(0, window.length - needle.length + 1));
  }
}

function sessionHasDelivery(session: StealCandidate, deliveryId: string): boolean | undefined {
  const sm = session.sessionManager;
  if (typeof sm?.getBranch !== "function" || typeof sm.getSessionFile !== "function") return undefined;
  try {
    const entries = sm
      .getBranch()
      .filter(
        (entry) =>
          typeof entry.id === "string" &&
          entry.type === "custom_message" &&
          entry.customType === WORKFLOW_RESULT_TYPE &&
          deliveryIdFromDetails(entry.details) === deliveryId,
      );
    const file = sm.getSessionFile();
    // getEntries includes abandoned branches; even getBranch can contain a
    // memory-only entry after a failed/lazy persist. Neither alone is an ACK.
    return !!file && entries.some((entry) => sessionFileContainsEntry(file, entry));
  } catch {
    return undefined;
  }
}

function captureHostSessionSend(session: StealCandidate, probe?: boolean): void {
  const sid = hostSessionIdToSteal(session, probe);
  const send = session.sendCustomMessage;
  if (!sid || typeof send !== "function") return;

  deliveryState.senderVersions.set(sid, OWNER_VERSION);
  boundSessionSends.set(sid, (message, options) => {
    const deliveryId = deliveryIdFromDetails(message.details);
    if (deliveryId && sessionHasDelivery(session, deliveryId) === true) return Promise.resolve();

    if (!deliveryId) {
      return send.call(session, message, options);
    }
    if (typeof session.subscribe !== "function" || sessionHasDelivery(session, deliveryId) === undefined) {
      return Promise.reject(new Error("host cannot confirm workflow result delivery"));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let started = false;
      let waitingForIdle = false;
      let unsubscribe = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        activeStreamingWaiters.delete(waiterRecord);
        unsubscribe();
        if (error) reject(error);
        else resolve();
      };

      const waiterRecord: ActiveStreamingWaiter = {
        sessionId: sid,
        deliveryId,
        hasStarted: () => started,
        cancel: (err) => finish(err),
      };
      activeStreamingWaiters.add(waiterRecord);

      if (deliveryState.streamingAckTimeoutMs > 0) {
        timer = setTimeout(() => {
          queueMicrotask(() => {
            if (settled) return;
            if (sessionHasDelivery(session, deliveryId) === true) finish();
            // No host queue item exists before start, so a retry is safe. Once
            // started, never infer non-delivery from elapsed time.
            else if (!started) finish(new Error("timed out waiting for an idle host"));
          });
        }, deliveryState.streamingAckTimeoutMs);
        timer.unref?.();
      }

      unsubscribe =
        session.subscribe?.((event) => {
          if (event.type === "message_end") {
            // A fresh session may flush the input only when its first assistant
            // message completes. Recheck disk, not just the custom input event.
            queueMicrotask(() => {
              if (settled) return;
              const persisted = sessionHasDelivery(session, deliveryId);
              if (persisted === true) finish();
              // A persistence failure is not proof that a started prompt was
              // cancelled. Its send promise remains the failure boundary.
            });
            return;
          }

          if (event.type === "agent_settled" || event.type === "compaction_end") {
            // An unrelated queue_update only describes user text; it cannot
            // establish ownership or consumption of a custom follow-up.
            queueMicrotask(startWhenIdle);
          }
        }) ?? (() => {});

      function startWhenIdle() {
        if (!deliveryId || !send) return;
        if (settled || started) return;
        if (session.isStreaming || session.isIdle === false) {
          if (!waitingForIdle && typeof session.waitForIdle === "function") {
            waitingForIdle = true;
            void session.waitForIdle().then(() => {
              waitingForIdle = false;
              startWhenIdle();
            }, finish);
          }
          return;
        }
        if (session.sessionManager?.getSessionId?.() !== sid) {
          finish(new Error("host session identity changed before delivery"));
          return;
        }
        if (sessionHasDelivery(session, deliveryId) === true) {
          finish();
          return;
        }
        // No await between idle inspection and send: this path never installs
        // a custom message in the host's unobservable follow-up queue.
        started = true;
        if (timer) clearTimeout(timer);
        try {
          const pending = send.call(session, message, options);
          if (pending == null || typeof (pending as { then?: unknown }).then !== "function") {
            finish(new Error("workflow result send did not return a thenable"));
            return;
          }
          Promise.resolve(pending).then(
            () =>
              finish(
                sessionHasDelivery(session, deliveryId) === true
                  ? undefined
                  : new Error("host send settled without persisting workflow result"),
              ),
            (error) => finish(sessionHasDelivery(session, deliveryId) === true ? undefined : error),
          );
        } catch (error) {
          finish(error);
        }
      }
      startWhenIdle();
    });
  });
}

/**
 * Capture a Promise-returning send from the *host* AgentSession. bindCore's
 * `actions.sendMessage` is fire-and-forget (void + swallowed reject) and must
 * not be treated as an ACK channel. Child sessions never enter the map.
 */
function patchAgentSessionCapture(): void {
  try {
    const proto = deliveryState.hostAgentSession.prototype as unknown as StealCandidate;
    let records = deliveryState.prototypePatches.get(proto);
    if (!records) {
      records = {};
      deliveryState.prototypePatches.set(proto, records);
    }
    for (const method of ["sendCustomMessage", "_bindExtensionCore"] as const) {
      const original = proto[method];
      if (typeof original !== "function") continue;
      // Reuse owned inherited wrappers too. Never unwrap or overwrite a third-party patch.
      const previous = records[method] ?? deliveryState.ownedWrappers.get(original);
      if (previous) {
        previous.ownerVersion = OWNER_VERSION;
        previous.capture = captureHostSessionSend;
        records[method] = previous;
        continue;
      }
      const record: CaptureMethodRecord = {
        ownerVersion: OWNER_VERSION,
        capture: captureHostSessionSend,
        original,
        wrapper: original,
      };
      if (method === "sendCustomMessage") {
        const send = original as DeliverySend;
        const wrapper: DeliverySend = function (this: StealCandidate, message, options) {
          const isProbe = message?.customType === DELIVERY_PROBE_CUSTOM_TYPE;
          try {
            record.capture(this, isProbe);
          } catch {
            /* capture cannot break the host */
          }
          if (isProbe) return Promise.resolve();
          return send.call(this, message, options);
        };
        record.wrapper = wrapper;
        proto.sendCustomMessage = wrapper;
      } else {
        const bind = original as NonNullable<StealCandidate["_bindExtensionCore"]>;
        const wrapper = function (this: StealCandidate, ...args: unknown[]) {
          try {
            record.capture(this, false);
          } catch {
            /* capture cannot break construction */
          }
          return bind.apply(this, args);
        };
        record.wrapper = wrapper;
        proto._bindExtensionCore = wrapper;
      }
      records[method] = record;
      deliveryState.ownedWrappers.set(record.wrapper, record);
    }
  } catch {
    // An unavailable host capture seam must leave delivery fail-closed.
  }
}

export const WORKFLOW_LIFECYCLE_EVENT = "pi-dynamic-workflows:lifecycle";

export interface WorkflowLifecycleEvent {
  status: "started" | "resumed" | "paused" | "completed" | "failed" | "stopped";
  runId: string;
  name: string;
  sessionId?: string;
}

type DeliveryManager = WorkflowManager & {
  __deliveryInstalled?: boolean;
  __lifecycleEventInstalled?: boolean;
  __lifecycleEventEmitter?: (data: WorkflowLifecycleEvent) => void;
  /** Last loadSettings seen on install — used when binding endpoints. */
  __deliveryLoadSettings?: () => WorkflowSettings;
};

function deliveryManager(manager: WorkflowManager): DeliveryManager {
  return manager as DeliveryManager;
}

function resolveDeliverySessionId(run: ManagedRun, manager: WorkflowManager): string | undefined {
  // Originating run wins; manager binding is legacy fallback only when the run
  // predates per-run sessionId. Never invent a session.
  return run.sessionId ?? manager.getSessionId?.();
}

function sameDelivery(a: PendingDeliveryMarker | undefined, b: PendingDeliveryMarker): boolean {
  return a?.kind === b.kind && (a.kind !== "text" || (b.kind === "text" && a.text === b.text));
}

function markerWithId(marker: PendingDeliveryMarker, existing?: PendingDeliveryMarker): PendingDeliveryMarker {
  const deliveryId = sameDelivery(existing, marker) ? existing?.deliveryId : undefined;
  return { ...marker, deliveryId: deliveryId ?? marker.deliveryId ?? randomUUID() };
}

function markRunPending(run: ManagedRun, marker: PendingDeliveryMarker): PendingDeliveryMarker {
  const identified = markerWithId(marker, run.pendingDelivery);
  if (run.pendingDelivery?.deliveryId !== identified.deliveryId) deliveredAwaitingClear.delete(run.runId);
  run.pendingDelivery = identified;
  return identified;
}

type ClearPendingResult = "cleared" | "stale" | "failed";

function clearRunPending(
  manager: WorkflowManager,
  runId: string,
  deliveryId: string,
  run?: ManagedRun,
): ClearPendingResult {
  // Clear disk first. If that fails, retain the live marker so the delivered
  // message remains visible to the bounded clear retry instead of being lost.
  try {
    const live = run ?? manager.getRun(runId);
    if (live?.pendingDelivery?.deliveryId && live.pendingDelivery.deliveryId !== deliveryId) return "stale";

    const persistence = manager.getPersistence?.();
    if (persistence) {
      if (persistence.updateMetadata) {
        if (!persistence.updateMetadata(runId, { pendingDelivery: undefined }, deliveryId)) {
          if (!persistence.loadPreview?.(runId)) throw new Error("persisted run disappeared before delivery ACK");
          return "stale";
        }
      } else {
        const state = persistence.load(runId);
        if (!state) throw new Error("persisted run disappeared before delivery ACK");
        if (state.pendingDelivery?.deliveryId && state.pendingDelivery.deliveryId !== deliveryId) return "stale";
        if (state.pendingDelivery) {
          const { pendingDelivery: _drop, ...rest } = state;
          persistence.save(rest as PersistedRunState);
        }
      }
    }
    if (live) live.pendingDelivery = undefined;
    return "cleared";
  } catch {
    warnDelivery(
      run?.sessionId ?? manager.getSessionId?.(),
      `Workflow ${runId}: result delivered, but its pending marker could not be cleared.`,
    );
    return "failed";
  }
}

function persistRunPending(manager: WorkflowManager, run: ManagedRun): boolean {
  try {
    // Prefer merging into an existing on-disk record so we don't clobber the
    // manager's richer write that follows the complete/error emit. When no
    // record exists yet (complete fires before manager.persistRun), seed a
    // minimal marker-bearing record; the subsequent manager write overwrites.
    const persistence = manager.getPersistence?.();
    if (!persistence) return true;
    const previewState = persistence.loadPreview?.(run.runId);
    if (
      previewState &&
      run.pendingDelivery?.deliveryId &&
      previewState.sessionId === run.sessionId &&
      previewState.pendingDelivery?.deliveryId === run.pendingDelivery.deliveryId &&
      previewState.pendingDelivery?.kind === run.pendingDelivery.kind
    ) {
      return true;
    }
    if (persistence.updateMetadata?.(run.runId, { pendingDelivery: run.pendingDelivery, sessionId: run.sessionId }))
      return true;
    const existing = persistence.load(run.runId);
    if (existing) {
      persistence.save({ ...existing, pendingDelivery: run.pendingDelivery, sessionId: run.sessionId });
      return true;
    }
    if (run.pendingDelivery) {
      persistence.save({
        runId: run.runId,
        workflowName: run.snapshot.name,
        script: run.script ?? "",
        sessionId: run.sessionId,
        status: run.status,
        phases: run.snapshot.phases ?? [],
        agents: [],
        logs: run.snapshot.logs ?? [],
        result: run.result?.result,
        tokenUsage: run.result?.tokenUsage ?? run.snapshot.tokenUsage,
        durationMs: run.result?.durationMs,
        startedAt: run.startedAt?.toISOString?.() ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pendingDelivery: run.pendingDelivery,
      });
    }
    return true;
  } catch {
    warnDelivery(
      run.sessionId,
      `Workflow ${run.runId}: delivery deferred because its pending marker could not be saved.`,
    );
    return false;
  }
}

function contentForPending(
  manager: WorkflowManager,
  runId: string,
  marker: PendingDeliveryMarker,
  loadSettings?: () => WorkflowSettings,
  run?: ManagedRun,
  persisted?: PersistedRunState,
): string | undefined {
  if (marker.kind === "text") return marker.text;
  // complete — recompute from live run or disk so we never store the body twice
  if (run) {
    return deliverText(run, {
      resultPath: persistedResultPath(manager, runId, run.result?.result),
      maxChars: deliveredMaxChars({ loadSettings }),
    });
  }
  if (persisted) {
    return deliverText(
      {
        snapshot: { name: persisted.workflowName, agentCount: persisted.agents?.length ?? 0 },
        result: {
          result: persisted.result,
          tokenUsage: persisted.tokenUsage,
          agentCount: persisted.agents?.length ?? 0,
          durationMs: persisted.durationMs,
          warnings: persisted.warnings,
        },
      } as ManagedRun,
      {
        resultPath: persistedResultPath(manager, runId, persisted.result),
        maxChars: deliveredMaxChars({ loadSettings }),
      },
    );
  }
  return undefined;
}

/**
 * Attempt session-routed delivery. Resolves true only after a thenable
 * host sendCustomMessage / stableSend settles on a live endpoint. Void /
 * fire-and-forget sends and durable appends are NOT success (append writes
 * history without triggerTurn). Does not clear pending markers.
 */
function tryDeliverEndpoint(endpoint: SessionDeliveryEndpoint, content: string, deliveryId: string): Promise<boolean> {
  if (endpoint.suspended) return Promise.resolve(false);
  if (endpoint.sessionId && sessionEndpoints.get(endpoint.sessionId) !== endpoint) {
    // Stale endpoint object after rebind/drop.
    return Promise.resolve(false);
  }

  // Only a thenable session-stable send (host sendCustomMessage) may ACK.
  if (typeof endpoint.send === "function") {
    try {
      const ret = endpoint.send(
        { customType: WORKFLOW_RESULT_TYPE, content, display: true, details: { deliveryId } },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      if (ret != null && typeof (ret as { then?: unknown }).then === "function") {
        const startedGeneration = endpoint.generation;
        const sessionId = endpoint.sessionId;
        return Promise.resolve(ret).then(
          () => {
            const current = sessionEndpoints.get(sessionId);
            // Succeeded under this or a newer live endpoint for the same session.
            return !!current && !current.suspended;
          },
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            warnDelivery(sessionId, `Workflow result remains pending: ${msg}`);
            const current = sessionEndpoints.get(sessionId);
            // If a newer generation already bound, caller may re-flush; signal failure.
            if (current && current.generation !== startedGeneration && !current.suspended) {
              // Return false so disk marker stays; flush path retries.
            }
            return false;
          },
        );
      }
      // Non-thenable send (void fire-and-forget) — do not trust as ACK.
      warnDelivery(
        endpoint.sessionId,
        `[workflow-delivery] send for session ${endpoint.sessionId} did not return a thenable; ` +
          "not treating as delivered (fail closed).",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnDelivery(endpoint.sessionId, `Workflow result remains pending: ${msg}`);
      return Promise.resolve(false);
    }
  }

  return Promise.resolve(false);
}

function cancelDeliveryRetry(runId: string): void {
  const retry = deliveryRetries.get(runId);
  if (retry?.timer) clearTimeout(retry.timer);
  deliveryRetries.delete(runId);
}

function cancelSessionDeliveryState(sessionId: string): void {
  for (const [runId, retry] of deliveryRetries) {
    if (retry.sessionId === sessionId) cancelDeliveryRetry(runId);
  }
  for (const [runId, delivered] of deliveredAwaitingClear) {
    if (delivered.sessionId === sessionId) deliveredAwaitingClear.delete(runId);
  }
}

function scheduleDeliveryRetry(manager: WorkflowManager, runId: string, sessionId: string, generation: number): void {
  const current = deliveryRetries.get(runId);
  if (current?.timer && current.generation === generation && current.endpoint === sessionEndpoints.get(sessionId))
    return;
  const attempt = current && current.endpoint === sessionEndpoints.get(sessionId) ? current.attempt : 0;
  if (attempt >= DELIVERY_RETRY_DELAYS_MS.length) {
    warnDelivery(
      sessionId,
      `Workflow ${runId}: result remains pending after delivery retries. Open /workflows to inspect it.`,
    );
    return;
  }

  const endpoint = sessionEndpoints.get(sessionId);
  if (!endpoint || endpoint.ownerVersion !== OWNER_VERSION || !ownsManager(manager)) return;
  const retry: DeliveryRetry = { attempt: attempt + 1, generation, sessionId, endpoint, ownerVersion: OWNER_VERSION };
  retry.timer = setTimeout(() => {
    retry.timer = undefined;
    if (deliveryRetries.get(runId) !== retry) return;
    const endpoint = sessionEndpoints.get(sessionId);
    if (!endpoint || endpoint !== retry.endpoint || endpoint.suspended || endpoint.generation !== generation) return;
    endpoint.flushPending(runId);
  }, DELIVERY_RETRY_DELAYS_MS[attempt]);
  retry.timer.unref?.();
  deliveryRetries.set(runId, retry);
}

function releaseDelivery(runId: string, token: number): void {
  if (inFlightDeliveries.get(runId)?.token === token) inFlightDeliveries.delete(runId);
}

function deliverAndAck(
  manager: WorkflowManager,
  runId: string,
  sessionId: string,
  content: string,
  deliveryId: string,
  run?: ManagedRun,
): void {
  if (inFlightDeliveries.has(runId)) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (!endpoint) {
    return;
  }
  if (endpoint.suspended) {
    return;
  }
  if (endpoint.ownerVersion !== OWNER_VERSION) {
    queueMicrotask(() => sessionEndpoints.get(sessionId)?.flushPending(runId));
    return;
  }
  if (!ownsManager(manager)) return;
  if (endpoint.sessionId !== sessionId) {
    warnDelivery(
      sessionId,
      `[workflow-delivery] delivery for ${runId} deferred: endpoint sessionId ${endpoint.sessionId} !== ${sessionId}`,
    );
    return;
  }

  const delivered = deliveredAwaitingClear.get(runId);
  if (
    delivered?.deliveryId === deliveryId &&
    delivered.sessionId === sessionId &&
    delivered.generation === endpoint.generation &&
    delivered.endpoint === endpoint
  ) {
    const clear = clearRunPending(manager, runId, deliveryId, run ?? manager.getRun?.(runId));
    if (clear !== "failed") {
      deliveredAwaitingClear.delete(runId);
      cancelDeliveryRetry(runId);
    } else {
      scheduleDeliveryRetry(manager, runId, sessionId, endpoint.generation);
    }
    return;
  }

  // Fail-closed (no send): keep the run pending on disk with NO lock, so a
  // synchronous re-bind + flush (e.g. probe retry on the next session_start)
  // is not locked out by a microtask that has not run yet.
  if (typeof endpoint.send !== "function") {
    warnDelivery(
      sessionId,
      `[workflow-delivery] delivery for ${runId} deferred: endpoint for session ${sessionId} has no thenable send function`,
    );
    return;
  }

  const token = ++deliveryState.inFlightSeq;
  inFlightDeliveries.set(runId, { token, sessionId, endpoint, ownerVersion: OWNER_VERSION });
  const startedGeneration = endpoint.generation;
  void tryDeliverEndpoint(endpoint, content, deliveryId)
    .then((ok) => {
      if (ok) {
        cancelDeliveryRetry(runId);
        const current = sessionEndpoints.get(sessionId);
        if (!current || current.suspended || current.generation !== startedGeneration || current !== endpoint) {
          return;
        }
        const clear = clearRunPending(manager, runId, deliveryId, run ?? manager.getRun?.(runId));
        if (clear === "failed") {
          deliveredAwaitingClear.set(runId, { deliveryId, sessionId, generation: startedGeneration, endpoint });
          scheduleDeliveryRetry(manager, runId, sessionId, startedGeneration);
        } else if (clear === "stale") {
          // This send belonged to an older marker. Release before flushing the
          // newer delivery, and let the ownership token protect its lock.
          releaseDelivery(runId, token);
          const active = sessionEndpoints.get(sessionId);
          if (active && !active.suspended && active.manager) {
            active.flushPending(runId);
          }
        }
        return;
      }

      releaseDelivery(runId, token);
      const current = sessionEndpoints.get(sessionId);
      if (!current || current.suspended || !current.manager) return;
      if (current !== endpoint) {
        cancelDeliveryRetry(runId);
        current.flushPending(runId);
      } else {
        scheduleDeliveryRetry(manager, runId, sessionId, startedGeneration);
      }
    })
    .finally(() => {
      releaseDelivery(runId, token);
      const liveRun = manager.getRun?.(runId);
      const persistence = manager.getPersistence?.();
      const owner = liveRun
        ? resolveDeliverySessionId(liveRun, manager)
        : ((persistence?.loadPreview ? persistence.loadPreview(runId) : persistence?.load(runId))?.sessionId ??
          sessionId);
      const current = owner ? sessionEndpoints.get(owner) : undefined;
      // A rebind may have tried to flush while this send still owned the lock.
      // Hand off after either settlement, including a successful stale ACK.
      if (current && !current.suspended && current.manager && current !== endpoint) {
        current.flushPending(runId);
      }
    });
}

function routeBackgroundDelivery(
  manager: WorkflowManager,
  run: ManagedRun,
  marker: PendingDeliveryMarker,
  content: string,
): void {
  // 1. Mark pending first (fail closed / crash safe). Repeated lifecycle
  // events reuse the same id so host-session history can deduplicate retries.
  const pending = markRunPending(run, marker);
  const deliveryId = pending.deliveryId;
  if (!deliveryId) return;
  const persisted = persistRunPending(manager, run);

  const sessionId = resolveDeliverySessionId(run, manager);
  if (!sessionId) {
    return;
  }

  const current = sessionEndpoints.get(sessionId);
  if (current && current.ownerVersion !== OWNER_VERSION) {
    // Completion precedes the emitting manager's final synchronous persistence.
    // Notify only after that write; never run this implementation on its manager.
    queueMicrotask(() => sessionEndpoints.get(sessionId)?.flushPending(run.runId));
    return;
  }

  if (!persisted) {
    const endpoint = sessionEndpoints.get(sessionId);
    if (endpoint && !endpoint.suspended) {
      scheduleDeliveryRetry(manager, run.runId, sessionId, endpoint.generation);
    }
    return;
  }

  // 2. Deliver only via the originating session's endpoint; clear after ACK.
  deliverAndAck(manager, run.runId, sessionId, content, deliveryId, run);
}

/**
 * Register or refresh the delivery endpoint for a pi session. Requires a
 * session-stable thenable send (stolen host AgentSession.sendCustomMessage, or
 * test DI). Never falls back to shared pi.sendMessage. A durable
 * appendCustomMessageEntry is not an ACK (no triggerTurn).
 *
 * Call from session_start AFTER Pi bindCore. Unsuspends and flushes disk pending
 * for this sessionId only.
 */
export function bindSessionDelivery(
  sessionId: string,
  pi: ExtensionAPI,
  opts: {
    loadSettings?: () => WorkflowSettings;
    /** UI-safe, rate-limited warning for actionable delivery failures only. */
    reportWarning?: (message: string) => void;
    manager?: WorkflowManager;
    /**
     * Optional explicit thenable send (tests / DI). Wins over the process-wide
     * steal map when provided.
     */
    stableSend?: DeliverySend;
    /**
     * Optional sessionManager. getSessionId is identity only — append is not
     * an ACK channel.
     */
    sessionManager?: {
      getSessionId?: () => string;
      appendCustomMessageEntry?: (
        customType: string,
        content: string | unknown[],
        display: boolean,
        details?: unknown,
      ) => string;
    };
  } = {},
): void {
  if (!sessionId) return;
  if (opts.manager) claimDeliveryManager(opts.manager);
  patchAgentSessionCapture();

  // Optional identity check — refuse to bind when sessionManager disagrees.
  try {
    const liveId = opts.sessionManager?.getSessionId?.();
    if (liveId && liveId !== sessionId) {
      return;
    }
  } catch {
    // getSessionId unavailable — continue
  }

  let stolen = opts.stableSend ?? currentSender(sessionId);
  if (!stolen) {
    // Quiet hosts never call sendCustomMessage themselves, so the prototype
    // patch never captured. One invisible no-turn probe forces the host's void
    // send wrapper through AgentSession.sendCustomMessage, populating the
    // steal map synchronously.
    probeHostSessionSend(pi, sessionId);
    stolen = currentSender(sessionId);
  }

  const prev = sessionEndpoints.get(sessionId);
  // Retire unsent waits from the previous endpoint. Already-started sends keep
  // their lock until actual settlement; reload is not an SDK abort barrier.
  for (const waiter of activeStreamingWaiters) {
    if (waiter.sessionId === sessionId && !waiter.hasStarted()) {
      waiter.cancel(new Error("session delivery rebound before send"));
    }
  }
  const endpoint: SessionDeliveryEndpoint = {
    sessionId,
    ownerVersion: OWNER_VERSION,
    flushPending: (notifiedRunId) => {
      if (
        sessionEndpoints.get(sessionId) !== endpoint ||
        endpoint.suspended ||
        endpoint.ownerVersion !== OWNER_VERSION ||
        !endpoint.manager ||
        !ownsManager(endpoint.manager)
      )
        return;
      flushSessionDiskPending(endpoint.manager, sessionId, endpoint, notifiedRunId);
    },
    send: stolen,
    loadSettings: opts.loadSettings ?? prev?.loadSettings,
    suspended: false,
    generation: (prev?.generation ?? 0) + 1,
    manager: opts.manager ?? (prev?.ownerVersion === OWNER_VERSION ? prev.manager : undefined),
    reportWarning: opts.reportWarning ?? prev?.reportWarning,
  };
  sessionEndpoints.set(sessionId, endpoint);

  endpoint.flushPending();
}

/**
 * Suspend delivery for a session. Completions only mark disk pending until
 * {@link bindSessionDelivery} / {@link resumeSessionDelivery} runs again.
 */
export function suspendSessionDelivery(sessionId: string | undefined): void {
  if (!sessionId) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (endpoint) endpoint.suspended = true;

  // Only an unsent wait is safe to cancel. A started send can still persist
  // after shutdown/reload, so retain ownership until its real outcome is known.
  for (const waiter of activeStreamingWaiters) {
    if (waiter.sessionId === sessionId && !waiter.hasStarted()) {
      waiter.cancel(new Error("session delivery suspended"));
    }
  }

  for (const [runId, retry] of deliveryRetries) {
    if (retry.sessionId === sessionId) cancelDeliveryRetry(runId);
  }
}

/**
 * Drop endpoint + stolen send for a session that will not come back (quit /
 * discard, or the *old* id after a successful replacement bind). Releases the
 * AgentSession closure retained by the steal map (#109).
 */
export function dropSessionDelivery(sessionId: string | undefined): void {
  if (!sessionId) return;
  suspendSessionDelivery(sessionId);
  cancelSessionDeliveryState(sessionId);
  sessionEndpoints.delete(sessionId);
  boundSessionSends.delete(sessionId);
  deliveryState.senderVersions.delete(sessionId);
  // A dropped session may be rebound fresh (e.g. replaced id): forget probe
  // bookkeeping so the next bindSessionDelivery probes again.
  probedSessionIds.delete(sessionId);
}

/**
 * Unsuspend and flush one session's pending deliveries (disk). Prefer
 * {@link bindSessionDelivery} on session_start (also refreshes send).
 */
export function resumeSessionDelivery(sessionId: string | undefined, manager?: WorkflowManager): void {
  if (!sessionId) return;
  const endpoint = sessionEndpoints.get(sessionId);
  if (!endpoint || endpoint.ownerVersion !== OWNER_VERSION) return;
  if (manager) {
    claimDeliveryManager(manager);
    endpoint.manager = manager;
  }
  endpoint.suspended = false;
  endpoint.flushPending();
}

function flushSessionDiskPending(
  manager: WorkflowManager,
  sessionId: string,
  endpoint: SessionDeliveryEndpoint,
  notifiedRunId?: string,
): void {
  if (
    endpoint.suspended ||
    sessionEndpoints.get(sessionId) !== endpoint ||
    endpoint.ownerVersion !== OWNER_VERSION ||
    !ownsManager(manager)
  )
    return;

  const tryOne = (runId: string, marker: PendingDeliveryMarker, run?: ManagedRun, persisted?: PersistedRunState) => {
    if (inFlightDeliveries.has(runId)) return;
    let identified = marker;
    if (!identified.deliveryId) {
      identified = markerWithId(marker);
      if (run) run.pendingDelivery = identified;
      try {
        const persistence = manager.getPersistence?.();
        if (persistence?.updateMetadata) {
          if (!persistence.updateMetadata(runId, { pendingDelivery: identified }))
            throw new Error("persisted run disappeared before delivery");
        } else {
          const state = persisted ?? persistence?.load(runId);
          if (persistence && state) persistence.save({ ...state, pendingDelivery: identified });
        }
      } catch {
        warnDelivery(sessionId, `Workflow ${runId}: delivery deferred because its marker could not be saved.`);
        return;
      }
    }
    const deliveryId = identified.deliveryId;
    if (!deliveryId) return;
    if (run && !persistRunPending(manager, run)) {
      scheduleDeliveryRetry(manager, runId, sessionId, endpoint.generation);
      return;
    }
    const content = contentForPending(manager, runId, identified, endpoint.loadSettings, run, persisted);
    if (content === undefined) return;
    deliverAndAck(manager, runId, sessionId, content, deliveryId, run);
  };

  // A different manager may have written since this owner's cached list scan.
  // A notification carries identity only; re-read that one record through this
  // version's persistence API, without transferring manager objects or ACKs.
  if (notifiedRunId) {
    if (inFlightDeliveries.has(notifiedRunId)) return;
    try {
      const live = manager.getRun?.(notifiedRunId);
      if (live?.pendingDelivery && (live.sessionId == null || live.sessionId === sessionId)) {
        if (live.sessionId == null) live.sessionId = sessionId;
        tryOne(notifiedRunId, live.pendingDelivery, live);
      } else {
        const persistence = manager.getPersistence?.();
        if (!persistence) return;
        const persisted = persistence.load(notifiedRunId);
        // Null conflates absence with absorbed read failure: bounded reread only,
        // never permission to synthesize pending state, send, save or ACK.
        if (persisted === null) {
          scheduleDeliveryRetry(manager, notifiedRunId, sessionId, endpoint.generation);
          return;
        }
        if (persisted?.pendingDelivery && persisted.sessionId === sessionId) {
          tryOne(notifiedRunId, persisted.pendingDelivery, live, persisted);
        }
      }
    } catch {
      scheduleDeliveryRetry(manager, notifiedRunId, sessionId, endpoint.generation);
    }
    return;
  }

  // Live in-memory runs for this session. Null sessionId is claimable only for
  // THIS manager's live runs (pre-bind completions) — never from a foreign manager.
  try {
    for (const run of manager.listLiveRuns?.() ?? []) {
      if (!run.pendingDelivery) continue;
      if (run.sessionId != null && run.sessionId !== sessionId) continue;
      if (run.sessionId == null) run.sessionId = sessionId;
      tryOne(run.runId, run.pendingDelivery, run);
    }
  } catch {
    // listLiveRuns may be absent on stubs
  }

  // Disk runs (including terminal runs already evicted from memory). Require an
  // exact sessionId match — do not claim null-sessionId disk rows (same-cwd dual
  // manager race). Handoff re-homes previous-session pendings via adopt first.
  try {
    const persistence = manager.getPersistence?.();
    if (!persistence) return;
    for (const state of persistence.list()) {
      if (!state.pendingDelivery) continue;
      if (state.sessionId !== sessionId) continue;
      // Skip if the live copy still carries the marker — the loop above owns it.
      const live = manager.getRun?.(state.runId);
      if (live?.pendingDelivery) continue;
      tryOne(state.runId, state.pendingDelivery, live, state);
    }
  } catch {
    // best-effort
  }
}

/**
 * Stop live sends for the manager's currently bound session. In-flight
 * completions only leave disk pending until the next bind/resume.
 *
 * Call from session_shutdown BEFORE handoff or discard so a completion that
 * races the teardown cannot deliver into the outgoing session (#143).
 */
export function suspendResultDelivery(manager: WorkflowManager): void {
  suspendSessionDelivery(manager.getSessionId?.());
}

/**
 * Unsuspend and flush queued deliveries for the manager's bound session.
 * Must run only after Pi has finished bindCore (i.e. from session_start).
 * Prefer {@link bindSessionDelivery} which also captures a fresh stable send.
 */
export function resumeResultDelivery(manager: WorkflowManager): void {
  resumeSessionDelivery(manager.getSessionId?.(), manager);
}

/**
 * When a background run finishes (or fails), deliver its result back into the
 * *originating* conversation AND continue the turn so the assistant can act on
 * it — without blocking the user meanwhile:
 *
 *  - Delivery is routed by `run.sessionId` through the process-wide endpoint
 *    registry (never "latest pi wins").
 *  - `triggerTurn: true` starts a fresh turn when the agent is idle.
 *  - `deliverAs: "followUp"` queues behind an in-flight turn — never interrupts.
 *  - Durable pending marker clears only after verified delivery ACK.
 *
 * Set up once per manager; idempotent via an internal guard. Across session
 * replacement the manager (and these listeners) survive via the handoff path;
 * each new generation calls {@link bindSessionDelivery} on session_start.
 */
// Register turn_end once for each ExtensionAPI instance. The handler looks up
// its own latest manager rather than a process-global one: multiple live pi
// instances can interleave A/B/A installs, and each callback must stay scoped
// to the instance that emitted it.
const deliveredBalanceWallNotices = new Map<string, string>();

export function installResultDelivery(
  pi: ExtensionAPI,
  manager: WorkflowManager,
  opts: { loadSettings?: () => WorkflowSettings } = {},
): void {
  claimDeliveryManager(manager);
  const m = deliveryManager(manager);
  m.__deliveryLoadSettings = opts.loadSettings;
  patchAgentSessionCapture();

  m.__lifecycleEventEmitter = (data) => pi.events?.emit(WORKFLOW_LIFECYCLE_EVENT, data);
  if (!m.__lifecycleEventInstalled) {
    m.__lifecycleEventInstalled = true;
    const emitLifecycle =
      (status: WorkflowLifecycleEvent["status"]) =>
      ({ runId }: { runId: string }) => {
        const run = manager.getRun(runId);
        const persistence = manager.getPersistence();
        const persisted = run
          ? undefined
          : persistence.loadPreview
            ? persistence.loadPreview(runId)
            : persistence.load(runId);
        const lifecycle = run?.background
          ? { name: run.snapshot.name, sessionId: resolveDeliverySessionId(run, manager) }
          : persisted
            ? { name: persisted.workflowName, sessionId: persisted.sessionId }
            : undefined;
        if (!lifecycle) return;
        m.__lifecycleEventEmitter?.({
          status,
          runId,
          name: lifecycle.name,
          ...(lifecycle.sessionId ? { sessionId: lifecycle.sessionId } : {}),
        });
      };
    manager.on("started", emitLifecycle("started"));
    manager.on("resumed", emitLifecycle("resumed"));
    manager.on("paused", emitLifecycle("paused"));
    manager.on("complete", emitLifecycle("completed"));
    manager.on("error", emitLifecycle("failed"));
    manager.on("stopped", emitLifecycle("stopped"));
  }

  // Per-instance turn_end dispatch (audit2 #33): within one pi generation,
  // per-manager registration would stack a handler per cross-project rebuild
  // (pi.on has no off()). Register once per pi, updating only that pi's latest
  // manager on repeat installs.
  const recover = (ctx?: RecoveryContext) => {
    let sid: string | undefined;
    try {
      sid = ctx?.sessionManager?.getSessionId?.() ?? manager.getSessionId?.();
    } catch {
      sid = manager.getSessionId?.();
    }
    if (!sid) return;
    let endpoint = sessionEndpoints.get(sid);
    if (!endpoint || typeof endpoint.send !== "function") {
      probeHostSessionSend(pi, sid);
      if (currentSender(sid)) {
        bindSessionDelivery(sid, pi, {
          loadSettings: m.__deliveryLoadSettings,
          manager,
          sessionManager: ctx?.sessionManager,
        });
        endpoint = sessionEndpoints.get(sid);
      }
    }
    endpoint?.flushPending();
  };
  const existingTurnEnd = deliveryState.recoveryCells.get(pi);
  if (existingTurnEnd) {
    existingTurnEnd.ownerVersion = OWNER_VERSION;
    existingTurnEnd.recover = recover;
  } else {
    const cell = { ownerVersion: OWNER_VERSION, recover };
    deliveryState.recoveryCells.set(pi, cell);
    pi.on?.("turn_end", (_event: unknown, ctx?: RecoveryContext) => cell.recover(ctx));
  }

  // A newly-created manager can replace the current project while this pi and
  // session endpoint remain live. Refresh only the routing pointers; preserve
  // the session transport, generation, and suspension state until bindCore.
  const sid = manager.getSessionId?.();
  if (sid) {
    const endpoint = sessionEndpoints.get(sid);
    if (endpoint?.ownerVersion === OWNER_VERSION) {
      endpoint.loadSettings = opts.loadSettings ?? endpoint.loadSettings;
      endpoint.manager = manager;
    }
  }

  if (m.__deliveryInstalled) return;
  m.__deliveryInstalled = true;

  const clearBalanceNotice = ({ runId }: { runId: string }) => {
    deliveredBalanceWallNotices.delete(runId);
  };
  manager.on("resumed", clearBalanceNotice);
  manager.on("stopped", clearBalanceNotice);

  manager.on("complete", ({ runId }: { runId: string }) => {
    deliveredBalanceWallNotices.delete(runId);
    const run = manager.getRun(runId);
    // Only background/resumed runs are delivered: a foreground (sync) run already
    // returns its result inline as the tool result, so re-delivering would dup it.
    if (!run?.background) return;
    const sessionId = resolveDeliverySessionId(run, manager);
    const endpoint = sessionId ? sessionEndpoints.get(sessionId) : undefined;
    const content = deliverText(run, {
      resultPath: persistedResultPath(manager, runId, run.result?.result),
      maxChars: deliveredMaxChars({
        loadSettings:
          (endpoint?.ownerVersion === OWNER_VERSION ? endpoint.loadSettings : undefined) ?? m.__deliveryLoadSettings,
      }),
    });
    routeBackgroundDelivery(manager, run, { kind: "complete" }, content);
  });

  manager.on("error", ({ runId, error }: { runId: string; error?: { message?: string } }) => {
    deliveredBalanceWallNotices.delete(runId);
    const run = manager.getRun(runId);
    if (!run?.background) return;
    const text = `✗ Background workflow ${runId} failed: ${error?.message ?? "unknown error"}`;
    routeBackgroundDelivery(manager, run, { kind: "text", text }, text);
  });

  // A provider usage/quota limit or insufficient-balance wall checkpoints the run
  // as paused (not failed): tell the user what happened and how to resume.
  // Manual pause() also emits "paused" without these reasons — guard so only
  // usage_limit and insufficient_balance deliver a message.
  manager.on(
    "paused",
    ({
      runId,
      reason,
      error,
      resetHint,
      model,
      remedy,
    }: {
      runId: string;
      reason?: string;
      error?: { message?: string; model?: string; remedy?: string };
      resetHint?: string;
      model?: string;
      remedy?: string;
    }) => {
      if (reason !== "usage_limit" && reason !== "insufficient_balance") return;
      const run = manager.getRun(runId);
      if (!run?.background) return;
      if (reason === "insufficient_balance") {
        const route =
          model ??
          error?.model ??
          [...(run.snapshot.agents ?? [])].reverse().find((a) => a.status === "error" && a.model)?.model;
        const detail = formatInsufficientBalanceDetail({
          message: error?.message,
          remedy: remedy ?? error?.remedy,
        });
        const signature = `${route ?? ""}|${detail}`;
        if (deliveredBalanceWallNotices.get(runId) === signature) return;
        const where = route ? ` on ${route}` : "";
        const text =
          `⏸ Background workflow ${runId} paused (insufficient balance${where}): ${detail}. ` +
          `Auto-resume is disabled — completed steps are saved; top up and run /workflows resume ${runId} once balance is restored.`;
        deliveredBalanceWallNotices.set(runId, signature);
        if (run.pendingDelivery?.kind === "text" && run.pendingDelivery.text === text) return;
        routeBackgroundDelivery(manager, run, { kind: "text", text }, text);
        return;
      }
      const when = resetHint ? ` (${resetHint})` : "";
      const cause = extractProviderErrorMessage(error?.message) ?? "provider usage limit reached";
      const text =
        `⏸ Background workflow ${runId} paused: ${cause}${when}. ` +
        `Completed steps are saved — run /workflows resume ${runId} once your usage limit resets.`;
      routeBackgroundDelivery(manager, run, { kind: "text", text }, text);
    },
  );
}

/** @internal test helper — reset process-wide delivery registries between cases. */
export function _resetDeliveryRegistriesForTests(): void {
  for (const waiter of activeStreamingWaiters) {
    waiter.cancel(new Error("test reset"));
  }
  activeStreamingWaiters.clear();
  deliveryState.streamingAckTimeoutMs = DEFAULT_STREAMING_ACK_TIMEOUT_MS;
  sessionEndpoints.clear();
  boundSessionSends.clear();
  inFlightDeliveries.clear();
  for (const retry of deliveryRetries.values()) if (retry.timer) clearTimeout(retry.timer);
  deliveryRetries.clear();
  deliveredAwaitingClear.clear();
  deliveredBalanceWallNotices.clear();
  // Never reuse tokens: old finalizers may still be draining after test cleanup.
  probedSessionIds.clear();
  deliveryState.senderVersions.clear();
  deliveryState.recoveryCells = new WeakMap();
}

export function _setStreamingAckTimeoutForTests(timeoutMs: number): void {
  deliveryState.streamingAckTimeoutMs = timeoutMs;
}

/** @internal test helper — register a thenable session-stable send (steal map). */
export function _registerBoundSessionSendForTests(sessionId: string, send: DeliverySend): void {
  deliveryState.senderVersions.set(sessionId, OWNER_VERSION);
  boundSessionSends.set(sessionId, send);
}

/** @internal test helper — register a host-shaped session (steal-map host filter). */
export function _registerHostSessionForTests(session: StealCandidate): void {
  captureHostSessionSend(session);
}

/** @internal test helper — inspect which session ids currently hold a stolen send. */
export function _getStealMapForTests(): ReadonlyMap<string, DeliverySend> {
  return boundSessionSends;
}

/** @internal test helper — inspect whether a session is marked successfully probed. */
export function _isProbedForTests(sessionId: string): boolean {
  return probedSessionIds.has(sessionId);
}

/** @internal test helper — inspect endpoint suspended flag. */
export function _getSessionDeliveryEndpointForTests(
  sessionId: string,
): { suspended: boolean; generation: number; hasSend: boolean; hasAppend: boolean } | undefined {
  const ep = sessionEndpoints.get(sessionId);
  if (!ep) return undefined;
  return {
    suspended: ep.suspended,
    generation: ep.generation,
    hasSend: typeof ep.send === "function",
    // Append is never an ACK; kept on the inspect shape so existing tests compile.
    hasAppend: false,
  };
}

export function renderPanel(manager: WorkflowManager, theme: Theme, width?: number): string[] {
  const all = manager.listRuns();
  const active = all.filter((r) => r.status === "running" || r.status === "paused");
  const pending = all.filter((r) => r.status !== "running" && r.status !== "paused" && r.pendingDelivery);
  if (!active.length && !pending.length) return [];
  const rows = active.map((r) => {
    const live = manager.getRun(r.runId);
    const summary = runSummary(r);
    const agents = live?.snapshot.agents;
    const done = agents ? agents.filter((a) => a.status === "done").length : summary.done;
    const icon = r.status === "paused" ? "⏸" : "◆";
    const phase = live?.snapshot.currentPhase ? ` · ${live.snapshot.currentPhase}` : "";
    return `  ${icon} ${r.workflowName}  ${done}/${agents?.length ?? summary.total} agents${phase}`;
  });
  const pendingRows = pending.map((r) => `  ⏳ ${r.workflowName}  ${r.status}, result delivery pending`);
  // Finished runs leave this live panel but are kept in the navigator. Tell the
  // user so a completed run doesn't look like it vanished.
  const finished = all.filter((r) => r.status !== "running" && r.status !== "paused" && !r.pendingDelivery).length;
  const hint = theme.fg(
    "dim",
    finished > 0
      ? `  /workflows — open navigator (${finished} finished kept in history)`
      : "  /workflows — open navigator",
  );
  const header = active.length
    ? theme.bold(`Workflows running (${active.length}):`)
    : theme.bold(`Workflows pending delivery (${pending.length}):`);
  return [header, ...rows, ...pendingRows, hint].map((line) => fitLine(line, width));
}

// ─── Detailed mode: live token rate ────────────────────────────────────────────

/** Rolling window for the token/s rate. Older samples age out so a stall decays to 0. */
const RATE_WINDOW_MS = 10_000;
/** Per-run (timestamp, cumulative total) samples, keyed by the persisted runId so
 *  the rolling rate survives pause→resume. Cleared when a run ends. */
const tokenSamples = new Map<string, Array<{ ts: number; total: number; estimated: boolean }>>();

/** Record a token-total sample for `runId` at time `now` (ms). */
export function sampleTokens(runId: string, total: number, now: number, estimated = false): void {
  const samples = tokenSamples.get(runId) ?? [];
  const last = samples[samples.length - 1];
  // Collapse repeat renders within the same instant (e.g. width recalcs).
  if (last && last.ts === now && last.total === total) {
    last.estimated = estimated;
    return;
  }
  samples.push({ ts: now, total, estimated });
  // Drop samples beyond the rolling window, always keeping ≥2 so a rate is computable.
  while (samples.length > 2 && now - samples[0].ts > RATE_WINDOW_MS) samples.shift();
  tokenSamples.set(runId, samples);
}

/** Tokens/second over the rolling window; 0 when too few samples or totals plateau. */
export function tokensPerSecond(runId: string): number {
  const samples = tokenSamples.get(runId);
  if (!samples || samples.length < 2) return 0;
  const oldest = samples[0];
  const newest = samples[samples.length - 1];
  const elapsedMs = newest.ts - oldest.ts;
  if (elapsedMs <= 0) return 0;
  const delta = newest.total - oldest.total;
  if (delta <= 0) return 0;
  return (delta / elapsedMs) * 1000;
}

/** Whether the two samples that define the current positive token rate include a heuristic estimate. */
function tokenRateIsEstimated(runId: string): boolean {
  const samples = tokenSamples.get(runId);
  if (!samples || samples.length < 2) return false;
  const oldest = samples[0];
  const newest = samples[samples.length - 1];
  return oldest.estimated || newest.estimated;
}

/** Forget a run's samples (call when it finishes) so the map can't grow unbounded. */
export function clearTokenSamples(runId: string): void {
  tokenSamples.delete(runId);
}

/** Compact token count for the space-constrained panel: 980, 12.4K, 1.3M. */
function fmtTokensShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Normalize the configured per-phase agent cap to a sane integer (default 8). */
export function clampMaxAgents(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 8;
  return Math.min(1000, Math.floor(value));
}

/** Per-phase + per-agent body for one run in detailed mode (mirrors renderWorkflowLines). */
function renderRunBody(
  snap: WorkflowSnapshot,
  agents: WorkflowAgentSnapshot[],
  maxAgents: number,
  theme: Theme,
): string[] {
  const dim = (t: string) => theme.fg("dim", t);
  const lines: string[] = [];
  // Group agents by phase, declared order first then discovery order (as the navigator does).
  const order = snap.phases.length ? [...snap.phases] : [];
  const byPhase = new Map<string, WorkflowAgentSnapshot[]>();
  for (const a of agents) {
    const key = a.phase ?? "(no phase)";
    if (!byPhase.has(key)) byPhase.set(key, []);
    byPhase.get(key)?.push(a);
    if (!order.includes(key)) order.push(key);
  }
  for (const title of order) {
    const phaseAgents = byPhase.get(title) ?? [];
    if (!phaseAgents.length) continue;
    const done = phaseAgents.filter((a) => a.status === "done").length;
    const running = phaseAgents.filter((a) => a.status === "running").length;
    const errors = phaseAgents.filter((a) => a.status === "error").length;
    const skipped = phaseAgents.filter((a) => a.status === "skipped").length;
    const complete = done + errors + skipped === phaseAgents.length;
    const marker = running > 0 || (!complete && snap.currentPhase === title) ? "▶" : complete ? "✓" : " ";
    const phaseMeta = [
      `${done}/${phaseAgents.length} agents`,
      running ? `${running} running` : "",
      errors ? `${errors} errors` : "",
      fmtTokenSegment(aggregateAgentUsage(phaseAgents), fmtTokensShort),
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(theme.fg("accent", `  ${marker} ${title}`) + dim(`  ${phaseMeta}`));

    const visible = phaseAgents.slice(-maxAgents);
    for (const a of visible) {
      const segment = fmtTokenSegment(tokenFigures(a.tokenUsage, a.tokens), fmtTokensShort);
      const tok = segment ? dim(` ${segment}`) : "";
      const mdl = shortModel(a.model);
      const model = mdl ? dim(` · ${mdl}`) : "";
      lines.push(`    [${a.id}] ${statusIcon(a.status)} ${shorten(a.label, 40)}${tok}${model}`);
    }
    if (phaseAgents.length > visible.length) {
      lines.push(dim(`    … ${phaseAgents.length - visible.length} earlier agents`));
    }
  }
  return lines;
}

/**
 * Detailed variant of {@link renderPanel}: per-run header with aggregate tokens,
 * cost, and a live token/s rate, followed by per-phase progress and per-agent rows
 * (capped at `maxAgents` per phase). `now` is injected for testability.
 */
export function renderPanelDetailed(
  manager: WorkflowManager,
  theme: Theme,
  width: number | undefined,
  maxAgents: number,
  now: number,
): string[] {
  const all = manager.listRuns();
  const active = all.filter((r) => r.status === "running" || r.status === "paused");
  const pending = all.filter((r) => r.status !== "running" && r.status !== "paused" && r.pendingDelivery);
  if (!active.length && !pending.length) return [];
  const dim = (t: string) => theme.fg("dim", t);
  const header = active.length
    ? theme.bold(`Workflows running (${active.length}):`)
    : theme.bold(`Workflows pending delivery (${pending.length}):`);
  const out: string[] = [header];

  for (const r of active) {
    const live = manager.getRun(r.runId);
    const snap = live?.snapshot;
    const summary = runSummary(r);
    const agents = (snap?.agents ?? []) as WorkflowAgentSnapshot[];
    const done = snap ? agents.filter((a) => a.status === "done").length : summary.done;
    const icon = r.status === "paused" ? "⏸" : "◆";
    const usage = snap?.tokenUsage ?? r.tokenUsage;
    // Per-agent figures stream while agents run, so aggregate them for the same
    // fresh+cacheRead sum the header displays. A flat rate now indicates a real
    // lull rather than merely waiting for a long-running agent to return. Paused
    // runs do not accrue tokens, so their rate is suppressed.
    const runUsage = snap ? aggregateAgentUsage(agents) : summary.usage;
    sampleTokens(r.runId, runUsage.fresh + runUsage.cacheRead, now, runUsage.estimated);
    const rate = r.status === "running" ? tokensPerSecond(r.runId) : 0;
    const meta = [
      `${done}/${snap ? agents.length : summary.total} agents`,
      snap?.currentPhase || "",
      fmtTokenSegment(runUsage, fmtTokensShort),
      // (cost is only known once the run finalizes its usage.)
      usage?.cost ? fmtCost(usage.cost) : "",
      rate > 0 ? `${tokenRateIsEstimated(r.runId) ? "~" : ""}${Math.round(rate)} tok/s` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    out.push(`  ${icon} ${theme.bold(r.workflowName)}  ${dim(meta)}`);
    if (snap) out.push(...renderRunBody(snap, agents, maxAgents, theme));
  }

  for (const r of pending) {
    out.push(`  ⏳ ${theme.bold(r.workflowName)}  ${dim(`${r.status}, result delivery pending`)}`);
  }

  const finished = all.filter((r) => r.status !== "running" && r.status !== "paused" && !r.pendingDelivery).length;
  out.push(
    dim(
      finished > 0
        ? `  /workflows — open navigator (${finished} finished kept in history)`
        : "  /workflows — open navigator",
    ),
  );
  return out.map((line) => fitLine(line, width));
}

/**
 * Install the live "workflows running" panel below the editor. Re-rendered on
 * every manager event. Informational only — the user opens the navigator with
 * /workflows. (`_pi` is kept for signature stability.)
 */
export function installTaskPanel(
  _pi: ExtensionAPI,
  manager: WorkflowManager,
  ui: ExtensionUIContext,
  opts: TaskPanelOptions = {},
): void {
  // Live-read settings with a ~1s TTL: a render-path disk read every frame would
  // be wasteful, but re-reading at most once a second still makes
  // /workflows-progress take effect "immediately" (no restart).
  let cached: WorkflowSettings = {};
  let cachedAt = Number.NEGATIVE_INFINITY;
  const settings = (): WorkflowSettings => {
    if (!opts.loadSettings) return cached;
    const now = Date.now();
    if (now - cachedAt > 1000) {
      try {
        cached = opts.loadSettings() ?? {};
      } catch {
        cached = {};
      }
      cachedAt = now;
    }
    return cached;
  };
  const hasActiveRun = () => manager.listRuns().some((r) => r.status === "running" || r.status === "paused");

  ui.setWidget(
    "workflow-tasks",
    (tui: TUI, theme: Theme) => {
      const onEvent = () => tui.requestRender();
      for (const ev of RUN_EVENTS) manager.on(ev, onEvent);
      const onRunEnd = ({ runId }: { runId: string }) => clearTokenSamples(runId);
      for (const ev of RUN_END_EVENTS) manager.on(ev, onRunEnd);
      // In detailed mode, force a redraw every 2s while a run is active so the
      // token/s rate keeps updating between sparse token events — and decays to 0
      // when an agent stalls. Gated + unref'd so it costs nothing when idle.
      const timer = setInterval(() => {
        // hasActiveRun() first: settings() is a synchronous disk read, and the
        // tick (2s) always outlives its cache TTL — with zero workflows this
        // ordering avoids ~43k pointless config reads/day (audit2 #32).
        if (hasActiveRun() && settings().progressPanelMode === "detailed") tui.requestRender();
      }, 2000);
      (timer as { unref?: () => void }).unref?.();
      // Purely informational: it lists running runs and re-renders on events. To
      // open the navigator, the user runs /workflows (the panel takes no input).
      const comp: Component & { dispose?(): void } = {
        render: (width: number) => {
          const s = settings();
          if (s.progressPanelMode === "detailed") {
            return renderPanelDetailed(manager, theme, width, clampMaxAgents(s.progressPanelMaxAgents), Date.now());
          }
          return renderPanel(manager, theme, width);
        },
        invalidate: () => {},
        dispose: () => {
          clearInterval(timer);
          for (const ev of RUN_EVENTS) manager.off(ev, onEvent);
          for (const ev of RUN_END_EVENTS) manager.off(ev, onRunEnd);
        },
      };
      return comp;
    },
    { placement: "belowEditor" },
  );
}
