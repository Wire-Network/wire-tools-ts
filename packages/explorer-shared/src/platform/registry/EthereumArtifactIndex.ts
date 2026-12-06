import Fs from "node:fs"
import Path from "node:path"

import type { ethers } from "ethers"
import { maxBy } from "lodash"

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
  /** Hex digits per byte. */
  export const HexDigitsPerByte = 2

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
   * Of the artifacts that may describe an address, the one its code matches
   * best; without readable code or a close enough match, the highest version.
   *
   * @param candidates - The artifacts named for the address (at least one).
   * @param code - The code at the address (an EIP-1967 proxy's implementation), when it was read.
   * @returns The chosen artifact.
   */
  export function choose(candidates: EthereumArtifact[], code?: string): EthereumArtifact {
    const scored = code == null ? [] : candidates.map(artifact => ({ artifact, score: similarity(artifact.deployedBytecode, code) })),
      best = maxBy(scored, ({ score }) => score)
    return best != null && best.score >= MinimumSimilarity
      ? best.artifact
      : maxBy(candidates, artifact => version(artifact.contractName))
  }
}
