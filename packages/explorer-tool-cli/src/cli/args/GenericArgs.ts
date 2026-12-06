import Assert from "node:assert"
import Fs from "node:fs"

import { ContractInterface, InterfaceResolver } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv } from "yargs"

/** The chains a generic command reads. */
export const GenericChainKinds = [ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE]

/** Parsed connection flags of a generic command. */
export interface GenericArgs {
  /** `--chain`: the chain the endpoint serves, by its `ChainKind` name. */
  chain: keyof typeof ChainKind
  /** `--rpc`: the node's RPC URL. */
  rpc: string
  /** `--abi`: interface files, each `file` or `address=file`. */
  abi?: string[]
}

/** An interface file, and the address the command line binds it to (when it names one). */
export interface InterfaceFileSpec {
  /** The interface file: an Ethereum ABI or artifact, an Anchor IDL, or a WIRE ABI. */
  file: string
  /** The address, program id or account it describes. */
  address?: string
}

/** A generic command's connection: the chain, its node, and the interfaces to decode with. */
export interface GenericOptions {
  /** The chain the endpoint serves. */
  chain: ChainKind
  /** The node's RPC URL. */
  endpoint: string
  /** The interface files, in command-line order. */
  interfaceFiles: InterfaceFileSpec[]
}

/** Separates an address from its file in an `--abi address=file` value. */
export const InterfaceAddressSeparator = "="

/**
 * Register the connection flags every generic command takes.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyGenericArgs(builder: Argv): Argv {
  return builder
    .option("chain", {
      type: "string",
      choices: GenericChainKinds.map(kind => ChainKind[kind]),
      demandOption: true,
      describe: "the chain the endpoint serves"
    })
    .option("rpc", {
      type: "string",
      demandOption: true,
      describe: "the node's RPC URL (anvil, solana-test-validator, or nodeop with trace_api_plugin)"
    })
    .option("abi", {
      type: "string",
      array: true,
      describe:
        "an interface file to decode with, repeatable: an Ethereum ABI or Hardhat artifact, an Anchor IDL, or a WIRE ABI; `address=file` binds it to an address"
    })
}

/**
 * The connection a generic command's flags describe.
 *
 * @param args - The parsed flags.
 * @returns The chain, endpoint and interface files.
 */
export function toGenericOptions(args: GenericArgs): GenericOptions {
  const { chain, rpc, abi = [] } = args
  return {
    chain: ChainKind[chain],
    endpoint: rpc,
    interfaceFiles: abi.map(parseInterfaceFileSpec)
  }
}

/**
 * An `--abi` value: `address=file`, or a bare file. A value that names an
 * existing file is a bare file even when it contains `=`.
 *
 * @param spec - The flag value.
 * @returns The file and its address.
 */
export function parseInterfaceFileSpec(spec: string): InterfaceFileSpec {
  const separator = spec.indexOf(InterfaceAddressSeparator)
  return separator <= 0 || Fs.existsSync(spec)
    ? { file: spec }
    : { file: spec.slice(separator + 1), address: spec.slice(0, separator) }
}

/**
 * Load the interface files into a resolver. Each binds to its `address=` when
 * given, else to the address its file names (a Hardhat artifact's or an IDL's).
 * The first file that has neither binds to `defaultAddress` — the address the
 * command reads — so `--address 0x… --abi Pool.json` needs no `0x…=`.
 *
 * @param options - The connection; every file must describe its chain.
 * @param defaultAddress - The address the command reads, if any.
 * @returns The resolver.
 * @throws When a file does not load, or describes a different chain.
 */
export function loadInterfaces(
  options: GenericOptions,
  defaultAddress?: string
): InterfaceResolver {
  const loaded = options.interfaceFiles.map(spec => {
      const contractInterface = ContractInterface.load(spec.file)
      Assert.ok(
        contractInterface.chain === options.chain,
        `${spec.file} is a ${ChainKind[contractInterface.chain]} interface; the command reads ${ChainKind[options.chain]}`
      )
      return { spec, contractInterface }
    }),
    defaultIndex =
      defaultAddress == null
        ? -1
        : loaded.findIndex(
            ({ spec, contractInterface }) => spec.address == null && contractInterface.address == null
          )
  return loaded.reduce(
    (resolver, { spec, contractInterface }, index) =>
      resolver.add(contractInterface, spec.address ?? (index === defaultIndex ? defaultAddress : undefined)),
    new InterfaceResolver()
  )
}
