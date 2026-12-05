# Changelog

## [4.14.0] - 2026-12-05

Every option below is off until you set it. A `BrowserAgent` that sets none of them runs as it did in 4.13.1, with the two differences listed under Changed.

### Added
- **`structuredOutput` on `BrowserAgent`**, as on core `Agent`. The planner is shown the schema and its `done` answer is checked against it. A valid answer is returned as `result.structured`, typed from the schema, and `result.result` is its JSON text. An answer that does not match is refused and the planner is told which fields are wrong; after `structuredOutputRetries` more tries (default 2) the run ends with `success: false` and `result.structuredError`. `run(task, { structuredOutput })` sets a schema for one run. It needs the `"vision"` planner.
- **Action hooks.** `hooks.beforeAction(ctx, action)` can refuse an action with `{ refuse }` or run another with `{ replace }`. `hooks.afterAction(ctx, action, outcome)` can change what the planner reads. Both see every action, including `initialActions`, `done` and `fail`, and get the active Playwright `Page`. `hooks.beforeRun`, `hooks.afterRun` and `hooks.onError` match core `AgentHooks`.
- **`blockActions`** refuses actions by rule (`{ action, match?, message }`) without a hook, and **`allowFail: false`** refuses the `fail` action.
- **`followNewTabs`** switches to a tab an action opened and tells the planner which tab it left. A new tab on a host the domain rules exclude is closed.
- **`setup`** runs your own Playwright code after `startUrl` loads and before `initialActions`, with `{ page, context, browser, typeCredential, signal }`. Return `{ note }` to tell the planner what you did. A throw ends the run with `setup failed: <message>`. `setupOnReuse` runs it again on a reused `keepAlive` browser.
- **`result.initialActions`** reports how each initial action ended, and **`initialActionsPolicy: "stop"`** ends the run at the first failure.
- **`result.checkpoints`** lists every saved checkpoint as `{ name, value, step, at }`, on every result including failed runs. **`checkpointSchema`** refuses a checkpoint value that does not match, without using up `maxFailures`. New event: `browser.checkpoint`.
- **Model options on `BrowserAgent`**: `temperature` (default 0.1), `maxTokens` (default 1024, or 4096 with `structuredOutput`), `reasoning` and `providerOptions`, applied to planner calls.
- **`withDefaults(model, defaults)` in `@agentium/core`** wraps any model so every call starts from `maxTokens`, `temperature`, `topP`, `reasoning` and `providerOptions` defaults. An option the call sets itself wins. `ProviderOptions` is now exported from `@agentium/core`.
- **`result.costs` on `BrowserRunOutput`**, the same snapshot as core `RunOutput.costs`, when a `costTracker` is set or the caller has accounting on. The agent logs one warning when calls in a run could not be priced.
- **`logger`** sends every `BrowserAgent` log line to your own logger, prefixed `[BrowserAgent:<name>]`. **`logDoneResult`** shortens or drops the final answer in logs; with `structuredOutput` the answer is not logged unless you set it to `true`.
- **GPT-6.1 Terra prices** in the reviewed catalog (global region; standard, priority and flex tiers; long-context band), read from OpenAI's pricing page on 2026-12-05. Catalog version `2026-12-05.1`.
- Browser tests that run a real Chromium against a local site. CI requires them, and runs them in the runner's Google Chrome when Playwright has no Chromium build for the runner image.

### Changed
- **Tabs the site opens are now registered.** A tab opened by a link, script or popup gets a tab ID and appears in the planner's **Open tabs** list, where before only tabs the agent opened did. The agent stays on its current tab unless `followNewTabs` is on.
- **When the active tab closes, the tab used before it becomes active**, where before the first remaining tab did. A tab the page closes itself is now removed from the tab list.
- A `done` result that arrives as a JSON value in place of text is kept as its JSON text. Before, it was returned as a non-string `result`.
- When a planner response is cut off at `maxTokens`, the planner is told so on its next step and a warning is logged.
- `BrowserAgent.run()` now cancels its pending approvals when the run ends with a `costTracker` set, as it already did without one.
- `BrowserRunOutput.checkpoints` is a required field of the type. Code that builds a `BrowserRunOutput` by hand, such as a test double, needs `checkpoints: []`.

### Known limitation
- The reviewed pricing catalog's `validUntil` is 2026-11-08. Until it is reviewed again, the built-in catalog prices nothing, and `result.costs` reports those calls as unpriced. Pass a catalog with a current `validUntil` to `CostTracker` to price calls now.

## [4.13.1] - 2026-12-02

4.13.0 reached npm only as `@agentium/core`; its publication stopped before the other nine packages. 4.13.1 publishes all ten packages and contains everything listed under 4.13.0, plus the fix below. Use 4.13.1 for every package.

### Fixed
- **`createHarness` no longer keeps every run's session in memory.** A run without `sessionId` used to leave its history in the default in-memory store and its session resources open until the process exited, so a long-running server grew without bound. The generated session's history is now deleted and its session resources are closed when the run ends. Its artifacts stay readable with `result.sessionId` until `deleteSession`.

### Added
- **`harness.deleteSession(sessionId, { identity })` and `HarnessRuntime.deleteSession(identity, sessionId)`** forget a session: they delete its history, close its session resources and drop its artifacts, and reject with `HarnessSessionConflict` while a run is using it.
- **`InMemoryHarnessSessionStore.delete(identity, sessionId)`**, and an optional `delete` method on `HarnessSessionStore` that custom stores can implement.

## [4.13.0] - 2026-12-02

### Added
- **`createHarness` in `@agentium/harness`.** One call runs an Agent under budgets, grants and a session: `createHarness({ agent, budgets }).run(input)`. Tools passed on the agent, in `tools` or in abilities are granted and the `main` model role is granted unless `grants` narrows them. Ability requirements are treated as provided. Runs use a local identity and a fresh in-memory session unless `identity` or `sessionId` is passed. A custom `sessionStore` still requires a verified `identity` on every run. It accepts every `HarnessRuntime` option and exposes the runtime as `harness.runtime`.
- **`ability({ id, tools, context, middleware, prompts, requirements })`** bundles fixed tools and context without writing `validate`, `describe` and `bind`.
- **Task-based harness docs.** The harness README is now a quickstart with five concepts. Seven guides cover sessions, streaming, questions, permissions, context, completion checks and multi-tenancy, and reference pages and `MIGRATION.md` hold the rest. A docs test checks links and type-checks every TypeScript example against the source.
- `examples/harness-quickstart.ts`.

