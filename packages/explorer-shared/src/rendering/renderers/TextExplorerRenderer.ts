import Path from "node:path"
import { styleText } from "node:util"

import { ChainKind } from "@wireio/opp-typescript-models"
import { formatUnits } from "ethers"
import { isPlainObject, last, sortBy, sum, uniq } from "lodash"
import { match, P } from "ts-pattern"

import {
  DecodedValue,
  ListSlots,
  TransactionStatus,
  type BalanceChange,
  type RegisteredContract,
  type ContractReference,
  type ContractState,
  type DecodedArgument,
  type DecodedCall,
  type DecodedError,
  type DecodedEvent,
  type DecodedTransaction,
  type NativeAmount,
  type OppHop,
  type OppTrace,
  type OppUnresolvedPayload,
  StakingBalanceRecordOutcome,
  StakingBalanceRecordReason,
  StakingEarningsBasis,
  StakingExitKind,
  StakingBondState,
  StakingReopenReason,
  StakingRound,
  StakingRoundState,
  StakingSubmittal,
  StakingSubmittalState,
  StakingSubmittalWindow,
  StakingYield,
  StakingTopUpState,
  StakingYieldWindow,
  StakingWithdrawalState,
  StakingOperatorVerdict,
  StakingValidator,
  StakingValidatorStage,
  type StakingBalanceRecord,
  type StakingFlows,
  type StakingOperator,
  type StakingChainSource,
  type StakingSource,
  type StakingSummary,
  type StakingValidatorDetail,
  type StateEntry
} from "../../model/index.js"
import { BeaconBalanceSource } from "../../balances/index.js"
import type { LiqEthCapture } from "../../staking/index.js"
import { TimeWindow } from "../../time/index.js"
import { unitUtils } from "../../utils/index.js"
import { OutputFormat } from "../OutputFormat.js"
import type { ExplorerRendererBackend, RenderConfig } from "../RenderOptions.js"
import { TextTable, TextTableAlign, type TextTableColumn } from "../TextTable.js"

/** A `styleText` format. */
type StyleFormat = Parameters<typeof styleText>[0]

/** Which elements of a list print. */
enum SlotDisplay {
  /** Every element, as the list holds it. */
  every = "every",
  /** The used slots only, each marked with its position; the empty ones are counted ({@link ListSlots}). */
  used = "used"
}

/** A list element as printed: the mark of its position (none when every element prints) and its value. */
interface ShownElement {
  /** `#<index> ` when empty slots were left out; otherwise empty. */
  marker: string
  /** The element's value. */
  value: DecodedValue
}

/** A list as printed: the elements that print and how many empty slots were left out. */
interface ShownList {
  /** The elements that print, in order. */
  elements: ShownElement[]
  /** How many empty slots were left out. */
  emptyCount: number
}

/** The style of each part of the text (external `node:util` style names). */
const Styles = {
  heading: "bold",
  success: "green",
  failure: "red",
  function: "cyan",
  event: "magenta",
  label: "yellow",
  muted: "dim"
} as const satisfies Record<string, StyleFormat>

/** The words that title each part of the text. */
const Labels = {
  block: "block",
  sender: "sender",
  fee: "fee",
  value: "value",
  raw: "raw",
  error: "error",
  arguments: "args",
  accounts: "accounts",
  returns: "returns",
  events: "events",
  balanceChanges: "balance changes",
  contracts: "contracts",
  proxy: "proxy of",
  aliases: "also",
  noInterface: "no interface",
  hop: "hop",
  envelope: "OPP envelope",
  epoch: "epoch",
  attestations: "attestations",
  noAttestations: "none",
  batchOperators: "batch operators",
  notStored: "not in the cluster's OPP store",
  deliveredBy: "delivered by",
  dispatchedBy: "dispatched by",
  noDelivery: "no delivery found",
  transaction: "transaction",
  on: "on",
  alsoDelivered: "also",
  unresolved: "not followed",
  emptySlot: "empty slot",
  finalized: "finalized",
  eventsFrom: "events from block",
  rpc: "rpc",
  beacon: "beacon",
  noBeacon: "none",
  captured: "captured",
  views: "views",
  calls: "calls",
  transactionCount: "transactions",
  reverted: "reverted",
  unknown: "unknown",
  failed: "failed",
  validators: "validators",
  keys: "keys",
  pendingKeys: "pending keys",
  operators: "operators",
  beaconRecords: "beacon records",
  skipped: "skipped (not in these versions):",
  beaconError: "beacon not read:",
  noValidators: "no validators",
  noOperators: "no operators",
  canAddCount: "can add a key",
  none: "-",
  unknownTime: "unknown time",
  ahead: "ahead",
  earliest: "earliest",
  /** A deposited key the beacon chain neither has nor queues (a dropped deposit, or one made moments ago). */
  notOnBeacon: "not on the beacon chain or in its deposit queue",
  yes: "yes",
  no: "no",
  keyWord: "key",
  validator: "validator",
  operator: "operator",
  noKeys: "none",
  balancesStored: "balance(s) stored",
  nothingToRecord: "nothing to record",
  ofTheLast: "of the last",
  notStoredNewest: "not stored, the newest",
  snapshots: "snapshots",
  snapshotFile: "file",
  unreadableSnapshots: "unreadable",
  fundsIn: "funds coming in",
  fundsOut: "funds going out",
  depositReserve: "deposit reserve",
  ofWord: "of",
  waitingKey: "waiting key",
  fundableNow: "can be deposited now",
  each: "each",
  stakeBuffer: "stake buffer",
  topUpsDrawOnIt: "top-ups draw on it",
  inFlight: "on the way to the beacon chain",
  topUps: "top-ups",
  topUp: "top-up",
  exitRequests: "exit requests",
  request: "request",
  partialRequested: "partial exits requested, not yet received",
  exiting: "leaving the beacon chain",
  received: "received from the beacon chain",
  unswept: "landed, not yet swept",
  withdrawals: "withdrawal requests",
  unclaimed: "unclaimed",
  claimed: "claimed",
  covered: "covered",
  stillNeeded: "still needed",
  roundsFinalized: "rounds finalized",
  showing: "showing",
  noRounds: "no yield rounds",
  oracle: "oracle",
  roundsPlayed: "rounds played",
  chosenAt: "showing the round at",
  noneListed: "none",
  noOracleRound: "the oracle had no round by then",
  target: "target",
  state: "state",
  inWindow: "in its",
  windowWord: "window",
  resolutionOver: "its resolution window is over",
  resolvableFrom: "a resolve can finalize it from",
  cannotResolve: "no resolve can finalize it",
  reopenableFrom: "a new report for its target can reopen it from",
  expirableFrom: "anyone may expire it from",
  oraclePausedSince: "the oracle is paused since",
  started: "started",
  ended: "ended",
  notYet: "not yet",
  pausedFor: "paused for",
  contested: "contested",
  winner: "winner",
  slashPot: "slash pot taken",
  yieldWord: "yield",
  windowsHeading: "windows",
  reportsHeading: "reports",
  reportWord: "report",
  submitted: "submitted",
  root: "root",
  sums: "sums",
  gain: "gain",
  loss: "loss",
  activated: "activated",
  reveal: "reveal",
  owed: "owed",
  notOwed: "not owed",
  revealed: "revealed",
  notRevealed: "not revealed",
  by: "by",
  bondWord: "bond",
  resolvesHeading: "resolve calls",
  earningsIn: "earnings in the round of",
  slot: "slot",
  disproved: "disproved",
  noEarnings: "no validators",
  validatorYield: "validator yield",
  overRounds: "over",
  rounds: "rounds",
  average: "average",
  aRound: "a round",
  holdersIndex: "holders' index",
  since: "since",
  subsidyRate: "subsidy rate",
  aYearConfigured: "a year (configured)",
  notRead: "not read",
  publicKey: "public key",
  keyId: "key id",
  index: "index",
  recordedByPool: "recorded by the pool",
  beaconIndex: "the beacon chain's; the pool has not recorded it",
  depositedAt: "deposited",
  queue: "queue",
  activation: "activation",
  exit: "exit",
  withdrawable: "withdrawable",
  balanceWord: "balance",
  effectiveWord: "effective",
  slashedWord: "slashed",
  eventWord: "event",
  noEvents: "no event names it",
  registrationNote: "(KeyBondManager V2 and later emit no event when a key is registered)",
  storedBalances: "stored balances",
  noStoredBalances: "none stored",
  firstStored: "first",
  earningsAcross: "earnings in",
  roundWord: "round",
  earnedInAll: "earned in all",
  withoutFigure: "without a figure",
  noRoundEarnings: "no finalized round includes it",
  onBeacon: "on the beacon chain",
  spareKey: "spare key",
  validatorApr: "validator APR",
  holderApr: "holder APR",
  yieldHeading: "yield",
  noYieldOracle: "no yield oracle",
  rateNote:
    "APR: an annual rate, simple. Validators: yield over the stake that earned it, times the time staked (rounds with a recorded stake). Holders: the rise of their index (validator yield, deposit fees and value shifted to them)."
} as const

/** The headings of the yield view's table. */
const YieldColumns = {
  window: "PERIOD",
  from: "FROM",
  to: "TO",
  rounds: "ROUNDS",
  validatorYield: "VALIDATOR YIELD (ETH)",
  validatorRate: "VALIDATOR APR",
  holderRate: "HOLDER APR",
  shifted: "SHIFTED TO HOLDERS (ETH)",
  depositFees: "DEPOSIT FEES (ETH)"
} as const

/** How each yield window reads. */
const YieldWindowNames: Record<StakingYieldWindow, string> = {
  [StakingYieldWindow.lastRound]: "last round",
  [StakingYieldWindow.week]: "7 days",
  [StakingYieldWindow.month]: "30 days",
  [StakingYieldWindow.sinceStart]: "since start"
}

/** Decimals a yield rate shows, as a percentage. */
const RateDigits = 2

/** The headings of the rounds table. */
const RoundColumns = {
  target: "TARGET",
  slot: "SLOT",
  state: "STATE",
  submissions: "REPORTS",
  winner: "WINNER",
  yield: "YIELD (ETH)",
  distributed: "INDEX MOVE (ETH)",
  stake: "STAKE (ETH)",
  period: "PERIOD",
  index: "INDEX",
  finalized: "FINALIZED"
} as const

/** The headings of the submittal view's windows table. */
const SubmittalWindowColumns = {
  window: "WINDOW",
  from: "FROM",
  to: "TO",
  length: "LENGTH"
} as const

/** The headings of the submittal view's resolve-calls table. */
const ResolveColumns = {
  time: "TIME",
  sender: "SENDER",
  finalized: "FINALIZED",
  returned: "BONDS RETURNED",
  slashed: "BONDS SLASHED",
  awarded: "BONDS TO WINNER",
  transaction: "TRANSACTION"
} as const

/** How each yield-oracle round state reads. */
const SubmittalStateNames: Record<StakingSubmittalState, string> = {
  [StakingSubmittalState.open]: "open",
  [StakingSubmittalState.finalized]: "finalized",
  [StakingSubmittalState.reopened]: "reopened",
  [StakingSubmittalState.expired]: "expired"
}

/** The style of each yield-oracle round state. */
const SubmittalStateStyles: Record<StakingSubmittalState, StyleFormat> = {
  [StakingSubmittalState.open]: Styles.label,
  [StakingSubmittalState.finalized]: Styles.success,
  [StakingSubmittalState.reopened]: Styles.failure,
  [StakingSubmittalState.expired]: Styles.failure
}

