import Assert from "node:assert"
import { isDeepStrictEqual } from "node:util"

import { ABICache, SysioContracts } from "@wireio/sdk-core"
import {
  assetUnits,
  ClusterBuildPhase,
  matchesProtoEnum,
  ProtocolTiming,
  Report,
  SolanaLiqSyndicationTool,
  Steps,
  SyndicationScenario,
  WireSyndicationTool,
  mapSeries,
  pollFor,
  pollUntil,
  slugValue,
  verifyStep,
  WireClient,
  type ClusterBuild,
  type ClusterBuildContext,
  type ClusterBuildOptions
} from "@wireio/cluster-tool"
import type { BurstRelease } from "./outputs/index.js"
import { SyndicationRateLimitScenarioConstants as Constants } from "./SyndicationRateLimitScenarioConstants.js"
import { SyndicationRateLimitSteps } from "./steps/index.js"

const { Actor } = Report,
  { SysioSyndBucketDirection, SysioSyndItemKind, SysioContractName, SysioContractAccount } =
    SysioContracts

/**
 * Wait until the syndication's chain is decided and idle (`EpochAdvanceSteps.awaitDecidedAndIdle`),
 * so both Solana writes that follow share one outpost envelope. The outpost answers a depot
 * envelope only after the advance that ships it, so a wait for a new epoch returns before that
 * answer and the two writes could straddle it. Once the current epoch is decided the outpost has
 * answered, and it emits its next envelope only on the depot's next one, which needs traffic and
 * then at least the chain's traffic wait (half its minimum) from it: both writes land first, and
 * the relays' report of the outpost's backlog to the depot (`sysio.msgch::reportqueue`), made only
 * after the first write, gives the chain that traffic.
 *
 * @param ctx - The build context.
 * @param signal - Abort signal.
 */
export async function waitDecidedAndIdle(ctx: ClusterBuildContext, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await Steps.epochAdvance.awaitDecidedAndIdle(ctx, SyndicationScenario.Chain, SyndicationScenario.PollMs)
}

/** Whole seconds between two bucket ticks — the span tick_bucket refills by. */
function elapsedSeconds(
  previous: SysioContracts.SysioSyndBucketRowType["last_refill"],
  current: SysioContracts.SysioSyndBucketRowType["last_refill"]
): bigint {
  return BigInt(
    (WireClient.chainTimeMs(current) - WireClient.chainTimeMs(previous)) /
      ProtocolTiming.MsPerSecond
  )
}

/** tick_bucket's capacity: `level` refilled for `elapsed` seconds, capped at the burst. */
function refilled(level: bigint, elapsed: bigint): bigint {
  const capacity = level + Constants.Refill * elapsed
  return capacity < Constants.Burst ? capacity : Constants.Burst
}

/** The gross a traced transaction released from the pair, over every item. */
function grossOf(release: BurstRelease): bigint {
  return release.receipts.reduce(
    (sum, receipt) => sum + BigInt(receipt.gross),
    0n
  )
}

/** The burst bucket and what the envelope released to its syndications, as a release left them. */
interface BurstState {
  /** Bucket level. */
  readonly level: bigint
  /** Bucket tick. */
  readonly lastRefill: SysioContracts.SysioSyndBucketRowType["last_refill"]
  /** Cumulative amount released to the envelope's syndications. */
  readonly released: bigint
}

/**
 * The burst bucket, what the envelope released to its syndications and both users' balances, read from one
 * chain state.
 */
interface BurstSnapshot {
  /** The pair's syndication bucket. */
  readonly bucket: SysioContracts.SysioSyndBucketRowType
  /**
   * Cumulative amount released to the envelope's syndications: a yield item sharing the envelope releases
   * into `released` with no `logrelease` and no bucket tick, so it is excluded.
   */
  readonly released: bigint
  /** A's liquid shadow. */
  readonly balanceA: bigint
  /** B's liquid shadow. */
  readonly balanceB: bigint
}

/**
 * Read a {@link BurstSnapshot}. Every syndication release ticks the bucket and changes its row, so the bucket
 * is read again last and the snapshot taken only when it is unchanged; otherwise the reads are repeated. A
 * yield release ticks nothing, and the syndication part ({@link SyndicationScenario.readSyndicationReleased})
 * excludes it.
 */
