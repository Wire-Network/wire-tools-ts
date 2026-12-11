import Fs from "node:fs"
import Path from "node:path"

import type { Idl } from "@coral-xyz/anchor"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ABI } from "@wireio/sdk-core"
import { getLogger, NestedError } from "@wireio/shared"
import { Either } from "@3fv/prelude-ts"
import { ethers } from "ethers"
import { identity } from "lodash"
import { match, P } from "ts-pattern"

const log = getLogger(__filename)

/** Anything tagged with the chain its interface belongs to. */
export interface ChainTagged<C extends ChainKind> {
  /** The chain. */
  chain: C
}

/** The fields every contract interface carries, whatever its chain. */
export interface ContractInterfaceBase {
  /** The contract's name (artifact `contractName`, IDL `metadata.name`, ABI file name). */
  name: string
  /** The address the interface describes, when its source names one. */
  address?: string
  /** Where the interface came from: a file path, or the chain it was read from. */
  source: string
}

/** An Ethereum contract's ABI. */
export interface ContractInterfaceEVM
  extends ContractInterfaceBase, ChainTagged<ChainKind.EVM> {
  /** The parsed ABI. */
  abi: ethers.Interface
}

/** A Solana Anchor program's IDL. */
export interface ContractInterfaceSVM
  extends ContractInterfaceBase, ChainTagged<ChainKind.SVM> {
  /** The IDL. */
  idl: Idl
}

/** A WIRE contract's ABI. */
export interface ContractInterfaceWIRE
  extends ContractInterfaceBase, ChainTagged<ChainKind.WIRE> {
  /** The ABI. */
  abi: ABI
}

/** A contract interface of any of the three chains. */
export type ContractInterface =
  | ContractInterfaceEVM
  | ContractInterfaceSVM
  | ContractInterfaceWIRE

/** The {@link ContractInterface} variant of chain `C`. */
export type ContractInterfaceOf<C extends ChainKind> = Extract<
  ContractInterface,
  ChainTagged<C>
>

/** The JSON shape of a hardhat artifact or of the cluster's `eth-abis/<Name>.json`. */
export interface EthereumAbiArtifact {
  /** The contract name. */
  contractName?: string
  /** The deployed address (cluster `eth-abis` files only). */
  address?: string
  /** The ABI fragments. */
  abi: ethers.InterfaceAbi
}

export namespace ContractInterface {
  /** File extensions stripped from a file name to name its interface. */
  export const InterfaceFileExtensions = [".json", ".abi"] as const

  /**
   * Read a contract interface from a JSON file, recognising it by shape: an
   * Ethereum ABI (a fragment array, a hardhat artifact, or a cluster
   * `eth-abis` file), an Anchor IDL, or a WIRE ABI.
   *
   * @param file - The interface file.
   * @returns The interface; its name defaults to the file name.
   * @throws NestedError when the file is unreadable or not JSON; Error when no shape matches.
   */
  export function load(file: string): ContractInterface {
    const text = Either.try(() => Fs.readFileSync(file, "utf8"))
        .ifLeft(error => {
          throw new NestedError("ContractInterface: cannot read the interface file", {
            cause: error,
            context: { file }
          })
        })
        .getOrThrow(),
      json = Either.try(() => JSON.parse(text) as unknown)
        .ifLeft(error => {
          throw new NestedError("ContractInterface: the interface file is not JSON", {
            cause: error,
            context: { file }
          })
        })
        .getOrThrow()
    return parse(json, file, nameFromFile(file))
  }

