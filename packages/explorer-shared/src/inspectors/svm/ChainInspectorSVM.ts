import Assert from "node:assert"
import { setTimeout as delay } from "node:timers/promises"

import { Either } from "@3fv/prelude-ts"
import {
  AnchorError,
  BN,
  BorshAccountsCoder,
  BorshEventCoder,
  BorshInstructionCoder,
  LangErrorCode,
  LangErrorMessage,
  utils,
  type Idl
} from "@coral-xyz/anchor"
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token"
import {
  AddressLookupTableProgram,
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  STAKE_CONFIG_ID,
  StakeProgram,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_EPOCH_SCHEDULE_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RECENT_BLOCKHASHES_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_REWARDS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SYSVAR_SLOT_HISTORY_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  TransactionInstruction,
  type ComputeBudgetInstructionType,
  type ConfirmedSignatureInfo,
  type ParsedInstruction,
  type ParsedTransactionWithMeta,
  type PartiallyDecodedInstruction,
  type TokenBalance
} from "@solana/web3.js"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger, getValue } from "@wireio/shared"
import { camelCase, identity, isPlainObject, mapValues, takeWhile } from "lodash"
import { match, P } from "ts-pattern"

import {
  AddressBook,
  type ContractInterfaceSVM,
  type InterfaceResolver
} from "../../interfaces/index.js"
import {
  CallKind,
  DecodedEvent,
  DecodedValue,
  StateEntryKind,
  TransactionStatus,
  type BalanceChange,
  type ContractReference,
  type ContractState,
  type DecodedArgument,
  type DecodedCall,
  type DecodedError,
  type DecodedTransaction,
  type NativeAmount,
  type StateEntry
} from "../../model/index.js"
import { TimeWindow } from "../../time/index.js"
import { collectAsyncIterable } from "../../utils/index.js"
import {
  ChainInspector,
  type ActivityOptions,
  type StateOptions
} from "../ChainInspector.js"

const log = getLogger(__filename)

/**
 * The Solana backend of {@link ChainInspector}: reads parsed transactions,
 * rebuilds each top-level instruction's cross-program invocation tree, decodes
 * Anchor instructions, accounts and events with the programs' IDLs (system and
 * token instructions arrive already parsed by the RPC), attributes every
 * `Program data:` event and `Program log:` line to the invocation that wrote it,
 * and names failures with Anchor's error codes.
 */
export class ChainInspectorSVM implements ChainInspector {
  /** The chain. */
  readonly chain = ChainKind.SVM
  /** The interfaces and labels decoding uses. */
  readonly interfaces: InterfaceResolver
  private readonly connection: Connection
  private readonly coders = new Map<string, ChainInspectorSVM.Coders>()

  /**
   * @param context - The solana-test-validator RPC endpoint and the interfaces.
   *   Its address book learns the well-known programs' and sysvars' labels
   *   (`spl-token-2022`, `sysvar:rent`), unless it already names those accounts.
   */
  constructor(context: ChainInspector.Context) {
    this.interfaces = context.interfaces
    this.connection = new Connection(context.endpoint, ChainInspectorSVM.Commitment)
    Object.entries(ChainInspectorSVM.WellKnownLabels).forEach(([address, label]) =>
      this.interfaces.addressBook.setDefault(ChainKind.SVM, address, label)
    )
  }

  /** @inheritDoc */
  close(): void {
    // A Connection holds no socket until a subscription opens one; nothing to release.
  }

