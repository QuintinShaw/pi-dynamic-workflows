import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createEffortState, effortDirective } from "../src/effort-command.js";
import { registerWorkflowCommands } from "../src/workflow-commands.js";
import { buildForcedWorkflowPrompt, installWorkflowKeywordArming, WORKFLOW_TOOL_NAME } from "../src/workflow-editor.js";
import type { WorkflowManager } from "../src/workflow-manager.js";

type Handler = (args: string, ctx: any) => Promise<void>;
type EventHandler = (...args: any[]) => any;

/** Capture the registered command + outputs for assertions. */
function harness(
  managerOverrides: Record<string, any> = {},
  commandOptions: Record<string, any> = {},
  initialTools: string[] = [WORKFLOW_TOOL_NAME],
  harnessOptions: {
    withUserMessage?: boolean;
    sendMessageImpl?: (
      m: { customType?: string; content?: string },
      options?: { triggerTurn?: boolean; deliverAs?: string },
    ) => Promise<void>;
    userMessageImpl?: (content: string, options?: Record<string, unknown>) => Promise<void>;
  } = {},
) {
  const printed: string[] = [];
  const sent: Array<{
    customType?: string;
    content?: string;
    options?: { triggerTurn?: boolean; deliverAs?: string };
  }> = [];
  const userMessages: Array<{ content: string; options?: Record<string, unknown> }> = [];
  const notified: Array<{ message: string; type?: string }> = [];
  const calls: string[] = [];
  const activeTools = [...initialTools];
  const commands = new Map<string, Handler>();
  const handlers = new Map<string, EventHandler>();

  const pi: Partial<ExtensionAPI> & { handlers?: Map<string, EventHandler> } = {
    getCommands: () => [],
    registerCommand: (name: string, opts: { handler: Handler }) => {
      commands.set(name, opts.handler);
    },
    on: (event: string, handler: EventHandler) => {
      handlers.set(event, handler);
    },
    sendMessage:
      harnessOptions.sendMessageImpl ??
      (async (m, options) => {
        sent.push({ ...m, options });
        if (!options && typeof m.content === "string") printed.push(m.content);
      }),
    sendUserMessage:
      harnessOptions.withUserMessage === false
        ? undefined
        : async (content: string, options?: Record<string, unknown>) => {
            if (harnessOptions.userMessageImpl) {
              await harnessOptions.userMessageImpl(content, options);
            } else {
              userMessages.push({ content, options });
            }
          },
    getActiveTools: () => [...activeTools],
    setActiveTools: (toolNames: string[]) => {
      activeTools.splice(0, activeTools.length, ...toolNames);
    },
    handlers,
  };

  const manager: Partial<WorkflowManager> = {
    listRuns: () => [],
    getSnapshot: () => null,
    getRun: () => undefined,
    stop: (id: string) => {
      calls.push(`stop:${id}`);
      return true;
    },
    pause: (id: string) => {
      calls.push(`pause:${id}`);
      return true;
    },
    resume: async (id: string) => {
      calls.push(`resume:${id}`);
      return false;
    },
    deleteRun: (id: string) => {
      calls.push(`rm:${id}`);
      return true;
    },
    ...managerOverrides,
  };

  registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager, commandOptions);
  const ctx = {
    isIdle: () => true,
    ui: { notify: (message: string, type?: string) => notified.push({ message, type }) },
  };
  const run = (args: string, ctxOverrides: Record<string, unknown> = {}) => {
    const handler = commands.get("workflows");
    if (!handler) throw new Error("command not registered");
    return handler(args, { ...ctx, ...ctxOverrides });
  };
  return { run, printed, sent, userMessages, notified, calls, activeTools, pi, handlers };
}

function installArmingFor(h: ReturnType<typeof harness>, effort = createEffortState()): void {
  installWorkflowKeywordArming(h.pi as unknown as ExtensionAPI, effort, {
    settingsStore: {
      load: () => ({ keywordTriggerEnabled: true }),
      save: () => {},
    },
  });
}

test("/workflows list shows empty hint when no runs", async () => {
  const h = harness();
  await h.run("list");
  assert.match(h.printed[0], /No workflow runs yet/);
});

test("/workflows (no args) defaults to list", async () => {
  const h = harness({
    listRuns: () => [{ runId: "run-1", workflowName: "demo", status: "completed", phases: [], agents: [], logs: [] }],
  });
  await h.run("");
  assert.match(h.printed[0], /Workflow runs:/);
  assert.match(h.printed[0], /run-1/);
});

test("/workflows (no args) in RPC mode prints the text list even though hasUI is true", async () => {
  // RPC hosts (e.g. Paseo) report hasUI=true because dialogs and notifications
  // work over the extension-UI protocol — but the navigator is a ui.custom()
  // TUI component that no-ops there. The command must fall back to plain text.
  const h = harness({
    listRuns: () => [{ runId: "run-1", workflowName: "demo", status: "completed", phases: [], agents: [], logs: [] }],
  });
  await h.run("", { mode: "rpc", hasUI: true });
  assert.match(h.printed[0], /Workflow runs:/);
  assert.match(h.printed[0], /run-1/);
});

