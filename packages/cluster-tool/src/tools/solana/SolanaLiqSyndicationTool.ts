/**
 * SolanaLiqSyndicationTool — Step factories for the REAL `liqsol_core`
 * syndication surface on the Solana outpost. Every Anchor WRITE is its OWN
 * {@link ClusterBuildStep} so the `Report` records it:
 * {@link SolanaLiqSyndicationTool.planDepositForLiqsol} (SOL → liqSOL 1:1),
 * {@link SolanaLiqSyndicationTool.planSetWireState} (the admin launch-state
 * flip), {@link SolanaLiqSyndicationTool.planSynd} (the user syndicating into
 * the outpost-owned pool, which queues `SYNDICATE_LIQ`),
 * {@link SolanaLiqSyndicationTool.planInjectBonusSyndYield} (the permissionless
 * SOL-funded donation that credits the syndicated pool) and
 * {@link SolanaLiqSyndicationTool.planReportLiqYield} (the permissionless crank
 * that queues `LIQ_YIELD` for the delta above the watermark). The emergency
 * stop has its own three: {@link SolanaLiqSyndicationTool.planSetPanic} (the
 * admin naming the panic account), {@link SolanaLiqSyndicationTool.planSetFrozen}
 * (the panic account or the admin setting / clearing `GlobalState.frozen`) and
 * {@link SolanaLiqSyndicationTool.planPayPendingDesyndication} (the
 * permissionless crank that pays a `DESYNDICATE_LIQ` a frozen outpost stored).
 * {@link SolanaLiqSyndicationTool.planDonateToPool} is a plain liqSOL transfer
 * into the pool — custody the depot never credited.
 *
 * Nothing here injects an attestation: each step drives the same instruction a
 * real user / admin / cranker drives, and the outbound `SYNDICATE_LIQ` /
 * `LIQ_YIELD` entries are produced by the program itself.
 *
 * PDA derivation and program loading are pure value helpers executed INSIDE the
 * runners; every seed is a named constant in {@link SolanaLiqSyndicationTool.PdaSeed},
 * cross-checked against `wire-solana/programs/liqsol-core` (and `liqsol-token` /
 * `transfer-hook` for the mint + hook seeds).
 *
 * Every read, PDA derivation and transaction build is addressed by a
 * {@link SolanaOutpostSource}: a Step runner's `ctx` (from which
 * {@link SolanaOutpostTarget.fromContext} derives the connection, the IDL root
 * and the deployed program id) or a {@link SolanaOutpostTarget} composed
 * without a cluster (`fund-batch-operators`, over an `ExternalOutpostConfig`).
 * The Step runners keep their `ctx` contract and derive the target inside.
 */

import Assert from "node:assert"

import { Either, asOption } from "@3fv/prelude-ts"
import * as anchor from "@coral-xyz/anchor"
import { match } from "ts-pattern"
import {
  type AccountMeta,
  type Commitment,
  ComputeBudgetProgram,
  type Connection,
  MessageAccountKeys,
  PublicKey,
  StakeProgram,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  type TokenBalance,
  type VersionedTransactionResponse
} from "@solana/web3.js"
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createTransferCheckedWithTransferHookInstruction,
  getAccount,
  getAssociatedTokenAddressSync
} from "@solana/spl-token"

import {
  PendingPayoutReason,
  WireState,
  WireStateTransitions,
  canTransitionWireState,
  wireStateVariant,
  type AnchorEnumVariant
} from "./SolanaAnchorEnumTool.js"
import { LiqsolPdaSeed, pendingPayoutAddress } from "./LiqsolPdaSeed.js"
import { getLogger } from "../../logging/Logger.js"
import { SolanaFundingTool } from "./SolanaFundingTool.js"
import { SolanaOutpostProgramTool } from "./SolanaOutpostProgramTool.js"
import {
  SolanaOutpostTarget,
  type SolanaOutpostSource
} from "./SolanaOutpostTarget.js"
import {
  confirmSignature,
  readSignaturesSince
} from "../../clients/solana/utils/signatureUtils.js"
import type { SolanaSigner } from "../../types/SolanaSigner.js"
import { solanaSignerFromKeypair } from "../../utils/keyPairUtils.js"
import { ClusterBuildContext } from "../../orchestration/ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../orchestration/ClusterBuildStep.js"
import { SolanaOutpostBootstrapper } from "../../orchestration/solana/SolanaOutpostBootstrapper.js"
import type { StepInput } from "../../orchestration/StepRunner.js"
import { pollUntil } from "../../orchestration/StepTools.js"
import { Report } from "../../report/Report.js"
import { SolanaClient } from "../../clients/solana/SolanaClient.js"
import { mapSeries } from "../../utils/asyncUtils.js"

const log = getLogger(__filename)

export namespace SolanaLiqSyndicationTool {
  /**
   * The liqsol PDA seeds — an ALIAS of {@link LiqsolPdaSeed}, which the
   * bootstrap phase that creates these accounts derives from too. One
   * declaration, this name kept so every call site here reads
   * `PdaSeed.<Account>`.
   */
  export import PdaSeed = LiqsolPdaSeed

  /** Prefix of the ephemeral stake-account seed a deposit creates (`ephemeral_<seed>`). */
  export const EphemeralStakeSeedPrefix = "ephemeral_"
  /** Compute-unit ceiling for a `sol_to_liqsol` deposit (stake CPI + mint CPI + hook). */
  export const DepositComputeUnitLimit = 1_000_000
  /** Compute-unit ceiling for the Token-2022 + transfer-hook syndication instructions. */
  export const SyndicationComputeUnitLimit = 800_000
  /**
   * Heap frame a `DESYNDICATE_LIQ` settlement is given — the relay's
   * `SOLANA_DISPATCH_HEAP_FRAME_BYTES` (wire-sysio
   * `outpost_solana_client.hpp`) and the emergency-stop playbook's
   * `DISPATCH_HEAP_FRAME_BYTES`. `pay_pending_desyndication` runs the same
   * settlement, so it needs the same heap.
   */
  export const DispatchHeapFrameBytes = 256_000
  /**
   * Compute-unit ceiling for `pay_pending_desyndication` — the playbook's
   * `SETTLEMENT_CU_LIMIT`, the per-transaction maximum.
   */
  export const SettlementComputeUnitLimit = 1_400_000
  /** Decimals of the liqSOL Token-2022 mint (`liqsol-token`). */
  export const LiqsolDecimals = 9

  // ── value helpers (PDA derivation / program loading — run INSIDE runners) ──

  /** The liqsol PDAs that do not depend on a user, resolved from the wire-solana tree + the deployed program id. */
  export interface BasePdas {
    globalState: PublicKey
    globalConfig: PublicKey
    poolAuthority: PublicKey
    /** The pretoken purchase-history ring (`+ pool_authority`) — PreLaunch `synd`'s yield source. */
    pretokenPurchaseHistory: PublicKey
    distributionState: PublicKey
    bucketAuthority: PublicKey
    liqsolMint: PublicKey
    liqsolMintAuthority: PublicKey
    extraAccountMetaList: PublicKey
    liqsolPoolAta: PublicKey
    liqsolPoolUserRecord: PublicKey
    bucketTokenAccount: PublicKey
    bucketUserRecord: PublicKey
    reservePool: PublicKey
    depositAuthority: PublicKey
    vault: PublicKey
    stakeControllerState: PublicKey
    payoutState: PublicKey
    payRateHistory: PublicKey
    outpostConfig: PublicKey
    outboundMessageBuffer: PublicKey
    liqsolCoreProgram: PublicKey
    liqsolTokenProgram: PublicKey
    transferHookProgram: PublicKey
  }

  /** The per-user liqsol PDAs, plus every {@link BasePdas} member. */
  export interface UserPdas extends BasePdas {
    user: PublicKey
    userAta: PublicKey
    userUserRecord: PublicKey
    outpostAccount: PublicKey
  }

  /**
   * Derive every user-independent liqsol PDA. A pure value helper (no chain
   * call), so it is called freely inside step runners.
   *
   * @param solanaPath - The `wire-solana` repo root (supplies the liqsol-token
   *   + transfer-hook program ids, and `liqsol_core`'s unless overridden).
   * @param liqsolCoreProgram - The DEPLOYED `liqsol_core` program id — a
   *   {@link SolanaOutpostTarget}'s; defaults to the committed keypair's.
   * @returns The derived addresses.
   */
  export function deriveBasePdas(
    solanaPath: string,
    liqsolCoreProgram: PublicKey = SolanaOutpostProgramTool.assertProgramId(
      solanaPath,
      SolanaOutpostProgramTool.AnchorProgram.liqsolCore
    )
  ): BasePdas {
    const { AnchorProgram, assertProgramId, derivePda } =
        SolanaOutpostProgramTool,
      liqsolTokenProgram = assertProgramId(
        solanaPath,
        AnchorProgram.liqsolToken
      ),
      transferHookProgram = assertProgramId(
        solanaPath,
        AnchorProgram.transferHook
      ),
      core = (seed: string, ...rest: Buffer[]): PublicKey =>
        derivePda(liqsolCoreProgram, Buffer.from(seed), ...rest),
      liqsolMint = derivePda(
        liqsolTokenProgram,
        Buffer.from(PdaSeed.LiqsolMint)
      ),
      poolAuthority = core(PdaSeed.PoolAuthority),
      bucketAuthority = core(PdaSeed.BucketAuthority),
      liqsolPoolAta = getAssociatedTokenAddressSync(
        liqsolMint,
        poolAuthority,
        true,
        TOKEN_2022_PROGRAM_ID
      ),
      bucketTokenAccount = getAssociatedTokenAddressSync(
        liqsolMint,
        bucketAuthority,
        true,
        TOKEN_2022_PROGRAM_ID
      )
    return {
      globalState: core(PdaSeed.GlobalState),
      globalConfig: core(SolanaOutpostBootstrapper.PdaSeed.GlobalConfig),
      poolAuthority,
      pretokenPurchaseHistory: core(
        PdaSeed.PretokenPurchaseHistory,
        poolAuthority.toBuffer()
      ),
      distributionState: core(PdaSeed.DistributionState),
      bucketAuthority,
      liqsolMint,
      liqsolMintAuthority: derivePda(
        liqsolTokenProgram,
        Buffer.from(PdaSeed.LiqsolMintAuthority)
      ),
      extraAccountMetaList: derivePda(
        transferHookProgram,
        Buffer.from(PdaSeed.ExtraAccountMetaList),
        liqsolMint.toBuffer()
      ),
      liqsolPoolAta,
      liqsolPoolUserRecord: core(PdaSeed.UserRecord, liqsolPoolAta.toBuffer()),
      bucketTokenAccount,
      bucketUserRecord: core(
        PdaSeed.UserRecord,
        bucketTokenAccount.toBuffer()
      ),
      reservePool: core(PdaSeed.ReservePool),
      depositAuthority: core(PdaSeed.DepositAuthority),
      vault: core(PdaSeed.Vault),
      stakeControllerState: core(PdaSeed.StakeControllerState),
      payoutState: core(PdaSeed.PayoutState),
      payRateHistory: core(PdaSeed.PayRateHistory),
      outpostConfig: core(SolanaOutpostBootstrapper.PdaSeed.OutpostConfig),
      outboundMessageBuffer: core(
        SolanaOutpostBootstrapper.PdaSeed.OutboundMessageBuffer
      ),
      liqsolCoreProgram,
      liqsolTokenProgram,
      transferHookProgram
    }
  }

  /**
   * Derive every liqsol PDA for `user` — {@link deriveBasePdas} plus the user's
   * liqSOL ATA, distribution record and pre-launch outpost account.
   *
   * @param solanaPath - The `wire-solana` repo root.
   * @param user - The user's Solana wallet pubkey.
   * @param liqsolCoreProgram - The DEPLOYED `liqsol_core` program id; defaults
   *   to the committed keypair's (see {@link deriveBasePdas}).
   * @returns The derived addresses.
   */
  export function deriveUserPdas(
    solanaPath: string,
    user: PublicKey,
    liqsolCoreProgram?: PublicKey
  ): UserPdas {
    const base = deriveBasePdas(solanaPath, liqsolCoreProgram),
      userAta = getAssociatedTokenAddressSync(
        base.liqsolMint,
        user,
        false,
        TOKEN_2022_PROGRAM_ID
      )
    return {
      ...base,
      user,
      userAta,
      userUserRecord: SolanaOutpostProgramTool.derivePda(
        base.liqsolCoreProgram,
        Buffer.from(PdaSeed.UserRecord),
        userAta.toBuffer()
      ),
      outpostAccount: SolanaOutpostProgramTool.derivePda(
        base.liqsolCoreProgram,
        Buffer.from(PdaSeed.OutpostAccount),
        user.toBuffer()
      )
    }
  }

