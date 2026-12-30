import Assert from "node:assert"
import { execFileSync } from "node:child_process"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { isEmpty, range } from "lodash"
import WebSocket from "ws"

import { Deferred, getLogger, getValue, isNumber } from "@wireio/shared"
import {
  BindConfigPortProtocol,
  DefaultSolanaSlotsPerEpoch,
  JsonRPCProtocol,
  JsonRPCResponseEnvelopeSchema,
  JsonRPCResponseEnvelopeSchemaCodec,
  JsonRPCTransport,
  type BindConfigPortRange
} from "@wireio/cluster-tool-shared"

import { SolanaClient } from "../../clients/solana/SolanaClient.js"
import { BindConfigProvider } from "../../config/BindConfigProvider.js"
import { existsAsync, which } from "../../utils/fsUtils.js"
import {
  filterSocketLinesByLocalPort,
  Localhost,
  toDialAddress,
  toURL,
  URLScheme
} from "../../utils/netUtils.js"
import { ManagedProcess } from "./ManagedProcess.js"
import type { ProcessManager } from "./ProcessManager.js"

const log = getLogger(__filename)

/** A BPF program to deploy on validator startup. */
export interface SolanaValidatorProgram {
  name: string
  programId: string
  soFile: string
  /**
   * When set, the program is added to genesis as an UPGRADEABLE program
   * (`--upgradeable-program … <upgradeAuthority>`) so a `ProgramData` account
   * exists with this pubkey as its upgrade authority — required by the
   * integrated liqsol `initialize_global_config`. When omitted, the program is
   * loaded non-upgradeable (`--bpf-program`).
   */
  upgradeAuthority?: string
}

/** Caller options for the solana-test-validator. */
export interface SolanaValidatorOptions {
  /** Dial address (from `bind.solana.address`). Defaults to loopback. */
  address?: string
  /** RPC port. Defaults to a free port preferring `DefaultRpcPort`. */
  rpcPort?: number
  /** Faucet port. Defaults to a free port preferring `DefaultFaucetPort`. */
  faucetPort?: number
  /**
   * `--gossip-port`. agave 4.x binds gossip at its FIXED default (8000)
   * instead of carving it from `--dynamic-port-range`, so a second concurrent
   * validator panics with `Address already in use` unless each instance gets
   * its own resolved port. Defaults to a free port preferring
   * `BindConfigProvider.DefaultSolanaGossip`.
   */
  gossipPort?: number
  /**
   * `--dynamic-port-range` window for the validator's gossip/TPU/TVU sockets.
   * MUST be disjoint per concurrent validator: without it every instance
   * carves from the same agave default range, UDP-double-binds silently, and
   * forwarded transactions vanish into the co-runner's TPU (signatures
   * returned, never landed). Defaults to `BindConfigProvider.findAvailableRange()`.
   */
  dynamicPortRange?: BindConfigPortRange
  /** Ledger directory (`--ledger`). */
  ledgerPath?: string | null
  /**
   * `--slots-per-epoch`. Supplied from the persisted
   * `ClusterConfig.solanaSlotsPerEpoch` on every start path so `run` and a
   * rendered `start.sh` cannot drift from what `create` bootstrapped on;
   * defaults to {@link SolanaValidatorProcess.DefaultSlotsPerEpoch} when a
   * caller omits it. See {@link DefaultSolanaSlotsPerEpoch} for why agave's own
   * default is unusable here and what this value shapes.
   */
  slotsPerEpoch?: number
  /**
   * `--limit-ledger-size` (shreds retained in root slots). agave's default is
   * a mere 10 000 shreds — the blockstore prunes to a ~90-second window, after
   * which `getSignaturesForAddress` / `getTransaction` history evaporates and
   * any consumer that scans it (the underwriter's SwapDeposit source-deposit
   * verify, forensic replay) hard-fails on transactions older than that.
   * Defaults to `DefaultLimitLedgerSizeShreds`, which retains a full flow
   * run's history (the cap bounds disk only when traffic actually reaches it).
   */
  limitLedgerSizeShreds?: number
  /** Validator binary. Resolved from PATH when omitted. */
  binary?: string
  /** Programs to deploy on startup (`--bpf-program`). */
  programs?: SolanaValidatorProgram[]
  /** Additional CLI flags. */
  extraArgs?: string[]
}