test("/workflows ui in RPC mode falls back to the text list", async () => {
  const h = harness();
  await h.run("ui", { mode: "rpc", hasUI: true });
  assert.match(h.printed[0], /No workflow runs yet/);
});

test("/workflows (no args) in TUI mode opens the navigator", async () => {
  let customCalled = false;
  const h = harness();
  await h.run("", {
    mode: "tui",
    hasUI: true,
    ui: {
      notify: () => {},
      custom: () => {
        customCalled = true;
        return Promise.resolve();
      },
    },
  });
  assert.equal(customCalled, true, "should open the ui.custom() navigator in the TUI");
  assert.equal(h.printed.length, 0, "should not print the text list when the navigator opened");
});

test("/workflows run without prompt warns usage", async () => {
  const h = harness();
  await h.run("run");
  assert.equal(h.sent.length, 0);
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage: \/workflows run \[off\|high\|ultra\] <prompt>/);
});

test("/workflows run <prompt> sends a clean normal user message and restores a visible workflow chat message", async () => {
  const h = harness();
  const effort = createEffortState();
  installArmingFor(h, effort);
  await h.run("run audit auth boundaries");
  assert.equal(h.userMessages.length, 1);
  assert.equal(h.sent.length, 0, "must not send a separate workflow-run custom message");
  assert.equal(h.userMessages[0].content, "audit auth boundaries");
  assert.deepEqual(h.userMessages[0].options, { deliverAs: "followUp", expandPromptTemplates: false });
  assert.deepEqual(h.activeTools, [WORKFLOW_TOOL_NAME], "does not duplicate an already-active workflow tool");

  const sections: Record<string, string> = { earlier_extension: "KEEP_EARLIER" };
  const beforeResult = h.handlers.get("before_agent_start")?.({
    prompt: "audit auth boundaries",
    systemPromptOptions: { sections },
  });
  assert.deepEqual(beforeResult, {
    message: {
      customType: "workflow-run",
      content: buildForcedWorkflowPrompt("audit auth boundaries"),
      display: true,
    },
  });
  assert.deepEqual(sections, { earlier_extension: "KEEP_EARLIER" }, "forced turns stay out of system sections");
  const content = buildForcedWorkflowPrompt("audit auth boundaries");
  // #P5: /workflows run is an explicit command → forcing directive (no question-escape).
  assert.doesNotMatch(content, /answer it directly and stay/i, "no question-answer escape");
  assert.match(content, /Call the `workflow` tool now/i, "forces the tool call");

  assert.equal(
    h.handlers.get("before_agent_start")?.({ prompt: "a later ordinary prompt", systemPromptOptions: { sections } }),
    undefined,
    "forced message is consumed once",
  );
  assert.equal(sections.pi_dynamic_workflows_armed, undefined);
});

test("/workflows run uses the self-contained custom message path while busy", async () => {
  const effort = createEffortState();
  effort.level = "ultra";
  const h = harness({}, { effort });
  await h.run("run high queued prompt", { isIdle: () => false });
  assert.equal(h.userMessages.length, 0, "busy turns must not depend on the clean-message hook path");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].customType, "workflow-run");
  assert.equal(h.sent[0].content, buildForcedWorkflowPrompt("queued prompt", effortDirective("high")));
  assert.equal(h.sent[0].options?.triggerTurn, true);
  assert.equal(h.sent[0].options?.deliverAs, "followUp");
});

test("/workflows run notifies error when sendUserMessage rejects, does not fallback or retry", async () => {
  const h = harness({}, {}, [WORKFLOW_TOOL_NAME], {
    userMessageImpl: async () => {
      throw new Error("send failed");
    },
  });
  installArmingFor(h);
  await h.run("run audit auth");
  assert.ok(
    h.notified.some((n) => n.message === "Could not start the workflow turn."),
    "should notify the error message",
  );
  assert.equal(h.sent.length, 0, "must not retry via the legacy custom-message path");
  const sections: Record<string, string> = {};
  const beforeResult = h.handlers.get("before_agent_start")?.({
    prompt: "audit auth",
    systemPromptOptions: { sections },
  });
  assert.equal(beforeResult, undefined, "failed submit cancels its forced message arm");
  assert.equal(sections.pi_dynamic_workflows_armed, undefined);
});

test("/workflows run falls back to the legacy custom message when sendUserMessage is unavailable", async () => {
  const h = harness({}, {}, [WORKFLOW_TOOL_NAME], { withUserMessage: false });
  await h.run("run audit auth");
  assert.equal(h.userMessages.length, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].customType, "workflow-run");
  assert.equal(h.sent[0].content, buildForcedWorkflowPrompt("audit auth"));
});

test("/workflows run adds the workflow tool when absent and does not depend on the keyword trigger", async () => {
  const h = harness({}, {}, ["bash", "read"]);
  await h.run("run summarize the auth module");
  assert.deepEqual(h.activeTools, ["bash", "read", WORKFLOW_TOOL_NAME]);
  assert.equal(h.userMessages[0].content, "summarize the auth module");
});

