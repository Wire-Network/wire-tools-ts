import { ethers } from "ethers"
import { contracts, SysioContracts } from "@wireio/sdk-core"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { WireClient } from "../../clients/wire/WireClient.js"
import type { EthereumIdentity } from "../../types/KeyPair.js"
import type { SolanaSigner } from "../../types/SolanaSigner.js"
import {
  ethereumKeyPairFromWallet,
  ethereumPublicKeyFromWallet
} from "../../utils/keyPairUtils.js"
import { abiEnumValue } from "../../utils/enumUtils.js"

const { SysioContractName } = SysioContracts

/**
 * Helpers for creating `sysio.authex` cross-chain links (Ethereum EM/secp256k1
 * and Solana ED/Ed25519). The linked key signs two lines, `WIRE message` and
 * the link message's digest as 64 lowercase hex characters; an EM key signs
 * them as an EIP-191 message, an ED key as plain bytes.
 */
export namespace AuthExLinkTool {
  /**
   * Ethereum (EM) link parameters: the key's Wire-canonical public key
   * (`PUB_EM_…`, read off the stored pair) and ANY ethers signer for it — a
   * local `ethers.Wallet` or the KMS signer `keyPairUtils.ethereumSigner`
   * builds, whose secret never leaves AWS. Nothing here derives the public key
   * from the signer, so a material-less signer links exactly like a wallet.
   */
  export interface EthereumLinkParams {
    chainKind: ChainKind.EVM
    account: string
    publicKey: string
    signer: ethers.Signer
  }

  /**
   * Solana (ED) link parameters — the mirror of {@link EthereumLinkParams}:
   * the key's Wire-canonical public key (`PUB_ED_…`, read off the stored pair)
   * and ANY {@link SolanaSigner} for it — a keypair-backed signer or the KMS
   * signer `keyPairUtils.solanaSigner` builds, whose secret never leaves AWS.
   * Nothing here derives the public key from the signer, so a material-less
   * signer links exactly like a keypair.
   */
  export interface SolanaLinkParams {
    chainKind: ChainKind.SVM
    account: string
    publicKey: string
    signer: SolanaSigner
  }

  /** Parameters for {@link createLink}, discriminated on `chainKind`. */
  export type LinkParams = EthereumLinkParams | SolanaLinkParams

  /**
   * Create an authex cross-chain link for a WIRE `account` (ETH `EVM` or SOL `SVM`).
   * Invokes `sysio.authex::createlink`, authorized by `account@active`. The
   * linked key is the params' public key for BOTH chains; the signer only
   * proves it.
   *
   * The depot write itself is signed by kiod — or, when the operator's WIRE key
   * lives in KMS and kiod never holds it, by the signer registered with
   * `WireClient.addSigner` for `account`, through sdk-core with the same
   * finality wait. Nothing here chooses: the client routes on the actor.
   */
  export async function createLink(wire: WireClient, params: LinkParams): Promise<void> {
    const { chainKind, account, publicKey } = params
    const chainKindAbi = abiEnumValue(SysioContracts.SysioAuthexChainkind, chainKind)
    const { chain_id: wireChainId } = await wire.getInfo()
    const { prepareCreateLink, createLinkSignatureFromRaw } = contracts.sysio.authex
    const prepared = prepareCreateLink({ account, chainKind: chainKindAbi, publicKey, wireChainId })
    const rawSignature = params.chainKind === ChainKind.EVM
      ? ethers.getBytes(await params.signer.signMessage(prepared.signingPayload))
      : await params.signer.signMessage(prepared.signingPayload)
    const signature = createLinkSignatureFromRaw(rawSignature, prepared.publicKey, prepared.chainKind)

    await wire.getSysioContract(SysioContractName.authex).actions.createlink.invoke(
      {
        chain_kind: prepared.chainKind,
        account: prepared.account,
        sig: signature.toString(),
        pub_key: prepared.publicKey,
        nonce: prepared.nonce
      },
      { authorization: [{ actor: account, permission: "active" }] }
    )
  }

  /**
   * A new depositor EM (`PUB_EM_*`) public key from a random ethers wallet. Stands in
   * for the ETH key an NFT depositor supplies; recorded as an authex link, never
   * signed with, so a throwaway wallet suffices. EM key derivation itself lives in
   * `keyPairUtils` (single source; see `one-generic-facade-per-concept`).
   */
  export function newEthereumPubEm(): string {
    return ethereumPublicKeyFromWallet(ethers.Wallet.createRandom()).toString()
  }

  /** A throwaway EM public key plus its canonical 20-byte, lowercase-hex EVM address. */
  export function newEthereumIdentity(): EthereumIdentity {
    const pair = ethereumKeyPairFromWallet(ethers.Wallet.createRandom())
    return {
      publicKey: pair.publicKey,
      nativeAddress: pair.address.slice(2).toLowerCase()
    }
  }
}
