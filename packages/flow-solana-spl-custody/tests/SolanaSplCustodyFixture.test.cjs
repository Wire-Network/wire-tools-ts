const assert = require("node:assert/strict")
const { afterEach, mock, test } = require("node:test")
const { Program: AnchorProgram } = require("@coral-xyz/anchor")
const {
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync
} = require("@solana/spl-token")
const { Keypair, PublicKey } = require("@solana/web3.js")
const { SlugName, SysioContracts } = require("@wireio/sdk-core")
const {
  OutputStore,
  Report,
  SolanaFundingTool,
  SolanaLiqSyndicationTool,
  SolanaOutpostProgramTool,
  WireCustodyTool,
  outputKey
} = require("@wireio/cluster-tool")
const {
  DepositRiskTiers,
  RiskTierNotAcknowledged,
  TokenAccountAction,
  custodyAddresses,
  desyndicationAddress,
  planCheckVault,
  planClearIncidentConfig,
  planCreateDestination,
  planDepositSpl,
  planSetVaultFrozen,
  planSetWalletFrozen
} = require("../lib/SolanaSplCustodyFixture.js")

const { SysioCustTokenRiskTier } = SysioContracts

const Program = new PublicKey(Buffer.alloc(32, 42))
const Mint = new PublicKey(Buffer.alloc(32, 43))
const Primary = { chain_code: "SOLANA", token_code: "SPLONE" }

test("custody addresses match the program and relay seed layouts", () => {
  const { custody, pair, vault } = custodyAddresses(Program, Mint, Primary)
  assert.equal(
    custody.toBase58(),
    "HwrJDiwLqSRDz8Av5kviXiVwYFfeTms72UexRYDTYEh"
  )
  assert.equal(pair.toBase58(), "4v3XPbFmtMg91zV4Q4WKXthFVZm9hJvepeGKfV4Suxuk")
  assert.equal(vault.toBase58(), "GbW9VZjEozoLkKhmKUhzzYRW69YMnjwQkMf3dSA6WSkh")
  assert.equal(
    desyndicationAddress(Program, Mint, 9_007_199_254_740_993n).toBase58(),
    "C1BnHCDVE6RC6BokwrtcboT1iS6qooJPZgDuuBuFT1TC"
  )
})

test("a second mint has a separate pair, custody, vault and desyndication namespace", () => {
  const secondMint = new PublicKey(Buffer.alloc(32, 44))
  const secondPair = { ...Primary, token_code: "SPLTWO" }
  const primary = custodyAddresses(Program, Mint, Primary)
  const secondary = custodyAddresses(Program, secondMint, secondPair)
  assert.equal(secondary.pair.equals(primary.pair), false)
  assert.equal(secondary.custody.equals(primary.custody), false)
  assert.equal(secondary.vault.equals(primary.vault), false)
  assert.equal(
    desyndicationAddress(Program, Mint, 1n).equals(
      desyndicationAddress(Program, secondMint, 1n)
    ),
    false
  )
})

test("a destination step creates the named wallet's ATA for the fixture mint", () => {
  const fixture = {
    mint: outputKey("test.mint", "Test mint"),
    pair: Primary,
    decimals: 6,
    wallet: "spl-holder",
    retainFreeze: false
  }
  const options = { timeoutMs: 1_000 }
  const step = planCreateDestination(
    Report.Actor.User,
    "create-receiver-destination",
    "Create the receiver ATA",
    options,
    fixture,
    "spl-receiver"
  )
  assert.equal(step.actor, Report.Actor.User)
  assert.equal(step.name, "create-receiver-destination")
  assert.equal(step.options, options)
  assert.deepEqual(step.input, {
    kind: "SolanaSplCustodyFixture.DestinationInput",
    fixture,
    wallet: "spl-receiver"
  })
  assert.equal(step.runner.name, "runCreateDestination")
})

const IssuerFixture = {
  mint: outputKey("test.issuer.mint", "Issuer-risk test mint"),
  pair: { ...Primary, token_code: "SPLUSD" },
  decimals: 6,
  wallet: "spl-holder",
  retainMint: true,
  retainFreeze: true,
  riskTier: SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
  screening: true
}
const StepOptions = { timeoutMs: 1_000 }

