/**
 * A validator key's status in KeyBondManager (Solidity `KeyStatus`, numbered as
 * the contract numbers it). `INVALID` exists from KeyBondManager V4 on.
 */
export enum LiqEthKeyStatus {
  /** Registered; waiting in the pending-key queue for a deposit. */
  PENDING = 0,
  /** Deposited (its validator may not be active on the beacon chain yet). */
  ACTIVE = 1,
  /** Slashed. */
  SLASHED = 2,
  /** Withdrawn. */
  WITHDRAWN = 3,
  /** Taken out of the queue by its operator before a deposit. */
  UNREGISTERED = 4,
  /** Its withdrawal credentials were never proven; out of service (V4). */
  INVALID = 5
}

export namespace LiqEthKeyStatus {
  /** Every status, in the contract's order. */
  export const All: readonly LiqEthKeyStatus[] = [
    LiqEthKeyStatus.PENDING,
    LiqEthKeyStatus.ACTIVE,
    LiqEthKeyStatus.SLASHED,
    LiqEthKeyStatus.WITHDRAWN,
    LiqEthKeyStatus.UNREGISTERED,
    LiqEthKeyStatus.INVALID
  ]

  /**
   * A status as a contract call returns it.
   *
   * @param value - The status (a bigint or number).
   * @returns The status.
   * @throws When the value is not a known status.
   */
  export function of(value: bigint | number): LiqEthKeyStatus {
    const status = Number(value) as LiqEthKeyStatus
    if (!All.includes(status)) throw new RangeError(`unknown KeyBondManager key status ${String(value)}`)
    return status
  }
}