  /** @inheritDoc */
  async state(target: string, options: StateOptions = {}): Promise<ContractState> {
    const { limit = ChainInspector.DefaultStateLimit } = options,
      slot = await this.connection.getSlot(ChainInspectorSVM.Commitment),
      targetKey = new PublicKey(target),
      info = await this.connection.getAccountInfo(targetKey)
    Assert.ok(info != null, `ChainInspectorSVM: no account ${target}`)
    const entries =
      options.account != null
        ? [await this.readAccount(new PublicKey(options.account))]
        : info.executable
          ? await this.readProgramAccounts(targetKey, limit)
          : [await this.readAccount(targetKey)]
    return this.interfaces.addressBook.labelState({
      chain: ChainKind.SVM,
      target: this.reference(target),
      block: slot,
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
      pollIntervalMs = ChainInspector.DefaultPollIntervalMs,
      arrivalGraceMs = ChainInspectorSVM.ArrivalGraceMs,
      signal
    } = options
    Assert.ok(
      targets.length > 0,
      "ChainInspectorSVM: Solana activity needs at least one program or account address"
    )
    const keys = targets.map(target => new PublicKey(target)),
      newest = new Map<string, string>(),
      seen = new Set<string>()
    let read = (key: PublicKey) => this.signaturesInWindow(key, window, newest),
      pending: ConfirmedSignatureInfo[] = []
    while (!signal?.aborted) {
      const closed = TimeWindow.hasClosed(window, arrivalGraceMs),
        infos = [...pending, ...(await Promise.all(keys.map(read))).flat()],
        missing: ConfirmedSignatureInfo[] = [],
        undated: ConfirmedSignatureInfo[] = []
      for (const info of ChainInspectorSVM.oldestFirst(infos, seen)) {
        const transaction = await this.findTransaction(info.signature),
          time = info.blockTime == null ? transaction?.time : ChainInspectorSVM.blockTime(info.blockTime)
        if (transaction == null) {
          missing.push(info)
        } else if (time == null) {
          undated.push(info)
        } else {
          seen.add(info.signature)
          if (TimeWindow.contains(window, time)) yield { ...transaction, time: transaction.time ?? time }
        }
      }
      if (closed) {
        missing.forEach(({ signature }) =>
          log.warn(`[explorer] the node lists ${signature} but does not have its transaction; it is not shown`)
        )
        undated.forEach(({ signature }) =>
          log.warn(`[explorer] the node does not know when ${signature} ran, so it may not be in the window; it is not shown`)
        )
        return
      }
      pending = [...missing, ...undated]
      read = key => this.signaturesSince(key, window, newest)
      await delay(pollIntervalMs, undefined, { signal }).catch(error => {
        log.debug(`[explorer] Solana follow wait ended: ${error}`)
      })
    }
  }

  /** @inheritDoc */
  async transaction(id: string): Promise<DecodedTransaction> {
    const transaction = await this.findTransaction(id)
    Assert.ok(transaction != null, `ChainInspectorSVM: no transaction ${id}`)
    return transaction
  }

  /** A transaction, when the node has it: a node may list a signature before it does, or after it no longer does. */
  private async findTransaction(id: string): Promise<DecodedTransaction> {
    const parsed = await this.connection.getParsedTransaction(id, {
      commitment: ChainInspectorSVM.Commitment,
      maxSupportedTransactionVersion: ChainInspectorSVM.MaxTransactionVersion
    })
    return parsed?.meta == null ? undefined : this.decode(id, parsed)
  }

  /**
   * The signatures of `key` inside `window`, and those the node lists without
   * a block time, newest page first, recording the newest seen. The list is
   * newest first, so it is read no further than the first from before the
   * window.
   */
  private async signaturesInWindow(
    key: PublicKey,
    window: TimeWindow,
    newest: Map<string, string>
  ): Promise<ConfirmedSignatureInfo[]> {
    const collected: ConfirmedSignatureInfo[] = []
    let pages = 0
    for await (const infos of this.signaturePages(key)) {
      pages++
      if (pages === 1) newest.set(key.toBase58(), infos[0].signature)
      const recent = takeWhile(
        infos,
        info => info.blockTime == null || ChainInspectorSVM.blockTime(info.blockTime) >= window.from
      )
      collected.push(...recent.filter(info => ChainInspectorSVM.mayBeIn(window, info)))
      if (recent.length < infos.length) return collected
      if (pages === ChainInspectorSVM.MaxSignaturePages) {
        log.warn(
          `[explorer] ${key.toBase58()}: window history runs past ${ChainInspectorSVM.MaxSignaturePages} pages; showing the newest`
        )
        return collected
      }
    }
    return collected
  }

  /**
   * The signatures of `key` newer than the newest already seen that are inside
   * `window`, and those the node lists without a block time, recording the
   * newest seen.
   */
  private async signaturesSince(
    key: PublicKey,
    window: TimeWindow,
    newest: Map<string, string>
  ): Promise<ConfirmedSignatureInfo[]> {
    const infos = (await collectAsyncIterable(this.signaturePages(key, newest.get(key.toBase58())))).flat()
    if (infos.length > 0) newest.set(key.toBase58(), infos[0].signature)
    return infos.filter(info => ChainInspectorSVM.mayBeIn(window, info))
  }

  /**
   * The signatures of `key`, newest first, a page at a time: all of them, or
   * those newer than `until`.
   */
  private async *signaturePages(key: PublicKey, until?: string): AsyncGenerator<ConfirmedSignatureInfo[]> {
    let before: string, infos: ConfirmedSignatureInfo[]
    do {
      infos = await this.connection.getSignaturesForAddress(
        key,
        {
          limit: ChainInspectorSVM.SignaturePageSize,
          ...(until != null && { until }),
          ...(before != null && { before })
        },
        ChainInspectorSVM.Commitment
      )
      if (infos.length > 0) yield infos
      before = infos.at(-1)?.signature
    } while (infos.length === ChainInspectorSVM.SignaturePageSize)
  }

  /** A parsed transaction, decoded. */
  private decode(id: string, parsed: ParsedTransactionWithMeta): DecodedTransaction {
    const { meta, slot, blockTime, transaction } = parsed,
      accountKeys = transaction.message.accountKeys.map(account => account.pubkey.toBase58()),
      calls = this.buildCalls(parsed),
      { logMessages } = meta,
      logs = logMessages ?? [],
      error = meta.err == null ? undefined : this.decodeFailure(meta.err, logs, calls)
    this.attributeLogs(calls, logs)
    const failing = error == null ? undefined : ChainInspectorSVM.failingCall(meta.err, calls)
    if (failing != null) failing.error = error
    return this.interfaces.addressBook.labelTransaction({
      chain: ChainKind.SVM,
      id,
      block: slot,
      ...(blockTime != null && { time: ChainInspectorSVM.blockTime(blockTime) }),
      status: error == null ? TransactionStatus.success : TransactionStatus.failed,
      sender: this.reference(accountKeys[0]),
      fee: ChainInspectorSVM.sol(BigInt(meta.fee)),
      calls,
      ...(error != null && { error }),
      balanceChanges: [
        ...this.solBalanceChanges(accountKeys, meta.preBalances, meta.postBalances),
        ...this.tokenBalanceChanges(accountKeys, meta.preTokenBalances, meta.postTokenBalances)
      ],
      details: [
        ...(meta.computeUnitsConsumed != null
          ? [
              {
                name: ChainInspectorSVM.ComputeUnitsName,
                type: ChainInspectorSVM.ComputeUnitsType,
                value: BigInt(meta.computeUnitsConsumed)
              }
            ]
          : []),
        {
          name: ChainInspectorSVM.SignaturesName,
          type: ChainInspectorSVM.CountType,
          value: transaction.signatures.length
        }
      ]
    })
  }

  /** Every top-level instruction with its inner instructions nested by stack height. */
  private buildCalls(parsed: ParsedTransactionWithMeta): DecodedCall[] {
    const { transaction, meta } = parsed,
      innerByIndex = new Map(
        (meta.innerInstructions ?? []).map(
          (inner): [number, ChainInspectorSVM.AnyInstruction[]] => [inner.index, inner.instructions]
        )
      )
    return transaction.message.instructions.map((instruction, index) => {
      const root = this.decodeInstruction(instruction, CallKind.instruction),
        stack: ChainInspectorSVM.StackedCall[] = [
          { call: root, height: ChainInspectorSVM.TopLevelStackHeight }
        ]
      ;(innerByIndex.get(index) ?? []).forEach(inner => {
        const { stackHeight } = inner as ChainInspectorSVM.StackHeightCarrier,
          height = stackHeight ?? ChainInspectorSVM.TopLevelStackHeight + 1,
          call = this.decodeInstruction(inner, CallKind.innerInstruction)
        while (stack.length > 1 && stack.at(-1).height >= height) stack.pop()
        stack.at(-1).call.calls.push(call)
        stack.push({ call, height })
      })
      return root
    })
  }

  /** One instruction: RPC-parsed (system, token, …) or Anchor-decoded with its program's IDL. */
  private decodeInstruction(
    instruction: ChainInspectorSVM.AnyInstruction,
    kind: CallKind
  ): DecodedCall {
    const programId = instruction.programId.toBase58(),
      base: DecodedCall = {
        kind,
        to: this.reference(programId),
        function: "",
        arguments: [],
        accounts: [],
        result: [],
        events: [],
        calls: [],
        details: []
      }
    return match(instruction)
      .with({ parsed: P._ }, parsedInstruction => ({
        ...base,
        to: {
          ...base.to,
          label: base.to.label ?? (parsedInstruction as ParsedInstruction).program
        },
        ...ChainInspectorSVM.parsedFields((parsedInstruction as ParsedInstruction).parsed)
      }))
      .with({ programId: P.when(id => ComputeBudgetProgram.programId.equals(id as PublicKey)) }, budget => ({
        ...base,
        ...ChainInspectorSVM.computeBudgetFields((budget as PartiallyDecodedInstruction).data)
      }))
      .otherwise(partial => ({
        ...base,
        ...this.decodeAnchorInstruction(programId, partial as PartiallyDecodedInstruction)
      }))
  }

  /** An instruction of an Anchor program decoded with its IDL (raw data when it has none). */
  private decodeAnchorInstruction(
    programId: string,
    instruction: PartiallyDecodedInstruction
  ): ChainInspectorSVM.InstructionFields {
    const coders = this.codersFor(programId),
      decoded =
        coders == null
          ? null
          : getValue(() => coders.instruction.decode(instruction.data, ChainInspectorSVM.Base58), null),
      definition =
        decoded == null
          ? undefined
          : coders.contractInterface.idl.instructions.find(
              candidate => ChainInspectorSVM.sameName(candidate.name, decoded.name)
            )
    if (decoded == null || definition == null)
      return {
        function: ChainInspectorSVM.UnknownInstruction,
        arguments: [
          { name: ChainInspectorSVM.RawDataName, type: ChainInspectorSVM.Base58, value: instruction.data }
        ],
        accounts: instruction.accounts.map((account, index) =>
          ChainInspectorSVM.accountArgument(String(index), account)
        )
      }
    const idl = coders.contractInterface.idl,
      accountNames = ChainInspectorSVM.flattenAccounts(definition.accounts)
    return {
      function: definition.name,
      selector: DecodedValue.bytesToHex(definition.discriminator),
      arguments: definition.args.map(arg => ({
        name: arg.name,
        type: ChainInspectorSVM.typeName(arg.type),
        value: ChainInspectorSVM.toDecodedValue(
          arg.type,
          ChainInspectorSVM.member(decoded.data, arg.name),
          idl
        )
      })),
      accounts: instruction.accounts.map((account, index) =>
        ChainInspectorSVM.accountArgument(
          accountNames[index] ??
            `${ChainInspectorSVM.RemainingAccountName}${index - accountNames.length}`,
          account
        )
      )
    }
  }

  /** Walk the log lines, attributing events, log lines, compute use and failures to calls. */
  private attributeLogs(calls: DecodedCall[], logs: string[]): void {
    const invocations = calls.flatMap(ChainInspectorSVM.preorder),
      stack: DecodedCall[] = []
    let next = 0
    logs.forEach(line =>
      match(line)
        .with(P.string.regex(ChainInspectorSVM.InvokePattern), () => {
          stack.push(invocations[next++])
        })
        .with(P.string.regex(ChainInspectorSVM.DataPattern), () => {
          const current = stack.at(-1)
          current?.events.push(
            this.decodeEvent(current.to, line.slice(ChainInspectorSVM.DataPrefix.length))
          )
        })
        .with(P.string.regex(ChainInspectorSVM.LogPattern), () => {
          stack.at(-1)?.details.push({
            name: ChainInspectorSVM.LogName,
            type: ChainInspectorSVM.LogType,
            value: line.slice(ChainInspectorSVM.LogPrefix.length)
          })
        })
        .with(P.string.regex(ChainInspectorSVM.ConsumedPattern), () => {
          const [, consumed] = ChainInspectorSVM.ConsumedPattern.exec(line)
          stack.at(-1)?.details.push({
            name: ChainInspectorSVM.ComputeUnitsName,
            type: ChainInspectorSVM.ComputeUnitsType,
            value: BigInt(consumed)
          })
        })
        .with(P.string.regex(ChainInspectorSVM.FailedPattern), () => {
          const current = stack.pop(),
            [, reason] = ChainInspectorSVM.FailedPattern.exec(line)
          if (current != null)
            current.error ??= { name: ChainInspectorSVM.FailedName, message: reason, arguments: [] }
        })
        .with(P.string.regex(ChainInspectorSVM.SuccessPattern), () => {
          stack.pop()
        })
        .otherwise(() => undefined)
    )
  }

  /** A `Program data:` payload decoded as an event of the emitting program's IDL. */
  private decodeEvent(emitter: ContractReference, payload: string): DecodedEvent {
    const coders = this.codersFor(emitter.address),
      decoded =
        coders == null
          ? null
          : getValue(() => coders.event.decode(payload), null)
    if (decoded == null)
      return { emitter, name: DecodedEvent.UnknownName, arguments: [], raw: payload }
    const idl = coders.contractInterface.idl,
      typeDefinition = ChainInspectorSVM.typeDefinition(idl, decoded.name),
      fields = match(typeDefinition?.type)
        .with({ kind: ChainInspectorSVM.StructKind, fields: P.array({ name: P.string }) }, ({ fields }) =>
          fields as ChainInspectorSVM.IdlField[]
        )
        .otherwise(() => [])
    return {
      emitter,
      name: decoded.name,
      arguments:
        fields.length > 0
          ? fields.map(field => ({
              name: field.name,
              type: ChainInspectorSVM.typeName(field.type),
              value: ChainInspectorSVM.toDecodedValue(
                field.type,
                ChainInspectorSVM.member(decoded.data, field.name),
                idl
              )
            }))
          : Object.entries(decoded.data ?? {}).map(([name, value]) => ({
              name,
              type: ChainInspectorSVM.UnknownType,
              value: ChainInspectorSVM.fromAnchorValue(value)
            }))
    }
  }

  /** A failed transaction's error: Anchor's own report from the logs, else the IDL's code. */
  private decodeFailure(
    err: ParsedTransactionWithMeta["meta"]["err"],
    logs: string[],
    calls: DecodedCall[]
  ): DecodedError {
    const anchorError = getValue(() => AnchorError.parse(logs), null)
    if (anchorError != null)
      return {
        name: anchorError.error.errorCode.code,
        code: String(anchorError.error.errorCode.number),
        message: anchorError.error.errorMessage,
        arguments: [
          ...(anchorError.error.comparedValues ?? []).map((value, index) => ({
            name: `${ChainInspectorSVM.ComparedName}${index}`,
            type: ChainInspectorSVM.UnknownType,
            value: String(value)
          }))
        ]
      }
    return match(err as unknown)
      .with(
        { InstructionError: [P.number, { Custom: P.number }] },
        ({ InstructionError: [index, { Custom: code }] }) =>
          this.customError(calls[index]?.to.address, code)
      )
      .with({ InstructionError: [P.number, P.string] }, ({ InstructionError: [, reason] }) => ({
        name: reason,
        arguments: []
      }))
      .with(P.string, reason => ({ name: reason, arguments: [] }))
      .otherwise(() => ({ name: JSON.stringify(err), arguments: [] }))
  }

  /** A custom program error code named by the program's IDL, or by Anchor's framework codes. */
  private customError(programId: string, code: number): DecodedError {
    const idlError = this.codersFor(programId)?.contractInterface.idl.errors?.find(
      candidate => candidate.code === code
    )
    return idlError != null
      ? { name: idlError.name, code: String(code), message: idlError.msg, arguments: [] }
      : {
          name: ChainInspectorSVM.LangErrorNames.get(code) ?? ChainInspectorSVM.CustomErrorName,
          code: String(code),
          message: LangErrorMessage.get(code),
          arguments: []
        }
  }

  /** SOL balance changes, by account. */
  private solBalanceChanges(
    accountKeys: string[],
    before: number[],
    after: number[]
  ): BalanceChange[] {
    return accountKeys
      .map((address, index) => ({ address, before: before[index], after: after[index] }))
      .filter(change => change.before !== change.after)
      .map(change => ({
        account: this.reference(change.address),
        before: ChainInspectorSVM.sol(BigInt(change.before)),
        after: ChainInspectorSVM.sol(BigInt(change.after))
      }))
  }

  /** Token balance changes, by token account. */
  private tokenBalanceChanges(
    accountKeys: string[],
    before: TokenBalance[],
    after: TokenBalance[]
  ): BalanceChange[] {
    const indexes = new Set([...(before ?? []), ...(after ?? [])].map(balance => balance.accountIndex)),
      find = (balances: TokenBalance[], index: number) =>
        (balances ?? []).find(balance => balance.accountIndex === index)
    return Array.from(indexes)
      .map(index => ({ index, before: find(before, index), after: find(after, index) }))
      .filter(change => change.before?.uiTokenAmount.amount !== change.after?.uiTokenAmount.amount)
      .map(({ index, before: start, after: end }) => {
        const { mint, uiTokenAmount } = end ?? start,
          symbol = this.interfaces.addressBook.label(ChainKind.SVM, mint) ?? mint,
          amount = (balance: TokenBalance): NativeAmount => ({
            value: BigInt(balance?.uiTokenAmount.amount ?? 0),
            symbol,
            decimals: uiTokenAmount.decimals
          })
        return {
          account: this.reference(accountKeys[index]),
          before: amount(start),
          after: amount(end)
        }
      })
  }

  /** Every account the program owns, decoded, at most `limit` of each account type. */
  private async readProgramAccounts(
    programId: PublicKey,
    limit: number
  ): Promise<StateEntry[]> {
    const accounts = await this.connection.getProgramAccounts(programId),
      entries = accounts.map(({ pubkey, account }) =>
        this.decodeAccount(programId.toBase58(), pubkey.toBase58(), account.data)
      ),
      perType = new Map<string, number>()
    return entries
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .filter(entry => {
        const count = (perType.get(entry.name) ?? 0) + 1
        perType.set(entry.name, count)
        return count <= limit
      })
  }

  /** One account, decoded with its owner program's IDL. */
  private async readAccount(address: PublicKey): Promise<StateEntry> {
    const info = await this.connection.getAccountInfo(address)
    Assert.ok(info != null, `ChainInspectorSVM: no account ${address.toBase58()}`)
    return this.decodeAccount(info.owner.toBase58(), address.toBase58(), info.data)
  }

  /** Account data decoded by discriminator with its owner program's IDL. */
  private decodeAccount(owner: string, address: string, data: Buffer): StateEntry {
    const coders = this.codersFor(owner),
      definition = coders?.contractInterface.idl.accounts?.find(candidate =>
        data.subarray(0, candidate.discriminator.length).equals(Buffer.from(candidate.discriminator))
      )
    if (coders == null || definition == null)
      return {
        kind: StateEntryKind.account,
        name: ChainInspectorSVM.UnknownAccount,
        address,
        value: DecodedValue.bytesToHex(data)
      }
    return Either.try(() => coders.accounts.decode(definition.name, data))
      .map(
        (decoded): StateEntry => ({
          kind: StateEntryKind.account,
          name: definition.name,
          address,
          value: ChainInspectorSVM.toDecodedValue(
            { defined: { name: definition.name } },
            decoded,
            coders.contractInterface.idl
          )
        })
      )
      .getOrElse({
        kind: StateEntryKind.account,
        name: definition.name,
        address,
        error: {
          name: ChainInspectorSVM.UndecodableName,
          arguments: [],
          raw: DecodedValue.bytesToHex(data)
        }
      })
  }

  /** The Anchor coders of a program's IDL, built once; `undefined` without an IDL. */
  private codersFor(programId: string): ChainInspectorSVM.Coders {
    if (programId == null) return undefined
    if (this.coders.has(programId)) return this.coders.get(programId)
    const contractInterface = this.interfaces.forAddress(ChainKind.SVM, programId),
      coders =
        contractInterface == null
          ? undefined
          : Either.try(() => ({
              contractInterface,
              instruction: new BorshInstructionCoder(contractInterface.idl),
              event: new BorshEventCoder(contractInterface.idl),
              accounts: new BorshAccountsCoder(contractInterface.idl)
            }))
              .ifLeft(error =>
                log.warn(`[explorer] ${contractInterface.name} IDL has no usable coders: ${error.message}`)
              )
              .getOrElse(undefined)
    this.coders.set(programId, coders)
    return coders
  }

  /** An address as a labelled reference. */
  private reference(address: string): ContractReference {
    return this.interfaces.addressBook.reference(ChainKind.SVM, address)
  }
}

export namespace ChainInspectorSVM {
  /** The commitment every read uses. */
  export const Commitment = "confirmed"
  /** The newest transaction version decoded. */
  export const MaxTransactionVersion = 0
  /** Milliseconds per second (block times are seconds). */
  export const MsPerSecond = 1_000
  /** How long after a following window's end its last transactions may still be confirmed, in milliseconds. */
  export const ArrivalGraceMs = 3_000
  /** Signatures per `getSignaturesForAddress` page (the RPC maximum). */
  export const SignaturePageSize = 1_000
  /** The most signature pages one window scan reads per address. */
  export const MaxSignaturePages = 50
  /** SOL's symbol. */
  export const SolSymbol = "SOL"
  /** Lamports per SOL, as decimals. */
  export const SolDecimals = 9
  /** The stack height of a top-level instruction. */
  export const TopLevelStackHeight = 1
  /** Anchor instruction data encoding. */
  export const Base58 = "base58"
  /** The function name of an instruction no IDL decodes. */
  export const UnknownInstruction = "<unknown instruction>"
  /** The account name of an account no IDL names. */
  export const UnknownAccount = "<unknown account>"
  /** The name prefix of accounts past an instruction's declared ones. */
  export const RemainingAccountName = "remaining"
  /** The argument name of undecoded instruction data. */
  export const RawDataName = "data"
  /** The label of the compute budget program (the RPC's spelling of program names). */
  export const ComputeBudgetProgramName = "compute-budget"
  /** The label of the system program, as the RPC names the programs it parses. */
  export const SystemProgramName = "system"
  /** The label of the stake program, as the RPC names it. */
  export const StakeProgramName = "stake"
  /** The label of the address lookup table program, as the RPC names it. */
  export const AddressLookupTableProgramName = "address-lookup-table"
  /** The label of the SPL Token program, as the RPC names it. */
  export const TokenProgramName = "spl-token"
  /** The label of the SPL Token-2022 program (the token program the liq tokens use). */
  export const Token2022ProgramName = "spl-token-2022"
  /** The label of the SPL associated token account program, as the RPC names it. */
  export const AssociatedTokenProgramName = "spl-associated-token-account"
  /** What a sysvar's label says it is: `sysvar:<name>`. */
  export const SysvarLabelKind = "sysvar"
  /** The stake config account's name under the stake program: `stake:config`. */
  export const StakeConfigName = "config"