/** How each window of a yield-oracle round reads. */
const SubmittalWindowNames: Record<StakingSubmittalWindow, string> = {
  [StakingSubmittalWindow.challenge]: "challenge",
  [StakingSubmittalWindow.reveal]: "reveal",
  [StakingSubmittalWindow.resolution]: "resolution"
}

/** Why a round was reopened, as the view says it. */
const ReopenReasonNames: Record<StakingReopenReason, string> = {
  [StakingReopenReason.noValidReport]: "no report was revealed and left undisproved",
  [StakingReopenReason.severalValidReports]: "more than one report was revealed and left undisproved by the end of the resolution window"
}

/** How each bond state reads. */
const BondStateNames: Record<StakingBondState, string> = {
  [StakingBondState.locked]: "locked",
  [StakingBondState.returned]: "returned",
  [StakingBondState.slashed]: "slashed",
  [StakingBondState.awarded]: "paid to the winner"
}

/** The style of each bond state. */
const BondStateStyles: Record<StakingBondState, StyleFormat> = {
  [StakingBondState.locked]: Styles.muted,
  [StakingBondState.returned]: Styles.success,
  [StakingBondState.slashed]: Styles.failure,
  [StakingBondState.awarded]: Styles.failure
}

/** The zone the submittal view prints every time in. */
const UtcZone = "UTC"

/** Characters of an ISO 8601 time through its seconds (`YYYY-MM-DDTHH:mm:ss`). */
const IsoSecondsLength = 19

/** The letter between an ISO 8601 date and its time. */
const IsoTimeSeparator = "T"

/** The headings of a round's earnings table. */
const EarningsColumns = {
  validator: "VALIDATOR",
  before: "BEFORE (ETH)",
  after: "AFTER (ETH)",
  change: "CHANGE (ETH)",
  topUps: "TOP-UPS (ETH)",
  withdrawals: "WITHDRAWALS (ETH)",
  earned: "EARNED (ETH)",
  oracle: "ORACLE (ETH)",
  note: "NOTE"
} as const

/** The headings of a validator's events table. */
const LifecycleColumns = {
  time: "TIME",
  event: "EVENT",
  contract: "CONTRACT",
  detail: "DETAIL",
  transaction: "TRANSACTION"
} as const

/** The headings of a validator's stored balances table. */
const ReadingColumns = {
  slot: "SLOT",
  time: "TIME",
  balance: "BALANCE (ETH)",
  source: "SOURCE"
} as const

/** Where a stored balance came from, as the balances table prints it. */
const BalanceSourceNames: Record<BeaconBalanceSource, string> = {
  [BeaconBalanceSource.beacon]: "beacon node",
  [BeaconBalanceSource.snapshot]: "crank snapshot"
}

/** Decimals a stored balance shows: gwei, the beacon chain's unit, so a change between readings shows. */
const ReadingDigits = 9

/** The columns of a validator's earnings in a round, after the ones naming the row ({@link earningsCells} fills them). */
const EarningsAmountColumns: readonly TextTableColumn[] = [
  { header: EarningsColumns.before, align: TextTableAlign.right },
  { header: EarningsColumns.after, align: TextTableAlign.right },
  { header: EarningsColumns.change, align: TextTableAlign.right },
  { header: EarningsColumns.topUps, align: TextTableAlign.right },
  { header: EarningsColumns.withdrawals, align: TextTableAlign.right },
  { header: EarningsColumns.earned, align: TextTableAlign.right },
  { header: EarningsColumns.oracle, align: TextTableAlign.right, omitEmpty: true },
  { header: EarningsColumns.note, omitEmpty: true }
]

/** How each round state reads. */
const RoundStateNames: Record<StakingRoundState, string> = {
  [StakingRoundState.open]: "open",
  [StakingRoundState.finalized]: "finalized"
}

/** The style of each round state. */
const RoundStateStyles: Record<StakingRoundState, StyleFormat> = {
  [StakingRoundState.open]: Styles.label,
  [StakingRoundState.finalized]: Styles.success
}

/** The note an earnings row carries for the basis of its starting balance (none for a recorded one). */
const EarningsBasisNotes: Record<StakingEarningsBasis, string> = {
  [StakingEarningsBasis.recorded]: "",
  [StakingEarningsBasis.deposit]: "from its 32 ETH deposit"
}

/** Decimals an amount in the rounds view shows (a round's earnings are small). */
const RoundDigits = 6

/** Decimals the holders' index shows. */
const IndexDigits = 9

/** Decimals a round's period shows, in hours or days. */
const PeriodDigits = 1

/** Periods at least this many hours long print in days. */
const PeriodDaysFromHours = 48

/** The headings of the validators table. */
const ValidatorColumns = {
  stage: "STAGE",
  index: "INDEX",
  operator: "OPERATOR",
  pubkey: "PUBKEY",
  deposited: "DEPOSITED",
  queue: "QUEUE",
  status: "BEACON STATUS",
  balance: "BALANCE (ETH)",
  effective: "EFFECTIVE (ETH)"
} as const

/** The headings of the operators table (`{symbol}` is the pool token's). */
const OperatorColumns = {
  operator: "OPERATOR",
  address: "ADDRESS",
  bond: "BOND",
  reserved: "RESERVED",
  spare: "SPARE KEYS",
  penalties: "PENALTIES",
  keys: "KEYS",
  canAdd: "CAN ADD A KEY"
} as const

/** The headings of the flows view's tables. */
const FlowColumns = {
  time: "TIME",
  validator: "VALIDATOR",
  amount: "AMOUNT (ETH)",
  state: "STATE",
  kind: "KIND",
  transaction: "TRANSACTION",
  id: "ID",
  owner: "OWNER",
  ready: "READY"
} as const

/** How each top-up state reads. */
const TopUpStateNames: Record<StakingTopUpState, string> = {
  [StakingTopUpState.queued]: "queued for the oracle",
  [StakingTopUpState.counted]: "counted by a round",
  [StakingTopUpState.landing]: "landing",
  [StakingTopUpState.landed]: "landed"
}

/** The style of each top-up state. */
const TopUpStateStyles: Record<StakingTopUpState, StyleFormat> = {
  [StakingTopUpState.queued]: Styles.label,
  [StakingTopUpState.counted]: Styles.success,
  [StakingTopUpState.landing]: Styles.label,
  [StakingTopUpState.landed]: Styles.success
}

/** How each exit kind reads. */
const ExitKindNames: Record<StakingExitKind, string> = {
  [StakingExitKind.full]: "full exit",
  [StakingExitKind.partial]: "partial"
}

/** How each withdrawal-request state reads. */
const WithdrawalStateNames: Record<StakingWithdrawalState, string> = {
  [StakingWithdrawalState.waiting]: "waiting",
  [StakingWithdrawalState.claimable]: "claimable",
  [StakingWithdrawalState.awaitingFunds]: "ready, awaiting funds"
}

/** The style of each withdrawal-request state. */
const WithdrawalStateStyles: Record<StakingWithdrawalState, StyleFormat> = {
  [StakingWithdrawalState.waiting]: Styles.label,
  [StakingWithdrawalState.claimable]: Styles.success,
  [StakingWithdrawalState.awaitingFunds]: Styles.failure
}

/** Decimals an amount in the flows view shows. */
const FlowDigits = 4

/** The headings of a balance-recording run's table. */
const BalanceRecordColumns = {
  slot: "SLOT",
  time: "TIME",
  reason: "WANTED AS",
  outcome: "OUTCOME",
  stored: "STORED",
  from: "FROM",
  detail: "DETAIL"
} as const

/** Why a slot was wanted, as the record table prints it. */
const BalanceRecordReasonNames: Record<StakingBalanceRecordReason, string> = {
  [StakingBalanceRecordReason.finalizedEpoch]: "finalized epoch",
  [StakingBalanceRecordReason.openRound]: "open round's target",
  [StakingBalanceRecordReason.lastRound]: "last round's target",
  [StakingBalanceRecordReason.snapshot]: "crank snapshot"
}

/** What became of a slot, as the record table prints it. */
const BalanceRecordOutcomeNames: Record<StakingBalanceRecordOutcome, string> = {
  [StakingBalanceRecordOutcome.stored]: "stored",
  [StakingBalanceRecordOutcome.alreadyStored]: "already stored",
  [StakingBalanceRecordOutcome.incomplete]: "incomplete",
  [StakingBalanceRecordOutcome.notFinalized]: "not finalized yet",
  [StakingBalanceRecordOutcome.unavailable]: "unavailable",
  [StakingBalanceRecordOutcome.unconfirmed]: "unconfirmed",
  [StakingBalanceRecordOutcome.rejected]: "rejected"
}

/** The style of each outcome. */
const BalanceRecordOutcomeStyles: Record<StakingBalanceRecordOutcome, StyleFormat> = {
  [StakingBalanceRecordOutcome.stored]: Styles.success,
  [StakingBalanceRecordOutcome.alreadyStored]: Styles.muted,
  [StakingBalanceRecordOutcome.incomplete]: Styles.failure,
  [StakingBalanceRecordOutcome.notFinalized]: Styles.label,
  [StakingBalanceRecordOutcome.unavailable]: Styles.failure,
  [StakingBalanceRecordOutcome.unconfirmed]: Styles.label,
  [StakingBalanceRecordOutcome.rejected]: Styles.failure
}

/** Each stage as the tables print it. */
const StageNames: Record<StakingValidatorStage, string> = {
  [StakingValidatorStage.registered]: "registered",
  [StakingValidatorStage.deposited]: "deposited",
  [StakingValidatorStage.activeUnrecorded]: "active, unrecorded",
  [StakingValidatorStage.active]: "active",
  [StakingValidatorStage.exiting]: "exiting",
  [StakingValidatorStage.withdrawn]: "withdrawn",
  [StakingValidatorStage.slashed]: "slashed",
  [StakingValidatorStage.invalid]: "invalid",
  [StakingValidatorStage.unregistered]: "unregistered"
}

/** Each verdict as the operators table prints it (after yes / no). */
const VerdictNames: Record<StakingOperatorVerdict, string> = {
  [StakingOperatorVerdict.spare]: "spare bond",
  [StakingOperatorVerdict.fullyReserved]: "bond fully reserved",
  [StakingOperatorVerdict.penaltiesOutstanding]: "penalties outstanding",
  [StakingOperatorVerdict.purseShortfall]: "purse short of its bond",
  [StakingOperatorVerdict.notBonded]: "never bonded",
  [StakingOperatorVerdict.unreadable]: "capacity unreadable"
}

/** Each queue as the validators table prints it. */
const QueueNames: Record<StakingValidator.Queue, string> = {
  [StakingValidator.Queue.pool]: "pool",
  [StakingValidator.Queue.beacon]: "beacon"
}

/** Decimals a beacon balance prints with. */
const BalanceDigits = 4
/** Decimals a bond prints with. */
const BondDigits = 4
/** Decimals the amount ahead in a queue prints with. */
const AheadDigits = 0
/** Hex digits a public key keeps at its start in a table, after `0x`. */
const PubkeyHead = 10
/** Hex digits a public key keeps at its end in a table. */
const PubkeyTail = 4
/** Characters of a local time kept for a date and minute (`YYYY-MM-DD HH:mm`). */
const MinuteLength = 16
/** Characters of a local time kept for a date (`YYYY-MM-DD`). */
const DateLength = 10
/** Separates a verdict from its reason. */
const ReasonSeparator = ": "
/** Separates a queue position from the queue's length. */
const PositionSeparator = "/"
/** Separates the balances a run stored from the validators it wanted (`3/5`). */
const StoredSeparator = "/"

