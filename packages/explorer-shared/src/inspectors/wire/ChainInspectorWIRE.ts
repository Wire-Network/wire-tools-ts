import Assert from "node:assert"
import { setTimeout as delay } from "node:timers/promises"

import { mapSeries, WireClient } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ABI, ABICache, APIClient, APIError, type AbiProvider } from "@wireio/sdk-core"
import { getLogger } from "@wireio/shared"
import { sortBy, uniq } from "lodash"
import { match, P } from "ts-pattern"

import { ContractInterface, type InterfaceResolver } from "../../interfaces/index.js"
import {
  CallKind,
  DecodedValue,
  StateEntryKind,
  TransactionStatus,
  type ContractReference,
  type ContractState,
  type DecodedArgument,
  type DecodedCall,
  type DecodedTransaction,
  type DecodedValueRecord,
  type StateEntry
} from "../../model/index.js"
import { TimeWindow } from "../../time/index.js"
import {
  ChainInspector,
  type ActivityOptions,
  type StateOptions
} from "../ChainInspector.js"

const log = getLogger(__filename)

/**
 * The WIRE backend of {@link ChainInspector}: reads nodeop's trace API — every
 * executed action with its inline actions and notifications, decoded with the
 * ABI in effect when it ran — rebuilds each transaction's action tree from the
 * action ordinals, and reads contract tables for state. Failed WIRE transactions
 * never reach a block, so every transaction shown succeeded.
 */
export class ChainInspectorWIRE implements ChainInspector {
  /** The chain. */
  readonly chain = ChainKind.WIRE
  /** The interfaces and labels decoding uses. */
  readonly interfaces: InterfaceResolver
  private readonly client: APIClient
  private readonly abiCache: ABICache
  private readonly abiProvider: AbiProvider

  /**
   * @param context - The nodeop HTTP endpoint (with `trace_api_plugin`) and the interfaces.
   */
  constructor(context: ChainInspector.Context) {
    this.interfaces = context.interfaces
    this.client = new APIClient({ url: context.endpoint })
    this.abiCache = new ABICache(this.client)
    this.abiProvider = { getAbi: account => this.abiFor(String(account)) }
  }

  /** @inheritDoc */
  close(): void {
    // The sdk-core client holds no persistent connection; nothing to release.
  }

  /** @inheritDoc */
  async state(target: string, options: StateOptions = {}): Promise<ContractState> {
    const { limit = ChainInspector.DefaultStateLimit, scope = target } = options,
      abi = await this.abiFor(target)
    Assert.ok(abi != null, `ChainInspectorWIRE: ${target} has no ABI`)
    const tables =
        options.table != null ? [options.table] : abi.tables.map(table => String(table.name)),
      info = await this.client.v1.chain.get_info(),
      entries = await Promise.all(
        tables.map(table => this.readTable(target, scope, table, limit))
      )
    return this.interfaces.addressBook.labelState({
      chain: ChainKind.WIRE,
      target: this.reference(target),
      block: info.head_block_num.toNumber(),
      entries
    })
  }

  /** @inheritDoc */
  async *activity(
    window: TimeWindow,
    options: ActivityOptions = {}
  ): AsyncIterable<DecodedTransaction> {
    const {
      targets = [],
      includeOnblock = false,
      pollIntervalMs = ChainInspector.DefaultPollIntervalMs,
      arrivalGraceMs = ChainInspectorWIRE.ArrivalGraceMs,
      signal
    } = options
    let next = await this.firstBlockAtOrAfter(window.from)
    while (!signal?.aborted) {
      const closed = TimeWindow.hasClosed(window, arrivalGraceMs),
        info = await this.client.v1.chain.get_info(),
        head = info.head_block_num.toNumber(),
        irreversible = info.last_irreversible_block_num.toNumber(),
        end = await this.firstBlockAtOrAfter(new Date(window.to.getTime() + ChainInspectorWIRE.InstantMs)),
        last = Math.min(head, end - 1)
      if (next <= last) {
        const { found, through } = await this.transactionsIn(next, last, targets, includeOnblock)
        for (const transaction of found)
          if (TimeWindow.contains(window, ChainInspectorWIRE.blockTime(transaction.block_time)))
            yield await this.decode(transaction, irreversible)
        next = through + 1
      }
      if (closed || (end <= head && next >= end)) {
        if (next <= last) ChainInspectorWIRE.warnUntraced(next, last)
        return
      }
      await delay(pollIntervalMs, undefined, { signal }).catch(error => {
        log.debug(`[explorer] WIRE follow wait ended: ${error}`)
      })
    }
  }

