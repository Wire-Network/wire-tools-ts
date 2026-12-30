import { jest } from "@jest/globals"
import ChildProcess, { spawn, spawnSync } from "node:child_process"
import Crypto from "node:crypto"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { uniq } from "lodash"
import {
  BindConfigPortProtocol,
  BindRegistrationSchemaCodec,
  MaximumPort,
  ProcessSignalName,
  type BindConfig,
  type BindConfigPortRange
} from "@wireio/cluster-tool-shared"
import { Deferred, guard, Logger } from "@wireio/shared"
import {
  eachSeries,
  ListenAllAddress,
  Localhost,
  processCommandBasename,
  sleep,
  toURL
} from "@wireio/cluster-tool/utils"
import { NetworkInterfaceFixture } from "../fixtures/NetworkInterfaceFixture.js"
import { ExecutableFixture } from "../fixtures/ExecutableFixture.js"

/**
 * Options the fake `get-port` honors — the subset {@link BindConfigProvider}
 * passes (`port` preference + `exclude` set). Named (not inline) per repo style.
 */
interface FakeGetPortOptions {
  port?: number | Iterable<number>
  host?: string
  exclude?: Iterable<number>
}

/** Node wraps both dispatch and bad-port failures as the cause of a Fetch error. */
interface FetchProbeError extends Error {
  cause?: Error
}

/** Node's rejection before dispatch for a Fetch-blocked port. */
const FetchBadPortMessage = "bad port"

/** Effective user id of root, which reads any file whatever its mode. */
const RootUserId = 0
/** Mode that denies this process read access to a registration file. */
const UnreadableFileMode = 0o000
/** Mode that restores read access (so the suite can clean up). */
const ReadableFileMode = 0o644
/** A remote Ethereum outpost endpoint in a complete external bind config. */
const RemoteAnvilAddress = NetworkInterfaceFixture.RemoteAddressV4
/** Its port — another host's, inside the local agave band on purpose. */
const RemoteAnvilPort = 8545
/** A remote Solana outpost endpoint in a complete external bind config. */
const RemoteSolanaAddress = NetworkInterfaceFixture.OtherRemoteAddressV4
/** Its RPC port — another host's, inside the local agave band on purpose. */
const RemoteSolanaRpcPort = 8899

/** Ephemeral ports the fake hands out start here — well clear of every default. */
const FakeEphemeralBase = 50000

/**
 * Deterministic in-memory model of `get-port`, so port outcomes are driven by
 * the test rather than whatever real host ports happen to be free while other
 * suites run in parallel (the whole point — see the bind-available-ports rule).
 *
 * Faithful to the three behaviors {@link BindConfigProvider} relies on:
 * - the first free explicit candidate is returned (not taken, locked or
 *   excluded), accepting both a single preference and an iterable service pool;
 *   only exhausting those candidates falls back to a kernel-assigned ephemeral,
 * - `exclude` gates ONLY the explicit preferred candidate — real `get-port`
 *   never consults it on the port-0 (OS-assigned) fallback, so an ephemeral
 *   can land inside the caller's exclusion set; `pickPort` rejects the unsafe
 *   fallback, and the fake mirrors the asymmetry to exercise exhaustion,
 * - every returned port is LOCKED in-process, so consecutive calls never repeat
 *   — the same collision-avoidance real `get-port` provides. {@link clearLocks}
 *   drops those locks (what {@link BindConfigProvider.claimResolved} does before re-probing).
 *
 * `taken` is the test-controlled "occupied by the OS / another process" set:
 * marking a port taken makes it un-bindable exactly as a live listener would.
 */
class FakePortAllocator {
  /** Simulated OS-occupied ports — test-controlled via {@link markTaken}. */
  readonly taken = new Set<number>()
  /** get-port's in-process locks on already-handed-out ports. */
  readonly locked = new Set<number>()
  private cursor = FakeEphemeralBase

  /** Reset all state between tests (fresh taken/locked sets, ephemeral cursor). */
  reset(): void {
    this.taken.clear()
    this.locked.clear()
    this.cursor = FakeEphemeralBase
  }

  /**
   * Mark ports as occupied so allocation skips them in the service candidates.
   *
   * @param ports - Ports to treat as un-bindable.
   */
  markTaken(...ports: number[]): void {
    ports.forEach(port => this.taken.add(port))
  }

  /** Drop the in-process locks (models `get-port`'s `clearLockedPorts`). */
  clearLocks(): void {
    this.locked.clear()
  }

  /**
   * Resolve a port the way `get-port` would: the first free explicit candidate,
   * else a free ephemeral. The chosen port is locked before returning.
   *
   * @param options - Preferred `port` and/or an `exclude` set.
   * @returns The resolved (and now-locked) port.
   */
  allocate(options?: FakeGetPortOptions): number {
    // `exclude` gates only the explicit preferred candidate — real get-port
    // never consults it on the port-0 (OS-assigned) fallback, where only
    // actually-bound ports and its own in-process locks apply.
    const preferredBlocked = new Set<number>([
        ...this.taken,
        ...this.locked,
        ...(options?.exclude ?? [])
      ]),
      ephemeralBlocked = new Set<number>([...this.taken, ...this.locked]),
      preferences = options?.port,
      preferred =
        typeof preferences === "number"
          ? preferences
          : Array.from(preferences ?? []).find(
              port => !preferredBlocked.has(port)
            )
    const chosen =
      !preferred || preferredBlocked.has(preferred)
        ? this.nextEphemeral(ephemeralBlocked)
        : preferred
    this.locked.add(chosen)
    return chosen
  }

  /** Next ephemeral above the cursor that is not currently blocked. */
  private nextEphemeral(blocked: Set<number>): number {
    this.cursor += 1
    return blocked.has(this.cursor) ? this.nextEphemeral(blocked) : this.cursor
  }
}

const allocator = new FakePortAllocator()

jest.mock("node:crypto", () => ({
  ...jest.requireActual<typeof import("node:crypto")>("node:crypto"),
  randomInt: jest.fn(() => 0)
}))

// Intercept the ESM-only `get-port` that BindConfigProvider dynamically imports. Plain
// `jest.mock` does NOT intercept the preserved native `import()` (verified); the
// unstable ESM-module mock does. Every port-finding path (findAvailable /
// pickPort / isPortAvailable) routes through this one fake, so the fake's state
// deterministically decides every outcome.
jest.unstable_mockModule("get-port", () => ({
  __esModule: true,
  default: jest.fn(async (options?: FakeGetPortOptions) =>
    allocator.allocate(options)
  ),
  clearLockedPorts: jest.fn(() => allocator.clearLocks())
}))

/**
 * Test-controlled "UDP-held by a non-registry process" set. The real
 * `isUdpPortFree` binds actual OS sockets — deterministic outcomes here
 * require faking it exactly like `get-port` above (otherwise a live validator
 * on the host would steer which dynamic-range window these tests resolve).
 */
const mockUdpTakenPorts = new Set<number>()
const mockIpv6TakenPorts = new Set<number>()
const mockAutomaticPortRanges: BindConfigPortRange[] = []
jest.mock("@wireio/cluster-tool/utils/portRangeUtils", () => ({
  readAutomaticPortRanges: jest.fn(() => mockAutomaticPortRanges)
}))
jest.mock("@wireio/cluster-tool/utils/netUtils", () => ({
  ...(jest.requireActual(
    "@wireio/cluster-tool/utils/netUtils"
  ) as typeof import("@wireio/cluster-tool/utils/netUtils")),
  isUdpPortFree: jest.fn(async (port: number) => !mockUdpTakenPorts.has(port)),
  isIpv6PortFree: jest.fn(async (port: number) => !mockIpv6TakenPorts.has(port))
}))