/** Resolved validator config. */
export interface SolanaValidatorConfig extends Required<SolanaValidatorOptions> {}

/** Manages a solana-test-validator (Agave) process. */
export class SolanaValidatorProcess extends ManagedProcess {
  static async create(
    manager: ProcessManager,
    options: SolanaValidatorOptions = {}
  ): Promise<SolanaValidatorProcess> {
    const { binary = await which("solana-test-validator") } = options
    Assert.ok(
      binary != null && (await existsAsync(binary)),
      "solana-test-validator binary not found on PATH"
    )
    return new SolanaValidatorProcess(
      manager,
      SolanaValidatorProcess.resolveConfig(options, {
        binary,
        rpcPort:
          options.rpcPort ??
          (await BindConfigProvider.findAvailableSolanaRpc()),
        faucetPort:
          options.faucetPort ??
          (await BindConfigProvider.findAvailable(
            BindConfigProvider.DefaultSolanaFaucet
          )),
        gossipPort:
          options.gossipPort ??
          (await BindConfigProvider.findAvailable(
            BindConfigProvider.DefaultSolanaGossip,
            BindConfigPortProtocol.udp
          )),
        dynamicPortRange:
          options.dynamicPortRange ??
          (await BindConfigProvider.findAvailableRange())
      })
    )
  }

  private constructor(
    manager: ProcessManager,
    private readonly config: SolanaValidatorConfig
  ) {
    super(manager, {
      label: SolanaValidatorProcess.ProcessLabel,
      kind: ManagedProcess.Kind.solanaValidator
    })
  }

  get exe(): string {
    return this.config.binary
  }

  /**
   * Enable agave's program-log target so on-chain `msg!()` output reaches
   * `<ledger>/validator.log`.
   *
   * `--quiet` does NOT control this — it only trims console progress output.
   * Program logs are emitted by `solana_runtime::message_processor::stable_log`
   * at DEBUG, and agave's default filter omits that target entirely, so the
   * flag alone yields a 108MB validator.log containing zero `Program log:`
   * lines (verified on e2e run 31103866070).
   *
   * This matters because an OPP handler's log-and-skip is a SUCCESSFUL
   * transaction: nothing surfaces it as an error, and its `msg!()` reason is
   * the only record of which precondition failed. Scoped to the one target so
   * the log does not balloon with unrelated debug traffic, and only when the
   * caller has not already pinned `RUST_LOG`.
   */
  get env(): Record<string, string> {
    return SolanaValidatorProcess.resolveEnv()
  }

  get args(): string[] {
    return SolanaValidatorProcess.buildArgs(this.config)
  }

  protected get verifyTimeoutMs(): number {
    return SolanaValidatorProcess.StartupTimeoutMs
  }

  private bindFailureDetail: string = null
  private validatorLogRemainder = ""

  /**
   * Watch the validator's file during startup so a short-lived conflicting
   * socket is recorded when the bind fails, while readiness still requires
   * both slot production and a subscription acknowledgement.
   *
   * @returns This validator once the normal readiness gate passes.
   */
  async start(): Promise<this> {
    if (this.config.ledgerPath == null) return super.start()
    const logFile = Path.join(this.config.ledgerPath, "validator.log")
    let offset = getValue(() => Fs.statSync(logFile).size, 0)
    const observe = (current: Fs.Stats, previous: Fs.Stats) => {
      if (this.bindFailureDetail != null) return
      if (current.ino !== previous.ino || current.size < offset) {
        offset = 0
        this.validatorLogRemainder = ""
      }
      offset = this.captureBindFailure(logFile, offset)
    }
    Fs.watchFile(
      logFile,
      { interval: SolanaValidatorProcess.ValidatorLogWatchIntervalMs },
      observe
    )
    try {
      return await super.start()
    } finally {
      Fs.unwatchFile(logFile, observe)
    }
  }

