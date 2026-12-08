import Assert from "node:assert"
import Fs from "node:fs"
import Path from "node:path"
import * as anchor from "@coral-xyz/anchor"
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey
} from "@solana/web3.js"

import { SlugName } from "@wireio/sdk-core"
import { OperatorStatus, OperatorType } from "@wireio/opp-typescript-models"

import { Constants } from "../../Constants.js"
import { SolanaClient } from "../../clients/solana/SolanaClient.js"
import { confirmSignature } from "../../clients/solana/utils/signatureUtils.js"
import { getLogger } from "../../logging/Logger.js"
import { StepExtraRecorder } from "../../report/tools/StepExtraRecorder.js"
import { retry } from "../../utils/asyncUtils.js"
import { mkdirs } from "../../utils/fsUtils.js"
import { solanaSignerFromKeypair } from "../../utils/keyPairUtils.js"

import { LiqsolPdaSeed } from "../../tools/solana/LiqsolPdaSeed.js"
import { SolanaFundingTool } from "../../tools/solana/SolanaFundingTool.js"
import { SolanaOutpostProgramTool } from "../../tools/solana/SolanaOutpostProgramTool.js"

const log = getLogger(__filename)

/** Caller options for {@link SolanaOutpostBootstrapper}. */
export interface SolanaOutpostBootstrapperOptions {
  /** Path to the `wire-solana` repo root (holds the IDL + program keypair). */
  solanaPath: string
  /** RPC URL of the test validator. */
  rpcUrl: string
  /** Deployer keypair file (default: `~/.config/solana/id.json`). */
  deployerKeypairFile?: string
  /**
   * Directory under which mock-SPL-mint metadata (`sol-mock-mints.json`) +
   * the deployer keypair are persisted for downstream token registration.
   * When `null`, SPL provisioning is skipped (native SOL still works).
   */
  clusterDataPath?: string | null
}

/** Resolved {@link SolanaOutpostBootstrapper} config (derived defaults filled in). */
export interface SolanaOutpostBootstrapperConfig {
  solanaPath: string
  rpcUrl: string
  deployerKeypairFile: string
  clusterDataPath: string | null
}

/**
 * Bootstrap the Solana (test-validator) outpost: airdrop SOL to a deployer,
 * initialize the `OutpostConfig` / `OutboundMessageBuffer` / `OperatorRegistry`
 * (+ envelope-log) PDAs against the already-loaded `liqsol_core` program
 * (which hosts the OPP outpost interface) and, when
 * `enableLaunchWithheldOperations` is set, seed the native-SOL reserve and
 * (given a cluster data path) provision mock SPL reserves — which requires a
 * program build without the launch restrictions. The program is deployed
 * upgradeable at validator launch (its upgrade authority == the outpost
 * `admin`); per-epoch `EpochDeliveries` PDAs
 * are allocated lazily by the batch operator on first delivery.
 *
 * Test-cluster custody priming (`provisionSplReserves`) lives HERE in the
 * harness, never in `wire-solana`'s deploy scripts.
 */
export class SolanaOutpostBootstrapper {
  private readonly config: SolanaOutpostBootstrapperConfig
  private readonly connection: Connection
  /** OPP outpost program id (resolved from the program keypair file), or null when absent. */
  programId: PublicKey | null = null
  /** liqsol `global_config` PDA, resolved in `ensureGlobalConfig`. */
  private globalConfigPda: PublicKey | null = null

  constructor(options: SolanaOutpostBootstrapperOptions) {
    Assert.ok(
      options.solanaPath,
      "SolanaOutpostBootstrapper: solanaPath is required"
    )
    Assert.ok(options.rpcUrl, "SolanaOutpostBootstrapper: rpcUrl is required")
    this.config = {
      solanaPath: options.solanaPath,
      rpcUrl: options.rpcUrl,
      deployerKeypairFile:
        options.deployerKeypairFile ??
        (options.clusterDataPath != null
          ? SolanaFundingTool.deployerKeypairFile(options.clusterDataPath)
          : SolanaOutpostBootstrapper.defaultDeployerKeypairFile()),
      clusterDataPath: options.clusterDataPath ?? null
    }
    this.connection = new Connection(
      options.rpcUrl,
      SolanaClient.DefaultCommitment
    )
  }