  /**
   * An instruction's account map — the exact object a runner hands to Anchor's
   * `.accountsStrict()`.
   *
   * Every builder below is PURE (PDAs + signer pubkeys in, a map out) for one
   * reason: with `resolution = false` in wire-solana's `Anchor.toml` nothing is
   * auto-resolved, so a renamed key throws only at run time deep inside a flow,
   * and non-strict `.accounts()` silently IGNORES an extra key. Exporting the
   * map lets a unit test build the real instruction from the real IDL and
   * compare the resolved keys — the runner and the test cannot drift because
   * they call the same function.
   *
   * `null` is a legal value: it is how Anchor spells `None` for an `Option`
   * account.
   */
  export type InstructionAccounts = Record<string, PublicKey>

  /** One instruction's exported account map, paired with the IDL name it must match. */
  export interface InstructionAccountMap {
    /** The instruction's name as Anchor's camelCased IDL spells it. */
    readonly instruction: string
    /** The map the runner hands `.accountsStrict()`. */
    readonly accounts: InstructionAccounts
  }

  /**
   * Every exported account map, built against `solanaPath`'s derived PDAs — the
   * enumeration {@link assertAccountMapsMatchIdl} walks, so adding a driven
   * instruction without listing it here is the one way to escape that check.
   *
   * A pure value helper. The pubkeys are irrelevant to the caller (only the
   * KEYS are compared), so the program id stands in for every signer.
   *
   * @param solanaPath - The `wire-solana` repo root.
   * @returns One entry per driven instruction.
   */
  export function instructionAccountMaps(
    solanaPath: string
  ): ReadonlyArray<InstructionAccountMap> {
    const base = deriveBasePdas(solanaPath),
      // Any pubkey does; the program's own id is the one always in hand.
      placeholder = base.liqsolCoreProgram,
      user = deriveUserPdas(solanaPath, placeholder)
    return [
      {
        instruction: "solToLiqsol",
        accounts: depositForLiqsolAccounts(user, placeholder)
      },
      {
        instruction: "setWireState",
        accounts: setWireStateAccounts(base, placeholder)
      },
      {
        instruction: "setTokenAddress",
        accounts: setLiqTokenAddressAccounts(base, placeholder)
      },
      { instruction: SyndMethodName, accounts: syndAccounts(user) },
      {
        instruction: "injectBonusSyndYield",
        accounts: injectBonusSyndYieldAccounts(base, placeholder)
      },
      {
        instruction: ReportLiqYieldMethodName,
        accounts: reportLiqYieldAccounts(base, placeholder)
      },
      {
        instruction: "setPanic",
        accounts: setPanicAccounts(base, placeholder, placeholder)
      },
      {
        instruction: "setFrozen",
        accounts: setFrozenAccounts(base, placeholder)
      },
      {
        instruction: "payPendingDesyndication",
        accounts: payPendingDesyndicationAccounts(
          base,
          placeholder,
          pendingPayoutAddress(
            base.liqsolCoreProgram,
            PlaceholderPendingRequestId
          ),
          placeholder
        )
      }
    ]
  }

  /**
   * The request id {@link instructionAccountMaps} derives its placeholder
   * pending-payout address from — any positive id does, since only the map's
   * KEYS are compared.
   */
  export const PlaceholderPendingRequestId = 1n

