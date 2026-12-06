import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { ContractInterface } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ABI } from "@wireio/sdk-core"
import { NestedError } from "@wireio/shared"

const EthereumAbi = ["function epoch() view returns (uint32)", "event Ping(uint256 value)"],
  EthereumAddress = "0x5fbdb2315678afecb367f032d93f642f64180aa3",
  SolanaIdl = {
    address: "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
    metadata: { name: "counter", version: "0.1.0", spec: "0.1.0" },
    instructions: []
  },
  WireAbi = {
    version: "sysio::abi/1.2",
    structs: [{ name: "hi", base: "", fields: [{ name: "user", type: "name" }] }],
    actions: [{ name: "hi", type: "hi", ricardian_contract: "" }],
    tables: []
  }

describe("ContractInterface", () => {
  let directory: string

  beforeAll(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-interface-"))
  })

  afterAll(() => {
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  describe("parse", () => {
    it("reads a bare Ethereum ABI, named by the fallback", () => {
      const parsed = ContractInterface.parse(EthereumAbi, "a.json", "Pinger")
      expect(parsed).toMatchObject({ chain: ChainKind.EVM, name: "Pinger", source: "a.json" })
      expect(parsed.address).toBeUndefined()
      expect(parsed.chain === ChainKind.EVM && parsed.abi.getFunction("epoch")?.name).toBe("epoch")
    })

    it("reads a deployment artifact's name and address", () => {
      expect(
        ContractInterface.parse(
          { contractName: "OPPInbound", address: EthereumAddress, abi: EthereumAbi },
          "OPPInbound.json",
          "fallback"
        )
      ).toMatchObject({ chain: ChainKind.EVM, name: "OPPInbound", address: EthereumAddress })
    })

    it("reads an Anchor IDL with its program id and name", () => {
      expect(ContractInterface.parse(SolanaIdl, "idl.json", "fallback")).toMatchObject({
        chain: ChainKind.SVM,
        name: "counter",
        address: SolanaIdl.address,
        idl: SolanaIdl
      })
    })

    it("names an IDL without metadata by the fallback", () => {
      const { metadata: _metadata, ...anonymous } = SolanaIdl
      expect(ContractInterface.parse(anonymous, "idl.json", "fallback").name).toBe("fallback")
    })

    it("reads a WIRE ABI", () => {
      const parsed = ContractInterface.parse(WireAbi, "sysio.hello.abi", "sysio.hello")
      expect(parsed).toMatchObject({ chain: ChainKind.WIRE, name: "sysio.hello" })
      expect(parsed.chain === ChainKind.WIRE && parsed.abi.getActionType("hi")).toBe("hi")
    })

    it("refuses JSON that is none of the three", () => {
      expect(() => ContractInterface.parse({ hello: 1 }, "x.json", "x")).toThrow(
        /x.json is not an Ethereum ABI, an Anchor IDL or a WIRE ABI/
      )
    })
  })

  describe("load", () => {
    it("reads an interface file, named after the file", () => {
      const file = Path.join(directory, "sysio.hello.abi")
      Fs.writeFileSync(file, JSON.stringify(WireAbi))
      expect(ContractInterface.load(file)).toMatchObject({
        chain: ChainKind.WIRE,
        name: "sysio.hello",
        source: file
      })
    })

    it("fails with the cause when the file cannot be read", () => {
      const file = Path.join(directory, "missing.json")
      expect(() => ContractInterface.load(file)).toThrow(NestedError)
      expect(() => ContractInterface.load(file)).toThrow(/cannot read the interface file/)
    })

    it("fails with the cause when the file is not JSON", () => {
      const file = Path.join(directory, "broken.json")
      Fs.writeFileSync(file, "{ not json")
      expect(() => ContractInterface.load(file)).toThrow(/the interface file is not JSON/)
    })
  })

  describe("create", () => {
    it("binds a WIRE ABI to an account", () => {
      expect(ContractInterface.createWIRE(ABI.from(WireAbi), "chain", "sysio.hello", "sysio.hello")).toMatchObject({
        chain: ChainKind.WIRE,
        name: "sysio.hello",
        address: "sysio.hello",
        source: "chain"
      })
    })

    it("builds an ethers Interface from an artifact", () => {
      const created = ContractInterface.createEVM({ abi: EthereumAbi }, "inline", "Pinger")
      expect(created.abi.getEvent("Ping")?.name).toBe("Ping")
    })

    it("keeps the IDL of a Solana program", () => {
      expect(ContractInterface.createSVM(SolanaIdl, "inline", "x").idl).toBe(SolanaIdl)
    })
  })

  describe("nameFromFile", () => {
    it("drops the directory and a known extension", () => {
      expect(ContractInterface.nameFromFile("/a/b/OPPInbound.json")).toBe("OPPInbound")
      expect(ContractInterface.nameFromFile("sysio.msgch.abi")).toBe("sysio.msgch")
    })

    it("keeps a name without a known extension", () => {
      expect(ContractInterface.nameFromFile("contract.txt")).toBe("contract.txt")
      expect(ContractInterface.InterfaceFileExtensions).toEqual([".json", ".abi"])
    })
  })
})

describe("ContractInterface.representableAbi", () => {
  const Valid = { type: "function", name: "owner", inputs: [], outputs: [{ type: "address", name: "" }], stateMutability: "view" },
    LibraryOnly = { type: "function", name: "cursor", inputs: [{ type: "IStakingModule", name: "module" }], outputs: [], stateMutability: "view" }

  it("leaves out the fragments ethers cannot represent", () => {
    expect(ContractInterface.representableAbi([Valid, LibraryOnly], "StakingLib")).toEqual([Valid])
  })

  it("keeps a human-readable ABI string as it is", () => {
    expect(ContractInterface.representableAbi("function owner() view returns (address)", "Owned")).toBe(
      "function owner() view returns (address)"
    )
  })

  it("builds interfaces from library artifacts without the unrepresentable fragments", () => {
    const { abi } = ContractInterface.createEVM({ abi: [Valid, LibraryOnly] }, "StakingLib.json", "StakingLib")
    expect(abi.fragments).toHaveLength(1)
    expect(abi.getFunction("owner")).not.toBeNull()
  })
})