  /**
   * Airdrop SOL to a list of accounts (base58 public keys). Called on every
   * `run` to refund batch-operator signing accounts after `--reset` wipes the
   * ledger.
   */
  async airdropAccounts(
    publicKeys: string[],
    amountSol: number = SolanaOutpostBootstrapper.DefaultAirdropSol
  ): Promise<void> {
    const lamports = amountSol * LAMPORTS_PER_SOL
    await Promise.all(
      publicKeys.map(async base58 => {
        const publicKey = new PublicKey(base58)
        await retry(
          async () => {
            const signature = await this.connection.requestAirdrop(
              publicKey,
              lamports
            )
            await confirmSignature(
              this.connection,
              signature,
              `airdrop to ${base58}`
            )
          },
          {
            label: `airdrop to ${base58}`,
            maxAttempts: SolanaOutpostBootstrapper.AirdropRetryAttempts,
            delayMs: SolanaOutpostBootstrapper.AirdropRetryDelayMs
          }
        )
        log.info(`airdropped ${amountSol} SOL to ${base58}`)
      })
    )
  }

  /** Run the full Solana-outpost bootstrap sequence. */
  async bootstrap(): Promise<void> {
    log.info("=== Solana outpost bootstrap ===")

    const { solanaPath } = this.config,
      programKeypairFile =
        SolanaOutpostProgramTool.programKeypairFile(solanaPath)
    this.programId = SolanaOutpostProgramTool.programId(solanaPath)
    if (this.programId != null) {
      log.info(
        `${SolanaOutpostProgramTool.ProgramName} (OPP outpost) program id: ${this.programId.toBase58()}`
      )
      // The deploy step's payload: which program this outpost runs as (the
      // PDAs + reserve provisioning below record as solana RPC/tx calls).
      StepExtraRecorder.record({
        client: "harness",
        kind: "artifact",
        file: programKeypairFile,
        programId: this.programId.toBase58()
      })
    } else {
      log.warn(`program keypair not found at ${programKeypairFile}`)
    }

    if (this.programId != null) {
      const accountInfo = await this.connection.getAccountInfo(this.programId)
      if (accountInfo?.executable)
        log.info("OPP outpost program is loaded on the validator")
      else
        log.warn(
          "OPP outpost program not found on validator — it should be deployed upgradeable at launch"
        )
    }

    const deployer = this.loadOrGenerateDeployer()
    log.info(`deployer: ${deployer.publicKey.toBase58()}`)
    await retry(
      async () => {
        const signature = await this.connection.requestAirdrop(
          deployer.publicKey,
          SolanaOutpostBootstrapper.DefaultAirdropSol * LAMPORTS_PER_SOL
        )
        // Poll signature status via HTTP (no WebSocket dependency — the validator's
        // WS port may conflict with another service during cluster create).
        await confirmSignature(
          this.connection,
          signature,
          "airdrop to deployer"
        )
      },
      {
        label: "airdrop to deployer",
        maxAttempts: SolanaOutpostBootstrapper.AirdropRetryAttempts,
        delayMs: SolanaOutpostBootstrapper.AirdropRetryDelayMs
      }
    )

    if (this.programId != null) await this.initializePDAs(deployer)
    log.info("=== Solana outpost bootstrap complete ===")
  }

  /**
   * Load the deployer keypair from disk, or generate one. Always persists the
   * keypair under the cluster data dir (when given) so flow tests can re-load it
   * to act as the same mint authority `provisionSplReserves` installed.
   */
  private loadOrGenerateDeployer(): Keypair {
    let deployer: Keypair
    if (Fs.existsSync(this.config.deployerKeypairFile)) {
      const data = JSON.parse(
        Fs.readFileSync(this.config.deployerKeypairFile, "utf8")
      )
      deployer = Keypair.fromSecretKey(Uint8Array.from(data))
    } else {
      deployer = Keypair.generate()
      log.warn(
        `no deployer keypair found, using generated: ${deployer.publicKey.toBase58()}`
      )
    }
    if (this.config.clusterDataPath != null) {
      mkdirs(this.config.clusterDataPath)
      const persistedFile = SolanaFundingTool.deployerKeypairFile(
        this.config.clusterDataPath
      )
      Fs.writeFileSync(
        persistedFile,
        JSON.stringify(Array.from(deployer.secretKey))
      )
      log.info(`persisted SOL deployer keypair to ${persistedFile}`)
    }
    return deployer
  }

