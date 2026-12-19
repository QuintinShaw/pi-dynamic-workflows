import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { withFakeHomeAsync } from "./fake-home.js";

/**
 * Run `fn` with an isolated HOME and a scripted faux provider registered on a
 * test-scoped ModelRuntime — no real credentials are touched and no network
 * call can happen; `setResponses` queues the scripted turns.
 */
export async function withFauxSession(
  fn: (ctx: {
    cwd: string;
    model: unknown;
    modelRuntime: ModelRuntime;
    setResponses: (msgs: unknown[]) => void;
    fauxAssistantMessage: typeof fauxAssistantMessage;
  }) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "pi-dw-faux-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-dw-faux-cwd-"));
  const core = createFauxCore({
    provider: "fauxtest",
    models: [{ id: "faux-model", name: "Faux Model", contextWindow: 128000, maxTokens: 4096 }],
  });
  try {
    await withFakeHomeAsync(home, async () => {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(home, "auth.json"),
        modelsPath: null,
      });
      modelRuntime.registerProvider("fauxtest", {
        name: "Faux Test",
        baseUrl: "http://127.0.0.1:9/faux",
        apiKey: "faux-dummy-key-not-used",
        api: core.api,
        streamSimple: core.streamSimple as never,
        models: core.models.map((m) => ({
          id: m.id,
          name: m.name ?? m.id,
          reasoning: false,
          input: ["text"] as ("text" | "image")[],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: m.contextWindow ?? 128000,
          maxTokens: m.maxTokens ?? 4096,
        })),
      });
      const model = modelRuntime.getModel("fauxtest", "faux-model") ?? core.getModel();
      await fn({
        cwd,
        model,
        modelRuntime,
        setResponses: (msgs) => core.setResponses(msgs as never),
        fauxAssistantMessage,
      });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}
