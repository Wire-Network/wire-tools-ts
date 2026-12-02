import Assert from "node:assert"
import { BN } from "@coral-xyz/anchor"
import {
  AuthorityType,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  getAssociatedTokenAddressSync,
  getMint,
  mintTo,
  setAuthority,
  unpackAccount
} from "@solana/spl-token"
import {
  type Keypair,
  type PublicKey,
  sendAndConfirmTransaction
} from "@solana/web3.js"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import {
  ClusterBuildStep,
  type ClusterBuildContext,
  type ClusterBuildStepOptions,
  type OutputKey,
  type StepInput,
  type Report,
  SolanaClient,
  SolanaFundingTool,
  SolanaLiqSyndicationTool,
  SolanaOutpostProgramTool,
  SolanaOutpostTarget,
  Steps,
  WireCustodyTool,
  solanaSignerFromKeypair
} from "@wireio/cluster-tool"

const Finalized = SolanaClient.ConfirmationStatus.finalized
const Confirmation = { commitment: Finalized, preflightCommitment: Finalized }

export interface MintFixture {
  readonly mint: OutputKey<PublicKey>
  readonly pair: WireCustodyTool.Pair
  readonly decimals: number
  readonly wallet: string
  readonly retainFreeze: boolean
}

export function loadWallet(ctx: ClusterBuildContext, name: string): Keypair {
  return SolanaFundingTool.loadKeypair(ctx.config.dataPath, name)
}

function derive(
  program: PublicKey,
  seed: string,
  ...values: Buffer[]
): PublicKey {
  return SolanaOutpostProgramTool.derivePda(
    program,
    Buffer.from(seed),
    ...values
  )
}

function uint64Seed(value: bigint): Buffer {
  const seed = Buffer.alloc(8)
  seed.writeBigUInt64LE(value)
  return seed
}

export function custodyAddresses(
  program: PublicKey,
  mint: PublicKey,
  pair: WireCustodyTool.Pair
) {
  const authority = derive(program, "spl_custody_authority", mint.toBuffer())
  return {
    custody: derive(program, "spl_custody", mint.toBuffer()),
    pair: derive(
      program,
      "spl_custody_pair",
      uint64Seed(BigInt(SlugName.from(pair.chain_code))),
      uint64Seed(BigInt(SlugName.from(pair.token_code)))
    ),
    vault: getAssociatedTokenAddressSync(
      mint,
      authority,
      true,
      TOKEN_PROGRAM_ID
    )
  }
}

export function desyndicationAddress(
  program: PublicKey,
  mint: PublicKey,
  id: bigint
): PublicKey {
  return derive(program, "spl_custody_desyndication", mint.toBuffer(), uint64Seed(id))
}

export async function readTokenBalance(
  ctx: ClusterBuildContext,
  address: PublicKey
): Promise<bigint> {
  const info = await ctx.finalizedSolana.connection.getAccountInfo(
    address,
    Finalized
  )
  return info == null
    ? 0n
    : unpackAccount(address, info, TOKEN_PROGRAM_ID).amount
}

export async function readDesyndicationExists(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  id: bigint
): Promise<boolean> {
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const address = desyndicationAddress(
    target.programId,
    ctx.outputs.assert(fixture.mint),
    id
  )
  const row = await target.connection.getAccountInfo(address, Finalized)
  return row?.owner.equals(target.programId) ?? false
}

export enum MintAction {
  CreateMint = "create-mint",
  CreateSource = "create-source",
  MintSupply = "mint-supply",
  RemoveMintAuthority = "remove-mint-authority",
  RemoveFreezeAuthority = "remove-freeze-authority",
  Regtoken = "regtoken",
  Activtoken = "activtoken",
  Regctok = "regctok",
  Activctok = "activctok"
}

interface MintInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.MintInput"
  readonly fixture: MintFixture
  readonly amount: bigint
}

type MintRunner = (
  ctx: ClusterBuildContext,
  input: MintInput,
  signal: AbortSignal
) => Promise<void>

async function runCreateMint(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const payer = loadWallet(ctx, fixture.wallet)
  const mint = await createMint(
    ctx.finalizedSolana.connection,
    payer,
    payer.publicKey,
    payer.publicKey,
    fixture.decimals,
    undefined,
    Confirmation,
    TOKEN_PROGRAM_ID
  )
  ctx.outputs.set(fixture.mint, mint)
}

async function runCreateSource(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const payer = loadWallet(ctx, fixture.wallet)
  await createAssociatedTokenAccount(
    ctx.finalizedSolana.connection,
    payer,
    ctx.outputs.assert(fixture.mint),
    payer.publicKey,
    Confirmation,
    TOKEN_PROGRAM_ID
  )
}

