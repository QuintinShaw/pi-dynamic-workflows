import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowAgent } from "../src/agent.js";
import { WorkflowManager } from "../src/workflow-manager.js";
import { withFauxSession } from "./helpers/faux-session.js";

test("a real subagent connection failure pauses and manual resume retries with prior context", () =>
  withFauxSession(async ({ cwd, model, modelRuntime, setResponses, fauxAssistantMessage }) => {
    const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "socket reset" });
    (failure as { diagnostics?: unknown[] }).diagnostics = [
      {
        type: "provider_transport_failure",
        timestamp: Date.now(),
        error: { name: "Error", message: "socket reset", code: "ECONNRESET" },
      },
    ];
    let resumedPrompt = "";
    setResponses([
      failure,
      (context: { messages?: unknown[] }) => {
        resumedPrompt = JSON.stringify(context.messages ?? []);
        return fauxAssistantMessage("recovered");
      },
    ]);
    const manager = new WorkflowManager({
      cwd,
      autoResumeAgentFailures: true,
      agent: new WorkflowAgent({ cwd, session: { model: model as never, modelRuntime } }),
    });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(
      `export const meta = { name: 'real_connection_resume', description: 'real child retry' }\nreturn await agent("fetch data", { retries: 0 })`,
    );
    await promise.catch(() => {});
    const paused = manager.getPersistence().load(runId);
    assert.equal(paused?.status, "paused");
    assert.equal(paused?.pauseReason, "agent_failure");
    assert.equal(paused?.agentFailures?.[0]?.kind, "connection");
    assert.match(paused?.agentFailures?.[0]?.diagnostic ?? "", /socket reset/);
    assert.ok(paused?.agentFailureRetryAt, "connection pause schedules an automatic retry");

    assert.equal(await manager.resume(runId), true);
    for (let i = 0; i < 2000 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const final = manager.getPersistence().load(runId);
    assert.equal(final?.status, "completed");
    assert.equal(final?.result, "recovered");
    assert.equal(final?.agentFailures, undefined);
    assert.match(resumedPrompt, /<prior_attempt_summary>/);
    assert.match(resumedPrompt, /socket reset/);
  }));
