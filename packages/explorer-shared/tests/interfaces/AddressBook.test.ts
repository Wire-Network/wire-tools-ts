import {
  AddressBook,
  CallKind,
  StateEntryKind,
  TransactionStatus,
  type DecodedArgument,
  type DecodedCall,
  type DecodedTransaction
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

const Lower = "0x5fbdb2315678afecb367f032d93f642f64180aa3",
  Checksummed = "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  Program = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
  Unknown = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"

/** An `address` argument. */
function addressArgument(name: string, value: string): DecodedArgument {
  return { name, type: "address", value }
}

/** A call whose every argument list holds `args`, with `children` below it. */
function createCall(args: DecodedArgument[], children: DecodedCall[] = []): DecodedCall {
  return {
    kind: CallKind.call,
    to: { address: Lower },
    function: "f",
    arguments: args,
    accounts: args,
    result: args,
    error: { name: "E", arguments: args },
    events: [{ emitter: { address: Lower }, name: "Ev", arguments: args }],
    calls: children,
    details: args
  }
}

/** An Ethereum transaction whose root call is `call`. */
function createTransaction(call: DecodedCall): DecodedTransaction {
  return {
    chain: ChainKind.EVM,
    id: "0x01",
    block: 1,
    time: new Date(0),
    status: TransactionStatus.failed,
    sender: { address: Lower },
    calls: [call],
    error: { name: "E", arguments: call.arguments },
    balanceChanges: [],
    details: []
  }
}

describe("AddressBook", () => {
  it("finds an Ethereum label whatever the address case, showing the checksum spelling", () => {
    const book = new AddressBook().set(ChainKind.EVM, Lower, "OPPInbound")
    expect(book.label(ChainKind.EVM, Checksummed.toUpperCase().replace("0X", "0x"))).toBe("OPPInbound")
    expect(book.reference(ChainKind.EVM, Lower)).toEqual({ address: Checksummed, label: "OPPInbound" })
  })

  it("matches other chains' addresses exactly", () => {
    const book = new AddressBook().set(ChainKind.SVM, Program, "liqsol_core")
    expect(book.label(ChainKind.SVM, Program)).toBe("liqsol_core")
    expect(book.label(ChainKind.SVM, Program.toLowerCase())).toBeUndefined()
    expect(book.label(ChainKind.EVM, Program)).toBeUndefined()
  })

  it("keeps an existing label when setting a default", () => {
    const book = new AddressBook()
      .set(ChainKind.WIRE, "sysio.msgch", "message channel")
      .setDefault(ChainKind.WIRE, "sysio.msgch", "sysio.msgch")
      .setDefault(ChainKind.WIRE, "sysio.epoch", "sysio.epoch")
    expect(book.label(ChainKind.WIRE, "sysio.msgch")).toBe("message channel")
    expect(book.label(ChainKind.WIRE, "sysio.epoch")).toBe("sysio.epoch")
  })

  it("references an unlabelled address without a label", () => {
    expect(new AddressBook().reference(ChainKind.WIRE, "alice")).toEqual({ address: "alice" })
  })

  it("lists every entry, or those of one chain", () => {
    const book = new AddressBook().set(ChainKind.WIRE, "alice", "Alice").set(ChainKind.EVM, Lower, "OPPInbound")
    expect(book.list()).toHaveLength(2)
    expect(book.list(ChainKind.EVM)).toEqual([
      { chain: ChainKind.EVM, address: Checksummed, label: "OPPInbound" }
    ])
  })

  describe("labelling values", () => {
    const book = new AddressBook()
      .set(ChainKind.EVM, Lower, "OPPInbound")
      .set(ChainKind.WIRE, "sysio.msgch", "sysio.msgch")
      .set(ChainKind.WIRE, "alice", "Alice")

    it("labels a string the book knows by another name, whatever its case", () => {
      expect(book.valueLabel(ChainKind.EVM, Checksummed)).toBe("OPPInbound")
      expect(book.valueLabel(ChainKind.WIRE, "alice")).toBe("Alice")
    })

    it("does not label a value named after itself, an unknown address, or a non-string", () => {
      expect(book.valueLabel(ChainKind.WIRE, "sysio.msgch")).toBeUndefined()
      expect(book.valueLabel(ChainKind.EVM, Unknown)).toBeUndefined()
      expect(book.valueLabel(ChainKind.SVM, Lower)).toBeUndefined()
      expect(book.valueLabel(ChainKind.EVM, 5n)).toBeUndefined()
      expect(book.valueLabel(ChainKind.EVM, [Lower])).toBeUndefined()
      expect(book.valueLabel(ChainKind.EVM, { to: Lower })).toBeUndefined()
    })

    it("labels known arguments, keeps an argument's own label, and leaves others as they were", () => {
      const own = { ...addressArgument("own", Lower), label: "mine" },
        unknown = addressArgument("unknown", Unknown),
        labelled = book.labelArguments(ChainKind.EVM, [addressArgument("to", Lower), own, unknown])
      expect(labelled).toEqual([{ ...addressArgument("to", Lower), label: "OPPInbound" }, own, unknown])
      expect(labelled[2]).toBe(unknown)
    })

    it("labels arguments, accounts, results, events and errors through the whole call tree, not details", () => {
      const args = [addressArgument("to", Lower)],
        labelledArgs = [{ ...args[0], label: "OPPInbound" }],
        transaction = createTransaction(createCall(args, [createCall(args)])),
        labelled = book.labelTransaction(transaction),
        [root] = labelled.calls,
        [child] = root.calls
      expect(labelled.error.arguments).toEqual(labelledArgs)
      ;[root, child].forEach(call => {
        expect(call.arguments).toEqual(labelledArgs)
        expect(call.accounts).toEqual(labelledArgs)
        expect(call.result).toEqual(labelledArgs)
        expect(call.error.arguments).toEqual(labelledArgs)
        expect(call.events[0].arguments).toEqual(labelledArgs)
        expect(call.details).toEqual(args)
      })
      expect(transaction.calls[0].arguments).toEqual(args)
    })

    it("labels a transaction without an error and without calls", () => {
      const transaction = { ...createTransaction(createCall([])), calls: [] as DecodedCall[], error: undefined as DecodedTransaction["error"] }
      expect(book.labelTransaction(transaction)).toEqual(transaction)
    })

    it("labels state entries whose value is a known address", () => {
      const state = {
          chain: ChainKind.EVM,
          target: { address: Lower },
          block: 1,
          entries: [
            { kind: StateEntryKind.view, name: "inbound", value: Lower },
            { kind: StateEntryKind.view, name: "own", value: Lower, label: "mine" },
            { kind: StateEntryKind.view, name: "count", value: 3n },
            { kind: StateEntryKind.view, name: "failed", error: { name: "E", arguments: [] as DecodedArgument[] } }
          ]
        },
        { entries } = book.labelState(state)
      expect(entries.map(({ label }) => label)).toEqual(["OPPInbound", "mine", undefined, undefined])
      expect(entries[2]).toBe(state.entries[2])
    })
  })

  describe("namespace", () => {
    it("joins a qualified label's parts", () => {
      expect(AddressBook.LabelSeparator).toBe(":")
      expect(AddressBook.joinLabel("liqsol_core", "global_state")).toBe("liqsol_core:global_state")
      expect(AddressBook.joinLabel("alone")).toBe("alone")
    })

    it("keys an address by chain and normalized spelling", () => {
      expect(AddressBook.key(ChainKind.EVM, Checksummed)).toBe(
        `${ChainKind.EVM}${AddressBook.KeySeparator}${Lower}`
      )
      expect(AddressBook.normalize(ChainKind.SVM, Program)).toBe(Program)
    })

    it("shows a string that is not an Ethereum address unchanged", () => {
      expect(AddressBook.display(ChainKind.EVM, "0x1234")).toBe("0x1234")
      expect(AddressBook.display(ChainKind.WIRE, "alice")).toBe("alice")
    })
  })
})