  /** Read only appended bytes, retaining the first bind-error socket snapshot. */
  private captureBindFailure(logFile: string, offset: number): number {
    return getValue(
      () => {
        const descriptor = Fs.openSync(logFile, "r")
        try {
          const size = Fs.fstatSync(descriptor).size,
            buffer = Buffer.alloc(SolanaValidatorProcess.ValidatorLogReadSize),
            chunks = Math.ceil(Math.max(0, size - offset) / buffer.length)
          range(chunks).some(() => {
            const length = Fs.readSync(
              descriptor,
              buffer,
              0,
              Math.min(buffer.length, size - offset),
              offset
            )
            offset += length
            const text =
              this.validatorLogRemainder + buffer.toString("utf8", 0, length)
            this.validatorLogRemainder = text.slice(
              -SolanaValidatorProcess.ValidatorLogReadSize
            )
            if (!SolanaValidatorProcess.BindFailurePattern.test(text))
              return false
            this.bindFailureDetail = `bind failure observed at ${new Date().toISOString()}:\n${this.assignedPortHolders() ?? "socket ownership unavailable"}`
            this.manager.writeRaw(this.label, this.bindFailureDetail)
            this.log.error(this.bindFailureDetail)
            return true
          })
          return offset
        } finally {
          Fs.closeSync(descriptor)
        }
      },
      offset,
      error => log.debug(`validator log observation failed: ${error.message}`)
    )
  }

  /** Ready after a produced slot AND an acknowledged WebSocket subscription.
   * Agave can keep producing slots after its PubSub listener fails to bind. */
  async verifyReady(): Promise<boolean> {
    try {
      const response = await JsonRPCTransport.invoke({
        url: this.rpcUrl,
        request: {
          jsonrpc: JsonRPCProtocol.Version,
          id: SolanaValidatorProcess.ReadySubscriptionId,
          method: SolanaValidatorProcess.ReadySlotMethod,
          params: [{ commitment: SolanaClient.DefaultCommitment }]
        },
        requestSerializer: { serialize: JSON.stringify },
        responseCodec: JsonRPCResponseEnvelopeSchemaCodec,
        fetchProvider: globalThis.fetch.bind(globalThis),
        signal: AbortSignal.timeout(SolanaValidatorProcess.ReadyProbeTimeoutMs)
      })
      if (response.error) {
        log.debug(`Solana slot probe rejected: ${response.error.message}`)
        return false
      }
      return (
        isNumber(response.result) &&
        Number.isSafeInteger(response.result) &&
        response.result > 0 &&
        (await this.verifyPubSubReady())
      )
    } catch (error) {
      log.debug(`Solana readiness probe failed: ${error.message}`)
      return false
    }
  }

  private async verifyPubSubReady(): Promise<boolean> {
    const socket = new WebSocket(this.wsUrl, {
        handshakeTimeout: SolanaValidatorProcess.ReadyProbeTimeoutMs
      }),
      closed = Deferred.useCallback<void>(deferred =>
        socket.once("close", () => deferred.resolve())
      ),
      response = Deferred.useCallback<boolean>(deferred => {
        socket.once("open", () =>
          socket.send(
            JSON.stringify({
              jsonrpc: JsonRPCProtocol.Version,
              id: SolanaValidatorProcess.ReadySubscriptionId,
              method: SolanaValidatorProcess.ReadySubscriptionMethod,
              params: []
            })
          )
        )
        socket.on("message", data => {
          try {
            const message = JsonRPCResponseEnvelopeSchema.parse(
              JSON.parse(data.toString())
            )
            if (message.id !== SolanaValidatorProcess.ReadySubscriptionId)
              return
            const ready =
              !message.error &&
              isNumber(message.result) &&
              Number.isSafeInteger(message.result) &&
              message.result >= 0
            if (!ready)
              log.debug(
                `Solana PubSub probe rejected: ${message.error?.message ?? "invalid subscription acknowledgement"}`
              )
            deferred.resolve(ready)
          } catch (error) {
            log.debug(`Solana PubSub probe response failed: ${error.message}`)
            deferred.resolve(false)
          }
        })
        socket.once("error", error => {
          log.debug(`Solana PubSub probe failed: ${error.message}`)
          deferred.resolve(false)
        })
        socket.once("close", () => deferred.resolve(false))
      }),
      timeout = setTimeout(() => {
        log.debug(`Solana PubSub probe timed out at ${this.wsUrl}`)
        response.resolve(false)
      }, SolanaValidatorProcess.ReadyProbeTimeoutMs)
    try {
      return await response.promise
    } finally {
      clearTimeout(timeout)
      // Do not wait for the peer's close handshake: even a broken endpoint
      // must release its socket before the next readiness attempt.
      socket.terminate()
      await closed.promise
      socket.removeAllListeners()
    }
  }

