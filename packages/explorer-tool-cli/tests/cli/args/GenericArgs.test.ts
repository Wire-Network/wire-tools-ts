import Fs from "node:fs"
import Path from "node:path"

import { ContractInterface } from "@wireio/explorer-shared"
import {
  applyGenericArgs,
  bindingAddress,
  ExplorerUsageError,
  GenericChainKinds,
  loadInterfaces,
  parseInterfaceFileSpec,
  toGenericOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import {
  createFakeNetworkRegistry,
  createInterfaceDirectory,
  createNetworksFile,
  FakeInterfaceSource,
  Other,
  Pool,
  PoolAbi,
  TestNetworkName,
  type NetworksFileFixture
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const ProgramId = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
  /** {@link Pool} in ICAP form (`ethers.getIcapAddress(Pool)`). */
  PoolIcap = "XE56B6LYTQM6IC1650ZDTNXH76V5G6HTUW3"

describe("GenericArgs", () => {
  let directory: string

  beforeAll(() => {
    directory = createInterfaceDirectory({
      "Pool.json": PoolAbi,
      "Deployed.json": { contractName: "Deployed", address: Other, abi: PoolAbi },
      "program.json": {
        address: ProgramId,
        metadata: { name: "program", version: "0.1.0", spec: "0.1.0" },
        instructions: []
      }
    })
  })

  afterAll(() => {
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  /** A file in the fixture directory. */
  const file = (name: string) => Path.join(directory, name)

  it("registers the connection flags: a node, or a network profile in its place", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyGenericArgs(argv)).toBe(argv)
    expect(options.get("chain")).toMatchObject({ choices: ["EVM", "SVM", "WIRE"] })
    expect(options.get("rpc")).toMatchObject({ type: "string" })
    expect([options.get("chain"), options.get("rpc")].some(option => "demandOption" in option)).toBe(false)
    expect(options.get("network")).toMatchObject({ alias: "n", type: "string" })
    expect(options.has("networks-file")).toBe(true)
    expect(options.get("abi")).toMatchObject({ type: "string", array: true })
    expect(GenericChainKinds).toEqual([ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE])
  })

  it("resolves the chain by name and splits each interface spec", () => {
    expect(
      toGenericOptions({ chain: "WIRE", rpc: "http://node", abi: ["token.abi", "sysio.token=token.abi"] })
    ).toEqual({
      chain: ChainKind.WIRE,
      endpoint: "http://node",
      interfaceFiles: [{ file: "token.abi" }, { file: "token.abi", address: "sysio.token" }]
    })
    expect(toGenericOptions({ chain: "EVM", rpc: "http://node" }).interfaceFiles).toEqual([])
  })

  it("refuses a connection naming neither a whole node nor a profile", () => {
    const message = "name the node with --chain and --rpc, or a network profile with -n <profile>"
    expect(() => toGenericOptions({ chain: "EVM" })).toThrow(ExplorerUsageError)
    expect(() => toGenericOptions({ rpc: "http://node" })).toThrow(message)
    expect(() => toGenericOptions({ network: "", chain: "EVM" })).toThrow(message)
  })

  describe("through a network profile", () => {
    let networks: NetworksFileFixture, environment: NodeJS.ProcessEnv

    beforeEach(() => {
      networks = createNetworksFile()
      environment = { WEX_NETWORKS_FILE: networks.file }
    })
    afterEach(() => Fs.rmSync(networks.directory, { recursive: true, force: true }))

    it("takes the node and the chain from the profile", () => {
      const options = toGenericOptions({ network: TestNetworkName, abi: ["Pool", `${Other}=Pool`] }, environment)
      expect(options).toMatchObject({
        chain: ChainKind.EVM,
        environment,
        interfaceFiles: [{ file: "Pool" }, { file: "Pool", address: Other }]
      })
      expect(options.network.name).toBe(TestNetworkName)
      expect(options.endpoint).toBeUndefined()
      expect(toGenericOptions({ network: TestNetworkName, chain: "EVM" }, environment).chain).toBe(ChainKind.EVM)
    })

    it("refuses --rpc beside a profile, and a chain the profile's deployment is not on", () => {
      expect(() => toGenericOptions({ network: TestNetworkName, rpc: "http://node" }, environment)).toThrow(ExplorerUsageError)
      expect(() => toGenericOptions({ network: TestNetworkName, rpc: "http://node" }, environment)).toThrow(
        "-n <profile> names the node: leave out --rpc"
      )
      expect(() => toGenericOptions({ network: TestNetworkName, chain: "SVM" }, environment)).toThrow(
        "a network profile's deployment is on EVM, not SVM"
      )
    })

    it("refuses a profile the profiles file does not have", () => {
      expect(() => toGenericOptions({ network: "nowhere" }, environment)).toThrow(/no network profile "nowhere"/)
    })
  })

  it("adds the files to a profile's deployment, and takes a value that is no file as a contract or artifact name", () => {
    const registry = createFakeNetworkRegistry(),
      assertInterface = jest.spyOn(registry, "assertInterface"),
      interfaces = loadInterfaces(
        { chain: ChainKind.EVM, interfaceFiles: [{ file: file("Pool.json"), address: Other }, { file: "PoolV2" }] },
        Pool,
        registry
      )
    expect(interfaces).toBe(registry.interfaces)
    expect(interfaces.forAddress(ChainKind.EVM, Other)?.source).toBe(file("Pool.json"))
    expect(interfaces.forAddress(ChainKind.EVM, Pool)).toMatchObject({ name: "PoolV2", source: FakeInterfaceSource })
    expect(assertInterface).toHaveBeenCalledTimes(1)
    expect(assertInterface).toHaveBeenCalledWith("PoolV2")
    expect(() => loadInterfaces({ chain: ChainKind.EVM, interfaceFiles: [{ file: "Nope" }] }, undefined, registry)).toThrow(
      'no contract or compiled artifact named "Nope"'
    )
  })

  it.each([
    ["checksummed", Pool],
    ["without 0x, in lower case", Pool.slice(2).toLowerCase()],
    ["in ICAP form", PoolIcap]
  ])("binds a profile's addressed file at the deployment's address spelled %s, over the deployed interface", (_spelling, address) => {
    const registry = createFakeNetworkRegistry(),
      deployed = ContractInterface.createEVM({ contractName: "PoolV3", abi: PoolAbi }, "deployed", "PoolV3")
    registry.interfaces.add(deployed, Pool)
    const interfaces = loadInterfaces({ chain: ChainKind.EVM, interfaceFiles: [{ file: file("Pool.json"), address }] }, Pool, registry)
    expect(interfaces.forAddress(ChainKind.EVM, Pool)?.source).toBe(file("Pool.json"))
  })

  it("checksums an address to bind through a profile, and leaves it as given without one", () => {
    const registry = createFakeNetworkRegistry()
    expect(bindingAddress(Pool.slice(2).toLowerCase(), registry)).toBe(Pool)
    expect(bindingAddress(PoolIcap, registry)).toBe(Pool)
    expect(bindingAddress("not-an-address", registry)).toBe("not-an-address")
    expect(bindingAddress(Pool.slice(2).toLowerCase())).toBe(Pool.slice(2).toLowerCase())
  })

  it("reads a value naming an existing file as a bare file, even with '='", () => {
    const odd = file("a=b.json")
    Fs.writeFileSync(odd, JSON.stringify(PoolAbi))
    expect(parseInterfaceFileSpec(odd)).toEqual({ file: odd })
    expect(parseInterfaceFileSpec("=x.json")).toEqual({ file: "=x.json" })
  })

  it("binds the first unaddressed file to the address the command reads", () => {
    const interfaces = loadInterfaces(
      {
        chain: ChainKind.EVM,
        endpoint: "http://node",
        interfaceFiles: [{ file: file("Deployed.json") }, { file: file("Pool.json") }, { file: file("Pool.json") }]
      },
      Pool
    )
    expect(interfaces.forAddress(ChainKind.EVM, Pool)?.name).toBe("Pool")
    expect(interfaces.forAddress(ChainKind.EVM, Other)?.name).toBe("Deployed")
    expect(interfaces.ofChain(ChainKind.EVM)).toHaveLength(3)
  })

  it("binds an addressed spec to its address, and leaves files unbound without one", () => {
    const options = {
      chain: ChainKind.EVM,
      endpoint: "http://node",
      interfaceFiles: [{ file: file("Pool.json"), address: Other }]
    }
    expect(loadInterfaces(options, Pool).forAddress(ChainKind.EVM, Other)?.name).toBe("Pool")
    expect(loadInterfaces({ ...options, interfaceFiles: [{ file: file("Pool.json") }] }).addressBook.list()).toEqual([])
  })

  it("refuses an interface of another chain", () => {
    expect(() =>
      loadInterfaces({ chain: ChainKind.EVM, endpoint: "http://node", interfaceFiles: [{ file: file("program.json") }] })
    ).toThrow(/is a SVM interface; the command reads EVM/)
  })
})
