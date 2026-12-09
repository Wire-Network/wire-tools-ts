import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { ethers } from "ethers"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { OperatorType } from "@wireio/opp-typescript-models"
import { KeyType, PrivateKey } from "@wireio/sdk-core"
import { Deferred } from "@wireio/shared"
import {
  NodeopProcess,
  ProcessManager
} from "@wireio/cluster-tool/cluster/processes"
import { WireClient } from "@wireio/cluster-tool/clients/wire"
import { NodeConfig, NodeRole } from "@wireio/cluster-tool/config"
import { Steps } from "@wireio/cluster-tool/orchestration"
import {
  OperatorDaemonArtifactsKey,
  type OperatorAccount,
  type OperatorDaemonArtifacts
} from "@wireio/cluster-tool/orchestration/outputs"
import { Report } from "@wireio/cluster-tool/report"
import { OperatorDaemonTool } from "@wireio/cluster-tool/tools/wire"
import { ethereumKeyPairFromWallet } from "@wireio/cluster-tool/utils"
import { fixtureContext } from "../../../config/clusterBuildContextFixture.js"
import { PersistedFixture } from "../../../config/clusterConfigFixture.js"
import { fixtureExternalOutposts } from "../../../config/resolveEnvironmentFixture.js"
import { fixtureOperatorAccount } from "../../../orchestration/outputs/operatorAccountFixture.js"

/**
 * A fully-keyed OperatorAccount fixture for the given label/type — REAL
 * (decodable), RANDOM ethereum + solana keys, since `resolveOperatorDaemonArgs`
 * threads them through `KeyGenerator.toSignatureProvider`. `account` is
 * DISTINCT from the durable handle: a fixture where the two are the same
 * string cannot fail on a label/account swap at a chain boundary (mirrors the
 * helper in `OperatorDaemonTool.test.ts`).
 */
function operatorAccount(label: string, type: OperatorType): OperatorAccount {
  const wallet = ethers.Wallet.createRandom(),
    edPrivate = PrivateKey.generate(KeyType.ED)
  return {
    label,
    publicationLabel: label,
    account: `acct.${label}`,
    type,
    wire: {
      type: KeyType.K1,
      publicKey: `PUB_K1_${label}`,
      privateKey: `PVT_K1_${label}`
    },
    ethereum: ethereumKeyPairFromWallet(wallet),
    solana: {
      type: KeyType.ED,
      publicKey: edPrivate.toPublic().toString(),
      privateKey: edPrivate.toString()
    }
  }
}

/** Fixture {@link OperatorDaemonArtifacts} — shape only, content is unchecked here. */
const artifactsFixture: OperatorDaemonArtifacts = {
  ethereumClientConfigurationFile: "/cluster/data/ethereum-client.json",
  ethereumAbiFiles: ["/cluster/data/eth-abis/OPP.json"],
  ethereumAddresses: {
    OPP: "0x1111111111111111111111111111111111111111",
    OPPInbound: "0x2222222222222222222222222222222222222222"
  },
  solanaProgramId: "GrqvbZLCLkfeSQqvE7rL8XKHVWjNhAG2faLsY8yr9tD5",
  solanaIdlFile: "/cluster/data/solana-idls/liqsol_core.json"
}

/** A planned node over `ctx.config` — mirrors the local helper in `NodeopProcess.test.ts`. */
function testNode(
  ctx: ReturnType<typeof fixtureContext>,
  role: NodeRole,
  index: number,
  name: string,
  producers: string[] = [],
  batchOperatorLabel: string | null = null,
  underwriterLabel: string | null = null
): NodeConfig {
  return new NodeConfig(
    ctx.config,
    role,
    index,
    name,
    { http: 8_000 + index, p2p: 9_000 + index },
    producers,
    [],
    batchOperatorLabel,
    underwriterLabel
  )
}

/** The value following `flag` (each occurrence) — mirrors the local helper in `OperatorDaemonTool.test.ts`. */
function valuesOf(args: string[], flag: string): string[] {
  return args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []))
}

