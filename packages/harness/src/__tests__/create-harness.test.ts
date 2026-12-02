import { Agent, type ModelProvider } from "@agentium/core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v3";
import {
  ability,
  createHarness,
  defineAbility,
  defineHarness,
  describeHarness,
  type ExecutionDriver,
  extendHarness,
  HarnessSessionConflict,
  InMemoryHarnessSessionStore,
  suppliedTools,
} from "../index.js";

const LOCAL = { tenantId: "local", userId: "local" };

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
function model(toolName?: string): ModelProvider {
  let step = 0;
  return {
    providerId: "fixture",
    modelId: "fixture",
    generate: vi.fn(async () =>
      toolName && step++ === 0
        ? {
            message: {
              role: "assistant" as const,
              content: null,
              toolCalls: [{ id: "call", name: toolName, arguments: {} }],
            },
            usage,
            finishReason: "tool_calls" as const,
            raw: {},
          }
        : { message: { role: "assistant" as const, content: "answer" }, usage, finishReason: "stop" as const, raw: {} },
    ),
    stream: async function* () {
      yield { type: "text" as const, text: "answer" };
      yield { type: "finish" as const, finishReason: "stop" as const, usage };
    },
  };
}
const tool = (name: string, execute = vi.fn(async () => "done")) => ({
  name,
  description: name,
  parameters: z.object({}),
  execute,
});

describe("createHarness", () => {
  it("runs an Agent configuration with its supplied tools granted", async () => {
    const lookup = tool("lookup");
    const harness = createHarness({
      agent: { name: "assistant", model: model("lookup"), tools: [lookup] },
      budgets: { maxModelCalls: 4, maxToolCalls: 2 },
    });
    const result = await harness.run("Read record 42");
    expect(result).toMatchObject({ status: "completed", text: "answer" });
    expect(lookup.execute).toHaveBeenCalledOnce();
    expect(result.budget?.modelCalls.used).toBe(2);
  });

  it("grants tools from a borrowed Agent and from abilities", async () => {
    const extra = tool("extra");
    const agent = new Agent({ name: "borrowed", model: model(), tools: [tool("own")], register: false });
    const harness = createHarness({
      agent,
      abilities: [suppliedTools({ tools: [extra], requirements: ["crm:read"] })],
    });
    await expect(harness.run("hello")).resolves.toMatchObject({ status: "completed" });
    await agent.close();
  });

  it("lets explicit grants narrow the default", async () => {
    const lookup = tool("lookup");
    const harness = createHarness({
      agent: { name: "assistant", model: model("lookup"), tools: [lookup] },
      grants: { toolIds: [] },
    });
    await harness.run("Read record 42");
    expect(lookup.execute).not.toHaveBeenCalled();
  });

  it("keeps a session across runs and exposes a run handle", async () => {
    const harness = createHarness({ agent: { name: "assistant", model: model() } });
    await harness.run("first", { sessionId: "s" });
    const handle = harness.start("second", { sessionId: "s" });
    const types: string[] = [];
    for await (const event of handle.events()) types.push(event.payload.type);
    expect(types).toContain("run.terminal");
    const lease = await harness.runtime.sessions.acquire({ tenantId: "local", userId: "local" }, "s");
    expect(lease.read().history.filter((message) => message.role === "user")).toHaveLength(2);
    await lease.release();
  });

  it("forgets a generated session when its run ends but keeps its artifacts", async () => {
    const dispose = vi.fn(async () => {});
    const driver: ExecutionDriver = {
      id: "artifact",
      version: 1,
      capabilities: { controls: [], durable: false, policyCoverage: "local", controlledExecution: true },
      async start(request, services) {
        await services.resource("client", "session", async () => ({ value: {}, ownership: "runtime", dispose }));
        services.append([
          { role: "user", content: request.input },
          { role: "assistant", content: "done" },
        ]);
        const id = services.putArtifact({ report: "full" });
        return { text: "done", artifacts: [{ id, mimeType: "application/json" }] };
      },
    };
    const harness = createHarness({ driver });
    const history = async (sessionId: string) => {
      const lease = await harness.runtime.sessions.acquire(LOCAL, sessionId);
      const messages = lease.read().history;
      await lease.release();
      return messages;
    };

    const result = await harness.run("report");
    expect(dispose).toHaveBeenCalledOnce();
    expect(await history(result.sessionId)).toEqual([]);
    const artifact = result.artifacts?.[0]?.id ?? "";
    expect(harness.runtime.getArtifact(LOCAL, result.sessionId, artifact)).toEqual({ report: "full" });
    await harness.deleteSession(result.sessionId);
    expect(harness.runtime.getArtifact(LOCAL, result.sessionId, artifact)).toBeUndefined();

    const started = await harness.start("report").result();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2));
    expect(await history(started.sessionId)).toEqual([]);

    const named = await harness.run("report", { sessionId: "kept" });
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(await history(named.sessionId)).toHaveLength(2);
    await expect(harness.deleteSession("kept")).resolves.toEqual([]);
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(await history("kept")).toEqual([]);
  });

  it("deletes sessions only for a verified identity on a custom store and never while running", async () => {
    const store = new InMemoryHarnessSessionStore();
    const harness = createHarness({ agent: { name: "assistant", model: model() }, sessionStore: store });
    const identity = { tenantId: "acme", userId: "ana" };
    await expect(harness.deleteSession("s")).rejects.toThrow("verified identity");
    const result = await harness.run("hello", { identity });
    const lease = await store.acquire(identity, result.sessionId);
    expect(lease.read().history).toEqual([]);
    expect(() => store.delete(identity, result.sessionId)).toThrow(HarnessSessionConflict);
    await lease.release();
    await expect(harness.deleteSession(result.sessionId, { identity })).resolves.toEqual([]);
  });

  it("rejects ambiguous configuration and an unverified identity on a custom store", () => {
    const agent = { name: "assistant", model: model() };
    expect(() => createHarness({})).toThrow("exactly one of agent or driver");
    expect(() => createHarness({ agent, abilities: [], definition: { kind: "local", abilities: [] } })).toThrow(
      "abilities or a definition",
    );
    const harness = createHarness({ agent, sessionStore: new InMemoryHarnessSessionStore() });
    expect(() => harness.start("hello")).toThrow("verified identity");
  });
});

