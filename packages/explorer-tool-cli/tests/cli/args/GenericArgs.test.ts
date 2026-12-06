import Fs from "node:fs"
import Path from "node:path"

import {
  applyGenericArgs,
  GenericChainKinds,
  loadInterfaces,
  parseInterfaceFileSpec,
  toGenericOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createInterfaceDirectory, Pool, PoolAbi } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const Other = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
  ProgramId = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS"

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

  it("registers the connection flags", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyGenericArgs(argv)).toBe(argv)
    expect(options.get("chain")).toMatchObject({ demandOption: true, choices: ["EVM", "SVM", "WIRE"] })
    expect(options.get("rpc")).toMatchObject({ type: "string", demandOption: true })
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
