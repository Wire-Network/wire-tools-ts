import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { assetUnits } from "@wireio/cluster-tool/utils"
import { AuthExLinkTool } from "@wireio/cluster-tool/tools/all"
import { Keypair } from "@solana/web3.js"
import { oppDebuggingPath } from "@wireio/debugging-shared"
import {
  AttestationType,
  ChainKind,
  DebugOutpostEndpointsType,
  LIQYield,
  SyndicateLIQ
} from "@wireio/opp-typescript-models"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { Constants } from "@wireio/cluster-tool/Constants"
import { SyndicationScenario } from "@wireio/cluster-tool/flow"
import {
  ClusterBuild,
  type ClusterBuildPhase,
  Steps,
  SyndicationUserSteps,
  outputKey
} from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { SolanaFundingTool } from "@wireio/cluster-tool/tools/solana"
import { WireSyndicationTool } from "@wireio/cluster-tool/tools/wire"
import { fixtureContext } from "../config/clusterBuildContextFixture.js"
import {
  attestationEntry,
  envelopeBytes,
  writeOppArtifact
} from "./oppArtifactFixture.js"

const signal = new AbortController().signal,
  { Actor } = Report,
  { SysioContractName } = SysioContracts,
  account = "synd.user",
  /** The syndicated amount every decoded-intake case relays, in base units. */
  intakeAmount = 2_000_000_001n,
  /** The epoch the held fixture envelope reached consensus in. */
  intakeEpoch = 4,
  /** The bond request the held fixture envelope carries. */
  intakeRequest = 11

/** Expose shared composition to exercise its production setup and cleanup boundaries. */
class Scenario extends SyndicationScenario {
  readonly name = "test-syndication"
  readonly description = "composition fixture"
  constructor(
    private readonly provider: SyndicationScenario.BondProvider | null = SyndicationScenario.DefaultBondProvider
  ) {
    super()
  }
  plan(cluster: ClusterBuild): void {
    this.planSetup(
      cluster,
      [{ account, keypairName: account, linked: false }],
      this.provider
    )
    this.planFinish(cluster)
  }
}

/** The planned setup group's phases, as the test reads them. */
interface PlannedGroup {
  readonly children: readonly ClusterBuildPhase[]
}

/** The bond-provider phase of a planned setup: its name, Step names and Step inputs. */
function providerPhase(provider?: SyndicationScenario.BondProvider) {
  const cluster = ClusterBuild.forContext(fixtureContext())
  new Scenario(provider).plan(cluster)
  const group = cluster.children[0] as unknown as PlannedGroup,
    phase = group.children[1]
  return {
    name: phase.name,
    description: phase.description,
    steps: phase.steps.map(step => step.name),
    inputs: phase.steps.map(
      step => step.input as unknown as Record<string, unknown>
    )
  }
}

afterEach(() => jest.restoreAllMocks())

