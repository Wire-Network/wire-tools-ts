import Assert from "node:assert"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { Keypair } from "@solana/web3.js"
import { EventEmitter } from "eventemitter3"
import { asOption } from "@3fv/prelude-ts"
import { EthereumClient } from "../clients/ethereum/EthereumClient.js"
import { SolanaClient } from "../clients/solana/SolanaClient.js"
import { SolanaWallet } from "../clients/solana/SolanaWallet.js"
import { WireClient } from "../clients/wire/WireClient.js"
import { ProcessManager } from "../cluster/processes/ProcessManager.js"

import type { Logger } from "../logging/Logger.js"
import type { Report } from "../report/Report.js"
import { toDialAddress, toURL } from "../utils/netUtils.js"
import { OutputStore } from "./OutputStore.js"
import {
  ClusterKeyStore,
  ClusterKeyStoreKey
} from "./outputs/ClusterKeyStore.js"

/**
 * The surface every step in a build shares: the resolved {@link ClusterConfig},
 * the three chain clients, a {@link Logger}, and a typed {@link OutputStore} for
 * cross-step values. It is ALSO a strongly-typed `eventemitter3` `EventEmitter`,
 * so flows can signal reactively — a flow subclasses it with its own event map:
 * `class SwapScenarioContext extends ClusterBuildContext<SwapEvents> {}`.
 *
 * The chain clients are LAZY (built on first access) — the orchestration engine
 * itself never touches them, so engine-only builds make no client at all.
 */
export class ClusterBuildContext<
  Events extends EventEmitter.ValidEventTypes = string
> extends EventEmitter<Events> {
  /** Typed cross-step value store. */
  readonly outputs = new OutputStore()

  /**
   * Every {@link Report.Phase} that has FINISHED, in completion order — appended
   * by `ClusterBuildPhase.run` the moment a phase ends.
   *
   * The report TREE only materializes as each top-level child RETURNS, and the
   * bootstrap's top-level children are large groups, so a run killed mid-group
   * has an empty tree no matter how many phases actually completed (measured: 106
   * steps done, 0 nodes in the tree). This flat list is the live narrative the
   * exit-path writer renders instead — see `ClusterBuild.build`.
   */
  readonly completedPhases: Report.Phase[] = []

  private irreversibleWireClient: WireClient | null = null
  private wireClient: WireClient | null = null
  private ethereumClient: EthereumClient | null = null
  private finalizedSolanaClient: SolanaClient | null = null
  private solanaClient: SolanaClient | null = null

  constructor(
    readonly config: ClusterConfig,
    readonly log: Logger
  ) {
    super()
  }

  /** The WIRE client (clio + RPC), bound to the cluster's nodeop/kiod. */
  get wire(): WireClient {
    return (this.wireClient ??= new WireClient({
      clusterPath: this.config.clusterPath,
      binary: this.config.executables.clio,
      nodeopUrl: ClusterBuildContext.nodeopUrl(this.config),
      kiodUrl: toURL(
        this.config.bind.kiod.port,
        toDialAddress(this.config.bind.kiod.address)
      ),
      // `producerCount` is the intended input for this tool's budget sizing.
      // Note it is the producer ACCOUNT count, which is not always the producer
      // NODE count the genesis finalizer policy is built from (`NodeConfig.plan`
      // fans accounts round-robin across nodes) — the budget is an envelope, not
      // an exact model, and this is the knob the tool sizes against.
      finalizerCount: this.config.producerCount
    }))
  }

  /** Query the irreversible state of a batch operator using its registered HTTP binding. */
  get irreversibleWire(): WireClient {
    const { address, ports } = this.config.bind.nodeop
    const [operator] = ports.batch
    Assert.ok(operator, "Irreversible WIRE reads need a batch operator")
    return (this.irreversibleWireClient ??= new WireClient({
      clusterPath: this.config.clusterPath,
      binary: this.config.executables.clio,
      nodeopUrl: toURL(operator.http, toDialAddress(address)),
      kiodUrl: null
    }))
  }

  /**
   * The Ethereum client, bound to the cluster's anvil RPC. Refused under an
   * external-outpost config: that config is trusted and the harness never
   * contacts an external outpost, so any step reaching for this client is a
   * defect.
   */
  get ethereum(): EthereumClient {
    Assert.ok(
      this.config.externalOutposts == null,
      "ClusterBuildContext.ethereum: the harness never contacts an external Ethereum outpost"
    )
    return (this.ethereumClient ??= new EthereumClient(
      toURL(
        this.config.bind.anvil.port,
        toDialAddress(this.config.bind.anvil.address)
      ),
      this.config.dataPath
    ))
  }

  /**
   * The Solana client, bound to the cluster's validator RPC (ambient payer).
   * Refused under an external-outpost config, like {@link ethereum}.
   */
  get solana(): SolanaClient {
    return (this.solanaClient ??= this.createSolanaClient())
  }

  /** The same registered validator RPC, with finalized reads as its default. */
  get finalizedSolana(): SolanaClient {
    return (this.finalizedSolanaClient ??= this.createSolanaClient(
      SolanaClient.ConfirmationStatus.finalized
    ))
  }

  private createSolanaClient(commitment = SolanaClient.DefaultCommitment): SolanaClient {
    Assert.ok(
      this.config.externalOutposts == null,
      "ClusterBuildContext.solana: the harness never contacts an external Solana outpost"
    )
    return new SolanaClient(
      toURL(
        this.config.bind.solana.ports.http,
        toDialAddress(this.config.bind.solana.address)
      ),
      new SolanaWallet(Keypair.generate()),
      commitment
    )
  }

  /**
   * THE single cluster key store — producer-node signing sets plus every
   * provisioned {@link OperatorAccount}, accumulated as accounts are provisioned.
   * Get-or-create over `outputs` ({@link ClusterKeyStoreKey}) so key generation,
   * every materialize step, and every consumer share the one instance.
   */
  get keyStore(): ClusterKeyStore {
    return asOption(this.outputs.get(ClusterKeyStoreKey)).getOrCall(() => {
      const store = new ClusterKeyStore()
      this.outputs.set(ClusterKeyStoreKey, store)
      return store
    })
  }

  /**
   * The cluster's {@link ProcessManager} — the registry of managed OS processes
   * (kiod / nodeop / anvil / solana-test-validator). Process-start steps read it
   * from here to get-or-create + start their process; they never reach for the
   * global. The `create()` CLI middleware sets the cluster path before any build
   * runs, satisfying the singleton's precondition.
   */
  get processManager(): ProcessManager {
    return ProcessManager.get()
  }
}

export namespace ClusterBuildContext {
  /** The nodeop HTTP dial URL — the first producer (bios retires after handoff). */
  export function nodeopUrl(config: ClusterConfig): string {
    const ports = config.bind.nodeop.ports
    return toURL(
      ports.producers[0]?.http ?? ports.bios.http,
      toDialAddress(config.bind.nodeop.address)
    )
  }
}
