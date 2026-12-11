import Fs from "node:fs"
import Path from "node:path"

import { ethers } from "ethers"
import { intersection, maxBy, orderBy, union, uniq } from "lodash"

import { ContractInterface } from "../../interfaces/index.js"

/** A compiled contract from a Hardhat `artifacts/` tree. */
export interface EthereumArtifact {
  /** The contract name (the artifact file's name). */
  contractName: string
  /** The artifact file. */
  file: string
  /** The ABI. */
  abi: ethers.InterfaceAbi
  /** The runtime bytecode, `0x`-prefixed hex with library link placeholders. */
  deployedBytecode: string
}

/** The JSON members of a Hardhat artifact this index reads. */
interface HardhatArtifactJson {
  abi: ethers.InterfaceAbi
  deployedBytecode: string
  sourceName: string
  contractName: string
}

/** The member of a Hardhat artifact's debug file naming its build info. */
interface HardhatDebugJson {
  buildInfo: string
}

/** The member of a compiled contract in a Hardhat build-info file this index reads. */
interface HardhatCompiledContractJson {
  storageLayout?: EthereumStorageLayout
}

/** The members of a Hardhat build-info file's compiler output this index reads. */
interface HardhatCompilerOutputJson {
  /** Source name → contract name → compiled contract. */
  contracts: Record<string, Record<string, HardhatCompiledContractJson>>
}

/** The members of a Hardhat build-info file this index reads: the compiler output's storage layouts. */
interface HardhatBuildInfoJson {
  output: HardhatCompilerOutputJson
}

/** One state variable (or struct member) in a solc storage layout. */
export interface EthereumStorageVariable {
  /** Its name. */
  label: string
  /** Its first slot, decimal (relative to the struct, for a member). */
  slot: string
  /** Its byte offset within the slot. */
  offset: number
  /** Its type's key in {@link EthereumStorageLayout.types}. */
  type: string
}

/** A type in a solc storage layout. */
export interface EthereumStorageType {
  /** How it is stored: `inplace`, `mapping`, `dynamic_array` or `bytes`. */
  encoding: string
  /** Its Solidity spelling. */
  label: string
  /** Its size in bytes. */
  numberOfBytes: string
  /** A struct's members. */
  members?: EthereumStorageVariable[]
  /** A mapping's key type. */
  key?: string
  /** A mapping's value type, or an array's element type. */
  base?: string
  /** A mapping's value type. */
  value?: string
}

/** A contract's storage layout, as solc reports it (`storageLayout` output). */
export interface EthereumStorageLayout {
  /** The state variables, in slot order. */
  storage: EthereumStorageVariable[]
  /** The types they use, by key. */
  types: Record<string, EthereumStorageType>
}

/**
 * The compiled contracts of a wire-ethereum checkout, by contract name. Files
 * are indexed up front and parsed on first use. When a name is compiled in
 * more than one place, the copy outside a `test/` directory wins.
 */
export class EthereumArtifactIndex {
  private readonly parsed = new Map<string, EthereumArtifact>()

  /**
   * @param files - Every artifact file, by contract name.
   */
  constructor(private readonly files: ReadonlyMap<string, string>) {}

  /**
   * Index the artifacts of a wire-ethereum checkout.
   *
   * @param ethereumPath - The wire-ethereum root.
   * @returns The index; empty when the checkout has not been compiled.
   */
  static load(ethereumPath: string): EthereumArtifactIndex {
    const root = Path.join(ethereumPath, ...EthereumArtifactIndex.ArtifactsSubpath),
      relative = Fs.existsSync(root) ? (Fs.readdirSync(root, { recursive: true }) as string[]) : [],
      files = relative
        .filter(file => file.endsWith(EthereumArtifactIndex.ArtifactExtension) && !file.endsWith(EthereumArtifactIndex.DebugSuffix))
        .map(file => Path.join(root, file))
        .sort((left, right) => EthereumArtifactIndex.preference(left) - EthereumArtifactIndex.preference(right))
    return new EthereumArtifactIndex(
      files.reduce(
        (byName, file) => (byName.has(EthereumArtifactIndex.nameOf(file)) ? byName : byName.set(EthereumArtifactIndex.nameOf(file), file)),
        new Map<string, string>()
      )
    )
  }

  /** How many contracts the index knows. */
  get size(): number {
    return this.files.size
  }