  /** @inheritDoc */
  async transaction(id: string): Promise<DecodedTransaction> {
    const [trace, info] = await Promise.all([
      this.client.call<WireClient.TraceTransaction>({
        path: ChainInspectorWIRE.TransactionTracePath,
        params: { id }
      }),
      this.client.v1.chain.get_info()
    ])
    Assert.ok(trace?.actions != null, `ChainInspectorWIRE: no traced transaction ${id}`)
    return this.decode(trace, info.last_irreversible_block_num.toNumber())
  }

  /**
   * The transactions of blocks `[start, end]` that touch a target (every
   * transaction when there are none), oldest first, as far as the node has
   * traced.
   */
  private async transactionsIn(
    start: number,
    end: number,
    targets: string[],
    includeOnblock: boolean
  ): Promise<ChainInspectorWIRE.BlockScan<WireClient.TraceTransaction>> {
    const { found, through } =
      targets.length === 0 ? await this.allTransactions(start, end) : await this.targetTransactions(start, end, targets)
    return {
      found: found.filter(transaction => includeOnblock || !ChainInspectorWIRE.isOnblock(transaction)),
      through
    }
  }

  /**
   * Every transaction of blocks `[start, end]`, up to the last block the node
   * has traced. A block it has no trace of while it has traced a later one
   * never gets one: it is passed over with a warning, so one gap in the trace
   * store does not end the scan.
   */
  private async allTransactions(
    start: number,
    end: number
  ): Promise<ChainInspectorWIRE.BlockScan<WireClient.TraceTransaction>> {
    const found: WireClient.TraceTransaction[] = [],
      untraced: number[] = []
    let through = end,
      tracedThrough = start - 1
    for (let block = start; block <= through; block++) {
      let trace = await this.findBlockTrace(block)
      if (trace == null && block > tracedThrough) {
        tracedThrough = await this.tracedThrough(block, end)
        // Its trace may have been stored between the two requests.
        if (block <= tracedThrough) trace = await this.findBlockTrace(block)
        else through = block - 1
      }
      if (trace != null) found.push(...(trace.transactions ?? []))
      else if (block <= through) untraced.push(block)
    }
    ChainInspectorWIRE.consecutive(untraced).forEach(([first, last]) => ChainInspectorWIRE.warnUntraced(first, last))
    return { found, through }
  }

  /** A block's trace; `undefined` when the node has none. */
  private findBlockTrace(block: number): Promise<WireClient.GetBlockTraceResponse> {
    return this.blockTrace(block).catch(error => {
      if (!ChainInspectorWIRE.isMissingTrace(error)) throw error
      log.debug(`[explorer] the node has no trace of WIRE block ${block}: ${error.message}`)
      return undefined
    })
  }

  /**
   * How far past `block` the node has traced, whichever blocks it lacks on the
   * way: a `get_actions` scan passes over those, and reports as its end no
   * block later than the last one traced.
   */
  private async tracedThrough(block: number, end: number): Promise<number> {
    const { block_num_end: scanned } = await this.client.call<WireClient.GetActionsResponse>({
      path: ChainInspectorWIRE.ActionsPath,
      params: { receiver: ChainInspectorWIRE.OnblockAccount, action: ChainInspectorWIRE.NoAction, block_num_start: block, block_num_end: end }
    })
    return scanned
  }