  /** Every port this validator's config commits to binding. */
  private get assignedPorts(): Set<number> {
    return new Set([
      this.config.rpcPort,
      this.config.rpcPort + BindConfigProvider.SolanaWsPortOffset,
      this.config.faucetPort,
      this.config.gossipPort,
      ...range(
        this.config.dynamicPortRange.first,
        this.config.dynamicPortRange.last + 1
      )
    ])
  }

  /**
   * Startup-failure context: agave writes its real error (panic message, the
   * exact socket of an `AddrInUse`) to `<ledger>/validator.log`, NOT to the
   * captured stdio — the console shows only `Initializing...` before an
   * instant exit. Also names whoever currently holds one of this validator's
   * assigned ports (`ss` or `lsof`), since a bind conflict's root cause is the
   * HOLDER, which is gone from every log by teardown time.
   */
  protected async startupFailureDetail(): Promise<string> {
    const parts = [
      this.bindFailureDetail,
      this.validatorLogTail(),
      this.assignedPortHolders()
    ].filter(part => !isEmpty(part))
    return parts.length === 0 ? null : parts.join("\n")
  }

  /** Last {@link SolanaValidatorProcess.ValidatorLogTailLines} lines of the ledger's validator.log (null when unreadable). */
  private validatorLogTail(): string {
    if (this.config.ledgerPath == null) return null
    const logFile = Path.join(this.config.ledgerPath, "validator.log")
    return getValue(() => {
      const lines = Fs.readFileSync(logFile, "utf8").trimEnd().split("\n")
      const tail = lines
        .slice(-SolanaValidatorProcess.ValidatorLogTailLines)
        .join("\n")
      return `validator.log tail (${logFile}):\n${tail}`
    }, null)
  }

  /** Live sockets on assigned ports, or null when ownership cannot be inspected. */
  private assignedPortHolders(): string {
    return getValue(() => {
      const darwin = Os.platform() === "darwin",
        command = darwin ? "/usr/sbin/lsof" : "ss",
        args = darwin ? ["-nP", "-i"] : ["-tuapn"],
        sockets = filterSocketLinesByLocalPort(
          execFileSync(command, args, {
            stdio: ["ignore", "pipe", "ignore"],
            encoding: "utf8",
            timeout: SolanaValidatorProcess.SocketSnapshotTimeoutMs
          }),
          this.assignedPorts
        )
      return `sockets live on assigned ports (${[command, ...args].join(" ")}):\n${
        sockets.length > 0 ? sockets.join("\n") : "(none visible)"
      }`
    }, null)
  }

  get rpcUrl(): string {
    return toURL(this.config.rpcPort, toDialAddress(this.config.address))
  }

  get wsUrl(): string {
    return toURL(
      this.config.rpcPort + BindConfigProvider.SolanaWsPortOffset,
      toDialAddress(this.config.address),
      URLScheme.ws
    )
  }
}

