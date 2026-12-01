import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { ethers } from "ethers"
import { EthereumWallet } from "@wireio/cluster-tool/clients/ethereum"
import {
  EthereumOutpostBootstrapper,
  OutputStore,
  Steps,
  outputKey
} from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import {
  EthereumFundingTool,
  EthereumSyndicationTool
} from "@wireio/cluster-tool/tools/ethereum"
import { WireSyndicationTool } from "@wireio/cluster-tool/tools/wire"
import type { EthereumKeyPair } from "@wireio/cluster-tool/types"
import { ethereumKeyPairFromWallet } from "@wireio/cluster-tool/utils"

/**
 * The `SyndicationPool` and `DepositManager` ABIs, TRIMMED from wire-ethereum's
 * hardhat artifacts (feature/syndication-underwriting d4fbb8f8, whose compiled
 * sources match that commit) to the functions this tool calls. Staged into a
 * fake `artifacts/` tree so the tool's own loaders read them, exactly as they
 * read the real ones at run time. Custody allowance and check events are trimmed
 * from the declarations in Ethereum PR #271 (0c777d53).
 */
const SyndicationPoolFixture = "syndicationPool.abi.json"
const DepositManagerFixture = "depositManager.abi.json"
/** `LiqEthToken` (liqEth/v1/liqEth.sol) and `OutpostManagerAuthority`, trimmed the same way. */
const LiqEthTokenFixture = "liqEthToken.abi.json"
const OutpostManagerFixture = "outpostManager.abi.json"
const OutpostManagerAuthorityFixture = "outpostManagerAuthority.abi.json"

/** Deployed addresses the staged address maps carry. */
const PoolAddress = "0x00000000000000000000000000000000000000a1"
const LiqEthAddress = "0x00000000000000000000000000000000000000a2"
const DepositManagerAddress = "0x00000000000000000000000000000000000000a3"
const ManagerAddress = "0x00000000000000000000000000000000000000a5"
const AccessManagerAddress = "0x00000000000000000000000000000000000000a4"

/** The durable handle a flow-owned holder's persisted wallet lives under. */
const HolderWalletName = "holder"
/** The holder's wallet — a RANDOM pair, persisted under {@link HolderWalletName} before the suite runs. */
const HolderPair: EthereumKeyPair = ethereumKeyPairFromWallet(
  ethers.Wallet.createRandom()
)
/** The emergency-stop panic account — a RANDOM pair, persisted under `EthereumWallet.PanicWalletName`. */
const PanicPair: EthereumKeyPair = ethereumKeyPairFromWallet(
  ethers.Wallet.createRandom()
)

/** Gross fixture return and its exact net under the bootstrap's Ethereum fee. */
const GrossReturn = 500_000_000n,
  NetReturn =
    GrossReturn -
    WireSyndicationTool.feeOf(
      GrossReturn,
      Steps.registry.DesyndicationFeeBps,
      BigInt(Steps.registry.DesyndicationFlatFees.LIQETH)
    )

/** The four-byte selector of a Solidity signature. */
const selector = (signature: string): string =>
  ethers.id(signature).slice(0, 10)

/** A hardhat artifact, as far as the loaders read it. */
interface ArtifactFixture {
  abi: ethers.InterfaceAbi
}

/** Read a trimmed artifact fixture. */
function fixture(name: string): ArtifactFixture {
  return JSON.parse(
    Fs.readFileSync(Path.join(__dirname, "..", "..", "fixtures", name), "utf8")
  )
}

/** Stage `<ethereumPath>/artifacts/contracts/<subpath>/<source>.sol/<name>.json`. */
function stageArtifact(
  ethereumPath: string,
  subpath: ReadonlyArray<string>,
  name: string,
  artifact: ArtifactFixture,
  source: string = name
): void {
  const directory = Path.join(
    ethereumPath,
    "artifacts",
    "contracts",
    ...subpath,
    `${source}.sol`
  )
  Fs.mkdirSync(directory, { recursive: true })
  Fs.writeFileSync(
    Path.join(directory, `${name}.json`),
    JSON.stringify(artifact)
  )
}