  /**
   * The transactions of blocks `[start, end]` with an action of or to a target,
   * up to the last block every target's search scanned.
   */
  private async targetTransactions(
    start: number,
    end: number,
    targets: string[]
  ): Promise<ChainInspectorWIRE.BlockScan<WireClient.TraceTransaction>> {
    const scans = await Promise.all(
        targets.flatMap(target => [
          this.actionsInRange(start, end, { account: target, include_notifications: true }),
          this.actionsInRange(start, end, { receiver: target, include_notifications: true })
        ])
      ),
      through = Math.min(...scans.map(scan => scan.through)),
      records = scans.flatMap(scan => scan.found).filter(record => record.block_num <= through),
      ids = new Set(records.map(record => record.trx_id)),
      blocks = uniq(records.map(record => record.block_num)).toSorted((left, right) => left - right),
      traces = await mapSeries(blocks, block => this.blockTrace(block))
    return {
      found: traces.flatMap(trace => trace?.transactions ?? []).filter(transaction => ids.has(transaction.id)),
      through
    }
  }

  /** A block's trace. */
  private blockTrace(block: number): Promise<WireClient.GetBlockTraceResponse> {
    return this.client.call<WireClient.GetBlockTraceResponse>({
      path: ChainInspectorWIRE.BlockTracePath,
      params: { block_num: block }
    })
  }

  /**
   * Every `get_actions` record in `[start, end]` matching `filter`, paging as
   * the node clamps, up to the last block it has traced.
   */
  private async actionsInRange(
    start: number,
    end: number,
    filter: Partial<WireClient.GetActionsRequest>
  ): Promise<ChainInspectorWIRE.BlockScan<WireClient.TraceActionRecord>> {
    const found: WireClient.TraceActionRecord[] = []
    let from = start
    while (from <= end) {
      const page = await this.client.call<WireClient.GetActionsResponse>({
        path: ChainInspectorWIRE.ActionsPath,
        params: { ...filter, block_num_start: from, block_num_end: end }
      })
      found.push(...page.actions)
      if (page.block_num_end < from) break
      from = page.block_num_end + 1
    }
    return { found, through: from - 1 }
  }