test("/workflows run carries standing effort directives transiently", async () => {
  const effort = createEffortState();
  effort.level = "ultra";
  const h = harness({}, { effort });
  installArmingFor(h, effort);
  await h.run("run do X");
  assert.equal(h.userMessages[0].content, "do X");
  const sections: Record<string, string> = {};
  assert.deepEqual(h.handlers.get("before_agent_start")?.({ prompt: "do X", systemPromptOptions: { sections } }), {
    message: {
      customType: "workflow-run",
      content: buildForcedWorkflowPrompt("do X", effortDirective("ultra")),
      display: true,
    },
  });
  assert.equal(sections.pi_dynamic_workflows_armed, undefined);
});

test("/workflows run accepts per-run effort modifiers", async () => {
  const cases: Array<[string, "off" | "high" | "ultra", string]> = [
    ["off", "off", "audit auth"],
    ["high", "high", "audit auth"],
    ["ultra", "ultra", "audit auth"],
    ["Off", "off", "audit auth"],
    ["HIGH", "high", "audit auth"],
    ["UlTrA", "ultra", "audit auth"],
  ];
  for (const [modifier, level, prompt] of cases) {
    const h = harness();
    installArmingFor(h);
    await h.run(`run ${modifier} ${prompt}`);
    assert.equal(h.userMessages.length, 1, `${modifier} should send one clean workflow turn`);
    assert.equal(h.userMessages[0].content, prompt);
    const sections: Record<string, string> = {};
    assert.deepEqual(h.handlers.get("before_agent_start")?.({ prompt, systemPromptOptions: { sections } }), {
      message: {
        customType: "workflow-run",
        content: buildForcedWorkflowPrompt(prompt, effortDirective(level)),
        display: true,
      },
    });
    assert.equal(sections.pi_dynamic_workflows_armed, undefined);
    assert.match(h.notified[0]?.message ?? "", new RegExp(`Running workflow: ${prompt}`));
  }
});

test("/workflows run modifiers override standing effort without changing it", async () => {
  const standing = createEffortState();
  standing.level = "ultra";
  const h = harness({}, { effort: standing });
  installArmingFor(h, standing);
  await h.run("run off do X");
  await h.run("run high do Y");
  assert.equal(h.userMessages[0].content, "do X");
  assert.equal(h.userMessages[1].content, "do Y");
  const sections: Record<string, string> = {};
  assert.equal(
    (
      h.handlers.get("before_agent_start")?.({ prompt: "do X", systemPromptOptions: { sections } }) as {
        message?: { content?: string };
      }
    ).message?.content,
    buildForcedWorkflowPrompt("do X"),
  );
  assert.equal(
    (
      h.handlers.get("before_agent_start")?.({ prompt: "do Y", systemPromptOptions: { sections } }) as {
        message?: { content?: string };
      }
    ).message?.content,
    buildForcedWorkflowPrompt("do Y", effortDirective("high")),
  );
  assert.equal(standing.level, "ultra", "one command must not change session effort");

  const off = createEffortState();
  const h2 = harness({}, { effort: off });
  installArmingFor(h2, off);
  await h2.run("run ultra do Z");
  assert.equal(h2.userMessages[0].content, "do Z");
  const sections2: Record<string, string> = {};
  assert.deepEqual(
    h2.handlers.get("before_agent_start")?.({ prompt: "do Z", systemPromptOptions: { sections: sections2 } }),
    {
      message: {
        customType: "workflow-run",
        content: buildForcedWorkflowPrompt("do Z", effortDirective("ultra")),
        display: true,
      },
    },
  );
  assert.equal(off.level, "off", "one command must not change session effort");
});

test("/workflows run only consumes exact effort modifiers", async () => {
  const h = harness();
  await h.run("run high-level audit auth");
  assert.equal(h.userMessages[0].content, "high-level audit auth");

  const missing = harness();
  for (const modifier of ["off", "high", "ultra", "HIGH"]) {
    await missing.run(`run ${modifier}`);
  }
  assert.equal(missing.userMessages.length, 0);
  assert.equal(missing.notified.length, 4);
  assert.ok(
    missing.notified.every(
      (n) => n.type === "warning" && /Usage: \/workflows run \[off\|high\|ultra\] <prompt>/.test(n.message),
    ),
  );
});

test("/workflows stop <id> calls manager.stop", async () => {
  const h = harness();
  await h.run("stop run-9");
  assert.deepEqual(h.calls, ["stop:run-9"]);
});

test("/workflows status <id> renders a persisted run", async () => {
  const h = harness({
    listRuns: () => [
      {
        runId: "run-7",
        workflowName: "audit",
        status: "completed",
        phases: ["Scan"],
        agents: [{ id: 1, label: "scan files", status: "done", prompt: "x" }],
        logs: [],
        tokenUsage: { input: 10, output: 5, total: 15 },
      },
    ],
  });
  await h.run("status run-7");
  assert.match(h.printed[0], /audit \(run-7\)/);
  assert.match(h.printed[0], /scan files/);
});

for (const status of ["completed", "failed", "aborted", "paused"] as const) {
  test(`/workflows status <id> labels a retained live snapshot as ${status}`, async () => {
    const snapshot = {
      name: "audit",
      phases: ["Scan"],
      currentPhase: "Scan",
      logs: [],
      agents: [{ id: 1, label: "scan files", status: "done", prompt: "x" }],
      agentCount: 1,
      runningCount: 0,
      doneCount: 1,
      errorCount: 0,
    };
    const h = harness({
      getRun: () => ({ runId: "run-7", status, snapshot }),
      getSnapshot: () => snapshot,
    });

    await h.run("status run-7");

    assert.match(h.printed[0], new RegExp(`^Workflow ${status}\\n`));
    assert.doesNotMatch(h.printed[0], /Workflow running/);
  });
}

