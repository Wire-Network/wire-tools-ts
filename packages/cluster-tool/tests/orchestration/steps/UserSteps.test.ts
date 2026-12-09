import { OperatorType } from "@wireio/opp-typescript-models"
import { KeyType, PrivateKey } from "@wireio/sdk-core"
import { Constants } from "@wireio/cluster-tool/Constants"
import { Steps } from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { fixtureContext } from "../../config/clusterBuildContextFixture.js"
import {
  FixtureJudgePublicKey,
  FixturePanicPublicKey
} from "../../config/resolveEnvironmentFixture.js"

/** The user account every case provisions. */
const UserAccount = "flow.user"
/** A treasury funding amount in raw 9-dec WIRE base units. */
const FundWireAmount = 1_500_000_000n

describe("Steps.user", () => {
  it("provisionWire carries the account and its treasury funding", () => {
    const step = Steps.user.planProvisionWire(
      Report.Actor.User,
      "provision-user",
      `provision ${UserAccount} + fund it from the treasury`,
      {},
      UserAccount,
      FundWireAmount
    )
    expect(step.actor).toBe(Report.Actor.User)
    expect(step.input.kind).toBe("UserSteps.ProvisionWireInput")
    expect(step.input.account).toBe(UserAccount)
    expect(step.input.fundWireAmount).toBe(FundWireAmount)
    expect(typeof step.runner).toBe("function")
  })

  it("provisionWire accepts an unfunded user (0n)", () => {
    const step = Steps.user.planProvisionWire(
      Report.Actor.User,
      "provision-user",
      `provision ${UserAccount}`,
      {},
      UserAccount,
      0n
    )
    expect(step.input.fundWireAmount).toBe(0n)
  })

  it("provisionWire keys the account with the development key unless one is named", () => {
    const publicKey = PrivateKey.generate(KeyType.K1).toPublic().toString(),
      plan = (...key: string[]) =>
        Steps.user.planProvisionWire(
          Report.Actor.User,
          "provision-user",
          `provision ${UserAccount}`,
          {},
          UserAccount,
          0n,
          ...key
        )
    expect(plan().input.publicKey).toBe(Constants.DEV_K1_PUBLIC_KEY)
    expect(plan(publicKey).input.publicKey).toBe(publicKey)
  })

  describe("delegate accounts", () => {
    const signal = new AbortController().signal

    /** A KMS-custodied K1 pair, as the delegate key step stores it. */
    function custodiedKey(account: string) {
      return {
        type: KeyType.K1 as const,
        publicKey: PrivateKey.generate(KeyType.K1).toPublic().toString(),
        awsKmsRegion: "us-east-1",
        awsKmsKeyId: `alias/wire/dev/${account}/K1`
      }
    }

    /** Store `account`'s custodied key in `ctx`'s key store, as the delegate key step does. */
    function storeCustodiedKey(ctx: ReturnType<typeof fixtureContext>, account: string) {
      const wire = custodiedKey(account)
      ctx.keyStore.setOperator({
        label: account,
        publicationLabel: account,
        account,
        type: OperatorType.UNKNOWN,
        wire
      })
      return wire
    }

    it("provisionDelegate carries the account, its funding and the named key, resolved at run time", () => {
      const step = Steps.user.planProvisionDelegate(
        Report.Actor.Sysio,
        "create-panic-account",
        "create andon.panic",
        {},
        Constants.PANIC_ACCOUNT,
        0n,
        FixturePanicPublicKey
      )
      expect(step.input).toEqual({
        kind: "UserSteps.ProvisionDelegateInput",
        account: Constants.PANIC_ACCOUNT,
        fundWireAmount: 0n,
        namedPublicKey: FixturePanicPublicKey
      })
      expect(step.runner).toBe(Steps.user.runProvisionDelegate)
    })

    it("delegatePublicKey takes the stored KMS key, else the named key, else the initial key", () => {
      const ctx = fixtureContext()
      expect(
        Steps.user.delegatePublicKey(ctx, Constants.PANIC_ACCOUNT, FixturePanicPublicKey)
      ).toBe(FixturePanicPublicKey)
      expect(Steps.user.delegatePublicKey(ctx, Constants.PANIC_ACCOUNT, null)).toBe(
        ctx.config.initialKey
      )
      const stored = storeCustodiedKey(ctx, Constants.JUDGE_ACCOUNT)
      expect(
        Steps.user.delegatePublicKey(ctx, Constants.JUDGE_ACCOUNT, FixtureJudgePublicKey)
      ).toBe(stored.publicKey)
    })

    it("runProvisionDelegate creates the account under the key stored before it runs", async () => {
      const ctx = fixtureContext(),
        { wallet } = ctx.wire
      jest.spyOn(wallet, "unlock").mockResolvedValue(wallet)
      const createAccount = jest
        .spyOn(ctx.wire, "createAccount")
        .mockResolvedValue(undefined)
      const step = Steps.user.planProvisionDelegate(
        Report.Actor.Sysio,
        "create-judge-account",
        "create bond.judge",
        {},
        Constants.JUDGE_ACCOUNT,
        0n,
        null
      )
      // The key lands in the key store AFTER planning, as the delegate key step stores it.
      const stored = storeCustodiedKey(ctx, Constants.JUDGE_ACCOUNT)
      await Steps.user.runProvisionDelegate(ctx, step.input, signal)
      expect(createAccount).toHaveBeenCalledWith(
        "sysio",
        Constants.JUDGE_ACCOUNT,
        stored.publicKey,
        stored.publicKey
      )
    })
  })
})
