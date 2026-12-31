import { ethers } from "ethers"
import { Keypair } from "@solana/web3.js"
import nacl from "tweetnacl"

import { ChainKind } from "@wireio/opp-typescript-models"
import type * as SDK from "@wireio/sdk-core" with {
  "resolution-mode": "require"
}
import type * as Authex from "@wireio/sdk-core/contracts/sysio/authex/index" with {
  "resolution-mode": "require"
}

import { AuthExLinkTool } from "@wireio/cluster-tool/tools/all"
import type { SolanaSigner } from "@wireio/cluster-tool/types"
import {
  ethereumKeyPairFromWallet,
  solanaSignerFromKeypair
} from "@wireio/cluster-tool/utils"
import { fixtureContext } from "../../config/clusterBuildContextFixture.js"

// These CJS tests use the same SDK declaration branch as the built tool.
const {
    Bytes,
    KeyType,
    PrivateKey,
    Signature,
    SysioContracts
  }: typeof SDK = require("@wireio/sdk-core"),
  {
    prepareCreateLink
  }: typeof Authex = require("@wireio/sdk-core/contracts/sysio/authex/index")

/** Account whose Solana identity is linked by the bootstrap regression. */
const SolanaAccount = "batchop.a"
/** Account whose Ethereum identity the EVM link cases bind. */
const EthereumAccount = "batchop.b"
const WireChainId = "ab".repeat(32)

/** The authex `createlink` message the tool signs for an EVM link (its documented format). */
function evmLinkMessage(publicKey: string, nonce: number): string {
  return `${publicKey}|${EthereumAccount}|${ChainKind.EVM}|${nonce}|${WireChainId}|createlink auth v2`
}

/** The keccak256 digest of an EVM link message — what the signer is handed. */
function evmLinkDigest(publicKey: string, nonce: number): Uint8Array {
  return ethers.getBytes(
    ethers.keccak256(ethers.toUtf8Bytes(evmLinkMessage(publicKey, nonce)))
  )
}

/**
 * An ASYNC signer double of the KMS signer's shape — records every digest it is
 * handed and the hex signature it returned, delegating the signing to `wallet`.
 * Only `signMessage` exists on it, which is all the link ever calls.
 */
function recordingSigner(wallet: ethers.HDNodeWallet) {
  const digests: Uint8Array[] = [],
    signatures: string[] = [],
    signer = {
      signMessage: async (message: Uint8Array): Promise<string> => {
        digests.push(message)
        const signature = await wallet.signMessage(message)
        signatures.push(signature)
        return signature
      }
    } as unknown as ethers.Signer
  return { signer, digests, signatures }
}