test("/workflows previews repeat calls and only opts into sibling reuse on request", async () => {
  const run = {
    runId: "r",
    workflowName: "demo",
    status: "paused",
    logs: [],
    phases: [],
    agents: ["a", "b"].map((label, index) => ({
      id: index + 1,
      label,
      prompt: label,
      status: index ? "done" : "skipped",
      callId: `r:${index}`,
      dispatchGroup: "r:0",
    })),
    journal: [{ index: 1, runId: "r" }],
  };
  const modes: unknown[] = [];
  const h = harness({
    listRuns: () => [run],
    getPersistence: () => ({ load: () => run }),
    resume: async (_id: string, opts: unknown) => {
      assert.match(h.notified.at(-1)?.message ?? "", /Resume estimate/);
      modes.push(opts);
      return true;
    },
  });
  await h.run("status r");
  assert.match(h.printed[0], /repeat: b.*replay-completed/s);
  await h.run("resume r");
  await h.run("resume r replay-completed");
  await h.run("resume r typo");
  assert.deepEqual(modes, [undefined, { resumeMode: "replay-completed" }]);
  assert.match(h.notified[2].message, /reuse 1, execute 1/);
});

test("/workflows status without id warns", async () => {
  const h = harness();
  await h.run("status");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
});

test("registerWorkflowCommands is idempotent (skips when already registered)", () => {
  let registrations = 0;
  const pi: Partial<ExtensionAPI> = {
    getCommands: () => [{ name: "workflows" }],
    registerCommand: () => {
      registrations++;
    },
  };
  registerWorkflowCommands(pi as unknown as ExtensionAPI, {} as unknown as WorkflowManager);
  assert.equal(registrations, 0);
});

test("/workflows status watches a running run: live status bar + prints on completion", async () => {
  const snapshot = {
    name: "demo",
    phases: ["Run"],
    currentPhase: "Run",
    logs: [],
    agents: [{ id: 1, label: "a", status: "running", prompt: "x" }],
    agentCount: 1,
    runningCount: 1,
    doneCount: 0,
    errorCount: 0,
  };
  const manager: any = new EventEmitter();
  manager.getRun = (id: string) => (id === "run-1" ? { runId: "run-1", status: "running", snapshot } : undefined);
  manager.getSnapshot = () => null;
  manager.listRuns = () => [];

  const statusLine: Array<string | undefined> = [];
  const printed: string[] = [];
  let handler: ((a: string, c: any) => Promise<void>) | undefined;
  const pi: any = {
    getCommands: () => [],
    registerCommand: (_n: string, o: any) => {
      handler = o.handler;
    },
    sendMessage: async (m: any) => printed.push(m.content),
  };
  registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager);
  const ctx = { ui: { notify: () => {}, setStatus: (_k: string, t?: string) => statusLine.push(t) } };

  assert.ok(handler, "handler should exist");
  await handler("status run-1", ctx);
  assert.ok(
    statusLine.some((s) => typeof s === "string"),
    "sets a live status line",
  );
  assert.equal(printed.length, 0, "does not print until the run finishes");

  // Mark done and emit completion -> watcher prints the final snapshot and clears status.
  snapshot.agents[0].status = "done";
  manager.emit("complete", { runId: "run-1" });
  assert.equal(printed.length, 1, "prints final snapshot on completion");
  assert.ok(statusLine.includes(undefined), "clears the status line");
});

for (const [status, event] of [
  ["completed", "complete"],
  ["failed", "error"],
  ["aborted", "stopped"],
  ["paused", "paused"],
] as const) {
  test(`/workflows watch prints the final ${status} status`, async () => {
    const snapshot = {
      name: "demo",
      phases: ["Run"],
      currentPhase: "Run",
      logs: [],
      agents: [{ id: 1, label: "a", status: "running", prompt: "x" }],
      agentCount: 1,
      runningCount: 1,
      doneCount: 0,
      errorCount: 0,
    };
    const manager: any = new EventEmitter();
    let currentStatus: string = "running";
    manager.getRun = (id: string) =>
      id === "run-watch" ? { runId: "run-watch", status: currentStatus, snapshot } : undefined;
    manager.getSnapshot = () => null;
    manager.listRuns = () => [];

    const printed: string[] = [];
    let handler: ((a: string, c: any) => Promise<void>) | undefined;
    const pi: any = {
      getCommands: () => [],
      registerCommand: (_n: string, o: any) => {
        handler = o.handler;
      },
      sendMessage: async (m: any) => printed.push(m.content),
    };
    registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager);
    const ctx = { ui: { notify: () => {}, setStatus: () => {} } };

    assert.ok(handler, "handler should exist");
    await handler("watch run-watch", ctx);
    currentStatus = status;
    manager.emit(event, { runId: "run-watch" });

    assert.match(printed[0], new RegExp(`^Workflow ${status}\\n`));
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// pause — calls manager.pause, shows notify
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows pause <id> calls manager.pause and notifies Paused", async () => {
  const h = harness();
  await h.run("pause run-p1");
  assert.deepEqual(h.calls, ["pause:run-p1"], "should call manager.pause");
  assert.equal(h.notified.length, 1);
  assert.match(h.notified[0].message, /Paused.+run-p1/);
});

