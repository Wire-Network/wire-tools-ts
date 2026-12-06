import type { ChainKind } from "@wireio/opp-typescript-models"

import { AddressBook } from "./AddressBook.js"
import type {
  ContractInterface,
  ContractInterfaceOf
} from "./ContractInterface.js"

/**
 * The contract interfaces a decoder may use, keyed by the address each
 * describes. An interface bound to an address decodes that address first; every
 * interface of a chain is also searched by selector / discriminator / topic when
 * the called or emitting address has none of its own — so an event a proxy's
 * implementation emits, or a library contract's error, still decodes.
 */
export class InterfaceResolver {
  private readonly bound = new Map<string, ContractInterface>()
  private readonly interfaces: ContractInterface[] = []

  /**
   * @param addressBook - Labels for addresses; every bound interface labels its
   *   address with its name unless the book already has a label for it.
   */
  constructor(readonly addressBook: AddressBook = new AddressBook()) {}

  /**
   * Add an interface, bound to `address` or else to the address its source
   * names; an interface with neither is unbound and only searched by selector.
   *
   * @param contractInterface - The interface.
   * @param address - The address it describes, overriding the one its source names.
   * @returns This resolver.
   */
  add(contractInterface: ContractInterface, address?: string): this {
    const boundAddress = address ?? contractInterface.address
    this.interfaces.push(contractInterface)
    return boundAddress == null ? this : this.bind(contractInterface, boundAddress)
  }

  /**
   * Bind an interface already added to one more address — the implementation
   * behind a proxy, which runs the proxy's calls through `DELEGATECALL` — so
   * that address decodes with it first. The address is labelled with the
   * interface's name unless the book already has a label for it.
   *
   * @param contractInterface - The interface.
   * @param address - The address it also describes.
   * @returns This resolver.
   */
  bind(contractInterface: ContractInterface, address: string): this {
    const { chain, name } = contractInterface
    this.bound.set(AddressBook.key(chain, address), contractInterface)
    this.addressBook.setDefault(chain, address, name)
    return this
  }

  /**
   * The interface bound to an address.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The interface, or `undefined` when none is bound to it.
   */
  forAddress<C extends ChainKind>(
    chain: C,
    address: string
  ): ContractInterfaceOf<C> {
    return this.bound.get(AddressBook.key(chain, address)) as ContractInterfaceOf<C>
  }

  /**
   * Every interface of a chain: the one bound to `preferredAddress` first, then
   * the rest in the order they were added — the search order for a selector.
   *
   * @param chain - The chain.
   * @param preferredAddress - The address whose interface to try first.
   * @returns The interfaces.
   */
  ofChain<C extends ChainKind>(
    chain: C,
    preferredAddress?: string
  ): ContractInterfaceOf<C>[] {
    const preferred =
        preferredAddress == null ? undefined : this.forAddress(chain, preferredAddress),
      ofChain = this.interfaces.filter(
        (contractInterface): contractInterface is ContractInterfaceOf<C> =>
          contractInterface.chain === chain
      )
    return preferred == null
      ? ofChain
      : [preferred, ...ofChain.filter(candidate => candidate !== preferred)]
  }
}
