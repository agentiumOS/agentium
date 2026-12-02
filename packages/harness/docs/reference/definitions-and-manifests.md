# Definitions and portable manifests

A definition is a named, inspectable composition of abilities, Agent defaults and limits, and optional runtime implementations. `createHarness({ abilities })` builds an anonymous definition for you; build one yourself with `defineHarness` when you want to extend, inspect, export or share it. Pass it as `createHarness({ agent, definition })` or `new HarnessRuntime({ definition, ... })` (not together with `abilities`).

## defineHarness

```ts
import { defineHarness, textContext } from "@agentium/harness";

const definition = defineHarness({
  id: "support",
  abilities: [textContext({ id: "faq", entries: [] }, { instanceId: "faq" })],
  defaults: { subagents: false, fileMemory: false },
  limits: { toolRoundtrips: 10, maxChildDepth: 1 },
});
```

`defaults` (`HarnessDefaults`) are Agent feature choices applied by `agentDriver(config)`: `workspace` (`false` or `{ path, mode: "read" | "write" }`), `skillDirs`, `contextFiles`, `filesystem`, `subagents`, `fileMemory` and `searchPastSessions`. `limits` cap the configured Agent's tool roundtrips and child depth. A borrowed Agent rejects a definition that has defaults or limits; see [Agent ownership](custom-drivers.md#agent-ownership-and-configuration). The [migration guide](../../MIGRATION.md#explicit-migration-from-agentdeep) shows a full set of defaults with matching grants.

## Compose, inspect and replace

```ts
import { defineHarness, extendHarness, describeHarness, textContext } from "@agentium/harness";

const original = defineHarness({
  id: "product",
  abilities: [textContext({ id: "notes", entries: [] }, { instanceId: "notes" })],
});
const extended = extendHarness(original, {
  id: "product-specialized", disable: ["notes"],
  abilities: [customAbility({ service })],
});
console.log(describeHarness(extended));
```

Inspection reports declarations and diagnostics without binding, discovering credentials or serializing executable options. Use explicit ability instance IDs for reusable definitions.

- Omitted defaults inherit; `false` disables. Skill-directory defaults union stably; `false` clears them.
- `disable` removes an entire ability's tools, context and middleware. `replaceAbilities` explicitly replaces an existing instance ID.
- Duplicate tool/context/middleware/prompt IDs fail. Replace the ability or host tool collection before execution; Agent has no composition replacement option.
- Requirements are explicit runtime host grants, not dependency installation. Runtime grants/policy/identity cannot be widened by definitions or model output.

## Presets

`research({ text?, files?, tools?, abilities?, defaults?, id? })` combines `textContext`, `fileContext` and `suppliedTools` and disables automatic workspace tools, context-file discovery, file memory and subagents. `base({ id?, abilities?, defaults? })` supplies a composition shell with nothing selected implicitly.

```ts
import { agentDriver, HarnessRuntime, research } from "@agentium/harness";

const runtime = new HarnessRuntime({
  definition: research({ files: { id: "project-files", root: "/srv/project", files: ["README.md"] } }),
  driver: agentDriver({ name: "research", model }),
  projectRoot: "/srv/project",
  requirements: ["filesystem:read"],
  grants: { toolIds: [], modelRoles: ["main"] },
});
```

`textContext({ id, entries }, { instanceId })` snapshots UTF-8 source entries and has an approved portable factory. `fileContext({ id, root, files }, { instanceId })` reads only fixed host-selected paths beneath an explicit absolute root. Reads occur during fetch; canonical path, UTF-8 and size checks apply. It grants no workspace-wide tools. `suppliedTools({ tools, requirements? })` wraps trusted ToolDefs without executing or freezing them.

## Ability semantics

`ability(parts)` is a fixed bundle whose instance ID is `parts.id`. `defineAbility` describes a reusable ability type:

