import Assert from "node:assert"
import Crypto from "node:crypto"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import Bluebird from "bluebird"
import { isEmpty, range, uniq } from "lodash"
import type { LockOptions } from "proper-lockfile"

import {
  BindConfigPortProtocol,
  BindRegistrationSchemaCodec,
  MaximumPort,
  MinimumPort,
  type BindConfig,
  type BindConfigNodeopPorts,
  type BindConfigPortRange,
  type BindNodeopPortsOptions,
  type BindOptions,
  type BindRegistration,
  type ClusterTopologyOptions
} from "@wireio/cluster-tool-shared"
import {
  Deferred,
  getLogger,
  getValue,
  guard,
  NestedError
} from "@wireio/shared"

import {
  isUdpPortFree,
  isIpv6PortFree,
  isLocalAddress,
  ListenAllAddress,
  Localhost
} from "../utils/netUtils.js"
import { mkdirs, withFileLock } from "../utils/fsUtils.js"
import {
  isPidAlive,
  processCommandBasename,
  ProcessQueryTimeoutMs
} from "../utils/processUtils.js"
import { readAutomaticPortRanges } from "../utils/portRangeUtils.js"

const log = getLogger(__filename)

type GetPortModuleType = typeof import("get-port")
type GetPortOptions = Parameters<GetPortModuleType["default"]>[0]

let importGetPortModuleDeferred: Deferred<GetPortModuleType> = null

/**
 * `get-port` is ESM-only (`"type": "module"`) and this package emits CommonJS.
 * With `module: nodenext` TypeScript PRESERVES this dynamic `import()` (it is NOT
 * down-leveled to `require()`), so the ESM module loads at runtime and under
 * ts-jest. The default export is cached after first load. `get-port` probes the
 * host and LOCKS each returned port in-process for a short window, so
 * consecutive calls never return the same port — the parallel-run collision
 * safety this module exists to guarantee. It is the single primitive behind EVERY
 * port-finding path here (`findAvailable` / `pickPort` / `isPortAvailable`).
 */

function importGetPortModule(): Promise<GetPortModuleType> {
  if (importGetPortModuleDeferred === null) {
    importGetPortModuleDeferred = new Deferred()
    import("get-port").then(getPortModule =>
      importGetPortModuleDeferred.resolve(getPortModule)
    )
  }
  return importGetPortModuleDeferred.promise
}

/**
 * Darwin can bind a wildcard even when a specific address already listens.
 * Omit host there so get-port checks every local interface for each candidate.
 * Linux retains the cheaper wildcard probe. Callers still check IPv6 and UDP.
 */
async function getPort(options: GetPortOptions): Promise<number> {
  const mod = await importGetPortModule()
  return mod.default(
    Os.platform() === "darwin"
      ? options
      : { ...options, host: ListenAllAddress }
  )
}

/**
 * Resolves, validates, and registers cluster network bindings — the behavior
 * half of the plain-data `BindConfig` shape (`@wireio/cluster-tool-shared`).
 * Merges the resolver, the per-daemon defaults, and the cross-process port
 * registry: each `address` defaults to loopback (`ClusterBuildOptions.bindAll`
 * forces `0.0.0.0`); ports are either a caller's pinned value (which must be
 * free, or `resolve` throws) or a newly-claimed free port.
 */
export namespace BindConfigProvider {
  /** Filename stem of the {@link portLockPath} advisory lock. */
  const PortLockPrefix = "wire-cluster-ports"
  /** Hex characters of the registry-path digest in a {@link portLockPath}. */
  const PortLockKeyLength = 16

  /**
   * Wait up to five minutes behind a complete cluster reservation. Its many
   * TCP/UDP probes can hold the shared lock beyond the short-file default's
   * 25-second acquisition budget. Keep the protocol's 30-second stale threshold;
   * live holders refresh it. Fixed retries also serve short standalone picks.
   */
  const PortLockOptions: LockOptions = {
    realpath: false,
    retries: { retries: 3_000, factor: 1, minTimeout: 100, maxTimeout: 100 },
    stale: 30_000
  }

  /** Run one port operation under the shared registry lock and its wait budget. */
  function withPortLock<T>(criticalSection: () => Promise<T>): Promise<T> {
    return withFileLock(portLockPath(), criticalSection, PortLockOptions)
  }

