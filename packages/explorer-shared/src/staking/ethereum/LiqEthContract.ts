/**
 * The contracts of a liqETH deployment, by the name its address book records
 * (without an upgrade version: `KeyBondManager`, not `KeyBondManagerV4`).
 */
export enum LiqEthContract {
  /** The liqETH token (shares and the index). */
  LiqEthToken = "LiqEthToken",
  /** Operator bonds and validator keys. */
  KeyBondManager = "KeyBondManager",
  /** Deposits, fees, and the subsidy. */
  DepositManager = "DepositManager",
  /** Validators: deposits, activations, top-ups and exits. */
  StakingModule = "StakingModule",
  /** User withdrawal requests (an ERC-721 per request). */
  WithdrawalQueue = "WithdrawalQueue",
  /** ETH swept back from the beacon chain, and exit requests. */
  WithdrawalVault = "WithdrawalVault",
  /** Yield rounds: submissions, challenges, reveals and the index increase. */
  YieldOracle = "YieldOracle",
  /** Roles and function permissions (an OpenZeppelin access manager). */
  LiqEthAuthority = "LiqEthAuthority",
  /** Beacon state proofs. */
  BeaconState = "BeaconState"
}