test("/workflows pause without id warns usage", async () => {
  const h = harness();
  await h.run("pause");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage/);
});

test("/workflows pause <id> warns when manager.pause returns false", async () => {
  const h = harness({ pause: () => false });
  await h.run("pause run-nonexistent");
  assert.ok(
    h.notified.some((n) => n.message.includes("Cannot pause")),
    "should show cannot pause",
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// resume — calls manager.resume, shows notify
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows resume <id> calls manager.resume and notifies Resumed", async () => {
  const h = harness({
    resume: async (id: string) => {
      h.calls.push(`resume:${id}`);
      return true;
    },
  });
  await h.run("resume run-r1");
  assert.ok(
    h.calls.some((c) => c.startsWith("resume:run-r1")),
    "should call manager.resume",
  );
  assert.ok(
    h.notified.some((n) => n.message.includes("Resumed")),
    "should notify Resumed",
  );
});

test("/workflows resume without id warns usage", async () => {
  const h = harness();
  await h.run("resume");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage/);
});

test("/workflows resume <id> warns when resume returns false", async () => {
  const h = harness({ resume: async () => false });
  await h.run("resume run-fail");
  assert.ok(
    h.notified.some((n) => n.message.includes("Resume not available")),
    "should show not available",
  );
  assert.equal(h.notified.find((n) => n.message.includes("Resume not available"))?.type, "warning");
});

// ═══════════════════════════════════════════════════════════════════════════
// rm — calls manager.deleteRun, shows notify
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows rm <id> calls manager.deleteRun and notifies Removed", async () => {
  const h = harness();
  await h.run("rm run-del1");
  assert.deepEqual(h.calls, ["rm:run-del1"], "should call manager.deleteRun");
  assert.ok(
    h.notified.some((n) => n.message.includes("Removed")),
    "should notify Removed",
  );
});

test("/workflows rm without id warns usage", async () => {
  const h = harness();
  await h.run("rm");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage/);
});

test("/workflows rm <id> warns when deleteRun returns false", async () => {
  const h = harness({ deleteRun: () => false });
  await h.run("rm run-missing");
  assert.ok(
    h.notified.some((n) => n.message.includes("No run")),
    "should show No run",
  );
});

test("/workflows rm <id> distinguishes a lease refusal from 'no such run' (audit2 #16 r1)", async () => {
  const h = harness({
    deleteRun: () => false,
    getRun: () => ({ runId: "run-busy", status: "running" }),
  });
  await h.run("rm run-busy");
  const note = h.notified.find((n) => n.message.includes("run-busy"));
  assert.ok(note, "should notify about run-busy");
  assert.match(note.message, /active in another live session/, "should explain the refusal");
  assert.equal(note.type, "warning");
  assert.ok(!h.notified.some((n) => n.message.includes("No run")), "must not claim the leased run does not exist");
});

// ═══════════════════════════════════════════════════════════════════════════
// stop without id — warn usage
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows stop without id warns usage", async () => {
  const h = harness();
  await h.run("stop");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage/);
});

test("/workflows stop <id> shows Cannot stop when manager returns false", async () => {
  const h = harness({ stop: () => false, getRun: () => undefined });
  await h.run("stop run-nonexistent");
  assert.ok(
    h.notified.some((n) => n.message.includes("Cannot stop")),
    "should show cannot stop",
  );
  assert.equal(h.notified.find((n) => n.message.includes("Cannot stop"))?.type, "warning");
});

test("/workflows stop <id> notifies info (not warning) when stopped a real run", async () => {
  const h = harness({ stop: () => true, getRun: () => ({}) });
  await h.run("stop run-active");
  const stopMsg = h.notified.find((n) => n.message.includes("Stopped"));
  assert.ok(stopMsg, "should notify Stopped");
  assert.equal(stopMsg?.type, "info", "should be info when run was actually running");
});

// ═══════════════════════════════════════════════════════════════════════════
// save — saves a run's script as a saved workflow
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows save without name warns usage", async () => {
  const h = harness();
  await h.run("save");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Usage/);
});

test("/workflows save <name> warns when no storage configured", async () => {
  const h = harness();
  await h.run("save my-workflow");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "error");
  assert.match(h.notified[0].message, /Saving is not available/);
});

