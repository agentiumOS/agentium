/**
 * The shortest controlled run: one Agent, one tool, hard limits.
 *
 *   OPENAI_API_KEY=... npx tsx examples/harness-quickstart.ts
 */

import { defineTool, openai } from "@agentium/core";
import { ability, createHarness } from "@agentium/harness";
import { z } from "zod";

if (!process.env.OPENAI_API_KEY) {
  console.error("Set OPENAI_API_KEY.");
  process.exit(1);
}

const shipments: Record<string, string> = {
  "SH-42": "In transit, Rotterdam → Mumbai, ETA 9 December",
  "SH-77": "Held at customs, missing commercial invoice",
};

const lookup = defineTool({
  name: "lookup_shipment",
  description: "Read the current status of a shipment by ID",
  parameters: z.object({ id: z.string() }),
  execute: async ({ id }) => shipments[id] ?? "Unknown shipment",
});

const harness = createHarness({
  agent: { name: "shipping-assistant", model: openai("gpt-4o-mini"), instructions: "Answer briefly." },
  // Tools in an ability are granted automatically, like tools on the agent.
  abilities: [ability({ id: "shipments", tools: [lookup] })],
  budgets: { maxModelCalls: 4, maxToolCalls: 3, maxTokens: 8000 },
});

// Continue the same conversation by reusing the session ID.
const first = await harness.run("What's the status of SH-77?", { sessionId: "demo" });
console.log(first.status, "-", first.text);

// start() returns a handle for events, cancellation and questions.
const handle = harness.start("And SH-42?", { sessionId: "demo" });
for await (const event of handle.events())
  if (event.payload.type === "tool.complete") console.log("tool:", event.payload.toolName, event.payload.outcome);
const second = await handle.result();
console.log(second.status, "-", second.text);
console.log("model calls used:", second.budget?.modelCalls.used);
