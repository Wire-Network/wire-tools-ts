import Assert from "node:assert"
import {
  type ClusterBuildContext,
  ClusterBuildStep,
  type ClusterBuildStepOptions,
  EthereumFundingTool,
  type OutputKey,
  type Report,
  type StepInput,
  Steps,
  WireCustodyTool
} from "@wireio/cluster-tool"
import { SysioContracts } from "@wireio/sdk-core"

const { SysioContractName } = SysioContracts
const HexPrefix = /^0x/
const Custody = Steps.contracts.sysio.cust

/** One ERC-20 the flow deploys, registers and proposes as a `sysio.cust` pair. */
export interface TokenFixture {
  /** Output carrying the token's address once its deploy step has run. */
  readonly token: OutputKey<string>
  /** The custody pair the token is proposed as. */
  readonly pair: WireCustodyTool.Pair
  /** The token's decimals. */
  readonly decimals: number
}

/** The token-registry writes a custody pair needs, in order. */
export enum TokenRegistryAction {
  Regtoken = "Regtoken",
  Activtoken = "Activtoken",
  Regctok = "Regctok",
  Activctok = "Activctok"
}

/**
 * An Ethereum address as the depot spells it.
 *
 * @param address - The 0x-prefixed address.
 * @return Its 40 lower-case hex digits.
 */
export function depotAddress(address: string): string {
  return address.replace(HexPrefix, "").toLowerCase()
}

/** Input of {@link planTokenRegistry}. */
export interface TokenRegistryInput extends StepInput {
  readonly kind: "EthereumTokenCustodyFixture.TokenRegistryInput"
  /** The token fixture. */
  readonly fixture: TokenFixture
}

async function runRegtoken(
  ctx: ClusterBuildContext,
  { fixture }: TokenRegistryInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const code = fixture.pair.token_code
  await Steps.contracts.sysio.tokens.runRegtoken(
    ctx,
    {
      kind: "TokensContractSteps.RegtokenInput",
      data: {
        code,
        kind: SysioContracts.SysioTokensTokenkind.TOKEN_KIND_ERC20,
        symbol_name: code,
        description: "Local ERC-20 custody fixture",
        precision: fixture.decimals,
        address: {
          kind: SysioContracts.SysioTokensChainkind.CHAIN_KIND_EVM,
          address: depotAddress(ctx.outputs.assert(fixture.token))
        }
      }
    },
    signal
  )
}

async function runActivtoken(
  ctx: ClusterBuildContext,
  { fixture }: TokenRegistryInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await ctx.wire
    .getSysioContract(SysioContractName.tokens)
    .actions.activtoken.invoke({ code: fixture.pair.token_code })
}

async function runRegctok(
  ctx: ClusterBuildContext,
  { fixture }: TokenRegistryInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await Steps.contracts.sysio.tokens.runRegctok(
    ctx,
    {
      kind: "TokensContractSteps.RegctokInput",
      data: {
        ...fixture.pair,
        contract_addr: depotAddress(ctx.outputs.assert(fixture.token)),
        is_native: false
      }
    },
    signal
  )
}

async function runActivctok(
  ctx: ClusterBuildContext,
  { fixture }: TokenRegistryInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await ctx.wire
    .getSysioContract(SysioContractName.tokens)
    .actions.activctok.invoke(fixture.pair)
}

const RegistryRunners = {
  [TokenRegistryAction.Regtoken]: runRegtoken,
  [TokenRegistryAction.Activtoken]: runActivtoken,
  [TokenRegistryAction.Regctok]: runRegctok,
  [TokenRegistryAction.Activctok]: runActivctok
}

/**
 * Plan one `sysio.tokens` write of a fixture token.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param action - The write.
 * @param fixture - The token fixture.
 * @return The registry step.
 */
export function planTokenRegistry(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  action: TokenRegistryAction,
  fixture: TokenFixture
): ClusterBuildStep<ClusterBuildContext, TokenRegistryInput> {
  return ClusterBuildStep.create<ClusterBuildContext, TokenRegistryInput>(
    actor,
    name,
    description,
    options,
    { kind: "EthereumTokenCustodyFixture.TokenRegistryInput", fixture },
    RegistryRunners[action]
  )
}