  /** The first block at or after `time` (head + 1 when none is yet). */
  private async firstBlockAtOrAfter(time: Date): Promise<number> {
    const head = (await this.client.v1.chain.get_info()).head_block_num.toNumber(),
      timeOf = async (block: number) =>
        (await this.client.v1.chain.get_block_info(block)).timestamp.toDate().getTime(),
      target = time.getTime()
    if ((await timeOf(head)) < target) return head + 1
    let low = ChainInspectorWIRE.FirstBlock,
      high = head
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if ((await timeOf(middle)) < target) low = middle + 1
      else high = middle
    }
    return low
  }

  /** A traced transaction, decoded into an action tree. */
  private async decode(
    trace: WireClient.TraceTransaction,
    irreversibleBlock: number
  ): Promise<DecodedTransaction> {
    const actions = sortBy(trace.actions, action => action.action_ordinal ?? action.global_sequence),
      decoded = await Promise.all(actions.map(action => this.decodeAction(action))),
      byOrdinal = new Map(
        actions.map((action, index): [number, DecodedCall] => [action.action_ordinal, decoded[index]])
      ),
      parentOf = (action: WireClient.TraceAction) =>
        (action.creator_action_ordinal ?? 0) > 0
          ? byOrdinal.get(action.creator_action_ordinal)
          : undefined
    actions.forEach((action, index) => parentOf(action)?.calls.push(decoded[index]))
    const roots = decoded.filter((_call, index) => parentOf(actions[index]) == null),
      sender = actions.find(action => (action.creator_action_ordinal ?? 0) === 0)
        ?.authorization?.[0]?.actor,
      status =
        trace.block_num <= irreversibleBlock
          ? WireClient.BlockTraceStatus.irreversible
          : WireClient.BlockTraceStatus.pending
    return this.interfaces.addressBook.labelTransaction({
      chain: ChainKind.WIRE,
      id: trace.id,
      block: trace.block_num,
      time: ChainInspectorWIRE.blockTime(trace.block_time),
      status: TransactionStatus.success,
      sender: this.reference(sender ?? ""),
      calls: roots,
      balanceChanges: [],
      details: [
        { name: ChainInspectorWIRE.BlockStatusName, type: ChainInspectorWIRE.StatusType, value: status },
        ...(trace.cpu_usage_us != null
          ? [{ name: ChainInspectorWIRE.CpuName, type: ChainInspectorWIRE.MicrosecondsType, value: trace.cpu_usage_us }]
          : []),
        ...(trace.net_usage_words != null
          ? [{ name: ChainInspectorWIRE.NetName, type: ChainInspectorWIRE.WordsType, value: trace.net_usage_words }]
          : [])
      ]
    })
  }

  /** One traced action: its arguments (typed from the ABI), authorization and usage. */
  private async decodeAction(action: WireClient.TraceAction): Promise<DecodedCall> {
    const kind =
        (action.creator_action_ordinal ?? 0) === 0
          ? CallKind.action
          : action.receiver !== action.account
            ? CallKind.notification
            : CallKind.inlineAction,
      abi = await this.abiFor(action.account),
      fields = abi == null ? [] : ChainInspectorWIRE.actionFields(abi, action.name),
      params = await this.actionParams(action)
    return {
      kind,
      to: this.reference(action.receiver),
      function: `${action.account}${ChainInspectorWIRE.ActionSeparator}${action.name}`,
      arguments:
        params == null
          ? [{ name: ChainInspectorWIRE.RawDataName, type: ChainInspectorWIRE.BytesType, value: DecodedValue.HexPrefix + action.data }]
          : Object.entries(params).map(([name, value]) => {
              const type = fields.find(field => field.name === name)?.type ?? ChainInspectorWIRE.UnknownType
              return { name, type, value: ChainInspectorWIRE.argumentValue(type, value) }
            }),
      accounts: [],
      result:
        action.return_data != null
          ? [{ name: ChainInspectorWIRE.ReturnName, type: ChainInspectorWIRE.UnknownType, value: DecodedValue.fromJson(action.return_data) }]
          : [],
      ...(params == null &&
        action.decode_error != null && {
          error: { name: ChainInspectorWIRE.DecodeErrorName, message: action.decode_error, arguments: [] }
        }),
      events: [],
      calls: [],
      details: ChainInspectorWIRE.actionDetails(action)
    }
  }

  /** An action's data as named values: the node's decoding, else this ABI's, else `undefined`. */
  private async actionParams(action: WireClient.TraceAction): Promise<DecodedValueRecord> {
    if (action.params != null) return DecodedValue.fromJson(action.params) as DecodedValueRecord
    return WireClient.decodeTraceData<Record<string, unknown>>(
      this.abiProvider,
      action.account,
      action
    )
      .then(data => DecodedValue.fromJson(data) as DecodedValueRecord)
      .catch(error => {
        log.debug(`[explorer] ${action.account}::${action.name} data does not decode: ${error}`)
        return undefined
      })
  }

  /** A table's rows at `scope`, as a state entry. */
  private async readTable(
    code: string,
    scope: string,
    table: string,
    limit: number
  ): Promise<StateEntry> {
    // A generic explorer reads any contract's tables by name — the typed
    // getSysioContract accessor only covers the generated sysio.* tables.
    return this.client.v1.chain
      .get_table_rows({ code, scope, table, json: true, limit })
      .then(response => ({
        kind: StateEntryKind.table,
        name: table,
        address: scope,
        value: DecodedValue.fromJson(response.rows)
      }))
      .catch(error => {
        log.debug(`[explorer] ${code} table ${table} at ${scope} unreadable: ${error}`)
        return {
          kind: StateEntryKind.table,
          name: table,
          address: scope,
          error: {
            name: ChainInspectorWIRE.UnreadableName,
            message: error instanceof Error ? error.message : String(error),
            arguments: []
          }
        }
      })
  }

  /** A contract's ABI: the one bound in the interfaces, else the chain's. */
  private async abiFor(account: string): Promise<ABI> {
    const bound = this.interfaces.forAddress(ChainKind.WIRE, account)
    if (bound != null) return bound.abi
    return this.abiCache
      .getAbi(account)
      .then(abi => {
        this.interfaces.add(
          ContractInterface.createWIRE(abi, ChainInspectorWIRE.ChainSource, account, account)
        )
        return abi
      })
      .catch(error => {
        log.debug(`[explorer] no ABI for ${account}: ${error}`)
        return undefined
      })
  }

  /** An account as a labelled reference. */
  private reference(account: string): ContractReference {
    return this.interfaces.addressBook.reference(ChainKind.WIRE, account)
  }
}

