import { execFile } from "node:child_process"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { promisify } from "node:util"
import { ethers } from "ethers"
import { defaults } from "lodash"
import Assert from "node:assert"
import { EvmAddressPattern } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "../../logging/Logger.js"
import { StepExtraRecorder } from "../../report/tools/StepExtraRecorder.js"
import { loadBar } from "../../tools/ethereum/EthereumNodeOwnerNftTool.js"
import type { EthereumKeyPair } from "../../types/KeyPair.js"
import {
  LongFileLockOptions,
  mkdirs,
  withFileLock
} from "../../utils/fsUtils.js"
import { scaleTimeoutMs } from "../../utils/asyncUtils.js"
import { loadOutpostContract } from "../../utils/ethereumUtils.js"
import { ethereumPrivateKeyHex } from "../../utils/keyPairUtils.js"

const log = getLogger(__filename)
const execFileAsync = promisify(execFile)

/**
 * A batch-operator roster for `OPPInbound` — what `initialize` installs at
 * construction (WNE-41) and what `installInitialRoster` replaces it with once
 * the depot's schedule exists (SOL-376 shape, see
 * {@link EthereumOutpostBootstrapper.oppBootstrap}).
 *
 * `OPPInbound.isActiveOperator` is FAIL-CLOSED: an uninitialized roster
 * authorizes nobody, and on a WIRE cluster the addresses that send `epochIn`
 * are the batch-operator DAEMONS' own EOAs — not the deployer. Without this the
 * first envelope is refused and the epoch never advances.
 */
export interface EthereumOutpostInitialRoster {
  /**
   * Batch-operator ETH addresses of the chain's one group, which serves every
   * epoch; its length is the consensus threshold (WNE-27). The
   * construction-time roster can only reproduce the depot's SHAPE; the seeded
   * one IS the depot's group.
   */
  groups: string[][]
  /** The depot's global `epoch_duration_sec`; must be positive. */
  epochDurationSec: number
}

/** Caller options for {@link EthereumOutpostBootstrapper}. */
export interface EthereumOutpostBootstrapperOptions {
  /** Path to the `wire-ethereum` repo root. */
  ethereumPath: string
  /** RPC URL of the already-running run anvil to deploy against. */
  rpcUrl: string
  /**
   * THIS cluster's deploy-artifact dir (`ClusterConfigProvider.ethereumDeploymentsPath`)
   * — deploy configs + address files land here, and `deployLocal.ts` is pointed
   * at it via `WIRE_ETH_DEPLOYMENTS_PATH`. Per-cluster so parallel flows never
   * clobber each other's deploy state (2026-07-02 pair-1 incident: two deploys
   * sharing `<wire-ethereum>/.local/deployments/` wiped each other mid-run).
   */
  deploymentsPath: string
  /**
   * WNE-41 initial batch-operator roster for `OPPInbound.initialize`. Required:
   * a cluster deployed without one has an outpost whose `epochIn` is callable
   * by nobody, and `initialize` is one-shot.
   */
  initialRoster: EthereumOutpostInitialRoster
  /**
   * The DEPLOYER: `deployLocal.ts`'s `owner`, the `OutpostManager` admin after
   * handoff and the ONE signer allowed through `manager.execute`. The persisted
   * `EthereumWallet.DeployerWalletName` wallet, funded before the deploy.
   */
  deployer: EthereumKeyPair
  /**
   * The emergency-stop PANIC account the deploy config names (`panicAccount`)
   * and every `DeployScript` grants the `panic` role: `pause()` / `unpause()`
   * and nothing else. The persisted `EthereumWallet.PanicWalletName` wallet.
   */
  panicAccount: EthereumKeyPair
  /** Prebooked fixture principal in depot units; zero for a cluster without imported shadow. */
  mockSyndicatedPrincipal?: bigint
}

/** Resolved {@link EthereumOutpostBootstrapper} config. */
export interface EthereumOutpostBootstrapperConfig extends Required<EthereumOutpostBootstrapperOptions> {}

/**
 * Bootstrap the Ethereum (anvil) outpost for the test cluster: deploy the
 * `wire-ethereum` contracts via Hardhat AGAINST the already-running run anvil,
 * as the random, persisted deployer wallet the Ethereum outpost phase created
 * and funded first.
 *
 * The run anvil is started separately (`Steps.processes.anvil.start`) and owned
 * by the process manager for the whole cluster lifecycle — this bootstrapper
 * never spawns its own anvil; it only deploys against the one it is handed.
 *
 */
