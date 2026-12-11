import { setTimeout as delay } from "node:timers/promises"

import { BN, BorshCoder, LangErrorCode, utils, type Idl } from "@coral-xyz/anchor"
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  type ConfirmedSignatureInfo,
  type ParsedTransactionWithMeta
} from "@solana/web3.js"
import { BindConfigProvider, toURL } from "@wireio/cluster-tool"
import {
  CallKind,
  ContractInterface,
  DecodedEvent,
  InterfaceResolver,
  StateEntryKind,
  TransactionStatus,
  type DecodedCall,
  type DecodedTransaction,
  type TimeWindow
} from "@wireio/explorer-shared"
import { ChainInspectorSVM } from "@wireio/explorer-shared/inspectors/svm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Logger } from "@wireio/shared"

/** A deterministic public key, every byte `fill`. */
function key(fill: number): PublicKey {
  return new PublicKey(Buffer.alloc(32, fill))
}

const Program = key(7).toBase58(),
  Payer = key(1).toBase58(),
  CounterAccount = key(2).toBase58(),
  TokenAccount = key(3).toBase58(),
  Mint = key(4).toBase58(),
  SystemProgram = "11111111111111111111111111111111",
  ComputeBudget = "ComputeBudget111111111111111111111111111111",
  Signature = "5".repeat(64),
  BlockTime = 1_796_400_000,
  CounterIdl: Idl = {
    address: Program,
    metadata: { name: "counter", version: "0.1.0", spec: "0.1.0" },
    instructions: [
      {
        name: "increment",
        discriminator: [11, 18, 104, 9, 104, 174, 59, 33],
        accounts: [
          { name: "counter", writable: true },
          { name: "guards", accounts: [{ name: "authority", signer: true }] },
          { name: "system_program", address: SystemProgram }
        ],
        args: [
          { name: "amount", type: "u64" },
          { name: "memo", type: "bytes" },
          { name: "mode", type: { defined: { name: "Mode" } } }
        ]
      }
    ],
    accounts: [{ name: "Counter", discriminator: [255, 176, 4, 245, 188, 253, 124, 25] }],
    events: [{ name: "Incremented", discriminator: [1, 2, 3, 4, 5, 6, 7, 8] }],
    errors: [{ code: 6000, name: "Overflow", msg: "counter overflowed" }],
    types: [
      {
        name: "Counter",
        type: {
          kind: "struct",
          fields: [
            { name: "count", type: "u64" },
            { name: "authority", type: "pubkey" },
            { name: "history", type: { vec: "u16" } },
            { name: "seed", type: { array: ["u8", 4] } },
            { name: "limit", type: { option: "u64" } }
          ]
        }
      },
      {
        name: "Incremented",
        type: {
          kind: "struct",
          fields: [
            { name: "count", type: "u64" },
            { name: "by", type: "pubkey" }
          ]
        }
      },
      {
        name: "Mode",
        type: {
          kind: "enum",
          variants: [{ name: "Fast" }, { name: "Slow", fields: [{ name: "delay", type: "u32" }] }]
        }
      }
    ]
  },
  coder = new BorshCoder(CounterIdl)

/** A resolver with the counter's IDL bound to its program id. */
function createResolver(): InterfaceResolver {
  return new InterfaceResolver().add(ContractInterface.createSVM(CounterIdl, "test", "counter"))
}

/** `increment` instruction data, base58. */
function incrementData(mode: object = { Slow: { delay: 3 } }): string {
  return utils.bytes.bs58.encode(
    coder.instruction.encode("increment", { amount: new BN(5), memo: Buffer.from([1, 2]), mode })
  )
}

/** An `Incremented` event as its `Program data:` payload. */
function incrementedEvent(): string {
  return Buffer.concat([
    Buffer.from(CounterIdl.events[0].discriminator),
    coder.types.encode("Incremented", { count: new BN(6), by: new PublicKey(Payer) })
  ]).toString("base64")
}

/** A `Counter` account's data. */
function counterData(count: number): Promise<Buffer> {
  return coder.accounts.encode("Counter", {
    count: new BN(count),
    authority: new PublicKey(Payer),
    history: [1, 2],
    seed: [9, 9, 9, 9],
    limit: null
  })
}

/** What differs between the parsed transactions the tests serve. */
interface ParsedFields {
  slot?: number
  err?: unknown
  logs?: string[]
  instructions?: unknown[]
}

/**
 * A parsed transaction: a compute-budget instruction, then `increment` with a
 * system transfer CPI; Payer pays 5,000 lamports and moves 10 to the counter,
 * and the token account gains 50.
 */
