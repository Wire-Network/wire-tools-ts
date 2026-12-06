import { AddressBook, ContractInterface, InterfaceResolver } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ABI } from "@wireio/sdk-core"

const Lower = "0x5fbdb2315678afecb367f032d93f642f64180aa3",
  Other = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"

/** An Ethereum interface named `name`, optionally bound to `address`. */
function ethereumInterface(name: string, address?: string) {
  return ContractInterface.createEVM({ contractName: name, address, abi: ["function f()"] }, "test", name)
}

describe("InterfaceResolver", () => {
  it("binds an interface to the address its source names, labelling it", () => {
    const resolver = new InterfaceResolver().add(ethereumInterface("OPPInbound", Lower))
    expect(resolver.forAddress(ChainKind.EVM, Lower.toUpperCase().replace("0X", "0x"))?.name).toBe("OPPInbound")
    expect(resolver.addressBook.label(ChainKind.EVM, Lower)).toBe("OPPInbound")
  })

  it("binds to an explicit address over the source's", () => {
    const resolver = new InterfaceResolver().add(ethereumInterface("Pool", Lower), Other)
    expect(resolver.forAddress(ChainKind.EVM, Other)?.name).toBe("Pool")
    expect(resolver.forAddress(ChainKind.EVM, Lower)).toBeUndefined()
  })

  it("keeps a label the address book already has", () => {
    const book = new AddressBook().set(ChainKind.EVM, Lower, "proxy"),
      resolver = new InterfaceResolver(book).add(ethereumInterface("Implementation", Lower))
    expect(resolver.addressBook.label(ChainKind.EVM, Lower)).toBe("proxy")
  })

  it("binds an added interface to one more address, labelling it only when the book has no label", () => {
    const pool = ethereumInterface("Pool", Lower),
      resolver = new InterfaceResolver().add(pool),
      labelled = new InterfaceResolver(new AddressBook().set(ChainKind.EVM, Other, "Pool:implementation")).add(pool)
    expect(resolver.bind(pool, Other)).toBe(resolver)
    expect(resolver.forAddress(ChainKind.EVM, Other)).toBe(pool)
    expect(resolver.addressBook.label(ChainKind.EVM, Other)).toBe("Pool")
    expect(resolver.ofChain(ChainKind.EVM)).toEqual([pool])
    expect(labelled.bind(pool, Other).addressBook.label(ChainKind.EVM, Other)).toBe("Pool:implementation")
  })

  it("searches an unbound interface by selector only", () => {
    const unbound = ethereumInterface("Library"),
      resolver = new InterfaceResolver().add(unbound)
    expect(resolver.ofChain(ChainKind.EVM)).toEqual([unbound])
    expect(resolver.addressBook.list()).toEqual([])
  })

  it("lists a chain's interfaces with the preferred address's first", () => {
    const first = ethereumInterface("First", Other),
      preferred = ethereumInterface("Preferred", Lower),
      wire = ContractInterface.createWIRE(ABI.from({ version: "sysio::abi/1.2" }), "test", "sysio.msgch", "sysio.msgch"),
      resolver = new InterfaceResolver().add(first).add(wire).add(preferred)
    expect(resolver.ofChain(ChainKind.EVM, Lower)).toEqual([preferred, first])
    expect(resolver.ofChain(ChainKind.EVM)).toEqual([first, preferred])
    expect(resolver.ofChain(ChainKind.WIRE)).toEqual([wire])
    expect(resolver.ofChain(ChainKind.EVM, "0x0000000000000000000000000000000000000001")).toEqual([
      first,
      preferred
    ])
  })
})