  /**
   * Lock path serializing port SELECTION across every process that shares a
   * registry (parallel `flow-*` / `wire-cluster-tool` runs). `get-port` only
   * de-dupes within one process; this cross-process advisory lock (via
   * `withFileLock`) stops two processes racing the same free port while
   * finding it.
   *
   * KEYED BY {@link registryPath}, but kept in the OS temp dir. The lock's
   * scope must match the scope of the registry it guards: real runs all
   * resolve the same default registry dir, so they hash to the SAME lock and
   * serialize host-globally. Only synthetic allocator/protocol fixtures use
   * private registries and locks: real sockets share the host network and must
   * observe every pending reservation. Whole-cluster probing can hold this
   * mutex for minutes, so every operation uses {@link PortLockOptions}.
   *
   * The lock lives in the temp dir rather than INSIDE the registry dir because
   * a sandboxing caller owns (and deletes) that dir: `proper-lockfile` keeps an
   * mtime-refresh timer alive for a held lock. Keeping the mutex outside the
   * registry lets it survive registry cleanup. If the mutex itself is removed,
   * withFileLock rejects the owning call through its onCompromised handler;
   * that reports the loss but cannot cancel the critical section's side effects.
   */
  export function portLockPath(): string {
    const registryKey = Crypto.createHash("sha256")
      .update(Path.resolve(registryPath()))
      .digest("hex")
      .slice(0, PortLockKeyLength)
    return Path.join(Os.tmpdir(), `${PortLockPrefix}-${registryKey}.lock`)
  }
  /**
   * agave's built-in validator port range — RESERVED host-wide; the harness
   * NEVER assigns a port inside it. A 4.x (solana-test-)validator binds
   * implicit sockets drawn first-free from this range REGARDLESS of
   * `--gossip-port` / `--dynamic-port-range` (verified 2026-07-15 via
   * `ss -ulpn`: an explicitly-ported validator still bound
   * `udp 0.0.0.0:8000`). Any harness claim inside the band can therefore be
   * stomped by a co-booting validator's implicit bind minutes after a
   * perfectly-valid locked+registered selection — two e2e gate runs lost
   * their wave-1 default-set flow to
   * `gossip_addr bind_to port 8000: Address already in use` exactly this
   * way. The band is seeded into EVERY exclusion set
   * ({@link readRegistryPortExclusions}), so no path — default preference,
   * service-pool fallback, caller pin, or range window — can produce a port
   * inside it.
   */
  export const ReservedAgavePortBand: BindConfigPortRange = {
    first: 8_000,
    last: 10_000
  }
  /**
   * Ports Node's Fetch implementation rejects before making an HTTP request.
   * Keep every Node allocation compatible with readiness probes, including
   * explicit pins and resumed bindings. This is Node client policy, not a
   * registry validity rule: other clients' live registrations remain honored.
   * Source: Node 24's Undici Fetch bad-port table (WHATWG port blocking).
   * Changing this set changes which ports this provider can issue or reclaim.
   * @see https://fetch.spec.whatwg.org/#port-blocking
   */
  export const FetchBlockedPorts: ReadonlySet<number> = new Set([
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
    87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
    137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
    532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1_719,
    1_720, 1_723, 2_049, 3_659, 4_045, 4_190, 5_060, 5_061, 6_000, 6_566, 6_665,
    6_666, 6_667, 6_668, 6_669, 6_679, 6_697, 10_080
  ])
  // Daemon default preferences. Layout: everything lives in 10500-11999 —
  // above the reserved agave band, below the 12000+ dynamic-range windows,
  // inside the service pool, subject to the host's automatic-range exclusions.
  // The pre-band values
  // are preserved as suffixes where possible (anvil 8545 → 10545, solana rpc
  // 8899 → 10899, ...). 10900 is deliberately UNASSIGNED: it is the solana
  // RPC's companion websocket port (rpc+1, bound by agave automatically —
  // see {@link BindConfigProvider.allPorts}).
  export const DefaultKiod = 10_890
  export const DefaultBiosHttp = 10_788
  export const DefaultBiosP2p = 10_776
  export const DefaultAnvil = 10_545
  export const DefaultSolanaRpc = 10_899
  export const DefaultSolanaFaucet = 10_990
  /**
   * Offset from the solana RPC port to its companion websocket port — agave
   * binds rpc+1 automatically, with no flag assigning it, so the RPC claim
   * covers both (see `claimSolanaHttp` in the resolver and
   * {@link BindConfigProvider.allPorts}).
   */
  export const SolanaWsPortOffset = 1
  /**
   * Preferred validator gossip port — outside {@link ReservedAgavePortBand}
   * like every other default; gossip is UDP, so its claim additionally
   * UDP-probes candidates (see {@link BindConfigPortProtocol}).
   */
  export const DefaultSolanaGossip = 11_000
  /**
   * Bounded redraws when a service candidate passes the IPv4 TCP probe but
   * fails IPv6 or its UDP-role probe. Each rejected candidate remains locked
   * in get-port's cache. Raising this tolerates more occupied secondary binds.
   */
  export const UdpPickAttempts = 16
  /**
   * First fallback service port. The pool extends through MaximumPort, excluding
   * host automatic client ranges and registry claims. Starting above the Agave
   * band avoids privileged ports and the validator's implicit sockets.
   */
  export const ServicePortFirst = ReservedAgavePortBand.last + 1
  /**
   * First candidate port of the validator's `--dynamic-port-range` window.
   * Sits clear of every daemon default above. Windows overlapping the host's
   * automatic client ranges are skipped; raising it shifts candidate windows.
   */
  export const DefaultSolanaDynamicPortFirst = 12_000
  /**
   * Width of each validator dynamic-port window. agave binds ~19 dynamic
   * sockets (gossip/TPU/TVU/repair/broadcast); 64 leaves headroom for version
   * drift. Shrinking it below the validator's socket count breaks startup.
   */
  export const SolanaDynamicPortRangeSize = 64
  /**
   * Safe contiguous windows probed (stepping by {@link SolanaDynamicPortRangeSize})
   * before `resolve` gives up. Windows overlapping automatic client-port
   * ranges are skipped before this limit is applied.
   */
  export const SolanaDynamicPortRangeSearchLimit = 32
  export const DefaultDebuggingServer = 10_991
  /**
   * Preferred HTTP port of the first AD-HOC pair — one a flow starts after
   * `NodeConfig.plan` (an operator daemon, or a collateral-backed producer's
   * own node). A PREFERENCE only, placed in the daemon-default layout above:
   * {@link resolve} seeds the ad-hoc pairs from it and falls back to the safe
   * service pool, so pairs never collide within or across concurrent resolves.
   */
  export const DefaultAdHocHttp = 10_988
  /** Preferred p2p port of an ad-hoc node (see {@link DefaultAdHocHttp}). */
  export const DefaultAdHocP2p = 10_976
  export const DefaultProducerCount = 1
  /**
   * Ad-hoc pairs held when a caller names no count.
   *
   * Zero on purpose: a flow asks for exactly the nodes it starts. Reserving pairs nothing spawns
   * is real port pressure at the concurrency these clusters run under.
   */
  export const DefaultAdHocCount = 0
  export const DefaultBatchCount = 3
  export const DefaultUnderwriterCount = 0
  /**
   * API-node pairs claimed when a caller names no count — none. Raising it
   * makes every cluster and flow that omits `apiCount` plan that many API nodes.
   */
  export const DefaultApiCount = 0

  /**
   * Resolve a complete `BindConfig` from caller options. Addresses come from
   * `bindAll` / per-daemon overrides; every port is the caller's pinned value
   * (which must be free) or a newly-claimed free port (never colliding within
   * one resolve).
   *
   * @param options - Caller binding overrides.
   * @param topology - Node counts + bind-all flag.
   * @returns The fully-resolved binding.
   */
  export function resolve(
    options: BindOptions,
    topology: ClusterTopologyOptions
  ): Promise<BindConfig> {
    // Hold the host-global port lock for the WHOLE cluster port selection so a
    // parallel process cannot interleave and pick an overlapping set (get-port
    // only de-dupes within one process — see portLockPath()).
    return withPortLock(() => resolveLocked(options, topology))
  }

