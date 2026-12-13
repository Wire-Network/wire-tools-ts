import Assert from "node:assert"
import Fs from "node:fs"

import {
  AddressBook,
  ContractInterface,
  InterfaceResolver,
  NetworkContractRegistry,
  type NetworkProfile
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv } from "yargs"

import { ExplorerUsageError } from "../exit/index.js"
import { applyNetworkArgs, toNetwork, type NetworkArgs } from "./NetworkArgs.js"

/** The chains a generic command reads. */
export const GenericChainKinds = [ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE]

/**
 * Parsed connection flags of a generic command: a node (`--chain`, `--rpc`),
 * or a network profile (`-n`) that names the node and the contracts.
 */
export interface GenericArgs extends NetworkArgs {
  /** `--chain`: the chain the endpoint serves, by its `ChainKind` name (a profile's own when `-n` is given). */
  chain?: keyof typeof ChainKind
  /** `--rpc`: the node's RPC URL (required without `-n`). */
  rpc?: string
  /** `--abi`: interface files, each `file` or `address=file`; through a profile, a contract or artifact name may stand for the file. */
  abi?: string[]
}

/** An interface file, and the address the command line binds it to (when it names one). */
export interface InterfaceFileSpec {
  /**
   * The interface file: an Ethereum ABI or artifact, an Anchor IDL, or a WIRE
   * ABI. Through a network profile, a value that is no file names a contract
   * of the deployment or a compiled artifact instead.
   */
  file: string
  /** The address, program id or account it describes. */
  address?: string
}

/**
 * A generic command's connection: the chain, its node, and the interfaces to
 * decode with. A node named by `--rpc` has `endpoint`; one a network profile
 * names has `network` and `environment` instead, and is read through the
 * profile's deployment.
 */
export interface GenericOptions {
  /** The chain the endpoint serves. */
  chain: ChainKind
  /** The node's RPC URL, when `--rpc` names it. */
  endpoint?: string
  /** The network profile whose node, contracts and names the command reads through. */
  network?: NetworkProfile.Named
  /** Where the profile's endpoint variables are read (set with `network`). */
  environment?: NodeJS.ProcessEnv
  /** The interface files, in command-line order. */
  interfaceFiles: InterfaceFileSpec[]
}

/** Separates an address from its file in an `--abi address=file` value. */
export const InterfaceAddressSeparator = "="

/**
 * Register the connection flags every generic command takes: the node
 * (`--chain`, `--rpc`) or a network profile (`-n`, `--networks-file`), and the
 * interfaces.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyGenericArgs(builder: Argv): Argv {
  return applyNetworkArgs(builder)
    .option("chain", {
      type: "string",
      choices: GenericChainKinds.map(kind => ChainKind[kind]),
      describe: `the chain the endpoint serves (required without -n; a network profile's is ${ChainKind[NetworkContractRegistry.Chain]})`
    })
    .option("rpc", {
      type: "string",
      describe:
        "the node's RPC URL (anvil, solana-test-validator, or nodeop with trace_api_plugin); required without -n, which names the node"
    })
    .option("abi", {
      type: "string",
      array: true,
      describe:
        "an interface file to decode with, repeatable: an Ethereum ABI or Hardhat artifact, an Anchor IDL, or a WIRE ABI; " +
        "`address=file` binds it to an address; with -n, a contract or compiled artifact name may stand for the file"
    })
}

/**
 * The connection a generic command's flags describe: the node `--chain` and
 * `--rpc` name, or the one a network profile (`-n`) names, whose chain is the
 * profile's.
 *
 * @param args - The parsed flags.
 * @param environment - Where the profiles file's and the profile's variables are read (default the process's).
 * @returns The chain, the node or profile, and the interface files.
 * @throws {@link ExplorerUsageError} when neither a node nor a profile is named, when
 *   both are, or when `--chain` names another chain than the profile's.
 */
export function toGenericOptions(args: GenericArgs, environment: NodeJS.ProcessEnv = process.env): GenericOptions {
  const { chain, rpc, network, abi = [] } = args,
    interfaceFiles = abi.map(parseInterfaceFileSpec)
  if (network == null || network === "") {
    if (chain == null || rpc == null) {
      throw new ExplorerUsageError("name the node with --chain and --rpc, or a network profile with -n <profile>")
    }
    return { chain: ChainKind[chain], endpoint: rpc, interfaceFiles }
  }
  if (rpc != null) throw new ExplorerUsageError("-n <profile> names the node: leave out --rpc")
  if (chain != null && ChainKind[chain] !== NetworkContractRegistry.Chain) {
    throw new ExplorerUsageError(
      `a network profile's deployment is on ${ChainKind[NetworkContractRegistry.Chain]}, not ${chain}`
    )
  }
  return { chain: NetworkContractRegistry.Chain, network: toNetwork(args, environment), environment, interfaceFiles }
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
 * Through a network profile's deployment, the files are added to the
 * deployment's own interfaces and names, a value that is no file is a
 * contract or compiled artifact name ({@link NetworkContractRegistry.assertInterface}),
 * and an `address=` is checksummed ({@link bindingAddress}).
 *
 * @param options - The connection; every file must describe its chain.
 * @param defaultAddress - The address the command reads, if any.
 * @param registry - The deployment of the profile the connection reads through, if any.
 * @returns The resolver: the deployment's, when there is one.
 * @throws When a file does not load, describes a different chain, or (through a
 *   profile) names no contract or artifact.
 */
export function loadInterfaces(
  options: GenericOptions,
  defaultAddress?: string,
  registry?: NetworkContractRegistry
): InterfaceResolver {
  const loaded = options.interfaceFiles.map(spec => {
      const contractInterface =
        registry == null || Fs.existsSync(spec.file) ? ContractInterface.load(spec.file) : registry.assertInterface(spec.file)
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
      resolver.add(
        contractInterface,
        spec.address == null ? (index === defaultIndex ? defaultAddress : undefined) : bindingAddress(spec.address, registry)
      ),
    registry?.interfaces ?? new InterfaceResolver()
  )
}

/**
 * The address an `--abi address=…` value binds its interface to. Through a
 * network profile, an Ethereum address in any spelling ethers accepts
 * (checksummed or not, without `0x`, or ICAP) is checksummed, as the profile
 * checksums the address the command reads
 * ({@link NetworkContractRegistry.assertAddresses}), so the binding is found
 * at that address; without one it is used as given.
 *
 * @param address - The address before the `=`.
 * @param registry - The deployment of the profile the connection reads through, if any.
 * @returns The address to bind.
 */
export function bindingAddress(address: string, registry?: NetworkContractRegistry): string {
  return registry == null ? address : AddressBook.display(NetworkContractRegistry.Chain, address)
}
