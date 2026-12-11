import Fs from "node:fs"

import { Keypair, PublicKey } from "@solana/web3.js"
import {
  LiqsolPdaSeed,
  Localhost,
  SolanaLiqSyndicationTool,
  SolanaOutpostProgramTool,
  toURL,
  WireClient
} from "@wireio/cluster-tool"
import { ClusterContractDiscovery, EthereumArtifactIndex } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { SysioContracts } from "@wireio/sdk-core"
import { ethers } from "ethers"

import {
  createEthereumLink,
  createLink,
  createRegistryFixture,
  createSolanaLink,
  LibAddress,
  PoolAddress,
  PoolFirstImplementation,
  PoolImplementation,
  PoolUpgradeBlock,
  stubEthereumNode,
  stubWireNode,
  TokenAddress,
  type RegistryFixture
} from "./registryFixtures.js"

describe("ClusterContractDiscovery", () => {
  let fixture: RegistryFixture
  beforeEach(async () => {
    fixture = await createRegistryFixture()
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fixture.cleanup()
  })

  /** Discover `chain` in the fixture cluster, its node answering unless `nodeAnswers` is false. */
  function discover(chain: ChainKind, nodeAnswers = true) {
    return ClusterContractDiscovery.discover(chain, {
      config: fixture.config,
      endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
      nodeAnswers,
      ethereumChainId: 31_337
    })
  }

  describe("labelOf", () => {
    it("drops the version when the records use the base name", () => {
      expect(ClusterContractDiscovery.labelOf(["LiqEthToken", "LiqEthTokenV4"], "LiqEthTokenV4")).toBe("LiqEthToken")
    })

    it("keeps the artifact's or first recorded name otherwise", () => {
      expect(ClusterContractDiscovery.labelOf(["BeaconStateV1"], "BeaconStateV1")).toBe("BeaconStateV1")
      expect(ClusterContractDiscovery.labelOf(["Token", "Accounting"])).toBe("Token")
    })

    it("is always a recorded name, whichever version the code is", () => {
      expect(ClusterContractDiscovery.labelOf(["BeaconStateV1"], "BeaconStateV2")).toBe("BeaconStateV1")
      expect(ClusterContractDiscovery.labelOf(["PoolV2"])).toBe("PoolV2")
    })
  })

  describe("Ethereum", () => {
    it("groups names by address, resolves proxies and picks the artifact matching the implementation's code", async () => {
      stubEthereumNode()
      const { contracts, labels } = await discover(ChainKind.EVM),
        byAddress = new Map(contracts.map(entry => [entry.contract.address, entry]))
      expect(labels).toEqual([{ chain: ChainKind.EVM, address: PoolImplementation, label: "Pool:implementation" }])
      expect(byAddress.get(PoolAddress).contract).toMatchObject({
        chain: ChainKind.EVM,
        label: "Pool",
        aliases: ["PoolV2"],
        interfaceName: "PoolV2",
        implementation: PoolImplementation
      })
      expect(byAddress.get(PoolAddress).contractInterface).toMatchObject({ chain: ChainKind.EVM, name: "Pool" })
      expect(byAddress.get(PoolAddress).versionInterfaces.map(({ name, address }) => [name, address])).toEqual([
        ["PoolV1", undefined],
        ["Pool", undefined]
      ])
      expect(byAddress.get(LibAddress).versionInterfaces).toEqual([])
      expect(byAddress.get(TokenAddress).versionInterfaces).toEqual([])
      expect(byAddress.get(LibAddress).contract).toMatchObject({ label: "Lib", interfaceName: "Lib", aliases: [] })
      expect(byAddress.get(LibAddress).contract.implementation).toBeUndefined()
      expect(byAddress.get(TokenAddress).contract.interfaceName).toBeUndefined()
      expect(byAddress.get(TokenAddress).contractInterface).toBeUndefined()
    })

    it("reads nothing from a node that did not answer the probe, matching artifacts by name", async () => {
      const { getStorage, getCode } = stubEthereumNode(),
        { contracts, labels } = await discover(ChainKind.EVM, false),
        pool = contracts.find(({ contract }) => contract.address === PoolAddress).contract
      expect(getStorage).not.toHaveBeenCalled()
      expect(getCode).not.toHaveBeenCalled()
      expect(pool.interfaceName).toBe("PoolV2")
      expect(pool.implementation).toBeUndefined()
      expect(labels).toEqual([])
    })

    it("matches artifacts by name when an answering node's reads fail", async () => {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getStorage").mockRejectedValue(new Error("connection refused"))
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getCode").mockRejectedValue(new Error("connection refused"))
      const { contracts } = await discover(ChainKind.EVM),
        pool = contracts.find(({ contract }) => contract.address === PoolAddress).contract
      expect(pool.interfaceName).toBe("PoolV2")
      expect(pool.implementation).toBeUndefined()
    })

    it("discovers the addresses of address books given directly, merging their names", async () => {
      stubEthereumNode()
      const { contracts } = await ClusterContractDiscovery.discoverEthereum(
          [{ Pool: PoolAddress }, { PoolV2: PoolAddress, Token: TokenAddress }],
          {
            ethereumPath: fixture.config.ethereumPath,
            endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
            nodeAnswers: true,
            chainId: 31_337
          }
        ),
        pool = contracts.find(({ contract }) => contract.address === PoolAddress).contract
      expect(contracts).toHaveLength(2)
      expect(pool).toMatchObject({ label: "Pool", aliases: ["PoolV2"], interfaceName: "PoolV2", implementation: PoolImplementation })
    })

    it("matches a proxy to the implementation it had at a block, upgraded since or not", async () => {
      stubEthereumNode()
      const poolAt = async (block: number) => {
        const { contracts, labels } = await ClusterContractDiscovery.discoverEthereum([{ Pool: PoolAddress, PoolV2: PoolAddress }], {
          ethereumPath: fixture.config.ethereumPath,
          endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
          nodeAnswers: true,
          chainId: 31_337,
          block
        })
        return { ...contracts[0].contract, implementationLabels: labels.map(({ address }) => address) }
      }
      expect(await poolAt(PoolUpgradeBlock - 1)).toMatchObject({
        label: "Pool",
        interfaceName: "Pool",
        implementation: PoolFirstImplementation,
        implementationLabels: [PoolFirstImplementation]
      })
      expect(await poolAt(PoolUpgradeBlock)).toMatchObject({ interfaceName: "PoolV2", implementation: PoolImplementation })
    })

    it("leaves an address without code unbound: a contract not deployed at the block, or a wallet", async () => {
      const { getStorage, getCode } = stubEthereumNode()
      getStorage.mockResolvedValue(ethers.ZeroHash)
      getCode.mockResolvedValue(EthereumArtifactIndex.NoCode)
      const { contracts, labels } = await ClusterContractDiscovery.discoverEthereum([{ Pool: PoolAddress, PoolV2: PoolAddress }], {
        ethereumPath: fixture.config.ethereumPath,
        endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
        nodeAnswers: true,
        chainId: 31_337,
        block: 1
      })
      expect(contracts).toHaveLength(1)
      expect(contracts[0].contract).toMatchObject({ label: "Pool", aliases: ["PoolV2"], address: PoolAddress })
      expect(contracts[0].contract.interfaceName).toBeUndefined()
      expect(contracts[0].contract.interfaceSource).toBeUndefined()
      expect(contracts[0].contractInterface).toBeUndefined()
      expect(contracts[0].versionInterfaces).toEqual([])
      expect(labels).toEqual([])
    })

    it("matches the code to any compiled version of the name recorded, which may be an earlier or later one", async () => {
      stubEthereumNode()
      const poolNamed = async (name: string, block?: number) =>
        (
          await ClusterContractDiscovery.discoverEthereum([{ [name]: PoolAddress }], {
            ethereumPath: fixture.config.ethereumPath,
            endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
            nodeAnswers: true,
            chainId: 31_337,
            block
          })
        ).contracts[0].contract
      expect(await poolNamed("Pool")).toMatchObject({ label: "Pool", interfaceName: "PoolV2" })
      expect(await poolNamed("PoolV2", PoolUpgradeBlock - 1)).toMatchObject({ label: "PoolV2", interfaceName: "PoolV1", aliases: [] })
      expect(await poolNamed("PoolV3")).toMatchObject({ label: "PoolV3", interfaceName: "PoolV2" })
    })

    it("fails at a block the node cannot read, rather than match a version that may be newer", async () => {
      const { getStorage, getCode } = stubEthereumNode(),
        discoverAt = (block?: number) =>
          ClusterContractDiscovery.discoverEthereum([{ Pool: PoolAddress, PoolV2: PoolAddress }], {
            ethereumPath: fixture.config.ethereumPath,
            endpoint: toURL(fixture.config.bind.anvil.port, Localhost),
            nodeAnswers: true,
            chainId: 31_337,
            block
          })
      getStorage.mockRejectedValue(new Error("historical state is not available"))
      await expect(discoverAt(7)).rejects.toMatchObject({
        message: expect.stringContaining(`${PoolAddress}: proxy slot not readable at block 7`),
        cause: expect.objectContaining({ message: "historical state is not available" })
      })
      getStorage.mockResolvedValue(ethers.ZeroHash)
      getCode.mockRejectedValue(new Error("historical state is not available"))
      await expect(discoverAt(7)).rejects.toThrow(`${PoolAddress}: code not readable at block 7`)
      expect((await discoverAt()).contracts[0].contract.interfaceName).toBe("PoolV2")
    })

    it("labels a proxy's implementation after the proxy", () => {
      expect(ClusterContractDiscovery.ImplementationLabelKind).toBe("implementation")
      expect(ClusterContractDiscovery.implementationLabel("SyndicationPool")).toBe("SyndicationPool:implementation")
    })
  })

  describe("Solana", () => {
    it("finds the built programs with their IDLs and labels PDAs and mints", async () => {
      const { contracts, labels } = await discover(ChainKind.SVM),
        globalState = PublicKey.findProgramAddressSync(
          [Buffer.from(LiqsolPdaSeed.GlobalState)],
          new PublicKey(fixture.programId)
        )[0].toBase58()
      expect(contracts.map(({ contract }) => contract)).toEqual([
        expect.objectContaining({
          chain: ChainKind.SVM,
          label: SolanaOutpostProgramTool.ProgramName,
          address: fixture.programId,
          interfaceName: SolanaOutpostProgramTool.ProgramName
        })
      ])
      expect(contracts[0].contractInterface).toMatchObject({ chain: ChainKind.SVM })
      expect(labels).toEqual(
        expect.arrayContaining([
          { chain: ChainKind.SVM, address: globalState, label: `liqsol_core:${LiqsolPdaSeed.GlobalState}` },
          { chain: ChainKind.SVM, address: fixture.mint, label: `${ClusterContractDiscovery.MintLabelKind}:LIQSOL` }
        ])
      )
    })

    it("labels the outpost's multi-seed accounts as deriveBasePdas derives them, not its programs", () => {
      const { solanaPath } = fixture.config,
        { AnchorProgram } = SolanaOutpostProgramTool
      ;[AnchorProgram.liqsolToken, AnchorProgram.transferHook].forEach(program =>
        Fs.writeFileSync(
          SolanaOutpostProgramTool.programKeypairFile(solanaPath, program),
          JSON.stringify(Array.from(Keypair.generate().secretKey))
        )
      )
      const pdas = SolanaLiqSyndicationTool.deriveBasePdas(solanaPath, new PublicKey(fixture.programId)),
        labels = ClusterContractDiscovery.outpostAccountLabels(solanaPath, fixture.programId),
        addresses = labels.map(({ address }) => address)
      expect(labels).toEqual(
        expect.arrayContaining([
          { chain: ChainKind.SVM, address: pdas.bucketTokenAccount.toBase58(), label: "liqsol_core:bucket_token_account" },
          { chain: ChainKind.SVM, address: pdas.liqsolPoolUserRecord.toBase58(), label: "liqsol_core:liqsol_pool_user_record" },
          { chain: ChainKind.SVM, address: pdas.extraAccountMetaList.toBase58(), label: "liqsol_core:extra_account_meta_list" },
          { chain: ChainKind.SVM, address: pdas.outboundMessageBuffer.toBase58(), label: "liqsol_core:outbound_message_buffer" }
        ])
      )
      expect(labels).toHaveLength(Object.keys(pdas).length - 3)
      expect(addresses).not.toContain(fixture.programId)
      expect(addresses).not.toContain(pdas.liqsolTokenProgram.toBase58())
    })

    it("labels none of the outpost's multi-seed accounts when a program keypair is missing", () => {
      expect(ClusterContractDiscovery.outpostAccountLabels(fixture.config.solanaPath, fixture.programId)).toEqual([])
    })

    it("takes the program id and mints of an external outpost", async () => {
      const external = { solana: { programId: "11111111111111111111111111111111", mints: [] } }
      Object.assign(fixture.config, { externalOutposts: external })
      const { contracts, labels } = await discover(ChainKind.SVM)
      expect(contracts[0].contract.address).toBe(external.solana.programId)
      expect(labels.some(({ address }) => address === fixture.mint)).toBe(false)
    })
  })

  describe("WIRE", () => {
    it("lists the system contract accounts, one per account", async () => {
      const { contracts } = await discover(ChainKind.WIRE),
        accounts = contracts.map(({ contract }) => contract)
      expect(accounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ address: "sysio", aliases: expect.arrayContaining(["bios", "system"]) }),
          expect.objectContaining({ address: "sysio.msgch", label: "sysio.msgch", aliases: ["msgch"] })
        ])
      )
      expect(new Set(accounts.map(({ address }) => address)).size).toBe(accounts.length)
      expect(accounts.every(({ interfaceSource }) => interfaceSource === ClusterContractDiscovery.WireInterfaceSource)).toBe(true)
    })
  })

  describe("readLinkedWallets", () => {
    it("labels each linked Ethereum address and Solana account with its WIRE account, lowest link key first", async () => {
      const ethereum = createEthereumLink(),
        solana = createSolanaLink(),
        stub = stubWireNode([
          createLink(7, "late.owner", ethereum.pubKey),
          createLink(3, "batchop.a", ethereum.pubKey),
          createLink(5, "batchop.a", solana.pubKey)
        ])
      expect(await ClusterContractDiscovery.readLinkedWallets(fixture.config)).toEqual([
        { chain: ChainKind.EVM, address: ethereum.address, label: "batchop.a" },
        { chain: ChainKind.SVM, address: solana.address, label: "batchop.a" },
        { chain: ChainKind.EVM, address: ethereum.address, label: "late.owner" }
      ])
      expect(stub).toHaveBeenCalledWith(expect.objectContaining({ account: "sysio.authex", scope: "sysio.authex", table: "links" }))
    })

    it("skips a key that is not an external wallet's", async () => {
      const solana = createSolanaLink()
      stubWireNode([createLink(1, "producer", "PUB_K1_not-a-wallet"), createLink(2, "holder", solana.pubKey)])
      expect(await ClusterContractDiscovery.readLinkedWallets(fixture.config)).toEqual([
        { chain: ChainKind.SVM, address: solana.address, label: "holder" }
      ])
    })

    it("labels nothing when the WIRE node does not answer", async () => {
      jest.spyOn(WireClient.prototype, "getAllTableRows").mockRejectedValue(new Error("connection refused"))
      expect(await ClusterContractDiscovery.readLinkedWallets(fixture.config)).toEqual([])
    })
  })

  describe("linkedChain", () => {
    it("maps an external wallet's chain kind to the chain", () => {
      const { SysioAuthexChainkind } = SysioContracts
      expect(ClusterContractDiscovery.linkedChain(SysioAuthexChainkind.CHAIN_KIND_EVM)).toBe(ChainKind.EVM)
      expect(ClusterContractDiscovery.linkedChain(SysioAuthexChainkind.CHAIN_KIND_SVM)).toBe(ChainKind.SVM)
      expect(() => ClusterContractDiscovery.linkedChain(SysioAuthexChainkind.CHAIN_KIND_WIRE)).toThrow(
        "no external wallet chain for CHAIN_KIND_WIRE"
      )
    })
  })

  it("rejects a chain it cannot discover", async () => {
    await expect(discover(ChainKind.UNKNOWN)).rejects.toThrow("no discovery for chain kind")
  })
})
