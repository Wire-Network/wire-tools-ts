import { EvmAddressPattern, SchemaCodec } from "@wireio/cluster-tool-shared"
import { z } from "zod"

import { NetworkEndpointSchema } from "./NetworkEndpoint.js"

/** A network profile's name, also its cache directory's (`hoodi-bdj5`). */
const NetworkProfileNamePattern = /^[a-z0-9][a-z0-9._-]*$/

/**
 * A liqETH deployment on an Ethereum network: where to read it, how to find
 * and decode its contracts, and where its history starts.
 */
export const NetworkProfileEthereumSchema = z.strictObject({
  /** The chain id the RPC node must report (1 for mainnet, 560048 for Hoodi). */
  chainId: z.number().int().positive(),
  /** The execution-layer RPC node. */
  rpc: NetworkEndpointSchema,
  /** Beacon nodes, tried in order; none means beacon data is not shown. */
  beacon: z.array(NetworkEndpointSchema).default([]),
  /** The deployment's address book (`liqeth-addrs-<network>.json`): contract name → address. */
  addressBook: z.string().min(1),
  /** The block the deployment's history starts at (its first deploy transaction). */
  deployBlock: z.number().int().nonnegative(),
  /** The wire-ethereum checkout whose compiled artifacts decode the contracts (default `$WIRE_ETH_PATH`). */
  artifactsPath: z.string().min(1).optional(),
  /**
   * A yield crank's snapshot directory (`snapshot_<ts>.json` files), whose
   * balances `wex staking record` imports when the round's committed root
   * confirms them: the only copy of a round's exact balances once beacon nodes
   * have dropped its state.
   */
  yieldSnapshotsPath: z.string().min(1).optional(),
  /** Names for addresses that are not contracts (operator and submitter wallets), shown instead of hex. */
  labels: z.record(z.string().regex(EvmAddressPattern), z.string().min(1)).default({})
})

/** A named network a `wex staking` view reads: today, a liqETH deployment on Ethereum. */
export const NetworkProfileSchema = z.strictObject({
  /** What the network is, for listings. */
  description: z.string().optional(),
  /** The liqETH deployment. */
  ethereum: NetworkProfileEthereumSchema
})

/** A network profile, as written in the profiles document. */
export type NetworkProfile = z.infer<typeof NetworkProfileSchema>

/** A network profile's liqETH deployment. */
export type NetworkProfileEthereum = z.infer<typeof NetworkProfileEthereumSchema>

/** The profiles document, `~/.config/wex/networks.json`. */
export const NetworkProfilesDocumentSchema = z.strictObject({
  /** Every profile, by name. */
  networks: z.record(z.string().regex(NetworkProfileNamePattern), NetworkProfileSchema)
})

/** The profiles document. */
export type NetworkProfilesDocument = z.infer<typeof NetworkProfilesDocumentSchema>

/** Validating codec for {@link NetworkProfilesDocumentSchema}. */
export const NetworkProfilesDocumentCodec = SchemaCodec.create<NetworkProfilesDocument>(NetworkProfilesDocumentSchema)

/** Network profile companions. */
export namespace NetworkProfile {
  /** A profile and the name it is known by; its paths are absolute. */
  export interface Named {
    /** The profile's name. */
    name: string
    /** The profile, its address book and artifacts paths resolved. */
    profile: NetworkProfile
  }
}
