/** The `wex` commands. */
export enum ExplorerCommand {
  /** A contract's current state. */
  state = "state",
  /** The transactions in a time window. */
  history = "history",
  /** One decoded transaction. */
  tx = "tx",
  /** A cluster's contracts on every chain. */
  contracts = "contracts",
  /** One timeline of a cluster's contracts across the chains. */
  activity = "activity",
  /** One of a cluster's contracts: its state, then its transactions in a window. */
  inspect = "inspect",
  /** One of a cluster's transactions, found on its chain and decoded. */
  trace = "trace",
  /** The staking views of a network's liqETH deployment. */
  staking = "staking",
  /** Print the shell tab-completion script. */
  completion = "completion"
}