  /** {@link resolve} body — always runs under the {@link portLockPath} lock. */
  async function resolveLocked(
    options: BindOptions,
    topology: ClusterTopologyOptions
  ): Promise<BindConfig> {
    let automaticPortRanges: BindConfigPortRange[] = null
    const readAutomaticPortRangesOnce = () =>
        (automaticPortRanges ??= readAutomaticPortRanges()),
      host = topology.bindAll ? ListenAllAddress : Localhost,
      addr = (daemon: keyof BindOptions): string =>
        options[daemon]?.address ?? host,
      // Seed the exclusion set with every LIVE process's registered ports —
      // a port get-port reports free is still reserved when another process
      // resolved it but hasn't bound its daemons yet (they spawn minutes
      // later). Dead registrants are reaped during the read.
      claimed = readRegistryPortExclusions(),
      // Solana is resolved after the nodeops: their automatic picks must not
      // consume its caller-pinned RPC or implicit WebSocket port first. Keep
      // these separate from claims so explicit conflicting pins still fail.
      solanaRpcPin = options.solana?.ports?.http,
      pinnedSolanaPorts =
        solanaRpcPin == null
          ? []
          : [solanaRpcPin, solanaRpcPin + SolanaWsPortOffset],
      claim = async (
        callerPin: number | null,
        fallbackDefault: number | null,
        daemon: string,
        protocol: BindConfigPortProtocol = BindConfigPortProtocol.tcp
      ): Promise<number> => {
        const port = await pickPort(
          callerPin,
          fallbackDefault,
          callerPin == null
            ? new Set([...claimed, ...pinnedSolanaPorts])
            : claimed,
          daemon,
          protocol,
          callerPin == null ? readAutomaticPortRangesOnce() : null
        )
        claimed.add(port)
        return port
      },
      pair = async (
        base: BindNodeopPortsOptions | null,
        daemon: string
      ): Promise<BindConfigNodeopPorts> => ({
        http: await claim(base?.http ?? null, null, `${daemon}.http`),
        p2p: await claim(base?.p2p ?? null, null, `${daemon}.p2p`),
        // Per-node advertise address (multi-host mesh): a REMOTE address —
        // carried through verbatim, never probed. Conditional spread so the
        // single-host default persists with no key at all.
        ...(base?.advertiseAddress != null
          ? { advertiseAddress: base.advertiseAddress }
          : {})
      }),
      pairs = (
        bases: BindNodeopPortsOptions[] | null,
        count: number,
        daemon: string
      ): Promise<BindConfigNodeopPorts[]> =>
        Bluebird.mapSeries(range(count), i =>
          pair(bases?.[i] ?? null, `${daemon}[${i}]`)
        ),
      // agave binds the RPC's companion websocket at rpc+1 AUTOMATICALLY (no
      // flag assigns it) — claiming the RPC port claims BOTH, so no daemon in
      // this resolve and no other cluster via the registry is ever handed the
      // companion.
      claimSolanaHttp = async (): Promise<number> => {
        const callerPin = options.solana?.ports?.http ?? null,
          http = await pickSolanaRpc(
            callerPin,
            DefaultSolanaRpc,
            claimed,
            callerPin == null ? readAutomaticPortRangesOnce() : []
          )
        claimed.add(http)
        claimed.add(http + SolanaWsPortOffset)
        return http
      },
      // The window's ports are claimed individually so every later pick in
      // this resolve — and every other resolver via the registry — excludes
      // the whole window, not just its first port.
      claimSolanaDynamicRange = async (): Promise<BindConfigPortRange> => {
        const callerPin = options.solana?.ports?.dynamicRange ?? null,
          dynamicRange = await pickPortRange(
            callerPin,
            claimed,
            "solana.dynamicRange",
            callerPin == null ? readAutomaticPortRangesOnce() : null
          )
        range(dynamicRange.first, dynamicRange.last + 1).forEach(port =>
          claimed.add(port)
        )
        return dynamicRange
      }

    const nodeopPorts = options.nodeop?.ports,
      {
        producerCount = DefaultProducerCount,
        batchOperatorCount: batchCount = DefaultBatchCount,
        underwriterCount: uwCount = DefaultUnderwriterCount,
        apiCount = DefaultApiCount,
        adHocCount = DefaultAdHocCount
      } = topology

    const resolved: BindConfig = {
      kiod: {
        address: addr("kiod"),
        port: await claim(options.kiod?.port ?? null, DefaultKiod, "kiod")
      },
      nodeop: {
        address: addr("nodeop"),
        ports: {
          bios: {
            http: await claim(
              nodeopPorts?.bios?.http ?? null,
              DefaultBiosHttp,
              "nodeop.bios.http"
            ),
            p2p: await claim(
              nodeopPorts?.bios?.p2p ?? null,
              DefaultBiosP2p,
              "nodeop.bios.p2p"
            ),
            // Same verbatim carry-through as `pair` — see the note there.
            ...(nodeopPorts?.bios?.advertiseAddress != null
              ? { advertiseAddress: nodeopPorts.bios.advertiseAddress }
              : {})
          },
          producers: await pairs(
            nodeopPorts?.producers ?? null,
            producerCount,
            "producer"
          ),
          batch: await pairs(nodeopPorts?.batch ?? null, batchCount, "batch"),
          underwriters: await pairs(
            nodeopPorts?.underwriters ?? null,
            uwCount,
            "underwriter"
          ),
          api: await pairs(nodeopPorts?.api, apiCount, "api"),
          // Claimed with every planned node, under the one lock this resolve holds, so the pairs
          // land in the registration below rather than being picked when a flow spawns the node
          // — by which point a parallel resolver has already read the registry without them.
          adHoc: await pairs(nodeopPorts?.adHoc ?? null, adHocCount, "adHoc")
        }
      },
      anvil: {
        address: addr("anvil"),
        port: await claim(options.anvil?.port ?? null, DefaultAnvil, "anvil")
      },
      solana: {
        address: addr("solana"),
        ports: {
          http: await claimSolanaHttp(),
          faucet: await claim(
            options.solana?.ports?.faucet ?? null,
            DefaultSolanaFaucet,
            "solana.faucet"
          ),
          // agave 4.x binds the test validator's gossip socket at its FIXED
          // default (8000) instead of carving it from --dynamic-port-range,
          // so every parallel validator needs an explicit per-cluster
          // --gossip-port. Cross-cluster disjointness comes from the same
          // machinery as every other port: the file-locked registry feeds
          // `claim`'s exclusions, so no two clusters ever resolve the same
          // gossip port. Gossip is a UDP socket — the claim additionally
          // UDP-probes candidates, catching non-registry UDP holders that
          // get-port's TCP probe cannot see.
          gossip: await claim(
            options.solana?.ports?.gossip ?? null,
            DefaultSolanaGossip,
            "solana.gossip",
            BindConfigPortProtocol.udp
          ),
          dynamicRange: await claimSolanaDynamicRange()
        }
      },
      debuggingServer: {
        address: addr("debuggingServer"),
        port: await claim(
          options.debuggingServer?.port ?? null,
          DefaultDebuggingServer,
          "debuggingServer"
        )
      }
    }
    // Register BEFORE the lock releases: the next resolver (any process) must
    // see these ports as reserved even though no daemon has bound them yet.
    registerResolved(resolved)
    return resolved
  }

  /** One daemon's bind address and every port it binds there. */
  export interface AddressedPorts {
    /** The daemon's bind address (`BindConfig.<daemon>.address`). */
    address: string
    /** Every port the daemon binds at that address. */
    ports: number[]
  }

  /**
   * Every port of a resolved binding, grouped by the bind address of the
   * daemon that binds it — the ONE port walker over the `BindConfig` shape.
   *
   * @param config - The resolved binding.
   * @returns One group per daemon, in `kiod, nodeop, anvil, solana,
   *   debuggingServer` order.
   */
  export function addressedPorts(config: BindConfig): AddressedPorts[] {
    const np = config.nodeop.ports,
      flat = (xs: BindConfigNodeopPorts[]) => xs.flatMap(p => [p.http, p.p2p]),
      dynamicRange = config.solana.ports.dynamicRange
    return [
      { address: config.kiod.address, ports: [config.kiod.port] },
      {
        address: config.nodeop.address,
        ports: [
          np.bios.http,
          np.bios.p2p,
          ...flat(np.producers),
          ...flat(np.batch),
          ...flat(np.underwriters),
          ...flat(np.api),
          ...flat(np.adHoc)
        ]
      },
      { address: config.anvil.address, ports: [config.anvil.port] },
      {
        address: config.solana.address,
        ports: [
          config.solana.ports.http,
          // The RPC's companion websocket — agave binds rpc+1 automatically
          // (no flag assigns it); it rides along so the registry excludes it
          // for every other resolver.
          config.solana.ports.http + SolanaWsPortOffset,
          config.solana.ports.faucet,
          config.solana.ports.gossip,
          ...range(dynamicRange.first, dynamicRange.last + 1)
        ]
      },
      {
        address: config.debuggingServer.address,
        ports: [config.debuggingServer.port]
      }
    ]
  }