async function readBurstSnapshot(
  ctx: ClusterBuildContext
): Promise<BurstSnapshot> {
  const readBucket = () =>
    WireSyndicationTool.readBucket(
      ctx,
      SyndicationScenario.Chain,
      SyndicationScenario.Token,
      SysioSyndBucketDirection.SYNDICATION
    )
  return pollFor(
    "the syndication bucket to hold still across one read of it, the envelope and both balances",
    async () => {
      const bucket = await readBucket(),
        released = await SyndicationScenario.readSyndicationReleased(
          ctx,
          Constants.Epoch
        ),
        balanceA = await SyndicationScenario.readBalance(
          ctx,
          Constants.UserA.account
        ),
        balanceB = await SyndicationScenario.readBalance(
          ctx,
          Constants.UserB.account
        )
      return isDeepStrictEqual(await readBucket(), bucket)
        ? { bucket, released, balanceA, balanceB }
        : null
    },
    ProtocolTiming.SingleHopBudgetMs,
    SyndicationScenario.PollMs
  )
}

/**
 * Every transaction in blocks `first` through `last` that released from the scenario pair, read from the
 * trace API with its `logrelease` receipts for the pair: a crank, or a `closeenv`'s inline one.
 */
async function readBurstReleases(
  ctx: ClusterBuildContext,
  first: number,
  last: number
): Promise<BurstRelease[]> {
  const abis = new ABICache(ctx.wire.api),
    synd = SysioContractAccount[SysioContractName.synd],
    blocks = await mapSeries(
      Array.from({ length: last - first + 1 }, (_, offset) => first + offset),
      async number => {
        const block = await ctx.wire.getBlockTrace(number)
        Assert.ok(block, `the node holds no trace of block ${number}`)
        return block
      }
    ),
    releases = await mapSeries(
      blocks.flatMap(block => block.transactions),
      async transaction => {
        const receipts = await mapSeries(
          transaction.actions.filter(
            action =>
              action.receiver === synd &&
              action.account === synd &&
              action.name === Constants.ReleaseAction
          ),
          async action =>
            (
              await WireClient.decodeTraceActionData(
                abis,
                SysioContractName.synd,
                Constants.ReleaseAction,
                action
              )
            ).receipt
        )
        return {
          block: transaction.block_num,
          lastRefill: WireClient.toChainSeconds(transaction.block_time),
          receipts: receipts.filter(
            receipt =>
              slugValue(receipt.chain_code) ===
                slugValue(SyndicationScenario.Chain) &&
              slugValue(receipt.token_code) ===
                slugValue(SyndicationScenario.Token)
          )
        }
      }
    )
  return releases.filter(release => release.receipts.length > 0)
}

/**
 * The pair's releases after the first burst through bucket tick `tick`. They are read once every block of
 * that second is irreversible: once the chain head is a second past the tick, each such block is at or
 * below it. A later release at that tick would find the bucket empty and release nothing.
 */
async function readReleasesThrough(
  ctx: ClusterBuildContext,
  first: BurstRelease,
  tick: SysioContracts.SysioSyndBucketRowType["last_refill"]
): Promise<BurstRelease[]> {
  await waitPastTick(ctx, tick, 1, ProtocolTiming.IrreversibilityBaseMs)
  const last = (await ctx.wire.getInfo()).head_block_num
  await pollUntil(
    `block ${last} irreversible`,
    async () => (await ctx.wire.getInfo()).last_irreversible_block_num >= last,
    ProtocolTiming.IrreversibilityBaseMs,
    SyndicationScenario.PollMs
  )
  // A later transaction in the first burst's block shares its second, so it released nothing.
  return (await readBurstReleases(ctx, first.block + 1, last)).filter(
    release => elapsedSeconds(release.lastRefill, tick) >= 0n
  )
}

/** A {@link BurstSnapshot} and the pair's releases after the first burst through its tick. */
interface FinalizedBurst {
  /** The snapshot, whose bucket tick a finalized release made. */
  readonly snapshot: BurstSnapshot
  /** The pair's releases after the first burst through the snapshot's tick, in chain order. */
  readonly releases: readonly BurstRelease[]
}

/**
 * Read a {@link BurstSnapshot} past the first burst and the pair's releases through its tick, reading both again
 * until a finalized release made that tick. Reads can be served from a pending block, whose inline `closeenv`
 * release may finalize at a later second or not at all.
 */