  /** The programs the platform's transactions call besides its own, each with its label. */
  export const ProgramLabels: ReadonlyArray<readonly [PublicKey, string]> = [
    [SystemProgram.programId, SystemProgramName],
    [ComputeBudgetProgram.programId, ComputeBudgetProgramName],
    [StakeProgram.programId, StakeProgramName],
    [AddressLookupTableProgram.programId, AddressLookupTableProgramName],
    [TOKEN_PROGRAM_ID, TokenProgramName],
    [TOKEN_2022_PROGRAM_ID, Token2022ProgramName],
    [ASSOCIATED_TOKEN_PROGRAM_ID, AssociatedTokenProgramName]
  ]

  /** The sysvars, each with the name Solana gives it. */
  export const SysvarNames: ReadonlyArray<readonly [PublicKey, string]> = [
    [SYSVAR_CLOCK_PUBKEY, "clock"],
    [SYSVAR_EPOCH_SCHEDULE_PUBKEY, "epoch_schedule"],
    [SYSVAR_INSTRUCTIONS_PUBKEY, "instructions"],
    [SYSVAR_RECENT_BLOCKHASHES_PUBKEY, "recent_blockhashes"],
    [SYSVAR_RENT_PUBKEY, "rent"],
    [SYSVAR_REWARDS_PUBKEY, "rewards"],
    [SYSVAR_SLOT_HASHES_PUBKEY, "slot_hashes"],
    [SYSVAR_SLOT_HISTORY_PUBKEY, "slot_history"],
    [SYSVAR_STAKE_HISTORY_PUBKEY, "stake_history"]
  ]