  /**
   * Flat list of every port of a resolved binding, for validation and registry
   * exclusion — {@link addressedPorts} without the addresses.
   *
   * @param config - The resolved binding.
   * @returns Every claimed port, including agave's implicit rpc+1 websocket.
   */
  export function allPorts(config: BindConfig): number[] {
    return addressedPorts(config).flatMap(({ ports }) => ports)
  }

  /**
   * The ports of a binding this host binds: those of every daemon whose bind
   * address is local ({@link isLocalAddress}). A complete external bind config
   * can point the outposts at another host's endpoints; those ports are never
   * bound here.
   *
   * @param config - The resolved binding.
   * @returns The locally bound ports, each once.
   */
  export function locallyBoundPorts(config: BindConfig): number[] {
    return uniq(
      addressedPorts(config)
        .filter(({ address }) => isLocalAddress(address))
        .flatMap(({ ports }) => ports)
    )
  }

  /**
   * Every claimed port QUALIFIED BY THE HOST that binds it, as `host:port`.
   *
   * Uniqueness is a per-HOST property, never a global one, and conflating the
   * two makes a valid multi-host deployment unrepresentable. On a local cluster
   * every daemon shares one machine, so {@link allPorts} being globally distinct
   * happens to be the same statement. On an EXTERNAL cluster it is not: each
   * nodeop runs on its own host and every one of them correctly binds the
   * standard `8888`/`9876`.
   *
   * A 43-identity external bind config (21 producers on `10.60.1.x`, 21 batch
   * operators on `10.60.2.x`, 1 underwriter on `10.60.3.x`) is exactly that
   * shape, and a global-uniqueness check rejects it — which is what failed
   * `create-external-config` on 2026-08-04 after the bootstrap itself passed.
   *
   * Per-node ports are scoped by the node's `advertiseAddress` (where it is
   * REACHED); the singleton daemons by their own bind address.
   *
   * @param config - The resolved binding.
   * @returns One `host:port` key per claimed port.
   */
  export function allPortBindings(config: BindConfig): string[] {
    const np = config.nodeop.ports,
      dynamicRange = config.solana.ports.dynamicRange,
      at = (host: string, port: number) => `${host}:${port}`,
      // A node's ports belong to the host it advertises; when a bind config
      // omits it (single-host local clusters), the shared nodeop bind address
      // is the honest answer and global uniqueness is restored for free.
      nodeAt = (node: BindConfigNodeopPorts) =>
        [node.http, node.p2p].map(port =>
          at(node.advertiseAddress ?? config.nodeop.address, port)
        ),
      flat = (nodes: BindConfigNodeopPorts[]) => nodes.flatMap(nodeAt)
    return [
      at(config.kiod.address, config.kiod.port),
      ...nodeAt(np.bios),
      ...flat(np.producers),
      ...flat(np.batch),
      ...flat(np.underwriters),
      ...flat(np.api),
      ...flat(np.adHoc),
      at(config.anvil.address, config.anvil.port),
      ...[
        config.solana.ports.http,
        config.solana.ports.http + SolanaWsPortOffset,
        config.solana.ports.faucet,
        config.solana.ports.gossip,
        ...range(dynamicRange.first, dynamicRange.last + 1)
      ].map(port => at(config.solana.address, port)),
      at(config.debuggingServer.address, config.debuggingServer.port)
    ]
  }

  // ── cross-process port registry ────────────────────────────────────────
  //
  // `get-port` + the file lock serialize port SELECTION, but a selected port
  // is not BOUND until its daemon spawns (possibly minutes later) — a second
  // process resolving in that window would re-pick it. Each resolving process
  // therefore registers the ports it resolved in a host-global registry file
  // BEFORE the lock releases; later resolvers (still under the lock) read every
  // LIVE registration into their exclusion set. Files are removed on process
  // exit; a SIGKILL'd process's file is reaped by the next reader (pid
  // liveness + the recorded-executable guard against recycled pids).
  //
  // The on-disk protocol is language-neutral and documented in
  // docs/bind-registry/README.md: non-Node clients (wire-sysio's Python test
  // lease) take the same lock and write the same `BindRegistration` shape.

  /** Env override for the registry dir — unit tests point it at a scratch dir. */
  export const RegistryPathEnvVar = "WIRE_BIND_REGISTRY_PATH"
  /** Name of the default registry dir inside the OS temp dir. */
  export const RegistryDirectoryName = "wire-platform-bind-config"
  /** Registry file suffix: `<pid>.bind-config.json`. */
  export const RegistryFileSuffix = ".bind-config.json"
  /**
   * Suffix of the temp file a registration is written to before it is renamed
   * into place. Readers never parse it (it does not end in
   * {@link RegistryFileSuffix}), so a reader never sees a half-written
   * registration; a dead writer's leftover temp file is deleted by the next
   * reader.
   */
  export const RegistryTemporaryFileSuffix = ".tmp"
  /**
   * Largest pid a registration file name may carry: `pid_t` is a signed 32-bit
   * integer on Linux and macOS. A name outside 1..MaximumPid (pid 0 signals the
   * reader's own process group, so `kill(0, 0)` always "succeeds") is deleted.
   */
  export const MaximumPid = 2_147_483_647
  /** A registration file name's stem: a positive decimal pid, no sign or leading zero. */
  const PidStemPattern = /^[1-9][0-9]*$/

  /**
   * The host-global registry dir: {@link RegistryPathEnvVar} when it is set and
   * not empty, else `<os.tmpdir()>/wire-platform-bind-config`.
   */
  export function registryPath(): string {
    const { [RegistryPathEnvVar]: override } = process.env
    return isEmpty(override)
      ? Path.join(Os.tmpdir(), RegistryDirectoryName)
      : override
  }

  /** THIS process's registry file. */
  export function registryFile(): string {
    return Path.join(registryPath(), `${process.pid}${RegistryFileSuffix}`)
  }

  /**
   * The owner pid a registry entry's file name carries — `<pid>` of
   * `<pid><suffix>` — or `null` when the stem is not a pid in 1..{@link MaximumPid}.
   *
   * @param fileName - The entry's file name.
   * @param suffix - The suffix that follows the pid.
   * @returns The pid, or `null`.
   */
  export function registrationPid(fileName: string, suffix: string): number {
    const stem = fileName.slice(0, -suffix.length),
      pid = Number(stem)
    return PidStemPattern.test(stem) && pid <= MaximumPid ? pid : null
  }

