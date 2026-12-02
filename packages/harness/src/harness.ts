import { randomUUID } from "node:crypto";
import type { Agent, AgentConfig, MessageContent } from "@agentium/core";
import { describeHarness } from "./definition.js";
import { agentDriver } from "./drivers.js";
import {
  createHarnessDefinition,
  type ExecutionDriver,
  type HarnessDefinition,
  type HarnessGrants,
  type HarnessResult,
  HarnessRuntime,
  type HarnessRuntimeConfig,
  type HarnessStartOptions,
  type LocalAbilityUse,
  type RunHandle,
} from "./runtime/index.js";

const LOCAL_IDENTITY = Object.freeze({ tenantId: "local", userId: "local" });

export interface HarnessOptions extends Omit<HarnessRuntimeConfig, "driver" | "definition" | "grants"> {
  /** An Agent configuration (owned per run) or an existing Agent (borrowed). */
  agent?: Agent | AgentConfig;
  /** Emit text deltas while the Agent runs. */
  stream?: boolean;
  /** Use instead of `agent` for a workflow, team or custom driver. */
  driver?: ExecutionDriver;
  /** Shorthand for a definition containing only these abilities. */
  abilities?: readonly LocalAbilityUse[];
  definition?: HarnessDefinition;
  /** Defaults to every tool supplied here by the host and the `main` model role. Supply to narrow or widen. */
  grants?: Partial<HarnessGrants>;
}
export interface HarnessRunOptions extends Omit<HarnessStartOptions, "identity" | "sessionId"> {
  /** Required with a custom session store; a local identity is used with the in-memory default. */
  identity?: HarnessStartOptions["identity"];
  /** Omit for a fresh single-run session. */
  sessionId?: string;
}
export interface Harness {
  run(input: MessageContent, options?: HarnessRunOptions): Promise<HarnessResult>;
  start(input: MessageContent, options?: HarnessRunOptions): RunHandle;
  /** The underlying runtime, for artifacts, archived history and resources. */
  readonly runtime: HarnessRuntime;
}

/** The short path to a controlled run. Everything the host passes here is treated as
 * approved: supplied tools and ability requirements are granted unless `grants` or
 * `requirements` say otherwise. `HarnessRuntime` remains available for full control. */
export function createHarness(options: HarnessOptions): Harness {
  const { agent, stream, abilities, grants, ...config } = options;
  if (!agent === !config.driver) throw new Error("Supply exactly one of agent or driver");
  if (abilities && config.definition) throw new Error("Supply abilities or a definition, not both");
  const definition = abilities ? createHarnessDefinition({ abilities }) : config.definition;
  const description = definition ? describeHarness(definition) : undefined;
  const toolIds = [
    ...new Set([
      ...(agent?.tools ?? []).map((tool) => tool.name),
      ...(config.tools ?? []).map((tool) => tool.name),
      ...(description?.toolNames ?? []),
    ]),
  ];
  const runtime = new HarnessRuntime({
    ...config,
    definition,
    driver: config.driver ?? agentDriver(agent!, { stream }),
    requirements: config.requirements ?? description?.requirements,
    grants: {
      toolIds: grants?.toolIds ?? toolIds,
      modelRoles: grants?.modelRoles ?? ["main"],
      ...(grants?.requiredToolIds ? { requiredToolIds: grants.requiredToolIds } : {}),
    },
  });
  const start = (input: MessageContent, run: HarnessRunOptions = {}): RunHandle => {
    if (!run.identity && config.sessionStore)
      throw new Error("A verified identity is required with a custom session store");
    return runtime.start(input, {
      ...run,
      identity: run.identity ?? LOCAL_IDENTITY,
      sessionId: run.sessionId ?? randomUUID(),
    });
  };
  return { runtime, start, run: (input, run) => start(input, run).result() };
}