test("/workflows save <name> saves the most recent run with a script and registers a live command", async () => {
  const saved: Array<{ name: string; description?: string; script: string; location?: string }> = [];
  const storage = {
    save: (w: { name: string; description?: string; script: string; location?: string }) => {
      const idx = saved.findIndex((s) => s.name === w.name);
      if (idx >= 0) saved[idx] = w;
      else saved.push(w);
      return { ...w, id: "saved-1", path: `/tmp/${w.name}.json`, savedAt: "now" };
    },
    load: (name: string) => saved.find((s) => s.name === name) ?? null,
    list: () => saved,
  };

  const runs = [
    { runId: "old", workflowName: "old", status: "completed", script: null, agents: [], logs: [] },
    {
      runId: "recent",
      workflowName: "scan",
      status: "completed",
      script: "export const meta = { name: 'scan', description: 'scan' }; export SCRIPT_V1",
      agents: [],
      logs: [],
    },
  ];

  const started: string[] = [];
  const manager = {
    listRuns: () => runs,
    getSnapshot: () => null,
    getRun: () => undefined,
    pause: () => false,
    resume: async () => false,
    stop: () => false,
    deleteRun: () => false,
    startInBackground: (script: string) => {
      started.push(script);
      return { runId: "bg-from-save", promise: new Promise(() => {}) };
    },
  } as unknown as WorkflowManager;

  const commands: Array<{ name: string; handler: Handler; description?: string }> = [];
  let workflowsHandler: Handler | undefined;
  registerWorkflowCommands(
    {
      getCommands: () => commands.map((c) => ({ name: c.name })),
      registerCommand: (name: string, opts: { handler: Handler; description?: string }) => {
        commands.push({ name, handler: opts.handler, description: opts.description });
        if (name === "workflows") workflowsHandler = opts.handler;
      },
      sendMessage: async () => {},
    } as unknown as ExtensionAPI,
    manager,
    { storage, cwd: "/cwd" },
  );

  assert.ok(workflowsHandler, "workflows command must register");
  const notified: Array<{ message: string; type?: string }> = [];
  await workflowsHandler("save my-scan", {
    ui: { notify: (m: string, t?: string) => notified.push({ message: m, type: t }) },
  });

  assert.equal(saved.length, 1, "should persist one workflow");
  assert.equal(saved[0].name, "my-scan");
  assert.equal(saved[0].script, runs[1].script);
  assert.ok(
    notified.some((n) => n.message.includes("Saved") && n.message.includes("recent")),
    "should notify Saved with the source run id",
  );

  const savedCmd = commands.find((c) => c.name === "my-scan");
  assert.ok(savedCmd, "save must register /my-scan");
  await savedCmd.handler("", {
    ui: { notify: () => {}, setStatus: () => {} },
  });
  assert.deepEqual(started, [runs[1].script], "registered command must run via manager.startInBackground");
});

test("/workflows save <name> <runId> saves the specified run", async () => {
  const saved: Array<{ name: string; description: string; script: string }> = [];
  const storage: any = {
    save: (w: any) => {
      saved.push(w);
      return { ...w, id: "saved-2" };
    },
  };

  const runs = [
    {
      runId: "run-target",
      workflowName: "audit",
      status: "completed",
      script: "export const meta = { name: 'audit', description: 'audit' }",
      agents: [],
      logs: [],
    },
  ];

  // Override the handler for one invocation
  const { registerWorkflowCommands: reg2 } = await import("../src/workflow-commands.js");
  const notified: Array<{ message: string; type?: string }> = [];
  let handler: any;
  reg2(
    {
      getCommands: () => [{ name: "xxx" }],
      registerCommand: (_n: string, o: any) => {
        handler = o.handler;
      },
      sendMessage: async () => {},
    } as unknown as ExtensionAPI,
    {
      listRuns: () => runs,
      getSnapshot: () => null,
      getRun: () => undefined,
      pause: () => false,
      resume: async () => false,
      stop: () => false,
      deleteRun: () => false,
    } as unknown as WorkflowManager,
    { storage },
  );

  if (handler) {
    await handler("save target-name run-target", {
      ui: { notify: (m: string, t?: string) => notified.push({ message: m, type: t }) },
    });
  }
  assert.equal(saved.length, 1, "should save one workflow");
  assert.equal(saved[0].name, "target-name");
  assert.equal(saved[0].script, runs[0].script);
  assert.ok(
    notified.some((n) => n.message.includes("Saved")),
    "should notify Saved",
  );
});

test("/workflows save <name> <runId> warns when run has no script", async () => {
  const storage: any = { save: (w: any) => w };
  let handler: any;
  const { registerWorkflowCommands: reg3 } = await import("../src/workflow-commands.js");
  const notified: Array<{ message: string; type?: string }> = [];
  reg3(
    {
      getCommands: () => [{ name: "xxx" }],
      registerCommand: (_n: string, o: any) => {
        handler = o.handler;
      },
      sendMessage: async () => {},
    } as unknown as ExtensionAPI,
    {
      listRuns: () => [{ runId: "no-script", workflowName: "empty", status: "completed", agents: [], logs: [] }],
      getSnapshot: () => null,
      getRun: () => undefined,
      pause: () => false,
      resume: async () => false,
      stop: () => false,
      deleteRun: () => false,
    } as unknown as WorkflowManager,
    { storage },
  );

  if (handler) {
    await handler("save empty no-script", {
      ui: { notify: (m: string, t?: string) => notified.push({ message: m, type: t }) },
    });
  }
  assert.equal(notified.length, 1);
  assert.match(notified[0].message, /No run/, "should warn no script");
});

// ═══════════════════════════════════════════════════════════════════════════
// unknown subcommand
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows <unknown> warns usage", async () => {
  const h = harness();
  await h.run("bogus");
  assert.equal(h.notified.length, 1);
  assert.equal(h.notified[0].type, "warning");
  assert.match(h.notified[0].message, /Unknown subcommand/);
});

