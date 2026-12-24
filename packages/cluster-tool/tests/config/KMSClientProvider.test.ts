import { randomBytes } from "node:crypto"
import { ethers } from "ethers"
import { identity } from "lodash"
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction
} from "@solana/web3.js"
import nacl from "tweetnacl"
import { KeyType, PrivateKey, Signature, SigningPurpose } from "@wireio/sdk-core"
import {
  ConsoleAppender,
  Level,
  type LogRecord,
  NestedError
} from "@wireio/shared"
import { KMSClientProvider } from "@wireio/cluster-tool/config/KMSClientProvider"

const mockSend = jest.fn()
// `mock`-prefixed so jest's factory hoisting allows the reference — holding the
// constructor here guarantees it is the SAME jest.fn the provider's lazy
// `import("@aws-sdk/client-kms")` receives (the SSMClientProvider suite's pattern).
const mockKMSClient = jest.fn().mockImplementation(() => ({ send: mockSend }))
// The SDK's own enum rosters, read from the REAL module AFTER the mock consts
// exist — a static import would hoist the mock factory above them.
const {
  KeySpec,
  KeyUsageType,
  MessageType,
  SigningAlgorithmSpec
}: typeof import("@aws-sdk/client-kms") = jest.requireActual("@aws-sdk/client-kms")
jest.mock("@aws-sdk/client-kms", () => ({
  // The SDK's own enum rosters (`KeySpec`, `KeyUsageType`, `MessageType`,
  // `SigningAlgorithmSpec`) — the provider reads its members off the module.
  ...jest.requireActual("@aws-sdk/client-kms"),
  KMSClient: mockKMSClient,
  GetPublicKeyCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "GetPublicKey", input })),
  CreateKeyCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "CreateKey", input })),
  CreateAliasCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "CreateAlias", input })),
  SignCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "Sign", input })),
  GetKeyPolicyCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "GetKeyPolicy", input })),
  DescribeKeyCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "DescribeKey", input })),
  ListKeyPoliciesCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "ListKeyPolicies", input })),
  ListGrantsCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "ListGrants", input }))
}))

/** One captured command: its kind + the input its constructor received. */
interface SentCommand {
  kind: string
  input: Record<string, unknown>
}

/** Every command sent so far, in order. */
function sentCommands(): SentCommand[] {
  return mockSend.mock.calls.map(([command]: [SentCommand]) => command)
}

/** The client config `KMSClient` was constructed with for `region`. */
interface KMSClientConfig {
  region?: string
  retryMode?: string
  maxAttempts?: number
}

/** Every `KMSClient` construction for `region`. */
function clientConstructionsFor(region: string): KMSClientConfig[] {
  return mockKMSClient.mock.calls
    .map(([config]: [KMSClientConfig]) => config)
    .filter(config => config?.region === region)
}

/** An AWS SDK service exception — identified by its `name`, as the SDK does. */
function kmsError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name })
}

/**
 * The DER `SubjectPublicKeyInfo` prefix of a secp256k1 public key — the
 * algorithm identifier + BIT STRING header KMS wraps the uncompressed point in.
 */
const Secp256k1SpkiPrefix = "3056301006072a8648ce3d020106052b8104000a034200"

/** A real DER SPKI around `wallet`'s uncompressed public point — what KMS returns. */
function spkiFor(wallet: ethers.HDNodeWallet): Uint8Array {
  return ethers.getBytes(
    `0x${Secp256k1SpkiPrefix}${wallet.signingKey.publicKey.slice(2)}`
  )
}

/** The compressed point ethers derives for `wallet` — the oracle every SPKI decode is held to. */
function compressedFor(wallet: ethers.HDNodeWallet): Uint8Array {
  return ethers.getBytes(
    ethers.SigningKey.computePublicKey(wallet.signingKey.publicKey, true)
  )
}

/** The DER SPKI KMS returns for an Ed25519 key — the RFC 8410 header + the 32-byte point. */
function ed25519SpkiFor(keypair: Keypair): Uint8Array {
  return Uint8Array.of(
    ...KMSClientProvider.Ed25519SpkiPrefix,
    ...keypair.publicKey.toBytes()
  )
}

/** A fresh random sdk-core K1 key — the type is INFERRED (an explicit `PrivateKey` annotation would force sdk-core's cjs + esm declaration flavors into one nominal type). */
function randomWireKey() {
  return PrivateKey.generate(KeyType.K1)
}

/** The public key `createWireSigner` pins — the provider's own parameter type (sdk-core's cjs declaration flavor). */
type PinnedPublicKey = Parameters<typeof KMSClientProvider.createWireSigner>[2]

/**
 * `privateKey`'s public key as the provider's parameter type. Under jest both
 * flavors are ONE runtime module; the cast only bridges the test file's esm
 * declaration of `PublicKey` to the provider's cjs one.
 */
function pinnedPublicKeyOf(privateKey: ReturnType<typeof randomWireKey>): PinnedPublicKey {
  return privateKey.toPublic() as unknown as PinnedPublicKey
}

/**
 * A real DER SPKI around a K1 key's uncompressed point — the SAME secp256k1
 * header KMS returns for an EM key (one curve, one spec).
 */
function k1SpkiFor(privateKey: ReturnType<typeof randomWireKey>): Uint8Array {
  const uncompressed = ethers.SigningKey.computePublicKey(
    ethers.hexlify(privateKey.toPublic().data.array),
    false
  )
  return ethers.getBytes(`0x${Secp256k1SpkiPrefix}${uncompressed.slice(2)}`)
}

/** A `GetPublicKey` response for a K1 (secp256k1) signing key. */
function k1PublicKeyResponse(
  privateKey: ReturnType<typeof randomWireKey>,
  keyArn: string
): Record<string, unknown> {
  return {
    KeyId: keyArn,
    PublicKey: k1SpkiFor(privateKey),
    KeySpec: KeySpec.ECC_SECG_P256K1,
    KeyUsage: KeyUsageType.SIGN_VERIFY
  }
}

/** The high bit a DER INTEGER pads with a zero octet to stay positive. */
const DerSignBit = 0x80

/** The DER `INTEGER` of a big-endian scalar — leading zeros dropped, a zero octet prepended when the high bit is set (RFC 3279). */
function derInteger(scalar: Uint8Array): number[] {
  const firstSignificant = Math.max(scalar.findIndex(byte => byte !== 0), 0),
    magnitude = Array.from(scalar.subarray(firstSignificant)),
    padded = magnitude[0] >= DerSignBit ? [0, ...magnitude] : magnitude
  return [KMSClientProvider.DerIntegerTag, padded.length, ...padded]
}

/** The DER `SEQUENCE { INTEGER r, INTEGER s }` KMS's `Sign` returns for `r` / `s`. */
function derSignature(r: Uint8Array, s: Uint8Array): Uint8Array {
  const body = [...derInteger(r), ...derInteger(s)]
  return Uint8Array.of(KMSClientProvider.DerSequenceTag, body.length, ...body)
}

/** The DER KMS's `Sign` returns for `wallet`'s OWN signature of `digest` — the HSM holding that key, doubled. */
function walletDerSignature(
  wallet: ethers.HDNodeWallet,
  digest: Uint8Array
): Uint8Array {
  const { r, s } = wallet.signingKey.sign(digest)
  return derSignature(ethers.getBytes(r), ethers.getBytes(s))
}

/** The rejection of `promise` — the subject when a call MUST fail (a resolution is the failure). */
function rejectionOf<E extends Error = NestedError>(
  promise: Promise<unknown>
): Promise<E> {
  return promise.then(() => {
    throw new Error("expected a rejection, got a resolution")
  }, identity) as Promise<E>
}

/** `r`, `s` and the recovery id of an sdk-core K1 signature — `toHex()`'s raw `[r ‖ s ‖ recid]`, split. */
function signatureParts(signature: Signature) {
  const raw = ethers.getBytes(signature.toHex()),
    sOffset = KMSClientProvider.Secp256k1ScalarLength,
    recoveryIdOffset = KMSClientProvider.Secp256k1ScalarLength * 2
  return {
    raw,
    r: raw.subarray(0, sOffset),
    s: raw.subarray(sOffset, recoveryIdOffset),
    recid: raw[recoveryIdOffset]
  }
}

/** The OTHER valid `s` of a signature — `n − s`, the high-S form KMS may return. */
function highS(s: Uint8Array): Uint8Array {
  return ethers.getBytes(
    ethers.toBeHex(
      KMSClientProvider.Secp256k1GroupOrder - ethers.toBigInt(s),
      KMSClientProvider.Secp256k1ScalarLength
    )
  )
}

/** A random 32-byte digest — the shape of a transaction's sha256 signing digest. */
function randomDigest(): Uint8Array {
  return new Uint8Array(randomBytes(KMSClientProvider.Sha256DigestLength))
}

/** A `GetPublicKey` response for a secp256k1 signing key. */
function publicKeyResponse(
  wallet: ethers.HDNodeWallet,
  keyArn: string,
  over: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    KeyId: keyArn,
    PublicKey: spkiFor(wallet),
    KeySpec: KeySpec.ECC_SECG_P256K1,
    KeyUsage: KeyUsageType.SIGN_VERIFY,
    ...over
  }
}

/** A `GetPublicKey` response for an Ed25519 signing key. */
function ed25519PublicKeyResponse(
  keypair: Keypair,
  keyArn: string,
  over: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    KeyId: keyArn,
    PublicKey: ed25519SpkiFor(keypair),
    KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
    KeyUsage: KeyUsageType.SIGN_VERIFY,
    ...over
  }
}

/** A `Sign` response carrying `keypair`'s real detached signature of `message`. */
function signResponse(keypair: Keypair, message: Uint8Array): Record<string, unknown> {
  return { Signature: nacl.sign.detached(message, keypair.secretKey) }
}