describe("syndication scenario accounting", () => {
  it("plans setup and restoration without executing a write", () => {
    const cluster = ClusterBuild.forContext(fixtureContext())
    new Scenario().plan(cluster)
    expect(cluster.children.map(child => child.name)).toEqual([
      "SyndicationSetup",
      "RestoreAndVerify"
    ])
  })
  it("round trips base units without floating point, including dust", () => {
    expect(
      assetUnits(
        SyndicationScenario.quantity(2_000_000_001n)
      )
    ).toBe(2_000_000_001n)
    expect(SyndicationScenario.quantity(0n)).toBe("0.000000000 LIQSOL")
    expect(() => SyndicationScenario.quantity(-1n)).toThrow("negative")
  })
  it("treats absent holdings as zero and refuses truncated reads", async () => {
    const ctx = fixtureContext(),
      contract = ctx.wire.getSysioContract(SysioContractName.liq)
    jest.spyOn(ctx.wire, "getSysioContract").mockReturnValue(contract as never)
    const query = jest
      .spyOn(contract.tables.accounts, "query")
      .mockResolvedValue({ rows: [], more: false })
    expect(await SyndicationScenario.readBalance(ctx, account)).toBe(0n)
    query.mockResolvedValue({ rows: [], more: true })
    await expect(SyndicationScenario.readBalance(ctx, account)).rejects.toThrow(
      "truncated"
    )
  })
  it("reads the requested symbol rather than another holding", async () => {
    const ctx = fixtureContext(),
      contract = ctx.wire.getSysioContract(SysioContractName.liq)
    jest.spyOn(ctx.wire, "getSysioContract").mockReturnValue(contract as never)
    jest.spyOn(contract.tables.accounts, "query").mockResolvedValue({
      rows: [
        { balance: "9.000000000 LIQETH", index_checkpoint: "0", owed_wire: 0 },
        { balance: "2.000000001 LIQSOL", index_checkpoint: "0", owed_wire: 0 }
      ],
      more: false
    })
    expect(await SyndicationScenario.readBalance(ctx, account)).toBe(
      2_000_000_001n
    )
  })
  it("reads fees and handles a pot not yet created", async () => {
    const ctx = fixtureContext(),
      read = jest
        .spyOn(WireSyndicationTool, "readFeepot")
        .mockResolvedValue(undefined)
    expect(await SyndicationScenario.readFees(ctx)).toBe(0n)
    read.mockResolvedValue({
      token_code: SyndicationScenario.Token,
      balance: "123",
      position: { index_checkpoint: "0", owed_wire: 0 }
    })
    expect(await SyndicationScenario.readFees(ctx)).toBe(123n)
  })
  it("pins one 60 s consensus epoch the scenarios give every outpost chain", () => {
    expect(SyndicationScenario.EpochDurationSec).toBe(60)
  })

  it("reads the syndication chain's own epoch, never another chain's row", async () => {
    const ctx = fixtureContext(),
      contract = ctx.wire.getSysioContract(SysioContractName.epoch),
      row = (chain: string, index: number) => ({
        chain_code: SlugName.from(chain),
        current_epoch_index: index,
        current_epoch_start: "2026-11-24T00:00:00.000",
        traffic_since: "1970-01-01T00:00:00.000",
        due_at: "1970-01-01T00:00:00.000",
        current_batch_op_group: 0,
        batch_op_groups: [],
        is_paused: false,
        previous_group: [],
        next_group: []
      })
    jest.spyOn(ctx.wire, "getSysioContract").mockReturnValue(contract as never)
    jest.spyOn(contract.tables.epochstate, "query").mockResolvedValue({
      rows: [row(Constants.ETHEREUM_CHAIN_CODENAME, 9), row(SyndicationScenario.Chain, 4)],
      more: false
    })
    expect(SyndicationScenario.Chain).toBe(Constants.SOLANA_CHAIN_CODENAME)
    await expect(SyndicationScenario.readEpoch(ctx)).resolves.toBe(4)
  })
  it("refuses a missing epoch row of the syndication chain", async () => {
    const ctx = fixtureContext(),
      contract = ctx.wire.getSysioContract(SysioContractName.epoch)
    jest.spyOn(ctx.wire, "getSysioContract").mockReturnValue(contract as never)
    jest
      .spyOn(contract.tables.epochstate, "query")
      .mockResolvedValue({ rows: [], more: false })
    await expect(SyndicationScenario.readEpoch(ctx)).rejects.toThrow(
      `missing the ${SyndicationScenario.Chain} epoch state`
    )
  })
  it("resolves runtime epochs and refuses a missing envelope", async () => {
    const ctx = fixtureContext(),
      key = outputKey<number>("test.epoch", "runtime epoch"),
      read = jest
        .spyOn(WireSyndicationTool, "readEnvelope")
        .mockResolvedValue(undefined)
    await expect(SyndicationScenario.readEnvelope(ctx, key)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    ctx.outputs.set(key, 7)
    await expect(SyndicationScenario.readEnvelope(ctx, key)).rejects.toThrow(
      "missing scenario envelope"
    )
    expect(read).toHaveBeenCalledWith(
      ctx,
      SyndicationScenario.Chain,
      SyndicationScenario.Token,
      7
    )
  })
  it("reads what the recorded envelope released to its syndications, the row before and after its items", async () => {
    const ctx = fixtureContext(),
      key = outputKey<number>("test.releasedEpoch", "released epoch"),
      // A released 1-lamport yield: erased, its whole amount in `released`.
      row = jest
        .spyOn(WireSyndicationTool, "readEnvelope")
        .mockResolvedValue({ released: "1000000001", yield_total: "1" } as never),
      items = jest.spyOn(WireSyndicationTool, "readItems").mockResolvedValue([])
    ctx.outputs.set(key, 7)
    await expect(
      SyndicationScenario.readSyndicationReleased(ctx, key)
    ).resolves.toBe(1_000_000_000n)
    expect(items).toHaveBeenCalledWith(
      ctx,
      SyndicationScenario.Chain,
      SyndicationScenario.Token,
      7
    )
    expect(row).toHaveBeenCalledTimes(2)
    expect(row.mock.invocationCallOrder[0]).toBeLessThan(
      items.mock.invocationCallOrder[0]
    )
    expect(row.mock.invocationCallOrder[1]).toBeGreaterThan(
      items.mock.invocationCallOrder[0]
    )
  })
  describe("an envelope whose release moves while its items are read", () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const heldYield = {
        kind: "YIELD",
        remaining: "1"
      } as SysioContracts.SysioSyndItemRowType,
      /** An envelope row that released `released` beside `yieldTotal` of yield. */
      envelopeRow = (released: bigint, yieldTotal: bigint) =>
        ({ released: String(released), yield_total: String(yieldTotal) }) as never

    it.each([
      // A crank releases the held 1-lamport yield after the row read: the items no longer hold it.
      ["a yield released", envelopeRow(1_000_000_000n, 1n), envelopeRow(1_000_000_001n, 1n), []],
      // A relay's 1-lamport yield arrives after the row read: the items already hold it.
      ["a yield arriving", envelopeRow(1_000_000_000n, 0n), envelopeRow(1_000_000_000n, 1n), [heldYield]]
    ])("reads again until it holds still: %s", async (_label, moved, settled, held) => {
      const ctx = fixtureContext(),
        key = outputKey<number>("test.movingEpoch", "moving epoch"),
        row = jest
          .spyOn(WireSyndicationTool, "readEnvelope")
          .mockResolvedValueOnce(moved)
          .mockResolvedValue(settled),
        items = jest.spyOn(WireSyndicationTool, "readItems").mockResolvedValue(held)
      ctx.outputs.set(key, 7)
      const result = expect(
        SyndicationScenario.readSyndicationReleased(ctx, key)
      ).resolves.toBe(1_000_000_000n)
      await jest.runAllTimersAsync()
      await result
      expect(items).toHaveBeenCalledTimes(2)
      expect(row).toHaveBeenCalledTimes(4)
    })

    it("refuses a release that keeps moving for the whole budget", async () => {
      const ctx = fixtureContext(),
        key = outputKey<number>("test.restlessEpoch", "restless epoch")
      let released = 1_000_000_000n
      jest
        .spyOn(WireSyndicationTool, "readEnvelope")
        .mockImplementation(
          async () => ({ released: String(released++), yield_total: "0" }) as never
        )
      jest.spyOn(WireSyndicationTool, "readItems").mockResolvedValue([])
      ctx.outputs.set(key, 7)
      const result = expect(
        SyndicationScenario.readSyndicationReleased(ctx, key)
      ).rejects.toThrow(
        `Timed out waiting for: the release of the ${SyndicationScenario.Chain} ${SyndicationScenario.Token} envelope of epoch 7 to stay unchanged`
      )
      await jest.runAllTimersAsync()
      await result
    })
  })
  it("refuses to read the release of a missing envelope", async () => {
    const ctx = fixtureContext(),
      key = outputKey<number>("test.missingEpoch", "missing epoch")
    jest.spyOn(WireSyndicationTool, "readEnvelope").mockResolvedValue(undefined)
    const items = jest.spyOn(WireSyndicationTool, "readItems")
    ctx.outputs.set(key, 7)
    await expect(
      SyndicationScenario.readSyndicationReleased(ctx, key)
    ).rejects.toThrow("missing scenario envelope")
    expect(items).not.toHaveBeenCalled()
  })
  it("restoration uses the captured configuration and never writes if it is missing", async () => {
    const ctx = fixtureContext(),
      step = SyndicationScenario.planRestoreConfig(
        Actor.Sysio,
        "restore",
        "restore",
        SyndicationScenario.WriteOptions
      ),
      run = jest
        .spyOn(Steps.contracts.sysio.synd, "runSetconfig")
        .mockResolvedValue()
    await expect(step.runner(ctx, step.input, signal)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
    const config: SysioContracts.SysioSyndSyndConfigType = {
      chain_code: SyndicationScenario.Chain,
      token_code: SyndicationScenario.Token,
      synd_fee_bps: 17,
      desynd_fee_bps: 23,
      synd_burst: 100,
      synd_refill: 3,
      desynd_burst: 200,
      desynd_refill: 4,
      window_sec: 60,
      bounty: 5,
      challenge_extra: 6,
      min_desyndicate: 50_000_000,
      desynd_fee_flat: 100_000,
      custody_shortfall_bps: 0
    }
    ctx.outputs.set(SyndicationScenario.OriginalConfigKey, config)
    await step.runner(ctx, step.input, signal)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][1].data).toEqual(config)
  })
  it("encodes the persisted wallet public key and fails when that wallet is missing", () => {
    const ctx = fixtureContext(),
      keypair = Keypair.generate(),
      load = jest
        .spyOn(SolanaFundingTool, "loadKeypair")
        .mockReturnValue(keypair)
    expect(
      SyndicationScenario.publicKey(ctx, {
        account,
        keypairName: account,
        linked: true
      })
    ).toBe(keypair.publicKey.toBuffer().toString("hex"))
    load.mockImplementation(() => {
      throw new Error("missing wallet")
    })
    expect(() =>
      SyndicationScenario.publicKey(ctx, {
        account,
        keypairName: account,
        linked: true
      })
    ).toThrow("missing wallet")
  })
  it("keeps the explicit crank as one existing contract step", () => {
    const step = SyndicationScenario.planCrank(
      Actor.User,
      "crank",
      "advance the syndication queue",
      SyndicationScenario.WriteOptions
    )
    expect(step.input.data.limit).toBe(SyndicationScenario.CrankLimit)
    expect(step.input.signer).toBe(SyndicationScenario.Bonder)
  })
})