async function runMintSupply(
  ctx: ClusterBuildContext,
  { fixture, amount }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const payer = loadWallet(ctx, fixture.wallet)
  const mint = ctx.outputs.assert(fixture.mint)
  await mintTo(
    ctx.finalizedSolana.connection,
    payer,
    mint,
    getAssociatedTokenAddressSync(mint, payer.publicKey),
    payer,
    amount,
    [],
    Confirmation,
    TOKEN_PROGRAM_ID
  )
}

async function removeAuthority(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  authority: AuthorityType
): Promise<void> {
  const payer = loadWallet(ctx, fixture.wallet)
  await setAuthority(
    ctx.finalizedSolana.connection,
    payer,
    ctx.outputs.assert(fixture.mint),
    payer,
    authority,
    null,
    [],
    Confirmation,
    TOKEN_PROGRAM_ID
  )
}

async function runRemoveMintAuthority(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await removeAuthority(ctx, fixture, AuthorityType.MintTokens)
}

async function runRemoveFreezeAuthority(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await removeAuthority(ctx, fixture, AuthorityType.FreezeAccount)
}

async function runRegtoken(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  const mint = ctx.outputs.assert(fixture.mint)
  const row = await getMint(
    ctx.finalizedSolana.connection,
    mint,
    Finalized,
    TOKEN_PROGRAM_ID
  )
  Assert.equal(row.decimals, fixture.decimals)
  Assert.equal(row.mintAuthority, null)
  Assert.equal(row.freezeAuthority != null, fixture.retainFreeze)
  const code = fixture.pair.token_code
  await Steps.contracts.sysio.tokens.runRegtoken(
    ctx,
    {
      kind: "TokensContractSteps.RegtokenInput",
      data: {
        code,
        kind: SysioContracts.SysioTokensTokenkind.TOKEN_KIND_SPL,
        symbol_name: code,
        description: "Local classic SPL custody fixture",
        precision: fixture.decimals,
        address: {
          kind: SysioContracts.SysioTokensChainkind.CHAIN_KIND_SVM,
          address: mint.toBuffer().toString("hex")
        }
      }
    },
    signal
  )
}

async function runActivtoken(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await ctx.wire
    .getSysioContract(SysioContracts.SysioContractName.tokens)
    .actions.activtoken.invoke({ code: fixture.pair.token_code })
}

async function runRegctok(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  await Steps.contracts.sysio.tokens.runRegctok(
    ctx,
    {
      kind: "TokensContractSteps.RegctokInput",
      data: {
        ...fixture.pair,
        contract_addr: ctx.outputs
          .assert(fixture.mint)
          .toBuffer()
          .toString("hex"),
        is_native: false
      }
    },
    signal
  )
}

async function runActivctok(
  ctx: ClusterBuildContext,
  { fixture }: MintInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await ctx.wire
    .getSysioContract(SysioContracts.SysioContractName.tokens)
    .actions.activctok.invoke(fixture.pair)
}

const MintRunners: Record<MintAction, MintRunner> = {
  [MintAction.CreateMint]: runCreateMint,
  [MintAction.CreateSource]: runCreateSource,
  [MintAction.MintSupply]: runMintSupply,
  [MintAction.RemoveMintAuthority]: runRemoveMintAuthority,
  [MintAction.RemoveFreezeAuthority]: runRemoveFreezeAuthority,
  [MintAction.Regtoken]: runRegtoken,
  [MintAction.Activtoken]: runActivtoken,
  [MintAction.Regctok]: runRegctok,
  [MintAction.Activctok]: runActivctok
}

export function planMintAction(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  action: MintAction,
  fixture: MintFixture,
  amount = 0n
): ClusterBuildStep<ClusterBuildContext, MintInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.MintInput", fixture, amount },
    MintRunners[action]
  )
}

/** Input of {@link planCreateDestination}: the wallet whose canonical ATA receives a fixture mint. */
export interface DestinationInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.DestinationInput"
  readonly fixture: MintFixture
  readonly wallet: string
}

/**
 * Plan a wallet's creation of its own canonical classic ATA for a fixture mint.
 * `dispatch_attestations` never creates a recipient ATA: a DESYNDICATE_TOKEN to a
 * wallet without one stays pending until the ATA exists and
 * `pay_pending_spl_custody` runs. A withdrawal that should settle inline at
 * dispatch therefore needs its recipient's ATA first.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The mint whose ATA is created.
 * @param wallet - Keypair handle of the ATA owner, who also pays its rent.
 * @return The step creating the ATA.
 */