export class EthereumOutpostBootstrapper {
  private readonly config: EthereumOutpostBootstrapperConfig

  constructor(options: EthereumOutpostBootstrapperOptions) {
    Assert.ok(
      options.ethereumPath,
      "EthereumOutpostBootstrapper: ethereumPath is required"
    )
    Assert.ok(options.rpcUrl, "EthereumOutpostBootstrapper: rpcUrl is required")
    Assert.ok(
      options.deployer?.privateKey,
      "EthereumOutpostBootstrapper: the deployer wallet (with its private key) is required"
    )
    Assert.ok(
      options.panicAccount?.address,
      "EthereumOutpostBootstrapper: the panic account wallet is required"
    )
    Assert.ok(
      options.deploymentsPath,
      "EthereumOutpostBootstrapper: deploymentsPath is required"
    )
    // WNE-41 — fail HERE, before anvil is touched. An empty or zero-duration
    // roster is refused by `OPPInbound` itself (`OPP_InvalidInitialRoster`),
    // and at construction that revert surfaces as a failed deploy mid-run.
    Assert.ok(
      options.initialRoster?.groups?.some(group => group.length > 0),
      "EthereumOutpostBootstrapper: initialRoster needs at least one batch-operator address"
    )
    Assert.ok(
      options.initialRoster.epochDurationSec > 0,
      "EthereumOutpostBootstrapper: initialRoster.epochDurationSec must be positive"
    )
    this.config = defaults(
      { ...options },
      EthereumOutpostBootstrapper.createDefaultOptions()
    ) as EthereumOutpostBootstrapperConfig
  }

  /**
   * Run the Ethereum-outpost bootstrap: deploy the contracts against the
   * running anvil as the deployer. The anvil is neither started nor stopped
   * here — it is the process-manager-owned run anvil for the whole cluster
   * lifecycle.
   */
  async bootstrap(): Promise<void> {
    const { ethereumPath, rpcUrl, deployer, panicAccount } = this.config

    log.info(
      `[ethereum] deploying against ${rpcUrl} as ${deployer.address} (panic account ${panicAccount.address})`
    )
    await this.deployContracts(ethereumPath, rpcUrl)
  }