async function readFinalizedBurst(
  ctx: ClusterBuildContext,
  first: BurstRelease
): Promise<FinalizedBurst> {
  return pollFor(
    "a syndication bucket snapshot whose tick a finalized release made",
    async () => {
      const snapshot = await readBurstSnapshot(ctx),
        tick = snapshot.bucket.last_refill
      Assert.ok(
        elapsedSeconds(first.lastRefill, tick) > 0n,
        "the refill crank must tick the bucket past the first burst"
      )
      const releases = await readReleasesThrough(ctx, first, tick)
      return releases.some(
        release => elapsedSeconds(release.lastRefill, tick) === 0n
      )
        ? { snapshot, releases }
        : null
    },
    Constants.ReplayBudgetMs,
    SyndicationScenario.PollMs
  )
}

/**
 * Replay the bucket from the first burst, which emptied it, through the pair's later `releases` in chain
 * order: each ticks the bucket at its transaction's second, refilling from the previous tick up to the
 * burst, and takes exactly the remaining intake up to that capacity.
 */
function replayReleases(
  first: BurstRelease,
  releases: readonly BurstRelease[]
): BurstState {
  return releases.reduce(
    (state, release) => {
      const capacity = refilled(
          state.level,
          elapsedSeconds(state.lastRefill, release.lastRefill)
        ),
        remaining = Constants.Intake - state.released,
        gross = grossOf(release)
      Assert.strictEqual(
        gross,
        remaining < capacity ? remaining : capacity,
        `the release at ${release.lastRefill} must take the remaining intake up to the refilled capacity ${capacity}`
      )
      return {
        level: capacity - gross,
        lastRefill: release.lastRefill,
        released: state.released + gross
      }
    },
    { level: 0n, lastRefill: first.lastRefill, released: Constants.Burst }
  )
}

/** Verify a snapshot against the replay through its tick: the bucket, the envelope, and both balances in arrival order. */
function assertReplayed(snapshot: BurstSnapshot, replayed: BurstState): void {
  const toA =
    replayed.released < Constants.AmountA
      ? replayed.released
      : Constants.AmountA
  Assert.strictEqual(BigInt(snapshot.bucket.level), replayed.level)
  Assert.strictEqual(
    elapsedSeconds(replayed.lastRefill, snapshot.bucket.last_refill),
    0n,
    "the bucket's last refill must be the last traced release's tick"
  )
  Assert.strictEqual(snapshot.released, replayed.released)
  Assert.strictEqual(snapshot.balanceA, toA)
  Assert.strictEqual(snapshot.balanceB, replayed.released - toA)
}

/** Wait until the chain head is `seconds` past a bucket tick, so a crank then refills them. */
async function waitPastTick(
  ctx: ClusterBuildContext,
  tick: SysioContracts.SysioSyndBucketRowType["last_refill"],
  seconds: number,
  timeoutMs: number
): Promise<void> {
  const target =
    WireClient.chainTimeMs(tick) + seconds * ProtocolTiming.MsPerSecond
  await pollUntil(
    `chain head ${seconds}s past the bucket tick ${tick}`,
    async () =>
      WireClient.chainTimeMs((await ctx.wire.getInfo()).head_block_time) >=
      target,
    timeoutMs,
    SyndicationScenario.PollMs
  )
}

/** Arrival-ordered tranches, per-second lazy refill capped at the burst, and redemption refusal. */
export class SyndicationRateLimitScenario extends SyndicationScenario {
  readonly name = "flow-syndication-rate-limit"
  readonly description =
    "Two arrivals share a bonded envelope and release in exact bucket-limited tranches"
  override readonly defaults: ClusterBuildOptions = {
    enableMockSyndicationImport: true,
    enableMockLiqPools: true,
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: SyndicationScenario.EpochDurationSec,
    producerCount: 3,
    batchOperatorCount: 3,
    underwriterCount: 0
  }

