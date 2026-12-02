# Solana SPL custody

Run `flow-solana-spl-custody` through `scripts/run-flow.mjs` with a new local cluster and the matching prototype Sysio and Solana builds. Run `scripts/flow-heartbeat-monitor.mjs` against the same cluster path. The flow creates its own classic SPL mints and waits for the default 600-second underwriting challenge window on the depot clock.

The flow checks irreversible WIRE state and finalized Solana receipts. It covers strict mint admission, LIQSOL underwriting, parked credit and sweep, withdrawal to another Solana wallet, cancellation with net recredit, a full second-mint refund, and LIQSOL progress after a relay restart. After restarting, it resends the original settled desyndication envelope and confirms that late delivery and redispatch leave the recipient ATA and depot receipt unchanged.
