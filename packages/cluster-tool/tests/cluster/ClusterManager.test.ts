import { spawn } from "node:child_process"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import {
  AWSAccountName,
  ClusterFiles,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  OutpostChainCodename,
  ProcessSignalName,
  type ClusterConfig
} from "@wireio/cluster-tool-shared"
import { PidSources } from "@wireio/debugging-shared"
import { Deferred, guard } from "@wireio/shared"
import { ClusterManager, ClusterState } from "@wireio/cluster-tool"
import { WireWallet } from "@wireio/cluster-tool/clients/wire"
import { AnvilProcess, NodeopProcess } from "@wireio/cluster-tool/cluster/processes"
import {
  BindConfigProvider,
  ClusterConfigProvider,
  NodeConfig,
  NodeRole,
  SSMClientProvider
} from "@wireio/cluster-tool/config"
import { ClusterBuildDefaults, Steps } from "@wireio/cluster-tool/orchestration"
import { OperatorDaemonTool } from "@wireio/cluster-tool/tools/wire"
import { fixtureConfig } from "../config/clusterConfigFixture.js"
import { fixtureExternalOutposts } from "../config/resolveEnvironmentFixture.js"
import { ExecutableFixture } from "../fixtures/ExecutableFixture.js"

const mockSend = jest.fn()
// A DeleteParameterCommand that EXPLODES if anything ever constructs one — the
// mock itself is the tripwire for a regression that re-introduces deletion.
const mockDeleteParameterCommand = jest.fn().mockImplementation(() => {
  throw new Error("destroy must NEVER construct a DeleteParameterCommand")
})
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  GetParameterCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "GetParameter", input })),
  PutParameterCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "PutParameter", input })),
  DeleteParameterCommand: mockDeleteParameterCommand
}))

describe("ClusterManager.assertClusterStopped", () => {
  let dir: string

  beforeEach(() => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "cluster-manager-"))
  })

  afterEach(() => {
    Fs.rmSync(dir, { recursive: true, force: true })
  })

  /** A `ClusterConfig` rooted at the temp dir, with `dataPath` pointed at `dataPath`. */
  function configWithDataPath(dataPath: string) {
    return fixtureConfig({ clusterPath: dir, dataPath })
  }

  it("passes when the data dir does not exist", () => {
    expect(() =>
      ClusterManager.assertClusterStopped(configWithDataPath(Path.join(dir, "data")))
    ).not.toThrow()
  })

  it("passes when a pidfile is stale (its pid is no longer alive)", () => {
    const dataPath = Path.join(dir, "data"),
      nodeDirectory = Path.join(dataPath, "node_bios")
    Fs.mkdirSync(nodeDirectory, { recursive: true })
    // A pid number far past any real pid — guaranteed not alive (ESRCH).
    Fs.writeFileSync(Path.join(nodeDirectory, "node_bios.pid"), "987654321")
    expect(() => ClusterManager.assertClusterStopped(configWithDataPath(dataPath))).not.toThrow()
  })

  it("throws, naming the live pid, when a pidfile points at a still-running process", async () => {
    const child = spawn(ExecutableFixture.Sleep, ["300"], { stdio: "ignore" })
    try {
      const dataPath = Path.join(dir, "data"),
        nodeDirectory = Path.join(dataPath, "node_bios")
      Fs.mkdirSync(nodeDirectory, { recursive: true })
      Fs.writeFileSync(Path.join(nodeDirectory, "node_bios.pid"), String(child.pid))
      expect(() =>
        ClusterManager.assertClusterStopped(configWithDataPath(dataPath))
      ).toThrow(new RegExp(`live pid\\(s\\): ${child.pid}`))
    } finally {
      child.kill("SIGKILL")
      await new Promise<void>(resolve => child.once("exit", () => resolve()))
    }
  })
})