describe("BindConfigProvider", () => {
  // Import AFTER the mock is registered so BindConfigProvider's cached get-port
  // is the fake. A static top-level import would load the real module first.
  let BindConfigProvider: typeof import("@wireio/cluster-tool/config").BindConfigProvider

  beforeAll(async () => {
    // This suite mocks allocation and network probes; its synthetic claims must
    // never enter the host registry used by real socket fixtures and clusters.
    process.env.WIRE_BIND_REGISTRY_PATH = Fs.mkdtempSync(
      Path.join(Os.tmpdir(), "wire-bind-registry-test-")
    )
    ;({ BindConfigProvider } = await import("@wireio/cluster-tool/config"))
  })

  afterAll(() => {
    Fs.rmSync(BindConfigProvider.registryPath(), { recursive: true, force: true })
  })

  beforeEach(() => {
    // Keep the real local-address classifier, but give it a controlled host.
    jest
      .spyOn(Os, "networkInterfaces")
      .mockReturnValue(NetworkInterfaceFixture.Interfaces)
    allocator.reset()
    mockUdpTakenPorts.clear()
    mockIpv6TakenPorts.clear()
    mockAutomaticPortRanges.splice(0, mockAutomaticPortRanges.length, {
      first: 32_768,
      last: 60_999
    })
    // Fresh registry per test — resolve() registers its ports, and a leftover
    // registration would leak exclusions into the next test's outcome. The
    // scratch dir itself is installed by this suite's beforeAll.
    Fs.rmSync(BindConfigProvider.registryPath(), {
      recursive: true,
      force: true
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe("Node Fetch port compatibility", () => {
    /**
     * Replay a port issued before the Fetch policy existed. Obtain it through
     * the provider while disabling only that policy, then restore the policy
     * and release in-process locks before testing reuse of the issued port.
     */
    async function legacyFetchBlockedPort(
      preferred = Math.max(...BindConfigProvider.FetchBlockedPorts)
    ): Promise<number> {
      const policy = jest
        .spyOn(BindConfigProvider.FetchBlockedPorts, "has")
        .mockReturnValue(false)
      try {
        return await BindConfigProvider.findAvailable(preferred)
      } finally {
        policy.mockRestore()
        await BindConfigProvider.clearPortLocks()
      }
    }

    it("reproduces Fetch refusing a formerly issued port before connecting", async () => {
      const port = await legacyFetchBlockedPort()
      await expect(fetch(toURL(port))).rejects.toMatchObject({
        cause: { message: FetchBadPortMessage }
      })
    })

    it("matches Node Fetch across the service port pool without connecting", async () => {
      const { FetchBlockedPorts, ServicePortFirst } = BindConfigProvider,
        allocate = allocator.allocate.bind(allocator),
        policy = jest.spyOn(FetchBlockedPorts, "has").mockReturnValue(false)
      let candidates: number[] = []
      // Capture the provider's whole pool before applying either port policy.
      mockAutomaticPortRanges.length = 0
      jest.spyOn(allocator, "allocate").mockImplementationOnce(options => {
        candidates = Array.from(options.port as Iterable<number>)
        return allocate({ ...options, port: candidates })
      })
      try {
        await BindConfigProvider.findAvailable(ServicePortFirst)
      } finally {
        policy.mockRestore()
      }
      expect(candidates).toHaveLength(MaximumPort - ServicePortFirst + 1)

      const stopped = new Error("Fetch probe stopped before connecting"),
        dispatcher: Pick<RequestInit["dispatcher"], "dispatch"> = {
          dispatch(_options, handler) {
            handler.onError(stopped)
            return false
          }
        },
        blocked: number[] = []
      await eachSeries(candidates, async port => {
        const cause = await fetch(toURL(port), {
          // The test dispatcher implements the one method Fetch uses.
          dispatcher: dispatcher as RequestInit["dispatcher"]
        }).then(
          () => {
            throw new Error("Fetch policy probe must never receive a response")
          },
          (error: FetchProbeError) => error.cause
        )
        if (cause?.message === FetchBadPortMessage) {
          blocked.push(port)
        } else if (cause !== stopped) {
          throw new Error(`Unexpected Fetch result for port ${port}`, { cause })
        }
      })
      expect(blocked).toEqual(
        [...FetchBlockedPorts].filter(port => port >= ServicePortFirst)
      )
    })

    it("rejects every blocked port as a pin and in availability checks", async () => {
      await eachSeries(
        [...BindConfigProvider.FetchBlockedPorts],
        async preferred => {
          const port = await legacyFetchBlockedPort(preferred)
          await expect(
            BindConfigProvider.pickPort(
              port,
              null,
              new Set(),
              "Fetch policy test"
            )
          ).rejects.toThrow(/blocked by Node Fetch/)
          expect(await BindConfigProvider.isPortAvailable(port)).toBe(false)
        }
      )
    })

    it("redraws a blocked preference", async () => {
      const blocked = await legacyFetchBlockedPort(),
        port = await BindConfigProvider.findAvailable(blocked)
      expect(port).not.toBe(blocked)
      expect(BindConfigProvider.FetchBlockedPorts.has(port)).toBe(false)
    })

    it("skips the blocked first service candidate when a default is occupied", async () => {
      const blocked = await legacyFetchBlockedPort()
      mockAutomaticPortRanges.push({
        first: BindConfigProvider.ServicePortFirst,
        last: blocked - 1
      })
      allocator.markTaken(BindConfigProvider.DefaultKiod)
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.kiod.port).toBe(blocked + 1)
      expect(BindConfigProvider.allPorts(config)).not.toContain(blocked)
    })

    it("rejects a caller pin with a useful Fetch diagnostic", async () => {
      const port = await legacyFetchBlockedPort()
      await expect(
        BindConfigProvider.resolve({ kiod: { port } }, {})
      ).rejects.toThrow(/blocked by Node Fetch/)
    })

    it("reports a blocked port unavailable without probing it", async () => {
      const port = await legacyFetchBlockedPort()
      expect(await BindConfigProvider.isPortAvailable(port)).toBe(false)
      expect(allocator.locked.has(port)).toBe(false)
    })

    it("redraws an RPC pair whose WebSocket companion is Fetch-blocked", async () => {
      const blocked = await legacyFetchBlockedPort(),
        preferred = await BindConfigProvider.findAvailable(
          blocked - BindConfigProvider.SolanaWsPortOffset
        )
      await BindConfigProvider.clearPortLocks()
      const port = await BindConfigProvider.findAvailableSolanaRpc(preferred)
      expect(port).not.toBe(preferred)
      expect(BindConfigProvider.FetchBlockedPorts.has(port)).toBe(false)
      expect(
        BindConfigProvider.FetchBlockedPorts.has(
          port + BindConfigProvider.SolanaWsPortOffset
        )
      ).toBe(false)
    })

    it("rejects a pinned RPC pair whose companion is Fetch-blocked", async () => {
      const blocked = await legacyFetchBlockedPort(),
        http = await BindConfigProvider.findAvailable(
          blocked - BindConfigProvider.SolanaWsPortOffset
        )
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.resolve({ solana: { ports: { http } } }, {})
      ).rejects.toThrow(
        `WebSocket companion ${blocked} is blocked by Node Fetch`
      )
    })

    it("rejects a pinned dynamic window containing a blocked port", async () => {
      const blocked = await legacyFetchBlockedPort(),
        first = await BindConfigProvider.findAvailable(blocked - 1),
        last = await BindConfigProvider.findAvailable(blocked + 1)
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.pickPortRange(
          { first, last },
          new Set(),
          "Fetch compatibility test"
        )
      ).rejects.toThrow(`includes ports blocked by Node Fetch: ${blocked}`)
    })

    it("refuses to reclaim a persisted local blocked binding without losing claims", async () => {
      const blocked = await legacyFetchBlockedPort(),
        config = await BindConfigProvider.resolve({}, {}),
        logged = jest.spyOn(Logger.prototype, "log")
      config.kiod.port = blocked
      const before = Fs.readFileSync(BindConfigProvider.registryFile(), "utf8")
      expect(await BindConfigProvider.claimResolved(config)).toBe(false)
      expect(logged).toHaveBeenCalledWith(
        "warn",
        `bind registry: ports blocked by Node Fetch: ${blocked}`
      )
      expect(Fs.readFileSync(BindConfigProvider.registryFile(), "utf8")).toBe(
        before
      )
    })

    it("preserves valid live registrations containing Fetch-blocked ports", async () => {
      const blocked = await legacyFetchBlockedPort(),
        file = BindConfigProvider.registryFile()
      await BindConfigProvider.resolve({}, {})
      Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
      Fs.writeFileSync(
        file,
        BindRegistrationSchemaCodec.serialize({
          executable: processCommandBasename(process.pid),
          ports: [blocked]
        })
      )
      expect(BindConfigProvider.readRegistryPortExclusions().has(blocked)).toBe(
        true
      )
      expect(Fs.existsSync(file)).toBe(true)
    })
  })

  describe("resolve", () => {
    it("prefers every default port when the defaults are free", async () => {
      const config = await BindConfigProvider.resolve({}, {})
      // Nothing taken → every daemon with a default gets exactly that default.
      expect(config.kiod.port).toBe(BindConfigProvider.DefaultKiod)
      expect(config.nodeop.ports.bios.http).toBe(
        BindConfigProvider.DefaultBiosHttp
      )
      expect(config.nodeop.ports.bios.p2p).toBe(
        BindConfigProvider.DefaultBiosP2p
      )
      expect(config.anvil.port).toBe(BindConfigProvider.DefaultAnvil)
      expect(config.solana.ports.http).toBe(BindConfigProvider.DefaultSolanaRpc)
      expect(config.solana.ports.faucet).toBe(
        BindConfigProvider.DefaultSolanaFaucet
      )
      expect(config.solana.ports.gossip).toBe(
        BindConfigProvider.DefaultSolanaGossip
      )
      expect(config.debuggingServer.port).toBe(
        BindConfigProvider.DefaultDebuggingServer
      )
    })

    it("falls back to the safe service pool when a default is taken", async () => {
      // Take three defaults; leave bios.http free to prove per-daemon independence.
      allocator.markTaken(
        BindConfigProvider.DefaultKiod,
        BindConfigProvider.DefaultAnvil,
        BindConfigProvider.DefaultSolanaRpc
      )
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.kiod.port).not.toBe(BindConfigProvider.DefaultKiod)
      expect(config.kiod.port).toBeGreaterThan(0)
      expect(config.anvil.port).not.toBe(BindConfigProvider.DefaultAnvil)
      expect(config.anvil.port).toBeGreaterThan(0)
      expect(config.solana.ports.http).not.toBe(
        BindConfigProvider.DefaultSolanaRpc
      )
      expect(config.solana.ports.http).toBeGreaterThan(0)
      // The untaken default is still preferred.
      expect(config.nodeop.ports.bios.http).toBe(
        BindConfigProvider.DefaultBiosHttp
      )
    })

    it("populates every daemon with addresses + unique ports", async () => {
      const config = await BindConfigProvider.resolve(
        {},
        {
          producerCount: 2,
          batchOperatorCount: 3,
          underwriterCount: 1,
          apiCount: 1
        }
      )
      expect(config.kiod.address).toBe(Localhost)
      expect(config.nodeop.ports.producers).toHaveLength(2)
      expect(config.nodeop.ports.batch).toHaveLength(3)
      expect(config.nodeop.ports.underwriters).toHaveLength(1)
      expect(config.nodeop.ports.api).toHaveLength(1)
      const ports = BindConfigProvider.allPorts(config)
      expect(new Set(ports).size).toBe(ports.length)
      expect(ports.every(port => port > 0)).toBe(true)
    })

    // Uniqueness is a per-HOST property. A multi-host external cluster puts
    // every nodeop on its own machine, so all of them correctly bind the
    // standard ports — a global-uniqueness check calls that a collision and
    // makes a valid deployment unrepresentable. It rejected a correct
    // 43-identity bind config on 2026-08-04, AFTER the bootstrap had passed.
    describe("allPortBindings", () => {
      it("accepts the same port on DIFFERENT advertised hosts", async () => {
        const config = await BindConfigProvider.resolve(
            {},
            { producerCount: 2, batchOperatorCount: 1, underwriterCount: 0 }
          ),
          // The external shape: one shared LISTEN address, per-node ADVERTISE
          // addresses, every node on the standard ports.
          external = {
            ...config,
            nodeop: {
              ...config.nodeop,
              ports: {
                ...config.nodeop.ports,
                producers: config.nodeop.ports.producers.map((port, index) => ({
                  ...port,
                  http: 8888,
                  p2p: 9876,
                  advertiseAddress: `10.60.1.${index + 10}`
                }))
              }
            }
          }
        const flat = BindConfigProvider.allPorts(external),
          scoped = BindConfigProvider.allPortBindings(external)
        // The old global check sees a collision …
        expect(new Set(flat).size).toBeLessThan(flat.length)
        // … the host-scoped one does not.
        expect(new Set(scoped).size).toBe(scoped.length)
      })

      it("still REJECTS the same port twice on ONE advertised host", async () => {
        const config = await BindConfigProvider.resolve(
            {},
            { producerCount: 2, batchOperatorCount: 0, underwriterCount: 0 }
          ),
          collided = {
            ...config,
            nodeop: {
              ...config.nodeop,
              ports: {
                ...config.nodeop.ports,
                // Both producers on the SAME host AND the same ports — a real
                // collision the check must keep catching.
                producers: config.nodeop.ports.producers.map(port => ({
                  ...port,
                  http: 8888,
                  p2p: 9876,
                  advertiseAddress: "10.60.1.10"
                }))
              }
            }
          }
        const scoped = BindConfigProvider.allPortBindings(collided)
        expect(new Set(scoped).size).toBeLessThan(scoped.length)
      })

      it("falls back to the shared listen address when none is advertised", async () => {
        // Single-host local cluster: no advertiseAddress, so every node shares
        // one key and global uniqueness is restored — which is correct there.
        const config = await BindConfigProvider.resolve(
            {},
            { producerCount: 2, batchOperatorCount: 2, underwriterCount: 1 }
          ),
          scoped = BindConfigProvider.allPortBindings(config)
        expect(new Set(scoped).size).toBe(scoped.length)
        expect(scoped.every(key => key.includes(":"))).toBe(true)
      })

      it("scopes an api pair by its advertiseAddress, and by the shared nodeop address when it has none", async () => {
        const ApiAdvertiseAddress = "10.60.4.1",
          config = await BindConfigProvider.resolve(
            {
              nodeop: {
                ports: { api: [{ advertiseAddress: ApiAdvertiseAddress }] }
              }
            },
            { apiCount: 2, batchOperatorCount: 0, underwriterCount: 0 }
          ),
          [advertised, shared] = config.nodeop.ports.api
        expect(BindConfigProvider.allPortBindings(config)).toEqual(
          expect.arrayContaining([
            `${ApiAdvertiseAddress}:${advertised.http}`,
            `${ApiAdvertiseAddress}:${advertised.p2p}`,
            `${config.nodeop.address}:${shared.http}`,
            `${config.nodeop.address}:${shared.p2p}`
          ])
        )
      })

      it("carries the ad-hoc pairs, scoped by the shared nodeop address", async () => {
        const config = await BindConfigProvider.resolve(
            {},
            { adHocCount: 1, batchOperatorCount: 0, underwriterCount: 0 }
          ),
          [adHoc] = config.nodeop.ports.adHoc
        expect(BindConfigProvider.allPortBindings(config)).toEqual(
          expect.arrayContaining([
            `${config.nodeop.address}:${adHoc.http}`,
            `${config.nodeop.address}:${adHoc.p2p}`
          ])
        )
      })
    })

    it("binds every address to the bind-all address when bindAll is set", async () => {
      const config = await BindConfigProvider.resolve({}, { bindAll: true })
      expect(config.kiod.address).toBe(ListenAllAddress)
      expect(config.nodeop.address).toBe(ListenAllAddress)
      expect(config.anvil.address).toBe(ListenAllAddress)
      expect(config.solana.address).toBe(ListenAllAddress)
      expect(config.debuggingServer.address).toBe(ListenAllAddress)
    })

    it("honors a per-daemon address override", async () => {
      const config = await BindConfigProvider.resolve(
        { anvil: { address: ListenAllAddress } },
        {}
      )
      // bindAll is NOT set, so the default would be loopback — the override wins.
      expect(config.anvil.address).toBe(ListenAllAddress)
      expect(config.kiod.address).toBe(Localhost)
    })

    it("throws when a pinned port is unavailable", async () => {
      const pinned = 7777
      allocator.markTaken(pinned)
      await expect(
        BindConfigProvider.resolve({ kiod: { port: pinned } }, {})
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("uses a caller-pinned port when it is free", async () => {
      const pinned = 7777
      const config = await BindConfigProvider.resolve(
        { kiod: { port: pinned } },
        {}
      )
      expect(config.kiod.port).toBe(pinned)
    })

    it("carries a per-node advertiseAddress through verbatim (multi-host mesh)", async () => {
      const AdvertiseAddress = "10.0.0.11",
        BiosAdvertiseAddress = "10.0.0.10"
      const config = await BindConfigProvider.resolve(
        {
          nodeop: {
            ports: {
              bios: { advertiseAddress: BiosAdvertiseAddress },
              producers: [{ advertiseAddress: AdvertiseAddress }]
            }
          }
        },
        { producerCount: 2 }
      )
      expect(config.nodeop.ports.bios.advertiseAddress).toBe(
        BiosAdvertiseAddress
      )
      expect(config.nodeop.ports.producers[0].advertiseAddress).toBe(
        AdvertiseAddress
      )
      // Unpinned entries persist WITHOUT the key (single-host default).
      expect("advertiseAddress" in config.nodeop.ports.producers[1]).toBe(false)
    })

    it("claims one api pair per requested API node", async () => {
      const bind = await BindConfigProvider.resolve({}, { apiCount: 2 })
      expect(bind.nodeop.ports.api).toHaveLength(2)
    })

    it("claims no api pairs by default", async () => {
      const bind = await BindConfigProvider.resolve({}, {})
      expect(BindConfigProvider.DefaultApiCount).toBe(0)
      expect(bind.nodeop.ports.api).toEqual([])
    })

    it("carries the api pairs into allPorts so the registry excludes them for every other resolver", async () => {
      const bind = await BindConfigProvider.resolve({}, { apiCount: 2 }),
        all = new Set(BindConfigProvider.allPorts(bind))
      bind.nodeop.ports.api
        .flatMap(pair => [pair.http, pair.p2p])
        .forEach(port => expect(all.has(port)).toBe(true))
    })

    it("never overlaps an api pair with any other planned port", async () => {
      const bind = await BindConfigProvider.resolve(
          {},
          { apiCount: 2, adHocCount: 1 }
        ),
        all = BindConfigProvider.allPorts(bind)
      expect(new Set(all).size).toBe(all.length)
    })

    it("honors a pinned api pair", async () => {
      const bind = await BindConfigProvider.resolve(
        { nodeop: { ports: { api: [{ http: 13_100, p2p: 13_101 }] } } },
        { apiCount: 1 }
      )
      expect(bind.nodeop.ports.api[0]).toMatchObject({
        http: 13_100,
        p2p: 13_101
      })
    })
  })

  describe("isPortAvailable", () => {
    it("is false for a taken port and true for a free one", async () => {
      const port = 6543
      allocator.markTaken(port)
      expect(await BindConfigProvider.isPortAvailable(port)).toBe(false)
      allocator.reset()
      expect(await BindConfigProvider.isPortAvailable(port)).toBe(true)
    })
  })

  describe("Solana RPC/WebSocket pair", () => {
    it.each([
      ["automatic candidate", () => BindConfigProvider.ServicePortFirst],
      ["earlier daemon default", () => BindConfigProvider.DefaultKiod],
      [
        "companion at an earlier daemon default",
        () =>
          BindConfigProvider.DefaultKiod - BindConfigProvider.SolanaWsPortOffset
      ]
    ])("honors a pinned pair overlapping %s", async (_, preferred) => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc(preferred())
      await BindConfigProvider.clearPortLocks()
      const config = await BindConfigProvider.resolve(
          { solana: { ports: { http: rpc } } },
          {}
        ),
        ports = BindConfigProvider.allPorts(config)
      expect(config.solana.ports.http).toBe(rpc)
      expect(new Set(ports).size).toBe(ports.length)
      await BindConfigProvider.clearPortLocks()
      expect(await BindConfigProvider.findAvailable(rpc)).not.toBe(rpc)
      expect(
        await BindConfigProvider.findAvailable(
          rpc + BindConfigProvider.SolanaWsPortOffset
        )
      ).not.toBe(rpc + BindConfigProvider.SolanaWsPortOffset)
    })

    it("redraws the RPC preference when only its companion is occupied", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      allocator.markTaken(rpc + BindConfigProvider.SolanaWsPortOffset)
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.solana.ports.http).not.toBe(rpc)
      expect(
        allocator.taken.has(
          config.solana.ports.http + BindConfigProvider.SolanaWsPortOffset
        )
      ).toBe(false)
    })

    it("redraws for an IPv6-only companion listener", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      mockIpv6TakenPorts.add(rpc + BindConfigProvider.SolanaWsPortOffset)
      expect(await BindConfigProvider.findAvailableSolanaRpc()).not.toBe(rpc)
    })

    it("rejects a pinned pair when the unbound companion is already claimed", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.resolve(
          {
            kiod: { port: rpc + BindConfigProvider.SolanaWsPortOffset },
            solana: { ports: { http: rpc } }
          },
          {}
        )
      ).rejects.toThrow(/WebSocket companion.*unavailable or reserved/)
    })

    it("rejects a pinned pair when only its companion is occupied", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      allocator.markTaken(rpc + BindConfigProvider.SolanaWsPortOffset)
      await expect(
        BindConfigProvider.resolve({ solana: { ports: { http: rpc } } }, {})
      ).rejects.toThrow(/WebSocket companion.*unavailable or reserved/)
    })

    it("rejects a pinned companion inside the reserved Agave band", async () => {
      const rpc = await BindConfigProvider.findAvailable(
        BindConfigProvider.ReservedAgavePortBand.first -
          BindConfigProvider.SolanaWsPortOffset
      )
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.resolve({ solana: { ports: { http: rpc } } }, {})
      ).rejects.toThrow(/WebSocket companion.*unavailable or reserved/)
    })

    it("rejects a pinned RPC port whose companion exceeds the TCP port limit", async () => {
      const rpc = await BindConfigProvider.findAvailable(MaximumPort)
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.resolve({ solana: { ports: { http: rpc } } }, {})
      ).rejects.toThrow(/invalid Solana RPC port/)
    })

    it("redraws an unpinned preference whose companion exceeds the TCP port limit", async () => {
      const lastPort = await BindConfigProvider.findAvailable(MaximumPort)
      await BindConfigProvider.clearPortLocks()
      const rpc = await BindConfigProvider.findAvailableSolanaRpc(lastPort)
      expect(rpc).toBeLessThan(lastPort)
    })

    it("honors a free pinned pair and persists both reservations", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      const config = await BindConfigProvider.resolve(
        { solana: { ports: { http: rpc } } },
        {}
      )
      expect(config.solana.ports.http).toBe(rpc)
      await BindConfigProvider.clearPortLocks()
      expect(await BindConfigProvider.findAvailable(rpc)).not.toBe(rpc)
      const companion = rpc + BindConfigProvider.SolanaWsPortOffset
      expect(await BindConfigProvider.findAvailable(companion)).not.toBe(
        companion
      )
    })

    it("fails within a bounded number of draws when every companion is unavailable", async () => {
      const { isIpv6PortFree } =
          await import("@wireio/cluster-tool/utils/netUtils"),
        probe = jest.mocked(isIpv6PortFree)
      let calls = 0
      // HTTP candidates are available; each companion fails its IPv6 check.
      probe.mockImplementation(async () => ++calls % 2 !== 0)
      try {
        await expect(
          BindConfigProvider.findAvailableSolanaRpc()
        ).rejects.toThrow(
          /no free Solana RPC\/WebSocket port pair found within \d+ attempts/
        )
        expect(calls).toBeGreaterThan(2)
      } finally {
        probe.mockImplementation(async port => !mockIpv6TakenPorts.has(port))
      }
    })
  })

  describe("portLockPath", () => {
    // A mutex must be scoped to the state it guards. The registry is that
    // state and it is env-overridable, so the lock has to FOLLOW it — a lock
    // pinned to one fixed tmpdir name made every jest worker queue on ONE
    // mutex while each held its own mkdtemp registry, i.e. contend over
    // nothing, and the rotating loser failed with `Lock file is already
    // being held`. The lock is keyed by the registry path but does NOT live
    // inside the registry dir: a sandboxing suite deletes that dir at
    // teardown while `proper-lockfile`'s refresh timer still holds the lock,
    // and the owning call would otherwise reject through onCompromised.
    it("is distinct per registry, so isolated registries never contend", () => {
      const previous = process.env[BindConfigProvider.RegistryPathEnvVar]
      try {
        process.env[BindConfigProvider.RegistryPathEnvVar] = "/tmp/registry-one"
        const first = BindConfigProvider.portLockPath()
        process.env[BindConfigProvider.RegistryPathEnvVar] = "/tmp/registry-two"
        const second = BindConfigProvider.portLockPath()

        expect(first).not.toBe(second)
        // OUTSIDE the registries it keys on — nothing a fixture owns/deletes.
        expect(Path.dirname(first)).toBe(Os.tmpdir())
        expect(Path.dirname(second)).toBe(Os.tmpdir())
      } finally {
        process.env[BindConfigProvider.RegistryPathEnvVar] = previous
      }
    })

    it("is ONE shared path when the registry is shared — the cross-process guarantee", () => {
      const previous = process.env[BindConfigProvider.RegistryPathEnvVar]
      try {
        process.env[BindConfigProvider.RegistryPathEnvVar] =
          "/tmp/registry-shared"
        expect(BindConfigProvider.portLockPath()).toBe(
          BindConfigProvider.portLockPath()
        )
      } finally {
        process.env[BindConfigProvider.RegistryPathEnvVar] = previous
      }
    })

    it("normalizes equivalent registry spellings to one lock", () => {
      const previous = process.env[BindConfigProvider.RegistryPathEnvVar]
      try {
        process.env[BindConfigProvider.RegistryPathEnvVar] =
          "/tmp/registry-normalized"
        const absolute = BindConfigProvider.portLockPath()
        process.env[BindConfigProvider.RegistryPathEnvVar] =
          "/tmp/registry-normalized/"
        expect(BindConfigProvider.portLockPath()).toBe(absolute)
      } finally {
        if (previous === undefined)
          delete process.env[BindConfigProvider.RegistryPathEnvVar]
        else process.env[BindConfigProvider.RegistryPathEnvVar] = previous
      }
    })
  })

  describe("clearPortLocks", () => {
    it("releases the in-process lock so a registry-vetted port can be re-acquired as a PIN", async () => {
      const picked = await BindConfigProvider.findAvailable(
        BindConfigProvider.DefaultKiod
      )
      // findAvailable LOCKED it — asking for exactly that port is now refused,
      // even though nothing on the OS holds it. This is the trap that makes a
      // find-then-pin sequence fail deterministically.
      expect(allocator.locked.has(picked)).toBe(true)
      expect(await BindConfigProvider.isPortAvailable(picked)).toBe(false)

      await BindConfigProvider.clearPortLocks()
      expect(await BindConfigProvider.isPortAvailable(picked)).toBe(true)
    })

    it("drops ONLY the in-process locks — a genuinely taken port stays unavailable", async () => {
      const port = 6544
      allocator.markTaken(port)
      await BindConfigProvider.clearPortLocks()
      expect(await BindConfigProvider.isPortAvailable(port)).toBe(false)
    })
  })

  describe("solana dynamic port range", () => {
    it.each([BindConfigPortProtocol.tcp, BindConfigPortProtocol.udp])(
      "checks the full caller-pinned range beyond the default width for %s holders",
      async protocol => {
        const initial = await BindConfigProvider.findAvailableRange(),
          wide = {
            first: initial.first,
            last: initial.last + BindConfigProvider.SolanaDynamicPortRangeSize
          }
        await BindConfigProvider.clearPortLocks()
        const pinned = await BindConfigProvider.pickPortRange(
          wide,
          new Set(),
          "wide-pin-test"
        )
        await BindConfigProvider.clearPortLocks()
        if (protocol === BindConfigPortProtocol.tcp)
          allocator.markTaken(pinned.last)
        else mockUdpTakenPorts.add(pinned.last)
        await expect(
          BindConfigProvider.pickPortRange(pinned, new Set(), "wide-pin-test")
        ).rejects.toThrow(/pinned but unavailable/)
      }
    )

    it("rejects a registry claim at the end of a wide pinned range", async () => {
      const initial = await BindConfigProvider.findAvailableRange(),
        wide = {
          first: initial.first,
          last: initial.last + BindConfigProvider.SolanaDynamicPortRangeSize
        }
      await BindConfigProvider.clearPortLocks()
      await expect(
        BindConfigProvider.pickPortRange(
          wide,
          new Set([wide.last]),
          "claimed-wide-pin-test"
        )
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("does not probe beyond the end of a narrow pinned range", async () => {
      const initial = await BindConfigProvider.findAvailableRange(),
        narrow = { first: initial.first, last: initial.first + 1 }
      await BindConfigProvider.clearPortLocks()
      allocator.markTaken(narrow.last + 1)
      expect(
        await BindConfigProvider.pickPortRange(
          narrow,
          new Set(),
          "narrow-pin-test"
        )
      ).toEqual(narrow)
    })

    it.each([
      { first: 0, last: 1 },
      { first: MaximumPort, last: MaximumPort + 1 },
      { first: MaximumPort, last: MaximumPort - 1 },
      { first: 1.5, last: 2 }
    ])("rejects invalid pinned range geometry $first-$last", async pinned => {
      await expect(
        BindConfigProvider.pickPortRange(
          pinned,
          new Set(),
          "invalid-range-test"
        )
      ).rejects.toThrow(/invalid port range/)
    })

    it("resolves an aligned, full-width window included in allPorts", async () => {
      const config = await BindConfigProvider.resolve({}, {})
      const { first, last } = config.solana.ports.dynamicRange
      expect(last - first + 1).toBe(
        BindConfigProvider.SolanaDynamicPortRangeSize
      )
      expect(first).toBeGreaterThanOrEqual(
        BindConfigProvider.DefaultSolanaDynamicPortFirst
      )
      // Scanned windows step by the range size from the default first port.
      expect(
        (first - BindConfigProvider.DefaultSolanaDynamicPortFirst) %
          BindConfigProvider.SolanaDynamicPortRangeSize
      ).toBe(0)
      expect(BindConfigProvider.allPorts(config)).toEqual(
        expect.arrayContaining([first, last])
      )
    })

    it("two resolves claim DISJOINT windows (the co-running-validator guarantee)", async () => {
      const first = await BindConfigProvider.resolve({}, {})
      const second = await BindConfigProvider.resolve({}, {})
      const a = first.solana.ports.dynamicRange
      const b = second.solana.ports.dynamicRange
      const overlaps = a.first <= b.last && b.first <= a.last
      expect(overlaps).toBe(false)
    })

    it("uses a caller-pinned window when it is free", async () => {
      const pinned = {
        first: 13_000,
        last: 13_000 + BindConfigProvider.SolanaDynamicPortRangeSize - 1
      }
      const config = await BindConfigProvider.resolve(
        { solana: { ports: { dynamicRange: pinned } } },
        {}
      )
      expect(config.solana.ports.dynamicRange).toEqual(pinned)
    })

    it("throws when a pinned window is unavailable", async () => {
      const pinned = {
        first: 13_000,
        last: 13_000 + BindConfigProvider.SolanaDynamicPortRangeSize - 1
      }
      // One occupied port anywhere in the window poisons the whole pin.
      allocator.markTaken(13_007)
      await expect(
        BindConfigProvider.resolve(
          { solana: { ports: { dynamicRange: pinned } } },
          {}
        )
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("uses a caller-pinned gossip port when it is free", async () => {
      const pinned = 14_500
      const config = await BindConfigProvider.resolve(
        { solana: { ports: { gossip: pinned } } },
        {}
      )
      expect(config.solana.ports.gossip).toBe(pinned)
    })

    it("throws when a pinned gossip port is taken (same pin semantics as every daemon)", async () => {
      const pinned = 14_600
      allocator.markTaken(pinned)
      await expect(
        BindConfigProvider.resolve(
          { solana: { ports: { gossip: pinned } } },
          {}
        )
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("findAvailableRange returns a full-width window without registering", async () => {
      const window = await BindConfigProvider.findAvailableRange()
      expect(window.last - window.first + 1).toBe(
        BindConfigProvider.SolanaDynamicPortRangeSize
      )
      // reading never registers THIS process (mirrors findAvailable)
      expect(Fs.existsSync(BindConfigProvider.registryFile())).toBe(false)
    })
  })

  // agave binds implicit sockets first-free from its built-in 8000-10000
  // range regardless of --gossip-port/--dynamic-port-range, so the band is a
  // standing registration: NOTHING the harness assigns may sit inside it —
  // not a default, not a service-pool fallback, not a caller pin, not a window.
  describe("reserved agave band (8000-10000 is never assigned)", () => {
    it("every default preference and the window base sit OUTSIDE the band (and clear of the solana ws companion rpc+1)", () => {
      const band = BindConfigProvider.ReservedAgavePortBand
      const defaults = [
        BindConfigProvider.DefaultKiod,
        BindConfigProvider.DefaultBiosHttp,
        BindConfigProvider.DefaultBiosP2p,
        BindConfigProvider.DefaultAnvil,
        BindConfigProvider.DefaultSolanaRpc,
        BindConfigProvider.DefaultSolanaFaucet,
        BindConfigProvider.DefaultSolanaGossip,
        BindConfigProvider.DefaultDebuggingServer,
        BindConfigProvider.DefaultSolanaDynamicPortFirst
      ]
      defaults.forEach(port =>
        expect(port < band.first || port > band.last).toBe(true)
      )
      // rpc+1 is agave's automatic websocket port — no default may collide.
      expect(defaults).not.toContain(BindConfigProvider.DefaultSolanaRpc + 1)
    })

    it("findAvailable never returns an in-band port even when preferred and OS-free", async () => {
      const inBand = 8899
      const port = await BindConfigProvider.findAvailable(inBand)
      expect(port).not.toBe(inBand)
      expect(
        port < BindConfigProvider.ReservedAgavePortBand.first ||
          port > BindConfigProvider.ReservedAgavePortBand.last
      ).toBe(true)
    })

    it("throws on a caller pin inside the band, naming the band", async () => {
      await expect(
        BindConfigProvider.resolve({ solana: { ports: { http: 8899 } } }, {})
      ).rejects.toThrow(/reserved agave validator band 8000-10000/)
    })

    it("throws on a pinned window overlapping the band, naming the band", async () => {
      const pinned = {
        first: 9_990,
        last: 9_990 + BindConfigProvider.SolanaDynamicPortRangeSize - 1
      }
      await expect(
        BindConfigProvider.resolve(
          { solana: { ports: { dynamicRange: pinned } } },
          {}
        )
      ).rejects.toThrow(/reserved agave validator band 8000-10000/)
    })

    it("resolve produces NO in-band port and claims the solana ws companion (rpc+1)", async () => {
      const config = await BindConfigProvider.resolve({}, {})
      const band = BindConfigProvider.ReservedAgavePortBand
      BindConfigProvider.allPorts(config).forEach(port =>
        expect(port < band.first || port > band.last).toBe(true)
      )
      expect(BindConfigProvider.allPorts(config)).toContain(
        config.solana.ports.http + 1
      )
    })
  })

  // A UDP-only holder passes every TCP probe (get-port) while still panicking
  // agave at first bind — the 2026-07-15 gate failure class. UDP-role ports
  // (gossip, dynamic range) must consult the UDP probe; TCP-role ports must
  // not change behavior.
  describe("UDP-role ports (non-registry UDP holders)", () => {
    it("gossip falls back to the safe service pool when the default is UDP-held (TCP probe passes)", async () => {
      mockUdpTakenPorts.add(BindConfigProvider.DefaultSolanaGossip)
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.solana.ports.gossip).not.toBe(
        BindConfigProvider.DefaultSolanaGossip
      )
      expect(mockUdpTakenPorts.has(config.solana.ports.gossip)).toBe(false)
      // TCP-role defaults are untouched by the UDP holder.
      expect(config.solana.ports.http).toBe(BindConfigProvider.DefaultSolanaRpc)
    })

    it("throws when a pinned gossip port is UDP-held", async () => {
      const pinned = 14_700
      mockUdpTakenPorts.add(pinned)
      await expect(
        BindConfigProvider.resolve(
          { solana: { ports: { gossip: pinned } } },
          {}
        )
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("dynamic range skips a window containing a UDP-held port", async () => {
      mockUdpTakenPorts.add(
        BindConfigProvider.DefaultSolanaDynamicPortFirst + 5
      )
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.solana.ports.dynamicRange.first).toBe(
        BindConfigProvider.DefaultSolanaDynamicPortFirst +
          BindConfigProvider.SolanaDynamicPortRangeSize
      )
    })

    it("throws when a pinned window contains a UDP-held port", async () => {
      const pinned = {
        first: 13_000,
        last: 13_000 + BindConfigProvider.SolanaDynamicPortRangeSize - 1
      }
      mockUdpTakenPorts.add(13_042)
      await expect(
        BindConfigProvider.resolve(
          { solana: { ports: { dynamicRange: pinned } } },
          {}
        )
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("findAvailable redraws past a UDP-held preferred port only under the udp protocol", async () => {
      const preferred = 14_800
      mockUdpTakenPorts.add(preferred)
      // tcp (default): the UDP holder is irrelevant — preferred wins.
      expect(await BindConfigProvider.findAvailable(preferred)).toBe(preferred)
      allocator.clearLocks()
      // udp: the holder forces a redraw to a UDP-free service port.
      const port = await BindConfigProvider.findAvailable(
        preferred,
        BindConfigPortProtocol.udp
      )
      expect(port).not.toBe(preferred)
      expect(mockUdpTakenPorts.has(port)).toBe(false)
    })
  })

  describe("findAvailable", () => {
    it("returns the preferred port when it is free", async () => {
      expect(
        await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).toBe(BindConfigProvider.DefaultAnvil)
    })

    it("returns a different free port when the preferred is taken", async () => {
      allocator.markTaken(BindConfigProvider.DefaultAnvil)
      const port = await BindConfigProvider.findAvailable(
        BindConfigProvider.DefaultAnvil
      )
      expect(port).not.toBe(BindConfigProvider.DefaultAnvil)
      expect(port).toBeGreaterThan(0)
    })

    it("resolve reserves the ad-hoc pairs a caller asks for, in the daemon layout clear of the agave band", async () => {
      const bind = await BindConfigProvider.resolve({}, { adHocCount: 2 })
      expect(bind.nodeop.ports.adHoc).toHaveLength(2)
      // Only the FIRST pair can take the daemon-layout preference; every pair after it falls
      // through to a safe service port, so the invariant that holds for all of them is the reserved
      // agave band — a port inside it is one agave binds implicitly whatever the flags say.
      bind.nodeop.ports.adHoc
        .flatMap(pair => [pair.http, pair.p2p])
        .forEach(port => {
          const inBand =
            port >= BindConfigProvider.ReservedAgavePortBand.first &&
            port <= BindConfigProvider.ReservedAgavePortBand.last
          expect(inBand).toBe(false)
        })
    })

    it("reserves none by default — a flow asks for exactly the nodes it starts", async () => {
      const bind = await BindConfigProvider.resolve({}, {})
      expect(BindConfigProvider.DefaultAdHocCount).toBe(0)
      expect(bind.nodeop.ports.adHoc).toEqual([])
    })

    it("carries the ad-hoc pairs into allPorts, so the registry publishes them with every planned node", async () => {
      // This is the whole point of reserving up front: a pair picked when the node spawns is
      // claimed under the lock but never registered, so a parallel resolver cannot see it.
      const bind = await BindConfigProvider.resolve({}, { adHocCount: 2 }),
        all = new Set(BindConfigProvider.allPorts(bind))
      bind.nodeop.ports.adHoc
        .flatMap(pair => [pair.http, pair.p2p])
        .forEach(port => expect(all.has(port)).toBe(true))
    })

    it("never overlaps an ad-hoc pair with a planned node's ports", async () => {
      const bind = await BindConfigProvider.resolve({}, { adHocCount: 3 }),
        all = BindConfigProvider.allPorts(bind)
      expect(new Set(all).size).toBe(all.length)
    })
  })

  describe("automatic client-port isolation", () => {
    it("spreads standalone fallbacks over the safe pool using an injected random offset", async () => {
      allocator.markTaken(BindConfigProvider.DefaultAnvil)
      jest.mocked(Crypto.randomInt).mockImplementationOnce(() => 1)
      expect(
        await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).toBe(BindConfigProvider.ServicePortFirst + 1)
      allocator.clearLocks()
      jest.mocked(Crypto.randomInt).mockImplementationOnce(() => 2)
      expect(
        await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).toBe(BindConfigProvider.ServicePortFirst + 2)
    })

    it("observes host settings once per resolve and refreshes them for the next plan", async () => {
      const { readAutomaticPortRanges } = jest.requireMock(
          "@wireio/cluster-tool/utils/portRangeUtils"
        ) as typeof import("@wireio/cluster-tool/utils/portRangeUtils"),
        observe = jest.mocked(readAutomaticPortRanges)
      observe.mockClear()
      await BindConfigProvider.resolve({}, {})
      expect(observe).toHaveBeenCalledTimes(1)
      mockAutomaticPortRanges.splice(0, 1, { first: 10_500, last: 11_999 })
      const config = await BindConfigProvider.resolve({}, {})
      expect(observe).toHaveBeenCalledTimes(2)
      expect(
        BindConfigProvider.allPorts(config).every(
          port => port < 10_500 || port > 11_999
        )
      ).toBe(true)
    })

    it("fails without registering a plan when host settings are unreadable", async () => {
      const { readAutomaticPortRanges } = jest.requireMock(
        "@wireio/cluster-tool/utils/portRangeUtils"
      ) as typeof import("@wireio/cluster-tool/utils/portRangeUtils")
      jest.mocked(readAutomaticPortRanges).mockImplementationOnce(() => {
        throw new Error("host settings unavailable")
      })
      await expect(BindConfigProvider.resolve({}, {})).rejects.toThrow(
        "host settings unavailable"
      )
      expect(Fs.existsSync(BindConfigProvider.registryFile())).toBe(false)
    })

    it("resolves a fully pinned plan without reading irrelevant host automatic ranges", async () => {
      const pinned = await BindConfigProvider.resolve({}, {}),
        { readAutomaticPortRanges } = jest.requireMock(
          "@wireio/cluster-tool/utils/portRangeUtils"
        ) as typeof import("@wireio/cluster-tool/utils/portRangeUtils"),
        observe = jest.mocked(readAutomaticPortRanges)
      await BindConfigProvider.clearPortLocks()
      Fs.rmSync(BindConfigProvider.registryFile(), { force: true })
      observe.mockClear().mockImplementation(() => {
        throw new Error("host settings unavailable")
      })
      try {
        expect(await BindConfigProvider.resolve(pinned, {})).toEqual(pinned)
        expect(observe).not.toHaveBeenCalled()
      } finally {
        observe.mockImplementation(() => mockAutomaticPortRanges)
      }
    })

    it("reclaims a persisted plan through the shared registry without reading automatic ranges", async () => {
      const config = await BindConfigProvider.resolve({}, {}),
        { readAutomaticPortRanges } = jest.requireMock(
          "@wireio/cluster-tool/utils/portRangeUtils"
        ) as typeof import("@wireio/cluster-tool/utils/portRangeUtils"),
        observe = jest.mocked(readAutomaticPortRanges)
      observe.mockClear().mockImplementation(() => {
        throw new Error("host settings unavailable")
      })
      try {
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
        expect(observe).not.toHaveBeenCalled()
        expect(
          BindRegistrationSchemaCodec.deserialize(
            Fs.readFileSync(BindConfigProvider.registryFile())
          ).ports
        ).toEqual(BindConfigProvider.locallyBoundPorts(config))
      } finally {
        observe.mockImplementation(() => mockAutomaticPortRanges)
      }
    })

    it("keeps every automatically planned service outside the observed client range", async () => {
      mockAutomaticPortRanges.splice(0, 1, { first: 10_500, last: 11_999 })
      const config = await BindConfigProvider.resolve(
        {},
        { producerCount: 3, apiCount: 2, adHocCount: 2 }
      )
      expect(
        BindConfigProvider.allPorts(config).every(port =>
          mockAutomaticPortRanges.every(
            ({ first, last }) => port < first || port > last
          )
        )
      ).toBe(true)
    })

    it("uses safe fallbacks even though the kernel fallback is available", async () => {
      allocator.markTaken(BindConfigProvider.DefaultAnvil)
      const port = await BindConfigProvider.findAvailable(
        BindConfigProvider.DefaultAnvil
      )
      expect(port).toBeGreaterThanOrEqual(BindConfigProvider.ServicePortFirst)
      expect(port).toBeLessThan(mockAutomaticPortRanges[0].first)
      expect(allocator.locked.has(FakeEphemeralBase + 1)).toBe(false)
    })

    it("skips an automatic range and can allocate above it", async () => {
      mockAutomaticPortRanges.splice(0, 1, { first: 1, last: 60_999 })
      expect(
        await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).toBe(61_000)
    })

    it("does not let the WebSocket companion cross into the automatic range", async () => {
      const boundary = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      mockAutomaticPortRanges.splice(0, 1, {
        first: boundary + BindConfigProvider.SolanaWsPortOffset,
        last: MaximumPort
      })
      const rpc = await BindConfigProvider.findAvailableSolanaRpc(boundary)
      expect(rpc + BindConfigProvider.SolanaWsPortOffset).toBeLessThan(
        mockAutomaticPortRanges[0].first
      )
    })

    it("honors explicit pins inside an automatic range, including the full RPC pair", async () => {
      const pinned = await BindConfigProvider.findAvailableSolanaRpc()
      await BindConfigProvider.clearPortLocks()
      mockAutomaticPortRanges.splice(0, 1, {
        first: pinned,
        last: pinned + BindConfigProvider.SolanaWsPortOffset
      })
      const config = await BindConfigProvider.resolve(
        { solana: { ports: { http: pinned } } },
        {}
      )
      expect(config.solana.ports.http).toBe(pinned)
    })

    it("keeps concurrent plans disjoint after in-process probe locks are cleared", async () => {
      const [first, second] = await Promise.all([
          BindConfigProvider.resolve({}, { producerCount: 2 }),
          BindConfigProvider.resolve({}, { producerCount: 2 })
        ]),
        claimed = new Set(BindConfigProvider.allPorts(first))
      expect(
        BindConfigProvider.allPorts(second).some(port => claimed.has(port))
      ).toBe(false)
      await BindConfigProvider.clearPortLocks()
      const third = await BindConfigProvider.resolve({}, {})
      expect(
        BindConfigProvider.allPorts(third).some(port => claimed.has(port))
      ).toBe(false)
    })

    it("fails when the service pool is exhausted instead of accepting get-port's automatic fallback", async () => {
      const claimed = new Set(
        Array.from(
          { length: MaximumPort - BindConfigProvider.ServicePortFirst + 1 },
          (_, index) => BindConfigProvider.ServicePortFirst + index
        )
      )
      await expect(
        BindConfigProvider.pickPort(null, null, claimed, "exhausted-test")
      ).rejects.toThrow(
        /no free service port outside host automatic client-port ranges/
      )
    })

    it("fails when the host leaves no safe service ports", async () => {
      mockAutomaticPortRanges.splice(0, 1, { first: 1, last: MaximumPort })
      await expect(
        BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).rejects.toThrow(
        /no free service port outside host automatic client-port ranges/
      )
    })

    it("fails when every safe service port is occupied by a non-registry process", async () => {
      Array.from(
        { length: MaximumPort - BindConfigProvider.ServicePortFirst + 1 },
        (_, index) => BindConfigProvider.ServicePortFirst + index
      )
        .filter(port =>
          mockAutomaticPortRanges.every(
            ({ first, last }) => port < first || port > last
          )
        )
        .forEach(port => allocator.markTaken(port))
      await expect(
        BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil)
      ).rejects.toThrow(
        /no free service port outside host automatic client-port ranges/
      )
    })

    it("skips a dynamic window even when only its last port is automatic", async () => {
      const first = BindConfigProvider.DefaultSolanaDynamicPortFirst,
        size = BindConfigProvider.SolanaDynamicPortRangeSize
      mockAutomaticPortRanges.splice(0, 1, {
        first: first + size - 1,
        last: first + size - 1
      })
      expect((await BindConfigProvider.findAvailableRange()).first).toBe(
        first + size
      )
    })

    it("fails when all dynamic windows overlap automatic client ports", async () => {
      mockAutomaticPortRanges.splice(0, 1, {
        first: BindConfigProvider.DefaultSolanaDynamicPortFirst,
        last: MaximumPort
      })
      await expect(BindConfigProvider.findAvailableRange()).rejects.toThrow(
        /no free .*port window/
      )
    })

    it("skips automatic windows before applying the dynamic window search limit", async () => {
      const first = BindConfigProvider.DefaultSolanaDynamicPortFirst,
        size = BindConfigProvider.SolanaDynamicPortRangeSize,
        limit = BindConfigProvider.SolanaDynamicPortRangeSearchLimit
      mockAutomaticPortRanges.splice(0, 1, {
        first,
        last: first + size * limit - 1
      })
      expect((await BindConfigProvider.findAvailableRange()).first).toBe(
        first + size * limit
      )
    })

    it("can find aligned dynamic windows above a customized low client range", async () => {
      mockAutomaticPortRanges.splice(0, 1, { first: 10_000, last: 60_999 })
      const window = await BindConfigProvider.findAvailableRange()
      expect(window.first).toBeGreaterThan(60_999)
      expect(
        (window.first - BindConfigProvider.DefaultSolanaDynamicPortFirst) %
          BindConfigProvider.SolanaDynamicPortRangeSize
      ).toBe(0)
    })

    it("preserves explicit dynamic window pins within the automatic range", async () => {
      const pinned = await BindConfigProvider.findAvailableRange()
      await BindConfigProvider.clearPortLocks()
      mockAutomaticPortRanges.splice(0, 1, pinned)
      expect(
        await BindConfigProvider.pickPortRange(pinned, new Set(), "pinned-test")
      ).toEqual(pinned)
    })
  })

  describe("claimAdHocPorts", () => {
    it("hands each label its own pair, and the SAME pair when it asks again", async () => {
      const bind = await BindConfigProvider.resolve({}, { adHocCount: 2 }),
        first = BindConfigProvider.claimAdHocPorts(bind, "flowprod"),
        second = BindConfigProvider.claimAdHocPorts(bind, "otherprod")
      expect(first).not.toEqual(second)
      // A stop/restart of the same node must rebind where it was, not consume a second slot.
      expect(BindConfigProvider.claimAdHocPorts(bind, "flowprod")).toEqual(
        first
      )
    })

    it("fails naming the count to raise when the pool is exhausted", async () => {
      const bind = await BindConfigProvider.resolve({}, { adHocCount: 1 })
      BindConfigProvider.claimAdHocPorts(bind, "flowprod")
      expect(() =>
        BindConfigProvider.claimAdHocPorts(bind, "otherprod")
      ).toThrow(/ad-hoc port pool exhausted.*adHocCount/s)
    })
  })

  describe("pickPort", () => {
    it.each(["darwin", "linux"] as const)(
      "uses the host-specific TCP probe on %s",
      async platform => {
        const getPort = await import("get-port"),
          system = jest.spyOn(Os, "platform").mockReturnValue(platform)
        try {
          await BindConfigProvider.findAvailable(BindConfigProvider.DefaultKiod)
          const [options] = jest.mocked(getPort.default).mock.lastCall
          if (platform === "darwin") expect(options).not.toHaveProperty("host")
          else expect(options.host).toBe(ListenAllAddress)
        } finally {
          system.mockRestore()
        }
      }
    )

    it("rejects a pinned IPv6-only occupied port", async () => {
      const port = BindConfigProvider.DefaultKiod
      mockIpv6TakenPorts.add(port)
      await expect(
        BindConfigProvider.pickPort(port, null, new Set(), "test")
      ).rejects.toThrow(/pinned but unavailable/)
    })

    it("redraws an IPv6-only occupied preference", async () => {
      const port = BindConfigProvider.DefaultKiod
      mockIpv6TakenPorts.add(port)
      expect(await BindConfigProvider.findAvailable(port)).not.toBe(port)
    })

    it("reports an IPv6-only occupied port as unavailable", async () => {
      const port = BindConfigProvider.DefaultKiod
      mockIpv6TakenPorts.add(port)
      expect(await BindConfigProvider.isPortAvailable(port)).toBe(false)
    })

    it("skips a range with an IPv6-only occupied port", async () => {
      const first = BindConfigProvider.DefaultSolanaDynamicPortFirst
      mockIpv6TakenPorts.add(first)
      const getPort = await import("get-port")
      jest.mocked(getPort.default).mockClear()
      const window = await BindConfigProvider.findAvailableRange()
      expect(window.first).toBe(
        first + BindConfigProvider.SolanaDynamicPortRangeSize
      )
      // Stop probing the rejected window immediately; do not lock its tail.
      expect(getPort.default).toHaveBeenCalledTimes(
        BindConfigProvider.SolanaDynamicPortRangeSize + 1
      )
    })

    it("skips registry claims when scanning the service pool", async () => {
      const claimed = new Set([BindConfigProvider.ServicePortFirst])
      const picked = await BindConfigProvider.pickPort(
        null,
        null,
        claimed,
        "pickPort.test"
      )
      expect(claimed.has(picked)).toBe(false)
      expect(picked).toBe(BindConfigProvider.ServicePortFirst + 1)
    })
  })

  describe("cross-process registry", () => {
    /** A minimal resolved BindConfig whose only interesting claim is `port`. */
    function configClaiming(port: number): BindConfig {
      return {
        kiod: { address: Localhost, port },
        nodeop: {
          address: Localhost,
          ports: {
            bios: { http: port + 1, p2p: port + 2 },
            producers: [],
            batch: [],
            underwriters: [],
            api: [],
            adHoc: []
          }
        },
        anvil: { address: Localhost, port: port + 3 },
        solana: {
          address: Localhost,
          ports: {
            http: port + 4,
            faucet: port + 5,
            gossip: port + 8,
            // Width-1 window keeps the claim minimal (one extra port).
            dynamicRange: { first: port + 7, last: port + 7 }
          }
        },
        debuggingServer: {
          address: Localhost,
          port: port + 6
        }
      }
    }

    /**
     * Write a registry file for `pid` claiming `config`'s ports, recording
     * `executable` as its owner (by default what a reader observes for `pid`).
     */
    function seedRegistration(
      pid: number,
      config: BindConfig,
      executable = processCommandBasename(pid)
    ): string {
      Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
      const file = Path.join(
        BindConfigProvider.registryPath(),
        `${pid}${BindConfigProvider.RegistryFileSuffix}`
      )
      Fs.writeFileSync(
        file,
        BindRegistrationSchemaCodec.serialize({
          executable,
          // configClaiming's minimal layout puts the faucet on the RPC's
          // websocket companion (rpc+1), so allPorts repeats that one port.
          ports: uniq(BindConfigProvider.allPorts(config))
        })
      )
      return file
    }

    /**
     * A LIVE registrant pid this suite owns. The registry honors a live pid's
     * file only while the pid still runs the executable the file records, so
     * the seeded registrations need a pid whose lifetime the suite controls —
     * `process.ppid` is not one (under wrapper chains it is a shell that can
     * exit or be replaced).
     */
    let registrant: ReturnType<typeof spawn>
    beforeAll(() => {
      // The child blocks on its stdin pipe, so it lives EXACTLY as long as
      // this worker: afterAll kills it on the normal path, and if the worker
      // dies any other way the pipe EOF drains its event loop and it exits on
      // its own — no idle-timer lifetime to race the suite, no orphan window.
      // Deliberately NOT unref'd: if the reap below ever fails, jest must
      // report the leaked handle, not hide it.
      registrant = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "ignore", "ignore"]
      })
      expect(registrant.pid).toBeGreaterThan(0)
    })
    afterAll(async () => {
      // Await "close" (exit + stdio teardown), not "exit": the stdin pipe
      // socket and the child handle must be FULLY gone before the worker
      // tears down, or their closing races jest's exit grace (the
      // intermittent "worker failed to exit gracefully" warning).
      const closed = Deferred.useCallback<void>(deferred => {
        if (registrant.exitCode != null || registrant.signalCode != null) {
          deferred.resolve()
          return
        }
        registrant.once("close", () => deferred.resolve())
      }).promise
      registrant.stdin.destroy()
      // Best-effort signal — ESRCH if the child already exited.
      guard(() => process.kill(registrant.pid, ProcessSignalName.SIGKILL))
      await closed
    })

    it("registryPath honors the env override (installed by jest.setup)", () => {
      expect(BindConfigProvider.registryPath()).toBe(
        process.env.WIRE_BIND_REGISTRY_PATH
      )
    })

    it("resolve registers its ports in this process's file, accumulating per resolve", async () => {
      const first = await BindConfigProvider.resolve({}, {})
      const second = await BindConfigProvider.resolve({}, {})
      const registration = BindRegistrationSchemaCodec.deserialize(
        Fs.readFileSync(BindConfigProvider.registryFile())
      )
      expect(registration.executable).toBe(processCommandBasename(process.pid))
      expect(registration.ports).toEqual([
        ...BindConfigProvider.allPorts(first),
        ...BindConfigProvider.allPorts(second)
      ])
      // The second resolve read the first's registration — zero overlap.
      const overlap = BindConfigProvider.allPorts(first).filter(port =>
        BindConfigProvider.allPorts(second).includes(port)
      )
      expect(overlap).toEqual([])
    })

    it("registers through a rename, leaving no temporary file behind", async () => {
      await BindConfigProvider.resolve({}, {})
      expect(
        Fs.readdirSync(BindConfigProvider.registryPath()).filter(fileName =>
          fileName.endsWith(BindConfigProvider.RegistryTemporaryFileSuffix)
        )
      ).toEqual([])
    })

    it("keeps a Darwin fallback until a different executable is confirmed", () => {
      const port = BindConfigProvider.DefaultAnvil,
        file = seedRegistration(registrant.pid, configClaiming(port), "node")
      jest.spyOn(Os, "platform").mockReturnValue("darwin")
      jest
        .spyOn(ChildProcess, "execFileSync")
        .mockReturnValueOnce("S    (node)")
        .mockReturnValueOnce("S    /bin/other")
      expect(BindConfigProvider.readRegistryPortExclusions().has(port)).toBe(
        true
      )
      expect(Fs.existsSync(file)).toBe(true)
      expect(BindConfigProvider.readRegistryPortExclusions().has(port)).toBe(
        false
      )
      expect(Fs.existsSync(file)).toBe(false)
    })

    it("shares one Darwin timeout across the scan and keeps every slow owner's ports", () => {
      let elapsedMs = 0
      const registrations = Array.from({ length: 16 }, (_, index) => {
        const port = BindConfigProvider.DefaultAnvil + index * 10,
          file = seedRegistration(
            process.pid + index + 1,
            configClaiming(port),
            "node"
          )
        return { file, port }
      })
      jest.spyOn(process, "kill").mockReturnValue(true)
      jest.spyOn(Os, "platform").mockReturnValue("darwin")
      jest.spyOn(performance, "now").mockImplementation(() => elapsedMs)
      const query = jest
        .spyOn(ChildProcess, "execFileSync")
        .mockImplementation(() => {
          elapsedMs += 1_500
          throw new Error("slow ps")
        })
      const exclusions = BindConfigProvider.readRegistryPortExclusions()
      expect(query).toHaveBeenCalledTimes(2)
      expect(query).toHaveBeenNthCalledWith(
        1,
        "/bin/ps",
        expect.any(Array),
        expect.objectContaining({ timeout: 2_000 })
      )
      expect(query).toHaveBeenNthCalledWith(
        2,
        "/bin/ps",
        expect.any(Array),
        expect.objectContaining({ timeout: 500 })
      )
      registrations.forEach(({ file, port }) => {
        expect(exclusions.has(port)).toBe(true)
        expect(Fs.existsSync(file)).toBe(true)
      })
    })

    it("reaps a LIVE pid's registration whose recorded executable is not what the pid runs", () => {
      const file = seedRegistration(
        registrant.pid,
        configClaiming(BindConfigProvider.DefaultAnvil - 3),
        `${processCommandBasename(registrant.pid)}-recycled`
      )
      const exclusions = BindConfigProvider.readRegistryPortExclusions()
      expect(exclusions.has(BindConfigProvider.DefaultAnvil)).toBe(false)
      expect(Fs.existsSync(file)).toBe(false) // reaped as a recycled pid
    })

    it("the process's FIRST registration replaces a dead same-pid predecessor's file; later ones merge", async () => {
      await jest.isolateModulesAsync(async () => {
        const { BindConfigProvider: fresh } = await import(
          "@wireio/cluster-tool/config"
        )
        // A file under THIS pid written before this module instance registered
        // anything: a dead process that had the same pid and executable.
        const predecessor = seedRegistration(
          process.pid,
          configClaiming(BindConfigProvider.DefaultAnvil - 3)
        )
        expect(
          fresh.readRegistryPortExclusions().has(BindConfigProvider.DefaultAnvil)
        ).toBe(false) // skipped, not honored
        expect(Fs.existsSync(predecessor)).toBe(true) // and not deleted

        const first = await fresh.resolve({}, {})
        expect(first.anvil.port).toBe(BindConfigProvider.DefaultAnvil)
        const afterFirst = BindRegistrationSchemaCodec.deserialize(
          Fs.readFileSync(fresh.registryFile())
        )
        expect(afterFirst.ports).toEqual(fresh.allPorts(first))

        const second = await fresh.resolve({}, {})
        const afterSecond = BindRegistrationSchemaCodec.deserialize(
          Fs.readFileSync(fresh.registryFile())
        )
        expect(afterSecond.ports).toEqual([
          ...fresh.allPorts(first),
          ...fresh.allPorts(second)
        ])
      })
    })

    it.each(["0", "007", "123abc", "-5", "99999999999999999999"])(
      "reaps a registration whose name %s is not a pid",
      stem => {
        Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
        const file = Path.join(
          BindConfigProvider.registryPath(),
          `${stem}${BindConfigProvider.RegistryFileSuffix}`
        )
        Fs.writeFileSync(
          file,
          BindRegistrationSchemaCodec.serialize({
            executable: processCommandBasename(process.pid),
            ports: [BindConfigProvider.DefaultAnvil]
          })
        )
        const exclusions = BindConfigProvider.readRegistryPortExclusions()
        expect(exclusions.has(BindConfigProvider.DefaultAnvil)).toBe(false)
        expect(Fs.existsSync(file)).toBe(false)
      }
    )

    it("reaps a dead writer's leftover temp file and keeps a live writer's", () => {
      const dead = spawnSync(ExecutableFixture.Success),
        temporarySuffix = `${BindConfigProvider.RegistryFileSuffix}${BindConfigProvider.RegistryTemporaryFileSuffix}`,
        deadFile = Path.join(
          BindConfigProvider.registryPath(),
          `${dead.pid}${temporarySuffix}`
        ),
        liveFile = Path.join(
          BindConfigProvider.registryPath(),
          `${registrant.pid}${temporarySuffix}`
        )
      Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
      Fs.writeFileSync(deadFile, "{")
      Fs.writeFileSync(liveFile, "{")
      BindConfigProvider.readRegistryPortExclusions()
      expect(Fs.existsSync(deadFile)).toBe(false)
      expect(Fs.existsSync(liveFile)).toBe(true)
    })

    it("registrationPid accepts only a positive pid without sign or leading zero", () => {
      const suffix = BindConfigProvider.RegistryFileSuffix
      expect(BindConfigProvider.registrationPid(`42${suffix}`, suffix)).toBe(42)
      expect(
        BindConfigProvider.registrationPid(
          `${BindConfigProvider.MaximumPid}${suffix}`,
          suffix
        )
      ).toBe(BindConfigProvider.MaximumPid)
      expect(
        BindConfigProvider.registrationPid(
          `${BindConfigProvider.MaximumPid + 1}${suffix}`,
          suffix
        )
      ).toBeNull()
      expect(BindConfigProvider.registrationPid(`0${suffix}`, suffix)).toBeNull()
      expect(BindConfigProvider.registrationPid(`42x${suffix}`, suffix)).toBeNull()
    })

    it("treats an empty registry-path override as unset", () => {
      const previous = process.env[BindConfigProvider.RegistryPathEnvVar]
      process.env[BindConfigProvider.RegistryPathEnvVar] = ""
      try {
        expect(BindConfigProvider.registryPath()).toBe(
          Path.join(Os.tmpdir(), BindConfigProvider.RegistryDirectoryName)
        )
      } finally {
        process.env[BindConfigProvider.RegistryPathEnvVar] = previous
      }
    })

    describe("claimResolved", () => {
      it("registers a binding whose ports are free and unregistered", async () => {
        const config = await BindConfigProvider.resolve({}, {})
        Fs.rmSync(BindConfigProvider.registryFile(), { force: true })
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
        expect(
          BindRegistrationSchemaCodec.deserialize(
            Fs.readFileSync(BindConfigProvider.registryFile())
          ).ports
        ).toEqual(expect.arrayContaining(BindConfigProvider.allPorts(config)))
      })

      it("does not count this process's own registration as held elsewhere", async () => {
        const config = await BindConfigProvider.resolve({}, {})
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
      })

      it("refuses a binding another live process has registered", async () => {
        const config = configClaiming(BindConfigProvider.DefaultAnvil - 3)
        seedRegistration(registrant.pid, config)
        expect(await BindConfigProvider.claimResolved(config)).toBe(false)
      })

      it("probes a port the binding lists twice only once", async () => {
        // configClaiming puts the faucet on the RPC's websocket companion, so
        // allPorts lists that port twice; a second probe would hit get-port's
        // in-process lock from the first and refuse a free binding.
        const config = configClaiming(BindConfigProvider.DefaultAnvil - 3),
          ports = BindConfigProvider.allPorts(config)
        expect(new Set(ports).size).toBeLessThan(ports.length)
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
      })

      it("refuses a binding with a port inside the reserved agave band", async () => {
        const config = configClaiming(BindConfigProvider.ReservedAgavePortBand.first)
        expect(await BindConfigProvider.claimResolved(config)).toBe(false)
      })

      it("accepts remote outpost endpoints whose ports sit in the agave band", async () => {
        const resolved = await BindConfigProvider.resolve({}, {})
        Fs.rmSync(BindConfigProvider.registryFile(), { force: true })
        // A complete --bind-config pointing at REMOTE outposts: these hosts and
        // ports are another machine's, never bound or registered here.
        const config: BindConfig = {
          ...resolved,
          anvil: { address: RemoteAnvilAddress, port: RemoteAnvilPort },
          solana: {
            ...resolved.solana,
            address: RemoteSolanaAddress,
            ports: { ...resolved.solana.ports, http: RemoteSolanaRpcPort }
          }
        }
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
      })

      it.each([
        NetworkInterfaceFixture.LocalAddressV4,
        NetworkInterfaceFixture.LocalAddressV6
      ])(
        "refuses a reserved Ethereum port on the local interface %s",
        async address => {
          const resolved = await BindConfigProvider.resolve({}, {}),
            config: BindConfig = {
              ...resolved,
              anvil: { address, port: RemoteAnvilPort }
            }
          expect(await BindConfigProvider.claimResolved(config)).toBe(false)
        }
      )

      it.each([
        NetworkInterfaceFixture.LocalAddressV4,
        NetworkInterfaceFixture.LocalAddressV6
      ])(
        "refuses a reserved Solana port on the local interface %s",
        async address => {
          const resolved = await BindConfigProvider.resolve({}, {}),
            config: BindConfig = {
              ...resolved,
              solana: {
                ...resolved.solana,
                address,
                ports: { ...resolved.solana.ports, http: RemoteSolanaRpcPort }
              }
            }
          expect(await BindConfigProvider.claimResolved(config)).toBe(false)
        }
      )

      it("registers only the locally bound ports, never a remote outpost's", async () => {
        const resolved = await BindConfigProvider.resolve({}, {})
        Fs.rmSync(BindConfigProvider.registryFile(), { force: true })
        const config: BindConfig = {
          ...resolved,
          anvil: { address: RemoteAnvilAddress, port: RemoteAnvilPort },
          solana: {
            ...resolved.solana,
            address: RemoteSolanaAddress,
            ports: { ...resolved.solana.ports, http: RemoteSolanaRpcPort }
          }
        }
        expect(await BindConfigProvider.claimResolved(config)).toBe(true)
        const { ports } = BindRegistrationSchemaCodec.deserialize(
          Fs.readFileSync(BindConfigProvider.registryFile())
        )
        expect(ports).toEqual(BindConfigProvider.locallyBoundPorts(config))
        expect(ports).not.toContain(RemoteAnvilPort)
        expect(ports).not.toContain(RemoteSolanaRpcPort)
      })

      it("refuses a binding with a port that no longer binds", async () => {
        const config = await BindConfigProvider.resolve({}, {})
        allocator.markTaken(config.anvil.port)
        expect(await BindConfigProvider.claimResolved(config)).toBe(false)
      })
    })

    it("fails loudly on a LIVE pid's registration that names no owner executable, keeping it", () => {
      Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
      const file = Path.join(
        BindConfigProvider.registryPath(),
        `${registrant.pid}${BindConfigProvider.RegistryFileSuffix}`
      )
      Fs.writeFileSync(
        file,
        JSON.stringify({
          ports: uniq(
            BindConfigProvider.allPorts(
              configClaiming(BindConfigProvider.DefaultAnvil - 3)
            )
          )
        })
      )
      expect(() => BindConfigProvider.readRegistryPortExclusions()).toThrow(file)
      expect(Fs.existsSync(file)).toBe(true)
    })

    it("never reaps this process's own registration, whatever executable it records", async () => {
      await BindConfigProvider.resolve({}, {})
      const file = BindConfigProvider.registryFile()
      Fs.writeFileSync(
        file,
        BindRegistrationSchemaCodec.serialize({
          executable: `${processCommandBasename(process.pid)}-other`,
          ports: [BindConfigProvider.DefaultAnvil]
        })
      )
      const exclusions = BindConfigProvider.readRegistryPortExclusions()
      expect(exclusions.has(BindConfigProvider.DefaultAnvil)).toBe(true)
      expect(Fs.existsSync(file)).toBe(true)
    })

    it("keeps a LIVE pid's registration whose recorded executable is empty, honoring its ports", () => {
      jest.spyOn(Os, "platform").mockReturnValue("darwin")
      const query = jest.spyOn(ChildProcess, "execFileSync")
      const file = seedRegistration(
        registrant.pid,
        configClaiming(BindConfigProvider.DefaultAnvil - 3),
        ""
      )
      const exclusions = BindConfigProvider.readRegistryPortExclusions()
      expect(query).not.toHaveBeenCalled()
      expect(exclusions.has(BindConfigProvider.DefaultAnvil)).toBe(true)
      expect(Fs.existsSync(file)).toBe(true)
    })

    describe("a LIVE python3 owner whose registration cannot be read", () => {
      /** Darwin reports the Python framework binary, Linux the invocation name. */
      const PythonExecutable = "python3"
      /** How long to wait between checks that the owner has exec'd python3. */
      const ExecPollMs = 20
      /** Checks before giving up on the owner exec'ing python3. */
      const ExecPollAttempts = 250

      /**
       * Wait until `pid` runs `executable` — right after spawn the child can
       * still show the parent's executable until its exec completes.
       *
       * @param pid - The owner's pid.
       * @param executable - The basename to wait for.
       * @param attemptsLeft - Remaining checks.
       */
      async function awaitExecutable(
        pid: number,
        executable: string,
        attemptsLeft = ExecPollAttempts
      ): Promise<void> {
        const observed = processCommandBasename(pid)
        if (
          Os.platform() === "darwin"
            ? /^python(?:3(?:\.\d+)?)?$/i.test(observed)
            : observed === executable
        )
          return
        expect(attemptsLeft).toBeGreaterThan(0)
        await sleep(ExecPollMs)
        return awaitExecutable(pid, executable, attemptsLeft - 1)
      }

      let owner: ReturnType<typeof spawn>
      beforeAll(async () => {
        // Lives exactly as long as its stdin pipe — see `registrant` above.
        owner = spawn(PythonExecutable, ["-c", "import sys; sys.stdin.read()"], {
          stdio: ["pipe", "ignore", "ignore"]
        })
        expect(owner.pid).toBeGreaterThan(0)
        await awaitExecutable(owner.pid, PythonExecutable)
      })
      afterAll(async () => {
        const closed = Deferred.useCallback<void>(deferred => {
          if (owner.exitCode != null || owner.signalCode != null) {
            deferred.resolve()
            return
          }
          owner.once("close", () => deferred.resolve())
        }).promise
        owner.stdin.destroy()
        guard(() => process.kill(owner.pid, ProcessSignalName.SIGKILL))
        await closed
      })

      /** The owner's registration file. */
      function ownerFile(): string {
        Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
        return Path.join(
          BindConfigProvider.registryPath(),
          `${owner.pid}${BindConfigProvider.RegistryFileSuffix}`
        )
      }

      /**
       * `findAvailable(port)` must fail naming the file, never hand out the
       * owner's port, and leave the file in place.
       *
       * @param file - The owner's unreadable registration.
       * @param port - The port the owner holds.
       */
      async function expectRefusedAndKept(file: string, port: number): Promise<void> {
        await BindConfigProvider.clearPortLocks()
        await expect(BindConfigProvider.findAvailable(port)).rejects.toThrow(file)
        expect(Fs.existsSync(file)).toBe(true)
      }

      it("in the old array-of-BindConfigs format", async () => {
        const config = configClaiming(BindConfigProvider.DefaultAnvil - 3),
          file = ownerFile()
        Fs.writeFileSync(file, JSON.stringify([config]))
        await expectRefusedAndKept(file, config.anvil.port)
      })

      it("repeating a port", async () => {
        const port = BindConfigProvider.DefaultAnvil,
          file = ownerFile()
        Fs.writeFileSync(
          file,
          JSON.stringify({ executable: PythonExecutable, ports: [port, port] })
        )
        await expectRefusedAndKept(file, port)
      })

      // root reads a mode-000 file anyway, so the case cannot arise as root.
      const runningAsRoot = process.geteuid?.() === RootUserId
      ;(runningAsRoot ? it.skip : it)("that this process may not read", async () => {
        const port = BindConfigProvider.DefaultAnvil,
          file = ownerFile()
        Fs.writeFileSync(
          file,
          BindRegistrationSchemaCodec.serialize({
            executable: PythonExecutable,
            ports: [port]
          })
        )
        Fs.chmodSync(file, UnreadableFileMode)
        try {
          await expectRefusedAndKept(file, port)
        } finally {
          Fs.chmodSync(file, ReadableFileMode)
        }
      })
    })

    it("resolve excludes a LIVE foreign registration's ports", async () => {
      // configClaiming puts its anvil claim at base+3, so base = DefaultAnvil-3
      // makes the foreign registration claim the anvil default: resolve must
      // fall back to the safe service pool for anvil while other defaults stay.
      seedRegistration(
        registrant.pid,
        configClaiming(BindConfigProvider.DefaultAnvil - 3)
      )
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.anvil.port).not.toBe(BindConfigProvider.DefaultAnvil)
      expect(config.kiod.port).toBe(BindConfigProvider.DefaultKiod)
    })

    it("reaps a DEAD pid's registration instead of honoring it", async () => {
      const dead = spawnSync(ExecutableFixture.Success)
      expect(dead.pid).toBeGreaterThan(0)
      const file = seedRegistration(
        dead.pid,
        configClaiming(BindConfigProvider.DefaultAnvil - 3)
      )
      const exclusions = BindConfigProvider.readRegistryPortExclusions()
      expect(exclusions.has(BindConfigProvider.DefaultAnvil)).toBe(false)
      expect(Fs.existsSync(file)).toBe(false) // reaped
    })

    it("fails loudly on a LIVE pid's registration that is not JSON, keeping it", () => {
      Fs.mkdirSync(BindConfigProvider.registryPath(), { recursive: true })
      const file = Path.join(
        BindConfigProvider.registryPath(),
        `${registrant.pid}${BindConfigProvider.RegistryFileSuffix}`
      )
      Fs.writeFileSync(file, "not json {")
      expect(() => BindConfigProvider.readRegistryPortExclusions()).toThrow(file)
      expect(Fs.existsSync(file)).toBe(true)
    })

    it("findAvailable respects a live registration without writing one", async () => {
      const claimed = 51_777
      seedRegistration(registrant.pid, configClaiming(claimed))
      const port = await BindConfigProvider.findAvailable(claimed)
      expect(port).not.toBe(claimed)
      // reading never registers THIS process
      expect(Fs.existsSync(BindConfigProvider.registryFile())).toBe(false)
    })

    it("redraws when ONLY the WebSocket companion is reserved by a live process", async () => {
      const rpc = await BindConfigProvider.findAvailableSolanaRpc(),
        companion = rpc + BindConfigProvider.SolanaWsPortOffset
      await BindConfigProvider.clearPortLocks()
      seedRegistration(registrant.pid, configClaiming(companion))
      expect(allocator.taken.has(companion)).toBe(false)
      expect(allocator.locked.has(companion)).toBe(false)
      const config = await BindConfigProvider.resolve({}, {})
      expect(config.solana.ports.http).not.toBe(rpc)
      expect(await BindConfigProvider.findAvailableSolanaRpc(rpc)).not.toBe(rpc)
    })
  })
})