test("every generated risk tier has an Anchor deposit acknowledgement", () => {
  const tiers = Object.values(SysioCustTokenRiskTier).filter(
    value => typeof value === "number"
  )
  assert.ok(tiers.length > 0)
  tiers.forEach(tier => assert.ok(DepositRiskTiers[tier], `tier ${tier}`))
  assert.deepEqual(
    DepositRiskTiers[SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK],
    { issuerRisk: {} }
  )
  assert.deepEqual(
    DepositRiskTiers[SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT],
    { strict: {} }
  )
})

test("a deposit step carries the acknowledged tier and an expected refusal", () => {
  const accepted = planDepositSpl(
    Report.Actor.User,
    "SPLUSD-deposit",
    "Deposit under the issuer-risk tier",
    StepOptions,
    IssuerFixture,
    1n,
    120n,
    5n,
    SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK
  )
  assert.deepEqual(accepted.input, {
    kind: "SolanaSplCustodyFixture.DepositInput",
    fixture: IssuerFixture,
    revision: 1n,
    amount: 120n,
    maxFee: 5n,
    riskTier: SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
    refusal: undefined
  })
  assert.equal(accepted.runner.name, "runDepositSpl")
  const refused = planDepositSpl(
    Report.Actor.User,
    "SPLUSD-deposit-wrong-tier",
    "Refuse the strict tier",
    StepOptions,
    IssuerFixture,
    1n,
    120n,
    5n,
    SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
    RiskTierNotAcknowledged
  )
  assert.equal(refused.input.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT)
  assert.equal(refused.input.refusal, "SplCustodyRiskTierNotAcknowledged")
})

test("vault and wallet freeze steps name the account and the action", () => {
  const vault = planSetVaultFrozen(
    Report.Actor.User,
    "SPLUSD-freeze-vault",
    "Freeze the vault",
    StepOptions,
    IssuerFixture,
    TokenAccountAction.freeze
  )
  assert.equal(vault.name, "SPLUSD-freeze-vault")
  assert.deepEqual(vault.input, {
    kind: "SolanaSplCustodyFixture.VaultFreezeInput",
    fixture: IssuerFixture,
    action: TokenAccountAction.freeze
  })
  assert.equal(vault.runner.name, "runSetVaultFrozen")
  const wallet = planSetWalletFrozen(
    Report.Actor.User,
    "SPLUSD-thaw-receiver",
    "Thaw the receiver ATA",
    StepOptions,
    IssuerFixture,
    "spl-receiver",
    TokenAccountAction.thaw
  )
  assert.deepEqual(wallet.input, {
    kind: "SolanaSplCustodyFixture.WalletFreezeInput",
    fixture: IssuerFixture,
    wallet: "spl-receiver",
    action: TokenAccountAction.thaw
  })
  assert.equal(wallet.runner.name, "runSetWalletFrozen")
  assert.deepEqual(Object.values(TokenAccountAction), ["freeze", "thaw"])
})

test("vault check and clearing config steps carry the pair and its policy", () => {
  const check = planCheckVault(
    Report.Actor.User,
    "SPLUSD-check-vault",
    "Report the vault",
    StepOptions,
    IssuerFixture,
    "spl-holder"
  )
  assert.deepEqual(check.input, {
    kind: "SolanaSplCustodyFixture.CheckVaultInput",
    fixture: IssuerFixture,
    wallet: "spl-holder"
  })
  assert.equal(check.runner.name, "runCheckVault")
  const settings = { screening: true }
  const clearing = planClearIncidentConfig(
    Report.Actor.Sysio,
    "SPLUSD-clearing-config",
    "Name the incident to clear",
    StepOptions,
    IssuerFixture,
    settings
  )
  assert.deepEqual(clearing.input, {
    kind: "SolanaSplCustodyFixture.ClearIncidentConfigInput",
    fixture: IssuerFixture,
    settings
  })
  assert.equal(clearing.runner.name, "runClearIncidentConfig")
  assert.equal(clearing.actor, Report.Actor.Sysio)
})

// Runner behaviour: each runner executes against stub Solana and WIRE clients.