  /**
   * Deploy the `wire-ethereum` contracts by invoking Hardhat's `deployLocal.ts`.
   * Writes deploy configs (pointing at the running anvil, signed by the
   * deployer) into THIS cluster's `deploymentsPath` — `deployLocal.ts`
   * reads/writes the same dir via `WIRE_ETH_DEPLOYMENTS_PATH` — clearing any
   * stale address files first so a previous anvil's addresses can't be picked
   * up by mistake. The hardhat invocation itself is serialized host-wide:
   * parallel runs share the repo's compile cache/artifacts, and concurrent
   * compiles corrupt them.
   */
  private async deployContracts(
    ethereumPath: string,
    rpcUrl: string
  ): Promise<void> {
    log.info(`[ethereum] deploying contracts from ${ethereumPath}`)
    // hardhat reads the deployer's raw material: the deployer is a LOCAL
    // persisted wallet, never a KMS-custodied key.
    const deployerPrivateKey = ethereumPrivateKeyHex(this.config.deployer),
      panicAccount = this.config.panicAccount.address

    const localDir = this.config.deploymentsPath
    mkdirs(localDir)
    EthereumOutpostBootstrapper.StaleDeployArtifactFiles.forEach(name => {
      const file = Path.join(localDir, name)
      if (Fs.existsSync(file)) Fs.unlinkSync(file)
    })

    const { initialRoster } = this.config,
      liqEthConfig = EthereumOutpostBootstrapper.liqEthDeployConfig(
        rpcUrl,
        deployerPrivateKey,
        localDir,
        panicAccount
      ),
      outpostConfig = EthereumOutpostBootstrapper.outpostDeployConfig(
        rpcUrl,
        deployerPrivateKey,
        localDir,
        panicAccount,
        initialRoster,
        this.config.mockSyndicatedPrincipal
      )
    log.info(
      `[ethereum] initial batch-operator roster: ${initialRoster.groups
        .map(group => `[${group.join(", ")}]`)
        .join(" ")} (epochDurationSec=${initialRoster.epochDurationSec})`
    )
    Fs.writeFileSync(
      Path.join(localDir, "liqeth.json"),
      JSON.stringify(liqEthConfig, null, 2)
    )
    Fs.writeFileSync(
      Path.join(localDir, "outpost.json"),
      JSON.stringify(outpostConfig, null, 2)
    )

    log.info("[ethereum] running deployLocal.ts via hardhat...")
    StepExtraRecorder.record({
      client: "process",
      kind: "exec",
      command: [
        "npx",
        "hardhat",
        "run",
        "src/scripts/deployLocal.ts",
        "--network",
        "localhost"
      ],
      cwd: ethereumPath
    })
    // withFileLock: hardhat compiles into the SHARED repo cache/artifacts on
    // demand — two concurrent compiles corrupt them. The per-run state (configs
    // + address files) is already isolated via deploymentsPath.
    const { stdout, stderr } = await withFileLock(
      EthereumOutpostBootstrapper.HardhatDeployLockPath,
      () =>
        execFileAsync(
          "npx",
          [
            "hardhat",
            "run",
            "src/scripts/deployLocal.ts",
            "--network",
            "localhost"
          ],
          {
            cwd: ethereumPath,
            timeout: scaleTimeoutMs(
              EthereumOutpostBootstrapper.HardhatDeployTimeoutMs
            ),
            maxBuffer: EthereumOutpostBootstrapper.HardhatDeployBufferBytes,
            env: {
              ...process.env,
              HARDHAT_NETWORK: "localhost",
              LOCALHOST_RPC_URL: rpcUrl,
              WIRE_ETH_DEPLOYMENTS_PATH: localDir
            }
          }
        ),
      LongFileLockOptions
    )
    if (stderr)
      log.debug(
        `[ethereum] hardhat stderr:\n${stderr.slice(0, EthereumOutpostBootstrapper.HardhatStderrTailChars)}`
      )
    log.info(
      `[ethereum] deploy output:\n${stdout.slice(-EthereumOutpostBootstrapper.HardhatStdoutTailChars)}`
    )

    EthereumOutpostBootstrapper.StaleDeployArtifactFiles.forEach(name => {
      const file = Path.join(localDir, name)
      if (Fs.existsSync(file)) {
        const contents = Fs.readFileSync(file, "utf-8")
        log.info(`[ethereum] ${name}: ${contents}`)
        // The deploy's OUTPUT — the deployed contract addresses — is the
        // step's payload; land each artifact file in the step extra.
        StepExtraRecorder.record({
          client: "harness",
          kind: "artifact",
          file: name,
          contents: JSON.parse(contents) as Record<string, unknown>
        })
      }
    })
    log.info("[ethereum] contract deployment complete")
  }