export namespace SolanaValidatorProcess {
  /** Poll file metadata promptly during startup, including before log creation. */
  export const ValidatorLogWatchIntervalMs = 100
  /** Bound each appended-log read while still scanning every new byte. */
  export const ValidatorLogReadSize = 65_536
  /** Agave/Rust bind-error spellings that require an immediate socket snapshot. */
  export const BindFailurePattern =
    /failed to bind|Address already in use|AddrInUse/i
  /** Best-effort diagnostics must not hang the readiness loop. */
  export const SocketSnapshotTimeoutMs = 5_000
  /** Per-request budget; the outer startup poll retries until StartupTimeoutMs. */
  export const ReadyProbeTimeoutMs = 5_000
  /** HTTP readiness requires a produced slot at the client's commitment. */
  export const ReadySlotMethod = "getSlot"
  /** Correlation id used by the short-lived readiness subscription. */
  export const ReadySubscriptionId = 1
  /** PubSub must acknowledge a real subscription, not merely accept a socket. */
  export const ReadySubscriptionMethod = "slotSubscribe"
  /**
   * Resolve caller options into a complete {@link SolanaValidatorConfig}. PURE —
   * the PATH-resolved binary and every registry-issued port/range are INJECTED,
   * so a `start.sh` render rebuilds the same config without claiming a second
   * set of ports.
   *
   * The `programs` entries (programId / soFile / upgradeAuthority) are already
   * caller-supplied: the step that plans this validator resolves them from the
   * wire-solana tree and the cluster's deployer keypair, so they arrive here as
   * data rather than being probed.
   *
   * @param options - Caller overrides.
   * @param resolved - The impure values `create` obtained.
   * @returns The complete config.
   */
  /** The impure values `create` resolves (PATH lookup + registry-issued ports/range). */
  export interface ResolvedInputs {
    binary: string
    rpcPort: number
    faucetPort: number
    gossipPort: number
    dynamicPortRange: BindConfigPortRange
  }

  export function resolveConfig(
    options: SolanaValidatorOptions,
    resolved: ResolvedInputs
  ): SolanaValidatorConfig {
    return {
      address: options.address ?? Localhost,
      rpcPort: resolved.rpcPort,
      faucetPort: resolved.faucetPort,
      gossipPort: resolved.gossipPort,
      dynamicPortRange: resolved.dynamicPortRange,
      ledgerPath: options.ledgerPath ?? null,
      slotsPerEpoch:
        options.slotsPerEpoch ?? SolanaValidatorProcess.DefaultSlotsPerEpoch,
      limitLedgerSizeShreds:
        options.limitLedgerSizeShreds ??
        SolanaValidatorProcess.DefaultLimitLedgerSizeShreds,
      binary: resolved.binary,
      programs: options.programs ?? [],
      extraArgs: options.extraArgs ?? []
    }
  }

  /**
   * The validator argv (WITHOUT the binary) — the ONE argv source, shared by the
   * live process and the `start.sh` renderer.
   *
   * NEVER emits `--quiet` (or any diagnostics-suppressing flag): a silenced
   * dev/test daemon hides the program `msg!()` output and the startup panic you
   * need the moment it fails.
   *
   * @param config - A resolved validator config.
   * @returns The argv.
   */
  export function buildArgs(config: SolanaValidatorConfig): string[] {
    return [
      "--rpc-port",
      String(config.rpcPort),
      "--faucet-port",
      String(config.faucetPort),
      "--gossip-port",
      String(config.gossipPort),
      "--dynamic-port-range",
      `${config.dynamicPortRange.first}-${config.dynamicPortRange.last}`,
      "--slots-per-epoch",
      String(config.slotsPerEpoch),
      "--limit-ledger-size",
      String(config.limitLedgerSizeShreds),
      ...(config.ledgerPath ? ["--ledger", config.ledgerPath] : []),
      ...config.programs.flatMap(program =>
        program.upgradeAuthority
          ? [
              "--upgradeable-program",
              program.programId,
              program.soFile,
              program.upgradeAuthority
            ]
          : ["--bpf-program", program.programId, program.soFile]
      ),
      ...config.extraArgs
    ]
  }