  /**
   * Labels of the well-known accounts by base58 address: {@link ProgramLabels},
   * each sysvar as `sysvar:<name>`, and the stake config as `stake:config`.
   */
  export const WellKnownLabels: Readonly<Record<string, string>> = Object.fromEntries([
    ...ProgramLabels.map(([account, label]) => [account.toBase58(), label]),
    ...SysvarNames.map(([account, name]) => [account.toBase58(), AddressBook.joinLabel(SysvarLabelKind, name)]),
    [STAKE_CONFIG_ID.toBase58(), AddressBook.joinLabel(StakeProgramName, StakeConfigName)]
  ])

  /** Each compute budget instruction's decoder, by the type `ComputeBudgetInstruction` names it. */
  export const ComputeBudgetDecoders: Record<
    ComputeBudgetInstructionType,
    (instruction: TransactionInstruction) => object
  > = {
    RequestUnits: instruction => ComputeBudgetInstruction.decodeRequestUnits(instruction),
    RequestHeapFrame: instruction => ComputeBudgetInstruction.decodeRequestHeapFrame(instruction),
    SetComputeUnitLimit: instruction => ComputeBudgetInstruction.decodeSetComputeUnitLimit(instruction),
    SetComputeUnitPrice: instruction => ComputeBudgetInstruction.decodeSetComputeUnitPrice(instruction)
  }
  /** The detail name of a program log line. */
  export const LogName = "log"
  /** The detail type of a program log line. */
  export const LogType = "log"
  /** The detail name of consumed compute units. */
  export const ComputeUnitsName = "computeUnits"
  /** The detail type of consumed compute units. */
  export const ComputeUnitsType = "compute units"
  /** The detail name of a transaction's signature count. */
  export const SignaturesName = "signatures"
  /** The detail type of a count. */
  export const CountType = "count"
  /** The type spelling of a public key argument. */
  export const PubkeyType = "pubkey"
  /** The type spelling of a value without an IDL type. */
  export const UnknownType = "?"
  /** The error name of a failed invocation reported only by its log line. */
  export const FailedName = "failed"
  /** The error name of an undecoded custom program error. */
  export const CustomErrorName = "Custom"
  /** The error name of an account whose data its IDL cannot decode. */
  export const UndecodableName = "undecodable"
  /** The argument name prefix of an Anchor error's compared values. */
  export const ComparedName = "compared"
  /** The IDL type kind of a struct. */
  export const StructKind = "struct"
  /** The IDL type kind of an enum. */
  export const EnumKind = "enum"
  /** The IDL element type rendered as hex when it forms a vector or array. */
  export const ByteType = "u8"
  /** The IDL `bytes` type. */
  export const BytesType = "bytes"
  /** The IDL public key type. */
  export const IdlPubkeyType = "pubkey"
  /** The prefix of an event log line. */
  export const DataPrefix = "Program data: "
  /** The prefix of a program log line. */
  export const LogPrefix = "Program log: "
  /** `Program <id> invoke [<depth>]`. */
  export const InvokePattern = /^Program \w+ invoke \[\d+\]$/
  /** `Program <id> success`. */
  export const SuccessPattern = /^Program \w+ success$/
  /** `Program <id> failed: <reason>`. */
  export const FailedPattern = /^Program \w+ failed: (.*)$/
  /** `Program data: <base64>`. */
  export const DataPattern = /^Program data: /
  /** `Program log: <text>`. */
  export const LogPattern = /^Program log: /
  /** `Program <id> consumed <n> of <m> compute units`. */
  export const ConsumedPattern = /^Program \w+ consumed (\d+) of \d+ compute units$/

