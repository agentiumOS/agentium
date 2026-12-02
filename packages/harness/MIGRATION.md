# Migrating @agentium/harness

## Simpler path (4.13)

4.13 adds a shorter front door. **Nothing is removed or changed**: `HarnessRuntime`, `agentDriver`, `defineAbility` with `validate`, `HarnessRuntime.stream()` and `recovery.lifecycle` all keep working. Move when convenient.

### HarnessRuntime, agentDriver, grants and identity → createHarness

Before:

```ts
import { agentDriver, HarnessRuntime } from "@agentium/harness";

const runtime = new HarnessRuntime({
  driver: agentDriver({ name: "assistant", model, tools: [lookup] }),
  grants: { toolIds: ["lookup"], modelRoles: ["main"] },
  budgets: { maxModelCalls: 8, maxToolCalls: 6, maxTokens: 8000 },
});
const result = await runtime.run("Read record 42", {
  identity: { tenantId: "local", userId: "local" },
  sessionId: crypto.randomUUID(),
});
```

After:

```ts
import { createHarness } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "assistant", model, tools: [lookup] },
  budgets: { maxModelCalls: 8, maxToolCalls: 6, maxTokens: 8000 },
});
const result = await harness.run("Read record 42");
```

`createHarness` grants the agent's tools, the tools in `tools` and the tools in abilities, plus the `main` model role; pass `grants` to narrow. It treats ability requirements as provided; pass `requirements` to be strict. Omitted `identity` and `sessionId` become a local identity and a fresh session that is forgotten when the run ends (since 4.13.1); keep passing both for multi-user or multi-turn use, and call `harness.deleteSession(sessionId)` when a conversation is over. With a custom `sessionStore`, `identity` is required on every run. Every other `HarnessRuntime` option is accepted unchanged, and `harness.runtime` is the runtime. For a workflow, team or custom driver, pass `driver` instead of `agent`.

### defineAbility for fixed tools → ability

Before:

```ts
import { defineAbility } from "@agentium/harness";

const records = defineAbility({
  type: "example/records",
  validate: (options: Record<string, never>) => options,
  describe: () => ({ toolNames: ["lookup"], requirements: [] }),
  bind: async () => ({ tools: [lookup] }),
});
const recordsAbility = records({}, { instanceId: "records" });
```

After:

```ts
import { ability } from "@agentium/harness";

const recordsAbility = ability({ id: "records", tools: [lookup] });
```

`ability({ id, tools?, context?, middleware?, prompts?, requirements? })` derives its description from the parts. Keep `defineAbility` for reusable abilities with options; its `validate` is now optional.

### Streaming events

Before:

```ts
import { HarnessRuntime } from "@agentium/harness";

declare const runtime: HarnessRuntime;
for await (const event of runtime.stream("Read record 42", { identity, sessionId })) render(event);
```

After:

```ts
import { HarnessRuntime } from "@agentium/harness";

declare const runtime: HarnessRuntime;
const handle = runtime.start("Read record 42", { identity, sessionId });
for await (const event of handle.events()) render(event);
const result = await handle.result(); // also: handle.cancel(), handle.reply(), handle.send()
```

`stream()` is deprecated and yields the same events.

### recovery.lifecycle → recovery.native

`HarnessStartOptions.recovery.lifecycle` was an experimental application-state spike. It is deprecated in favour of `recovery.native`, which records model, tool and input decisions in a host journal. The two cannot be combined.

```ts
import type { HarnessNativeJournal, HarnessRecoveryStateAdapter, HarnessRuntime } from "@agentium/harness";

declare const runtime: HarnessRuntime;
declare const adapter: HarnessRecoveryStateAdapter;
declare const journal: HarnessNativeJournal;
declare function persistBudget(state: import("@agentium/harness").HarnessBudgetState): Promise<void>;
declare function persistState(state: import("@agentium/harness").HarnessRecoveryState): Promise<void>;

// Before: application-state boundaries only.
await runtime.run("task", { identity, sessionId, recovery: { persistBudget, lifecycle: { adapter, persist: persistState } } });

// After: recorded native decisions under the host's fenced task journal.
await runtime.run("task", {
  identity, sessionId,
  recovery: {
    persistBudget,
    native: { taskId: "task-42", configuration: { agent: "assistant@3", tools: "lookup@2" }, journal },
  },
});
```

