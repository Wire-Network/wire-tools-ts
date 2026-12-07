import Assert from "node:assert"
import { BN } from "@coral-xyz/anchor"
import {
  AuthorityType,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  freezeAccount,
  getAssociatedTokenAddressSync,
  getMint,
  mintTo,
  setAuthority,
  thawAccount,
  unpackAccount
} from "@solana/spl-token"
import {
  type Keypair,
  type PublicKey,
  sendAndConfirmTransaction
} from "@solana/web3.js"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { NestedError } from "@wireio/shared"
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
  getLogger,
  solanaSignerFromKeypair
} from "@wireio/cluster-tool"

const log = getLogger(__filename)
const Finalized = SolanaClient.ConfirmationStatus.finalized
const Confirmation = { commitment: Finalized, preflightCommitment: Finalized }

/** One classic SPL mint the flow creates, registers and admits as a `sysio.cust` pair. */
export interface MintFixture {
  /** Output carrying the mint address once the create-mint step has run. */
  readonly mint: OutputKey<PublicKey>
  /** The custody pair the mint is admitted as. */
  readonly pair: WireCustodyTool.Pair
  /** The mint's decimals. */
  readonly decimals: number
  /** Keypair handle of the wallet that creates, funds and holds the mint's authorities. */
  readonly wallet: string
  /** Keep the mint authority instead of removing it before registration. */
  readonly retainMint: boolean
  /** Keep the freeze authority instead of removing it before registration. */
  readonly retainFreeze: boolean
  /** The risk tier the pair is admitted under, pinned by its first applied revision. */
  readonly riskTier: SysioContracts.SysioCustTokenRiskTier
  /** Whether the pair screens WIRE holders, pinned with the tier. */
  readonly screening: boolean
}

/**
 * Load a persisted flow wallet keypair by its durable handle.
 *
 * @param ctx - The cluster context.
 * @param name - The keypair handle.
 * @return The wallet keypair.
 */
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

/**
 * Derive a mint's custody, pair and vault addresses on the outpost program.
 *
 * @param program - The liqsol-core program id.
 * @param mint - The custody mint.
 * @param pair - The custody pair.
 * @return The custody PDA, pair PDA and canonical vault ATA.
 */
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

/**
 * Derive the outpost record of a custody desyndication.
 *
 * @param program - The liqsol-core program id.
 * @param mint - The custody mint.
 * @param id - The desyndication id.
 * @return The desyndication PDA.
 */
export function desyndicationAddress(
  program: PublicKey,
  mint: PublicKey,
  id: bigint
): PublicKey {
  return derive(program, "spl_custody_desyndication", mint.toBuffer(), uint64Seed(id))
}

/**
 * Read a classic SPL token account's finalized balance.
 *
 * @param ctx - The cluster context.
 * @param address - The token account.
 * @return Its amount; zero when the account does not exist.
 */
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

/**
 * Whether the outpost holds a finalized record of a custody desyndication.
 *
 * @param ctx - The cluster context.
 * @param fixture - The mint fixture.
 * @param id - The desyndication id.
 * @return True when the program owns the record.
 */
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

/** One provisioning or registry write of a fixture mint. */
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

/** Input of {@link planMintAction}. */
export interface MintInput extends StepInput {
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
  Assert.equal(row.mintAuthority != null, fixture.retainMint)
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

/**
 * Plan one provisioning or registry write of a fixture mint.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param action - The write.
 * @param fixture - The mint fixture.
 * @param amount - The supply minted by {@link MintAction.MintSupply}.
 * @return The step.
 */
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

/** The variants of the IDL's `CustodyRiskTier`, in Anchor's camelCase spelling. */
export enum DepositRiskTierVariant {
  unspecified = "unspecified",
  strict = "strict",
  issuerRisk = "issuerRisk"
}

/** One `CustodyRiskTier` unit variant in Anchor's argument encoding. */
export type DepositRiskTier<V extends DepositRiskTierVariant> = Record<
  V,
  Record<string, never>
>

/** The `deposit_spl` risk-tier argument of each `sysio.cust` tier. */
export interface DepositRiskTierArguments extends Record<
  SysioContracts.SysioCustTokenRiskTier,
  object
> {
  readonly [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_UNSPECIFIED]: DepositRiskTier<DepositRiskTierVariant.unspecified>
  readonly [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT]: DepositRiskTier<DepositRiskTierVariant.strict>
  readonly [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK]: DepositRiskTier<DepositRiskTierVariant.issuerRisk>
}

/**
 * The `deposit_spl` risk-tier argument for each `sysio.cust` tier, in the
 * Anchor encoding of the IDL's `CustodyRiskTier`.
 */
export const DepositRiskTiers: DepositRiskTierArguments = {
  [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_UNSPECIFIED]: {
    [DepositRiskTierVariant.unspecified]: {}
  },
  [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT]: {
    [DepositRiskTierVariant.strict]: {}
  },
  [SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK]: {
    [DepositRiskTierVariant.issuerRisk]: {}
  }
}

/** The Anchor error name of a deposit whose acknowledged tier is not the pair's. */
export const RiskTierNotAcknowledged = "SplCustodyRiskTierNotAcknowledged"

/** Input of {@link planDepositSpl}. */
export interface DepositInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.DepositInput"
  readonly fixture: MintFixture
  readonly revision: bigint
  readonly amount: bigint
  readonly maxFee: bigint
  /** The risk tier the depositor acknowledges; the program refuses any but the pair's. */
  readonly riskTier: SysioContracts.SysioCustTokenRiskTier
  /** The refusal the deposit must fail with, when the step expects one. */
  readonly refusal?: string
}