describe("ClusterManager.prepareClusterPath", () => {
  /** Node dir seeded under the cluster's data dir — the shape the scan walks. */
  const NodeName = "node_bios"
  /** Written into the cluster dir; its survival IS the "no wipe" assertion. */
  const MarkerFilename = "marker.txt"
  const MarkerContent = "pre-existing cluster content"
  /** A pid far past any real pid — guaranteed not alive (ESRCH). */
  const StalePid = 987_654_321

  let root: string, clusterPath: string, markerFile: string

  /**
   * A LIVE pid with a real child behind it (never incidental process
   * ancestry). It blocks on its stdin pipe, so it lives EXACTLY as long as
   * this worker: afterAll kills it on the normal path, and if the worker dies
   * any other way the pipe EOF drains its event loop and it exits on its own.
   * Deliberately NOT unref'd — a failed reap must show up as a leaked handle.
   */
  let liveChild: ReturnType<typeof spawn>

  beforeAll(() => {
    liveChild = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"]
    })
    expect(liveChild.pid).toBeGreaterThan(0)
  })

  afterAll(async () => {
    // Await "close" (exit + stdio teardown), not "exit": the stdin pipe socket
    // and the child handle must be FULLY gone before the worker tears down.
    const closed = Deferred.useCallback<void>(deferred => {
      if (liveChild.exitCode != null || liveChild.signalCode != null) {
        deferred.resolve()
        return
      }
      liveChild.once("close", () => deferred.resolve())
    }).promise
    liveChild.stdin.destroy()
    // Best-effort signal — ESRCH if the child already exited.
    guard(() => process.kill(liveChild.pid, ProcessSignalName.SIGKILL))
    await closed
  })

  beforeEach(() => {
    root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "cluster-manager-force-"))
    clusterPath = Path.join(root, "cluster")
    markerFile = Path.join(clusterPath, MarkerFilename)
    Fs.mkdirSync(clusterPath, { recursive: true })
    Fs.writeFileSync(markerFile, MarkerContent)
  })

  afterEach(() => {
    Fs.rmSync(root, { recursive: true, force: true })
  })

  /** Seed a pidfile exactly where the live-pid scan looks: `data/<node>/<node>.pid`. */
  function writePidFile(pid: number): void {
    const nodeDirectory = Path.join(
      clusterPath,
      ClusterConfigProvider.DataSubpath,
      NodeName
    )
    Fs.mkdirSync(nodeDirectory, { recursive: true })
    Fs.writeFileSync(
      Path.join(nodeDirectory, `${NodeName}${PidSources.PidExt}`),
      String(pid)
    )
  }

  it("removes the pre-existing cluster path when force is set", () => {
    ClusterManager.prepareClusterPath({ force: true, clusterPath })
    expect(Fs.existsSync(markerFile)).toBe(false)
    expect(Fs.existsSync(clusterPath)).toBe(false)
  })

  it("removes it when every pidfile is stale", () => {
    writePidFile(StalePid)
    ClusterManager.prepareClusterPath({ force: true, clusterPath })
    expect(Fs.existsSync(clusterPath)).toBe(false)
  })

  it("REFUSES an existing path without force, leaving it untouched", () => {
    // Never a silent overlay: the previous cluster's block logs, chain state
    // and stale pidfiles would be inherited under a freshly written genesis.
    expect(() => ClusterManager.prepareClusterPath({ clusterPath })).toThrow(
      /already exists .* pass --force to replace it/
    )
    expect(() =>
      ClusterManager.prepareClusterPath({ force: false, clusterPath })
    ).toThrow(/already exists .* pass --force to replace it/)
    expect(Fs.existsSync(markerFile)).toBe(true)
    expect(Fs.readFileSync(markerFile, "utf8")).toBe(MarkerContent)
  })

  it("refuses to remove a cluster whose pidfile names a LIVE pid", () => {
    writePidFile(liveChild.pid)
    expect(() =>
      ClusterManager.prepareClusterPath({ force: true, clusterPath })
    ).toThrow(new RegExp(`live pid\\(s\\): ${liveChild.pid}`))
    expect(Fs.existsSync(markerFile)).toBe(true)
  })

  it("is a no-op when the cluster path does not exist — with or without force", () => {
    const missing = Path.join(root, "never-created")
    expect(() =>
      ClusterManager.prepareClusterPath({ force: true, clusterPath: missing })
    ).not.toThrow()
    expect(() =>
      ClusterManager.prepareClusterPath({ clusterPath: missing })
    ).not.toThrow()
    expect(Fs.existsSync(missing)).toBe(false)
  })
})

// ProcessManager.setClusterPath is once-per-process (idempotent for the same
// value), so every destroy() and run() in this file must target the SAME
// cluster root.
const pinnedClusterRoot = Fs.mkdtempSync(
  Path.join(Os.tmpdir(), "cluster-manager-pinned-")
)