  /** Anchor framework error names by code. */
  export const LangErrorNames: ReadonlyMap<number, string> = new Map(
    Object.entries(LangErrorCode).map(([name, code]): [number, string] => [code, name])
  )

  /** An Anchor IDL instruction (derived: the anchor root exports only `Idl`). */
  export type IdlInstruction = Idl["instructions"][number]
  /** An Anchor IDL instruction account item, single or composite. */
  export type IdlAccountItem = IdlInstruction["accounts"][number]
  /** An Anchor IDL field. */
  export type IdlField = IdlInstruction["args"][number]
  /** An Anchor IDL type. */
  export type IdlType = IdlField["type"]
  /** An Anchor IDL type definition. */
  export type IdlTypeDefinition = NonNullable<Idl["types"]>[number]

  /** An instruction as the RPC returns it: parsed by the RPC, or only partially decoded. */
  export type AnyInstruction = ParsedInstruction | PartiallyDecodedInstruction

  /** An inner instruction's CPI depth, which the RPC sends beside the instruction. */
  export interface StackHeightCarrier {
    /** 1 for a top-level instruction, 2 for its direct CPIs, … */
    stackHeight?: number
  }

  /** A call on the CPI stack while rebuilding a tree. */
  export interface StackedCall {
    /** The call. */
    call: DecodedCall
    /** Its stack height. */
    height: number
  }