  /** Derive a program-derived address from `seed` under the opp-outpost program. */
  private deriveProgramAddress(programId: PublicKey, seed: string): PublicKey {
    return SolanaOutpostProgramTool.derivePda(programId, Buffer.from(seed))
  }

  private async initializePDAs(deployer: Keypair): Promise<void> {
    const programId = this.programId
    Assert.ok(programId != null, "initializePDAs: programId required")
    log.info("initializing OPP outpost PDAs...")

    const configPda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.OutpostConfig
    )
    const outboundMessageBufferPda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.OutboundMessageBuffer
    )
    const operatorRegistryPda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.OperatorRegistry
    )
    const inboundEnvelopesPda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.InboundEnvelopes
    )
    const outboundEnvelopesPda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.OutboundEnvelopes
    )
    const latestOutboundEnvelopePda = this.deriveProgramAddress(
      programId,
      SolanaOutpostBootstrapper.PdaSeed.LatestOutboundEnvelope
    )

    log.info(`  config:                 ${configPda.toBase58()}`)
    log.info(`  outboundMessageBuffer:  ${outboundMessageBufferPda.toBase58()}`)
    log.info(`  operatorRegistry:       ${operatorRegistryPda.toBase58()}`)
    log.info(`  inboundEnvelopes:       ${inboundEnvelopesPda.toBase58()}`)
    log.info(`  outboundEnvelopes:      ${outboundEnvelopesPda.toBase58()}`)
    log.info(
      `  latestOutboundEnvelope: ${latestOutboundEnvelopePda.toBase58()}`
    )

    const configAccount = await this.connection.getAccountInfo(configPda)
    if (configAccount != null && configAccount.data.length > 0) {
      log.info("PDAs already initialized, skipping")
      return
    }

    // The ONE existence check on this path: a missing IDL is not fatal HERE —
    // the PDAs are simply left uninitialized (a program that was never built
    // has nothing to initialize against). Every other caller takes the
    // throwing contract of `SolanaOutpostProgramTool.loadProgram`.
    const idlFile = SolanaOutpostProgramTool.programIdlFile(
      this.config.solanaPath
    )
    if (!Fs.existsSync(idlFile)) {
      log.warn(`IDL not found at ${idlFile} — skipping PDA initialization`)
      return
    }
    const program = this.loadProgram(deployer)

    // The OPP admin ops are gated by the liqsol `global_config`
    // (`has_one = admin`), which must be initialized once before the outpost.
    await this.ensureGlobalConfig(deployer, program)

    // `initialize_outpost` takes only the outpost's `chain_code`
    // (SOL ⇒ "SOLANA"_c) — consensus thresholds are derived on-the-fly per
    // `epoch_in` and the epoch duration is propagated via the
    // BATCH_OPERATOR_GROUPS attestation. (The clean-room rename: liqsol_core's
    // own staking `initialize` already claims the bare name.)
    const solanaChainCode = new anchor.BN(
      SlugName.from(Constants.SOLANA_CHAIN_CODENAME)
    )
    const initializeTransaction = await program.methods
      .initializeOutpost(solanaChainCode)
      .accounts({
        ...this.getAdminAccounts(deployer),
        config: configPda,
        outboundMessageBuffer: outboundMessageBufferPda,
        operatorRegistry: operatorRegistryPda,
        inboundEnvelopes: inboundEnvelopesPda,
        outboundEnvelopes: outboundEnvelopesPda,
        latestOutboundEnvelope: latestOutboundEnvelopePda,
        systemProgram: anchor.web3.SystemProgram.programId
      })
      .signers([deployer])
      .transaction()
    await this.runSimpleAuthorityInstruction(
      deployer,
      initializeTransaction,
      "initialize_outpost"
    )
    log.info("PDAs initialized successfully")

    // Resolve the real mint under the deployed liqsol_token program, not
    // the outpost program or a mock SPL token.
    const liqsolTokenProgram = SolanaOutpostProgramTool.assertProgramId(
      this.config.solanaPath,
      SolanaOutpostProgramTool.AnchorProgram.liqsolToken
    )
    const liqsolMint = SolanaOutpostProgramTool.derivePda(
      liqsolTokenProgram,
      Buffer.from(LiqsolPdaSeed.LiqsolMint)
    )
    const tokens = [
      {
        codename: SolanaOutpostBootstrapper.SolTokenCodename,
        mint: PublicKey.default,
        decimals: SolanaOutpostBootstrapper.SolTokenDecimals
      },
      {
        codename: SolanaOutpostBootstrapper.LiqsolTokenCodename,
        mint: liqsolMint,
        decimals: SolanaOutpostBootstrapper.LiqsolTokenDecimals
      }
    ]
    for (const { codename, mint, decimals } of tokens) {
      const tokenCode = new anchor.BN(SlugName.from(codename))
      const addressTransaction = await program.methods
        .setTokenAddress(tokenCode, mint)
        .accounts({ ...this.getAdminAccounts(deployer), config: configPda })
        .signers([deployer])
        .transaction()
      await this.runSimpleAuthorityInstruction(
        deployer,
        addressTransaction,
        `set_token_address(${codename})`
      )
      log.info(`${codename} token binding registered: ${mint.toBase58()}`)

      // Precision is required for every binding: no silent defaults.
      const precisionTransaction = await program.methods
        .setTokenPrecision(tokenCode, decimals)
        .accounts({ ...this.getAdminAccounts(deployer), config: configPda })
        .signers([deployer])
        .transaction()
      await this.runSimpleAuthorityInstruction(
        deployer,
        precisionTransaction,
        `set_token_precision(${codename})`
      )
      log.info(`${codename} token precision registered`)
    }
  }

  /**
   * The signer/authority accounts every OPP admin instruction shares: the
   * liqsol program takes `admin` + the gating `global_config` PDA
   * (`has_one = admin`).
   *
   * @param deployer - the deployer keypair (the outpost `admin`).
   * @return the account fragment to spread into an admin instruction's `.accounts`.
   */
  private getAdminAccounts(
    deployer: Keypair
  ): SolanaOutpostBootstrapper.AdminAccounts {
    Assert.ok(
      this.globalConfigPda != null,
      "getAdminAccounts: global_config not initialized"
    )
    return { admin: deployer.publicKey, globalConfig: this.globalConfigPda }
  }

  /**
   * Initialize the liqsol `global_config` PDA (idempotent) so its `admin` is set
   * to the program's on-chain upgrade authority — which the validator launched
   * as this same `deployer`. Every OPP admin op then passes `admin = deployer`
   * and `global_config` to satisfy the `has_one = admin` gate.
   *
   * @param deployer - the deployer keypair (== program upgrade authority).
   * @param program - the liqsol Anchor program bound to the deployer.
   */
  private async ensureGlobalConfig(
    deployer: Keypair,
    program: anchor.Program<anchor.Idl>
  ): Promise<void> {
    const programId = this.programId
    Assert.ok(programId != null, "ensureGlobalConfig: programId required")
    const [globalConfig] = PublicKey.findProgramAddressSync(
      [Buffer.from(SolanaOutpostBootstrapper.PdaSeed.GlobalConfig)],
      programId
    )
    this.globalConfigPda = globalConfig
    const existing = await this.connection.getAccountInfo(globalConfig)
    if (existing != null && existing.data.length > 0) {
      log.info("liqsol global_config already initialized")
      return
    }
    const [programData] = PublicKey.findProgramAddressSync(
      [programId.toBuffer()],
      SolanaOutpostBootstrapper.BpfLoaderUpgradeableProgramId
    )
    const transaction = await program.methods
      .initializeGlobalConfig()
      .accounts({
        globalConfig,
        payer: deployer.publicKey,
        program: programId,
        programData,
        systemProgram: anchor.web3.SystemProgram.programId
      })
      .signers([deployer])
      .transaction()
    await this.runSimpleAuthorityInstruction(
      deployer,
      transaction,
      "initialize_global_config"
    )
    log.info(
      `liqsol global_config initialized (admin=${deployer.publicKey.toBase58()})`
    )
  }

  /**
   * Submit a pre-built transaction signed by `signer`, then poll-confirm it.
   * Shared by `set_token_address` / `set_token_precision` / the reserve-create
   * IXs to keep `provisionSplReserves` focused on orchestration.
   */
  private async runSimpleAuthorityInstruction(
    signer: Keypair,
    transaction: anchor.web3.Transaction,
    label: string
  ): Promise<void> {
    const signature = await this.connection.sendTransaction(
      transaction,
      [signer],
      {
        skipPreflight: false
      }
    )
    await confirmSignature(this.connection, signature, label)
  }

  /** The OPP outpost Anchor `Program` bound to `deployer` on this bootstrapper's connection. */
  private loadProgram(deployer: Keypair): anchor.Program<anchor.Idl> {
    return SolanaOutpostProgramTool.loadProgram(
      this.connection,
      solanaSignerFromKeypair(deployer),
      this.config.solanaPath
    )
  }

  /**
   * Seed the SOL outpost's first operator roster + signable group via
   * `opp_bootstrap` (SOL-376). The outpost starts with `registry_initialized =
   * false` and `epoch_in` refuses to finalize until this runs, so it must
   * happen AFTER the depot materializes its epoch-1 batch-operator group and
   * BEFORE the depot delivers its first envelope. The seed is transient — the
   * depot's first `BatchOperatorGroups` attestation overwrites it under
   * consensus.
   *
   * @param seed - the epoch-1 group's roster + its SOL pubkeys. Both halves are
   *   GROUP-bounded and must stay paired: the roster is exactly the group's
   *   operators (the program needs one signable group, and Anchor borsh-encodes
   *   the instruction into a fixed
   *   {@link SolanaOutpostBootstrapper.AnchorInstructionBufferBytes}-byte buffer
   *   a larger seed overruns), and the group's SIZE drives the outpost's
   *   consensus threshold (`consensus_reached_now`), so seeding more than the
   *   delivering set would stall epoch 1.
   * @param epochDurationSec - the Solana chain's consensus epoch duration — its
   *   `sysio.epoch::epochcfg` `epoch_duration_sec` (must be positive).
   */
  async oppBootstrap(
    seed: SolanaOutpostBootstrapper.OppBootstrapSeed,
    epochDurationSec: number
  ): Promise<void> {
    const { operators, groupMembers } = seed
    Assert.ok(
      operators.length > 0,
      "oppBootstrap: at least one operator is required"
    )
    Assert.ok(
      groupMembers.length > 0,
      "oppBootstrap: at least one group member is required"
    )
    Assert.ok(
      epochDurationSec > 0,
      "oppBootstrap: epochDurationSec must be positive"
    )
    Assert.ok(
      SolanaOutpostBootstrapper.oppBootstrapEncodedBytes(
        operators.length,
        groupMembers.length
      ) <= SolanaOutpostBootstrapper.AnchorInstructionBufferBytes,
      `oppBootstrap: a group of ${groupMembers.length} exceeds the ` +
        `${SolanaOutpostBootstrapper.MaxOppBootstrapGroupMembers}-member limit — Anchor encodes ` +
        `the instruction into a fixed ${SolanaOutpostBootstrapper.AnchorInstructionBufferBytes}-byte ` +
        `buffer and the roster and group BOTH scale with the group size`
    )

    const { solanaPath } = this.config,
      programId = SolanaOutpostProgramTool.assertProgramId(solanaPath),
      idlFile = SolanaOutpostProgramTool.programIdlFile(solanaPath)
    this.programId = programId

    const deployer = this.loadOrGenerateDeployer()
    const program = this.loadProgram(deployer)
    // The IDL predates SOL-376 when `opp_bootstrap` is absent; without this the
    // call dies as a bare `program.methods.oppBootstrap is not a function`.
    Assert.ok(
      typeof program.methods.oppBootstrap === "function",
      `oppBootstrap: the ${SolanaOutpostProgramTool.ProgramName} IDL at ${idlFile} has no ` +
        `opp_bootstrap instruction — rebuild wire-solana at SOL-376 or newer ` +
        `${SolanaOutpostProgramTool.BuildRemediationHint}`
    )
    // `opp_bootstrap` is `has_one = admin`-gated on the same liqsol
    // `global_config` every OPP admin op uses — idempotent when already set.
    await this.ensureGlobalConfig(deployer, program)

    const Seed = SolanaOutpostBootstrapper.PdaSeed,
      configPda = this.deriveProgramAddress(programId, Seed.OutpostConfig),
      operatorRegistryPda = this.deriveProgramAddress(
        programId,
        Seed.OperatorRegistry
      )

    log.info(
      `opp_bootstrap: seeding ${operators.length} operator(s), group of ${groupMembers.length}, epoch_duration=${epochDurationSec}s`
    )
    const transaction = await program.methods
      .oppBootstrap(operators, groupMembers, epochDurationSec)
      .accounts({
        ...this.getAdminAccounts(deployer),
        config: configPda,
        operatorRegistry: operatorRegistryPda,
        systemProgram: anchor.web3.SystemProgram.programId
      })
      .signers([deployer])
      .transaction()
    await this.runSimpleAuthorityInstruction(
      deployer,
      transaction,
      "opp_bootstrap"
    )
    log.info("opp_bootstrap: SOL outpost roster seeded — registry_initialized")
  }
}

