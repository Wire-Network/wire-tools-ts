import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { EthereumLogCache, EthereumLogScanner, LiqEthContract, LiqEthEvents, type EthereumLog, type NetworkProfile } from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import type { GetLogsFilter } from "../../events/eventFixtures.js"
import { contractAddress, createDeployment } from "./stakingFixtures.js"

const DeployBlock = 100,
  Hash = `0x${"ab".repeat(32)}`

/** A raw log `address` emitted at `block`. */
function rawLog(address: string, block: number, logIndex: number): EthereumLog {
  return {
    address: address.toLowerCase(),
    topics: [ethers.id("Deposited(uint256)")],
    data: "0x",
    blockNumber: ethers.toQuantity(block),
    blockHash: `0x${"01".repeat(32)}`,
    transactionHash: Hash,
    transactionIndex: "0x0",
    logIndex: ethers.toQuantity(logIndex),
    removed: false
  }
}

describe("LiqEthEvents", () => {
  let directory: string
  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-events-"))
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("reads every log the registry's contracts emitted from the deploy block, each decoded and located", async () => {
    const { registry } = createDeployment(),
      filters: GetLogsFilter[] = [],
      send = jest.fn(async (method: string, [filter]: [GetLogsFilter]) => {
        filters.push(filter)
        return method === EthereumLogScanner.GetLogsMethod && Number(filter.fromBlock) <= 500
          ? [rawLog(contractAddress(LiqEthContract.StakingModule), 500, 3)]
          : []
      }),
      inspector = {
        provider: { send },
        decodeLog: jest.fn(() => ({ emitter: { address: contractAddress(LiqEthContract.StakingModule) }, name: "Deposited", arguments: [] }))
      } as unknown as ChainInspectorEVM,
      network = { name: "hoodi-test", profile: { ethereum: { deployBlock: DeployBlock } } } as NetworkProfile.Named,
      events = await LiqEthEvents.read({ network, registry, logs: new EthereumLogCache(Path.join(directory, "cache")) }, inspector, 900, 890)
    expect(events.raw).toHaveLength(1)
    expect(events.decoded).toEqual([
      { emitter: { address: contractAddress(LiqEthContract.StakingModule) }, name: "Deposited", arguments: [], block: 500, transactionHash: Hash, logIndex: 3 }
    ])
    expect(Number(filters[0].fromBlock)).toBe(DeployBlock)
    expect(new Set(filters.flatMap(filter => filter.address).map(address => address.toLowerCase()))).toEqual(
      new Set(registry.ofChain(ChainKind.EVM).map(contract => contract.address.toLowerCase()))
    )
  })
})
