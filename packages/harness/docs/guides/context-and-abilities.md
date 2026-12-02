# Context and abilities

An ability is a named bundle of tools, source context, prompt fragments and middleware. Pass abilities to `createHarness`; their tools are granted and their declared requirements are treated as provided.

```ts
import { ability, createHarness, fileContext, textContext } from "@agentium/harness";

const policyText = "Refunds over $500 need a manager.";
const harness = createHarness({
  agent: { name: "support", model, instructions: "Answer using the supplied sources and cite them." },
  abilities: [
    ability({
      id: "orders",
      tools: [lookup],
      prompts: [{ id: "tone", text: "Quote order numbers exactly." }],
      context: [{
        id: "refund-policy",
        fetch: async () => [{ id: "refunds", text: policyText, trust: "source", byteLength: Buffer.byteLength(policyText) }],
      }],
    }),
    textContext({ id: "faq", entries: [{ id: "hours", text: "Support hours: 9-17 CET.", uri: "faq:hours" }] }),
    fileContext({ id: "handbook", root: "/srv/support", files: ["HANDBOOK.md"] }), // declares filesystem:read
  ],
  budgets: { maxModelCalls: 6, maxToolCalls: 4, maxTokens: 12_000 },
});
await harness.run("Can I refund order 1042 for $800?");
```

`prompts` are host-authored instructions added as system messages. `context` is fetched at run start and always reaches the model as labelled source data, never as instructions.

## Ready-made abilities

- **`ability({ id, tools?, context?, middleware?, prompts?, requirements? })`**: a fixed bundle. `id` is required and is the instance ID used by `extendHarness` `disable` and `replaceAbilities`.
- **`textContext({ id, entries }, { instanceId? })`**: snapshots UTF-8 entries (`{ id, text, uri? }`). It has an approved portable factory, so it can appear in [portable manifests](../reference/definitions-and-manifests.md#portable-manifests).
- **`fileContext({ id, root, files }, { instanceId? })`**: reads only fixed host-selected paths beneath an explicit absolute `root`. Reads happen during fetch, with canonical-path, UTF-8 and size checks. It grants no workspace-wide tools and declares `filesystem:read`.
- **`suppliedTools({ tools, requirements? })`**: wraps trusted `ToolDef`s without executing or freezing them.
- **`mcpResources(options)`**: approved MCP resources as context; see below.
- **`research(options)` and `base(options)`**: definition presets; see [Definitions and portable manifests](../reference/definitions-and-manifests.md#presets).

## Reusable abilities with options

Use `defineAbility` when the same bundle is configured differently per use. `validate` is optional; supply it to check or normalise options.

```ts
import { createHarness, defineAbility } from "@agentium/harness";

interface NotesService { read(query: string, userId?: string): Promise<string> }
const notes = defineAbility({
  type: "example/notes",
  describe: () => ({ toolNames: [], requirements: ["notes:read"], runtimeDependent: true }),
  bind: async ({ service }: { service: NotesService }) => ({
    tools: [],
    contextSources: [{
      id: "notes",
      fetch: async (query, run) => {
        run.signal?.throwIfAborted();
        const text = await service.read(query, run.userId);
        return [{ id: "result", text, trust: "source", byteLength: Buffer.byteLength(text) }];
      },
    }],
    // Add dispose() only for resources this binding creates; service is host-owned.
  }),
});
const harness = createHarness({
  agent: { name: "support", model },
  abilities: [notes({ service: notesService }, { instanceId: "notes" })],
});
```

`describe` must report the tool names and requirements without binding. Bindings initialize once per run, in order, and dispose in reverse order. Option snapshotting, portability and lifecycle rules are in [Definitions and portable manifests](../reference/definitions-and-manifests.md#ability-semantics).

## Context sources

A source is `{ id, fetch(query, ctx, budget) }`. `fetch` receives the run's input as text (JSON-encoded when it is not a string), the run context (with `signal`, `tenantId`, `userId`) and a budget of entries, bytes, tokens and a deadline (defaults: 32 entries, 64 KiB, 16,000 tokens, 5 s), applied centrally across all sources. Each entry declares `byteLength`; a source's estimates are not authority, and retrieved data cannot become host instructions.

## Middleware

Middleware observes or transforms model traffic: `{ id, before?, after?, beforeModel?, afterModel?, afterTool?, observeToolSettlement? }`. IDs must be unique; `before`/`after` give a stable order, and unknown references or cycles are rejected. `beforeModel` transforms must preserve host instructions and provider/tool continuation groups. Observers receive isolated, structured-cloneable responses and results. Middleware cannot replace mandatory tool enforcement; use an [execution policy](permissions-and-approval.md#execution-policy).

## Approved MCP resources

`mcpResources` adds text documents as bounded context through a host-authenticated MCP client. It accepts clients structurally, including both MCP SDK generations; Agentium does not install a resource SDK.

```ts
import { createHarness, mcpResources } from "@agentium/harness";

const harness = createHarness({
  agent: { name: "support", model },
  abilities: [mcpResources({
    id: "approved-documents",
    resources: [{ uri: "docs://policies/shipping", mimeTypes: ["text/markdown"] }],
    authorize: (grant, ctx) => host.canRead(ctx.tenantId, ctx.userId, grant.uri),
    connect: async (ctx) => {
      const client = await host.connectMCP(ctx); // authenticates this principal; respects ctx.signal
      return { client, dispose: () => client.close() };
    },
  })],
});
```

`host` stands for your authentication, authorization and connection code. Grant URIs and MIME types are exact. An optional `select(query, ctx)` can choose a subset of the grants; no server-wide discovery expands access. Setup defaults to a five-second deadline (`connectTimeoutMs`), and a late connection is disposed. Reads obey the shared context entry/byte/deadline budget and run cancellation. Authorization is rechecked before reads and before returning content. SDK resource caching is bypassed; v1 clients ignore that extra option and do not implement the v2 response cache. Every returned URI and MIME type is checked. Text is labelled source data with provenance, never system instructions. Binary documents require an explicit host decoder; include only decoded text from an approved format and URI. This ability does not execute or fetch resource URIs itself.