```ts
import { agentDriver, defineAbility, defineHarness, HarnessRuntime } from "@agentium/harness";

interface NotesService { read(query: string, userId?: string): Promise<string> }
const notes = defineAbility({
  type: "example/notes",
  validate: (options: { service: NotesService }) => ({ service: options.service }),
  describe: () => ({ toolNames: [], requirements: ["notes:read"], runtimeDependent: true }),
  bind: async ({ service }) => ({
    tools: [],
    contextSources: [{
      id: "notes",
      fetch: async (query, run, budget) => {
        run.signal?.throwIfAborted();
        const text = await service.read(query, run.userId);
        return [{ id: "result", text, trust: "source", byteLength: Buffer.byteLength(text) }];
      },
    }],
    middleware: [{
      id: "notes-observer",
      afterModel: async (_response, run) => { run.signal?.throwIfAborted(); },
    }],
    // Dispose resources created by this binding only; service is host-owned.
  }),
});
const runtime = new HarnessRuntime({
  definition: defineHarness({ id: "support", abilities: [notes({ service: notesService })] }),
  driver: agentDriver({ name: "support", model }),
  requirements: ["notes:read"],
  grants: { toolIds: [], modelRoles: ["main"] },
});
```

Options remain statically typed, including callbacks and services. `validate` is optional and, when supplied, must be pure. Plain objects/arrays are snapshotted as immutable configuration; fresh containers are supplied to bind/describe. Functions and class instances remain caller-owned references. Represent identity-sensitive SDK clients as class instances. Trusted factories are not sandboxed. `type` must match `[a-zA-Z0-9][a-zA-Z0-9._:/-]*`, and `version` (default 1) must be a positive integer.

Bindings initialize sequentially once per runtime run and dispose once in reverse order, including partial initialization failure. Reusing a definition creates separate run bindings; child execution within that run shares the supplied services. Do not close caller-owned clients in `dispose`.

Source fetches receive entry/byte/token/deadline bounds and a cancellation signal; runtime retrieval applies central limits across sources. Source estimates are not authority, and retrieval data cannot become host instructions. Middleware IDs must be unique; stable `before`/`after` ordering rejects unknown references and cycles. Model transforms preserve host instructions and provider/tool continuation groups. Observers receive isolated structured-cloneable responses/results. Middleware cannot replace mandatory tool enforcement.

## Portable manifests

```ts
import { defineHarness, exportManifest, hashManifest, loadManifest, textContext } from "@agentium/harness";

const definition = defineHarness({
  id: "portable-notes",
  abilities: [textContext({ id: "notes", entries: [{ id: "one", text: "Source text" }] }, { instanceId: "notes" })],
});
const manifest = exportManifest(definition);
const hash = hashManifest(manifest);
const loaded = loadManifest(JSON.parse(JSON.stringify(manifest)), [textContext.factory!]);
```

Loading requires an approved factory registry; JSON never contains executable factories. Unknown keys, incompatible versions, missing factories and non-JSON options fail. Export requires explicit harness/portable ability IDs and mappings. Local callbacks, clients, file capabilities and tools stay local unless their author supplies an approved equivalent mapping. Credentials never belong in manifests.

Custom `defineAbility` mappings use `portable: { validateOptions, toOptions, toJSON }` and expose `factory`. Hashes cover canonical validated manifest JSON, not function text, live clients or resolved absolute paths. Export Agent configuration and the harness manifest separately; core Agent serialization contains no harness runtime definitions.

## Runtime registry references

Local `defineHarness({ runtime: { driver, controller, contextPolicy, completionPolicy } })` accepts trusted direct implementations. Portable manifests contain only `runtime` registry references `{ id, version }`, plus role-to-host binding preferences. For export, provide matching `runtimeReferences` and `runtimeRegistry` mappings. `loadManifest(manifest, abilityFactories, runtimeRegistry)` resolves only explicitly approved implementations and fails on missing or ambiguous references. Executable references without an export mapping fail with their exact `runtime.<field>` path. Credentials and clients remain local.

A definition's runtime bindings fill in a runtime's `driver`, `controller`, `contextPolicy` and `completionPolicy` when the host does not pass them; host configuration takes precedence. Role preferences (`modelRoles`) must name a model binding the host supplies in `models`.