export namespace SolanaOutpostBootstrapper {
  /** Total attempts allowed for each airdrop / RPC retry block. */
  export const AirdropRetryAttempts = 3
  /** Delay between airdrop / RPC retries (ms). */
  export const AirdropRetryDelayMs = 2_000
  /** Default airdrop size (SOL) for the deployer + refunded signing accounts. */
  export const DefaultAirdropSol = 100
  /** Bancor connector weight (basis points) for the bootstrap-seeded reserves. */
  export const BootstrapConnectorWeightBps = 5000

  /** Native SOL token codename — the ONE declaration, `Constants.SOL_TOKEN_CODENAME`. */
  export const SolTokenCodename = Constants.SOL_TOKEN_CODENAME
  /** Native SOL chain decimals (lamports) — bound via `set_token_precision`. */
  export const SolTokenDecimals = 9
  /** LIQSOL token codename registered against the deployed liqSOL mint. */
  export const LiqsolTokenCodename = "LIQSOL"
  /** liqsol-token mint decimals, matching its initialize_mint instruction. */
  export const LiqsolTokenDecimals = 9

  /** Program-derived-address seeds — MUST match `wire-solana/programs/liqsol-core/src/states/opp_states.rs`. */
  export namespace PdaSeed {
    export const OutpostConfig = "outpost_config"
    export const OutboundMessageBuffer = "outbound_message_buffer"
    export const OperatorRegistry = "operator_registry"
    /** Per-epoch recorded canonical votes; epoch index is the little-endian u32 seed. */
    export const EpochDeliveries = "epoch_deliveries"
    /** Per-epoch, per-operator staging buffer for inbound envelope chunks. */
    export const EnvelopeChunks = "envelope_chunks"
    export const InboundEnvelopes = "inbound_envelopes"
    export const OutboundEnvelopes = "outbound_envelopes"
    export const LatestOutboundEnvelope = "latest_outbound_envelope"
    /**
     * Per-`(operator, token_code)` bonded-collateral position. BOTH deposit
     * instructions declare it `init_if_needed, payer = depositor`, so it is
     * supplied on every deposit — opened on the first, and auto-closed
     * (refunding rent) when the balance reaches zero.
     */
    export const CollateralPosition = "collateral_position"
    /** Per-`token_code` SPL collateral vault — from `deposit_non_native.rs`. */
    export const CollateralVault = "collateral_vault"
    /**
     * liqsol `GlobalConfig` admin-gate PDA (`has_one = admin`) — from
     * `states/global_config.rs`'s `GlobalConfig::SEEDS`, shared with the
     * staking surface.
     */
    export const GlobalConfig = "global_config"
  }

