import Assert from "node:assert"
import { createHash } from "node:crypto"
import Fs from "node:fs/promises"
import Path from "node:path"
import { type PublicKey, SystemProgram } from "@solana/web3.js"
import {
  AttestationType,
  type ChainAddress,
  ChainKind,
  DebugOutpostEndpointsType,
  Envelope,
  DesyndicateToken
} from "@wireio/opp-typescript-models"
import {
  EnvelopeRecordFile,
  oppDebuggingPath,
  parseEnvelopeStorageKey,
  resolveEndpointsType
} from "@wireio/debugging-shared"
import type { SysioContracts } from "@wireio/sdk-core"
import {
  ClusterBuildStep,
  type ClusterBuildContext,
  type ClusterBuildStepOptions,
  type Report,
  type StepInput,
  NodeConfig,
  ProtocolTiming,
  SolanaClient,
  SolanaLiqSyndicationTool,
  SolanaOutpostBootstrapper,
  SolanaOutpostProgramTool,
  SolanaOutpostTarget,
  getLogger,
  outputKey,
  pollFor,
  solanaSigner
} from "@wireio/cluster-tool"

const Finalized = SolanaClient.ConfirmationStatus.finalized
const PdaSeed = SolanaOutpostBootstrapper.PdaSeed
const log = getLogger(__filename)
/** The shared OPP upload limit in opp_states.rs and outpost_solana_client.hpp. */
const EnvelopeChunkBytes = 668

interface SettledDesyndication {
  readonly receipt: SysioContracts.SysioCustReturnRowType
  readonly envelope: Uint8Array
  readonly destinationBalance: bigint
}

export const SettledWithdrawal = outputKey<SettledDesyndication>(
  "settled-spl-withdrawal",
  "The exact WIRE return row and outbound envelope used for replay"
)

/** Whether a custody message's typed mint is this Solana mint: SVM kind and the same bytes. */
export function matchesSolanaMint(
  address: ChainAddress | undefined,
  mint: PublicKey
): boolean {
  return (
    address?.kind === ChainKind.SVM &&
    Buffer.from(address.address).equals(mint.toBuffer())
  )
}