### Changed
- `defineAbility` no longer requires `validate`; options are used as given when it is omitted.
- A tool call outside the grants is denied with a reason that names the tool and `grants.toolIds`, and a missing requirement error names the `requirements` option.

### Deprecated
- `HarnessRuntime.stream()`: use `start(input, options).events()`. It still works.
- `HarnessStartOptions.recovery.lifecycle`: use `recovery.native`. It still works.

### Internal
- `HarnessRuntime` moved from `runtime/driver.ts` to `runtime/runtime.ts`. Evidence recall and task-summary handling moved out of the per-call preparation into `runtime/continuity-step.ts`. Model-call budget accounting and native-journal branching each have one helper, and the duplicated JSON copy, canonical and digest helpers share `runtime/json.ts`. No public API or behaviour changed.

## [4.12.0] - 2026-12-01

### Added
- **In-page CAPTCHA solving on `BrowserAgent`.** When a reCAPTCHA or hCaptcha widget renders, the task planner pauses and Playwright clicks the checkbox (and image-grid tiles via the vision model) in the widget iframe. `solveCaptchas` defaults to true. Cloudflare walls are not solved this way. Events: `browser.captcha`, `browser.captcha_solved`, `browser.captcha_stuck`.
- **JavaScript dialogs on `BrowserAgent`.** The planner is shown an open `alert` / `confirm` / `prompt` and answers it with the new `dialog` action. `dialogPolicy` is `"ask"` (default), `"accept"`, or `"dismiss"`.
- **Downloads.** Files are saved under `downloadDir` (default `./browser-downloads`) and listed in `BrowserRunOutput.downloads` as `{ name, path, bytes }`.
- **`blockIpAddresses`** refuses URLs whose host is an IPv4 or IPv6 literal.
- **Accessibility snapshot.** `observation: "dom" | "ax" | "both"` adds controls from Chrome's accessibility tree. `click` and `type` accept `axId`; the Jev planner gets `click_ax_N` / `type_ax_N`.
- **`evaluate` in frames and a `cdp` action.** `evaluate` takes `frameUrl` to run inside a matching frame, cross-origin included (still behind `allowEvaluate`). `allowCdp: true` enables `{ action: "cdp", method, params }`: one DevTools Protocol command, result cut at 8 KB.
- **`keepAlive`, checkpoints, Chrome profiles.** `keepAlive: true` keeps the browser open between `run()` calls until `close()`. The `checkpoint` action writes JSON under `workspaceDir` and fills `BrowserRunOutput.checkpoint`, which is returned even when the run fails. `browserChannel: "chrome"` and `userDataDir` launch installed Chrome with a persistent profile.
- **`webSearch`.** With `webSearch: { provider: "tavily" | "serpapi" }` the `search` action returns titles and URLs from the search API without opening a results page.
- **`judge`.** `judge: true` asks the model for a post-run verdict in `BrowserRunOutput.judgement`. It does not change `success`.
- **`driver: "patchright"`** on `BrowserAgent` drives the browser through [patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs), a Playwright build that hides more traces of automation. Install it separately.
- **`stealth.screen`** sets `window.screen`. Stealth now reports a desktop-sized screen by default, not one the exact size of the viewport.
- With `stealth.proxy`, WebRTC can no longer open connections around the proxy.

### Changed
- **Stealth no longer patches the page.** `stealth: true` used to inject a script that redefined `navigator.webdriver`, `plugins`, `languages`, `permissions.query`, `chrome.runtime` and the WebGL renderer. Detectors recognise those patches. Stealth now runs full Chromium in place of the headless shell, sets `navigator.webdriver` to `false` with a browser flag, and leaves the rest as the browser reports it.
- **The user agent is the browser's own, with or without stealth.** It used to be picked at random from six strings (Chrome 130/131 on three platforms, and Safari), which disagreed with the browser's version, platform and client hints. In headless mode it is now the browser's real user agent with `HeadlessChrome` replaced by `Chrome`, and the client hints stay the browser's own. With a window nothing is overridden.
- **`humanize` covers element clicks and typing rhythm.** Clicks by index, text and in CAPTCHA frames now move the pointer along a curve from its last position, land off-centre inside the element, and hold the button for 40–110 ms; before, only coordinate clicks moved the pointer, always starting from the middle of the viewport. Each key now waits its own time; before, one delay was drawn per string.
- `allowedDomains` / `prohibitedDomains` are now also checked against the URL the tab is on before each step, after each action, and before the final screenshot. A click or redirect onto a blocked host is undone and the step fails. Before, only URLs passed to `navigate`, `search` and `new_tab` were checked.
- `evaluate` results are masked by the `CredentialVault` before the planner sees them.

### Fixed
- The results of `evaluate`, `dropdown_options` and custom tools now reach the planner on the next step. The system prompt said they did; only `extract`, `search`, `find_elements` and `search_page` results were passed on.

### Upgrade notes
- Playwright used to dismiss JavaScript dialogs before anyone saw them. `BrowserAgent` now holds them open for the planner. Set `dialogPolicy: "dismiss"` to keep the old behaviour.
- `stealth` no longer defaults to locale `en-US` and timezone `America/New_York`; it uses the machine's. Set `stealth.locale` and `stealth.timezone` if you relied on those, and set them to the proxy's location when you use one.
- `stealth: true` with `headless: true` needs full Chromium (`npx playwright install chromium` installs it). Without it the agent warns and falls back to the headless shell.
- `stealth.patchFingerprint` is ignored and deprecated.

## [4.11.0] - 2026-10-24

### Added
- Native `OpenAIDecisionsProvider.evaluate()` for typed JSON, conversation roles, historical function/custom-tool evidence, hosted images and explicit prompt-cache controls. Questions accept text/image instructions, up to 400 questions and 128 images across the request.
- Gemini 4 Argon thinking-level controls and request validation through the existing Google adapter. Unsupported explicit caching, thinking budgets and output limits above 65,536 fail before dispatch.
- Reviewed Sol Ultrafast Responses and Gemini Argon GenerateContent tariffs, with exact billing dimensions and effective intervals.

