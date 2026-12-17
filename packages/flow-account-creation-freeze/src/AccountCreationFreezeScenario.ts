import Assert from "node:assert"
import { SysioContracts } from "@wireio/sdk-core"
import {
  ClusterBuildPhase,
  FlowScenario,
  Report,
  Steps,
  verifyStep,
  WireNodeOwnerTool,
  WireSyndicationTool,
  type ClusterBuild,
  type ClusterBuildContext,
  type ClusterBuildOptions,
  type ClusterBuildStepOptions
} from "@wireio/cluster-tool"
import { AccountCreationFreezeScenarioConstants as Constants } from "./AccountCreationFreezeScenarioConstants.js"

const { SysioContractName } = SysioContracts
const { Actor } = Report
const { andon: AndonSteps, roa: RoaSteps } = Steps.contracts.sysio

/**
 * The account-creation Andon cord, end to end: two tier-1 owners sponsor
 * `newuser` accounts until the rate window reaches its threshold, which pulls
 * the account-creation cord inline. Further `newuser` calls are refused while
 * governance `newnameduser` still creates accounts; a delegate of sysio.andon@clear clears
 * the cord, which restarts the window, then pulls and clears it by hand. The
 * custody cord stays clear throughout.
 */
export class AccountCreationFreezeScenario extends FlowScenario {
  readonly name = "flow-account-creation-freeze"
  readonly description =
    "sysio.roa::newuser rate trips the account-creation Andon cord; newuser is refused, newnameduser is exempt, a delegate of sysio.andon@clear clears, restarts the window and pulls by hand"

  override readonly defaults: ClusterBuildOptions = {
    epochDurationSec: Constants.EpochDurationSec,
    producerCount: Constants.ProducerCount,
    batchOperatorCount: Constants.BatchOperatorCount,
    underwriterCount: Constants.UnderwriterCount
  }