  /**
   * Seed the ETH outpost's batch-operator roster from the depot's REAL schedule
   * via `OPPInbound.installInitialRoster` — the SOL-376 `opp_bootstrap` shape.
   *
   * `initialize` ran in Cluster Prerequisites, before `sysio.epoch::schbatchgps`
   * existed, so the roster it seated could only reproduce the depot's shape,
   * not its membership; under WNE-27 epoch 1 is deliverable solely by the
   * group mapped to it, so that provisional roster leaves the outpost
   * undeliverable whenever the depot's name-ordered schedule seats a different
   * operator. This call must therefore land AFTER `schbatchgps` and BEFORE the
   * depot's first envelope — `installInitialRoster` refuses once an epoch-1
   * delivery has been counted (`OPP_BootstrapWindowClosed`). The seed is
   * transient: the depot's first `BATCH_OPERATOR_GROUPS` attestation replaces
   * it under consensus.
   *
   * Routed through `OutpostManager.execute` as the deployer (the manager's
   * post-handoff admin), exactly like `deployLocal.ts` wires the other
   * `restricted` setters. The window's one group is installed and serves
   * every epoch, as a delivered window would.
   *
   * @param seed - the depot's window as EVM addresses + the slot serving epoch 1.
   */
  async oppBootstrap(
    seed: EthereumOutpostBootstrapper.OppBootstrapSeed
  ): Promise<void> {
    const { ethereumPath } = this.config,
      initialGroups =
        EthereumOutpostBootstrapper.initialBatchOperatorGroups(seed),
      { outpostAddresses, provider, deployer, manager } =
        this.connectOutpostManager("the roster seed"),
      oppInbound =
        loadOutpostContract<EthereumOutpostBootstrapper.OppInboundRosterView>(
          ethereumPath,
          outpostAddresses,
          EthereumOutpostBootstrapper.OppInboundContractName,
          [...EthereumOutpostBootstrapper.OutpostArtifactSubpath],
          deployer
        ),
      oppInboundAddress = await oppInbound.getAddress(),
      activeGroup = seed.window.groups[seed.activeGroupIndex]

    log.info(
      `[ethereum] installInitialRoster: seeding ${seed.window.groups.length} window slot(s), ` +
        `epoch-1 slot ${seed.activeGroupIndex} = [${activeGroup.join(", ")}], ` +
        `epoch_duration=${seed.window.epochDurationSec}s (deployer=${deployer.address})`
    )
    try {
      const transaction = await manager.execute(
        oppInboundAddress,
        oppInbound.interface.encodeFunctionData(
          EthereumOutpostBootstrapper.InstallInitialRosterFunction,
          [initialGroups]
        )
      )
      await transaction.wait()

      // Read the seat back: the outpost must now authorize the depot's epoch-1
      // operators and nobody from the provisional roster it replaced.
      const seated = await Promise.all(
        activeGroup.map(member => oppInbound.isActiveOperator(member))
      )
      Assert.ok(
        seated.every(Boolean),
        `oppBootstrap: OPPInbound does not authorize every epoch-1 member after installInitialRoster ` +
          `([${activeGroup.join(", ")}] → [${seated.join(", ")}])`
      )
    } finally {
      provider.destroy()
    }
    log.info(
      "[ethereum] installInitialRoster: ETH outpost roster seeded on the depot's schedule"
    )
  }

  /**
   * Turn on commit-correlated node escrow: `BAR.enableTrackedNodeCommits`,
   * routed through `OutpostManager.execute` as the deployer. From here every
   * `commitNode` sends the correlated `NODE_OWNER_REG_V2` attestation, whose
   * depot result settles that one commitment on BAR, so a refused claim's unit
   * can be refunded.
   *
   * The go-live runbook enables tracking once the depot can handle the
   * correlated attestation: `sysio.msgch` and `sysio.roa` must already be
   * deployed. The switch is one-way on the contract.
   */
  async enableTrackedNodeCommits(): Promise<void> {
    const { outpostAddresses, provider, deployer, manager } =
      this.connectOutpostManager("enabling tracked node commits")
    try {
      const bar = loadBar(this.config.ethereumPath, outpostAddresses, deployer),
        transaction = await manager.execute(
          await bar.getAddress(),
          bar.interface.encodeFunctionData(
            EthereumOutpostBootstrapper.EnableTrackedNodeCommitsFunction
          )
        )
      await transaction.wait()
      Assert.ok(
        await bar.trackedNodeCommits(),
        "enableTrackedNodeCommits: BAR does not report tracked node commits after the write"
      )
    } finally {
      provider.destroy()
    }
    log.info("[ethereum] enableTrackedNodeCommits: BAR tracks node commits")
  }

  /**
   * Connect to the deployed `OutpostManager` as the deployer —
   * `deployLocal.ts`'s `owner`, the manager's admin after handoff, and the ONE
   * signer allowed through `manager.execute`. The caller destroys the provider.
   *
   * @param operation - What needs the deploy first, for the missing-deploy error.
   * @returns The outpost address map and the signer-bound manager.
   * @throws If the outpost deploy has not written its address map.
   */
  private connectOutpostManager(
    operation: string
  ): EthereumOutpostBootstrapper.OutpostManagerConnection {
    const { ethereumPath, deploymentsPath, rpcUrl } = this.config,
      outpostAddressesFile = Path.join(
        deploymentsPath,
        EthereumOutpostBootstrapper.OutpostAddressesFile
      )
    Assert.ok(
      Fs.existsSync(outpostAddressesFile),
      `EthereumOutpostBootstrapper: ${outpostAddressesFile} is missing — the Ethereum outpost deploy must precede ${operation}`
    )
    const outpostAddresses: Record<string, string> = JSON.parse(
        Fs.readFileSync(outpostAddressesFile, "utf-8")
      ),
      provider = new ethers.JsonRpcProvider(rpcUrl),
      deployer = new ethers.Wallet(
        ethereumPrivateKeyHex(this.config.deployer),
        provider
      )
    return {
      outpostAddresses,
      provider,
      deployer,
      manager:
        loadOutpostContract<EthereumOutpostBootstrapper.OutpostManagerExecuteView>(
          ethereumPath,
          outpostAddresses,
          EthereumOutpostBootstrapper.OutpostManagerContractName,
          [...EthereumOutpostBootstrapper.OutpostArtifactSubpath],
          deployer,
          EthereumOutpostBootstrapper.OutpostManagerContractName,
          EthereumOutpostBootstrapper.OutpostManagerArtifactName
        )
    }
  }
}