export function planCreateDestination(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  wallet: string
): ClusterBuildStep<ClusterBuildContext, DestinationInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.DestinationInput", fixture, wallet },
    runCreateDestination
  )
}

async function runCreateDestination(
  ctx: ClusterBuildContext,
  { fixture, wallet }: DestinationInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const owner = loadWallet(ctx, wallet)
  await createAssociatedTokenAccount(
    ctx.finalizedSolana.connection,
    owner,
    ctx.outputs.assert(fixture.mint),
    owner.publicKey,
    Confirmation,
    TOKEN_PROGRAM_ID
  )
}

interface DepositInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.DepositInput"
  readonly fixture: MintFixture
  readonly revision: bigint
  readonly amount: bigint
  readonly maxFee: bigint
}

export function planDepositSpl(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  revision: bigint,
  amount: bigint,
  maxFee: bigint
): ClusterBuildStep<ClusterBuildContext, DepositInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    {
      kind: "SolanaSplCustodyFixture.DepositInput",
      fixture,
      revision,
      amount,
      maxFee
    },
    runDepositSpl
  )
}

async function runDepositSpl(
  ctx: ClusterBuildContext,
  input: DepositInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const { fixture, revision, amount, maxFee } = input
  const depositor = loadWallet(ctx, fixture.wallet)
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const mint = ctx.outputs.assert(fixture.mint)
  const addresses = custodyAddresses(target.programId, mint, fixture.pair)
  const base = SolanaLiqSyndicationTool.deriveBasePdas(
    target.solanaPath,
    target.programId
  )
  const artifactProgram = SolanaOutpostProgramTool.assertIdlProgramId(
    target.solanaPath
  )
  Assert.ok(
    artifactProgram.equals(target.programId),
    "Custody requires the IDL for the deployed local Solana program"
  )
  const program = SolanaOutpostProgramTool.loadReadOnlyProgram(
    target.connection,
    target.solanaPath
  )
  const transaction = await program.methods
    .depositSpl(
      new BN(String(revision)),
      new BN(String(amount)),
      new BN(String(maxFee))
    )
    .accountsStrict({
      depositor: depositor.publicKey,
      globalState: base.globalState,
      distribution: base.distributionState,
      outpost: base.outpostConfig,
      outboundMessageBuffer: base.outboundMessageBuffer,
      mint,
      ...addresses,
      source: getAssociatedTokenAddressSync(mint, depositor.publicKey),
      tokenProgram: TOKEN_PROGRAM_ID
    })
    .transaction()
  await sendAndConfirmTransaction(
    target.connection,
    transaction,
    [depositor],
    Confirmation
  )
}

interface FreezeInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.FreezeInput"
  readonly frozen: boolean
}

export function planFreeze(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  frozen: boolean
): ClusterBuildStep<ClusterBuildContext, FreezeInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.FreezeInput", frozen },
    runFreeze
  )
}

async function runFreeze(
  ctx: ClusterBuildContext,
  input: FreezeInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const admin = SolanaFundingTool.loadDeployerKeypair(ctx.config.dataPath)
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const base = SolanaLiqSyndicationTool.deriveBasePdas(
    target.solanaPath,
    target.programId
  )
  const program = SolanaLiqSyndicationTool.loadLiqsolProgram(
    target,
    solanaSignerFromKeypair(admin)
  )
  const transaction = await program.methods
    .setFrozen(input.frozen)
    .accountsStrict(
      SolanaLiqSyndicationTool.setFrozenAccounts(base, admin.publicKey)
    )
    .transaction()
  await sendAndConfirmTransaction(
    target.connection,
    transaction,
    [admin],
    Confirmation
  )
}

interface SyndicateLiqsolInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.SyndicateLiqsolInput"
  readonly wallet: string
  readonly amount: bigint
}

export function planSyndicateLiqsol(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  wallet: string,
  amount: bigint
): ClusterBuildStep<ClusterBuildContext, SyndicateLiqsolInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.SyndicateLiqsolInput", wallet, amount },
    runSyndicateLiqsol
  )
}

async function runSyndicateLiqsol(
  ctx: ClusterBuildContext,
  input: SyndicateLiqsolInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const user = loadWallet(ctx, input.wallet)
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const transaction = await SolanaLiqSyndicationTool.syndTransaction(
    target,
    solanaSignerFromKeypair(user),
    input.amount
  )
  await sendAndConfirmTransaction(
    target.connection,
    transaction,
    [user],
    Confirmation
  )
}