describe("AuthExLinkTool", () => {
  describe("createLink", () => {
    afterEach(() => jest.restoreAllMocks())

    /** A wire client whose authex `createlink` invoke is captured. */
    function capturedAuthex() {
      const wire = fixtureContext().wire,
        contract = wire.getSysioContract(
          SysioContracts.SysioContractName.authex
        ),
        invoke = jest
          .spyOn(contract.actions.createlink, "invoke")
          .mockResolvedValue(null)
      jest.spyOn(wire, "getSysioContract").mockReturnValue(contract)
      jest.spyOn(wire, "getInfo").mockResolvedValue({
        chain_id: WireChainId,
        server_version: "test",
        head_block_num: 1,
        last_irreversible_block_num: 1,
        head_block_time: "2025-01-01T00:00:00.000",
        head_block_id: "01".repeat(32),
        head_block_producer: "sysio"
      })
      return { wire, invoke }
    }

    it("should stop before signing or submitting when the Wire chain ID cannot be read", async () => {
      const { wire, invoke } = capturedAuthex(),
        wallet = ethers.Wallet.createRandom(),
        { signer, digests } = recordingSigner(wallet),
        failure = new Error("Wire identity unavailable")
      jest.mocked(wire.getInfo).mockRejectedValueOnce(failure)

      await expect(AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.EVM,
        account: EthereumAccount,
        publicKey: ethereumKeyPairFromWallet(wallet).publicKey,
        signer
      })).rejects.toBe(failure)
      expect(digests).toHaveLength(0)
      expect(invoke).not.toHaveBeenCalled()
    })

    it("signs the EVM link with the supplied (async) signer over the keccak digest, taking the public key from the params", async () => {
      const { wire, invoke } = capturedAuthex(),
        wallet = ethers.Wallet.createRandom(),
        pair = ethereumKeyPairFromWallet(wallet),
        { signer, digests, signatures } = recordingSigner(wallet)

      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.EVM,
        account: EthereumAccount,
        publicKey: pair.publicKey,
        signer
      })

      expect(invoke).toHaveBeenCalledTimes(1)
      const [data, options] = invoke.mock.calls[0],
        nonce = Number(data.nonce)
      expect(data).toMatchObject({
        account: EthereumAccount,
        chain_kind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_EVM,
        pub_key: pair.publicKey
      })
      // The signer was AWAITED over exactly the message digest…
      expect(digests).toEqual([evmLinkDigest(pair.publicKey, nonce)])
      // …its signature is what was submitted, re-encoded as a WIRE EM signature…
      expect(data.sig).toBe(Signature.fromHex(signatures[0], KeyType.EM).toString())
      expect(Signature.from(data.sig).type).toBe(KeyType.EM)
      // …and it recovers to the signer's own address.
      expect(ethers.verifyMessage(digests[0], signatures[0])).toBe(wallet.address)
      expect(options).toEqual({
        authorization: [{ actor: EthereumAccount, permission: "active" }]
      })
    })

    it("accepts a plain ethers.Wallet as the signer (the local-custody form) — same signature as the wallet's own", async () => {
      const { wire, invoke } = capturedAuthex(),
        wallet = ethers.Wallet.createRandom(),
        pair = ethereumKeyPairFromWallet(wallet)
      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.EVM,
        account: EthereumAccount,
        publicKey: pair.publicKey,
        signer: wallet
      })
      const [data] = invoke.mock.calls[0],
        expected = await wallet.signMessage(
          evmLinkDigest(pair.publicKey, Number(data.nonce))
        )
      expect(data.sig).toBe(Signature.fromHex(expected, KeyType.EM).toString())
    })

    it("never derives the public key from the signer — a material-less signer links the key the params name", async () => {
      const { wire, invoke } = capturedAuthex(),
        keyWallet = ethers.Wallet.createRandom(),
        pair = ethereumKeyPairFromWallet(keyWallet),
        // The signer is for a DIFFERENT wallet: the submitted pub_key still comes from the params.
        { signer } = recordingSigner(ethers.Wallet.createRandom())
      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.EVM,
        account: EthereumAccount,
        publicKey: pair.publicKey,
        signer
      })
      expect(invoke.mock.calls[0][0].pub_key).toBe(pair.publicKey)
    })

    it("propagates an EVM signer refusal before invoking the contract", async () => {
      const { wire, invoke } = capturedAuthex(),
        pair = ethereumKeyPairFromWallet(ethers.Wallet.createRandom()),
        failure = new Error("KMS signer refused"),
        signer = {
          signMessage: async () => {
            throw failure
          }
        } as unknown as ethers.Signer
      await expect(
        AuthExLinkTool.createLink(wire, {
          chainKind: ChainKind.EVM,
          account: EthereumAccount,
          publicKey: pair.publicKey,
          signer
        })
      ).rejects.toBe(failure)
      expect(invoke).not.toHaveBeenCalled()
    })

    /** An ED key in BOTH live forms: the sdk-core private key and the web3 keypair of the same 64-byte secret. */
    function solanaIdentity() {
      const privateKey = PrivateKey.generate(KeyType.ED),
        keypair = Keypair.fromSecretKey(privateKey.data.array)
      return { privateKey, keypair, publicKey: privateKey.toPublic() }
    }

    /**
     * An ASYNC signer double of the KMS signer's shape — records every payload
     * it is handed and returns `keypair`'s REAL detached signature of it (what
     * a KMS `ED25519_SHA_512` / `RAW` Sign returns for the same key).
     */
    function recordingSolanaSigner(keypair: Keypair) {
      const payloads: Uint8Array[] = [],
        signer = {
          publicKey: keypair.publicKey,
          signMessage: async (message: Uint8Array): Promise<Uint8Array> => {
            payloads.push(message)
            return nacl.sign.detached(message, keypair.secretKey)
          }
        } as unknown as SolanaSigner
      return { signer, payloads }
    }

    it("signs the SVM link with a keypair-backed signer — the SDK's composed 96-byte signature, byte-identical to the private key's own signMessage", async () => {
      const { wire, invoke } = capturedAuthex(),
        { privateKey, keypair, publicKey } = solanaIdentity()

      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.SVM,
        account: SolanaAccount,
        publicKey: publicKey.toString(),
        signer: solanaSignerFromKeypair(keypair)
      })

      expect(invoke).toHaveBeenCalledTimes(1)
      const [data, options] = invoke.mock.calls[0],
        signature = Signature.from(data.sig),
        prepared = prepareCreateLink({
          account: SolanaAccount,
          publicKey,
          chainKind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_SVM,
          wireChainId: WireChainId,
          nonce: Number(data.nonce)
        })

      expect(data).toMatchObject({
        account: SolanaAccount,
        chain_kind: prepared.chainKind,
        pub_key: publicKey.toString()
      })
      expect(signature.type).toBe(KeyType.ED)
      expect(signature.data.array).toHaveLength(
        nacl.sign.publicKeyLength + nacl.sign.signatureLength
      )
      expect(
        signature.data.array.subarray(0, nacl.sign.publicKeyLength)
      ).toEqual(publicKey.data.array)
      expect(
        signature.verifyMessage(Bytes.from(prepared.signingPayload), publicKey)
      ).toBe(true)
      // The ONE payload, signed by the ONE algorithm: exactly the bytes
      // `PrivateKey.signMessage` produces for the same key and message.
      expect(data.sig).toBe(
        privateKey.signMessage(Bytes.from(prepared.signingPayload)).toString()
      )
      expect(options).toEqual({
        authorization: [{ actor: SolanaAccount, permission: "active" }]
      })
    })

    it("signs the SVM link with an ASYNC KMS-shaped signer over the mapped-digest hex payload, yielding the same bytes as the local key", async () => {
      const { wire, invoke } = capturedAuthex(),
        { privateKey, keypair, publicKey } = solanaIdentity(),
        { signer, payloads } = recordingSolanaSigner(keypair)

      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.SVM,
        account: SolanaAccount,
        publicKey: publicKey.toString(),
        signer
      })

      const [data] = invoke.mock.calls[0],
        prepared = prepareCreateLink({
          account: SolanaAccount,
          publicKey,
          chainKind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_SVM,
          wireChainId: WireChainId,
          nonce: Number(data.nonce)
        })
      // The signer was AWAITED over exactly the SDK's signing payload (the
      // lowercase hex of the mapped digest, as UTF-8)…
      expect(payloads).toEqual([Bytes.from(prepared.signingPayload).array])
      // …and its 64-byte signature rides the 96-byte Wire ED signature the
      // local key would have produced.
      expect(data.sig).toBe(
        privateKey.signMessage(Bytes.from(prepared.signingPayload)).toString()
      )
    })

    it("never derives the Solana public key from the signer — a material-less signer links the key the params name", async () => {
      const { wire, invoke } = capturedAuthex(),
        { publicKey } = solanaIdentity(),
        // The signer is for a DIFFERENT key: the submitted pub_key still comes from the params.
        { signer } = recordingSolanaSigner(Keypair.generate())
      await AuthExLinkTool.createLink(wire, {
        chainKind: ChainKind.SVM,
        account: SolanaAccount,
        publicKey: publicKey.toString(),
        signer
      })
      expect(invoke.mock.calls[0][0].pub_key).toBe(publicKey.toString())
    })

    it("propagates a Solana signer refusal before invoking the contract", async () => {
      const { wire, invoke } = capturedAuthex(),
        { publicKey } = solanaIdentity(),
        failure = new Error("Solana signer refused"),
        signer = {
          publicKey: Keypair.generate().publicKey,
          signMessage: async () => {
            throw failure
          }
        } as unknown as SolanaSigner

      await expect(
        AuthExLinkTool.createLink(wire, {
          chainKind: ChainKind.SVM,
          account: SolanaAccount,
          publicKey: publicKey.toString(),
          signer
        })
      ).rejects.toBe(failure)
      expect(invoke).not.toHaveBeenCalled()
    })
  })

  // EM key derivation moved to keyPairUtils (see keyPairUtils.test.ts); this tool
  // retains authex link creation + the throwaway-depositor pubkey helper.
  describe("newEthereumPubEm", () => {
    it("returns a PUB_EM_ key that differs across calls (random wallet)", () => {
      const a = AuthExLinkTool.newEthereumPubEm()
      const b = AuthExLinkTool.newEthereumPubEm()
      expect(a).toMatch(/^PUB_EM_/)
      expect(b).toMatch(/^PUB_EM_/)
      expect(a).not.toBe(b)
    })
  })

  describe("newEthereumIdentity", () => {
    it("returns a matching PUB_EM_ key and canonical lowercase native address", () => {
      const identity = AuthExLinkTool.newEthereumIdentity(),
        compressedPublicKey = `0x${identity.publicKey.replace(/^PUB_EM_/, "")}`,
        expectedAddress = ethers
          .computeAddress(compressedPublicKey)
          .slice(2)
          .toLowerCase()

      expect(identity.publicKey).toMatch(/^PUB_EM_[0-9a-f]{66}$/i)
      expect(identity.nativeAddress).toMatch(/^[0-9a-f]{40}$/)
      expect(identity.nativeAddress).toBe(expectedAddress)
    })
  })
})