  /**
   * Encode the ordered tally PDA seeds shared by live-vote and history readers.
   * @param epoch - The protocol's unsigned 32-bit inbound epoch index.
   * @returns The tally seed followed by the little-endian epoch index.
   */
  export function createEpochDeliveriesSeeds(epoch: number): Buffer[] {
    Assert.ok(
      Number.isInteger(epoch) && epoch >= 0,
      "Epoch index must be a nonnegative integer"
    )
    const index = Buffer.alloc(Uint32Array.BYTES_PER_ELEMENT)
    index.writeUInt32LE(epoch)
    return [Buffer.from(PdaSeed.EpochDeliveries), index]
  }

  /**
   * BPF upgradeable-loader program id — owner of every upgradeable program's
   * `ProgramData` account, from which `initialize_global_config` proves the
   * caller is the program's on-chain upgrade authority.
   */
  export const BpfLoaderUpgradeableProgramId = new PublicKey(
    "BPFLoaderUpgradeab1e11111111111111111111111"
  )

  /**
   * The shared signer/gating accounts every OPP admin instruction takes: the
   * liqsol program's `admin` + the `global_config` PDA it checks `has_one`
   * against. Spread into an admin instruction's `.accounts({ ... })`.
   */
  export interface AdminAccounts {
    /** The outpost admin (== the deployer / program upgrade authority). */
    admin: PublicKey
    /** The gating `global_config` PDA (`has_one = admin`). */
    globalConfig: PublicKey
  }

