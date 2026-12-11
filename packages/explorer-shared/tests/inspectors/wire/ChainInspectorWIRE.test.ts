import { BindConfigProvider, toURL, WireClient } from "@wireio/cluster-tool"
import {
  CallKind,
  ContractInterface,
  InterfaceResolver,
  StateEntryKind,
  TransactionStatus,
  type DecodedTransaction,
  type TimeWindow
} from "@wireio/explorer-shared"
import { ChainInspectorWIRE } from "@wireio/explorer-shared/inspectors/wire"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ABI, APIClient, APIError, Serializer, TimePoint, UInt32, type APICallOptions } from "@wireio/sdk-core"

const TokenAccount = "sysio.token",
  /** A token contract: `transfer`, `issue` (inheriting `base_issue`) and one table. */
  TokenAbi = ABI.from({
    version: "eosio::abi/1.2",
    structs: [
      {
        name: "transfer",
        base: "",
        fields: [
          { name: "from", type: "name" },
          { name: "to", type: "name" },
          { name: "quantity", type: "asset" },
          { name: "memo", type: "string" }
        ]
      },
      { name: "base_issue", base: "", fields: [{ name: "to", type: "name" }] },
      { name: "issue", base: "base_issue", fields: [{ name: "quantity", type: "asset" }] },
      { name: "account", base: "", fields: [{ name: "balance", type: "asset" }] }
    ],
    actions: [
      { name: "transfer", type: "transfer", ricardian_contract: "" },
      { name: "issue", type: "issue", ricardian_contract: "" }
    ],
    tables: [{ name: "accounts", index_type: "i64", key_names: [], key_types: [], type: "account" }]
  }),
  Transfer = { from: "alice", to: "bob", quantity: "1.0000 WIRE", memo: "hi" },
  /** Block 1's time; one block every half second after it. */
  GenesisMs = Date.UTC(2026, 11, 4, 18, 35, 0, 0),
  BlockIntervalMs = 500,
  /** A transaction id per block, recognizably its own. */
  idOf = (block: number) => `${String(block).padStart(2, "0")}${"ab".repeat(31)}`

/** The UTC trace time of `block`, as nodeop spells it (no zone suffix). */
function traceTime(block: number): string {
  return new Date(GenesisMs + (block - 1) * BlockIntervalMs).toISOString().replace("Z", "")
}

/** The data `issue` carries, as the hex the trace API serves. */
function issueData(): string {
  return Serializer.encode({ object: { to: "bob", quantity: "2.0000 WIRE" }, type: "issue", abi: TokenAbi }).hexString
}

/**
 * A traced transaction: alice's transfer (notifying alice), whose inline `issue`
 * the node could not decode, which in turn sent `poke` to a contract with no ABI.
 * The actions arrive out of order.
 */
function createTransferTrace(block: number): WireClient.TraceTransaction {
  const transfer: WireClient.TraceAction = {
    receiver: TokenAccount,
    account: TokenAccount,
    name: "transfer",
    data: "",
    params: Transfer,
    action_ordinal: 1,
    creator_action_ordinal: 0,
    global_sequence: 100,
    authorization: [
      { actor: "alice", permission: "active" },
      { actor: "alice", permission: "active" }
    ],
    account_ram_deltas: [{ account: "bob", delta: 128 }],
    cpu_usage_us: 120
  }
  return {
    id: idOf(block),
    block_num: block,
    block_time: traceTime(block),
    cpu_usage_us: 300,
    net_usage_words: 16,
    actions: [
      {
        receiver: "unknown.acct",
        account: "unknown.acct",
        name: "poke",
        data: "00",
        decode_error: "no ABI for unknown.acct",
        action_ordinal: 4,
        creator_action_ordinal: 3
      },
      { ...transfer, receiver: "alice", action_ordinal: 2, creator_action_ordinal: 1 },
      transfer,
      {
        receiver: TokenAccount,
        account: TokenAccount,
        name: "issue",
        data: issueData(),
        action_ordinal: 3,
        creator_action_ordinal: 1,
        return_data: { issued: true }
      }
    ]
  } as WireClient.TraceTransaction
}

/** The `onblock` transaction every block starts with. */
function onblockTrace(block: number): WireClient.TraceTransaction {
  return {
    id: `${String(block).padStart(2, "0")}${"0".repeat(62)}`,
    block_num: block,
    block_time: traceTime(block),
    actions: [{ receiver: "sysio", account: "sysio", name: "onblock", data: "00" }]
  } as WireClient.TraceTransaction
}

