/**
 * The depot epoch gate of `verify-external-bind-config.mjs`: read every outpost chain's
 * `sysio.epoch::epochstate` row and `sysio.msgch::outpcons` row through `clio` in the depot
 * container, keep each chain's epoch index at the gate's first complete reading as its baseline,
 * and pass once EACH chain's `outpcons` records a winner past its baseline, giving traffic
 * meanwhile only to the idle chains still at or below their baseline — the script-side twin of the
 * harness's relaunch gate (`EpochAdvanceSteps.awaitEpochIndicesAdvanced`, pumped by
 * `EpochAdvanceSteps.keepChainsDue`).
 *
 * The progress rule is consensus, not the epoch index: an epoch decided before the relaunch lets
 * `chkcons` advance its chain on that old consensus, so only a winner for a later epoch proves the
 * outpost answered an envelope the depot built after the relaunch. Each chain is held to its own
 * baseline, so one chain moving never covers another that stays stalled.
 *
 * Epochs are depot-paced: a chain advances only once it has traffic and its minimum duration has
 * passed, so a resumed cluster with nothing queued never advances by itself. The gate gives an
 * idle chain still at or below its baseline traffic with `sysio.epoch::notetraffic` (traffic since
 * now); a chain past its baseline only waits for that epoch's consensus, which needs no traffic, so
 * traffic then could only bring an extra advance. The push is declared by `sysio.msgch@active` —
 * the account the action requires — whose authority is `sysio@active`, and signed by the kiod
 * wallet `wire-cluster-tool run` unlocked in the depot container, so that wallet must hold the key
 * behind `sysio@active` (the cluster's initial key on a cluster `create` made locally; a cluster
 * whose governance was handed off cannot be gated this way). `notetraffic` leaves `rostersent`
 * alone, so the gate never re-ships a roster.
 *
 * Every read and push goes through an injected {@link DepotClio}, so the module is testable
 * without Docker. Not executable itself; `verify-external-bind-config.mjs` imports it.
 */

import { chalk, echo } from "zx"

import {
  chainEpochStates,
  chainOutpostConsensus,
  chainsToKeepDue,
  EpochStateRowLimit,
  expectedChainEpochIndices
} from "../common/epoch-state.mjs"

/**
 * One `clio` run in the depot container: its exit code and output streams.
 *
 * @typedef {{ exitCode: number, stdout: string, stderr: string }} DepotClioResult
 */

/**
 * Runs `clio` in the depot container against the depot producer with `args` (everything after
 * `-u <url>`), never throwing on a non-zero exit.
 *
 * @typedef {(args: string[]) => Promise<DepotClioResult>} DepotClio
 */

/**
 * One epoch-gate reading.
 *
 * @typedef {object} DepotEpochReading
 * @property {Record<string, number>} baseline each expected chain's epoch index at the gate's
 *   first complete reading: the epoch it must decide past.
 * @property {Record<string, number>} indices each expected chain's `current_epoch_index` now.
 * @property {Record<string, number | null>} decided each expected chain's `outpcons.epoch_index`,
 *   null before its first accepted winner.
 * @property {string[]} waitingChains the expected chains whose `outpcons` has no winner past their
 *   baseline yet.
 * @property {string[]} idleChains the waiting chains still at or below their baseline, idle and
 *   unpaused in the same `epochstate` snapshot: the only chains the gate gives traffic.
 * @property {boolean} passed whether every expected chain decided an epoch past its baseline.
 */

/** The depot contract that owns every chain's consensus epoch. */
export const SysioEpochAccount = "sysio.epoch"

/** The per-chain consensus state table the gate reads. */
export const EpochStateTable = "epochstate"

/** The depot contract that records each chain's accepted outpost consensus. */
export const SysioMsgchAccount = "sysio.msgch"

/** The per-chain table of the epoch whose winner the depot accepted last. */
export const OutpostConsensusTable = "outpcons"

/** The `sysio.epoch` action that gives a chain traffic. */
export const NotetrafficAction = "notetraffic"