/** Appended to a noun counting more than one. */
const PluralSuffix = "s"

/** Spaces per tree level. */
const IndentWidth = 2
/** The widest value printed on its argument's line; wider ones nest below it. */
const InlineWidth = 96
/** Hex strings up to this length (a 32-byte word) print in full. */
const MaxHexChars = 66
/** Hex digits kept at the start of a shortened hex string. */
const ShortHexHead = 34
/** Hex digits kept at the end of a shortened hex string. */
const ShortHexTail = 8
/** A hex string. */
const HexPattern = /^0x[0-9a-fA-F]*$/
/** Separator between columns. */
const ColumnGap = "  "
/** Separator between inline items. */
const ItemSeparator = ", "
/** Separator between details on one line. */
const DetailSeparator = " · "
/** The mark of a shortened value. */
const Ellipsis = "…"
/** The marker of a list item printed on its own line. */
const ListMarker = "- "
/** Marks a used slot's position when a list's empty slots are left out (`#3`). */
const SlotMarker = "#"
/** Arrow between a balance before and after. */
const ChangeArrow = " → "
/** The sign of a balance increase. */
const PositiveSign = "+"
/** Width of a two-digit date / time field. */
const DateFieldWidth = 2
/** Width of the milliseconds field. */
const MillisecondWidth = 3
/** The character date / time fields are padded with. */
const DateFieldPad = "0"

/**
 * Text: a transaction as an indented tree — header, sender, fee and details,
 * then each call with its arguments, accounts, value, result, error, events and
 * nested calls, then balance changes. Values print in full unless a hex string
 * is longer than a 32-byte word (then shortened, unless `fullValues`). A
 * contract's state prints the used slots of its lists only, each marked with its
 * position and the empty ones counted, unless `emptySlots`.
 */