  /**
   * One genesis operator seeded into the SOL outpost registry via
   * {@link SolanaOutpostBootstrapper.oppBootstrap} (SOL-376). Mirrors the
   * program's `BootstrapOperator` struct (`wire_name`/`sol_address`/`role`/
   * `status`).
   */
  export interface BootstrapOperator {
    /** Antelope-encoded WIRE account name (`u64`, via `Name.value`). */
    wireName: anchor.BN
    /** The operator's Solana native pubkey. */
    solAddress: PublicKey
    /** Operator role — the proto `OperatorType` numeric value. */
    role: OperatorType
    /** Operator status — must be `OperatorStatus.ACTIVE` for a group member. */
    status: OperatorStatus
  }

  /**
   * The `opp_bootstrap` seed passed to
   * {@link SolanaOutpostBootstrapper.oppBootstrap}: the epoch-1 group's
   * operators and their SOL pubkeys. The two halves are the SAME set — see
   * {@link operators} for why the roster stays group-bounded.
   */
  export interface OppBootstrapSeed {
    /**
     * The epoch-1 group's operators — the minimal signable seed roster,
     * deliberately NOT every provisioned batch operator: the program only needs
     * one signable group (the depot's first envelope installs the authoritative
     * roster under consensus), and the whole payload must fit
     * {@link AnchorInstructionBufferBytes}.
     */
    operators: BootstrapOperator[]
    /** The SOL pubkeys of exactly the depot's epoch-1 batch-operator group. */
    groupMembers: PublicKey[]
  }