describe("ClusterManager.create", () => {
  let root: string

  beforeEach(() => {
    root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "cluster-create-"))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(root, { recursive: true, force: true })
  })

  it("composes the bootstrap with the Solana outpost launch and automatic underwriting", async () => {
    // Rejecting stops `create` at the composition seam, before any launch.
    const composed = new Error("composed"),
      compose = jest
        .spyOn(ClusterBuildDefaults, "create")
        .mockRejectedValue(composed),
      options = { clusterPath: Path.join(root, "cluster") }
    await expect(ClusterManager.create(options)).rejects.toBe(composed)
    expect(compose).toHaveBeenCalledTimes(1)
    expect(compose).toHaveBeenCalledWith(options, {
      launchSolanaOutpost: true,
      enableAutomaticUnderwriting: true
    })
  })

  it("rejects an invalid challenge window BEFORE --force removes an existing cluster path", async () => {
    const clusterPath = Path.join(root, "cluster"),
      sentinel = Path.join(clusterPath, "review-sentinel")
    Fs.mkdirSync(clusterPath, { recursive: true })
    Fs.writeFileSync(sentinel, "")
    for (const syndicationChallengeWindowSec of [0, -1, 1.5, 4_294_967_296]) {
      await expect(
        ClusterManager.create({
          clusterPath,
          force: true,
          syndicationChallengeWindowSec
        })
      ).rejects.toThrow(/syndicationChallengeWindowSec must be a positive uint32/)
      expect(Fs.existsSync(sentinel)).toBe(true)
    }
  })
})

describe("ClusterManager.destroy", () => {
  /** The shared-root `ClusterConfig`, its dataPath laid out like a real cluster. */
  function destroyConfig() {
    return fixtureConfig({
      clusterPath: pinnedClusterRoot,
      dataPath: Path.join(pinnedClusterRoot, "data")
    })
  }

  beforeEach(() => {
    Fs.mkdirSync(Path.join(pinnedClusterRoot, "data", "node_bios"), { recursive: true })
  })

  afterAll(() => {
    Fs.rmSync(pinnedClusterRoot, { recursive: true, force: true })
  })

  it("sets the process-manager cluster path itself and removes the cluster directory", async () => {
    await expect(ClusterManager.destroy(destroyConfig())).resolves.toBeUndefined()
    expect(Fs.existsSync(pinnedClusterRoot)).toBe(false)
  })

  it("prunes a stale pidfile via the orphan sweep and still removes the directory", async () => {
    // A pid number far past any real pid — guaranteed not alive (ESRCH).
    Fs.writeFileSync(
      Path.join(pinnedClusterRoot, "data", "node_bios", "node_bios.pid"),
      "987654321"
    )
    await expect(ClusterManager.destroy(destroyConfig())).resolves.toBeUndefined()
    expect(Fs.existsSync(pinnedClusterRoot)).toBe(false)
  })

  describe("D21 — destroy NEVER deletes an SSM secret", () => {
    /** Every region a key is replicated to (no primary). */
    const SSMRegions = ["us-east-1", "eu-west-1"]

    /** The shared-root config, resolved under an SSM signature provider. */
    function ssmDestroyConfig(overrides: Partial<ClusterConfig> = {}) {
      return fixtureConfig({
        clusterPath: pinnedClusterRoot,
        dataPath: Path.join(pinnedClusterRoot, "data"),
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: {
            awsRegions: SSMRegions,
            awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
          },
          kms: null,
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
        },
        awsClusterNodeConfig: {
          account: AWSAccountName.test,
          regions: SSMRegions,
          ssm: null,
          kms: null
        },
        ...overrides
      })
    }

    beforeEach(() => {
      mockSend.mockReset()
      mockDeleteParameterCommand.mockClear()
    })

    it("issues ZERO DeleteParameter calls — a published parameter is the account's key identity", async () => {
      await expect(
        ClusterManager.destroy(ssmDestroyConfig())
      ).resolves.toBeUndefined()
      // Nothing was constructed, and nothing was sent to AWS at all.
      expect(mockDeleteParameterCommand).not.toHaveBeenCalled()
      expect(mockSend).not.toHaveBeenCalled()
      expect(Fs.existsSync(pinnedClusterRoot)).toBe(false)
    })

    it("the provider exposes no delete surface for a regression to reach for", () => {
      expect(SSMClientProvider).not.toHaveProperty("deleteParameter")
    })

    it("removes the cluster directory even with NO cluster-keys.json", async () => {
      expect(
        Fs.existsSync(Path.join(pinnedClusterRoot, ClusterFiles.KeysFilename))
      ).toBe(false)
      await expect(
        ClusterManager.destroy(ssmDestroyConfig())
      ).resolves.toBeUndefined()
      expect(Fs.existsSync(pinnedClusterRoot)).toBe(false)
    })

    it("removes the cluster directory even when the ids cannot be rendered", async () => {
      // A half-built cluster: `create` aborted before the AWS placement
      // resolved, so `signatureProviderKeyPublications` throws. The guarded
      // rendering must degrade to a warning, never strand the directory.
      await expect(
        ClusterManager.destroy(ssmDestroyConfig({ awsClusterNodeConfig: null }))
      ).resolves.toBeUndefined()
      expect(Fs.existsSync(pinnedClusterRoot)).toBe(false)
    })
  })
})