  /** The Anchor coders of one program. */
  export interface Coders {
    /** The program's interface. */
    contractInterface: ContractInterfaceSVM
    /** Its instruction coder. */
    instruction: BorshInstructionCoder
    /** Its event coder. */
    event: BorshEventCoder
    /** Its account coder. */
    accounts: BorshAccountsCoder
  }

  /** The decodable fields of an instruction's {@link DecodedCall}. */
  export interface InstructionFields {
    /** The instruction name. */
    function: string
    /** Its discriminator, as hex. */
    selector?: string
    /** Its arguments. */
    arguments: DecodedArgument[]
    /** Its accounts, named. */
    accounts: DecodedArgument[]
  }

  /** The shape the RPC parses system / token instructions into. */
  export interface ParsedContent {
    /** The instruction type (`transfer`, `transferChecked`, …). */
    type?: string
    /** Its fields. */
    info?: Record<string, unknown>
  }

  /**
   * A block's time as a `Date`.
   *
   * @param seconds - The block's time, in seconds since the Unix epoch.
   * @returns The instant.
   */
  export function blockTime(seconds: number): Date {
    return new Date(seconds * MsPerSecond)
  }

  /**
   * Whether a listed signature may be in a window: its block time is, or the
   * node lists none.
   *
   * @param window - The window.
   * @param info - The signature, as the node lists it.
   * @returns `false` when its block time is outside the window.
   */
  export function mayBeIn(window: TimeWindow, info: ConfirmedSignatureInfo): boolean {
    return info.blockTime == null || TimeWindow.contains(window, blockTime(info.blockTime))
  }