  /**
   * Assert every exported account map names exactly the accounts the DEPLOYED
   * IDL declares, in the spelling Anchor's coder uses.
   *
   * wire-solana sets `resolution = false`, so Anchor fills in nothing: a
   * renamed or added account is not a type error and not a test failure — it is
   * a run-time revert several minutes into a flow, on a cluster that has
   * already been built. This check runs at bootstrap, against the IDL on disk,
   * and names the instruction and the offending keys.
   *
   * The comparison is against `Program`'s OWN converted IDL rather than a
   * hand-rolled snake-to-camel pass, so it cannot disagree with the coder the
   * runners actually call.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @throws If any map names an account the IDL does not, or misses one.
   */
  export function assertAccountMapsMatchIdl<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): void {
    const target = SolanaOutpostTarget.resolve(source),
      { instructions } = loadReadOnlyLiqsolProgram(target).idl
    instructionAccountMaps(target.solanaPath).forEach(
      ({ instruction, accounts }) => {
        const declared = instructions.find(({ name }) => name === instruction)
        Assert.ok(
          declared,
          `SolanaLiqSyndicationTool: the deployed liqsol_core IDL declares no ` +
            `'${instruction}' instruction — the harness drives one that no longer exists.`
        )
        const expected = declared.accounts.map(({ name }) => name),
          supplied = Object.keys(accounts),
          missing = expected.filter(name => !supplied.includes(name)),
          extra = supplied.filter(name => !expected.includes(name))
        Assert.ok(
          missing.length === 0 && extra.length === 0,
          `SolanaLiqSyndicationTool: the '${instruction}' account map has drifted from the ` +
            `deployed IDL — missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]. ` +
            `With Anchor resolution disabled a missing account reverts at run time and an ` +
            `unexpected one is silently dropped, so fix the map in this file.`
        )
      }
    )
  }

  /**
   * Build the `liqsol_core` Anchor program bound to `keypair` as its provider
   * wallet — the ONE program construction for this tool, at the target's
   * DEPLOYED program id.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath` + program id).
   * @param signer - The signer the provider's wallet IS — keypair-backed or KMS-backed alike.
   * @returns The Anchor program.
   */
  export function loadLiqsolProgram<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    signer: SolanaSigner
  ): anchor.Program<anchor.Idl> {
    const target = SolanaOutpostTarget.resolve(source)
    return SolanaOutpostProgramTool.loadProgram(
      target.connection,
      signer,
      target.solanaPath,
      target.programId
    )
  }

  /**
   * The `liqsol_core` program bound to a connection-only provider — what a
   * READ decodes through (`SolanaOutpostProgramTool.loadReadOnlyProgram`), at
   * the target's DEPLOYED program id.
   *
   * @param target - The target (RPC connection + `solanaPath` + program id).
   * @returns The Anchor program, with no wallet.
   */
  function loadReadOnlyLiqsolProgram(
    target: SolanaOutpostTarget
  ): anchor.Program<anchor.Idl> {
    return SolanaOutpostProgramTool.loadReadOnlyProgram(
      target.connection,
      target.solanaPath,
      SolanaOutpostProgramTool.ProgramName,
      target.programId
    )
  }

  /**
   * The connection a source addresses — a context's recording connection or
   * the target's own — for the paths that need ONLY the connection (the
   * epoch-rewards sysvar read, a submission), which a context stub without a
   * config can legitimately serve.
   *
   * @param source - The build context, or a target.
   * @returns The connection.
   */
  function connectionOf<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Connection {
    return SolanaOutpostTarget.is(source)
      ? source.connection
      : source.solana.connection
  }

  /**
   * The `GlobalState` fields the liq-yield report is validated against — the
   * MINIMUM real data a consumer needs, decoded from the on-chain account
   * through the program's own Anchor coder.
   */
  export interface LiqYieldState {
    /** Total liqSOL yield the syndicated pool has accumulated (base units). */
    yieldAccumulatedLiqsol: bigint
    /** Watermark — the accumulated yield already reported to the depot. */
    liqYieldReported: bigint
    /** The outpost's shared, strictly-increasing liq-attestation sequence. */
    liqSequence: bigint
  }

  /**
   * Name of the `GlobalState` account as the program's Anchor coder keys it.
   *
   * CAMELCASE, not the IDL's own `GlobalState`: `new anchor.Program(...)` runs
   * `convertIdlToCamelCase` over the IDL before building its coder, so the
   * coder's account table is keyed by the camelCased name. Passing the raw IDL
   * spelling throws `Account not found: GlobalState`.
   */
  export const GlobalStateAccountName = "globalState"

  /**
   * The `GlobalState` fields this tool consumes, as the Anchor coder decodes
   * them: `u64`s as `BN`, the `WireState` enum as a single-key tagged union.
   */
  interface GlobalStateAccount {
    yieldAccumulatedLiqsol: anchor.BN
    liqYieldReported: anchor.BN
    liqSequence: anchor.BN
    wireState: AnchorEnumVariant
    frozen: boolean
    paused: boolean
  }

  /**
   * Read the liq-yield accounting off `GlobalState`. A READ, so it runs freely
   * inside a runner or a verify step; the `report_liq_yield` crank's own
   * `LIQYield` amount IS the delta between {@link LiqYieldState.liqYieldReported}
   * before and after it.
   *
   * Decoded through the program's OWN Anchor coder — the generated IDL is the
   * authority for this account's layout, so nothing here re-declares it beyond
   * the three fields consumed.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The decoded liq-yield accounting.
   * @throws If `GlobalState` has not been initialized (`anchor run init-wire-config`).
   */
  export async function readLiqYieldState<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<LiqYieldState> {
    const state = await readGlobalState(source)
    return {
      yieldAccumulatedLiqsol: BigInt(state.yieldAccumulatedLiqsol.toString()),
      liqYieldReported: BigInt(state.liqYieldReported.toString()),
      liqSequence: BigInt(state.liqSequence.toString())
    }
  }

  /**
   * A user's liqSOL balance — the Token-2022 amount on the ATA the liqsol mint
   * derives for their wallet. A READ; `0n` before the ATA exists (a user who
   * has never held liqSOL). The redemption case of a flow reads it before and
   * after `DESYNDICATE_LIQ` lands to prove the outpost paid.
   *
   * @param ctx - The build context (RPC connection + `solanaPath`).
   * @param userName - Durable handle of the user's persisted keypair.
   * @returns The ATA's raw liqSOL amount (9-decimal base units).
   */
  export async function readLiqsolBalance<C extends ClusterBuildContext>(
    ctx: C,
    userName: string
  ): Promise<bigint> {
    const user = SolanaFundingTool.loadKeypair(ctx.config.dataPath, userName)
    return readLiqsolBalanceOf(ctx, user.publicKey)
  }

  /**
   * The liqSOL balance of the wallet `owner` — the Token-2022 amount on the ATA
   * the liqsol mint derives for it; `0n` before the ATA exists. The pubkey
   * primitive {@link readLiqsolBalance} reads a persisted keypair's handle
   * through, and what a cluster-less caller with a live keypair reads directly.
   * A READ.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @param owner - The wallet whose liqSOL ATA is read.
   * @returns The ATA's raw liqSOL amount (9-decimal base units).
   */
  export async function readLiqsolBalanceOf<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    owner: PublicKey
  ): Promise<bigint> {
    const target = SolanaOutpostTarget.resolve(source),
      { userAta } = deriveUserPdas(target.solanaPath, owner, target.programId)
    try {
      return (
        await getAccount(
          target.connection,
          userAta,
          undefined,
          TOKEN_2022_PROGRAM_ID
        )
      ).amount
    } catch (error) {
      // A missing ATA is the expected never-held case — breadcrumb, not a failure.
      log.debug(
        `readLiqsolBalanceOf(${owner.toBase58()} → ${userAta.toBase58()}): ${error instanceof Error ? error.message : String(error)}`
      )
      return 0n
    }
  }

  /** Name of the `OutpostAccount` account as the camelCased Anchor coder keys it. */
  export const OutpostAccountName = "outpostAccount"

  /** Camel-cased IDL method of the user syndication instruction. */
  export const SyndMethodName = "synd"

  /** The `OutpostAccount` field this tool consumes, as the Anchor coder decodes it. */
  interface OutpostAccountRecord {
    stakedLiqsol: anchor.BN
  }

  /** `synd`'s arguments, as the Anchor instruction coder decodes them. */
  interface SyndArguments {
    amount: anchor.BN
  }

  /**
   * The liqSOL `user` has syndicated into the outpost-owned pool, in base
   * units; `0n` for a wallet that never syndicated. A READ over the two
   * records the program keeps:
   *
   * - PreLaunch `synd` writes the per-user `OutpostAccount`
   *   (`staked_liqsol`; created by the user's first `synd`, so an absent
   *   account is a position of `0n`, never a failure) — the authoritative
   *   figure, returned whenever it is positive.
   * - PostLaunch `synd` touches no per-user account: the syndicated liqSOL is
   *   outpost property and the depot is the ledger of record, so the user's
   *   own confirmed transactions are the outpost's only record of it. With a
   *   marker, every signature of `user` from `asOfSlot` on is read and every
   *   successful `synd` to the deployed `liqsol_core` among them is summed —
   *   a PROVABLE window: the RPC must still hold the ledger back to the
   *   marker, and the scan ends only once it has seen a signature before the
   *   marker or the wallet's whole history ({@link readSignaturesSince}).
   *   Without a marker the history is not consulted: a PreLaunch read, whose
   *   `OutpostAccount` is the whole record.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath` + program id).
   * @param user - The syndicating wallet.
   * @param asOfSlot - The slot this campaign's `synd`s count from — the
   *   document's `solana.asOfSlot`; absent for a PreLaunch read.
   * @returns The syndicated position, in liqSOL base units.
   * @throws When the RPC's history starts after the marker, the scan runs
   *   past {@link readSignaturesSince.MaxPages}, or a confirmed transaction of
   *   `user` is unavailable.
   */
  export async function readSyndicatedPosition<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    user: PublicKey,
    asOfSlot?: SolanaOutpostTarget["asOfSlot"]
  ): Promise<bigint> {
    const target = SolanaOutpostTarget.resolve(source),
      staked = await readOutpostAccountStake(target, user)
    if (staked > 0n || asOfSlot == null) return staked
    return readSyndHistory(target, user, asOfSlot)
  }

  /** `OutpostAccount.staked_liqsol` of `user`; `0n` while the account was never created. */
  async function readOutpostAccountStake(
    target: SolanaOutpostTarget,
    user: PublicKey
  ): Promise<bigint> {
    const { outpostAccount } = deriveUserPdas(
        target.solanaPath,
        user,
        target.programId
      ),
      account = await target.connection.getAccountInfo(outpostAccount)
    if (account == null) return 0n
    const { stakedLiqsol } = loadReadOnlyLiqsolProgram(
      target
    ).coder.accounts.decode<OutpostAccountRecord>(
      OutpostAccountName,
      account.data
    )
    return BigInt(stakedLiqsol.toString())
  }

  /**
   * The liqSOL of every successful `synd` among `user`'s confirmed
   * transactions from `asOfSlot` on, summed — after proving the RPC still
   * holds the ledger back to the marker.
   */
  async function readSyndHistory(
    target: SolanaOutpostTarget,
    user: PublicKey,
    asOfSlot: number
  ): Promise<bigint> {
    Assert.ok(
      Number.isInteger(asOfSlot) && asOfSlot >= 0,
      `SolanaLiqSyndicationTool: the marker must be a slot (got ${asOfSlot})`
    )
    const firstAvailable = await target.connection.getFirstAvailableBlock()
    Assert.ok(
      firstAvailable <= asOfSlot,
      `SolanaLiqSyndicationTool: the RPC's history starts at slot ${firstAvailable}, after the marker slot ${asOfSlot} — ${user.toBase58()}'s syndications since the marker cannot be proven; use an RPC with longer history, or regenerate the document at a later finalized slot`
    )
    // The program's OWN (camelCased) IDL, as `BorshCoder` builds its instruction coder from it.
    const decoder = new anchor.BorshInstructionCoder(
        loadReadOnlyLiqsolProgram(target).idl
      ),
      signatures = (
        await readSignaturesSince(
          target.connection.getSignaturesForAddress.bind(target.connection),
          user,
          asOfSlot
        )
      ).filter(
        info => info.err == null
      )
    log.debug(
      `readSyndHistory(${user.toBase58()}): ${signatures.length} successful signature(s) since slot ${asOfSlot} (RPC history from slot ${firstAvailable})`
    )
    const amounts = await mapSeries(signatures, async info => {
        const response = await target.connection.getTransaction(
          info.signature,
          {
            commitment: SolanaClient.ConfirmationStatus.confirmed,
            maxSupportedTransactionVersion: 0
          }
        )
        Assert.ok(
          response != null,
          `SolanaLiqSyndicationTool: transaction ${info.signature} of ${user.toBase58()} is unavailable`
        )
        return syndAmountOf(response, target.programId, decoder)
      })
    return amounts.reduce((total, amount) => total + amount, 0n)
  }

  /**
   * The liqSOL every `synd` to `programId` in one confirmed transaction
   * carries, summed — each instruction decoded through the program's own
   * coder, so another program's or another instruction's data counts `0n`.
   *
   * @param response - The confirmed transaction.
   * @param programId - The deployed `liqsol_core`.
   * @param decoder - The program's instruction decoder (its IDL's borsh coder).
   * @returns The transaction's syndicated liqSOL, in base units.
   */
  function syndAmountOf(
    response: VersionedTransactionResponse,
    programId: PublicKey,
    decoder: anchor.BorshInstructionCoder
  ): bigint {
    const { message } = response.transaction,
      keys = new MessageAccountKeys(
        message.staticAccountKeys,
        response.meta.loadedAddresses
      )
    return message.compiledInstructions
      .filter(instruction =>
        keys.get(instruction.programIdIndex)?.equals(programId)
      )
      .map(instruction => decoder.decode(Buffer.from(instruction.data)))
      .filter(decoded => decoded?.name === SyndMethodName)
      .reduce(
        (total, decoded) =>
          total + BigInt((decoded.data as SyndArguments).amount.toString()),
        0n
      )
  }

  /**
   * The outpost's current launch state (`GlobalState.wire_state`), decoded from
   * the Anchor coder's tagged-union representation back onto {@link WireState}.
   * A READ — callers use it to assert the pre-state of a transition rather than
   * discovering it from an on-chain revert.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The current launch state.
   * @throws If `GlobalState` is absent, or carries a variant this enum does not
   *   name (a program/enum drift worth failing loudly on).
   */
  export async function readWireState<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<WireState> {
    const { wireState } = await readGlobalState(source),
      // Anchor decodes a unit-variant enum as a single-key object whose key is
      // the camelCased variant — the same spelling `wireStateVariant` encodes.
      [variant] = Object.keys(wireState ?? {})
    Assert.ok(
      variant != null && variant in WireState,
      "SolanaLiqSyndicationTool.readWireState: GlobalState.wire_state decoded to " +
        `${JSON.stringify(wireState)}, which names no WireState member`
    )
    return variant as WireState
  }

  /**
   * Decode the whole `GlobalState` account through the program's OWN Anchor
   * coder, reached via {@link SolanaOutpostProgramTool.loadReadOnlyProgram} —
   * a READ needs the IDL's layouts and nothing else: no wallet, no keypair.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The decoded account.
   * @throws If `GlobalState` has not been initialized (`anchor run init-wire-config`).
   */
  async function readGlobalState<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<GlobalStateAccount> {
    const target = SolanaOutpostTarget.resolve(source)
    return readSingleton<GlobalStateAccount>(
      target,
      deriveBasePdas(target.solanaPath, target.programId).globalState,
      GlobalStateAccountName
    )
  }

  /**
   * Decode one liqsol singleton through the program's OWN Anchor coder.
   *
   * @param target - The target (RPC connection + `solanaPath` + program id).
   * @param address - The singleton's PDA.
   * @param accountName - The account's camelCased coder name.
   * @returns The decoded account.
   * @throws If the account does not exist (the liqsol surface was never initialized).
   */
  async function readSingleton<T>(
    target: SolanaOutpostTarget,
    address: PublicKey,
    accountName: string
  ): Promise<T> {
    const account = await target.connection.getAccountInfo(address)
    Assert.ok(
      account != null,
      `SolanaLiqSyndicationTool: ${accountName} ${address.toBase58()} does not exist — ` +
        "the liqsol surface was never initialized"
    )
    return loadReadOnlyLiqsolProgram(target).coder.accounts.decode<T>(
      accountName,
      account.data
    )
  }

  /**
   * Whether the outpost's emergency stop is set (`GlobalState.frozen`). A READ.
   * While it is set `synd` refuses with `OutpostFrozen` and every inbound
   * `DESYNDICATE_LIQ` is stored as a `PendingPayout` rather than paid.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The flag.
   */
  export async function readGlobalStateFrozen<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<boolean> {
    return (await readGlobalState(source)).frozen
  }

  /**
   * Whether the liqsol surface is paused (`GlobalState.paused`) — the admin
   * stop every user instruction (`synd`, `sol_to_liqsol`) refuses under with
   * `SystemPaused`. A READ, so a caller refuses up front rather than reading
   * the revert back out of a failed submission.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The flag.
   */
  export async function readGlobalStatePaused<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<boolean> {
    return (await readGlobalState(source)).paused
  }

  /** Name of the `GlobalConfig` account as the camelCased Anchor coder keys it. */
  export const GlobalConfigAccountName = "globalConfig"

  /** The `GlobalConfig` fields this tool consumes, as the Anchor coder decodes them. */
  interface GlobalConfigAccount {
    admin: PublicKey
    panic: PublicKey
    maxSyndicationPerTransfer: anchor.BN
    minUserDeposit: anchor.BN
    depositFeeMultiplier: number
  }

  /** A pay rate in parts per trillion from liqsol-core. */
  interface PayRateEntry {
    scaledRate: anchor.BN
  }

  /** The initialized rate buffer filled by initialize_pay_rate_history. */
  interface PayRateHistoryAccount {
    entries: PayRateEntry[]
    maxEntries: number
  }

  /**
   * Read both local bootstrap accounts at one slot. A fresh history is uniform,
   * so every window in liqsol-core's average_recent_rate has the same rate.
   * Refuse a live, varying history instead of maintaining a second ring-buffer quoter.
   *
   * @param source - The local deployment.
   * @param lamports - Deposit principal, excluding fees.
   * @returns The fee rate in parts per trillion, including the configured multiplier.
   */
  export async function readBootstrapDepositRate<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    lamports: bigint
  ): Promise<bigint> {
    const target = SolanaOutpostTarget.resolve(source),
      { globalConfig, payRateHistory } = deriveBasePdas(
        target.solanaPath,
        target.programId
      ),
      [config, history] = await target.connection.getMultipleAccountsInfo([
        globalConfig,
        payRateHistory
      ])
    Assert.ok(
      config?.owner.equals(target.programId),
      "Missing or invalid liqSOL globalConfig"
    )
    Assert.ok(
      history?.owner.equals(target.programId),
      "Missing or invalid liqSOL payRateHistory"
    )
    const { accounts } = loadReadOnlyLiqsolProgram(target).coder,
      { minUserDeposit, depositFeeMultiplier } =
        accounts.decode<GlobalConfigAccount>(
          GlobalConfigAccountName,
          config.data
        ),
      { entries, maxEntries } = accounts.decode<PayRateHistoryAccount>(
        "payRateHistory",
        history.data
      ),
      rate = entries[0]?.scaledRate
    Assert.ok(
      lamports >= BigInt(minUserDeposit.toString()),
      "Solana mock backing is below the configured deposit minimum"
    )
    Assert.ok(
      rate != null &&
        entries.length === maxEntries &&
        entries.every(entry => entry.scaledRate.eq(rate)),
      "Solana mock backing requires the uniform bootstrap pay rate history"
    )
    return BigInt(rate.toString()) * BigInt(depositFeeMultiplier)
  }

  /** The emergency-stop fields of the liqsol `GlobalConfig`. */
  export interface GlobalConfigState {
    /** The admin — every configuration instruction's signer. */
    admin: PublicKey
    /** The panic account (`set_panic`); the all-zero key means none is configured. */
    panic: PublicKey
    /** The per-transfer syndication maximum `synd` enforces (liqSOL base units; 0 refuses all). */
    maxSyndicationPerTransfer: bigint
  }

  /**
   * Read the liqsol `GlobalConfig`'s admin, panic account and per-transfer
   * syndication maximum. A READ.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The decoded fields.
   * @throws If `global_config` has not been initialized (`anchor run init-global-config`).
   */
  export async function readGlobalConfig<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<GlobalConfigState> {
    const target = SolanaOutpostTarget.resolve(source),
      { admin, panic, maxSyndicationPerTransfer } =
        await readSingleton<GlobalConfigAccount>(
          target,
          deriveBasePdas(target.solanaPath, target.programId).globalConfig,
          GlobalConfigAccountName
        )
    return {
      admin,
      panic,
      maxSyndicationPerTransfer: BigInt(maxSyndicationPerTransfer.toString())
    }
  }

  /**
   * The syndicated pool's custody — the liqSOL balance of the pool ATA, in
   * base units. A READ: the solvency check compares exactly this against the
   * depot's outstanding shadow.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The pool ATA's raw liqSOL amount.
   */
  export async function readPoolBalance<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<bigint> {
    const target = SolanaOutpostTarget.resolve(source),
      { liqsolPoolAta } = deriveBasePdas(target.solanaPath, target.programId)
    return (
      await getAccount(
        target.connection,
        liqsolPoolAta,
        undefined,
        TOKEN_2022_PROGRAM_ID
      )
    ).amount
  }

  /**
   * Most recent pool-ATA signatures {@link readSyndicationCustody} inspects —
   * a flow's pool sees a handful of transactions per epoch, so this covers the
   * syndication and every later change by a wide margin.
   */
  export const PoolSignatureScanLimit = 100

  /** Log line `syndicate_liq` emits when it queues a syndication (`syndicate_liqsol.rs`). */
  export const SyndicationQueuedLogPrefix = "Program log: syndicate_liq: queued "

  /** Field of the queued log line that carries the syndication's sequence. */
  export const SyndicationSequenceLogField = "sequence="

  /** Prefix of the log line Anchor emits for every dispatched instruction. */
  export const AnchorInstructionLogPrefix = "Program log: Instruction: "

  /**
   * Anchor instruction name of the permissionless per-epoch yield crank,
   * which claims pool rewards and syncs yield into the pool ATA.
   */
  export const ReportLiqYieldInstructionName = "ReportLiqYield"

  /** Camel-cased IDL method for the permissionless yield claim. */
  export const ReportLiqYieldMethodName = "reportLiqYield"

  /** One confirmed transaction's effect on the pool ATA's liqSOL custody. */
  export interface PoolCustodyChange {
    /** Transaction signature. */
    signature: string
    /** Slot the transaction landed in. */
    slot: number
    /** Anchor instruction names the transaction dispatched, in log order. */
    instructions: string[]
    /** Every top-level instruction touching the pool is the real yield crank. */
    onlyYieldClaims: boolean
    /** The transaction's program log lines. */
    logs: string[]
    /** Pool ATA balance before the transaction (raw liqSOL). */
    before: bigint
    /** Pool ATA balance after the transaction (raw liqSOL). */
    after: bigint
  }

  /**
   * The pool's custody at a syndication and every balance change after it —
   * what lets a verify tie a historical syndication snapshot to the live
   * pool balance transaction by transaction.
   */
  export interface SyndicationCustody {
    /** The transaction that queued the syndication. */
    syndication: PoolCustodyChange
    /** Every later transaction that changed the pool balance, oldest first. */
    laterChanges: PoolCustodyChange[]
  }

  /**
   * The pool ATA's custody at the syndication carrying `sequence`, plus every
   * later transaction that moved the pool balance. A READ over confirmed
   * transaction history.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @param sequence - The syndication's sequence, as `syndicate_liq` logs it.
   * @returns The syndication's custody change and every later change.
   * @throws When a signature's transaction is unavailable, or no recent pool
   *   transaction queued that sequence.
   */
  export async function readSyndicationCustody<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    sequence: bigint
  ): Promise<SyndicationCustody> {
    const target = SolanaOutpostTarget.resolve(source),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadReadOnlyLiqsolProgram(target),
      yieldInstructionData = program.coder.instruction.encode(
        ReportLiqYieldMethodName, {}
      )
    const signatures = (
      await target.connection.getSignaturesForAddress(
        pdas.liqsolPoolAta,
        { limit: PoolSignatureScanLimit },
        SolanaClient.ConfirmationStatus.confirmed
      )
    )
      .filter(info => info.err == null)
      .reverse()
    const changes = await mapSeries(signatures, async info => {
      const response = await target.connection.getTransaction(info.signature, {
        commitment: SolanaClient.ConfirmationStatus.confirmed,
        maxSupportedTransactionVersion: 0
      })
      Assert.ok(response != null, `pool transaction ${info.signature} is unavailable`)
      return toPoolCustodyChange(
        info.signature, response, pdas, yieldInstructionData
      )
    })
    const sequenceMarker = ` ${SyndicationSequenceLogField}${sequence} `
    const index = changes.findIndex(change =>
      change.logs.some(
        line => line.startsWith(SyndicationQueuedLogPrefix) && line.includes(sequenceMarker)
      )
    )
    Assert.ok(
      index >= 0,
      `no pool transaction among the last ${PoolSignatureScanLimit} queued syndication sequence ${sequence}`
    )
    return {
      syndication: changes[index],
      laterChanges: changes.slice(index + 1).filter(change => change.after !== change.before)
    }
  }

  /**
   * One transaction's pool custody change, read from its token-balance meta.
   *
   * @param signature - The transaction signature.
   * @param response - The confirmed transaction.
   * @param pdas - The pool and its authoritative program id.
   * @param yieldInstructionData - The yield instruction encoded by the deployed IDL.
   * @returns The custody change (`0n` when the ATA is absent from a side).
   */
  function toPoolCustodyChange(
    signature: string,
    response: VersionedTransactionResponse,
    pdas: BasePdas,
    yieldInstructionData: Buffer
  ): PoolCustodyChange {
    const { message } = response.transaction,
      keys = new MessageAccountKeys(
        message.staticAccountKeys, response.meta.loadedAddresses
      ),
      poolInstructions = message.compiledInstructions.filter(instruction =>
        instruction.accountKeyIndexes.some(index =>
          keys.get(index)?.equals(pdas.liqsolPoolAta)
        )
      )
    const poolAmount = (balances: TokenBalance[]): bigint =>
      asOption(balances?.find(balance =>
        keys.get(balance.accountIndex)?.equals(pdas.liqsolPoolAta)
      ))
        .map(balance => BigInt(balance.uiTokenAmount.amount))
        .getOrElse(0n)
    const { logMessages: logs = [] } = response.meta
    return {
      signature,
      slot: response.slot,
      instructions: logs
        .filter(line => line.startsWith(AnchorInstructionLogPrefix))
        .map(line => line.slice(AnchorInstructionLogPrefix.length)),
      onlyYieldClaims: poolInstructions.length > 0 &&
        poolInstructions.every(instruction =>
          keys.get(instruction.programIdIndex)?.equals(pdas.liqsolCoreProgram) &&
          Buffer.from(instruction.data).equals(yieldInstructionData)
        ),
      logs,
      before: poolAmount(response.meta.preTokenBalances),
      after: poolAmount(response.meta.postTokenBalances)
    }
  }

  /** Name of the `PendingPayout` account as the camelCased Anchor coder keys it. */
  export const PendingPayoutAccountName = "pendingPayout"

  /** The balances a `CustodyShortfall` record carries as evidence. */
  export interface CustodyShortfallEvidence {
    /** The pool ATA's liqSOL balance when the payout arrived. */
    poolBalance: bigint
    /** The depot's outstanding shadow after its burn (`DesyndicateLIQ.total_syndicated`). */
    depotOutstanding: bigint
  }

  /** One stored `DESYNDICATE_LIQ` (`PendingPayout`), decoded. */
  export interface PendingPayoutRecord {
    /** The record's PDA ({@link pendingPayoutAddress} of `requestId`). */
    address: PublicKey
    /** The depot's `DesyndicateLIQ.request_id`. */
    requestId: bigint
    /** The holder the depot ordered paid. */
    user: PublicKey
    /** The depot token code the payout is denominated in. */
    tokenCode: bigint
    /** liqSOL base units to pay. */
    amount: bigint
    /** Who funded the record's rent; refunded when it is paid. */
    rentPayer: PublicKey
    /** Why the payout was stored. */
    reason: PendingPayoutReason
    /** The shortfall's evidence — present only when `reason` is `custodyShortfall`. */
    custodyShortfall?: CustodyShortfallEvidence
  }

  /** The `CustodyShortfall` variant's fields, as the Anchor coder decodes them. */
  interface CustodyShortfallFields {
    poolBalance: anchor.BN
    depotOutstanding: anchor.BN
  }

  /** `PendingPayout` as the Anchor coder decodes it. */
  export interface PendingPayoutAccount {
    requestId: anchor.BN
    user: PublicKey
    tokenCode: anchor.BN
    amount: anchor.BN
    rentPayer: PublicKey
    /** Single-key tagged union keyed by the camelCased variant. */
    reason: Readonly<Record<string, Partial<CustodyShortfallFields>>>
    bump: number
  }

  /**
   * Map a decoded `PendingPayout` onto {@link PendingPayoutRecord}. A pure
   * value helper.
   *
   * @param address - The record's PDA.
   * @param account - The decoded account.
   * @returns The record.
   * @throws If the reason decodes to a variant {@link PendingPayoutReason} does not name.
   */
  export function toPendingPayoutRecord(
    address: PublicKey,
    account: PendingPayoutAccount
  ): PendingPayoutRecord {
    const [variant] = Object.keys(account.reason ?? {})
    Assert.ok(
      variant != null && variant in PendingPayoutReason,
      "SolanaLiqSyndicationTool: PendingPayout.reason decoded to " +
        `${JSON.stringify(account.reason)}, which names no PendingPayoutReason member`
    )
    const reason = variant as PendingPayoutReason,
      { poolBalance, depotOutstanding } = account.reason[variant]
    return {
      address,
      requestId: BigInt(account.requestId.toString()),
      user: account.user,
      tokenCode: BigInt(account.tokenCode.toString()),
      amount: BigInt(account.amount.toString()),
      rentPayer: account.rentPayer,
      reason,
      ...(reason === PendingPayoutReason.custodyShortfall && {
        custodyShortfall: {
          poolBalance: BigInt(poolBalance.toString()),
          depotOutstanding: BigInt(depotOutstanding.toString())
        }
      })
    }
  }

  /**
   * Every stored `DESYNDICATE_LIQ` on the outpost. A READ
   * (`getProgramAccounts` filtered by the `PendingPayout` discriminator).
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @returns The records, in the RPC's order.
   */
  export async function readPendingPayouts<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<PendingPayoutRecord[]> {
    const accounts = await loadReadOnlyLiqsolProgram(
      SolanaOutpostTarget.resolve(source)
    ).account[PendingPayoutAccountName].all()
    return accounts.map(({ publicKey, account }) =>
      toPendingPayoutRecord(publicKey, account as PendingPayoutAccount)
    )
  }

  /**
   * The stored `DESYNDICATE_LIQ` of `requestId`, or `undefined` when none is
   * stored (never deferred, or already paid — paying closes the account). A READ.
   *
   * @param source - The build context, or a target (RPC connection + `solanaPath`).
   * @param requestId - The depot's request id.
   * @returns The record, or `undefined`.
   */
  export async function readPendingPayout<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    requestId: bigint
  ): Promise<PendingPayoutRecord> {
    const target = SolanaOutpostTarget.resolve(source),
      { liqsolCoreProgram } = deriveBasePdas(
        target.solanaPath,
        target.programId
      ),
      address = pendingPayoutAddress(liqsolCoreProgram, requestId),
      account = await target.connection.getAccountInfo(address)
    if (account == null) return undefined
    return toPendingPayoutRecord(
      address,
      loadReadOnlyLiqsolProgram(target).coder.accounts.decode<PendingPayoutAccount>(
        PendingPayoutAccountName,
        account.data
      )
    )
  }

  /**
   * Submit a built transaction signed by `signer`, then poll-confirm it — the
   * ONE submission path for this tool's runners, and for a cluster-less
   * caller that builds through {@link depositForLiqsolTransaction} /
   * {@link syndTransaction}. The signer pays: the fee payer and the recent
   * blockhash are set here, the signer signs the serialized message (a
   * keypair locally, a KMS key remotely), and the signed bytes are sent raw —
   * so a KMS-custodied operator's stake lands through the same path as a
   * flow user's keypair.
   *
   * @param source - The build context (its recording connection), or a target.
   * @param transaction - The built, unsigned transaction.
   * @param signer - The signer that signs and pays.
   * @param label - Confirmation label surfaced on timeout.
   * @returns The confirmed transaction's signature.
   */
  export async function submit<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    transaction: anchor.web3.Transaction,
    signer: SolanaSigner,
    label: string
  ): Promise<string> {
    const connection = connectionOf(source),
      { blockhash } = await connection.getLatestBlockhash()
    transaction.feePayer = signer.publicKey
    transaction.recentBlockhash = blockhash
    const signed = await signer.signTransaction(transaction),
      signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false
      })
    await confirmSignature(connection, signature, label)
    return signature
  }


  // ── account maps (pure — the ONE definition the runners AND the tests use) ──

  /**
   * `sol_to_liqsol`'s 25 accounts.
   *
   * @param pdas - The depositing user's derived liqsol addresses.
   * @param ephemeralStake - The per-deposit stake account (`createWithSeed`).
   * @returns The account map.
   */
  export function depositForLiqsolAccounts(
    pdas: UserPdas,
    ephemeralStake: PublicKey
  ): InstructionAccounts {
    return {
      user: pdas.user,
      depositAuthority: pdas.depositAuthority,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      liqsolProgram: pdas.liqsolTokenProgram,
      payRateHistory: pdas.payRateHistory,
      stakeProgram: StakeProgram.programId,
      liqsolMint: pdas.liqsolMint,
      userAta: pdas.userAta,
      liqsolMintAuthority: pdas.liqsolMintAuthority,
      reservePool: pdas.reservePool,
      vault: pdas.vault,
      ephemeralStake,
      controllerState: pdas.stakeControllerState,
      payoutState: pdas.payoutState,
      bucketAuthority: pdas.bucketAuthority,
      bucketTokenAccount: pdas.bucketTokenAccount,
      userRecord: pdas.userUserRecord,
      distributionState: pdas.distributionState,
      globalConfig: pdas.globalConfig,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
      clock: SYSVAR_CLOCK_PUBKEY,
      stakeHistory: SYSVAR_STAKE_HISTORY_PUBKEY,
      rent: SYSVAR_RENT_PUBKEY
    }
  }

  /**
   * `set_wire_state`'s admin-gated accounts.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param admin - The liqsol `global_config.admin` signer.
   * @returns The account map.
   */
  export function setWireStateAccounts(
    pdas: BasePdas,
    admin: PublicKey
  ): InstructionAccounts {
    return {
      admin,
      globalConfig: pdas.globalConfig,
      globalState: pdas.globalState
    }
  }

  /**
   * `set_token_address`'s admin-gated accounts.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param admin - The liqsol `global_config.admin` signer.
   * @returns The account map.
   */
  export function setLiqTokenAddressAccounts(
    pdas: BasePdas,
    admin: PublicKey
  ): InstructionAccounts {
    return {
      admin,
      globalConfig: pdas.globalConfig,
      config: pdas.outpostConfig
    }
  }

  /**
   * The four `synd` accounts whose presence depends on the outpost's launch
   * state — the two the PostLaunch attestation targets, and the two the
   * PreLaunch per-user position lives in. Each is `null` (Anchor's `None`) in
   * the state that does not read it.
   */
  interface SyndLaunchAccounts {
    outboundMessageBuffer: PublicKey
    config: PublicKey
    outpostAccount: PublicKey
    pretokenPurchaseHistory: PublicKey
  }

  /**
   * The launch-dependent `synd` accounts of `wireState`
   * (`syndicate_liqsol.rs`): PostLaunch REQUIRES the outbound buffer + config
   * (the `SyndicateLIQ` attestation targets them) and passes both per-user
   * `Option` accounts as `None`; PreLaunch is the mirror image — the user's
   * `outpost_account` (created on first use) and the pretoken purchase history
   * (the local yield source) are required, and nothing is queued. Every other
   * state refuses `synd` on chain (Launching is the frozen snapshot window,
   * Refund has nothing to syndicate), so no form exists for them.
   *
   * @param pdas - The syndicating user's derived liqsol addresses.
   * @param wireState - The outpost's launch state.
   * @returns The four accounts.
   * @throws For a launch state in which `synd` is refused.
   */
  function syndLaunchAccounts(
    pdas: UserPdas,
    wireState: WireState
  ): SyndLaunchAccounts {
    return match(wireState)
      .with(
        WireState.postLaunch,
        (): SyndLaunchAccounts => ({
          outboundMessageBuffer: pdas.outboundMessageBuffer,
          config: pdas.outpostConfig,
          outpostAccount: null,
          pretokenPurchaseHistory: null
        })
      )
      .with(
        WireState.preLaunch,
        (): SyndLaunchAccounts => ({
          outboundMessageBuffer: null,
          config: null,
          outpostAccount: pdas.outpostAccount,
          pretokenPurchaseHistory: pdas.pretokenPurchaseHistory
        })
      )
      .otherwise(() => {
        throw new Error(
          `SolanaLiqSyndicationTool.syndAccounts: liqsol_core refuses synd in ${wireState} — only ${WireState.preLaunch} and ${WireState.postLaunch} have an account form`
        )
      })
  }

  /**
   * `synd`'s 23 accounts, in the form of `wireState` — PostLaunch by default:
   * the outbound buffer + config are REQUIRED and both `Option` accounts
   * (`outpost_account`, `pretoken_purchase_history`) are `None`; PreLaunch
   * flips the four ({@link syndLaunchAccounts}). The key SET is identical in
   * both forms, which is what the IDL check compares.
   *
   * @param pdas - The syndicating user's derived liqsol addresses.
   * @param wireState - The outpost's launch state (PostLaunch when omitted).
   * @returns The account map.
   */
  export function syndAccounts(
    pdas: UserPdas,
    wireState: WireState = WireState.postLaunch
  ): InstructionAccounts {
    const launch = syndLaunchAccounts(pdas, wireState)
    return {
      // PostLaunch REQUIRES the outbound buffer + config (the attestation
      // targets them) and takes `outpost_account` as None — the mirror image
      // of the pre-launch branch.
      outboundMessageBuffer: launch.outboundMessageBuffer,
      config: launch.config,
      user: pdas.user,
      // `synd` reads the per-transfer maximum off `global_config`
      // (`StakeLiqsolContext.global_config`).
      globalConfig: pdas.globalConfig,
      liqsolMint: pdas.liqsolMint,
      globalState: pdas.globalState,
      distributionState: pdas.distributionState,
      userAta: pdas.userAta,
      poolAuthority: pdas.poolAuthority,
      bucketAuthority: pdas.bucketAuthority,
      bucketTokenAccount: pdas.bucketTokenAccount,
      bucketUserRecord: pdas.bucketUserRecord,
      senderUserRecord: pdas.userUserRecord,
      receiverUserRecord: pdas.liqsolPoolUserRecord,
      extraAccountMetaList: pdas.extraAccountMetaList,
      liqsolCoreProgram: pdas.liqsolCoreProgram,
      transferHookProgram: pdas.transferHookProgram,
      liqsolPoolAta: pdas.liqsolPoolAta,
      outpostAccount: launch.outpostAccount,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      // BOTH Option accounts are None PostLaunch: the handler reads neither
      // the per-user `outpost_account` nor the pretoken history, and
      // `close_pretoken_singletons` may have closed the latter — passing a
      // closed account as Some(...) fails Anchor's deserialization before
      // the handler runs, which reads as a program bug.
      pretokenPurchaseHistory: launch.pretokenPurchaseHistory
    }
  }

  /**
   * `inject_bonus_synd_yield`'s 13 accounts.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param donor - The signer whose lamports fund the donation.
   * @returns The account map.
   */
  export function injectBonusSyndYieldAccounts(
    pdas: BasePdas,
    donor: PublicKey
  ): InstructionAccounts {
    return {
      donor,
      globalState: pdas.globalState,
      distributionState: pdas.distributionState,
      liqsolMint: pdas.liqsolMint,
      poolAuthority: pdas.poolAuthority,
      liqsolPoolAta: pdas.liqsolPoolAta,
      reservePool: pdas.reservePool,
      depositAuthority: pdas.depositAuthority,
      liqsolProgram: pdas.liqsolTokenProgram,
      liqsolMintAuthority: pdas.liqsolMintAuthority,
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId
    }
  }

  /**
   * `report_liq_yield`'s 18 accounts.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param cranker - The permissionless (unconstrained) signer.
   * @returns The account map.
   */
  export function reportLiqYieldAccounts(
    pdas: BasePdas,
    cranker: PublicKey
  ): InstructionAccounts {
    return {
      cranker,
      liqsolMint: pdas.liqsolMint,
      globalState: pdas.globalState,
      distributionState: pdas.distributionState,
      poolAuthority: pdas.poolAuthority,
      bucketAuthority: pdas.bucketAuthority,
      bucketTokenAccount: pdas.bucketTokenAccount,
      bucketUserRecord: pdas.bucketUserRecord,
      liqsolPoolAta: pdas.liqsolPoolAta,
      poolUserRecord: pdas.liqsolPoolUserRecord,
      extraAccountMetaList: pdas.extraAccountMetaList,
      liqsolCoreProgram: pdas.liqsolCoreProgram,
      transferHookProgram: pdas.transferHookProgram,
      config: pdas.outpostConfig,
      outboundMessageBuffer: pdas.outboundMessageBuffer,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId
    }
  }

  /**
   * `set_panic`'s admin-gated accounts (`UpdateGlobalConfigRole`): the admin
   * names `newAuthority` the panic account, which may call `set_frozen` and
   * nothing else.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param admin - The liqsol `global_config.admin` signer.
   * @param newAuthority - The account to name the panic account.
   * @returns The account map.
   */
  export function setPanicAccounts(
    pdas: BasePdas,
    admin: PublicKey,
    newAuthority: PublicKey
  ): InstructionAccounts {
    return {
      globalConfig: pdas.globalConfig,
      admin,
      newAuthority
    }
  }

  /**
   * `set_frozen`'s accounts (`SetFrozenContext`): signed by the panic account
   * or the admin.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param authority - The panic account or the admin.
   * @returns The account map.
   */
  export function setFrozenAccounts(
    pdas: BasePdas,
    authority: PublicKey
  ): InstructionAccounts {
    return {
      authority,
      globalConfig: pdas.globalConfig,
      globalState: pdas.globalState
    }
  }

  /**
   * `pay_pending_desyndication`'s six named accounts
   * (`PayPendingDesyndication`). The payment itself needs the
   * {@link payPendingDesyndicationManifest} as remaining accounts.
   *
   * @param pdas - The outpost's derived liqsol addresses.
   * @param caller - The permissionless signer (pays the fee only).
   * @param pendingPayout - The stored payout's PDA ({@link pendingPayoutAddress}).
   * @param rentPayer - The record's `rent_payer`, which the closed account's rent returns to.
   * @returns The account map.
   */
  export function payPendingDesyndicationAccounts(
    pdas: BasePdas,
    caller: PublicKey,
    pendingPayout: PublicKey,
    rentPayer: PublicKey
  ): InstructionAccounts {
    return {
      caller,
      config: pdas.outpostConfig,
      pendingPayout,
      rentPayer,
      globalState: pdas.globalState,
      distributionState: pdas.distributionState
    }
  }

  /**
   * The payment manifest a `DESYNDICATE_LIQ` to `pdas.user` needs, in the
   * order and with the writability the emergency-stop playbook's
   * `paymentManifest` (wire-sysio `docs/emergency-stop-playbook.md`) and the
   * relay's dispatch manifest pass it: the two singletons, the pool side, the
   * holder side, the distribution bucket, the mint, Token-2022, the transfer
   * hook with its extra metas, and `liqsol_core` itself. None signs.
   *
   * A pure value helper — the ONE manifest the crank runner and its test use.
   *
   * @param pdas - The HOLDER's derived liqsol addresses (the payout's `user`).
   * @returns The remaining accounts, in order.
   */
  export function payPendingDesyndicationManifest(
    pdas: UserPdas,
    preferred?: PublicKey
  ): AccountMeta[] {
    const meta = (pubkey: PublicKey, isWritable: boolean): AccountMeta => ({
      pubkey,
      isWritable,
      isSigner: false
    })
    const manifest = [
      meta(pdas.globalState, true),
      meta(pdas.distributionState, true),
      meta(pdas.poolAuthority, false),
      meta(pdas.liqsolPoolAta, true),
      meta(pdas.userAta, true),
      meta(pdas.liqsolPoolUserRecord, true),
      meta(pdas.userUserRecord, true),
      meta(pdas.bucketAuthority, false),
      meta(pdas.bucketTokenAccount, true),
      meta(pdas.liqsolMint, false),
      meta(TOKEN_2022_PROGRAM_ID, false),
      meta(pdas.extraAccountMetaList, false),
      meta(pdas.transferHookProgram, false),
      meta(pdas.liqsolCoreProgram, false),
      meta(payoutDestinationAddress(pdas), false)
    ]
    if (preferred && !preferred.equals(pdas.userAta)) {
      manifest.push(
        meta(preferred, true),
        meta(SolanaOutpostProgramTool.derivePda(
          pdas.liqsolCoreProgram, Buffer.from(PdaSeed.UserRecord), preferred.toBuffer()
        ), true)
      )
    }
    return manifest
  }

  function payoutDestinationAddress(pdas: UserPdas): PublicKey {
    return SolanaOutpostProgramTool.derivePda(
      pdas.liqsolCoreProgram, Buffer.from(PdaSeed.PayoutDestination),
      pdas.user.toBuffer(), pdas.liqsolMint.toBuffer()
    )
  }

  // ── Step: SOL → liqSOL deposit (`liqsol_core::sol_to_liqsol`) ────────────

  /** Input for {@link planDepositForLiqsol} — one `sol_to_liqsol` write. */
  export interface DepositForLiqsolInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.DepositForLiqsolInput"
    /** Durable handle of the depositing user's persisted keypair. */
    readonly userName: string
    /** Lamports deposited; the user is minted the same number of liqSOL base units. */
    readonly lamports: bigint
    /**
     * `u32` seed of the ephemeral stake account this deposit creates
     * (`createWithSeed(user, "ephemeral_<seed>", StakeProgram)`). Carried on the
     * INPUT, not drawn in the runner, so the Report records the exact address
     * the transaction used and the step is reproducible.
     */
    readonly ephemeralStakeSeed: number
  }

  /**
   * A single `sol_to_liqsol` write: the user deposits `lamports` and is minted
   * liqSOL 1:1 (plus a pay-rate-derived fee minted to the distribution bucket).
   * The instruction creates the user's liqSOL ATA and distribution record on
   * first use, so no separate provisioning step is needed.
   *
   * @param actor - The narrative subject (the user).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param userName - Durable handle of the user's persisted keypair.
   * @param lamports - Lamports to deposit.
   * @returns The definition step.
   */
  export function planDepositForLiqsol<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    userName: string,
    lamports: bigint,
    ephemeralStakeSeed: number = nextEphemeralStakeSeed(userName)
  ): ClusterBuildStep<C, DepositForLiqsolInput> {
    return ClusterBuildStep.create<C, DepositForLiqsolInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "SolanaLiqSyndicationTool.DepositForLiqsolInput",
        userName,
        lamports,
        ephemeralStakeSeed
      },
      runDepositForLiqsol
    )
  }

  /** Plan-order counter mixed into {@link nextEphemeralStakeSeed}. */
  let ephemeralStakeSeedOrdinal = 0

  /**
   * The next ephemeral-stake seed for `userName` — a `u32` derived from the
   * user's durable handle and a monotonic plan-order ordinal (FNV-1a), so two
   * deposits planned for the same user in one build get different stake
   * accounts. Drawn in the FACTORY so the value lands on the step input and
   * therefore in the Report.
   *
   * The ordinal is per-PROCESS, so the same plan built in a fresh process draws
   * the same seeds again. That is deliberate and safe: `sol_to_liqsol` merges
   * the ephemeral stake account into the vault within the instruction, so the
   * address is free again by the time any re-run reaches it — and a re-run
   * against a used cluster is refused earlier anyway, by the scenario's
   * pre-launch verify step.
   *
   * @param userName - The depositing user's durable keypair handle.
   * @returns A `u32` seed.
   */
  export function nextEphemeralStakeSeed(userName: string): number {
    ephemeralStakeSeedOrdinal += 1
    const source = `${userName}#${ephemeralStakeSeedOrdinal}`
    let hash = Fnv1aOffsetBasis
    for (let index = 0; index < source.length; index += 1) {
      hash = Math.imul(hash ^ source.charCodeAt(index), Fnv1aPrime)
    }
    return hash >>> 0
  }

  /** FNV-1a 32-bit offset basis (`nextEphemeralStakeSeed`). */
  const Fnv1aOffsetBasis = 0x811c9dc5
  /** FNV-1a 32-bit prime (`nextEphemeralStakeSeed`). */
  const Fnv1aPrime = 0x01000193

  /**
   * The runtime's `EpochRewards` sysvar.
   *
   * Solana distributes an epoch's staking rewards over the first blocks of the
   * NEXT epoch (SIMD-118, "partitioned epoch rewards") and REFUSES every stake
   * instruction while that runs. `liqsol_core` reads this same sysvar and fails
   * `deposit_to_reserve` fast with `EpochRewardsActive` rather than letting the
   * CPI blow up later, so a deposit submitted inside the window is rejected in
   * simulation and never lands.
   *
   * This matters here because the harness runs the validator at
   * `ClusterConfig`'s `solanaSlotsPerEpoch` slots per epoch: the window is only
   * a few slots, but it recurs every ~40 seconds, so a deposit that does not
   * wait it out is a coin flip on a long enough run.
   */
  export const EpochRewardsSysvar = new PublicKey(
    "SysvarEpochRewards1111111111111111111111111"
  )

  /**
   * Byte offset of `EpochRewards.active`, the one field read here. Ahead of it
   * sit `distribution_starting_block_height` (u64), `num_partitions` (u64),
   * `parent_blockhash` (32 bytes), `total_points` (u128), `total_rewards` (u64)
   * and `distributed_rewards` (u64).
   */
  export const EpochRewardsActiveOffset = 8 + 8 + 32 + 16 + 8 + 8

  /**
   * How long to wait for an epoch's reward distribution to finish. The window
   * is a handful of slots, so this is a generous ceiling on a wait that almost
   * always returns on its first poll.
   */
  export const EpochRewardsIdleBudgetMs = 120_000

  /** Poll cadence for {@link EpochRewardsIdleBudgetMs} — well under one slot. */
  export const EpochRewardsPollIntervalMs = 250

  /**
   * The program logs `@solana/web3.js` hangs off a failed submission —
   * `SendTransactionError` carries them, a plain `Error` does not.
   */
  interface ProgramLogCarrier {
    logs?: ReadonlyArray<string>
  }

  /**
   * `liqsol_core`'s error NAME for a stake op refused during the window.
   *
   * The name arm is the broad one: `StakeControllerError::EpochRewardsActive`
   * and `MergeError::EpochRewardsActive` are two different codes under this one
   * name, and both mean "the runtime is distributing rewards, try later".
   */
  export const EpochRewardsActiveErrorName = "EpochRewardsActive"

  /**
   * `StakeControllerError::EpochRewardsActive`'s Anchor error code.
   *
   * It comes from the enum's `#[error_code(offset = 7600)]` plus the variant's
   * index, NOT from the IDL: Anchor 0.31 emits every error at the default 6000
   * offset, so `target/idl/liqsol_core.json` prints 6021 for this variant until
   * wire-solana's `patch-idl-errors.js` rewrites it. 7621 is what the program
   * actually returns on chain.
   */
  export const EpochRewardsActiveErrorCode = 7621

  /**
   * The three shapes the refusal reaches this process as, derived from
   * {@link EpochRewardsActiveErrorCode} so they cannot drift from it:
   *
   * - the AnchorError name, in the program logs;
   * - `custom program error: 0x1dc5`, when preflight refuses the send;
   * - `{"InstructionError":[1,{"Custom":7621}]}`, when the tx PASSES preflight
   *   and fails on chain — the shape `confirmSignature` renders, and the one a
   *   deposit that lands inside the one-slot window actually produces.
   *
   * @returns The needles {@link isEpochRewardsActiveError} searches for.
   */
  export function epochRewardsActiveErrorNeedles(): ReadonlyArray<string> {
    return [
      EpochRewardsActiveErrorName,
      `0x${EpochRewardsActiveErrorCode.toString(16)}`,
      `"Custom":${EpochRewardsActiveErrorCode}`
    ]
  }

  /**
   * Whether `error` is the program refusing a stake operation because the
   * runtime is mid epoch-rewards distribution.
   *
   * A pure predicate over the error's rendered text: `SendTransactionError`
   * carries the program logs on `.logs` and folds them into `.message`, while
   * an on-chain failure arrives as `confirmSignature`'s JSON of the
   * transaction error. Every shape is matched, because the one that matters
   * most — the tx that passed preflight and executed inside the window —
   * carries neither the name nor the hex.
   *
   * @param error - The error a deposit submission rejected with.
   * @returns Whether it is the epoch-rewards refusal.
   */
  export function isEpochRewardsActiveError(error: Error): boolean {
    const { logs = [] } = error as ProgramLogCarrier,
      { message = "" } = error,
      text = [message, ...logs].join("\n")
    return epochRewardsActiveErrorNeedles().some(needle =>
      text.includes(needle)
    )
  }

  /**
   * Whether the runtime is currently distributing an epoch's staking rewards,
   * i.e. whether every stake instruction is currently refused. A READ — it runs
   * freely inside a runner.
   *
   * @param source - The build context, or a target (supplies the RPC connection).
   * @returns Whether {@link EpochRewardsSysvar}'s `active` flag is set.
   */
  export async function isEpochRewardsActive<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>
  ): Promise<boolean> {
    const account = await connectionOf(source).getAccountInfo(
      EpochRewardsSysvar
    )
    // A runtime that predates partitioned rewards omits the sysvar entirely;
    // absent (or truncated) means nothing is being distributed.
    if (account == null || account.data.length <= EpochRewardsActiveOffset)
      return false
    return account.data[EpochRewardsActiveOffset] !== 0
  }

  /**
   * Block until the runtime is not distributing epoch rewards — the
   * precondition every stake-touching `liqsol_core` instruction is gated on.
   *
   * @param source - The build context, or a target (supplies the RPC connection).
   * @param label - What the caller is about to submit, for the timeout message.
   * @throws If rewards are still being distributed after
   *   {@link EpochRewardsIdleBudgetMs}.
   */
  export async function waitForEpochRewardsIdle<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    label: string
  ): Promise<void> {
    await pollUntil(
      `epoch rewards distribution to finish before ${label}`,
      async () => !(await isEpochRewardsActive(source)),
      EpochRewardsIdleBudgetMs,
      EpochRewardsPollIntervalMs
    )
  }

  /** Named runner — ONE `sol_to_liqsol` ix, signed by the user keypair. */
  export async function runDepositForLiqsol<C extends ClusterBuildContext>(
    ctx: C,
    input: DepositForLiqsolInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    Assert.ok(
      input.lamports > 0n,
      "SolanaLiqSyndicationTool.planDepositForLiqsol: lamports must be positive"
    )
    const label = `SolanaLiqSyndicationTool.planDepositForLiqsol ${input.userName}`
    // `sol_to_liqsol` reaches `deposit_to_reserve`, the one stake-touching
    // instruction of the six this tool drives — so it is the one that has to
    // stand off the runtime's epoch-rewards window.
    await waitForEpochRewardsIdle(ctx, label)
    await submitWithEpochRewardsRetry(ctx, label, () =>
      sendDeposit(ctx, input, label)
    )
  }

  /**
   * Run `send`, and on the epoch-rewards refusal ONLY, wait the window out and
   * run it exactly once more.
   *
   * The caller's poll narrows the window to the gap between its last read and
   * the transaction landing; it cannot close it. The window is one slot per
   * epoch, so a second attempt after waiting it out is enough — and safe in
   * both shapes this error arrives in: a preflight refusal sent nothing, and an
   * on-chain failure is atomic. Any other error is the caller's and propagates
   * untouched, as does a second epoch-rewards failure.
   *
   * Takes `send` as a parameter so the retry is exercised without a validator.
   *
   * @param source - The build context, or a target (the wait reads the sysvar through it).
   * @param label - What is being submitted, for the log and the wait's timeout.
   * @param send - Builds and submits the transaction; called at most twice.
   */
  export async function submitWithEpochRewardsRetry<
    C extends ClusterBuildContext
  >(
    source: SolanaOutpostSource<C>,
    label: string,
    send: () => Promise<void>
  ): Promise<void> {
    const outcome = await send().then(
      () => Either.right<Error, null>(null),
      (error: Error) => Either.left<Error, null>(error)
    )
    await outcome.match({
      Right: async () => undefined,
      Left: async error => {
        if (!isEpochRewardsActiveError(error)) throw error
        log.info(
          `${label}: the epoch-rewards window opened between the poll and the ` +
            "landing — waiting it out and re-sending once"
        )
        await waitForEpochRewardsIdle(source, label)
        await send()
      }
    })
  }

  /**
   * Build and submit ONE `sol_to_liqsol`. Separate from the runner so the
   * retry re-BUILDS the transaction (a fresh blockhash) rather than re-sending
   * a stale one; the ephemeral-stake seed rides the step input, so both
   * attempts address the same stake account.
   *
   * @param ctx - The build context.
   * @param input - The deposit step's input.
   * @param label - Confirmation label surfaced on timeout.
   */
  async function sendDeposit<C extends ClusterBuildContext>(
    ctx: C,
    input: DepositForLiqsolInput,
    label: string
  ): Promise<void> {
    const user = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.userName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      transaction = await depositForLiqsolTransaction(
        target,
        user,
        input.lamports,
        input.ephemeralStakeSeed
      )
    await submit(target, transaction, user, label)
  }

  /**
   * Build ONE `sol_to_liqsol` transaction for `user` — the deposit of
   * `lamports` against the per-deposit ephemeral stake account
   * `createWithSeed(user, "ephemeral_<seed>", StakeProgram)`, under the
   * compute ceiling the stake + mint + hook CPIs need. The ONE build the Step
   * runner and a cluster-less caller share; submitting it is {@link submit}.
   *
   * @param source - The build context, or a target.
   * @param user - The depositing signer (signs + pays) — a keypair's or a KMS key's.
   * @param lamports - Lamports to deposit.
   * @param ephemeralStakeSeed - The `u32` seed of the ephemeral stake account.
   * @returns The built, unsigned transaction.
   */
  export async function depositForLiqsolTransaction<
    C extends ClusterBuildContext
  >(
    source: SolanaOutpostSource<C>,
    user: SolanaSigner,
    lamports: bigint,
    ephemeralStakeSeed: number
  ): Promise<anchor.web3.Transaction> {
    const target = SolanaOutpostTarget.resolve(source),
      pdas = deriveUserPdas(target.solanaPath, user.publicKey, target.programId),
      program = loadLiqsolProgram(target, user),
      ephemeralStake = await PublicKey.createWithSeed(
        user.publicKey,
        `${EphemeralStakeSeedPrefix}${ephemeralStakeSeed}`,
        StakeProgram.programId
      )
    return program.methods
      .solToLiqsol(new anchor.BN(lamports.toString()), ephemeralStakeSeed)
      .accountsStrict(depositForLiqsolAccounts(pdas, ephemeralStake))
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({
          units: DepositComputeUnitLimit
        })
      ])
      .transaction()
  }

  // ── Step: launch-state flip (`liqsol_core::set_wire_state`) ──────────────

  /** Input for {@link planSetWireState} — one `set_wire_state` admin write. */
  export interface SetWireStateInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.SetWireStateInput"
    /** The launch state to move `GlobalState` to. */
    readonly wireState: WireState
  }

  /**
   * A single `set_wire_state` write, signed by the deployer (the liqsol
   * `global_config.admin`). The program only accepts the legal transitions, so
   * reaching `postLaunch` takes two steps — `launching`, then `postLaunch`.
   *
   * @param actor - The narrative subject (the Solana outpost admin).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param wireState - The launch state to move to.
   * @returns The definition step.
   */
  export function planSetWireState<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    wireState: WireState
  ): ClusterBuildStep<C, SetWireStateInput> {
    return ClusterBuildStep.create<C, SetWireStateInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.SetWireStateInput", wireState },
      runSetWireState
    )
  }

  /** Named runner — ONE `set_wire_state` ix, signed by the deployer/admin. */
  export async function runSetWireState<C extends ClusterBuildContext>(
    ctx: C,
    input: SetWireStateInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    // Read the pre-state and refuse an impossible move HERE. `PostLaunch` is
    // terminal, so a second run of a scenario against the same cluster would
    // otherwise submit a transition the program reverts with
    // `InvalidWireState` — a revert that reads as a program fault when it is
    // really "this cluster is already past that point".
    const current = await readWireState(ctx)
    Assert.ok(
      current !== input.wireState,
      `SolanaLiqSyndicationTool.planSetWireState: the outpost is ALREADY in ${input.wireState} — ` +
        "this transition is a no-op on a fresh cluster and a re-run on a used one"
    )
    Assert.ok(
      canTransitionWireState(current, input.wireState),
      `SolanaLiqSyndicationTool.planSetWireState: liqsol_core does not allow ${current} -> ` +
        `${input.wireState} (permitted from ${current}: ` +
        `${WireStateTransitions[current].join(", ") || "nothing — it is terminal"})`
    )
    const admin = solanaSignerFromKeypair(
        SolanaFundingTool.loadDeployerKeypair(ctx.config.dataPath)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, admin),
      transaction = await program.methods
        .setWireState(wireStateVariant(input.wireState))
        .accountsStrict(setWireStateAccounts(pdas, admin.publicKey))
        .transaction()
    await submit(
      target,
      transaction,
      admin,
      `SolanaLiqSyndicationTool.planSetWireState ${input.wireState}`
    )
  }

  // ── Step: map the liq token code (`liqsol_core::set_token_address`) ──────

  /** Input for {@link planSetLiqTokenAddress} — one `set_token_address` admin write. */
  export interface SetLiqTokenAddressInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.SetLiqTokenAddressInput"
    /** SlugName-packed depot `token_code` the outpost's liqSOL mint registers under. */
    readonly tokenCode: bigint
  }

  /**
   * A single `set_token_address(tokenCode, liqsolMint)` write binding the REAL
   * liqSOL Token-2022 mint to the depot token code on the outpost's
   * `OutpostConfig`.
   *
   * Both `synd` and `report_liq_yield` denominate their attestation in a depot
   * TOKEN CODE resolved through `OutpostConfig::token_code_for_mint`, and refuse
   * with `LiqTokenNotMapped` when the liqSOL mint is absent from that map — so
   * this is a hard precondition of the syndication surface, not a convenience.
   *
   * @param actor - The narrative subject (the Solana outpost admin).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param tokenCode - SlugName-packed depot token code for the liq token.
   * @returns The definition step.
   */
  export function planSetLiqTokenAddress<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    tokenCode: bigint
  ): ClusterBuildStep<C, SetLiqTokenAddressInput> {
    return ClusterBuildStep.create<C, SetLiqTokenAddressInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.SetLiqTokenAddressInput", tokenCode },
      runSetLiqTokenAddress
    )
  }

  /** Named runner — ONE `set_token_address` ix, signed by the deployer/admin. */
  export async function runSetLiqTokenAddress<C extends ClusterBuildContext>(
    ctx: C,
    input: SetLiqTokenAddressInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const admin = solanaSignerFromKeypair(
        SolanaFundingTool.loadDeployerKeypair(ctx.config.dataPath)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, admin),
      transaction = await program.methods
        .setTokenAddress(
          new anchor.BN(input.tokenCode.toString()),
          pdas.liqsolMint
        )
        .accountsStrict(setLiqTokenAddressAccounts(pdas, admin.publicKey))
        .transaction()
    await submit(
      target,
      transaction,
      admin,
      `SolanaLiqSyndicationTool.planSetLiqTokenAddress ${input.tokenCode}`
    )
  }

  // ── Step: syndicate liqSOL (`liqsol_core::synd`) ─────────────────────────

  /** Input for {@link planSynd} — one user-signed `synd` write. */
  export interface SyndInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.SyndInput"
    /** Durable handle of the syndicating user's persisted keypair. */
    readonly userName: string
    /** liqSOL base units to syndicate into the outpost-owned pool. */
    readonly amount: bigint
  }

  /**
   * A single user-signed `synd` write. PostLaunch the syndicated liqSOL becomes
   * outpost property and the program queues a `SYNDICATE_LIQ` attestation on the
   * outbound message buffer — the depot becomes the ledger of record, so the
   * outpost keeps no per-user state and `outpost_account` is passed as `None`.
   *
   * @param actor - The narrative subject (the user).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param userName - Durable handle of the user's persisted keypair.
   * @param amount - liqSOL base units to syndicate.
   * @returns The definition step.
   */
  export function planSynd<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    userName: string,
    amount: bigint
  ): ClusterBuildStep<C, SyndInput> {
    return ClusterBuildStep.create<C, SyndInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.SyndInput", userName, amount },
      runSynd
    )
  }

  /** Named runner — ONE PostLaunch `synd` ix, signed by the user keypair. */
  export async function runSynd<C extends ClusterBuildContext>(
    ctx: C,
    input: SyndInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    Assert.ok(
      input.amount > 0n,
      "SolanaLiqSyndicationTool.planSynd: amount must be positive"
    )
    const user = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.userName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      transaction = await syndTransaction(target, user, input.amount)
    await submit(
      target,
      transaction,
      user,
      `SolanaLiqSyndicationTool.planSynd ${input.userName}`
    )
  }

  /**
   * Build ONE `synd` transaction for `user` — `amount` liqSOL into the
   * outpost-owned pool, in the account form of `wireState`
   * ({@link syndAccounts}), under the Token-2022 + transfer-hook compute
   * ceiling. The ONE build the Step runner (PostLaunch) and a cluster-less
   * caller (whichever launch state the outpost is in) share; submitting it is
   * {@link submit}.
   *
   * @param source - The build context, or a target.
   * @param user - The syndicating signer (signs + pays) — a keypair's or a KMS key's.
   * @param amount - liqSOL base units to syndicate.
   * @param wireState - The outpost's launch state, selecting the account form.
   * @returns The built, unsigned transaction.
   */
  export async function syndTransaction<C extends ClusterBuildContext>(
    source: SolanaOutpostSource<C>,
    user: SolanaSigner,
    amount: bigint,
    wireState: WireState = WireState.postLaunch
  ): Promise<anchor.web3.Transaction> {
    const target = SolanaOutpostTarget.resolve(source),
      pdas = deriveUserPdas(target.solanaPath, user.publicKey, target.programId),
      program = loadLiqsolProgram(target, user)
    return program.methods
      .synd(new anchor.BN(amount.toString()))
      .accountsStrict(syndAccounts(pdas, wireState))
      .preInstructions([
        ComputeBudgetProgram.setComputeUnitLimit({
          units: SyndicationComputeUnitLimit
        })
      ])
      .transaction()
  }

  // ── Step: donate pool yield (`liqsol_core::inject_bonus_synd_yield`) ─────

  /** Input for {@link planInjectBonusSyndYield} — one permissionless donation write. */
  export interface InjectBonusSyndYieldInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.InjectBonusSyndYieldInput"
    /** Durable handle of the donor's persisted keypair (the donor pays the lamports). */
    readonly donorName: string
    /** Lamports donated — must be a positive multiple of {@link BonusYieldLamportGranularity}. */
    readonly lamports: bigint
  }

  /**
   * Granularity the program enforces on a bonus-yield donation (0.1 SOL). The
   * amount must be a positive multiple of it; anything else is refused on-chain.
   */
  export const BonusYieldLamportGranularity = 100_000_000n

  /**
   * A single permissionless `inject_bonus_synd_yield` write: the donor's
   * `lamports` move into the stake-controller reserve pool, the same number of
   * liqSOL base units is minted into the syndicated pool's ATA, and
   * `GlobalState::apply_yield` advances the yield index — exactly as a claimed
   * distribution reward would. The next `report_liq_yield` reports the delta.
   *
   * @param actor - The narrative subject (the donor).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param donorName - Durable handle of the donor's persisted keypair.
   * @param lamports - Lamports to donate (a multiple of {@link BonusYieldLamportGranularity}).
   * @returns The definition step.
   */
  export function planInjectBonusSyndYield<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    donorName: string,
    lamports: bigint
  ): ClusterBuildStep<C, InjectBonusSyndYieldInput> {
    return ClusterBuildStep.create<C, InjectBonusSyndYieldInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "SolanaLiqSyndicationTool.InjectBonusSyndYieldInput",
        donorName,
        lamports
      },
      runInjectBonusSyndYield
    )
  }

  /** Named runner — ONE `inject_bonus_synd_yield` ix, signed by the donor keypair. */
  export async function runInjectBonusSyndYield<C extends ClusterBuildContext>(
    ctx: C,
    input: InjectBonusSyndYieldInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    Assert.ok(
      input.lamports > 0n &&
        input.lamports % BonusYieldLamportGranularity === 0n,
      "SolanaLiqSyndicationTool.planInjectBonusSyndYield: lamports must be a positive " +
        `multiple of ${BonusYieldLamportGranularity}`
    )
    const donor = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.donorName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, donor),
      transaction = await program.methods
        .injectBonusSyndYield(new anchor.BN(input.lamports.toString()))
        .accountsStrict(injectBonusSyndYieldAccounts(pdas, donor.publicKey))
        .preInstructions([
          ComputeBudgetProgram.setComputeUnitLimit({
            units: SyndicationComputeUnitLimit
          })
        ])
        .transaction()
    await submit(
      target,
      transaction,
      donor,
      `SolanaLiqSyndicationTool.planInjectBonusSyndYield ${input.donorName}`
    )
  }

  // ── Step: report pool yield (`liqsol_core::report_liq_yield`) ────────────

  /** Input for {@link planReportLiqYield} — one permissionless crank write. */
  export interface ReportLiqYieldInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.ReportLiqYieldInput"
    /** Durable handle of the cranker's persisted keypair (unconstrained signer). */
    readonly crankerName: string
  }

  /**
   * A single permissionless `report_liq_yield` crank. It claims the pool's
   * pending distribution rewards, then queues ONE `LIQ_YIELD` attestation for
   * the delta above the reported watermark and advances that watermark. With
   * nothing newly claimed it is an on-chain no-op that queues nothing and burns
   * no sequence number.
   *
   * @param actor - The narrative subject (the cranker).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param crankerName - Durable handle of the cranker's persisted keypair.
   * @returns The definition step.
   */
  export function planReportLiqYield<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    crankerName: string
  ): ClusterBuildStep<C, ReportLiqYieldInput> {
    return ClusterBuildStep.create<C, ReportLiqYieldInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.ReportLiqYieldInput", crankerName },
      runReportLiqYield
    )
  }

  /** Named runner — ONE `report_liq_yield` ix, signed by the cranker keypair. */
  export async function runReportLiqYield<C extends ClusterBuildContext>(
    ctx: C,
    input: ReportLiqYieldInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const cranker = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.crankerName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, cranker),
      transaction = await program.methods
        .reportLiqYield()
        .accountsStrict(reportLiqYieldAccounts(pdas, cranker.publicKey))
        .preInstructions([
          ComputeBudgetProgram.setComputeUnitLimit({
            units: SyndicationComputeUnitLimit
          })
        ])
        .transaction()
    await submit(
      target,
      transaction,
      cranker,
      `SolanaLiqSyndicationTool.planReportLiqYield ${input.crankerName}`
    )
  }

  // ── Step: name the panic account (`liqsol_core::set_panic`) ──────────────

  /** Input for {@link planSetPanic} — one admin-signed `set_panic` write. */
  export interface SetPanicInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.SetPanicInput"
    /** Durable handle of the persisted keypair to name the panic account. */
    readonly panicKeypairName: string
  }

  /**
   * A single `set_panic` write, signed by the deployer (the liqsol
   * `global_config.admin`), naming the persisted keypair `panicKeypairName`
   * the outpost's panic account — the one account besides the admin that may
   * call `set_frozen`, and the only thing it may call.
   *
   * @param actor - The narrative subject (the Solana outpost admin).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param panicKeypairName - Durable handle of the panic account's keypair.
   * @returns The definition step.
   */
  export function planSetPanic<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    panicKeypairName: string
  ): ClusterBuildStep<C, SetPanicInput> {
    return ClusterBuildStep.create<C, SetPanicInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.SetPanicInput", panicKeypairName },
      runSetPanic
    )
  }

  /** Named runner — ONE `set_panic` ix, signed by the deployer/admin. */
  export async function runSetPanic<C extends ClusterBuildContext>(
    ctx: C,
    input: SetPanicInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const admin = solanaSignerFromKeypair(
        SolanaFundingTool.loadDeployerKeypair(ctx.config.dataPath)
      ),
      panic = SolanaFundingTool.loadKeypair(
        ctx.config.dataPath,
        input.panicKeypairName
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, admin),
      transaction = await program.methods
        .setPanic()
        .accountsStrict(
          setPanicAccounts(pdas, admin.publicKey, panic.publicKey)
        )
        .transaction()
    await submit(
      target,
      transaction,
      admin,
      `SolanaLiqSyndicationTool.planSetPanic ${input.panicKeypairName}`
    )
  }

  // ── Step: set / clear the emergency stop (`liqsol_core::set_frozen`) ─────

  /** Input for {@link planSetFrozen} — one `set_frozen` write. */
  export interface SetFrozenInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.SetFrozenInput"
    /**
     * Durable handle of the signer's persisted keypair — the panic account's,
     * or {@link SolanaFundingTool.DeployerKeypairName} for the admin.
     */
    readonly signerName: string
    /** `true` sets the emergency stop, `false` clears it. */
    readonly frozen: boolean
  }

  /**
   * A single `set_frozen(frozen)` write. While `GlobalState.frozen` is set,
   * `synd` refuses with `OutpostFrozen` and every inbound `DESYNDICATE_LIQ` is
   * stored as a `PendingPayout`; clearing it is what makes those payable.
   *
   * @param actor - The narrative subject (the panic account or the admin).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param signerName - Durable handle of the signing keypair (panic or deployer).
   * @param frozen - Whether to set or clear the stop.
   * @returns The definition step.
   */
  export function planSetFrozen<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    signerName: string,
    frozen: boolean
  ): ClusterBuildStep<C, SetFrozenInput> {
    return ClusterBuildStep.create<C, SetFrozenInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.SetFrozenInput", signerName, frozen },
      runSetFrozen
    )
  }

  /** Named runner — ONE `set_frozen` ix, signed by the named keypair. */
  export async function runSetFrozen<C extends ClusterBuildContext>(
    ctx: C,
    input: SetFrozenInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const signer = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.signerName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      program = loadLiqsolProgram(target, signer),
      transaction = await program.methods
        .setFrozen(input.frozen)
        .accountsStrict(setFrozenAccounts(pdas, signer.publicKey))
        .transaction()
    await submit(
      target,
      transaction,
      signer,
      `SolanaLiqSyndicationTool.planSetFrozen ${input.signerName} ${input.frozen}`
    )
  }

  // ── Step: pay a stored payout (`liqsol_core::pay_pending_desyndication`) ─

  /** Input for {@link planPayPendingDesyndication} — one permissionless crank write. */
  export interface PayPendingDesyndicationInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.PayPendingDesyndicationInput"
    /** Durable handle of the caller's persisted keypair (pays the fee only). */
    readonly callerName: string
    /** The depot's `DesyndicateLIQ.request_id` the payout was stored under. */
    readonly requestId: bigint
  }

  /**
   * A single permissionless `pay_pending_desyndication(requestId)` crank. It
   * pays the stored payout to its holder and CLOSES the record (rent back to
   * its `rent_payer`), so each stored payout is paid exactly once; while the
   * cause of the deferral stands (the outpost still frozen, …) the program
   * refuses and the record is kept.
   *
   * The runner reads the record first — the holder and `rent_payer` it names
   * pick the payment manifest and the rent destination — and addresses it by
   * the SAME seed the relay uses ({@link LiqsolPdaSeed.PendingDesyndication}).
   *
   * @param actor - The narrative subject (the cranker).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param callerName - Durable handle of the caller's persisted keypair.
   * @param requestId - The stored payout's depot request id.
   * @returns The definition step.
   */
  export function planPayPendingDesyndication<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    callerName: string,
    requestId: bigint
  ): ClusterBuildStep<C, PayPendingDesyndicationInput> {
    return ClusterBuildStep.create<C, PayPendingDesyndicationInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "SolanaLiqSyndicationTool.PayPendingDesyndicationInput",
        callerName,
        requestId
      },
      runPayPendingDesyndication
    )
  }

  /** Named runner — read the record, then ONE `pay_pending_desyndication` ix. */
  export async function runPayPendingDesyndication<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: PayPendingDesyndicationInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const record = await readPendingPayout(ctx, input.requestId)
    Assert.ok(
      record != null,
      `SolanaLiqSyndicationTool.planPayPendingDesyndication: no PendingPayout is stored for ` +
        `request ${input.requestId} — it was never deferred, or it has already been paid`
    )
    const caller = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.callerName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveBasePdas(target.solanaPath, target.programId),
      holder = deriveUserPdas(target.solanaPath, record.user, target.programId),
      program = loadLiqsolProgram(target, caller),
      destination = await target.connection.getAccountInfo(payoutDestinationAddress(holder)),
      preferred =
        destination?.owner.equals(holder.liqsolCoreProgram) &&
        destination.data.length > 0
          ? (program.coder.accounts.decode("payoutDestination", destination.data).tokenAccount as PublicKey)
          : undefined,
      transaction = await program.methods
        .payPendingDesyndication(new anchor.BN(input.requestId.toString()))
        .accountsStrict(
          payPendingDesyndicationAccounts(
            pdas,
            caller.publicKey,
            record.address,
            record.rentPayer
          )
        )
        .remainingAccounts(payPendingDesyndicationManifest(holder, preferred))
        .preInstructions([
          ComputeBudgetProgram.requestHeapFrame({
            bytes: DispatchHeapFrameBytes
          }),
          ComputeBudgetProgram.setComputeUnitLimit({
            units: SettlementComputeUnitLimit
          })
        ])
        .transaction()
    await submit(
      target,
      transaction,
      caller,
      `SolanaLiqSyndicationTool.planPayPendingDesyndication ${input.requestId}`
    )
  }

  // ── Step: donate liqSOL to the pool (a Token-2022 transfer) ──────────────

  /** Input for {@link planDonateToPool} — one liqSOL transfer into the pool ATA. */
  export interface DonateToPoolInput extends StepInput {
    readonly kind: "SolanaLiqSyndicationTool.DonateToPoolInput"
    /** Durable handle of the donor's persisted keypair (the source ATA's owner). */
    readonly donorName: string
    /** liqSOL base units to transfer. */
    readonly amount: bigint
  }

  /**
   * Commitment the transfer-hook helper reads the mint's
   * `ExtraAccountMetaList` at while building the donation.
   */
  export const TransferHookResolutionCommitment: Commitment = "confirmed"

  /**
   * A single Token-2022 `transfer_checked` of `amount` liqSOL from the donor's
   * ATA into the pool ATA, with the transfer hook's extra accounts resolved —
   * the shape of wire-solana's `tests/opp/syndication-freeze.test.ts`
   * donation. The hook lets it through without a share move, so it is custody
   * the depot never credited: the pool then holds MORE than the depot's
   * outstanding shadow.
   *
   * @param actor - The narrative subject (the donor).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning (e.g. `timeoutMs`).
   * @param donorName - Durable handle of the donor's persisted keypair.
   * @param amount - liqSOL base units to transfer.
   * @returns The definition step.
   */
  export function planDonateToPool<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    donorName: string,
    amount: bigint
  ): ClusterBuildStep<C, DonateToPoolInput> {
    return ClusterBuildStep.create<C, DonateToPoolInput>(
      actor,
      name,
      description,
      options,
      { kind: "SolanaLiqSyndicationTool.DonateToPoolInput", donorName, amount },
      runDonateToPool
    )
  }

  /** Named runner — ONE hooked `transfer_checked`, signed by the donor keypair. */
  export async function runDonateToPool<C extends ClusterBuildContext>(
    ctx: C,
    input: DonateToPoolInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    Assert.ok(
      input.amount > 0n,
      "SolanaLiqSyndicationTool.planDonateToPool: amount must be positive"
    )
    const donor = solanaSignerFromKeypair(
        SolanaFundingTool.loadKeypair(ctx.config.dataPath, input.donorName)
      ),
      target = SolanaOutpostTarget.fromContext(ctx),
      pdas = deriveUserPdas(target.solanaPath, donor.publicKey, target.programId),
      transfer = await createTransferCheckedWithTransferHookInstruction(
        target.connection,
        pdas.userAta,
        pdas.liqsolMint,
        pdas.liqsolPoolAta,
        donor.publicKey,
        input.amount,
        LiqsolDecimals,
        [],
        TransferHookResolutionCommitment,
        TOKEN_2022_PROGRAM_ID
      )
    await submit(
      target,
      new anchor.web3.Transaction().add(transfer),
      donor,
      `SolanaLiqSyndicationTool.planDonateToPool ${input.donorName}`
    )
  }
}
