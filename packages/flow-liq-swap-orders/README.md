# Order-authorized SOL and ETH swaps

Run this flow through the platform's E2E Flow Tests workflow with
`FLOW_INCLUDE=flow-liq-swap-orders`. Supply the exact WIRE, Solana,
Ethereum, and wire-tools-ts commits through the workflow's existing
component-ref inputs. The same cluster and relay processes handle
both directions.

The cluster links both wallets and sets up the destination token
allowances before accepting orders. The customer submits one origin
transaction for each order. An independent keeper declares and executes
the WIRE orders and triggers native settlement. The Ethereum filler uses
its own ETH.

The scenario checks two concurrent orders in each direction, exact
terms approval, actual OPP returns, destination balance changes,
concurrent unrelated delegation, cancellation, expiry, replay,
insufficient-balance retry, and revocation of a third approved order.
The local cluster uses the normal syndication queue with explicit test
governance for unbonded intake.

## Rollout

Merge this flow after the companion WIRE, Solana, and Ethereum contract PRs are available
on the E2E manifest's default refs. The default workflow discovers all runnable flow packages.
While the contract PRs are in flight, select this flow with `FLOW_INCLUDE=flow-liq-swap-orders`
and pin all four draft commits.
