# Order-authorized SOL and ETH swaps

Run this flow through the platform's E2E Flow Tests workflow with
`FLOW_INCLUDE=flow-liq-swap-orders`. Supply the exact WIRE, Solana,
Ethereum, and wire-tools-ts commits through the workflow's existing
component-ref inputs. The same cluster and relay processes handle
both directions.

The cluster links both wallets and sets up the destination token
allowances before accepting orders. The customer submits one origin
transaction for each order. An independent keeper declares and executes
the WIRE orders and triggers native settlement. Both destination chains use
their funded fast exit pools. The Ethereum executor pays gas and supplies
no payout capital; the test checks the pool's ETH debit equals the customer's
native ETH credit and that settlement needs no customer Ethereum transaction.

Both origins compare their actual fast pool against ordinary native staking
on-chain. Ethereum executes acquisition and syndication inside `EthSwapOrigin`;
Solana combines `acquire_native_liq` and the existing `synd_for_swap` in the same
customer-signed transaction. The signed credit floor still gates the swap.

The scenario checks two concurrent orders in each direction, exact
terms approval, actual OPP returns, destination balance changes,
concurrent unrelated delegation, cancellation, expiry, replay,
insufficient-balance retry, and revocation of a third approved order.
Each origin also sends two equal positive native-minimum reductions after two
WIRE-holder reductions. Each destination wallet independently lowers its pending
conversion minimum. The checks require source revision 2, WIRE snapshot revision 4,
and the sum of all reductions at settlement, preserving the one-transaction
initial swap. Destination cancellation and stale-cancellation precedence also
have companion contract/program tests; cancellation does not reverse an executed
trade or an ordinary desyndication.
The local cluster uses the normal syndication queue with explicit test
governance for unbonded intake.

## Rollout

Merge this flow after the companion WIRE, Solana, and Ethereum contract PRs are available
on the E2E manifest's default refs. The default workflow discovers all runnable flow packages.
While the contract PRs are in flight, select this flow with `FLOW_INCLUDE=flow-liq-swap-orders`
and pin all four draft commits.
