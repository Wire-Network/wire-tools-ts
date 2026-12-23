import { setTimeout as delay } from "node:timers/promises"

import { Either } from "@3fv/prelude-ts"
import { BindConfigProvider, toURL } from "@wireio/cluster-tool"
import {
  CallKind,
  ContractInterface,
  DecodedEvent,
  EthereumProvider,
  InterfaceResolver,
  StateEntryKind,
  TransactionStatus,
  type ActivityOptions,
  type DecodedTransaction,
  type TimeWindow
} from "@wireio/explorer-shared"
import { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Deferred, getLoggingManager, Level, Logger, NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { castArray, last, range } from "lodash"

import { FixtureBlockHash, receiptJson } from "../../clients/ethereum/receiptFixtures.js"
import { InFlightCounter } from "../../utils/InFlightCounter.js"

const PoolAbi = [
    "function syndicate(uint256 amount, address recipient) payable returns (bool)",
    "function epoch() view returns (uint32)",
    "function owner() view returns (address)",
    "function balanceOf(address who) view returns (uint256)",
    "function position(uint256 id) view returns (uint256 amount, address holder)",
    "event Syndicated(address indexed from, uint256 amount)",
    "error InsufficientBalance(uint256 available, uint256 required)"
  ],
  Pool = "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  Implementation = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
  Sender = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  Recipient = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  Hash = `0x${"ab".repeat(32)}`,
  OtherBlockHash = ethers.toBeHex(1n, 32),
  BlockTime = 1_796_400_000,
  GasUsed = 52_000n,
  GasPrice = 1_000_000_000n,
  ChainId = 31_337,
  pool = new ethers.Interface(PoolAbi),
  NotesAbi = ["function note(string text)", "event Noted(string text)", "error Refused(string text)"],
  notes = new ethers.Interface(NotesAbi)

/** A resolver with the pool's ABI bound to the proxy address. */
function createResolver(): InterfaceResolver {
  return new InterfaceResolver().add(
    ContractInterface.createEVM({ contractName: "SyndicationPool", abi: PoolAbi }, "test", "SyndicationPool"),
    Pool
  )
}

/** The failure an HTTP gateway timeout gives through the provider. */
function gatewayTimeout(): ethers.ServerError {
  return ethers.makeError("server response 504 Gateway Timeout", "SERVER_ERROR", {
    request: "rpc.example",
    info: { responseStatus: "504 Gateway Timeout" }
  })
}

/** What differs between the mined transactions the tests serve. */
interface MinedFields {
  to?: string
  data?: string
  value?: bigint
  status?: number
  logs?: ChainInspectorEVM.LogEntry[]
  contractAddress?: string
  /** The blob gas a blob-carrying transaction used. */
  blobGasUsed?: bigint
  /** The blob gas price it paid. */
  blobGasPrice?: bigint
}

/** A mined transaction's response, receipt and block, as the provider returns them. */
function createMined(fields: MinedFields) {
  const { to = Pool, data = "0x", value = 0n, status = 1, logs = [], contractAddress = null, blobGasUsed = null, blobGasPrice = null } = fields
  return {
    transaction: { hash: Hash, from: Sender, to, data, value, gasLimit: 60_000n, nonce: 7 },
    receipt: {
      hash: Hash,
      status,
      contractAddress,
      logs,
      gasUsed: GasUsed,
      gasPrice: GasPrice,
      blobGasUsed,
      blobGasPrice,
      blockNumber: 12,
      index: 0
    },
    block: { number: 12, timestamp: BlockTime, prefetchedTransactions: [] as unknown[] }
  }
}

/** Stub the provider so it serves `mined` and traces it as `frame` (or refuses tracing). */
function stubProvider(mined: ReturnType<typeof createMined>, frame?: ChainInspectorEVM.CallFrame) {
  const prototype = ethers.JsonRpcProvider.prototype
  jest.spyOn(prototype, "getTransaction").mockResolvedValue(mined.transaction as unknown as ethers.TransactionResponse)
  jest.spyOn(prototype, "getTransactionReceipt").mockResolvedValue(mined.receipt as unknown as ethers.TransactionReceipt)
  jest.spyOn(prototype, "getBlock").mockResolvedValue(mined.block as unknown as ethers.Block)
  return jest
    .spyOn(EthereumProvider.prototype, "send")
    .mockImplementation(async () =>
      frame == null ? Promise.reject(new Error("the method debug_traceTransaction does not exist")) : frame
    )
}

/** The log the pool writes for a syndication. */
function syndicatedLog(address = Pool): ChainInspectorEVM.LogEntry {
  const { data, topics } = pool.encodeEventLog("Syndicated", [Sender, 5n])
  return { address, data, topics }
}

describe("ChainInspectorEVM", () => {
  let endpoint: string, inspector: ChainInspectorEVM

  beforeAll(async () => {
    endpoint = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil))
  })

  beforeEach(() => {
    inspector = new ChainInspectorEVM({ endpoint, interfaces: createResolver() })
  })

  afterEach(() => {
    jest.useRealTimers()
    inspector.close()
    jest.restoreAllMocks()
  })

  describe("transaction", () => {
    it("reads one part of a transaction at a time", async () => {
      const prototype = ethers.JsonRpcProvider.prototype,
        counter = new InFlightCounter(),
        { transaction, receipt, block } = createMined({ data: pool.encodeFunctionData("epoch") })
      jest.spyOn(prototype, "getTransaction").mockImplementation(counter.count(() => transaction as unknown as ethers.TransactionResponse))
      jest.spyOn(prototype, "getTransactionReceipt").mockImplementation(counter.count(() => receipt as unknown as ethers.TransactionReceipt))
      jest.spyOn(prototype, "getBlock").mockImplementation(counter.count(() => block as unknown as ethers.Block))
      jest.spyOn(EthereumProvider.prototype, "send").mockImplementation(counter.count(() => ({ type: "CALL", from: Sender, to: Pool, input: transaction.data })))
      expect((await inspector.transaction(Hash)).calls[0].function).toBe("epoch")
      expect(counter.peak).toBe(1)
    })

    it("decodes a traced call tree: arguments, value, result, nested events and gas", async () => {
      const input = pool.encodeFunctionData("syndicate", [5n, Recipient]),
        mined = createMined({ data: input, value: 10n ** 17n, logs: [syndicatedLog()] })
      stubProvider(mined, {
        type: "CALL",
        from: Sender,
        to: Pool,
        value: "0x16345785d8a0000",
        gasUsed: "0xc350",
        input,
        output: pool.encodeFunctionResult("syndicate", [true]),
        calls: [
          {
            type: "DELEGATECALL",
            from: Pool,
            to: Implementation,
            input,
            output: pool.encodeFunctionResult("syndicate", [true]),
            logs: [syndicatedLog()]
          }
        ]
      })
      const decoded = await inspector.transaction(Hash),
        [root] = decoded.calls
      expect(decoded).toMatchObject({
        chain: ChainKind.EVM,
        id: Hash,
        block: 12,
        time: new Date(BlockTime * 1_000),
        status: TransactionStatus.success,
        sender: { address: Sender },
        fee: { value: GasUsed * GasPrice, symbol: "ETH", decimals: 18 }
      })
      expect(decoded.details.map(detail => detail.name)).toEqual([
        "gasUsed",
        "gasLimit",
        "gasPrice",
        "nonce",
        "index"
      ])
      expect(root).toMatchObject({
        kind: CallKind.call,
        to: { address: Pool, label: "SyndicationPool" },
        function: "syndicate",
        selector: input.slice(0, 10),
        arguments: [
          { name: "amount", type: "uint256", value: 5n },
          { name: "recipient", type: "address", value: Recipient }
        ],
        value: { value: 10n ** 17n, symbol: "ETH" },
        result: [{ name: "0", type: "bool", value: true }],
        details: [{ name: "gasUsed", value: 50_000n }]
      })
      expect(root.events).toEqual([])
      expect(root.calls[0]).toMatchObject({
        kind: CallKind.delegatecall,
        to: { address: Implementation },
        function: "syndicate",
        events: [
          {
            emitter: { address: Pool, label: "SyndicationPool" },
            name: "Syndicated",
            arguments: [
              { name: "from", value: Sender },
              { name: "amount", value: 5n }
            ]
          }
        ]
      })
    })

    it("counts a blob-carrying transaction's blob gas in its fee", async () => {
      const blobGasUsed = 262_144n,
        blobGasPrice = 7n
      stubProvider(createMined({ blobGasUsed, blobGasPrice }), { type: "CALL", from: Sender, to: Pool, input: "0x" })
      const { fee, details } = await inspector.transaction(Hash)
      expect(fee.value).toBe(GasUsed * GasPrice + blobGasUsed * blobGasPrice)
      expect(details).toEqual(
        expect.arrayContaining([
          { name: "blobGasUsed", type: "gas", value: blobGasUsed },
          { name: "blobGasPrice", type: "wei", value: blobGasPrice }
        ])
      )
    })

    it("labels addresses the address book knows wherever they appear as values", async () => {
      inspector.close()
      const resolver = createResolver()
      resolver.addressBook.set(ChainKind.EVM, Recipient, "batchop.a")
      inspector = new ChainInspectorEVM({ endpoint, interfaces: resolver })
      const input = pool.encodeFunctionData("syndicate", [5n, Recipient]),
        mined = createMined({ data: input, logs: [syndicatedLog()] })
      stubProvider(mined)
      const [root] = (await inspector.transaction(Hash)).calls
      expect(root.arguments).toEqual([
        { name: "amount", type: "uint256", value: 5n },
        { name: "recipient", type: "address", value: Recipient, label: "batchop.a" }
      ])
    })

    it("names a call to a precompile after it, with its raw input and output", async () => {
      const input = pool.encodeFunctionData("syndicate", [5n, Recipient]),
        modexp = "0x0000000000000000000000000000000000000005",
        output = `0x${"01".padStart(64, "0")}`
      stubProvider(createMined({ data: input }), {
        type: "CALL",
        from: Sender,
        to: Pool,
        input,
        calls: [{ type: "STATICCALL", from: Pool, to: modexp, input: "0x1234", output }]
      })
      const [precompile] = (await inspector.transaction(Hash)).calls[0].calls
      expect(precompile).toMatchObject({
        kind: CallKind.staticcall,
        to: { address: modexp, label: "precompile:modexp" },
        function: "modexp",
        arguments: [{ name: "input", type: "bytes", value: "0x1234" }],
        result: [{ name: "output", type: "bytes", value: output }]
      })
      expect(precompile.selector).toBeUndefined()
    })

    it("falls back to the receipt's logs when the node cannot trace, showing unknown events raw", async () => {
      const foreign = { address: Recipient, topics: [`0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`], data: "0x01" },
        mined = createMined({ data: pool.encodeFunctionData("epoch"), logs: [syndicatedLog(), foreign] }),
        send = stubProvider(mined)
      const decoded = await inspector.transaction(Hash)
      expect(decoded.calls[0].function).toBe("epoch")
      expect(decoded.calls[0].events.map(event => event.name)).toEqual(["Syndicated", DecodedEvent.UnknownName])
      expect(decoded.calls[0].events[1]).toMatchObject({
        signature: foreign.topics[0],
        arguments: [{ name: "topic1", type: "bytes32", value: foreign.topics[1] }],
        raw: "0x01"
      })
      await inspector.transaction(Hash)
      expect(send).toHaveBeenCalledTimes(1)
    })

    it("warns once that the node cannot trace, however many decodes were in flight", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        unavailable = (level: string) =>
          record.mock.calls.filter(([recorded, message]) => recorded === level && String(message).includes("debug_traceTransaction unavailable"))
      stubProvider(createMined({ data: pool.encodeFunctionData("epoch") }))
      await Promise.all([inspector.transaction(Hash), inspector.transaction(Hash), inspector.transaction(Hash)])
      expect(unavailable("warn")).toHaveLength(1)
    })

    it("asks for the next transaction's trace after one the node could not trace", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        send = stubProvider(createMined({ data: pool.encodeFunctionData("epoch") }), { type: "CALL", from: Sender, to: Pool, input: "0x" })
      send.mockRejectedValueOnce(gatewayTimeout())
      expect((await inspector.transaction(Hash)).calls[0].function).toBe("epoch")
      expect((await inspector.transaction(Hash)).calls[0].function).toBe(ChainInspectorEVM.NativeTransferFunction)
      expect(send).toHaveBeenCalledTimes(2)
      expect(record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes(`${Hash} was not traced`))).toHaveLength(1)
    })

    it("shows a placeholder for a failed inner creation's missing address, never the transaction's own contract", async () => {
      stubProvider(createMined({ to: null, data: "0x6080", contractAddress: Implementation }), {
        type: "CREATE",
        from: Sender,
        input: "0x6080",
        calls: [{ type: "CREATE2", from: Implementation, input: "0x6080", output: "0xdeadbeef", error: "execution reverted" }]
      })
      const [root] = (await inspector.transaction(Hash)).calls
      expect(root.to).toEqual({ address: Implementation })
      expect(root.calls[0]).toMatchObject({
        kind: CallKind.create2,
        to: { address: ChainInspectorEVM.NoAddress },
        error: { name: ChainInspectorEVM.UnknownErrorName, raw: "0xdeadbeef" }
      })
    })

    it("shows a creation that failed without naming its contract", async () => {
      stubProvider(createMined({ to: null, data: "0x6080", status: 0 }))
      expect((await inspector.transaction(Hash)).calls[0]).toMatchObject({
        kind: CallKind.create,
        to: { address: ChainInspectorEVM.NoAddress }
      })
    })

    it("reads the transaction's block again when the node answering does not have it yet", async () => {
      const mined = createMined({ data: pool.encodeFunctionData("epoch") })
      stubProvider(mined)
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getBlock").mockResolvedValueOnce(null)
      jest.useFakeTimers()
      const decoded = inspector.transaction(Hash)
      await jest.advanceTimersByTimeAsync(EthereumProvider.DefaultTransientDelayMs)
      expect((await decoded).time).toEqual(new Date(BlockTime * 1_000))
    })

    it("keeps the raw data of call data, events and errors whose text is not valid UTF-8", async () => {
      const invalid = ["0xff"],
        coder = ethers.AbiCoder.defaultAbiCoder(),
        text = coder.encode(["bytes"], invalid),
        input = `${notes.getFunction("note").selector}${text.slice(2)}`,
        log = { address: Pool, topics: [notes.getEvent("Noted").topicHash], data: text },
        refused = `${notes.getError("Refused").selector}${text.slice(2)}`,
        reverted = `${ChainInspectorEVM.ErrorStringSelector}${text.slice(2)}`
      inspector.interfaces.add(ContractInterface.createEVM({ contractName: "Notes", abi: NotesAbi }, "test", "Notes"), Implementation)
      stubProvider(createMined({ data: input, status: 0 }), {
        type: "CALL",
        from: Sender,
        to: Implementation,
        input,
        output: refused,
        error: "execution reverted",
        logs: [log],
        calls: [{ type: "CALL", from: Implementation, to: Pool, input: "0x", output: reverted, error: "execution reverted" }]
      })
      const [root] = (await inspector.transaction(Hash)).calls,
        unreadable = { name: ChainInspectorEVM.UnknownErrorName, message: "execution reverted", arguments: [] }
      expect(root).toMatchObject({ function: input.slice(0, 10), arguments: [{ name: "data", type: "bytes", value: input }] })
      expect(root.events).toEqual([expect.objectContaining({ name: DecodedEvent.UnknownName, raw: text })])
      expect(root.error).toEqual({ ...unreadable, raw: refused })
      expect(root.calls[0].error).toEqual({ ...unreadable, raw: reverted })
    })

    it("names a custom error a failed call reverted with", async () => {
      const input = pool.encodeFunctionData("syndicate", [5n, Recipient]),
        output = pool.encodeErrorResult("InsufficientBalance", [1n, 5n])
      stubProvider(createMined({ data: input, status: 0 }), {
        type: "CALL",
        from: Sender,
        to: Pool,
        input,
        output,
        error: "execution reverted"
      })
      const decoded = await inspector.transaction(Hash)
      expect(decoded.status).toBe(TransactionStatus.failed)
      expect(decoded.error).toEqual({
        name: "InsufficientBalance",
        message: "execution reverted",
        arguments: [
          { name: "available", type: "uint256", value: 1n },
          { name: "required", type: "uint256", value: 5n }
        ],
        raw: output
      })
      expect(decoded.calls[0].result).toEqual([])
    })

    it("reads Error(string) and Panic(uint256) reverts", async () => {
      const coder = ethers.AbiCoder.defaultAbiCoder(),
        errorOutput = ChainInspectorEVM.ErrorStringSelector + coder.encode(["string"], ["not allowed"]).slice(2),
        panicOutput = ChainInspectorEVM.PanicSelector + coder.encode(["uint256"], [0x11]).slice(2)
      stubProvider(createMined({ status: 0 }), {
        type: "CALL",
        from: Sender,
        to: Pool,
        input: "0x",
        output: errorOutput,
        error: "execution reverted"
      })
      expect((await inspector.transaction(Hash)).error).toEqual({
        name: "Error",
        message: "not allowed",
        arguments: []
      })
      jest.restoreAllMocks()
      stubProvider(createMined({ status: 0 }), {
        type: "CALL",
        from: Sender,
        to: Pool,
        input: "0x",
        output: panicOutput,
        error: "execution reverted"
      })
      expect((await inspector.transaction(Hash)).error).toEqual({
        name: "Panic",
        code: "0x11",
        message: "arithmetic overflow or underflow",
        arguments: []
      })
    })

    it("keeps the node's words for a revert without data", async () => {
      stubProvider(createMined({ status: 0 }), {
        type: "CALL",
        from: Sender,
        to: Pool,
        input: "0x",
        error: "out of gas"
      })
      expect((await inspector.transaction(Hash)).error).toEqual({ name: "out of gas", arguments: [] })
    })

    it("shows an unknown selector with its raw data, a native transfer and a creation", async () => {
      const unknown = "0xdeadbeef0000"
      stubProvider(createMined({ data: unknown }))
      expect((await inspector.transaction(Hash)).calls[0]).toMatchObject({
        function: "0xdeadbeef",
        selector: "0xdeadbeef",
        arguments: [{ name: "data", type: "bytes", value: unknown }]
      })
      jest.restoreAllMocks()
      stubProvider(createMined({ data: "0x", value: 3n }))
      expect((await inspector.transaction(Hash)).calls[0]).toMatchObject({
        function: ChainInspectorEVM.NativeTransferFunction,
        value: { value: 3n }
      })
      jest.restoreAllMocks()
      stubProvider(createMined({ to: null, data: "0x6080", contractAddress: Implementation }))
      expect((await inspector.transaction(Hash)).calls[0]).toMatchObject({
        kind: CallKind.create,
        to: { address: Implementation },
        function: ChainInspectorEVM.CreationFunction
      })
    })

    it("fails for a transaction the node does not have", async () => {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransaction").mockResolvedValue(null)
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransactionReceipt").mockResolvedValue(null)
      await expect(inspector.transaction(Hash)).rejects.toThrow(/no transaction/)
    })
  })

  describe("transactionCall", () => {
    it("decodes a transaction's call from its input alone, reading neither receipt, block nor trace", async () => {
      const send = stubProvider(createMined({ data: pool.encodeFunctionData("syndicate", [5n, Recipient]) })),
        receipt = jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransactionReceipt"),
        call = await inspector.transactionCall(Hash)
      expect(call).toMatchObject({
        function: "syndicate",
        selector: pool.getFunction("syndicate").selector,
        arguments: [
          { name: "amount", type: "uint256", value: 5n },
          { name: "recipient", type: "address", value: Recipient }
        ]
      })
      expect(receipt).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it("keeps an unknown selector's raw data", async () => {
      stubProvider(createMined({ data: "0xdeadbeef0000" }))
      expect(await inspector.transactionCall(Hash)).toMatchObject({ function: "0xdeadbeef", arguments: [{ name: "data" }] })
    })

    it("fails for a transaction the node does not have", async () => {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransaction").mockResolvedValue(null)
      await expect(inspector.transactionCall(Hash)).rejects.toThrow(`no transaction ${Hash}`)
    })
  })

  describe("sentCall", () => {
    it("gives the transaction's sender, checksummed, with its call, from its input alone", async () => {
      const send = stubProvider(createMined({ data: pool.encodeFunctionData("syndicate", [5n, Recipient]) })),
        receipt = jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransactionReceipt"),
        sent = await inspector.sentCall(Hash)
      expect(sent.sender).toBe(Sender)
      expect(sent.call).toMatchObject({ function: "syndicate", arguments: [{ name: "amount", value: 5n }, { name: "recipient", value: Recipient }] })
      expect(receipt).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it("fails for a transaction the node does not have", async () => {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getTransaction").mockResolvedValue(null)
      await expect(inspector.sentCall(Hash)).rejects.toThrow(`no transaction ${Hash}`)
    })
  })

  describe("state", () => {
    /** Stub `eth_call` to answer each function with `results` (or revert with `revert`). */
    function stubCalls(results: Record<string, unknown[]>, revert?: string) {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getBlockNumber").mockResolvedValue(40)
      return jest.spyOn(ethers.JsonRpcProvider.prototype, "call").mockImplementation(async request => {
        const fragment = pool.getFunction(String(request.data).slice(0, 10))
        if (fragment.name in results) return pool.encodeFunctionResult(fragment, results[fragment.name])
        return Promise.reject(Object.assign(new Error("execution reverted"), { data: revert }))
      })
    }

    it("reads every argument-less view function at one block", async () => {
      const call = stubCalls({ epoch: [9n], owner: [Sender] }),
        state = await inspector.state(Pool)
      expect(state).toEqual({
        chain: ChainKind.EVM,
        target: { address: Pool, label: "SyndicationPool" },
        block: 40,
        entries: [
          { kind: StateEntryKind.view, name: "epoch", value: 9n },
          { kind: StateEntryKind.view, name: "owner", value: Sender }
        ]
      })
      expect(call.mock.calls.every(([request]) => request.blockTag === 40)).toBe(true)
    })

    it.each([
      [undefined, 12],
      [1, 1],
      [3, 3]
    ])("reads the view functions, at most %s at once", async (concurrency, peak) => {
      const counter = new InFlightCounter(),
        names = range(10, 22).map(index => `getter${index}`),
        abi = names.map(name => `function ${name}() view returns (uint256)`),
        interfaces = new InterfaceResolver().add(ContractInterface.createEVM({ contractName: "Wide", abi }, "test", "Wide"), Implementation),
        wide = new ChainInspectorEVM({ endpoint, interfaces }),
        answer = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [7n])
      jest.spyOn(ethers.JsonRpcProvider.prototype, "call").mockImplementation(counter.count(() => answer))
      const { entries } = await wide.state(Implementation, { block: 40, concurrency })
      wide.close()
      expect(entries.map(({ name, value }) => [name, value])).toEqual(names.map(name => [name, 7n]))
      expect(counter.peak).toBe(peak)
    })

    it("labels a view's value when it is an address the book knows", async () => {
      stubCalls({ epoch: [9n], owner: [Pool] })
      expect((await inspector.state(Pool)).entries[1]).toEqual({
        kind: StateEntryKind.view,
        name: "owner",
        value: Pool,
        label: "SyndicationPool"
      })
    })

    it("reads one call with arguments, naming several outputs", async () => {
      stubCalls({ position: [3n, Recipient] })
      expect((await inspector.state(Pool, { call: "position(1)" })).entries).toEqual([
        { kind: StateEntryKind.view, name: "position", value: { amount: 3n, holder: Recipient } }
      ])
    })

    it("names the error a view reverts with", async () => {
      stubCalls({}, pool.encodeErrorResult("InsufficientBalance", [0n, 1n]))
      const [entry] = (await inspector.state(Pool, { call: `balanceOf(${Sender})` })).entries
      expect(entry.error).toMatchObject({ name: "InsufficientBalance" })
    })

    it("refuses an address without an ABI", async () => {
      await expect(inspector.state(Recipient)).rejects.toThrow(/no ABI for/)
    })

    it("fails when the node does not answer one of the reads", async () => {
      stubCalls({ epoch: [9n], owner: [Sender] }).mockRejectedValueOnce(gatewayTimeout())
      await expect(inspector.state(Pool)).rejects.toThrow("was not answered")
    })

    it("reads at the block it is given, without asking for the latest", async () => {
      const call = stubCalls({ epoch: [9n], owner: [Sender] }),
        state = await inspector.state(Pool, { block: 33 })
      expect(state.block).toBe(33)
      expect(ethers.JsonRpcProvider.prototype.getBlockNumber).not.toHaveBeenCalled()
      expect(call.mock.calls.every(([request]) => request.blockTag === 33)).toBe(true)
    })
  })

  describe("readFunction", () => {
    it("reads one function with typed arguments at a block, labelling an address value", async () => {
      const call = jest
        .spyOn(ethers.JsonRpcProvider.prototype, "call")
        .mockResolvedValue(pool.encodeFunctionResult("position", [3n, Pool]))
      await expect(inspector.readFunction(Pool, "position", [1n], 21)).resolves.toEqual({
        kind: StateEntryKind.view,
        name: "position",
        value: { amount: 3n, holder: Pool }
      })
      expect(call).toHaveBeenCalledWith({ to: Pool, data: pool.encodeFunctionData("position", [1n]), blockTag: 21 })
      call.mockResolvedValue(pool.encodeFunctionResult("owner", [Pool]))
      await expect(inspector.readFunction(Pool, "owner", [], 21)).resolves.toMatchObject({ value: Pool, label: "SyndicationPool" })
    })

    it("returns a revert as the entry's error", async () => {
      jest
        .spyOn(ethers.JsonRpcProvider.prototype, "call")
        .mockRejectedValue(Object.assign(new Error("execution reverted"), { data: pool.encodeErrorResult("InsufficientBalance", [0n, 1n]) }))
      expect((await inspector.readFunction(Pool, "balanceOf", [Sender], 21)).error).toMatchObject({ name: "InsufficientBalance" })
    })

    it("fails on a read the node did not answer, never taking it for a revert", async () => {
      jest.spyOn(ethers.JsonRpcProvider.prototype, "call").mockRejectedValue(gatewayTimeout())
      await expect(inspector.readFunction(Pool, "owner", [], 21)).rejects.toMatchObject({
        message: expect.stringContaining(`owner() on ${Pool} was not answered`),
        cause: expect.objectContaining({ code: "SERVER_ERROR" })
      })
    })

    it("refuses a function the interface lacks, and an address without an ABI", async () => {
      await expect(inspector.readFunction(Pool, "position", [], 21)).rejects.toThrow(
        "ChainInspectorEVM: SyndicationPool has 0 functions position taking 0 argument(s)"
      )
      await expect(inspector.readFunction(Recipient, "owner", [], 21)).rejects.toThrow(/no ABI for/)
    })
  })

  describe("decodeLog", () => {
    it("decodes a log with the emitter's interface", () => {
      const { data, topics } = pool.encodeEventLog("Syndicated", [Sender, 5n])
      expect(inspector.decodeLog({ address: Pool, topics, data })).toEqual({
        emitter: { address: Pool, label: "SyndicationPool" },
        name: "Syndicated",
        arguments: [
          { name: "from", type: "address", value: Sender },
          { name: "amount", type: "uint256", value: 5n }
        ],
        signature: topics[0]
      })
    })

    it("keeps an unknown log's raw topics and data", () => {
      const topic = `0x${"22".repeat(32)}`
      expect(inspector.decodeLog({ address: Recipient, topics: [topic, `0x${"33".repeat(32)}`], data: "0x01" })).toMatchObject({
        name: DecodedEvent.UnknownName,
        signature: topic,
        raw: "0x01"
      })
    })
  })

  describe("activity", () => {
    /** The receipt JSON of a mined transaction, as `eth_getBlockReceipts` answers it. */
    function blockReceiptOf(mined: ReturnType<typeof createMined>, block: number): Record<string, unknown> {
      const { transaction, receipt } = mined
      return receiptJson({ ...receipt, hash: transaction.hash, block, from: transaction.from, to: transaction.to })
    }

    /**
     * Blocks 0…5, one second apart from BlockTime, block 3 carrying a call to
     * `to` (or what `fields` make of it); `eth_getBlockReceipts` answers each
     * block's receipts, and every other request is a trace of that call.
     */
    function stubChain(to: string, fields: MinedFields = {}, traced?: ChainInspectorEVM.CallFrame) {
      const prototype = ethers.JsonRpcProvider.prototype,
        mined = createMined({ to, data: pool.encodeFunctionData("epoch"), ...fields }),
        blocks = [0, 1, 2, 3, 4, 5].map(number => ({
          number,
          hash: FixtureBlockHash,
          timestamp: BlockTime + number,
          prefetchedTransactions: number === 3 ? [mined.transaction] : []
        })),
        frame = traced ?? { type: "CALL", from: Sender, to, input: mined.transaction.data }
      jest.spyOn(prototype, "getNetwork").mockResolvedValue(ethers.Network.from(ChainId))
      jest.spyOn(prototype, "getBlockNumber").mockResolvedValue(5)
      jest.spyOn(prototype, "getBlock").mockImplementation(async number => blocks[Number(number)] as unknown as ethers.Block)
      jest.spyOn(prototype, "getTransaction").mockResolvedValue(mined.transaction as unknown as ethers.TransactionResponse)
      jest
        .spyOn(prototype, "getTransactionReceipt")
        .mockResolvedValue({ ...mined.receipt, blockNumber: 3, blockHash: FixtureBlockHash } as unknown as ethers.TransactionReceipt)
      return jest
        .spyOn(EthereumProvider.prototype, "send")
        .mockImplementation(async (method: string, params: unknown[]) =>
          method === EthereumProvider.BlockReceiptsMethod
            ? (blocks[Number(params[0])].prefetchedTransactions.length > 0 ? [blockReceiptOf(mined, Number(params[0]))] : [])
            : frame
        )
    }

    /** The requests `send` made for `method`. */
    function requestsOf(send: jest.SpiedFunction<ethers.JsonRpcProvider["send"]>, method: string): unknown[][] {
      return send.mock.calls.filter(([sent]) => sent === method)
    }

    /** The window [BlockTime + from, BlockTime + to] seconds. */
    function window(from: number, to: number): TimeWindow {
      return { from: new Date((BlockTime + from) * 1_000), to: new Date((BlockTime + to) * 1_000), follow: false }
    }

    /** Every transaction an activity scan yields, pushed onto `found` as it comes, so what came before a failure can be read. */
    async function collectInto(found: DecodedTransaction[], scan: AsyncIterable<DecodedTransaction>): Promise<void> {
      for await (const transaction of scan) found.push(transaction)
    }

    /** Every transaction an activity scan yields. */
    async function collect(scan: AsyncIterable<DecodedTransaction>): Promise<DecodedTransaction[]> {
      const found: DecodedTransaction[] = []
      await collectInto(found, scan)
      return found
    }

    it("yields the transactions of the blocks inside the window", async () => {
      stubChain(Pool)
      expect((await collect(inspector.activity(window(2, 4)))).map(found => found.calls[0].function)).toEqual([
        "epoch"
      ])
      expect(await collect(inspector.activity(window(4, 5)))).toEqual([])
    })

    it("leaves out a block mined earlier in the second the window starts in", async () => {
      stubChain(Pool)
      expect(await collect(inspector.activity(window(3, 5)))).toHaveLength(1)
      expect(await collect(inspector.activity(window(3.5, 5)))).toEqual([])
    })

    it("leaves out what is mined before a window that starts in the future", async () => {
      stubChain(Pool)
      const heads = jest.mocked(ethers.JsonRpcProvider.prototype.getBlockNumber).mockResolvedValue(2),
        later: TimeWindow = { from: window(4, 5).from, to: new Date(Date.now() + 200), follow: true }
      setTimeout(() => heads.mockResolvedValue(5), 50)
      expect(await collect(inspector.activity(later, { pollIntervalMs: 10, arrivalGraceMs: 0 }))).toEqual([])
    })

    it.each<ActivityOptions>([{ directOnly: true }, { skipTracing: true }])("keeps only transactions touching a target, tracing the others unless %j", async options => {
      const send = stubChain(Recipient)
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool], ...options }))).toEqual([])
      expect(requestsOf(send, ChainInspectorEVM.TraceMethod)).toEqual([])
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool] }))).toEqual([])
      expect(await collect(inspector.activity(window(0, 5), { targets: [Recipient.toLowerCase()] }))).toHaveLength(1)
    })

    it("matches a transaction sent elsewhere by the events of a target, unless direct-only", async () => {
      stubChain(Recipient, { logs: [syndicatedLog()] })
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool], directOnly: true }))).toEqual([])
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool], skipTracing: true }))).toHaveLength(1)
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool] }))).toHaveLength(1)
    })

    it.each([
      ["sent to a target", { to: Pool, logs: [syndicatedLog(Recipient)] }],
      ["that deployed it", { to: null, contractAddress: Pool }]
    ])("matches the transaction %s with direct-only", async (_what, fields: MinedFields) => {
      stubChain(fields.to, fields)
      expect(await collect(inspector.activity(window(0, 5), { targets: [Pool], directOnly: true }))).toHaveLength(1)
    })

    it("traces a transaction once when only its trace tells that it touches a target", async () => {
      const send = stubChain(Recipient, {}, {
        type: "CALL",
        from: Sender,
        to: Recipient,
        input: "0x",
        calls: [{ type: "CALL", from: Recipient, to: Pool, input: pool.encodeFunctionData("epoch") }]
      })
      const [found] = await collect(inspector.activity(window(0, 5), { targets: [Pool] }))
      expect(found.calls[0].calls[0].function).toBe("epoch")
      expect(requestsOf(send, ChainInspectorEVM.TraceMethod)).toHaveLength(1)
    })

    it("reads a block and its receipts again when the node answering does not have them yet", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation(),
        block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
        read = block.getMockImplementation(),
        missing = new Set([3]),
        unanswered = new Set([EthereumProvider.BlockReceiptsMethod])
      block.mockImplementation(async (number, prefetch) => (prefetch && missing.delete(Number(number)) ? null : read.call(inspector.provider, number, prefetch)))
      send.mockImplementation(async (method, params) => (unanswered.delete(method) ? null : answer.call(inspector.provider, method, params)))
      jest.useFakeTimers({ doNotFake: ["nextTick"] })
      const found = collect(inspector.activity(window(0, 5)))
      await jest.advanceTimersByTimeAsync(2 * EthereumProvider.DefaultTransientDelayMs)
      expect(await found).toHaveLength(1)
    })

    it("reads what was mined up to a followed window's end while its last pass ran", async () => {
      stubChain(Pool)
      const heads = [2, 5]
      jest.mocked(ethers.JsonRpcProvider.prototype.getBlockNumber).mockImplementation(async () => heads.at(0))
      const block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
        read = block.getMockImplementation(),
        to = new Date(Date.now() + 100)
      block.mockImplementation(async (number, prefetch) => {
        if (prefetch && Number(number) === 2) {
          await delay(150)
          heads.shift()
        }
        return read.call(inspector.provider, number, prefetch)
      })
      const scan = inspector.activity({ from: window(2, 5).from, to, follow: true }, { pollIntervalMs: 10, arrivalGraceMs: 0 })
      expect((await collect(scan)).map(found => found.id)).toEqual([Hash])
    })

    it("waits after a followed window's end for the last block to arrive", async () => {
      stubChain(Pool)
      const heads = jest.mocked(ethers.JsonRpcProvider.prototype.getBlockNumber).mockResolvedValue(2),
        to = new Date(Date.now() + 50)
      setTimeout(() => heads.mockResolvedValue(5), 150)
      const scan = inspector.activity({ from: window(2, 5).from, to, follow: true }, { pollIntervalMs: 10, arrivalGraceMs: 400 })
      expect((await collect(scan)).map(found => found.id)).toEqual([Hash])
    })

    it("reads the receipts of each block carrying transactions in one request", async () => {
      const send = stubChain(Pool, { logs: [syndicatedLog()] }),
        [found] = await collect(inspector.activity(window(0, 5)))
      expect(requestsOf(send, EthereumProvider.BlockReceiptsMethod)).toEqual([[EthereumProvider.BlockReceiptsMethod, ["0x3"]]])
      expect(ethers.JsonRpcProvider.prototype.getTransactionReceipt).not.toHaveBeenCalled()
      expect(found).toMatchObject({ id: Hash, block: 3, status: TransactionStatus.success })
      expect(found.fee.value).toBe(GasUsed * GasPrice)
      expect(found.calls[0].events.map(event => event.name)).toEqual(["Syndicated"])
    })

    it("reads alone a receipt the node answers from another block of that number", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation()
      send.mockImplementation(async (method, params) =>
        method === EthereumProvider.BlockReceiptsMethod
          ? ((await answer.call(inspector.provider, method, params)) as Record<string, unknown>[]).map(receipt => ({
              ...receipt,
              blockHash: ethers.toBeHex(1n, 32)
            }))
          : answer.call(inspector.provider, method, params)
      )
      expect((await collect(inspector.activity(window(0, 5)))).map(found => found.id)).toEqual([Hash])
      expect(ethers.JsonRpcProvider.prototype.getTransactionReceipt).toHaveBeenCalledTimes(1)
    })

    it("reads alone a receipt again until the node places it in the block that lists it", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation(),
        receipt = jest.mocked(ethers.JsonRpcProvider.prototype.getTransactionReceipt)
      send.mockImplementation(async (method, params) => (method === EthereumProvider.BlockReceiptsMethod ? [] : answer.call(inspector.provider, method, params)))
      receipt.mockResolvedValueOnce({ hash: Hash, blockNumber: 4, blockHash: OtherBlockHash } as unknown as ethers.TransactionReceipt)
      jest.useFakeTimers({ doNotFake: ["nextTick"] })
      const found = collect(inspector.activity(window(0, 5)))
      await jest.advanceTimersByTimeAsync(EthereumProvider.DefaultTransientDelayMs)
      expect((await found).map(({ id, block }) => ({ id, block }))).toEqual([{ id: Hash, block: 3 }])
      expect(receipt).toHaveBeenCalledTimes(2)
    })

    it("fails when the node keeps placing a receipt read alone in another block than the one listing it", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation()
      send.mockImplementation(async (method, params) => (method === EthereumProvider.BlockReceiptsMethod ? [] : answer.call(inspector.provider, method, params)))
      jest
        .mocked(ethers.JsonRpcProvider.prototype.getTransactionReceipt)
        .mockResolvedValue({ hash: Hash, blockNumber: 4, blockHash: OtherBlockHash } as unknown as ethers.TransactionReceipt)
      jest.useFakeTimers({ doNotFake: ["nextTick"] })
      const failing = expect(collect(inspector.activity(window(0, 5)))).rejects.toThrow(
        `the node has no receipt of transaction ${Hash} in block 3 (${FixtureBlockHash})`
      )
      await jest.advanceTimersByTimeAsync(EthereumProvider.DefaultTransientAttempts * EthereumProvider.DefaultTransientDelayMs)
      await failing
    })

    it("gives a transaction two answers place in two blocks read in one round each block's own receipt and time, never another's", async () => {
      const prototype = ethers.JsonRpcProvider.prototype,
        mined = createMined({ data: pool.encodeFunctionData("epoch") }),
        hashOf = (number: number): string => ethers.toBeHex(number + 1, 32),
        blocks = range(6).map(number => ({
          number,
          hash: hashOf(number),
          timestamp: BlockTime + number,
          prefetchedTransactions: [3, 4].includes(number) ? [mined.transaction] : []
        }))
      jest.spyOn(prototype, "getNetwork").mockResolvedValue(ethers.Network.from(ChainId))
      jest.spyOn(prototype, "getBlockNumber").mockResolvedValue(5)
      jest.spyOn(prototype, "getBlock").mockImplementation(async number => blocks[Number(number)] as unknown as ethers.Block)
      const alone = jest.spyOn(prototype, "getTransactionReceipt").mockRejectedValue(new Error("no receipt is read alone"))
      jest.spyOn(EthereumProvider.prototype, "send").mockImplementation(async (method: string, params: unknown[]) => {
        if (method !== EthereumProvider.BlockReceiptsMethod) return { type: "CALL", from: Sender, to: Pool, input: mined.transaction.data }
        const number = Number(params[0])
        return blocks[number].prefetchedTransactions.length === 0
          ? []
          : [receiptJson({ ...mined.receipt, hash: Hash, block: number, blockHash: hashOf(number), status: number === 3 ? 1 : 0, from: Sender, to: Pool })]
      })
      // The window starts at block 3, so the first round of 4 reads blocks 3, 4 and 5 together.
      const found = await collect(inspector.activity(window(3, 5)))
      expect(found.map(({ block, time, status }) => ({ block, time, status }))).toEqual([
        { block: 3, time: ChainInspectorEVM.blockTime(BlockTime + 3), status: TransactionStatus.success },
        { block: 4, time: ChainInspectorEVM.blockTime(BlockTime + 4), status: TransactionStatus.failed }
      ])
      expect(alone).not.toHaveBeenCalled()
    })

    it.each([1, 4])("yields the window's transactions when a block read ahead past its end fails, at concurrency %i", async concurrency => {
      stubChain(Pool)
      const block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
        read = block.getMockImplementation()
      block.mockImplementation(async (number, prefetch) =>
        prefetch && Number(number) === 5 ? Promise.reject(new Error("node gone")) : read.call(inspector.provider, number, prefetch)
      )
      expect((await collect(inspector.activity(window(3, 3), { concurrency }))).map(({ id }) => id)).toEqual([Hash])
    })

    it.each([1, 4])("fails when a block inside the window cannot be read, at concurrency %i", async concurrency => {
      stubChain(Pool)
      const block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
        read = block.getMockImplementation()
      block.mockImplementation(async (number, prefetch) =>
        prefetch && Number(number) === 3 ? Promise.reject(new Error("node gone")) : read.call(inspector.provider, number, prefetch)
      )
      await expect(collect(inspector.activity(window(3, 3), { concurrency }))).rejects.toThrow("node gone")
    })

    it.each([1, 4])(
      "yields the transactions of the blocks before one inside the window that cannot be read, then fails, at concurrency %i",
      async concurrency => {
        stubChain(Pool)
        const block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
          read = block.getMockImplementation(),
          found: DecodedTransaction[] = []
        block.mockImplementation(async (number, prefetch) =>
          prefetch && Number(number) === 4 ? Promise.reject(new Error("node gone")) : read.call(inspector.provider, number, prefetch)
        )
        await expect(collectInto(found, inspector.activity(window(3, 4), { concurrency }))).rejects.toThrow("node gone")
        expect(found.map(({ id }) => id)).toEqual([Hash])
      }
    )

    it.each([1, 4])(
      "yields the transactions of the blocks before one inside the window whose receipts cannot be read, then fails, at concurrency %i",
      async concurrency => {
        const send = stubChain(Pool),
          answer = send.getMockImplementation(),
          block = jest.mocked(ethers.JsonRpcProvider.prototype.getBlock),
          read = block.getMockImplementation(),
          other = { ...createMined({ to: Recipient }).transaction, hash: ethers.toBeHex(9, 32) },
          found: DecodedTransaction[] = []
        block.mockImplementation(async (number, prefetch) =>
          Number(number) === 4
            ? ({ ...(await read.call(inspector.provider, number, prefetch)), prefetchedTransactions: [other] } as unknown as ethers.Block)
            : read.call(inspector.provider, number, prefetch)
        )
        send.mockImplementation(async (method, params) =>
          method === EthereumProvider.BlockReceiptsMethod && Number(params[0]) === 4
            ? Promise.reject(new Error("node gone"))
            : answer.call(inspector.provider, method, params)
        )
        await expect(collectInto(found, inspector.activity(window(3, 4), { concurrency }))).rejects.toThrow("node gone")
        expect(found.map(({ id }) => id)).toEqual([Hash])
      }
    )

    it("reads alone a receipt the block's answer leaves out", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation()
      send.mockImplementation(async (method, params) => (method === EthereumProvider.BlockReceiptsMethod ? [] : answer.call(inspector.provider, method, params)))
      expect((await collect(inspector.activity(window(0, 5)))).map(found => found.id)).toEqual([Hash])
      expect(ethers.JsonRpcProvider.prototype.getTransactionReceipt).toHaveBeenCalledTimes(1)
    })

    it("reads each receipt alone from a node without eth_getBlockReceipts, warning once and not asking again", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        send = stubChain(Pool),
        answer = send.getMockImplementation()
      send.mockImplementation(async (method, params) =>
        method === EthereumProvider.BlockReceiptsMethod
          ? Promise.reject(new Error("the method eth_getBlockReceipts does not exist/is not available"))
          : answer.call(inspector.provider, method, params)
      )
      expect(await collect(inspector.activity(window(0, 5)))).toHaveLength(1)
      expect(await collect(inspector.activity(window(0, 5)))).toHaveLength(1)
      expect(requestsOf(send, EthereumProvider.BlockReceiptsMethod)).toHaveLength(1)
      expect(ethers.JsonRpcProvider.prototype.getTransactionReceipt).toHaveBeenCalledTimes(2)
      expect(
        record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes("eth_getBlockReceipts unavailable"))
      ).toHaveLength(1)
    })

    it("fails when the node fails to answer for a block's receipts for another reason", async () => {
      const send = stubChain(Pool),
        answer = send.getMockImplementation()
      send.mockImplementation(async (method, params) =>
        method === EthereumProvider.BlockReceiptsMethod ? Promise.reject(new Error("node gone")) : answer.call(inspector.provider, method, params)
      )
      await expect(collect(inspector.activity(window(0, 5)))).rejects.toThrow("node gone")
    })

    it.each([
      [undefined, 4],
      [1, 1],
      [3, 3]
    ])("has at most %s requests in flight, yielding in the chain's order", async (concurrency, peak) => {
      const counter = new InFlightCounter(),
        prototype = ethers.JsonRpcProvider.prototype,
        heights = range(12),
        mined = heights.map(height => {
          const created = createMined({ data: pool.encodeFunctionData("epoch") })
          return { ...created, transaction: { ...created.transaction, hash: ethers.toBeHex(height + 1, 32) } }
        }),
        blocks = heights.map(height => ({
          number: height,
          hash: FixtureBlockHash,
          timestamp: BlockTime + height,
          prefetchedTransactions: [mined[height].transaction]
        }))
      jest.spyOn(prototype, "getNetwork").mockResolvedValue(ethers.Network.from(ChainId))
      jest.spyOn(prototype, "getBlockNumber").mockResolvedValue(11)
      jest.spyOn(prototype, "getBlock").mockImplementation(counter.count(async number => blocks[Number(number)] as unknown as ethers.Block))
      jest.spyOn(EthereumProvider.prototype, "send").mockImplementation(
        counter.count(async (method: string, params: unknown[]) =>
          method === EthereumProvider.BlockReceiptsMethod
            ? [
                receiptJson({
                  ...mined[Number(params[0])].receipt,
                  hash: mined[Number(params[0])].transaction.hash,
                  block: Number(params[0]),
                  from: Sender,
                  to: Pool
                })
              ]
            : { type: "CALL", from: Sender, to: Pool, input: pool.encodeFunctionData("epoch") }
        )
      )
      const found = await collect(inspector.activity(window(0, 11), { concurrency }))
      expect(found.map(transaction => transaction.id)).toEqual(heights.map(height => ethers.toBeHex(height + 1, 32)))
      expect(counter.peak).toBe(peak)
    })

    /** `count` transactions calling `to`, hashed 1…count, and blocks 0…5 with block 3 carrying them all, on chain `ChainId`. */
    function minedInBlock3(count: number, to: string, data = "0x") {
      const mined = range(count).map(position => {
          const created = createMined({ to, data })
          return { ...created, transaction: { ...created.transaction, hash: ethers.toBeHex(position + 1, 32) } }
        }),
        blocks = range(6).map(number => ({
          number,
          hash: FixtureBlockHash,
          timestamp: BlockTime + number,
          prefetchedTransactions: number === 3 ? mined.map(({ transaction }) => transaction) : []
        })),
        receipts = mined.map(({ transaction, receipt }, index) =>
          receiptJson({ ...receipt, hash: transaction.hash, block: 3, index, from: Sender, to })
        )
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getNetwork").mockResolvedValue(ethers.Network.from(ChainId))
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getBlockNumber").mockResolvedValue(5)
      jest.spyOn(ethers.JsonRpcProvider.prototype, "getBlock").mockImplementation(async number => blocks[Number(number)] as unknown as ethers.Block)
      return { mined, receipts }
    }

    it("traces each transaction in a request of its own, so a node refusing debug methods in a batch still shows inner calls", async () => {
      const { mined, receipts } = minedInBlock3(2, Recipient),
        frame: ChainInspectorEVM.CallFrame = {
          type: "CALL",
          from: Sender,
          to: Recipient,
          input: "0x",
          calls: [{ type: "CALL", from: Recipient, to: Pool, input: pool.encodeFunctionData("epoch") }]
        },
        answers: Record<string, unknown> = {
          eth_chainId: ethers.toQuantity(ChainId),
          [EthereumProvider.BlockReceiptsMethod]: receipts,
          [ChainInspectorEVM.TraceMethod]: frame
        },
        sent: string[][] = []
      jest.spyOn(EthereumProvider.prototype, "_send").mockImplementation(async payload => {
        const requests = castArray(payload)
        sent.push(requests.map(({ method }) => method))
        if (Array.isArray(payload) && requests.some(({ method }) => method === ChainInspectorEVM.TraceMethod)) {
          throw ethers.makeError("server response 400 Bad Request", "SERVER_ERROR", {
            request: "rpc.example",
            info: { responseStatus: "400 Bad Request" }
          })
        }
        return requests.map(({ id, method }) => ({ id, result: answers[method] }))
      })
      const found = await collect(inspector.activity(window(0, 5), { targets: [Pool] }))
      expect(found.map(({ id }) => id)).toEqual(mined.map(({ transaction }) => transaction.hash))
      expect(found.map(({ calls }) => calls[0].calls[0].function)).toEqual(["epoch", "epoch"])
      expect(sent.filter(methods => methods.includes(ChainInspectorEVM.TraceMethod))).toEqual([
        [ChainInspectorEVM.TraceMethod],
        [ChainInspectorEVM.TraceMethod]
      ])
    })

    it.each([1, 4])("yields a transaction while a later one's trace is still running, at concurrency %i", async concurrency => {
      const { mined, receipts } = minedInBlock3(12, Pool, pool.encodeFunctionData("epoch")),
        held = new Deferred<void>(),
        lastHash = last(mined).transaction.hash
      jest.spyOn(EthereumProvider.prototype, "send").mockImplementation(async (method: string, params: unknown[]) => {
        if (method === EthereumProvider.BlockReceiptsMethod) return receipts
        if (params[0] === lastHash) await held.promise
        return { type: "CALL", from: Sender, to: Pool, input: pool.encodeFunctionData("epoch") }
      })
      const scan = inspector.activity(window(0, 5), { concurrency })[Symbol.asyncIterator]()
      expect((await scan.next()).value.id).toBe(mined[0].transaction.hash)
      held.resolve()
      expect((await collect({ [Symbol.asyncIterator]: () => scan })).map(({ id }) => id)).toEqual(
        mined.slice(1).map(({ transaction }) => transaction.hash)
      )
    })
  })

  describe("namespace", () => {
    it("reads a block's timestamp as a time", () => {
      expect(ChainInspectorEVM.blockTime(BlockTime)).toEqual(new Date(BlockTime * 1_000))
    })

    it("keeps the reads of a round through the first block after a window or the first failure, logging the failures after them", () => {
      const manager = getLoggingManager(),
        rootLevel = manager.rootLevel,
        record = jest.spyOn(Logger.prototype, "log"),
        window = { from: new Date((BlockTime + 1) * 1_000), to: new Date((BlockTime + 2) * 1_000), follow: false },
        blockAt = (number: number) =>
          Either.right<unknown, ChainInspectorEVM.ScannedBlock>({
            block: { number, timestamp: BlockTime + number } as unknown as ethers.Block,
            transactions: []
          }),
        failed = Either.left<unknown, ChainInspectorEVM.ScannedBlock>(new Error("node gone")),
        /** Each read's block number, or the message of its failure. */
        describeAll = (outcomes: Either<unknown, ChainInspectorEVM.ScannedBlock>[]) =>
          outcomes.map(outcome => outcome.match<number | string>({ Left: error => ChainInspectorEVM.failureMessage(error), Right: ({ block }) => block.number })),
        debugLines = () => record.mock.calls.filter(([level]) => level === "debug").map(([, message]) => String(message))
      manager.setRootLevel(Level.debug)
      try {
        expect(describeAll(ChainInspectorEVM.blocksThroughWindow([1, 2, 3, 4, 5], [blockAt(1), blockAt(2), blockAt(3), failed, blockAt(5)], window))).toEqual([
          1, 2, 3
        ])
        expect(describeAll(ChainInspectorEVM.blocksThroughWindow([1, 2, 3, 4], [blockAt(1), failed, failed, blockAt(4)], window))).toEqual([1, "node gone"])
      } finally {
        manager.setRootLevel(rootLevel)
      }
      expect(debugLines().filter(line => line.includes("[explorer] block"))).toEqual([
        "[explorer] block 4 was not read and is not needed (the round ends at block 3): node gone",
        "[explorer] block 3 was not read and is not needed (the round ends at block 2): node gone"
      ])
      expect(describeAll(ChainInspectorEVM.blocksThroughWindow([1, 2], [blockAt(1), blockAt(2)], window))).toEqual([1, 2])
      expect(describeAll(ChainInspectorEVM.blocksThroughWindow([1, 2], [blockAt(1), failed], window))).toEqual([1, "node gone"])
      expect(describeAll(ChainInspectorEVM.blocksThroughWindow([1], [failed], window))).toEqual(["node gone"])
      expect(ChainInspectorEVM.blocksThroughWindow([], [], window)).toEqual([])
    })

    it("says what a failure says, whether or not it is an Error", () => {
      expect(ChainInspectorEVM.failureMessage(new Error("node gone"))).toBe("node gone")
      expect(ChainInspectorEVM.failureMessage("refused")).toBe("refused")
      expect(ChainInspectorEVM.failureMessage(undefined)).toBe("undefined")
    })

    it("finds a function by name and argument count", () => {
      const contractInterface = createResolver().forAddress(ChainKind.EVM, Pool)
      expect(ChainInspectorEVM.assertFunctionArity(contractInterface, "balanceOf", 1).name).toBe("balanceOf")
      expect(ChainInspectorEVM.hasFunction(contractInterface, "balanceOf", 1)).toBe(true)
      expect(ChainInspectorEVM.hasFunction(contractInterface, "balanceOf", 2)).toBe(false)
      expect(ChainInspectorEVM.hasFunction(contractInterface, "Syndicated", 2)).toBe(false)
      expect(() => ChainInspectorEVM.assertFunctionArity(contractInterface, "absent", 0)).toThrow(
        "ChainInspectorEVM: SyndicationPool has 0 functions absent taking 0 argument(s)"
      )
    })

    it("labels the precompiles in the address book unless it already names them", () => {
      const resolver = createResolver()
      resolver.addressBook.set(ChainKind.EVM, "0x0000000000000000000000000000000000000001", "mine")
      const labelled = new ChainInspectorEVM({ endpoint, interfaces: resolver })
      try {
        expect(resolver.addressBook.label(ChainKind.EVM, "0x0000000000000000000000000000000000000001")).toBe("mine")
        expect(resolver.addressBook.label(ChainKind.EVM, "0x0000000000000000000000000000000000000100")).toBe(
          "precompile:p256Verify"
        )
      } finally {
        labelled.close()
      }
    })

    it("knows each precompile by its 20-byte address, in any case", () => {
      expect(Object.keys(ChainInspectorEVM.Precompiles)).toHaveLength(
        Object.keys(ChainInspectorEVM.PrecompileNames).length
      )
      expect(ChainInspectorEVM.Precompiles["0x0000000000000000000000000000000000000011"]).toBe("bls12MapFp2ToG2")
      expect(ChainInspectorEVM.precompileName("0x000000000000000000000000000000000000000A")).toBe("pointEvaluation")
      expect(ChainInspectorEVM.precompileName(Pool)).toBeUndefined()
      expect(ChainInspectorEVM.precompileName(undefined)).toBeUndefined()
      expect(ChainInspectorEVM.precompileLabel("sha256")).toBe("precompile:sha256")
    })

    it("decodes a precompile's input as one bytes argument without a selector", () => {
      expect(ChainInspectorEVM.precompileInput("identity", "0xab")).toEqual({
        call: { function: "identity", arguments: [{ name: "input", type: "bytes", value: "0xab" }], accounts: [] }
      })
      expect(ChainInspectorEVM.precompileInput("identity", undefined).call.arguments[0].value).toBe("0x")
    })

    it("maps geth call-frame kinds", () => {
      expect(ChainInspectorEVM.callKind("DELEGATECALL")).toBe(CallKind.delegatecall)
      expect(ChainInspectorEVM.callKind("create2")).toBe(CallKind.create2)
      expect(ChainInspectorEVM.callKind("UNKNOWN")).toBe(CallKind.call)
    })

    it("expresses wei as ether", () => {
      expect(ChainInspectorEVM.ether(5n)).toEqual({ value: 5n, symbol: "ETH", decimals: 18 })
      expect(ChainInspectorEVM.creation().call.function).toBe("<create>")
    })

    it("decodes tuples by member name, unnamed tuples and arrays as lists", () => {
      const coder = new ethers.Interface([
          "function f((uint256 amount, address holder) named, (uint8, bool) bare, uint16[] list)"
        ]),
        fragment = coder.getFunction("f"),
        values = coder.decodeFunctionData(
          fragment,
          coder.encodeFunctionData(fragment, [[1n, Sender], [2, true], [3, 4]])
        )
      expect(ChainInspectorEVM.decodeParams(fragment.inputs, values)).toEqual([
        { name: "named", type: "(uint256,address)", value: { amount: 1n, holder: Sender } },
        { name: "bare", type: "(uint8,bool)", value: [2n, true] },
        { name: "list", type: "uint16[]", value: [3n, 4n] }
      ])
    })

    it("collects every address a call tree touches, lower-cased", () => {
      const frame: ChainInspectorEVM.CallFrame = {
        type: "CALL",
        from: Sender,
        to: Pool,
        input: "0x",
        calls: [{ type: "CALL", from: Pool, to: Implementation, input: "0x", logs: [syndicatedLog(Recipient)] }]
      }
      expect(ChainInspectorEVM.frameAddresses(frame)).toEqual([
        Pool.toLowerCase(),
        Implementation.toLowerCase(),
        Recipient.toLowerCase()
      ])
      expect(ChainInspectorEVM.frameAddresses(undefined)).toEqual([])
      expect(ChainInspectorEVM.hasFrameLogs(frame)).toBe(true)
      expect(ChainInspectorEVM.hasFrameLogs({ ...frame, calls: [] })).toBe(false)
    })

    it("lists the argument-less view functions", () => {
      expect(ChainInspectorEVM.viewFunctions(createResolver().forAddress(ChainKind.EVM, Pool)).map(f => f.name)).toEqual([
        "epoch",
        "owner"
      ])
    })

    it("finds the one function a call names, by name and arity", () => {
      const contract = createResolver().forAddress(ChainKind.EVM, Pool)
      expect(ChainInspectorEVM.assertFunction(contract, "balanceOf(0x1)").name).toBe("balanceOf")
      expect(() => ChainInspectorEVM.assertFunction(contract, "balanceOf()")).toThrow(
        /has 0 functions balanceOf taking 0 argument/
      )
    })

    it("parses a call spelling", () => {
      expect(ChainInspectorEVM.parseCall("epoch")).toEqual({ name: "epoch", arguments: [] })
      expect(ChainInspectorEVM.parseCall(' f(1, "a,b", [2,3], {"x":[4,5]}) ')).toEqual({
        name: "f",
        arguments: ["1", '"a,b"', "[2,3]", '{"x":[4,5]}']
      })
      expect(() => ChainInspectorEVM.parseCall("1f(")).toThrow(/is not a call/)
      expect(ChainInspectorEVM.splitArguments("  ")).toEqual([])
    })

    it("converts spelled arguments to the function's types", () => {
      const coder = new ethers.Interface(["function g((uint256,bool) pair, bool flag, string label, uint256 amount)"]),
        fragment = coder.getFunction("g")
      expect(ChainInspectorEVM.parseCallArguments(fragment, ["[1,true]", "true", '"hi"', "7"])).toEqual([
        [1, true],
        true,
        "hi",
        "7"
      ])
      expect(() => ChainInspectorEVM.parseCallArguments(fragment, ["[1,", "false", "x", "1"])).toThrow(NestedError)
    })

    it("throws for an event, a custom error or a built-in error whose data is not what it declares", () => {
      const contractInterface = ContractInterface.createEVM({ contractName: "Notes", abi: NotesAbi }, "test", "Notes"),
        text = ethers.AbiCoder.defaultAbiCoder().encode(["bytes"], ["0xff"])
      expect(() => ChainInspectorEVM.parseEvent(contractInterface, { address: Pool, topics: [notes.getEvent("Noted").topicHash], data: text })).toThrow()
      expect(() => ChainInspectorEVM.customError(contractInterface, notes.getError("Refused").selector + text.slice(2), "reverted")).toThrow()
      expect(() => ChainInspectorEVM.errorString(text)).toThrow()
      expect(() => ChainInspectorEVM.panic("0x", "reverted")).toThrow()
    })

    it("finds no event or custom error an interface does not declare", () => {
      const contractInterface = ContractInterface.createEVM({ contractName: "Notes", abi: NotesAbi }, "test", "Notes")
      expect(ChainInspectorEVM.parseEvent(contractInterface, syndicatedLog())).toBeNull()
      expect(ChainInspectorEVM.customError(contractInterface, pool.encodeErrorResult("InsufficientBalance", [1n, 5n]), "reverted")).toBeNull()
    })

    it("finds the revert data an RPC error carries", () => {
      expect(ChainInspectorEVM.revertData({ data: "0x12" })).toBe("0x12")
      expect(ChainInspectorEVM.revertData({ info: { error: { data: "0x34" } } })).toBe("0x34")
      expect(ChainInspectorEVM.revertData(new Error("x"))).toBeUndefined()
    })

    it("explains every Solidity panic code it lists", () => {
      expect(ChainInspectorEVM.PanicReasons[0x12]).toBe("division or modulo by zero")
      expect(Object.keys(ChainInspectorEVM.PanicReasons)).toHaveLength(10)
    })
  })
})
