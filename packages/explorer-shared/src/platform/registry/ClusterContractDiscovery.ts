import Fs from "node:fs"
import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import { PublicKey } from "@solana/web3.js"
import {
  ClusterBuildContext,
  ClusterConfigProvider,
  EthereumOutpostBootstrapper,
  LiqsolPdaSeed,
  SolanaFundingTool,
  SolanaLiqSyndicationTool,
  SolanaOutpostProgramTool
} from "@wireio/cluster-tool"
import type { ClusterConfig, SolanaMintRecord } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { contracts as sdkContracts, SlugName, SysioContracts } from "@wireio/sdk-core"
import { getLogger, NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { groupBy, snakeCase, sortBy, uniq } from "lodash"
import { match } from "ts-pattern"

import { EthereumProvider } from "../../clients/index.js"
import { AddressBook, ContractInterface, type AddressBookEntry } from "../../interfaces/index.js"
import type { RegisteredContract } from "../../model/index.js"
import { mapConcurrent, UnlimitedConcurrency } from "../../utils/index.js"
import { EthereumArtifactIndex } from "./EthereumArtifactIndex.js"

const log = getLogger(__filename),
  { SysioAuthexChainkind, SysioContractAccount, SysioContractName } = SysioContracts

/**
 * Finds a cluster's own contracts on one chain, from the records the cluster
 * build leaves: Ethereum deploy address files and Hardhat artifacts, the
 * Solana programs and IDLs of the wire-solana build, and the WIRE system
 * contract accounts. One entry point, one private backend per chain.
 */
export namespace ClusterContractDiscovery {
  /** What discovery reads: the cluster's configuration and the chain's node. */
  export interface Context {
    /** The cluster's configuration. */
    config: ClusterConfig
    /** The chain's RPC endpoint (read for Ethereum proxy implementations). */
    endpoint: string
    /**
     * Whether the chain's node answered the registry's probe. When it did not,
     * nothing is read from it: no Ethereum proxy is resolved, and each address
     * is matched to an artifact by name.
     */
    nodeAnswers: boolean
    /** Ethereum: the chain id (no network detection on a node that may be down). */
    ethereumChainId?: number
  }

  /** One contract and the interface that decodes it, when one was found. */
  export interface DiscoveredContract {
    /** The contract. */
    contract: RegisteredContract
    /** Its interface. */
    contractInterface?: ContractInterface
    /**
     * The other compiled versions of its interface (an upgraded proxy's earlier
     * implementations), searched by selector and topic only, so calls and
     * events from before an upgrade still decode.
     */
    versionInterfaces?: ContractInterface[]
  }

  /** A chain's contracts, and labels for its other well-known addresses. */
  export interface ChainContracts {
    /** The contracts. */
    contracts: DiscoveredContract[]
    /** Labels for addresses that are not contracts themselves (proxy implementations, Solana PDAs and mints). */
    labels: AddressBookEntry[]
  }

  /** The EIP-1967 storage slot of a proxy's implementation address. */
  export const ImplementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
  /** The deploy address files, in the cluster's Ethereum deployments directory. */
  export const EthereumAddressFiles = [
    EthereumOutpostBootstrapper.OutpostAddressesFile,
    EthereumOutpostBootstrapper.LiqEthAddressesFile
  ] as const
  /** Where a WIRE contract's ABI comes from. */
  export const WireInterfaceSource = "node (get_raw_abi)"
  /** What a mint's label says it is: `mint:<token code>`. */
  export const MintLabelKind = "mint"
  /** What a proxy implementation's label says it is: `<proxy label>:implementation`. */
  export const ImplementationLabelKind = "implementation"

  /**
   * A chain's contracts.
   *
   * @param chain - `EVM`, `SVM` or `WIRE`.
   * @param context - The cluster and the chain's endpoint.
   * @returns The contracts and labels.
   * @throws For any other chain.
   */
  export async function discover(chain: ChainKind, context: Context): Promise<ChainContracts> {
    return match(chain)
      .with(ChainKind.EVM, () => discoverEVM(context))
      .with(ChainKind.SVM, async () => discoverSVM(context))
      .with(ChainKind.WIRE, async () => discoverWIRE())
      .otherwise(() => {
        throw new Error(`ClusterContractDiscovery: no discovery for chain kind ${ChainKind[chain] ?? chain}`)
      })
  }

  /** What Ethereum discovery reads: the compiled artifacts, and the node the contracts run on. */
  export interface EthereumContext {
    /** The wire-ethereum checkout whose compiled artifacts decode the contracts. */
    ethereumPath: string
    /** The node's RPC endpoint (read for proxy implementations and code). */
    endpoint: string
    /**
     * Whether the node answered. When it did not, nothing is read from it: no
     * proxy is resolved, and each address is matched to an artifact by name.
     */
    nodeAnswers: boolean
    /** The chain id (no network detection on a node that may be down). */
    chainId?: number
    /**
     * The block the contracts are read at (default the latest): a proxy upgraded
     * since is matched to the implementation it had then, and a node that cannot
     * read the block fails the discovery.
     */
    block?: number
    /** The most addresses read at once (a whole number, at least 1; default all of them). */
    concurrency?: number
  }

  /** A deploy's address book (`liqeth-addrs-<network>.json`): contract name → address. */
  export type EthereumAddressBook = Readonly<Record<string, string>>

  /**
   * Ethereum: the cluster's deploy records (`outpost-addrs.json`,
   * `liqeth-addrs.json` in its deployments directory), through
   * {@link discoverEthereum}.
   */
  async function discoverEVM(context: Context): Promise<ChainContracts> {
    const { config, endpoint, ethereumChainId, nodeAnswers } = context,
      deploymentsPath = ClusterConfigProvider.ethereumDeploymentsPath(config),
      addressBooks = EthereumAddressFiles.map(file => Path.join(deploymentsPath, file))
        .filter(file => Fs.existsSync(file))
        .map(file => JSON.parse(Fs.readFileSync(file, "utf8")) as EthereumAddressBook)
    return discoverEthereum(addressBooks, { ethereumPath: config.ethereumPath, endpoint, nodeAnswers, chainId: ethereumChainId })
  }

  /**
   * Ethereum: every address the address books name, grouped (one address
   * carries every name it was deployed or upgraded under), with the artifact
   * that matches the code behind it, and a label for each proxy's
   * implementation.
   *
   * @param addressBooks - The deploy's address books.
   * @param context - The artifacts and the node.
   * @returns The contracts and implementation labels.
   */
  export async function discoverEthereum(addressBooks: EthereumAddressBook[], context: EthereumContext): Promise<ChainContracts> {
    const { ethereumPath, endpoint, chainId, nodeAnswers, block, concurrency = UnlimitedConcurrency } = context,
      named = addressBooks.flatMap(addressBook => Object.entries(addressBook)),
      byAddress = groupBy(named, ([, address]) => address.toLowerCase()),
      artifacts = EthereumArtifactIndex.load(ethereumPath),
      provider = nodeAnswers
        ? new EthereumProvider(endpoint, { chainId })
        : undefined
    try {
      const contracts = await mapConcurrent(Object.values(byAddress), concurrency, entries =>
        discoverEthereumAddress(
          provider,
          artifacts,
          entries[0][1],
          uniq(entries.map(([name]) => name)),
          block
        )
      )
      return {
        contracts,
        labels: contracts
          .map(({ contract }) => contract)
          .filter(contract => contract.implementation != null)
          .map(contract => ({
            chain: ChainKind.EVM,
            address: contract.implementation,
            label: implementationLabel(contract.label)
          }))
      }
    } finally {
      provider?.destroy()
    }
  }

  /**
   * The label of a proxy's implementation.
   *
   * @param proxyLabel - The proxy's label.
   * @returns `<proxy label>:implementation`.
   */
  export function implementationLabel(proxyLabel: string): string {
    return AddressBook.joinLabel(proxyLabel, ImplementationLabelKind)
  }

  /**
   * One Ethereum address: its proxy implementation, the artifact matching its
   * code at a block, and its label. The code may be any compiled version of a
   * name recorded for it, whichever one the records name; an address without
   * code then (not deployed yet, or a wallet) has no interface. Without a node
   * (`provider` absent) no proxy is resolved and the artifact is matched by
   * name.
   */
  async function discoverEthereumAddress(
    provider: ethers.JsonRpcProvider,
    artifacts: EthereumArtifactIndex,
    address: string,
    names: string[],
    block: number
  ): Promise<DiscoveredContract> {
    const implementation = provider == null ? undefined : await readImplementation(provider, address, block),
      code = provider == null ? undefined : await readCode(provider, implementation ?? address, block),
      artifact = EthereumArtifactIndex.choose(
        names.filter(name => artifacts.has(name)).map(name => artifacts.get(name)),
        code,
        names.flatMap(name => artifacts.versions(name))
      ),
      label = labelOf(names, artifact?.contractName),
      contract: RegisteredContract = {
        chain: ChainKind.EVM,
        label,
        address: ethers.getAddress(address.toLowerCase()),
        aliases: names.filter(name => name !== label),
        interfaceName: artifact?.contractName,
        interfaceSource: artifact?.file,
        implementation
      }
    return {
      contract,
      contractInterface:
        artifact == null
          ? undefined
          : ContractInterface.createEVM({ contractName: label, abi: artifact.abi }, artifact.file, label),
      versionInterfaces:
        artifact == null
          ? []
          : artifacts
              .versions(artifact.contractName)
              .filter(version => version.contractName !== artifact.contractName)
              .map(version =>
                ContractInterface.createEVM(
                  { contractName: version.contractName, abi: version.abi },
                  version.file,
                  version.contractName
                )
              )
    }
  }

  /**
   * The name shown for an address: its artifact's name without the version
   * when the records use that name too (`LiqEthTokenV4` → `LiqEthToken`), else
   * the artifact's name when they use it (`BeaconStateV1`, whose unversioned
   * name belongs to another address), else the first recorded.
   *
   * @param names - The names the records give the address.
   * @param contractName - The chosen artifact's name, if any.
   * @returns The label.
   */
  export function labelOf(names: string[], contractName?: string): string {
    const base = EthereumArtifactIndex.baseName(contractName ?? names[0])
    return [base, contractName].find(name => names.includes(name)) ?? names[0]
  }

  /** An EIP-1967 proxy's implementation at a block, or `undefined` (not a proxy, or the node did not answer). */
  async function readImplementation(provider: ethers.JsonRpcProvider, address: string, block: number): Promise<string> {
    return readNode(`${address}: proxy slot`, block, async () => {
      const slot = await provider.getStorage(address, ImplementationSlot, block),
        implementation = ethers.getAddress(ethers.dataSlice(slot, 12))
      return implementation === ethers.ZeroAddress ? undefined : implementation
    })
  }

  /** The code at an address at a block, or `undefined` when the node did not answer. */
  async function readCode(provider: ethers.JsonRpcProvider, address: string, block: number): Promise<string> {
    return readNode(`${address}: code`, block, () => provider.getCode(address, block))
  }

  /**
   * A read of the node. One that fails at the latest block is a warning, and
   * the artifact is matched by name; at a given block it is an error, since the
   * newest version a name has may be an upgrade made after it.
   */
  async function readNode(subject: string, block: number, read: () => Promise<string>): Promise<string> {
    try {
      return await read()
    } catch (error) {
      if (block != null) throw new NestedError(`${subject} not readable at block ${block}`, { cause: error })
      log.warn(`[explorer] ${subject} not readable (${(error as Error).message}); matching artifacts by name`)
      return undefined
    }
  }

  /**
   * Solana: the wire-solana programs (the OPP outpost's id from an external
   * config, else each program's keypair) with their IDLs, plus labels for each
   * program's single-seed PDAs and the cluster's SPL mints.
   */
  function discoverSVM(context: Context): ChainContracts {
    const { config } = context,
      { solanaPath, externalOutposts, dataPath } = config,
      programs = SolanaOutpostProgramTool.GenesisAnchorPrograms.flatMap(program => {
        const programId =
          (program === SolanaOutpostProgramTool.ProgramName ? externalOutposts?.solana.programId : undefined) ??
          SolanaOutpostProgramTool.programId(solanaPath, program)?.toBase58()
        return programId == null ? [] : [{ program, programId }]
      }),
      contracts = programs.map(({ program, programId }) => {
        const idlFile = SolanaOutpostProgramTool.programIdlFile(solanaPath, program),
          idl = Fs.existsSync(idlFile) ? SolanaOutpostProgramTool.readIdl(solanaPath, program) : undefined
        return {
          contract: {
            chain: ChainKind.SVM,
            label: program,
            address: programId,
            aliases: [],
            interfaceName: idl?.metadata?.name,
            interfaceSource: idl == null ? undefined : idlFile
          },
          contractInterface:
            idl == null ? undefined : ContractInterface.createSVM({ ...idl, address: programId }, idlFile, program)
        }
      }),
      pdaLabels = programs.flatMap(({ program, programId }) =>
        Object.values(LiqsolPdaSeed).map(seed => ({
            chain: ChainKind.SVM,
            address: PublicKey.findProgramAddressSync([Buffer.from(seed)], new PublicKey(programId))[0].toBase58(),
            label: AddressBook.joinLabel(program, seed)
          }))
      ),
      outpost = programs.find(({ program }) => program === SolanaOutpostProgramTool.ProgramName),
      outpostLabels = outpost == null ? [] : outpostAccountLabels(solanaPath, outpost.programId),
      mintLabels = solanaMints(externalOutposts?.solana.mints, dataPath).map(({ code, mint }) => ({
        chain: ChainKind.SVM,
        address: mint,
        label: AddressBook.joinLabel(MintLabelKind, SlugName.toString(code))
      }))
    return { contracts, labels: [...pdaLabels, ...outpostLabels, ...mintLabels] }
  }

  /**
   * Labels for the outpost's user-independent accounts that more than one
   * constant seed derives — the pool and bucket token accounts, their user
   * records, the transfer hook's extra-account-meta list, the OPP config and
   * outbound buffer — as `SolanaLiqSyndicationTool.deriveBasePdas` derives
   * them: `liqsol_core:<member name in snake case>`
   * (`liqsol_core:bucket_token_account`). The programs themselves are
   * contracts, not labels. When the liqsol-token or transfer-hook program
   * keypair is missing, nothing is labelled and the reason is logged.
   *
   * @param solanaPath - The `wire-solana` repo root.
   * @param programId - The deployed `liqsol_core` program id.
   * @returns The labels.
   */
  export function outpostAccountLabels(solanaPath: string, programId: string): AddressBookEntry[] {
    return Either.try(() => SolanaLiqSyndicationTool.deriveBasePdas(solanaPath, new PublicKey(programId)))
      .ifLeft(error => log.debug(`[explorer] liqsol_core accounts not derived (${error.message}); left unlabelled`))
      .map(pdas => {
        const { liqsolCoreProgram, liqsolTokenProgram, transferHookProgram } = pdas,
          programs = [liqsolCoreProgram, liqsolTokenProgram, transferHookProgram]
        return Object.entries(pdas)
          .filter(([, account]) => !programs.some(program => program.equals(account)))
          .map(([name, account]) => ({
            chain: ChainKind.SVM,
            address: account.toBase58(),
            label: AddressBook.joinLabel(SolanaOutpostProgramTool.ProgramName, snakeCase(name))
          }))
      })
      .getOrElse([])
  }

  /** The cluster's SPL mints: an external config's, else the local mock-mint manifest's (when written). */
  function solanaMints(external: SolanaMintRecord[], dataPath: string): SolanaMintRecord[] {
    const manifest = Path.join(dataPath, SolanaFundingTool.SolMockMintsFilename)
    return (
      external ??
      (Fs.existsSync(manifest) ? (JSON.parse(Fs.readFileSync(manifest, "utf8")) as SolanaMintRecord[]) : [])
    )
  }

  /**
   * WIRE: the system contract accounts (`system` and `bios` share `sysio`).
   * Their ABIs come from the node when a transaction is decoded.
   */
  function discoverWIRE(): ChainContracts {
    const byAccount = groupBy(Object.entries(SysioContractAccount), ([, account]) => account)
    return {
      contracts: Object.entries(byAccount).map(([account, entries]) => ({
        contract: {
          chain: ChainKind.WIRE,
          label: account,
          address: account,
          aliases: entries.map(([name]) => name),
          interfaceSource: WireInterfaceSource
        }
      })),
      labels: []
    }
  }

  /**
   * Labels for the external wallets linked to WIRE accounts: every Ethereum
   * address and Solana account whose key `sysio.authex::links` holds, labelled
   * with the account it is linked to — the batch operators' outpost keys, and
   * any user's linked wallet. A key linked to several accounts takes the
   * account of its lowest-keyed row, as the contract's `bypubkey` lookup does
   * (the first label an address gets is the one it keeps). When the cluster's
   * WIRE node does not answer, no wallet is labelled and a warning is logged.
   *
   * @param config - The cluster's configuration.
   * @returns The labels, lowest link key first.
   */
  export async function readLinkedWallets(config: ClusterConfig): Promise<AddressBookEntry[]> {
    try {
      const links = await new ClusterBuildContext(config, log).wire
        .getSysioContract(SysioContractName.authex)
        .tables.links.queryAll()
      return sortBy(links, link => BigInt(link.key)).flatMap(linkedWallet)
    } catch (error) {
      log.warn(`[explorer] sysio.authex links not readable (${(error as Error).message}); linked wallets are not labelled`)
      return []
    }
  }

  /**
   * The chain an external wallet identity belongs to.
   *
   * @param chainKind - The identity's `sysio.authex` chain kind.
   * @returns `EVM` or `SVM`.
   * @throws For a chain kind no external wallet has.
   */
  export function linkedChain(chainKind: SysioContracts.SysioAuthexChainkind): ChainKind {
    return match(chainKind)
      .with(SysioAuthexChainkind.CHAIN_KIND_EVM, () => ChainKind.EVM)
      .with(SysioAuthexChainkind.CHAIN_KIND_SVM, () => ChainKind.SVM)
      .otherwise(() => {
        throw new Error(`ClusterContractDiscovery: no external wallet chain for ${SysioAuthexChainkind[chainKind] ?? chainKind}`)
      })
  }

  /** One link as a label: its key's address, named by the linked account; none for a key that is not an external wallet's. */
  function linkedWallet(link: SysioContracts.SysioAuthexLinksSType): AddressBookEntry[] {
    return Either.try(() => {
      const { address, chainKind } = sdkContracts.sysio.authex.externalWalletIdentity(link.pub_key)
      return [{ chain: linkedChain(chainKind), address, label: link.username }]
    })
      .ifLeft(error =>
        log.debug(`[explorer] ${link.username}: linked key ${link.pub_key} is not an external wallet key (${error.message})`)
      )
      .getOrElse([])
  }
}
