# Durable watches

`DurableWatch`, `defineWatch`, and `gmailWatchSource` provide explicitly activated, authorized watches over the core durable task/action contracts. The host supplies the persistent store, scheduler, authenticated Gmail client and trigger verifier, and a scoped notification connector. Bounded reads, cursor/digest commits, quiet hours, send caps and ambiguous-effect reconciliation are included.

`defineWatch` and `describeWatch` are pure JSON operations. `DurableWatch` binds host services but does not start work until `activate()` is called. `gmailWatchSource` takes an already authenticated structural client and an explicit push verifier; it loads no Google SDK, credentials or environment configuration.

See the [watch guide](https://github.com/agentiumOS/agentium/blob/main/packages/harness/src/watch/README.md) for setup, crash-recovery guarantees and the remaining live Gmail/Pub/Sub delivery gates.