/**
 * Plan the fixture wallet's `deposit_spl` into a pair's vault.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The mint deposited.
 * @param revision - The pair revision the depositor expects.
 * @param amount - Gross amount in mint units.
 * @param maxFee - Largest deposit fee the depositor accepts.
 * @param riskTier - The tier the depositor acknowledges.
 * @param refusal - The refusal the deposit must fail with, if any.
 * @return The deposit step.
 */
export function planDepositSpl(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  revision: bigint,
  amount: bigint,
  maxFee: bigint,
  riskTier: SysioContracts.SysioCustTokenRiskTier,
  refusal?: string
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
      maxFee,
      riskTier,
      refusal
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
  const { fixture, revision, amount, maxFee, riskTier, refusal } = input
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
      DepositRiskTiers[riskTier],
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
  try {
    await sendAndConfirmTransaction(
      target.connection,
      transaction,
      [depositor],
      Confirmation
    )
  } catch (error) {
    log.info(`deposit_spl of ${fixture.pair.token_code} refused: ${error}`)
    if (!refusal || !String(error).includes(refusal)) {
      throw new NestedError("Unexpected deposit_spl refusal", {
        cause: error,
        context: { pair: fixture.pair, refusal }
      })
    }
    return
  }
  Assert.ok(!refusal, `deposit_spl unexpectedly succeeded; expected ${refusal}`)
}

/** Input of {@link planFreeze}. */
export interface FreezeInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.FreezeInput"
  readonly frozen: boolean
}

/**
 * Plan the Solana outpost admin's `set_frozen`.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param frozen - Whether the outpost is frozen.
 * @return The step.
 */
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

/** Input of {@link planSyndicateLiqsol}. */
export interface SyndicateLiqsolInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.SyndicateLiqsolInput"
  readonly wallet: string
  readonly amount: bigint
}

/**
 * Plan a wallet's ordinary LIQSOL syndication.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param wallet - Keypair handle of the syndicating wallet.
 * @param amount - LIQSOL base units.
 * @return The step.
 */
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

/** What a fixture's held freeze authority does to a token account. */
export enum TokenAccountAction {
  freeze = "freeze",
  thaw = "thaw"
}

/** Input of {@link planSetVaultFrozen}: the pair whose custody vault is frozen or thawed. */
export interface VaultFreezeInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.VaultFreezeInput"
  readonly fixture: MintFixture
  readonly action: TokenAccountAction
}

/** Input of {@link planSetWalletFrozen}: the wallet whose canonical ATA is frozen or thawed. */
export interface WalletFreezeInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.WalletFreezeInput"
  readonly fixture: MintFixture
  readonly wallet: string
  readonly action: TokenAccountAction
}

/**
 * Plan the fixture wallet freezing or thawing a pair's custody vault with the
 * mint's held freeze authority.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The mint whose vault is affected; it must retain its freeze authority.
 * @param action - Freeze or thaw.
 * @return The step freezing or thawing the vault.
 */
export function planSetVaultFrozen(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  action: TokenAccountAction
): ClusterBuildStep<ClusterBuildContext, VaultFreezeInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.VaultFreezeInput", fixture, action },
    runSetVaultFrozen
  )
}

/**
 * Plan the fixture wallet freezing or thawing another wallet's canonical ATA
 * for the fixture mint with the mint's held freeze authority.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The mint; it must retain its freeze authority.
 * @param wallet - Keypair handle of the ATA's owner.
 * @param action - Freeze or thaw.
 * @return The step freezing or thawing the ATA.
 */
export function planSetWalletFrozen(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  wallet: string,
  action: TokenAccountAction
): ClusterBuildStep<ClusterBuildContext, WalletFreezeInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    {
      kind: "SolanaSplCustodyFixture.WalletFreezeInput",
      fixture,
      wallet,
      action
    },
    runSetWalletFrozen
  )
}

const TokenAccountAuthorities: Record<
  TokenAccountAction,
  typeof freezeAccount
> = {
  [TokenAccountAction.freeze]: freezeAccount,
  [TokenAccountAction.thaw]: thawAccount
}

async function setTokenAccountFrozen(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  account: PublicKey,
  action: TokenAccountAction
): Promise<void> {
  Assert.ok(
    fixture.retainFreeze,
    `${fixture.pair.token_code} does not hold its freeze authority`
  )
  const authority = loadWallet(ctx, fixture.wallet)
  await TokenAccountAuthorities[action](
    ctx.finalizedSolana.connection,
    authority,
    account,
    ctx.outputs.assert(fixture.mint),
    authority,
    [],
    Confirmation,
    TOKEN_PROGRAM_ID
  )
}