  /**
   * An instruction account as a named argument. Its label, when the address
   * book knows the account, is added with the rest of the transaction's.
   *
   * @param name - The account's name in the instruction (its IDL name or position).
   * @param account - The account.
   * @returns The argument, its value the account's base58 address.
   */
  export function accountArgument(name: string, account: PublicKey): DecodedArgument {
    return { name, type: PubkeyType, value: account.toBase58() }
  }

  /**
   * An amount of lamports as SOL.
   *
   * @param lamports - The amount.
   * @returns The amount.
   */
  export function sol(lamports: bigint): NativeAmount {
    return { value: lamports, symbol: SolSymbol, decimals: SolDecimals }
  }

  /**
   * The function name and arguments of an RPC-parsed instruction.
   *
   * @param parsed - The instruction's `parsed` content (an object, or a memo string).
   * @returns The instruction fields.
   */
  export function parsedFields(parsed: unknown): InstructionFields {
    return match(parsed)
      .with(P.string, text => ({
        function: LogName,
        arguments: [{ name: RawDataName, type: UnknownType, value: text }],
        accounts: []
      }))
      .otherwise(content => {
        const { type = UnknownInstruction, info = {} } = (content ?? {}) as ParsedContent
        return {
          function: type,
          arguments: Object.entries(info).map(([name, value]) => ({
            name,
            type: UnknownType,
            value: DecodedValue.fromJson(value)
          })),
          accounts: []
        }
      })
  }

  /**
   * The function name and arguments of a compute budget instruction, which
   * the RPC does not parse: decoded with `@solana/web3.js`'s own layouts, else
   * its data left raw.
   *
   * @param data - The instruction data, base58.
   * @returns The instruction fields.
   */
  export function computeBudgetFields(data: string): InstructionFields {
    const instruction = new TransactionInstruction({
      programId: ComputeBudgetProgram.programId,
      keys: [],
      data: Buffer.from(utils.bytes.bs58.decode(data))
    })
    return Either.try(() => {
      const type = ComputeBudgetInstruction.decodeInstructionType(instruction)
      return { type, values: ComputeBudgetDecoders[type](instruction) }
    }).match<InstructionFields>({
      Left: error => {
        log.debug(`[explorer] compute budget instruction does not decode: ${error.message}`)
        return {
          function: UnknownInstruction,
          arguments: [{ name: RawDataName, type: Base58, value: data }],
          accounts: []
        }
      },
      Right: ({ type, values }) => ({
        function: type,
        arguments: Object.entries(values).map(([name, value]) => ({
          name,
          type: UnknownType,
          value: DecodedValue.fromJson(value)
        })),
        accounts: []
      })
    })
  }

  /**
   * Whether two IDL names are the same, comparing snake_case and camelCase spellings.
   *
   * @param left - One name.
   * @param right - The other.
   * @returns `true` when they name the same thing.
   */
  export function sameName(left: string, right: string): boolean {
    return left === right || camelCase(left) === camelCase(right)
  }

  /**
   * A decoded object's member, by its IDL name or that name in camelCase.
   *
   * @param data - The decoded object.
   * @param name - The IDL member name.
   * @returns The member value.
   */
  export function member(data: unknown, name: string): unknown {
    const record = (data ?? {}) as Record<string, unknown>
    return name in record ? record[name] : record[camelCase(name)]
  }

  /**
   * An instruction's account names in order, composite groups flattened.
   *
   * @param items - The IDL instruction accounts.
   * @returns The names.
   */
  export function flattenAccounts(items: ReadonlyArray<IdlAccountItem>): string[] {
    return items.flatMap(item =>
      "accounts" in item ? flattenAccounts(item.accounts) : [item.name]
    )
  }

  /**
   * A type definition of an IDL, by name.
   *
   * @param idl - The IDL.
   * @param name - The type name.
   * @returns The definition, or `undefined`.
   */
  export function typeDefinition(idl: Idl, name: string): IdlTypeDefinition {
    return (idl.types ?? []).find(candidate => sameName(candidate.name, name))
  }

  /**
   * An IDL type's readable spelling (`u64`, `pubkey`, `vec<u8>`, `[u8; 32]`, `Option<…>`, a defined name).
   *
   * @param type - The IDL type.
   * @returns The spelling.
   */
  export function typeName(type: IdlType): string {
    return match(type as unknown)
      .with(P.string, name => String(name))
      .with({ vec: P.select() }, inner => `vec<${typeName(inner as IdlType)}>`)
      .with({ array: [P.select("inner"), P.select("length")] }, ({ inner, length }) =>
        `[${typeName(inner as IdlType)}; ${JSON.stringify(length)}]`
      )
      .with({ option: P.select() }, inner => `Option<${typeName(inner as IdlType)}>`)
      .with({ coption: P.select() }, inner => `COption<${typeName(inner as IdlType)}>`)
      .with({ defined: { name: P.select(P.string) } }, identity)
      .otherwise(() => JSON.stringify(type))
  }

