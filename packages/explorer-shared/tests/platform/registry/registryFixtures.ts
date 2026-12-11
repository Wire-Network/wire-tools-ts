import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import type { Idl } from "@coral-xyz/anchor"
import { Keypair } from "@solana/web3.js"
import {
  BindConfigProvider,
  ClusterConfigProvider,
  EthereumOutpostBootstrapper,
  Localhost,
  SolanaFundingTool,
  SolanaOutpostProgramTool,
  WireClient
} from "@wireio/cluster-tool"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { ContractRegistry, EthereumArtifactIndex, InterfaceResolver, type PinnedContractRegistry, type RegisteredContract } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { ethers } from "ethers"

/** A registry over fixed contracts and interfaces, its Ethereum node at {@link FixedRegistry.Endpoint}. */
export class FixedRegistry extends ContractRegistry implements PinnedContractRegistry {
  /**
   * @param contracts - The contracts.
   * @param answeringChains - The chains whose node answers.
   * @param interfaces - The interfaces and labels.
   * @param block - The block the contracts are as of.
   */
  constructor(
    contracts: RegisteredContract[],
    private readonly answeringChains: ChainKind[],
    interfaces = new InterfaceResolver(),
    readonly block = FixedRegistry.Block
  ) {
    super(contracts, interfaces, new Map([[ChainKind.EVM, FixedRegistry.Endpoint]]), new Set(answeringChains))
  }

  /** The same registry as of `block`. */
  at(block: number): FixedRegistry {
    return new FixedRegistry(this.contracts, this.answeringChains, this.interfaces, block)
  }

  /** The node plainly: `the test <chain> node`. */
  describeNode(chain: ChainKind): string {
    return `the test ${ChainKind[chain]} node`
  }
}

export namespace FixedRegistry {
  /** The Ethereum endpoint (a host-only URL nothing dials). */
  export const Endpoint = "https://node.example/rpc"
  /** The block a registry's contracts are as of, unless a test names one. */
  export const Block = 997
}

/** The pool proxy, recorded as `Pool` and `PoolV2`. */
export const PoolAddress = ethers.getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3")
/** The pool proxy's implementation. */
export const PoolImplementation = ethers.getAddress("0xe7f1725e7734ce288f8367e1bb143e90bb3f0512")
/** The pool proxy's implementation before block {@link PoolUpgradeBlock}. */
export const PoolFirstImplementation = ethers.getAddress("0xdc64a140aa3e981100a9beca4e685f962f0cf6c9")
/** The block the pool proxy was upgraded in. */
export const PoolUpgradeBlock = 500
/** The fake Ethereum node's latest block. */
export const LatestBlock = 1_000
/** A library, recorded once. */
export const LibAddress = ethers.getAddress("0x9fe46736679d2d9a65f0992f71272de9f3c7fa6c")
/** A contract the deploy records name but no artifact describes. */
export const TokenAddress = ethers.getAddress("0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9")
/** `PoolV1`'s runtime bytecode. */
export const PoolV1Code = `0x${"60".repeat(40)}`
/** `PoolV2`'s runtime bytecode. */
export const PoolV2Code = `0x${"61".repeat(40)}`
/** The library's runtime bytecode. */
export const LibCode = "0x60"
/** The token code of the cluster's one mock mint. */
export const MintTokenCode = SlugName.from("LIQSOL")

/** A cluster on disk: its configuration and the directories behind it. */
export interface RegistryFixture {
  /** The configuration. */
  config: ClusterConfig
  /** The Solana outpost program id. */
  programId: string
  /** The mock mint. */
  mint: string
  /** Delete every file. */
  cleanup(): void
}

/** A minimal Anchor IDL for `program`. */
export function createIdl(program: string, address: string): Idl {
  return { address, metadata: { name: program, version: "0.1.0", spec: "0.1.0" }, instructions: [] }
}

/** Write `value` as JSON at `file`, creating its directory. */
function writeJson(file: string, value: unknown): void {
  Fs.mkdirSync(Path.dirname(file), { recursive: true })
  Fs.writeFileSync(file, JSON.stringify(value))
}

/** Write a Hardhat artifact for `contractName` under `<ethereumPath>/artifacts/contracts/<subpath>`. */
export function writeArtifact(ethereumPath: string, subpath: string, contractName: string, deployedBytecode: string): string {
  const file = Path.join(ethereumPath, "artifacts", "contracts", subpath, `${contractName}.sol`, `${contractName}.json`)
  writeJson(file, { contractName, abi: ["function owner() view returns (address)"], deployedBytecode })
  return file
}

/**
 * A cluster with Ethereum deploy records and artifacts, the Solana outpost
 * program's keypair and IDL, a mock mint, and endpoints on ports the bind
 * registry issued (nothing listens on them).
 *
 * @returns The fixture.
 */