/** A chain the mocked RPC serves: its head, last irreversible block, traces and tables. */
interface ChainFixture {
  head: number
  irreversible: number
  /** Transactions beyond each block's `onblock`, by block. */
  transactions: Map<number, WireClient.TraceTransaction[]>
  /** Account → ABI the node serves; any other account has none. */
  abis: Map<string, ABI>
  /** Table → rows; any other table fails to read. */
  tables: Map<string, unknown[]>
  /** Called with each block trace served. */
  onBlockTrace?: (block: number) => void
  /** The last block the trace API has for a request with these parameters (default: every one). */
  tracedThrough?: (params: Record<string, unknown>) => number
  /** The blocks the trace API lacks although it has later ones. */
  untraced?: Set<number>
}

/** The last block a fixture's trace API has for a request. */
function tracedThrough(fixture: ChainFixture, params: Record<string, unknown>): number {
  return fixture.tracedThrough?.(params) ?? Number.POSITIVE_INFINITY
}

/** The records `get_actions` returns for the filtered blocks, two blocks per page, none past what is traced. */
function actionRecords(fixture: ChainFixture, params: Record<string, unknown>): WireClient.GetActionsResponse {
  const start = Number(params.block_num_start),
    end = Math.max(start - 1, Math.min(Number(params.block_num_end), start + 1, tracedThrough(fixture, params))),
    { account, receiver } = params
  return {
    block_num_start: start,
    block_num_end: end,
    actions: [...fixture.transactions.entries()]
      .filter(([block]) => block >= start && block <= end)
      .flatMap(([block, transactions]) =>
        transactions.flatMap(transaction =>
          transaction.actions
            .filter(action => (account != null && action.account === account) || (receiver != null && action.receiver === receiver))
            .map(action => ({ ...action, trx_id: transaction.id, block_num: block, block_time: transaction.block_time }))
        )
      )
  } as WireClient.GetActionsResponse
}

/** The error of a block the trace API has no trace of. */
function missingTrace(status = 404): APIError {
  return new APIError(ChainInspectorWIRE.BlockTracePath, { status, headers: {}, text: "", json: undefined })
}

/** Route each RPC to the fixture, by path. */
function stubChain(fixture: ChainFixture) {
  const route = async (args: APICallOptions): Promise<unknown> => {
    const params = (args.params ?? {}) as Record<string, unknown>
    if (args.path === "/v1/chain/get_info")
      return {
        head_block_num: UInt32.from(fixture.head),
        last_irreversible_block_num: UInt32.from(fixture.irreversible)
      }
    if (args.path === "/v1/chain/get_block_info")
      return { timestamp: TimePoint.fromMilliseconds(GenesisMs + (Number(params.block_num) - 1) * BlockIntervalMs) }
    if (args.path === "/v1/chain/get_raw_abi") {
      const abi = fixture.abis.get(String(params.account_name))
      return abi == null ? Promise.reject(new Error(`unknown account ${params.account_name}`)) : { abi }
    }
    if (args.path === "/v1/chain/get_table_rows") {
      const rows = fixture.tables.get(String(params.table))
      if (rows == null) return Promise.reject(new Error(`no table ${params.table}`))
      return params.json === false
        ? { rows: [{ key: { id: 0 }, value: "00", payer: TokenAccount }], more: false }
        : { rows: rows.map((value, id) => ({ key: { id }, value })), more: false, next_key: "" }
    }
    if (args.path === ChainInspectorWIRE.BlockTracePath) {
      const block = Number(params.block_num)
      fixture.onBlockTrace?.(block)
      if (block > tracedThrough(fixture, params) || fixture.untraced?.has(block)) return Promise.reject(missingTrace())
      return {
        number: block,
        status: WireClient.BlockTraceStatus.irreversible,
        transactions: [onblockTrace(block), ...(fixture.transactions.get(block) ?? [])]
      }
    }
    if (args.path === ChainInspectorWIRE.ActionsPath) return actionRecords(fixture, params)
    if (args.path === ChainInspectorWIRE.TransactionTracePath)
      return [...fixture.transactions.values()].flat().find(transaction => transaction.id === params.id) ?? {}
    return Promise.reject(new Error(`unexpected RPC ${args.path}`))
  }
  return jest.spyOn(APIClient.prototype, "call").mockImplementation(route as never)
}

