import type { ChainKind } from "@wireio/opp-typescript-models"

/** Where a staking view was read: the network, the block every contract read used, and the beacon read beside it. */
export interface StakingSource {
  /** The chain. */
  chain: ChainKind
  /** The network profile's name. */
  network: string
  /** The block every contract read used. */
  block: number
  /** That block's time. */
  time: Date
  /** The consensus-layer read (Ethereum's beacon chain). */
  beacon: StakingSource.BeaconRead
}

export namespace StakingSource {
  /** What the beacon read was: the nodes the profile names, and whether one answered. */
  export interface BeaconRead {
    /** The nodes, by host (or variable); empty when the profile names none. */
    nodes: string[]
    /** Whether a node answered, so the beacon columns are filled. */
    read: boolean
    /** Why it was not read, when nodes are named. */
    error?: string
  }
}