  plan(cluster: ClusterBuild): void {
    this.planSetup(cluster, [Constants.UserA, Constants.UserB])
    ClusterBuildPhase.create(
      cluster,
      "BurstIntake",
      "Two sequential arrivals in one envelope total two bursts and one second of refill"
    ).push(
      Steps.contracts.sysio.synd.planSetconfig(
        Actor.Sysio,
        "configure-buckets",
        "set the scenario burst and refill",
        SyndicationScenario.WriteOptions,
        Constants.Config
      ),
      verifyStep(
        Actor.Sysio,
        "align-intake",
        "wait until the Solana epoch is decided and the chain idle, so both Solana writes share its next outpost envelope",
        waitDecidedAndIdle,
        SyndicationScenario.VerifyOptions
      ),
      SolanaLiqSyndicationTool.planSynd(
        Actor.User,
        "syndicate-a",
        "A arrives first",
        SyndicationScenario.OutpostOptions,
        Constants.UserA.keypairName,
        Constants.AmountA
      ),
      SolanaLiqSyndicationTool.planSynd(
        Actor.User,
        "syndicate-b",
        "B arrives second",
        SyndicationScenario.OutpostOptions,
        Constants.UserB.keypairName,
        Constants.AmountB
      ),
      SyndicationScenario.planVerifyIntake(
        Actor.Sysio,
        "a-held",
        "verify held intake and its circulated custody attestation",
        SyndicationScenario.VerifyOptions,
        Constants.UserA,
        Constants.AmountA,
        Constants.Epoch,
        Constants.Request
      ),
      SyndicationScenario.planVerifyIntake(
        Actor.Sysio,
        "b-held",
        "verify held intake and its circulated custody attestation",
        SyndicationScenario.VerifyOptions,
        Constants.UserB,
        Constants.AmountB,
        Constants.SecondEpoch,
        Constants.SecondRequest
      ),
      verifyStep(
        Actor.Sysio,
        "shared-envelope",
        "both ordered syndication items share one request, syndicating exactly the intake, none of it released yet",
        async ctx => {
          Assert.strictEqual(
            ctx.outputs.assert(Constants.Epoch),
            ctx.outputs.assert(Constants.SecondEpoch)
          )
          Assert.strictEqual(
            ctx.outputs.assert(Constants.Request),
            ctx.outputs.assert(Constants.SecondRequest)
          )
          // A relay's LIQ_YIELD report may share the envelope; only the syndications are ordered here.
          const block = (await ctx.wire.getInfo()).head_block_num,
            envelope = await SyndicationScenario.readEnvelope(
              ctx,
              Constants.Epoch
            ),
            syndications = (
              await WireSyndicationTool.readItems(
                ctx,
                SyndicationScenario.Chain,
                SyndicationScenario.Token,
                ctx.outputs.assert(Constants.Epoch)
              )
            ).filter(item =>
              matchesProtoEnum(
                item.kind,
                SysioSyndItemKind,
                SysioSyndItemKind.SYNDICATION
              )
            )
          Assert.strictEqual(BigInt(envelope.synd_total), Constants.Intake)
          // No item, a yield included, releases before the envelope is bonded.
          Assert.strictEqual(BigInt(envelope.released), 0n)
          Assert.strictEqual(syndications.length, 2)
          Assert.strictEqual(
            syndications[0].pubkey,
            SyndicationScenario.publicKey(ctx, Constants.UserA)
          )
          Assert.strictEqual(
            syndications[1].pubkey,
            SyndicationScenario.publicKey(ctx, Constants.UserB)
          )
          Assert.ok(BigInt(syndications[0].id) < BigInt(syndications[1].id))
          ctx.outputs.set(Constants.IntakeBlock, block)
        }
      )
    )
    WireSyndicationTool.planBondEnvelope(
      cluster,
      "BondBurst",
      "bond both arrivals together",
      SyndicationScenario.VerifyOptions,
      SyndicationScenario.Bonder,
      SyndicationScenario.Chain,
      SyndicationScenario.Token,
      Constants.Epoch
    )
    ClusterBuildPhase.create(
      cluster,
      "InitialBurst",
      "Release one full burst in arrival order"
    ).push(
      SyndicationScenario.planCrank(
        Actor.User,
        "first-crank",
        "advance the syndication queue",
        SyndicationScenario.WriteOptions
      ),
      verifyStep(
        Actor.Sysio,
        "first-burst-exact",
        "the first release transaction takes one full burst, all to A",
        async ctx => {
          // A closeenv runs the queue inline, so the first release may precede this crank and more may follow it.
          const [first] = await readBurstReleases(
            ctx,
            ctx.outputs.assert(Constants.IntakeBlock) + 1,
            (await ctx.wire.getInfo()).last_irreversible_block_num
          )
          Assert.ok(first, "the first crank must release")
          // The intake exceeds a burst, so a release of exactly one burst found the bucket full.
          Assert.strictEqual(grossOf(first), Constants.Burst)
          Assert.deepStrictEqual(
            first.receipts.map(receipt => [
              receipt.recipient,
              BigInt(receipt.net)
            ]),
            [[Constants.UserA.account, Constants.Burst]],
            "the first burst must credit A alone"
          )
          ctx.outputs.set(Constants.FirstBurst, first)
        }
      )
    )
    ClusterBuildPhase.create(
      cluster,
      "Refill",
      "Release min(R x elapsed seconds, B) after the bucket lazily refills"
    ).push(
      verifyStep(
        Actor.Sysio,
        "wait-refill",
        "let at least one second pass since the first bucket tick",
        async ctx =>
          waitPastTick(
            ctx,
            ctx.outputs.assert(Constants.FirstBurst).lastRefill,
            1,
            ProtocolTiming.SingleHopBudgetMs
          ),
        SyndicationScenario.VerifyOptions
      ),
      SyndicationScenario.planCrank(
        Actor.User,
        "refill-crank",
        "advance the syndication queue",
        SyndicationScenario.WriteOptions
      ),
      verifyStep(
        Actor.Sysio,
        "refill-exact",
        "each release since the first burst takes its own tick's capped refill; bucket, envelope and arrival-order balances match the replay",
        async ctx => {
          const first = ctx.outputs.assert(Constants.FirstBurst),
            { snapshot, releases } = await readFinalizedBurst(ctx, first)
          assertReplayed(snapshot, replayReleases(first, releases))
          ctx.outputs.set(Constants.RefillBucket, snapshot.bucket)
        },
        Constants.ReplayVerifyOptions
      ),
      verifyStep(
        Actor.Sysio,
        "wait-full-refill",
        "wait long enough to refill a whole burst",
        async ctx =>
          waitPastTick(
            ctx,
            ctx.outputs.assert(Constants.RefillBucket).last_refill,
            Constants.FullRefillSec,
            Constants.FullRefillBudgetMs
          ),
        {
          timeoutMs:
            Constants.FullRefillBudgetMs + ProtocolTiming.PollDeadlineBufferMs
        }
      ),
      // A closeenv runs the queue inline, so it may release some or all of the rest before this crank.
      SyndicationScenario.planCrank(
        Actor.User,
        "finish-burst",
        "advance the syndication queue",
        SyndicationScenario.WriteOptions
      ),
      verifyStep(
        Actor.Sysio,
        "burst-drained",
        "each release since the first burst takes its own transaction's capped refill, completing both users",
        async ctx => {
          const first = ctx.outputs.assert(Constants.FirstBurst),
            { snapshot, releases } = await readFinalizedBurst(ctx, first),
            replayed = replayReleases(first, releases)
          Assert.strictEqual(
            replayed.released,
            Constants.Intake,
            "the traced releases must complete the intake"
          )
          assertReplayed(snapshot, replayed)
        },
        Constants.ReplayVerifyOptions
      )
    )
    ClusterBuildPhase.create(
      cluster,
      "DesyndicationBudget",
      "A redemption above budget is refused; one within it is queued"
    ).push(
      verifyStep(
        Actor.User,
        "snapshot-redemption",
        "record balance, supply and outstanding returns",
        async ctx => {
          const { rows, more } = await ctx.wire
            .getSysioContract(SysioContractName.synd)
            .tables.returns.query({ limit: SyndicationScenario.QueryLimit })
          Assert.ok(!more)
          ctx.outputs.set(Constants.BeforeDesyndication, {
            balance: await SyndicationScenario.readBalance(
              ctx,
              Constants.UserA.account
            ),
            supply: assetUnits(
              (
                await WireSyndicationTool.readShadowStat(
                  ctx,
                  SyndicationScenario.Token
                )
              ).supply
            ),
            returns: rows.length
          })
        }
      ),
      SyndicationRateLimitSteps.planRefusedDesyndication(
        Actor.User,
        "over-budget",
        "try to redeem more than a full bucket",
        SyndicationScenario.WriteOptions
      ),
      verifyStep(
        Actor.User,
        "over-budget-refused",
        "budget refusal changed neither balance nor supply nor outbound queue",
        async ctx => {
          const before = ctx.outputs.assert(Constants.BeforeDesyndication),
            { rows } = await ctx.wire
              .getSysioContract(SysioContractName.synd)
              .tables.returns.query({ limit: SyndicationScenario.QueryLimit })
          Assert.match(
            ctx.outputs.assert(Constants.Refusal),
            /desyndication exceeds the current budget/
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserA.account),
            before.balance
          )
          Assert.strictEqual(
            assetUnits(
              (
                await WireSyndicationTool.readShadowStat(
                  ctx,
                  SyndicationScenario.Token
                )
              ).supply
            ),
            before.supply
          )
          Assert.strictEqual(rows.length, before.returns)
        }
      ),
      verifyStep(
        Actor.User,
        "snapshot-return-wallet",
        "record external balance before the accepted return",
        async ctx => {
          ctx.outputs.set(
            Constants.ExternalBalanceBefore,
            await SolanaLiqSyndicationTool.readLiqsolBalance(
              ctx,
              Constants.UserA.keypairName
            )
          )
        }
      ),
      Steps.contracts.sysio.synd.planDesyndicate(
        Actor.User,
        "within-budget",
        "redeem within the available level",
        SyndicationScenario.WriteOptions,
        {
          holder: Constants.UserA.account,
          quantity: SyndicationScenario.quantity(Constants.DesyndicationAmount)
        }
      ),
      verifyStep(
        Actor.User,
        "within-budget-queued",
        "exact debit, burn and outstanding return prove accepted queued redemption",
        async ctx => {
          const before = ctx.outputs.assert(Constants.BeforeDesyndication),
            { rows, more } = await ctx.wire
              .getSysioContract(SysioContractName.synd)
              .tables.returns.query({
                limit: SyndicationScenario.QueryLimit
              }),
            bucket = await WireSyndicationTool.readBucket(
              ctx,
              SyndicationScenario.Chain,
              SyndicationScenario.Token,
              SysioSyndBucketDirection.DESYNDICATION
            )
          Assert.ok(!more)
          Assert.strictEqual(rows.length, before.returns + 1)
          Assert.strictEqual(
            BigInt(rows[rows.length - 1].amount),
            Constants.DesyndicationNet
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserA.account),
            before.balance - Constants.DesyndicationAmount
          )
          Assert.strictEqual(
            assetUnits(
              (
                await WireSyndicationTool.readShadowStat(
                  ctx,
                  SyndicationScenario.Token
                )
              ).supply
            ),
            before.supply - Constants.DesyndicationNet
          )
          Assert.strictEqual(
            rows[rows.length - 1].holder,
            Constants.UserA.account
          )
          Assert.strictEqual(
            rows[rows.length - 1].token_code,
            SyndicationScenario.Token
          )
          Assert.strictEqual(
            BigInt(bucket.level),
            Constants.DesyndicationBurst - Constants.DesyndicationAmount
          )
        }
      )
    )
    WireSyndicationTool.planApproveAndClaim(
      cluster,
      "ApproveBurst",
      "approve and return the shared bond",
      SyndicationScenario.VerifyOptions,
      SyndicationScenario.Bonder,
      Constants.Request
    )
    ClusterBuildPhase.create(
      cluster,
      "VerifyExternalReturn",
      "Complete the accepted redemption at its destination"
    ).push(
      verifyStep(
        Actor.SolanaOutpost,
        "return-in-wallet",
        "the external wallet receives the exact desyndicated amount",
        async ctx => {
          await pollUntil(
            "external redemption settled",
            async () =>
              (await SolanaLiqSyndicationTool.readLiqsolBalance(
                ctx,
                Constants.UserA.keypairName
              )) ===
              ctx.outputs.assert(Constants.ExternalBalanceBefore) +
                Constants.DesyndicationNet,
            ProtocolTiming.SingleHopBudgetMs,
            SyndicationScenario.PollMs
          )
        },
        SyndicationScenario.VerifyOptions
      )
    )
    this.planFinish(cluster)
  }
}