export namespace EthereumOutpostBootstrapper {
  /**
   * SOL-376 seed for `OPPInbound.installInitialRoster`: the depot's whole
   * schedule window as EVM addresses plus the slot the depot serves epoch 1
   * from (`epochstate.current_batch_op_group`).
   */
  export interface OppBootstrapSeed {
    /** Every window group in slot order, with the Ethereum chain's consensus epoch duration. */
    window: EthereumOutpostInitialRoster
    /** Index of the window group that serves epoch 1. */
    activeGroupIndex: number
  }

  /** One `ChainAddress` as `OPPInbound.installInitialRoster` takes it. */
  export interface InitialChainAddress {
    kind: ChainKind
    address_: string
  }

  /** One `BatchOperatorGroup` of the roster tuple. */
  export interface InitialBatchOperatorGroup {
    operators: InitialChainAddress[]
  }

  /** The `BatchOperatorGroups` tuple `OPPInbound.installInitialRoster` takes. */
  export interface InitialBatchOperatorGroups {
    activeGroupIndex: number
    epochIndex: number
    groups: InitialBatchOperatorGroup[]
    epochDurationSec: number
  }

  /** The `OutpostManager` surface the admin writes drive — the post-handoff admin path. */
  export interface OutpostManagerExecuteView {
    execute(
      target: string,
      data: string
    ): Promise<ethers.ContractTransactionResponse>
  }

  /** A deployer's connection to the deployed `OutpostManager`. */
  export interface OutpostManagerConnection {
    /** The `outpost-addrs.json` address map. */
    outpostAddresses: Record<string, string>
    /** The provider the deployer signs through. */
    provider: ethers.JsonRpcProvider
    /** The manager's admin. */
    deployer: ethers.Wallet
    /** The manager, bound to {@link deployer}. */
    manager: OutpostManagerExecuteView
  }

  /** The `OPPInbound` surface the seed reads back through. */
  export interface OppInboundRosterView {
    isActiveOperator(operator: string): Promise<boolean>
  }

  /** `deployLocal.ts`'s outpost address map, under the cluster's deployments dir. */
  export const OutpostAddressesFile = "outpost-addrs.json"
  /** Artifact dir segments under `<wire-ethereum>/artifacts/contracts` for the OPP contracts. */
  export const OutpostArtifactSubpath = ["outpost"] as const
  /** `outpost-addrs.json` key + artifact basename of the manager. */
  export const OutpostManagerContractName = "OutpostManager"
  /** Compiled V2 name behind the stable deployment address key. */
  export const OutpostManagerArtifactName = "OutpostManagerV2"
  /** `outpost-addrs.json` key + artifact basename of the inbound endpoint. */
  export const OppInboundContractName = "OPPInbound"
  /** The roster seed entry point on `OPPInbound`. */
  export const InstallInitialRosterFunction = "installInitialRoster"
  /** The one-way switch on `BAR` that turns on commit-correlated node escrow. */
  export const EnableTrackedNodeCommitsFunction = "enableTrackedNodeCommits"
  /**
   * `epochIndex` the seeded window is anchored at: the active slot serves
   * epoch `0 + 1`, the first inbound epoch. The contract pins the anchor
   * itself; the tuple carries it for shape.
   */
  export const InitialRosterAnchorEpochIndex = 0

