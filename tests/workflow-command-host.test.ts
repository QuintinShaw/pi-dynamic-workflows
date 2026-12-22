import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { runtimeOf } from "../src/agent.js";
import { _resetDeliveryRegistriesForTests } from "../src/task-panel.js";
import { saveWorkflowSettings } from "../src/workflow-settings.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";
import { fauxRegistry } from "./helpers/faux-registry.js";

function messageText(message: { content?: unknown } | undefined): string {
  if (!message || typeof message.content === "string") return message?.content ?? "";
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
    .join("");
}

function requestToolNames(context: {
  tools?: Array<{ name: string }>;
  messages: Array<{ role?: string; toolsAdded?: Array<{ name: string }> }>;
}): string[] {
  const tools =
    context.tools ??
    context.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []));
  return tools.map((tool) => tool.name);
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1200; i++) {
    if (check()) return;
    await delay(5);
  }
  throw new Error(`Timed out: ${label}`);
}

test("busy /workflows run behind an armed turn keeps the workflow tool and forced effort", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-dw-busy-queue-host-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  let session: sdk.AgentSession | undefined;
  let releaseFirst = () => {};

  try {
    await withFakeHomeAsync(home, async () => {
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const firstReleased = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let queuedTurnText: string | undefined;
      let queuedTurnToolNames: string[] | undefined;
      let childRan = false;
      const provider = "faux-busy-queue";
      const core = createFauxCore({
        provider,
        models: [{ id: "faux", contextWindow: 128000, maxTokens: 4096 }],
      });
      const script = `export const meta = { name: 'busy_queue_fixture', description: 'harmless local fixture' }
return await agent('QUEUED_CHILD')`;
      const responder = async (context: {
        messages: Array<{ role?: string; content?: unknown; toolsAdded?: Array<{ name: string }> }>;
        tools?: Array<{ name: string }>;
      }) => {
        const last = context.messages.at(-1);
        const lastText = messageText(last);
        if (last?.role === "user" && lastText.includes("FIRST_TURN")) {
          markFirstStarted();
          await firstReleased;
          return fauxAssistantMessage("First reply complete.");
        }
        if (last?.role === "toolResult") {
          return fauxAssistantMessage("Queued workflow finished.");
        }
        if (lastText.includes("QUEUED_CHILD")) {
          childRan = true;
          return fauxAssistantMessage("Controlled child result.");
        }
        if (lastText.includes("QUEUED_TASK")) {
          queuedTurnText ??= lastText;
          queuedTurnToolNames ??= requestToolNames(context);
          return fauxAssistantMessage(
            [{ type: "toolCall", id: "queued-workflow-call", name: "workflow", arguments: { script } }],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Unexpected host request.");
      };
      core.setResponses(Array.from({ length: 12 }, () => responder));
      const registry = await fauxRegistry(home, provider, core);
      const model = registry.find(provider, "faux");
      assert.ok(model);
      const runtime = runtimeOf(registry);

      const entry = new URL("../extensions/workflow.ts", import.meta.url).pathname;
      const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir: home,
        settingsManager: settings,
        additionalExtensionPaths: [entry],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await loader.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      session = (
        await sdk.createAgentSession({
          cwd,
          agentDir: home,
          model,
          modelRuntime: runtime,
          resourceLoader: loader,
          sessionManager: sdk.SessionManager.create(cwd, join(home, "sessions")),
          settingsManager: settings,
        })
      ).session;
      const extensionErrors: unknown[] = [];
      saveWorkflowSettings({ defaultEffort: "high" });
      await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
      assert.deepEqual(extensionErrors, []);
      const baselineTools = session.getActiveToolNames().filter((name) => name !== "workflow");
      session.setActiveToolsByName(baselineTools);

      const firstPrompt = session.prompt("FIRST_TURN please inspect this project carefully");
      await firstStarted;
      assert.equal(session.isIdle, false, "the first turn must still be streaming");
      await session.prompt("/workflows run high QUEUED_TASK. Reply only with the number.");
      await delay(25);
      assert.equal(queuedTurnText, undefined, "the queued command must wait for the in-flight turn");
      assert.equal(session.isIdle, false);

      releaseFirst();
      await firstPrompt;
      await until(
        () =>
          queuedTurnText !== undefined &&
          childRan &&
          session?.isIdle === true &&
          !session.getActiveToolNames().includes("workflow"),
        "queued workflow turn and tool restore",
      );
      assert.ok(queuedTurnText, "the queued provider turn must carry the workflow prompt");
      assert.ok(queuedTurnToolNames?.includes("workflow"), "the queued turn must see the workflow tool");
      assert.match(queuedTurnText, /\[\/workflows run/, "the forced instruction must reach the queued turn");
      assert.match(queuedTurnText, /Effort: HIGH/, "the run modifier's high effort must reach the queued turn");
      assert.equal(childRan, true, "the queued turn must execute the workflow tool with a subagent");
      assert.deepEqual(session.getActiveToolNames(), baselineTools, "original tools restore after the agent run");

      const workflowRuns = session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "workflow-run") as Array<{
        content?: unknown;
      }>;
      assert.equal(workflowRuns.length, 1);
      assert.match(String(workflowRuns[0].content), /QUEUED_TASK/);
      assert.match(String(workflowRuns[0].content), /Effort: HIGH/);
      assert.deepEqual(extensionErrors, []);
    });
  } finally {
    releaseFirst();
    session?.dispose();
    _resetDeliveryRegistriesForTests();
    rmSync(root, { recursive: true, force: true });
  }
});