/** Input of {@link planScreenWallet} and {@link planUnscreenWallet}. */
export interface ScreenWalletInput extends StepInput {
  readonly kind: "EthereumTokenCustodyFixture.ScreenWalletInput"
  /** The wallet's durable handle. */
  readonly walletName: string
}

function screenedAddresses(
  ctx: ClusterBuildContext,
  walletName: string
): SysioContracts.SysioCustScreenAction {
  return {
    addresses: [
      {
        kind: SysioContracts.SysioCustChainKind.CHAIN_KIND_EVM,
        account: "",
        address: depotAddress(EthereumFundingTool.signer(ctx, walletName).address)
      }
    ]
  }
}

async function runScreenWallet(
  ctx: ClusterBuildContext,
  input: ScreenWalletInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await Custody.runScreen(
    ctx,
    {
      kind: "CustContractSteps.ScreenInput",
      data: screenedAddresses(ctx, input.walletName)
    },
    signal
  )
}

async function runUnscreenWallet(
  ctx: ClusterBuildContext,
  input: ScreenWalletInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await Custody.runUnscreen(
    ctx,
    {
      kind: "CustContractSteps.UnscreenInput",
      data: screenedAddresses(ctx, input.walletName)
    },
    signal
  )
}

/**
 * Governance screens a wallet's Ethereum address.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param walletName - The wallet's durable handle.
 * @return The `screen` step.
 */
export function planScreenWallet(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  walletName: string
): ClusterBuildStep<ClusterBuildContext, ScreenWalletInput> {
  return ClusterBuildStep.create<ClusterBuildContext, ScreenWalletInput>(
    actor,
    name,
    description,
    options,
    { kind: "EthereumTokenCustodyFixture.ScreenWalletInput", walletName },
    runScreenWallet
  )
}

/**
 * Governance removes a wallet's Ethereum address from the screened list.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param walletName - The wallet's durable handle.
 * @return The `unscreen` step.
 */
export function planUnscreenWallet(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  walletName: string
): ClusterBuildStep<ClusterBuildContext, ScreenWalletInput> {
  return ClusterBuildStep.create<ClusterBuildContext, ScreenWalletInput>(
    actor,
    name,
    description,
    options,
    { kind: "EthereumTokenCustodyFixture.ScreenWalletInput", walletName },
    runUnscreenWallet
  )
}

/** Input of {@link planClearIncidentConfig}. */
export interface ClearIncidentConfigInput extends StepInput {
  readonly kind: "EthereumTokenCustodyFixture.ClearIncidentConfigInput"
  /** The token fixture. */
  readonly fixture: TokenFixture
  /** The policy the clearing revision carries. */
  readonly settings: SysioContracts.SysioCustPolicyType
}

async function runClearIncidentConfig(
  ctx: ClusterBuildContext,
  { fixture, settings }: ClearIncidentConfigInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const incident = await WireCustodyTool.readIncident(ctx.wire, fixture.pair)
  Assert.ok(
    incident && !incident.outpost_clear_applied,
    `${fixture.pair.token_code} has no outpost incident to clear`
  )
  await Custody.runSetconfig(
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

/**
 * Governance proposes a revision that names the pair's open outpost incident.
 *
 * @param actor - Report actor performing the write.
 * @param name - Step name.
 * @param description - Step description.
 * @param options - Step options.
 * @param fixture - The token fixture.
 * @param settings - The policy the revision carries.
 * @return The `setconfig` step.
 */
export function planClearIncidentConfig(
  actor: Report.Actor,
  name: string,
  description: string,
  options: ClusterBuildStepOptions,
  fixture: TokenFixture,
  settings: SysioContracts.SysioCustPolicyType
): ClusterBuildStep<ClusterBuildContext, ClearIncidentConfigInput> {
  return ClusterBuildStep.create<ClusterBuildContext, ClearIncidentConfigInput>(
    actor,
    name,
    description,
    options,
    {
      kind: "EthereumTokenCustodyFixture.ClearIncidentConfigInput",
      fixture,
      settings
    },
    runClearIncidentConfig
  )
}