  /**
   * Every LIVE registration's ports, reaping stale files as they are found. A
   * registry file is DELETED only when its name is not a pid, its pid is gone,
   * or its pid now runs a non-empty executable other than the non-empty one
   * the file records (a recycled pid); so is a dead writer's leftover temp
   * file. When either executable is empty or unknown (a writer without
   * procfs, a zombie, another user's process) the comparison is skipped and
   * the file kept. Call only under the {@link BindConfigProvider.portLockPath}
   * lock — read/reap/resolve/write must be one critical section.
   *
   * A live pid's file is never deleted, even when it cannot be read or is not
   * a valid `BindRegistration`: its owner may still hold those ports.
   *
   * @throws NestedError naming the file and pid (the read or validation error
   *   as its cause) when a live pid's registration cannot be read or is invalid.
   *
   * THIS process's own registration is included once it has written one:
   * get-port's in-process locks expire, so a second resolve in the same process
   * relies on its own registration to keep the first resolve's ports out.
   * Before that first write, a file under this pid belongs to a dead process
   * that had the same pid; it is skipped (not deleted) and the write replaces it.
   *
   * The set is SEEDED with {@link ReservedAgavePortBand} — the band is a
   * standing registration on behalf of every validator's implicit binds, so
   * no picker downstream of this read can ever assign inside it.
   *
   * @returns The union of the reserved band and every live registration's ports.
   */
  export function readRegistryPortExclusions(): Set<number> {
    // Synchronous Darwin queries block the lock heartbeat. Bound the entire scan.
    const deadlineMs = performance.now() + ProcessQueryTimeoutMs,
      dir = registryPath()
    mkdirs(dir)
    const exclusions = new Set<number>(
        range(ReservedAgavePortBand.first, ReservedAgavePortBand.last + 1)
      ),
      fileNames = Fs.readdirSync(dir),
      temporarySuffix = `${RegistryFileSuffix}${RegistryTemporaryFileSuffix}`
    fileNames
      .filter(fileName => fileName.endsWith(temporarySuffix))
      .forEach(fileName => {
        const pid = registrationPid(fileName, temporarySuffix)
        if (pid === null || !isPidAlive(pid)) {
          reapRegistration(
            Path.join(dir, fileName),
            "temp file of a dead writer"
          )
        }
      })
    fileNames
      .filter(fileName => fileName.endsWith(RegistryFileSuffix))
      .forEach(fileName => {
        const filePath = Path.join(dir, fileName),
          pid = registrationPid(fileName, RegistryFileSuffix)
        if (pid === null) {
          reapRegistration(filePath, "not a pid")
          return
        }
        if (!isPidAlive(pid)) {
          reapRegistration(filePath, "pid gone")
          return
        }
        // Before this process's first write, a file under its pid belongs to a
        // dead process that had the same pid; the first write replaces it.
        if (pid === process.pid && !ownRegistrationWritten) return
        Either.try(() =>
          BindRegistrationSchemaCodec.deserialize(Fs.readFileSync(filePath))
        ).match({
          Left: error => {
            // Its owner's exit hook deleted it after the readdir: already gone.
            if (
              (error as NodeJS.ErrnoException).code === FileNotFoundErrorCode
            ) {
              return
            }
            // A LIVE owner's file is never deleted: handing out its ports could
            // collide with a process that still holds them. Fail the read.
            throw new NestedError(
              "bind registry: the registration of a live process cannot be read or is not valid",
              { cause: error, context: { file: filePath, pid } }
            )
          },
          Right: registration => {
            // Compare only when both sides are known: an empty recorded value
            // (a writer without procfs) or an empty observed one (a zombie,
            // another user's process) keeps the file on liveness alone.
            // A reader never reaps its own registration: its pid cannot have
            // been recycled while it runs.
            const observed =
              pid === process.pid || !registration.executable
                ? ""
                : processCommandBasename(pid, deadlineMs)
            if (observed && observed !== registration.executable) {
              reapRegistration(
                filePath,
                `pid recycled to ${observed}, registered by ${registration.executable}`
              )
              return
            }
            registration.ports.forEach(port => exclusions.add(port))
          }
        })
      })
    return exclusions
  }

  /** `code` of the error a read of a file that no longer exists fails with. */
  const FileNotFoundErrorCode = "ENOENT"

  /**
   * Delete a stale registry entry found by {@link readRegistryPortExclusions},
   * with one warn line per reap: each one means a process died without
   * cleaning up, a pid was recycled, or a name was not a pid.
   *
   * @param filePath - The registration (or leftover temp) file.
   * @param reason - Why it is stale, for the log line.
   */
  function reapRegistration(filePath: string, reason: string): void {
    log.warn(`bind registry: reaping ${Path.basename(filePath)} (${reason})`)
    guard(() => Fs.rmSync(filePath, { force: true }))
  }

  /**
   * Write `registration` as THIS process's registry file: to a temp file first,
   * then renamed over {@link registryFile}, so a concurrent reader sees either
   * the previous registration or this one, never a partial file.
   *
   * @param registration - The full registration to publish.
   */
  function writeRegistration(registration: BindRegistration): void {
    const file = registryFile(),
      temporaryFile = `${file}${RegistryTemporaryFileSuffix}`
    Fs.writeFileSync(
      temporaryFile,
      BindRegistrationSchemaCodec.serialize(registration)
    )
    Fs.renameSync(temporaryFile, file)
  }

  /**
   * Whether this process has written its registration. Until it has, a file at
   * {@link registryFile} belongs to a dead process that had the same pid, so
   * the first write replaces it instead of merging with it.
   */
  let ownRegistrationWritten = false

  /**
   * The ports THIS process has registered — none until its first write, since a
   * file under its pid before then belongs to a dead predecessor.
   *
   * @returns The ports in this process's registration file.
   */
  function readOwnRegisteredPorts(): number[] {
    return ownRegistrationWritten
      ? getValue(
          () =>
            BindRegistrationSchemaCodec.deserialize(
              Fs.readFileSync(registryFile())
            ).ports,
          []
        )
      : []
  }

  /**
   * Add `config`'s locally bound ports ({@link locallyBoundPorts}) to THIS
   * process's registration and arm the exit
   * cleanup (once). One file per pid: a process that resolves several clusters
   * (the harness's jest suite) accumulates its reservations, and they all
   * release together when the process exits. SIGINT/SIGTERM funnel through
   * `process.exit` (the ProcessManager signal handlers), which fires the `exit`
   * hook; a SIGKILL leaves the file for the next reader's reaper.
   *
   * The process's FIRST registration replaces any file already at
   * {@link registryFile}: that file cannot be this process's, so merging it
   * would adopt a dead same-pid process's ports. Later registrations merge.
   *
   * The registration records this process's executable exactly as a reader
   * observes it ({@link processCommandBasename}), so liveness checks compare
   * like with like. Call only under the {@link BindConfigProvider.portLockPath}
   * lock ({@link resolve} and {@link claimResolved} do).
   *
   * @param config - The just-resolved binding to register.
   */
  export function registerResolved(config: BindConfig): void {
    mkdirs(registryPath())
    // Only ports this host binds: another host's port (a remote outpost
    // endpoint) must never land in this host's exclusion set.
    const ports = uniq([
      ...readOwnRegisteredPorts(),
      ...locallyBoundPorts(config)
    ])
    writeRegistration({
      executable: processCommandBasename(process.pid),
      ports
    })
    if (!ownRegistrationWritten) {
      ownRegistrationWritten = true
      process.on("exit", () =>
        guard(() => Fs.rmSync(registryFile(), { force: true }))
      )
    }
  }

