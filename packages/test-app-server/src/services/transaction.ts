import {
    ABI,
    Action,
    AnyAction,
    API,
    APIClient,
    APIError,
    contracts,
    SysioContracts,
    getCompressedPublicKey,
    KeyType,
    PublicKey,
    Signature,
    SignedTransaction,
    Transaction
} from "@wireio/sdk-core"
import { getLogger, NestedError } from "@wireio/shared"
import { WireWalletClient } from "@wireio/wallet-ext-sdk"
import { ethers } from "ethers"
import * as wallet from "./wallet"
import { ChainKind, WireChain } from "../types"

const log = getLogger(__filename)

/**
 * Convert an array of AnyAction objects to Action objects using the provided API client.
 * This function fetches the ABI for each unique account involved in the actions and uses it to convert the AnyAction to Action.
 * NOTE: This is necessary because the Action.from() method requires the ABI to properly parse the action data.
 *
 * @param api - The API client to use for fetching ABIs
 * @param actions - An array of AnyAction objects to convert
 * @returns A promise that resolves to an array of Action objects
 */
async function anyToAction(
  api: APIClient,
  actions: AnyAction[]
): Promise<Action[]> {
  const result: Action[] = []
  const abiCache = new Map<string, ABI>()

  for (const act of actions) {
    const account = act.account.toString()
    if (!abiCache.has(account)) {
      const resp = await api.v1.chain.get_abi(account)
      if (resp.abi) abiCache.set(account, ABI.from(resp.abi))
    }
    const abi = abiCache.get(account)
    result.push(abi ? Action.from(act, abi) : Action.from(act))
  }
  return result
}

export async function pushTransaction(
  api: APIClient,
  action: AnyAction | AnyAction[]
): Promise<API.v1.PushTransactionResponse> {
  try {
    const actions = await anyToAction(
      api,
      Array.isArray(action) ? action : [action]
    )

    const info = await api.v1.chain.get_info()
    const header = info.getTransactionHeader()
    const transaction = Transaction.from({
      ...header,
      actions
    })
    const { msgDigest } = transaction.signingDigest(info.chain_id)

    const walletClient = new WireWalletClient()
    const accounts = await walletClient.getAccounts()
    if (!accounts.length) {
      throw new Error("No accounts found in Wire Wallet. Please add an account and try again.")
    }
    const accountId = accounts[0].id
    const result = await walletClient.signTransaction({
      digest: msgDigest.hexString,
      accountId
    })

    const signedTrx = SignedTransaction.from({
      ...transaction,
      signatures: result.signatures
    })

    try {
      return await api.v1.chain.push_transaction(signedTrx)
    } catch (e) {
      log.error(`Error pushing transaction (remote): ${e instanceof Error ? e.message : String(e)}`, e)
      if (e instanceof APIError) {
        throw new NestedError("push_transaction failed (remote API error)", {
          cause: e,
          context: { detail: e.details[0]?.message?.replace(/Error:/g, "") }
        })
      }
      throw e
    }
  } catch (e) {
    log.error(`Error pushing transaction: ${e instanceof Error ? e.message : String(e)}`, e)
    throw e
  }
}

/**
 * Build and sign the AuthEx proof for the selected WIRE chain.
 *
 * @param api - API client to use for pushing the transaction
 * @param chain - The WireChain object containing chain details
 * @param username - The username to link
 * @param rawPubKey - The uncompressed public key in hex format (0x...)
 * @returns The response from the push_transaction API call
 * @throws Error if the transaction fails to push
 */
export async function createLinkTransaction(
  api: APIClient,
  chain: WireChain,
  username: string,
  rawPubKey: string
): Promise<API.v1.PushTransactionResponse> {
  const compressed = getCompressedPublicKey(rawPubKey)
  const nonce = Date.now()
  const chainKind = ChainKind.Ethereum
  const compressedHex = compressed.startsWith("0x")
    ? compressed.slice(2)
    : compressed
  const pubKeyObj = PublicKey.from({
    type: "EM",
    compressed: ethers.getBytes("0x" + compressedHex)
  })
  const { chain_id: wireChainId } = await api.v1.chain.get_info()
  if (!wireChainId.equals(chain.id)) {
    throw new Error("Wire RPC identity does not match the selected network.")
  }
  const prepared = contracts.sysio.authex.prepareCreateLink({
    publicKey: pubKeyObj, account: username, nonce, wireChainId,
    chainKind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_EVM
  })
  const ethSig = await wallet.signMessage(prepared.signingPayload)
  const wireSig = Signature.fromHex(ethSig, KeyType.EM)

  const actionData = {
    account: chain.contractAccount,
    name: "createlink",
    authorization: [{ actor: username, permission: "active" }],
    data: {
      chain_kind: chainKind,
      account: prepared.account,
      sig: wireSig,
      pub_key: prepared.publicKey,
      nonce
    }
  }

  return pushTransaction(api, actionData)
}