describe("Steps.processes.nodeop", () => {
  /**
   * A real cluster tree the `ProcessManager` singleton is pinned to for the
   * whole file — `setClusterPath` may be set ONCE, so every context here must
   * name the SAME root, and a `NodeopProcess` needs a genesis file plus an
   * executable to construct at all.
   */
  let dir: string
  beforeAll(() => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "nodeop-steps-"))
    Fs.writeFileSync(
      Path.join(dir, "genesis.json"),
      JSON.stringify({ initial_timestamp: "2026-01-01T00:00:00.000" })
    )
    ProcessManager.setClusterPath(dir)
  })
  afterEach(async () => {
    await ProcessManager.get().stopAll()
    jest.restoreAllMocks()
  })
  afterAll(() => {
    Fs.rmSync(dir, { recursive: true, force: true })
  })

  /** Fixture overrides aiming a context at the sandbox above. */
  function sandbox(): Partial<ClusterConfig> {
    return {
      clusterPath: dir,
      dataPath: Path.join(dir, "data"),
      executables: { ...PersistedFixture.executables, nodeop: "/bin/true" }
    }
  }

  it("stop records the node and uses the shared named runner", () => {
    const step = Steps.processes.nodeop.planStop(
      Report.Actor.BatchOperator, "stop-relay", "retain disk state", {}, "relay"
    )
    expect(step.input).toEqual({ kind: "NodeopProcessSteps.StopInput", nodeName: "relay" })
    expect(step.runner).toBe(Steps.processes.nodeop.runStop)
  })

  it("stop waits for shutdown before unregistering and preserves disk data", async () => {
    const ctx = fixtureContext(sandbox()),
      signal = new AbortController().signal,
      stopped = new Deferred<void>(),
      running: NodeopProcess = Object.create(NodeopProcess.prototype),
      markerFile = Path.join(dir, "retained-chain-data")
    Fs.writeFileSync(markerFile, "retained")
    jest.spyOn(running, "stop").mockReturnValue(stopped.promise)
    jest.spyOn(ctx.processManager, "get").mockReturnValue(running)
    const remove = jest.spyOn(ctx.processManager, "remove").mockReturnValue(ctx.processManager),
      stopping = Steps.processes.nodeop.runStop(ctx,
        { kind: "NodeopProcessSteps.StopInput", nodeName: "relay" }, signal)
    expect(running.stop).toHaveBeenCalledWith(signal)
    expect(remove).not.toHaveBeenCalled()
    stopped.resolve()
    await stopping
    expect(remove).toHaveBeenCalledWith("relay")
    expect(Fs.readFileSync(markerFile, "utf8")).toBe("retained")
  })

  it("stop refuses a missing daemon", async () => {
    const ctx = fixtureContext(sandbox())
    jest.spyOn(ctx.processManager, "get").mockReturnValue(null)
    await expect(Steps.processes.nodeop.runStop(ctx,
      { kind: "NodeopProcessSteps.StopInput", nodeName: "absent" },
      new AbortController().signal)).rejects.toThrow(/not running/)
  })

  it("failed stop retains the registration for cleanup", async () => {
    const ctx = fixtureContext(sandbox()),
      failure = new Error("shutdown failed"),
      running: NodeopProcess = Object.create(NodeopProcess.prototype)
    jest.spyOn(running, "stop").mockRejectedValue(failure)
    jest.spyOn(ctx.processManager, "get").mockReturnValue(running)
    const remove = jest.spyOn(ctx.processManager, "remove").mockReturnValue(ctx.processManager)
    await expect(Steps.processes.nodeop.runStop(ctx,
      { kind: "NodeopProcessSteps.StopInput", nodeName: "relay" },
      new AbortController().signal)).rejects.toBe(failure)
    expect(remove).not.toHaveBeenCalled()
  })

  it("cancelled stop never touches the process manager", async () => {
    const ctx = fixtureContext(sandbox()),
      controller = new AbortController(),
      get = jest.spyOn(ctx.processManager, "get")
    controller.abort()
    await expect(Steps.processes.nodeop.runStop(ctx,
      { kind: "NodeopProcessSteps.StopInput", nodeName: "relay" },
      controller.signal)).rejects.toThrow()
    expect(get).not.toHaveBeenCalled()
  })

  it("start carries the target node name as typed input", () => {
    const step = Steps.processes.nodeop.planStart(
      Report.Actor.Producer,
      "start-node_00",
      "start node_00",
      {},
      "node_00"
    )
    expect(step.actor).toBe(Report.Actor.Producer)
    expect(step.input.kind).toBe("NodeopProcessSteps.StartInput")
    expect(step.input.nodeName).toBe("node_00")
    expect(typeof step.runner).toBe("function")
  })

  it("restart carries the target node name as typed input", () => {
    const step = Steps.processes.nodeop.planRestart(
      Report.Actor.Underwriter,
      "restart-node_04",
      "relaunch node_04 after sync",
      {},
      "node_04"
    )
    expect(step.actor).toBe(Report.Actor.Underwriter)
    expect(step.input.kind).toBe("NodeopProcessSteps.RestartInput")
    expect(step.input.nodeName).toBe("node_04")
    expect(typeof step.runner).toBe("function")
  })

  it("start delegates to NodeopProcess.startWithRecovery (dirty-chainbase resilient)", async () => {
    const ctx = fixtureContext(sandbox())
    const bios = NodeConfig.plan(ctx.config).find(
      planned => planned.role === NodeRole.bios
    )
    const recoverySpy = jest
      .spyOn(NodeopProcess, "startWithRecovery")
      // strictNullChecks is off — `undefined` is assignable to `NodeopProcess`
      // here with no cast; the test only asserts on the call args, never the
      // resolved value.
      .mockResolvedValue(undefined)
    await Steps.processes.nodeop.runStart(
      ctx,
      { kind: "NodeopProcessSteps.StartInput", nodeName: bios.name },
      new AbortController().signal
    )
    expect(recoverySpy).toHaveBeenCalledWith(
      ctx.processManager,
      expect.objectContaining({
        node: expect.objectContaining({ name: bios.name, role: NodeRole.bios })
      })
    )
  })

  it("start launches an api node with NO operator accounts and NO daemon args", async () => {
    const ctx = fixtureContext(sandbox()),
      apiNode = NodeConfig.plan(ctx.config).find(
        planned => planned.role === NodeRole.api
      ),
      recoverySpy = jest
        .spyOn(NodeopProcess, "startWithRecovery")
        .mockResolvedValue(undefined)
    await Steps.processes.nodeop.runStart(
      ctx,
      { kind: "NodeopProcessSteps.StartInput", nodeName: apiNode.name },
      new AbortController().signal
    )
    expect(recoverySpy).toHaveBeenCalledWith(ctx.processManager, {
      node: expect.objectContaining({ name: apiNode.name, role: NodeRole.api }),
      operators: [],
      extraArgs: []
    })
  })

  it("start leaves the launch form at BOOTSTRAP (SHARED-25 rules not yet armed)", async () => {
    // The create-path spawn runs DURING bootstrap, so it must not carry the
    // post-bootstrap deadlines — the author's directive is that none of the
    // rules apply until a complete bootstrap.
    const ctx = fixtureContext(sandbox()),
      bios = NodeConfig.plan(ctx.config).find(
        planned => planned.role === NodeRole.bios
      ),
      recoverySpy = jest
        .spyOn(NodeopProcess, "startWithRecovery")
        .mockResolvedValue(undefined)
    await Steps.processes.nodeop.runStart(
      ctx,
      { kind: "NodeopProcessSteps.StartInput", nodeName: bios.name },
      new AbortController().signal
    )
    expect(recoverySpy.mock.calls[0][1].postBootstrap).toBeUndefined()
  })

  it("restart relaunches in the POST-BOOTSTRAP form (SHARED-25)", async () => {
    // The sync gate has already put a complete chain under the node, so the
    // relaunch is post-bootstrap — and that is NOT implied by `relaunch`, which
    // in-bootstrap dirty-chainbase recovery also sets.
    const ctx = fixtureContext(sandbox()),
      node = NodeConfig.plan(ctx.config).find(
        planned => planned.role === NodeRole.batch_operator
      ),
      operator = operatorAccount(node.batchOperatorLabel, OperatorType.BATCH)
    ctx.keyStore.setOperator(operator)
    ctx.outputs.set(OperatorDaemonArtifactsKey, artifactsFixture)
    // A CONSTRUCTED (never started) process satisfies the running-nodeop
    // assertion; `stop()` is a no-op without a child and `remove()` accepts it.
    await NodeopProcess.create(ctx.processManager, {
      node,
      operators: [operator]
    })

    const depotHead = 42
    jest.spyOn(WireClient.prototype, "getHead").mockResolvedValue(depotHead)
    jest.spyOn(NodeopProcess.prototype, "head").mockResolvedValue(depotHead)
    const recoverySpy = jest
      .spyOn(NodeopProcess, "startWithRecovery")
      .mockResolvedValue(undefined)

    await Steps.processes.nodeop.runRestart(
      ctx,
      { kind: "NodeopProcessSteps.RestartInput", nodeName: node.name },
      new AbortController().signal
    )
    expect(recoverySpy).toHaveBeenCalledWith(
      ctx.processManager,
      expect.objectContaining({ relaunch: true, postBootstrap: true })
    )
  })

  describe("batch-operator launch args", () => {
    it.each([NodeRole.bios, NodeRole.producer, NodeRole.api])(
      "gives %s nodes no Ethereum signing configuration or artifact dependency",
      role => {
        const ctx = fixtureContext(sandbox()),
          node = NodeConfig.plan(ctx.config).find(
            planned => planned.role === role
          )
        expect(node).toBeDefined()
        expect(
          Steps.processes.nodeop.resolveOperatorDaemonArgs(ctx, node, null)
        ).toEqual([])
      }
    )

    /** Start the first planned batch-operator node of `ctx`; return the extra args it got. */
    async function startBatchOperator(
      ctx: ReturnType<typeof fixtureContext>
    ): Promise<string[]> {
      const node = NodeConfig.plan(ctx.config).find(
          planned => planned.role === NodeRole.batch_operator
        ),
        recoverySpy = jest
          .spyOn(NodeopProcess, "startWithRecovery")
          .mockResolvedValue(undefined)
      ctx.keyStore.setOperator(
        operatorAccount(node.batchOperatorLabel, OperatorType.BATCH)
      )
      await Steps.processes.nodeop.runStart(
        ctx,
        { kind: "NodeopProcessSteps.StartInput", nodeName: node.name },
        new AbortController().signal
      )
      return recoverySpy.mock.calls[0][1].extraArgs
    }

    it("starts SYNC-ONLY under an external-outpost config — no batch_operator_plugin, no outpost client", async () => {
      // No daemon artifacts are prepared: the sync-only start must not need them.
      const extraArgs = await startBatchOperator(
        fixtureContext({
          ...sandbox(),
          externalOutposts: fixtureExternalOutposts()
        })
      )
      expect(extraArgs).toEqual(OperatorDaemonTool.batchOperatorSyncArgs())
      expect(extraArgs).not.toContain("--plugin")
      expect(extraArgs).not.toContain("--outpost-ethereum-client")
      expect(extraArgs).not.toContain("--outpost-ethereum-client-config-file")
      expect(extraArgs).not.toContain("--outpost-solana-client")
    })

    it("starts with the full OPP daemon args against local outposts", async () => {
      const ctx = fixtureContext(sandbox())
      ctx.outputs.set(OperatorDaemonArtifactsKey, artifactsFixture)
      const extraArgs = await startBatchOperator(ctx)
      expect(extraArgs).toContain("--outpost-ethereum-client-config-file")
      expect(extraArgs).toContain(
        artifactsFixture.ethereumClientConfigurationFile
      )
      expect(extraArgs).not.toContain("--outpost-ethereum-client")
      expect(extraArgs).toContain("--outpost-solana-client")
      expect(extraArgs.slice(0, 2)).toEqual(
        OperatorDaemonTool.batchOperatorSyncArgs()
      )
    })
  })

  describe("verify synced", () => {
    it("carries the target node name as typed input", () => {
      const step = Steps.processes.nodeop.planVerifySynced(
        Report.Actor.BatchOperator,
        "verify-node_04-synced",
        "node_04 synced",
        {},
        "node_04"
      )
      expect(step.actor).toBe(Report.Actor.BatchOperator)
      expect(step.input.kind).toBe("NodeopProcessSteps.VerifySyncedInput")
      expect(step.input.nodeName).toBe("node_04")
    })

    it("passes once the node's local head reaches the depot head", async () => {
      const ctx = fixtureContext(sandbox()),
        node = NodeConfig.plan(ctx.config).find(
          planned => planned.role === NodeRole.batch_operator
        )
      // A CONSTRUCTED (never started) process satisfies the running-nodeop assertion.
      await NodeopProcess.create(ctx.processManager, { node })
      jest.spyOn(WireClient.prototype, "getHead").mockResolvedValue(42)
      jest.spyOn(NodeopProcess.prototype, "head").mockResolvedValue(42)
      await expect(
        Steps.processes.nodeop.runVerifySynced(
          ctx,
          { kind: "NodeopProcessSteps.VerifySyncedInput", nodeName: node.name },
          new AbortController().signal
        )
      ).resolves.toBeUndefined()
    })

    it("fails when the node is not a running nodeop", async () => {
      await expect(
        Steps.processes.nodeop.runVerifySynced(
          fixtureContext(sandbox()),
          { kind: "NodeopProcessSteps.VerifySyncedInput", nodeName: "node_99" },
          new AbortController().signal
        )
      ).rejects.toThrow(/node_99 is not a running nodeop/)
    })
  })

  describe("resolveOperators (exported for ClusterManager.run reuse)", () => {
    it("bios node falls back to the dev K1+BLS keys when the key store has no bios entry", () => {
      // A cluster directory written before `ClusterBuild.create` seeded the
      // bios account — such a cluster is a KEY-mode dev-key cluster by
      // definition, so the dev pair IS its genesis material.
      const ctx = fixtureContext()
      const node = testNode(ctx, NodeRole.bios, 0, "bios")
      const [operator] = Steps.processes.nodeop.resolveOperators(ctx, node)
      expect(operator.label).toBe(NodeConfig.BiosName)
      expect(operator.type).toBe(OperatorType.PRODUCER)
      expect(operator.wire.type).toBe(KeyType.K1)
      expect(operator.wireFinalizer?.type).toBe(KeyType.BLS)
    })

    it("bios node prefers the SEEDED genesis account from ctx.keyStore", () => {
      // `ClusterBuild.create` seeds this from
      // `ClusterConfigProvider.resolveWithBiosKeys`, so an SSM cluster's
      // GENERATED bios keys — not the dev pair — reach the nodeop args.
      const ctx = fixtureContext(),
        seeded: OperatorAccount = {
          label: NodeConfig.BiosName,
          publicationLabel: NodeConfig.BiosName,
          account: NodeConfig.BiosProducer,
          type: OperatorType.UNKNOWN,
          wire: {
            type: KeyType.K1,
            publicKey: "PUB_K1_generatedBios",
            privateKey: "PVT_K1_generatedBios"
          },
          wireFinalizer: {
            type: KeyType.BLS,
            publicKey: "PUB_BLS_generatedBios",
            privateKey: "PVT_BLS_generatedBios",
            proofOfPossession: "SIG_BLS_generatedBios"
          }
        }
      ctx.keyStore.setOperator(seeded)
      const node = testNode(ctx, NodeRole.bios, 0, "bios")
      expect(Steps.processes.nodeop.resolveOperators(ctx, node)).toEqual([
        seeded
      ])
    })

    it("producer node resolves ONE provisioned account per hosted producer, in order", () => {
      // Materialization gave every account the node's K1 and its OWN finalizer key — the
      // uniqueness `regfinkey` demands. Resolution must hand back all of them, not just the
      // first, or the node launches able to vote for only one of the producers it runs.
      const ctx = fixtureContext(),
        hosted: OperatorAccount[] = ["defproducera", "defproducerb"].map(
          label => ({
            label,
            publicationLabel: label,
            account: label,
            type: OperatorType.PRODUCER,
            wire: {
              type: KeyType.K1 as const,
              publicKey: "PUB_K1_node1",
              privateKey: "PVT_K1_node1"
            },
            wireFinalizer: {
              type: KeyType.BLS as const,
              publicKey: `PUB_BLS_${label}`,
              privateKey: `PVT_BLS_${label}`,
              proofOfPossession: `SIG_BLS_${label}`
            }
          })
        )
      hosted.forEach(operator => ctx.keyStore.setOperator(operator))
      const node = testNode(ctx, NodeRole.producer, 1, "node_01", [
        "defproducera",
        "defproducerb"
      ])
      const operators = Steps.processes.nodeop.resolveOperators(ctx, node)
      expect(operators.map(operator => operator.account)).toEqual([
        "defproducera",
        "defproducerb"
      ])
      // One shared block-signing K1, two DISTINCT finalizer keys.
      expect(
        new Set(operators.map(operator => operator.wire.publicKey)).size
      ).toBe(1)
      expect(
        new Set(operators.map(operator => operator.wireFinalizer?.publicKey))
          .size
      ).toBe(2)
    })

    it("throws when a hosted producer account was never provisioned", () => {
      // Synthesizing a stand-in from the node's keys would launch a node holding a finalizer
      // key no producer ever registered — it would sign nothing the policy accepts.
      const ctx = fixtureContext()
      const node = testNode(ctx, NodeRole.producer, 1, "node_01", [
        "defproducera"
      ])
      expect(() => Steps.processes.nodeop.resolveOperators(ctx, node)).toThrow(
        /has not been provisioned/
      )
    })

    it("batch-operator node resolves the provisioned account from ctx.keyStore", () => {
      const ctx = fixtureContext()
      const provisioned = fixtureOperatorAccount(
        "batchopaaaa",
        OperatorType.BATCH
      )
      ctx.keyStore.setOperator(provisioned)
      const node = testNode(
        ctx,
        NodeRole.batch_operator,
        2,
        "node_02",
        [],
        "batchopaaaa"
      )
      expect(Steps.processes.nodeop.resolveOperators(ctx, node)).toEqual([
        provisioned
      ])
    })

    it("underwriter node resolves the provisioned account from ctx.keyStore", () => {
      const ctx = fixtureContext()
      const provisioned = fixtureOperatorAccount(
        "underwriteraaaa",
        OperatorType.UNDERWRITER
      )
      ctx.keyStore.setOperator(provisioned)
      const node = testNode(
        ctx,
        NodeRole.underwriter,
        3,
        "node_03",
        [],
        null,
        "underwriteraaaa"
      )
      expect(Steps.processes.nodeop.resolveOperators(ctx, node)).toEqual([
        provisioned
      ])
    })

    it("throws when an operator node names no batch/underwriter label", () => {
      const ctx = fixtureContext()
      const node = testNode(ctx, NodeRole.batch_operator, 4, "node_04")
      expect(() => Steps.processes.nodeop.resolveOperators(ctx, node)).toThrow(
        /has no operator label/
      )
    })

    it("resolves NO operator account for an api node", () => {
      // An API node acts for no account — nothing signs on it — so the key
      // store is never consulted, and an empty one must not throw.
      const ctx = fixtureContext(),
        apiNode = NodeConfig.plan(ctx.config).find(
          planned => planned.role === NodeRole.api
        )
      expect(Steps.processes.nodeop.resolveOperators(ctx, apiNode)).toEqual([])
    })

    it("throws when the named operator label has not been provisioned in ctx.keyStore", () => {
      const ctx = fixtureContext()
      const node = testNode(
        ctx,
        NodeRole.batch_operator,
        5,
        "node_05",
        [],
        "unprovisioned"
      )
      expect(() => Steps.processes.nodeop.resolveOperators(ctx, node)).toThrow(
        /has not been provisioned/
      )
    })
  })

  describe("resolveOperatorDaemonArgs (exported for ClusterManager.run reuse)", () => {
    it("returns [] for a bios node", () => {
      const ctx = fixtureContext()
      const node = testNode(ctx, NodeRole.bios, 0, "bios")
      expect(
        Steps.processes.nodeop.resolveOperatorDaemonArgs(
          ctx,
          node,
          fixtureOperatorAccount(NodeConfig.BiosName, OperatorType.PRODUCER)
        )
      ).toEqual([])
    })

    it("returns [] for a producer node", () => {
      const ctx = fixtureContext()
      const node = testNode(ctx, NodeRole.producer, 1, "node_01", [
        "defproducera"
      ])
      expect(
        Steps.processes.nodeop.resolveOperatorDaemonArgs(
          ctx,
          node,
          fixtureOperatorAccount("defproducera", OperatorType.PRODUCER)
        )
      ).toEqual([])
    })

    it("returns [] for an api node — no operator account, no daemon artifacts needed", () => {
      // `runStart` hands `resolveOperators(...)[0]` straight through — absent for
      // an api node — and no daemon artifacts are prepared here; neither is read.
      const ctx = fixtureContext(),
        apiNode = NodeConfig.plan(ctx.config).find(
          planned => planned.role === NodeRole.api
        )
      expect(
        Steps.processes.nodeop.resolveOperatorDaemonArgs(
          ctx,
          apiNode,
          Steps.processes.nodeop.resolveOperators(ctx, apiNode)[0]
        )
      ).toEqual([])
    })

    it("builds batch-operator daemon args for a batch_operator node", () => {
      const ctx = fixtureContext()
      ctx.outputs.set(OperatorDaemonArtifactsKey, artifactsFixture)
      const account = fixtureOperatorAccount("batchopaaaa", OperatorType.BATCH)
      const node = testNode(
        ctx,
        NodeRole.batch_operator,
        2,
        "node_02",
        [],
        "batchopaaaa"
      )
      const args = Steps.processes.nodeop.resolveOperatorDaemonArgs(
        ctx,
        node,
        account
      )
      expect(args).toEqual(
        expect.arrayContaining([
          "--batch-operator-account",
          "acct.batchopaaaa"
        ])
      )
      // The depot matches this argv against `sysio.opreg::operators`, which is
      // keyed by the ON-CHAIN account — passing the handle would start a daemon
      // that silently matches no operator row.
      expect(valuesOf(args, "--batch-operator-account")).toEqual([
        account.account
      ])
      expect(valuesOf(args, "--batch-operator-account")).not.toEqual([
        account.label
      ])
    })

    it("rejects the retired swap-underwriter daemon role", () => {
      const ctx = fixtureContext()
      ctx.outputs.set(OperatorDaemonArtifactsKey, artifactsFixture)
      const account = fixtureOperatorAccount(
        "underwriteraaaa",
        OperatorType.UNDERWRITER
      )
      const node = testNode(
        ctx,
        NodeRole.underwriter,
        3,
        "node_03",
        [],
        null,
        "underwriteraaaa"
      )
      expect(() =>
        Steps.processes.nodeop.resolveOperatorDaemonArgs(ctx, node, account)
      ).toThrow(/Only batch operators run an OPP daemon/)
    })

    it("throws when the operator daemon artifacts have not been prepared yet", () => {
      const ctx = fixtureContext()
      const account = fixtureOperatorAccount("batchopbbbb", OperatorType.BATCH)
      const node = testNode(
        ctx,
        NodeRole.batch_operator,
        4,
        "node_04",
        [],
        "batchopbbbb"
      )
      expect(() =>
        Steps.processes.nodeop.resolveOperatorDaemonArgs(ctx, node, account)
      ).toThrow(/Missing asserted output/)
    })
  })
})