const DepositDiscriminator = [224, 0, 198, 175, 198, 47, 105, 204]
const CheckVaultDiscriminator = [182, 70, 44, 189, 214, 153, 107, 158]
const SplFreezeAccount = 10
const SplThawAccount = 11
const Wallet = Keypair.fromSeed(Buffer.alloc(32, 7))
const Base = Object.fromEntries(
  [
    "globalState",
    "distributionState",
    "outpostConfig",
    "outboundMessageBuffer"
  ].map((name, index) => [name, new PublicKey(Buffer.alloc(32, 50 + index))])
)
/** The two instructions the runners build, as liqsol_core's IDL declares them. */
const Idl = {
  address: Program.toBase58(),
  metadata: { name: "liqsol_core", version: "0.1.0", spec: "0.1.0" },
  instructions: [
    {
      name: "deposit_spl",
      discriminator: DepositDiscriminator,
      accounts: [
        { name: "depositor", signer: true },
        { name: "global_state", writable: true },
        { name: "distribution" },
        { name: "outpost" },
        { name: "outbound_message_buffer", writable: true },
        { name: "mint" },
        { name: "custody", writable: true },
        { name: "pair", writable: true },
        { name: "vault", writable: true },
        { name: "source", writable: true },
        { name: "token_program" }
      ],
      args: [
        { name: "expected_revision", type: "u64" },
        { name: "risk_tier", type: { defined: { name: "CustodyRiskTier" } } },
        { name: "amount", type: "u64" },
        { name: "max_fee", type: "u64" }
      ]
    },
    {
      name: "check_spl_custody_vault",
      discriminator: CheckVaultDiscriminator,
      accounts: [{ name: "outbound_message_buffer", writable: true }],
      args: [
        { name: "chain_code", type: "u64" },
        { name: "token_code", type: "u64" },
        { name: "mint", type: "pubkey" }
      ]
    }
  ],
  types: [
    {
      name: "CustodyRiskTier",
      type: {
        kind: "enum",
        variants: ["Unspecified", "Strict", "IssuerRisk"].map(name => ({ name }))
      }
    }
  ]
}

afterEach(() => mock.restoreAll())

/** A context whose Solana connection records each send, failing it with `failure` if given. */
function solanaContext(failure) {
  const sent = [],
    connection = {
      sendTransaction: async (transaction, signers, options) => {
        sent.push({ transaction, signers, options })
        if (failure) throw failure
        return "signature"
      },
      confirmTransaction: async () => ({ value: { err: null } })
    },
    outputs = new OutputStore()
  outputs.set(IssuerFixture.mint, Mint)
  mock.method(SolanaFundingTool, "loadKeypair", (dataPath, name) => {
    assert.equal(dataPath, "/data")
    assert.equal(name, IssuerFixture.wallet)
    return Wallet
  })
  mock.method(SolanaOutpostProgramTool, "assertProgramId", () => Program)
  mock.method(SolanaOutpostProgramTool, "assertIdlProgramId", () => Program)
  mock.method(SolanaLiqSyndicationTool, "deriveBasePdas", () => Base)
  mock.method(
    SolanaOutpostProgramTool,
    "loadReadOnlyProgram",
    () => new AnchorProgram(Idl, { connection })
  )
  return {
    sent,
    ctx: {
      config: { dataPath: "/data", solanaPath: "/solana" },
      finalizedSolana: { connection },
      outputs
    }
  }
}

function run(step, ctx, signal = new AbortController().signal) {
  return step.runner(ctx, step.input, signal)
}

function depositStep(refusal) {
  return planDepositSpl(
    Report.Actor.User,
    "deposit",
    "Deposit",
    StepOptions,
    IssuerFixture,
    3n,
    9_007_199_254_740_993n,
    5n,
    SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
    refusal
  )
}

function vaultFreezeStep(action, fixture = IssuerFixture) {
  return planSetVaultFrozen(
    Report.Actor.User,
    "freeze",
    "Freeze",
    StepOptions,
    fixture,
    action
  )
}

function checkVaultStep() {
  return planCheckVault(
    Report.Actor.User,
    "check",
    "Check",
    StepOptions,
    IssuerFixture,
    IssuerFixture.wallet
  )
}

/** The one instruction of the one transaction sent, signed by the wallet at finality. */
function onlyInstruction(sent) {
  assert.equal(sent.length, 1)
  const [{ transaction, signers, options }] = sent
  assert.ok(signers.length > 0)
  signers.forEach(signer => assert.equal(signer, Wallet))
  assert.equal(options.preflightCommitment, "finalized")
  assert.equal(transaction.instructions.length, 1)
  return transaction.instructions[0]
}