  /**
   * Re-claim an already-resolved binding for a relaunch (`wire-cluster-tool
   * run`): under the {@link BindConfigProvider.portLockPath} lock, check that
   * none of its locally bound ports ({@link locallyBoundPorts}) is reserved,
   * blocked by Node Fetch, registered by another live process or no longer
   * bindable, then register it for this process. Ports on another host (a
   * complete external bind config's remote outposts) are not checked. The check and the
   * registration form one critical section, so no other resolver can take a
   * port in between. A refusal logs a `bind registry:` warn naming the ports
   * that sit inside {@link ReservedAgavePortBand}, are blocked by Node Fetch,
   * are held elsewhere, or no longer bind.
   *
   * @param config - The persisted, already-resolved binding.
   * @returns Whether every port was free and is now registered to this process.
   */
  export async function claimResolved(config: BindConfig): Promise<boolean> {
    return withPortLock(async () => {
      // Resolve-time in-process locks would make this process's own ports
      // read as taken; clear them so the probes see true OS bindability.
      await clearPortLocks()
      const ownPorts = new Set(readOwnRegisteredPorts()),
        exclusions = readRegistryPortExclusions(),
        // Only locally bound ports are checked: a remote outpost endpoint is
        // another host's port. Each is listed once, since a second probe would
        // fail on get-port's in-process lock from the first.
        ports = locallyBoundPorts(config),
        reserved = ports.filter(isReservedPort),
        fetchBlocked = ports.filter(port => FetchBlockedPorts.has(port)),
        heldElsewhere = ports.filter(
          port =>
            !isReservedPort(port) && exclusions.has(port) && !ownPorts.has(port)
        )
      if (reserved.length > 0) {
        log.warn(
          `bind registry: ports inside the reserved agave band ${ReservedAgavePortBand.first}-${ReservedAgavePortBand.last}: ${reserved.join(", ")}`
        )
        return false
      }
      if (fetchBlocked.length > 0) {
        log.warn(
          `bind registry: ports blocked by Node Fetch: ${fetchBlocked.join(", ")}`
        )
        return false
      }
      if (heldElsewhere.length > 0) {
        log.warn(
          `bind registry: ports held by another live registration: ${heldElsewhere.join(", ")}`
        )
        return false
      }
      const unbindable = await Bluebird.filter(
        ports,
        async port => !(await isPortBindable(port)),
        { concurrency: 1 }
      )
      if (unbindable.length > 0) {
        log.warn(
          `bind registry: ports no longer bind: ${unbindable.join(", ")}`
        )
        return false
      }
      registerResolved(config)
      return true
    })
  }

  /**
   * Drop `get-port`'s in-process port locks so a subsequent check re-probes
   * true OS bindability.
   *
   * Every picker here — {@link findAvailable}, {@link isPortAvailable},
   * {@link resolve} — LOCKS whatever port it hands back, as get-port's
   * collision avoidance. That lock is per-process and invisible to the OS, so
   * a port this process legitimately reserved reads as "taken" to its own
   * later probes. Callers that must RE-acquire a port they already resolved
   * — {@link claimResolved} re-claiming a persisted binding, or a caller feeding a
   * registry-vetted port back in as a PIN — clear the locks first.
   *
   * Cross-process safety is unaffected: the file registry
   * ({@link readRegistryPortExclusions}) is the cross-process guard, and it is
   * untouched by this call.
   */
  export async function clearPortLocks(): Promise<void> {
    const mod = await importGetPortModule()
    mod.clearLockedPorts()
  }

  /**
   * True if `port` is compatible with Node Fetch and currently bindable.
   * The `get-port` probe requests exactly `port`. A differing result means it
   * is taken or already locked in get-port's cache. A successful probe also
   * locks `port` in that cache. To re-check an already-resolved port, call
   * {@link clearPortLocks} first (see {@link BindConfigProvider.claimResolved}).
   *
   * @param port - Port to probe.
   * @returns Whether the port is free and compatible with Node Fetch.
   */
  export async function isPortAvailable(port: number): Promise<boolean> {
    return withPortLock(() => isPortBindable(port))
  }

  /** {@link isPortAvailable}'s probe, for callers already holding the port lock. */
  async function isPortBindable(port: number): Promise<boolean> {
    return (
      !FetchBlockedPorts.has(port) &&
      (await getPort({ port })) === port &&
      (await isIpv6PortFree(port))
    )
  }

  /**
   * Resolve an AVAILABLE port via `get-port`, preferring `preferred`. Returns
   * `preferred` when it is free and outside automatic client-port ranges,
   * otherwise a free port from the safe service pool. Use this ANYWHERE a bind port / URL is produced — harness code AND
   * tests. The default port is only a PREFERENCE; never commit to a fixed port,
   * which collides across concurrent processes / test runs. READS the
   * cross-process registry (another process's resolved-but-not-yet-bound ports
   * count as taken) but never writes it — only {@link BindConfigProvider.resolve}
   * registers.
   *
   * @param preferred - The preferred port (e.g. `BindConfigProvider.DefaultAnvil`).
   * @param protocol - Transport the port will be bound with; UDP-role ports
   *   (validator gossip) are additionally UDP-probed.
   * @returns A currently-free port (the preferred one when possible).
   */
  export async function findAvailable(
    preferred: number,
    protocol: BindConfigPortProtocol = BindConfigPortProtocol.tcp
  ): Promise<number> {
    return withPortLock(() =>
      pickPort(
        null,
        preferred,
        readRegistryPortExclusions(),
        "findAvailable",
        protocol
      )
    )
  }

  /**
   * Find a free Solana RPC port whose derived WebSocket companion is also
   * free. Like {@link findAvailable}, this reads the registry under its lock;
   * planned clusters use {@link resolve} to persist both reservations.
   *
   * @param preferred - Preferred RPC port; redraw when either port is unavailable.
   * @returns The RPC port of a currently free RPC/WebSocket pair.
   */
  export function findAvailableSolanaRpc(
    preferred = DefaultSolanaRpc
  ): Promise<number> {
    return withPortLock(() =>
      pickSolanaRpc(null, preferred, readRegistryPortExclusions())
    )
  }

  const SolanaRpcPickAttempts = 16