  plan(cluster: ClusterBuild): void {
    const stepOptions: ClusterBuildStepOptions = {
      timeoutMs: Constants.StepTimeoutMs
    }

    // ── 1. Two tier-1 owners: create each account, register it at tier 1 ──
    AccountCreationFreezeScenario.planOwner(cluster, stepOptions, Constants.OwnerA)
    AccountCreationFreezeScenario.planOwner(cluster, stepOptions, Constants.OwnerB)

    // ── 2. Governance sets the trip rate ──
    ClusterBuildPhase.create(
      cluster,
      "AccountRate",
      `Governance sets the account-creation trip rate to ${Constants.Threshold} accounts per ${Constants.WindowSec} s`
    ).push(
      verifyStep(
        Actor.Sysio,
        "record-baseline-clears",
        "the account-creation cord is clear; record its clear count",
        AccountCreationFreezeScenario.recordBaselineClears,
        stepOptions
      ),
      RoaSteps.planSetacctrate(
        Actor.Sysio,
        "set-account-rate",
        `sysio.roa::setacctrate threshold ${Constants.Threshold}, window ${Constants.WindowSec} s`,
        stepOptions,
        { threshold: Constants.Threshold, window_sec: Constants.WindowSec }
      ),
      verifyStep(
        Actor.Sysio,
        "account-rate-configured",
        "acctratecfg holds the threshold and the window",
        AccountCreationFreezeScenario.verifyRateConfigured,
        stepOptions
      )
    )

    // ── 3. Both owners sponsor accounts up to the threshold; the last one pulls the cord ──
    ClusterBuildPhase.create(
      cluster,
      "AutomaticTrip",
      `The newuser call that brings the window to ${Constants.Threshold} pulls the account-creation cord`
    ).push(
      RoaSteps.planNewuser(
        Actor.User,
        "newuser-owner-a-first",
        `${Constants.OwnerA} sponsors an account (nonce ${Constants.FirstNonce})`,
        stepOptions,
        AccountCreationFreezeScenario.newuserData(Constants.OwnerA, Constants.FirstNonce)
      ),
      RoaSteps.planNewuser(
        Actor.User,
        "newuser-owner-b",
        `${Constants.OwnerB} sponsors an account (nonce ${Constants.SecondNonce})`,
        stepOptions,
        AccountCreationFreezeScenario.newuserData(Constants.OwnerB, Constants.SecondNonce)
      ),
      verifyStep(
        Actor.Sysio,
        "below-threshold",
        `${Constants.BelowThreshold} accounts counted; the cord is still clear`,
        AccountCreationFreezeScenario.verifyBelowThreshold,
        stepOptions
      ),
      RoaSteps.planNewuser(
        Actor.User,
        "newuser-owner-a-trip",
        `${Constants.OwnerA} sponsors the account that reaches the threshold (nonce ${Constants.TripNonce})`,
        stepOptions,
        AccountCreationFreezeScenario.newuserData(Constants.OwnerA, Constants.TripNonce)
      ),
      verifyStep(
        Actor.Sysio,
        "trip-accounts-created",
        "each of the three newuser calls recorded its sponsor row and created its account",
        AccountCreationFreezeScenario.verifyTripAccountsCreated,
        stepOptions
      ),
      verifyStep(
        Actor.Sysio,
        "cord-pulled-by-rate",
        "the account-creation cord is pulled with the rate reason; the custody cord stays clear",
        AccountCreationFreezeScenario.verifyAutomaticTrip,
        stepOptions
      )
    )

    // ── 4. While pulled, newuser is refused ──
    ClusterBuildPhase.create(
      cluster,
      "Refusal",
      "newuser is refused while the account-creation cord is pulled"
    ).push(
      verifyStep(
        Actor.User,
        "newuser-refused-after-trip",
        `${Constants.OwnerB}'s newuser (nonce ${Constants.RefusedAfterTripNonce}) is refused and writes no sponsor row`,
        ctx =>
          AccountCreationFreezeScenario.assertNewuserRefused(
            ctx,
            Constants.OwnerB,
            Constants.RefusedAfterTripNonce
          ),
        stepOptions
      )
    )

    // ── 5. Governance account creation is exempt from the cord and the count ──
    ClusterBuildPhase.create(
      cluster,
      "ExemptPath",
      "Governance newnameduser creates an account while the cord is pulled, uncounted"
    ).push(
      RoaSteps.planNewnameduser(
        Actor.Sysio,
        "newnameduser-while-pulled",
        `sysio.roa::newnameduser ${Constants.ExemptAccount} at tier ${Constants.ExemptTier}`,
        stepOptions,
        {
          account: Constants.ExemptAccount,
          pubkey: Constants.DEV_K1_PUBLIC_KEY,
          tier: Constants.ExemptTier
        }
      ),
      verifyStep(
        Actor.Sysio,
        "exempt-account-created",
        "the account exists; the window count and the pulled cord are unchanged",
        AccountCreationFreezeScenario.verifyExemptAccount,
        stepOptions
      )
    )

    // ── 6. A delegate of sysio.andon@clear clears the cord ──
    ClusterBuildPhase.create(
      cluster,
      "PanicClear",
      "A delegate of sysio.andon@clear clears the account-creation cord"
    ).push(
      AndonSteps.planClearacct(
        Actor.Sysio,
        "clear-after-trip",
        "sysio.andon::clearacct with the review note",
        stepOptions,
        { note: Constants.FirstClearNote }
      ),
      verifyStep(
        Actor.Sysio,
        "cleared-after-trip",
        "the cord is clear, its clear count advanced by one, its reason is the note",
        ctx =>
          AccountCreationFreezeScenario.verifyCleared(ctx, 1, Constants.FirstClearNote),
        stepOptions
      )
    )

    // ── 7. The clear restarts the window: one newuser counts alone ──
    ClusterBuildPhase.create(
      cluster,
      "WindowRestart",
      "After a clear, newuser counts in a new window and does not pull the cord"
    ).push(
      RoaSteps.planNewuser(
        Actor.User,
        "newuser-after-clear",
        `${Constants.OwnerB} sponsors an account (nonce ${Constants.RestartNonce})`,
        stepOptions,
        AccountCreationFreezeScenario.newuserData(Constants.OwnerB, Constants.RestartNonce)
      ),
      verifyStep(
        Actor.Sysio,
        "window-restarted",
        `the account is created; the window holds ${Constants.AfterRestart} account and the cord stays clear`,
        AccountCreationFreezeScenario.verifyWindowRestarted,
        stepOptions
      )
    )

    // ── 8. A delegate of sysio.andon@pull pulls by hand, newuser is refused, then the cord clears again ──
    ClusterBuildPhase.create(
      cluster,
      "ManualPull",
      "A delegate of sysio.andon@pull pulls the account-creation cord by hand; newuser is refused until it clears"
    ).push(
      AndonSteps.planPullacct(
        Actor.Sysio,
        "pull-by-hand",
        "sysio.andon::pullacct with the drill reason",
        stepOptions,
        { reason: Constants.ManualPullReason }
      ),
      verifyStep(
        Actor.Sysio,
        "cord-pulled-by-hand",
        "the account-creation cord is pulled with the drill reason; the custody cord stays clear",
        AccountCreationFreezeScenario.verifyManualPull,
        stepOptions
      ),
      verifyStep(
        Actor.User,
        "newuser-refused-after-pull",
        `${Constants.OwnerA}'s newuser (nonce ${Constants.RefusedAfterPullNonce}) is refused and writes no sponsor row`,
        ctx =>
          AccountCreationFreezeScenario.assertNewuserRefused(
            ctx,
            Constants.OwnerA,
            Constants.RefusedAfterPullNonce
          ),
        stepOptions
      ),
      AndonSteps.planClearacct(
        Actor.Sysio,
        "clear-after-pull",
        "sysio.andon::clearacct with the drill-over note",
        stepOptions,
        { note: Constants.SecondClearNote }
      ),
      verifyStep(
        Actor.Sysio,
        "cleared-after-pull",
        "the cord is clear, its clear count advanced by two, its reason is the note",
        ctx =>
          AccountCreationFreezeScenario.verifyCleared(ctx, 2, Constants.SecondClearNote),
        stepOptions
      )
    )
  }
}

