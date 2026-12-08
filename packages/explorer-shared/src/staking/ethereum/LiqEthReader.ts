import { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { DecodedValue, StateEntry } from "../../model/index.js"
import { mapConcurrent } from "../../utils/index.js"
import type { LiqEthContract } from "./LiqEthContract.js"
import type { LiqEthDeployment } from "./LiqEthDeployment.js"

/**
 * Reads liqETH view functions with arguments at one block, keeping every
 * result: each distinct call is made once, and a call the deployment's
 * version lacks (a contract it does not have, or a function its interface
 * does not declare with that many arguments) is skipped and recorded as such —
 * so one plan reads every version.
 */
export class LiqEthReader {
  /** Every call made, by `<contract>.<function>`, in the order asked for (each entry filled in when its call returns). */
  readonly records = new Map<string, LiqEthReader.CallRecord[]>()
  /** The `<contract>.<function>/<arity>` calls skipped because the deployment lacks them. */
  readonly skipped = new Set<string>()
  /** Each distinct call's result, by its {@link LiqEthReader.callKey}. */
  private readonly results = new Map<string, Promise<StateEntry>>()

  /**
   * @param inspector - Reads the calls.
   * @param deployment - The contracts and their interfaces.
   * @param block - The block every call reads at.
   * @param concurrency - The most calls in flight at once ({@link callEach}).
   */
  constructor(
    private readonly inspector: ChainInspectorEVM,
    readonly deployment: LiqEthDeployment,
    readonly block: number,
    readonly concurrency = LiqEthReader.DefaultConcurrency
  ) {}

  /**
   * One call, made once however often it is asked for.
   *
   * @param contract - The contract.
   * @param name - The function.
   * @param callArguments - Its arguments.
   * @returns The entry (value or decoded revert); `undefined` when the deployment lacks the call.
   */
  call(contract: LiqEthContract, name: string, callArguments: DecodedValue[] = []): Promise<StateEntry> {
    if (!this.supports(contract, name, callArguments.length)) {
      this.skipped.add(`${contract}.${name}/${callArguments.length}`)
      return Promise.resolve(undefined)
    }
    const key = LiqEthReader.callKey(contract, name, callArguments)
    if (!this.results.has(key)) {
      const { registered } = this.deployment.assert(contract),
        recordKey = `${contract}.${name}`,
        record: LiqEthReader.CallRecord = { arguments: callArguments, entry: undefined }
      this.records.set(recordKey, [...(this.records.get(recordKey) ?? []), record])
      this.results.set(
        key,
        this.inspector.readFunction(registered.address, name, callArguments, this.block).then(entry => {
          record.entry = entry
          return entry
        })
      )
    }
    return this.results.get(key)
  }

  /**
   * One function called with each argument list, {@link concurrency} at a time.
   *
   * @param contract - The contract.
   * @param name - The function.
   * @param argumentLists - One argument list per call.
   * @returns The entries, in the lists' order (each `undefined` when the deployment lacks the call).
   */
  callEach(contract: LiqEthContract, name: string, argumentLists: DecodedValue[][]): Promise<StateEntry[]> {
    return mapConcurrent(argumentLists, this.concurrency, callArguments => this.call(contract, name, callArguments))
  }

  /**
   * A public array's elements, `name(start)`, `name(start + 1)`, … until the
   * first revert (the end of the array) or {@link LiqEthReader.MaxIndexedReads}.
   *
   * @param contract - The contract.
   * @param name - The array's getter.
   * @param start - The first index.
   * @returns The elements' entries, without the reverting one.
   */
  async callUntilError(contract: LiqEthContract, name: string, start = 0): Promise<StateEntry[]> {
    const entries: StateEntry[] = []
    for (let index = start; index < start + LiqEthReader.MaxIndexedReads; index++) {
      const entry = await this.call(contract, name, [BigInt(index)])
      if (entry == null || entry.error != null) break
      entries.push(entry)
    }
    return entries
  }

  /**
   * Whether the deployment has a call.
   *
   * @param contract - The contract.
   * @param name - The function.
   * @param arity - How many arguments it takes.
   * @returns `true` when the contract is known and its interface declares the function.
   */
  supports(contract: LiqEthContract, name: string, arity: number): boolean {
    return this.deployment.has(contract) && ChainInspectorEVM.hasFunction(this.deployment.assert(contract).contractInterface, name, arity)
  }

  /** How many distinct calls were made. */
  get callCount(): number {
    return [...this.records.values()].reduce((sum, records) => sum + records.length, 0)
  }

  /** How many calls reverted (or failed). */
  get errorCount(): number {
    return [...this.records.values()].flat().filter(({ entry }) => entry?.error != null).length
  }
}

export namespace LiqEthReader {
  /** How many blocks below the latest a read is pinned by default, so every call sees the same block on a load-balanced node. */
  export const PinDepth = 3
  /** Calls in flight at once by default (public nodes rate-limit bursts). */
  export const DefaultConcurrency = 4
  /** The most elements {@link LiqEthReader.callUntilError} reads from one array. */
  export const MaxIndexedReads = 1_000

  /** One call and its result. */
  export interface CallRecord {
    /** The arguments. */
    arguments: DecodedValue[]
    /** The result: its value, or the decoded revert. */
    entry: StateEntry
  }

  /**
   * A call's identity: contract, function and arguments.
   *
   * @param contract - The contract.
   * @param name - The function.
   * @param callArguments - The arguments.
   * @returns `<contract>.<function>(<arguments>)`, arguments in lower case.
   */
  export function callKey(contract: LiqEthContract, name: string, callArguments: DecodedValue[]): string {
    return `${contract}.${name}(${callArguments.map(argument => String(argument).toLowerCase()).join(",")})`
  }
}
