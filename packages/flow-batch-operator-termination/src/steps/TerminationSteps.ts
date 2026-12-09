import Assert from "node:assert"

import type { PublicKey } from "@solana/web3.js"
import {
  AttestationType,
  BatchOperatorGroups,
  Envelope,
  OperatorType
} from "@wireio/opp-typescript-models"
import { SysioContracts } from "@wireio/sdk-core"

import {
  describeOutpostChains,
  mapOutpostChains,
  OutpostChainCodename,
  OutpostChainCodenames,
  type ClusterConfig,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"
import {
  BatchOperatorSchedule,
  ClusterBuildStep,
  FixedScheduleGroups,
  OperatorDaemonArtifactsKey,
  ProtocolTiming,
  SolanaOutpostBootstrapper,
  SolanaOutpostProgramTool,
  Steps,
  WireCollateralTool,
  getLogger,
  isPackedCode,
  loadOutpostContract,
  matchesProtoEnum,
  packedSlugValue,
  type ClusterBuildContext,
  type ClusterBuildStepOptions,
  type OperatorAccount,
  type Report,
  type StepInput
} from "@wireio/cluster-tool"

import { TerminationScenarioConstants as Constants } from "../TerminationScenarioConstants.js"

const {
  SysioOpregActiontype,
  SysioOpregChainServiceStatus,
  SysioOpregOperatorstatus
} = SysioContracts

const log = getLogger(__filename)

/** The Ethereum outpost contract whose inbound cursor {@link TerminationSteps.readInboundCursors} reads. */
const EthereumInboundContract = "OPPInbound"

/** The deployment-record path of {@link EthereumInboundContract} under the outpost addresses. */
const EthereumInboundAddressPath = ["outpost"]

/** Anchor account-client surface for the runtime-loaded outpost IDL. */
interface SolanaAccountClient {
  fetch(address: PublicKey): Promise<unknown>
}

/**
 * The `OPPInbound` views the flow reads: the inbound cursor, which advances only after an envelope
 * is accepted, and whether an operator sits in the group the outpost admits for that next epoch.
 */
interface EthereumInboundView {
  nextEpochIndex(): Promise<bigint>
  isActiveOperator(operator: string): Promise<boolean>
}

/** The Solana outpost configuration's accepted inbound epoch cursor. */
interface SolanaOutpostConfigAccount {
  nextEpochIndex: number
}

/**
 * The batch-operator-termination scenario's reads, checks and its one flow-local write: the
 * doomed operator's registry rows, the checks every verify Step of the scenario asserts (exported
 * so the unit tests drive them against fixture rows), the post-eviction targets of each
 * outpost chain, and governance's `terminate` of the operator by its durable label.
 */
export namespace TerminationSteps {
  // ── Reads ─────────────────────────────────────────────────────────────────

  /**
   * The doomed operator's WIRE account, resolved from the key store by its label.
   *
   * @param ctx - The build context.
   * @returns The operator's account.
   * @throws When the operator is not in the key store.
   */
  export function doomedOperatorAccount(ctx: ClusterBuildContext): string {
    return ctx.keyStore.assertOperator(Constants.DoomedOperatorLabel).account
  }

  /**
   * Poll until the missed chain's schedule seats the doomed operator exactly when `seated`, in its group or the
   * group it announced: a draw announces the seat, and the seat goes once a group drawn without it takes duty.
   * Each needs the chain to advance, so the poll keeps the missed chain due with keep-due traffic
   * (`EpochAdvanceSteps.pollUntilKeepingDue`).
   * A failed `epochstate` read mid-advance is logged and polled again.
   *
   * @param ctx - The build context.
   * @param seated - Whether to wait for a seat (`true`) or for none (`false`).
   * @param timeoutMs - The poll deadline (ms).
   * @param signal - Abort signal.
   * @param intervalMs - The delay between reads (ms).
   * @throws When the operator is not in the key store, or the deadline passes first.
   */
  export async function awaitMissedChainSeat(
    ctx: ClusterBuildContext,
    seated: boolean,
    timeoutMs: number,
    signal: AbortSignal,
    intervalMs: number = Constants.PollIntervalMs
  ): Promise<void> {
    const account = doomedOperatorAccount(ctx)
    await Steps.epochAdvance.pollUntilKeepingDue(
      ctx,
      [Constants.MissedChain],
      `${Constants.DoomedOperatorLabel} is seated (${seated}) in the ${Constants.MissedChain} epochstate.batch_op_groups`,
      async () => {
        try {
          return (
            Steps.contracts.sysio.epoch.isSeated(
              await Steps.contracts.sysio.epoch.readEpochState(ctx, Constants.MissedChain),
              account
            ) === seated
          )
        } catch (error) {
          // Transient RPC failure mid-advance — log it and keep polling.
          log.warn(`epochstate read failed: ${error instanceof Error ? error.message : String(error)}`)
          return false
        }
      },
      timeoutMs,
      intervalMs,
      signal
    )
  }

  /**
   * READ the doomed operator's `sysio.opreg::servchains` row on `chain`.
   *
   * @param ctx - The build context.
   * @param chain - The outpost chain.
   * @returns The membership row (absent when the operator never joined the chain).
   * @throws When the operator is not in the key store, or the read is truncated.
   */
  export async function readDoomedMembership(
    ctx: ClusterBuildContext,
    chain: OutpostChainCodename
  ): Promise<SysioContracts.SysioOpregServedChainType> {
    return Steps.contracts.sysio.opreg.readMembership(ctx, doomedOperatorAccount(ctx), chain)
  }

  /**
   * READ the doomed operator's `sysio.opreg::operators` row.
   *
   * @param ctx - The build context.
   * @returns The operator row.
   * @throws When the operator is not in the key store, or has no row.
   */
  export async function readDoomedOperator(
    ctx: ClusterBuildContext
  ): Promise<SysioContracts.SysioOpregOperatorEntryType> {
    const operator = await WireCollateralTool.readOperatorRow(ctx, Constants.DoomedOperatorLabel)
    Assert.ok(operator != null, `${Constants.DoomedOperatorLabel} missing from sysio.opreg::operators`)
    return operator
  }

  /**
   * The packed chain codes of an operator's success-true `WITHDRAW_REMIT` audit entries — pure.
   * Termination credits each remitted balance to the operator's claim row and appends a
   * PERMANENT entry to its `recent_actions` ring buffer, so the ring buffer is the audit trail.
   *
   * @param operator - The operator row (absent when the operator has none).
   * @returns The chain codes, as packed numbers.
   */
  export function withdrawRemitChainCodes(
    operator: SysioContracts.SysioOpregOperatorEntryType
  ): Set<number> {
    const remits = (operator?.recent_actions ?? []).filter(
      entry =>
        matchesProtoEnum(
          entry.action?.action_type,
          SysioOpregActiontype,
          SysioOpregActiontype.ACTION_TYPE_WITHDRAW_REMIT
        ) &&
        // ABI-deserialised `success` arrives as numeric 1/0 (bool-as-uint8), not a JS boolean.
        Boolean(entry.success)
    )
    return new Set(remits.map(entry => packedSlugValue(entry.action.chain_code)))
  }

  /**
   * READ each outpost's accepted inbound epoch cursor: the Ethereum `OPPInbound.nextEpochIndex`
   * and the Solana `outpostConfig.nextEpochIndex`. Each advances only once its outpost accepted
   * an envelope of its own chain.
   *
   * @param ctx - The build context.
   * @returns Each outpost chain's next inbound epoch index.
   */
  export async function readInboundCursors(
    ctx: ClusterBuildContext
  ): Promise<PerOutpostChain<number>> {
    const ethereum = loadEthereumInbound(ctx),
      program = SolanaOutpostProgramTool.loadReadOnlyProgram(ctx.solana.connection, ctx.config.solanaPath),
      configAddress = SolanaOutpostProgramTool.derivePda(
        program.programId,
        Buffer.from(SolanaOutpostBootstrapper.PdaSeed.OutpostConfig)
      ),
      accounts: Record<string, SolanaAccountClient> = program.account,
      [ethereumNext, solanaConfig] = await Promise.all([
        ethereum.nextEpochIndex(),
        accounts.outpostConfig.fetch(configAddress)
      ])
    return {
      [OutpostChainCodename.ETHEREUM]: Number(ethereumNext),
      [OutpostChainCodename.SOLANA]: Number((solanaConfig as SolanaOutpostConfigAccount).nextEpochIndex)
    }
  }

  /**
   * READ whether each of `accounts` sits in the group the Ethereum outpost admits for the epoch it
   * expects next (`OPPInbound.isActiveOperator` of the account's Ethereum address): the group the
   * outpost installed from the depot's `BATCH_OPERATOR_GROUPS`, read off the outpost itself.
   *
   * @param ctx - The build context.
   * @param accounts - The operators' on-chain accounts.
   * @returns Each account's seat on the Ethereum outpost.
   * @throws When an account is not a provisioned operator or has no Ethereum key.
   */
  export async function readEthereumOutpostSeats(
    ctx: ClusterBuildContext,
    accounts: readonly string[]
  ): Promise<Map<string, boolean>> {
    const inbound = loadEthereumInbound(ctx),
      seats = await Promise.all(
        accounts.map(async account => {
          const operator = ctx.keyStore.operators.find(entry => entry.account === account)
          Assert.ok(operator?.ethereum != null, `no provisioned Ethereum key for operator ${account}`)
          return [account, await inbound.isActiveOperator(operator.ethereum.address)] as const
        })
      )
    return new Map(seats)
  }

  /**
   * The Ethereum outpost's `OPPInbound`, read-only over the run's provider.
   *
   * @param ctx - The build context.
   * @returns The contract's views.
   */
  function loadEthereumInbound(ctx: ClusterBuildContext): EthereumInboundView {
    return loadOutpostContract<EthereumInboundView>(
      ctx.config.ethereumPath,
      ctx.outputs.assert(OperatorDaemonArtifactsKey).ethereumAddresses,
      EthereumInboundContract,
      EthereumInboundAddressPath,
      ctx.ethereum.provider
    )
  }

  // ── Checks (pure over the rows the verify Steps read) ─────────────────────

  /**
   * Assert the freshly registered operator row: present, not bootstrapped (a bootstrapped
   * operator bypasses the miss rails) and `OPERATOR_STATUS_UNKNOWN` (no collateral yet).
   *
   * @param operator - The operator row (absent when it never registered).
   * @throws When the row is absent, bootstrapped or not UNKNOWN.
   */
  export function assertRegisteredUnbootstrapped(
    operator: SysioContracts.SysioOpregOperatorEntryType
  ): void {
    Assert.ok(operator != null, `${Constants.DoomedOperatorLabel} missing from sysio.opreg::operators`)
    Assert.ok(
      !operator.is_bootstrapped,
      `${Constants.DoomedOperatorLabel} registered bootstrapped — it would bypass termination`
    )
    Assert.ok(
      matchesProtoEnum(operator.status, SysioOpregOperatorstatus, SysioOpregOperatorstatus.OPERATOR_STATUS_UNKNOWN),
      `${Constants.DoomedOperatorLabel} status not UNKNOWN (got ${operator.status})`
    )
  }

  /**
   * Assert the operator SERVES the missed chain and holds no membership of the unserved one.
   *
   * @param missed - Its membership of {@link TerminationScenarioConstants.MissedChain}.
   * @param unserved - Its membership of {@link TerminationScenarioConstants.UnservedChain}.
   * @throws When it does not serve the missed chain, or has an unserved-chain membership.
   */
  export function assertServesMissedChainOnly(
    missed: SysioContracts.SysioOpregServedChainType,
    unserved: SysioContracts.SysioOpregServedChainType
  ): void {
    Assert.ok(
      missed != null &&
        matchesProtoEnum(missed.status, SysioOpregChainServiceStatus, SysioOpregChainServiceStatus.SERVING),
      `${Constants.DoomedOperatorLabel} does not SERVE ${Constants.MissedChain} (got ${missed?.status})`
    )
    assertNoUnservedMembership(unserved)
  }

  /**
   * Whether a membership is `EVICTED` — pure.
   *
   * @param membership - The membership row (absent when the operator never joined).
   * @returns True when the row exists and is EVICTED.
   */
  export function isEvicted(membership: SysioContracts.SysioOpregServedChainType): boolean {
    return (
      membership != null &&
      matchesProtoEnum(membership.status, SysioOpregChainServiceStatus, SysioOpregChainServiceStatus.EVICTED)
    )
  }

  /**
   * Assert the eviction as recorded: the missed chain's membership is EVICTED, carries its rail's
   * `status_reason`, is stamped no earlier than the join, and no unserved-chain membership appeared.
   *
   * @param missed - The membership of the missed chain.
   * @param unserved - The membership of the unserved chain.
   * @throws When any of those does not hold.
   */
  export function assertEvictionRecorded(
    missed: SysioContracts.SysioOpregServedChainType,
    unserved: SysioContracts.SysioOpregServedChainType
  ): void {
    Assert.ok(
      isEvicted(missed),
      `${Constants.DoomedOperatorLabel}'s ${Constants.MissedChain} membership is not EVICTED (got ${missed?.status})`
    )
    Assert.ok(
      missed.status_reason.length > 0,
      `the eviction's status_reason is not populated (got ${JSON.stringify(missed.status_reason)})`
    )
    Assert.ok(
      Number(missed.updated_at_ms) >= Number(missed.joined_at_ms),
      `the eviction is stamped before the join (updated_at_ms ${missed.updated_at_ms}, joined_at_ms ${missed.joined_at_ms})`
    )
    assertNoUnservedMembership(unserved)
  }

  /** Assert the operator holds no membership of the chain it never joined. */
  function assertNoUnservedMembership(unserved: SysioContracts.SysioOpregServedChainType): void {
    Assert.ok(
      unserved == null,
      `${Constants.DoomedOperatorLabel} has a ${Constants.UnservedChain} membership it never joined`
    )
  }

  /**
   * Assert an eviction from one chain left the operator itself alone: still ACTIVE, not
   * terminated, and nothing remitted.
   *
   * @param operator - The operator row.
   * @param remitChainCodes - Its `WITHDRAW_REMIT` chain codes ({@link withdrawRemitChainCodes}).
   * @throws When the operator is not ACTIVE, is terminated, or had collateral remitted.
   */
  export function assertEvictedOperatorStaysActive(
    operator: SysioContracts.SysioOpregOperatorEntryType,
    remitChainCodes: ReadonlySet<number>
  ): void {
    Assert.ok(
      matchesProtoEnum(operator.status, SysioOpregOperatorstatus, SysioOpregOperatorstatus.OPERATOR_STATUS_ACTIVE),
      `${Constants.DoomedOperatorLabel} status is ${operator.status}, not OPERATOR_STATUS_ACTIVE`
    )
    Assert.strictEqual(
      Number(operator.terminated_at),
      0,
      `an eviction must not terminate the operator (terminated_at ${operator.terminated_at})`
    )
    Assert.strictEqual(
      remitChainCodes.size,
      0,
      `an eviction must not remit ${Constants.DoomedOperatorLabel}'s collateral`
    )
  }

  /**
   * Assert governance's termination as recorded on the operator row: TERMINATED, a stamped
   * `terminated_at`, and the governance reason.
   *
   * @param operator - The operator row.
   * @throws When any of those does not hold.
   */
  export function assertTerminationRecorded(operator: SysioContracts.SysioOpregOperatorEntryType): void {
    Assert.ok(
      matchesProtoEnum(operator.status, SysioOpregOperatorstatus, SysioOpregOperatorstatus.OPERATOR_STATUS_TERMINATED),
      `${Constants.DoomedOperatorLabel} status is ${operator.status}, not OPERATOR_STATUS_TERMINATED`
    )
    Assert.ok(Number(operator.terminated_at) > 0, `terminated_at not populated (got ${operator.terminated_at})`)
    Assert.strictEqual(
      operator.status_reason,
      Constants.GovernanceTerminationReason,
      "the operator row does not carry the governance termination reason"
    )
  }

  // ── Post-eviction duty ─────────────────────────────────────────────────────

  /**
   * The inbound cursor each outpost must pass after the eviction, from its chain's own `epochstate`
   * row — pure: {@link Constants.PostEvictionEpochs} of ITS chain past the later of the chain's
   * index and the outpost's cursor, since each chain counts its own epochs.
   *
   * @param states - Each chain's `epochstate` row (`EpochContractSteps.readEpochStates`).
   * @param cursors - Each outpost's inbound cursor at the start ({@link readInboundCursors}).
   * @returns Each chain's target epoch.
   * @throws When a chain has no row.
   */
  export function postEvictionTargets(
    states: Readonly<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>>,
    cursors: Readonly<PerOutpostChain<number>>
  ): PerOutpostChain<number> {
    return mapOutpostChains(chain => {
      const state = states[chain]
      Assert.ok(state != null, `sysio.epoch::epochstate has no ${chain} row`)
      return Math.max(Number(state.current_epoch_index), cursors[chain]) + Constants.PostEvictionEpochs
    })
  }

  /**
   * The deadline of the post-eviction wait (ms): on each chain, {@link Constants.PostEvictionEpochs}
   * plus the epoch that accepts its final envelope; the slowest chain's bounds the wait.
   *
   * @param config - The resolved cluster config (its `outpostEpochDurationSec`).
   * @returns The deadline (ms).
   */
  export function postEvictionDeadlineMs(config: ClusterConfig): number {
    return Math.max(
      ...OutpostChainCodenames.map(chain =>
        ProtocolTiming.effectiveEpochsMs(
          config.outpostEpochDurationSec[chain],
          Constants.PostEvictionEpochs + Constants.FinalEnvelopeEpochs
        )
      )
    )
  }

  /**
   * Whether the missed chain's outpost has installed the replacement group — pure: the depot's group
   * on duty is non-empty and leaves the evicted operator out, the outpost seats every member of it,
   * and no longer seats the evicted operator. The depot ships `BATCH_OPERATOR_GROUPS` only with an
   * announcement or a roster, so a later envelope may publish no group: the outpost's own seats are
   * the evidence that cannot be missed. The group's shape is validated first
   * ({@link assertReplacementWindow}), so a group short of its seats never reaches this check.
   *
   * @param seats - The outpost's seats ({@link readEthereumOutpostSeats}) of the group's members and
   *   the evicted operator.
   * @param group - The depot's group on duty on the missed chain.
   * @param evictedAccount - The evicted operator's account.
   * @returns True once the outpost admits exactly the replacement's members, not the evicted operator.
   */
  export function isReplacementInstalled(
    seats: ReadonlyMap<string, boolean>,
    group: readonly string[],
    evictedAccount: string
  ): boolean {
    return (
      group.length > 0 &&
      !group.includes(evictedAccount) &&
      group.every(account => seats.get(account) === true) &&
      seats.get(evictedAccount) === false
    )
  }

  /**
   * Whether the post-eviction wait is complete — pure: every outpost's inbound cursor passed its
   * target ({@link postEvictionTargets}) and the missed chain's outpost installed the replacement
   * group ({@link isReplacementInstalled}). Cursors alone are not enough: they can pass while no
   * envelope publishes a group to check.
   *
   * @param cursors - Each outpost's inbound cursor now.
   * @param targets - Each outpost's target epoch.
   * @param seats - The missed chain's outpost seats of the group's members and the evicted operator.
   * @param group - The depot's group on duty on the missed chain.
   * @param evictedAccount - The evicted operator's account.
   * @returns True once both hold.
   */
  export function isPostEvictionComplete(
    cursors: Readonly<PerOutpostChain<number>>,
    targets: Readonly<PerOutpostChain<number>>,
    seats: ReadonlyMap<string, boolean>,
    group: readonly string[],
    evictedAccount: string
  ): boolean {
    return (
      OutpostChainCodenames.every(chain => cursors[chain] > targets[chain]) &&
      isReplacementInstalled(seats, group, evictedAccount)
    )
  }

  /**
   * Wait, keeping both chains due, until each outpost accepted {@link Constants.PostEvictionEpochs}
   * more epochs of its own chain and the missed chain's outpost installed the replacement group
   * ({@link isPostEvictionComplete}). Every poll holds the depot's own window on the missed chain,
   * and every window a newest outbound envelope publishes, to one full group of `operators_per_epoch`
   * standing operators without the evicted one ({@link assertReplacementWindow}), whether or not an
   * envelope publishes a group, before the outpost's seats are read. The missed chain is Ethereum
   * ({@link Constants.MissedChain}), whose outpost seats are read ({@link readEthereumOutpostSeats}).
   * The signal is checked before every read.
   *
   * @param ctx - The build context.
   * @param signal - Abort signal.
   * @throws When the signal aborts, the depot's window or a published one breaks the rule, or the
   *   wait does not complete in time.
   */
  export async function awaitPostEvictionEpochs(ctx: ClusterBuildContext, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    Assert.strictEqual(
      Constants.MissedChain,
      OutpostChainCodename.ETHEREUM,
      "the replacement check reads the Ethereum outpost's seats"
    )
    const evicted = doomedOperatorAccount(ctx),
      standing = standingOperators(ctx.keyStore.operators, evicted),
      groupSize = BatchOperatorSchedule.resolve(ctx.config).operatorsPerEpoch,
      // Each chain counts its own epochs, so each outpost is held to epochs of its own chain past
      // its own start.
      targets = postEvictionTargets(
        await Steps.contracts.sysio.epoch.readEpochStates(ctx),
        await TerminationSteps.readInboundCursors(ctx)
      )
    await Steps.epochAdvance.pollUntilKeepingDue(
      ctx,
      OutpostChainCodenames,
      `the ${Constants.MissedChain} outpost installs the replacement group and both outposts accept post-eviction ` +
        `epochs through ${describeOutpostChains(targets, String)}`,
      async snapshot => {
        signal.throwIfAborted()
        const { rows } = await ctx.wire.getOutboundEnvelopes()
        OutpostChainCodenames.forEach(chain =>
          publishedWindows(rows, chain).forEach(groups =>
            assertReplacementWindow(`the published ${chain} window`, groups, groupSize, evicted, standing)
          )
        )
        const state = snapshot?.[Constants.MissedChain]
        // A failed epochstate read yields no snapshot: poll again.
        if (state == null) return false
        assertReplacementWindow(
          `the depot's ${Constants.MissedChain} window`,
          state.batch_op_groups,
          groupSize,
          evicted,
          standing
        )
        const group = state.batch_op_groups[state.current_batch_op_group] ?? []
        signal.throwIfAborted()
        const [cursors, seats] = await Promise.all([
          TerminationSteps.readInboundCursors(ctx),
          TerminationSteps.readEthereumOutpostSeats(ctx, [...group, evicted])
        ])
        log.info(
          `post-eviction next epochs ` +
            describeOutpostChains(cursors, (cursor, chain) => `${cursor} (target>${targets[chain]})`) +
            `; ${Constants.MissedChain} outpost seats ` +
            [...seats].map(([account, seated]) => `${account}=${seated}`).join(", ")
        )
        return isPostEvictionComplete(cursors, targets, seats, group, evicted)
      },
      postEvictionDeadlineMs(ctx.config),
      Constants.PollIntervalMs,
      signal
    )
  }

  /**
   * The standing batch operators: every provisioned batch operator but the evicted one — pure.
   *
   * @param operators - Every operator account the key store provisioned.
   * @param evictedAccount - The evicted operator's account.
   * @returns The standing operators' accounts.
   */
  export function standingOperators(
    operators: readonly OperatorAccount[],
    evictedAccount: string
  ): Set<string> {
    return new Set(
      operators
        .filter(entry => entry.type === OperatorType.BATCH && entry.account !== evictedAccount)
        .map(entry => entry.account)
    )
  }

  /**
   * Every `BATCH_OPERATOR_GROUPS` window the depot's newest outbound envelope of `chain` publishes,
   * each as its groups' member accounts — pure over the `sysio.msgch::outenvelopes` rows. The depot
   * publishes the group at genesis, with an announcement and with an `OPERATORS` roster, so an
   * envelope may publish none.
   *
   * @param rows - Every outbound envelope row.
   * @param chain - The outpost chain.
   * @returns The published windows (empty when the envelope publishes none).
   * @throws When the chain has no outbound envelope.
   */
  export function publishedWindows(
    rows: readonly SysioContracts.SysioMsgchOutboundEnvelopeType[],
    chain: OutpostChainCodename
  ): string[][][] {
    const row = rows.find(entry => isPackedCode(entry.chain_code, chain))
    Assert.ok(row != null, `missing outbound envelope for chain ${chain}`)
    return Envelope.fromBinary(Buffer.from(row.raw_envelope, "hex")).messages.flatMap(message =>
      (message.payload?.attestations ?? [])
        .filter(entry => entry.type === AttestationType.BATCH_OPERATOR_GROUPS)
        .map(entry =>
          BatchOperatorGroups.fromBinary(entry.data).groups.map(group =>
            group.operators.map(member => Buffer.from(member.address).toString("utf8"))
          )
        )
    )
  }

  /**
   * Assert one batch-operator window after the eviction — a window an outbound envelope published,
   * or the depot's own `epochstate.batch_op_groups`: it holds the chain's one group, of exactly
   * `groupSize` seats, all filled by standing operators, none repeated, and the evicted operator is
   * not in it.
   *
   * @param window - What the window is, for the messages (e.g. "the published ETHEREUM window").
   * @param groups - The window's groups, as member accounts.
   * @param groupSize - The seats of the group (`operators_per_epoch`).
   * @param evictedAccount - The evicted operator's account.
   * @param standing - The standing operators ({@link standingOperators}).
   * @throws On the first property that does not hold.
   */
  export function assertReplacementWindow(
    window: string,
    groups: readonly (readonly string[])[],
    groupSize: number,
    evictedAccount: string,
    standing: ReadonlySet<string>
  ): void {
    const members = groups.flat()
    Assert.strictEqual(groups.length, FixedScheduleGroups, `${window} does not hold one group`)
    Assert.ok(
      groups.every(group => group.length === groupSize),
      `standing operators did not fill every seat of ${window}`
    )
    Assert.ok(!members.includes(evictedAccount), `the evicted operator re-entered ${window}`)
    Assert.strictEqual(new Set(members).size, groupSize, `${window} repeats an operator`)
    Assert.ok(
      members.every(account => standing.has(account)),
      `${window} seats an operator that is not standing`
    )
  }

  // ── Step: governance terminates the operator by its label (write) ─────────

  /** Input for {@link planTermination}. */
  export interface TerminationInput extends StepInput {
    readonly kind: "TerminationSteps.TerminationInput"
    /** The operator's durable `label` handle — resolved from `ctx.keyStore` (NOT its account). */
    readonly label: string
    /** The `status_reason` the operator is terminated with. */
    readonly reason: string
  }

  /**
   * Governance terminates the operator globally (`sysio.opreg::terminate`). The operator's
   * `account` is resolved from `ctx.keyStore` at RUN time, like every other read of it.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param label - The operator's durable label.
   * @param reason - The termination's `status_reason`.
   * @returns The `terminate` step.
   */
  export function planTermination<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    label: string,
    reason: string
  ): ClusterBuildStep<C, TerminationInput> {
    return ClusterBuildStep.create<C, TerminationInput>(
      actor,
      name,
      description,
      options,
      { kind: "TerminationSteps.TerminationInput", label, reason },
      runTermination
    )
  }

  /**
   * Named runner — resolve the account, then delegate ONE `terminate` to
   * `OpregContractSteps.runTerminate`.
   *
   * @param ctx - The build context.
   * @param input - The operator's label and the reason.
   * @param signal - Abort signal.
   * @throws When the operator is not in the key store, or the action fails.
   */
  export async function runTermination<C extends ClusterBuildContext>(
    ctx: C,
    input: TerminationInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await Steps.contracts.sysio.opreg.runTerminate(
      ctx,
      {
        kind: "OpregContractSteps.TerminateInput",
        data: {
          account: ctx.keyStore.assertOperator(input.label).account,
          reason: input.reason
        }
      },
      signal
    )
  }
}