/** Phases, reads and assertions of {@link AccountCreationFreezeScenario}. */
export namespace AccountCreationFreezeScenario {
  /**
   * Plan one owner's phase: create the account under the dev key, register it
   * at tier 1 with `sysio.roa::forcereg`, then verify the registration.
   *
   * @param cluster - The build the phase registers on.
   * @param stepOptions - Step option overrides.
   * @param owner - The owner account.
   * @returns The phase.
   */
  export function planOwner(
    cluster: ClusterBuild,
    stepOptions: ClusterBuildStepOptions,
    owner: string
  ): ClusterBuildPhase<ClusterBuildContext> {
    return ClusterBuildPhase.create(
      cluster,
      `Owner-${owner}`,
      `Create ${owner} and register it as a tier-1 node owner`
    ).push(
      Steps.account.planCreateKeyed(
        Actor.User,
        `create-${owner}`,
        `create ${owner} under the dev key`,
        stepOptions,
        owner,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      RoaSteps.planForcereg(
        Actor.Sysio,
        `forcereg-${owner}`,
        `sysio.roa::forcereg ${owner} at tier ${Constants.OwnerTier}`,
        stepOptions,
        { owner, tier: Constants.OwnerTier }
      ),
      verifyStep(
        Actor.Sysio,
        `registered-${owner}`,
        `${owner} is a tier-${Constants.OwnerTier} node owner`,
        ctx => assertTierOneOwner(ctx, owner),
        stepOptions
      )
    )
  }

  /**
   * The `sysio.roa::newuser` data for `creator` and `nonce`, keyed by the dev key.
   *
   * @param creator - The sponsoring tier-1 owner.
   * @param nonce - A nonce unique to the creator.
   * @returns The action data.
   */
  export function newuserData(
    creator: string,
    nonce: string
  ): SysioContracts.SysioRoaNewuserAction {
    return { creator, nonce, pubkey: Constants.DEV_K1_PUBLIC_KEY }
  }

  /**
   * The reason `sysio.roa::newuser` pulls the account-creation cord with.
   *
   * @param created - Accounts counted in the window.
   * @param windowSec - The window length.
   * @param threshold - The configured threshold.
   * @returns The reason text.
   */
  export function tripReason(
    created: number,
    windowSec: number,
    threshold: number
  ): string {
    return `account creation rate reached ${created} newuser accounts in ${windowSec} s (threshold ${threshold})`
  }

  /**
   * The account-creation cord's clear count; an absent row has never been cleared.
   *
   * @param cord - The `acctcord` row, absent before the cord is first written.
   * @returns The clear count.
   */
  export function clearsOf(cord: SysioContracts.SysioAndonAccountCordStateType): number {
    return cord == null ? 0 : Number(cord.clears)
  }

  /**
   * Accounts counted in the rate window; an absent row has counted none.
   *
   * @param window - The `acctrate` row, absent before the first counted `newuser`.
   * @returns The sum of the window's buckets.
   */
  export function createdInWindow(
    window: SysioContracts.SysioRoaAccountRateWindowType
  ): number {
    return (window?.counts ?? []).reduce<number>(
      (total, count) => total + Number(count),
      0
    )
  }

  /**
   * READ the `sysio.andon::acctcord` singleton; absent until the cord is first pulled.
   *
   * @param ctx - The build context.
   * @returns The row, or `undefined` when absent.
   */
  export async function readAccountCord(
    ctx: ClusterBuildContext
  ): Promise<SysioContracts.SysioAndonAccountCordStateType> {
    const { rows } = await ctx.wire
      .getSysioContract(SysioContractName.andon)
      .tables.acctcord.query({ limit: Constants.SingletonRowLimit })
    return rows[0]
  }

  /**
   * READ the `sysio.roa::acctratecfg` singleton.
   *
   * @param ctx - The build context.
   * @returns The row, or `undefined` when never set.
   */
  export async function readAccountRateConfig(
    ctx: ClusterBuildContext
  ): Promise<SysioContracts.SysioRoaAccountRateConfigType> {
    const { rows } = await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .tables.acctratecfg.query({ limit: Constants.SingletonRowLimit })
    return rows[0]
  }

  /**
   * READ the `sysio.roa::acctrate` singleton — the sliding window's buckets.
   *
   * @param ctx - The build context.
   * @returns The row, or `undefined` before the first counted `newuser`.
   */
  export async function readAccountRateWindow(
    ctx: ClusterBuildContext
  ): Promise<SysioContracts.SysioRoaAccountRateWindowType> {
    const { rows } = await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .tables.acctrate.query({ limit: Constants.SingletonRowLimit })
    return rows[0]
  }

  /**
   * READ `creator`'s `sysio.roa::sponsors` row for `nonce`.
   *
   * @param ctx - The build context.
   * @param creator - The sponsoring owner (the table scope).
   * @param nonce - The sponsorship nonce.
   * @returns The row, or `undefined` when the nonce was never sponsored.
   */
  export async function readSponsor(
    ctx: ClusterBuildContext,
    creator: string,
    nonce: string
  ): Promise<SysioContracts.SysioRoaSponsorType> {
    const rows = await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .tables.sponsors.queryAll({ scope: creator })
    return rows.find(row => String(row.nonce) === nonce)
  }

  /**
   * Assert `account` exists on WIRE.
   *
   * @param ctx - The build context.
   * @param account - The account.
   */
  export async function assertAccountExists(
    ctx: ClusterBuildContext,
    account: string
  ): Promise<void> {
    const { account_name: accountName } =
      await ctx.wire.api.v1.chain.get_account(account)
    Assert.strictEqual(String(accountName), account, `account ${account} must exist`)
  }

  /**
   * Assert `owner` is registered as a tier-1 node owner.
   *
   * @param ctx - The build context.
   * @param owner - The owner account.
   */
  export async function assertTierOneOwner(
    ctx: ClusterBuildContext,
    owner: string
  ): Promise<void> {
    const registration = await WireNodeOwnerTool.readNodeOwner(ctx.wire, owner)
    Assert.ok(registration != null, `missing nodeowners row for ${owner}`)
    Assert.strictEqual(
      Number(registration.tier),
      Constants.OwnerTier,
      `${owner} must be registered at tier ${Constants.OwnerTier}`
    )
  }

  /**
   * Assert `creator`'s sponsorship under `nonce` recorded a sub-account named
   * `<creator>.<generated>` and that the account exists.
   *
   * @param ctx - The build context.
   * @param creator - The sponsoring owner.
   * @param nonce - The sponsorship nonce.
   */
  export async function assertSponsoredAccount(
    ctx: ClusterBuildContext,
    creator: string,
    nonce: string
  ): Promise<void> {
    const sponsor = await readSponsor(ctx, creator, nonce)
    Assert.ok(sponsor != null, `missing sponsors row for ${creator} nonce ${nonce}`)
    const username = String(sponsor.username)
    Assert.ok(
      username.startsWith(`${creator}.`),
      `sponsored account ${username} must be named under ${creator}.`
    )
    await assertAccountExists(ctx, username)
  }

  /**
   * Verify — the account-creation cord is clear before the scenario writes,
   * and store its clear count under {@link Constants.BaselineClearsKey}.
   *
   * @param ctx - The build context.
   */
  export async function recordBaselineClears(ctx: ClusterBuildContext): Promise<void> {
    const cord = await readAccountCord(ctx)
    Assert.ok(!cord?.pulled, "the account-creation cord must be clear before the scenario")
    ctx.outputs.set(Constants.BaselineClearsKey, clearsOf(cord))
  }

  /**
   * Verify — `acctratecfg` holds the configured threshold and window.
   *
   * @param ctx - The build context.
   */
  export async function verifyRateConfigured(ctx: ClusterBuildContext): Promise<void> {
    const config = await readAccountRateConfig(ctx)
    Assert.ok(config != null, "acctratecfg must be set")
    Assert.strictEqual(Number(config.threshold), Constants.Threshold, "threshold")
    Assert.strictEqual(Number(config.window_sec), Constants.WindowSec, "window_sec")
  }

  /**
   * Verify — two accounts counted and the cord still clear.
   *
   * @param ctx - The build context.
   */
  export async function verifyBelowThreshold(ctx: ClusterBuildContext): Promise<void> {
    const [cord, window] = await Promise.all([
      readAccountCord(ctx),
      readAccountRateWindow(ctx)
    ])
    Assert.ok(!cord?.pulled, "the cord must stay clear below the threshold")
    Assert.strictEqual(
      createdInWindow(window),
      Constants.BelowThreshold,
      `the window must count ${Constants.BelowThreshold} accounts`
    )
  }

  /**
   * Verify — each trip sponsorship has its sponsor row and its account.
   *
   * @param ctx - The build context.
   */
  export async function verifyTripAccountsCreated(ctx: ClusterBuildContext): Promise<void> {
    await assertSponsoredAccount(ctx, Constants.OwnerA, Constants.FirstNonce)
    await assertSponsoredAccount(ctx, Constants.OwnerB, Constants.SecondNonce)
    await assertSponsoredAccount(ctx, Constants.OwnerA, Constants.TripNonce)
  }

  /**
   * Assert the custody cord (`sysio.andon::cord`) is clear: the account-creation
   * cord is independent of it.
   *
   * @param ctx - The build context.
   */
  export async function assertCustodyCordClear(ctx: ClusterBuildContext): Promise<void> {
    const custody = await WireSyndicationTool.readCord(ctx)
    Assert.ok(!custody?.pulled, "the custody cord must stay clear")
  }

  /**
   * Verify — the rate pulled the account-creation cord with the contract's
   * reason, without a clear, and the custody cord stayed clear.
   *
   * @param ctx - The build context.
   */
  export async function verifyAutomaticTrip(ctx: ClusterBuildContext): Promise<void> {
    const cord = await readAccountCord(ctx)
    Assert.ok(cord?.pulled, "the account-creation cord must be pulled")
    Assert.strictEqual(
      cord.reason,
      tripReason(Constants.Threshold, Constants.WindowSec, Constants.Threshold),
      "pull reason"
    )
    Assert.strictEqual(
      clearsOf(cord),
      ctx.outputs.assert(Constants.BaselineClearsKey),
      "a pull must not change the clear count"
    )
    await assertCustodyCordClear(ctx)
  }

  /**
   * Verify — `creator`'s `newuser` under `nonce` is refused with the frozen
   * message and writes no sponsor row.
   *
   * @param ctx - The build context.
   * @param creator - The sponsoring owner.
   * @param nonce - The refused nonce.
   */
  export async function assertNewuserRefused(
    ctx: ClusterBuildContext,
    creator: string,
    nonce: string
  ): Promise<void> {
    await Assert.rejects(
      ctx.wire.invokeTransaction(
        RoaSteps.newuserAction(ctx.wire, newuserData(creator, nonce))
      ),
      Constants.FrozenPattern
    )
    Assert.ok(
      (await readSponsor(ctx, creator, nonce)) == null,
      `a refused newuser must write no sponsors row (${creator} nonce ${nonce})`
    )
  }

  /**
   * Verify — the governance-created account exists, the window count did not
   * move and the cord is still pulled.
   *
   * @param ctx - The build context.
   */
  export async function verifyExemptAccount(ctx: ClusterBuildContext): Promise<void> {
    await assertAccountExists(ctx, Constants.ExemptAccount)
    const [cord, window] = await Promise.all([
      readAccountCord(ctx),
      readAccountRateWindow(ctx)
    ])
    Assert.ok(cord?.pulled, "newnameduser must not clear the cord")
    Assert.strictEqual(
      createdInWindow(window),
      Constants.Threshold,
      "newnameduser must not count toward the rate window"
    )
  }

  /**
   * Verify — the cord is clear, its clear count is `clearsSinceBaseline` above
   * the baseline and its reason is `note`.
   *
   * @param ctx - The build context.
   * @param clearsSinceBaseline - Clears the scenario has made so far.
   * @param note - The note the last clear wrote.
   */
  export async function verifyCleared(
    ctx: ClusterBuildContext,
    clearsSinceBaseline: number,
    note: string
  ): Promise<void> {
    const cord = await readAccountCord(ctx)
    Assert.ok(cord != null && !cord.pulled, "the account-creation cord must be clear")
    Assert.strictEqual(
      clearsOf(cord),
      ctx.outputs.assert(Constants.BaselineClearsKey) + clearsSinceBaseline,
      "clear count"
    )
    Assert.strictEqual(cord.reason, note, "clear note")
  }

  /**
   * Verify — the post-clear sponsorship created its account in a new window
   * that counts it alone, and the cord stayed clear.
   *
   * @param ctx - The build context.
   */
  export async function verifyWindowRestarted(ctx: ClusterBuildContext): Promise<void> {
    await assertSponsoredAccount(ctx, Constants.OwnerB, Constants.RestartNonce)
    const [cord, window] = await Promise.all([
      readAccountCord(ctx),
      readAccountRateWindow(ctx)
    ])
    Assert.ok(!cord?.pulled, "one account must not pull the cord")
    Assert.strictEqual(
      Number(window.clears_seen),
      ctx.outputs.assert(Constants.BaselineClearsKey) + 1,
      "the window must start at the clear"
    )
    Assert.strictEqual(
      createdInWindow(window),
      Constants.AfterRestart,
      `the restarted window must count ${Constants.AfterRestart} account`
    )
  }

  /**
   * Verify — the hand pull holds the drill reason and the custody cord stayed clear.
   *
   * @param ctx - The build context.
   */
  export async function verifyManualPull(ctx: ClusterBuildContext): Promise<void> {
    const cord = await readAccountCord(ctx)
    Assert.ok(cord?.pulled, "the account-creation cord must be pulled")
    Assert.strictEqual(cord.reason, Constants.ManualPullReason, "pull reason")
    await assertCustodyCordClear(ctx)
  }
}
