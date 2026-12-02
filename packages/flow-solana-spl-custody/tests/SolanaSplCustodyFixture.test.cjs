const assert = require("node:assert/strict")
const { test } = require("node:test")
const { PublicKey } = require("@solana/web3.js")
const { Report, outputKey } = require("@wireio/cluster-tool")
const {
  custodyAddresses,
  desyndicationAddress,
  planCreateDestination
} = require("../lib/SolanaSplCustodyFixture.js")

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