  export const ProcessLabel = "solana-test-validator" as const
  export const SlotPollIntervalMs = 500
  /**
   * Verify-ready ceiling. Loaded-host worst case, NOT the healthy-host
   * typical (~15s): the e2e gate bootstraps several clusters concurrently
   * (FLOW_MAX_CONCURRENCY), and simultaneous agave genesis creation + PoH
   * initialization on a shared runner blew past the previous 180s ceiling
   * (2026-07-14 gate run, concurrency 4). The readiness poll returns the
   * moment the validator answers + produces a slot, so a healthy host never
   * pays this ceiling.
   */
  export const StartupTimeoutMs = 480_000
  /** Harness-recognized env var controlling Rust validator log filters. */
  export const RustLogEnvVar = "RUST_LOG"
  /**
   * Additive `RUST_LOG` filter retaining agave's normal `solana=info` and
   * `agave=info` targets while enabling the specific program-log target, so
   * on-chain `msg!()` lines land in `<ledger>/validator.log`. Keeping the
   * defaults is load-bearing for startup-failure diagnosability: replacing
   * them would silence the panic and bind-error lines surfaced by
   * `validatorLogTail()`. The longest-prefix-specific DEBUG directive still
   * wins without enabling unrelated debug traffic.
   *
   * This is the DEFAULT, never a hard override: an operator-set
   * {@link RustLogEnvVar} wins on both start paths — {@link resolveEnv} defers
   * to it when the harness spawns the validator, and the emitted `start.sh`
   * renders it as a `${NAME:-default}` expansion evaluated at RUN time.
   */
  export const ProgramLogRustLog =
    "solana=info,agave=info,solana_runtime::message_processor::stable_log=debug"
  /**
   * The validator's default extra environment — HOST-INDEPENDENT, so it is safe
   * to freeze into a rendered `start.sh` at create time. {@link resolveEnv} is
   * the live-spawn counterpart; it reads the ambient environment and must NEVER
   * be used to populate {@link DaemonConfig.env}, whose value is serialized.
   */
  export const DefaultEnv: Readonly<Record<string, string>> = {
    [RustLogEnvVar]: ProgramLogRustLog
  }
  /**
   * Resolve the validator's extra spawn environment while preserving an
   * operator-provided {@link RustLogEnvVar}.
   *
   * @param rustLog - The inherited operator-provided filter, when present.
   * @returns Extra variables to merge over that environment.
   */
  export function resolveEnv(
    rustLog = process.env[RustLogEnvVar]
  ): Record<string, string> {
    return rustLog ? {} : { ...DefaultEnv }
  }
  /**
   * Lines of `<ledger>/validator.log` surfaced in a startup-failure error —
   * agave's panic/bind-error detail lands there, not on the captured stdio.
   */
  export const ValidatorLogTailLines = 40
  /**
   * Default `--limit-ledger-size` (shreds) = agave-validator's MAINNET
   * default (`DEFAULT_MAX_LEDGER_SHREDS`), the value a real operator gets
   * when enabling the flag. solana-test-validator's own default is a mere
   * 10 000 shreds — the blockstore prunes to a ~90-second window, which
   * breaks every history-scanning consumer mid-flow (canonically: the
   * underwriter's SwapDeposit source-deposit verify walking
   * `getSignaturesForAddress`). The cap only bounds disk when actual
   * traffic reaches it; lowering it re-introduces mid-run history loss.
   */
  export const DefaultLimitLedgerSizeShreds = 200_000_000
  /**
   * Default `--slots-per-epoch` — an ALIAS of the persisted-config default
   * ({@link DefaultSolanaSlotsPerEpoch}), which carries the full rationale and
   * the list of what observes the value. One declaration, two names: this one
   * so the process's own option has a local default, that one because the
   * value is `cluster-config.json` truth.
   */
  export const DefaultSlotsPerEpoch = DefaultSolanaSlotsPerEpoch
  /** Subpath (under the cluster data dir) for the validator ledger. */
  export const LedgerSubpath = "solana-ledger"
}