### Fixed
- Google streams retain earlier signed function calls across terminal chunks, native call IDs, and requested/served model identities. Unsupported continuation fails with available usage retained.
- Decisions accounting separates ordinary input, cache reads and cache writes. Output remains nonpayable under the verified contract. Stored assessments retain their original evidence.
- Release verification overlaps independent checks after build. Registry reconciliation uses direct exact-version reads, concurrent preflight and per-package timing while preserving ordered uploads and byte verification.

### Upgrade notes
- Existing Agent question and answer shapes remain supported. Decisions now preserves real message roles instead of converting them to textual role labels. Recheck representative classification examples when upgrading.
- Corrected Decisions billing can change estimated costs. Missing counters and unsupported tariff dimensions remain incomplete. The bundled catalog still expires on November 8, 2026; no old verification dates were extended.
- Use `new OpenAIDecisionsProvider(...).evaluate()` for native evidence. The registry-backed `openaiDecisions()` factory keeps its generic `ModelProvider` return type. Direct evaluation returns usage without creating an Agent ledger attempt.
- Long-decode orchestration, background Interactions and automatic model routing remain outside this release.

## [4.10.0] - 2026-10-24

### Added
- Content-pinned `SkillMdSnapshot` catalogs preserve bounded skill instructions and references across filesystem changes, with digest validation and progressive disclosure.
- Opt-in native decision journaling in `@agentium/harness` retains complete model, tool, controller, input, completion and finalization boundaries through a host-owned journal. Content-addressed fragments support large snapshots without repeating unchanged history.
- An opt-in application-state recovery lifecycle records ordered model/tool boundaries with a host-supplied reducer and configuration identity.
- Google and Ollama providers expose shared request controls for timeouts, cancellation and retry ownership, including streaming cleanup and configurable provider endpoints.

### Fixed
- Native recovery rejects run-mode changes before replaying retained state, and closes abandoned model streams without committing partial responses.
- Tool execution preserves host recovery control flow and can serialize journaled tool outcomes in causal order.

### Compatibility and limits
- New recovery APIs are opt-in. Hosts own durable storage, fencing, configuration commitments, application snapshots and reconciliation of ambiguous external effects. The ordinary native driver's `durable` capability remains false; these APIs do not promise arbitrary Agent hook replay or exactly-once effects.
- Native journaling and application-state lifecycle recovery are separate modes and cannot be combined. See [harness dependability](packages/harness/DEPENDABILITY.md) and [skill snapshots](packages/core/src/skills/README.md) for supported boundaries and limits.

## [4.9.0] - Release preparation

This entry describes the integrated release candidate after 4.8.3. Package publication and production or live-model validation are separate release gates.

### Added
- Workflow dependency graphs with incremental readiness, explicit control/data edges, structured-clone input isolation, stable topological joins, strict conflict detection, scoped execution paths, and bounded repeat episodes. Ordinary Workflow checkpoints remain completed top-level boundaries.
- Opt-in `ExecutionGraphRuntime` in `@agentium/harness`: versioned host executable catalogs, JSON DAG proposals, fenced node/model attempts, retained outputs, Agent decision replay, repeat decisions, and effect intent/receipt reconciliation over the existing durable task store.
- Shared root execution admission across nested graphs, repeats, Agent tools and planning, with FIFO cancellation/deadline handling and monotonic concurrency, expansion, dispatch-attempt and revision limits retained across recovery.
- Optional tool-free model DAG planning with bounded validation/corrections and NDJSON revision frames. Only unclaimed pending topology can change; committed fragments never gain execution authority until they form a complete validated plan.
- Host-owned bounded evidence recall, incremental archival task summaries, source provenance, scope attestation and current-view validation. Recall, summaries and persistent memory remain optional.
- `verifiedCompletionPolicy()` with a host `CompletionVerifier`, current evidence and bounded `pass`/`fail`/`unknown` decisions; `createHarnessEvalTarget()` connects the actual harness to `@agentium/eval` through the optional testing entrypoint.
- Explicit `tuple-v1` storage key encodings and borrowed scoped-wrapper ownership; `rememberWithResult()` and truthful owned-memory drain results.

### Fixed
- Await session commit/release, retain unknown-write evidence without blind retry, preserve incremental log high-water and propagate cancellation through owned work.
- Preserve provider/reflection/handoff terminal metadata, prevent incomplete cache reuse and double stream usage, and observe all settled members of canceled parallel tool batches.
- Reject busy/closing/closed Agent admission, wait for owned memory/accounting settlement, and keep failed cleanup retryable without reopening execution.
- Join only produced Workflow patches, propagate canceled children, expose ordinary step failures, and avoid duplicate controlled effect-budget admission.
- Validate versioned checkpoint continuation against workflow identity, callable definition version, ordered step names, restored state and absolute cursors.
- Keep failed evaluation graders distinct from task results, with valid-grade denominators and retained generated output.

### Compatibility and limits
- Custom `HarnessExecutionServices` implementations/test doubles must add required `observeToolSettlements`, `budget`, `archivedHistory`, `retrieveHistory` and `finishModel`; custom `RunHandle` wrappers must add `budget`. Normal runtime-provided services already implement them.
- Synchronous `CostTracker` budget helpers reject after canonical accounting is used even when usage is complete. Use asynchronous accounting/budget queries.
- Existing Agent, Workflow and HarnessRuntime use remains available. Durable graph recovery is opt-in, requires stateless JSON-compatible bindings with host-attested versions, and rejects unsupported mutable/dynamic continuation before dispatch.
- In-memory task stores advertise `durable: false`; use a verified persistent adapter and `requireDurable: true` for crash recovery. Generic `workflowDriver` still advertises non-durable execution.
- Budgets/deadlines do not replenish on recovery. Cancellation is cooperative; fencing cannot retract accepted remote work. Unknown effects require destination reconciliation/idempotency or an explicit recovery-required outcome. Exactly-once external execution and remote rollback are not guaranteed.
- See [dependability](packages/harness/DEPENDABILITY.md), [recoverable execution graphs](packages/harness/EXECUTION-GRAPHS.md), and the [Workflow contract](packages/core/src/workflow/README.md) for supported behavior and host responsibilities.

## [4.8.3] - 2026-10-12

### Added
- `EmbeddingGemmaEmbedding` sends native video on Ollama `/api/embed` (`input.video`) instead of rejecting it. Optional `video` processing (`maxFrames`, `fps`, `overflowStrategy`, `addTimestamps`) is forwarded as `processing_kwargs`. Do not pre-sample frames into images.

## [4.8.2] - 2026-10-10