export const TextExplorerRenderer: ExplorerRendererBackend = {
  format: OutputFormat.text,

  transaction(transaction: DecodedTransaction, config: RenderConfig): string {
    const status = transaction.status === TransactionStatus.success
      ? paint(config, Styles.success, transaction.status)
      : paint(config, Styles.failure, transaction.status)
    return [
      [
        paint(config, Styles.heading, `${ChainKind[transaction.chain]} ${transaction.id}`),
        `${Labels.block} ${transaction.block}`,
        transactionTime(transaction),
        status
      ].join(ColumnGap),
      ...indented(1, [
        `${Labels.sender}${ColumnGap}${reference(config, transaction.sender)}`,
        ...(transaction.fee != null ? [`${Labels.fee}${ColumnGap}${amount(transaction.fee)}`] : []),
        ...detailLines(config, transaction.details),
        ...(transaction.error != null ? errorLines(config, transaction.error) : []),
        ...transaction.calls.flatMap(call => callLines(config, call)),
        ...balanceLines(config, transaction.balanceChanges)
      ])
    ].join("\n")
  },

  state(state: ContractState, config: RenderConfig): string {
    return [
      [
        paint(config, Styles.heading, `${ChainKind[state.chain]} ${reference(config, state.target)}`),
        `${Labels.block} ${state.block}`
      ].join(ColumnGap),
      ...indented(
        1,
        state.entries.flatMap(entry => entryLines(config, entry))
      )
    ].join("\n")
  },

  trace(trace: OppTrace, config: RenderConfig): string {
    return [
      TextExplorerRenderer.transaction(trace.origin, config),
      ...trace.hops.map(hop => hopLines(config, hop).join("\n")),
      ...(trace.unresolved.length > 0 ? [unresolvedLines(config, trace.unresolved).join("\n")] : [])
    ].join("\n\n")
  },

  contracts(contracts: RegisteredContract[], config: RenderConfig): string {
    return uniq(contracts.map(({ chain }) => chain))
      .flatMap(chain => contractLines(config, contracts.filter(contract => contract.chain === chain)))
      .join("\n")
  },

  capture(manifest: LiqEthCapture.Manifest, config: RenderConfig): string {
    const { counts } = manifest,
      labelWidth = Math.max(0, ...manifest.contracts.map(({ contract }) => contract.length)),
      count = (value: number, noun: string, failures = 0, failed = "") =>
        `${noun} ${value}${failures > 0 ? ` (${failures} ${failed})` : ""}`
    return [
      paint(
        config,
        Styles.heading,
        [manifest.network, `${Labels.block} ${manifest.block}`, manifest.blockTime].join(ColumnGap)
      ),
      ...indented(1, [
        [
          `${Labels.finalized} ${manifest.finalizedBlock}`,
          `${Labels.eventsFrom} ${manifest.deployBlock}`,
          `${Labels.rpc} ${manifest.rpc}`,
          `${Labels.beacon} ${manifest.beacon.length > 0 ? manifest.beacon.join(ItemSeparator) : Labels.noBeacon}`
        ].join(DetailSeparator),
        paint(config, Styles.heading, Labels.contracts),
        ...indented(
          1,
          manifest.contracts.map(contract =>
            [
              paint(config, Styles.label, contract.contract.padEnd(labelWidth)),
              contract.address,
              paint(config, Styles.function, contract.interfaceName)
            ].join(ColumnGap)
          )
        ),
        paint(config, Styles.heading, Labels.captured),
        ...indented(1, [
          [
            count(counts.views, Labels.views, counts.viewErrors, Labels.reverted),
            count(counts.calls, Labels.calls, counts.callErrors, Labels.reverted),
            count(counts.events, Labels.events, counts.unknownEvents, Labels.unknown),
            count(counts.transactions, Labels.transactionCount, counts.transactionErrors, Labels.failed)
          ].join(DetailSeparator),
          [
            count(counts.validators, Labels.validators),
            count(counts.keys, Labels.keys),
            count(counts.pendingKeys, Labels.pendingKeys),
            count(counts.operators, Labels.operators),
            count(counts.beaconRecords, Labels.beaconRecords)
          ].join(DetailSeparator)
        ]),
        ...(manifest.skippedCalls.length > 0
          ? [paint(config, Styles.muted, `${Labels.skipped} ${manifest.skippedCalls.join(ItemSeparator)}`)]
          : []),
        ...manifest.beaconErrors.map(error => paint(config, Styles.failure, `${Labels.beaconError} ${error}`))
      ])
    ].join("\n")
  },

  validators(list: StakingValidator.List, config: RenderConfig): string {
    const counts = StakingValidator.StageOrder.map(stage => [stage, list.validators.filter(validator => validator.stage === stage).length] as const)
      .filter(([, count]) => count > 0)
      .map(([stage, count]) => `${count} ${StageNames[stage]}`)
    return [
      sourceLine(config, list),
      ...indented(1, [
        list.validators.length === 0 ? Labels.noValidators : `${counted(list.validators.length, Labels.validator)}: ${counts.join(DetailSeparator)}`,
        ...validatorTable(config, list.validators, list.beacon.read)
      ])
    ].join("\n")
  },

  validator(detail: StakingValidatorDetail, config: RenderConfig): string {
    const { validator, balances, rounds } = detail,
      facts = validatorFacts(config, detail),
      earned = rounds.filter(round => round.earnings.earned != null),
      unknown = rounds.length - earned.length
    return [
      sourceLine(config, detail),
      ...indented(1, [
        [
          paint(config, Styles.heading, `${Labels.validator} ${validator.index ?? shortHex(validator.pubkey)}`),
          stageText(config, validator.stage)
        ].join(ColumnGap),
        ...indented(1, factLines(facts, labelWidth(facts.map(([label]) => label)))),
        paint(config, Styles.heading, counted(detail.lifecycle.length, Labels.eventWord)),
        ...indented(1, [
          ...(detail.lifecycle.length === 0 ? [Labels.noEvents] : lifecycleTable(config, detail.lifecycle)),
          paint(config, Styles.muted, Labels.registrationNote)
        ]),
        paint(
          config,
          Styles.heading,
          balances.stored === 0
            ? `${Labels.storedBalances}: ${Labels.noStoredBalances}`
            : [
                `${Labels.storedBalances}: ${Labels.showing} ${balances.readings.length} ${Labels.ofWord} ${balances.stored}`,
                ...(balances.first != null ? [`${Labels.firstStored} ${Labels.slot} ${balances.first.slot}${timeSuffix(balances.first.time)}`] : [])
              ].join(DetailSeparator)
        ),
        ...indented(1, readingTable(config, balances.readings)),
        paint(
          config,
          Styles.heading,
          [
            `${Labels.earningsAcross} ${counted(rounds.length, Labels.roundWord)}`,
            ...(earned.length > 0
              ? [`${unitUtils.formatAmount(unitUtils.ether(earned.reduce((total, round) => total + round.earnings.earned.value, 0n)), RoundDigits)} ${Labels.earnedInAll}`]
              : []),
            ...(unknown > 0 ? [`${unknown} ${Labels.withoutFigure}`] : [])
          ].join(DetailSeparator)
        ),
        ...indented(1, rounds.length === 0 ? [Labels.noRoundEarnings] : roundEarningsTable(config, rounds))
      ])
    ].join("\n")
  },

  operators(list: StakingOperator.List, config: RenderConfig): string {
    const symbol = list.operators[0]?.bond.symbol ?? "",
      columns: TextTableColumn[] = [
        { header: OperatorColumns.operator },
        { header: OperatorColumns.address, omitEmpty: true },
        { header: `${OperatorColumns.bond} (${symbol})`, align: TextTableAlign.right },
        { header: `${OperatorColumns.reserved} (${symbol})`, align: TextTableAlign.right },
        { header: OperatorColumns.spare, align: TextTableAlign.right },
        { header: `${OperatorColumns.penalties} (${symbol})`, align: TextTableAlign.right, omitEmpty: true },
        { header: OperatorColumns.keys },
        { header: OperatorColumns.canAdd }
      ],
      canAdd = list.operators.filter(operator => operator.canAddKey).length,
      rows = list.operators.map(operator => operatorRow(config, operator))
    return [
      sourceLine(config, list),
      ...indented(1, [
        list.operators.length === 0
          ? Labels.noOperators
          : `${counted(list.operators.length, Labels.operator)}${DetailSeparator}${canAdd} ${Labels.canAddCount}`,
        ...TextTable.render(columns, rows, { header: text => paint(config, Styles.heading, text) })
      ])
    ].join("\n")
  },

  balances(list: StakingBalanceRecord.List, config: RenderConfig): string {
    const columns: TextTableColumn[] = [
        { header: BalanceRecordColumns.slot, align: TextTableAlign.right },
        { header: BalanceRecordColumns.time },
        { header: BalanceRecordColumns.reason },
        { header: BalanceRecordColumns.outcome },
        { header: BalanceRecordColumns.stored, align: TextTableAlign.right },
        { header: BalanceRecordColumns.from, omitEmpty: true },
        { header: BalanceRecordColumns.detail, omitEmpty: true }
      ],
      stored = sum(list.records.map(record => record.stored)),
      rows = list.records.map(record => balanceRecordRow(config, record))
    return [
      sourceLine(config, list),
      ...indented(1, [
        `${counted(list.validators, Labels.validator)}${DetailSeparator}${stored} ${Labels.balancesStored}`,
        ...(list.snapshots != null ? [snapshotsLine(config, list.snapshots)] : []),
        ...(list.recent?.missed.length > 0 ? [missedEpochsLine(config, list.recent)] : []),
        ...(rows.length === 0
          ? [Labels.nothingToRecord]
          : TextTable.render(columns, rows, { header: text => paint(config, Styles.heading, text) }))
      ])
    ].join("\n")
  },

  flows(flows: StakingFlows, config: RenderConfig): string {
    const { incoming, outgoing } = flows,
      { withdrawals } = outgoing,
      ether = (value: NativeAmount) => unitUtils.formatAmount(value, FlowDigits),
      total = (amounts: NativeAmount[]) => unitUtils.ether(amounts.reduce((sum, entry) => sum + entry.value, 0n)),
      heading = (text: string) => paint(config, Styles.heading, text),
      inWidth = labelWidth([Labels.depositReserve, Labels.stakeBuffer, Labels.inFlight]),
      outWidth = labelWidth([
        Labels.topUps,
        Labels.exitRequests,
        ...(outgoing.partialRequested != null ? [Labels.partialRequested] : []),
        Labels.exiting,
        Labels.received,
        Labels.unswept,
        Labels.withdrawals
      ])
    return [
      sourceLine(config, flows),
      ...indented(1, [
        heading(Labels.fundsIn),
        ...indented(1, [
          ...factLines([
            [
              Labels.depositReserve,
              `${ether(incoming.depositReserve)}${DetailSeparator}${incoming.fundableKeys} ${Labels.ofWord} ${counted(incoming.pendingKeys, Labels.waitingKey)} ${Labels.fundableNow} (${ether(incoming.depositAmount)} ${Labels.each})`
            ],
            [Labels.stakeBuffer, `${ether(incoming.stakeBuffer)}${DetailSeparator}${Labels.topUpsDrawOnIt}`],
            [Labels.inFlight, `${counted(incoming.inFlight.length, Labels.validator)}${DetailSeparator}${ether(incoming.inFlightAmount)}`]
          ], inWidth),
          ...indented(1, incoming.inFlight.length === 0 ? [] : validatorTable(config, incoming.inFlight, flows.beacon.read))
        ]),
        heading(Labels.fundsOut),
        ...indented(1, [
          ...factLines([
            [Labels.topUps, `${counted(outgoing.topUps.length, Labels.topUp)}${DetailSeparator}${ether(total(outgoing.topUps.map(topUp => topUp.amount)))}`]
          ], outWidth),
          ...indented(1, topUpTable(config, outgoing.topUps)),
          ...factLines([[Labels.exitRequests, counted(outgoing.exitRequests.length, Labels.request)]], outWidth),
          ...indented(1, exitRequestTable(config, outgoing.exitRequests)),
          ...factLines([
            ...(outgoing.partialRequested != null ? [[Labels.partialRequested, ether(outgoing.partialRequested)] as [string, string]] : []),
            [Labels.exiting, counted(outgoing.exiting.length, Labels.validator)]
          ], outWidth),
          ...indented(1, outgoing.exiting.length === 0 ? [] : validatorTable(config, outgoing.exiting, flows.beacon.read)),
          ...factLines([
            [Labels.received, ether(outgoing.received)],
            [Labels.unswept, ether(outgoing.unswept)],
            [
              Labels.withdrawals,
              [
                `${withdrawals.requests.length} ${Labels.unclaimed}`,
                `${withdrawals.claimed} ${Labels.claimed}`,
                `${Labels.covered} ${ether(withdrawals.covered)}`,
                `${Labels.stillNeeded} ${ether(withdrawals.needed)}`
              ].join(DetailSeparator)
            ]
          ], outWidth),
          ...indented(1, withdrawalTable(config, withdrawals.requests))
        ])
      ])
    ].join("\n")
  },

  yield(yieldRead: StakingYield, config: RenderConfig): string {
    const amount = (value: NativeAmount) => unitUtils.formatAmount(value, RoundDigits),
      width = labelWidth([Labels.validatorYield, Labels.holdersIndex, Labels.subsidyRate])
    return [
      sourceLine(config, yieldRead),
      ...indented(1, [
        ...factLines(
          [
            [
              Labels.validatorYield,
              [
                `${amount(yieldRead.total)} ${Labels.overRounds} ${yieldRead.rounds} ${Labels.rounds}`,
                ...(yieldRead.averagePerRound != null ? [`${Labels.average} ${amount(yieldRead.averagePerRound)} ${Labels.aRound}`] : [])
              ].join(DetailSeparator)
            ],
            ...(yieldRead.index != null
              ? [
                  [
                    Labels.holdersIndex,
                    [
                      unitUtils.formatDecimal(yieldRead.index, StakingRound.IndexDecimals, IndexDigits),
                      ...(yieldRead.start != null ? [`(${Labels.since} ${localTime(yieldRead.start).slice(0, MinuteLength)})`] : [])
                    ].join(" ")
                  ] as [string, string]
                ]
              : []),
            ...(yieldRead.subsidyRateBasisPoints != null
              ? [
                  [
                    Labels.subsidyRate,
                    `${unitUtils.formatPercent(BigInt(yieldRead.subsidyRateBasisPoints), BigInt(StakingYield.BasisPointsPerWhole))} ${Labels.aYearConfigured}`
                  ] as [string, string]
                ]
              : []),
            ...(yieldRead.subsidyRateError != null
              ? [[Labels.subsidyRate, paint(config, Styles.failure, `${Labels.notRead} (${yieldRead.subsidyRateError})`)] as [string, string]]
              : [])
          ],
          width
        ),
        ...yieldTable(config, yieldRead.windows),
        paint(config, Styles.muted, Labels.rateNote)
      ])
    ].join("\n")
  },

  rounds(list: StakingRound.List, config: RenderConfig): string {
    const open = list.rounds.filter(round => round.state === StakingRoundState.open).length
    return [
      sourceLine(config, list),
      ...indented(
        1,
        list.rounds.length === 0
          ? [Labels.noRounds]
          : [
              [
                `${list.finalized} ${Labels.roundsFinalized}`,
                `${Labels.showing} ${list.rounds.length}`,
                ...(open > 0 ? [`${open} ${RoundStateNames[StakingRoundState.open]}`] : [])
              ].join(DetailSeparator),
              ...roundTable(config, list.rounds),
              ...list.rounds
                .filter(round => round.earnings != null)
                .flatMap(round => [
                  paint(
                    config,
                    Styles.heading,
                    `${Labels.earningsIn} ${localTime(round.target).slice(0, MinuteLength)} (${Labels.slot} ${round.slot})`
                  ),
                  ...indented(1, round.earnings.length === 0 ? [Labels.noEarnings] : earningsTable(config, round.earnings))
                ])
            ]
      )
    ].join("\n")
  },

  submittal(submittal: StakingSubmittal, config: RenderConfig): string {
    const { round } = submittal,
      oracleFacts: [string, string][] = [
        [Labels.oracle, oracleText(config, submittal)],
        [Labels.roundsPlayed, `${submittal.rounds}${DetailSeparator}${Labels.chosenAt} ${utcTime(submittal.at)}`]
      ],
      facts = round == null ? oracleFacts : [...oracleFacts, ...submittalRoundFacts(config, round)]
    return [
      chainSourceLine(config, submittal, utcTime),
      ...indented(1, [
        ...factLines(facts, labelWidth(facts.map(([label]) => label))),
        ...(round == null
          ? [Labels.noOracleRound]
          : [
              paint(config, Styles.heading, Labels.windowsHeading),
              ...indented(1, submittalWindowTable(config, round)),
              paint(config, Styles.heading, Labels.reportsHeading),
              ...indented(1, round.reports.length === 0 ? [Labels.noneListed] : round.reports.flatMap((report, position) => reportLines(config, report, position))),
              paint(config, Styles.heading, Labels.resolvesHeading),
              ...indented(1, round.resolves.length === 0 ? [Labels.noneListed] : resolveTable(config, round.resolves))
            ])
      ])
    ].join("\n")
  },

  summary(summary: StakingSummary, config: RenderConfig): string {
    const { validators, operators, flows } = summary,
      ether = (value: NativeAmount) => unitUtils.formatAmount(value, FlowDigits),
      heading = (text: string) => paint(config, Styles.heading, text),
      stages = StakingValidator.StageOrder.filter(stage => validators.stages[stage] != null).map(
        stage => `${validators.stages[stage]} ${StageNames[stage]}`
      ),
      poolFacts: [string, string][] = [
        [Labels.validators, [String(validators.total), ...stages].join(DetailSeparator)],
        ...(validators.beaconBalance != null
          ? [[Labels.onBeacon, `${ether(validators.beaconBalance)}${DetailSeparator}${counted(validators.onBeacon, Labels.validator)}`] as [string, string]]
          : []),
        [
          Labels.operators,
          [String(operators.total), `${operators.canAddKey} ${Labels.canAddCount}`, counted(operators.spareKeys, Labels.spareKey)].join(DetailSeparator)
        ]
      ],
      inFacts: [string, string][] = [
        [
          Labels.depositReserve,
          `${ether(flows.depositReserve)}${DetailSeparator}${flows.fundableKeys} ${Labels.ofWord} ${counted(flows.pendingKeys, Labels.waitingKey)} ${Labels.fundableNow}`
        ],
        [Labels.inFlight, `${counted(flows.inFlight, Labels.validator)}${DetailSeparator}${ether(flows.inFlightAmount)}`]
      ],
      outFacts: [string, string][] = [
        [Labels.topUps, String(flows.topUps)],
        [Labels.exitRequests, String(flows.exitRequests)],
        [Labels.exiting, counted(flows.exiting, Labels.validator)],
        [Labels.received, ether(flows.received)],
        [Labels.unswept, ether(flows.unswept)],
        [
          Labels.withdrawals,
          [`${flows.withdrawalRequests} ${Labels.unclaimed}`, `${Labels.stillNeeded} ${ether(flows.withdrawalsNeeded)}`].join(DetailSeparator)
        ]
      ],
      yieldFacts = summary.yield == null ? [] : summaryYieldFacts(config, summary.yield)
    return [
      sourceLine(config, summary),
      ...indented(1, [
        ...factLines(poolFacts, labelWidth(poolFacts.map(([label]) => label))),
        heading(Labels.fundsIn),
        ...indented(1, factLines(inFacts, labelWidth(inFacts.map(([label]) => label)))),
        heading(Labels.fundsOut),
        ...indented(1, factLines(outFacts, labelWidth(outFacts.map(([label]) => label)))),
        heading(Labels.yieldHeading),
        ...indented(1, summary.yield == null ? [Labels.noYieldOracle] : factLines(yieldFacts, labelWidth(yieldFacts.map(([label]) => label))))
      ])
    ].join("\n")
  }
}