describe("shared syndication user writes", () => {
  it("links the persisted ED key in one createlink and refuses an absent wallet", async () => {
    const ctx = fixtureContext(),
      keypair = Keypair.generate(),
      load = jest
        .spyOn(SolanaFundingTool, "loadKeypair")
        .mockReturnValue(keypair),
      link = jest
        .spyOn(AuthExLinkTool, "createLink")
        .mockResolvedValue(undefined),
      step = SyndicationUserSteps.planLinkSolanaKey(
        Actor.User,
        "link",
        "link",
        {},
        account,
        account
      )
    await step.runner(ctx, step.input, signal)
    expect(link).toHaveBeenCalledTimes(1)
    expect(link.mock.calls[0][1].account).toBe(account)
    load.mockImplementation(() => {
      throw new Error("missing wallet")
    })
    await expect(step.runner(ctx, step.input, signal)).rejects.toThrow(
      "missing wallet"
    )
    expect(link).toHaveBeenCalledTimes(1)
  })
})

describe("decoded syndication intake", () => {
  const user: SyndicationScenario.User = {
    account,
    keypairName: account,
    linked: true
  }
  let clusterPath: string

  /** A `SyndicateLIQ` from `wallet` for `amount`, as the Solana outpost relays it. */
  function syndication(
    wallet: Keypair,
    amount: bigint,
    totalSyndicated: bigint
  ): Uint8Array {
    return SyndicateLIQ.toBinary({
      chainCode: 0n,
      user: { kind: ChainKind.SVM, address: wallet.publicKey.toBytes() },
      amount: { tokenCode: SyndicationScenario.TokenCode, amount },
      sequence: 1n,
      totalSyndicated
    })
  }

  /** Persist one Solana → depot envelope carrying `syndications`. */
  function relay(...syndications: Uint8Array[]): void {
    writeOppArtifact(
      oppDebuggingPath(clusterPath),
      DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT,
      envelopeBytes(
        syndications.map(data =>
          attestationEntry(AttestationType.SYNDICATE_LIQ, data)
        )
      )
    )
  }

  /** The depot's held envelope row for the fixture intake. */
  function heldEnvelope(): SysioContracts.SysioSyndEnvelopeRowType {
    return {
      chain_code: SyndicationScenario.Chain,
      token_code: SyndicationScenario.Token,
      epoch_index: intakeEpoch,
      digest: "",
      synd_total: intakeAmount.toString(),
      yield_total: 0,
      item_count: 1,
      state: SysioContracts.SysioSyndEnvelopeState.HELD,
      request_id: intakeRequest,
      released: 0,
      burned: 0,
      outcome: SysioContracts.SysioSyndRequestOutcome.PENDING,
      forfeit: 0,
      bounty_returned: 0,
      challenger: "",
      challenge_extra: 0
    }
  }

  beforeEach(() => {
    clusterPath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "synd-intake-test-"))
  })
  afterEach(() => {
    Fs.rmSync(clusterPath, { recursive: true, force: true })
  })

  it("decodes only the user's syndication of the amount", async () => {
    const ctx = fixtureContext({ clusterPath }),
      wallet = Keypair.generate()
    jest.spyOn(SolanaFundingTool, "loadKeypair").mockReturnValue(wallet)
    relay(
      syndication(wallet, intakeAmount, intakeAmount),
      syndication(wallet, intakeAmount + 1n, intakeAmount + 1n),
      syndication(Keypair.generate(), intakeAmount, intakeAmount)
    )
    const decoded = await SyndicationScenario.readDecodedSyndications(
      ctx,
      user,
      intakeAmount
    )
    expect(decoded).toHaveLength(1)
    expect(decoded[0].amount.amount).toBe(intakeAmount)
    expect(Buffer.from(decoded[0].user.address)).toEqual(
      wallet.publicKey.toBuffer()
    )
  })

  it("orders the custody attestations of both types by sequence, once each", async () => {
    const ctx = fixtureContext({ clusterPath })
    await expect(
      SyndicationScenario.readCustodyAttestations(ctx)
    ).resolves.toEqual([])
    const wallet = Keypair.generate(),
      syndicate = (sequence: bigint, amount: bigint, totalSyndicated: bigint) =>
        attestationEntry(
          AttestationType.SYNDICATE_LIQ,
          SyndicateLIQ.toBinary({
            chainCode: 0n,
            user: { kind: ChainKind.SVM, address: wallet.publicKey.toBytes() },
            amount: { tokenCode: SyndicationScenario.TokenCode, amount },
            sequence,
            totalSyndicated
          })
        ),
      liqYield = attestationEntry(
        AttestationType.LIQ_YIELD,
        LIQYield.toBinary({
          chainCode: 0n,
          amount: { tokenCode: SyndicationScenario.TokenCode, amount: 1n },
          sequence: 2n,
          epoch: 0n,
          totalSyndicated: 11n
        })
      )
    writeOppArtifact(
      oppDebuggingPath(clusterPath),
      DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT,
      envelopeBytes([
        syndicate(3n, 5n, 16n),
        liqYield,
        syndicate(1n, 10n, 10n)
      ]),
      1
    )
    // The same envelope delivered again persists again; it must not duplicate a sequence.
    writeOppArtifact(
      oppDebuggingPath(clusterPath),
      DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT,
      envelopeBytes([syndicate(1n, 10n, 10n)]),
      2
    )
    await expect(
      SyndicationScenario.readCustodyAttestations(ctx)
    ).resolves.toEqual([
      {
        type: AttestationType.SYNDICATE_LIQ,
        sequence: 1n,
        amount: 10n,
        totalSyndicated: 10n
      },
      {
        type: AttestationType.LIQ_YIELD,
        sequence: 2n,
        amount: 1n,
        totalSyndicated: 11n
      },
      {
        type: AttestationType.SYNDICATE_LIQ,
        sequence: 3n,
        amount: 5n,
        totalSyndicated: 16n
      }
    ])
  })

  it("decodes nothing before the relayed envelope is persisted", async () => {
    const ctx = fixtureContext({ clusterPath })
    jest
      .spyOn(SolanaFundingTool, "loadKeypair")
      .mockReturnValue(Keypair.generate())
    relay()
    await expect(
      SyndicationScenario.readDecodedSyndications(ctx, user, intakeAmount)
    ).resolves.toEqual([])
  })

  it("waits for the persisted attestation after the depot holds the envelope", async () => {
    const ctx = fixtureContext({ clusterPath }),
      wallet = Keypair.generate(),
      epoch = outputKey<number>("test.intake.epoch", "consensus epoch"),
      request = outputKey<SysioContracts.SysioBondApproveAction["request_id"]>(
        "test.intake.request",
        "bond request"
      ),
      step = SyndicationScenario.planVerifyIntake(
        Actor.Sysio,
        "verify-intake",
        "verify intake",
        {},
        user,
        intakeAmount,
        epoch,
        request
      )
    jest.spyOn(SolanaFundingTool, "loadKeypair").mockReturnValue(wallet)
    // The depot holds the envelope from the first poll; the debugging plugin persists the
    // relayed artifact only after that first read.
    const read = jest
      .spyOn(WireSyndicationTool, "readHeldEnvelope")
      .mockImplementationOnce(async () => heldEnvelope())
      .mockImplementation(async () => {
        relay(syndication(wallet, intakeAmount, intakeAmount))
        return heldEnvelope()
      })
    await step.runner(ctx, step.input, signal)
    expect(read.mock.calls.length).toBeGreaterThan(1)
    expect(ctx.outputs.get(epoch)).toBe(intakeEpoch)
    expect(ctx.outputs.get(request)).toBe(intakeRequest)
  })

  it("adds no traffic while its intake has not reached the depot: the outpost's backlog report drives it", async () => {
    const ctx = fixtureContext({ clusterPath }),
      wallet = Keypair.generate(),
      step = SyndicationScenario.planVerifyIntake(
        Actor.Sysio,
        "verify-intake",
        "verify intake",
        {},
        user,
        intakeAmount,
        outputKey<number>("test.intake.epoch", "consensus epoch"),
        outputKey<SysioContracts.SysioBondApproveAction["request_id"]>(
          "test.intake.request",
          "bond request"
        )
      )
    jest.spyOn(SolanaFundingTool, "loadKeypair").mockReturnValue(wallet)
    const states = jest.spyOn(Steps.contracts.sysio.epoch, "readEpochStates"),
      push = jest.spyOn(Steps.contracts.sysio.epoch, "runNotetraffic").mockResolvedValue(undefined)
    // The first read finds nothing held; the second finds the intake held and persisted.
    jest
      .spyOn(WireSyndicationTool, "readHeldEnvelope")
      .mockImplementationOnce(async () => undefined)
      .mockImplementation(async () => {
        relay(syndication(wallet, intakeAmount, intakeAmount))
        return heldEnvelope()
      })
    await step.runner(ctx, step.input, signal)
    expect(push).not.toHaveBeenCalled()
    expect(states).not.toHaveBeenCalled()
  })

  it("refuses a custody attestation below its own syndication", async () => {
    const ctx = fixtureContext({ clusterPath }),
      wallet = Keypair.generate(),
      step = SyndicationScenario.planVerifyIntake(
        Actor.Sysio,
        "verify-intake",
        "verify intake",
        {},
        user,
        intakeAmount,
        outputKey<number>("test.intake.epoch", "consensus epoch"),
        outputKey<SysioContracts.SysioBondApproveAction["request_id"]>(
          "test.intake.request",
          "bond request"
        )
      )
    jest.spyOn(SolanaFundingTool, "loadKeypair").mockReturnValue(wallet)
    jest
      .spyOn(WireSyndicationTool, "readHeldEnvelope")
      .mockResolvedValue(heldEnvelope())
    relay(syndication(wallet, intakeAmount, intakeAmount - 1n))
    await expect(step.runner(ctx, step.input, signal)).rejects.toThrow(
      "below its own syndication"
    )
  })
})