describe("EthereumSyndicationTool", () => {
  let root: string
  let ethereumPath: string
  let dataPath: string
  const poolInterface = new ethers.Interface(
      fixture(SyndicationPoolFixture).abi
    ),
    accessManagerInterface = new ethers.Interface(
      fixture(OutpostManagerAuthorityFixture).abi
    ),
    liqEthInterface = new ethers.Interface(fixture(LiqEthTokenFixture).abi)

  /**
   * A read-only contract runner answering each view from `answers`, keyed by
   * `<address>:<function>` — what `ctx.ethereum.provider` is to the readers.
   */
  function answeringRunner(
    answers: Record<string, ReadonlyArray<unknown>>
  ): ethers.ContractRunner {
    const interfaces = [poolInterface, accessManagerInterface, liqEthInterface]
    return {
      provider: null,
      call: async (transaction: ethers.TransactionRequest) => {
        const to = String(transaction.to).toLowerCase(),
          iface = interfaces.find(
            candidate =>
              candidate.getFunction(String(transaction.data).slice(0, 10)) !=
              null
          ),
          fragment = iface.getFunction(String(transaction.data).slice(0, 10)),
          answer = answers[`${to}:${fragment.name}`]
        expect(answer).toBeDefined()
        return iface.encodeFunctionResult(fragment, answer)
      }
    } as unknown as ethers.ContractRunner
  }

  /** A context over the staged tree, reading through `runner`. */
  function context(
    runner: ethers.ContractRunner = answeringRunner({})
  ): Parameters<typeof EthereumSyndicationTool.readPaused>[0] {
    return {
      config: { ethereumPath, dataPath },
      ethereum: { provider: runner },
      outputs: new OutputStore()
    } as unknown as Parameters<typeof EthereumSyndicationTool.readPaused>[0]
  }

  beforeAll(() => {
    root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "eth-syndication-"))
    ethereumPath = Path.join(root, "wire-ethereum")
    dataPath = Path.join(root, "data")
    // The holder and the panic account are PERSISTED wallets under the cluster
    // data dir — the runners load them by handle, never by index.
    EthereumWallet.saveWallet(dataPath, HolderWalletName, HolderPair)
    EthereumWallet.saveWallet(dataPath, EthereumWallet.PanicWalletName, PanicPair)
    stageArtifact(
      ethereumPath,
      EthereumSyndicationTool.SyndicationPoolArtifactSubpath,
      EthereumSyndicationTool.SyndicationPoolContractName,
      fixture(SyndicationPoolFixture)
    )
    stageArtifact(
      ethereumPath,
      EthereumSyndicationTool.DepositManagerArtifactSubpath,
      EthereumSyndicationTool.DepositManagerContractName,
      fixture(DepositManagerFixture)
    )
    stageArtifact(
      ethereumPath,
      EthereumSyndicationTool.LiqEthTokenArtifactSubpath,
      EthereumSyndicationTool.LiqEthTokenContractName,
      fixture(LiqEthTokenFixture),
      EthereumSyndicationTool.LiqEthTokenSourceName
    )
    stageArtifact(
      ethereumPath,
      EthereumSyndicationTool.OutpostManagerAuthorityArtifactSubpath,
      EthereumSyndicationTool.OutpostManagerAuthorityContractName,
      fixture(OutpostManagerAuthorityFixture)
    )
    stageArtifact(
      ethereumPath,
      EthereumOutpostBootstrapper.OutpostArtifactSubpath,
      EthereumOutpostBootstrapper.OutpostManagerArtifactName,
      fixture(OutpostManagerFixture),
      EthereumOutpostBootstrapper.OutpostManagerContractName
    )
    const deployments = Path.join(dataPath, "ethereum-deployments")
    Fs.mkdirSync(deployments, { recursive: true })
    Fs.writeFileSync(
      Path.join(deployments, EthereumOutpostBootstrapper.OutpostAddressesFile),
      JSON.stringify({
        SyndicationPool: PoolAddress,
        OutpostManager: ManagerAddress,
        OutpostManagerAuthority: AccessManagerAddress
      })
    )
    Fs.writeFileSync(
      Path.join(deployments, EthereumOutpostBootstrapper.LiqEthAddressesFile),
      JSON.stringify({
        DepositManager: DepositManagerAddress,
        LiqEthToken: LiqEthAddress
      })
    )
  })

  afterAll(() => {
    Fs.rmSync(root, { recursive: true, force: true })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe("request builders", () => {
    const runner = () => answeringRunner({})

    it("encodes syndicate(amount, compressedPubkey) to the pool", () => {
      const pool = EthereumSyndicationTool.loadSyndicationPool(
          context(),
          runner()
        ),
        key = EthereumFundingTool.compressedPubkey(context(), HolderWalletName),
        request = EthereumSyndicationTool.syndicateRequest(
          pool,
          5n * 10n ** 18n,
          key
        )
      expect(request.to).toBe(PoolAddress)
      expect(String(request.data).slice(0, 10)).toBe(
        selector("syndicate(uint256,bytes)")
      )
      const [amount, pubkey] = poolInterface.decodeFunctionData(
        "syndicate",
        String(request.data)
      )
      expect(amount).toBe(5n * 10n ** 18n)
      expect(pubkey).toBe(key)
      expect(request.value).toBeUndefined()
    })

    it("encodes pause() and unpause() with no arguments", () => {
      const pool = EthereumSyndicationTool.loadSyndicationPool(
        context(),
        runner()
      )
      expect(EthereumSyndicationTool.setPausedRequest(pool, true)).toEqual({
        to: PoolAddress,
        data: selector("pause()")
      })
      expect(EthereumSyndicationTool.setPausedRequest(pool, false)).toEqual({
        to: PoolAddress,
        data: selector("unpause()")
      })
    })

    it("encodes payPendingDesyndication(requestId) as a uint64", () => {
      const pool = EthereumSyndicationTool.loadSyndicationPool(
          context(),
          runner()
        ),
        request = EthereumSyndicationTool.payPendingDesyndicationRequest(
          pool,
          42n
        )
      expect(request.to).toBe(PoolAddress)
      expect(String(request.data).slice(0, 10)).toBe(
        selector("payPendingDesyndication(uint64)")
      )
      expect(
        poolInterface.decodeFunctionData(
          "payPendingDesyndication",
          String(request.data)
        )[0]
      ).toBe(42n)
    })

    it("encodes deposit() to the deposit manager with the value attached", () => {
      const depositManager = EthereumSyndicationTool.loadDepositManager(
        context(),
        runner()
      )
      expect(
        EthereumSyndicationTool.depositLiqEthRequest(
          depositManager,
          3n * 10n ** 18n
        )
      ).toEqual({
        to: DepositManagerAddress,
        data: selector("deposit()"),
        value: 3n * 10n ** 18n
      })
    })

    it("encodes the liqETH approve and the donation transfer to the pool", () => {
      const liqEth = EthereumSyndicationTool.loadLiqEthToken(
          context(),
          runner()
        ),
        approve = EthereumSyndicationTool.approveLiqEthRequest(
          liqEth,
          PoolAddress,
          7n
        ),
        donate = EthereumSyndicationTool.donateToPoolRequest(
          liqEth,
          PoolAddress,
          9n
        )
      expect(approve.to).toBe(LiqEthAddress)
      expect(String(approve.data).slice(0, 10)).toBe(
        selector("approve(address,uint256)")
      )
      expect([
        ...liqEthInterface.decodeFunctionData("approve", String(approve.data))
      ]).toEqual([ethers.getAddress(PoolAddress), 7n])
      expect(donate.to).toBe(LiqEthAddress)
      expect(String(donate.data).slice(0, 10)).toBe(
        selector("transfer(address,uint256)")
      )
      expect([
        ...liqEthInterface.decodeFunctionData("transfer", String(donate.data))
      ]).toEqual([ethers.getAddress(PoolAddress), 9n])
    })
  })

  describe("loaders", () => {
    it("refuses when the outpost was never deployed", () => {
      const empty = {
        config: { ethereumPath, dataPath: Path.join(root, "missing") },
        ethereum: { provider: answeringRunner({}) }
      } as unknown as Parameters<typeof EthereumSyndicationTool.readPaused>[0]
      expect(() =>
        EthereumSyndicationTool.loadSyndicationPool(empty, answeringRunner({}))
      ).toThrow(/outpost-addrs\.json is missing/)
    })

    it("refuses when the address map carries no liqETH token", () => {
      const bare = Path.join(root, "bare"),
        deployments = Path.join(bare, "ethereum-deployments")
      Fs.mkdirSync(deployments, { recursive: true })
      Fs.writeFileSync(
        Path.join(deployments, EthereumOutpostBootstrapper.LiqEthAddressesFile),
        JSON.stringify({ DepositManager: DepositManagerAddress })
      )
      const noToken = {
        config: { ethereumPath, dataPath: bare },
        ethereum: { provider: answeringRunner({}) }
      } as unknown as Parameters<typeof EthereumSyndicationTool.readPaused>[0]
      expect(() =>
        EthereumSyndicationTool.loadLiqEthToken(noToken, answeringRunner({}))
      ).toThrow(/LiqEthToken not in outpost-addrs\.json/)
    })

    it("loads the liqETH token and the access manager from their artifacts", () => {
      const runner = answeringRunner({})
      expect(
        EthereumSyndicationTool.loadLiqEthToken(context(), runner).target
      ).toBe(LiqEthAddress)
      expect(
        EthereumSyndicationTool.loadOutpostManagerAuthority(context(), runner)
          .target
      ).toBe(AccessManagerAddress)
    })
  })

  describe("reads", () => {
    const pool = PoolAddress.toLowerCase(),
      token = LiqEthAddress.toLowerCase(),
      manager = AccessManagerAddress.toLowerCase()

    it("readPaused and readPoolBalanceDepot read the pool's views", async () => {
      const ctx = context(
        answeringRunner({
          [`${pool}:paused`]: [true],
          [`${pool}:poolBalanceDepot`]: [123_000_000_000n]
        })
      )
      await expect(EthereumSyndicationTool.readPaused(ctx)).resolves.toBe(true)
      await expect(
        EthereumSyndicationTool.readPoolBalanceDepot(ctx)
      ).resolves.toBe(123_000_000_000n)
    })

    it.each([0n, 100n, 250n, 1000n])(
      "reads the deployed custody allowance: %s",
      async allowance => {
        const ctx = context(
          answeringRunner({ [`${pool}:custodyShortfallBps`]: [allowance] })
        )
        await expect(
          EthereumSyndicationTool.readCustodyShortfallBps(ctx)
        ).resolves.toBe(allowance)
      }
    )

    it("propagates a custody allowance RPC failure", async () => {
      const ctx = context({
        provider: null,
        call: async () => {
          throw new Error("custody RPC failed")
        }
      })
      await expect(
        EthereumSyndicationTool.readCustodyShortfallBps(ctx)
      ).rejects.toThrow("custody RPC failed")
    })

    describe("readCustodyCheck", () => {
      /** Real ABI-encoded check logs; tolerated and refused events use different custody frames. */
      function checkLog(
        tolerated: boolean,
        requestId = 23n,
        custody = 9900n
      ): ethers.Log {
        const name = tolerated
            ? "CustodyShortfallTolerated"
            : "CustodyShortfall",
          values = tolerated
            ? [requestId, custody, 10_000n, 100n]
            : [requestId, custody, 10_000n],
          { data, topics } = poolInterface.encodeEventLog(name, values)
        return new ethers.Log(
          {
            address: PoolAddress,
            blockHash: ethers.ZeroHash,
            blockNumber: 120,
            transactionHash: ethers.ZeroHash,
            transactionIndex: 3,
            index: 0,
            removed: false,
            data,
            topics
          },
          null
        )
      }

      /** A provider with independent log and receipt evidence and a live allowance getter. */
      function checkContext(logs: ethers.Log[], status = 1) {
        const base = answeringRunner({
            [`${pool}:custodyShortfallBps`]: [100n]
          }),
          provider = {
            getLogs: async () =>
              logs.map(
                log =>
                  new ethers.Log(log, provider as unknown as ethers.Provider)
              ),
            getTransactionReceipt: async () => ({
              status,
              blockHash: ethers.ZeroHash
            })
          }
        return context({
          call: base.call,
          provider
        } as unknown as ethers.ContractRunner)
      }

      it.each([true, false])(
        "normalizes actual custody for tolerated=%s",
        async tolerated => {
          await expect(
            EthereumSyndicationTool.readCustodyCheck(
              checkContext([checkLog(tolerated), checkLog(tolerated, 24n)]),
              23n,
              500n,
              tolerated
            )
          ).resolves.toEqual({
            requestId: 23n,
            postPayoutBalanceDepot: tolerated ? 9900n : 9400n,
            totalSyndicated: 10_000n,
            toleranceBps: 100n
          })
        }
      )

      it("returns undefined while the request's check has not arrived", async () => {
        await expect(
          EthereumSyndicationTool.readCustodyCheck(
            checkContext([checkLog(true, 24n)]),
            23n,
            500n,
            true
          )
        ).resolves.toBeUndefined()
      })

      it("rejects duplicate checks and failed receipts", async () => {
        await expect(
          EthereumSyndicationTool.readCustodyCheck(
            checkContext([checkLog(true), checkLog(true)]),
            23n,
            500n,
            true
          )
        ).rejects.toThrow("exactly one")
        await expect(
          EthereumSyndicationTool.readCustodyCheck(
            checkContext([checkLog(true)], 0),
            23n,
            500n,
            true
          )
        ).rejects.toThrow("successful receipt")
      })

      it("rejects an unfunded payout even when the pool reports a shortfall", async () => {
        await expect(
          EthereumSyndicationTool.readCustodyCheck(
            checkContext([checkLog(false, 23n, 499n)]),
            23n,
            500n,
            false
          )
        ).rejects.toThrow("fully fund")
      })
    })

    it("readPendingDesyndication decodes a stored release", async () => {
      const recipient =
          HolderPair.address,
        ctx = context(
          answeringRunner({
            [`${pool}:pendingDesyndications`]: [
              recipient,
              5_000_000_000n,
              EthereumSyndicationTool.PendingPayoutReason.CUSTODY_SHORTFALL
            ]
          })
        )
      await expect(
        EthereumSyndicationTool.readPendingDesyndication(ctx, 11n)
      ).resolves.toEqual({
        recipient,
        depotAmount: 5_000_000_000n,
        reason: EthereumSyndicationTool.PendingPayoutReason.CUSTODY_SHORTFALL
      })
    })

    it("readPendingDesyndication returns undefined for an id with nothing stored", async () => {
      const ctx = context(
        answeringRunner({
          [`${pool}:pendingDesyndications`]: [ethers.ZeroAddress, 0n, 0n]
        })
      )
      await expect(
        EthereumSyndicationTool.readPendingDesyndication(ctx, 11n)
      ).resolves.toBeUndefined()
    })

    it("readLiqEthBalance reads the token balance of an account", async () => {
      const holder =
        HolderPair.address
      await expect(
        EthereumSyndicationTool.readLiqEthBalance(
          context(answeringRunner({ [`${token}:balanceOf`]: [77n] })),
          holder
        )
      ).resolves.toBe(77n)
    })

    it("readLiqEthBalance and readLiqEthRate read at the requested block", async () => {
      const blockTags: ethers.BlockTag[] = [],
        base = answeringRunner({
          [`${token}:balanceOf`]: [78n],
          [`${token}:index`]: [3n * 10n ** 17n + 10n ** 18n],
          [`${token}:unit`]: [10n ** 18n]
        }),
        recording = {
          provider: null,
          call: async (transaction: ethers.TransactionRequest) => {
            blockTags.push(transaction.blockTag)
            return base.call(transaction)
          }
        } as unknown as ethers.ContractRunner,
        holder = HolderPair.address
      await expect(
        EthereumSyndicationTool.readLiqEthBalance(
          context(recording),
          holder,
          41
        )
      ).resolves.toBe(78n)
      await expect(
        EthereumSyndicationTool.readLiqEthRate(context(recording), 41)
      ).resolves.toEqual({ index: 13n * 10n ** 17n, unit: 10n ** 18n })
      expect(blockTags).toEqual([41, 41, 41])
    })

    describe("readDesyndicationPayment", () => {
      const holder =
        HolderPair.address

      /** A `Desyndicated` log as the provider returns it, encoded by the pool ABI. */
      function desyndicatedLog(
        requestId: bigint,
        blockNumber: number,
        transactionIndex: number,
        nativeAmount = NetReturn * 10n ** 9n,
        index = 2
      ): ethers.Log {
        const { data, topics } = poolInterface.encodeEventLog("Desyndicated", [
          holder,
          nativeAmount,
          NetReturn,
          requestId
        ])
        return {
          address: ethers.getAddress(PoolAddress),
          blockHash: ethers.ZeroHash,
          blockNumber,
          data,
          topics,
          index,
          removed: false,
          transactionHash: ethers.ZeroHash,
          transactionIndex
        } as unknown as ethers.Log
      }

      /**
       * liqETH's rate at the payment: 997 pooled wei per 994 shares, the review's case, where a
       * valid payout can arrive two wei short.
       */
      const PaymentRate: EthereumSyndicationTool.LiqEthRate = { index: 997n, unit: 994n },
        /** The rate after an index decrease to 993/994, whose bound is one wei. */
        DecreasedRate: EthereumSyndicationTool.LiqEthRate = { index: 993n, unit: 994n },
        /** The unit of the review's value-shift case. */
        ShiftUnit = 10n ** 18n,
        /** 997 pooled wei over 1000 shares before the review's value shift: a bound of one wei. */
        BeforeShiftRate: EthereumSyndicationTool.LiqEthRate = { index: (997n * ShiftUnit) / 1_000n, unit: ShiftUnit },
        /** 997 pooled wei over 994 shares after it: a bound of two wei. */
        AfterShiftRate: EthereumSyndicationTool.LiqEthRate = { index: (997n * ShiftUnit) / 994n, unit: ShiftUnit },
        /**
         * The review cases' nominal payout: its share-rounded debit is 331–332 wei at 997 pooled wei
         * per 994 shares (two wei short is valid) and 332–333 wei at 993/994 or 997/1000.
         */
        ReviewNominal = 333n

      /** The `RewardsERC20` events of the liqETH fixture that move its index. */
      enum IndexEvent {
        IndexIncreased = "IndexIncreased",
        IndexDecreased = "IndexDecreased"
      }

      /** Emulate the transaction prestate and the token getters under its storage override. */
      function payoutRpc(supply = 1n, shares = 1n) {
        const storage = { [ethers.ZeroHash]: ethers.ZeroHash }
        return jest.fn(
          async (method: string, params: unknown[]): Promise<unknown> => {
            if (method === "debug_traceTransaction") {
              expect(params).toEqual([
                ethers.ZeroHash,
                { tracer: "prestateTracer" }
              ])
              return { [LiqEthAddress]: { storage } }
            }
            expect(method).toBe("eth_call")
            const [call, block, override] = params,
              { to, data } = call as ethers.TransactionRequest
            expect(to).toBe(ethers.getAddress(LiqEthAddress))
            expect(block).toEqual({
              blockHash: ethers.ZeroHash,
              requireCanonical: true
            })
            expect(override).toEqual({
              [ethers.getAddress(LiqEthAddress)]: { state: storage }
            })
            const supplySelector = selector("totalSupply()"),
              sharesSelector = selector("totalShares()")
            expect([supplySelector, sharesSelector]).toContain(data)
            return ethers.AbiCoder.defaultAbiCoder().encode(
              ["uint256"],
              [data === supplySelector ? supply : shares]
            )
          }
        )
      }

      /** A runner whose provider answers `getLogs` with `logs`, recording each filter. */
      function loggingRunner(
        logs: ReadonlyArray<ethers.Log>,
        filters: ethers.Filter[] = [],
        receiptLogs: ReadonlyArray<ethers.Log> = [transferLog()],
        status = 1,
        send = payoutRpc()
      ): ethers.ContractRunner {
        const provider = {
          getLogs: async (filter: ethers.Filter) => {
            filters.push(filter)
            return logs.map(
              log => new ethers.Log(log, provider as unknown as ethers.Provider)
            )
          },
          getTransactionReceipt: async () => ({
            status,
            hash: ethers.ZeroHash,
            blockHash: ethers.ZeroHash,
            logs: receiptLogs
          })
        }
        return { provider, send } as unknown as ethers.ContractRunner
      }

      /** A real ABI-encoded token transfer at `index` of block 120, independent of the pool event. */
      function transferLog(
        from = PoolAddress,
        to = holder,
        value = NetReturn * 10n ** 9n,
        address = LiqEthAddress,
        index = 1
      ): ethers.Log {
        const { data, topics } = liqEthInterface.encodeEventLog(
          EthereumSyndicationTool.LiqEthEvent.Transfer,
          [from, to, value]
        )
        return new ethers.Log(
          {
            address: ethers.getAddress(address),
            data,
            topics,
            blockHash: ethers.ZeroHash,
            blockNumber: 120,
            transactionHash: ethers.ZeroHash,
            transactionIndex: 1,
            index,
            removed: false
          },
          null
        )
      }

      /** A liqETH index change setting `newIndex`, at `index` of the payment's receipt. */
      function indexLog(
        event: IndexEvent,
        newIndex: bigint,
        index: number
      ): ethers.Log {
        const { data, topics } = liqEthInterface.encodeEventLog(event, [newIndex, 1n])
        return {
          address: ethers.getAddress(LiqEthAddress),
          blockHash: ethers.ZeroHash,
          blockNumber: 120,
          data,
          topics,
          index,
          removed: false,
          transactionHash: ethers.ZeroHash,
          transactionIndex: 1
        } as unknown as ethers.Log
      }

      /** The payment's transfer of {@link ReviewNominal}, `shortfall` wei short, before its event. */
      function shortTransferLog(shortfall: bigint): ethers.Log {
        return transferLog(PoolAddress, holder, ReviewNominal - shortfall)
      }

      it("verifies a transfer in a later transaction of a shared block", async () => {
        const payment = await EthereumSyndicationTool.readDesyndicationPayment(
          context(loggingRunner([desyndicatedLog(7n, 120, 3)])),
          7n
        )
        expect(payment.transactionIndex).toBe(3)
        expect(payment.nativeAmount).toBe(NetReturn * 10n ** 9n)
        expect(payment.transferredAmount).toBe(payment.nativeAmount)
      })

      it("verifies each payout when a transaction pays the same holder twice", async () => {
        const first = desyndicatedLog(6n, 120, 3, 9n),
          second = desyndicatedLog(7n, 120, 3, 10n, 4),
          ctx = context(
            loggingRunner(
              [first, second],
              [],
              [
                transferLog(PoolAddress, holder, 9n),
                first,
                transferLog(PoolAddress, holder, 10n, LiqEthAddress, 3),
                second
              ]
            )
          )
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(ctx, 6n)
        ).resolves.toHaveProperty("transferredAmount", 9n)
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(ctx, 7n)
        ).resolves.toHaveProperty("transferredAmount", 10n)
      })

      it.each([8n, 9n])(
        "accepts the share-rounded debit of %s wei",
        async value => {
          const send = payoutRpc(11n, 4n),
            payment = await EthereumSyndicationTool.readDesyndicationPayment(
              context(
                loggingRunner(
                  [desyndicatedLog(7n, 120, 3, 10n)],
                  [],
                  [transferLog(PoolAddress, holder, value)],
                  1,
                  send
                )
              ),
              7n
            )
          expect(payment.nativeAmount).toBe(10n)
          expect(payment.transferredAmount).toBe(value)
          expect(send).toHaveBeenCalledTimes(3)
        }
      )

      it.each([7n, 10n])(
        "refuses a debit outside the share-rounded range of 8–9 wei (%s)",
        async value => {
          await expect(
            EthereumSyndicationTool.readDesyndicationPayment(
              context(
                loggingRunner(
                  [desyndicatedLog(7n, 120, 3, 10n)],
                  [],
                  [transferLog(PoolAddress, holder, value)],
                  1,
                  payoutRpc(11n, 4n)
                )
              ),
              7n
            )
          ).rejects.toThrow(/expected 8–9 wei for 10 wei nominal/)
        }
      )

      it("ignores unrelated approvals and transfers and later changes in the receipt", async () => {
        const approval = liqEthInterface.encodeEventLog(
          EthereumSyndicationTool.LiqEthEvent.Approval,
          [holder, PoolAddress, 1n]
        )
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 3, NetReturn * 10n ** 9n, 3)],
                [],
                [
                  new ethers.Log(
                    { ...transferLog(), ...approval, index: 0 },
                    null
                  ),
                  transferLog(holder, PoolAddress, 1n),
                  transferLog(
                    PoolAddress,
                    holder,
                    NetReturn * 10n ** 9n,
                    LiqEthAddress,
                    2
                  ),
                  transferLog(ethers.ZeroAddress, holder, 1n, LiqEthAddress, 4)
                ]
              )
            ),
            7n
          )
        ).resolves.toHaveProperty("transferredAmount", NetReturn * 10n ** 9n)
      })

      it("refuses to price a payout from prestate after an earlier mint in the same transaction", async () => {
        const send = payoutRpc()
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 3)],
                [],
                [
                  transferLog(ethers.ZeroAddress, holder, 1n, LiqEthAddress, 0),
                  transferLog()
                ],
                1,
                send
              )
            ),
            7n
          )
        ).rejects.toThrow(/share rate may have changed before payout/)
        expect(send).not.toHaveBeenCalled()
      })

      it("refuses a trace with missing liqETH prestate", async () => {
        const send = payoutRpc().mockResolvedValueOnce({})
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 3)],
                [],
                [transferLog()],
                1,
                send
              )
            ),
            7n
          )
        ).rejects.toThrow(/missing liqETH prestate/)
      })

      it("tolerates the two-wei shortfall of the payout transaction's 997/994 prestate", async () => {
        // The block may end at another rate: the debit is priced at the payout transaction's prestate.
        const send = payoutRpc(997n, 994n),
          payment = await EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(2n)],
                1,
                send
              )
            ),
            7n
          )
        // The payment reports the event's amount; only the transfer may fall short.
        expect(payment.nativeAmount).toBe(ReviewNominal)
        expect(payment.transferredAmount).toBe(ReviewNominal - 2n)
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei(PaymentRate)).toBe(2n)
        expect(send).toHaveBeenCalledWith("debug_traceTransaction", [
          ethers.ZeroHash,
          { tracer: "prestateTracer" }
        ])
      })

      it("tolerates the 997/994 prestate though a decrease to 993/994 follows the transfer", async () => {
        // The payment moves 2 wei short at 997/994, then the index falls. The later rate's range
        // (332–333 wei) would refuse the valid payment.
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei(DecreasedRate)).toBe(1n)
        const payment = await EthereumSyndicationTool.readDesyndicationPayment(
          context(
            loggingRunner(
              [desyndicatedLog(7n, 120, 1, ReviewNominal)],
              [],
              [
                shortTransferLog(2n),
                indexLog(IndexEvent.IndexDecreased, DecreasedRate.index, 5)
              ],
              1,
              payoutRpc(997n, 994n)
            )
          ),
          7n
        )
        expect(payment.requestId).toBe(7n)
      })

      it("tolerates two wei short after a value shift earlier in the block moved 997/1000 to 997/994", async () => {
        // The review's case: 997/1000 bounds one wei, the shift's 997/994 two. The payout
        // transaction's prestate already holds the earlier transaction's shift.
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei(BeforeShiftRate)).toBe(1n)
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei(AfterShiftRate)).toBe(2n)
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(2n)],
                1,
                payoutRpc(997n, 994n)
              )
            ),
            7n
          )
        ).resolves.toMatchObject({ requestId: 7n })
        // Without the shift, 997/1000 puts two wei short past the range.
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(2n)],
                1,
                payoutRpc(997n, 1_000n)
              )
            ),
            7n
          )
        ).rejects.toThrow("debited 331 wei, expected 332–333 wei for 333 wei nominal")
      })

      it("settles at the prestate the block's earlier index changes leave, before the payment's transfer", async () => {
        // An increase to 997/994 in an earlier transaction sets the payout's rate over 993/994; the
        // decrease after the transfer does not change it.
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [
                  shortTransferLog(2n),
                  indexLog(IndexEvent.IndexDecreased, DecreasedRate.index, 6)
                ],
                1,
                payoutRpc(997n, 994n)
              )
            ),
            7n
          )
        ).resolves.toMatchObject({ requestId: 7n })
        // A decrease to 993/994 after an increase, both in earlier transactions: the last one sets the rate.
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(2n)],
                1,
                payoutRpc(993n, 994n)
              )
            ),
            7n
          )
        ).rejects.toThrow("debited 331 wei, expected 332–333 wei for 333 wei nominal")
      })

      it("keeps the 993/994 range at the transfer though an increase to 997/994 follows it", async () => {
        // The review's case: the transfer-time rate allows one wei; the later increase would allow two.
        const laterIncrease = indexLog(IndexEvent.IndexIncreased, PaymentRate.index, 5)
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(1n), laterIncrease],
                1,
                payoutRpc(993n, 994n)
              )
            ),
            7n
          )
        ).resolves.toMatchObject({ requestId: 7n })
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(2n), laterIncrease],
                1,
                payoutRpc(993n, 994n)
              )
            ),
            7n
          )
        ).rejects.toThrow("debited 331 wei, expected 332–333 wei for 333 wei nominal")
      })

      it("refuses a shortfall past the range of the rate at the transfer", async () => {
        // 997/994 at the transfer allows two wei: three wei short is past it.
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1, ReviewNominal)],
                [],
                [shortTransferLog(3n)],
                1,
                payoutRpc(997n, 994n)
              )
            ),
            7n
          )
        ).rejects.toThrow("debited 330 wei, expected 331–332 wei for 333 wei nominal")
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1)],
                [],
                [transferLog(PoolAddress, holder, NetReturn * 10n ** 9n - 3n)],
                1,
                payoutRpc(997n, 994n)
              )
            ),
            7n
          )
        ).rejects.toThrow(/debited \d+ wei, expected \d+–\d+ wei/)
        // At a share worth under one wei the range is one wei wide, so two wei short is past it too.
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1)],
                [],
                [transferLog(PoolAddress, holder, NetReturn * 10n ** 9n - 2n)],
                1,
                payoutRpc(10n ** 18n - 1n, 10n ** 18n)
              )
            ),
            7n
          )
        ).rejects.toThrow(/debited \d+ wei, expected \d+–\d+ wei/)
      })

      it("refuses a one-wei-over receipt transfer", async () => {
        const nominal = NetReturn * 10n ** 9n
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1)],
                [],
                [transferLog(PoolAddress, holder, nominal + 1n)]
              )
            ),
            7n
          )
        ).rejects.toThrow(
          `debited ${nominal + 1n} wei, expected ${nominal}–${nominal} wei for ${nominal} wei nominal`
        )
      })

      it.each([
        ["missing", []],
        ["duplicate", [transferLog(), transferLog(PoolAddress, holder, 1n)]],
        [
          "later",
          [
            transferLog(
              PoolAddress,
              holder,
              NetReturn * 10n ** 9n,
              LiqEthAddress,
              3
            )
          ]
        ],
        ["wrong sender", [transferLog(holder)]],
        ["wrong recipient", [transferLog(PoolAddress, PoolAddress)]],
        [
          "wrong token",
          [transferLog(PoolAddress, holder, NetReturn * 10n ** 9n, PoolAddress)]
        ]
      ])("refuses a %s receipt transfer", async (_label, receiptLogs) => {
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner([desyndicatedLog(7n, 120, 1)], [], receiptLogs)
            ),
            7n
          )
        ).rejects.toThrow(/expected exactly one matching liqETH transfer/)
      })

      it("refuses an unsuccessful payment receipt", async () => {
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(7n, 120, 1)],
                [],
                [transferLog()],
                0
              )
            ),
            7n
          )
        ).rejects.toThrow(/no successful receipt/)
      })

      it("returns the one payment for the request, scanning the pool from genesis", async () => {
        const filters: ethers.Filter[] = []
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner(
                [desyndicatedLog(6n, 90, 0), desyndicatedLog(7n, 120, 0)],
                filters
              )
            ),
            7n
          )
        ).resolves.toEqual({
          recipient: holder,
          nativeAmount: NetReturn * 10n ** 9n,
          transferredAmount: NetReturn * 10n ** 9n,
          depotAmount: NetReturn,
          requestId: 7n,
          blockNumber: 120,
          transactionIndex: 0
        })
        // The payout's rate comes from its transaction's prestate, never a scan of the token's events.
        expect(filters).toHaveLength(1)
        expect(filters[0].address).toBe(PoolAddress)
        expect(filters[0].fromBlock).toBe(
          EthereumSyndicationTool.EventScanFromBlock
        )
        expect(filters[0].topics[0]).toBe(
          poolInterface.getEvent("Desyndicated").topicHash
        )
      })

      it("refuses a request the pool never paid", async () => {
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(loggingRunner([desyndicatedLog(6n, 90, 0)])),
            7n
          )
        ).rejects.toThrow(
          /expected exactly one Desyndicated event for request 7, found 0/
        )
      })

      it("refuses a request the pool paid twice", async () => {
        await expect(
          EthereumSyndicationTool.readDesyndicationPayment(
            context(
              loggingRunner([
                desyndicatedLog(7n, 120, 0),
                desyndicatedLog(7n, 121, 1)
              ])
            ),
            7n
          )
        ).rejects.toThrow(
          /expected exactly one Desyndicated event for request 7, found 2/
        )
      })
    })

    it("readLiqEthAllowance reads the allowance the holder granted the pool", async () => {
      await expect(
        EthereumSyndicationTool.readLiqEthAllowance(
          context(answeringRunner({ [`${token}:allowance`]: [55n] })),
          HolderPair.address,
          PoolAddress
        )
      ).resolves.toBe(55n)
    })

    describe("readSyndicatedPosition", () => {
      /** The 33-byte compressed-key field a `Syndicated` log carries (any bytes encode). */
      const CompressedPubkeyLength = 33
      /** The marker a document carries — the block a campaign's scan starts at. */
      const AsOfBlock = 1_000
      /** The chunk the scan tiles its window in. */
      const { EventScanChunkBlocks } = EthereumSyndicationTool

      /** A real ABI-encoded `Syndicated` log of the pool for `syndicator` at `blockNumber`. */
      function syndicatedLog(
        syndicator: string,
        nativeTaken: bigint,
        blockNumber: number,
        data?: string
      ): ethers.Log {
        const encoded = poolInterface.encodeEventLog(
          EthereumSyndicationTool.PoolEvent.Syndicated,
          [
            syndicator,
            ethers.hexlify(new Uint8Array(CompressedPubkeyLength)),
            nativeTaken,
            7n,
            3n
          ]
        )
        return {
          address: PoolAddress,
          data: data ?? encoded.data,
          topics: encoded.topics,
          blockHash: ethers.ZeroHash,
          blockNumber,
          transactionHash: ethers.ZeroHash,
          transactionIndex: 0,
          index: 0,
          removed: false
        } as unknown as ethers.Log
      }

      /**
       * A provider-shaped runner answering `getBlockNumber` with `latestBlock`
       * and `getLogs` with the logs of `logs` inside the request's block range
       * (as a node would), recording each filter.
       */
      function positionRunner(
        logs: ReadonlyArray<ethers.Log>,
        filters: ethers.Filter[],
        latestBlock = AsOfBlock
      ): ethers.ContractRunner {
        const provider = {
          getBlockNumber: async () => latestBlock,
          getLogs: async (filter: ethers.Filter) => {
            filters.push(filter)
            return logs
              .filter(
                log =>
                  log.blockNumber >= Number(filter.fromBlock) &&
                  log.blockNumber <= Number(filter.toBlock)
              )
              .map(
                log => new ethers.Log(log, provider as unknown as ethers.Provider)
              )
          }
        }
        // ethers reaches a runner's provider through `.provider`; the fake is its own.
        return Object.assign(provider, { provider }) as unknown as ethers.ContractRunner
      }

      /** The `[fromBlock, toBlock]` each recorded filter asked for. */
      const rangesOf = (filters: ethers.Filter[]): number[][] =>
        filters.map(filter => [Number(filter.fromBlock), Number(filter.toBlock)])

      it("sums nativeTaken over the syndicator's events from the scan start, filtered by its indexed address, in ONE bounded request when the window fits a chunk", async () => {
        const filters: ethers.Filter[] = [],
          holder = HolderPair.address,
          latest = AsOfBlock + 5
        await expect(
          EthereumSyndicationTool.readSyndicatedPosition(
            context(
              positionRunner(
                [
                  syndicatedLog(holder, 5_000n, AsOfBlock - 1),
                  syndicatedLog(holder, 300n, AsOfBlock),
                  syndicatedLog(holder, 700n, latest)
                ],
                filters,
                latest
              )
            ),
            holder,
            AsOfBlock
          )
        ).resolves.toBe(1_000n)
        expect(filters).toHaveLength(1)
        expect(filters[0].topics).toEqual([
          poolInterface.getEvent(EthereumSyndicationTool.PoolEvent.Syndicated)
            .topicHash,
          ethers.zeroPadValue(holder, 32)
        ])
        expect(rangesOf(filters)).toEqual([[AsOfBlock, latest]])
      })

      it("tiles [fromBlock, latest] in EventScanChunkBlocks chunks — every request bounded, the chunks summed", async () => {
        const filters: ethers.Filter[] = [],
          holder = HolderPair.address,
          latest = AsOfBlock + 2 * EventScanChunkBlocks + 5
        await expect(
          EthereumSyndicationTool.readSyndicatedPosition(
            context(
              positionRunner(
                [
                  syndicatedLog(holder, 1n, AsOfBlock),
                  syndicatedLog(holder, 2n, AsOfBlock + EventScanChunkBlocks - 1),
                  syndicatedLog(holder, 4n, AsOfBlock + EventScanChunkBlocks),
                  syndicatedLog(holder, 8n, latest)
                ],
                filters,
                latest
              )
            ),
            holder,
            AsOfBlock
          )
        ).resolves.toBe(15n)
        expect(rangesOf(filters)).toEqual([
          [AsOfBlock, AsOfBlock + EventScanChunkBlocks - 1],
          [AsOfBlock + EventScanChunkBlocks, AsOfBlock + 2 * EventScanChunkBlocks - 1],
          [AsOfBlock + 2 * EventScanChunkBlocks, latest]
        ])
      })

      it("eventScanRanges tiles a window exactly: one range for a single block, none past the latest", () => {
        expect(EventScanChunkBlocks).toBe(2_000)
        expect(EthereumSyndicationTool.eventScanRanges(10, 10)).toEqual([
          { fromBlock: 10, toBlock: 10 }
        ])
        expect(EthereumSyndicationTool.eventScanRanges(10, 9)).toEqual([])
        expect(
          EthereumSyndicationTool.eventScanRanges(0, 2 * EventScanChunkBlocks - 1)
        ).toEqual([
          { fromBlock: 0, toBlock: EventScanChunkBlocks - 1 },
          { fromBlock: EventScanChunkBlocks, toBlock: 2 * EventScanChunkBlocks - 1 }
        ])
      })

      it("requests nothing when the scan start is past the latest block", async () => {
        const filters: ethers.Filter[] = []
        await expect(
          EthereumSyndicationTool.readSyndicatedPosition(
            context(
              positionRunner(
                [syndicatedLog(HolderPair.address, 1n, AsOfBlock - 1)],
                filters,
                AsOfBlock - 1
              )
            ),
            HolderPair.address,
            AsOfBlock
          )
        ).resolves.toBe(0n)
        expect(filters).toHaveLength(0)
      })

      it("is 0n for an address that never syndicated", async () => {
        await expect(
          EthereumSyndicationTool.readSyndicatedPosition(
            context(positionRunner([], [])),
            HolderPair.address,
            AsOfBlock
          )
        ).resolves.toBe(0n)
      })

      it("refuses a Syndicated log it cannot decode", async () => {
        await expect(
          EthereumSyndicationTool.readSyndicatedPosition(
            context(
              positionRunner(
                [syndicatedLog(HolderPair.address, 1n, AsOfBlock, "0x")],
                []
              )
            ),
            HolderPair.address,
            AsOfBlock
          )
        ).rejects.toThrow(/an undecoded Syndicated log/)
      })

      it.each([undefined, -1, 1.5])(
        "refuses a scan start that is not a block number: %s",
        async fromBlock => {
          const filters: ethers.Filter[] = []
          await expect(
            EthereumSyndicationTool.readSyndicatedPosition(
              context(positionRunner([], filters)),
              HolderPair.address,
              fromBlock
            )
          ).rejects.toThrow(/the scan start must be a block number/)
          expect(filters).toHaveLength(0)
        }
      )
    })

    it("readPoolConfiguration reads the four configured values", async () => {
      await expect(
        EthereumSyndicationTool.readPoolConfiguration(
          context(
            answeringRunner({
              [`${pool}:maxSyndicationPerTransfer`]: [10n ** 21n],
              [`${pool}:yieldDeadband`]: [10_000_000n],
              [`${pool}:liqTokenCode`]: [
                EthereumSyndicationTool.liqEthTokenCode()
              ],
              [`${pool}:liqTokenPrecision`]: [18]
            })
          )
        )
      ).resolves.toEqual({
        maxSyndicationPerTransfer: 10n ** 21n,
        yieldDeadband: 10_000_000n,
        liqTokenCode: EthereumSyndicationTool.liqEthTokenCode(),
        liqTokenPrecision: 18
      })
    })

    it("readCanCallPool asks the pool's own access manager about the selector", async () => {
      const calls: string[] = [],
        base = answeringRunner({
          [`${pool}:authority`]: [AccessManagerAddress],
          [`${manager}:canCall`]: [true, 0]
        }),
        recording = {
          provider: null,
          call: async (transaction: ethers.TransactionRequest) => {
            calls.push(String(transaction.data))
            return base.call(transaction)
          }
        } as unknown as ethers.ContractRunner,
        panic = PanicPair.address
      await expect(
        EthereumSyndicationTool.readCanCallPool(
          context(recording),
          panic,
          EthereumSyndicationTool.PoolFunction.pause
        )
      ).resolves.toBe(true)
      const [caller, target, asked] = accessManagerInterface.decodeFunctionData(
        "canCall",
        calls.find(data =>
          data.startsWith(selector("canCall(address,address,bytes4)"))
        )
      )
      expect([caller, target, asked]).toEqual([
        panic,
        ethers.getAddress(PoolAddress),
        selector("pause()")
      ])
    })

    it("readCanCallPool refuses a pool that answers to another manager", async () => {
      await expect(
        EthereumSyndicationTool.readCanCallPool(
          context(
            answeringRunner({
              [`${pool}:authority`]: [DepositManagerAddress],
              [`${manager}:canCall`]: [true, 0]
            })
          ),
          ethers.ZeroAddress,
          EthereumSyndicationTool.PoolFunction.pause
        )
      ).rejects.toThrow(/not the deployed OutpostManagerAuthority/)
    })

    it("readCanCallPool reports a caller the manager refuses", async () => {
      await expect(
        EthereumSyndicationTool.readCanCallPool(
          context(
            answeringRunner({
              [`${pool}:authority`]: [AccessManagerAddress],
              [`${manager}:canCall`]: [false, 0]
            })
          ),
          ethers.ZeroAddress,
          EthereumSyndicationTool.PoolFunction.unpause
        )
      ).resolves.toBe(false)
    })
  })

  describe("value helpers", () => {
    it("the holder key a syndicate request presents recovers to the PERSISTED holder's address", () => {
      const key = EthereumFundingTool.compressedPubkey(context(), HolderWalletName)
      expect(ethers.getBytes(key)).toHaveLength(33)
      expect(ethers.computeAddress(key)).toBe(HolderPair.address)
    })

    it("names LIQETH as the pool's token code, at 18 decimals", () => {
      expect(EthereumSyndicationTool.liqEthTokenCode()).toBe(
        53_413_376_196_608n
      )
      expect(EthereumSyndicationTool.LiqEthTokenPrecision).toBe(18)
    })

    it("pins the ordinals of SyndicationPool.PendingPayoutReason (d4fbb8f8)", () => {
      // A PIN, not a derivation: the ABI carries the enum only as a uint8, so
      // the order is copied from `SyndicationPool.sol` and fails here when the
      // contract appends a reason this enum does not know.
      const [, , reason] = poolInterface.getFunction(
        "pendingDesyndications"
      ).outputs
      expect(reason.type).toBe("uint8")
      expect(EthereumSyndicationTool.PendingPayoutReason.OUTPOST_FROZEN).toBe(0)
      expect(
        EthereumSyndicationTool.PendingPayoutReason.SETTLEMENT_REFUSED
      ).toBe(1)
      expect(
        EthereumSyndicationTool.PendingPayoutReason.CUSTODY_SHORTFALL
      ).toBe(2)
    })

    describe("liqEthShareRoundingLossWei", () => {
      it("is ceil(index / unit) when unit does not divide index: 2 wei at 997/994", () => {
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 997n, unit: 994n })).toBe(2n)
        expect(
          EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 1_001_100_000_000_000_000n, unit: 10n ** 18n })
        ).toBe(2n)
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 5n, unit: 2n })).toBe(3n)
      })

      it("is one more than index / unit when unit divides it, since a share can be worth just over it", () => {
        // 997 pooled wei per 994 shares floors to index 1 at unit 1, yet moves a transfer 2 wei short.
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 1n, unit: 1n })).toBe(2n)
        expect(EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 10n ** 18n, unit: 10n ** 18n })).toBe(2n)
      })

      it("refuses a unit that is not positive", () => {
        expect(() => EthereumSyndicationTool.liqEthShareRoundingLossWei({ index: 1n, unit: 0n })).toThrow(
          /liqETH unit 0 is not positive/
        )
      })
    })

    describe("liqEthBalanceAfterTransfer", () => {
      /** 1.5 wei per share: shares 2 → balance 3. */
      const rate = { index: 3n, unit: 2n }

      it("credits the ceil-rounded shares, which can exceed balance + value", () => {
        // ceil(2·2/3) = 2 shares added to 2 → floor(4·3/2) = 6 = 3 + 2 + 1.
        expect(
          EthereumSyndicationTool.liqEthBalanceAfterTransfer(3n, 2n, rate)
        ).toBe(6n)
        // ceil(1·2/3) = 1 share added to 2 → floor(3·3/2) = 4 = 3 + 1.
        expect(
          EthereumSyndicationTool.liqEthBalanceAfterTransfer(3n, 1n, rate)
        ).toBe(4n)
      })

      it("is plain addition at an index equal to its unit", () => {
        expect(
          EthereumSyndicationTool.liqEthBalanceAfterTransfer(
            999_500_000_000_000_000n,
            499_750_000_000_000_000n,
            { index: 10n ** 18n, unit: 10n ** 18n }
          )
        ).toBe(1_499_250_000_000_000_000n)
      })

      it("refuses an index below its unit", () => {
        expect(() =>
          EthereumSyndicationTool.liqEthBalanceAfterTransfer(3n, 2n, {
            index: 1n,
            unit: 2n
          })
        ).toThrow(/index 1 below its unit 2/)
      })

      it("refuses a balance no share count produces", () => {
        expect(() =>
          EthereumSyndicationTool.liqEthBalanceAfterTransfer(2n, 2n, rate)
        ).toThrow(/no share count yields balance 2 at index 3\/2/)
      })
    })
  })

  describe("step factories", () => {
    it("carries each holder write's wallet handle and amount, with its named runner", () => {
      const cases = [
        {
          step: EthereumSyndicationTool.planDepositLiqEth(
            Report.Actor.User,
            "deposit",
            "deposit ETH",
            {},
            HolderWalletName,
            4n
          ),
          input: {
            kind: "EthereumSyndicationTool.DepositLiqEthInput",
            walletName: HolderWalletName,
            amountWei: 4n
          },
          runner: EthereumSyndicationTool.runDepositLiqEth
        },
        {
          step: EthereumSyndicationTool.planApproveLiqEth(
            Report.Actor.User,
            "approve",
            "approve the pool",
            {},
            HolderWalletName,
            4n
          ),
          input: {
            kind: "EthereumSyndicationTool.ApproveLiqEthInput",
            walletName: HolderWalletName,
            amount: 4n
          },
          runner: EthereumSyndicationTool.runApproveLiqEth
        },
        {
          step: EthereumSyndicationTool.planDonateToPool(
            Report.Actor.User,
            "donate",
            "donate liqETH",
            {},
            HolderWalletName,
            4n
          ),
          input: {
            kind: "EthereumSyndicationTool.DonateToPoolInput",
            walletName: HolderWalletName,
            amount: 4n
          },
          runner: EthereumSyndicationTool.runDonateToPool
        },
        {
          step: EthereumSyndicationTool.planPayPendingDesyndication(
            Report.Actor.User,
            "pay",
            "pay the stored release",
            {},
            HolderWalletName,
            9n
          ),
          input: {
            kind: "EthereumSyndicationTool.PayPendingDesyndicationInput",
            walletName: HolderWalletName,
            requestId: 9n
          },
          runner: EthereumSyndicationTool.runPayPendingDesyndication
        }
      ]
      cases.forEach(({ step, input, runner }) => {
        expect(step.input).toEqual(input)
        expect(step.runner).toBe(runner)
      })
    })

    it("planSyndicate carries the compressed key as given", () => {
      const key = EthereumFundingTool.compressedPubkey(context(), HolderWalletName),
        step = EthereumSyndicationTool.planSyndicate(
          Report.Actor.User,
          "syndicate",
          "syndicate liqETH",
          {},
          HolderWalletName,
          5_000_000_000_000_000n,
          key
        )
      expect(step.input).toEqual({
        kind: "EthereumSyndicationTool.SyndicateInput",
        walletName: HolderWalletName,
        amount: 5_000_000_000_000_000n,
        compressedPubkey: key
      })
      expect(step.runner).toBe(EthereumSyndicationTool.runSyndicate)
    })

    it("planSyndicate carries NO key when none is given — the runner derives the holder's own", () => {
      const step = EthereumSyndicationTool.planSyndicate(
        Report.Actor.User,
        "syndicate",
        "syndicate liqETH",
        {},
        HolderWalletName,
        5_000_000_000_000_000n
      )
      expect(step.input).toEqual({
        kind: "EthereumSyndicationTool.SyndicateInput",
        walletName: HolderWalletName,
        amount: 5_000_000_000_000_000n
      })
      expect(step.input).not.toHaveProperty("compressedPubkey")
    })

    it("planSetPaused names the panic account as its signer, both ways", () => {
      const pause = EthereumSyndicationTool.planSetPaused(
          Report.Actor.EthereumOutpost,
          "pause",
          "pull the stop",
          {},
          true
        ),
        unpause = EthereumSyndicationTool.planSetPaused(
          Report.Actor.EthereumOutpost,
          "unpause",
          "clear the stop",
          {},
          false
        )
      expect(pause.input).toEqual({
        kind: "EthereumSyndicationTool.SetPausedInput",
        walletName: EthereumWallet.PanicWalletName,
        paused: true
      })
      expect(unpause.input.paused).toBe(false)
      expect(unpause.input.walletName).toBe(EthereumWallet.PanicWalletName)
      expect(pause.runner).toBe(EthereumSyndicationTool.runSetPaused)
    })
  })

  it("reads the principal booked by fresh deployment", async () => {
    const principal = 110_000_000_000n,
      reader = answeringRunner({
        [`${PoolAddress.toLowerCase()}:syndicatedPrincipal`]: [principal]
      })
    await expect(
      EthereumSyndicationTool.readSyndicatedPrincipal(context(reader))
    ).resolves.toBe(principal)
  })

  describe("runSyndicate — the holder's own key", () => {
    const signal = new AbortController().signal,
      /** A 33-byte compressed key a flow might present instead of the holder's. */
      PresentedKey = `0x02${"ab".repeat(32)}`,
      creditedAmount = outputKey<bigint>("syndicate.credit", "depot credit")

    /** The gas the signer double estimates for every write. */
    const GasEstimate = 700_000n

    /**
     * A signer double satisfying the nonce helper — an address, a provider
     * answering the count seed, a gas estimate, and a submission that mines —
     * so the runner's ONE `sendTransaction` can be inspected without a chain.
     */
    function fakeSigner() {
      const address = ethers.Wallet.createRandom().address,
        estimateGas = jest.fn((_request: ethers.TransactionRequest) =>
          Promise.resolve(GasEstimate)
        ),
        sendTransaction = jest.fn((_request: ethers.TransactionRequest) =>
          Promise.resolve({ wait: () => Promise.resolve({ status: 1 }) })
        ),
        signer = {
          provider: { getTransactionCount: () => Promise.resolve(0) },
          getAddress: () => Promise.resolve(address),
          estimateGas,
          sendTransaction
        } as unknown as ethers.Wallet
      jest.spyOn(EthereumFundingTool, "signer").mockReturnValue(signer)
      return { estimateGas, sendTransaction }
    }

    it("derives the PERSISTED holder's compressed key when the input carries none", async () => {
      const { sendTransaction } = fakeSigner(),
        holderKey = EthereumFundingTool.compressedPubkey(
          context(),
          HolderWalletName
        )
      await EthereumSyndicationTool.runSyndicate(
        context(),
        {
          kind: "EthereumSyndicationTool.SyndicateInput",
          walletName: HolderWalletName,
          amount: 5n
        },
        signal
      )
      expect(EthereumFundingTool.signer).toHaveBeenCalledWith(
        expect.anything(),
        HolderWalletName
      )
      expect(sendTransaction).toHaveBeenCalledTimes(1)
      const [request] = sendTransaction.mock.calls[0],
        [amount, pubkey] = poolInterface.decodeFunctionData(
          "syndicate",
          String(request.data)
        )
      expect(request.to).toBe(PoolAddress)
      expect(request.nonce).toBe(0)
      expect(request.gasLimit).toBe(
        EthereumSyndicationTool.gasLimitWithHeadroom(GasEstimate)
      )
      expect(amount).toBe(5n)
      expect(pubkey).toBe(holderKey)
      expect(ethers.computeAddress(pubkey)).toBe(HolderPair.address)
    })

    it("presents a key given on the input AS-IS — a flow proving the pool refuses a foreign key", async () => {
      const { sendTransaction } = fakeSigner()
      await EthereumSyndicationTool.runSyndicate(
        context(),
        {
          kind: "EthereumSyndicationTool.SyndicateInput",
          walletName: HolderWalletName,
          amount: 5n,
          compressedPubkey: PresentedKey
        },
        signal
      )
      const [request] = sendTransaction.mock.calls[0],
        [, pubkey] = poolInterface.decodeFunctionData(
          "syndicate",
          String(request.data)
        )
      expect(pubkey).toBe(PresentedKey)
    })

    it("estimates the write it sends, at the nonce it sends it with", async () => {
      const { estimateGas, sendTransaction } = fakeSigner()
      await EthereumSyndicationTool.runSyndicate(
        context(),
        {
          kind: "EthereumSyndicationTool.SyndicateInput",
          walletName: HolderWalletName,
          amount: 5n
        },
        signal
      )
      expect(estimateGas).toHaveBeenCalledTimes(1)
      const [estimated] = estimateGas.mock.calls[0],
        [sent] = sendTransaction.mock.calls[0]
      expect(estimated.gasLimit).toBeUndefined()
      expect(sent).toEqual({
        ...estimated,
        gasLimit: EthereumSyndicationTool.gasLimitWithHeadroom(GasEstimate)
      })
    })

    it("sends nothing when the estimate fails", async () => {
      const { estimateGas, sendTransaction } = fakeSigner()
      estimateGas.mockRejectedValue(new Error("execution reverted"))
      await expect(
        EthereumSyndicationTool.runSyndicate(
          context(),
          {
            kind: "EthereumSyndicationTool.SyndicateInput",
            walletName: HolderWalletName,
            amount: 5n
          },
          signal
        )
      ).rejects.toThrow(/execution reverted/)
      expect(sendTransaction).not.toHaveBeenCalled()
    })

    it("propagates a reverted syndicate", async () => {
      const { sendTransaction } = fakeSigner()
      sendTransaction.mockResolvedValue({
        wait: () => Promise.resolve({ status: 0 })
      })
      await expect(
        EthereumSyndicationTool.runSyndicate(
          context(),
          {
            kind: "EthereumSyndicationTool.SyndicateInput",
            walletName: HolderWalletName,
            amount: 5n
          },
          signal
        )
      ).rejects.toThrow(/planSyndicate: reverted \(status=0\)/)
    })

    it.each([1_999_999_999n, 2_000_000_000n])(
      "records the receipt's actual credit of %s depot units",
      async depotAmount => {
        const ctx = context(),
          { sendTransaction } = fakeSigner(),
          amount = 2n * ethers.WeiPerEther,
          holderKey = EthereumFundingTool.compressedPubkey(
            ctx,
            HolderWalletName
          ),
          event = poolInterface.encodeEventLog(
            EthereumSyndicationTool.PoolEvent.Syndicated,
            [HolderPair.address, holderKey, amount, depotAmount, 1n]
          )
        sendTransaction.mockResolvedValue({
          wait: async () => ({
            status: 1,
            logs: [{ ...event, address: PoolAddress }]
          })
        })

        await EthereumSyndicationTool.runSyndicate(
          ctx,
          {
            kind: "EthereumSyndicationTool.SyndicateInput",
            walletName: HolderWalletName,
            amount,
            creditedAmount
          },
          signal
        )

        expect(ctx.outputs.assert(creditedAmount)).toBe(depotAmount)
      }
    )

    it("fails to record credit when the successful receipt lacks the pool event", async () => {
      const ctx = context(),
        { sendTransaction } = fakeSigner()
      sendTransaction.mockResolvedValue({
        wait: async () => ({ status: 1, logs: [] })
      })

      await expect(
        EthereumSyndicationTool.runSyndicate(
          ctx,
          {
            kind: "EthereumSyndicationTool.SyndicateInput",
            walletName: HolderWalletName,
            amount: 5n,
            creditedAmount
          },
          signal
        )
      ).rejects.toThrow("Expected one Syndicated event")
      expect(ctx.outputs.has(creditedAmount)).toBe(false)
    })
  })

  describe("gasLimitWithHeadroom", () => {
    it("pads an estimate by the headroom percent", () => {
      expect(EthereumSyndicationTool.gasLimitWithHeadroom(700_000n)).toBe(
        840_000n
      )
    })

    it("rounds the headroom up, so even the smallest estimate gains gas", () => {
      expect(EthereumSyndicationTool.gasLimitWithHeadroom(1n)).toBe(2n)
      expect(EthereumSyndicationTool.gasLimitWithHeadroom(736_696n)).toBe(
        884_036n
      )
    })

    it("refuses an estimate that is not positive", () => {
      expect(() => EthereumSyndicationTool.gasLimitWithHeadroom(0n)).toThrow(
        /estimate must be positive, got 0/
      )
    })
  })

  describe("runner input guards", () => {
    const signal = new AbortController().signal

    it("runDepositLiqEth rejects a non-positive deposit", async () => {
      await expect(
        EthereumSyndicationTool.runDepositLiqEth(
          context(),
          {
            kind: "EthereumSyndicationTool.DepositLiqEthInput",
            walletName: HolderWalletName,
            amountWei: 0n
          },
          signal
        )
      ).rejects.toThrow(/amountWei must be positive/)
    })

    it("runSyndicate rejects a non-positive amount", async () => {
      await expect(
        EthereumSyndicationTool.runSyndicate(
          context(),
          {
            kind: "EthereumSyndicationTool.SyndicateInput",
            walletName: HolderWalletName,
            amount: 0n,
            compressedPubkey:
              EthereumFundingTool.compressedPubkey(context(), HolderWalletName)
          },
          signal
        )
      ).rejects.toThrow(/amount must be positive/)
    })

    it("runDonateToPool rejects a non-positive amount", async () => {
      await expect(
        EthereumSyndicationTool.runDonateToPool(
          context(),
          {
            kind: "EthereumSyndicationTool.DonateToPoolInput",
            walletName: HolderWalletName,
            amount: 0n
          },
          signal
        )
      ).rejects.toThrow(/amount must be positive/)
    })

    it("every runner honours an aborted signal before touching the chain", async () => {
      const aborted = AbortSignal.abort()
      await expect(
        EthereumSyndicationTool.runSetPaused(
          context(),
          {
            kind: "EthereumSyndicationTool.SetPausedInput",
            walletName: EthereumWallet.PanicWalletName,
            paused: true
          },
          aborted
        )
      ).rejects.toThrow()
      await expect(
        EthereumSyndicationTool.runApproveLiqEth(
          context(),
          {
            kind: "EthereumSyndicationTool.ApproveLiqEthInput",
            walletName: HolderWalletName,
            amount: 1n
          },
          aborted
        )
      ).rejects.toThrow()
      await expect(
        EthereumSyndicationTool.runPayPendingDesyndication(
          context(),
          {
            kind: "EthereumSyndicationTool.PayPendingDesyndicationInput",
            walletName: HolderWalletName,
            requestId: 1n
          },
          aborted
        )
      ).rejects.toThrow()
    })
  })
})