/** A validator's facts: its key, index, operator, deposit, queue place, epochs and beacon record, those it has. */
function validatorFacts(config: RenderConfig, detail: StakingValidatorDetail): [string, string][] {
  const { validator, epochTimes } = detail,
    epoch = (label: string, value: bigint, time: Date): [string, string][] =>
      value == null ? [] : [[label, `${Labels.epoch} ${value}${timeSuffix(time)}`]]
  return [
    [Labels.publicKey, validator.pubkey],
    [Labels.keyId, validator.id],
    ...(validator.index != null
      ? [[Labels.index, `${validator.index}${DetailSeparator}${validator.indexRecorded ? Labels.recordedByPool : Labels.beaconIndex}`] as [string, string]]
      : []),
    [Labels.operator, reference(config, validator.operator)],
    ...(validator.depositedAt != null ? [[Labels.depositedAt, localTime(validator.depositedAt).slice(0, MinuteLength)] as [string, string]] : []),
    ...(validator.queue != null ? [[Labels.queue, queueText(validator.queue)] as [string, string]] : []),
    ...epoch(Labels.activation, validator.activationEpoch, epochTimes.activation),
    ...epoch(Labels.exit, validator.exitEpoch, epochTimes.exit),
    ...epoch(Labels.withdrawable, validator.withdrawableEpoch, epochTimes.withdrawable),
    ...(validator.beacon != null
      ? [
          [
            Labels.beacon,
            [
              validator.beacon.status,
              `${Labels.balanceWord} ${unitUtils.formatAmount(validator.beacon.balance, ReadingDigits)}`,
              `${Labels.effectiveWord} ${unitUtils.formatAmount(validator.beacon.effectiveBalance, BalanceDigits)}`,
              ...(validator.beacon.slashed ? [paint(config, Styles.failure, Labels.slashedWord)] : [])
            ].join(DetailSeparator)
          ] as [string, string]
        ]
      : [])
  ]
}

/** ` · <local time to the minute>`, or nothing without a time. */
function timeSuffix(time: Date): string {
  return time == null ? "" : `${DetailSeparator}${localTime(time).slice(0, MinuteLength)}`
}