/**
 * RFC 8410 section 10.1's example SubjectPublicKeyInfo — the known-answer
 * vector nodeop's `spki_der_to_ed25519_public_key` test decodes too.
 */
const Rfc8410ExampleSpki = Uint8Array.of(
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00, 0x19,
  0xbf, 0x44, 0x09, 0x69, 0x84, 0xcd, 0xfe, 0x85, 0x41, 0xba, 0xc1, 0x67, 0xdc,
  0x3b, 0x96, 0xc8, 0x50, 0x86, 0xaa, 0x30, 0xb6, 0xb6, 0xcb, 0x0c, 0x5c, 0x38,
  0xad, 0x70, 0x31, 0x66, 0xe1
)

const Region = "us-east-1"
const AliasName = "alias/wire/dev/batchop-a/EM"
const SolanaAliasName = "alias/wire/dev/batchop-a/ED"
/** The alias the harness renders for the same operator's K1 (WIRE account) key. */
const WireAliasName = "alias/wire/dev/batchop-a/K1"
const KeyArn =
  "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555"
/** The ARN of a multi-Region key — AWS gives such a key an `mrk-` key id. */
const MultiRegionKeyArn =
  "arn:aws:kms:us-east-1:123456789012:key/mrk-0123456789abcdef0123456789abcdef"

/** A legacy transaction whose fee payer + blockhash are set, as `submit` sets them. */
function preparedTransaction(payer: PublicKey): Transaction {
  const transaction = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: payer, lamports: 1 })
  )
  transaction.feePayer = payer
  transaction.recentBlockhash = Keypair.generate().publicKey.toBase58()
  return transaction
}

/** A v0 transaction with the same single transfer. */
function preparedVersionedTransaction(payer: PublicKey): VersionedTransaction {
  return new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [
        SystemProgram.transfer({ fromPubkey: payer, toPubkey: payer, lamports: 1 })
      ]
    }).compileToV0Message()
  )
}

