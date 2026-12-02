import Assert from "node:assert"
import { createHash } from "node:crypto"
import { Name, SlugName, SysioContracts, UInt64 } from "@wireio/sdk-core"
import type { WireClient } from "../../clients/wire/WireClient.js"

const { SysioContractName } = SysioContracts

/** Policies and typed irreversible-state reads for the plain SPL ledger. */
export namespace WireCustodyTool {
  export type Pair = Pick<
    SysioContracts.SysioCustSetconfigAction,
    keyof SysioContracts.SysioCustPairKeyType
  >

  export function defaultPolicy(
    decimals: number,
    liqsolPerToken: bigint
  ): SysioContracts.SysioCustPolicyType {
    Assert.ok(
      Number.isInteger(decimals) && decimals >= 0 && decimals <= 9,
      "Invalid SPL precision"
    )
    Assert.ok(liqsolPerToken > 0n, "SPL valuation must be positive")
    const unit = 10n ** BigInt(decimals)
    const burst = 1_000_000n * unit
    const refill = burst / 86_400n
    return {
      mode: SysioContracts.SysioCustAdmission.TOKEN_ADMISSION_ENABLED,
      min_deposit: String(100n * unit),
      max_deposit: String(10_000n * unit),
      position_cap: String(100_000n * unit),
      intake_burst: String(burst),
      intake_refill: String(refill),
      withdrawal_burst: String(burst),
      withdrawal_refill: String(refill),
      min_withdrawal: String(unit),
      deposit_fee_bps: 10,
      withdrawal_fee_bps: 10,
      withdrawal_flat_fee: "0",
      liqsol_per_token: String(liqsolPerToken),
      challenge_window_sec: 600,
      underwriting_timeout_sec: 3600,
      challenge_extra: "0"
    }
  }

  function pairKey(pair: Pair): SysioContracts.SysioCustPairKeyType {
    return {
      chain_code: SlugName.from(pair.chain_code),
      token_code: SlugName.from(pair.token_code)
    }
  }

  function nextPair(
    key: SysioContracts.SysioCustPairKeyType
  ): SysioContracts.SysioCustPairKeyType {
    return { ...key, token_code: String(BigInt(key.token_code) + 1n) }
  }

  function bounds(lower: object, upper: object): WireClient.TableQueryArgs {
    return {
      lowerBound: JSON.stringify(lower),
      upperBound: JSON.stringify(upper),
      limit: 1
    }
  }

  function pairBounds(pair: Pair): WireClient.TableQueryArgs {
    const key = pairKey(pair)
    return bounds(key, nextPair(key))
  }

  function receiptBounds(pair: Pair, id: bigint): WireClient.TableQueryArgs {
    const key = pairKey(pair)
    const next = id + 1n
    return bounds(
      { ...key, id: String(id) },
      next === 1n << 64n
        ? { ...nextPair(key), id: "0" }
        : { ...key, id: String(next) }
    )
  }

  export async function readConfig(
    wire: WireClient,
    pair: Pair
  ): Promise<SysioContracts.SysioCustConfigRowType | undefined> {
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.config.query(pairBounds(pair))
    return rows[0]
  }

  export async function readStat(
    wire: WireClient,
    pair: Pair
  ): Promise<SysioContracts.SysioCustStatRowType | undefined> {
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.stat.query(pairBounds(pair))
    return rows[0]
  }

  export async function readDeposit(
    wire: WireClient,
    pair: Pair,
    sequence: bigint
  ): Promise<SysioContracts.SysioCustDepositRowType | undefined> {
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.deposits.query(receiptBounds(pair, sequence))
    return rows[0]
  }

  /** Resolve the bond only after custody's work crank has persisted the real request ID. */
  export async function readBondRequest(
    wire: WireClient,
    pair: Pair,
    sequence: bigint
  ): Promise<SysioContracts.SysioBondRequestRowType> {
    const deposit = await readDeposit(wire, pair, sequence)
    Assert.ok(deposit?.requested, "Custody has not opened its bond request")
    const id = BigInt(deposit.request_id)
    Assert.ok(id > 0n, "Custody crank has not persisted the bond request ID")
    const { rows } = await wire
      .getSysioContract(SysioContractName.bond)
      .tables.requests.query(
        bounds({ id: String(id) }, { id: String(id + 1n) })
      )
    const request = rows[0]
    Assert.ok(
      request && BigInt(request.id) === id,
      "Missing custody bond request"
    )
    return request
  }

  /** A desyndication row records both dispatch progress and the terminal result. */
  export async function readReturn(
    wire: WireClient,
    pair: Pair,
    desyndicationId: bigint
  ): Promise<SysioContracts.SysioCustReturnRowType | undefined> {
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.returns.query(receiptBounds(pair, desyndicationId))
    return rows[0]
  }

  export async function readBalance(
    wire: WireClient,
    pair: Pair,
    holder: string
  ): Promise<bigint> {
    const key = pairKey(pair)
    const value = BigInt(Name.from(holder).value.toString())
    const upper = value + 1n
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.accounts.query(
        bounds(
          { pair: key, holder },
          upper === 1n << 64n
            ? { pair: nextPair(key), holder: "" }
            : {
                pair: key,
                holder: Name.from(UInt64.from(upper.toString())).toString()
              }
        )
      )
    return BigInt(rows[0]?.amount ?? 0)
  }

  export async function readParked(
    wire: WireClient,
    pair: Pair,
    depositor: Uint8Array
  ): Promise<bigint> {
    Assert.equal(depositor.byteLength, 32, "Invalid Solana public key")
    const key = pairKey(pair)
    const hex = createHash("sha256").update(depositor).digest("hex")
    const upper = BigInt("0x" + hex) + 1n
    const { rows } = await wire
      .getSysioContract(SysioContractName.cust)
      .tables.parked.query(
        bounds(
          { pair: key, depositor: hex },
          upper === 1n << 256n
            ? { pair: nextPair(key), depositor: "0".repeat(64) }
            : { pair: key, depositor: upper.toString(16).padStart(64, "0") }
        )
      )
    return BigInt(rows[0]?.amount ?? 0)
  }
}