function createParsed(fields: ParsedFields = {}): ParsedTransactionWithMeta {
  const {
    slot = 300,
    err = null,
    logs = [
      `Program ${ComputeBudget} invoke [1]`,
      `Program ${ComputeBudget} success`,
      `Program ${Program} invoke [1]`,
      "Program log: Instruction: Increment",
      `Program ${SystemProgram} invoke [2]`,
      `Program ${SystemProgram} success`,
      `Program data: ${incrementedEvent()}`,
      `Program ${Program} consumed 4000 of 200000 compute units`,
      `Program ${Program} success`
    ],
    instructions = [
      { programId: new PublicKey(ComputeBudget), accounts: [], data: "3DTZbgwsozUF" },
      {
        programId: new PublicKey(Program),
        accounts: [CounterAccount, Payer, SystemProgram, TokenAccount].map(address => new PublicKey(address)),
        data: incrementData()
      }
    ]
  } = fields
  return {
    slot,
    blockTime: BlockTime,
    transaction: {
      signatures: [Signature],
      message: {
        accountKeys: [Payer, CounterAccount, TokenAccount, Program].map(address => ({
          pubkey: new PublicKey(address),
          signer: address === Payer,
          writable: true
        })),
        instructions,
        recentBlockhash: SystemProgram
      }
    },
    meta: {
      err,
      fee: 5_000,
      preBalances: [1_000_000, 0, 2_000, 1],
      postBalances: [994_990, 10, 2_000, 1],
      logMessages: logs,
      computeUnitsConsumed: 1_234,
      innerInstructions: [
        {
          index: 1,
          instructions: [
            {
              programId: new PublicKey(SystemProgram),
              program: "system",
              parsed: { type: "transfer", info: { source: Payer, destination: CounterAccount, lamports: 10 } },
              stackHeight: 2
            }
          ]
        }
      ],
      preTokenBalances: [{ accountIndex: 2, mint: Mint, uiTokenAmount: { amount: "100", decimals: 9 } }],
      postTokenBalances: [{ accountIndex: 2, mint: Mint, uiTokenAmount: { amount: "150", decimals: 9 } }]
    }
  } as unknown as ParsedTransactionWithMeta
}

/** Every transaction an activity scan yields. */
async function collect(scan: AsyncIterable<DecodedTransaction>): Promise<DecodedTransaction[]> {
  const found: DecodedTransaction[] = []
  for await (const transaction of scan) found.push(transaction)
  return found
}