test("/workflows status watch ends when the run is deleted (audit2 #34)", async () => {
  const snapshot = {
    name: "demo",
    phases: [],
    logs: [],
    agents: [],
    agentCount: 1,
    runningCount: 1,
    doneCount: 0,
    errorCount: 0,
  };
  const manager: any = new EventEmitter();
  manager.getRun = (id: string) => (id === "run-1" ? { runId: "run-1", status: "running", snapshot } : undefined);
  manager.getSnapshot = () => null;
  manager.listRuns = () => [];

  const statusLine: Array<string | undefined> = [];
  let handler: ((a: string, c: any) => Promise<void>) | undefined;
  const pi: any = {
    getCommands: () => [],
    registerCommand: (_n: string, o: any) => {
      handler = o.handler;
    },
    sendMessage: async () => {},
  };
  registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager);
  const ctx = { ui: { notify: () => {}, setStatus: (_k: string, t?: string) => statusLine.push(t) } };
  assert.ok(handler);
  await handler("status run-1", ctx);
  const listenersBefore = progressAndFinalListenerCount(manager);
  assert.ok(listenersBefore > 0, "watch subscribed");

  // Deleting the watched run emits "deleted" — the watcher must finish and
  // remove every listener instead of leaking them for the process lifetime.
  manager.emit("deleted", { runId: "run-1" });
  assert.equal(progressAndFinalListenerCount(manager), 0, "all watch listeners removed on delete");
  assert.ok(statusLine.includes(undefined), "the status-bar entry is cleared");
});

function progressAndFinalListenerCount(manager: EventEmitter): number {
  return ["agentStart", "agentEnd", "phase", "log", "tokenUsage", "complete", "error", "stopped", "paused", "deleted"]
    .map((ev) => manager.listenerCount(ev))
    .reduce((a, b) => a + b, 0);
}

test("/workflows status watch survives a throwing sendMessage/setStatus (audit2 #37)", async () => {
  const snapshot = {
    name: "demo",
    phases: [],
    logs: [],
    agents: [],
    agentCount: 1,
    runningCount: 0,
    doneCount: 1,
    errorCount: 0,
  };
  const manager: any = new EventEmitter();
  // "running" — with a terminal status watchRun returns early and zero
  // listeners exist, making this test vacuous (r2).
  manager.getRun = (id: string) => (id === "run-1" ? { runId: "run-1", status: "running", snapshot } : undefined);
  manager.getSnapshot = () => null;
  manager.listRuns = () => [];
  let handler: ((a: string, c: any) => Promise<void>) | undefined;
  const pi: any = {
    getCommands: () => [],
    registerCommand: (_n: string, o: any) => {
      handler = o.handler;
    },
    sendMessage: () => {
      throw new Error("stale ctx");
    },
  };
  registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager);
  const ctx = {
    ui: {
      notify: () => {},
      setStatus: (_k: string, text?: string) => {
        // Throw only on the TEARDOWN call — the subscribe-time update() also
        // sets a status line and must succeed for listeners to register.
        if (text === undefined) throw new Error("stale ui");
      },
    },
  };
  assert.ok(handler);
  await handler("status run-1", ctx);
  assert.ok(progressAndFinalListenerCount(manager) > 0, "watch actually subscribed (non-vacuous)");
  assert.doesNotThrow(() => manager.emit("complete", { runId: "run-1" }), "finish swallows stale-ctx failures");
  assert.equal(progressAndFinalListenerCount(manager), 0, "listeners still torn down");
});

test("/workflows save <name> warns (not false-success) when the name is host-owned (audit2 #35)", async () => {
  const saved: Array<{ name: string; description?: string; script: string }> = [];
  const storage = {
    save: (w: { name: string; description?: string; script: string }) => {
      saved.push(w);
      return { ...w, id: "saved-1", path: `/tmp/${w.name}.json`, savedAt: "now" };
    },
    load: () => null,
    list: () => saved,
  };
  const runs = [
    {
      runId: "recent",
      workflowName: "scan",
      status: "completed",
      script: "export const meta = { name: 'scan', description: 'scan' }",
      agents: [],
      logs: [],
    },
  ];
  const manager = {
    listRuns: () => runs,
    getSnapshot: () => null,
    getRun: () => undefined,
    pause: () => false,
    resume: async () => false,
    stop: () => false,
    deleteRun: () => false,
  } as unknown as WorkflowManager;

  const commands: Array<{ name: string }> = [{ name: "host-owned" }]; // third-party command
  let workflowsHandler: Handler | undefined;
  registerWorkflowCommands(
    {
      getCommands: () => commands.map((c) => ({ name: c.name })),
      registerCommand: (name: string, opts: { handler: Handler }) => {
        if (name === "workflows") workflowsHandler = opts.handler;
      },
      sendMessage: async () => {},
    } as unknown as ExtensionAPI,
    manager,
    { storage, cwd: "/cwd" },
  );
  const notified: Array<{ message: string; type?: string }> = [];
  assert.ok(workflowsHandler);
  await workflowsHandler("save host-owned", {
    ui: { notify: (m: string, t?: string) => notified.push({ message: m, type: t }) },
  });
  assert.equal(saved.length, 0, "a host-owned name is rejected before persistence");
  assert.equal(notified.length, 1);
  assert.equal(notified[0].type, "warning", "a refused registration is a warning, not a success");
  assert.match(notified[0].message, /already provided/);
});