export namespace ChainInspectorWIRE {
  /** The trace API's action search. */
  export const ActionsPath = "/v1/trace_api/get_actions"
  /** The trace API's block trace. */
  export const BlockTracePath = "/v1/trace_api/get_block"
  /** The trace API's transaction trace. */
  export const TransactionTracePath = "/v1/trace_api/get_transaction_trace"
  /** How long after a following window's end its last blocks may still arrive, in milliseconds. */
  export const ArrivalGraceMs = 2_000
  /** The first block of a WIRE chain. */
  export const FirstBlock = 1
  /** Separator between an action's contract and name. */
  export const ActionSeparator = "::"
  /** Separator between an authorization's actor and permission. */
  export const PermissionSeparator = "@"
  /** The implicit per-block transaction's contract. */
  export const OnblockAccount = "sysio"
  /** The implicit per-block transaction's action. */
  export const OnblockAction = "onblock"
  /** The timezone suffix block times are written without (they are UTC). */
  export const UtcSuffix = "Z"
  /** A time spelling that already names its zone. */
  export const ZonedTimePattern = /(?:Z|[+-]\d{2}:?\d{2})$/
  /** The `source` of an interface read from the chain. */
  export const ChainSource = "chain"
  /** The argument name of undecoded action data. */
  export const RawDataName = "data"
  /** The result name of a decoded return value. */
  export const ReturnName = "return"
  /** The error name of a node-side decoding failure. */
  export const DecodeErrorName = "decode_error"
  /** The error name of an unreadable table. */
  export const UnreadableName = "unreadable"
  /** The detail name of a transaction's block finality. */
  export const BlockStatusName = "blockStatus"
  /** The detail name of billed CPU. */
  export const CpuName = "cpuUsage"
  /** The detail name of billed NET. */
  export const NetName = "netUsage"
  /** The detail name of an action's authorization. */
  export const AuthorizationName = "authorization"
  /** The detail name of an action's RAM changes. */
  export const RamDeltasName = "ramDeltas"
  /** The detail name of an action's global sequence. */
  export const GlobalSequenceName = "globalSequence"
  /** The ABI `bytes` type. */
  export const BytesType = "bytes"

  /**
   * An action argument as a decoded value. The node spells `bytes` as bare
   * hex; it gets the `0x` every chain's byte strings carry.
   *
   * @param type - The argument's ABI type.
   * @param value - Its value as the node decoded it.
   * @returns The decoded value.
   */
  export function argumentValue(type: string, value: unknown): DecodedValue {
    return match({ type, value })
      .with({ type: BytesType, value: P.string }, ({ value: hex }) => DecodedValue.HexPrefix + hex)
      .otherwise(() => DecodedValue.fromJson(value))
  }
  /** The type spelling of a value without an ABI type. */
  export const UnknownType = "?"
  /** The detail type of a finality status. */
  export const StatusType = "status"
  /** The detail type of microseconds. */
  export const MicrosecondsType = "µs"
  /** The detail type of NET words. */
  export const WordsType = "words"
  /** The detail type of bytes. */
  export const ByteCountType = "bytes"
  /** The detail type of a permission list. */
  export const PermissionsType = "permissions"
  /** The detail type of a sequence number. */
  export const SequenceType = "sequence"
  /** The sign written before a RAM increase. */
  export const PositiveSign = "+"
  /** Separator between list items in a detail. */
  export const ListSeparator = ", "
  /** One millisecond: the instant after a window's end. */
  export const InstantMs = 1

  /** The HTTP status of a block the trace API has no trace of. */
  export const MissingTraceStatus = 404

  /** An action name no contract has: a search for it scans blocks and finds nothing. */
  export const NoAction = "noaction"