describe("ClusterManager.run", () => {
  /**
   * The call-log entry each `resumeProduction` records — a node start records
   * that node's name instead.
   */
  const ResumeProductionEvent = "resume-production"

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(() => {
    Fs.rmSync(pinnedClusterRoot, { recursive: true, force: true })
  })

  it("includes Node Fetch blocking in the resolved-port refusal message", async () => {
    const config = fixtureConfig({
      clusterPath: pinnedClusterRoot,
      dataPath: Path.join(pinnedClusterRoot, "data")
    })
    Fs.mkdirSync(pinnedClusterRoot, { recursive: true })
    ClusterState.saveKeys(config, { nodes: [], operators: [] })
    jest.spyOn(BindConfigProvider, "claimResolved").mockResolvedValue(false)
    const start = jest
      .spyOn(Steps.processes.kiod, "runStart")
      .mockRejectedValue(new Error("relaunch must stop before starting kiod"))
    await expect(ClusterManager.run(config)).rejects.toThrow(
      /blocked by Node Fetch/
    )
    expect(start).not.toHaveBeenCalled()
  })

  it("starts API nodes after every producer and before production resumes, operators after it resumes", async () => {
    // External-outpost mode with the debugging server off narrows the relaunch
    // to its nodeop waves: no local anvil / validator, no epoch-advance gate.
    const config = fixtureConfig({
        clusterPath: pinnedClusterRoot,
        dataPath: Path.join(pinnedClusterRoot, "data"),
        // Only its presence matters: it selects external-outpost mode, and the
        // artifact preparation that reads its values is stubbed below.
        externalOutposts: fixtureExternalOutposts(),
        debuggingServerEnabled: false
      }),
      order: string[] = []
    // `run` reloads the keys `create` persisted; an empty set suffices because
    // operator resolution is stubbed below.
    Fs.mkdirSync(pinnedClusterRoot, { recursive: true })
    ClusterState.saveKeys(config, { nodes: [], operators: [] })
    // Every other seam would probe host ports, spawn a daemon, or dial a
    // chain; the start + resume spies record the call order under test.
    jest.spyOn(BindConfigProvider, "claimResolved").mockResolvedValue(true)
    jest.spyOn(Steps.processes.kiod, "runStart").mockResolvedValue(undefined)
    jest.spyOn(WireWallet.prototype, "unlock").mockResolvedValue(undefined)
    jest.spyOn(Steps.processes.nodeop, "resolveOperators").mockReturnValue([])
    jest
      .spyOn(Steps.processes.nodeop, "resolveOperatorDaemonArgs")
      .mockReturnValue([])
    jest
      .spyOn(NodeopProcess, "startWithRecovery")
      .mockImplementation(async (_manager, options) => {
        order.push(options.node.name)
        // strictNullChecks is off — `run` never reads the resolved process.
        return undefined
      })
    jest
      .spyOn(NodeopProcess, "resumeProduction")
      .mockImplementation(async () => {
        order.push(ResumeProductionEvent)
      })
    jest
      .spyOn(Steps.externalOutpost, "runHeadBlockAdvance")
      .mockResolvedValue(undefined)
    jest
      .spyOn(OperatorDaemonTool, "runArtifactPreparation")
      .mockResolvedValue(undefined)

    await ClusterManager.run(config)

    const nodes = NodeConfig.plan(config),
      startsOf = (predicate: (node: NodeConfig) => boolean) =>
        nodes.filter(predicate).map(node => order.indexOf(node.name)),
      producerStarts = startsOf(node => node.role === NodeRole.producer),
      apiStarts = startsOf(node => node.role === NodeRole.api),
      operatorStarts = startsOf(node => NodeConfig.isOperatorRole(node.role))
    // Positive controls: every planned node started, production resumed, and
    // no compared wave is empty — otherwise the orderings hold vacuously.
    expect(order).toEqual(expect.arrayContaining(nodes.map(node => node.name)))
    expect(order).toContain(ResumeProductionEvent)
    expect(producerStarts).not.toHaveLength(0)
    expect(apiStarts).not.toHaveLength(0)
    expect(operatorStarts).not.toHaveLength(0)

    expect(Math.min(...apiStarts)).toBeGreaterThan(Math.max(...producerStarts))
    expect(Math.max(...apiStarts)).toBeLessThan(
      order.indexOf(ResumeProductionEvent)
    )
    expect(Math.min(...operatorStarts)).toBeGreaterThan(
      order.lastIndexOf(ResumeProductionEvent)
    )
  })
})

