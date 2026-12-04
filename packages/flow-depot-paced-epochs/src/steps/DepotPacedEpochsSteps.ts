import Assert from "node:assert"

import { SysioContracts } from "@wireio/sdk-core"
import { getLogger } from "@wireio/shared"

import {
  describeOutpostChains,
  mapOutpostChains,
  OutpostChainCodename,
  OutpostChainCodenames,
  type ClusterConfig,
  type OutpostEpochDurations,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"
import {
  ClusterBuildStep,
  EthereumFundingTool,
  EthereumRoundTripScenario,
  EthereumSyndicationTool,
  ManagedProcess,
  NodeConfig,
  ProtocolTiming,
  SolanaOutpostBootstrapper,
  SolanaOutpostProgramTool,
  SolanaOutpostTarget,
  Steps,
  WireClient,
  WireEconomicClockTool,
  WireSyndicationTool,
  isCode,
  matchesProtoEnum,
  outputKey,
  pollFor,
  type ClusterBuildContext,
  type ClusterBuildStepOptions,
  type OutputKey,
  type Report,
  type StepInput
} from "@wireio/cluster-tool"

import { DepotPacedEpochsScenarioConstants as Constants } from "../DepotPacedEpochsScenarioConstants.js"

const log = getLogger(__filename)

const { SysioContractName, SysioMsgchChainkind, SysioSyndItemKind } = SysioContracts

/**
 * The depot-paced-epochs scenario's Steps: the waits and checks that show each pacing rule once.
 * An idle chain stays in its decided epoch; traffic — an outpost backlog its relays report, or a
 * message the depot queues — makes the chain due at the later of its epoch start plus its minimum
 * and its traffic plus its traffic wait, and it advances then; a strict majority of the seats on
 * duty decides an epoch at the delivery that completes it; and a member that missed its epoch
 * delivers it late, inside the late window, and is credited when the books close, once that window
 * has passed and with no advance. The outpost keeps only its latest emitted envelope, and the chain
 * runs one group, so once the member's epoch is decided with the chain idle the group's other seats
 * are held stopped until those books close: no strict majority can relay the next epoch to the
 * outpost, which therefore cannot emit it over the envelope the member delivers late. Waits on
 * traffic the flow creates poll without the keep-due pump; only the late-delivery phase, which
 * needs advances nothing queued would bring, keeps Ethereum due: until the member's epoch opens,
 * and, with every relay of the group down, until it is due, when the flow pushes the advance's
 * `chkcons` itself. Every pure check is exported on its own so the unit tests drive it without a chain.
 */
export namespace DepotPacedEpochsSteps {
  /** Every OPP stream position the idle check compares, at one instant. */
  export interface OppStreamSnapshot {
    /**
     * Each chain's newest depot → outpost envelope epoch retained in `sysio.msgch::outenvelopes`;
     * 0 while none is retained.
     */
    readonly outboundEpoch: PerOutpostChain<number>
    /**
     * Each outpost's own inbound cursor: the next depot epoch it accepts (Ethereum
     * `OPPInbound.nextEpochIndex`, Solana `OutpostConfig.next_epoch_index`).
     */
    readonly outpostCursor: PerOutpostChain<number>
  }

  /**
   * A chain's consensus epoch as observed once its traffic was recorded. The reading and both groups
   * come from ONE `epochstate` row, and the backlog reports from the same poll, so every field
   * describes the same epoch.
   */
  export interface DueObservation {
    /** The chain's consensus reading with its traffic recorded. */
    readonly reading: WireEconomicClockTool.ConsensusReading
    /** The depot head of that reading (ms): at most one poll after the traffic was recorded. */
    readonly observedAtMs: number
    /** The group on duty in that epoch: a strict majority of its seats records the traffic. */
    readonly group: readonly string[]
    /**
     * The group the chain announced (`epochstate.next_group`), on duty from its next advance; empty
     * when none is announced. It also reports the backlog once the chain has stayed not due a
     * minimum past its epoch start, and a strict majority of its own seats records the traffic too.
     */
    readonly nextGroup: readonly string[]
    /**
     * The chain's `sysio.msgch::qreports` rows of that epoch ({@link epochBacklogReports}), read in
     * the poll that saw its traffic: a member's row holds only its latest report, so a later read
     * can find the next epoch's report in its place.
     */
    readonly reports: readonly SysioContracts.SysioMsgchQueueReportEntryType[]
  }

  /** The Ethereum epoch the stopped member's group sits on duty for. */
  export interface DutyEpoch {
    /** The epoch's index. */
    readonly epochIndex: number
    /** The group on duty for it, the stopped member among them. */
    readonly group: readonly string[]
    /**
     * The group's seats other than the member's, in seat order. The chain runs one group, so they
     * also serve the epoch after it: they are held stopped from the member's epoch's decision until
     * its books close, so no strict majority can relay that next epoch to the outpost, which cannot
     * emit it over the envelope the member delivers late.
     */
    readonly heldSeats: readonly string[]
  }

  // ── Output keys ───────────────────────────────────────────────────────────

  /**
   * The `ctx.outputs` key an OPP stream snapshot is stored under, one per name.
   *
   * @param snapshotName - The snapshot's name within the scenario.
   * @returns The typed key.
   */
  export function streamSnapshotKey(snapshotName: string): OutputKey<OppStreamSnapshot> {
    return outputKey<OppStreamSnapshot>(
      `depotPacedEpochs.streams.${snapshotName}`,
      `every OPP stream position, recorded as "${snapshotName}"`
    )
  }

  /**
   * The `ctx.outputs` key a chain's due observation is stored under, one per chain.
   *
   * @param chain - The outpost chain.
   * @returns The typed key.
   */
  export function dueObservationKey(chain: OutpostChainCodename): OutputKey<DueObservation> {
    return outputKey<DueObservation>(
      `depotPacedEpochs.due.${chain}`,
      `the ${chain} consensus epoch once its traffic was recorded`
    )
  }

  /** The Ethereum epoch the stopped member's group sits on duty for. */
  export const DutyEpochKey = outputKey<DutyEpoch>(
    "depotPacedEpochs.dutyEpoch",
    "the Ethereum epoch the stopped member's group is on duty for"
  )

  /** The checksum of that epoch's accepted envelope. */
  export const WinningChecksumKey = outputKey<string>(
    "depotPacedEpochs.winningChecksum",
    "the checksum of the duty epoch's accepted envelope"
  )

  /** When the epoch after the duty epoch opened (ms): the start of the duty epoch's late window. */
  export const LateWindowStartKey = outputKey<number>(
    "depotPacedEpochs.lateWindowStart",
    "the start of the epoch after the duty epoch, which opens its late window"
  )

  // ── Pure rules ────────────────────────────────────────────────────────────

  /**
   * The strict majority of a group's seats — pure: more than half, `floor(seats / 2) + 1`.
   *
   * @param seats - The group's seats.
   * @returns The seats a decision or a backlog report needs.
   */
  export function strictMajorityOf(seats: number): number {
    return Math.floor(seats / 2) + 1
  }

  /**
   * The seats the late-delivery phase holds stopped — pure: every seat of the group but the
   * member's, so the member, the one seat left running, is short of a strict majority and cannot
   * carry the epoch after its own to the outpost.
   *
   * @param seats - The group's seats.
   * @returns The seats held.
   * @throws When the member's seat alone is a strict majority (a group of one), which no hold can
   *   keep from deciding the next epoch.
   */
  export function heldSeatCount(seats: number): number {
    const held = seats - 1
    Assert.ok(
      seats - held < strictMajorityOf(seats),
      `a group of ${seats} seat(s): the member's seat alone is a strict majority, so holding the others cannot ` +
        "stop the next epoch"
    )
    return held
  }

  /**
   * The economic epochs the idle window awaits — pure: enough that their observation spans at
   * least `IdleWindowMinimums` of the longest chain minimum whatever point of an economic epoch it
   * starts at (`n` epochs opened span more than `n - 1` economic durations).
   *
   * @param config - The resolved cluster config.
   * @returns The economic epochs to await.
   */
  export function idleEconomicEpochs(config: ClusterConfig): number {
    const windowSec =
      Constants.IdleWindowMinimums * ProtocolTiming.slowestOutpostEpochSec(config.outpostEpochDurationSec)
    return Math.ceil(windowSec / config.economicEpochDurationSec) + 1
  }

  /**
   * How late after a chain is due its advance may open (ms) — pure: one relay poll of the chain
   * (`RelayPollsPerMinimum` per minimum, at least `RelayMinimumPollMs`), the tick it waits for,
   * and `AdvanceLandingBlocks` for the `chkcons` to land.
   *
   * @param minimumSec - The chain's minimum (s).
   * @returns The slack (ms).
   */
  export function advanceSlackMs(minimumSec: number): number {
    const pollMs = Math.max(
      (minimumSec * ProtocolTiming.MsPerSecond) / Constants.RelayPollsPerMinimum,
      Constants.RelayMinimumPollMs
    )
    return pollMs + Constants.RelayTickStepMs + Constants.AdvanceLandingBlocks * ProtocolTiming.BlockIntervalMs
  }

  /**
   * Each chain's newest depot → outpost envelope epoch — pure over one `outenvelopes` read.
   *
   * @param rows - Every `sysio.msgch::outenvelopes` row.
   * @returns Each chain's highest envelope epoch, 0 for a chain with none retained.
   */
  export function newestOutboundEpochs(
    rows: readonly SysioContracts.SysioMsgchOutboundEnvelopeType[]
  ): PerOutpostChain<number> {
    return mapOutpostChains(chain =>
      rows
        .filter(row => Steps.contracts.sysio.epoch.isChainRow(row.chain_code, chain))
        .reduce((newest, row) => Math.max(newest, Number(row.epoch_index)), 0)
    )
  }

  /**
   * Assert an observation saw every chain idle — pure: at each reading every chain sits at the
   * index it started at, decided, unpaused and with no traffic; the observation spans at least
   * `IdleWindowMinimums` of the longest minimum; and the economic clock opened epochs meanwhile.
   *
   * @param observation - The economic-clock observation of the idle window.
   * @param durations - Each chain's minimum (s).
   * @returns The window's span on the depot head (ms).
   * @throws On the first chain that moved, had traffic, was undecided or paused, a window too
   *   short, or an economic clock that did not tick.
   */
  export function assertIdleObservation(
    observation: WireEconomicClockTool.Observation,
    durations: OutpostEpochDurations
  ): number {
    const readings = WireEconomicClockTool.readingsOf(observation),
      { start } = observation,
      end = WireEconomicClockTool.latestReading(observation)
    readings.forEach(reading =>
      OutpostChainCodenames.forEach(chain => {
        const consensus = reading.consensus[chain],
          at = new Date(reading.headBlockTimeMs).toISOString()
        Assert.strictEqual(
          consensus.epochIndex,
          start.consensus[chain].epochIndex,
          `the idle ${chain} chain moved from epoch ${start.consensus[chain].epochIndex} to ` +
            `${consensus.epochIndex} by ${at}`
        )
        Assert.ok(
          WireEconomicClockTool.isIdleReading(consensus),
          `the ${chain} chain had traffic at ${at}: due at ${new Date(consensus.dueAtMs).toISOString()}`
        )
        Assert.ok(consensus.decided, `the ${chain} epoch ${consensus.epochIndex} was undecided at ${at}`)
        Assert.ok(!consensus.paused, `the ${chain} chain was paused at ${at}`)
      })
    )
    const spanMs = end.headBlockTimeMs - start.headBlockTimeMs,
      floorMs =
        Constants.IdleWindowMinimums * ProtocolTiming.slowestOutpostEpochSec(durations) * ProtocolTiming.MsPerSecond
    Assert.ok(spanMs >= floorMs, `the idle window spans ${spanMs} ms, under ${floorMs} ms`)
    Assert.ok(
      end.economicEpochIndex > start.economicEpochIndex,
      `the economic clock stayed at epoch ${start.economicEpochIndex} through the idle window`
    )
    return spanMs
  }

  /**
   * Assert no OPP stream moved between two snapshots — pure: no chain gained a depot → outpost
   * envelope and no outpost's inbound cursor moved.
   *
   * @param before - The snapshot as the window opened.
   * @param after - The snapshot as it closed.
   * @throws On the first chain whose envelope or cursor moved.
   */
  export function assertStreamsUnchanged(before: OppStreamSnapshot, after: OppStreamSnapshot): void {
    OutpostChainCodenames.forEach(chain => {
      Assert.strictEqual(
        after.outboundEpoch[chain],
        before.outboundEpoch[chain],
        `the depot built a ${chain} envelope for epoch ${after.outboundEpoch[chain]} while the chain was idle`
      )
      Assert.strictEqual(
        after.outpostCursor[chain],
        before.outpostCursor[chain],
        `the ${chain} outpost's inbound cursor moved from ${before.outpostCursor[chain]} to ` +
          `${after.outpostCursor[chain]} while the chain was idle`
      )
    })
  }

  /**
   * The backlog reports of `chain` in `epochIndex` — pure over one `qreports` read.
   *
   * @param reports - Every `sysio.msgch::qreports` row.
   * @param chain - The outpost chain.
   * @param epochIndex - The chain's epoch the reports must be of.
   * @returns The rows of that chain and epoch.
   */
  export function epochBacklogReports(
    reports: readonly SysioContracts.SysioMsgchQueueReportEntryType[],
    chain: OutpostChainCodename,
    epochIndex: number
  ): SysioContracts.SysioMsgchQueueReportEntryType[] {
    return reports.filter(
      report =>
        Steps.contracts.sysio.epoch.isChainRow(report.chain_code, chain) && report.epoch_index === epochIndex
    )
  }

  /**
   * Assert a strict majority of the seats of the group on duty, or of the group it announced,
   * reported the outpost's backlog in the epoch the traffic made due, and that the chain's traffic dates
   * from the oldest pending message a majority's reports hold — pure: a group's majority time is
   * the m-th smallest `oldest_pending_at` its seats reported, m the strict majority of its seats,
   * and `traffic_since` is the earliest such time, as `sysio.epoch` keeps the earliest traffic.
   *
   * @param reports - The `sysio.msgch::qreports` rows to score (the due observation's own).
   * @param due - The chain's due observation.
   * @param chain - The outpost chain.
   * @throws When neither group holds a strict majority of reports, or the traffic dates from
   *   another time.
   */
  export function assertBacklogMajority(
    reports: readonly SysioContracts.SysioMsgchQueueReportEntryType[],
    due: DueObservation,
    chain: OutpostChainCodename
  ): void {
    const { reading } = due,
      [onDuty, next] = [due.group, due.nextGroup ?? []].map(group => {
        const oldest = epochBacklogReports(reports, chain, reading.epochIndex)
          .filter(report => group.includes(report.account) && report.pending_count > 0)
          .map(report => WireClient.chainTimeMs(report.oldest_pending_at))
          .sort((left, right) => left - right)
        return { seats: group.length, reported: oldest.length, majorityMs: oldest[strictMajorityOf(group.length) - 1] }
      }),
      majorityTimes = [onDuty.majorityMs, next.majorityMs].filter(ms => ms != null)
    Assert.ok(
      majorityTimes.length > 0,
      `${onDuty.reported} of the ${onDuty.seats} seats on duty and ${next.reported} of the ${next.seats} seats ` +
        `next reported the ${chain} backlog in epoch ${reading.epochIndex}: neither is a strict majority`
    )
    Assert.strictEqual(
      reading.trafficSinceMs,
      Math.min(...majorityTimes),
      `the ${chain} traffic dates from ${new Date(reading.trafficSinceMs).toISOString()}, ` +
        "not the oldest pending message a majority reported"
    )
  }

  /**
   * Assert a chain advanced once, and on time — pure: the reading after is the next epoch, it
   * opened no sooner than the chain's `due_at` and no later than the slack ({@link advanceSlackMs})
   * after the later of `due_at` and when the traffic was observed (traffic recorded past its due
   * time makes the chain due at once).
   *
   * @param due - The chain's due observation.
   * @param after - The chain's reading once it advanced.
   * @param minimumSec - The chain's minimum (s).
   * @param chain - The outpost chain.
   * @throws When the chain skipped an epoch, opened before it was due, or opened late.
   */
  export function assertTimelyAdvance(
    due: DueObservation,
    after: WireEconomicClockTool.ConsensusReading,
    minimumSec: number,
    chain: OutpostChainCodename
  ): void {
    const { dueAtMs, epochIndex } = due.reading,
      latestMs = Math.max(dueAtMs, due.observedAtMs) + advanceSlackMs(minimumSec)
    Assert.strictEqual(
      after.epochIndex,
      epochIndex + 1,
      `the ${chain} chain moved from epoch ${epochIndex} to ${after.epochIndex}, not once`
    )
    Assert.ok(
      after.epochStartMs >= dueAtMs,
      `the ${chain} epoch ${after.epochIndex} opened at ${new Date(after.epochStartMs).toISOString()}, ` +
        `before it was due at ${new Date(dueAtMs).toISOString()}`
    )
    Assert.ok(
      after.epochStartMs <= latestMs,
      `the ${chain} epoch ${after.epochIndex} opened at ${new Date(after.epochStartMs).toISOString()}, ` +
        `after ${new Date(latestMs).toISOString()}`
    )
  }

  /**
   * Assert every chain but `chain` still sits at its index of a snapshot — pure.
   *
   * @param before - Every chain's index at the snapshot.
   * @param readings - Every chain's consensus reading now.
   * @param chain - The chain the traffic was for.
   * @throws On the first other chain that moved.
   */
  export function assertOtherChainsHeld(
    before: Readonly<PerOutpostChain<number>>,
    readings: WireEconomicClockTool.ConsensusReadings,
    chain: OutpostChainCodename
  ): void {
    OutpostChainCodenames.filter(other => other !== chain).forEach(other =>
      Assert.strictEqual(
        readings[other].epochIndex,
        before[other],
        `the ${other} chain moved from epoch ${before[other]} to ${readings[other].epochIndex} on ${chain} traffic`
      )
    )
  }

  /**
   * Assert the burst's syndications share one depot inbound epoch, the one the traffic made due
   * — pure: `count` syndication items of the holder in that epoch, and the chain advanced once.
   *
   * @param items - The `sysio.synd::items` rows of the pair in the epoch after the due one.
   * @param pubkey - The holder's compressed public key, as the items carry it.
   * @param count - The syndications in the burst.
   * @param due - The chain's due observation.
   * @param reading - The chain's reading now.
   * @throws When the chain moved more than once or a syndication landed in another epoch.
   */
  export function assertBurstInOneEpoch(
    items: readonly SysioContracts.SysioSyndItemRowType[],
    pubkey: string,
    count: number,
    due: DueObservation,
    reading: WireEconomicClockTool.ConsensusReading
  ): void {
    const epochIndex = due.reading.epochIndex + 1,
      held = items.filter(
        item =>
          item.pubkey === pubkey &&
          item.epoch_index === epochIndex &&
          matchesProtoEnum(item.kind, SysioSyndItemKind, SysioSyndItemKind.SYNDICATION)
      )
    Assert.strictEqual(
      reading.epochIndex,
      epochIndex,
      `the chain moved from epoch ${due.reading.epochIndex} to ${reading.epochIndex}, not once`
    )
    Assert.strictEqual(
      held.length,
      count,
      `${held.length} of the ${count} syndications landed in depot epoch ${epochIndex}`
    )
  }

  /**
   * The chain's group on duty — pure: `batch_op_groups[current_batch_op_group]`, the chain's one
   * group.
   *
   * @param state - The chain's `epochstate` row.
   * @returns The group (absent when the chain has no schedule).
   */
  export function groupOnDuty(state: SysioContracts.SysioEpochEpochStateType): string[] {
    return state?.batch_op_groups?.[state.current_batch_op_group]
  }

  /**
   * The group the chain announced (`epochstate.next_group`) — pure: on duty from the chain's next
   * advance.
   *
   * @param state - The chain's `epochstate` row.
   * @returns The announced group, empty when none is announced.
   */
  export function announcedGroup(state: SysioContracts.SysioEpochEpochStateType): string[] {
    return state?.next_group ?? []
  }

  /**
   * The group on duty for the chain's next epoch — pure: the announced group when there is one,
   * which takes duty at the next advance, else the group on duty, which keeps it.
   *
   * @param state - The chain's `epochstate` row.
   * @returns The group (absent when the chain has no schedule).
   */
  export function groupOnDutyNext(state: SysioContracts.SysioEpochEpochStateType): string[] {
    const announced = announcedGroup(state)
    return announced.length > 0 ? announced : groupOnDuty(state)
  }

  /**
   * The epoch `account` is next on duty for, when its relay can be stopped before that epoch opens
   * — pure: the chain's current epoch is decided, the next epoch's group ({@link groupOnDutyNext})
   * seats `account`, and the chain is idle or due no sooner than one graceful stop
   * (`ManagedProcess.GracefulKillMs`) from the head. The keep-due pump gives each new epoch traffic,
   * so a decided epoch is usually already waiting for its `due_at` and is never idle at that moment.
   * The group's other seats ride along as the seats held later.
   *
   * @param state - The chain's `epochstate` row.
   * @param consensus - The chain's `outpcons` row.
   * @param account - The member's account.
   * @param headMs - The depot head (ms).
   * @returns The duty epoch, its group and the seats to hold, or `undefined` while the member is
   *   not next or the advance is too close.
   */
  export function nextDutyEpochOf(
    state: SysioContracts.SysioEpochEpochStateType,
    consensus: SysioContracts.SysioMsgchOutpostConsensusEntryType,
    account: string,
    headMs: number
  ): DutyEpoch {
    const group = groupOnDutyNext(state),
      ready =
        state != null &&
        Steps.epochAdvance.hasDecidedEpoch(consensus, state.current_epoch_index) &&
        group?.includes(account) &&
        Steps.contracts.sysio.epoch.msUntilDue(state, headMs) >= ManagedProcess.GracefulKillMs
    return ready
      ? {
          epochIndex: state.current_epoch_index + 1,
          group,
          heldSeats: group.filter(seat => seat !== account)
        }
      : undefined
  }

  /**
   * Assert a strict majority decided the duty epoch at the delivery that completed it — pure:
   * the epoch's bucket holds exactly the strict majority of its seats, none from the stopped
   * member, every one the winner's bytes, and the depot accepted the envelope (its inbound
   * `envlog` row) in the same block as the last of them.
   *
   * @param bucket - The epoch's `sysio.msgch::envelopes` rows.
   * @param envelopeLog - Every `sysio.msgch::envlog` row.
   * @param duty - The duty epoch and its group.
   * @param absent - The stopped member's account.
   * @param winningChecksum - The accepted envelope's checksum.
   * @param chain - The outpost chain.
   * @throws When the bucket is not the majority, holds the stopped member or another envelope, or
   *   the acceptance did not land with its last delivery.
   */
  export function assertMajorityDecision(
    bucket: readonly SysioContracts.SysioMsgchEnvelopeEntryType[],
    envelopeLog: readonly SysioContracts.SysioMsgchEnvelopeLogEntryType[],
    duty: DutyEpoch,
    absent: string,
    winningChecksum: string,
    chain: OutpostChainCodename
  ): void {
    const majority = strictMajorityOf(duty.group.length),
      accepted = envelopeLog.filter(
        row =>
          Steps.contracts.sysio.epoch.isChainRow(row.chain_code, chain) &&
          row.epoch_index === duty.epochIndex &&
          matchesProtoEnum(row.endpoints.end.kind, SysioMsgchChainkind, SysioMsgchChainkind.CHAIN_KIND_WIRE)
      ),
      lastDeliveryMs = Math.max(...bucket.map(row => WireClient.chainTimeMs(row.received_at)))
    Assert.strictEqual(
      bucket.length,
      majority,
      `the ${chain} epoch ${duty.epochIndex} holds ${bucket.length} deliveries, not the ${majority} of ` +
        `${duty.group.length} seats a strict majority needs`
    )
    Assert.ok(
      !bucket.some(row => row.batch_op_name === absent),
      `the stopped ${absent} delivered the ${chain} epoch ${duty.epochIndex}`
    )
    Assert.ok(
      bucket.every(row => row.checksum === winningChecksum),
      `a delivery of the ${chain} epoch ${duty.epochIndex} differs from its accepted envelope`
    )
    Assert.strictEqual(
      accepted.length,
      1,
      `the ${chain} epoch ${duty.epochIndex} has ${accepted.length} inbound envlog rows`
    )
    Assert.strictEqual(
      WireClient.chainTimeMs(accepted[0].emitted_at),
      lastDeliveryMs,
      `the ${chain} epoch ${duty.epochIndex} was accepted at ${accepted[0].emitted_at}, ` +
        `not with its last delivery at ${new Date(lastDeliveryMs).toISOString()}`
    )
  }

  /**
   * Assert a late delivery was taken inside the late window — pure: the member's row repeats the
   * accepted envelope and arrived after the next epoch opened and before its late window closed.
   *
   * @param row - The member's `sysio.msgch::envelopes` row of the duty epoch.
   * @param winningChecksum - The accepted envelope's checksum.
   * @param windowStartMs - When the next epoch opened (ms).
   * @param lateWindowSec - The chain's `epochcfg.late_window_sec`.
   * @param chain - The outpost chain.
   * @throws When the row differs from the winner or arrived outside the late window.
   */
  export function assertLateDelivery(
    row: SysioContracts.SysioMsgchEnvelopeEntryType,
    winningChecksum: string,
    windowStartMs: number,
    lateWindowSec: number,
    chain: OutpostChainCodename
  ): void {
    const receivedMs = WireClient.chainTimeMs(row.received_at),
      windowEndMs = windowStartMs + lateWindowSec * ProtocolTiming.MsPerSecond
    Assert.strictEqual(
      row.checksum,
      winningChecksum,
      `${row.batch_op_name}'s late ${chain} delivery differs from the accepted envelope`
    )
    Assert.ok(
      receivedMs >= windowStartMs,
      `${row.batch_op_name}'s ${chain} delivery arrived at ${row.received_at}, ` +
        "before the next epoch opened: it was not late"
    )
    Assert.ok(
      receivedMs < windowEndMs,
      `${row.batch_op_name}'s late ${chain} delivery arrived at ${row.received_at}, ` +
        `after the late window closed at ${new Date(windowEndMs).toISOString()}`
    )
  }

  /**
   * The member's `sysio.opreg::dellog` rows of one chain's epoch — pure.
   *
   * @param rows - Every `dellog` row.
   * @param account - The member's account.
   * @param chain - The outpost chain.
   * @param epochIndex - The epoch.
   * @returns The member's rows of that epoch.
   */
  export function memberDeliveryRows(
    rows: readonly SysioContracts.SysioOpregDeliveryLogEntryType[],
    account: string,
    chain: OutpostChainCodename,
    epochIndex: number
  ): SysioContracts.SysioOpregDeliveryLogEntryType[] {
    return rows.filter(row => row.account === account && isCode(row.chain_code, chain) && row.epoch === epochIndex)
  }

  /**
   * Assert the books of an epoch credit the member's delivery — pure: exactly one `dellog` row of
   * it, delivered, so no miss.
   *
   * @param rows - The member's rows of the epoch ({@link memberDeliveryRows}).
   * @param account - The member's account.
   * @param epochIndex - The epoch.
   * @throws When the member has no row, several, or a miss.
   */
  export function assertDeliveryCredited(
    rows: readonly SysioContracts.SysioOpregDeliveryLogEntryType[],
    account: string,
    epochIndex: number
  ): void {
    Assert.strictEqual(rows.length, 1, `${account} has ${rows.length} dellog rows of epoch ${epochIndex}`)
    Assert.ok(rows[0].delivered, `the books of epoch ${epochIndex} record ${account}'s delivery as a miss`)
  }

  /**
   * Assert an epoch's books closed once its late window had passed, with no advance — pure: the
   * member's `dellog` row was written no sooner than the late window's end and before the epoch
   * after it could be due, one chain minimum from its start, so `sysio.msgch::chkcons` closed them
   * (`sysio.epoch::closebooks`), not an advance.
   *
   * @param row - The member's `dellog` row of the epoch.
   * @param windowStartMs - When the epoch after it opened (ms): the start of its late window.
   * @param lateWindowSec - The chain's `epochcfg.late_window_sec`.
   * @param minimumSec - The chain's `epochcfg.epoch_duration_sec`.
   * @param chain - The outpost chain.
   * @throws When the row was written inside the late window, or once the epoch after it could advance.
   */
  export function assertBooksClosedAfterLateWindow(
    row: SysioContracts.SysioOpregDeliveryLogEntryType,
    windowStartMs: number,
    lateWindowSec: number,
    minimumSec: number,
    chain: OutpostChainCodename
  ): void {
    const closedMs = Number(row.ts_ms),
      windowEndMs = windowStartMs + lateWindowSec * ProtocolTiming.MsPerSecond,
      dueFromMs = windowStartMs + minimumSec * ProtocolTiming.MsPerSecond
    Assert.ok(
      closedMs >= windowEndMs,
      `the books of the ${chain} epoch ${row.epoch} closed at ${new Date(closedMs).toISOString()}, ` +
        `inside its late window, which closes at ${new Date(windowEndMs).toISOString()}`
    )
    Assert.ok(
      closedMs < dueFromMs,
      `the books of the ${chain} epoch ${row.epoch} closed at ${new Date(closedMs).toISOString()}, once the ` +
        `epoch after it could advance at ${new Date(dueFromMs).toISOString()}: an advance closed them`
    )
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  /**
   * READ every `sysio.msgch::outenvelopes` row: the depot → outpost envelopes the depot retains.
   *
   * @param ctx - The build context.
   * @returns The rows.
   * @throws When the read is truncated.
   */
  export async function readOutboundEnvelopes<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<SysioContracts.SysioMsgchOutboundEnvelopeType[]> {
    const { rows, more } = await ctx.wire
      .getSysioContract(SysioContractName.msgch)
      .tables.outenvelopes.query({ limit: Constants.OutboundEnvelopeRowLimit })
    Assert.ok(
      !more,
      `sysio.msgch::outenvelopes has more than ${Constants.OutboundEnvelopeRowLimit} rows; the read is truncated`
    )
    return rows
  }

  /** The `OutpostConfig` field the Solana cursor read consumes, as the Anchor coder decodes it. */
  interface OutpostConfigAccount {
    nextEpochIndex: number
  }

  /** Name of the Solana `OutpostConfig` account as the camelCased Anchor coder keys it. */
  export const OutpostConfigAccountName = "outpostConfig"

  /**
   * READ the Solana outpost's inbound cursor: `OutpostConfig.next_epoch_index`, the next depot
   * epoch it accepts.
   *
   * @param ctx - The build context.
   * @returns The cursor.
   * @throws When the outpost's `OutpostConfig` does not exist.
   */
  export async function readSolanaInboundCursor<C extends ClusterBuildContext>(ctx: C): Promise<number> {
    const target = SolanaOutpostTarget.resolve(ctx),
      address = SolanaOutpostProgramTool.derivePda(
        target.programId,
        Buffer.from(SolanaOutpostBootstrapper.PdaSeed.OutpostConfig)
      ),
      account = await target.connection.getAccountInfo(address)
    Assert.ok(account != null, `the Solana OutpostConfig ${address.toBase58()} does not exist`)
    return SolanaOutpostProgramTool.loadReadOnlyProgram(
      target.connection,
      target.solanaPath,
      SolanaOutpostProgramTool.ProgramName,
      target.programId
    ).coder.accounts.decode<OutpostConfigAccount>(OutpostConfigAccountName, account.data).nextEpochIndex
  }

  /**
   * READ every OPP stream position the idle check compares: the depot's newest envelope per chain
   * and each outpost's inbound cursor.
   *
   * @param ctx - The build context.
   * @returns The snapshot.
   */
  export async function readOppStreams<C extends ClusterBuildContext>(ctx: C): Promise<OppStreamSnapshot> {
    const [envelopes, ethereumCursor, solanaCursor] = await Promise.all([
      readOutboundEnvelopes(ctx),
      EthereumRoundTripScenario.readInboundEpoch(ctx),
      readSolanaInboundCursor(ctx)
    ])
    return {
      outboundEpoch: newestOutboundEpochs(envelopes),
      outpostCursor: {
        [OutpostChainCodename.ETHEREUM]: Number(ethereumCursor),
        [OutpostChainCodename.SOLANA]: solanaCursor
      }
    }
  }

  /**
   * READ every `sysio.msgch::qreports` row: each member's latest outpost backlog report per chain.
   *
   * @param ctx - The build context.
   * @returns The rows.
   */
  export async function readQueueReports<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<SysioContracts.SysioMsgchQueueReportEntryType[]> {
    return ctx.wire.getSysioContract(SysioContractName.msgch).tables.qreports.queryAll()
  }

  /**
   * READ every `sysio.msgch::envlog` row: the envelopes the depot accepted and emitted.
   *
   * @param ctx - The build context.
   * @returns The rows.
   */
  export async function readEnvelopeLog<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<SysioContracts.SysioMsgchEnvelopeLogEntryType[]> {
    return ctx.wire.getSysioContract(SysioContractName.msgch).tables.envlog.queryAll()
  }

  /**
   * READ every `sysio.opreg::dellog` row: each member's hit or miss per closed epoch.
   *
   * @param ctx - The build context.
   * @returns The rows.
   */
  export async function readDeliveryLog<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<SysioContracts.SysioOpregDeliveryLogEntryType[]> {
    return ctx.wire.getSysioContract(SysioContractName.opreg).tables.dellog.queryAll()
  }

  // ── Step: one chain decided and idle ──────────────────────────────────────

  /** Input of the steps that name one outpost chain. */
  export interface ChainInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.ChainInput"
    /** The outpost chain. */
    readonly chain: OutpostChainCodename
  }

  /** The {@link ChainInput} of `chain`. */
  function createChainInput(chain: OutpostChainCodename): ChainInput {
    return { kind: "DepotPacedEpochsSteps.ChainInput", chain }
  }

  /**
   * Wait until `chain`'s current epoch is decided and the chain idle, adding no traffic
   * (`EpochAdvanceSteps.awaitDecidedAndIdle`). Pair it with
   * `ProtocolTiming.pollStepOptions(EpochAdvanceSteps.epochAdvanceBudgetMs(config, chain))`.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The await step.
   */
  export function planAwaitDecidedAndIdle<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runAwaitDecidedAndIdle
    )
  }

  /**
   * Named runner — poll the chain until its current epoch is decided and it is idle.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the chain is not decided and idle within its epoch-advance budget.
   */
  export async function runAwaitDecidedAndIdle<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await Steps.epochAdvance.awaitDecidedAndIdle(ctx, input.chain, Constants.PollIntervalMs)
  }

  // ── Steps: the idle window ────────────────────────────────────────────────

  /** Input for {@link planRecordOppStreams}. */
  export interface RecordOppStreamsInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.RecordOppStreamsInput"
    /** The name the snapshot is stored under ({@link streamSnapshotKey}). */
    readonly snapshotName: string
  }

  /**
   * Record every OPP stream position now ({@link readOppStreams}) — a read, carried by a Step
   * because the idle check compares against it.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param snapshotName - The name the snapshot is stored under.
   * @returns The record step.
   */
  export function planRecordOppStreams<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    snapshotName: string
  ): ClusterBuildStep<C, RecordOppStreamsInput> {
    return ClusterBuildStep.create<C, RecordOppStreamsInput>(
      actor,
      name,
      description,
      options,
      { kind: "DepotPacedEpochsSteps.RecordOppStreamsInput", snapshotName },
      runRecordOppStreams
    )
  }

  /**
   * Named runner — read every stream position and store the snapshot.
   *
   * @param ctx - The build context.
   * @param input - The snapshot's name.
   * @param signal - Abort signal.
   */
  export async function runRecordOppStreams<C extends ClusterBuildContext>(
    ctx: C,
    input: RecordOppStreamsInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    ctx.outputs.set(streamSnapshotKey(input.snapshotName), await readOppStreams(ctx))
  }

  /** Input for {@link planVerifyIdle}. */
  export interface VerifyIdleInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.VerifyIdleInput"
    /** The economic-clock observation of the window (`WireEconomicClockTool.observationKey`). */
    readonly observationName: string
    /** The stream snapshot taken as the window opened. */
    readonly fromSnapshotName: string
    /** The stream snapshot taken as it closed. */
    readonly toSnapshotName: string
  }

  /**
   * Assert every chain stayed idle through the window ({@link assertIdleObservation}) and no OPP
   * stream moved ({@link assertStreamsUnchanged}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param observationName - The economic-clock observation of the window.
   * @param fromSnapshotName - The stream snapshot taken as the window opened.
   * @param toSnapshotName - The stream snapshot taken as it closed.
   * @returns The verify step.
   */
  export function planVerifyIdle<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    observationName: string,
    fromSnapshotName: string,
    toSnapshotName: string
  ): ClusterBuildStep<C, VerifyIdleInput> {
    return ClusterBuildStep.create<C, VerifyIdleInput>(
      actor,
      name,
      description,
      options,
      { kind: "DepotPacedEpochsSteps.VerifyIdleInput", observationName, fromSnapshotName, toSnapshotName },
      runVerifyIdle
    )
  }

  /**
   * Named runner — read the observation and both snapshots back and assert them.
   *
   * @param ctx - The build context.
   * @param input - The observation and the snapshots.
   * @param signal - Abort signal.
   * @throws When a value was never recorded, or a check fails.
   */
  export async function runVerifyIdle<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyIdleInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const observation = ctx.outputs.assert(WireEconomicClockTool.observationKey(input.observationName)),
      spanMs = assertIdleObservation(observation, ctx.config.outpostEpochDurationSec)
    assertStreamsUnchanged(
      ctx.outputs.assert(streamSnapshotKey(input.fromSnapshotName)),
      ctx.outputs.assert(streamSnapshotKey(input.toSnapshotName))
    )
    log.info(
      `[depot-paced-epochs] idle for ${spanMs} ms at ${describeOutpostChains(
        observation.start.consensus,
        WireEconomicClockTool.describeConsensusReading
      )}`
    )
  }

  // ── Steps: traffic makes a chain due ──────────────────────────────────────

  /**
   * Wait for `chain` to have traffic, record when it is due with its group on duty and its next
   * group, and assert its `due_at` is the later of its epoch start plus its minimum and its traffic
   * plus its traffic wait (`WireEconomicClockTool.assertDueAt`). The traffic is the flow's own
   * message, so the wait adds none.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The await step.
   */
  export function planAwaitChainDue<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runAwaitChainDue
    )
  }

  /**
   * Named runner — poll every chain's consensus until `chain` has traffic, then store and check it.
   * Each poll reads `epochstate` ONCE and takes the traffic reading and both groups from that row,
   * so a chain advancing between two reads can never score one epoch's traffic against the next
   * epoch's groups; the poll that sees the traffic also reads that epoch's backlog reports, which
   * the observation keeps for {@link runVerifyBacklogReports}.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the chain gets no traffic within `DueBudgetEpochs`, or its `due_at` is off the rule.
   */
  export async function runAwaitChainDue<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      observed: DueObservation = await pollFor(
        `the ${chain} chain has traffic`,
        async () => {
          signal.throwIfAborted()
          const [states, info] = await Promise.all([
              Steps.contracts.sysio.epoch.readEpochStates(ctx),
              ctx.wire.getInfo()
            ]),
            reading = (await WireEconomicClockTool.readConsensusReadings(ctx, states))[chain]
          if (WireEconomicClockTool.isIdleReading(reading)) return null
          return {
            reading,
            observedAtMs: WireClient.chainTimeMs(info.head_block_time),
            group: groupOnDuty(states[chain]),
            nextGroup: announcedGroup(states[chain]),
            reports: epochBacklogReports(await readQueueReports(ctx), chain, reading.epochIndex)
          }
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.DueBudgetEpochs),
        Constants.PollIntervalMs
      ),
      configs = await Steps.contracts.sysio.epoch.readEpochConfigs(ctx)
    WireEconomicClockTool.assertDueAt(observed.reading, configs[chain], chain)
    signal.throwIfAborted()
    ctx.outputs.set(dueObservationKey(chain), observed)
    log.info(
      `[depot-paced-epochs] ${chain} epoch ${observed.reading.epochIndex} has traffic since ` +
        `${new Date(observed.reading.trafficSinceMs).toISOString()}, ` +
        `due at ${new Date(observed.reading.dueAtMs).toISOString()}`
    )
  }

  /**
   * Assert a strict majority of the seats of `chain`'s group on duty, or of its announced group, reported
   * its outpost backlog, and its traffic dates from the oldest message they reported
   * ({@link assertBacklogMajority}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The verify step.
   */
  export function planVerifyBacklogReports<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runVerifyBacklogReports
    )
  }

  /**
   * Named runner — assert the due observation's own backlog reports, the epoch-N evidence read in
   * the poll that saw the traffic, against it; never a later read, which can hold the next epoch's.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the due observation was never recorded, or {@link assertBacklogMajority} fails.
   */
  export async function runVerifyBacklogReports<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const due = ctx.outputs.assert(dueObservationKey(input.chain))
    assertBacklogMajority(due.reports, due, input.chain)
  }

  /** Input for {@link planAwaitDueAdvance}. */
  export interface AwaitDueAdvanceInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.AwaitDueAdvanceInput"
    /** The outpost chain the traffic was for. */
    readonly chain: OutpostChainCodename
    /** The epoch-index snapshot every other chain must still sit at (`EpochAdvanceSteps.epochIndicesKey`). */
    readonly beforeSnapshotName: string
  }

  /**
   * Wait for `chain` to advance on its traffic, adding none, and assert it advanced once and on
   * time ({@link assertTimelyAdvance}) while every other chain stayed at its snapshot index
   * ({@link assertOtherChainsHeld}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param beforeSnapshotName - The epoch-index snapshot taken before the traffic.
   * @returns The await step.
   */
  export function planAwaitDueAdvance<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    beforeSnapshotName: string
  ): ClusterBuildStep<C, AwaitDueAdvanceInput> {
    return ClusterBuildStep.create<C, AwaitDueAdvanceInput>(
      actor,
      name,
      description,
      options,
      { kind: "DepotPacedEpochsSteps.AwaitDueAdvanceInput", chain, beforeSnapshotName },
      runAwaitDueAdvance
    )
  }

  /**
   * Named runner — poll every chain's consensus until `chain` moved past its due epoch, then check.
   *
   * @param ctx - The build context.
   * @param input - The chain and the snapshot.
   * @param signal - Abort signal.
   * @throws When a value was never recorded, the chain does not advance in time, or a check fails.
   */
  export async function runAwaitDueAdvance<C extends ClusterBuildContext>(
    ctx: C,
    input: AwaitDueAdvanceInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      due = ctx.outputs.assert(dueObservationKey(chain)),
      before = ctx.outputs.assert(Steps.epochAdvance.epochIndicesKey(input.beforeSnapshotName)),
      readings = await pollFor(
        `the ${chain} chain advances past epoch ${due.reading.epochIndex}`,
        async () => {
          const read = await WireEconomicClockTool.readConsensusReadings(ctx)
          return read[chain].epochIndex > due.reading.epochIndex ? read : null
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.AdvanceBudgetEpochs),
        Constants.PollIntervalMs
      )
    assertTimelyAdvance(due, readings[chain], ctx.config.outpostEpochDurationSec[chain], chain)
    assertOtherChainsHeld(before, readings, chain)
    log.info(
      `[depot-paced-epochs] ${chain} epoch ${readings[chain].epochIndex} opened ` +
        `${readings[chain].epochStartMs - due.reading.dueAtMs} ms after it was due`
    )
  }

  /** Input for {@link planVerifyBurstInOneEpoch}. */
  export interface VerifyBurstInOneEpochInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.VerifyBurstInOneEpochInput"
    /** Durable handle of the holder's persisted Ethereum wallet. */
    readonly walletName: string
    /** The syndications in the burst. */
    readonly count: number
  }

  /**
   * Assert the Ethereum burst's syndications all landed in the one depot inbound epoch the traffic
   * made due, and Ethereum advanced once for them ({@link assertBurstInOneEpoch}). Run it once
   * Ethereum is decided and idle again.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param walletName - Durable handle of the holder's persisted wallet.
   * @param count - The syndications in the burst.
   * @returns The verify step.
   */
  export function planVerifyBurstInOneEpoch<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    walletName: string,
    count: number
  ): ClusterBuildStep<C, VerifyBurstInOneEpochInput> {
    return ClusterBuildStep.create<C, VerifyBurstInOneEpochInput>(
      actor,
      name,
      description,
      options,
      { kind: "DepotPacedEpochsSteps.VerifyBurstInOneEpochInput", walletName, count },
      runVerifyBurstInOneEpoch
    )
  }

  /**
   * Named runner — read the pair's items of the epoch after the due one and Ethereum's consensus.
   *
   * @param ctx - The build context.
   * @param input - The holder and the burst size.
   * @param signal - Abort signal.
   * @throws When the due observation was never recorded, or {@link assertBurstInOneEpoch} fails.
   */
  export async function runVerifyBurstInOneEpoch<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyBurstInOneEpochInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const chain = OutpostChainCodename.ETHEREUM,
      due = ctx.outputs.assert(dueObservationKey(chain)),
      [items, readings] = await Promise.all([
        WireSyndicationTool.readItems(
          ctx,
          chain,
          EthereumSyndicationTool.LiqEthTokenCodename,
          due.reading.epochIndex + 1
        ),
        WireEconomicClockTool.readConsensusReadings(ctx)
      ])
    assertBurstInOneEpoch(
      items,
      EthereumFundingTool.compressedPubkey(ctx, input.walletName).slice(2),
      input.count,
      due,
      readings[chain]
    )
  }

  // ── Steps: a strict majority decides, a late delivery is credited ─────────

  /** Input of the steps that follow one member of a chain's group. */
  export interface MemberInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.MemberInput"
    /** The outpost chain. */
    readonly chain: OutpostChainCodename
    /** The member's durable label. */
    readonly label: string
  }

  /** The {@link MemberInput} of `label` on `chain`. */
  function createMemberInput(chain: OutpostChainCodename, label: string): MemberInput {
    return { kind: "DepotPacedEpochsSteps.MemberInput", chain, label }
  }

  /**
   * Wait, keeping `chain` due, until its current epoch is decided, the member sits in the group on
   * duty for the next epoch and that epoch opens no sooner than one graceful stop from now
   * ({@link nextDutyEpochOf}), and record that epoch, its group and the seats to hold
   * ({@link DutyEpochKey}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param label - The member's durable label.
   * @returns The await step.
   */
  export function planAwaitMemberNextOnDuty<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    label: string
  ): ClusterBuildStep<C, MemberInput> {
    return ClusterBuildStep.create<C, MemberInput>(
      actor,
      name,
      description,
      options,
      createMemberInput(chain, label),
      runAwaitMemberNextOnDuty
    )
  }

  /**
   * Named runner — poll the chain's `epochstate`, `outpcons` and head, keeping it due, until the
   * member is next on duty with time to stop its relay.
   *
   * @param ctx - The build context.
   * @param input - The chain and the member.
   * @param signal - Abort signal.
   * @throws When the member does not come next on duty within `NextOnDutyBudgetEpochs`.
   */
  export async function runAwaitMemberNextOnDuty<C extends ClusterBuildContext>(
    ctx: C,
    input: MemberInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      account = ctx.keyStore.assertOperator(input.label).account,
      duty = await Steps.epochAdvance.pollForKeepingDue(
        ctx,
        [chain],
        `${input.label} sits in the ${chain} group on duty next, the epoch decided and its advance a stop away`,
        async () => {
          signal.throwIfAborted()
          const [states, consensus, info] = await Promise.all([
            Steps.contracts.sysio.epoch.readEpochStates(ctx),
            Steps.contracts.sysio.msgch.readOutpostConsensus(ctx),
            ctx.wire.getInfo()
          ])
          return nextDutyEpochOf(
            states[chain],
            consensus[chain],
            account,
            WireClient.chainTimeMs(info.head_block_time)
          )
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.NextOnDutyBudgetEpochs),
        Constants.PollIntervalMs,
        signal
      )
    signal.throwIfAborted()
    ctx.outputs.set(DutyEpochKey, duty)
    log.info(
      `[depot-paced-epochs] ${input.label} is on duty for ${chain} epoch ${duty.epochIndex} ` +
        `with ${duty.group.join(", ")}; the seats held later are ${duty.heldSeats.join(", ")}`
    )
  }

  /**
   * Wait, keeping `chain` due, until it advances into the duty epoch, which the member's stop
   * preceded, and assert it opened exactly that epoch. The pump judges the same snapshot as the
   * check and pushes nothing once the duty epoch is current, so the duty epoch opens with no traffic.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The await step.
   */
  export function planAwaitDutyEpochOpened<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runAwaitDutyEpochOpened
    )
  }

  /**
   * Named runner — poll the chain's `epochstate`, keeping it due, until it reached the duty epoch.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the duty epoch was never recorded, the chain skipped past it, or it does not open
   *   in time.
   */
  export async function runAwaitDutyEpochOpened<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey),
      state = await Steps.epochAdvance.pollForKeepingDue(
        ctx,
        [chain],
        `the ${chain} chain opens epoch ${duty.epochIndex}`,
        async snapshot => {
          signal.throwIfAborted()
          return Number(snapshot?.[chain]?.current_epoch_index) >= duty.epochIndex ? snapshot[chain] : null
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.DutyEpochBudgetEpochs),
        Constants.PollIntervalMs,
        signal
      )
    Assert.strictEqual(
      Number(state.current_epoch_index),
      duty.epochIndex,
      `the ${chain} chain moved to epoch ${state.current_epoch_index}, past the duty epoch ${duty.epochIndex}`
    )
  }

  /**
   * Assert the chain holds the decided duty epoch with no traffic — pure: it is still the current
   * epoch and the chain is idle (`EpochContractSteps.isIdle`), so `sysio.msgch::chkcons` leaves it
   * current until the flow gives it traffic, and holding the group's other seats cannot race an
   * advance.
   *
   * @param state - The chain's `epochstate` row.
   * @param duty - The duty epoch.
   * @param chain - The outpost chain.
   * @throws When the chain moved past the duty epoch or has traffic.
   */
  export function assertHeldAtDutyEpoch(
    state: SysioContracts.SysioEpochEpochStateType,
    duty: DutyEpoch,
    chain: OutpostChainCodename
  ): void {
    Assert.ok(state != null, `sysio.epoch::epochstate has no ${chain} row`)
    Assert.strictEqual(
      Number(state.current_epoch_index),
      duty.epochIndex,
      `the ${chain} chain moved to epoch ${state.current_epoch_index} once the duty epoch ${duty.epochIndex} was decided`
    )
    Assert.ok(
      Steps.contracts.sysio.epoch.isIdle(state),
      `the ${chain} chain has traffic in the decided duty epoch ${duty.epochIndex}, so it would advance before ` +
        "the group's other seats are held"
    )
  }

  // ── Steps: hold the group's other seats ───────────────────────────────────

  /** Input of the steps that stop or relaunch one held seat of the duty epoch's group. */
  export interface HeldSeatInput extends StepInput {
    readonly kind: "DepotPacedEpochsSteps.HeldSeatInput"
    /** The seat's position among the group's other seats ({@link DutyEpoch.heldSeats}), from 0. */
    readonly seat: number
  }

  /** The {@link HeldSeatInput} of `seat`. */
  function createHeldSeatInput(seat: number): HeldSeatInput {
    return { kind: "DepotPacedEpochsSteps.HeldSeatInput", seat }
  }

  /**
   * The planned batch-operator node holding `seat` of the duty epoch's held seats: the node whose
   * operator's account sits in that seat.
   *
   * @param ctx - The build context: the recorded duty epoch ({@link DutyEpochKey}), the key store
   *   and the config.
   * @param seat - The seat's position among the held seats, from 0.
   * @returns The node.
   * @throws When the duty epoch was never recorded, the seat is empty, or no planned node runs its
   *   account.
   */
  export function heldSeatNode<C extends ClusterBuildContext>(ctx: C, seat: number): NodeConfig {
    const { epochIndex, heldSeats } = ctx.outputs.assert(DutyEpochKey),
      account = heldSeats?.[seat],
      node = NodeConfig.batchOperatorNodes(ctx.config).find(
        planned => ctx.keyStore.assertOperator(planned.batchOperatorLabel).account === account
      )
    Assert.ok(account != null, `the group on duty for epoch ${epochIndex} has no held seat ${seat + 1}`)
    Assert.ok(
      node != null,
      `no planned batch-operator node runs ${account}, held seat ${seat + 1} of epoch ${epochIndex}`
    )
    return node
  }

  /**
   * Stop the relay holding `seat` of the group's other seats, retaining its data. Plan one per held
   * seat once the duty epoch is decided and the chain holds it with no traffic
   * ({@link assertHeldAtDutyEpoch}): the chain runs one group, so these seats also serve the epoch
   * after it, and with them and the member down no strict majority can relay that epoch to the
   * Ethereum outpost, which tips an epoch on a strict majority of its group. Its one latest-envelope
   * slot then keeps the duty epoch's envelope for the member, whose relay was stopped before
   * reading it, to deliver late. The member's relay, restarted, is the one seat running and, in the
   * group on duty, closes the duty epoch's books once its late window has passed.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param seat - The seat's position among the held seats, from 0.
   * @returns The stop step.
   */
  export function planHoldSeat<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    seat: number
  ): ClusterBuildStep<C, HeldSeatInput> {
    return ClusterBuildStep.create<C, HeldSeatInput>(
      actor,
      name,
      description,
      options,
      createHeldSeatInput(seat),
      runHoldSeat
    )
  }

  /**
   * Named runner — resolve the seat's node ({@link heldSeatNode}) and stop and reap it
   * (`NodeopProcessSteps.runStop`).
   *
   * @param ctx - The build context.
   * @param input - The seat.
   * @param signal - Abort signal.
   * @throws When the seat's node cannot be resolved or is not running.
   */
  export async function runHoldSeat<C extends ClusterBuildContext>(
    ctx: C,
    input: HeldSeatInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const node = heldSeatNode(ctx, input.seat)
    await Steps.processes.nodeop.runStop(ctx, { kind: "NodeopProcessSteps.StopInput", nodeName: node.name }, signal)
    log.info(`[depot-paced-epochs] held ${node.name} (${node.batchOperatorLabel}), held seat ${input.seat + 1}`)
  }

  /**
   * Relaunch the relay holding `seat` of the group's other seats with its retained data and keys.
   * Plan one per held seat once the books credit the member.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param seat - The seat's position among the held seats, from 0.
   * @returns The start step.
   */
  export function planReleaseSeat<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    seat: number
  ): ClusterBuildStep<C, HeldSeatInput> {
    return ClusterBuildStep.create<C, HeldSeatInput>(
      actor,
      name,
      description,
      options,
      createHeldSeatInput(seat),
      runReleaseSeat
    )
  }

  /**
   * Named runner — resolve the seat's node ({@link heldSeatNode}) and start it
   * (`NodeopProcessSteps.runStart`).
   *
   * @param ctx - The build context.
   * @param input - The seat.
   * @param signal - Abort signal.
   * @throws When the seat's node cannot be resolved or does not start.
   */
  export async function runReleaseSeat<C extends ClusterBuildContext>(
    ctx: C,
    input: HeldSeatInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const node = heldSeatNode(ctx, input.seat)
    await Steps.processes.nodeop.runStart(ctx, { kind: "NodeopProcessSteps.StartInput", nodeName: node.name }, signal)
    log.info(`[depot-paced-epochs] released ${node.name} (${node.batchOperatorLabel}), held seat ${input.seat + 1}`)
  }

  /**
   * Wait, adding no traffic, for the duty epoch to be decided, and assert a strict majority of its
   * seats decided it at the delivery that completed it, the stopped member absent
   * ({@link assertMajorityDecision}), and the chain holds it with no traffic
   * ({@link assertHeldAtDutyEpoch}); record its winner ({@link WinningChecksumKey}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param label - The stopped member's durable label.
   * @returns The await step.
   */
  export function planAwaitMajorityDecision<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    label: string
  ): ClusterBuildStep<C, MemberInput> {
    return ClusterBuildStep.create<C, MemberInput>(
      actor,
      name,
      description,
      options,
      createMemberInput(chain, label),
      runAwaitMajorityDecision
    )
  }

  /**
   * Named runner — poll `outpcons`, adding no traffic, until it accepts the duty epoch's winner, then
   * read the epoch's deliveries, the envelope log and the chain's `epochstate` and check them. The
   * signal is checked before every read and before the winner is recorded, so a cancelled step
   * reads and records nothing more.
   *
   * @param ctx - The build context.
   * @param input - The chain and the stopped member.
   * @param signal - Abort signal.
   * @throws When the signal aborts, the duty epoch was never recorded, it is not decided in time, or
   *   {@link assertMajorityDecision} or {@link assertHeldAtDutyEpoch} fails.
   */
  export async function runAwaitMajorityDecision<C extends ClusterBuildContext>(
    ctx: C,
    input: MemberInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey),
      consensus = await pollFor(
        `the ${chain} epoch ${duty.epochIndex} is decided`,
        async () => {
          signal.throwIfAborted()
          const row = (await Steps.contracts.sysio.msgch.readOutpostConsensus(ctx))[chain]
          return Steps.epochAdvance.hasDecidedEpoch(row, duty.epochIndex) ? row : null
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.MajorityBudgetEpochs),
        Constants.PollIntervalMs
      )
    Assert.strictEqual(
      consensus.epoch_index,
      duty.epochIndex,
      `the ${chain} chain decided epoch ${consensus.epoch_index} past epoch ${duty.epochIndex}`
    )
    signal.throwIfAborted()
    const [envelopes, envelopeLog, state] = await Promise.all([
      Steps.contracts.sysio.msgch.readEnvelopes(ctx),
      readEnvelopeLog(ctx),
      Steps.contracts.sysio.epoch.readEpochState(ctx, chain)
    ])
    assertMajorityDecision(
      Steps.contracts.sysio.msgch.outpostEpochEnvelopes(envelopes, chain, duty.epochIndex),
      envelopeLog,
      duty,
      ctx.keyStore.assertOperator(input.label).account,
      consensus.winning_checksum,
      chain
    )
    assertHeldAtDutyEpoch(state, duty, chain)
    signal.throwIfAborted()
    ctx.outputs.set(WinningChecksumKey, consensus.winning_checksum)
  }

  /**
   * Wait, keeping `chain` due, until the decided duty epoch is due its advance, which nothing would
   * push with every relay of its group down: the flow then pushes `sysio.msgch::chkcons` itself.
   * The pump gives the idle chain traffic, so it is due at the later of the duty epoch's start plus
   * its minimum and that traffic plus its traffic wait.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The await step.
   */
  export function planAwaitDutyEpochDue<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runAwaitDutyEpochDue
    )
  }

  /**
   * Named runner — poll the chain's `epochstate` and the depot head, keeping the chain due, until
   * the duty epoch is due; fail the moment the chain is past it.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the duty epoch was never recorded, the chain moved past it, or it is not due in
   *   time.
   */
  export async function runAwaitDutyEpochDue<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey)
    await Steps.epochAdvance.pollUntilKeepingDue(
      ctx,
      [chain],
      `the ${chain} duty epoch ${duty.epochIndex} is due its advance`,
      async snapshot => {
        signal.throwIfAborted()
        const state = snapshot?.[chain]
        if (state == null) return false
        Assert.strictEqual(
          Number(state.current_epoch_index),
          duty.epochIndex,
          `the ${chain} chain moved to epoch ${state.current_epoch_index} while its group's relays were down`
        )
        const info = await ctx.wire.getInfo()
        return Steps.contracts.sysio.epoch.msUntilDue(state, WireClient.chainTimeMs(info.head_block_time)) <= 0
      },
      ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.DutyEpochDueBudgetEpochs),
      Constants.PollIntervalMs,
      signal
    )
  }

  /**
   * Wait, keeping `chain` due, for the epoch after the duty epoch to open, and record when it
   * opened: the start of the duty epoch's late window ({@link LateWindowStartKey}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @returns The await step.
   */
  export function planAwaitNextEpochOpened<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename
  ): ClusterBuildStep<C, ChainInput> {
    return ClusterBuildStep.create<C, ChainInput>(
      actor,
      name,
      description,
      options,
      createChainInput(chain),
      runAwaitNextEpochOpened
    )
  }

  /**
   * Named runner — poll the chain's consensus, keeping it due, until it moved past the duty epoch.
   *
   * @param ctx - The build context.
   * @param input - The chain.
   * @param signal - Abort signal.
   * @throws When the duty epoch was never recorded, the chain skipped an epoch, or it does not
   *   advance in time.
   */
  export async function runAwaitNextEpochOpened<C extends ClusterBuildContext>(
    ctx: C,
    input: ChainInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey),
      reading = await Steps.epochAdvance.pollForKeepingDue(
        ctx,
        [chain],
        `the ${chain} chain advances past epoch ${duty.epochIndex}`,
        async () => {
          signal.throwIfAborted()
          const read = (await WireEconomicClockTool.readConsensusReadings(ctx))[chain]
          return read.epochIndex > duty.epochIndex ? read : null
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.NextEpochBudgetEpochs),
        Constants.PollIntervalMs,
        signal
      )
    Assert.strictEqual(
      reading.epochIndex,
      duty.epochIndex + 1,
      `the ${chain} chain moved from epoch ${duty.epochIndex} to ${reading.epochIndex}`
    )
    signal.throwIfAborted()
    ctx.outputs.set(LateWindowStartKey, reading.epochStartMs)
  }

  /**
   * Wait for the member's late delivery of the duty epoch, adding no traffic, and assert it
   * repeats the accepted envelope and landed inside the late window ({@link assertLateDelivery}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param label - The member's durable label.
   * @returns The await step.
   */
  export function planAwaitLateDelivery<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    label: string
  ): ClusterBuildStep<C, MemberInput> {
    return ClusterBuildStep.create<C, MemberInput>(
      actor,
      name,
      description,
      options,
      createMemberInput(chain, label),
      runAwaitLateDelivery
    )
  }

  /**
   * Named runner — poll the depot's deliveries until the member's row of the duty epoch appears.
   *
   * @param ctx - The build context.
   * @param input - The chain and the member.
   * @param signal - Abort signal.
   * @throws When a value was never recorded, no late delivery lands in time, or
   *   {@link assertLateDelivery} fails.
   */
  export async function runAwaitLateDelivery<C extends ClusterBuildContext>(
    ctx: C,
    input: MemberInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey),
      account = ctx.keyStore.assertOperator(input.label).account,
      row = await pollFor(
        `${input.label} delivers the ${chain} epoch ${duty.epochIndex} late`,
        async () => {
          signal.throwIfAborted()
          return Steps.contracts.sysio.msgch
            .outpostEpochEnvelopes(await Steps.contracts.sysio.msgch.readEnvelopes(ctx), chain, duty.epochIndex)
            .find(candidate => candidate.batch_op_name === account)
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.LateDeliveryBudgetEpochs),
        Constants.PollIntervalMs
      ),
      config = await Steps.contracts.sysio.epoch.readEpochConfig(ctx, chain)
    assertLateDelivery(
      row,
      ctx.outputs.assert(WinningChecksumKey),
      ctx.outputs.assert(LateWindowStartKey),
      config.late_window_sec,
      chain
    )
    log.info(
      `[depot-paced-epochs] ${input.label} delivered the ${chain} epoch ${duty.epochIndex} late at ${row.received_at}`
    )
  }

  /**
   * Wait, with no keep-due pump, for the duty epoch's books to close once its late window has
   * passed, and assert they credit the member's delivery ({@link assertDeliveryCredited}) and closed
   * with no advance ({@link assertBooksClosedAfterLateWindow}). The member's relay, the one seat of
   * the group on duty running ({@link planHoldSeat}), closes them: an elected relay pushes
   * `sysio.msgch::chkcons` once the books are closable.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param label - The member's durable label.
   * @returns The await step.
   */
  export function planAwaitDeliveryCredited<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    label: string
  ): ClusterBuildStep<C, MemberInput> {
    return ClusterBuildStep.create<C, MemberInput>(
      actor,
      name,
      description,
      options,
      createMemberInput(chain, label),
      runAwaitDeliveryCredited
    )
  }

  /**
   * Named runner — poll `dellog`, with no keep-due pump, until the member's row of the duty epoch
   * appears, then check it against the chain's late window and minimum.
   *
   * @param ctx - The build context.
   * @param input - The chain and the member.
   * @param signal - Abort signal.
   * @throws When the duty epoch was never recorded, its books do not close in time,
   *   {@link assertDeliveryCredited} fails, or {@link assertBooksClosedAfterLateWindow} does.
   */
  export async function runAwaitDeliveryCredited<C extends ClusterBuildContext>(
    ctx: C,
    input: MemberInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      duty = ctx.outputs.assert(DutyEpochKey),
      account = ctx.keyStore.assertOperator(input.label).account,
      rows = await pollFor(
        `the books of the ${chain} epoch ${duty.epochIndex} close`,
        async () => {
          signal.throwIfAborted()
          const read = memberDeliveryRows(await readDeliveryLog(ctx), account, chain, duty.epochIndex)
          return read.length > 0 ? read : null
        },
        ProtocolTiming.effectiveEpochsMs(ctx.config.outpostEpochDurationSec[chain], Constants.BooksClosingBudgetEpochs),
        Constants.PollIntervalMs
      ),
      config = await Steps.contracts.sysio.epoch.readEpochConfig(ctx, chain)
    assertDeliveryCredited(rows, account, duty.epochIndex)
    assertBooksClosedAfterLateWindow(
      rows[0],
      ctx.outputs.assert(LateWindowStartKey),
      config.late_window_sec,
      config.epoch_duration_sec,
      chain
    )
  }
}
