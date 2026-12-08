import { stripVTControlCharacters } from "node:util"

import {
  CallKind,
  createRenderDefaultOptions,
  ExplorerRenderer,
  LiqEthContract,
  ListSlots,
  OutputFormat,
  StateEntryKind,
  TransactionStatus,
  type RegisteredContract,
  type ContractState,
  type DecodedCall,
  type DecodedTransaction,
  type LiqEthCapture,
  type OppHop,
  type OppTrace
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

const Pool = "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  Sender = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  /** A 64-byte value: wider than a 32-byte word, so the text shortens it. */
  LongHex = `0x${"ab".repeat(64)}`,
  Time = new Date(2026, 11, 4, 18, 35, 7, 42)

/** A call with nothing in it but what `fields` sets. */
function createCall(fields: Partial<DecodedCall>): DecodedCall {
  return {
    kind: CallKind.call,
    to: { address: Pool, label: "SyndicationPool" },
    function: "syndicate",
    arguments: [],
    accounts: [],
    result: [],
    events: [],
    calls: [],
    details: [],
    ...fields
  }
}

/** A syndication: value, arguments (one OPP-enriched), an event, a reverted delegatecall. */
function createTransaction(): DecodedTransaction {
  return {
    chain: ChainKind.EVM,
    id: "0xabc",
    block: 12,
    time: Time,
    status: TransactionStatus.failed,
    sender: { address: Sender },
    fee: { value: 52_000_000_000_000n, symbol: "ETH", decimals: 18 },
    error: { name: "InsufficientBalance", code: "0x01", message: "execution reverted", arguments: [] },
    balanceChanges: [
      {
        account: { address: Sender },
        before: { value: 2_000_000_000n, symbol: "SOL", decimals: 9 },
        after: { value: 1_500_000_000n, symbol: "SOL", decimals: 9 }
      }
    ],
    details: [
      { name: "gasUsed", type: "gas", value: 52_000n },
      { name: "blockStatus", type: "status", value: "irreversible" }
    ],
    calls: [
      createCall({
        selector: "0x12345678",
        value: { value: 10n ** 17n, symbol: "ETH", decimals: 18 },
        arguments: [
          { name: "amount", type: "uint256", value: 5n },
          {
            name: "envelope",
            type: "bytes",
            value: LongHex,
            enrichment: { kind: "OPP envelope", value: { epoch: 7n, attestations: ["SYNDICATE_LIQ"] } }
          },
          { name: "position", type: "(uint256,address)", value: { amount: 3n, holder: Sender } }
        ],
        result: [{ name: "0", type: "bool", value: true }],
        events: [
          {
            emitter: { address: Pool, label: "SyndicationPool" },
            name: "Syndicated",
            arguments: [{ name: "amount", type: "uint256", value: 5n }]
          },
          { emitter: { address: Pool }, name: "<unknown event>", arguments: [], raw: "0x01" }
        ],
        calls: [
          createCall({
            kind: CallKind.delegatecall,
            error: {
              name: "InsufficientBalance",
              arguments: [{ name: "available", type: "uint256", value: 1n }],
              raw: "0xdeadbeef"
            }
          })
        ]
      })
    ]
  }
}

/** A contract's state: one inline view, one wide table, one failed view. */
function createState(): ContractState {
  return {
    chain: ChainKind.WIRE,
    target: { address: "sysio.token", label: "token" },
    block: 40,
    entries: [
      { kind: StateEntryKind.view, name: "epoch", value: 9n },
      {
        kind: StateEntryKind.table,
        name: "accounts",
        address: "alice",
        value: Array.from({ length: 6 }, (_unused, index) => ({ balance: `${index}.0000 WIRE`, owner: "alice".repeat(3) }))
      },
      { kind: StateEntryKind.view, name: "owner", error: { name: "Unauthorized", arguments: [] } }
    ]
  }
}

/** A Solana public key in use. */
const UsedKey = "E1B6jnLZKtUqooc8ZriNUp28qvTvbUmz5jrToGXMXaMq"

/**
 * A program account with fixed-capacity lists: an 8-slot roster using slots 0
 * and 2, a member list using slot 0, a list with every slot empty, and a list
 * with none empty.
 */
function createSlotState(): ContractState {
  const vacant = () => ({ account: "", key: ListSlots.ZeroSolanaAddress, status: 0 })
  return {
    chain: ChainKind.SVM,
    target: { address: "liqsol" },
    block: 7,
    entries: [
      {
        kind: StateEntryKind.account,
        name: "Registry",
        address: "8kGD",
        value: {
          count: 2,
          operators: [
            { account: "batchop.a", key: UsedKey, status: 3 },
            vacant(),
            { account: "batchop.b", key: UsedKey, status: 3 },
            ...Array.from({ length: 5 }, vacant)
          ],
          members: [UsedKey, ListSlots.ZeroSolanaAddress, ListSlots.ZeroSolanaAddress],
          unused: [0n, 0n, 0n],
          epochs: [1, 2]
        }
      }
    ]
  }
}

describe("ExplorerRenderer", () => {
  describe("text", () => {
    it("renders a transaction as an indented tree", () => {
      const lines = ExplorerRenderer.transaction(OutputFormat.text, createTransaction()).split("\n")
      expect(lines[0]).toBe("EVM 0xabc  block 12  2026-12-04 18:35:07.042  failed")
      expect(lines).toEqual(
        expect.arrayContaining([
          `  sender  ${Sender}`,
          "  fee  0.000052 ETH",
          "  gasUsed 52000 gas · blockStatus irreversible",
          "  error  InsufficientBalance (0x01): execution reverted",
          `  call  SyndicationPool ${Pool}  syndicate  [0x12345678]`,
          "      amount    uint256            5",
          "    value  0.1 ETH",
          "      0  bool  true",
          `      Syndicated  SyndicationPool ${Pool}`,
          "        amount  uint256  5",
          "        raw  0x01",
          `    delegatecall  SyndicationPool ${Pool}  syndicate`,
          "        available  uint256  1",
          `    ${Sender}  2.0 SOL → 1.5 SOL  (-0.5 SOL)`
        ])
      )
    })

    it("shortens long hex unless asked for full values, and nests enrichments", () => {
      const text = ExplorerRenderer.transaction(OutputFormat.text, createTransaction())
      expect(text).toContain(`envelope  bytes              ${LongHex.slice(0, 34)}…${LongHex.slice(-8)} (64 bytes)`)
      expect(text).toContain("        OPP envelope\n          epoch: 7\n          attestations: [SYNDICATE_LIQ]")
      expect(ExplorerRenderer.transaction(OutputFormat.text, createTransaction(), { fullValues: true })).toContain(LongHex)
    })

    it("renders records inline when they fit", () => {
      expect(ExplorerRenderer.transaction(OutputFormat.text, createTransaction())).toContain(
        `position  (uint256,address)  { amount: 3, holder: ${Sender} }`
      )
    })

    it("colours only when asked", () => {
      const plain = ExplorerRenderer.transaction(OutputFormat.text, createTransaction()),
        coloured = ExplorerRenderer.transaction(OutputFormat.text, createTransaction(), { color: true })
      expect(stripVTControlCharacters(plain)).toBe(plain)
      expect(coloured).not.toBe(plain)
      expect(stripVTControlCharacters(coloured)).toBe(plain)
    })

    it("renders state, nesting values too wide for one line", () => {
      const lines = ExplorerRenderer.state(OutputFormat.text, createState()).split("\n")
      expect(lines[0]).toBe("WIRE token sysio.token  block 40")
      expect(lines[1]).toBe("  view  epoch  9")
      expect(lines[2]).toBe("  table  accounts  alice")
      expect(lines[3]).toBe(`    - { balance: 0.0000 WIRE, owner: ${"alice".repeat(3)} }`)
      expect(lines.slice(-2)).toEqual(["  view  owner", "    error  Unauthorized"])
    })

    it("names a labelled argument or state value before its address", () => {
      const labelled = createTransaction(),
        [root] = labelled.calls
      labelled.calls = [
        { ...root, arguments: [{ name: "recipient", type: "address", value: Sender, label: "batchop.a" }] }
      ]
      expect(ExplorerRenderer.transaction(OutputFormat.text, labelled)).toContain(
        `      recipient  address  batchop.a ${Sender}`
      )
      const state = {
        ...createState(),
        entries: [{ kind: StateEntryKind.view, name: "owner", value: Pool, label: "SyndicationPool" }]
      }
      expect(ExplorerRenderer.state(OutputFormat.text, state).split("\n")[1]).toBe(
        `  view  owner  SyndicationPool ${Pool}`
      )
    })

    it("omits a label equal to its address", () => {
      const state = { ...createState(), target: { address: "sysio.token", label: "sysio.token" }, entries: [] }
      expect(ExplorerRenderer.state(OutputFormat.text, state)).toBe("WIRE sysio.token  block 40")
    })

    it("prints a state list's used slots, each with its position, and counts the empty ones", () => {
      expect(ExplorerRenderer.state(OutputFormat.text, createSlotState()).split("\n")).toEqual([
        "SVM liqsol  block 7",
        "  account  Registry  8kGD",
        "    count: 2",
        "    operators:",
        `      - #0 { account: batchop.a, key: ${UsedKey}, status: 3 }`,
        `      - #2 { account: batchop.b, key: ${UsedKey}, status: 3 }`,
        "      (6 empty slots)",
        `    members: [#0 ${UsedKey}, 2 empty slots]`,
        "    unused: [3 empty slots]",
        "    epochs: [1, 2]"
      ])
    })

    it("prints every slot when asked for empty slots", () => {
      const lines = ExplorerRenderer.state(OutputFormat.text, createSlotState(), { emptySlots: true }).split("\n")
      expect(lines.filter(line => line.includes("account: "))).toHaveLength(8)
      expect(lines).toContain(`      - { account: , key: ${ListSlots.ZeroSolanaAddress}, status: 0 }`)
      expect(lines.slice(lines.indexOf("    members:") + 1, lines.indexOf("    members:") + 4)).toEqual([
        `      - ${UsedKey}`,
        `      - ${ListSlots.ZeroSolanaAddress}`,
        `      - ${ListSlots.ZeroSolanaAddress}`
      ])
      expect(lines).toContain("    unused: [0, 0, 0]")
      expect(lines.join("\n")).not.toContain("empty slot")
    })

    it("prints every element of a transaction's lists", () => {
      const transaction = createTransaction(),
        [root] = transaction.calls
      transaction.calls = [{ ...root, arguments: [{ name: "amounts", type: "uint256[]", value: [0n, 0n, 5n] }] }]
      expect(ExplorerRenderer.transaction(OutputFormat.text, transaction)).toContain("      amounts  uint256[]  [0, 0, 5]")
    })
  })

  describe("json", () => {
    it("writes bigints as strings and the chain by name", () => {
      const parsed = JSON.parse(ExplorerRenderer.transaction(OutputFormat.json, createTransaction()))
      expect(parsed.chain).toBe("EVM")
      expect(parsed.fee).toEqual({ value: "52000000000000", symbol: "ETH", decimals: 18 })
      expect(parsed.calls[0].arguments[0].value).toBe("5")
      expect(parsed.time).toBe(Time.toISOString())
    })

    it("carries a value's label beside it", () => {
      const state = {
          ...createState(),
          entries: [{ kind: StateEntryKind.view, name: "owner", value: Pool, label: "SyndicationPool" }]
        },
        parsed = JSON.parse(ExplorerRenderer.state(OutputFormat.json, state))
      expect(parsed.entries[0]).toEqual({ kind: "view", name: "owner", value: Pool, label: "SyndicationPool" })
    })

    it("keeps every slot of a state's lists", () => {
      const parsed = JSON.parse(ExplorerRenderer.state(OutputFormat.json, createSlotState()))
      expect(parsed.entries[0].value.operators).toHaveLength(8)
      expect(parsed.entries[0].value.unused).toEqual(["0", "0", "0"])
    })

    it("indents unless asked for one line", () => {
      expect(ExplorerRenderer.state(OutputFormat.json, createState()).split("\n").length).toBeGreaterThan(1)
      const line = ExplorerRenderer.state(OutputFormat.json, createState(), { pretty: false })
      expect(line.split("\n")).toHaveLength(1)
      expect(JSON.parse(line).entries[0]).toEqual({ kind: "view", name: "epoch", value: "9" })
    })
  })

  describe("contracts", () => {
    const contracts: RegisteredContract[] = [
      {
        chain: ChainKind.EVM,
        label: "LiqEthToken",
        address: Pool,
        aliases: ["LiqEthTokenV4"],
        interfaceName: "LiqEthTokenV4",
        implementation: Sender
      },
      { chain: ChainKind.EVM, label: "Lib", address: Sender, aliases: [] },
      { chain: ChainKind.WIRE, label: "sysio.msgch", address: "sysio.msgch", aliases: ["msgch"], interfaceSource: "node" }
    ]

    it("lists each chain's contracts in aligned columns", () => {
      expect(ExplorerRenderer.contracts(OutputFormat.text, contracts).split("\n")).toEqual([
        "EVM  2 contracts",
        `  LiqEthToken  ${Pool}  LiqEthTokenV4  proxy of ${Sender}  also LiqEthTokenV4`,
        `  Lib          ${Sender}  no interface`,
        "WIRE  1 contracts",
        "  sysio.msgch  node  also msgch"
      ])
    })

    it("writes JSON with the chain by name", () => {
      const parsed = JSON.parse(ExplorerRenderer.contracts(OutputFormat.json, contracts))
      expect(parsed.map(({ chain }: RegisteredContract) => chain)).toEqual(["EVM", "EVM", "WIRE"])
      expect(parsed[0].implementation).toBe(Sender)
    })
  })

  describe("trace", () => {
    const Checksum = "0123456789abcdef",
      EnvelopeTime = new Date(2026, 11, 4, 18, 36, 0, 0)

    /** A successful transaction `id` on `chain` with `calls` calls, one second after {@link Time} per block. */
    function createSimpleTransaction(chain: ChainKind, id: string, block: number, calls: DecodedCall[]): DecodedTransaction {
      return {
        chain,
        id,
        block,
        time: new Date(Time.getTime() + block * 1_000),
        status: TransactionStatus.success,
        sender: { address: Sender },
        calls,
        balanceChanges: [],
        details: []
      }
    }

    /** A hop over the fixture envelope. */
    function createHop(fields: Partial<OppHop> = {}): OppHop {
      return {
        depth: 1,
        envelope: {
          checksum: Checksum,
          epochIndex: 2,
          from: ChainKind.WIRE,
          to: ChainKind.EVM,
          time: EnvelopeTime,
          attestations: ["SYNDICATE_LIQ", "OPERATORS"],
          batchOperators: ["batchop1", "batchop2"],
          stored: true
        },
        deliveries: [],
        dispatches: [],
        ...fields
      }
    }

    /** The origin, a hop with two deliveries and a dispatch, and a payload not followed. */
    function createTrace(): OppTrace {
      const busy = createSimpleTransaction(ChainKind.EVM, "0xbusy", 3, [createCall({ function: "epochIn", calls: [createCall({})] })]),
        quiet = createSimpleTransaction(ChainKind.EVM, "0xquiet", 2, [createCall({ function: "epochIn" })])
      return {
        origin: createTransaction(),
        hops: [
          createHop({
            deliveries: [quiet, busy],
            dispatches: [createSimpleTransaction(ChainKind.EVM, "0xdispatch", 4, [createCall({ function: "dispatch" })])]
          })
        ],
        unresolved: [
          { depth: 1, transaction: "0xabc", member: "sysio.msgch::queueout", payload: "SYNDICATE_LIQ", reason: "no envelope" }
        ]
      }
    }

    it("renders the origin, then each hop's envelope, its fullest delivery, the others in a line, and its dispatches", () => {
      const text = ExplorerRenderer.trace(OutputFormat.text, createTrace()),
        lines = text.split("\n")
      expect(text.startsWith(ExplorerRenderer.transaction(OutputFormat.text, createTransaction()))).toBe(true)
      expect(lines).toEqual(
        expect.arrayContaining([
          `hop 1  OPP envelope  epoch 2  WIRE → EVM  ${Checksum}  2026-12-04 18:36:00.000`,
          "  attestations  SYNDICATE_LIQ, OPERATORS",
          "  batch operators  batchop1, batchop2",
          "  delivered by 2 transactions on EVM",
          "    EVM 0xbusy  block 3  2026-12-04 18:35:10.042  success",
          `    also  0xquiet  block 2  2026-12-04 18:35:09.042  ${Sender}  success`,
          "  dispatched by 1 transaction on EVM",
          "    EVM 0xdispatch  block 4  2026-12-04 18:35:11.042  success",
          "not followed",
          "  hop 1  0xabc  sysio.msgch::queueout  SYNDICATE_LIQ: no envelope"
        ])
      )
      expect(lines.indexOf("    EVM 0xbusy  block 3  2026-12-04 18:35:10.042  success")).toBeLessThan(
        lines.findIndex(line => line.startsWith("    also"))
      )
    })

    it("says when the store lacks the envelope and when no delivery was found", () => {
      const hop = createHop({ envelope: { ...createHop().envelope, stored: false, batchOperators: [], attestations: [] } }),
        lines = ExplorerRenderer.trace(OutputFormat.text, { origin: createTransaction(), hops: [hop], unresolved: [] }).split("\n")
      expect(lines).toEqual(
        expect.arrayContaining(["  attestations  none", "  not in the cluster's OPP store", "  no delivery found"])
      )
      expect(lines).not.toContain("not followed")
    })

    it("writes JSON with every chain by name", () => {
      const parsed = JSON.parse(ExplorerRenderer.trace(OutputFormat.json, createTrace()))
      expect(parsed.origin.chain).toBe("EVM")
      expect(parsed.hops[0].envelope).toMatchObject({ from: "WIRE", to: "EVM", checksum: Checksum, time: EnvelopeTime.toISOString() })
      expect(parsed.hops[0].deliveries.map(({ chain, id }: DecodedTransaction) => [chain, id])).toEqual([
        ["EVM", "0xquiet"],
        ["EVM", "0xbusy"]
      ])
      expect(parsed.hops[0].dispatches[0].chain).toBe("EVM")
      expect(parsed.unresolved[0].reason).toBe("no envelope")
    })
  })

  it("defaults to plain, shortened, used-slot, indented output", () => {
    expect(createRenderDefaultOptions()).toEqual({ color: false, fullValues: false, emptySlots: false, pretty: true })
  })

  describe("capture", () => {
    const manifest: LiqEthCapture.Manifest = {
      network: "hoodi-bdj4",
      chainId: 560_048,
      rpc: "ethereum-hoodi-rpc.publicnode.com",
      beacon: ["lodestar.dev.wire-dev.com"],
      block: 4_173_282,
      blockTime: "2026-12-08T18:00:00.000Z",
      finalizedBlock: 4_173_221,
      deployBlock: 3_780_844,
      capturedAt: "2026-12-08T18:00:05.000Z",
      contracts: [
        { contract: LiqEthContract.KeyBondManager, address: "0x0A93e95F22D493FA3eC9f19B9767bF384291c5EA", interfaceName: "KeyBondManagerV3", version: 3 },
        { contract: LiqEthContract.YieldOracle, address: "0x7C6BbFf61ffF4C7e9B00A4D08fd2487aA6E8D143", interfaceName: "YieldOracleV2", version: 2 }
      ],
      counts: {
        views: 154,
        viewErrors: 9,
        calls: 221,
        callErrors: 11,
        events: 260,
        unknownEvents: 0,
        transactions: 155,
        transactionErrors: 0,
        pendingKeys: 0,
        validators: 3,
        keys: 3,
        operators: 2,
        beaconRecords: 8
      },
      skippedCalls: ["KeyBondManager.retiredPubkeys/1"],
      beaconErrors: []
    }

    it("prints the block, the contracts with their versions, and what was captured", () => {
      expect(ExplorerRenderer.capture(OutputFormat.text, manifest).split("\n")).toEqual([
        "hoodi-bdj4  block 4173282  2026-12-08T18:00:00.000Z",
        "  finalized 4173221 · events from block 3780844 · rpc ethereum-hoodi-rpc.publicnode.com · beacon lodestar.dev.wire-dev.com",
        "  contracts",
        "    KeyBondManager  0x0A93e95F22D493FA3eC9f19B9767bF384291c5EA  KeyBondManagerV3",
        "    YieldOracle     0x7C6BbFf61ffF4C7e9B00A4D08fd2487aA6E8D143  YieldOracleV2",
        "  captured",
        "    views 154 (9 reverted) · calls 221 (11 reverted) · events 260 · transactions 155",
        "    validators 3 · keys 3 · pending keys 0 · operators 2 · beacon records 8",
        "  skipped (not in these versions): KeyBondManager.retiredPubkeys/1"
      ])
    })

    it("names a missing beacon node and each beacon read that failed", () => {
      const text = ExplorerRenderer.capture(OutputFormat.text, { ...manifest, beacon: [], beaconErrors: ["genesis.json: beacon unavailable"] })
      expect(text).toContain("beacon none")
      expect(text).toContain("beacon not read: genesis.json: beacon unavailable")
    })

    it("prints the manifest as JSON", () => {
      expect(JSON.parse(ExplorerRenderer.capture(OutputFormat.json, manifest))).toEqual(manifest)
    })
  })
})