/** An instruction's account metas as `[address, isSigner, isWritable]`. */
function metas({ keys }) {
  return keys.map(({ pubkey, isSigner, isWritable }) => [
    pubkey.toBase58(),
    isSigner,
    isWritable
  ])
}

function uint64(value) {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(value)
  return bytes
}

test("runDepositSpl sends the acknowledged deposit to the pair's vault", async () => {
  const { ctx, sent } = solanaContext()
  await run(depositStep(), ctx)
  const instruction = onlyInstruction(sent),
    { custody, pair, vault } = custodyAddresses(Program, Mint, IssuerFixture.pair)
  assert.ok(instruction.programId.equals(Program))
  assert.deepEqual(
    Buffer.from(instruction.data),
    Buffer.concat([
      Buffer.from(DepositDiscriminator),
      uint64(3n),
      Buffer.from([2]), // CustodyRiskTier::IssuerRisk
      uint64(9_007_199_254_740_993n),
      uint64(5n)
    ])
  )
  assert.deepEqual(
    metas(instruction),
    [
      [Wallet.publicKey, true, false],
      [Base.globalState, false, true],
      [Base.distributionState, false, false],
      [Base.outpostConfig, false, false],
      [Base.outboundMessageBuffer, false, true],
      [Mint, false, false],
      [custody, false, true],
      [pair, false, true],
      [vault, false, true],
      [getAssociatedTokenAddressSync(Mint, Wallet.publicKey), false, true],
      [TOKEN_PROGRAM_ID, false, false]
    ].map(([key, ...flags]) => [key.toBase58(), ...flags])
  )
})

test("runDepositSpl passes when the program gives the expected refusal", async () => {
  const { ctx, sent } = solanaContext(
    new Error(`Error Code: ${RiskTierNotAcknowledged}.`)
  )
  await run(depositStep(RiskTierNotAcknowledged), ctx)
  assert.equal(sent.length, 1)
})

test("runDepositSpl fails on any other refusal and keeps its cause", async () => {
  const failure = new Error("Error Code: OutpostFrozen.")
  for (const refusal of [RiskTierNotAcknowledged, undefined]) {
    const { ctx } = solanaContext(failure)
    await assert.rejects(run(depositStep(refusal), ctx), error => {
      assert.match(error.message, /Unexpected deposit_spl refusal/)
      assert.equal(error.cause, failure)
      return true
    })
    mock.restoreAll()
  }
})

test("runDepositSpl fails when an expected refusal does not happen", async () => {
  const { ctx } = solanaContext()
  await assert.rejects(
    run(depositStep(RiskTierNotAcknowledged), ctx),
    /unexpectedly succeeded; expected SplCustodyRiskTierNotAcknowledged/
  )
})

test("runDepositSpl refuses another program's IDL before sending", async () => {
  const { ctx, sent } = solanaContext()
  mock.method(SolanaOutpostProgramTool, "assertIdlProgramId", () => Mint)
  await assert.rejects(run(depositStep(), ctx), /requires the IDL/)
  assert.equal(sent.length, 0)
})

test("runSetVaultFrozen freezes and thaws the pair's vault", async () => {
  const { vault } = custodyAddresses(Program, Mint, IssuerFixture.pair)
  for (const [action, opcode] of [
    [TokenAccountAction.freeze, SplFreezeAccount],
    [TokenAccountAction.thaw, SplThawAccount]
  ]) {
    const { ctx, sent } = solanaContext()
    await run(vaultFreezeStep(action), ctx)
    const instruction = onlyInstruction(sent)
    assert.ok(instruction.programId.equals(TOKEN_PROGRAM_ID))
    assert.deepEqual([...instruction.data], [opcode])
    assert.deepEqual(metas(instruction), [
      [vault.toBase58(), false, true],
      [Mint.toBase58(), false, false],
      [Wallet.publicKey.toBase58(), true, false]
    ])
    mock.restoreAll()
  }
})

