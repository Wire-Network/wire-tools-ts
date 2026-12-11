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

  describe("withTimes", () => {
    /** A located event in `block`. */
    function located(block: number): LiqEthEvents.Located {
      return { emitter: { address: ethers.ZeroAddress }, name: "Deposited", arguments: [], block, transactionHash: Hash, logIndex: 0 }
    }

    it("gives each event its block's time, reading each distinct block once", async () => {
      const getBlock = jest.fn(async (block: number) => ({ timestamp: 1_000 + block })),
        provider = { getBlock } as unknown as ethers.Provider,
        timed = await LiqEthEvents.withTimes(provider, [located(5), located(7), located(5)], 2)
      expect(timed.map(event => [event.block, event.time.getTime()])).toEqual([
        [5, 1_005_000],
        [7, 1_007_000],
        [5, 1_005_000]
      ])
      expect(getBlock).toHaveBeenCalledTimes(2)
    })

    it("refuses a block the node does not have", async () => {
      const provider = { getBlock: jest.fn(async () => null) } as unknown as ethers.Provider
      await expect(LiqEthEvents.withTimes(provider, [located(9)], 1)).rejects.toThrow("the node has no block 9")
    })
  })

  describe("named", () => {
    it("keeps one contract's events with a name, whatever the address's letter case", () => {
      const emitter = contractAddress(LiqEthContract.StakingModule),
        event = (name: string, address: string): LiqEthEvents.Located => ({
          emitter: { address },
          name,
          arguments: [],
          block: 1,
          transactionHash: Hash,
          logIndex: 0
        }),
        events = [event("Deposited", emitter.toLowerCase()), event("Deposited", ethers.ZeroAddress), event("Swept", emitter)]
      expect(LiqEthEvents.named(events, emitter, "Deposited")).toEqual([events[0]])
    })
  })
})
