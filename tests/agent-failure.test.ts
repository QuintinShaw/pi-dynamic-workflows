import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_FAILURE_MAX_DELAY_MS,
  AGENT_FAILURE_MAX_RETRIES,
  agentFailureKind,
  agentFailureRetryDelayMs,
  buildFailureDigest,
  buildRetryPrompt,
  MAX_AGENT_FAILURES,
  makeAgentFailure,
  sanitizeFailureText,
  sanitizePersistedAgentFailures,
  upsertAgentFailure,
} from "../src/agent-failure.js";
import { classifyConnectionFailure, WorkflowError, WorkflowErrorCode, wrapError } from "../src/errors.js";

test("connection classification uses structured codes only", () => {
  const nested = new Error("outer", { cause: Object.assign(new Error("inner"), { errno: "ECONNRESET" }) });
  assert.deepEqual(classifyConnectionFailure(nested), { code: "ECONNRESET" });
  assert.equal(agentFailureKind(wrapError(Object.assign(new Error("x"), { code: "econnrefused" }))), "connection");
  assert.equal(classifyConnectionFailure(new Error("ECONNRESET: prose only")), undefined);
  assert.equal(classifyConnectionFailure(new Error("HTTP 429 overloaded")), undefined);
  assert.equal(classifyConnectionFailure({ code: 42 }), undefined);
  assert.deepEqual(classifyConnectionFailure({ name: "APIConnectionError" }), { code: "APIConnectionError" });
});

test("failure retry delays follow capped exponential backoff and bounded jitter", () => {
  const base = [30_000, 180_000, 1_080_000, 6_480_000, 21_600_000];
  for (let attempt = 1; attempt <= AGENT_FAILURE_MAX_RETRIES; attempt++) {
    assert.equal(
      agentFailureRetryDelayMs(attempt, () => 0.5, 0),
      base[attempt - 1],
    );
    const low = agentFailureRetryDelayMs(attempt, () => 0, 0.1);
    const high = agentFailureRetryDelayMs(attempt, () => 1, 0.1);
    assert.ok(low <= base[attempt - 1] && low >= Math.min(30_000, base[attempt - 1] * 0.9));
    assert.ok(high >= base[attempt - 1] && high <= AGENT_FAILURE_MAX_DELAY_MS);
  }
  assert.equal(
    agentFailureRetryDelayMs(50, () => 0.5, 0),
    AGENT_FAILURE_MAX_DELAY_MS,
  );
});

test("failure digest is local, bounded, sanitized, and retry prompts do not accumulate", () => {
  const history = Array.from({ length: 16 }, (_, index) => ({
    role: "assistant" as const,
    kind: "text" as const,
    text: `${index === 15 ? "token=supersecret " : ""}${"x".repeat(2000)}`,
  }));
  const digest = buildFailureDigest(history, new Error("api_key=another-secret failed"));
  assert.ok(digest.length <= 3600);
  assert.doesNotMatch(digest, /supersecret|another-secret/);
  assert.match(digest, /\[truncated\]|\[redacted\]/);
  const original = "Do the job";
  const prompt = buildRetryPrompt(original, {
    callId: "r:0",
    frameRunId: "r",
    index: 0,
    hash: "h",
    kind: "agent",
    outcome: "paused",
    diagnostic: "",
    digest,
  });
  assert.ok(prompt.startsWith(original));
  assert.equal(prompt.split("<prior_attempt_summary>").length - 1, 1);
  assert.ok(prompt.length <= original.length + 4200);
  assert.equal(buildRetryPrompt(original, undefined), original);
  assert.equal(sanitizeFailureText("ok\u0000\u001b[31m", 100), "ok [31m");
});

