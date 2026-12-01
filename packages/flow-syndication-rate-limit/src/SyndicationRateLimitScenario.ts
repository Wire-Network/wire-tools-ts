import Assert from "node:assert"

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
  pollUntil,
  slugValue,
  verifyStep,
  WireClient,
  type ClusterBuild,
  type ClusterBuildContext,
  type ClusterBuildOptions
} from "@wireio/cluster-tool"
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

/** Verify tick_bucket's capped per-second refill, less this crank's release. */
function assertBucketRefill(
  previous: SysioContracts.SysioSyndBucketRowType,
  current: SysioContracts.SysioSyndBucketRowType,
  released: bigint
): void {
  const elapsed = elapsedSeconds(previous.last_refill, current.last_refill),
    capacity = refilled(BigInt(previous.level), elapsed)
  Assert.ok(elapsed >= 0n, "bucket refill time must not regress")
  Assert.ok(released >= 0n && released <= capacity)
  Assert.strictEqual(BigInt(current.level), capacity - released)
}

/** One transaction's release from the burst bucket. */
interface BurstRelease {
  /** Its block time in whole seconds: the `last_refill` its bucket tick stamps. */
  readonly lastRefill: SysioContracts.SysioSyndBucketRowType["last_refill"]
  /** The gross it released, over every item. */
  readonly gross: bigint
}

/** The burst bucket and the envelope's cumulative release, as a release left them. */
interface BurstState {
  /** Bucket level. */
  readonly level: bigint
  /** Bucket tick. */
  readonly lastRefill: SysioContracts.SysioSyndBucketRowType["last_refill"]
  /** Cumulative amount released from the envelope. */
  readonly released: bigint
}

/**
 * Every transaction in blocks `first` through `last` that released from `bucket`'s pair, read from the
 * trace API with its `logrelease` receipts summed: the crank or `closeenv` that ticked the bucket.
 */
async function readBurstReleases(
  ctx: ClusterBuildContext,
  bucket: SysioContracts.SysioSyndBucketRowType,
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
          lastRefill: WireClient.toChainSeconds(transaction.block_time),
          gross: receipts
            .filter(
              receipt =>
                slugValue(receipt.chain_code) ===
                  slugValue(bucket.chain_code) &&
                slugValue(receipt.token_code) === slugValue(bucket.token_code)
            )
            .reduce((sum, receipt) => sum + BigInt(receipt.gross), 0n)
        }
      }
    )
  return releases.filter(release => release.gross > 0n)
}

/**
 * Replay `releases` from the state the partial refill left: each ticks the bucket at its transaction's
 * second, refilling from the previous tick up to the burst, and takes exactly the remaining intake up to
 * that capacity. A release at or before the partial refill's tick is already in that read; the partial
 * refill emptied the bucket, so any later release ticks a later second.
 */
function replayReleases(
  refill: BurstState,
  releases: readonly BurstRelease[]
): BurstState {
  return releases
    .filter(
      release => elapsedSeconds(refill.lastRefill, release.lastRefill) > 0n
    )
    .reduce((state, release) => {
      const capacity = refilled(
          state.level,
          elapsedSeconds(state.lastRefill, release.lastRefill)
        ),
        remaining = Constants.Intake - state.released
      Assert.strictEqual(
        release.gross,
        remaining < capacity ? remaining : capacity,
        `the release at ${release.lastRefill} must take the remaining intake up to the refilled capacity ${capacity}`
      )
      return {
        level: capacity - release.gross,
        lastRefill: release.lastRefill,
        released: state.released + release.gross
      }
    }, refill)
}

/** Wait until the chain head is `seconds` past a bucket's last tick, so the next crank refills them. */
async function waitPastTick(
  ctx: ClusterBuildContext,
  bucket: SysioContracts.SysioSyndBucketRowType,
  seconds: number,
  timeoutMs: number
): Promise<void> {
  const target =
    WireClient.chainTimeMs(bucket.last_refill) +
    seconds * ProtocolTiming.MsPerSecond
  await pollUntil(
    `chain head ${seconds}s past the bucket's last tick`,
    async () =>
      WireClient.chainTimeMs((await ctx.wire.getInfo()).head_block_time) >=
      target,
    timeoutMs,
    SyndicationScenario.PollMs
  )
}

/**
 * What the scenario envelope released to its syndications: its `released` less the yield a relay's
 * `LIQ_YIELD` report added. A yield item releases whole (no bucket tick, no `logrelease`) and is erased,
 * so the released yield is `yield_total` less what the yield items still hold.
 */