/** A validator's events table: each event's time, name, contract, the arguments that do not name the validator, and its transaction. */
function lifecycleTable(config: RenderConfig, events: StakingValidatorDetail.LifecycleEvent[]): string[] {
  const columns: TextTableColumn[] = [
    { header: LifecycleColumns.time },
    { header: LifecycleColumns.event },
    { header: LifecycleColumns.contract },
    { header: LifecycleColumns.detail, omitEmpty: true },
    { header: LifecycleColumns.transaction }
  ]
  return TextTable.render(
    columns,
    events.map(event => [
      event.time == null ? Labels.none : localTime(event.time).slice(0, MinuteLength),
      paint(config, Styles.event, event.name),
      event.emitter.label ?? event.emitter.address,
      event.arguments
        .filter(argument => !event.naming.includes(argument.name))
        .map(argument => `${argument.name} ${labelledValue(config, argument.value, argument.label)}`)
        .join(DetailSeparator),
      config.fullValues ? event.transaction : shortHex(event.transaction)
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** A validator's stored balances table (none: no lines). */
function readingTable(config: RenderConfig, readings: StakingValidatorDetail.Reading[]): string[] {
  if (readings.length === 0) return []
  const columns: TextTableColumn[] = [
    { header: ReadingColumns.slot, align: TextTableAlign.right },
    { header: ReadingColumns.time, omitEmpty: true },
    { header: ReadingColumns.balance, align: TextTableAlign.right },
    { header: ReadingColumns.source }
  ]
  return TextTable.render(
    columns,
    readings.map(reading => [
      String(reading.slot),
      reading.time == null ? "" : localTime(reading.time).slice(0, MinuteLength),
      unitUtils.formatAmount(reading.balance, ReadingDigits, false),
      BalanceSourceNames[reading.source]
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** A validator's earnings in each round it took part in: one row per round. */
function roundEarningsTable(config: RenderConfig, rounds: StakingValidatorDetail.RoundEarnings[]): string[] {
  return TextTable.render(
    [{ header: RoundColumns.target }, { header: RoundColumns.slot, align: TextTableAlign.right }, ...EarningsAmountColumns],
    rounds.map(round => [localTime(round.target).slice(0, MinuteLength), String(round.slot), ...earningsCells(config, round.earnings)]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** A summary's yield: the total, each rate over each period, the holders' index and the subsidy rate. */
function summaryYieldFacts(config: RenderConfig, yieldRead: StakingSummary.Yield): [string, string][] {
  const rates = (rate: (entry: StakingSummary.Rates) => number) =>
    yieldRead.rates.map(entry => `${YieldWindowNames[entry.window]} ${rateText(rate(entry))}`).join(DetailSeparator)
  return [
    [Labels.validatorYield, `${unitUtils.formatAmount(yieldRead.total, RoundDigits)} ${Labels.overRounds} ${counted(yieldRead.rounds, Labels.roundWord)}`],
    [Labels.validatorApr, rates(entry => entry.validatorRate)],
    [Labels.holderApr, rates(entry => entry.holderRate)],
    ...(yieldRead.index != null
      ? [[Labels.holdersIndex, unitUtils.formatDecimal(yieldRead.index, StakingRound.IndexDecimals, IndexDigits)] as [string, string]]
      : []),
    ...(yieldRead.subsidyRateBasisPoints != null
      ? [
          [
            Labels.subsidyRate,
            `${unitUtils.formatPercent(BigInt(yieldRead.subsidyRateBasisPoints), BigInt(StakingYield.BasisPointsPerWhole))} ${Labels.aYearConfigured}`
          ] as [string, string]
        ]
      : []),
    ...(yieldRead.subsidyRateError != null
      ? [[Labels.subsidyRate, paint(config, Styles.failure, `${Labels.notRead} (${yieldRead.subsidyRateError})`)] as [string, string]]
      : [])
  ]
}

/** A stage, in its style. */
function stageText(config: RenderConfig, stage: StakingValidatorStage): string {
  const style = match(stage)
    .with(StakingValidatorStage.active, () => Styles.success)
    .with(P.union(StakingValidatorStage.slashed, StakingValidatorStage.invalid), () => Styles.failure)
    .with(P.union(StakingValidatorStage.withdrawn, StakingValidatorStage.unregistered), () => Styles.muted)
    .otherwise(() => Styles.label)
  return paint(config, style, StageNames[stage])
}

/** A round's period: hours, or days from {@link PeriodDaysFromHours} hours. */
function periodText(seconds: number): string {
  const milliseconds = seconds * TimeWindow.DurationUnitMs[TimeWindow.DurationUnit.s],
    hours = milliseconds / TimeWindow.DurationUnitMs[TimeWindow.DurationUnit.h],
    unit = hours >= PeriodDaysFromHours ? TimeWindow.DurationUnit.d : TimeWindow.DurationUnit.h
  return `${(milliseconds / TimeWindow.DurationUnitMs[unit]).toFixed(PeriodDigits)} ${unit}`
}

/** The rounds table. */
function roundTable(config: RenderConfig, rounds: StakingRound[]): string[] {
  const amount = (value: NativeAmount) => (value == null ? "" : unitUtils.formatAmount(value, RoundDigits, false)),
    columns: TextTableColumn[] = [
      { header: RoundColumns.target },
      { header: RoundColumns.slot, align: TextTableAlign.right },
      { header: RoundColumns.state },
      { header: RoundColumns.submissions },
      { header: RoundColumns.winner, omitEmpty: true },
      { header: RoundColumns.yield, align: TextTableAlign.right, omitEmpty: true },
      { header: RoundColumns.distributed, align: TextTableAlign.right, omitEmpty: true },
      { header: RoundColumns.stake, align: TextTableAlign.right, omitEmpty: true },
      { header: RoundColumns.period, align: TextTableAlign.right, omitEmpty: true },
      { header: RoundColumns.index, align: TextTableAlign.right, omitEmpty: true },
      { header: RoundColumns.finalized, omitEmpty: true }
    ]
  return TextTable.render(
    columns,
    rounds.map(round => {
      const disproved = round.submissions.filter(submission => submission.disproved).length
      return [
        localTime(round.target).slice(0, MinuteLength),
        String(round.slot),
        paint(config, RoundStateStyles[round.state], RoundStateNames[round.state]),
        [
          String(round.submissions.length),
          ...(disproved > 0 ? [paint(config, Styles.failure, `${disproved} ${Labels.disproved}`)] : [])
        ].join(DetailSeparator),
        round.winner == null ? "" : (round.winner.label ?? round.winner.address),
        amount(round.yield),
        amount(round.distributed),
        amount(round.stake),
        round.periodSeconds == null ? "" : periodText(round.periodSeconds),
        round.index == null ? "" : unitUtils.formatDecimal(round.index, StakingRound.IndexDecimals, IndexDigits),
        round.finalizedAt == null ? "" : localTime(round.finalizedAt).slice(0, MinuteLength)
      ]
    }),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** A rate as a percentage; `-` when unknown. */
function rateText(rate: number): string {
  return rate == null ? Labels.none : unitUtils.formatFraction(rate, RateDigits)
}

/** The yield view's table: one row per window. */
function yieldTable(config: RenderConfig, windows: StakingYield.Window[]): string[] {
  const amount = (value: NativeAmount) => unitUtils.formatAmount(value, RoundDigits, false),
    columns: TextTableColumn[] = [
      { header: YieldColumns.window },
      { header: YieldColumns.from },
      { header: YieldColumns.to },
      { header: YieldColumns.rounds, align: TextTableAlign.right },
      { header: YieldColumns.validatorYield, align: TextTableAlign.right },
      { header: YieldColumns.validatorRate, align: TextTableAlign.right },
      { header: YieldColumns.holderRate, align: TextTableAlign.right },
      { header: YieldColumns.shifted, align: TextTableAlign.right },
      { header: YieldColumns.depositFees, align: TextTableAlign.right }
    ]
  return TextTable.render(
    columns,
    windows.map(entry => [
      YieldWindowNames[entry.window],
      localTime(entry.from).slice(0, MinuteLength),
      localTime(entry.to).slice(0, MinuteLength),
      String(entry.rounds),
      amount(entry.validatorYield),
      rateText(entry.validatorRate),
      rateText(entry.holderRate),
      amount(entry.shifted),
      amount(entry.depositFees)
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** A round's earnings table: one row per validator, the oracle's figure only where it differs. */
function earningsTable(config: RenderConfig, earnings: StakingRound.Earnings[]): string[] {
  return TextTable.render(
    [{ header: EarningsColumns.validator, align: TextTableAlign.right }, ...EarningsAmountColumns],
    earnings.map(entry => [validatorName(config, entry.validator), ...earningsCells(config, entry)]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** One validator's earnings in one round, as the cells under {@link EarningsAmountColumns}. */
function earningsCells(config: RenderConfig, entry: StakingRound.Earnings): string[] {
  const amount = (value: NativeAmount) => (value == null ? "" : unitUtils.formatAmount(value, RoundDigits, false))
  return [
    amount(entry.before),
    amount(entry.after),
    amount(entry.change),
    amount(entry.topUps),
    amount(entry.withdrawals),
    entry.earned == null ? "" : paint(config, entry.earned.value < 0n ? Styles.failure : Styles.success, amount(entry.earned)),
    entry.oracle == null ? "" : paint(config, Styles.failure, amount(entry.oracle)),
    entry.missing != null ? paint(config, Styles.failure, entry.missing) : entry.basis != null ? EarningsBasisNotes[entry.basis] : ""
  ]
}

/** A validators table: stage, index, operator, key, deposit time, queue place and, when the beacon was read, its record. */
function validatorTable(config: RenderConfig, validators: StakingValidator[], withBeacon: boolean): string[] {
  const columns: TextTableColumn[] = [
    { header: ValidatorColumns.stage },
    { header: ValidatorColumns.index, align: TextTableAlign.right },
    { header: ValidatorColumns.operator },
    { header: ValidatorColumns.pubkey },
    { header: ValidatorColumns.deposited, omitEmpty: true },
    { header: ValidatorColumns.queue, omitEmpty: true },
    ...(withBeacon
      ? [
          { header: ValidatorColumns.status },
          { header: ValidatorColumns.balance, align: TextTableAlign.right },
          { header: ValidatorColumns.effective, align: TextTableAlign.right }
        ]
      : [])
  ]
  return TextTable.render(
    columns,
    validators.map(validator => validatorRow(config, validator, withBeacon)),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** Labelled values, the labels padded to `width`. */
function factLines(facts: [string, string][], width: number): string[] {
  return facts.map(([label, text]) => `${label.padEnd(width)}${ColumnGap}${text}`)
}

/** The width of the longest label. */
function labelWidth(labels: string[]): number {
  return Math.max(0, ...labels.map(label => label.length))
}

/** A validator in a flows table: its index, else its shortened key. */
function validatorName(config: RenderConfig, validator: StakingFlows.ValidatorReference): string {
  return validator.index != null ? String(validator.index) : config.fullValues ? validator.pubkey : shortHex(validator.pubkey)
}

/** The top-ups table (none: no lines). */
function topUpTable(config: RenderConfig, topUps: StakingFlows.TopUp[]): string[] {
  if (topUps.length === 0) return []
  const columns: TextTableColumn[] = [
    { header: FlowColumns.time },
    { header: FlowColumns.validator, align: TextTableAlign.right },
    { header: FlowColumns.amount, align: TextTableAlign.right },
    { header: FlowColumns.state },
    { header: FlowColumns.transaction }
  ]
  return TextTable.render(
    columns,
    topUps.map(topUp => [
      localTime(topUp.time).slice(0, MinuteLength),
      validatorName(config, topUp.validator),
      unitUtils.formatAmount(topUp.amount, FlowDigits, false),
      paint(config, TopUpStateStyles[topUp.state], TopUpStateNames[topUp.state]),
      config.fullValues ? topUp.transaction : shortHex(topUp.transaction)
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** The exit-requests table (none: no lines). */
function exitRequestTable(config: RenderConfig, requests: StakingFlows.ExitRequest[]): string[] {
  if (requests.length === 0) return []
  const columns: TextTableColumn[] = [
    { header: FlowColumns.time },
    { header: FlowColumns.validator, align: TextTableAlign.right },
    { header: FlowColumns.kind },
    { header: FlowColumns.amount, align: TextTableAlign.right, omitEmpty: true },
    { header: FlowColumns.transaction }
  ]
  return TextTable.render(
    columns,
    requests.map(request => [
      localTime(request.time).slice(0, MinuteLength),
      validatorName(config, request.validator),
      ExitKindNames[request.kind],
      request.amount == null ? "" : unitUtils.formatAmount(request.amount, FlowDigits, false),
      config.fullValues ? request.transaction : shortHex(request.transaction)
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** The unclaimed withdrawal requests table (none: no lines). */
function withdrawalTable(config: RenderConfig, requests: StakingFlows.WithdrawalRequest[]): string[] {
  if (requests.length === 0) return []
  const columns: TextTableColumn[] = [
    { header: FlowColumns.id, align: TextTableAlign.right },
    { header: FlowColumns.owner },
    { header: FlowColumns.amount, align: TextTableAlign.right },
    { header: FlowColumns.ready },
    { header: FlowColumns.state }
  ]
  return TextTable.render(
    columns,
    requests.map(request => [
      String(request.id),
      request.owner.label ?? request.owner.address,
      unitUtils.formatAmount(request.amount, FlowDigits, false),
      localTime(request.readyAt).slice(0, MinuteLength),
      paint(config, WithdrawalStateStyles[request.state], WithdrawalStateNames[request.state])
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** One recorded slot's cells. */
function balanceRecordRow(config: RenderConfig, record: StakingBalanceRecord): string[] {
  return [
    String(record.slot),
    localTime(record.time).slice(0, MinuteLength),
    BalanceRecordReasonNames[record.reason],
    paint(config, BalanceRecordOutcomeStyles[record.outcome], BalanceRecordOutcomeNames[record.outcome]),
    `${record.stored}${StoredSeparator}${record.validators}`,
    record.reason === StakingBalanceRecordReason.snapshot && record.from != null ? Path.basename(record.from) : "",
    record.detail ?? ""
  ]
}

/** A record run's snapshot directory: `snapshots <path>: 25 files · 1 unreadable`. */
function snapshotsLine(config: RenderConfig, snapshots: StakingBalanceRecord.Snapshots): string {
  return [
    `${Labels.snapshots} ${snapshots.path}: ${counted(snapshots.files, Labels.snapshotFile)}`,
    ...(snapshots.unreadable > 0 ? [paint(config, Styles.failure, `${snapshots.unreadable} ${Labels.unreadableSnapshots}`)] : [])
  ].join(DetailSeparator)
}

/** The last day's epochs no run stored: `26 of the last 225 epochs not stored, the newest 2026-12-09 22:16`. */
function missedEpochsLine(config: RenderConfig, { epochs, missed }: StakingBalanceRecord.RecentEpochs): string {
  return paint(
    config,
    Styles.failure,
    `${missed.length} ${Labels.ofTheLast} ${counted(epochs, Labels.epoch)} ${Labels.notStoredNewest} ${localTime(last(missed).time).slice(0, MinuteLength)}`
  )
}

/** A staking view's first line: the network, the block and its time, and the beacon nodes read (or why not). */
function sourceLine(config: RenderConfig, source: StakingSource): string {
  const beacon = source.beacon.nodes.length === 0
    ? `${Labels.beacon} ${Labels.noBeacon}`
    : source.beacon.read
      ? `${Labels.beacon} ${source.beacon.nodes.join(ItemSeparator)}`
      : paint(config, Styles.failure, `${Labels.beaconError} ${source.beacon.error ?? source.beacon.nodes.join(ItemSeparator)}`)
  return [chainSourceLine(config, source, localTime), beacon].join(ColumnGap)
}

/** Where a view that reads only the execution chain was read: the network, the block and its time. */
function chainSourceLine(config: RenderConfig, source: StakingChainSource, time: (time: Date) => string): string {
  return [paint(config, Styles.heading, source.network), `${Labels.block} ${source.block}`, time(source.time)].join(ColumnGap)
}

/** The oracle, the bond a report locks and each window's length. */
function oracleText(config: RenderConfig, submittal: StakingSubmittal): string {
  const lengths = StakingSubmittal.WindowOrder.map(
    window => `${SubmittalWindowNames[window]} ${TimeWindow.formatDuration(submittal.windowSeconds[window] * TimeWindow.DurationUnitMs[TimeWindow.DurationUnit.s])}`
  )
  return [
    reference(config, submittal.oracle),
    ...(submittal.bond != null ? [`${Labels.bondWord} ${unitUtils.formatAmount(submittal.bond, BondDigits)}`] : []),
    `${Labels.windowsHeading} ${lengths.join(ItemSeparator)}`
  ].join(DetailSeparator)
}

/** A yield-oracle round's facts: its number and target, state, start and end, pause, contest and outcome. */
function submittalRoundFacts(config: RenderConfig, round: StakingSubmittal.Round): [string, string][] {
  const amount = (value: NativeAmount) => unitUtils.formatAmount(value, RoundDigits)
  return [
    [Labels.roundWord, `${round.number}${DetailSeparator}${Labels.target} ${utcTime(round.target)} (${Labels.slot} ${round.slot})`],
    [Labels.state, submittalStateText(config, round)],
    [Labels.started, stepText(config, { time: round.start, transaction: round.startTransaction })],
    [Labels.ended, round.end == null ? Labels.notYet : stepText(config, { time: round.end, transaction: round.endTransaction })],
    ...(round.pausedSeconds > 0
      ? [[Labels.pausedFor, TimeWindow.formatDuration(round.pausedSeconds * TimeWindow.DurationUnitMs[TimeWindow.DurationUnit.s])] as [string, string]]
      : []),
    [Labels.contested, round.contested ? Labels.yes : Labels.no],
    ...(round.winner != null
      ? [
          [
            Labels.winner,
            [
              reference(config, round.winner),
              ...(round.reward != null ? [`${Labels.slashPot} ${amount(round.reward)}`] : []),
              ...(round.yield != null ? [`${Labels.yieldWord} ${amount(round.yield)}`] : [])
            ].join(DetailSeparator)
          ] as [string, string]
        ]
      : [])
  ]
}

/** A round's state: an open round's window and the times it can be resolved or expired; a reopened round's reason. */
function submittalStateText(config: RenderConfig, round: StakingSubmittal.Round): string {
  const state = paint(config, SubmittalStateStyles[round.state], SubmittalStateNames[round.state])
  return match(round.state)
    .with(StakingSubmittalState.open, () =>
      [
        state,
        round.window != null ? `${Labels.inWindow} ${SubmittalWindowNames[round.window]} ${Labels.windowWord}` : Labels.resolutionOver,
        ...(round.resolvableFrom != null ? [`${Labels.resolvableFrom} ${utcTime(round.resolvableFrom)}`] : []),
        ...(round.reopenReason != null
          ? [
              paint(config, Styles.failure, `${Labels.cannotResolve}: ${ReopenReasonNames[round.reopenReason]}`)
            ]
          : []),
        ...(round.reopenableFrom != null ? [`${Labels.reopenableFrom} ${utcTime(round.reopenableFrom)}`] : []),
        ...(round.expirableFrom != null ? [`${Labels.expirableFrom} ${utcTime(round.expirableFrom)}`] : []),
        ...(round.pausedSince != null ? [paint(config, Styles.failure, `${Labels.oraclePausedSince} ${utcTime(round.pausedSince)}`)] : [])
      ].join(DetailSeparator)
    )
    .with(StakingSubmittalState.reopened, () =>
      round.reopenReason == null ? state : `${state}${DetailSeparator}${ReopenReasonNames[round.reopenReason]}`
    )
    .with(StakingSubmittalState.finalized, StakingSubmittalState.expired, () => state)
    .exhaustive()
}

/** A round's windows: each one's first and last second, and its length. */
function submittalWindowTable(config: RenderConfig, round: StakingSubmittal.Round): string[] {
  const columns: TextTableColumn[] = [
    { header: SubmittalWindowColumns.window },
    { header: SubmittalWindowColumns.from },
    { header: SubmittalWindowColumns.to },
    { header: SubmittalWindowColumns.length, align: TextTableAlign.right }
  ]
  return TextTable.render(
    columns,
    round.windows.map((window, position) => [
      SubmittalWindowNames[window.window],
      utcTime(window.from),
      utcTime(window.to),
      TimeWindow.formatDuration(window.to.getTime() - (position === 0 ? round.start : round.windows[position - 1].to).getTime())
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** One report: who submitted it and when, what it committed, its reveal, its disproof and its bond. */
function reportLines(config: RenderConfig, report: StakingSubmittal.Report, position: number): string[] {
  const amount = (value: NativeAmount) => unitUtils.formatAmount(value, RoundDigits),
    sums = [
      ...(report.gain != null ? [`${Labels.gain} ${amount(report.gain)}`] : []),
      ...(report.loss != null ? [`${Labels.loss} ${amount(report.loss)}`] : []),
      ...(report.activations != null ? [`${report.activations} ${Labels.activated}`] : []),
      ...(report.yield != null ? [`${Labels.yieldWord} ${amount(report.yield)}`] : [])
    ],
    reveal = [
      ...(report.revealOwed != null ? [report.revealOwed ? Labels.owed : Labels.notOwed] : []),
      report.reveal != null ? `${Labels.revealed} ${stepText(config, report.reveal)}` : Labels.notRevealed
    ],
    facts: [string, string][] = [
      [Labels.submitted, stepText(config, report)],
      ...(report.root != null ? [[Labels.root, config.fullValues ? report.root : shortHex(report.root)] as [string, string]] : []),
      ...(sums.length > 0 ? [[Labels.sums, sums.join(DetailSeparator)] as [string, string]] : []),
      [Labels.reveal, reveal.join(DetailSeparator)],
      ...(report.disproof != null ? [[Labels.disproved, disproofText(config, report.disproof)] as [string, string]] : []),
      [Labels.bondWord, bondText(config, report.bond)]
    ]
  return [
    `${Labels.reportWord} ${position + 1}${DetailSeparator}${reference(config, report.submitter)}`,
    ...indented(1, factLines(facts, labelWidth(facts.map(([label]) => label))))
  ]
}

/** A report's disproof: when, by whom, and the validator balance it proved wrong. */
function disproofText(config: RenderConfig, disproof: StakingSubmittal.Disproof): string {
  return paint(
    config,
    Styles.failure,
    [
      stepText(config, disproof),
      ...(disproof.challenger != null ? [`${Labels.by} ${disproof.challenger.label ?? disproof.challenger.address}`] : []),
      ...(disproof.validator != null ? [`${Labels.validator} ${disproof.validator}`] : []),
      ...(disproof.claimed != null ? [`${Labels.claimed} ${unitUtils.formatAmount(disproof.claimed, ReadingDigits)}`] : [])
    ].join(DetailSeparator)
  )
}

/** What became of a report's bond, and who was paid it when its submitter was not. */
function bondText(config: RenderConfig, bond: StakingSubmittal.Bond): string {
  const { state, recipient } = bond,
    stateName = recipient == null ? BondStateNames[state] : `${BondStateNames[state]} ${recipient.label ?? recipient.address}`
  return [
    paint(config, BondStateStyles[state], stateName),
    ...(bond.amount != null ? [unitUtils.formatAmount(bond.amount, BondDigits)] : []),
    ...(bond.settled != null ? [stepText(config, bond.settled)] : [])
  ].join(DetailSeparator)
}

/** A round's resolve calls; the bonds paid to the winner only when a call paid one (YieldOracleV1). */
function resolveTable(config: RenderConfig, resolves: StakingSubmittal.Resolve[]): string[] {
  const withAwarded = resolves.some(resolve => resolve.awarded > 0),
    columns: TextTableColumn[] = [
      { header: ResolveColumns.time },
      { header: ResolveColumns.sender },
      { header: ResolveColumns.finalized },
      { header: ResolveColumns.returned, align: TextTableAlign.right },
      { header: ResolveColumns.slashed, align: TextTableAlign.right },
      ...(withAwarded ? [{ header: ResolveColumns.awarded, align: TextTableAlign.right }] : []),
      { header: ResolveColumns.transaction }
    ]
  return TextTable.render(
    columns,
    resolves.map(resolve => [
      utcTime(resolve.time),
      resolve.sender == null ? Labels.unknown : (resolve.sender.label ?? resolve.sender.address),
      resolve.finalized ? paint(config, Styles.success, Labels.yes) : Labels.no,
      String(resolve.returned),
      String(resolve.slashed),
      ...(withAwarded ? [String(resolve.awarded)] : []),
      config.fullValues ? resolve.transaction : shortHex(resolve.transaction)
    ]),
    { header: text => paint(config, Styles.heading, text) }
  )
}

/** When and in which transaction something happened, in UTC. */
function stepText(config: RenderConfig, step: StakingSubmittal.Step): string {
  return [step.time == null ? Labels.unknownTime : utcTime(step.time), config.fullValues ? step.transaction : shortHex(step.transaction)].join(ColumnGap)
}

/** A time as `YYYY-MM-DD HH:mm:ss UTC`: block times are whole seconds. */
function utcTime(time: Date): string {
  return `${time.toISOString().slice(0, IsoSecondsLength).replace(IsoTimeSeparator, " ")} ${UtcZone}`
}

/** One validator's cells. */
function validatorRow(config: RenderConfig, validator: StakingValidator, withBeacon: boolean): string[] {
  return [
    stageText(config, validator.stage),
    validator.index == null ? Labels.none : String(validator.index),
    validator.operator.label ?? validator.operator.address,
    config.fullValues ? validator.pubkey : shortHex(validator.pubkey),
    validator.depositedAt == null ? "" : localTime(validator.depositedAt).slice(0, MinuteLength),
    validator.queue != null
      ? queueText(validator.queue)
      : withBeacon && validator.stage === StakingValidatorStage.deposited
        ? paint(config, Styles.failure, Labels.notOnBeacon)
        : "",
    ...(withBeacon
      ? [
          validator.beacon?.status ?? Labels.none,
          validator.beacon == null ? Labels.none : unitUtils.formatAmount(validator.beacon.balance, BalanceDigits, false),
          validator.beacon == null ? Labels.none : unitUtils.formatAmount(validator.beacon.effectiveBalance, BalanceDigits, false)
        ]
      : [])
  ]
}

/** A validator's place in its queue: `beacon 13313/13315 · 2715251 ETH ahead · earliest 2027-01-24`. */
function queueText(queue: StakingValidator.QueuePosition): string {
  return [
    `${QueueNames[queue.queue]} ${queue.position}${PositionSeparator}${queue.length}`,
    ...(queue.ahead != null ? [`${unitUtils.formatAmount(queue.ahead, AheadDigits)} ${Labels.ahead}`] : []),
    ...(queue.earliestAt != null ? [`${Labels.earliest} ${localTime(queue.earliestAt).slice(0, DateLength)}`] : [])
  ].join(DetailSeparator)
}

/** One operator's cells. */
function operatorRow(config: RenderConfig, operator: StakingOperator): string[] {
  const keys = StakingValidator.StageOrder.filter(stage => (operator.keys[stage] ?? 0) > 0).map(
      stage => `${operator.keys[stage]} ${StageNames[stage]}`
    ),
    reason = `${VerdictNames[operator.verdict]}${operator.error != null ? ` (${operator.error})` : ""}`,
    verdict = operator.canAddKey
      ? paint(config, Styles.success, `${Labels.yes}${ReasonSeparator}${counted(operator.spareKeys, Labels.keyWord)}`)
      : paint(config, Styles.failure, `${Labels.no}${ReasonSeparator}${reason}`)
  return [
    paint(config, Styles.label, operator.operator.label ?? operator.operator.address),
    operator.operator.label != null ? operator.operator.address : "",
    unitUtils.formatAmount(operator.bond, BondDigits, false),
    unitUtils.formatAmount(operator.reserved, BondDigits, false),
    String(operator.spareKeys),
    operator.penalties.value > 0n ? unitUtils.formatAmount(operator.penalties, BondDigits, false) : "",
    keys.length > 0 ? keys.join(ItemSeparator) : Labels.noKeys,
    verdict
  ]
}

/** A public key or hash shortened for a table: `0xae184f6217…3c2a`. */
function shortHex(text: string): string {
  const head = DecodedValue.HexPrefix.length + PubkeyHead
  return text.length <= head + PubkeyTail ? text : `${text.slice(0, head)}${Ellipsis}${text.slice(-PubkeyTail)}`
}

/**
 * One chain's contracts as aligned columns: label, address (when it is not the
 * label), the interface that decodes it, then a proxy's implementation and the
 * other names the contract goes by.
 */
function contractLines(config: RenderConfig, contracts: RegisteredContract[]): string[] {
  const addressOf = (contract: RegisteredContract) => (contract.address === contract.label ? "" : contract.address),
    interfaceOf = (contract: RegisteredContract) => contract.interfaceName ?? contract.interfaceSource ?? Labels.noInterface,
    labelWidth = Math.max(0, ...contracts.map(contract => contract.label.length)),
    addressWidth = Math.max(0, ...contracts.map(contract => addressOf(contract).length)),
    interfaceWidth = Math.max(0, ...contracts.map(contract => interfaceOf(contract).length))
  return [
    paint(config, Styles.heading, `${ChainKind[contracts[0].chain]}${ColumnGap}${contracts.length} ${Labels.contracts}`),
    ...indented(
      1,
      contracts.map(contract =>
        [
          paint(config, Styles.label, contract.label.padEnd(labelWidth)),
          ...(addressWidth > 0 ? [addressOf(contract).padEnd(addressWidth)] : []),
          paint(config, Styles.function, interfaceOf(contract).padEnd(interfaceWidth)),
          ...(contract.implementation != null ? [`${Labels.proxy} ${contract.implementation}`] : []),
          ...(contract.aliases.length > 0
            ? [paint(config, Styles.muted, `${Labels.aliases} ${contract.aliases.join(ItemSeparator)}`)]
            : [])
        ]
          .join(ColumnGap)
          .trimEnd()
      )
    )
  ]
}

/**
 * One hop: the envelope (epoch, direction, checksum, time), its attestations
 * and batch operators, then its deliveries — the one with the most calls and
 * events in full, the others one line each — and its dispatches in full.
 */
function hopLines(config: RenderConfig, hop: OppHop): string[] {
  const { envelope } = hop,
    [main, ...others] = sortBy(hop.deliveries, transaction => -effectCount(transaction)),
    destination = ChainKind[envelope.to]
  return [
    [
      paint(config, Styles.heading, `${Labels.hop} ${hop.depth}`),
      paint(config, Styles.event, Labels.envelope),
      `${Labels.epoch} ${envelope.epochIndex}`,
      `${ChainKind[envelope.from]}${ChangeArrow}${destination}`,
      envelope.checksum,
      localTime(envelope.time)
    ].join(ColumnGap),
    ...indented(1, [
      `${Labels.attestations}${ColumnGap}${envelope.attestations.length === 0 ? Labels.noAttestations : envelope.attestations.join(ItemSeparator)}`,
      envelope.stored
        ? `${Labels.batchOperators}${ColumnGap}${envelope.batchOperators.join(ItemSeparator)}`
        : paint(config, Styles.muted, Labels.notStored),
      ...(main == null
        ? [paint(config, Styles.failure, Labels.noDelivery)]
        : [
            `${Labels.deliveredBy} ${counted(hop.deliveries.length, Labels.transaction)} ${Labels.on} ${destination}`,
            ...indented(1, TextExplorerRenderer.transaction(main, config).split("\n")),
            ...indented(1, others.map(other => `${Labels.alsoDelivered}${ColumnGap}${summaryLine(config, other)}`))
          ]),
      ...(hop.dispatches.length === 0
        ? []
        : [
            `${Labels.dispatchedBy} ${counted(hop.dispatches.length, Labels.transaction)} ${Labels.on} ${destination}`,
            ...hop.dispatches.flatMap(dispatch => indented(1, TextExplorerRenderer.transaction(dispatch, config).split("\n")))
          ])
    ])
  ]
}

/** The payloads a trace could not follow, one line each. */
function unresolvedLines(config: RenderConfig, unresolved: OppUnresolvedPayload[]): string[] {
  return [
    paint(config, Styles.heading, Labels.unresolved),
    ...indented(
      1,
      unresolved.map(
        ({ depth, transaction, member, payload, reason }) =>
          `${Labels.hop} ${depth}${ColumnGap}${transaction}${ColumnGap}${member}${ColumnGap}${payload}: ${reason}`
      )
    )
  ]
}

/** A transaction on one line: chain, id, block, time, sender, status. */
function summaryLine(config: RenderConfig, transaction: DecodedTransaction): string {
  return [
    transaction.id,
    `${Labels.block} ${transaction.block}`,
    transactionTime(transaction),
    reference(config, transaction.sender),
    transaction.status
  ].join(ColumnGap)
}

/** How much a transaction did: its calls and events, nested ones included. */
function effectCount(transaction: DecodedTransaction): number {
  return callEffectCount(transaction.calls)
}

/** The calls and events of a call list, nested ones included. */
function callEffectCount(calls: DecodedCall[]): number {
  return calls.reduce((total, call) => total + 1 + call.events.length + callEffectCount(call.calls), 0)
}

/** `n noun`, plural unless one. */
function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : PluralSuffix}`
}

/** One call and everything under it. */
function callLines(config: RenderConfig, call: DecodedCall): string[] {
  const selector = call.selector != null ? paint(config, Styles.muted, `[${call.selector}]`) : ""
  return [
    [call.kind, reference(config, call.to), paint(config, Styles.function, call.function), selector]
      .filter(part => part !== "")
      .join(ColumnGap),
    ...indented(1, [
      ...section(config, Labels.arguments, argumentLines(config, call.arguments)),
      ...section(config, Labels.accounts, argumentLines(config, call.accounts)),
      ...(call.value != null && call.value.value > 0n
        ? [`${Labels.value}${ColumnGap}${amount(call.value)}`]
        : []),
      ...section(config, Labels.returns, argumentLines(config, call.result)),
      ...(call.error != null ? errorLines(config, call.error) : []),
      ...section(config, Labels.events, call.events.flatMap(event => eventLines(config, event))),
      ...detailLines(config, call.details),
      ...call.calls.flatMap(child => callLines(config, child))
    ])
  ]
}

/** An event and its arguments. */
function eventLines(config: RenderConfig, event: DecodedEvent): string[] {
  return [
    [
      paint(config, Styles.event, event.name),
      paint(config, Styles.muted, reference(config, event.emitter))
    ].join(ColumnGap),
    ...indented(1, [
      ...argumentLines(config, event.arguments),
      ...(event.raw != null ? [`${Labels.raw}${ColumnGap}${value(config, event.raw)}`] : [])
    ])
  ]
}

/** An error: name, code and message, then its arguments. */
function errorLines(config: RenderConfig, error: DecodedError): string[] {
  const code = error.code != null ? ` (${error.code})` : "",
    message = error.message != null ? `: ${error.message}` : ""
  return [
    paint(config, Styles.failure, `${Labels.error}${ColumnGap}${error.name}${code}${message}`),
    ...indented(1, [
      ...argumentLines(config, error.arguments),
      ...(error.raw != null ? [`${Labels.raw}${ColumnGap}${value(config, error.raw)}`] : [])
    ])
  ]
}

/** Arguments as aligned `name  type  value` rows; wide values nest below their row. */
function argumentLines(config: RenderConfig, args: DecodedArgument[]): string[] {
  const nameWidth = Math.max(0, ...args.map(arg => arg.name.length)),
    typeWidth = Math.max(0, ...args.map(arg => arg.type.length))
  return args.flatMap(arg => {
    const head = `${arg.name.padEnd(nameWidth)}${ColumnGap}${paint(config, Styles.muted, arg.type.padEnd(typeWidth))}`,
      text = labelledValue(config, arg.value, arg.label),
      enrichment =
        arg.enrichment != null
          ? indented(1, [
              paint(config, Styles.label, arg.enrichment.kind),
              ...indented(1, valueBlock(config, arg.enrichment.value))
            ])
          : []
    return [
      ...(text.length <= InlineWidth
        ? [`${head}${ColumnGap}${text}`]
        : [head, ...indented(1, valueBlock(config, arg.value))]),
      ...enrichment
    ]
  })
}

/**
 * A state entry: its kind, name and address, then its value or error. Its
 * lists print their used slots only, unless `emptySlots` asks for every slot.
 */
function entryLines(config: RenderConfig, entry: StateEntry): string[] {
  const slots = config.emptySlots ? SlotDisplay.every : SlotDisplay.used,
    head = [
      entry.kind,
      paint(config, Styles.function, entry.name),
      ...(entry.address != null ? [paint(config, Styles.muted, entry.address)] : [])
    ].join(ColumnGap),
    text = entry.value != null ? labelledValue(config, entry.value, entry.label, slots) : ""
  return [
    ...(entry.value != null && text.length <= InlineWidth
      ? [`${head}${ColumnGap}${text}`]
      : [head, ...indented(1, entry.value != null ? valueBlock(config, entry.value, slots) : [])]),
    ...(entry.error != null ? indented(1, errorLines(config, entry.error)) : [])
  ]
}

/**
 * Details: on one line when they fit, else one per line. A number's type reads
 * as its unit (`gasUsed 52000 gas`); a text fact stands alone (`blockStatus pending`).
 */
function detailLines(config: RenderConfig, details: DecodedArgument[]): string[] {
  const items = details.map(detail =>
      match(detail.value as unknown)
        .with(P.union(P.bigint, P.number), () => `${detail.name} ${value(config, detail.value)} ${paint(config, Styles.muted, detail.type)}`)
        .otherwise(() => `${detail.name} ${value(config, detail.value)}`)
    ),
    line = items.join(DetailSeparator)
  return items.length === 0 ? [] : line.length <= InlineWidth ? [line] : items
}

/** Balance changes: account, before → after, and the signed change. */
function balanceLines(config: RenderConfig, changes: BalanceChange[]): string[] {
  return section(
    config,
    Labels.balanceChanges,
    changes.map(change => {
      const delta = change.after.value - change.before.value
      return [
        reference(config, change.account),
        `${amount(change.before)}${ChangeArrow}${amount(change.after)}`,
        `(${delta > 0n ? PositiveSign : ""}${amount({ ...change.after, value: delta })})`
      ].join(ColumnGap)
    })
  )
}

/** A titled section, or nothing when it has no lines. */
function section(config: RenderConfig, title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : [paint(config, Styles.heading, title), ...indented(1, lines)]
}

/** A value on one line; a list with empty slots left out ends with their count (`[#0 a, #4 b, 30 empty slots]`). */
function value(config: RenderConfig, decoded: DecodedValue, slots = SlotDisplay.every): string {
  return match(decoded as unknown)
    .with(P.string, text => hex(config, text))
    .with(P.union(P.bigint, P.number, P.boolean), scalar => String(scalar))
    .with(P.array(), list => {
      const { elements, emptyCount } = shownList(list as DecodedValue[], slots)
      return `[${[
        ...elements.map(element => `${element.marker}${value(config, element.value, slots)}`),
        ...(emptyCount > 0 ? [counted(emptyCount, Labels.emptySlot)] : [])
      ].join(ItemSeparator)}]`
    })
    .otherwise(record =>
      `{ ${Object.entries(record as Record<string, DecodedValue>)
        .map(([name, member]) => `${name}: ${value(config, member, slots)}`)
        .join(ItemSeparator)} }`
    )
}

/** A value on one line, its label first when it has one (as an address reads in a {@link reference}). */
function labelledValue(config: RenderConfig, decoded: DecodedValue, label: string, slots = SlotDisplay.every): string {
  const text = value(config, decoded, slots)
  return label == null ? text : reference(config, { address: text, label })
}

/**
 * A value over several lines: records one member per line, lists one item per
 * line; a list with empty slots left out ends with their count.
 */
function valueBlock(config: RenderConfig, decoded: DecodedValue, slots = SlotDisplay.every): string[] {
  return match(decoded as unknown)
    .with(P.array(), list => {
      const { elements, emptyCount } = shownList(list as DecodedValue[], slots)
      return [
        ...elements.flatMap(element => {
          const text = value(config, element.value, slots)
          return text.length <= InlineWidth
            ? [`${ListMarker}${element.marker}${text}`]
            : [`${ListMarker}${element.marker}`.trimEnd(), ...indented(1, valueBlock(config, element.value, slots))]
        }),
        ...(emptyCount > 0 ? [paint(config, Styles.muted, `(${counted(emptyCount, Labels.emptySlot)})`)] : [])
      ]
    })
    .with(P.when(isPlainObject), record =>
      Object.entries(record as Record<string, DecodedValue>).flatMap(([name, member]) => {
        const text = value(config, member, slots)
        return text.length <= InlineWidth
          ? [`${name}: ${text}`]
          : [`${name}:`, ...indented(1, valueBlock(config, member, slots))]
      })
    )
    .otherwise(() => [value(config, decoded, slots)])
}

/**
 * The elements of a list that print: every one, or the used slots only (each
 * marked with its position when any slot was left out).
 */
function shownList(list: DecodedValue[], slots: SlotDisplay): ShownList {
  const used = match(slots)
      .with(SlotDisplay.every, () => list.map((element, index) => ({ index, value: element })))
      .with(SlotDisplay.used, () => ListSlots.used(list))
      .exhaustive(),
    emptyCount = list.length - used.length
  return {
    elements: used.map(slot => ({ marker: emptyCount > 0 ? `${SlotMarker}${slot.index} ` : "", value: slot.value })),
    emptyCount
  }
}

/** A string, shortening hex longer than a 32-byte word unless `fullValues`. */
function hex(config: RenderConfig, text: string): string {
  if (config.fullValues || text.length <= MaxHexChars || !HexPattern.test(text)) return text
  const bytes = (text.length - DecodedValue.HexPrefix.length) / DecodedValue.HexDigitsPerByte
  return `${text.slice(0, ShortHexHead)}${Ellipsis}${text.slice(-ShortHexTail)} (${bytes} bytes)`
}

/** An amount with its symbol. */
function amount(native: NativeAmount): string {
  return `${formatUnits(native.value, native.decimals)} ${native.symbol}`
}

/** An address with its label. */
function reference(config: RenderConfig, ref: ContractReference): string {
  return ref.label != null && ref.label !== ref.address
    ? `${paint(config, Styles.label, ref.label)} ${ref.address}`
    : ref.address
}

/** Lines indented by `levels`. */
function indented(levels: number, lines: string[]): string[] {
  const pad = " ".repeat(levels * IndentWidth)
  return lines.map(line => `${pad}${line}`)
}

/** When a transaction ran, or that the node does not know. */
function transactionTime({ time }: DecodedTransaction): string {
  return time == null ? Labels.unknownTime : localTime(time)
}

/** A time as local `YYYY-MM-DD HH:mm:ss.SSS`. */
function localTime(time: Date): string {
  const field = (part: number, width = DateFieldWidth) => String(part).padStart(width, DateFieldPad)
  return (
    `${time.getFullYear()}-${field(time.getMonth() + 1)}-${field(time.getDate())} ` +
    `${field(time.getHours())}:${field(time.getMinutes())}:${field(time.getSeconds())}` +
    `.${field(time.getMilliseconds(), MillisecondWidth)}`
  )
}

/** Text in a style when colouring. */
function paint(config: RenderConfig, style: StyleFormat, text: string): string {
  return config.color ? styleText(style, text, { validateStream: false }) : text
}