  /**
   * A value Anchor decoded, as a {@link DecodedValue}, driven by its IDL type:
   * byte vectors / arrays become hex, defined structs records, enums their
   * variant name (with fields when it has some).
   *
   * @param type - The value's IDL type.
   * @param value - The Anchor-decoded value.
   * @param idl - The IDL defining any named types.
   * @returns The decoded value.
   */
  export function toDecodedValue(type: IdlType, value: unknown, idl: Idl): DecodedValue {
    return match(type as unknown)
      .with(P.union({ vec: ByteType }, { array: [ByteType, P._] }, BytesType), () =>
        DecodedValue.bytesToHex(Uint8Array.from((value ?? []) as ArrayLike<number>))
      )
      .with({ vec: P.select() }, inner =>
        Array.from((value ?? []) as ArrayLike<unknown>, item =>
          toDecodedValue(inner as IdlType, item, idl)
        )
      )
      .with({ array: [P.select(), P._] }, inner =>
        Array.from((value ?? []) as ArrayLike<unknown>, item =>
          toDecodedValue(inner as IdlType, item, idl)
        )
      )
      .with({ option: P.select() }, inner => optionalValue(inner as IdlType, value, idl))
      .with({ coption: P.select() }, inner => optionalValue(inner as IdlType, value, idl))
      .with({ defined: { name: P.select(P.string) } }, name =>
        definedValue(typeDefinition(idl, name), value, idl)
      )
      .otherwise(() => fromAnchorValue(value))
  }

  /** A value of an optional type: empty when absent. */
  function optionalValue(inner: IdlType, value: unknown, idl: Idl): DecodedValue {
    return value == null ? "" : toDecodedValue(inner, value, idl)
  }

  /** A value of a defined (struct / enum) type. */
  function definedValue(
    definition: IdlTypeDefinition,
    value: unknown,
    idl: Idl
  ): DecodedValue {
    return match(definition?.type as unknown)
      .with({ kind: StructKind, fields: P.array({ name: P.string }) }, ({ fields }) =>
        Object.fromEntries(
          (fields as IdlField[]).map(field => [
            field.name,
            toDecodedValue(field.type, member(value, field.name), idl)
          ])
        )
      )
      .with({ kind: StructKind, fields: P.array() }, ({ fields }) =>
        (fields as IdlType[]).map((fieldType, index) =>
          toDecodedValue(fieldType, (value as unknown[])?.[index], idl)
        )
      )
      .with({ kind: EnumKind }, () => enumValue(value))
      .otherwise(() => fromAnchorValue(value))
  }

  /** An Anchor-decoded enum (`{ variant: { …fields } }`): the variant name, with fields when it has any. */
  function enumValue(value: unknown): DecodedValue {
    const [variant, fields] = Object.entries((value ?? {}) as Record<string, unknown>)[0] ?? []
    return variant == null
      ? fromAnchorValue(value)
      : isPlainObject(fields) && Object.keys(fields).length > 0
        ? { [variant]: fromAnchorValue(fields) }
        : variant
  }

  /**
   * Any Anchor-decoded value without its IDL type: `BN` → `bigint`, public keys
   * → base58, byte buffers → hex, objects and arrays recursively.
   *
   * @param value - The value.
   * @returns The decoded value.
   */
  export function fromAnchorValue(value: unknown): DecodedValue {
    return match(value)
      .with(P.nullish, () => "")
      .with(P.when(BN.isBN), big => BigInt((big as BN).toString()))
      .with(P.when(isPublicKey), key => (key as PublicKey).toBase58())
      .with(P.instanceOf(Uint8Array), DecodedValue.bytesToHex)
      .with(P.array(), list => list.map(fromAnchorValue))
      .with(P.when(isPlainObject), record =>
        mapValues(record as Record<string, unknown>, fromAnchorValue)
      )
      .otherwise(DecodedValue.fromJson)
  }

  /** Whether a value is a Solana public key (by shape — several web3.js copies may coexist). */
  function isPublicKey(value: unknown): boolean {
    return (
      value != null &&
      typeof value === "object" &&
      typeof (value as PublicKey).toBase58 === "function" &&
      typeof (value as PublicKey).toBuffer === "function"
    )
  }

  /**
   * A call tree in pre-order: the order of a transaction's `invoke` log lines.
   *
   * @param call - The root call.
   * @returns The calls.
   */
  export function preorder(call: DecodedCall): DecodedCall[] {
    return [call, ...call.calls.flatMap(preorder)]
  }

  /**
   * The top-level call a transaction error names (the last when it names none).
   *
   * @param err - The transaction error.
   * @param calls - The top-level calls.
   * @returns The call.
   */
  export function failingCall(
    err: ParsedTransactionWithMeta["meta"]["err"],
    calls: DecodedCall[]
  ): DecodedCall {
    return match(err as unknown)
      .with({ InstructionError: [P.number, P._] }, ({ InstructionError: [index] }) =>
        calls[index] ?? calls.at(-1)
      )
      .otherwise(() => calls.at(-1))
  }

  /**
   * Signatures not yet seen, oldest first (slot order; the RPC lists newest first).
   *
   * @param infos - Signatures from any number of addresses.
   * @param seen - Signatures already yielded.
   * @returns The unseen signatures, de-duplicated, oldest first.
   */
  export function oldestFirst(
    infos: ConfirmedSignatureInfo[],
    seen: ReadonlySet<string>
  ): ConfirmedSignatureInfo[] {
    const unique = new Map(
      infos
        .filter(info => !seen.has(info.signature))
        .map((info): [string, ConfirmedSignatureInfo] => [info.signature, info])
    )
    return Array.from(unique.values()).toSorted((left, right) => left.slot - right.slot)
  }
}