  /** Select BOTH implicit RPC ports while the caller holds the registry lock. */
  async function pickSolanaRpc(
    callerPin: number,
    fallbackDefault: number,
    claimed: Set<number>,
    automaticPortRanges = readAutomaticPortRanges()
  ): Promise<number> {
    if (callerPin != null) {
      Assert.ok(
        Number.isInteger(callerPin) &&
          callerPin >= MinimumPort &&
          callerPin + SolanaWsPortOffset <= MaximumPort,
        `invalid Solana RPC port ${callerPin}: RPC and WebSocket ports must fit in ${MinimumPort}-${MaximumPort}`
      )
    }
    const picked = await Bluebird.reduce(
      range(callerPin != null ? 1 : SolanaRpcPickAttempts),
      async (found: number, attempt: number) => {
        if (found != null) return found
        const http = await pickPort(
            callerPin,
            attempt === 0 ? fallbackDefault : null,
            claimed,
            "solana.http",
            BindConfigPortProtocol.tcp,
            automaticPortRanges
          ),
          websocket = http + SolanaWsPortOffset,
          fetchBlocked = FetchBlockedPorts.has(websocket),
          available =
            websocket <= MaximumPort &&
            (callerPin != null ||
              !isAutomaticPort(websocket, automaticPortRanges)) &&
            !isReservedPort(websocket) &&
            !fetchBlocked &&
            !claimed.has(websocket) &&
            (await getPort({ port: websocket, exclude: claimed })) ===
              websocket &&
            (await isIpv6PortFree(websocket))
        Assert.ok(
          callerPin == null || available,
          fetchBlocked
            ? `Solana RPC port ${http} is pinned but its WebSocket companion ${websocket} is blocked by Node Fetch — pin a compatible port pair`
            : `Solana RPC port ${http} is pinned but its WebSocket companion ${websocket} is unavailable or reserved`
        )
        return available ? http : null
      },
      null as number
    )
    Assert.ok(
      picked != null,
      `no free Solana RPC/WebSocket port pair found within ${SolanaRpcPickAttempts} attempts`
    )
    return picked
  }

  /**
   * The registry-issued `http` + `p2p` pair an AD-HOC node binds — each port
   * resolved through {@link findAvailable} from the ad-hoc preferences
   * ({@link DefaultAdHocHttp} / {@link DefaultAdHocP2p}), so the pair is claimed
   * under the same host-global lock as every planned node's.
   *
   * @returns The node's binding.
   */

  /**
   * Per-binding `label` -> ad-hoc slot. A label that asks twice gets the SAME pair, so a flow that
   * stops and restarts a node rebinds where it was rather than consuming a second reservation.
   */
  const adHocClaims = new WeakMap<BindConfig, Map<string, number>>()

  /**
   * Take this label's pair from the ad-hoc reservations {@link resolve} already claimed.
   *
   * Ad-hoc nodes are started by a FLOW, after `NodeConfig.plan`, but their ports are not picked
   * then: a pair picked at spawn time is claimed under the host-global lock yet never reaches the
   * port registry, so a parallel resolver reading the registry cannot see it and can hand the same
   * port to a planned daemon during the window before this one binds. The pairs are therefore
   * reserved up front with every other node and handed out here.
   *
   * @param bind - The resolved cluster binding holding the reservations.
   * @param label - The operator label the node is started for.
   * @returns The pair reserved for `label`.
   */
  export function claimAdHocPorts(
    bind: BindConfig,
    label: string
  ): BindConfigNodeopPorts {
    const pool = bind.nodeop.ports.adHoc
    let claims = adHocClaims.get(bind)
    if (claims == null) {
      claims = new Map<string, number>()
      adHocClaims.set(bind, claims)
    }
    const existing = claims.get(label)
    if (existing != null) return pool[existing]
    Assert.ok(
      claims.size < pool.length,
      `ad-hoc port pool exhausted: ${pool.length} pair(s) reserved but "${label}" is the ` +
        `${claims.size + 1}${claims.size === 0 ? "st" : "th"} node to ask — raise adHocCount ` +
        `for this cluster so the pairs are claimed and registered with every planned node`
    )
    const index = claims.size
    claims.set(label, index)
    return pool[index]
  }

  /**
   * Resolve one port via `get-port`: a caller-pinned port must be free +
   * unclaimed (else THROW); otherwise `fallbackDefault` is preferred when free
   * and outside host automatic ranges, falling back within the safe service
   * pool. `claimed` is passed to get-port as `exclude`
   * so no two daemons in one resolve share a port (get-port also locks each
   * returned port in-process as a second guard).
   *
   * @param callerPin - The caller's pinned port, or null.
   * @param fallbackDefault - The preferred default port, or null.
   * @param claimed - Ports already claimed within this resolve (`exclude` set).
   * @param daemon - Label for the error message.
   * @param protocol - Transport-specific availability check.
   * @param automaticPortRanges - Host observation shared by one allocation transaction.
   * @returns The resolved port.
   * @throws If `callerPin` is pinned but unavailable.
   */
  export async function pickPort(
    callerPin: number | null,
    fallbackDefault: number | null,
    claimed: Set<number>,
    daemon: string,
    protocol: BindConfigPortProtocol = BindConfigPortProtocol.tcp,
    automaticPortRanges?: readonly BindConfigPortRange[]
  ): Promise<number> {
    if (callerPin !== null) {
      Assert.ok(
        !FetchBlockedPorts.has(callerPin),
        `port ${callerPin} for ${daemon} is blocked by Node Fetch — pin a compatible port`
      )
      Assert.ok(
        !isReservedPort(callerPin),
        `port ${callerPin} for ${daemon} is inside the reserved agave validator band ` +
          `${ReservedAgavePortBand.first}-${ReservedAgavePortBand.last} ` +
          `(agave binds implicit sockets there regardless of flags) — pin a port outside it`
      )
      const resolved = await getPort({ port: callerPin, exclude: claimed })
      Assert.ok(
        resolved === callerPin &&
          (await isIpv6PortFree(callerPin)) &&
          (protocol === BindConfigPortProtocol.tcp ||
            (await isUdpPortFree(callerPin))),
        `port ${callerPin} for ${daemon} is pinned but unavailable`
      )
      return callerPin
    }
    const automaticRanges = automaticPortRanges ?? readAutomaticPortRanges()
    // Probe explicit service candidates outside the kernel's automatic client
    // ranges. get-port closes each probe immediately: its locks and our registry
    // cannot prevent connect() from taking an ephemeral source port afterward.
    const picked = await Bluebird.reduce(
      range(0, UdpPickAttempts),
      async (found: number | null, attempt: number) => {
        if (found !== null) return found
        const candidate = await getPort({
          port: servicePortCandidates(
            attempt === 0 ? fallbackDefault : null,
            claimed,
            automaticRanges
          ),
          exclude: claimed
        })
        // get-port appends an implicit port-0 fallback even to an exhausted
        // iterable. Fail closed instead of accepting that unsafe kernel draw.
        Assert.ok(
          !isAutomaticPort(candidate, automaticRanges),
          `no free service port outside host automatic client-port ranges for ${daemon}`
        )
        return !claimed.has(candidate) &&
          !isReservedPort(candidate) &&
          (await isIpv6PortFree(candidate)) &&
          (protocol === BindConfigPortProtocol.tcp ||
            (await isUdpPortFree(candidate)))
          ? candidate
          : null
      },
      null as number | null
    )
    Assert.ok(
      picked !== null,
      `no free unclaimed port found for ${daemon} within ${UdpPickAttempts} attempts`
    )
    return picked
  }

