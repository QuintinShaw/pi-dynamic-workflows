import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyProviderLimit,
  extractProviderErrorMessage,
  isProviderInsufficientBalance,
  isProviderPauseError,
  isProviderUsageLimit,
  WorkflowError,
  WorkflowErrorCode,
  wrapError,
} from "../src/errors.js";
import { parseResetHintMs } from "../src/usage-limit-scheduler.js";

describe("classifyProviderLimit", () => {
  it("matches the documented provider usage/quota/rate-limit wordings", () => {
    const cases = [
      "You have hit your ChatGPT usage limit (plus plan).",
      "Codex usage limit reached (plus plan). Resets in ~3h. Current premium: 5h 100%, weekly 42%.",
      "insufficient_quota",
      "You exceeded your current quota, please check your plan and billing details.",
      "Error 429: too many requests",
      "rate limit exceeded",
      "GoUsageLimitError",
      "You're out of extra usage. Add more at claude.ai/settings/usage and keep going.",
      "You are out of your extra usage",
      "You've run out of extra usage.",
      "out of  included usage",
    ];
    for (const text of cases) {
      const result = classifyProviderLimit(text);
      assert.equal(result.matched, true, `should match: ${text}`);
      assert.equal(result.kind, "usage_limit", `should classify as usage_limit: ${text}`);
    }
  });

  it("classifies 402 and insufficient-balance walls as balance_exhausted and extracts top-up remedy", () => {
    const opencode402 =
      '402 {"type":"error","error":{"type":"invalid_request_error","message":"Insufficient balance. Top up at https://opencode.ai/console/wrk_01KFNS9NNYXKM6MXNSBQXDKPXK/billing?credits=1."}}';
    const r1 = classifyProviderLimit(opencode402);
    assert.equal(r1.matched, true);
    assert.equal(r1.kind, "balance_exhausted");
    assert.equal(r1.resetHint, undefined);
    assert.equal(r1.remedy, "Top up at https://opencode.ai/console/wrk_01KFNS9NNYXKM6MXNSBQXDKPXK/billing?credits=1");
    assert.equal(
      extractProviderErrorMessage(opencode402),
      "402 Insufficient balance. Top up at https://opencode.ai/console/wrk_01KFNS9NNYXKM6MXNSBQXDKPXK/billing?credits=1.",
    );

    const otherCases = [
      "402 Payment Required",
      "HTTP 402: insufficient credits",
      "402 Insufficient account funds",
      "Credit balance is too low. Add more credits at https://console.example.com/billing",
      "Your available balance is zero. Please purchase credits.",
    ];
    for (const text of otherCases) {
      const result = classifyProviderLimit(text);
      assert.equal(result.matched, true, `should match: ${text}`);
      assert.equal(result.kind, "balance_exhausted", `should classify as balance_exhausted: ${text}`);
    }
  });

  it("does NOT match benign text, unrelated numbers like line 402, or transient 5xx errors", () => {
    for (const text of [
      "file not found",
      "file line 402 not found",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "TypeError: x is not a function",
      "agent exploded",
      "overloaded_error",
      "ran out of usage examples",
      undefined,
    ]) {
      assert.equal(classifyProviderLimit(text).matched, false, `should not match: ${text}`);
    }
  });

  it("extracts the verbatim reset hint when present, undefined otherwise", () => {
    assert.equal(classifyProviderLimit("Codex usage limit reached. Resets in ~3h.").resetHint, "Resets in ~3h");
    assert.equal(
      classifyProviderLimit("usage limit reached, resets at 2026-06-20T06:00:00Z.").resetHint,
      "resets at 2026-06-20T06:00:00Z",
    );
    assert.equal(classifyProviderLimit("insufficient_quota").resetHint, undefined);
  });

  it("extracts the pi-ai Codex 'Try again in ~N min' hint (audit2 #10)", () => {
    assert.equal(
      classifyProviderLimit("You have hit your ChatGPT usage limit (plus plan). Try again in ~299 min.").resetHint,
      "Try again in ~299 min",
    );
    // The extracted hint feeds the scheduler's parser end-to-end.
    assert.equal(
      parseResetHintMs(classifyProviderLimit("usage limit reached. Try again in ~299 min.").resetHint),
      299 * 60_000,
    );
  });
});

describe("wrapError provider-limit classification", () => {
  it("classifies a thrown usage-limit Error as non-recoverable PROVIDER_USAGE_LIMIT (defense for a throwing SDK)", () => {
    const e = wrapError(new Error("Codex usage limit reached (plus plan). Resets in ~3h."), { agentLabel: "a" });
    assert.equal(e.code, WorkflowErrorCode.PROVIDER_USAGE_LIMIT);
    assert.equal(e.recoverable, false);
    assert.equal(e.resetHint, "Resets in ~3h");
    assert.equal(e.agentLabel, "a");
  });

  it("classifies a thrown 402/insufficient-balance Error as non-recoverable PROVIDER_INSUFFICIENT_BALANCE", () => {
    const e = wrapError(
      new Error("402 Insufficient balance. Top up at https://opencode.ai/console/billing?credits=1."),
      { agentLabel: "key-test", model: "opencode-go/qwen3.7-plus" },
    );
    assert.equal(e.code, WorkflowErrorCode.PROVIDER_INSUFFICIENT_BALANCE);
    assert.equal(e.recoverable, false);
    assert.equal(e.agentLabel, "key-test");
    assert.equal(e.model, "opencode-go/qwen3.7-plus");
    assert.equal(e.remedy, "Top up at https://opencode.ai/console/billing?credits=1");
  });

  it("keeps transient overloaded/5xx errors as recoverable AGENT_EXECUTION_ERROR (not a quota pause)", () => {
    const e = wrapError(new Error("overloaded_error: server is busy"));
    assert.equal(e.code, WorkflowErrorCode.AGENT_EXECUTION_ERROR);
    assert.equal(e.recoverable, true);
  });

  it("passes an existing WorkflowError through unchanged", () => {
    const orig = new WorkflowError("nope", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, { recoverable: false });
    assert.equal(wrapError(orig), orig);
  });
});

describe("isProviderUsageLimit / isProviderInsufficientBalance / isProviderPauseError", () => {
  it("distinguishes usage limits from insufficient-balance errors while grouping both as pause errors", () => {
    const usage = new WorkflowError("x", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, { recoverable: false });
    const balance = new WorkflowError("x", WorkflowErrorCode.PROVIDER_INSUFFICIENT_BALANCE, { recoverable: false });
    const other = new WorkflowError("x", WorkflowErrorCode.SCHEMA_NONCOMPLIANCE);

    assert.equal(isProviderUsageLimit(usage), true);
    assert.equal(isProviderUsageLimit(balance), false);
    assert.equal(isProviderInsufficientBalance(balance), true);
    assert.equal(isProviderInsufficientBalance(usage), false);
    assert.equal(isProviderPauseError(usage), true);
    assert.equal(isProviderPauseError(balance), true);
    assert.equal(isProviderPauseError(other), false);
    assert.equal(isProviderUsageLimit(new Error("usage limit")), false);
  });
});
