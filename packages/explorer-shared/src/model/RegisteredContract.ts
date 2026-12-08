import type { ChainKind } from "@wireio/opp-typescript-models"

/** One contract a registry knows (a cluster's, or a network deployment's): where it lives and how it is decoded. */
export interface RegisteredContract {
  /** The chain. */
  chain: ChainKind
  /** The name shown for it (the contract, program or account name). */
  label: string
  /** The contract address, program id or WIRE account. */
  address: string
  /** The other names the deploy records give the same address (earlier versions, aliases). */
  aliases: string[]
  /** The name of the interface it is decoded with (an artifact, an IDL), when one was found. */
  interfaceName?: string
  /** Where that interface came from: a file, or the node. */
  interfaceSource?: string
  /** Ethereum: the implementation behind an EIP-1967 proxy. */
  implementation?: string
}