  /** Whether a port can be automatically assigned to an unrelated client. */
  function isAutomaticPort(
    port: number,
    automaticPortRanges: readonly BindConfigPortRange[]
  ): boolean {
    return automaticPortRanges.some(
      ({ first, last }) => port >= first && port <= last
    )
  }

  /** Explicit candidates only; never ask the kernel to choose a service port. */
  function* servicePortCandidates(
    preferred: number,
    claimed: Set<number>,
    automaticPortRanges: readonly BindConfigPortRange[]
  ): Generator<number> {
    const available = (port: number) =>
      !claimed.has(port) &&
      !isReservedPort(port) &&
      !FetchBlockedPorts.has(port) &&
      !isAutomaticPort(port, automaticPortRanges)
    if (preferred != null && available(preferred)) yield preferred
    const candidates = range(ServicePortFirst, MaximumPort + 1).filter(
        port => port !== preferred && available(port)
      ),
      // Standalone findAvailable callers do not persist registry claims.
      // Spread their fallbacks instead of making independent processes converge
      // on the first pool entry during the interval before their callers bind.
      offset = candidates.length > 0 ? Crypto.randomInt(candidates.length) : 0
    yield* candidates.slice(offset)
    yield* candidates.slice(0, offset)
  }

  /** Whether `port` sits inside {@link ReservedAgavePortBand}. */
  function isReservedPort(port: number): boolean {
    return (
      port >= ReservedAgavePortBand.first && port <= ReservedAgavePortBand.last
    )
  }

  /**
   * Whether EVERY port of the inclusive window is free: not in
   * `exclusions` (the file-locked registry + this resolve's claims — the
   * cross-process coordination surface), available per `get-port` (TCP), AND
   * UDP-bindable. The window is consumed by the validator's dynamic sockets,
   * which are predominantly UDP — a UDP-only squatter inside a candidate
   * window is invisible to the TCP probe and panics agave at first bind.
   *
   * @param first - First port of the candidate window.
   * @param last - Last port of the candidate window, including arbitrary caller pins.
   * @param exclusions - Ports already claimed/registered.
   * @returns Whether the whole window is free.
   */
  async function isRangeFree(
    first: number,
    last: number,
    exclusions: Set<number>
  ): Promise<boolean> {
    const ports = range(first, last + 1)
    if (ports.some(port => exclusions.has(port) || FetchBlockedPorts.has(port)))
      return false
    // One occupied port rejects the window. Probing the remaining ports wastes
    // syscalls AND locks otherwise-free candidates in get-port's cache.
    return Bluebird.reduce(
      ports,
      async (free, port) =>
        free &&
        (await getPort({ port })) === port &&
        (await isIpv6PortFree(port)) &&
        (await isUdpPortFree(port)),
      true
    )
  }

  /**
   * Validate a port window before probing or expanding it.
   *
   * @param range - The inclusive port window.
   * @param daemon - Label for the error message.
   * @throws If the endpoints are outside the port bounds, non-integers or reversed.
   */
  export function assertValidPortRange(
    { first, last }: BindConfigPortRange,
    daemon: string
  ): void {
    Assert.ok(
      Number.isInteger(first) &&
        Number.isInteger(last) &&
        first >= MinimumPort &&
        last <= MaximumPort &&
        first <= last,
      `invalid port range ${first}-${last} for ${daemon}`
    )
  }

  /**
   * Resolve a free contiguous {@link SolanaDynamicPortRangeSize}-port window: a
   * caller-pinned range must be entirely free (else THROW, mirroring
   * {@link pickPort}); otherwise candidate windows are scanned from
   * {@link DefaultSolanaDynamicPortFirst}. Call only under the
   * {@link BindConfigProvider.portLockPath} lock (resolve does).
   *
   * @param callerPin - The caller's pinned window, or null.
   * @param exclusions - Ports already claimed/registered.
   * @param daemon - Label for the error message.
   * @param automaticPortRanges - Host observation shared by one allocation transaction.
   * @returns The resolved window.
   * @throws If pinned-but-unavailable, or no free window within the search limit.
   */
  export async function pickPortRange(
    callerPin: BindConfigPortRange | null,
    exclusions: Set<number>,
    daemon: string,
    automaticPortRanges?: readonly BindConfigPortRange[]
  ): Promise<BindConfigPortRange> {
    if (callerPin !== null) {
      assertValidPortRange(callerPin, daemon)
      Assert.ok(
        callerPin.first > ReservedAgavePortBand.last ||
          callerPin.last < ReservedAgavePortBand.first,
        `port range ${callerPin.first}-${callerPin.last} for ${daemon} overlaps the reserved agave validator band ` +
          `${ReservedAgavePortBand.first}-${ReservedAgavePortBand.last} ` +
          `(agave binds implicit sockets there regardless of flags) — pin a window outside it`
      )
      const fetchBlocked = [...FetchBlockedPorts].filter(
        port => port >= callerPin.first && port <= callerPin.last
      )
      Assert.ok(
        fetchBlocked.length === 0,
        `port range ${callerPin.first}-${callerPin.last} for ${daemon} includes ports blocked by Node Fetch: ${fetchBlocked.join(", ")} — pin a compatible window`
      )
      Assert.ok(
        await isRangeFree(callerPin.first, callerPin.last, exclusions),
        `port range ${callerPin.first}-${callerPin.last} for ${daemon} is pinned but unavailable`
      )
      return callerPin
    }
    const automaticRanges = automaticPortRanges ?? readAutomaticPortRanges(),
      lastStart = MaximumPort - SolanaDynamicPortRangeSize + 1,
      starts = range(
        DefaultSolanaDynamicPortFirst,
        lastStart + 1,
        SolanaDynamicPortRangeSize
      )
        .filter(
          start =>
            !automaticRanges.some(
              ({ first, last }) =>
                start <= last && first < start + SolanaDynamicPortRangeSize
            )
        )
        .slice(0, SolanaDynamicPortRangeSearchLimit)
    const first = await Bluebird.reduce(
      starts,
      async (found: number | null, start) =>
        found ??
        ((await isRangeFree(
          start,
          start + SolanaDynamicPortRangeSize - 1,
          exclusions
        ))
          ? start
          : null),
      null as number | null
    )
    Assert.ok(
      first !== null,
      `no free ${SolanaDynamicPortRangeSize}-port window for ${daemon} within ` +
        `${SolanaDynamicPortRangeSearchLimit} windows from ${DefaultSolanaDynamicPortFirst}`
    )
    return { first, last: first + SolanaDynamicPortRangeSize - 1 }
  }

  /**
   * Resolve an available validator dynamic-port window OUTSIDE a full
   * `resolve` — the standalone counterpart of {@link findAvailable} (e.g.
   * `SolanaValidatorProcess.create` without a cluster BindConfig). Reads the
   * cross-process registry for exclusions under the host-global port lock.
   *
   * @returns A currently-free window.
   */
  export async function findAvailableRange(): Promise<BindConfigPortRange> {
    return withPortLock(() =>
      pickPortRange(null, readRegistryPortExclusions(), "solana.dynamicRange")
    )
  }
}