describe("syndication bond provider and fee arithmetic", () => {
  it("keeps the default bonder's Report rows byte-for-byte", () => {
    expect(providerPhase()).toEqual({
      name: "ProvisionBonder",
      description: "Deliver the imported shadow to its bonder",
      steps: [
        "create-bonder",
        "link-bonder",
        "verify-bonder"
      ],
      inputs: expect.arrayContaining([
        expect.objectContaining({ account: SyndicationScenario.Bonder })
      ])
    })
  })
  it("provisions a named provider account under its own role", () => {
    const phase = providerPhase({
      account: "synd.uwriter",
      role: "underwriter"
    })
    expect(phase.name).toBe("ProvisionUnderwriter")
    expect(phase.steps).toEqual([
      "create-underwriter",
      "link-underwriter",
      "verify-underwriter"
    ])
    expect(phase.inputs[0]).toEqual(
      expect.objectContaining({ account: "synd.uwriter" })
    )
    expect(phase.inputs[1]).toEqual(
      expect.objectContaining({
        account: "synd.uwriter",
        keypairName: Steps.registry.MockSyndicationBonderLabel
      })
    )
    expect(JSON.stringify(phase.inputs)).not.toContain(
      SyndicationScenario.Bonder
    )
  })
  it("provisions no bond provider when the flow's operators underwrite", () => {
    const cluster = ClusterBuild.forContext(fixtureContext())
    new Scenario(null).plan(cluster)
    const group = cluster.children[0] as unknown as PlannedGroup
    expect(group.children.map(phase => phase.name)).toEqual([
      "SnapshotConfiguration",
      `Provision-${account}`,
      "LaunchOutpost"
    ])
  })
  it("rounds fees down and coverage up to the increment", () => {
    expect(SyndicationScenario.feeOf).toBe(WireSyndicationTool.feeOf)
    expect(SyndicationScenario.BasisPoints).toBe(WireSyndicationTool.BasisPoints)
    expect(SyndicationScenario.feeOf(2_000_000_001n, 100)).toBe(20_000_000n)
    expect(SyndicationScenario.feeOf(99n, 100)).toBe(0n)
    expect(SyndicationScenario.feeOf(99n, 100, 100_000n)).toBe(100_000n)
    expect(SyndicationScenario.feeOf(2_000_000_001n, 5, 100_000n)).toBe(1_100_000n)
    expect(SyndicationScenario.feeOf(0n, 100)).toBe(0n)
    expect(SyndicationScenario.coveredOf(2_000_000_001n)).toBe(2_010_000_000n)
    expect(SyndicationScenario.coveredOf(2_000_000_000n)).toBe(2_000_000_000n)
    expect(SyndicationScenario.coveredOf(0n)).toBe(0n)
  })
})