### Fixed
- `providerOptions.serviceTier` accepts any string, so new OpenAI tiers work without an Agentium update. The documented tiers still autocomplete.

## [4.8.1] - 2026-10-10

### Fixed
- OpenAI requests can now set `service_tier`. Use `providerOptions.serviceTier` (`auto` | `default` | `flex` | `priority` | `scale`). It is sent on both Responses and Chat Completions and is omitted unless set. Cost accounting still prices the call at the tier OpenAI returns.

## [4.8.0] - 2026-10-09

### Added
- `EmbeddingGemmaEmbedding` embeds images and audio through Ollama, and images, audio, and video through an OpenAI-compatible embeddings server. Task prefixes stay on text. Ollama's embed API does not accept video. Vector search calls optional `embedMultimodalQuery()` when an embedder defines it.

## [4.7.0] - 2026-10-09

### Added
- `EmbeddingGemmaEmbedding` embeds text and code with local EmbeddingGemma 2 through Ollama or an OpenAI-compatible embeddings server. It does not call the Gemini API or load model weights in Node.
- Document and query task prefixes are separate. Vector search calls optional `embedQuery()` when an embedder defines it. `OpenAIEmbedding`, `GoogleEmbedding`, and `HashEmbedding` still embed both sides with `embed()`.
- Output length can be any integer from 128 through 768. A longer server vector is truncated and re-normalized. Images, audio, and video still use `GoogleEmbedding` with `gemini-embedding-2`.
- SQLite accounting retries the switch to WAL when the file is locked. SQLite does not apply the busy timeout to that change, so a second process was failing immediately while the first connection still held the file.

## [4.6.0] - 2026-10-09

### Added
- Live `requestInput()` suspension, `requestInputTool()`, correlated `RunHandle.reply()`, pending-question inspection and nonterminal waiting state. Questions preserve the running Agent, observations, tool results, provider replay data and remaining budgets. Independent active-execution and user-wait timeouts support cancellation without model polling.
- Built-in Agent steering in streaming and nonstreaming modes, ordered received/applied events, complete tool-group boundaries, and explicit rejection after the conversation loop closes.
- Normalized public commentary, final-answer and reasoning-summary items with stable IDs and lifecycle events. OpenAI native phases survive replay; documented OpenAI, Anthropic/AWS Claude and Google/Vertex summaries remain separate from opaque or raw reasoning. Capability queries report conditional and unsupported adapters.
- Optional public lifecycle chunks for direct Agent streams; default streams preserve compatibility and terminal usage/cost accounting. Large harness items use scoped artifacts.
- Existing summary policy now supports completed tool-roundtrip grouping within one task, with correlated compaction started/completed/failed events and the same runtime budgets.

### Compatibility
- No forced progress frequency or progress tool. No durable restart recovery or automatic tool replay.
- Existing terminal `awaiting_input` driver outputs and completion-policy hand-backs remain compatible. Use `await services.requestInput()` for the new live, nonterminal wait.
- See [conversational runs](packages/harness/CONVERSATIONAL-RUNS.md) for usage and migration.

## [4.5.0] - 2026-10-08