/**
 * The authority `sysio.epoch::notetraffic` is declared with: `sysio.msgch@active`, the account the
 * action requires, whose authority is `sysio@active`.
 */
export const NotetrafficPermission = "sysio.msgch@active"

/** The `since` `notetraffic` reads as now: a zero `time_point`. */
export const TrafficSinceNow = "1970-01-01T00:00:00.000"

/**
 * Read one per-chain depot table (scoped to its own account) and key its rows by codename with
 * `decode`. v6 tables are KV tables — the fields live under `.value` (see
 * cluster-state-active-probing.md), which `decode` unwraps.
 *
 * @param {DepotClio} clio the depot-container clio runner.
 * @param {string} account the contract (and scope).
 * @param {string} table the table.
 * @param {(rows: object[]) => Record<string, object>} decode keys the rows by codename.
 * @return {Promise<Record<string, object> | null>} each chain's row, or null when the read fails
 *   or its output does not parse.
 */
async function readDepotChainTable(clio, account, table, decode) {
  try {
    const result = await clio(["get", "table", account, table, "-S", account, "-l", String(EpochStateRowLimit)])
    if (result.exitCode !== 0) return null
    return decode(JSON.parse(result.stdout).rows ?? [])
  } catch (error) {
    echo(chalk.dim(`${table} read failed: ${error instanceof Error ? error.message : String(error)}`))
    return null
  }
}

/**
 * Read every outpost chain's `sysio.epoch::epochstate` row, keyed by codename
 * ({@link chainEpochStates}).
 *
 * @param {DepotClio} clio the depot-container clio runner.
 * @return {Promise<Record<string, object> | null>} each chain's row, or null when the read fails
 *   or its output does not parse.
 */
export async function readDepotEpochStates(clio) {
  return readDepotChainTable(clio, SysioEpochAccount, EpochStateTable, chainEpochStates)
}

/**
 * Read every outpost chain's `sysio.msgch::outpcons` row, keyed by codename
 * ({@link chainOutpostConsensus}): the epoch whose winner the depot accepted last.
 *
 * @param {DepotClio} clio the depot-container clio runner.
 * @return {Promise<Record<string, object> | null>} each chain's row (absent before its first
 *   accepted winner), or null when the read fails or its output does not parse.
 */
export async function readDepotOutpostConsensus(clio) {
  return readDepotChainTable(clio, SysioMsgchAccount, OutpostConsensusTable, chainOutpostConsensus)
}

/**
 * The expected chains still waiting — pure: each whose `outpcons` row records no winner past its
 * baseline epoch (none at all included). The twin of the harness's
 * `EpochAdvanceSteps.everyChainDecidedPast`.
 *
 * @param {Record<string, number>} baseline each expected chain's epoch index to decide past.
 * @param {Record<string, object> | null} consensus each chain's `outpcons` row
 *   ({@link readDepotOutpostConsensus}).
 * @param {string[]} expectedChains the chains the gate waits on.
 * @return {string[]} the chains still waiting, in `expectedChains` order.
 */
export function chainsAwaitingConsensus(baseline, consensus, expectedChains) {
  return expectedChains.filter(chain => !(consensus?.[chain]?.epoch_index > baseline[chain]))
}

/**
 * The chains the gate may still give traffic — pure: each of `chains` whose epoch index is at or
 * below its baseline. A chain past its baseline has advanced and only waits for that epoch's
 * consensus, which needs no traffic. Over the waiting chains of the same reading
 * ({@link chainsAwaitingConsensus}), the twin of the harness's
 * `EpochAdvanceSteps.chainsAwaitingAdvance`.
 *
 * @param {Record<string, number>} baseline each expected chain's epoch index to decide past.
 * @param {Record<string, number>} indices each expected chain's `current_epoch_index` now.
 * @param {string[]} chains the chains to choose from.
 * @return {string[]} the chains not yet advanced past their baseline, in `chains` order.
 */