test("failure digest redacts JSON credentials and URL query tokens before storage or retry", () => {
  const url = "https://example.test/run?access_token=DEMO_URL&ok=1";
  const headers = "Authorization: Bearer DEMO_BEARER; Authorization: Basic DEMO_BASIC";
  const failure = makeAgentFailure({
    frameRunId: "run",
    index: 0,
    hash: "a".repeat(64),
    kind: "agent",
    outcome: "paused",
    error: new Error(`request failed: ${url} ${headers}`),
    history: [
      {
        role: "tool",
        kind: "toolResult",
        text: '{"password":"DEMO_VALUE","access_token":"DEMO_ACCESS","client_secret":987654,"safe":"keep"}',
      },
      { role: "assistant", kind: "text", text: `GET ${url}` },
    ],
  });
  for (const surface of [failure.diagnostic, failure.digest, buildRetryPrompt("original", failure)]) {
    assert.doesNotMatch(surface, /DEMO_(?:VALUE|ACCESS|URL|BEARER|BASIC)/);
  }
  assert.match(failure.digest, /Authorization: \[redacted\]/i);
  assert.match(failure.digest, /"password":"\[redacted\]"/);
  assert.match(failure.digest, /access_token=\[redacted\]/);
  assert.match(failure.digest, /"client_secret":"?\[redacted\]"?/);
  assert.doesNotMatch(failure.digest, /987654/);
  assert.match(failure.digest, /"safe":"keep"/);
  const persisted = sanitizePersistedAgentFailures([failure])[0];
  assert.doesNotMatch(persisted.digest, /DEMO_(?:VALUE|ACCESS|URL|BEARER|BASIC)/);
  const toolDigest = buildFailureDigest([{ role: "tool", kind: "toolResult", text: "z".repeat(1000) }]);
  assert.ok(toolDigest.length < 300);
});

test("failure digest redacts credentials inside nested serialized JSON before persistence and retry", () => {
  const nestedBody = JSON.stringify({
    body: JSON.stringify({
      password: "DEMO_NESTED_PASSWORD",
      access_token: "DEMO_NESTED_ACCESS",
      safe: "keep-nested",
    }),
  });
  const deeperBody = JSON.stringify({
    payload: JSON.stringify({
      request: JSON.stringify({ password: "DEMO_DEEP_PASSWORD", safe: "keep-deep" }),
    }),
  });
  const failure = makeAgentFailure({
    frameRunId: "run",
    index: 0,
    hash: "a".repeat(64),
    kind: "agent",
    outcome: "paused",
    error: new Error("timed out"),
    history: [
      { role: "tool", kind: "toolResult", toolName: "read", text: nestedBody },
      { role: "tool", kind: "toolResult", toolName: "read", text: deeperBody },
      {
        role: "assistant",
        kind: "text",
        text: 'request body = {\\"password\\":\\"DEMO_ESCAPED_PASSWORD\\"}',
      },
    ],
  });
  const persisted = sanitizePersistedAgentFailures([failure])[0];
  for (const surface of [failure.digest, persisted.digest, buildRetryPrompt("original", failure)]) {
    assert.doesNotMatch(surface, /DEMO_(?:NESTED|DEEP|ESCAPED)/);
  }
  assert.match(failure.digest, /keep-nested/);
  assert.match(failure.digest, /keep-deep/);
});

test("persisted failures are sanitized, deduplicated, hash-validated, and capped", () => {
  const hash = "a".repeat(64);
  const valid = {
    callId: "run:0",
    frameRunId: "run",
    index: 0,
    hash,
    kind: "agent",
    outcome: "failed",
    diagnostic: "bad",
    digest: "details",
  };
  assert.deepEqual(sanitizePersistedAgentFailures([valid, valid, { ...valid, callId: "bad", index: 1 }, null]), [
    valid,
  ]);
  assert.deepEqual(sanitizePersistedAgentFailures([{ ...valid, hash: "not-a-hash" }]), []);
  assert.deepEqual(sanitizePersistedAgentFailures([{ ...valid, outcome: "unknown" }]), []);
  const boundedDigest = sanitizePersistedAgentFailures([{ ...valid, digest: "x".repeat(100_000) }])[0].digest;
  assert.ok(boundedDigest.length <= 3600 && boundedDigest.length > 3500);

  let list = [];
  for (let index = 0; index < MAX_AGENT_FAILURES + 5; index++) {
    list = upsertAgentFailure(
      list,
      makeAgentFailure({
        frameRunId: "run",
        index,
        hash,
        kind: "agent",
        outcome: "failed",
        error: new Error("bad"),
      }),
    );
  }
  assert.equal(list.length, MAX_AGENT_FAILURES);
  assert.equal(list[0].index, 5);
});

test("makeAgentFailure marks structured connection errors and preserves path metadata", () => {
  const failure = makeAgentFailure({
    frameRunId: "run-nested1",
    index: 2,
    hash: "b".repeat(64),
    kind: agentFailureKind(new WorkflowError("x", WorkflowErrorCode.AGENT_CONNECTION_FAILURE)),
    outcome: "paused",
    error: new Error("lost"),
  });
  assert.equal(failure.callId, "run-nested1:2");
  assert.equal(failure.kind, "connection");
});
