import { EthereumOutpostBootstrapper, SolanaOutpostProgramTool } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { SysioContracts } from "@wireio/sdk-core"

import { OppPayloadRule } from "./OppPayloadRule.js"

const { SysioContractAccount, SysioContractName } = SysioContracts

/**
 * The arguments that place one chunk of a chunked envelope delivery. Chunks at
 * positions `0 … count − 1` carry the envelope's bytes; a call at a position of
 * `count` or more carries none and still belongs to the delivery (Solana's
 * terminal finalize call, `chunk_index == total_chunks`, which records the
 * operator's delivery for consensus).
 */
export interface OppChunking {
  /** The argument holding the envelope's epoch index. */
  epochArgument: string
  /** The argument holding the chunk's position, from 0; `count` and above mark a call without data. */
  indexArgument: string
  /** The argument holding how many chunks make the envelope. */
  countArgument: string
}

/** A member that acts on a delivered envelope in a transaction of its own, after consensus. */
export interface OppDispatch {
  /** The function, instruction or action. */
  member: string
  /** The argument holding the epoch index of the envelope it acts on. */
  epochArgument: string
}

/**
 * How an envelope reaches one chain: the contract batch operators deliver it
 * to, the delivery member and its envelope argument, how chunks are placed
 * when it arrives in pieces, and the separate member that dispatches it.
 */
export interface OppDeliveryRoute {
  /** The destination chain. */
  chain: ChainKind
  /** The receiving contract, by its name in the cluster's registry. */
  contract: string
  /** The delivery member and its envelope argument. */
  rule: OppPayloadRule
  /** For an envelope delivered in chunks: where each chunk sits. */
  chunking?: OppChunking
  /** For a chain that dispatches after consensus in its own transactions. */
  dispatch?: OppDispatch
}

/**
 * Every chain's envelope delivery. Ethereum: `OPPInbound.epochIn` (dispatch
 * runs inside the delivery, with continuations as further `epochIn` calls of
 * the same envelope). Solana: chunked `liqsol_core.epoch_in`, dispatched by
 * permissionless `dispatch_attestations` cranks. WIRE: `sysio.msgch::deliver`
 * (dispatch runs inline in the delivery that reaches consensus).
 */
export const OppDeliveryRoutes: readonly OppDeliveryRoute[] = [
  {
    chain: ChainKind.EVM,
    contract: EthereumOutpostBootstrapper.OppInboundContractName,
    rule: OppPayloadRule.EthereumEpochIn
  },
  {
    chain: ChainKind.SVM,
    contract: SolanaOutpostProgramTool.ProgramName,
    rule: OppPayloadRule.SolanaEpochIn,
    chunking: { epochArgument: "epoch_index", indexArgument: "chunk_index", countArgument: "total_chunks" },
    dispatch: { member: "dispatch_attestations", epochArgument: "epoch_index" }
  },
  {
    chain: ChainKind.WIRE,
    contract: SysioContractAccount[SysioContractName.msgch],
    rule: OppPayloadRule.WireDeliver
  }
]