  /**
   * Recognise a contract interface from its JSON.
   *
   * @param json - The parsed interface JSON.
   * @param source - Where it came from, for messages and listings.
   * @param fallbackName - The name to use when the JSON names no contract.
   * @returns The interface.
   * @throws When the JSON is none of the recognised shapes.
   */
  export function parse(
    json: unknown,
    source: string,
    fallbackName: string
  ): ContractInterface {
    return match(json)
      .with(P.array(), fragments =>
        createEVM({ abi: fragments as ethers.InterfaceAbi }, source, fallbackName)
      )
      .with({ abi: P.array() }, artifact =>
        createEVM(artifact as EthereumAbiArtifact, source, fallbackName)
      )
      .with({ instructions: P.array() }, idl =>
        createSVM(idl as Idl, source, fallbackName)
      )
      .with({ structs: P.array(), actions: P.array() }, abi =>
        createWIRE(abi as ABI.Def, source, fallbackName)
      )
      .otherwise(() => {
        throw new Error(
          `ContractInterface: ${source} is not an Ethereum ABI, an Anchor IDL or a WIRE ABI`
        )
      })
  }

  /**
   * An Ethereum interface from an ABI artifact.
   *
   * @param artifact - The artifact (or bare fragments wrapped as `{ abi }`).
   * @param source - Where it came from.
   * @param fallbackName - The name when the artifact names no contract.
   * @returns The interface.
   */
  export function createEVM(
    artifact: EthereumAbiArtifact,
    source: string,
    fallbackName: string
  ): ContractInterfaceEVM {
    const { contractName = fallbackName, address, abi } = artifact
    return {
      chain: ChainKind.EVM,
      name: contractName,
      address,
      source,
      abi: new ethers.Interface(representableAbi(abi, contractName))
    }
  }

  /**
   * The fragments of an ABI that ethers can represent. A library's ABI types
   * the parameters of its internal functions by contract or enum name
   * (`IStakingModule`), which no call data can encode; those fragments are left
   * out (logged at debug) rather than ethers printing a warning for each.
   *
   * @param abi - The ABI.
   * @param contractName - The contract it belongs to, for the log.
   * @returns The ABI without the fragments ethers rejects; a human-readable ABI string unchanged.
   */
  export function representableAbi(abi: ethers.InterfaceAbi, contractName: string): ethers.InterfaceAbi {
    return match(abi)
      .with(P.string, identity)
      .otherwise(fragments =>
        (fragments as Exclude<ethers.InterfaceAbi, string>).filter(fragment =>
          Either.try(() => ethers.Fragment.from(fragment)).match({
            Left: error => {
              log.debug(`[explorer] ${contractName}: left out an ABI fragment ethers cannot represent: ${error.message}`)
              return false
            },
            Right: () => true
          })
        )
      )
  }

  /**
   * A Solana interface from an Anchor IDL.
   *
   * @param idl - The IDL; its `address` is the program id.
   * @param source - Where it came from.
   * @param fallbackName - The name when the IDL's metadata names no program.
   * @returns The interface.
   */
  export function createSVM(
    idl: Idl,
    source: string,
    fallbackName: string
  ): ContractInterfaceSVM {
    return {
      chain: ChainKind.SVM,
      name: idl.metadata?.name ?? fallbackName,
      address: idl.address,
      source,
      idl
    }
  }

  /**
   * A WIRE interface from an ABI definition.
   *
   * @param definition - The ABI definition (or an sdk-core `ABI`).
   * @param source - Where it came from.
   * @param name - The contract account the ABI belongs to, when known, else a name for it.
   * @param address - The contract account, when the ABI was read from it.
   * @returns The interface.
   */
  export function createWIRE(
    definition: ABI.Def | ABI,
    source: string,
    name: string,
    address?: string
  ): ContractInterfaceWIRE {
    return {
      chain: ChainKind.WIRE,
      name,
      address,
      source,
      abi: ABI.from(definition)
    }
  }

  /**
   * The interface name a file implies: its base name without the interface
   * extensions (`sysio.msgch.abi` → `sysio.msgch`, `OPPInbound.json` → `OPPInbound`).
   *
   * @param file - The file path.
   * @returns The name.
   */
  export function nameFromFile(file: string): string {
    return InterfaceFileExtensions.reduce(
      (name, extension) =>
        name.endsWith(extension) ? name.slice(0, -extension.length) : name,
      Path.basename(file)
    )
  }
}