export async function createRegistryFixture(): Promise<RegistryFixture> {
  const rootPath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-registry-")),
    dataPath = Path.join(rootPath, "data"),
    ethereumPath = Path.join(rootPath, "wire-ethereum"),
    solanaPath = Path.join(rootPath, "wire-solana"),
    program = Keypair.generate(),
    programId = program.publicKey.toBase58(),
    mint = Keypair.generate().publicKey.toBase58(),
    [anvil, solana, bios, producer, debuggingServer, kiod] = [
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil),
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultSolanaRpc),
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp),
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp),
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp),
      await BindConfigProvider.findAvailable(BindConfigProvider.DefaultKiod)
    ],
    config = {
      clusterPath: rootPath,
      dataPath,
      ethereumPath,
      solanaPath,
      externalOutposts: null,
      debuggingServerEnabled: false,
      producerCount: 1,
      executables: { clio: Path.join(rootPath, "bin", "clio") },
      bind: {
        anvil: { address: Localhost, port: anvil },
        solana: { address: Localhost, ports: { http: solana } },
        nodeop: { address: Localhost, ports: { bios: { http: bios }, producers: [{ http: producer }] } },
        kiod: { address: Localhost, port: kiod },
        debuggingServer: { address: Localhost, port: debuggingServer }
      }
    } as unknown as ClusterConfig,
    deploymentsPath = ClusterConfigProvider.ethereumDeploymentsPath(config)
  writeJson(Path.join(deploymentsPath, EthereumOutpostBootstrapper.OutpostAddressesFile), {
    Pool: PoolAddress,
    PoolV2: PoolAddress,
    Lib: LibAddress
  })
  writeJson(Path.join(deploymentsPath, EthereumOutpostBootstrapper.LiqEthAddressesFile), { Token: TokenAddress })
  writeArtifact(ethereumPath, "outpost", "PoolV1", PoolV1Code)
  writeArtifact(ethereumPath, "outpost", "PoolV2", PoolV2Code)
  writeArtifact(ethereumPath, "outpost", "Pool", PoolV1Code)
  writeArtifact(ethereumPath, "libraries", "Lib", LibCode)
  writeJson(SolanaOutpostProgramTool.programKeypairFile(solanaPath), Array.from(program.secretKey))
  writeJson(
    SolanaOutpostProgramTool.programIdlFile(solanaPath),
    createIdl(SolanaOutpostProgramTool.ProgramName, programId)
  )
  writeJson(Path.join(dataPath, SolanaFundingTool.SolMockMintsFilename), [{ code: MintTokenCode, mint, decimals: 9 }])
  return { config, programId, mint, cleanup: () => Fs.rmSync(rootPath, { recursive: true, force: true }) }
}

/** The stubbed Ethereum node reads. */
export interface EthereumNodeStubs {
  /** `eth_blockNumber`. */
  getBlockNumber: jest.SpyInstance
  /** `eth_getStorageAt`. */
  getStorage: jest.SpyInstance
  /** `eth_getCode`. */
  getCode: jest.SpyInstance
}

/**
 * Stub the Ethereum node: the pool is an EIP-1967 proxy of
 * {@link PoolImplementation}, whose code is `PoolV2`'s; before
 * {@link PoolUpgradeBlock} it was one of {@link PoolFirstImplementation}, whose
 * code is `PoolV1`'s. {@link LibAddress} has its library's code; no other
 * address has any. Its latest block is {@link LatestBlock}.
 *
 * @returns The stubs (restored by `jest.restoreAllMocks`).
 */
export function stubEthereumNode(): EthereumNodeStubs {
  const { prototype } = ethers.JsonRpcProvider,
    implementationAt = (block: ethers.BlockTag = PoolUpgradeBlock) =>
      Number(block) < PoolUpgradeBlock ? PoolFirstImplementation : PoolImplementation,
    codes = new Map([
      [PoolImplementation, PoolV2Code],
      [PoolFirstImplementation, PoolV1Code],
      [LibAddress, LibCode]
    ])
  return {
    getBlockNumber: jest.spyOn(prototype, "getBlockNumber").mockResolvedValue(LatestBlock),
    getStorage: jest
      .spyOn(prototype, "getStorage")
      .mockImplementation(async (address, _slot, block) =>
        ethers.getAddress(String(address)) === PoolAddress
          ? ethers.zeroPadValue(implementationAt(block), 32)
          : ethers.ZeroHash
      ),
    getCode: jest
      .spyOn(prototype, "getCode")
      .mockImplementation(async (address, block) => {
        const holder = ethers.getAddress(String(address))
        return [implementationAt(block), LibAddress].includes(holder) ? codes.get(holder) : EthereumArtifactIndex.NoCode
      })
  }
}

/** A `sysio.authex::links` row linking `pubKey` to `username`. */
export function createLink(key: number, username: string, pubKey: string): SysioContracts.SysioAuthexLinksSType {
  return { key, username, chain_kind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_UNKNOWN, pub_key: pubKey }
}

/** A wallet linked to a WIRE account: the key `sysio.authex::links` holds and the address it derives. */
export interface LinkedWallet {
  /** The linked key, as the node spells it (`PUB_EM_…` / `PUB_ED_…`). */
  pubKey: string
  /** The Ethereum address or Solana account the key derives. */
  address: string
}

/** A linked Ethereum wallet: its `PUB_EM_` key (uncompressed hex, as the node spells it) and address. */
export function createEthereumLink(): LinkedWallet {
  const wallet = ethers.Wallet.createRandom()
  return { pubKey: `PUB_EM_${wallet.signingKey.publicKey.slice(2)}`, address: wallet.address }
}

/** A linked Solana wallet: its `PUB_ED_` key and account. */
export function createSolanaLink(): LinkedWallet {
  const account = Keypair.generate().publicKey.toBase58()
  return { pubKey: `PUB_ED_${account}`, address: account }
}

/**
 * Stub the WIRE node's table reads: every `queryAll` returns `links`.
 *
 * @param links - The `sysio.authex::links` rows.
 * @returns The stub, restored by `jest.restoreAllMocks()`.
 */
export function stubWireNode(links: SysioContracts.SysioAuthexLinksSType[] = []): jest.SpyInstance {
  return jest.spyOn(WireClient.prototype, "getAllTableRows").mockResolvedValue(links)
}