/** A ten-block chain whose block 4 carries the transfer; the token ABI is served. */
function createFixture(): ChainFixture {
  return {
    head: 10,
    irreversible: 8,
    transactions: new Map([[4, [createTransferTrace(4)]]]),
    abis: new Map([[TokenAccount, TokenAbi]]),
    tables: new Map([["accounts", [{ balance: "5.0000 WIRE" }]]])
  }
}

/** The window from `fromBlock`'s time through `toBlock`'s. */
function blockWindow(fromBlock: number, toBlock: number): TimeWindow {
  return {
    from: new Date(GenesisMs + (fromBlock - 1) * BlockIntervalMs),
    to: new Date(GenesisMs + (toBlock - 1) * BlockIntervalMs),
    follow: false
  }
}

/** Every transaction an activity scan yields. */
async function collect(scan: AsyncIterable<DecodedTransaction>): Promise<DecodedTransaction[]> {
  const found: DecodedTransaction[] = []
  for await (const transaction of scan) found.push(transaction)
  return found
}

describe("ChainInspectorWIRE", () => {
  let endpoint: string, inspector: ChainInspectorWIRE

  beforeAll(async () => {
    endpoint = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp))
  })

  beforeEach(() => {
    inspector = new ChainInspectorWIRE({ endpoint, interfaces: new InterfaceResolver() })
  })

  afterEach(() => {
    inspector.close()
    jest.restoreAllMocks()
  })

  describe("transaction", () => {
    it("rebuilds the action tree: input action, notification, inline action and its child", async () => {
      stubChain(createFixture())
      const decoded = await inspector.transaction(idOf(4)),
        [root] = decoded.calls
      expect(decoded).toMatchObject({
        chain: ChainKind.WIRE,
        id: idOf(4),
        block: 4,
        time: new Date(GenesisMs + 3 * BlockIntervalMs),
        status: TransactionStatus.success,
        sender: { address: "alice" },
        balanceChanges: [],
        details: [
          { name: "blockStatus", type: "status", value: WireClient.BlockTraceStatus.irreversible },
          { name: "cpuUsage", type: "µs", value: 300 },
          { name: "netUsage", type: "words", value: 16 }
        ]
      })
      expect(decoded.calls).toHaveLength(1)
      expect(root).toMatchObject({
        kind: CallKind.action,
        to: { address: TokenAccount },
        function: "sysio.token::transfer",
        arguments: [
          { name: "from", type: "name", value: "alice" },
          { name: "to", type: "name", value: "bob" },
          { name: "quantity", type: "asset", value: "1.0000 WIRE" },
          { name: "memo", type: "string", value: "hi" }
        ],
        details: [
          { name: "authorization", value: "alice@active" },
          { name: "ramDeltas", value: "bob +128" },
          { name: "cpuUsage", value: 120 },
          { name: "globalSequence", value: 100 }
        ]
      })
      expect(root.calls.map(call => [call.kind, call.to.address, call.function])).toEqual([
        [CallKind.notification, "alice", "sysio.token::transfer"],
        [CallKind.inlineAction, TokenAccount, "sysio.token::issue"]
      ])
    })

    it("decodes data the node did not, with the contract's ABI, and keeps its return value", async () => {
      stubChain(createFixture())
      const issue = (await inspector.transaction(idOf(4))).calls[0].calls[1]
      expect(issue.arguments).toEqual([
        { name: "to", type: "name", value: "bob" },
        { name: "quantity", type: "asset", value: "2.0000 WIRE" }
      ])
      expect(issue.result).toEqual([{ name: "return", type: "?", value: { issued: true } }])
      expect(inspector.interfaces.forAddress(ChainKind.WIRE, TokenAccount)?.source).toBe("chain")
    })

    it("keeps an undecodable action's raw data and the node's reason", async () => {
      stubChain(createFixture())
      const poke = (await inspector.transaction(idOf(4))).calls[0].calls[1].calls[0]
      expect(poke).toMatchObject({
        kind: CallKind.inlineAction,
        function: "unknown.acct::poke",
        arguments: [{ name: "data", type: "bytes", value: "0x00" }],
        error: { name: "decode_error", message: "no ABI for unknown.acct", arguments: [] }
      })
    })

    it("marks a block past the last irreversible one pending", async () => {
      stubChain({ ...createFixture(), irreversible: 3 })
      expect((await inspector.transaction(idOf(4))).details[0].value).toBe(WireClient.BlockTraceStatus.pending)
    })

    it("prefers an ABI bound by the caller over the chain's", async () => {
      stubChain({ ...createFixture(), abis: new Map() })
      inspector.interfaces.add(ContractInterface.createWIRE(TokenAbi, "token.abi", "token", TokenAccount))
      const issue = (await inspector.transaction(idOf(4))).calls[0].calls[1]
      expect(issue.arguments[1].value).toBe("2.0000 WIRE")
    })

    it("fails for a transaction the trace store does not hold", async () => {
      stubChain(createFixture())
      await expect(inspector.transaction(idOf(9))).rejects.toThrow(/no traced transaction/)
    })
  })

  describe("activity", () => {
    it("yields the window's transactions, without onblock unless asked", async () => {
      stubChain(createFixture())
      expect((await collect(inspector.activity(blockWindow(3, 5)))).map(found => found.id)).toEqual([idOf(4)])
      expect((await collect(inspector.activity(blockWindow(3, 5), { includeOnblock: true }))).map(found => found.block)).toEqual([
        3, 4, 4, 5
      ])
      expect(await collect(inspector.activity(blockWindow(5, 7)))).toEqual([])
    })

    it("reads only the blocks where a target acted or was notified", async () => {
      const call = stubChain(createFixture())
      expect((await collect(inspector.activity(blockWindow(1, 10), { targets: ["alice"] }))).map(found => found.id)).toEqual([
        idOf(4)
      ])
      const blockReads = call.mock.calls.filter(([args]) => (args as APICallOptions).path === ChainInspectorWIRE.BlockTracePath)
      expect(blockReads).toHaveLength(1)
      expect(await collect(inspector.activity(blockWindow(1, 10), { targets: ["nobody"] }))).toEqual([])
    })

    it("follows the head until the window ends", async () => {
      const fixture = createFixture(),
        now = Date.now()
      fixture.head = 9
      fixture.transactions.set(10, [createTransferTrace(10)])
      fixture.onBlockTrace = block => {
        if (block === 9) fixture.head = 10
      }
      stubChain(fixture)
      const window: TimeWindow = { from: blockWindow(9, 9).from, to: new Date(now + 300), follow: true },
        found = await collect(inspector.activity(window, { pollIntervalMs: 20, arrivalGraceMs: 0 }))
      expect(found.map(transaction => transaction.id)).toEqual([idOf(10)])
    })

    it("waits after the window's end for its last blocks, and stops at once on a block past it", async () => {
      const fixture = createFixture(),
        now = Date.now()
      fixture.head = 9
      fixture.transactions.set(10, [createTransferTrace(10)])
      stubChain(fixture)
      setTimeout(() => (fixture.head = 10), 100)
      const late: TimeWindow = { from: blockWindow(9, 9).from, to: new Date(now + 20), follow: true },
        found = await collect(inspector.activity(late, { pollIntervalMs: 10, arrivalGraceMs: 300 }))
      expect(found.map(transaction => transaction.id)).toEqual([idOf(10)])

      const passed: TimeWindow = { ...blockWindow(9, 9), follow: true },
        started = Date.now()
      await collect(inspector.activity(passed, { pollIntervalMs: 10, arrivalGraceMs: Number.POSITIVE_INFINITY }))
      expect(Date.now() - started).toBeLessThan(5_000)
    })

    it("resumes at the first block the trace API had not scanned, for every target search", async () => {
      const fixture = createFixture()
      fixture.head = 5
      fixture.transactions.set(5, [createTransferTrace(5)])
      // The searches by receiver scan block 5 only once the trace store reaches it; those by contract already have.
      let traced = 4
      fixture.tracedThrough = ({ receiver }) => (receiver != null ? traced : Number.POSITIVE_INFINITY)
      stubChain(fixture)
      setTimeout(() => (traced = 5), 60)
      const following: TimeWindow = { from: blockWindow(4, 4).from, to: new Date(Date.now() + 300), follow: true },
        found = await collect(inspector.activity(following, { targets: [TokenAccount], pollIntervalMs: 10, arrivalGraceMs: 0 }))
      expect(found.map(({ id }) => id)).toEqual([idOf(4), idOf(5)])
    })

    it("keeps reading a window the chain has passed until the trace API reaches its last block", async () => {
      const fixture = createFixture()
      fixture.transactions.set(5, [createTransferTrace(5)])
      let traced = 4
      fixture.tracedThrough = () => traced
      stubChain(fixture)
      setTimeout(() => (traced = 5), 60)
      const passed: TimeWindow = { ...blockWindow(4, 5), follow: true },
        found = await collect(
          inspector.activity(passed, { targets: [TokenAccount], pollIntervalMs: 10, arrivalGraceMs: Number.POSITIVE_INFINITY })
        )
      expect(found.map(({ id }) => id)).toEqual([idOf(4), idOf(5)])
    })

    it("waits for a block whose trace is not stored yet when reading every transaction", async () => {
      const fixture = createFixture()
      fixture.head = 5
      fixture.transactions.set(5, [createTransferTrace(5)])
      let traced = 4
      fixture.tracedThrough = () => traced
      stubChain(fixture)
      setTimeout(() => (traced = 5), 60)
      const following: TimeWindow = { from: blockWindow(4, 4).from, to: new Date(Date.now() + 300), follow: true },
        found = await collect(inspector.activity(following, { pollIntervalMs: 10, arrivalGraceMs: 0 }))
      expect(found.map(({ id }) => id)).toEqual([idOf(4), idOf(5)])
    })

    it("passes over blocks the trace API lacks although it has later ones, when reading every transaction", async () => {
      const fixture = createFixture(),
        warnUntraced = jest.spyOn(ChainInspectorWIRE, "warnUntraced")
      fixture.transactions.set(8, [createTransferTrace(8)])
      fixture.untraced = new Set([3, 5, 6, 7])
      stubChain(fixture)
      const found = await collect(inspector.activity(blockWindow(3, 9)))
      expect(found.map(({ id }) => id)).toEqual([idOf(4), idOf(8)])
      expect(warnUntraced.mock.calls).toEqual([
        [3, 3],
        [5, 7]
      ])
    })

    it("tells a block that will get its trace from one that never will", async () => {
      const fixture = createFixture(),
        warnUntraced = jest.spyOn(ChainInspectorWIRE, "warnUntraced")
      fixture.head = 7
      fixture.transactions.set(7, [createTransferTrace(7)])
      fixture.untraced = new Set([5])
      let traced = 4
      fixture.tracedThrough = () => traced
      stubChain(fixture)
      setTimeout(() => (traced = 7), 60)
      const following: TimeWindow = { from: blockWindow(4, 4).from, to: new Date(Date.now() + 300), follow: true },
        found = await collect(inspector.activity(following, { pollIntervalMs: 10, arrivalGraceMs: 0 }))
      expect(found.map(({ id }) => id)).toEqual([idOf(4), idOf(7)])
      expect(warnUntraced.mock.calls).toEqual([[5, 5]])
    })

    it("ends once the window is over although the trace API never reached its last blocks", async () => {
      const fixture = createFixture()
      fixture.tracedThrough = () => 4
      stubChain(fixture)
      expect((await collect(inspector.activity(blockWindow(3, 6)))).map(({ id }) => id)).toEqual([idOf(4)])
      expect((await collect(inspector.activity(blockWindow(3, 6), { targets: ["alice"] }))).map(({ id }) => id)).toEqual([idOf(4)])
    })

    it("fails on a block read that fails for any other reason", async () => {
      const fixture = createFixture(),
        call = stubChain(fixture),
        route = call.getMockImplementation()
      call.mockImplementation((async (args: APICallOptions) =>
        args.path === ChainInspectorWIRE.BlockTracePath ? Promise.reject(missingTrace(500)) : (route as (args: APICallOptions) => Promise<unknown>)(args)) as never)
      await expect(collect(inspector.activity(blockWindow(3, 5)))).rejects.toThrow(/HTTP 500/)
    })

    it("leaves out what runs before a window that starts in the future", async () => {
      const fixture = createFixture()
      fixture.head = 9
      fixture.transactions.set(10, [createTransferTrace(10)]).set(12, [createTransferTrace(12)])
      stubChain(fixture)
      setTimeout(() => (fixture.head = 12), 50)
      const later: TimeWindow = { from: blockWindow(12, 12).from, to: new Date(Date.now() + 300), follow: true },
        found = await collect(inspector.activity(later, { pollIntervalMs: 10, arrivalGraceMs: 0 }))
      expect(found.map(({ id }) => id)).toEqual([idOf(12)])
    })

    it("stops following when aborted", async () => {
      stubChain(createFixture())
      const controller = new AbortController(),
        window: TimeWindow = { from: blockWindow(9, 9).from, to: new Date(Date.now() + 60_000), follow: true },
        scan = collect(inspector.activity(window, { pollIntervalMs: 10, signal: controller.signal }))
      setTimeout(() => controller.abort(), 50)
      await expect(scan).resolves.toEqual([])
    })
  })

  describe("state", () => {
    it("reads every table of the contract's ABI, unwrapping key-value rows", async () => {
      stubChain(createFixture())
      expect(await inspector.state(TokenAccount)).toEqual({
        chain: ChainKind.WIRE,
        target: { address: TokenAccount, label: TokenAccount },
        block: 10,
        entries: [{ kind: StateEntryKind.table, name: "accounts", address: TokenAccount, value: [{ balance: "5.0000 WIRE" }] }]
      })
    })

    it("reports a table it cannot read, in a chosen scope", async () => {
      stubChain(createFixture())
      const [entry] = (await inspector.state(TokenAccount, { table: "stat", scope: "WIRE" })).entries
      expect(entry).toEqual({
        kind: StateEntryKind.table,
        name: "stat",
        address: "WIRE",
        error: { name: "unreadable", message: "no table stat", arguments: [] }
      })
    })

    it("refuses an account without an ABI", async () => {
      stubChain(createFixture())
      await expect(inspector.state("unknown.acct")).rejects.toThrow(/has no ABI/)
    })
  })

  describe("namespace", () => {
    it("reads a trace time as UTC unless it names a zone", () => {
      expect(ChainInspectorWIRE.blockTime("2026-12-04T18:35:00.500").getTime()).toBe(GenesisMs + 500)
      expect(ChainInspectorWIRE.blockTime("2026-12-04T18:35:00.000Z").getTime()).toBe(GenesisMs)
      expect(ChainInspectorWIRE.blockTime("2026-12-04T20:35:00.000+02:00").getTime()).toBe(GenesisMs)
    })

    it("tells a missing block trace from any other failure", () => {
      expect(ChainInspectorWIRE.isMissingTrace(missingTrace())).toBe(true)
      expect(ChainInspectorWIRE.isMissingTrace(missingTrace(500))).toBe(false)
      expect(ChainInspectorWIRE.isMissingTrace(new Error("HTTP 404"))).toBe(false)
    })

    it("groups blocks into runs of consecutive ones", () => {
      expect(ChainInspectorWIRE.consecutive([])).toEqual([])
      expect(ChainInspectorWIRE.consecutive([3, 5, 6, 7, 9])).toEqual([
        [3, 3],
        [5, 7],
        [9, 9]
      ])
    })

    it("recognizes the onblock transaction", () => {
      expect(ChainInspectorWIRE.isOnblock(onblockTrace(1))).toBe(true)
      expect(ChainInspectorWIRE.isOnblock(createTransferTrace(1))).toBe(false)
    })

    it("lists an action's fields, inherited ones first", () => {
      expect(ChainInspectorWIRE.actionFields(TokenAbi, "issue").map(field => `${field.name}:${field.type}`)).toEqual([
        "to:name",
        "quantity:asset"
      ])
      expect(ChainInspectorWIRE.actionFields(TokenAbi, "missing")).toEqual([])
    })

    it("summarizes an action's authorization, RAM, CPU and sequence", () => {
      expect(
        ChainInspectorWIRE.actionDetails({
          receiver: "a",
          account: "a",
          name: "x",
          data: "",
          account_ram_deltas: [{ account: "a", delta: -5 }]
        })
      ).toEqual([{ name: "ramDeltas", type: "bytes", value: "a -5" }])
      expect(ChainInspectorWIRE.actionDetails({ receiver: "a", account: "a", name: "x", data: "" })).toEqual([])
    })
  })
})

describe("ChainInspectorWIRE.argumentValue", () => {
  it("gives the node's bare-hex bytes the 0x prefix", () => {
    expect(ChainInspectorWIRE.argumentValue(ChainInspectorWIRE.BytesType, "0aff")).toBe("0x0aff")
  })

  it("decodes every other value as JSON", () => {
    expect(ChainInspectorWIRE.argumentValue("name", "batchop.a")).toBe("batchop.a")
    expect(ChainInspectorWIRE.argumentValue("uint64", 5)).toBe(5)
    expect(ChainInspectorWIRE.argumentValue(ChainInspectorWIRE.BytesType, null)).toBe("")
  })
})
