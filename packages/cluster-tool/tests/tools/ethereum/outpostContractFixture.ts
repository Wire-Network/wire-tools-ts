import Fs from "node:fs"
import Path from "node:path"
import { ethers } from "ethers"

/** Deployed `BAR` address the staged address maps carry. */
export const BarAddress = "0x00000000000000000000000000000000000000b1"
/** Deployed `OutpostManager` address the staged address maps carry. */
export const ManagerAddress = "0x00000000000000000000000000000000000000a5"

/** A hardhat artifact, as far as `loadOutpostContract` reads it. */
interface ArtifactFixture {
  abi: ethers.InterfaceAbi
}

/** Read a trimmed hardhat artifact committed under `tests/fixtures`. */
function readArtifact(file: string): ArtifactFixture {
  return JSON.parse(
    Fs.readFileSync(Path.join(__dirname, "..", "..", "fixtures", file), "utf-8")
  )
}

const BarArtifact = readArtifact("bar.abi.json"),
  ManagerArtifact = readArtifact("outpostManager.abi.json")

/** `BARV2`'s interface, trimmed to the node-commit surface. */
export const BarInterface = new ethers.Interface(BarArtifact.abi)
/** `OutpostManagerV2`'s interface, trimmed to `execute`. */
export const ManagerInterface = new ethers.Interface(ManagerArtifact.abi)

/**
 * Stage the `BAR` and `OutpostManager` artifacts where the harness's loaders
 * read them (`<ethereumPath>/artifacts/contracts/outpost/…`).
 *
 * @param ethereumPath - The fake wire-ethereum root.
 */
export function stageOutpostArtifacts(ethereumPath: string): void {
  Object.entries({
    "BAR.sol/BARV2.json": BarArtifact,
    "OutpostManager.sol/OutpostManagerV2.json": ManagerArtifact
  }).forEach(([file, artifact]) => {
    const artifactFile = Path.join(
      ethereumPath,
      "artifacts",
      "contracts",
      "outpost",
      file
    )
    Fs.mkdirSync(Path.dirname(artifactFile), { recursive: true })
    Fs.writeFileSync(artifactFile, JSON.stringify(artifact))
  })
}

/** One contract log of a mined transaction. */
export interface MinedLog {
  address: string
  topics: string[]
  data: string
}

/** The log `BAR` emits for a tracked commitment. */
export function nodeCommitTrackedLog(
  commitId: string,
  depositor: string,
  tier: number,
  wireAccount: string,
  address: string = BarAddress
): MinedLog {
  return {
    address,
    ...BarInterface.encodeEventLog("NodeCommitTracked", [
      commitId,
      depositor,
      tier,
      wireAccount
    ])
  }
}

/**
 * Mine every transaction a wallet sends: real ethers contracts, wallets and
 * providers with only the chain round-trips spied.
 *
 * @param logs - Logs of each mined receipt.
 * @returns The spy recording the sent requests, in order.
 */
export function mineTransactions(logs: MinedLog[] = []) {
  const hash = ethers.id("mined-transaction"),
    blockHash = ethers.id("mined-block")
  jest
    .spyOn(ethers.JsonRpcProvider.prototype, "getTransactionCount")
    .mockResolvedValue(0)
  jest
    .spyOn(ethers.JsonRpcProvider.prototype, "getTransactionReceipt")
    .mockImplementation(async function (this: ethers.JsonRpcProvider) {
      return new ethers.TransactionReceipt(
        {
          to: BarAddress,
          from: ethers.ZeroAddress,
          contractAddress: null,
          hash,
          index: 0,
          blockHash,
          blockNumber: 1,
          logsBloom: "0x",
          gasUsed: 1n,
          cumulativeGasUsed: 1n,
          gasPrice: 1n,
          type: 2,
          status: 1,
          root: null,
          logs: logs.map((log, index) => ({
            ...log,
            index,
            transactionIndex: 0,
            transactionHash: hash,
            blockHash,
            blockNumber: 1,
            removed: false
          }))
        },
        this
      )
    })
  return jest
    .spyOn(ethers.Wallet.prototype, "sendTransaction")
    .mockResolvedValue({ hash } as ethers.TransactionResponse)
}