  /**
   * Whether a contract is compiled.
   *
   * @param contractName - The contract name.
   * @returns `true` when its artifact is indexed.
   */
  has(contractName: string): boolean {
    return this.files.has(contractName)
  }

  /**
   * A contract's artifact.
   *
   * @param contractName - The contract name.
   * @returns The artifact, or `undefined` when it is not compiled.
   */
  get(contractName: string): EthereumArtifact {
    const file = this.files.get(contractName)
    if (file == null) return undefined
    if (!this.parsed.has(contractName)) {
      const { abi, deployedBytecode } = JSON.parse(Fs.readFileSync(file, "utf8")) as HardhatArtifactJson
      this.parsed.set(contractName, { contractName, file, abi, deployedBytecode })
    }
    return this.parsed.get(contractName)
  }

  /**
   * Every compiled version of a contract: the artifacts whose names differ from
   * `contractName` only in the upgrade version (`StakingModule`,
   * `StakingModuleV2`, … `StakingModuleV4`), newest first, `contractName`
   * itself included. Test contracts are not versions of a deployed one.
   *
   * @param contractName - Any version's name.
   * @returns The versions; empty when none is compiled.
   */
  versions(contractName: string): EthereumArtifact[] {
    const base = EthereumArtifactIndex.baseName(contractName),
      names = [...this.files.entries()]
        .filter(([name, file]) => EthereumArtifactIndex.baseName(name) === base && !file.includes(EthereumArtifactIndex.TestSegment))
        .map(([name]) => name)
    return orderBy(names, EthereumArtifactIndex.version, "desc").map(name => this.get(name))
  }
}

export namespace EthereumArtifactIndex {
  /** Where Hardhat writes the contracts' artifacts, under the checkout. */
  export const ArtifactsSubpath = ["artifacts", "contracts"] as const
  /** The extension of an artifact file. */
  export const ArtifactExtension = ".json"
  /** The suffix of Hardhat's debug companion files, which are not artifacts. */
  export const DebugSuffix = ".dbg.json"
  /** A path segment of test-only contracts, ranked after the rest. */
  export const TestSegment = `${Path.sep}test${Path.sep}`
  /** A contract name ending in its upgrade version (`LiqEthTokenV4`). */
  export const VersionPattern = /^(.+?)V(\d+)$/
  /** The least share of equal bytes for on-chain code to count as an artifact's. */
  export const MinimumSimilarity = 0.9
  /** The prefix of a hex string. */
  export const HexPrefix = "0x"
  /** The code a node reports at an address that has none. */
  export const NoCode = HexPrefix
  /** Hex digits per byte. */
  export const HexDigitsPerByte = 2

  /**
   * A compiled contract's storage layout, from the build info its artifact's
   * debug file names (wire-ethereum compiles every contract with
   * `storageLayout` output).
   *
   * @param artifactFile - The artifact (`…/<Source>.sol/<Contract>.json`).
   * @returns The layout.
   * @throws When the debug file, the build info, or the layout is missing.
   */
  export function readStorageLayout(artifactFile: string): EthereumStorageLayout {
    const { sourceName, contractName } = JSON.parse(Fs.readFileSync(artifactFile, "utf8")) as HardhatArtifactJson,
      debugFile = Path.join(Path.dirname(artifactFile), `${Path.basename(artifactFile, ArtifactExtension)}${DebugSuffix}`),
      { buildInfo } = JSON.parse(Fs.readFileSync(debugFile, "utf8")) as HardhatDebugJson,
      buildInfoFile = Path.resolve(Path.dirname(artifactFile), buildInfo),
      { output } = JSON.parse(Fs.readFileSync(buildInfoFile, "utf8")) as HardhatBuildInfoJson,
      layout = output.contracts[sourceName]?.[contractName]?.storageLayout
    if (layout == null) throw new Error(`no storage layout for ${contractName} in ${buildInfoFile}`)
    return layout
  }

  /**
   * An artifact file's contract name.
   *
   * @param file - `…/<Source>.sol/<Contract>.json`.
   * @returns `<Contract>`.
   */
  export function nameOf(file: string): string {
    return Path.basename(file, ArtifactExtension)
  }

  /** Rank a file: a test contract after every other. */
  export function preference(file: string): number {
    return file.includes(TestSegment) ? 1 : 0
  }