async function runSetVaultFrozen(
  ctx: ClusterBuildContext,
  { fixture, action }: VaultFreezeInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const { vault } = custodyAddresses(
    target.programId,
    ctx.outputs.assert(fixture.mint),
    fixture.pair
  )
  await setTokenAccountFrozen(ctx, fixture, vault, action)
}

async function runSetWalletFrozen(
  ctx: ClusterBuildContext,
  { fixture, wallet, action }: WalletFreezeInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const account = getAssociatedTokenAddressSync(
    ctx.outputs.assert(fixture.mint),
    loadWallet(ctx, wallet).publicKey
  )
  await setTokenAccountFrozen(ctx, fixture, account, action)
}

/** Input of {@link planCheckVault}: the pair whose vault is observed, and who pays. */
export interface CheckVaultInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.CheckVaultInput"
  readonly fixture: MintFixture
  readonly wallet: string
}

/**
 * Plan a permissionless `check_spl_custody_vault`: the outpost observes the
 * pair's vault and reports a frozen vault or a shortfall to the depot.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The pair whose vault is observed.
 * @param wallet - Keypair handle of the fee payer.
 * @return The vault-check step.
 */
export function planCheckVault(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  wallet: string
): ClusterBuildStep<ClusterBuildContext, CheckVaultInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    { kind: "SolanaSplCustodyFixture.CheckVaultInput", fixture, wallet },
    runCheckVault
  )
}

async function runCheckVault(
  ctx: ClusterBuildContext,
  { fixture, wallet }: CheckVaultInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const payer = loadWallet(ctx, wallet)
  const target = SolanaOutpostTarget.fromContext(ctx, Finalized)
  const mint = ctx.outputs.assert(fixture.mint)
  const { custody, pair, vault } = custodyAddresses(
    target.programId,
    mint,
    fixture.pair
  )
  const base = SolanaLiqSyndicationTool.deriveBasePdas(
    target.solanaPath,
    target.programId
  )
  const program = SolanaOutpostProgramTool.loadReadOnlyProgram(
    target.connection,
    target.solanaPath
  )
  const transaction = await program.methods
    .checkSplCustodyVault(
      new BN(String(BigInt(SlugName.from(fixture.pair.chain_code)))),
      new BN(String(BigInt(SlugName.from(fixture.pair.token_code)))),
      mint
    )
    .accountsStrict({ outboundMessageBuffer: base.outboundMessageBuffer })
    .remainingAccounts([
      { pubkey: pair, isSigner: false, isWritable: true },
      { pubkey: custody, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: base.globalState, isSigner: false, isWritable: true }
    ])
    .transaction()
  transaction.feePayer = payer.publicKey
  await sendAndConfirmTransaction(
    target.connection,
    transaction,
    [payer],
    Confirmation
  )
}

/** Input of {@link planClearIncidentConfig}: the pair and the policy its clearing revision carries. */
export interface ClearIncidentConfigInput extends StepInput {
  readonly kind: "SolanaSplCustodyFixture.ClearIncidentConfigInput"
  readonly fixture: MintFixture
  readonly settings: SysioContracts.SysioCustPolicyType
}

/**
 * Plan governance's clearing `sysio.cust::setconfig`: a new revision of the
 * pair's policy that names the outpost incident sequence the pair's open
 * incident recorded, so the outpost clears its incident when it applies it.
 * The sequence is read when the step runs, since the outpost assigns it.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The pair whose incident is cleared.
 * @param settings - The policy the clearing revision carries.
 * @return The clearing `setconfig` step.
 */
export function planClearIncidentConfig(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: MintFixture,
  settings: SysioContracts.SysioCustPolicyType
): ClusterBuildStep<ClusterBuildContext, ClearIncidentConfigInput> {
  return ClusterBuildStep.create(
    actor,
    name,
    description,
    options,
    {
      kind: "SolanaSplCustodyFixture.ClearIncidentConfigInput",
      fixture,
      settings
    },
    runClearIncidentConfig
  )
}

/**
 * Read the pair's open incident and push the clearing `setconfig` through the
 * `sysio.cust` palette runner.
 *
 * @param ctx - Build context.
 * @param input - The pair and its policy.
 * @param signal - Abort signal.
 */
export async function runClearIncidentConfig(
  ctx: ClusterBuildContext,
  { fixture, settings }: ClearIncidentConfigInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const incident = await WireCustodyTool.readIncident(ctx.wire, fixture.pair)
  Assert.ok(incident, `${fixture.pair.token_code} has no open incident`)
  Assert.ok(
    !incident.outpost_clear_applied,
    `${fixture.pair.token_code} outpost clear already applied`
  )
  await Steps.contracts.sysio.cust.runSetconfig(
    ctx,
    {
      kind: "CustContractSteps.SetconfigInput",
      data: {
        ...fixture.pair,
        settings,
        clear_incident_sequence: String(incident.outpost_incident_sequence)
      }
    },
    signal
  )
}