describe("KMSClientProvider (jest module mock — no live AWS)", () => {
  beforeEach(() => {
    mockSend.mockReset()
  })

  describe("aliasAccountSegment", () => {
    it("maps a WIRE handle's dots to dashes — the one character KMS forbids in an alias", () => {
      expect(KMSClientProvider.aliasAccountSegment("batchop.a")).toBe("batchop-a")
      expect(KMSClientProvider.aliasAccountSegment("a.b.c")).toBe("a-b-c")
    })

    it("leaves a dot-less handle unchanged (the mapping is injective — WIRE names carry no dash)", () => {
      expect(KMSClientProvider.aliasAccountSegment("node_00")).toBe("node_00")
      expect(KMSClientProvider.aliasAccountSegment("batchopaaaa")).toBe(
        "batchopaaaa"
      )
    })
  })

  describe("assertAliasName", () => {
    it("accepts a harness-rendered alias and returns it", () => {
      expect(KMSClientProvider.assertAliasName(AliasName)).toBe(AliasName)
      expect(
        KMSClientProvider.assertAliasName("alias/wire/prod/node_00/EM_v2")
      ).toBe("alias/wire/prod/node_00/EM_v2")
    })

    it("rejects a dotted alias — the unmapped WIRE handle", () => {
      expect(() =>
        KMSClientProvider.assertAliasName("alias/wire/dev/batchop.a/EM")
      ).toThrow(/is not a KMS alias name/)
    })

    it("rejects an alias missing the alias/ prefix, and an empty tail", () => {
      expect(() =>
        KMSClientProvider.assertAliasName("wire/dev/batchop-a/EM")
      ).toThrow(/must start with alias\//)
      expect(() => KMSClientProvider.assertAliasName("alias/")).toThrow(
        /is not a KMS alias name/
      )
    })
  })

  describe("isMultiRegionKeyArn", () => {
    it("pins the mark AWS gives a multi-Region key id", () => {
      expect(KMSClientProvider.MultiRegionKeyIdPrefix).toBe("mrk-")
    })

    it("reads the key id after key/ of a key ARN — true for an mrk- id, false for a plain one", () => {
      expect(KMSClientProvider.isMultiRegionKeyArn(MultiRegionKeyArn)).toBe(
        true
      )
      expect(KMSClientProvider.isMultiRegionKeyArn(KeyArn)).toBe(false)
    })

    it("reads a bare key id the same way", () => {
      expect(
        KMSClientProvider.isMultiRegionKeyArn(
          "mrk-0123456789abcdef0123456789abcdef"
        )
      ).toBe(true)
      expect(
        KMSClientProvider.isMultiRegionKeyArn(
          "11111111-2222-3333-4444-555555555555"
        )
      ).toBe(false)
    })

    it("an alias ARN or alias name names no key id and is never multi-Region — even one spelling key/mrk- inside the alias", () => {
      expect(
        KMSClientProvider.isMultiRegionKeyArn(
          `arn:aws:kms:us-east-1:123456789012:${AliasName}`
        )
      ).toBe(false)
      expect(
        KMSClientProvider.isMultiRegionKeyArn(
          "arn:aws:kms:us-east-1:123456789012:alias/wire/key/mrk-decoy"
        )
      ).toBe(false)
      expect(KMSClientProvider.isMultiRegionKeyArn(AliasName)).toBe(false)
      expect(KMSClientProvider.isMultiRegionKeyArn("")).toBe(false)
    })
  })

  describe("compressedPointFromSpki", () => {
    it("compresses the uncompressed point a DER SPKI ends with — exactly ethers' compression", () => {
      const wallet = ethers.Wallet.createRandom(),
        compressed = KMSClientProvider.compressedPointFromSpki(spkiFor(wallet))
      expect(compressed).toHaveLength(KMSClientProvider.CompressedPointLength)
      expect(compressed).toEqual(compressedFor(wallet))
      // The compressed point IS the key's identity: it derives the same address.
      expect(ethers.computeAddress(ethers.hexlify(compressed))).toBe(
        wallet.address
      )
    })

    it("rejects a buffer too short to carry an uncompressed point", () => {
      expect(() =>
        KMSClientProvider.compressedPointFromSpki(new Uint8Array(10))
      ).toThrow(/too short to carry an uncompressed secp256k1 point/)
    })

    it("rejects a trailing point whose marker byte is not 0x04", () => {
      const spki = spkiFor(ethers.Wallet.createRandom())
      spki[spki.length - KMSClientProvider.UncompressedPointLength] = 0x02
      expect(() => KMSClientProvider.compressedPointFromSpki(spki)).toThrow(
        /does not end with an uncompressed secp256k1 point \(marker 0x2\)/
      )
    })
  })

  describe("ed25519PublicKeyFromSpki", () => {
    it("decodes RFC 8410 section 10.1's example SPKI to its 32-byte key (the known-answer vector)", () => {
      expect(Rfc8410ExampleSpki).toHaveLength(KMSClientProvider.Ed25519SpkiLength)
      expect(KMSClientProvider.ed25519PublicKeyFromSpki(Rfc8410ExampleSpki)).toEqual(
        Rfc8410ExampleSpki.slice(KMSClientProvider.Ed25519SpkiPrefix.length)
      )
    })

    it("decodes a KMS-shaped SPKI to the keypair's own point — whose base58 IS the Solana key", () => {
      const keypair = Keypair.generate(),
        decoded = KMSClientProvider.ed25519PublicKeyFromSpki(ed25519SpkiFor(keypair))
      expect(decoded).toHaveLength(KMSClientProvider.Ed25519PublicKeyLength)
      expect(new PublicKey(decoded).toBase58()).toBe(keypair.publicKey.toBase58())
    })

    it("rejects a secp256k1 SPKI — the wrong length is the first thing it sees", () => {
      expect(() =>
        KMSClientProvider.ed25519PublicKeyFromSpki(spkiFor(ethers.Wallet.createRandom()))
      ).toThrow(/is not an Ed25519 SubjectPublicKeyInfo \(44 bytes\)/)
    })

    it("rejects a 44-byte SPKI whose AlgorithmIdentifier is not bare id-Ed25519", () => {
      const withParameters = ed25519SpkiFor(Keypair.generate())
      // A NULL parameter where RFC 8410 forbids any: the header no longer matches.
      withParameters[3] = 0x07
      withParameters[9] = 0x05
      expect(() => KMSClientProvider.ed25519PublicKeyFromSpki(withParameters)).toThrow(
        /does not carry id-Ed25519 \(1\.3\.101\.112\) with no parameters/
      )
    })

    it("rejects a key of another length", () => {
      const shortKey = Uint8Array.of(
        ...KMSClientProvider.Ed25519SpkiPrefix,
        ...Keypair.generate().publicKey.toBytes().slice(1)
      )
      expect(() => KMSClientProvider.ed25519PublicKeyFromSpki(shortKey)).toThrow(
        /SPKI of 43 bytes is not an Ed25519 SubjectPublicKeyInfo/
      )
    })
  })

  describe("getPublicKey", () => {
    it("returns the key ARN + compressed point of a secp256k1 SIGN_VERIFY key for an EM key", async () => {
      const wallet = ethers.Wallet.createRandom()
      mockSend.mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
      const publicKey = await KMSClientProvider.getPublicKey(
        Region,
        AliasName,
        KeyType.EM
      )
      expect(publicKey).toEqual({
        keyArn: KeyArn,
        keyType: KeyType.EM,
        multiRegion: false,
        publicKey: compressedFor(wallet)
      })
      expect(sentCommands()).toEqual([
        { kind: "GetPublicKey", input: { KeyId: AliasName } }
      ])
    })

    it("returns the key ARN + 32-byte point of an Ed25519 SIGN_VERIFY key for an ED key", async () => {
      const keypair = Keypair.generate()
      mockSend.mockResolvedValueOnce(ed25519PublicKeyResponse(keypair, KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, SolanaAliasName, KeyType.ED)
      ).resolves.toEqual({
        keyArn: KeyArn,
        keyType: KeyType.ED,
        multiRegion: false,
        publicKey: keypair.publicKey.toBytes()
      })
    })

    it("returns the key ARN + compressed point of a secp256k1 SIGN_VERIFY key for a K1 key — the EM spec, a batch operator's WIRE account key", async () => {
      const privateKey = randomWireKey()
      mockSend.mockResolvedValueOnce(k1PublicKeyResponse(privateKey, KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, WireAliasName, KeyType.K1)
      ).resolves.toEqual({
        keyArn: KeyArn,
        keyType: KeyType.K1,
        multiRegion: false,
        publicKey: privateKey.toPublic().data.array
      })
      expect(sentCommands()).toEqual([
        { kind: "GetPublicKey", input: { KeyId: WireAliasName } }
      ])
    })

    it("reads the multi-Region mark off the key ARN — true for an mrk- key id, false for a plain one (GetPublicKey reports no flag)", async () => {
      const wallet = ethers.Wallet.createRandom()
      mockSend
        .mockResolvedValueOnce(publicKeyResponse(wallet, MultiRegionKeyArn))
        .mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).resolves.toMatchObject({ keyArn: MultiRegionKeyArn, multiRegion: true })
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).resolves.toMatchObject({ keyArn: KeyArn, multiRegion: false })
    })

    it("rejects an Ed25519 key for a K1 key — a WIRE account key is secp256k1", async () => {
      mockSend.mockResolvedValueOnce(ed25519PublicKeyResponse(Keypair.generate(), KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, WireAliasName, KeyType.K1)
      ).rejects.toThrow(
        /is a ECC_NIST_EDWARDS25519 key, not ECC_SECG_P256K1 \(the spec a K1 key needs\)/
      )
    })

    it("rejects a key of another spec — an RSA key cannot sign for ethereum", async () => {
      mockSend.mockResolvedValueOnce(
        publicKeyResponse(ethers.Wallet.createRandom(), KeyArn, {
          KeySpec: KeySpec.RSA_2048
        })
      )
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/is a RSA_2048 key, not ECC_SECG_P256K1/)
    })

    it("rejects the OTHER custodied curve's spec — an Ed25519 key cannot sign for ethereum, nor a secp256k1 key for solana", async () => {
      mockSend.mockResolvedValueOnce(ed25519PublicKeyResponse(Keypair.generate(), KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/is a ECC_NIST_EDWARDS25519 key, not ECC_SECG_P256K1/)
      mockSend.mockResolvedValueOnce(publicKeyResponse(ethers.Wallet.createRandom(), KeyArn))
      await expect(
        KMSClientProvider.getPublicKey(Region, SolanaAliasName, KeyType.ED)
      ).rejects.toThrow(/is a ECC_SECG_P256K1 key, not ECC_NIST_EDWARDS25519/)
    })

    it("rejects a key whose usage is not SIGN_VERIFY", async () => {
      mockSend.mockResolvedValueOnce(
        publicKeyResponse(ethers.Wallet.createRandom(), KeyArn, {
          KeyUsage: KeyUsageType.ENCRYPT_DECRYPT
        })
      )
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/is a ENCRYPT_DECRYPT key, not SIGN_VERIFY/)
    })

    it("rejects a response carrying no public key", async () => {
      mockSend.mockResolvedValueOnce({ KeyId: KeyArn })
      await expect(
        KMSClientProvider.getPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/returned no public key/)
    })

    it("requires a region — a KMS key is regional", async () => {
      await expect(
        KMSClientProvider.getPublicKey("", AliasName, KeyType.EM)
      ).rejects.toThrow(/a KMS key is regional — region is required/)
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe("tryGetPublicKey (the adopt probe)", () => {
    it("returns the public identity when the alias resolves — for either curve", async () => {
      const wallet = ethers.Wallet.createRandom(),
        keypair = Keypair.generate()
      mockSend
        .mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
        .mockResolvedValueOnce(ed25519PublicKeyResponse(keypair, KeyArn))
      await expect(
        KMSClientProvider.tryGetPublicKey(Region, AliasName, KeyType.EM)
      ).resolves.toEqual({
        keyArn: KeyArn,
        keyType: KeyType.EM,
        multiRegion: false,
        publicKey: compressedFor(wallet)
      })
      await expect(
        KMSClientProvider.tryGetPublicKey(Region, SolanaAliasName, KeyType.ED)
      ).resolves.toEqual({
        keyArn: KeyArn,
        keyType: KeyType.ED,
        multiRegion: false,
        publicKey: keypair.publicKey.toBytes()
      })
    })

    it("returns nothing on NotFoundException — matched BY NAME, the alias simply does not exist", async () => {
      mockSend.mockRejectedValueOnce(
        kmsError("NotFoundException", `Alias ${AliasName} is not found.`)
      )
      await expect(
        KMSClientProvider.tryGetPublicKey(Region, AliasName, KeyType.EM)
      ).resolves.toBeNull()
    })

    it("RETHROWS every other failure — AccessDenied is not 'nothing to adopt'", async () => {
      mockSend.mockRejectedValueOnce(
        kmsError(
          "AccessDeniedException",
          "not authorized to perform kms:GetPublicKey"
        )
      )
      await expect(
        KMSClientProvider.tryGetPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/not authorized/)
    })

    it("RETHROWS a wrong-spec key rather than minting a replacement for it", async () => {
      mockSend.mockResolvedValueOnce(
        publicKeyResponse(ethers.Wallet.createRandom(), KeyArn, {
          KeySpec: KeySpec.ECC_NIST_P256
        })
      )
      await expect(
        KMSClientProvider.tryGetPublicKey(Region, AliasName, KeyType.EM)
      ).rejects.toThrow(/not ECC_SECG_P256K1/)
    })
  })

  describe("delegateKeyPolicy", () => {
    /** The account the key belongs to. */
    const KeyAccount = { partition: "aws", accountId: "111111111111" }
    /** The governance admin role, in the key's account. */
    const AdminArn = "arn:aws:iam::111111111111:role/wire-governance-admin"
    /** The panic key's signer, in a third account. */
    const SignerArn = "arn:aws:iam::333333333333:role/wire-panic-signer"

    it("lets the key's account only read the key, its policies and grants and bind its alias, the admin alone administer it and the signer alone sign — the signer in another account", () => {
      expect(
        JSON.parse(KMSClientProvider.delegateKeyPolicy(KeyAccount, AdminArn, SignerArn))
      ).toEqual({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "KeyAccountReadsTheKey",
            Effect: "Allow",
            Principal: { AWS: "arn:aws:iam::111111111111:root" },
            Action: [
              "kms:DescribeKey",
              "kms:GetPublicKey",
              "kms:GetKeyPolicy",
              "kms:ListKeyPolicies",
              "kms:ListGrants",
              "kms:CreateAlias"
            ],
            Resource: "*"
          },
          {
            Sid: "AdminAdministersTheKey",
            Effect: "Allow",
            Principal: { AWS: AdminArn },
            Action: [...KMSClientProvider.KeyAdministrationActions],
            Resource: "*"
          },
          {
            Sid: "SignerSigns",
            Effect: "Allow",
            Principal: { AWS: SignerArn },
            Action: ["kms:Sign", "kms:GetPublicKey", "kms:DescribeKey"],
            Resource: "*"
          }
        ]
      })
    })

    it("never lets the key's account or the admin sign, grant or change the policy through the account", () => {
      expect(KMSClientProvider.KeyAccountActions).not.toContain("kms:Sign")
      expect(KMSClientProvider.KeyAccountActions).not.toContain("kms:PutKeyPolicy")
      expect(KMSClientProvider.KeyAccountActions).not.toContain("kms:CreateGrant")
      expect(KMSClientProvider.KeyAdministrationActions).not.toContain("kms:Sign")
      expect(KMSClientProvider.KeyAdministrationActions).not.toContain("kms:CreateGrant")
    })

    it("keeps the key account's partition", () => {
      const policy = JSON.parse(
        KMSClientProvider.delegateKeyPolicy(
          { partition: "aws-us-gov", accountId: "111111111111" },
          "arn:aws-us-gov:iam::111111111111:user/admin",
          "arn:aws-us-gov:iam::333333333333:user/judge"
        )
      )
      expect(policy.Statement[0].Principal).toEqual({
        AWS: "arn:aws-us-gov:iam::111111111111:root"
      })
    })

    it.each([
      ["an admin in another account", "arn:aws:iam::222222222222:role/wire-governance-admin", /is in aws account 222222222222, but the delegate key belongs to aws account 111111111111: KMS refuses PutKeyPolicy across accounts/],
      ["an admin in another partition", "arn:aws-us-gov:iam::111111111111:role/wire-governance-admin", /is in aws-us-gov account 111111111111/]
    ])("refuses %s", (_case, adminArn, refusal) => {
      expect(() =>
        KMSClientProvider.delegateKeyPolicy(KeyAccount, adminArn, SignerArn)
      ).toThrow(refusal)
    })

    it.each([
      ["an admin that is an account root", "arn:aws:iam::111111111111:root", SignerArn],
      ["a signer that is an account root", AdminArn, "arn:aws:iam::333333333333:root"],
      ["a signer that is no ARN", AdminArn, "wire-panic-signer"]
    ])("refuses %s", (_case, adminArn, signerArn) => {
      expect(() =>
        KMSClientProvider.delegateKeyPolicy(KeyAccount, adminArn, signerArn)
      ).toThrow(/is not an IAM role or user ARN/)
    })
  })

  describe("isSameKeyPolicy", () => {
    /** The principal of a parsed policy statement. */
    interface PolicyPrincipal {
      AWS: string | string[]
    }

    /** The members of a parsed policy statement the case rewrites. */
    interface PolicyStatement {
      Action: string[]
      Principal: PolicyPrincipal
    }

    const policy = KMSClientProvider.delegateKeyPolicy(
      { partition: "aws", accountId: "111111111111" },
      "arn:aws:iam::111111111111:role/admin",
      "arn:aws:iam::333333333333:role/signer"
    )

    it("ignores statement order, action order and a single value spelled without its array", () => {
      const document = JSON.parse(policy)
      document.Statement.reverse()
      document.Statement.forEach((statement: PolicyStatement) => {
        statement.Action.reverse()
        statement.Principal.AWS = [statement.Principal.AWS as string]
      })
      expect(KMSClientProvider.isSameKeyPolicy(JSON.stringify(document, null, 2), policy)).toBe(true)
    })

    it("ignores the order of the members inside a statement, which would otherwise move it", () => {
      const document = JSON.parse(policy)
      // Rewrite every statement with its members in reverse order, keeping their values.
      document.Statement = document.Statement.map((statement: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(statement).reverse())
      )
      document.Statement.reverse()
      expect(KMSClientProvider.isSameKeyPolicy(JSON.stringify(document), policy)).toBe(true)
      expect(
        KMSClientProvider.isSameKeyPolicy(
          JSON.stringify(Object.fromEntries(Object.entries(document).reverse())),
          policy
        )
      ).toBe(true)
    })

    it("tells apart a policy that grants kms:Sign to another principal, or adds a statement", () => {
      const another = JSON.parse(policy),
        extra = JSON.parse(policy)
      another.Statement[2].Principal.AWS = "arn:aws:iam::444444444444:role/someone"
      extra.Statement.push({
        Sid: "Everyone",
        Effect: "Allow",
        Principal: { AWS: "arn:aws:iam::111111111111:root" },
        Action: "kms:Sign",
        Resource: "*"
      })
      expect(KMSClientProvider.isSameKeyPolicy(JSON.stringify(another), policy)).toBe(false)
      expect(KMSClientProvider.isSameKeyPolicy(JSON.stringify(extra), policy)).toBe(false)
    })
  })

  describe("arnAccountOf", () => {
    it("reads a key ARN's partition and account", () => {
      expect(KMSClientProvider.arnAccountOf(MultiRegionKeyArn)).toEqual({
        partition: MultiRegionKeyArn.split(":")[1],
        accountId: MultiRegionKeyArn.split(":")[4]
      })
    })

    it("reads an IAM role ARN's partition and account", () => {
      expect(
        KMSClientProvider.arnAccountOf("arn:aws-us-gov:iam::210987654321:role/wire-admin")
      ).toEqual({ partition: "aws-us-gov", accountId: "210987654321" })
    })

    it("refuses a value that is no ARN", () => {
      expect(() => KMSClientProvider.arnAccountOf("mrk-1234")).toThrow(/is not an ARN/)
    })
  })

  describe("relatedKeys", () => {
    /** A key ARN in `region` with key id `keyId`. */
    const keyArn = (region: string, keyId: string) =>
      `arn:aws:kms:${region}:123456789012:key/${keyId}`
    /** A primary in `Region` and its replica in eu-west-1. */
    const primary = { Arn: keyArn(Region, "mrk-1"), Region },
      replica = { Arn: keyArn("eu-west-1", "mrk-1"), Region: "eu-west-1" }

    /** A key as a `MultiRegionConfiguration` names it. */
    interface KeyReference {
      Arn: string
      Region: string
    }

    /** The `DescribeKey` answer for a multi-Region key. */
    function described(
      key: KeyReference,
      type: string,
      primaryKey: KeyReference,
      replicaKeys: KeyReference[],
      origin = "AWS_KMS"
    ) {
      return {
        KeyMetadata: {
          Arn: key.Arn,
          Origin: origin,
          MultiRegion: true,
          MultiRegionConfiguration: {
            MultiRegionKeyType: type,
            PrimaryKey: primaryKey,
            ReplicaKeys: replicaKeys
          }
        }
      }
    }

    it("is the key alone for a single-Region key, with its origin", async () => {
      mockSend.mockResolvedValueOnce({
        KeyMetadata: { Arn: keyArn(Region, "1234"), Origin: "EXTERNAL", MultiRegion: false }
      })
      await expect(KMSClientProvider.relatedKeys(Region, AliasName)).resolves.toEqual([
        { arn: keyArn(Region, "1234"), region: Region, origin: "EXTERNAL", generatedInKMS: false }
      ])
      expect(sentCommands()).toEqual([{ kind: "DescribeKey", input: { KeyId: AliasName } }])
    })

    it("from a primary, describes each replica it lists and requires each to name it", async () => {
      mockSend
        .mockResolvedValueOnce(described(primary, "PRIMARY", primary, [replica]))
        .mockResolvedValueOnce(described(replica, "REPLICA", primary, [replica]))
      await expect(KMSClientProvider.relatedKeys(Region, AliasName)).resolves.toEqual([
        { arn: primary.Arn, region: Region, origin: "AWS_KMS", generatedInKMS: true },
        { arn: replica.Arn, region: "eu-west-1", origin: "AWS_KMS", generatedInKMS: true }
      ])
      expect(sentCommands()[1]).toEqual({ kind: "DescribeKey", input: { KeyId: replica.Arn } })
    })

    it("from a replica, describes its primary and keeps the replica itself in the family", async () => {
      mockSend
        .mockResolvedValueOnce(described(replica, "REPLICA", primary, [replica]))
        .mockResolvedValueOnce(described(primary, "PRIMARY", primary, [replica]))
      await expect(KMSClientProvider.relatedKeys("eu-west-1", AliasName)).resolves.toEqual([
        { arn: primary.Arn, region: Region, origin: "AWS_KMS", generatedInKMS: true },
        { arn: replica.Arn, region: "eu-west-1", origin: "AWS_KMS", generatedInKMS: true }
      ])
      // The replica's own description is reused, never fetched twice.
      expect(sentCommands().map(command => command.input.KeyId)).toEqual([AliasName, primary.Arn])
    })

    it("fails when the primary's description does not list the replica the alias names", async () => {
      mockSend
        .mockResolvedValueOnce(described(replica, "REPLICA", primary, [replica]))
        .mockResolvedValueOnce(described(primary, "PRIMARY", primary, []))
      await expect(KMSClientProvider.relatedKeys("eu-west-1", AliasName)).rejects.toThrow(
        `replica ${replica.Arn} in eu-west-1 names primary ${primary.Arn} in ${Region}, whose description does not list it among its replicas (none) — the descriptions disagree`
      )
    })

    it("fails when a listed replica names another primary", async () => {
      const other = { Arn: keyArn("ap-south-1", "mrk-9"), Region: "ap-south-1" }
      mockSend
        .mockResolvedValueOnce(described(primary, "PRIMARY", primary, [replica]))
        .mockResolvedValueOnce(described(replica, "REPLICA", other, [replica]))
      await expect(KMSClientProvider.relatedKeys(Region, AliasName)).rejects.toThrow(
        `lists replica ${replica.Arn} in eu-west-1, which describes itself as a REPLICA key of primary ${other.Arn} — the descriptions disagree`
      )
    })

    it.each([
      ["the alias's own replica", "eu-west-1", true],
      ["another replica", Region, false]
    ])("fails when %s lists a sibling its primary does not, in any order", async (_case, aliasRegion, aliasOnReplica) => {
      const sibling = { Arn: keyArn("ap-south-1", "mrk-1"), Region: "ap-south-1" },
        replicaDescription = described(replica, "REPLICA", primary, [sibling, replica]),
        primaryDescription = described(primary, "PRIMARY", primary, [replica])
      if (aliasOnReplica) {
        mockSend.mockResolvedValueOnce(replicaDescription).mockResolvedValueOnce(primaryDescription)
      } else {
        mockSend.mockResolvedValueOnce(primaryDescription).mockResolvedValueOnce(replicaDescription)
      }
      await expect(KMSClientProvider.relatedKeys(aliasRegion, AliasName)).rejects.toThrow(
        `replica ${replica.Arn} in eu-west-1 lists replicas (${sibling.Arn} in ap-south-1, ${replica.Arn} in eu-west-1), but its primary ${primary.Arn} in ${Region} lists (${replica.Arn} in eu-west-1) — the descriptions disagree`
      )
    })

    it("accepts a replica that lists the same replica set in another order", async () => {
      const sibling = { Arn: keyArn("ap-south-1", "mrk-1"), Region: "ap-south-1" }
      mockSend
        .mockResolvedValueOnce(described(primary, "PRIMARY", primary, [replica, sibling]))
        .mockResolvedValueOnce(described(replica, "REPLICA", primary, [sibling, replica]))
        .mockResolvedValueOnce(described(sibling, "REPLICA", primary, [replica, sibling]))
      await expect(KMSClientProvider.relatedKeys(Region, AliasName)).resolves.toHaveLength(3)
    })

    it("fails when a multi-Region key is described without its configuration", async () => {
      mockSend.mockResolvedValueOnce({
        KeyMetadata: { Arn: primary.Arn, Origin: "AWS_KMS", MultiRegion: true }
      })
      await expect(KMSClientProvider.relatedKeys(Region, AliasName)).rejects.toThrow(
        "is not described as a multi-Region key with its configuration"
      )
    })
  })

  describe("a denied verification read", () => {
    it.each([
      ["kms:DescribeKey", () => KMSClientProvider.relatedKeys(Region, MultiRegionKeyArn)],
      ["kms:GetKeyPolicy", () => KMSClientProvider.getKeyPolicy(Region, MultiRegionKeyArn)],
      ["kms:ListKeyPolicies", () => KMSClientProvider.listKeyPolicyNames(Region, MultiRegionKeyArn)],
      ["kms:ListGrants", () => KMSClientProvider.listGrantIds(Region, MultiRegionKeyArn)]
    ])("names %s, the key and the region, keeping AWS's refusal as the cause", async (action, read) => {
      const denial = Object.assign(new Error("not authorized to perform this operation"), {
        name: "AccessDeniedException"
      })
      mockSend.mockRejectedValueOnce(denial)
      const result = read()
      await expect(result).rejects.toThrow(
        `${action} on ${MultiRegionKeyArn} in ${Region} was denied`
      )
      await expect(result).rejects.toHaveProperty("cause", denial)
    })

    it("passes any other failure through as it is", async () => {
      const throttled = Object.assign(new Error("rate exceeded"), { name: "ThrottlingException" })
      mockSend.mockRejectedValueOnce(throttled)
      await expect(KMSClientProvider.listGrantIds(Region, MultiRegionKeyArn)).rejects.toBe(throttled)
    })
  })

  describe("listKeyPolicyNames / listGrantIds", () => {
    it("list a key's policy names and grant ids, and whether KMS cut either short", async () => {
      mockSend
        .mockResolvedValueOnce({ PolicyNames: ["default"], Truncated: false })
        .mockResolvedValueOnce({ Grants: [{ GrantId: "g-1" }], Truncated: true })
      await expect(
        KMSClientProvider.listKeyPolicyNames(Region, MultiRegionKeyArn)
      ).resolves.toEqual({ items: ["default"], truncated: false })
      await expect(
        KMSClientProvider.listGrantIds(Region, MultiRegionKeyArn)
      ).resolves.toEqual({ items: ["g-1"], truncated: true })
      expect(sentCommands()).toEqual([
        { kind: "ListKeyPolicies", input: { KeyId: MultiRegionKeyArn } },
        { kind: "ListGrants", input: { KeyId: MultiRegionKeyArn } }
      ])
    })
  })

  describe("getKeyPolicy", () => {
    it("reads the key's default policy by its ARN", async () => {
      mockSend.mockResolvedValueOnce({ Policy: "{}" })
      await expect(KMSClientProvider.getKeyPolicy(Region, MultiRegionKeyArn)).resolves.toBe("{}")
      expect(sentCommands()).toEqual([
        { kind: "GetKeyPolicy", input: { KeyId: MultiRegionKeyArn, PolicyName: "default" } }
      ])
    })
  })

  describe("createKey", () => {
    /** The console appender's `append`, spied so the orphan line `createKey` logs is observable (and never printed). */
    let consoleAppend: jest.SpyInstance

    beforeEach(() => {
      consoleAppend = jest
        .spyOn(ConsoleAppender.prototype, "append")
        .mockImplementation(() => undefined)
    })

    afterEach(() => {
      consoleAppend.mockRestore()
    })

    /** Every error logged so far — the messages of the `error` records the console appender received. */
    function errorsLogged(): string[] {
      return consoleAppend.mock.calls
        .map(([record]: [LogRecord]) => record)
        .filter(record => record.level === Level.error)
        .map(record => record.message)
    }

    /** Answer CreateKey → CreateAlias → GetPublicKey for `wallet`'s key — a multi-Region key, as KMS mints when asked. */
    function answerCreation(wallet: ethers.HDNodeWallet): void {
      mockSend
        .mockResolvedValueOnce({ KeyMetadata: { Arn: MultiRegionKeyArn } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(publicKeyResponse(wallet, MultiRegionKeyArn))
    }

    it("creates a secp256k1 SIGN_VERIFY multi-Region key for an EM key, binds the alias to its ARN, then reads the key back through the alias", async () => {
      const wallet = ethers.Wallet.createRandom()
      answerCreation(wallet)
      const created = await KMSClientProvider.createKey(
        Region,
        AliasName,
        KeyType.EM,
        "batch operator batchop.a — ethereum outpost key (EM)"
      )
      expect(created).toEqual({
        keyArn: MultiRegionKeyArn,
        keyType: KeyType.EM,
        multiRegion: true,
        publicKey: compressedFor(wallet)
      })
      expect(sentCommands()).toEqual([
        {
          kind: "CreateKey",
          input: {
            KeySpec: KeySpec.ECC_SECG_P256K1,
            KeyUsage: KeyUsageType.SIGN_VERIFY,
            Description: "batch operator batchop.a — ethereum outpost key (EM)",
            MultiRegion: true
          }
        },
        {
          kind: "CreateAlias",
          input: { AliasName, TargetKeyId: MultiRegionKeyArn }
        },
        { kind: "GetPublicKey", input: { KeyId: AliasName } }
      ])
      // No `Tags` key at all when none were supplied.
      expect(sentCommands()[0].input).not.toHaveProperty("Tags")
    })

    it("passes a key policy to CreateKey when given, and none otherwise", async () => {
      const wallet = ethers.Wallet.createRandom(),
        policy = KMSClientProvider.delegateKeyPolicy(
          { partition: "aws", accountId: "123456789012" },
          "arn:aws:iam::123456789012:role/wire-governance-admin",
          "arn:aws:iam::123456789012:role/wire-judge-signer"
        )
      answerCreation(wallet)
      await KMSClientProvider.createKey(Region, AliasName, KeyType.K1, "bond.judge owner and active", [], policy)
      // The caller is deliberately not the key's administrator, so the lockout check is bypassed.
      expect(sentCommands()[0].input).toMatchObject({
        Policy: policy,
        BypassPolicyLockoutSafetyCheck: true
      })
      mockSend.mockReset()
      answerCreation(wallet)
      await KMSClientProvider.createKey(Region, AliasName, KeyType.K1, "batchop.a K1")
      const plain = sentCommands().find(command => command.kind === "CreateKey").input
      expect(plain).not.toHaveProperty("Policy")
      expect(plain).not.toHaveProperty("BypassPolicyLockoutSafetyCheck")
    })

    it("creates an ECC_NIST_EDWARDS25519 SIGN_VERIFY multi-Region key for an ED key and reads back its 32-byte point", async () => {
      const keypair = Keypair.generate()
      mockSend
        .mockResolvedValueOnce({ KeyMetadata: { Arn: MultiRegionKeyArn } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(
          ed25519PublicKeyResponse(keypair, MultiRegionKeyArn)
        )
      await expect(
        KMSClientProvider.createKey(
          Region,
          SolanaAliasName,
          KeyType.ED,
          "batchop.a ED signing key"
        )
      ).resolves.toEqual({
        keyArn: MultiRegionKeyArn,
        keyType: KeyType.ED,
        multiRegion: true,
        publicKey: keypair.publicKey.toBytes()
      })
      expect(sentCommands()[0]).toEqual({
        kind: "CreateKey",
        input: {
          KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
          KeyUsage: KeyUsageType.SIGN_VERIFY,
          Description: "batchop.a ED signing key",
          MultiRegion: true
        }
      })
    })

    it("creates a secp256k1 SIGN_VERIFY multi-Region key for a K1 key — the same spec as EM — and reads back its compressed point as a K1 identity", async () => {
      const privateKey = randomWireKey()
      mockSend
        .mockResolvedValueOnce({ KeyMetadata: { Arn: MultiRegionKeyArn } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(
          k1PublicKeyResponse(privateKey, MultiRegionKeyArn)
        )
      await expect(
        KMSClientProvider.createKey(
          Region,
          WireAliasName,
          KeyType.K1,
          "batch operator batchop.a — WIRE account key (K1)"
        )
      ).resolves.toEqual({
        keyArn: MultiRegionKeyArn,
        keyType: KeyType.K1,
        multiRegion: true,
        publicKey: privateKey.toPublic().data.array
      })
      expect(sentCommands()).toEqual([
        {
          kind: "CreateKey",
          input: {
            KeySpec: KeySpec.ECC_SECG_P256K1,
            KeyUsage: KeyUsageType.SIGN_VERIFY,
            Description: "batch operator batchop.a — WIRE account key (K1)",
            MultiRegion: true
          }
        },
        {
          kind: "CreateAlias",
          input: { AliasName: WireAliasName, TargetKeyId: MultiRegionKeyArn }
        },
        { kind: "GetPublicKey", input: { KeyId: WireAliasName } }
      ])
    })

    it("REFUSES a CreateKey response whose key is not multi-Region — KMS did not honour the flag — before any alias is bound: the created key is an ORPHAN, logged and thrown with its ARN, the alias and the region, the assertion kept as the cause", async () => {
      mockSend.mockResolvedValueOnce({ KeyMetadata: { Arn: KeyArn } })
      const failure = await rejectionOf(
        KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "p")
      )
      expect(failure).toBeInstanceOf(NestedError)
      expect(failure.message).toMatch(
        new RegExp(
          `created key ${KeyArn} in ${Region} is orphaned — binding ${AliasName} to it failed, so the key is billable and invisible to adoption; alias it or schedule its deletion by hand \\(the harness has no delete permission\\)`
        )
      )
      expect(failure.message).toContain(
        `(keyArn=${KeyArn}, aliasName=${AliasName}, region=${Region})`
      )
      expect(failure.context).toEqual({
        keyArn: KeyArn,
        aliasName: AliasName,
        region: Region
      })
      expect(failure.causes).toHaveLength(1)
      expect(failure.cause).toBe(failure.causes[0])
      expect(failure.causes[0].message).toMatch(
        /returned arn:aws:kms:us-east-1:123456789012:key\/11111111-2222-3333-4444-555555555555, which is not a multi-Region key \(its key id must begin with mrk-\)/
      )
      expect(sentCommands().map(command => command.kind)).toEqual(["CreateKey"])
      expect(errorsLogged()).toEqual([
        expect.stringMatching(
          new RegExp(
            `key ${KeyArn} in ${Region} is ORPHANED — created, but binding ${AliasName} to it failed \\(.*which is not a multi-Region key.*\\); it is billable and invisible to adoption — alias it or schedule its deletion by hand, the harness has no delete permission`
          )
        )
      ])
    })

    it("a CreateKey refusal is no orphan — nothing was created: it propagates as is and nothing is logged", async () => {
      mockSend.mockRejectedValueOnce(
        kmsError("LimitExceededException", "key limit reached")
      )
      const failure = await rejectionOf<Error>(
        KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "p")
      )
      expect(failure).not.toBeInstanceOf(NestedError)
      expect(failure.name).toBe("LimitExceededException")
      expect(failure.message).toBe("key limit reached")
      expect(errorsLogged()).toEqual([])
    })

    it("forwards the tags on the CreateKey itself", async () => {
      answerCreation(ethers.Wallet.createRandom())
      await KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "purpose", [
        { TagKey: "wire:platform-version", TagValue: "v4" }
      ])
      expect(sentCommands()[0].input.Tags).toEqual([
        { TagKey: "wire:platform-version", TagValue: "v4" }
      ])
    })

    it("validates the alias name FIRST — nothing is created for an illegal alias", async () => {
      await expect(
        KMSClientProvider.createKey(
          Region,
          "alias/wire/dev/batchop.a/EM",
          KeyType.EM,
          "p"
        )
      ).rejects.toThrow(/is not a KMS alias name/)
      expect(mockSend).not.toHaveBeenCalled()
    })

    it("fails when CreateKey returns no ARN, before any alias is bound", async () => {
      mockSend.mockResolvedValueOnce({ KeyMetadata: {} })
      await expect(
        KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "p")
      ).rejects.toThrow(/returned no key ARN/)
      expect(sentCommands().map(command => command.kind)).toEqual(["CreateKey"])
    })

    it("propagates a CreateAlias refusal (an alias already bound is never re-pointed) as an ORPHAN — the created key is logged and thrown with its ARN, the alias and the region, the refusal kept as the cause, and nothing is read back", async () => {
      mockSend
        .mockResolvedValueOnce({ KeyMetadata: { Arn: MultiRegionKeyArn } })
        .mockRejectedValueOnce(
          kmsError("AlreadyExistsException", `${AliasName} already exists`)
        )
      const failure = await rejectionOf(
        KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "p")
      )
      expect(failure).toBeInstanceOf(NestedError)
      expect(failure.message).toMatch(
        new RegExp(
          `created key ${MultiRegionKeyArn} in ${Region} is orphaned — binding ${AliasName} to it failed`
        )
      )
      expect(failure.context).toEqual({
        keyArn: MultiRegionKeyArn,
        aliasName: AliasName,
        region: Region
      })
      expect(
        failure.causes.map(({ name, message }) => `${name}: ${message}`)
      ).toEqual([`AlreadyExistsException: ${AliasName} already exists`])
      // The orphan is on the record at error level — ARN, region, alias and the refusal itself.
      expect(errorsLogged()).toEqual([
        expect.stringMatching(
          new RegExp(
            `key ${MultiRegionKeyArn} in ${Region} is ORPHANED — created, but binding ${AliasName} to it failed \\(${AliasName} already exists\\)`
          )
        )
      ])
      // No GetPublicKey through an alias that was never bound.
      expect(sentCommands().map(command => command.kind)).toEqual([
        "CreateKey",
        "CreateAlias"
      ])
    })

    it("a creation that binds its alias logs no orphan", async () => {
      answerCreation(ethers.Wallet.createRandom())
      await KMSClientProvider.createKey(Region, AliasName, KeyType.EM, "p")
      expect(errorsLogged()).toEqual([])
    })
  })

  describe("createSigner (the KMS arm of keyPairUtils.ethereumSigner — the in-house ethers signer)", () => {
    /** The chain id of the offline EIP-1559 request. */
    const ChainId = 31_337
    /** The nonce of the offline EIP-1559 request (and of the typed-data value). */
    const Nonce = 7
    /** The gas limit of the offline EIP-1559 request — a plain transfer. */
    const TransferGasLimit = 21_000
    /** The max fee per gas of the offline EIP-1559 request. */
    const MaxFeePerGas = ethers.parseUnits("30", "gwei")
    /** The max priority fee per gas of the offline EIP-1559 request. */
    const MaxPriorityFeePerGas = ethers.parseUnits("1", "gwei")
    /** The value of the offline EIP-1559 request. */
    const TransferValue = ethers.parseEther("0.25")
    /** An authex-link-shaped message. */
    const Message = "authex createlink payload"
    /** EIP-712 typed data: the domain … */
    const TypedDataDomain: ethers.TypedDataDomain = {
      name: "WIRE",
      version: "1",
      chainId: ChainId,
      verifyingContract: ethers.ZeroAddress
    }
    /** … its one struct … */
    const TypedDataTypes: Record<string, ethers.TypedDataField[]> = {
      Link: [
        { name: "account", type: "string" },
        { name: "nonce", type: "uint256" }
      ]
    }
    /** … and one value of it. */
    const TypedDataValue = { account: "batchop.a", nonce: Nonce }

    /** A fully specified EIP-1559 request to `to` — signable with no provider, exactly as an offline wallet signs it. */
    function eip1559Request(to: string): ethers.TransactionLike<string> {
      return {
        chainId: ChainId,
        nonce: Nonce,
        gasLimit: TransferGasLimit,
        maxFeePerGas: MaxFeePerGas,
        maxPriorityFeePerGas: MaxPriorityFeePerGas,
        to,
        value: TransferValue
      }
    }

    /**
     * The signer pinned to `wallet`'s address, with the KMS double answering
     * the creation-time `GetPublicKey` with the wallet's SPKI and, from then
     * on, every `Sign` with the DER of the wallet's OWN signature of the digest
     * it receives — a stand-in for the HSM holding that key. The creation call
     * is cleared off the record, so `sentCommands()` is the signing alone.
     */
    async function signerFor(
      wallet = ethers.Wallet.createRandom(),
      provider?: ethers.Provider
    ) {
      mockSend.mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
      const signer = await KMSClientProvider.createSigner(
        Region,
        AliasName,
        provider
      )
      mockSend.mockClear()
      mockSend.mockImplementation(async (command: SentCommand) => ({
        Signature: walletDerSignature(wallet, command.input.Message as Uint8Array)
      }))
      return { signer, wallet }
    }

    it("pins the address of the key's public point at creation — ONE GetPublicKey for the alias, as an EM key — an ethers AbstractSigner with no provider until one is given", async () => {
      const wallet = ethers.Wallet.createRandom()
      mockSend.mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
      const signer = await KMSClientProvider.createSigner(Region, AliasName)
      expect(signer).toBeInstanceOf(ethers.AbstractSigner)
      await expect(signer.getAddress()).resolves.toBe(wallet.address)
      expect(signer.provider).toBeNull()
      expect(sentCommands()).toEqual([
        { kind: "GetPublicKey", input: { KeyId: AliasName } }
      ])
    })

    it("refuses a key that is not a secp256k1 SIGN_VERIFY key at creation, before it signs anything", async () => {
      mockSend.mockResolvedValueOnce(
        ed25519PublicKeyResponse(Keypair.generate(), KeyArn)
      )
      await expect(
        KMSClientProvider.createSigner(Region, AliasName)
      ).rejects.toThrow(
        /is a ECC_NIST_EDWARDS25519 key, not ECC_SECG_P256K1 \(the spec a EM key needs\)/
      )
    })

    it("signMessage: ONE DIGEST / ECDSA_SHA_256 Sign of the message hash through the cached regional client — byte-identical to the wallet's own signature", async () => {
      const { signer, wallet } = await signerFor()
      await expect(signer.signMessage(Message)).resolves.toBe(
        await wallet.signMessage(Message)
      )
      expect(sentCommands()).toEqual([
        {
          kind: "Sign",
          input: {
            KeyId: AliasName,
            Message: ethers.getBytes(ethers.hashMessage(Message)),
            MessageType: MessageType.DIGEST,
            SigningAlgorithm: SigningAlgorithmSpec.ECDSA_SHA_256
          }
        }
      ])
      // The region's ONE client — the same cached, adaptive-retry client every other KMS call uses.
      expect(clientConstructionsFor(Region)).toHaveLength(1)
    })

    it("signTransaction: a fully specified EIP-1559 request with no provider — byte-identical to the wallet's, recovering to the pinned address", async () => {
      const { signer, wallet } = await signerFor(),
        request = eip1559Request(ethers.Wallet.createRandom().address),
        signed = await signer.signTransaction(request)
      expect(signed).toBe(await wallet.signTransaction(request))
      expect(ethers.Transaction.from(signed).from).toBe(wallet.address)
      expect(sentCommands().map(command => command.input.Message)).toEqual([
        ethers.getBytes(ethers.Transaction.from(request).unsignedHash)
      ])
    })

    it("signTransaction accepts a from that IS the pinned address and refuses any other BEFORE any Sign", async () => {
      const { signer, wallet } = await signerFor(),
        to = ethers.Wallet.createRandom().address
      await expect(
        signer.signTransaction({ ...eip1559Request(to), from: wallet.address })
      ).resolves.toBe(await wallet.signTransaction(eip1559Request(to)))
      mockSend.mockClear()
      await expect(
        signer.signTransaction({ ...eip1559Request(to), from: to })
      ).rejects.toThrow(
        new RegExp(
          `transaction from ${to} is not ${wallet.address}, the address of ${AliasName} in ${Region}`
        )
      )
      expect(mockSend).not.toHaveBeenCalled()
    })

    it("signTypedData: ONE Sign of the EIP-712 hash — byte-identical to the wallet's", async () => {
      const { signer, wallet } = await signerFor()
      await expect(
        signer.signTypedData(TypedDataDomain, TypedDataTypes, TypedDataValue)
      ).resolves.toBe(
        await wallet.signTypedData(TypedDataDomain, TypedDataTypes, TypedDataValue)
      )
      expect(sentCommands().map(command => command.input.Message)).toEqual([
        ethers.getBytes(
          ethers.TypedDataEncoder.hash(TypedDataDomain, TypedDataTypes, TypedDataValue)
        )
      ])
    })

    it("normalises a HIGH-S signature to the low-S form and finds the flipped recovery id — the same output as the wallet's", async () => {
      const { signer, wallet } = await signerFor()
      mockSend.mockImplementationOnce(async (command: SentCommand) => {
        const { r, s } = wallet.signingKey.sign(command.input.Message as Uint8Array)
        return {
          Signature: derSignature(ethers.getBytes(r), highS(ethers.getBytes(s)))
        }
      })
      await expect(signer.signMessage(Message)).resolves.toBe(
        await wallet.signMessage(Message)
      )
    })

    it("refuses a signature from ANOTHER key — it recovers to neither parity of the pinned address", async () => {
      const { signer, wallet } = await signerFor(),
        other = ethers.Wallet.createRandom()
      mockSend.mockImplementation(async (command: SentCommand) => ({
        Signature: walletDerSignature(other, command.input.Message as Uint8Array)
      }))
      await expect(signer.signMessage(Message)).rejects.toThrow(
        new RegExp(
          `could not find a recovery id for the ECDSA signature ${AliasName} in ${Region} produced — it recovers to neither parity of the pinned address ${wallet.address}`
        )
      )
    })

    it("rejects an empty Sign response and a malformed DER", async () => {
      const { signer } = await signerFor()
      mockSend.mockResolvedValueOnce({})
      await expect(signer.signMessage(Message)).rejects.toThrow(
        /returned no ECDSA signature/
      )
      mockSend.mockResolvedValueOnce({
        Signature: Uint8Array.of(KMSClientProvider.DerIntegerTag, 0x01, 0x01)
      })
      await expect(signer.signMessage(Message)).rejects.toThrow(
        /is not a DER SEQUENCE/
      )
    })

    it("connect(provider) keeps the pinned key — the same address, the given provider, still signing through the cached client with no second GetPublicKey", async () => {
      const { signer, wallet } = await signerFor(),
        provider = new ethers.JsonRpcProvider()
      try {
        const connected = signer.connect(provider)
        expect(connected).not.toBe(signer)
        expect(connected.provider).toBe(provider)
        expect(signer.provider).toBeNull()
        await expect(connected.getAddress()).resolves.toBe(wallet.address)
        await expect(connected.signMessage(Message)).resolves.toBe(
          await wallet.signMessage(Message)
        )
        expect(sentCommands().map(command => command.kind)).toEqual(["Sign"])
      } finally {
        provider.destroy()
      }
    })

    it("a provider given at creation is the signer's", async () => {
      const provider = new ethers.JsonRpcProvider()
      try {
        const { signer } = await signerFor(ethers.Wallet.createRandom(), provider)
        expect(signer.provider).toBe(provider)
      } finally {
        provider.destroy()
      }
    })
  })

  describe("createSolanaSigner (the KMS arm of keyPairUtils.solanaSigner)", () => {
    /** The signer over `keypair`'s pinned point, with the KMS double answering `Sign` from the keypair itself. */
    async function signerFor(keypair: Keypair) {
      const signer = await KMSClientProvider.createSolanaSigner(
        Region,
        SolanaAliasName,
        keypair.publicKey.toBytes()
      )
      mockSend.mockImplementation(async (command: SentCommand) =>
        signResponse(keypair, command.input.Message as Uint8Array)
      )
      return signer
    }

    it("carries the pinned public key and sends ONE RAW / ED25519_SHA_512 Sign per message, returning the 64-byte signature", async () => {
      const keypair = Keypair.generate(),
        signer = await signerFor(keypair),
        message = new TextEncoder().encode("authex createlink payload")
      expect(signer.publicKey.toBase58()).toBe(keypair.publicKey.toBase58())
      const signature = await signer.signMessage(message)
      expect(signature).toEqual(nacl.sign.detached(message, keypair.secretKey))
      expect(sentCommands()).toEqual([
        {
          kind: "Sign",
          input: {
            KeyId: SolanaAliasName,
            Message: message,
            MessageType: MessageType.RAW,
            SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512
          }
        }
      ])
    })

    it("refuses an empty message and one over the 4096-byte KMS limit BEFORE any Sign is sent", async () => {
      const signer = await signerFor(Keypair.generate())
      await expect(signer.signMessage(new Uint8Array(0))).rejects.toThrow(
        /KMS signs messages of 1 to 4096 bytes, got 0/
      )
      await expect(
        signer.signMessage(new Uint8Array(KMSClientProvider.MaxRawMessageLength + 1))
      ).rejects.toThrow(/got 4097/)
      expect(mockSend).not.toHaveBeenCalled()
      await expect(
        signer.signMessage(new Uint8Array(KMSClientProvider.MaxRawMessageLength))
      ).resolves.toHaveLength(KMSClientProvider.Ed25519SignatureLength)
    })

    it("rejects a Sign response that is not exactly 64 bytes", async () => {
      const signer = await signerFor(Keypair.generate())
      mockSend.mockResolvedValueOnce({ Signature: new Uint8Array(63) })
      await expect(signer.signMessage(Uint8Array.of(1))).rejects.toThrow(
        /returned a 63-byte Ed25519 signature, expected 64/
      )
      mockSend.mockResolvedValueOnce({})
      await expect(signer.signMessage(Uint8Array.of(1))).rejects.toThrow(
        /returned a 0-byte Ed25519 signature, expected 64/
      )
    })

    it("rejects a signature from ANOTHER key — every signature is verified against the pinned point", async () => {
      const signer = await signerFor(Keypair.generate()),
        other = Keypair.generate()
      mockSend.mockImplementation(async (command: SentCommand) =>
        signResponse(other, command.input.Message as Uint8Array)
      )
      await expect(signer.signMessage(Uint8Array.of(1, 2, 3))).rejects.toThrow(
        /does not verify against the pinned public key/
      )
    })

    it("requires a 32-byte pinned key", async () => {
      await expect(
        KMSClientProvider.createSolanaSigner(Region, SolanaAliasName, new Uint8Array(33))
      ).rejects.toThrow(/pins a 32-byte Ed25519 public key, got 33 bytes/)
    })

    it("signs a legacy transaction over its serialized message and adds the signature, so it serializes as fully signed", async () => {
      const keypair = Keypair.generate(),
        signer = await signerFor(keypair),
        transaction = preparedTransaction(keypair.publicKey),
        signed = await signer.signTransaction(transaction)
      expect(signed).toBe(transaction)
      expect(sentCommands()[0].input.Message).toEqual(transaction.serializeMessage())
      expect(transaction.verifySignatures()).toBe(true)
      // Byte-identical to the keypair's own signing: Ed25519 is deterministic.
      const locallySigned = preparedTransaction(keypair.publicKey)
      locallySigned.recentBlockhash = transaction.recentBlockhash
      locallySigned.partialSign(keypair)
      expect(transaction.signatures[0].signature).toEqual(
        locallySigned.signatures[0].signature
      )
    })

    it("signs a versioned transaction over its compiled message", async () => {
      const keypair = Keypair.generate(),
        signer = await signerFor(keypair),
        transaction = preparedVersionedTransaction(keypair.publicKey)
      await signer.signTransaction(transaction)
      expect(sentCommands()[0].input.Message).toEqual(transaction.message.serialize())
      expect(
        nacl.sign.detached.verify(
          transaction.message.serialize(),
          transaction.signatures[0],
          keypair.publicKey.toBytes()
        )
      ).toBe(true)
    })

    it("signAllTransactions signs each in order", async () => {
      const keypair = Keypair.generate(),
        signer = await signerFor(keypair),
        transactions = [
          preparedTransaction(keypair.publicKey),
          preparedTransaction(keypair.publicKey)
        ],
        signed = await signer.signAllTransactions(transactions)
      expect(signed).toEqual(transactions)
      expect(sentCommands().map(command => command.input.Message)).toEqual(
        transactions.map(transaction => transaction.serializeMessage())
      )
      transactions.forEach(transaction =>
        expect(transaction.verifySignatures()).toBe(true)
      )
    })

    it("a transaction without its fee payer / blockhash is refused before any Sign — the caller sets both", async () => {
      const signer = await signerFor(Keypair.generate())
      await expect(signer.signTransaction(new Transaction())).rejects.toThrow()
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe("secp256k1SignatureFromDer (the DER `SEQUENCE { INTEGER r, INTEGER s }` KMS's Sign returns)", () => {
    it("parses r and s out of the DER of a real K1 signature, each 32 bytes", () => {
      const { r, s } = signatureParts(
        randomWireKey().signDigest(randomDigest(), SigningPurpose.transaction)
      )
      expect(KMSClientProvider.secp256k1SignatureFromDer(derSignature(r, s))).toEqual({
        r,
        s
      })
    })

    it("strips the sign-padding zero octet of a high-bit scalar and left-pads a short one back to 32 bytes", () => {
      const r = Uint8Array.of(DerSignBit, ...new Uint8Array(31)),
        s = Uint8Array.of(...new Uint8Array(31), 0x7f),
        der = derSignature(r, s)
      // r's INTEGER carries a leading zero (33 content bytes); s's is the single byte 0x7f.
      expect(der).toHaveLength(2 + (2 + 33) + (2 + 1))
      expect(KMSClientProvider.secp256k1SignatureFromDer(der)).toEqual({ r, s })
    })

    it("rejects anything that is not SEQUENCE { INTEGER, INTEGER } — wrong tag, wrong length, a missing INTEGER tag, trailing bytes, an empty buffer", () => {
      const { r, s } = signatureParts(
          randomWireKey().signDigest(randomDigest(), SigningPurpose.transaction)
        ),
        der = derSignature(r, s),
        parse = (bytes: Uint8Array) => () =>
          KMSClientProvider.secp256k1SignatureFromDer(bytes)
      expect(parse(new Uint8Array(0))).toThrow(/is not a DER SEQUENCE/)
      expect(
        parse(Uint8Array.of(KMSClientProvider.DerIntegerTag, ...der.subarray(1)))
      ).toThrow(/is not a DER SEQUENCE/)
      expect(parse(Uint8Array.of(der[0], der[1] + 1, ...der.subarray(2)))).toThrow(
        /SEQUENCE length/
      )
      const notInteger = Uint8Array.from(der)
      notInteger[2] = 0x04
      expect(parse(notInteger)).toThrow(/carries no INTEGER r/)
      expect(
        parse(Uint8Array.of(der[0], der[1] + 1, ...der.subarray(2), 0x00))
      ).toThrow(/trailing bytes after s/)
    })

    it("rejects a zero scalar, one longer than 32 bytes and one not below the group order", () => {
      const { s } = signatureParts(
          randomWireKey().signDigest(randomDigest(), SigningPurpose.transaction)
        ),
        parse = (bytes: Uint8Array) => () =>
          KMSClientProvider.secp256k1SignatureFromDer(bytes)
      expect(parse(derSignature(new Uint8Array(32), s))).toThrow(
        /ECDSA signature r is not a secp256k1 scalar \(0 significant bytes\)/
      )
      const tooLong = Uint8Array.of(0x01, ...new Uint8Array(32)),
        longBody = [KMSClientProvider.DerIntegerTag, tooLong.length, ...tooLong, ...derInteger(s)]
      expect(
        parse(
          Uint8Array.of(KMSClientProvider.DerSequenceTag, longBody.length, ...longBody)
        )
      ).toThrow(/ECDSA signature r is not a secp256k1 scalar \(33 significant bytes\)/)
      const groupOrder = ethers.getBytes(
        ethers.toBeHex(
          KMSClientProvider.Secp256k1GroupOrder,
          KMSClientProvider.Secp256k1ScalarLength
        )
      )
      expect(parse(derSignature(s, groupOrder))).toThrow(
        /ECDSA signature s is not below the secp256k1 group order/
      )
    })
  })

  describe("createWireSigner (the KMS arm of keyPairUtils.wireSigner)", () => {
    /**
     * The signer pinned to `privateKey`'s public key, with the KMS double
     * answering `Sign` with the DER of the key's OWN signature of the digest
     * it receives — a stand-in for the HSM holding that key.
     */
    async function signerFor(privateKey = randomWireKey()) {
      const signer = await KMSClientProvider.createWireSigner(
        Region,
        WireAliasName,
        pinnedPublicKeyOf(privateKey)
      )
      mockSend.mockImplementation(async (command: SentCommand) => {
        const { r, s } = signatureParts(
          privateKey.signDigest(
            command.input.Message as Uint8Array,
            SigningPurpose.transaction
          )
        )
        return { Signature: derSignature(r, s) }
      })
      return { signer, privateKey }
    }

    it("carries the pinned public key and sends ONE DIGEST / ECDSA_SHA_256 Sign per digest, returning the 65-byte [r ‖ s ‖ recid] the key itself produces", async () => {
      const { signer, privateKey } = await signerFor(),
        digest = randomDigest()
      expect(signer.pubKey.equals(privateKey.toPublic().toString())).toBe(true)
      const raw = await signer.sign(digest)
      expect(raw).toHaveLength(KMSClientProvider.K1RawSignatureLength)
      // sdk-core's own K1 signature is deterministic and canonical (low-S), so
      // the KMS-derived raw form is byte-identical to it — recid included.
      expect(raw).toEqual(
        signatureParts(privateKey.signDigest(digest, SigningPurpose.transaction)).raw
      )
      expect(
        Signature.fromRaw(raw, KeyType.K1)
          .recoverDigest(digest, SigningPurpose.transaction)
          .equals(privateKey.toPublic())
      ).toBe(true)
      expect(sentCommands()).toEqual([
        {
          kind: "Sign",
          input: {
            KeyId: WireAliasName,
            Message: digest,
            MessageType: MessageType.DIGEST,
            SigningAlgorithm: SigningAlgorithmSpec.ECDSA_SHA_256
          }
        }
      ])
    })

    it("accepts the digest as bare hex too — the same two forms createClassicSigner takes", async () => {
      const { signer, privateKey } = await signerFor(),
        digest = randomDigest()
      expect(await signer.sign(ethers.hexlify(digest).slice(2))).toEqual(
        signatureParts(privateKey.signDigest(digest, SigningPurpose.transaction)).raw
      )
      expect(sentCommands()[0].input.Message).toEqual(digest)
    })

    it("normalises a HIGH-S signature to the low-S form and finds the flipped recovery id — the same output as the low-S case", async () => {
      const { signer, privateKey } = await signerFor(),
        digest = randomDigest(),
        expected = signatureParts(
          privateKey.signDigest(digest, SigningPurpose.transaction)
        )
      mockSend.mockImplementationOnce(async (command: SentCommand) => {
        const { r, s } = signatureParts(
          privateKey.signDigest(
            command.input.Message as Uint8Array,
            SigningPurpose.transaction
          )
        )
        return { Signature: derSignature(r, highS(s)) }
      })
      const raw = await signer.sign(digest)
      expect(raw).toEqual(expected.raw)
      expect(ethers.toBigInt(signatureParts(Signature.fromRaw(raw, KeyType.K1)).s)).toBeLessThanOrEqual(
        KMSClientProvider.Secp256k1GroupOrder / 2n
      )
    })

    it("refuses a signature from ANOTHER key — neither recovery id recovers the pinned public key", async () => {
      const { signer } = await signerFor(),
        other = randomWireKey()
      mockSend.mockImplementation(async (command: SentCommand) => {
        const { r, s } = signatureParts(
          other.signDigest(
            command.input.Message as Uint8Array,
            SigningPurpose.transaction
          )
        )
        return { Signature: derSignature(r, s) }
      })
      await expect(signer.sign(randomDigest())).rejects.toThrow(
        /could not find a recovery id for the ECDSA signature alias\/wire\/dev\/batchop-a\/K1 in us-east-1 produced — it recovers to neither parity of the pinned public key PUB_K1_/
      )
    })

    it("refuses a message that is not a 32-byte digest BEFORE any Sign is sent", async () => {
      const { signer } = await signerFor()
      await expect(signer.sign(new Uint8Array(31))).rejects.toThrow(
        /signs the 32-byte sha256 signing digest, got 31 bytes/
      )
      await expect(signer.sign(new Uint8Array(33))).rejects.toThrow(/got 33 bytes/)
      await expect(signer.sign(ethers.hexlify(new Uint8Array(31)).slice(2))).rejects.toThrow(
        /got 31 bytes/
      )
      expect(mockSend).not.toHaveBeenCalled()
    })

    it("rejects an empty Sign response and a malformed DER", async () => {
      const { signer } = await signerFor()
      mockSend.mockResolvedValueOnce({})
      await expect(signer.sign(randomDigest())).rejects.toThrow(
        /returned no ECDSA signature/
      )
      mockSend.mockResolvedValueOnce({ Signature: new Uint8Array(0) })
      await expect(signer.sign(randomDigest())).rejects.toThrow(
        /returned no ECDSA signature/
      )
      mockSend.mockResolvedValueOnce({
        Signature: Uint8Array.of(KMSClientProvider.DerIntegerTag, 0x01, 0x01)
      })
      await expect(signer.sign(randomDigest())).rejects.toThrow(/is not a DER SEQUENCE/)
    })

    it("pins a K1 public key only — an ED key is refused before any client is built", async () => {
      await expect(
        KMSClientProvider.createWireSigner(
          Region,
          WireAliasName,
          PrivateKey.generate(KeyType.ED).toPublic() as unknown as PinnedPublicKey
        )
      ).rejects.toThrow(/a WIRE signer pins a K1 public key, got ED/)
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe("per-region client cache", () => {
    it("constructs ONE KMSClient per region, with adaptive retry, and reuses it", async () => {
      const cacheRegion = "eu-central-1",
        wallet = ethers.Wallet.createRandom()
      mockSend
        .mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
        .mockResolvedValueOnce(publicKeyResponse(wallet, KeyArn))
      await KMSClientProvider.getPublicKey(cacheRegion, AliasName, KeyType.EM)
      await KMSClientProvider.getPublicKey(cacheRegion, AliasName, KeyType.EM)
      expect(clientConstructionsFor(cacheRegion)).toEqual([
        { region: cacheRegion, retryMode: "adaptive", maxAttempts: 10 }
      ])
      expect(mockSend).toHaveBeenCalledTimes(2)
    })

    it("a second region gets its own client", async () => {
      const otherRegion = "ap-south-1"
      mockSend.mockResolvedValueOnce(
        publicKeyResponse(ethers.Wallet.createRandom(), KeyArn)
      )
      await KMSClientProvider.getPublicKey(otherRegion, AliasName, KeyType.EM)
      expect(clientConstructionsFor(otherRegion)).toHaveLength(1)
    })
  })

  describe("delete", () => {
    it("has NO delete surface at all — a key under an alias is the account's durable identity", () => {
      expect(KMSClientProvider).not.toHaveProperty("deleteKey")
      expect(KMSClientProvider).not.toHaveProperty("scheduleKeyDeletion")
    })
  })
})