describe("ability", () => {
  it("bundles tools and context that createHarness grants and supplies", async () => {
    const lookup = tool("lookup");
    const generate = vi.fn(model("lookup").generate);
    const harness = createHarness({
      agent: { name: "assistant", model: { ...model("lookup"), generate } },
      abilities: [
        ability({
          id: "records",
          tools: [lookup],
          context: [
            {
              id: "notes",
              fetch: async () => [{ id: "scope", text: "Records are read-only.", trust: "source", byteLength: 22 }],
            },
          ],
        }),
      ],
    });
    await expect(harness.run("Read record 42")).resolves.toMatchObject({ status: "completed" });
    expect(lookup.execute).toHaveBeenCalledOnce();
    expect(JSON.stringify(generate.mock.calls[0][0])).toContain("Records are read-only.");
  });

  it("can be disabled by id and requires one", () => {
    const definition = extendHarness(defineHarness({ abilities: [ability({ id: "records", tools: [tool("a")] })] }), {
      disable: ["records"],
    });
    expect(describeHarness(definition).toolNames).toEqual([]);
    expect(() => ability({ id: "" })).toThrow();
  });

  it("lets defineAbility omit validate", async () => {
    const greeting = defineAbility({
      type: "example/greeting",
      describe: () => ({ toolNames: [], requirements: [] }),
      bind: async (options: { text: string }) => ({
        tools: [],
        promptFragments: [{ id: "greeting", text: options.text }],
      }),
    });
    const generate = vi.fn(model().generate);
    const harness = createHarness({
      agent: { name: "assistant", model: { ...model(), generate } },
      abilities: [greeting({ text: "Greet warmly." })],
    });
    await harness.run("hi");
    expect(JSON.stringify(generate.mock.calls[0][0])).toContain("Greet warmly.");
  });
});