/** Validate identity against the desyndication recorded on the irreversible depot. */
function matchesDesyndicationEnvelope(
  bytes: Uint8Array,
  mint: PublicKey,
  receipt: SysioContracts.SysioCustReturnRowType
): boolean {
  const envelope = Envelope.fromBinary(bytes)
  if (envelope.epochIndex !== receipt.sent_epoch) return false
  const matching = envelope.messages
    .flatMap(message => message.payload?.attestations ?? [])
    .filter(
      attestation => attestation.type === AttestationType.DESYNDICATE_TOKEN
    )
    .filter(attestation => {
      const desyndication = DesyndicateToken.fromBinary(attestation.data)
      return (
        desyndication.desyndicationId === BigInt(receipt.key.id) &&
        desyndication.chainCode === BigInt(receipt.key.chain_code) &&
        desyndication.net?.tokenCode === BigInt(receipt.key.token_code) &&
        matchesSolanaMint(desyndication.mint, mint) &&
        createHash("sha256").update(attestation.data).digest("hex") ===
          receipt.digest.toLowerCase()
      )
    })
  return matching.length === 1
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

/** Load the original relay bytes. The depot may have pruned the acknowledged working row. */
export async function readRetainedDesyndicationEnvelope(
  directory: string,
  mint: PublicKey,
  receipt: SysioContracts.SysioCustReturnRowType
): Promise<Uint8Array | undefined> {
  const files = await Fs.readdir(directory, { withFileTypes: true }).catch(
    error => {
      if (isMissingFile(error)) return []
      throw error
    }
  )
  const extension = EnvelopeRecordFile.DataExt
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(extension)) continue
    const key = parseEnvelopeStorageKey(file.name.slice(0, -extension.length))
    if (
      key?.epochIndex !== receipt.sent_epoch ||
      resolveEndpointsType(key.endpointsKey) !==
        DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA
    )
      continue

    const bytes = await Fs.readFile(Path.join(directory, file.name)).catch(
      error => {
        if (isMissingFile(error)) return undefined
        throw error
      }
    )
    // A file can be visible while the debug sink is still writing it.
    if (
      bytes == null ||
      !createHash("sha256").update(bytes).digest("hex").startsWith(key.checksum)
    )
      continue
    try {
      if (matchesDesyndicationEnvelope(bytes, mint, receipt)) return bytes
    } catch (error) {
      log.debug(
        `Cannot decode retained envelope ${key.key}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return undefined
}

export async function captureSettledWithdrawal(
  ctx: ClusterBuildContext,
  receipt: SysioContracts.SysioCustReturnRowType,
  mint: PublicKey,
  destinationBalance: bigint
): Promise<void> {
  const directory = oppDebuggingPath(ctx.config.clusterPath)
  const envelope = await pollFor(
    `retained Solana desyndication envelope for epoch ${receipt.sent_epoch}, desyndication ${receipt.key.id}`,
    () => readRetainedDesyndicationEnvelope(directory, mint, receipt),
    ProtocolTiming.SingleHopBudgetMs,
    ProtocolTiming.EpochVerifyPollIntervalMs
  )
  ctx.outputs.set(SettledWithdrawal, { receipt, envelope, destinationBalance })
}

interface ReplayDesyndicationInput extends StepInput {
  readonly kind: "SolanaSplCustodyReplay.ReplayDesyndicationInput"
}

export function planReplayDesyndication(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions
): ClusterBuildStep<ClusterBuildContext, ReplayDesyndicationInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyReplay.ReplayDesyndicationInput" },
    runReplayDesyndication
  )
}

async function resolveReplay(ctx: ClusterBuildContext) {
  const { receipt, envelope } = ctx.outputs.assert(SettledWithdrawal)
  const epoch = receipt.sent_epoch
  const [relay] = NodeConfig.batchOperatorNodes(ctx.config)
  Assert.ok(
    relay?.batchOperatorLabel,
    "SPL desyndication replay needs a cluster relay"
  )
  const operator = ctx.keyStore.assertOperator(relay.batchOperatorLabel)
  Assert.ok(operator.solana, "SPL desyndication relay has no Solana signing key")
  const signer = await solanaSigner(operator.solana)
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const program = SolanaLiqSyndicationTool.loadLiqsolProgram(target, signer)
  const epochSeed = Buffer.alloc(4)
  epochSeed.writeUInt32LE(epoch)
  const derive = (seed: string, ...rest: Buffer[]) =>
    SolanaOutpostProgramTool.derivePda(
      target.programId,
      Buffer.from(seed),
      ...rest
    )
  const shared = {
    config: derive(PdaSeed.OutpostConfig),
    operatorRegistry: derive(PdaSeed.OperatorRegistry),
    epochDeliveries: derive(PdaSeed.EpochDeliveries, epochSeed),
    chunkBuffer: derive(
      PdaSeed.EnvelopeChunks,
      epochSeed,
      signer.publicKey.toBuffer()
    ),
    systemProgram: SystemProgram.programId
  }
  return { epoch, envelope, signer, target, program, shared, derive }
}

async function runReplayDesyndication(
  ctx: ClusterBuildContext,
  _input: ReplayDesyndicationInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const { epoch, envelope, signer, target, program, shared, derive } =
    await resolveReplay(ctx)
  const totalChunks = Math.ceil(envelope.length / EnvelopeChunkBytes)
  for (let index = 0; index <= totalChunks; index++) {
    signal.throwIfAborted()
    const chunk = Buffer.from(
      envelope.subarray(
        index * EnvelopeChunkBytes,
        (index + 1) * EnvelopeChunkBytes
      )
    )
    const transaction = await program.methods
      .epochIn(epoch, index, totalChunks, envelope.length, chunk)
      .accountsStrict({
        ...shared,
        operator: signer.publicKey,
        inboundEnvelopes: derive(PdaSeed.InboundEnvelopes)
      })
      .transaction()
    const signature = await SolanaLiqSyndicationTool.submit(
      target,
      transaction,
      signer,
      "Replay SPL desyndication envelope"
    )
    await assertLateReplay(target, signature, "epoch_in", epoch)
  }
}

interface RedispatchDesyndicationInput extends StepInput {
  readonly kind: "SolanaSplCustodyReplay.RedispatchDesyndicationInput"
}

export function planRedispatchDesyndication(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions
): ClusterBuildStep<ClusterBuildContext, RedispatchDesyndicationInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyReplay.RedispatchDesyndicationInput" },
    runRedispatchDesyndication
  )
}

async function runRedispatchDesyndication(
  ctx: ClusterBuildContext,
  _input: RedispatchDesyndicationInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const { epoch, signer, target, program, shared, derive } =
    await resolveReplay(ctx)
  const transaction = await program.methods
    .dispatchAttestations(epoch, 1)
    .accountsStrict({
      ...shared,
      caller: signer.publicKey,
      outboundMessageBuffer: derive(PdaSeed.OutboundMessageBuffer),
      outboundEnvelopes: derive(PdaSeed.OutboundEnvelopes),
      latestOutboundEnvelope: derive(PdaSeed.LatestOutboundEnvelope)
    })
    .transaction()
  const signature = await SolanaLiqSyndicationTool.submit(
    target,
    transaction,
    signer,
    "Redispatch SPL desyndication envelope"
  )
  await assertLateReplay(target, signature, "dispatch_attestations", epoch)
}

async function assertLateReplay(
  target: SolanaOutpostTarget,
  signature: string,
  instruction: string,
  epoch: number
): Promise<void> {
  const transaction = await target.connection.getTransaction(signature, {
    commitment: Finalized
  })
  Assert.ok(transaction?.meta, "Missing finalized SPL replay transaction")
  Assert.equal(transaction.meta.err, null)
  Assert.ok(
    transaction.meta.logMessages?.some(line =>
      line.includes(
        `opp_outpost: ${instruction} late no-op epoch=${epoch} cursor=`
      )
    ),
    `Finalized ${instruction} did not report a late no-op for epoch ${epoch}`
  )
}