describe("ChainInspectorSVM", () => {
  let endpoint: string, inspector: ChainInspectorSVM

  beforeAll(async () => {
    endpoint = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultSolanaRpc))
  })

  beforeEach(() => {
    inspector = new ChainInspectorSVM({ endpoint, interfaces: createResolver() })
  })

  afterEach(() => {
    inspector.close()
    jest.restoreAllMocks()
  })

  describe("transaction", () => {
    /** Decode `parsed` as the transaction the node serves. */
    function decode(parsed: ParsedTransactionWithMeta): Promise<DecodedTransaction> {
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(parsed)
      return inspector.transaction(Signature)
    }

    it("decodes the instructions, their CPIs, events, logs, fee and balance changes", async () => {
      const decoded = await decode(createParsed()),
        [budget, increment] = decoded.calls
      expect(decoded).toMatchObject({
        chain: ChainKind.SVM,
        id: Signature,
        block: 300,
        time: new Date(BlockTime * 1_000),
        status: TransactionStatus.success,
        sender: { address: Payer },
        fee: { value: 5_000n, symbol: "SOL", decimals: 9 },
        details: [
          { name: "computeUnits", value: 1_234n },
          { name: "signatures", value: 1 }
        ]
      })
      expect(budget).toMatchObject({
        kind: CallKind.instruction,
        to: { address: ComputeBudget, label: ChainInspectorSVM.ComputeBudgetProgramName },
        function: "SetComputeUnitPrice",
        arguments: [{ name: "microLamports", value: 0n }]
      })
      expect(increment).toMatchObject({
        kind: CallKind.instruction,
        to: { address: Program, label: "counter" },
        function: "increment",
        selector: "0x0b12680968ae3b21",
        arguments: [
          { name: "amount", type: "u64", value: 5n },
          { name: "memo", type: "bytes", value: "0x0102" },
          { name: "mode", type: "Mode", value: { Slow: { delay: 3 } } }
        ],
        accounts: [
          { name: "counter", value: CounterAccount },
          { name: "authority", value: Payer },
          { name: "system_program", value: SystemProgram },
          { name: "remaining0", value: TokenAccount }
        ],
        events: [
          {
            emitter: { address: Program, label: "counter" },
            name: "Incremented",
            arguments: [
              { name: "count", type: "u64", value: 6n },
              { name: "by", type: "pubkey", value: Payer }
            ]
          }
        ],
        details: [
          { name: "log", value: "Instruction: Increment" },
          { name: "computeUnits", value: 4_000n }
        ]
      })
      expect(increment.calls).toEqual([
        expect.objectContaining({
          kind: CallKind.innerInstruction,
          to: { address: SystemProgram, label: "system" },
          function: "transfer",
          arguments: [
            { name: "source", type: "?", value: Payer },
            { name: "destination", type: "?", value: CounterAccount },
            { name: "lamports", type: "?", value: 10 }
          ]
        })
      ])
      expect(decoded.balanceChanges).toEqual([
        { account: { address: Payer }, before: { value: 1_000_000n, symbol: "SOL", decimals: 9 }, after: { value: 994_990n, symbol: "SOL", decimals: 9 } },
        { account: { address: CounterAccount }, before: { value: 0n, symbol: "SOL", decimals: 9 }, after: { value: 10n, symbol: "SOL", decimals: 9 } },
        { account: { address: TokenAccount }, before: { value: 100n, symbol: Mint, decimals: 9 }, after: { value: 150n, symbol: Mint, decimals: 9 } }
      ])
    })

    it("keeps each account's address as its value and labels the ones the address book knows", async () => {
      inspector.close()
      const resolver = createResolver()
      resolver.addressBook.set(ChainKind.SVM, Payer, "batchop.a")
      inspector = new ChainInspectorSVM({ endpoint, interfaces: resolver })
      const [, increment] = (await decode(createParsed())).calls
      expect(increment.accounts.slice(0, 2)).toEqual([
        { name: "counter", type: "pubkey", value: CounterAccount },
        { name: "authority", type: "pubkey", value: Payer, label: "batchop.a" }
      ])
      expect(increment.events[0].arguments[1]).toEqual({ name: "by", type: "pubkey", value: Payer, label: "batchop.a" })
      expect(increment.calls[0].arguments[0]).toMatchObject({ name: "source", value: Payer, label: "batchop.a" })
    })

    it("names a unit enum variant by itself", async () => {
      const parsed = createParsed({
        instructions: [{ programId: new PublicKey(Program), accounts: [], data: incrementData({ Fast: {} }) }]
      })
      expect((await decode(parsed)).calls[0].arguments[2].value).toBe("Fast")
    })

    it("reports Anchor's own error, on the failing instruction too", async () => {
      const decoded = await decode(
        createParsed({
          err: { InstructionError: [1, { Custom: 6000 }] },
          logs: [
            `Program ${ComputeBudget} invoke [1]`,
            `Program ${ComputeBudget} success`,
            `Program ${Program} invoke [1]`,
            "Program log: AnchorError occurred. Error Code: Overflow. Error Number: 6000. Error Message: counter overflowed.",
            `Program ${Program} failed: custom program error: 0x1770`
          ]
        })
      )
      const expected = { name: "Overflow", code: "6000", message: "counter overflowed", arguments: [] }
      expect(decoded.status).toBe(TransactionStatus.failed)
      expect(decoded.error).toEqual(expected)
      expect(decoded.calls[1].error).toEqual(expected)
      expect(decoded.calls[0].error).toBeUndefined()
    })

    it("names a custom code from the IDL, then from Anchor's framework codes", async () => {
      const failedLogs = [`Program ${Program} invoke [1]`, `Program ${Program} failed: custom program error: 0x1770`]
      expect(
        (await decode(createParsed({ err: { InstructionError: [1, { Custom: 6000 }] }, logs: failedLogs }))).error
      ).toEqual({ name: "Overflow", code: "6000", message: "counter overflowed", arguments: [] })
      jest.restoreAllMocks()
      expect(
        (
          await decode(
            createParsed({ err: { InstructionError: [1, { Custom: LangErrorCode.ConstraintSeeds }] }, logs: failedLogs })
          )
        ).error
      ).toMatchObject({ name: "ConstraintSeeds", code: String(LangErrorCode.ConstraintSeeds) })
    })

    it("keeps the runtime's words for an error without a code", async () => {
      expect((await decode(createParsed({ err: { InstructionError: [0, "InvalidAccountData"] } }))).error).toEqual({
        name: "InvalidAccountData",
        arguments: []
      })
      jest.restoreAllMocks()
      expect((await decode(createParsed({ err: "AccountInUse" }))).error).toEqual({
        name: "AccountInUse",
        arguments: []
      })
    })

    it("shows an event the IDL does not know raw", async () => {
      const decoded = await decode(
        createParsed({
          logs: [`Program ${Program} invoke [1]`, "Program data: AAAA", `Program ${Program} success`],
          instructions: [{ programId: new PublicKey(Program), accounts: [], data: incrementData() }]
        })
      )
      expect(decoded.calls[0].events).toEqual([
        { emitter: { address: Program, label: "counter" }, name: DecodedEvent.UnknownName, arguments: [], raw: "AAAA" }
      ])
    })

    it("fails for a transaction the node does not have", async () => {
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null)
      await expect(inspector.transaction(Signature)).rejects.toThrow(/no transaction/)
    })
  })

  describe("state", () => {
    /** Accounts by address, as `getAccountInfo` / `getProgramAccounts` serve them. */
    async function stubAccounts() {
      const counter = await counterData(6),
        accounts = new Map([
          [Program, { executable: true, owner: new PublicKey(SystemProgram), data: Buffer.alloc(0), lamports: 1 }],
          [CounterAccount, { executable: false, owner: new PublicKey(Program), data: counter, lamports: 1 }]
        ]),
        owned = [counter, await counterData(7), await counterData(8), Buffer.from([1, 2, 3])].map((data, index) => ({
          pubkey: key(20 + index),
          account: { executable: false, owner: new PublicKey(Program), data, lamports: 1 }
        }))
      jest.spyOn(Connection.prototype, "getSlot").mockResolvedValue(500)
      jest.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async address => accounts.get(address.toBase58()) ?? null)
      jest.spyOn(Connection.prototype, "getProgramAccounts").mockResolvedValue(owned as never)
    }

    const CounterValue = { count: 6n, authority: Payer, history: [1, 2], seed: "0x09090909", limit: "" }

    it("decodes every account a program owns, at most `limit` of each type", async () => {
      await stubAccounts()
      const state = await inspector.state(Program, { limit: 2 })
      expect(state).toMatchObject({ chain: ChainKind.SVM, target: { address: Program, label: "counter" }, block: 500 })
      expect(state.entries.map(entry => entry.name)).toEqual([ChainInspectorSVM.UnknownAccount, "Counter", "Counter"])
      expect(state.entries[0]).toEqual({
        kind: StateEntryKind.account,
        name: ChainInspectorSVM.UnknownAccount,
        address: key(23).toBase58(),
        value: "0x010203"
      })
      expect(state.entries[1]).toEqual({
        kind: StateEntryKind.account,
        name: "Counter",
        address: key(20).toBase58(),
        value: CounterValue
      })
    })

    it("decodes one account, given or as the target", async () => {
      await stubAccounts()
      expect((await inspector.state(Program, { account: CounterAccount })).entries).toEqual([
        { kind: StateEntryKind.account, name: "Counter", address: CounterAccount, value: CounterValue }
      ])
      expect((await inspector.state(CounterAccount)).entries[0].value).toEqual(CounterValue)
    })

    it("reports an account whose data does not decode as its type", async () => {
      const truncated = (await counterData(6)).subarray(0, 12)
      jest.spyOn(Connection.prototype, "getSlot").mockResolvedValue(500)
      jest.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue({
        executable: false,
        owner: new PublicKey(Program),
        data: truncated,
        lamports: 1
      })
      const [entry] = (await inspector.state(CounterAccount)).entries
      expect(entry).toMatchObject({ name: "Counter", error: { name: ChainInspectorSVM.UndecodableName } })
    })

    it("fails for an account that does not exist", async () => {
      jest.spyOn(Connection.prototype, "getSlot").mockResolvedValue(500)
      jest.spyOn(Connection.prototype, "getAccountInfo").mockResolvedValue(null)
      await expect(inspector.state(CounterAccount)).rejects.toThrow(/no account/)
    })
  })

  describe("activity", () => {
    /** A signature listed at `slot`, `secondsAfter` BlockTime. */
    function info(signature: string, slot: number, secondsAfter: number): ConfirmedSignatureInfo {
      return { signature, slot, blockTime: BlockTime + secondsAfter, err: null, memo: null }
    }

    const window: TimeWindow = {
      from: new Date((BlockTime + 10) * 1_000),
      to: new Date((BlockTime + 20) * 1_000),
      follow: false
    }

    it("yields each target's transactions in the window once, oldest first", async () => {
      jest.spyOn(Connection.prototype, "getSignaturesForAddress").mockImplementation(async address =>
        address.toBase58() === Program
          ? [info("c", 30, 25), info("b", 20, 15), info("a", 10, 12), info("z", 5, 2)]
          : [info("b", 20, 15)]
      )
      jest
        .spyOn(Connection.prototype, "getParsedTransaction")
        .mockImplementation(async signature => createParsed({ slot: signature === "a" ? 10 : 20 }))
      const found = await collect(inspector.activity(window, { targets: [Program, CounterAccount] }))
      expect(found.map(transaction => transaction.id)).toEqual(["a", "b"])
    })

    it("pages back through a long history until it passes the window's start", async () => {
      const page = Array.from({ length: ChainInspectorSVM.SignaturePageSize }, (_unused, index) =>
          info(`p${index}`, 2_000 - index, 19)
        ),
        list = jest
          .spyOn(Connection.prototype, "getSignaturesForAddress")
          .mockResolvedValueOnce(page)
          .mockResolvedValueOnce([info("old", 1, 1)])
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(createParsed())
      expect(await collect(inspector.activity(window, { targets: [Program] }))).toHaveLength(
        ChainInspectorSVM.SignaturePageSize
      )
      expect(list.mock.calls[1][1]).toMatchObject({ before: `p${ChainInspectorSVM.SignaturePageSize - 1}` })
    })

    it("reads what was confirmed up to a followed window's end while its last pass ran, and what is confirmed after", async () => {
      const now = Date.now(),
        seconds = Math.floor(now / 1_000) - BlockTime,
        listed = [info("a", 10, seconds)]
      jest.spyOn(Connection.prototype, "getSignaturesForAddress").mockImplementation(async (_address, options) =>
        options.until == null ? [...listed] : listed.slice(0, listed.findIndex(({ signature }) => signature === options.until))
      )
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async signature => {
        if (signature === "a") {
          await delay(150)
          listed.unshift(info("b", 20, seconds))
          setTimeout(() => listed.unshift(info("c", 30, seconds)), 50)
        }
        return createParsed()
      })
      const following = { from: new Date(now - 10_000), to: new Date(now + 100), follow: true },
        found = await collect(inspector.activity(following, { targets: [Program], pollIntervalMs: 10, arrivalGraceMs: 300 }))
      expect(found.map(transaction => transaction.id)).toEqual(["a", "b", "c"])
    })

    /** Serve `listed`, newest first, as the node pages it: up to `limit` of those after `before` and newer than `until`. */
    function stubHistory(listed: ConfirmedSignatureInfo[]) {
      const positionOf = (wanted: string) => listed.findIndex(({ signature }) => signature === wanted)
      return jest.spyOn(Connection.prototype, "getSignaturesForAddress").mockImplementation(async (_address, options) => {
        const start = options.before == null ? 0 : positionOf(options.before) + 1,
          stop = options.until == null ? listed.length : positionOf(options.until)
        return listed.slice(start, Math.min(stop, start + options.limit))
      })
    }

    it("reads every page of what was confirmed since the last pass", async () => {
      const now = Date.now(),
        seconds = Math.floor(now / 1_000) - BlockTime,
        listed = [info("a", 1, seconds)],
        burst = Array.from({ length: 2 * ChainInspectorSVM.SignaturePageSize + 5 }, (_unused, index) =>
          info(`p${index}`, 5_000 - index, seconds)
        ),
        list = stubHistory(listed)
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async signature => {
        if (signature === "a") listed.unshift(...burst)
        return createParsed()
      })
      const following = { from: new Date(now - 10_000), to: new Date(now + 100), follow: true },
        found = await collect(inspector.activity(following, { targets: [Program], pollIntervalMs: 10, arrivalGraceMs: 100 }))
      expect(new Set(found.map(({ id }) => id)).size).toBe(burst.length + 1)
      expect(list.mock.calls[2][1]).toMatchObject({ until: "a", before: `p${ChainInspectorSVM.SignaturePageSize - 1}` })
    })

    it("leaves out what is confirmed later but dated before the window", async () => {
      const now = Date.now(),
        seconds = Math.floor(now / 1_000) - BlockTime,
        listed = [info("a", 10, seconds)]
      stubHistory(listed)
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async signature => {
        if (signature === "a") listed.unshift(info("inside", 12, seconds), info("before", 11, seconds - 60))
        return createParsed()
      })
      const following = { from: new Date(now - 10_000), to: new Date(now + 100), follow: true },
        found = await collect(inspector.activity(following, { targets: [Program], pollIntervalMs: 10, arrivalGraceMs: 100 }))
      expect(found.map(({ id }) => id)).toEqual(["a", "inside"])
    })

    /** The same signature as the node lists it without its block time. */
    function undated(dated: ConfirmedSignatureInfo): ConfirmedSignatureInfo {
      return { ...dated, blockTime: null }
    }

    /** Serve transactions with these block times (seconds after BlockTime), by signature; one left out has none. */
    function stubTimes(times: Record<string, number>) {
      return jest
        .spyOn(Connection.prototype, "getParsedTransaction")
        .mockImplementation(async signature => ({ ...createParsed(), blockTime: signature in times ? BlockTime + times[signature] : null }))
    }

    it("dates a signature the node lists without a block time by its transaction", async () => {
      stubHistory([undated(info("after", 40, 0)), info("b", 30, 15), undated(info("a", 20, 0)), undated(info("before", 10, 0))])
      stubTimes({ after: 25, b: 15, a: 12, before: 5 })
      const found = await collect(inspector.activity(window, { targets: [Program] }))
      expect(found.map(({ id, time }) => [id, time])).toEqual([
        ["a", ChainInspectorSVM.blockTime(BlockTime + 12)],
        ["b", ChainInspectorSVM.blockTime(BlockTime + 15)]
      ])
    })

    it("reads past a page that ends in a signature without a block time", async () => {
      const page = Array.from({ length: ChainInspectorSVM.SignaturePageSize }, (_unused, index) => info(`p${index}`, 2_000 - index, 25))
      stubHistory([...page.slice(0, -1), undated(page.at(-1)), info("a", 10, 12), info("z", 5, 2)])
      stubTimes({ [page.at(-1).signature]: 25, a: 12 })
      const found = await collect(inspector.activity(window, { targets: [Program] }))
      expect(found.map(({ id }) => id)).toEqual(["a"])
    })

    it("leaves out what nothing dates, and reads nothing older than the first from before the window", async () => {
      stubHistory([info("b", 30, 15), undated(info("unknown", 20, 0)), info("z", 10, 2), undated(info("older", 5, 0))])
      const read = stubTimes({ b: 15 }),
        found = await collect(inspector.activity(window, { targets: [Program] }))
      expect(found.map(({ id }) => id)).toEqual(["b"])
      expect(read.mock.calls.map(([signature]) => signature)).toEqual(["unknown", "b"])
    })

    it("leaves out what a followed window has not reached, and yields what is dated later", async () => {
      const now = Date.now(),
        seconds = Math.floor(now / 1_000) - BlockTime,
        times: Record<string, number> = { early: seconds - 60 }
      stubHistory([undated(info("late", 20, 0)), undated(info("early", 10, 0))])
      stubTimes(times)
      setTimeout(() => (times.late = seconds), 50)
      const following = { from: new Date(now - 10_000), to: new Date(now + 200), follow: true },
        found = await collect(inspector.activity(following, { targets: [Program], pollIntervalMs: 10, arrivalGraceMs: 100 }))
      expect(found.map(({ id }) => id)).toEqual(["late"])
    })

    /** Serve every transaction but these, which the node lists without having them; those served have no block time. */
    function stubMissing(missing: ReadonlySet<string>) {
      return jest
        .spyOn(Connection.prototype, "getParsedTransaction")
        .mockImplementation(async signature => (missing.has(signature) ? null : { ...createParsed(), blockTime: null }))
    }

    it("leaves out what the node lists but does not have, dated or not, saying so, and shows the rest", async () => {
      const record = jest.spyOn(Logger.prototype, "log")
      stubHistory([info("c", 30, 15), info("b", 20, 14), undated(info("a", 10, 0))])
      stubMissing(new Set(["a", "b"]))
      const found = await collect(inspector.activity(window, { targets: [Program] }))
      expect(found.map(({ id }) => id)).toEqual(["c"])
      const warnings = record.mock.calls.filter(([level]) => level === "warn").map(([, message]) => String(message))
      expect(warnings).toEqual(["a", "b"].map(id => `[explorer] the node lists ${id} but does not have its transaction; it is not shown`))
    })

    it("leaves out what has no metadata, as it cannot be decoded", async () => {
      stubHistory([info("b", 20, 15), info("a", 10, 14)])
      jest
        .spyOn(Connection.prototype, "getParsedTransaction")
        .mockImplementation(async signature => (signature === "a" ? { ...createParsed(), meta: null } : createParsed()))
      const found = await collect(inspector.activity(window, { targets: [Program] }))
      expect(found.map(({ id }) => id)).toEqual(["b"])
    })

    it("asks for it again while it follows, and yields it once the node has it", async () => {
      const now = Date.now(),
        seconds = Math.floor(now / 1_000) - BlockTime,
        missing = new Set(["late", "never"]),
        record = jest.spyOn(Logger.prototype, "log")
      stubHistory([info("b", 30, seconds), info("never", 20, seconds), info("late", 10, seconds)])
      stubMissing(missing)
      setTimeout(() => missing.delete("late"), 50)
      const following = { from: new Date(now - 10_000), to: new Date(now + 200), follow: true },
        found = await collect(inspector.activity(following, { targets: [Program], pollIntervalMs: 10, arrivalGraceMs: 100 }))
      expect(found.map(({ id }) => id)).toEqual(["b", "late"])
      const warnings = record.mock.calls.filter(([level]) => level === "warn").map(([, message]) => String(message))
      expect(warnings).toEqual([expect.stringContaining("the node lists never but does not have")])
    })

    it("fails when the node cannot be asked for one", async () => {
      stubHistory([info("a", 10, 14)])
      jest.spyOn(Connection.prototype, "getParsedTransaction").mockRejectedValue(new Error("node gone"))
      await expect(collect(inspector.activity(window, { targets: [Program] }))).rejects.toThrow("node gone")
    })

    it("needs a target", async () => {
      await expect(collect(inspector.activity(window))).rejects.toThrow(/needs at least one program or account/)
    })
  })

  describe("namespace", () => {
    it("reads a block time as a time", () => {
      expect(ChainInspectorSVM.blockTime(BlockTime)).toEqual(new Date(BlockTime * 1_000))
    })

    it("admits a listed signature whose block time is in the window, or that has none", () => {
      const window: TimeWindow = { from: ChainInspectorSVM.blockTime(BlockTime), to: ChainInspectorSVM.blockTime(BlockTime + 5), follow: false },
        mayBeIn = (blockTime: number) => ChainInspectorSVM.mayBeIn(window, { signature: "a", slot: 1, blockTime, err: null, memo: null })
      expect(mayBeIn(BlockTime + 5)).toBe(true)
      expect(mayBeIn(null)).toBe(true)
      expect(mayBeIn(BlockTime - 1)).toBe(false)
    })

    it("labels the well-known programs and sysvars in the address book unless it already names them", () => {
      const resolver = createResolver(),
        token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
      resolver.addressBook.set(ChainKind.SVM, token2022, "mine")
      new ChainInspectorSVM({ endpoint, interfaces: resolver }).close()
      const { addressBook } = resolver
      expect(addressBook.label(ChainKind.SVM, token2022)).toBe("mine")
      expect(addressBook.label(ChainKind.SVM, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")).toBe("spl-token")
      expect(addressBook.label(ChainKind.SVM, "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")).toBe(
        "spl-associated-token-account"
      )
      expect(addressBook.label(ChainKind.SVM, "SysvarRent111111111111111111111111111111111")).toBe("sysvar:rent")
      expect(addressBook.label(ChainKind.SVM, "StakeConfig11111111111111111111111111111111")).toBe("stake:config")
    })

    it("labels every listed program and sysvar once", () => {
      const { ProgramLabels, SysvarNames, WellKnownLabels } = ChainInspectorSVM
      expect(Object.keys(WellKnownLabels)).toHaveLength(ProgramLabels.length + SysvarNames.length + 1)
      expect(WellKnownLabels["11111111111111111111111111111111"]).toBe(ChainInspectorSVM.SystemProgramName)
      expect(WellKnownLabels["ComputeBudget111111111111111111111111111111"]).toBe(
        ChainInspectorSVM.ComputeBudgetProgramName
      )
      expect(WellKnownLabels["SysvarC1ock11111111111111111111111111111111"]).toBe("sysvar:clock")
    })

    it("names an instruction account by its base58 address", () => {
      expect(ChainInspectorSVM.accountArgument("authority", key(1))).toEqual({
        name: "authority",
        type: ChainInspectorSVM.PubkeyType,
        value: Payer
      })
    })

    it("expresses lamports as SOL", () => {
      expect(ChainInspectorSVM.sol(1n)).toEqual({ value: 1n, symbol: "SOL", decimals: 9 })
    })

    it("reads RPC-parsed instructions and memos", () => {
      expect(ChainInspectorSVM.parsedFields({ type: "transfer", info: { lamports: 5 } })).toEqual({
        function: "transfer",
        arguments: [{ name: "lamports", type: "?", value: 5 }],
        accounts: []
      })
      expect(ChainInspectorSVM.parsedFields("hello")).toEqual({
        function: "log",
        arguments: [{ name: "data", type: "?", value: "hello" }],
        accounts: []
      })
      expect(ChainInspectorSVM.parsedFields(undefined).function).toBe(ChainInspectorSVM.UnknownInstruction)
    })

    it("matches snake_case and camelCase spellings", () => {
      expect(ChainInspectorSVM.sameName("system_program", "systemProgram")).toBe(true)
      expect(ChainInspectorSVM.sameName("a", "b")).toBe(false)
      expect(ChainInspectorSVM.member({ systemProgram: 1 }, "system_program")).toBe(1)
      expect(ChainInspectorSVM.member({ amount: 2 }, "amount")).toBe(2)
    })

    it("flattens composite instruction accounts in order", () => {
      expect(ChainInspectorSVM.flattenAccounts(CounterIdl.instructions[0].accounts)).toEqual([
        "counter",
        "authority",
        "system_program"
      ])
    })

    it("spells every IDL type", () => {
      expect(
        [
          "u64",
          { vec: "u8" },
          { array: ["u8", 32] },
          { option: "pubkey" },
          { coption: "u16" },
          { defined: { name: "Mode" } }
        ].map(type => ChainInspectorSVM.typeName(type as ChainInspectorSVM.IdlType))
      ).toEqual(["u64", "vec<u8>", "[u8; 32]", "Option<pubkey>", "COption<u16>", "Mode"])
      expect(ChainInspectorSVM.typeDefinition(CounterIdl, "mode")?.name).toBe("Mode")
    })

    it("converts values by their IDL type", () => {
      const convert = (type: unknown, value: unknown) =>
        ChainInspectorSVM.toDecodedValue(type as ChainInspectorSVM.IdlType, value, CounterIdl)
      expect(convert({ vec: "u8" }, Buffer.from([255]))).toBe("0xff")
      expect(convert({ array: ["u16", 2] }, [1, 2])).toEqual([1, 2])
      expect(convert({ option: "u64" }, null)).toBe("")
      expect(convert({ coption: "u64" }, new BN(3))).toBe(3n)
      expect(convert({ defined: { name: "Mode" } }, { Slow: { delay: 1 } })).toEqual({ Slow: { delay: 1 } })
      expect(convert({ defined: { name: "Unknown" } }, { a: new BN(1) })).toEqual({ a: 1n })
    })

    it("converts Anchor values without a type", () => {
      expect(
        ChainInspectorSVM.fromAnchorValue({ big: new BN(9), key: new PublicKey(Payer), bytes: Uint8Array.from([1]), list: [null] })
      ).toEqual({ big: 9n, key: Payer, bytes: "0x01", list: [""] })
    })

    it("walks a call tree in invocation order and finds the failing call", () => {
      const leaf = (name: string): DecodedCall => ({
          kind: CallKind.innerInstruction,
          to: { address: name },
          function: name,
          arguments: [],
          accounts: [],
          result: [],
          events: [],
          calls: [],
          details: []
        }),
        root = { ...leaf("root"), calls: [{ ...leaf("a"), calls: [leaf("b")] }, leaf("c")] }
      expect(ChainInspectorSVM.preorder(root).map(call => call.function)).toEqual(["root", "a", "b", "c"])
      expect(ChainInspectorSVM.failingCall({ InstructionError: [1, "x"] }, [leaf("0"), leaf("1")]).function).toBe("1")
      expect(ChainInspectorSVM.failingCall("x", [leaf("0"), leaf("1")]).function).toBe("1")
    })

    it("orders unseen signatures oldest first, once each", () => {
      const infos = [
        { signature: "b", slot: 2 },
        { signature: "a", slot: 1 },
        { signature: "b", slot: 2 },
        { signature: "s", slot: 0 }
      ] as ConfirmedSignatureInfo[]
      expect(ChainInspectorSVM.oldestFirst(infos, new Set(["s"])).map(found => found.signature)).toEqual(["a", "b"])
    })

    it("names Anchor's framework error codes", () => {
      expect(ChainInspectorSVM.LangErrorNames.get(LangErrorCode.ConstraintSeeds)).toBe("ConstraintSeeds")
    })
  })
})

describe("ChainInspectorSVM.computeBudgetFields", () => {
  it("decodes each compute budget instruction with web3.js's layouts", () => {
    const limit = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      heap = ComputeBudgetProgram.requestHeapFrame({ bytes: 256_000 })
    expect(ChainInspectorSVM.computeBudgetFields(utils.bytes.bs58.encode(limit.data))).toEqual({
      function: "SetComputeUnitLimit",
      arguments: [{ name: "units", type: ChainInspectorSVM.UnknownType, value: 1_400_000 }],
      accounts: []
    })
    expect(ChainInspectorSVM.computeBudgetFields(utils.bytes.bs58.encode(heap.data)).function).toBe("RequestHeapFrame")
  })

  it("keeps data it cannot decode raw", () => {
    expect(ChainInspectorSVM.computeBudgetFields("2")).toEqual({
      function: ChainInspectorSVM.UnknownInstruction,
      arguments: [{ name: ChainInspectorSVM.RawDataName, type: ChainInspectorSVM.Base58, value: "2" }],
      accounts: []
    })
  })
})