test("/workflows save rejects Pi built-in command names before persistence", async () => {
  const saved: Array<{ name: string; script: string }> = [];
  const storage = {
    save: (workflow: { name: string; script: string }) => {
      saved.push(workflow);
      return { ...workflow, description: workflow.name, location: "project" as const };
    },
    load: () => null,
    list: () => saved,
  };
  const manager = {
    listRuns: () => [
      {
        runId: "recent",
        workflowName: "model",
        status: "completed",
        script: "return 1",
        agents: [],
        logs: [],
      },
    ],
    getSnapshot: () => null,
    getRun: () => undefined,
    pause: () => false,
    resume: async () => false,
    stop: () => false,
    deleteRun: () => false,
  } as unknown as WorkflowManager;

  let workflowsHandler: Handler | undefined;
  registerWorkflowCommands(
    {
      getCommands: () => [],
      registerCommand: (name: string, opts: { handler: Handler }) => {
        if (name === "workflows") workflowsHandler = opts.handler;
      },
      sendMessage: async () => {},
    } as unknown as ExtensionAPI,
    manager,
    { storage, cwd: "/cwd" },
  );
  const notified: Array<{ message: string; type?: string }> = [];
  assert.ok(workflowsHandler);
  await workflowsHandler("save model", {
    ui: { notify: (m: string, t?: string) => notified.push({ message: m, type: t }) },
  });

  assert.equal(saved.length, 0);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].type, "warning");
  assert.match(notified[0].message, /reserved by Pi/);
});

test("/workflows save rejects Pi interactive-only command names before persistence", async () => {
  for (const name of ["debug", "arminsayshi", "dementedelves"]) {
    const saved: Array<{ name: string; script: string }> = [];
    const storage = {
      save: (workflow: { name: string; script: string }) => {
        saved.push(workflow);
        return { ...workflow, description: workflow.name, location: "project" as const };
      },
      load: () => null,
      list: () => saved,
    };
    const manager = {
      listRuns: () => [
        {
          runId: "recent",
          workflowName: name,
          status: "completed",
          script: "return 1",
          agents: [],
          logs: [],
        },
      ],
      getSnapshot: () => null,
      getRun: () => undefined,
      pause: () => false,
      resume: async () => false,
      stop: () => false,
      deleteRun: () => false,
    } as unknown as WorkflowManager;

    let workflowsHandler: Handler | undefined;
    registerWorkflowCommands(
      {
        getCommands: () => [],
        registerCommand: (commandName: string, opts: { handler: Handler }) => {
          if (commandName === "workflows") workflowsHandler = opts.handler;
        },
        sendMessage: async () => {},
      } as unknown as ExtensionAPI,
      manager,
      { storage, cwd: "/cwd" },
    );
    const notified: Array<{ message: string; type?: string }> = [];
    assert.ok(workflowsHandler);
    await workflowsHandler(`save ${name}`, {
      ui: { notify: (message: string, type?: string) => notified.push({ message, type }) },
    });

    assert.equal(saved.length, 0, `/${name} must not be persisted`);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].type, "warning");
    assert.match(notified[0].message, new RegExp(`/${name}.*reserved by Pi`));
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// live elapsed time in the watch status line
// ═══════════════════════════════════════════════════════════════════════════

test("/workflows status live line shows elapsed time and refreshes on a tick", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const startedAtMs = Date.now() - 62_000;
  const snapshot = {
    name: "demo",
    phases: ["Run"],
    currentPhase: "Run",
    logs: [],
    agents: [{ id: 1, label: "a", status: "running", prompt: "x" }],
    agentCount: 1,
    runningCount: 1,
    doneCount: 0,
    errorCount: 0,
    startedAtMs,
  };
  const manager: any = new EventEmitter();
  manager.getRun = (id: string) => (id === "run-1" ? { runId: "run-1", status: "running", snapshot } : undefined);
  manager.getSnapshot = () => null;
  manager.listRuns = () => [];

  const statusLine: Array<string | undefined> = [];
  let handler: ((a: string, c: any) => Promise<void>) | undefined;
  const pi: any = {
    getCommands: () => [],
    registerCommand: (_n: string, o: any) => {
      handler = o.handler;
    },
    sendMessage: async () => {},
  };
  registerWorkflowCommands(pi as unknown as ExtensionAPI, manager as unknown as WorkflowManager);
  const ctx = { ui: { notify: () => {}, setStatus: (_k: string, text?: string) => statusLine.push(text) } };

  await handler?.("status run-1", ctx);
  assert.ok(
    statusLine.some((line) => typeof line === "string" && line.includes("⏱ 1m0")),
    `live status line should carry elapsed time (got: ${JSON.stringify(statusLine)})`,
  );
  const before = statusLine.length;
  t.mock.timers.tick(1000);
  assert.ok(statusLine.length > before, "the watch tick refreshes the status line so elapsed advances");
  manager.emit("complete", { runId: "run-1" });
  const settled = statusLine.length;
  t.mock.timers.tick(3000);
  assert.equal(statusLine.length, settled, "completion clears the ticker");
});