  /** Consecutive blocks: the first and the last. */
  export type BlockRange = [first: number, last: number]

  /**
   * Blocks as the runs of consecutive ones they make up.
   *
   * @param blocks - The blocks, ascending.
   * @returns Each run's first and last block.
   */
  export function consecutive(blocks: number[]): BlockRange[] {
    return blocks.reduce<BlockRange[]>((ranges, block) => {
      const latest = ranges.at(-1)
      if (latest?.[1] === block - 1) latest[1] = block
      else ranges.push([block, block])
      return ranges
    }, [])
  }

  /**
   * Warn that the transactions of some blocks are not shown.
   *
   * @param first - The first block the node has no trace of.
   * @param last - The last.
   */
  export function warnUntraced(first: number, last: number): void {
    log.warn(
      `[explorer] the node has no trace of WIRE ${first === last ? `block ${first}; its` : `blocks ${first} through ${last}; their`} transactions are not shown`
    )
  }

  /** What reading a range of blocks found, and how far the node could be read. */
  export interface BlockScan<T> {
    /** What was found, oldest first. */
    found: T[]
    /** The last block read in full; the one before the range when none was. */
    through: number
  }

  /**
   * Whether a block read failed only because the node has no trace of that
   * block: not yet, when its trace store is behind its head.
   *
   * @param error - The error a `get_block` request threw.
   * @returns `true` when the trace is missing.
   */
  export function isMissingTrace(error: unknown): boolean {
    return error instanceof APIError && error.response.status === MissingTraceStatus
  }

  /**
   * A block time (UTC, written without a zone) as a `Date`.
   *
   * @param time - The trace API's block time.
   * @returns The instant.
   */
  export function blockTime(time: string): Date {
    return new Date(ZonedTimePattern.test(time) ? time : `${time}${UtcSuffix}`)
  }

  /**
   * Whether a transaction is a block's implicit `sysio::onblock`.
   *
   * @param transaction - The traced transaction.
   * @returns `true` for an onblock-only transaction.
   */
  export function isOnblock(transaction: WireClient.TraceTransaction): boolean {
    return transaction.actions.every(
      action => action.account === OnblockAccount && action.name === OnblockAction
    )
  }

  /**
   * An action's fields from its ABI (its struct, base structs first).
   *
   * @param abi - The contract's ABI.
   * @param action - The action name.
   * @returns The fields; none when the ABI does not declare the action.
   */
  export function actionFields(abi: ABI, action: string): ABI.Field[] {
    const type = abi.getActionType(action)
    return type == null ? [] : structFields(abi, type)
  }

  /** A struct's fields, its base's first. */
  function structFields(abi: ABI, type: string): ABI.Field[] {
    const struct = abi.structs.find(candidate => candidate.name === type)
    return struct == null
      ? []
      : [...(struct.base ? structFields(abi, struct.base) : []), ...struct.fields]
  }

  /**
   * An action's authorization, RAM changes and usage as details.
   *
   * @param action - The traced action.
   * @returns The details.
   */
  export function actionDetails(action: WireClient.TraceAction): DecodedArgument[] {
    const authorization = (action.authorization ?? []).map(
        level => `${level.actor}${PermissionSeparator}${level.permission}`
      ),
      ramDeltas = (action.account_ram_deltas ?? []).map(
        ({ account, delta }) => `${account} ${delta > 0 ? PositiveSign : ""}${delta}`
      )
    return [
      ...(authorization.length > 0
        ? [{ name: AuthorizationName, type: PermissionsType, value: uniq(authorization).join(ListSeparator) }]
        : []),
      ...(ramDeltas.length > 0
        ? [{ name: RamDeltasName, type: ByteCountType, value: ramDeltas.join(ListSeparator) }]
        : []),
      ...(action.cpu_usage_us != null
        ? [{ name: CpuName, type: MicrosecondsType, value: action.cpu_usage_us }]
        : []),
      ...(action.global_sequence != null
        ? [{ name: GlobalSequenceName, type: SequenceType, value: action.global_sequence }]
        : [])
    ]
  }
}
