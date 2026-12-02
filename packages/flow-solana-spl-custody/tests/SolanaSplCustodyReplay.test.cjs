const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const { mkdtemp, rm, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const { join } = require("node:path")
const { test } = require("node:test")
const { PublicKey } = require("@solana/web3.js")
const {
  AttestationType,
  ChainKind,
  DebugOutpostEndpointsType,
  Envelope,
  DesyndicateToken
} = require("@wireio/opp-typescript-models")
const {
  readRetainedDesyndicationEnvelope
} = require("../lib/SolanaSplCustodyReplay.js")

const Mint = new PublicKey(Buffer.alloc(32, 43))
const ChainCode = 85n
const TokenCode = 100n
const DesyndicationId = 9_007_199_254_740_993n
const Epoch = 4
const Data = DesyndicateToken.toBinary(
  DesyndicateToken.create({
    mint: { kind: ChainKind.SVM, address: Mint.toBytes() },
    chainCode: ChainCode,
    desyndicationId: DesyndicationId,
    net: { tokenCode: TokenCode, amount: 100n }
  })
)
const Entry = { type: AttestationType.DESYNDICATE_TOKEN, data: Data }
const Receipt = {
  sent_epoch: Epoch,
  digest: createHash("sha256").update(Data).digest("hex"),
  key: {
    id: String(DesyndicationId),
    chain_code: String(ChainCode),
    token_code: String(TokenCode)
  }
}

function envelope(attestations, epochIndex = Epoch) {
  return Envelope.toBinary(
    Envelope.create({
      epochIndex,
      messages: [{ payload: { attestations } }]
    })
  )
}

const Outbound = DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA

async function storageDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "custody-replay-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function writeEnvelope(
  directory,
  bytes,
  {
    direction = Outbound,
    epoch = Epoch,
    checksum = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  } = {}
) {
  const name = `${String(epoch).padStart(8, "0")}-${DebugOutpostEndpointsType[direction]}-${checksum}.data`
  await writeFile(join(directory, name), bytes)
}

test("replay keeps the original relay bytes and skips wrong epochs and directions", async t => {
  const directory = await storageDirectory(t)
  const otherwiseValid = Buffer.from(envelope([Entry]))
  await writeEnvelope(directory, otherwiseValid, {
    direction: DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT
  })
  await writeEnvelope(directory, otherwiseValid, { epoch: Epoch + 1 })
  await writeEnvelope(directory, envelope([Entry], Epoch + 2))
  assert.equal(
    await readRetainedDesyndicationEnvelope(directory, Mint, Receipt),
    undefined
  )

  // Preserve a future envelope field byte-for-byte with the original receipt.
  const exactBytes = Buffer.concat([
    otherwiseValid,
    Buffer.from([0xa0, 0x06, 0x07])
  ])
  await writeEnvelope(directory, exactBytes)
  assert.deepEqual(
    await readRetainedDesyndicationEnvelope(directory, Mint, Receipt),
    exactBytes
  )
})

test("replay rejects incomplete files and requires a unique matching desyndication", async t => {
  const directory = await storageDirectory(t)
  const bytes = envelope([Entry])
  await writeEnvelope(directory, bytes, { checksum: "0".repeat(16) })
  await writeEnvelope(directory, envelope([Entry, Entry]))
  assert.equal(
    await readRetainedDesyndicationEnvelope(directory, Mint, Receipt),
    undefined
  )

  await writeEnvelope(directory, bytes)
  assert.equal(
    await readRetainedDesyndicationEnvelope(directory, Mint, {
      ...Receipt,
      digest: "00".repeat(32)
    }),
    undefined
  )
  assert.equal(
    await readRetainedDesyndicationEnvelope(directory, Mint, {
      ...Receipt,
      key: { ...Receipt.key, id: String(DesyndicationId + 1n) }
    }),
    undefined
  )
  assert.equal(
    await readRetainedDesyndicationEnvelope(
      directory,
      new PublicKey(Buffer.alloc(32, 44)),
      Receipt
    ),
    undefined
  )
  assert.deepEqual(
    await readRetainedDesyndicationEnvelope(directory, Mint, Receipt),
    Buffer.from(bytes)
  )
})