Cost accounting remains in `@agentium/core`. This release changes token semantics, cost completeness, and the accounting read path. See [the 4.5 migration guide](https://docs.agentium.in/migration-v4-5).

### Added
- Set `cost: true` once on an Agent, Team, or Workflow and read `result.costs`. Terminal Agent stream chunks include the same snapshot. Accounting store failures preserve successful answers and expose an unavailable state.
- Configure trusted model billing facts once with `billingContext`. Provider-returned facts take precedence, and billing metadata does not change the provider's requested execution tier.
- Per-attempt usage evidence and versioned normalization, with separate ordinary input, cache read, cache write, cache lifetime, and output measurements. Reasoning stays inside inclusive output.
- An exact decimal charge calculator and a versioned price catalog. Rules identify the billing provider, model, API, currency, effective period, service tier, region, context band, modality, and account terms.
- Asynchronous `CostTracker` record, query, reprice, and flush APIs. Charges retain rate snapshots and missing-data reasons. Incomplete totals are `null`; known priced amounts remain available as `knownSubtotal`.
- Separate views for provider-reported amounts and invoices, with evidence, group finalization, and exact allocation shares that do not add another copy of the group charge.
- In-memory, SQLite, and PostgreSQL accounting stores with immutable observations and assessments, selected revisions, tenant-scoped pagination, idempotent replay, and atomic budget reservation and settlement.
- Threshold and reservation budgets with explicit periods, zero limits, warning behavior, and conservative handling of uncertain requests.
- Accounting context for auxiliary model calls and custom operations, plus usage capture in embedding, rerank, image, speech, realtime, vision, and browser paths. Adapter coverage states identify unsupported billing evidence.
- Typed usage, assessment, budget, and accounting-failure events. Cache writes and pricing completeness are visible to observability consumers.

### Changed
- Canonical money values are decimal strings. Missing usage or prices no longer imply a free request.
- Catalog rules replace model-only overrides for canonical accounting. Legacy `pricing` configuration applies only to the synchronous compatibility path.
- Legacy synchronous summaries are bounded local projections. `getEntries()` and `getSummary()` throw `IncompleteCostError` after canonical accounting is used. Use asynchronous queries for Agent accounting, durable history, and incomplete costs.
- Legacy `cost.tracked` events replace the run total; consumers must not sum successive replacement totals.
- Usage survives output parsing, hook failures, and terminal stream metadata. Accounting persistence retries do not repeat a successful provider request.
- Packages include separate CommonJS declarations and conditional type exports alongside ESM declarations.

### Limits
- Bundled prices are dated estimates with explicit coverage. Custom gateways, cloud deployments, account contracts, and unsupported meters need matching rules or remain incomplete.
- Provider SDK retries can be opaque. Start intents expose requests with unknown outcomes; accounting cannot recover usage that a provider never supplies.
- Local fixtures and disposable database checks do not establish live-provider availability or invoice equivalence.

## [4.1.0] - 2026-10-08

### Added
- OpenAI Decisions through `openaiDecisions()` / `OpenAIDecisionsProvider`, with native predicate, choice, and score questions. Requires optional `openai >= 7.30.0`.
- Typed `result.decisions` and terminal stream answers preserve probabilities, boolean choices, fractional scores, and per-question refusals. Supports text and inline images, per-run questions and credentials, cancellation, validated responses, and endpoint-specific cost estimates.
- Decisions bypasses semantic caching because question sets are not part of its cache key. Tools, output schemas, chat sampling options, and unsupported media fail before request dispatch. Existing Jev question maps remain supported.

### Maintenance
- Updated locked MCP SDK, proxy-addr, and source-map-js dependencies to patched releases.

## [4.0.0] - 2026-10-04

All ten packages, including the new `@agentium/harness`, share version 4.0.0. This major release includes intentional API removals; follow the package migration guides before upgrading from 3.x.

- Harness definitions, composition, runtime, policies, controllers and drivers now live in `@agentium/harness`. Core exposes only a neutral `ExecutionServices` integration contract.
- Removed `Agent.deep()`, `legacyDeep()`, Agent's `harness`/`harnessOptions`/`replaceTools` configuration and `harnessDescription`. Use an explicit definition and `HarnessRuntime` with `agentDriver`; the package README contains a tested migration.
- Removed redundant `LegacyMCPToolProvider`, `A2ALegacyRemoteAgent` and `createA2ALegacyServer` aliases. `MCPToolProvider`, `A2ARemoteAgent` and `createA2AServer` still implement the older protocols.
- Renamed `ColbertReranker`/config to `CrossEncoderReranker`/config and its provider ID to `cross-encoder-local`. There is no permanent second export.
- Workspace mode and local/authenticated HTTP mode must be explicit. Removed always-rejected worker retry fields and remote realtime prompt fields from public configuration; JavaScript callers receive migration diagnostics.
- Public tool and structured-output schemas now accept Zod 3, Zod 4 Classic and Zod Mini. Consumers inspecting `ToolDef.parameters` should use `parseSchema`, `safeParseSchema` and `schemaShape` instead of assuming a specific Zod object. Legacy session snapshot readers, the ownership-restricted Responses reasoning reader and buffered voice remain supported.
- Added opt-in durable tasks, actions/approvals, queue delivery, event/artifact records, protocol bridges and watch infrastructure; ordinary Agent calls do not gain distributed recovery automatically.
- Sandbox execution now rejects the unimplemented Docker selector before host I/O. Local execution has explicit environment forwarding, bounded output and owned process/workspace cleanup. E2B and Daytona use versioned, tested optional SDK ports.
- EventBus observers cannot turn successful execution into failure. Evaluators share cancellation/deadline handling, preserve case identity, and require successful run status plus every scorer assertion; malformed scores and canceled expected-error cases fail.
- Socket.IO requires explicit local/authenticated security, scopes sessions/discovery to verified identity, awaits authentication outcomes, and cancels connection-owned runs. HTTP text streams share bounded backpressure and disconnect cleanup; multipart failures release request buffers.
- Telemetry defaults to metadata capture with redaction and bounds. Model/tool/run correlation, shared outcome accounting, bounded exports, JSONL, corrected JSON OTLP, host-owned OpenTelemetry SDK bridging and a Langfuse OTLP migration are included.
- CLI templates use supported APIs, release-aligned dependency ranges and Node engines; RAG passes retrieval evidence to the Agent. Scaffolding refuses existing destinations, skills validate local sources and require explicit application registration. Packed ESM/CJS/type checks now cover all packages and generated templates.
- Harnesses can read explicitly approved MCP text resources with owner checks, URI/MIME grants, cancellation and size/time limits. Ordinary Agent streaming handoffs preserve live output, canonical conversation history, cancellation and execution policy.
- Added optional outbound telephony interfaces and adapters for Twilio, Telnyx, Exotel, SignalWire and Vonage, plus a LiveKit SIP route. No provider SDK is required for unrelated capabilities. Unknown dispatch outcomes require reconciliation before another attempt.
- Optional live-session recovery resumes safe Gemini checkpoints and permits an explicitly configured fresh OpenAI session. Recovery does not replay tool actions or speech; paid-provider and long-call validation remain application integration work.
- Custom harness telemetry now covers controller decisions and direct model calls, including invocation correlation and known usage on failures.
- Queue supports BullMQ 5 and 6. Legacy repeatable-job metadata requires an explicit migration using BullMQ 5 before switching to 6. All ten packages now build with tsdown and TypeScript declaration emission.
- Runtime support is Node 22.18+ within 22.x or 24.11+ within 24.x. Refreshed network and development dependency ranges; the latest local production and full dependency audits reported zero vulnerabilities.

## [3.2.0] - 2026-10-04

### Added
- **Provider reasoning options.** `reasoning` now accepts `summary` (`auto` | `concise` | `detailed`, OpenAI Responses defaults to `detailed`), `mode` (`standard` | `pro`), and `context` (`auto` | `current_turn` | `all_turns`). `providerOptions` covers Anthropic prompt cache, tool-result clearing, and server compaction (minimum 50,000 tokens), OpenAI `promptCacheRetention`, and Gemini `mediaResolution`, `cachedContent`, and `googleSearch`.
- **Current thinking payloads.** Claude Opus/Sonnet 4.6+, Claude 5, Fable, and Mythos use adaptive thinking with `display: "summarized"` and `output_config.effort`. Older Claude still uses `budget_tokens`, also with `display: "summarized"`. DeepSeek maps effort onto `low` / `high` / `max` (`medium` → `high`) and replays `reasoning_content`. Mistral native sends `reasoningEffort` `high` or `none`. Cohere native sends `thinking` plus `tokenBudget`. Grok 4.5 and 4.6 omit `none` and `minimal`. Gemini tool calls include the call id, and Gemini 3.8 drops `temperature` and `topP`.
- **SDK floors.** Anthropic SDK 0.131, Google GenAI 2.27, OpenAI SDK 7, Cohere 8.1. Peer ranges now allow those majors without dropping older installs.

### Fixed
- **Biome CLI.** Dev dependency is 2.5.14, matching `biome.json`, so the pre-commit hook can run.

## [3.1.2] - 2026-10-04

### Fixed
- **OpenAI reasoning text.** Responses requests now set `reasoning.summary` to `"detailed"` when reasoning is enabled, so `output.thinking` is filled from the reasoning summary instead of staying empty while reasoning tokens are still spent.

### Added
- **Browser Use parity — tabs, search, inspect, Jev planner.** `BrowserAgent` now runs `search`, `new_tab`, `switch_tab`, `close_tab`, `search_page`, and `find_elements`. `navigate` accepts `newTab`. Set `planner: "jev"` to pick the next action from a closed per-step list (`click_12`, `type_3`, `back`, `done`, …) via TypeSafe `choice`. Do **not** set `model: jev()` on the vision JSON loop — Jev is the planner, not the screenshot model.
- **VoiceAgent GA Realtime.** OpenAI session uses `session.type: "realtime"`, nested `audio.input` / `audio.output`, no beta header. Default model `gpt-realtime-2.1`. `semantic_vad`, `reasoningEffort`, noise reduction, reusable `prompt`, MCP servers, configurable transcription, translation hint, barge-in, idle timeout, `sendImage`, `commitAudio`, `toolCallBehavior` (speak around long tools), recording, `handoff` / `resumeTranscript`, `createRealtimeClientSecret`, `createRealtimeCall` (SIP/WebRTC), and `VoicePipeline` (STT→LLM→TTS). Gemini Live default `gemini-3.1-flash-live-preview`.

## [3.1.1] - 2026-09-19

### Added
- **`run({ questions })` for Jev.** Pass `choice` / `noul` / `score` on each `agent.run()` / `agent.stream()`. Per-run questions win over `jev(model, { questions })`.

### Fixed
- **Jev `structuredOutput` scores.** TypeSafe often returns a fractional expected index. Flattening now `Math.round`s it so `z.number().int().min().max()` parses into `result.structured`.
- **Biome 2.5.14.** Schema/preset migration, Azure OpenAI format, and the artifact test optional-chain error so `biome ci` passes.
- **Package types.** `tsc --emitDeclarationOnly` replaces tsup `--dts` (rollup-plugin-dts crashes on TypeScript 5.7). CJS and ESM both resolve `.d.ts`.

## [3.1.0] - 2026-09-19

### Added
- **Jev (TypeSafe System One).** `jev("jev-latest")` is a `ModelProvider` for `new Agent({ model })` — decisions, not chat. Pass `questions` (`choice` / `noul` / `score`), or derive them from `structuredOutput` (enums / booleans / bounded numbers) or closed-set tools. `JevToolkit` (`@agentium/core/toolkits`) exposes `jev_choose`, `jev_score`, `jev_noul`, `jev_ask`, and optional `jev_evaluate` packs on a chat agent. Requires optional peer `@typesafe-ai/sdk` and `TYPESAFE_API_KEY`.

## [3.0.2] - 2026-09-17

### Fixed
- **GPT-5.6 / GPT-6 function tools.** Chat Completions rejects function tools unless `reasoning_effort` is `none` (GPT-5.6 defaults to medium when the field is omitted). OpenAI, Azure OpenAI, openai-compatible gateways (xAI, Vercel, DeepSeek, Meta, LiteLLM), Azure Foundry, and the OpenAI-compat fallbacks for Mistral / Cohere / Perplexity now send tools + reasoning through `/v1/responses`, and fall back to Chat Completions with `reasoning_effort: "none"` when Responses is unavailable.
- **Claude / Gemini tools + thinking.** Anthropic, AWS Claude, Gemini, and Vertex already allow tools with thinking on their native APIs — they do not use `reasoning_effort`. They still 400 if the next turn drops thinking signatures. Agentium now replays Anthropic `thinking` / `redacted_thinking` blocks (with signatures) and Gemini `thoughtSignature` parts through the tool loop.

## [3.0.1] - 2026-09-17

### Fixed
- **Debug logging.** `logLevel: "debug"` now prints real tool arguments (it previously logged `{}`), pretty-prints JSON instead of slicing it at 200/300 characters, and drops the noisy per-loop token-count lines that cluttered the CLI. Override the body cap with `new Logger({ maxPayloadChars })`.

## [3.0.0] - 2026-09-17

A deletion release. Nothing was added. The main `@agentium/core` bundle drops from
593.8 KB to 363.8 KB (ESM, unminified) — 39% smaller — because toolkits moved behind
their own entry point and modules that only ever stored data got removed.

Full upgrade notes: https://agentium.in/migration-v3

### Breaking

- **Toolkits moved to `@agentium/core/toolkits`.** All 30 concrete toolkits, their config
  types, and `toolkitCatalog` / `ToolkitCatalog` now live behind a subpath export so
  `import { Agent }` no longer pulls every integration into the bundle. Individual
  toolkits are importable on their own (`@agentium/core/toolkits/github`). The base
  abstractions — `Toolkit`, `collectToolkitTools`, `describeToolLibrary`, `ToolkitMeta`,
  `ToolkitConfigField` — stay at the root, so writing your own toolkit does not require
  the entry point holding all the first-party ones.
- **`learning: true` no longer accepted.** `learning` takes a `LearningsConfig` with a
  real `vectorStore`. Passing `true` used to allocate a throwaway in-memory store that
  looked persistent and was not. `Agent.deep()` no longer enables learning implicitly.
- **Removed modules:** `capacity/*` (`planCapacity`, `SessionProfiler`, `kv-estimator`,
  `latency-estimator`, `infra-cost`, `architectures`), `compliance/*` (`AuditLogger`,
  `ComplianceReporter`, `ErasureManager`, `RetentionManager`), `versioning/*`
  (`VersionStore`, `ABRouter`, `ShadowRunner`), `scheduling/*` (`AgentScheduler`),
  `culture/*` (`CultureManager`), `Memory`, `UserMemory`, `FlashMemoryStore`,
  `ContextCurator`, `LearnedSkillStore`, and `SemanticToolSelector`. These stored state
  and emitted events, but nothing in the agent loop ever read them back.
- **Removed `AgentConfig` fields:** `generateFollowups` (and `RunOutput.followupSuggestions`),
  `culture`, `contextCurator`, `versioning`, `compliance`, `tenant`, and `rateLimit`.
  Each was accepted and then ignored, or pointed at a module listed above. Multi-tenancy
  and rate limiting themselves are unchanged — `AgentFactory`, `ScopedStorage`,
  `TenantScopedStorage`, `TokenRateLimiter`, and `ConcurrencyLimiter` all remain.
- **Removed 41 never-emitted `AgentEventMap` keys**, leaving 37 real events. Subscribing
  to one of the removed keys previously gave you a handler that never fired; a bad event
  name is now a type error.

### Changed

- `fileMemory` and `filesystem` reuse `memory.storage` when they do not declare their own,
  instead of each defaulting to a separate `InMemoryStorage`.
- `@agentium/core` is marked `sideEffects: false` and built with code splitting and
  tree shaking enabled.
- Export conditions now resolve `.d.cts` for `require` and `.d.ts` for `import`, so CJS
  consumers get correct types.
- Every package declares `publishConfig.access: "public"`.

### Kept deliberately

Storage drivers stay in `@agentium/core`. `InMemoryStorage`, `SqliteStorage`,
`PostgresStorage`, `MongoDBStorage`, `RedisStorage`, `MySQLStorage`, and
`DynamoDBStorage` are unchanged; their database clients are optional peer dependencies,
so an unimported driver costs nothing.

## [2.7.0] - 2026-09-16

### Added
- **Agent harness** on `Agent` (no separate DeepAgent class): `workspace`, `skillDirs` (`SKILL.md`), `contextFiles` (`AGENTS.md`), durable `filesystem` notes, `fileMemory` (MEMORY.md / USER.md), `subagents` (`task` tool), `learning: true` (wraps existing vector learnings), `searchPastSessions`, `sharedEventBus`, and `Agent.deep()` preset.
- **EventBus** `onAny`, `EventBus.shared` / `resetShared`, `LIFECYCLE_EVENTS`, and `subagent.*` events. Use hooks to steer a run — the bus is for watching.

### Deprecated
- `Memory`, `UserMemory`, and `CultureManager` overlap the new file + unified memory layers. Prefer `memory`, `fileMemory`, `learning`, and `contextFiles`.

## [0.3.41] - 2026-03-01

### Added
- **`providerMetrics` on `TokenUsage`** — Every usage object now includes raw, unmodified metrics from the underlying provider API. OpenAI returns `prompt_tokens_details`, `completion_tokens_details`; Vertex/Google returns `thoughts_token_count`, `traffic_type`, `prompt_tokens_details`; Anthropic returns `cache_read_input_tokens`, `cache_creation_input_tokens`. Fully transparent — no data is lost.
- **Enriched `RunOutput` response** — Every `agent.run()` and `agent.stream()` now returns detailed metadata matching Agno-level detail:
  - `runId`, `agentName`, `sessionId`, `userId` — Run identity
  - `model`, `modelProvider` — Which model/provider was used
  - `status` — `"completed"` | `"error"` | `"stopped"`
  - `createdAt` — Epoch timestamp
  - `timeToFirstTokenMs` — Time to first token from the model
  - `durationMs` — Total wall-clock time for the run
  - `messages` — Full conversation sent to the LLM (system + history + user input)
  - `metrics` — Structured `RunMetrics` with `inputTokens`, `outputTokens`, `totalTokens`, `reasoningTokens`, `cachedTokens`, `timeToFirstTokenMs`, `durationMs`
  - `responseId` — Provider-assigned response ID (e.g., OpenAI `chatcmpl-*`)
- **`providerMetrics` propagated across all packages:**
  - **Transport**: Socket.IO gateway now captures `usage` from stream finish chunks (previously dropped); voice gateway includes `providerMetrics`; Swagger schema updated
  - **Observability**: Tracer spans, structured logger, metrics exporter, and Langfuse exporter all forward `providerMetrics`
- **`RunMetrics` type export** — New `RunMetrics` interface exported from `@radaros/core`
- **All 14 model providers** — `providerMetrics` populated in both `generate()` and `stream()` paths: OpenAI, Anthropic, Google, Vertex AI, Azure OpenAI, Azure Foundry, AWS Bedrock, AWS Claude, Ollama, DeepSeek, xAI, Meta Llama, Vercel, Perplexity, Mistral, Cohere

### Fixed
- **Vertex AI / Google `systemInstruction` silently dropped** — The `@google/genai` SDK requires `systemInstruction` inside the `config` object, not as a top-level parameter. RadarOS was passing it at the top level, causing Gemini to ignore system prompts and report `promptTokens: 1`. Fixed in both `VertexAIProvider` and `GoogleProvider`.
- **Socket.IO gateway dropped `usage` on stream** — `agent.done` event only sent `{ text }`, discarding all token usage data. Now sends `{ text, usage }`.
- **Edge package sandbox failures (13 tests)** — `os.uptime()` and `os.networkInterfaces()` throw `EPERM` in sandboxed environments. Wrapped in try/catch with graceful fallbacks. All 72 edge tests pass.

## [0.3.18] - 2026-02-26

### Added
- **`maxTokens` option on `AgentConfig`** — Caps output tokens per LLM call, wired through all `LLMLoop` construction sites.
- **`costTracker` option on `VoiceAgentConfig`** — Voice sessions now track token usage.
- **`usage` event on `RealtimeEventMap`** — OpenAI Realtime `response.done` usage data flows through the voice pipeline.
- **`voice.usage` Socket.IO event** — Real-time cost updates on the client via the voice gateway.
- **Pricing entries** for `claude-sonnet-4-6` and `claude-haiku-4-5-20251001` in `cost/pricing.ts`.
- **`@radaros/admin` and `@radaros/edge` publish steps** in CI workflow.

### Fixed
- **SessionManager deadlock** — `appendMessages()` and `updateState()` called `getOrCreate()` inside a locked section, which re-acquired the same non-reentrant lock causing a deadlock (15s test timeouts). Extracted private `_getOrCreate()` to avoid re-entrant locking.
- **Voice transcript word-by-word bubbles** — Each `voice.transcript` delta created a new message div; now accumulates into a single bubble per turn.
- **Zero token count in UI** — Missing pricing entries for newer Anthropic model names; voice agent had no cost tracker.
- **Release script missing packages** — `scripts/release.mjs` only bumped 5 of 9 packages; added `admin`, `edge`, `eval`, `observability` to both `PACKAGES` and `PEER_DEP_FILES`.
- **Publish workflow missing packages** — Added `@radaros/admin` and `@radaros/edge` to `.github/workflows/publish.yml`.
- **Package version drift** — Synced `admin` (0.3.14), `edge` (0.3.14), `eval` (0.1.0), `observability` (0.1.0) to 0.3.18.

## [0.3.14] - 2026-02-27

### Added
- **`@radaros/edge` package** — New package for running AI agents on Raspberry Pi and edge devices.
- **SystemToolkit** — CPU temperature, memory, disk, network info with zero native dependencies. Reads `/proc/`, `/sys/`, and `os` module.
- **GpioToolkit** — GPIO read, write, edge watch, and software PWM via `node-libgpiod`. Pi 5 compatible (chip 4).
- **CameraToolkit** — Photo capture, video recording, and MJPEG streaming via `libcamera-still`/`libcamera-vid`. Zero native deps.
- **SensorToolkit** — I2C sensor reading (BME280 temperature, humidity, pressure) via `i2c-bus`.
- **BleToolkit** — Bluetooth Low Energy scan, connect, read/write characteristics, and notifications via `@stoprocent/noble`.
- **ServoToolkit** — Hobby servo control via GPIO PWM with configurable pulse widths and sweep.
- **EdgeRuntime** — Watchdog (auto-detect unresponsive agents), resource monitor (CPU temp, memory, disk thresholds), graceful degradation, and HTTP health endpoint.
- **Edge Presets** — `edgePreset("pi4-4gb")`, `edgePreset("pi5-8gb")`, etc. with optimized defaults for each device class.
- **Ollama Edge Helpers** — `ensureOllama()`, `pullModel()`, `recommendModel(ramMb)`, `hasModel()` for local LLM management.
- **EdgeCloudSync** — Heartbeat, config pull from cloud admin API, event push, and offline-first local queue (JSONL).
- **`registerEdgeToolkits()`** — Register all 6 IoT toolkits in the global `toolkitCatalog` for Admin UI discovery.
- **`"iot"` category** — New toolkit category in `ToolkitMeta` for IoT/edge toolkits.

## [0.3.13] - 2026-02-27

### Added
- **Toolkit Catalog** — `toolkitCatalog` singleton in `@radaros/core` with metadata for all 18 built-in toolkits: config fields, secret markers, env var names, categories. Powers UI-driven toolkit browsing.
- **Toolkit Config CRUD** — `ToolkitManager` in `@radaros/admin` manages toolkit credentials: save, update, delete configs with automatic secret masking in responses.
- **Dynamic Toolkit Instantiation** — Save a toolkit config with `enabled: true` and its tools immediately become available for agent creation. Hydration restores configs on restart.
- **Tool Discovery Endpoints** — `GET /tools`, `GET /tools/:name` (Express) and `tools.list`, `tools.get` (Socket.IO) in both transport and admin layers. UI can discover available tools before creating agents.
- **`toolkits` option** — Pass `Toolkit[]` to `createAdminRouter()`, `createAdminGateway()`, `createAgentRouter()`, `createAgentGateway()` to auto-populate the tool library from toolkit instances.
- **`collectToolkitTools()`** — Utility to convert toolkit instances into a named `Record<string, ToolDef>`.
- **`describeToolLibrary()`** — Converts a tool library into a serializable array of `{ name, description, parameters }`.
- **Toolkit Catalog + Config events** — Socket.IO events: `admin.toolkit-catalog.list`, `admin.toolkit-catalog.get`, `admin.toolkit-config.create/list/get/update/delete` with real-time broadcasts.
- **EntityFactory dynamic tool source** — `EntityFactory` now accepts a function for dynamic tool resolution, keeping the tool library in sync with active toolkit configs.

## [0.3.12] - 2026-02-27

### Added
- **Live Auto-Discovery** — Agents, Teams, and Workflows auto-register into a global `Registry` on construction. Transport layers (Express, Socket.IO) discover them dynamically at request time — zero-wiring setup.
- **Registry API** — `Registry` class with `add`, `remove`, `getAgent`, `getTeam`, `getWorkflow`, `list`, `describeAgents`, `describeTeams`, `describeWorkflows` methods.
- **`serve` option** — Pass a mixed `Servable[]` array to `createAgentRouter()` / `createAgentGateway()` instead of separate `agents`/`teams`/`workflows` maps.
- **List Endpoints** — `GET /agents`, `GET /teams`, `GET /workflows` return rich metadata. `GET /registry` returns all registered names. Matching Socket.IO events: `agents.list`, `teams.list`, `workflows.list`, `registry.list`.
- **`kind` discriminant** — `Agent`, `Team`, and `Workflow` classes expose a `readonly kind` property for reliable runtime type identification.
- **Tool Strict Mode** — `defineTool({ strict: true })` enables OpenAI Structured Outputs on tool calls, guaranteeing valid JSON responses.
- **Schema Optimization** — Tool JSON Schema serialization now strips verbose fields (`$schema`, `additionalProperties`) to reduce token overhead.
- **Observability** — New `@radaros/observability` package with tracing, metrics, and structured logging
- **Eval Framework** — New `@radaros/eval` package for agent output testing and scoring
- **Agent Handoff** — Built-in tool for mid-conversation agent transfers with cycle detection
- **Cost Tracking** — Token budgets, per-run/session/user cost limits
- **Semantic Cache** — Vector-based response caching with configurable similarity threshold
- **Webhooks** — HTTP, Slack, and email event destinations with batching and retry
- **CORS & Rate Limiting** — Built-in middleware for transport layer

### Fixed
- PgVector SQL injection in metadata filter keys
- MongoDB regex injection in storage prefix queries
- Session manager race conditions with concurrent writes
- Agent constructor async initialization race
- Tracer memory leak (unbounded trace/metrics storage)
- Tool span key collision on repeated tool calls
- Anthropic streaming always reporting 0 prompt tokens
- OpenAI o-series models using wrong max_tokens parameter
- 10 silent catch blocks across voice/browser paths
- Webhook listener leak on detach
- Eval suite aborting on single case failure

### Improved
- Retry logic with exponential backoff for all model providers and embedding APIs
- Client cache LRU eviction (capped at 50 entries per provider)
- Entity memory deduplication with 50-item caps
- Per-session locking prevents concurrent write corruption
- Skill manager error isolation (one failing skill doesn't block others)
- BM25 tokenizer supports Unicode (international text)
- JsonFileExporter uses async I/O
- Langfuse/OTel exporters retry on 5xx with timeout
- Transport input validation on all endpoints

## [0.3.11] - 2026-02-25

### Added
- Unified Memory System (summaries, user facts, user profile, entity memory, decision log, learned knowledge)
- Skills System with learned skill store and remote skill loading
- BrowserAgent with Playwright integration
- VoiceAgent with OpenAI Realtime and Google Live

## [0.3.0] - 2026-02-20

### Added
- Initial release with Agent, Team, Workflow orchestration
- Multi-model support (OpenAI, Anthropic, Google, Ollama, Vertex)
- Express and Socket.IO transport
- BullMQ background job processing
- Session management with pluggable storage