export function chainsAwaitingAdvance(baseline, indices, chains) {
  return chains.filter(chain => indices[chain] <= baseline[chain])
}

/**
 * One gate reading: every chain's `epochstate` row, then its `outpcons` row. The first complete
 * reading (every expected chain has an `epochstate` row) sets the baseline, each chain's own index;
 * a later reading passes the baseline back in. From the SAME `epochstate` snapshot it names the
 * waiting chains still at or below their baseline and idle at that moment
 * ({@link chainsAwaitingAdvance}, {@link chainsToKeepDue}), so the gate pumps only those, and only
 * when the reading leaves it unsatisfied: a chain that already advanced past its baseline, or
 * decided past it, is never given traffic.
 *
 * @param {DepotClio} clio the depot-container clio runner.
 * @param {string[]} expectedChains the chains the gate waits on.
 * @param {Record<string, number> | null} baseline the first complete reading's indices, or null
 *   before it.
 * @return {Promise<DepotEpochReading | null>} the reading, or null when a read fails or an
 *   expected chain has no `epochstate` row yet.
 */
export async function readDepotEpoch(clio, expectedChains, baseline) {
  const states = await readDepotEpochStates(clio),
    indices = expectedChainEpochIndices(states, expectedChains)
  if (indices == null) return null
  const consensus = await readDepotOutpostConsensus(clio)
  if (consensus == null) return null
  const start = baseline ?? indices,
    waitingChains = chainsAwaitingConsensus(start, consensus, expectedChains)
  return {
    baseline: start,
    indices,
    decided: Object.fromEntries(expectedChains.map(chain => [chain, consensus[chain]?.epoch_index ?? null])),
    waitingChains,
    idleChains: chainsToKeepDue(states, chainsAwaitingAdvance(start, indices, waitingChains)),
    passed: waitingChains.length === 0
  }
}

/**
 * The log line of one gate reading: each chain's epoch, the epoch it decided last and its
 * baseline, then the chains still waiting.
 *
 * @param {DepotEpochReading} reading the reading ({@link readDepotEpoch}).
 * @return {string} the line.
 */
export function describeDepotEpoch(reading) {
  const chains = Object.keys(reading.baseline)
    .map(
      chain =>
        `${chain} epoch=${reading.indices[chain]} decided=${reading.decided[chain] ?? "none"} ` +
        `(from ${reading.baseline[chain]})`
    )
    .join(", ")
  return reading.passed ? chains : `${chains}; waiting on ${reading.waitingChains.join(", ")}`
}

/**
 * Give each of `chains` traffic: one `sysio.epoch::notetraffic` (traffic since now) per chain,
 * declared by {@link NotetrafficPermission} and signed through the kiod wallet at `walletUrl`,
 * so the chain is due within one minimum duration. A refused push (the wallet lacks the key behind
 * `sysio@active`, or the chain moved on) is printed and retried on the next poll.
 *
 * @param {DepotClio} clio the depot-container clio runner.
 * @param {string[]} chains the idle waiting chains ({@link readDepotEpoch}'s `idleChains`).
 * @param {string} walletUrl the depot kiod wallet URL `wire-cluster-tool run` unlocked.
 * @return {Promise<string[]>} the chains whose push succeeded.
 */
export async function keepDepotChainsDue(clio, chains, walletUrl) {
  const pushed = []
  for (const chain of chains) {
    const result = await clio([
      "--wallet-url", walletUrl,
      "push", "action", SysioEpochAccount, NotetrafficAction,
      JSON.stringify({ chain_code: chain, since: TrafficSinceNow }),
      "-p", NotetrafficPermission
    ])
    if (result.exitCode === 0) pushed.push(chain)
    echo(
      result.exitCode === 0
        ? chalk.dim(`  ${chain} is idle: notetraffic gives it traffic`)
        : chalk.yellow(`  ${chain} notetraffic refused (retried next poll): ${result.stderr.trim()}`)
    )
  }
  return pushed
}