  /**
   * Build the `BatchOperatorGroups` tuple for `installInitialRoster`,
   * validating here what `OPPInbound._installInitialRoster` validates on-chain
   * so a bad seed fails with a readable message instead of an
   * `OPP_InvalidInitialRoster` revert: at least one group, no empty group, only
   * well-formed non-zero EVM addresses, no repeat WITHIN a group (a repeat
   * inflates that group's consensus threshold past the operators able to
   * deliver; across groups it is one operator serving consecutive epochs), a
   * positive epoch duration, and an in-range active slot.
   *
   * @param seed - the window + the slot serving epoch 1.
   * @return the tuple, ready to ABI-encode as the call's one argument.
   * @throws on any of the rejections above.
   */
  export function initialBatchOperatorGroups(
    seed: OppBootstrapSeed
  ): InitialBatchOperatorGroups {
    const { window, activeGroupIndex } = seed,
      { groups, epochDurationSec } = window
    Assert.ok(
      groups.length > 0,
      "initial roster: at least one batch-operator group is required"
    )
    Assert.ok(
      Number.isSafeInteger(epochDurationSec) && epochDurationSec > 0,
      `initial roster: epochDurationSec must be a positive integer (got ${epochDurationSec})`
    )
    Assert.ok(
      Number.isSafeInteger(activeGroupIndex) &&
        activeGroupIndex >= 0 &&
        activeGroupIndex < groups.length,
      `initial roster: activeGroupIndex ${activeGroupIndex} is out of range for ${groups.length} group(s)`
    )
    return {
      activeGroupIndex,
      epochIndex: InitialRosterAnchorEpochIndex,
      groups: groups.map((members, groupIndex) => {
        Assert.ok(
          members.length > 0,
          `initial roster: group ${groupIndex} is empty — an empty active group leaves epoch 1 undeliverable by anyone`
        )
        const seen = new Set<string>()
        return {
          operators: members.map(member => {
            Assert.ok(
              EvmAddressPattern.test(member),
              `initial roster: group ${groupIndex} member '${member}' is not an EVM address`
            )
            const normalized = ethers.getAddress(member)
            Assert.ok(
              normalized !== ethers.ZeroAddress,
              `initial roster: group ${groupIndex} contains the zero address`
            )
            Assert.ok(
              !seen.has(normalized),
              `initial roster: ${normalized} appears twice in group ${groupIndex} — a duplicate inflates ` +
                `the consensus threshold beyond the operators able to meet it`
            )
            seen.add(normalized)
            return { kind: ChainKind.EVM, address_: normalized }
          })
        }
      }),
      epochDurationSec
    }
  }

  /**
   * `SyndicationPool.maxSyndicationPerTransfer` the deploy sets, in wei — a
   * decimal string, as `deployOutpost.ts` reads it. 1,000 liqETH: the deploy
   * script's own fresh-pool default and the Solana outpost's, named here so a
   * harness cluster never depends on the absent-key path.
   */
  export const MaxSyndicationPerTransferWei = "1000000000000000000000"
  /**
   * `SyndicationPool.yieldDeadband` the deploy sets, in depot units (9
   * decimals) — a decimal string. 0.01 liqETH, the deploy script's fresh-pool
   * default: a `realizeYield` below it is refused, so a flow reporting pool
   * yield donates more than this.
   */
  export const YieldDeadbandDepotUnits = "10000000"
  /** `liqeth.json` / `outpost.json` address-map file of the liqETH deploy. */
  export const LiqEthAddressesFile = "liqeth-addrs.json"
  /** Gas-limit file the liqETH deploy writes. */
  export const LiqEthGasLimitsFile = "liqeth-gas-limits.json"
  /** Gas-limit file the outpost deploy writes. */
  export const OutpostGasLimitsFile = "outpost-gas-limits.json"
  /** `DepositManager` entry-queue length the local liqETH deploy configures. */
  export const LiqEthEntryQueue = 47
  /** `DepositManager` daily rate (bps) the local liqETH deploy configures. */
  export const LiqEthDailyRateBps = 283
  /** `DepositManager` reward cooldown the local liqETH deploy configures. */
  export const LiqEthRewardCooldown = 100
  /** Withdrawal delay the local liqETH deploy configures. */
  export const LiqEthWithdrawalDelay = 50