  /**
   * A contract name without its upgrade version.
   *
   * @param contractName - `LiqEthTokenV4`, or a name without a version.
   * @returns `LiqEthToken`, or the name unchanged.
   */
  export function baseName(contractName: string): string {
    return VersionPattern.exec(contractName)?.[1] ?? contractName
  }

  /**
   * A contract name's upgrade version.
   *
   * @param contractName - `LiqEthTokenV4`, or a name without a version.
   * @returns `4`, or `0` without a version.
   */
  export function version(contractName: string): number {
    return Number(VersionPattern.exec(contractName)?.[2] ?? 0)
  }

  /**
   * How much of on-chain code matches an artifact's runtime bytecode: the share
   * of equal bytes when both have the same length, else `0`. Immutables, library
   * links and the metadata hash differ in a few bytes; another contract differs
   * in length or in most bytes.
   *
   * @param deployedBytecode - The artifact's runtime bytecode.
   * @param code - The code at the address.
   * @returns A share from `0` to `1`.
   */
  export function similarity(deployedBytecode: string, code: string): number {
    const expected = deployedBytecode.toLowerCase().replace(HexPrefix, ""),
      actual = code.toLowerCase().replace(HexPrefix, ""),
      bytes = expected.length / HexDigitsPerByte
    if (expected.length !== actual.length || bytes === 0) return 0
    const equal = Array.from({ length: bytes }, (_unused, index) => index * HexDigitsPerByte).filter(
      offset => expected.substring(offset, offset + HexDigitsPerByte) === actual.substring(offset, offset + HexDigitsPerByte)
    ).length
    return equal / bytes
  }

  /**
   * The selectors of an artifact's functions.
   *
   * @param artifact - The artifact.
   * @returns Each as hex, without the `0x` prefix.
   */
  export function functionSelectors({ abi, contractName }: EthereumArtifact): string[] {
    const selectors: string[] = []
    new ethers.Interface(ContractInterface.representableAbi(abi, contractName)).forEachFunction(({ selector }) => selectors.push(selector.replace(HexPrefix, "")))
    return selectors
  }

  /**
   * Of the artifacts that may describe an address, the one its code matches
   * best: by its bytes, else by its functions, one named for it before another
   * version as close. Without readable code, or when neither matches, the
   * highest version named for it. An address without code has none.
   *
   * @param named - The artifacts named for the address.
   * @param code - The code at the address (an EIP-1967 proxy's implementation), when it was read.
   * @param versions - Other versions of them, which the code may be.
   * @returns The chosen artifact; `undefined` when none describes the address.
   */
  export function choose(named: EthereumArtifact[], code?: string, versions: EthereumArtifact[] = []): EthereumArtifact {
    if (code === NoCode) return undefined
    const namedFirst = newestFirst(named),
      candidates = uniq([...namedFirst, ...newestFirst(versions)])
    return (code == null ? undefined : (chooseByBytecode(candidates, code) ?? chooseByFunctions(candidates, code))) ?? namedFirst[0]
  }

  /** Artifacts by upgrade version, highest first. */
  function newestFirst(artifacts: EthereumArtifact[]): EthereumArtifact[] {
    return orderBy(artifacts, artifact => version(artifact.contractName), "desc")
  }

  /** The artifact whose bytecode is the code's, or `undefined` when none is close enough. */
  function chooseByBytecode(candidates: EthereumArtifact[], code: string): EthereumArtifact {
    return maxBy(
      candidates
        .map(artifact => ({ artifact, score: similarity(artifact.deployedBytecode, code) }))
        .filter(({ score }) => score >= MinimumSimilarity),
      ({ score }) => score
    )?.artifact
  }

  /**
   * The artifact whose functions are nearest the code's, the first of several
   * as near; `undefined` when the code has none of their functions. Another
   * compiler or other settings give a version other bytes, of another length,
   * but its code names the same selectors.
   */
  function chooseByFunctions(candidates: EthereumArtifact[], code: string): EthereumArtifact {
    const actual = code.toLowerCase(),
      functions = candidates.map(artifact => ({ artifact, selectors: functionSelectors(artifact) })),
      present = union(...functions.map(({ selectors }) => selectors)).filter(selector => actual.includes(selector))
    return present.length === 0
      ? undefined
      : maxBy(functions, ({ selectors }) => intersection(selectors, present).length / union(selectors, present).length).artifact
  }
}