describe("ClusterManager.run epoch-advance liveness gate", () => {
  /** The indices the gate reads once the operator nodes have started. */
  const StartIndices = {
      [OutpostChainCodename.ETHEREUM]: 4,
      [OutpostChainCodename.SOLANA]: 2
    },
    /** Ethereum decided an epoch past its start index, Solana not: the gate must keep waiting. */
    OneChainAdvanced = {
      [OutpostChainCodename.ETHEREUM]: 5,
      [OutpostChainCodename.SOLANA]: 2
    },
    /** Both chains decided an epoch past their start indices: the cluster is live. */
    BothChainsAdvanced = {
      [OutpostChainCodename.ETHEREUM]: 5,
      [OutpostChainCodename.SOLANA]: 3
    }

  /** The `sysio.msgch::outpcons` rows of chains whose last accepted winners are `epochs`. */
  function decided(
    epochs: Record<OutpostChainCodename, number>
  ): Awaited<ReturnType<typeof Steps.contracts.sysio.msgch.readOutpostConsensus>> {
    return {
      [OutpostChainCodename.ETHEREUM]: { epoch_index: epochs[OutpostChainCodename.ETHEREUM] },
      [OutpostChainCodename.SOLANA]: { epoch_index: epochs[OutpostChainCodename.SOLANA] }
    } as Awaited<ReturnType<typeof Steps.contracts.sysio.msgch.readOutpostConsensus>>
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(() => {
    Fs.rmSync(pinnedClusterRoot, { recursive: true, force: true })
  })

  /**
   * Stub every seam of a LOCAL relaunch up to the gate — node starts, production resume, the
   * outpost chain daemons and the operator artifacts — so `run` reaches the epoch-advance gate
   * without spawning a daemon or dialing a chain.
   *
   * @returns The relaunched cluster's config.
   */
  function stubLocalRelaunch(): ClusterConfig {
    const config = fixtureConfig({
      clusterPath: pinnedClusterRoot,
      dataPath: Path.join(pinnedClusterRoot, "data"),
      debuggingServerEnabled: false
    })
    Fs.mkdirSync(pinnedClusterRoot, { recursive: true })
    ClusterState.saveKeys(config, { nodes: [], operators: [] })
    jest.spyOn(BindConfigProvider, "claimResolved").mockResolvedValue(true)
    jest.spyOn(Steps.processes.kiod, "runStart").mockResolvedValue(undefined)
    jest.spyOn(WireWallet.prototype, "unlock").mockResolvedValue(undefined)
    jest.spyOn(Steps.processes.nodeop, "resolveOperators").mockReturnValue([])
    jest
      .spyOn(Steps.processes.nodeop, "resolveOperatorDaemonArgs")
      .mockReturnValue([])
    // strictNullChecks is off — `run` never reads the resolved process.
    jest.spyOn(NodeopProcess, "startWithRecovery").mockResolvedValue(undefined)
    jest.spyOn(NodeopProcess, "resumeProduction").mockResolvedValue(undefined)
    jest
      .spyOn(Steps.externalOutpost, "runHeadBlockAdvance")
      .mockResolvedValue(undefined)
    jest
      .spyOn(AnvilProcess, "create")
      .mockResolvedValue({ start: async () => undefined } as unknown as AnvilProcess)
    jest
      .spyOn(Steps.processes.solanaValidator, "runStart")
      .mockResolvedValue(undefined)
    jest
      .spyOn(OperatorDaemonTool, "runArtifactPreparation")
      .mockResolvedValue(undefined)
    return config
  }

  it("waits for EVERY chain to decide an epoch past the indices it read, keeping every chain due: old consensus or one chain alone does not satisfy it", async () => {
    const config = stubLocalRelaunch(),
      reads = jest
        .spyOn(Steps.contracts.sysio.epoch, "readCurrentEpochIndices")
        .mockResolvedValueOnce(StartIndices),
      consensus = jest
        .spyOn(Steps.contracts.sysio.msgch, "readOutpostConsensus")
        // Both start epochs decided before shutdown: chkcons can advance on that alone.
        .mockResolvedValueOnce(decided(StartIndices))
        .mockResolvedValueOnce(decided(OneChainAdvanced))
        .mockResolvedValueOnce(decided(BothChainsAdvanced)),
      states = jest
        .spyOn(Steps.contracts.sysio.epoch, "readEpochStates")
        .mockResolvedValue({} as Awaited<ReturnType<typeof Steps.contracts.sysio.epoch.readEpochStates>>),
      gate = jest.spyOn(Steps.epochAdvance, "awaitEpochIndicesAdvanced")
    await expect(ClusterManager.run(config)).resolves.toBeUndefined()
    expect(gate).toHaveBeenCalledTimes(1)
    expect(gate.mock.calls[0][1]).toEqual(StartIndices)
    expect(gate.mock.calls[0][2]).toBeInstanceOf(AbortSignal)
    // The start indices come from one epochstate read before the gate.
    expect(reads).toHaveBeenCalledTimes(1)
    // The old-consensus read, the one-chain read the gate kept waiting through, the both-chains read.
    expect(consensus).toHaveBeenCalledTimes(3)
    // The keep-due pump reads its snapshot before each of the gate's three checks.
    expect(states).toHaveBeenCalledTimes(3)
  })

  it("on a local relaunch, gives each idle chain one notetraffic while the gate waits, signed sysio.msgch@active", async () => {
    const config = stubLocalRelaunch(),
      idle = (chain: OutpostChainCodename) =>
        ({
          chain_code: 0,
          current_epoch_index: StartIndices[chain],
          current_epoch_start: "2026-11-25T00:00:00.000",
          traffic_since: Steps.contracts.sysio.epoch.TrafficSinceNow,
          due_at: Steps.contracts.sysio.epoch.TrafficSinceNow,
          current_batch_op_group: 0,
          batch_op_groups: [],
          is_paused: false,
          previous_group: [],
          next_group: []
        }) as Awaited<ReturnType<typeof Steps.contracts.sysio.epoch.readEpochStates>>[OutpostChainCodename]
    jest
      .spyOn(Steps.contracts.sysio.epoch, "readCurrentEpochIndices")
      .mockResolvedValueOnce(StartIndices)
    jest
      .spyOn(Steps.contracts.sysio.msgch, "readOutpostConsensus")
      .mockResolvedValueOnce(decided(StartIndices))
      .mockResolvedValueOnce(decided(BothChainsAdvanced))
    jest.spyOn(Steps.contracts.sysio.epoch, "readEpochStates").mockResolvedValue({
      [OutpostChainCodename.ETHEREUM]: idle(OutpostChainCodename.ETHEREUM),
      [OutpostChainCodename.SOLANA]: idle(OutpostChainCodename.SOLANA)
    })
    const push = jest.spyOn(Steps.contracts.sysio.epoch, "runNotetraffic").mockResolvedValue(undefined)
    await expect(ClusterManager.run(config)).resolves.toBeUndefined()
    expect(push.mock.calls.map(([, input]) => input.data.chain_code)).toEqual([
      OutpostChainCodename.ETHEREUM,
      OutpostChainCodename.SOLANA
    ])
    expect(Steps.contracts.sysio.epoch.NotetrafficAccount).toBe("sysio.msgch")
  })

  it("fails the relaunch with the gate's timeout when a chain never decides past its start", async () => {
    const config = stubLocalRelaunch(),
      timeout = new Error(
        "Timed out waiting for: every outpost chain decides an epoch past ETHEREUM 4, SOLANA 2 (sysio.msgch::outpcons)"
      )
    jest
      .spyOn(Steps.contracts.sysio.epoch, "readCurrentEpochIndices")
      .mockResolvedValue(StartIndices)
    jest.spyOn(Steps.epochAdvance, "awaitEpochIndicesAdvanced").mockRejectedValue(timeout)
    await expect(ClusterManager.run(config)).rejects.toBe(timeout)
  })

  it("skips the gate in external-outpost mode, where no local chain advances, and writes no traffic", async () => {
    const config = {
        ...stubLocalRelaunch(),
        externalOutposts: fixtureExternalOutposts()
      },
      reads = jest.spyOn(Steps.contracts.sysio.epoch, "readCurrentEpochIndices"),
      push = jest.spyOn(Steps.contracts.sysio.epoch, "runNotetraffic")
    await expect(ClusterManager.run(config)).resolves.toBeUndefined()
    expect(reads).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })
})
