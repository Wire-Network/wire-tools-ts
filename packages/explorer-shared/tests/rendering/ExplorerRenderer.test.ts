import { stripVTControlCharacters } from "node:util"

import {
  BeaconBalanceSource,
  CallKind,
  createRenderDefaultOptions,
  ExplorerRenderer,
  LiqEthContract,
  ListSlots,
  OutputFormat,
  StakingBalanceRecordOutcome,
  StakingBalanceRecordReason,
  StakingEarningsBasis,
  StakingExitKind,
  StakingBondState,
  StakingReopenReason,
  StakingRoundState,
  StakingSubmittalState,
  StakingSubmittalWindow,
  StakingTopUpState,
  StakingYieldWindow,
  StakingWithdrawalState,
  StakingOperatorVerdict,
  StakingValidator,
  StakingValidatorStage,
  StateEntryKind,
  TransactionStatus,
  type RegisteredContract,
  type ContractState,
  type DecodedCall,
  type DecodedTransaction,
  type LiqEthCapture,
  type StakingBalanceRecord,
  type StakingFlows,
  type StakingRound,
  type StakingSubmittal,
  type StakingSummary,
  type StakingValidatorDetail,
  type StakingYield,
  type StakingOperator,
  type StakingSource,
  type OppHop,
  type OppTrace
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { omit } from "lodash"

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

    it("says so when the node does not know when a transaction ran", () => {
      const undated = omit(createTransaction(), "time")
      expect(ExplorerRenderer.transaction(OutputFormat.text, undated).split("\n")[0]).toBe("EVM 0xabc  block 12  unknown time  failed")
      expect(JSON.parse(ExplorerRenderer.transaction(OutputFormat.json, undated))).not.toHaveProperty("time")
    })

    it("shortens long hex unless asked for full values, and nests enrichments", () => {
      const text = ExplorerRenderer.transaction(OutputFormat.text, createTransaction())
      expect(text).toContain(`envelope  bytes              ${LongHex.slice(0, 34)}…${LongHex.slice(-8)} (64 bytes)`)
      expect(text).toContain("        OPP envelope\n          epoch: 7\n          attestations: [SYNDICATE_LIQ]")
      expect(ExplorerRenderer.transaction(OutputFormat.text, createTransaction(), { fullValues: true })).toContain(LongHex)
    })

    it("escapes the control characters of chain data, so it cannot forge what a terminal shows, colours on or off", () => {
      const transaction = createTransaction()
      transaction.calls = [createCall({ arguments: [{ name: "memo\x1b[1m", type: "string", value: "paid\x1b[2K\r\nWIRE forged\u202e" }] })]
      ;[true, false].forEach(color => {
        const text = stripVTControlCharacters(ExplorerRenderer.transaction(OutputFormat.text, transaction, { color }))
        expect(text).toContain("memo\\u001b[1m")
        expect(text).toContain("paid\\u001b[2K\\r\\nWIRE forged\\u202e")
        expect(text).not.toMatch(/[^\P{Cc}\n]|\p{Bidi_Control}/u)
        expect(text.split("\n").some(line => line.startsWith("WIRE forged"))).toBe(false)
      })
      expect(transaction.calls[0].arguments[0].name).toBe("memo\x1b[1m")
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

    it("escapes every control character, keeping the value", () => {
      const transaction = { ...createTransaction(), id: "a\x1b[2J\x7f\x9b31m\u202e\n" },
        json = ExplorerRenderer.transaction(OutputFormat.json, transaction)
      expect(json).toContain("a\\u001b[2J\\u007f\\u009b31m\\u202e\\n")
      expect(JSON.parse(json).id).toBe(transaction.id)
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

    it("says so when the node does not know when a delivery ran", () => {
      const undated = omit(createTransaction(), "time"),
        hop = createHop({ deliveries: [undated, { ...undated, id: "0xquiet", calls: [] }] })
      expect(ExplorerRenderer.trace(OutputFormat.text, { origin: undated, hops: [hop], unresolved: [] })).toContain(
        `also  0xquiet  block 12  unknown time  ${Sender}  failed`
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
      beaconErrors: [],
      files: ["contracts.json"]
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

  describe("staking", () => {
    const Deployer = "0x8950f8c02FC146068F05C795B6Bc313A90290800",
      X = "0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8",
      Ether = 10n ** 18n,
      ReadTime = new Date(2026, 11, 8, 12, 39, 36),
      Source: StakingSource = {
        chain: ChainKind.EVM,
        network: "hoodi-bdj5",
        block: 4_173_675,
        time: ReadTime,
        beacon: { nodes: ["lodestar.dev.wire-dev.com", "ethereum-hoodi-beacon-api.publicnode.com"], read: true }
      },
      Validators: StakingValidator[] = [
        {
          chain: ChainKind.EVM,
          stage: StakingValidatorStage.deposited,
          id: "0x01",
          pubkey: `0xae184f6217${"00".repeat(41)}a93a`,
          operator: { address: Deployer, label: "deployer" },
          indexRecorded: false,
          depositedAt: new Date(2026, 11, 8, 12, 22, 5),
          queue: {
            queue: StakingValidator.Queue.beacon,
            position: 13_312,
            length: 13_314,
            ahead: { value: 2_713_203n * Ether, symbol: "ETH", decimals: 18 },
            earliestAt: new Date(2027, 0, 24, 9, 0)
          }
        },
        {
          chain: ChainKind.EVM,
          stage: StakingValidatorStage.deposited,
          id: "0x02",
          pubkey: `0xa31da8351d${"00".repeat(41)}9183`,
          operator: { address: X },
          indexRecorded: false
        },
        {
          chain: ChainKind.EVM,
          stage: StakingValidatorStage.active,
          id: "0x03",
          pubkey: `0xaf74b7b6a6${"00".repeat(41)}50e2`,
          operator: { address: Deployer, label: "deployer" },
          index: 1_657_045n,
          indexRecorded: true,
          depositedAt: new Date(2026, 9, 12, 17, 11),
          beacon: {
            status: "active_ongoing" as StakingValidator.Beacon["status"],
            balance: { value: 32_082_800_000n * 10n ** 9n, symbol: "ETH", decimals: 18 },
            effectiveBalance: { value: 32n * Ether, symbol: "ETH", decimals: 18 },
            slashed: false
          }
        }
      ],
      liqEth = (value: bigint) => ({ value, symbol: "liqETH", decimals: 18 }),
      Operators: StakingOperator[] = [
        {
          chain: ChainKind.EVM,
          operator: { address: X, label: "X" },
          bond: liqEth(96n * Ether),
          reserved: liqEth(32n * Ether),
          spareKeys: 2,
          penalties: liqEth(0n),
          depositFees: liqEth(0n),
          keys: { [StakingValidatorStage.deposited]: 1 },
          canAddKey: true,
          verdict: StakingOperatorVerdict.spare
        },
        {
          chain: ChainKind.EVM,
          operator: { address: Deployer },
          bond: liqEth(128_166_500_000_000_000_000n),
          reserved: liqEth(128n * Ether),
          spareKeys: 0,
          penalties: liqEth(Ether / 2n),
          depositFees: liqEth(0n),
          keys: {},
          canAddKey: false,
          verdict: StakingOperatorVerdict.unreadable,
          error: "Panic"
        }
      ]

    describe("validators", () => {
      it("prints the source, the count by stage and a table: queue places, beacon columns, and a deposit the beacon chain does not hold", () => {
        expect(ExplorerRenderer.validators(OutputFormat.text, { ...Source, validators: Validators }).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  3 validators: 2 deposited · 1 active",
          "  STAGE        INDEX  OPERATOR                                    PUBKEY             DEPOSITED         QUEUE                                                         BEACON STATUS   BALANCE (ETH)  EFFECTIVE (ETH)",
          "  deposited        -  deployer                                    0xae184f6217…a93a  2026-12-08 12:22  beacon 13312/13314 · 2713203 ETH ahead · earliest 2027-01-24  -                           -                -",
          "  deposited        -  0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8  0xa31da8351d…9183                    not on the beacon chain or in its deposit queue               -                           -                -",
          "  active     1657045  deployer                                    0xaf74b7b6a6…50e2  2026-10-12 17:11                                                                active_ongoing        32.0828          32.0000"
        ])
      })

      it("leaves out the beacon columns, and the empty ones, when no beacon node was read, saying why", () => {
        const text = ExplorerRenderer.validators(OutputFormat.text, {
          ...Source,
          beacon: { nodes: ["lodestar.dev.wire-dev.com"], read: false, error: "no beacon node answers" },
          validators: [Validators[1]]
        })
        expect(text.split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon not read: no beacon node answers",
          "  1 validator: 1 deposited",
          "  STAGE      INDEX  OPERATOR                                    PUBKEY",
          "  deposited      -  0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8  0xa31da8351d…9183"
        ])
      })

      it("says when there are no validators or no beacon node, and prints a whole key with full values", () => {
        expect(ExplorerRenderer.validators(OutputFormat.text, { ...Source, beacon: { nodes: [], read: false }, validators: [] })).toBe(
          ["hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon none", "  no validators"].join("\n")
        )
        expect(ExplorerRenderer.validators(OutputFormat.text, { ...Source, validators: [Validators[2]] }, { fullValues: true })).toContain(
          Validators[2].pubkey
        )
      })

      it("colours the stage and the header line on a terminal", () => {
        const text = ExplorerRenderer.validators(OutputFormat.text, { ...Source, validators: Validators }, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the list as JSON, chains by name and numbers as strings", () => {
        const json = JSON.parse(ExplorerRenderer.validators(OutputFormat.json, { ...Source, validators: [Validators[2]] }))
        expect(json).toMatchObject({
          chain: "EVM",
          network: "hoodi-bdj5",
          block: 4_173_675,
          validators: [{ chain: "EVM", stage: "active", index: "1657045", beacon: { balance: { value: "32082800000000000000" } } }]
        })
      })
    })

    describe("operators", () => {
      it("prints the source, how many can add a key, and a table with the token's symbol, addresses beside labels, and penalties when any", () => {
        expect(ExplorerRenderer.operators(OutputFormat.text, { ...Source, operators: Operators }).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  2 operators · 1 can add a key",
          "  OPERATOR                                    ADDRESS                                     BOND (liqETH)  RESERVED (liqETH)  SPARE KEYS  PENALTIES (liqETH)  KEYS         CAN ADD A KEY",
          "  X                                           0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8        96.0000            32.0000           2                      1 deposited  yes: 2 keys",
          "  0x8950f8c02FC146068F05C795B6Bc313A90290800                                                   128.1665           128.0000           0              0.5000  none         no: capacity unreadable (Panic)"
        ])
      })

      it("says when there are no operators", () => {
        expect(ExplorerRenderer.operators(OutputFormat.text, { ...Source, operators: [] }).split("\n")[1]).toBe("  no operators")
      })

      it("prints the list as JSON", () => {
        expect(JSON.parse(ExplorerRenderer.operators(OutputFormat.json, { ...Source, operators: [Operators[0]] }))).toMatchObject({
          chain: "EVM",
          operators: [{ chain: "EVM", canAddKey: true, verdict: "spare", bond: { value: "96000000000000000000", symbol: "liqETH" } }]
        })
      })
    })

    describe("balances", () => {
      const SnapshotsPath = "/home/tester/dev/testing/yield_snapshots-bdj5",
        Records: StakingBalanceRecord[] = [
          {
            slot: 4_545_470,
            time: new Date(2026, 11, 8, 12, 4, 0),
            reason: StakingBalanceRecordReason.snapshot,
            validators: 3,
            stored: 3,
            from: `${SnapshotsPath}/snapshot_1796759040.json`,
            outcome: StakingBalanceRecordOutcome.stored,
            detail: `round 1796759040, won by ${Deployer}`
          },
          {
            slot: 4_546_000,
            time: new Date(2026, 11, 8, 13, 50, 0),
            reason: StakingBalanceRecordReason.lastRound,
            validators: 3,
            stored: 0,
            outcome: StakingBalanceRecordOutcome.unavailable,
            detail: "older than the finalized slot 4546100, the oldest state beacon nodes serve; 3 balance(s) missing"
          },
          {
            slot: 4_546_100,
            time: new Date(2026, 11, 8, 14, 10, 0),
            reason: StakingBalanceRecordReason.finalizedEpoch,
            validators: 3,
            stored: 3,
            from: "lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
            outcome: StakingBalanceRecordOutcome.stored
          },
          {
            slot: 4_546_150,
            time: new Date(2026, 11, 8, 14, 20, 0),
            reason: StakingBalanceRecordReason.openRound,
            validators: 3,
            stored: 0,
            outcome: StakingBalanceRecordOutcome.notFinalized,
            detail: "the finalized slot is 4546100"
          }
        ],
        Run: StakingBalanceRecord.List = { ...Source, validators: 3, records: Records, snapshots: { path: SnapshotsPath, files: 13, unreadable: 1 } }

      it("prints the source, the validators and balances stored, the snapshot directory, and one row per slot", () => {
        expect(ExplorerRenderer.balances(OutputFormat.text, Run).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  3 validators · 6 balance(s) stored",
          `  snapshots ${SnapshotsPath}: 13 files · 1 unreadable`,
          "     SLOT  TIME              WANTED AS            OUTCOME            STORED  FROM                      DETAIL",
          `  4545470  2026-12-08 12:04  crank snapshot       stored                3/3  snapshot_1796759040.json  round 1796759040, won by ${Deployer}`,
          "  4546000  2026-12-08 13:50  last round's target  unavailable           0/3                            older than the finalized slot 4546100, the oldest state beacon nodes serve; 3 balance(s) missing",
          "  4546100  2026-12-08 14:10  finalized epoch      stored                3/3",
          "  4546150  2026-12-08 14:20  open round's target  not finalized yet     0/3                            the finalized slot is 4546100"
        ])
      })

      it("says how many of the last day's epochs no run stored, and nothing when none was missed", () => {
        const missed = [new Date(2026, 11, 8, 9, 0, 0), new Date(2026, 11, 8, 11, 34, 24)].map((time, position) => ({ slot: 4_545_000 + position, time })),
          lines = (recent: StakingBalanceRecord.RecentEpochs) => ExplorerRenderer.balances(OutputFormat.text, { ...Run, recent }).split("\n")
        expect(lines({ epochs: 225, missed })[3]).toBe("  2 of the last 225 epochs not stored, the newest 2026-12-08 11:34")
        expect(lines({ epochs: 1, missed: missed.slice(0, 1) })[3]).toBe("  1 of the last 1 epoch not stored, the newest 2026-12-08 09:00")
        expect(lines({ epochs: 225, missed: [] }).some(line => line.includes("not stored"))).toBe(false)
      })

      it("says when nothing was wanted, and leaves the snapshot line out without a directory", () => {
        expect(ExplorerRenderer.balances(OutputFormat.text, { ...Source, validators: 0, records: [] }).split("\n").slice(1)).toEqual([
          "  0 validators · 0 balance(s) stored",
          "  nothing to record"
        ])
      })

      it("prints the run as JSON", () => {
        expect(JSON.parse(ExplorerRenderer.balances(OutputFormat.json, Run))).toMatchObject({
          chain: "EVM",
          validators: 3,
          snapshots: { files: 13, unreadable: 1 },
          records: [{ slot: 4_545_470, reason: "snapshot", outcome: "stored", time: Records[0].time.toISOString() }, {}, {}, {}]
        })
      })
    })

    describe("flows", () => {
      const Amount = (wei: bigint) => ({ value: wei, symbol: "ETH", decimals: 18 }),
        Flows: StakingFlows = {
          ...Source,
          incoming: {
            depositReserve: Amount(32n * Ether),
            stakeBuffer: Amount(6_003_460_613n * 10n ** 9n),
            depositAmount: Amount(32n * Ether),
            pendingKeys: 1,
            fundableKeys: 1,
            inFlight: [Validators[0]],
            inFlightAmount: Amount(32n * Ether)
          },
          outgoing: {
            topUps: [
              {
                validator: { pubkey: Validators[2].pubkey, index: 1_657_045n },
                amount: Amount(Ether),
                time: new Date(2026, 11, 8, 10, 0),
                transaction: `0x598612fa2b${"00".repeat(27)}9d5e`,
                state: StakingTopUpState.landed
              }
            ],
            exitRequests: [
              {
                validator: { pubkey: `0xb1e9d64bbf${"00".repeat(41)}50dd` },
                kind: StakingExitKind.full,
                time: new Date(2026, 8, 30, 22, 52),
                transaction: `0x0123456789${"00".repeat(27)}abcd`
              },
              {
                validator: { pubkey: Validators[2].pubkey, index: 1_657_045n },
                kind: StakingExitKind.partial,
                amount: Amount(Ether / 2n),
                time: new Date(2026, 11, 8, 11, 0),
                transaction: `0x0abcdef012${"00".repeat(27)}ef01`
              }
            ],
            partialRequested: Amount(Ether / 2n),
            exiting: [],
            received: Amount(32_003_460_613n * 10n ** 9n),
            unswept: Amount(0n),
            withdrawals: {
              requests: [
                { id: 2n, owner: { address: Deployer, label: "deployer" }, amount: Amount(Ether), readyAt: new Date(2026, 11, 8, 9, 0), state: StakingWithdrawalState.claimable },
                { id: 3n, owner: { address: X }, amount: Amount(2n * Ether), readyAt: new Date(2026, 11, 18, 9, 0), state: StakingWithdrawalState.waiting }
              ],
              claimed: 1,
              covered: Amount(Ether),
              needed: Amount(2n * Ether)
            }
          }
        }

      it("prints the funds coming in and going out, each section's labels aligned, with a table under each list", () => {
        expect(ExplorerRenderer.flows(OutputFormat.text, Flows).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  funds coming in",
          "    deposit reserve                 32.0000 ETH · 1 of 1 waiting key can be deposited now (32.0000 ETH each)",
          "    stake buffer                    6.0035 ETH · top-ups draw on it",
          "    on the way to the beacon chain  1 validator · 32.0000 ETH",
          "      STAGE      INDEX  OPERATOR  PUBKEY             DEPOSITED         QUEUE                                                         BEACON STATUS  BALANCE (ETH)  EFFECTIVE (ETH)",
          "      deposited      -  deployer  0xae184f6217…a93a  2026-12-08 12:22  beacon 13312/13314 · 2713203 ETH ahead · earliest 2027-01-24  -                          -                -",
          "  funds going out",
          "    top-ups                                    1 top-up · 1.0000 ETH",
          "      TIME              VALIDATOR  AMOUNT (ETH)  STATE   TRANSACTION",
          "      2026-12-08 10:00    1657045        1.0000  landed  0x598612fa2b…9d5e",
          "    exit requests                              2 requests",
          "      TIME                      VALIDATOR  KIND       AMOUNT (ETH)  TRANSACTION",
          "      2026-09-30 22:52  0xb1e9d64bbf…50dd  full exit                0x0123456789…abcd",
          "      2026-12-08 11:00            1657045  partial          0.5000  0x0abcdef012…ef01",
          "    partial exits requested, not yet received  0.5000 ETH",
          "    leaving the beacon chain                   0 validators",
          "    received from the beacon chain             32.0035 ETH",
          "    landed, not yet swept                      0.0000 ETH",
          "    withdrawal requests                        2 unclaimed · 1 claimed · covered 1.0000 ETH · still needed 2.0000 ETH",
          "      ID  OWNER                                       AMOUNT (ETH)  READY             STATE",
          "       2  deployer                                          1.0000  2026-12-08 09:00  claimable",
          "       3  0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8        2.0000  2026-12-18 09:00  waiting"
        ])
      })

      it("prints no table for an empty list, and leaves out the partial-exit ETH a deployment does not count", () => {
        const { partialRequested: _partialRequested, ...outgoing } = Flows.outgoing,
          text = ExplorerRenderer.flows(OutputFormat.text, {
            ...Flows,
            incoming: { ...Flows.incoming, inFlight: [], inFlightAmount: Amount(0n) },
            outgoing: { ...outgoing, topUps: [], exitRequests: [], withdrawals: { ...Flows.outgoing.withdrawals, requests: [] } }
          })
        expect(text.split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  funds coming in",
          "    deposit reserve                 32.0000 ETH · 1 of 1 waiting key can be deposited now (32.0000 ETH each)",
          "    stake buffer                    6.0035 ETH · top-ups draw on it",
          "    on the way to the beacon chain  0 validators · 0.0000 ETH",
          "  funds going out",
          "    top-ups                         0 top-ups · 0.0000 ETH",
          "    exit requests                   0 requests",
          "    leaving the beacon chain        0 validators",
          "    received from the beacon chain  32.0035 ETH",
          "    landed, not yet swept           0.0000 ETH",
          "    withdrawal requests             0 unclaimed · 1 claimed · covered 1.0000 ETH · still needed 2.0000 ETH"
        ])
      })

      it("colours the states on a terminal", () => {
        const text = ExplorerRenderer.flows(OutputFormat.text, Flows, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the flows as JSON, chains by name and numbers as strings", () => {
        expect(JSON.parse(ExplorerRenderer.flows(OutputFormat.json, Flows))).toMatchObject({
          chain: "EVM",
          incoming: { fundableKeys: 1, inFlight: [{ chain: "EVM", stage: "deposited" }], depositReserve: { value: String(32n * Ether) } },
          outgoing: { topUps: [{ state: "landed", validator: { index: "1657045" } }], withdrawals: { claimed: 1, requests: [{ id: "2" }, { id: "3" }] } }
        })
      })
    })

    describe("rounds", () => {
      const Gwei = 10n ** 9n,
        Amount = (wei: bigint) => ({ value: wei, symbol: "ETH", decimals: 18 }),
        Rounds: StakingRound.List = {
          ...Source,
          finalized: 13,
          rounds: [
            {
              target: new Date(2026, 10, 11, 20, 27, 36),
              slot: 4_353_088n,
              state: StakingRoundState.finalized,
              submissions: [
                { submitter: { address: Deployer, label: "deployer" }, time: new Date(2026, 10, 11, 20, 40), transaction: "0x01", disproved: false },
                { submitter: { address: X, label: "X" }, time: new Date(2026, 10, 11, 20, 40), transaction: "0x02", disproved: true }
              ],
              winner: { address: Deployer, label: "deployer" },
              finalizedAt: new Date(2026, 10, 11, 20, 53),
              transaction: "0x03",
              yield: Amount(581_420n * Gwei),
              index: 1_001_734_870_656_250_000_000_000_000n,
              periodSeconds: 10_368,
              stake: Amount(96_165_966_163n * Gwei),
              earnings: [
                {
                  validator: { pubkey: Validators[2].pubkey, index: 1_657_045n },
                  before: Amount(32_039_484_923n * Gwei),
                  basis: StakingEarningsBasis.recorded,
                  after: Amount(32_039_680_301n * Gwei),
                  change: Amount(195_378n * Gwei),
                  topUps: Amount(0n),
                  withdrawals: Amount(0n),
                  earned: Amount(195_378n * Gwei),
                  oracle: Amount(50_195_378n * Gwei)
                },
                {
                  validator: { pubkey: Validators[0].pubkey, index: 1_700_000n },
                  before: Amount(32n * Ether),
                  basis: StakingEarningsBasis.deposit,
                  after: Amount(32_000_100_000n * Gwei),
                  change: Amount(100_000n * Gwei),
                  topUps: Amount(0n),
                  withdrawals: Amount(0n),
                  earned: Amount(100_000n * Gwei)
                },
                {
                  validator: { pubkey: Validators[1].pubkey, index: 1_700_001n },
                  topUps: Amount(0n),
                  withdrawals: Amount(0n),
                  missing: "no balance recorded at slot 4352224"
                }
              ]
            },
            {
              target: new Date(2026, 11, 8, 12, 4),
              slot: 4_545_470n,
              state: StakingRoundState.open,
              submissions: [{ submitter: { address: Deployer, label: "deployer" }, time: new Date(2026, 11, 8, 12, 20), transaction: "0x04", disproved: false }],
              periodSeconds: 2_308_584
            }
          ]
        }

      it("prints the count, a rounds table (disproved reports, days for a long period), and the listed rounds' earnings with notes and the differing oracle figure", () => {
        expect(ExplorerRenderer.rounds(OutputFormat.text, Rounds).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  13 rounds finalized · showing 2 · 1 open",
          "  TARGET               SLOT  STATE      REPORTS          WINNER    YIELD (ETH)  STAKE (ETH)  PERIOD        INDEX  FINALIZED",
          "  2026-11-11 20:27  4353088  finalized  2 · 1 disproved  deployer     0.000581    96.165966   2.9 h  1.001734871  2026-11-11 20:53",
          "  2026-12-08 12:04  4545470  open       1                                                    26.7 d",
          "  earnings in the round of 2026-11-11 20:27 (slot 4353088)",
          "    VALIDATOR  BEFORE (ETH)  AFTER (ETH)  CHANGE (ETH)  TOP-UPS (ETH)  WITHDRAWALS (ETH)  EARNED (ETH)  ORACLE (ETH)  NOTE",
          "      1657045     32.039485    32.039680      0.000195       0.000000           0.000000      0.000195      0.050195",
          "      1700000     32.000000    32.000100      0.000100       0.000000           0.000000      0.000100                from its 32 ETH deposit",
          "      1700001                                                0.000000           0.000000                              no balance recorded at slot 4352224"
        ])
      })

      it("says when there are no rounds, and prints no earnings section for rounds without them", () => {
        expect(ExplorerRenderer.rounds(OutputFormat.text, { ...Source, finalized: 0, rounds: [] }).split("\n")[1]).toBe("  no yield rounds")
        const text = ExplorerRenderer.rounds(OutputFormat.text, { ...Rounds, rounds: [{ ...Rounds.rounds[0], earnings: [] }] })
        expect(text.split("\n").slice(-2)).toEqual([expect.stringContaining("earnings in the round of"), "    no validators"])
        expect(ExplorerRenderer.rounds(OutputFormat.text, { ...Rounds, rounds: [Rounds.rounds[1]] })).not.toContain("earnings in the round of")
      })

      it("colours the states and the earned amounts on a terminal", () => {
        const text = ExplorerRenderer.rounds(OutputFormat.text, Rounds, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the rounds as JSON, numbers as strings", () => {
        expect(JSON.parse(ExplorerRenderer.rounds(OutputFormat.json, Rounds))).toMatchObject({
          chain: "EVM",
          finalized: 13,
          rounds: [{ slot: "4353088", state: "finalized", earnings: [{ validator: { index: "1657045" }, basis: "recorded" }, {}, {}] }, { state: "open" }]
        })
      })
    })

    describe("submittal", () => {
      const Amount = (wei: bigint) => ({ value: wei, symbol: "ETH", decimals: 18 }),
        Utc = (hours: number, minutes: number, seconds = 0) => new Date(Date.UTC(2026, 11, 13, hours, minutes, seconds)),
        Transaction = (digit: string) => `0x${digit.repeat(64)}`,
        { beacon: _beacon, ...ChainSource } = Source,
        Finalized: StakingSubmittal = {
          ...ChainSource,
          time: Utc(7, 0),
          at: Utc(6, 30),
          oracle: { address: "0x00000000000000000000000000000000000000A1", label: "YieldOracle" },
          windowSeconds: {
            [StakingSubmittalWindow.challenge]: 1_200,
            [StakingSubmittalWindow.reveal]: 600,
            [StakingSubmittalWindow.resolution]: 600
          },
          bond: Amount(Ether),
          rounds: 37,
          round: {
            number: 1n,
            target: Utc(6, 0),
            slot: 4_550_000n,
            state: StakingSubmittalState.finalized,
            start: Utc(6, 4, 12),
            startTransaction: Transaction("1"),
            end: Utc(6, 44, 13),
            endTransaction: Transaction("f"),
            pausedSeconds: 0,
            windows: [
              { window: StakingSubmittalWindow.challenge, from: Utc(6, 4, 12), to: Utc(6, 24, 12) },
              { window: StakingSubmittalWindow.reveal, from: Utc(6, 24, 13), to: Utc(6, 34, 12) },
              { window: StakingSubmittalWindow.resolution, from: Utc(6, 34, 13), to: Utc(6, 44, 12) }
            ],
            contested: true,
            reports: [
              {
                submitter: { address: Deployer, label: "deployer" },
                time: Utc(6, 4, 12),
                transaction: Transaction("1"),
                root: `0x${"ab".repeat(32)}`,
                gain: Amount(12_345_000_000_000_000n),
                loss: Amount(Ether / 1_000n),
                activations: 2n,
                revealOwed: true,
                reveal: { time: Utc(6, 25), transaction: Transaction("3") },
                bond: { state: StakingBondState.returned, amount: Amount(Ether), settled: { time: Utc(6, 44, 13), transaction: Transaction("f") } }
              },
              {
                submitter: { address: X },
                time: Utc(6, 10),
                transaction: Transaction("2"),
                yield: Amount(99n * Ether / 1_000n),
                revealOwed: true,
                disproof: {
                  time: Utc(6, 40),
                  transaction: Transaction("5"),
                  challenger: { address: Deployer, label: "deployer" },
                  validator: 1_657_045n,
                  claimed: Amount(32_100_000_000n * 10n ** 9n)
                },
                bond: { state: StakingBondState.slashed, amount: Amount(Ether), settled: { time: Utc(6, 40), transaction: Transaction("5") } }
              }
            ],
            resolves: [
              { time: Utc(6, 44, 13), transaction: Transaction("f"), sender: { address: Deployer, label: "deployer" }, finalized: true, returned: 1, slashed: 0, awarded: 0 }
            ],
            winner: { address: Deployer, label: "deployer" },
            reward: Amount(Ether),
            yield: Amount(11_345_000_000_000_000n)
          }
        },
        Open: StakingSubmittal = {
          ...Finalized,
          round: {
            ...Finalized.round,
            state: StakingSubmittalState.open,
            end: undefined,
            endTransaction: undefined,
            winner: undefined,
            reward: undefined,
            yield: undefined,
            resolves: [],
            reports: [],
            window: StakingSubmittalWindow.reveal,
            resolvableFrom: Utc(6, 44, 13),
            expirableFrom: Utc(9, 0),
            pausedSince: Utc(6, 50),
            pausedSeconds: 300
          }
        }

      it("prints the round's facts, windows, reports and resolve calls, every time in UTC", () => {
        expect(ExplorerRenderer.submittal(OutputFormat.text, Finalized).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-13 07:00:00 UTC",
          "  oracle         YieldOracle 0x00000000000000000000000000000000000000A1 · bond 1.0000 ETH · windows challenge 20m, reveal 10m, resolution 10m",
          "  rounds played  37 · showing the round at 2026-12-13 06:30:00 UTC",
          "  round          1 · target 2026-12-13 06:00:00 UTC (slot 4550000)",
          "  state          finalized",
          "  started        2026-12-13 06:04:12 UTC  0x1111111111…1111",
          "  ended          2026-12-13 06:44:13 UTC  0xffffffffff…ffff",
          "  contested      yes",
          `  winner         deployer ${Deployer} · slash pot taken 1.000000 ETH · yield 0.011345 ETH`,
          "  windows",
          "    WINDOW      FROM                     TO                       LENGTH",
          "    challenge   2026-12-13 06:04:12 UTC  2026-12-13 06:24:12 UTC     20m",
          "    reveal      2026-12-13 06:24:13 UTC  2026-12-13 06:34:12 UTC     10m",
          "    resolution  2026-12-13 06:34:13 UTC  2026-12-13 06:44:12 UTC     10m",
          "  reports",
          `    report 1 · deployer ${Deployer}`,
          "      submitted  2026-12-13 06:04:12 UTC  0x1111111111…1111",
          "      root       0xababababab…abab",
          "      sums       gain 0.012345 ETH · loss 0.001000 ETH · 2 activated",
          "      reveal     owed · revealed 2026-12-13 06:25:00 UTC  0x3333333333…3333",
          "      bond       returned · 1.0000 ETH · 2026-12-13 06:44:13 UTC  0xffffffffff…ffff",
          `    report 2 · ${X}`,
          "      submitted  2026-12-13 06:10:00 UTC  0x2222222222…2222",
          "      sums       yield 0.099000 ETH",
          "      reveal     owed · not revealed",
          "      disproved  2026-12-13 06:40:00 UTC  0x5555555555…5555 · by deployer · validator 1657045 · claimed 32.100000000 ETH",
          "      bond       slashed · 1.0000 ETH · 2026-12-13 06:40:00 UTC  0x5555555555…5555",
          "  resolve calls",
          "    TIME                     SENDER    FINALIZED  BONDS RETURNED  BONDS SLASHED  TRANSACTION",
          "    2026-12-13 06:44:13 UTC  deployer  yes                     1              0  0xffffffffff…ffff"
        ])
      })

      it("prints an open round's window, when it can be resolved and expired, its pause, and no reports or resolve calls yet", () => {
        const lines = ExplorerRenderer.submittal(OutputFormat.text, Open).split("\n")
        expect(lines).toContain(
          "  state          open · in its reveal window · a resolve can finalize it from 2026-12-13 06:44:13 UTC · anyone may expire it from 2026-12-13 09:00:00 UTC · the oracle is paused since 2026-12-13 06:50:00 UTC"
        )
        expect(lines).toContain("  ended          not yet")
        expect(lines).toContain("  paused for     5m")
        expect(lines.slice(-4)).toEqual(["  reports", "    none", "  resolve calls", "    none"])
        expect(lines.some(line => line.startsWith("  winner"))).toBe(false)
        const over = ExplorerRenderer.submittal(OutputFormat.text, { ...Open, round: { ...Open.round, window: undefined, pausedSince: undefined, expirableFrom: undefined } })
        expect(over).toContain("  state          open · its resolution window is over · a resolve can finalize it from 2026-12-13 06:44:13 UTC\n")
        const deadRound = {
            ...Open.round,
            window: undefined,
            resolvableFrom: undefined,
            reopenReason: StakingReopenReason.noValidReport,
            pausedSince: undefined,
            expirableFrom: undefined
          },
          dead = ExplorerRenderer.submittal(OutputFormat.text, { ...Open, round: { ...deadRound, reopenableFrom: Utc(6, 34, 13) } }),
          stuck = ExplorerRenderer.submittal(OutputFormat.text, { ...Open, round: deadRound })
        expect(stuck).toContain(
          "  state          open · its resolution window is over · no resolve can finalize it: no report was revealed and left undisproved\n"
        )
        expect(dead).toContain(
          "  state          open · its resolution window is over · no resolve can finalize it: no report was revealed and left undisproved · a new report for its target can reopen it from 2026-12-13 06:34:13 UTC\n"
        )
      })

      it("says why a round was reopened, that an expired one expired, and when the oracle had no round", () => {
        const reopened = { ...Finalized, round: { ...Finalized.round, state: StakingSubmittalState.reopened, reopenReason: StakingReopenReason.noValidReport, winner: undefined } },
          expired = { ...Finalized, round: { ...Finalized.round, state: StakingSubmittalState.expired, winner: undefined } }
        expect(ExplorerRenderer.submittal(OutputFormat.text, reopened)).toContain(
          "  state          reopened · no report was revealed and left undisproved\n"
        )
        expect(ExplorerRenderer.submittal(OutputFormat.text, expired)).toContain("  state          expired\n")
        expect(ExplorerRenderer.submittal(OutputFormat.text, { ...Finalized, round: undefined }).split("\n").slice(-1)).toEqual(["  the oracle had no round by then"])
      })

      it("says who was paid a bond that its submitter lost to the winner, and counts those a resolve call paid, only when one did", () => {
        const [won, lost] = Finalized.round.reports,
          [resolve] = Finalized.round.resolves,
          paidTo = (recipient: StakingSubmittal.Bond["recipient"]) =>
            ExplorerRenderer.submittal(OutputFormat.text, {
              ...Finalized,
              round: {
                ...Finalized.round,
                reward: undefined,
                reports: [won, { ...lost, bond: { ...lost.bond, state: StakingBondState.awarded, recipient } }],
                resolves: [{ ...resolve, awarded: 1 }]
              }
            }).split("\n"),
          lines = paidTo({ address: Deployer, label: "deployer" })
        expect(lines).toContain(`  winner         deployer ${Deployer} · yield 0.011345 ETH`)
        expect(lines).toContain("      bond       paid to the winner deployer · 1.0000 ETH · 2026-12-13 06:40:00 UTC  0x5555555555…5555")
        expect(lines.slice(-2)).toEqual([
          "    TIME                     SENDER    FINALIZED  BONDS RETURNED  BONDS SLASHED  BONDS TO WINNER  TRANSACTION",
          "    2026-12-13 06:44:13 UTC  deployer  yes                     1              0                1  0xffffffffff…ffff"
        ])
        expect(paidTo({ address: Deployer })).toContain(
          `      bond       paid to the winner ${Deployer} · 1.0000 ETH · 2026-12-13 06:40:00 UTC  0x5555555555…5555`
        )
      })

      it("prints full hashes when asked, and colours the states on a terminal", () => {
        expect(ExplorerRenderer.submittal(OutputFormat.text, Finalized, { fullValues: true })).toContain(`2026-12-13 06:04:12 UTC  ${Transaction("1")}`)
        const text = ExplorerRenderer.submittal(OutputFormat.text, Finalized, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the round as JSON, numbers as strings and times in ISO 8601", () => {
        expect(JSON.parse(ExplorerRenderer.submittal(OutputFormat.json, Finalized))).toMatchObject({
          chain: "EVM",
          at: "2026-12-13T06:30:00.000Z",
          rounds: 37,
          round: { number: "1", slot: "4550000", state: "finalized", reports: [{ bond: { state: "returned" } }, { disproof: { validator: "1657045" } }] }
        })
      })
    })

    describe("yield", () => {
      const Amount = (wei: bigint) => ({ value: wei, symbol: "ETH", decimals: 18 }),
        Window = (window: StakingYieldWindow, from: Date, fields: Partial<StakingYield.Window> = {}): StakingYield.Window => ({
          window,
          from,
          to: new Date(2026, 11, 8, 12, 0),
          rounds: 1,
          validatorYield: Amount(176_693_918_000_000_000n),
          validatorRate: 0.025099,
          holderRate: 0.01733,
          shifted: Amount(0n),
          depositFees: Amount(0n),
          ...fields
        }),
        Yield: StakingYield = {
          ...Source,
          rounds: 13,
          total: Amount(198_000_000_000_000_000n),
          averagePerRound: Amount(15_230_769_230_769_230n),
          index: 1_002_839_973_199_599_462_740_457_358n,
          subsidyRateBasisPoints: 300,
          start: new Date(2026, 9, 14, 9, 30),
          windows: [
            Window(StakingYieldWindow.lastRound, new Date(2026, 10, 11, 20, 53), { to: new Date(2026, 11, 8, 10, 0) }),
            Window(StakingYieldWindow.week, new Date(2026, 11, 1, 12, 0)),
            Window(StakingYieldWindow.month, new Date(2026, 10, 8, 12, 0), {
              rounds: 3,
              validatorYield: Amount(178_091_049_000_000_000n),
              depositFees: Amount(2_000_000_000_000_000n)
            }),
            Window(StakingYieldWindow.sinceStart, new Date(2026, 9, 14, 9, 30), {
              rounds: 13,
              validatorYield: Amount(198_000_000_000_000_000n),
              validatorRate: undefined,
              shifted: Amount(10_000_000_000_000_000n)
            })
          ]
        }

      it("prints the totals, the index and the configured rate, then a table of each period's rates", () => {
        expect(ExplorerRenderer.yieldOf(OutputFormat.text, Yield).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  validator yield  0.198000 ETH over 13 rounds · average 0.015231 ETH a round",
          "  holders' index   1.002839973 (since 2026-10-14 09:30)",
          "  subsidy rate     3.00% a year (configured)",
          "  PERIOD       FROM              TO                ROUNDS  VALIDATOR YIELD (ETH)  VALIDATOR APR  HOLDER APR  SHIFTED TO HOLDERS (ETH)  DEPOSIT FEES (ETH)",
          "  last round   2026-11-11 20:53  2026-12-08 10:00       1               0.176694          2.51%       1.73%                  0.000000            0.000000",
          "  7 days       2026-12-01 12:00  2026-12-08 12:00       1               0.176694          2.51%       1.73%                  0.000000            0.000000",
          "  30 days      2026-11-08 12:00  2026-12-08 12:00       3               0.178091          2.51%       1.73%                  0.000000            0.002000",
          "  since start  2026-10-14 09:30  2026-12-08 12:00      13               0.198000              -       1.73%                  0.010000            0.000000",
          "  APR: an annual rate, simple. Validators: yield over the stake that earned it, times the time staked (rounds with a recorded stake). Holders: the rise of their index (validator yield, deposit fees and value shifted to them)."
        ])
      })

      it("leaves out the index, the configured rate and the average where there are none", () => {
        const lines = ExplorerRenderer.yieldOf(OutputFormat.text, {
          ...Source,
          rounds: 0,
          total: Amount(0n),
          windows: [Window(StakingYieldWindow.week, new Date(2026, 11, 1, 12, 0), { rounds: 0, validatorYield: Amount(0n), validatorRate: undefined, holderRate: undefined })]
        }).split("\n")
        expect(lines[1]).toBe("  validator yield  0.000000 ETH over 0 rounds")
        expect(lines.some(line => line.includes("holders' index") || line.includes("subsidy rate"))).toBe(false)
        expect(lines[3]).toBe("  7 days  2026-12-01 12:00  2026-12-08 12:00       0               0.000000              -           -                  0.000000            0.000000")
      })

      it("says the configured rate was not read, and why, when its read failed", () => {
        const { subsidyRateBasisPoints: _rate, ...withoutRate } = Yield,
          lines = ExplorerRenderer.yieldOf(OutputFormat.text, { ...withoutRate, subsidyRateError: "SERVER_ERROR: 504 Gateway Timeout" }).split("\n")
        expect(lines[3]).toBe("  subsidy rate     not read (SERVER_ERROR: 504 Gateway Timeout)")
      })

      it("colours the headings on a terminal", () => {
        const text = ExplorerRenderer.yieldOf(OutputFormat.text, Yield, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the yield as JSON, numbers as strings", () => {
        expect(JSON.parse(ExplorerRenderer.yieldOf(OutputFormat.json, Yield))).toMatchObject({
          chain: "EVM",
          rounds: 13,
          total: { value: "198000000000000000" },
          index: "1002839973199599462740457358",
          subsidyRateBasisPoints: 300,
          windows: [{ window: "lastRound", rounds: 1, validatorRate: 0.025099 }, {}, {}, { window: "sinceStart" }]
        })
      })
    })

    describe("validator", () => {
      const gwei = (value: bigint) => ({ value: value * 10n ** 9n, symbol: "ETH", decimals: 18 }),
        Active = Validators[2],
        StakingModule = { address: "0x00000000000000000000000000000000000000a3", label: "StakingModule" },
        Detail: StakingValidatorDetail = {
          ...Source,
          validator: { ...Active, id: `0x${"3c".repeat(32)}`, activationEpoch: 141_950n },
          epochTimes: { activation: new Date(2026, 11, 8, 3, 30) },
          lifecycle: [
            {
              emitter: StakingModule,
              name: "Deposited",
              arguments: [{ name: "id", type: "bytes32", value: `0x${"3c".repeat(32)}` }],
              time: new Date(2026, 9, 12, 17, 11),
              block: 1_300_000,
              transaction: `0x${"02".repeat(32)}`,
              naming: ["id"]
            },
            {
              emitter: StakingModule,
              name: "ActivationEpochRecorded",
              arguments: [
                { name: "valIndex", type: "uint64", value: 1_657_045n },
                { name: "activationEpoch", type: "uint64", value: 141_950n }
              ],
              time: new Date(2026, 9, 13, 9, 2),
              block: 1_300_500,
              transaction: `0x${"05".repeat(32)}`,
              naming: ["valIndex"]
            }
          ],
          balances: {
            readings: [
              { slot: 4_545_470n, time: new Date(2026, 11, 8, 13, 44), balance: gwei(32_082_800_000n), source: BeaconBalanceSource.snapshot },
              { slot: 4_560_000n, time: new Date(2026, 11, 10, 14, 10), balance: gwei(32_083_100_500n), source: BeaconBalanceSource.beacon }
            ],
            stored: 14,
            first: { slot: 4_400_000n, time: new Date(2026, 10, 18, 8, 50), balance: gwei(32_000_000_000n), source: BeaconBalanceSource.snapshot }
          },
          rounds: [
            {
              target: new Date(2026, 10, 10, 19, 4),
              slot: 4_345_470n,
              finalizedAt: new Date(2026, 10, 10, 19, 24),
              earnings: {
                validator: { pubkey: Active.pubkey, index: 1_657_045n },
                before: gwei(32_020_000_000n),
                after: gwei(32_023_410_000n),
                change: gwei(3_410_000n),
                topUps: gwei(0n),
                withdrawals: gwei(0n),
                earned: gwei(3_410_000n)
              }
            },
            {
              target: new Date(2026, 11, 8, 13, 44),
              slot: 4_545_470n,
              earnings: {
                validator: { pubkey: Active.pubkey, index: 1_657_045n },
                topUps: gwei(0n),
                withdrawals: gwei(0n),
                missing: "no balance stored at the previous target"
              }
            }
          ]
        }

      it("prints its facts, its events with what does not name it, its latest stored balances and its earnings in each round", () => {
        expect(ExplorerRenderer.validator(OutputFormat.text, Detail).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  validator 1657045  active",
          `    public key  ${Active.pubkey}`,
          `    key id      0x${"3c".repeat(32)}`,
          "    index       1657045 · recorded by the pool",
          "    operator    deployer 0x8950f8c02FC146068F05C795B6Bc313A90290800",
          "    deposited   2026-10-12 17:11",
          "    activation  epoch 141950 · 2026-12-08 03:30",
          "    beacon      active_ongoing · balance 32.082800000 ETH · effective 32.0000 ETH",
          "  2 events",
          "    TIME              EVENT                    CONTRACT       DETAIL                  TRANSACTION",
          "    2026-10-12 17:11  Deposited                StakingModule                          0x0202020202…0202",
          "    2026-10-13 09:02  ActivationEpochRecorded  StakingModule  activationEpoch 141950  0x0505050505…0505",
          "    (KeyBondManager V2 and later emit no event when a key is registered)",
          "  stored balances: showing 2 of 14 · first slot 4400000 · 2026-11-18 08:50",
          "       SLOT  TIME              BALANCE (ETH)  SOURCE",
          "    4545470  2026-12-08 13:44   32.082800000  crank snapshot",
          "    4560000  2026-12-10 14:10   32.083100500  beacon node",
          "  earnings in 2 rounds · 0.003410 ETH earned in all · 1 without a figure",
          "    TARGET               SLOT  BEFORE (ETH)  AFTER (ETH)  CHANGE (ETH)  TOP-UPS (ETH)  WITHDRAWALS (ETH)  EARNED (ETH)  NOTE",
          "    2026-11-10 19:04  4345470     32.020000    32.023410      0.003410       0.000000           0.000000      0.003410",
          "    2026-12-08 13:44  4545470                                                0.000000           0.000000                no balance stored at the previous target"
        ])
      })

      it("says when no event names it, nothing is stored and no round includes it, and leaves out facts it lacks", () => {
        const text = ExplorerRenderer.validator(OutputFormat.text, {
          ...Detail,
          validator: Validators[1],
          epochTimes: {},
          lifecycle: [],
          balances: { readings: [], stored: 0 },
          rounds: []
        })
        expect(text.split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  validator 0xa31da8351d…9183  deposited",
          `    public key  ${Validators[1].pubkey}`,
          "    key id      0x02",
          "    operator    0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8",
          "  0 events",
          "    no event names it",
          "    (KeyBondManager V2 and later emit no event when a key is registered)",
          "  stored balances: none stored",
          "  earnings in 0 rounds",
          "    no finalized round includes it"
        ])
      })

      it("prints the epochs of an exited validator, the beacon chain's index, a slashing and full transaction hashes", () => {
        const text = ExplorerRenderer.validator(
          OutputFormat.text,
          {
            ...Detail,
            validator: {
              ...Detail.validator,
              stage: StakingValidatorStage.slashed,
              indexRecorded: false,
              exitEpoch: 150_000n,
              withdrawableEpoch: 150_256n,
              beacon: { ...Active.beacon, slashed: true }
            },
            epochTimes: { ...Detail.epochTimes, exit: new Date(2026, 11, 20, 1, 0), withdrawable: new Date(2026, 11, 21, 4, 0) }
          },
          { fullValues: true }
        )
        expect(text).toContain("    index         1657045 · the beacon chain's; the pool has not recorded it")
        expect(text).toContain("    exit          epoch 150000 · 2026-12-20 01:00")
        expect(text).toContain("    withdrawable  epoch 150256 · 2026-12-21 04:00")
        expect(text).toContain("effective 32.0000 ETH · slashed")
        expect(text).toContain(`0x${"02".repeat(32)}`)
      })

      it("colours the stage and the headings on a terminal", () => {
        const text = ExplorerRenderer.validator(OutputFormat.text, Detail, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
        expect(stripVTControlCharacters(text)).toBe(ExplorerRenderer.validator(OutputFormat.text, Detail))
      })

      it("prints the detail as JSON, chains by name and numbers as strings", () => {
        expect(JSON.parse(ExplorerRenderer.validator(OutputFormat.json, Detail))).toMatchObject({
          chain: "EVM",
          network: "hoodi-bdj5",
          validator: { chain: "EVM", index: "1657045", activationEpoch: "141950" },
          lifecycle: [{ name: "Deposited", block: 1_300_000, naming: ["id"] }, { name: "ActivationEpochRecorded" }],
          balances: { stored: 14, readings: [{ slot: "4545470", source: "snapshot" }, { source: "beacon" }] },
          rounds: [{ slot: "4345470", earnings: { earned: { value: "3410000000000000" } } }, { earnings: { missing: "no balance stored at the previous target" } }]
        })
      })
    })

    describe("summary", () => {
      const ether = (value: bigint) => ({ value: value * Ether, symbol: "ETH", decimals: 18 }),
        Summary: StakingSummary = {
          ...Source,
          validators: {
            total: 5,
            stages: { [StakingValidatorStage.deposited]: 2, [StakingValidatorStage.active]: 3 },
            onBeacon: 3,
            beaconBalance: { value: 96_248_400_000n * 10n ** 9n, symbol: "ETH", decimals: 18 }
          },
          operators: { total: 2, canAddKey: 1, spareKeys: 2 },
          flows: {
            depositReserve: ether(32n),
            pendingKeys: 1,
            fundableKeys: 1,
            inFlight: 2,
            inFlightAmount: ether(64n),
            topUps: 1,
            exitRequests: 1,
            exiting: 1,
            received: ether(33n),
            unswept: ether(1n),
            withdrawalRequests: 2,
            withdrawalsNeeded: ether(3n)
          },
          yield: {
            rounds: 13,
            total: { value: 343_242_000_000_000_000n, symbol: "ETH", decimals: 18 },
            index: 1_002_839_973_199_599_462_740_457_358n,
            subsidyRateBasisPoints: 283,
            rates: [
              { window: StakingYieldWindow.lastRound, validatorRate: 0.0251, holderRate: 0.0151 },
              { window: StakingYieldWindow.week, holderRate: 0.0575 },
              { window: StakingYieldWindow.month },
              { window: StakingYieldWindow.sinceStart, validatorRate: 0.0233, holderRate: 0.0171 }
            ]
          }
        }

      it("prints the validators, operators, each flow and the yield with its rates over each period", () => {
        expect(ExplorerRenderer.summary(OutputFormat.text, Summary).split("\n")).toEqual([
          "hoodi-bdj5  block 4173675  2026-12-08 12:39:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
          "  validators           5 · 2 deposited · 3 active",
          "  on the beacon chain  96.2484 ETH · 3 validators",
          "  operators            2 · 1 can add a key · 2 spare keys",
          "  funds coming in",
          "    deposit reserve                 32.0000 ETH · 1 of 1 waiting key can be deposited now",
          "    on the way to the beacon chain  2 validators · 64.0000 ETH",
          "  funds going out",
          "    top-ups                         1",
          "    exit requests                   1",
          "    leaving the beacon chain        1 validator",
          "    received from the beacon chain  33.0000 ETH",
          "    landed, not yet swept           1.0000 ETH",
          "    withdrawal requests             2 unclaimed · still needed 3.0000 ETH",
          "  yield",
          "    validator yield  0.343242 ETH over 13 rounds",
          "    validator APR    last round 2.51% · 7 days - · 30 days - · since start 2.33%",
          "    holder APR       last round 1.51% · 7 days 5.75% · 30 days - · since start 1.71%",
          "    holders' index   1.002839973",
          "    subsidy rate     2.83% a year (configured)"
        ])
      })

      it("says when the pool has no yield oracle, why the subsidy rate was not read, and leaves out an absent beacon total", () => {
        const { onBeacon, beaconBalance, ...validators } = Summary.validators,
          without = ExplorerRenderer.summary(OutputFormat.text, { ...Summary, validators, yield: undefined }).split("\n")
        expect(onBeacon).toBe(3)
        expect(beaconBalance).toBeDefined()
        expect(without.slice(-2)).toEqual(["  yield", "    no yield oracle"])
        expect(without.some(line => line.includes("on the beacon chain  "))).toBe(false)
        const failed = ExplorerRenderer.summary(OutputFormat.text, {
          ...Summary,
          yield: { ...Summary.yield, subsidyRateBasisPoints: undefined, subsidyRateError: "504 Gateway Timeout", index: undefined }
        })
        expect(failed).toContain("    subsidy rate     not read (504 Gateway Timeout)")
        expect(failed).not.toContain("holders' index")
      })

      it("colours the headings on a terminal", () => {
        const text = ExplorerRenderer.summary(OutputFormat.text, Summary, { color: true })
        expect(text).not.toBe(stripVTControlCharacters(text))
      })

      it("prints the summary as JSON, chains by name and numbers as strings", () => {
        expect(JSON.parse(ExplorerRenderer.summary(OutputFormat.json, Summary))).toMatchObject({
          chain: "EVM",
          network: "hoodi-bdj5",
          validators: { total: 5, stages: { deposited: 2, active: 3 }, beaconBalance: { value: "96248400000000000000" } },
          operators: { canAddKey: 1 },
          flows: { inFlight: 2, depositReserve: { value: "32000000000000000000" } },
          yield: { rounds: 13, index: "1002839973199599462740457358", rates: [{ window: "lastRound", validatorRate: 0.0251 }, {}, {}, {}] }
        })
      })
    })
  })
})