The host must supply a fenced journal, a stable `taskId` and a configuration commitment covering executable, tool, skill and policy versions. See [Native decision journal](DEPENDABILITY.md#native-decision-journal-explicit-host-integration) for the contract and its limits.

### Where the old README sections went

| Former README section | Now in |
|---|---|
| Quickstart, Build and use | [README](README.md), [Custom drivers](docs/reference/custom-drivers.md#harnessruntime-directly) |
| Agent ownership and configuration | [Custom drivers](docs/reference/custom-drivers.md#agent-ownership-and-configuration), [Conversations](docs/guides/conversations-and-sessions.md) |
| Explicit migration from Agent.deep | [Below](#explicit-migration-from-agentdeep) |
| Define custom abilities; Compose, inspect and replace; Portable manifests | [Context and abilities](docs/guides/context-and-abilities.md), [Definitions and portable manifests](docs/reference/definitions-and-manifests.md) |
| Text and file context; Approved MCP resources | [Context and abilities](docs/guides/context-and-abilities.md) |
| Verification and limits | [README](README.md#develop), [Guarantees and limits](docs/reference/guarantees-and-limits.md) |
| Execution drivers and run handles; Workflows, teams and custom drivers; Execution graphs; telemetry | [Custom drivers](docs/reference/custom-drivers.md) |
| Session ownership and portable runtime references | [Budgets and resources](docs/reference/budgets-and-resources.md#scoped-resources), [Definitions](docs/reference/definitions-and-manifests.md#runtime-registry-references) |
| Budgeted reflection and summaries | [Completion checks](docs/guides/completion-checks.md), [History and archives](docs/reference/history-and-archives.md#budgeted-summaries) |
| Durable watches | [Durable watches](docs/reference/watches.md) |
| Resource budgets and finishing work | [Budgets and resources](docs/reference/budgets-and-resources.md) |
| Resident history and host archives | [History and archives](docs/reference/history-and-archives.md) |
| Public input prevalidation | [Input validation](docs/reference/input-validation.md) |

## Explicit migration from Agent.deep

`Agent.deep()`, `AgentConfig.harness`, `harnessOptions`, Agent `replaceTools`, and the `legacyDeep` preset are removed. There is no hidden replacement preset. The old choices can be written as a normal definition, then adjusted or deleted individually:

```ts
import { InMemoryStorage } from "@agentium/core";
import { agentDriver, defineHarness, HarnessRuntime } from "@agentium/harness";

// One approved tenant/actor's backing storage. InMemoryStorage is not durable.
// For persistence, supply your host-owned storage scoped to that tenant/actor.
const tenantStorage = new InMemoryStorage();
const definition = defineHarness({
  id: "project-agent",
  defaults: {
    workspace: { path: ".", mode: "write" }, // Explicit host-disk write access.
    skillDirs: ["skills"],
    contextFiles: true,
    filesystem: true,                       // Virtual files, not the host disk.
    subagents: true,
    fileMemory: true,
    searchPastSessions: true,
  },
  limits: { toolRoundtrips: 10, maxChildDepth: 2 },
});
const runtime = new HarnessRuntime({
  definition,
  projectRoot: "/srv/approved-project",
  driver: agentDriver({
    name: "project-agent", model,
    // Standing notes and virtual files reuse this explicit backing store.
    // Automatic Agent session storage/extraction is disabled during controlled runs.
    memory: { storage: tenantStorage, summaries: false },
  }),
  grants: {
    toolIds: [
      "fs_read_file", "fs_list_directory", "fs_file_info", "fs_write_file",
      "list_skills", "get_skill_instructions", "get_skill_reference",
      "agent_fs_write", "agent_fs_read", "agent_fs_list", "agent_fs_search",
      "memory", "task", "search_past_sessions",
    ],
    modelRoles: ["main"],
  },
  budgets: { maxModelCalls: 12, maxToolCalls: 20, maxTokens: 16000 },
  executionPolicy: hostPolicy,
});
await runtime.run("Inspect the project", {
  identity: { tenantId: verifiedTenant, userId: verifiedActor },
  sessionId: "project-session",
});
// Close tenantStorage only when its host scope has finished using it.
```

Here `model`, `hostPolicy` and verified identity are application dependencies. The definition reproduces the former feature choices, not implicit permissions: remove `fs_write_file` from grants or use `mode: "read"` when writes are unnecessary. Core rejects string workspaces. Host-file confinement checks static path escapes; use OS isolation against hostile concurrent filesystem mutation.

Without explicitly shared storage, the configured Agent's virtual filesystem and file memory are fresh per run. With the scoped storage above, standing notes and virtual files survive subsequent run-owned Agent instances. `search_past_sessions` searches sessions in that Agent's configured backing storage; it does not search the harness session store. Harness canonical history remains independent. The default harness store and `InMemoryStorage` are process-local and non-durable.

Children receive the same controlled execution boundary, policy, identity and cancellation with fresh child conversation/state. They do not rebind the definition or implicitly acquire all parent Agent defaults. Delegation remains subject to the shared aggregate budgets. [deep-migration.test.ts](https://github.com/agentiumOS/agentium/blob/main/packages/harness/src/__tests__/deep-migration.test.ts) exercises the explicit choices with real Agent execution and a fake provider, including rooted skills/project context, write denial, delegation budgets, note persistence and success/failure cleanup.