  /**
   * Anchor 0.31's fixed borsh instruction-encode buffer (`Buffer.alloc(1000)` in
   * its `BorshInstructionCoder`). Raising it is not ours to do — it is the
   * dependency's constant; the seed is sized to fit it.
   */
  export const AnchorInstructionBufferBytes = 1_000
  /** Borsh size of one {@link BootstrapOperator} roster entry (u64 + 32-byte pubkey + two u32). */
  export const OppBootstrapRosterEntryBytes = 48
  /** Borsh size of one group-member `Pubkey`. */
  export const OppBootstrapGroupMemberBytes = 32
  /**
   * Fixed `opp_bootstrap` payload overhead INSIDE the encode buffer: the two
   * 4-byte vec lengths and the 4-byte epoch duration. The 8-byte instruction
   * discriminator is deliberately NOT counted — Anchor concatenates it AFTER
   * slicing the buffer (`Buffer.concat([discriminator, data])`), so it never
   * occupies the 1000 bytes this budget is measured against.
   */
  export const OppBootstrapFixedPayloadBytes = 12
  /**
   * Largest group `opp_bootstrap` can encode. Because the roster IS the group
   * ({@link OppBootstrapSeed}), every member costs a roster entry AND a pubkey,
   * so the buffer caps the GROUP size — never the cluster topology.
   *
   * NOTE: this is the ENCODE-buffer ceiling, not the tightest one. A legacy
   * transaction packet is capped at 1232 bytes, and this instruction ships with
   * ~270 bytes of envelope, which bounds the group at 11. That never bites
   * today because {@link BatchOperatorSchedule} rejects an even group size, so
   * the reachable sizes straddling both limits are 11 (fits) and 13 (rejected
   * here). Re-derive both if odd-only group sizing is ever relaxed.
   */
  export const MaxOppBootstrapGroupMembers = Math.floor(
    (AnchorInstructionBufferBytes - OppBootstrapFixedPayloadBytes) /
      (OppBootstrapRosterEntryBytes + OppBootstrapGroupMemberBytes)
  )

  /**
   * Borsh-encoded size of an `opp_bootstrap` instruction payload.
   *
   * @param operatorCount - roster length.
   * @param groupMemberCount - group length.
   * @returns The encoded byte count, to compare against {@link AnchorInstructionBufferBytes}.
   */
  export function oppBootstrapEncodedBytes(
    operatorCount: number,
    groupMemberCount: number
  ): number {
    return (
      OppBootstrapFixedPayloadBytes +
      OppBootstrapRosterEntryBytes * operatorCount +
      OppBootstrapGroupMemberBytes * groupMemberCount
    )
  }

  /** Default deployer keypair file (`~/.config/solana/id.json`). */
  export function defaultDeployerKeypairFile(): string {
    return Path.join(process.env.HOME || "~", ".config", "solana", "id.json")
  }
}
