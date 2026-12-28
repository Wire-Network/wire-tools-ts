"use strict";
const {ProtocolTiming} = require("@wireio/cluster-tool");

/** Eight serial OPP hops cover source intake, payout and independent amendments. */
const ScenarioBudgetMs = 4 * ProtocolTiming.DoubleHopBudgetMs;

module.exports = {
  /** Keep the enclosing step and signed order lifetime above its protocol waits. */
  ScenarioBudgetMs,
  OrderLifetimeSec: ScenarioBudgetMs / ProtocolTiming.MsPerSecond,
  UserAccount: "synd.dest",
  UserKeypairName: "liq-swap-source",
  EthereumWalletName: "swap-order-ethereum-user",
  LIQTokenCodename: "LIQSOL",
  UserFloorLamports: 25_000_000_000n,
  DepositLamports: 5_000_000_000n,
  CirculationTimeoutMs: ProtocolTiming.SingleHopBudgetMs,
  CirculationPollMs: 1_000,
  FastExitPoolWalletName: "swap-fast-exit-provider",
  FastExitPoolFundingWei: 20_000_000_000_000_000_000n,
  EthereumExecutorGasWei: 1_000_000_000_000_000_000n,
  EthereumSettlementGas: 750_000n,
  FastExitFundingDeadlineSec: 3600,
  SolanaFastExitFundingLamports: 20_000_000_000n,
  SolanaFastExitFeeBps: 30,
  SolanaFastExitPeakSurchargeBps: 45,
  SolanaAcquisitionDeadlineSlots: 1200,
  SolanaAcquisitionHeapBytes: 262144,
  SolanaPoolComputeUnits: 600_000,
};