  /**
   * The `liqeth.json` deploy config `deployLocal.ts` reads. A pure value
   * helper, so the written JSON is unit-testable without hardhat.
   *
   * `panicAccount` rides here too: every `DeployScript` grants the `panic`
   * role from its OWN config (`deployScript.ts` `applyPermissions`), so the
   * liqETH contracts' pause role follows this key, not the outpost's.
   *
   * @param rpcUrl - The run anvil's endpoint.
   * @param deployerPrivateKey - The deployer's `0x` private key.
   * @param deploymentsPath - This cluster's deploy-artifact dir.
   * @param panicAccount - The panic account's address.
   * @returns The config object written as `liqeth.json`.
   */
  export function liqEthDeployConfig(
    rpcUrl: string,
    deployerPrivateKey: string,
    deploymentsPath: string,
    panicAccount: string
  ) {
    return {
      url: rpcUrl,
      key: deployerPrivateKey,
      addressFile: Path.join(deploymentsPath, LiqEthAddressesFile),
      gasLimitFile: Path.join(deploymentsPath, LiqEthGasLimitsFile),
      entryQueue: LiqEthEntryQueue,
      dailyRateBPS: LiqEthDailyRateBps,
      rewardCooldown: LiqEthRewardCooldown,
      withdrawalDelay: LiqEthWithdrawalDelay,
      panicAccount
    }
  }

  /**
   * The `outpost.json` deploy config `deployLocal.ts` reads. A pure value
   * helper, so the written JSON is unit-testable without hardhat.
   *
   * The three syndication keys are the ones `deployOutpost.ts` resolves
   * (`panicAccount`, `maxSyndicationPerTransfer`, `yieldDeadband`), each
   * named explicitly so the pool's configuration never rests on the script's
   * absent-key defaults.
   *
   * @param rpcUrl - The run anvil's endpoint.
   * @param deployerPrivateKey - The deployer's `0x` private key.
   * @param deploymentsPath - This cluster's deploy-artifact dir.
   * @param panicAccount - The panic account's address.
   * @param initialRoster - The WNE-41 roster `OPPInbound.initialize` seats.
   * @param mockSyndicatedPrincipal - Planned local fixture shadow in depot units, seeded once during deployment.
   * @returns The config object written as `outpost.json`.
   */
  export function outpostDeployConfig(
    rpcUrl: string,
    deployerPrivateKey: string,
    deploymentsPath: string,
    panicAccount: string,
    initialRoster: EthereumOutpostInitialRoster,
    mockSyndicatedPrincipal = 0n
  ) {
    return {
      url: rpcUrl,
      key: deployerPrivateKey,
      addressFile: Path.join(deploymentsPath, OutpostAddressesFile),
      gasLimitFile: Path.join(deploymentsPath, OutpostGasLimitsFile),
      useMockAggregator: true,
      // WNE-41: consumed by `deployLocal.ts`'s OutpostLocalDeploy, which
      // hands them to `OPPInbound.initialize`. The deployer is deliberately
      // NOT among them — on a cluster the batch-operator daemons sign
      // `epochIn` with their own keys.
      initialOperatorGroups: initialRoster.groups,
      epochDurationSec: initialRoster.epochDurationSec,
      panicAccount,
      maxSyndicationPerTransfer: MaxSyndicationPerTransferWei,
      yieldDeadband: YieldDeadbandDepotUnits,
      mockSyndicatedPrincipal: mockSyndicatedPrincipal.toString()
    }
  }

  /** Deploy-artifact files cleared before every deploy (stale-address guard). */
  export const StaleDeployArtifactFiles = [
    LiqEthAddressesFile,
    OutpostAddressesFile
  ] as const
  /**
   * Host-global lock serializing the hardhat deploy subprocess across every
   * wire process: parallel deploys share `<wire-ethereum>`'s compile
   * cache/artifacts, and concurrent hardhat compiles corrupt them. Per-run
   * deploy STATE is isolated separately (see `deploymentsPath`).
   */
  export const HardhatDeployLockPath = Path.join(
    Os.tmpdir(),
    "wire-ethereum-hardhat-deploy.lock"
  )
  /** Hardhat deploy subprocess timeout (ms). */
  export const HardhatDeployTimeoutMs = 600_000
  /** Hardhat deploy subprocess stdout/stderr buffer cap (bytes). */
  export const HardhatDeployBufferBytes = 10 * 1_024 * 1_024
  /** Chars of Hardhat stderr logged after a run. */
  export const HardhatStderrTailChars = 1_000
  /** Chars of Hardhat stdout logged after a run. */
  export const HardhatStdoutTailChars = 500

  /** Resolve the default (overridable) options. */
  export function createDefaultOptions(): Partial<EthereumOutpostBootstrapperOptions> {
    return {
      mockSyndicatedPrincipal: 0n
    }
  }
}