async function readSyndicationReleased(
  ctx: ClusterBuildContext
): Promise<bigint> {
  const envelope = await SyndicationScenario.readEnvelope(ctx, Constants.Epoch),
    heldYield = (
      await WireSyndicationTool.readItems(
        ctx,
        SyndicationScenario.Chain,
        SyndicationScenario.Token,
        ctx.outputs.assert(Constants.Epoch)
      )
    )
      .filter(item =>
        matchesProtoEnum(item.kind, SysioSyndItemKind, SysioSyndItemKind.YIELD)
      )
      .reduce((sum, item) => sum + BigInt(item.remaining), 0n)
  return (
    BigInt(envelope.released) - (BigInt(envelope.yield_total) - heldYield)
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
        "both ordered syndication items share one request, syndicating exactly the intake",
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
          const envelope = await SyndicationScenario.readEnvelope(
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
        "A receives B, B receives zero, bucket is empty",
        async ctx => {
          const bucket = await WireSyndicationTool.readBucket(
            ctx,
            SyndicationScenario.Chain,
            SyndicationScenario.Token,
            SysioSyndBucketDirection.SYNDICATION
          )
          Assert.strictEqual(BigInt(bucket.level), 0n)
          Assert.strictEqual(
            await readSyndicationReleased(ctx),
            Constants.Burst
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserA.account),
            Constants.Burst
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserB.account),
            0n
          )
          ctx.outputs.set(Constants.FirstBucket, bucket)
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
            ctx.outputs.assert(Constants.FirstBucket),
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
        "actual elapsed seconds determine the exact tranche and arrival-order balances",
        async ctx => {
          const refillBlock = (await ctx.wire.getInfo()).head_block_num,
            bucket = await WireSyndicationTool.readBucket(
              ctx,
              SyndicationScenario.Chain,
              SyndicationScenario.Token,
              SysioSyndBucketDirection.SYNDICATION
            ),
            elapsed = elapsedSeconds(
              ctx.outputs.assert(Constants.FirstBucket).last_refill,
              bucket.last_refill
            ),
            available = elapsed * Constants.Refill,
            released =
              available < Constants.Burst ? available : Constants.Burst,
            toA = released < Constants.Overflow ? released : Constants.Overflow
          Assert.ok(elapsed > 0n)
          Assert.ok(
            Constants.Burst + released < Constants.Intake,
            "the refill crank must leave work for the final crank"
          )
          Assert.strictEqual(
            await readSyndicationReleased(ctx),
            Constants.Burst + released
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserA.account),
            Constants.Burst + toA
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserB.account),
            released - toA
          )
          assertBucketRefill(
            ctx.outputs.assert(Constants.FirstBucket),
            bucket,
            released
          )
          ctx.outputs.set(Constants.RefillBucket, bucket)
          ctx.outputs.set(Constants.RefillReleased, Constants.Burst + released)
          ctx.outputs.set(Constants.RefillBlock, refillBlock)
        }
      ),
      verifyStep(
        Actor.Sysio,
        "wait-full-refill",
        "wait long enough to refill a whole burst",
        async ctx =>
          waitPastTick(
            ctx,
            ctx.outputs.assert(Constants.RefillBucket),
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
        "each release since the partial refill takes its own transaction's capped refill, completing both users",
        async ctx => {
          const previous = ctx.outputs.assert(Constants.RefillBucket),
            bucket = await WireSyndicationTool.readBucket(
              ctx,
              SyndicationScenario.Chain,
              SyndicationScenario.Token,
              SysioSyndBucketDirection.SYNDICATION
            ),
            replayed = replayReleases(
              {
                level: BigInt(previous.level),
                lastRefill: previous.last_refill,
                released: ctx.outputs.assert(Constants.RefillReleased)
              },
              await readBurstReleases(
                ctx,
                bucket,
                ctx.outputs.assert(Constants.RefillBlock) + 1,
                (await ctx.wire.getInfo()).last_irreversible_block_num
              )
            )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserA.account),
            Constants.AmountA
          )
          Assert.strictEqual(
            await SyndicationScenario.readBalance(ctx, Constants.UserB.account),
            Constants.AmountB
          )
          Assert.strictEqual(
            await readSyndicationReleased(ctx),
            Constants.Intake
          )
          Assert.strictEqual(
            replayed.released,
            Constants.Intake,
            "the traced releases must complete the intake"
          )
          Assert.strictEqual(BigInt(bucket.level), replayed.level)
          Assert.strictEqual(
            elapsedSeconds(replayed.lastRefill, bucket.last_refill),
            0n,
            "the bucket's last refill must be the last traced release's tick"
          )
        }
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