test("runSetVaultFrozen refuses a mint without its freeze authority", async () => {
  const { ctx, sent } = solanaContext()
  await assert.rejects(
    run(
      vaultFreezeStep(TokenAccountAction.freeze, {
        ...IssuerFixture,
        retainFreeze: false
      }),
      ctx
    ),
    /SPLUSD does not hold its freeze authority/
  )
  assert.equal(sent.length, 0)
})

test("runCheckVault reports the pair's vault to the outbound buffer", async () => {
  const { ctx, sent } = solanaContext()
  await run(checkVaultStep(), ctx)
  const instruction = onlyInstruction(sent),
    { custody, pair, vault } = custodyAddresses(Program, Mint, IssuerFixture.pair)
  assert.ok(instruction.programId.equals(Program))
  assert.ok(sent[0].transaction.feePayer.equals(Wallet.publicKey))
  assert.deepEqual(
    Buffer.from(instruction.data),
    Buffer.concat([
      Buffer.from(CheckVaultDiscriminator),
      uint64(BigInt(SlugName.from("SOLANA"))),
      uint64(BigInt(SlugName.from("SPLUSD"))),
      Mint.toBuffer()
    ])
  )
  assert.deepEqual(metas(instruction), [
    [Base.outboundMessageBuffer.toBase58(), false, true],
    [pair.toBase58(), false, true],
    [custody.toBase58(), false, true],
    [vault.toBase58(), false, false],
    [Base.globalState.toBase58(), false, true]
  ])
})

test("runCheckVault surfaces a failed send", async () => {
  const failure = new Error("blockhash not found"),
    { ctx } = solanaContext(failure)
  await assert.rejects(run(checkVaultStep(), ctx), failure)
})

const ClearingPolicy = WireCustodyTool.defaultPolicy(
  IssuerFixture.decimals,
  10_000_000n,
  IssuerFixture.riskTier,
  IssuerFixture.screening
)

function clearingStep() {
  return planClearIncidentConfig(
    Report.Actor.Sysio,
    "clearing",
    "Clear",
    StepOptions,
    IssuerFixture,
    ClearingPolicy
  )
}

/** A context whose `sysio.cust` holds the given incident rows and records each setconfig. */
function wireContext(rows) {
  const pushed = [],
    contract = {
      tables: { incidents: { query: async () => ({ rows }) } },
      actions: {
        setconfig: { invoke: async (...invocation) => pushed.push(invocation) }
      }
    }
  return {
    pushed,
    ctx: {
      wire: {
        getSysioContract: name => {
          assert.equal(name, SysioContracts.SysioContractName.cust)
          return contract
        }
      }
    }
  }
}

test("runClearIncidentConfig names the open incident's outpost sequence", async () => {
  const { ctx, pushed } = wireContext([
    { outpost_incident_sequence: "9007199254740993", outpost_clear_applied: false }
  ])
  await run(clearingStep(), ctx)
  assert.equal(pushed.length, 1)
  const [data, { authorization }] = pushed[0]
  assert.deepEqual(data, {
    ...IssuerFixture.pair,
    settings: ClearingPolicy,
    clear_incident_sequence: "9007199254740993"
  })
  assert.deepEqual(authorization, [{ actor: "sysio", permission: "active" }])
})

test("runClearIncidentConfig refuses a missing or already cleared incident", async () => {
  for (const [rows, refusal] of [
    [[], /SPLUSD has no open incident/],
    [
      [{ outpost_incident_sequence: 1, outpost_clear_applied: true }],
      /SPLUSD outpost clear already applied/
    ]
  ]) {
    const { ctx, pushed } = wireContext(rows)
    await assert.rejects(run(clearingStep(), ctx), refusal)
    assert.equal(pushed.length, 0)
  }
})

test("an aborted runner writes nothing", async () => {
  const solana = solanaContext(),
    wire = wireContext([{ outpost_incident_sequence: 1 }])
  for (const step of [
    depositStep(),
    vaultFreezeStep(TokenAccountAction.freeze),
    checkVaultStep()
  ])
    await assert.rejects(run(step, solana.ctx, AbortSignal.abort()), {
      name: "AbortError"
    })
  await assert.rejects(run(clearingStep(), wire.ctx, AbortSignal.abort()), {
    name: "AbortError"
  })
  assert.equal(solana.sent.length, 0)
  assert.equal(wire.pushed.length, 0)
})
