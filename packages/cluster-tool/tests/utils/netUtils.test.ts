import { jest } from "@jest/globals"
import Dgram from "node:dgram"
import Os from "node:os"
import { BindConfigProvider } from "@wireio/cluster-tool/config"
import {
  BindConfigPortProtocol,
  MaximumPort,
  MinimumPort
} from "@wireio/cluster-tool-shared"
import { Deferred } from "@wireio/shared"
import {
  assertEndpoint,
  EndpointPattern,
  filterSocketLinesByLocalPort,
  isLocalAddress,
  isUdpPortFree,
  ListenAllAddress,
  ListenAllAddressV6,
  LocalhostV6,
  Localhost,
  toAddress,
  toDialAddress,
  toURL,
  URLScheme
} from "@wireio/cluster-tool/utils"
import { NetworkInterfaceFixture } from "../fixtures/NetworkInterfaceFixture.js"

const { RemoteAddressV4, RemoteAddressV6 } = NetworkInterfaceFixture

describe("netUtils", () => {
  it("does not re-export the port bounds (they come from @wireio/cluster-tool-shared)", async () => {
    const netUtils = await import("@wireio/cluster-tool/utils/netUtils")
    expect("MinimumPort" in netUtils).toBe(false)
    expect("MaximumPort" in netUtils).toBe(false)
  })

  describe("isLocalAddress", () => {
    beforeEach(() => {
      jest
        .spyOn(Os, "networkInterfaces")
        .mockReturnValue(NetworkInterfaceFixture.Interfaces)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it.each([
      ListenAllAddress,
      ListenAllAddressV6,
      "::0",
      "0:0:0:0:0:0:0:0",
      "::ffff:0.0.0.0",
      Localhost,
      "127.1.2.3",
      LocalhostV6,
      "0:0:0:0:0:0:0:1"
    ])("is true for the wildcard or loopback spelling %s", address =>
      expect(isLocalAddress(address)).toBe(true)
    )

    // Fails closed: this host cannot tell which machine a name means.
    it.each(["localhost", "rpc.testnet.example", ""])(
      "is true for the non-literal %p",
      address => expect(isLocalAddress(address)).toBe(true)
    )

    it.each([
      NetworkInterfaceFixture.LocalAddressV4,
      NetworkInterfaceFixture.LocalAddressV6
    ])("is true for the local interface address %s", address => {
      expect(isLocalAddress(address)).toBe(true)
    })

    it("ignores an IPv6 zone suffix when matching an interface address", () => {
      expect(
        isLocalAddress(
          `${NetworkInterfaceFixture.LocalAddressV6}%${NetworkInterfaceFixture.InterfaceName}`
        )
      ).toBe(true)
    })

    it.each([RemoteAddressV4, RemoteAddressV6])(
      "is true for %s when this host's interfaces cannot be listed",
      address => {
        jest.spyOn(Os, "networkInterfaces").mockImplementation(() => {
          throw new Error("interfaces unavailable")
        })
        expect(isLocalAddress(address)).toBe(true)
      }
    )

    it("classifies literal addresses when no interfaces are reported", () => {
      jest.spyOn(Os, "networkInterfaces").mockReturnValue({})
      expect(isLocalAddress(Localhost)).toBe(true)
      expect(isLocalAddress(LocalhostV6)).toBe(true)
      expect(isLocalAddress(RemoteAddressV4)).toBe(false)
      expect(isLocalAddress(RemoteAddressV6)).toBe(false)
    })

    it.each([RemoteAddressV4, RemoteAddressV6, `${RemoteAddressV6}%eth0`])(
      "is false for the remote IP literal %s",
      address => expect(isLocalAddress(address)).toBe(false)
    )
  })

  it("exposes the loopback and bind-all address constants", () => {
    expect(Localhost).toBe("127.0.0.1")
    expect(ListenAllAddress).toBe("0.0.0.0")
  })

  describe("toAddress", () => {
    it("defaults to loopback", () => {
      expect(toAddress(8888)).toBe("127.0.0.1:8888")
    })
    it("accepts an explicit address", () => {
      expect(toAddress(9876, ListenAllAddress)).toBe("0.0.0.0:9876")
    })
  })

  describe("toURL", () => {
    it("builds an http URL by default", () => {
      expect(toURL(8888)).toBe("http://127.0.0.1:8888")
    })
    it("accepts a scheme and address", () => {
      expect(toURL(8899, Localhost, URLScheme.ws)).toBe("ws://127.0.0.1:8899")
    })
  })

  describe("isUdpPortFree", () => {
    it("is false while a UDP socket holds the port, true after release", async () => {
      const port = await BindConfigProvider.findAvailable(
        BindConfigProvider.DefaultSolanaGossip,
        BindConfigPortProtocol.udp
      )
      const holder = Dgram.createSocket("udp4")
      try {
        await Deferred.useCallback<void>(deferred => {
          holder.once("error", error => deferred.reject(error))
          holder.bind(port, () => deferred.resolve())
        }).promise
        expect(await isUdpPortFree(port)).toBe(false)
      } finally {
        await Deferred.useCallback<void>(deferred =>
          holder.close(() => deferred.resolve())
        ).promise
      }
      expect(await isUdpPortFree(port)).toBe(true)
    })
  })

  describe("filterSocketLinesByLocalPort", () => {
    const SsOutput = [
      "Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process",
      'udp   UNCONN 0      0            0.0.0.0:8000       0.0.0.0:*     users:(("solana-test-val",pid=4242,fd=17))',
      'tcp   LISTEN 0      511             [::]:8899          [::]:*     users:(("solana-test-val",pid=4242,fd=33))',
      'tcp   LISTEN 0      128        127.0.0.1:9999       0.0.0.0:*     users:(("unrelated",pid=1,fd=3))'
    ].join("\n")

    it("keeps only lines whose LOCAL port matches, across v4/v6 forms", () => {
      const lines = filterSocketLinesByLocalPort(
        SsOutput,
        new Set([8000, 8899])
      )
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain("0.0.0.0:8000")
      expect(lines[1]).toContain("[::]:8899")
    })

    it("keeps Darwin TCP and UDP owners only for the local endpoint", async () => {
      const local = await BindConfigProvider.findAvailable(
          BindConfigProvider.DefaultKiod
        ),
        peer = await BindConfigProvider.findAvailable(
          BindConfigProvider.DefaultAnvil
        ),
        tcp = `node 51 user 12u IPv6 device 0t0 TCP [::1]:${local}->[::1]:${peer} (ESTABLISHED)`,
        udp = `validator 52 user 13u IPv4 device 0t0 UDP *:${local}`,
        remote = `client 53 user 14u IPv4 device 0t0 TCP 127.0.0.1:${peer}->127.0.0.1:${local}`
      expect(
        filterSocketLinesByLocalPort(
          [tcp, udp, remote].join("\n"),
          new Set([local])
        )
      ).toEqual([tcp, udp])
    })

    it("matches nothing for ports absent from the output (header never matches)", () => {
      expect(
        filterSocketLinesByLocalPort(SsOutput, new Set([12000]))
      ).toHaveLength(0)
      expect(filterSocketLinesByLocalPort(SsOutput, new Set())).toHaveLength(0)
    })
  })

  describe("toDialAddress", () => {
    it("maps the listen wildcard (0.0.0.0) to loopback", () => {
      expect(toDialAddress(ListenAllAddress)).toBe(Localhost)
    })
    it("maps an empty address to loopback", () => {
      expect(toDialAddress("")).toBe(Localhost)
    })
    it("passes loopback through verbatim", () => {
      expect(toDialAddress(Localhost)).toBe(Localhost)
    })
    it("passes a remote / LAN / hostname address through verbatim", () => {
      expect(toDialAddress("10.0.0.5")).toBe("10.0.0.5")
      expect(toDialAddress("rpc.testnet.example")).toBe("rpc.testnet.example")
    })
  })

  describe("assertEndpoint", () => {
    it("pins the port bounds it enforces", () => {
      expect(MinimumPort).toBe(1)
      expect(MaximumPort).toBe(65_535)
    })

    it.each([
      "127.0.0.1:8888",
      "0.0.0.0:9876",
      "10.0.0.1:80",
      "host:8888",
      "rpc.testnet.example:443",
      "peer-a.example:9876",
      "under_score.host:1",
      "[::1]:8888",
      "[fe80::1]:65535"
    ])("accepts the scheme-less endpoint %s", endpoint => {
      expect(() => assertEndpoint(endpoint, "field")).not.toThrow()
      expect(EndpointPattern.test(endpoint)).toBe(true)
    })

    it("accepts what toAddress builds, for both address families", () => {
      // The producer and the validator must agree by construction.
      expect(() => assertEndpoint(toAddress(8888), "field")).not.toThrow()
      expect(() =>
        assertEndpoint(toAddress(8888, "::1"), "field")
      ).not.toThrow()
    })

    it("REJECTS a URL — the host group excludes the scheme separators", () => {
      // A permissive `\S+` host accepted `http://host` as a "host"; nodeop
      // takes only the scheme-less form, so a URL has to fail HERE rather than
      // at daemon startup on the deploy host.
      expect(() => assertEndpoint("http://host:8888", "field")).toThrow(
        /field must be <address>:<port>/
      )
      expect(EndpointPattern.test("http://host:8888")).toBe(false)
      expect(() => assertEndpoint("ws://10.0.0.1:8899", "field")).toThrow(
        /field must be <address>:<port>/
      )
      expect(() => assertEndpoint(toURL(8888, Localhost), "field")).toThrow(
        /field must be <address>:<port>/
      )
    })

    it.each([
      "host",
      "host:",
      ":8888",
      "host:not-a-port",
      "host:123456",
      "ho st:8888",
      "host/path:8888",
      "::1:8888"
    ])("REJECTS the malformed endpoint %s", endpoint => {
      expect(() => assertEndpoint(endpoint, "field")).toThrow(
        /field must be <address>:<port>/
      )
    })

    it("REJECTS a port outside the bounds, naming them", () => {
      expect(() => assertEndpoint("host:0", "field")).toThrow(
        /field port must be 1–65535 — got 0/
      )
      expect(() => assertEndpoint("host:99999", "field")).toThrow(
        /field port must be/
      )
      // The shape allows 5 digits, so the RANGE check is what stops 65536.
      expect(EndpointPattern.test("host:65536")).toBe(true)
      expect(() => assertEndpoint("host:65536", "field")).toThrow(
        /field port must be/
      )
    })

    it("names the caller's label verbatim in every message", () => {
      expect(() =>
        assertEndpoint("nope", "ApiNodeConfig: p2pPeerAddresses[1]")
      ).toThrow(/ApiNodeConfig: p2pPeerAddresses\[1\] must be/)
    })
  })
})
