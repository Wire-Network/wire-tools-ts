import Assert from "node:assert/strict"
import { test } from "node:test"

import { EpochStateRowLimit } from "../common/epoch-state.mjs"
import {
  chainsAwaitingAdvance,
  chainsAwaitingConsensus,
  describeDepotEpoch,
  EpochStateTable,
  keepDepotChainsDue,
  NotetrafficAction,
  NotetrafficPermission,
  OutpostConsensusTable,
  readDepotEpoch,
  readDepotEpochStates,
  readDepotOutpostConsensus,
  SysioEpochAccount,
  SysioMsgchAccount,
  TrafficSinceNow
} from "../external/depot-epoch-gate.mjs"

/** A packed slug_name chain code, as a per-chain `sysio.epoch` row renders it. */
const EthereumCode = 23373300651341
const SolanaCode = 84606581215232

/** The chains every gate reading below waits on. */
const Chains = ["ETHEREUM", "SOLANA"]

/** A zero `time_point`: no traffic. */
const NoTraffic = "1970-01-01T00:00:00.000"

/** A `due_at` of a chain with traffic. */
const Due = "2026-11-25T00:01:00.000"

/** The depot kiod wallet URL the fixtures sign through. */
const WalletUrl = "http://depot:8900"

/** One chain's v6 KV `epochstate` row: at `index`, idle unless `dueAt` is set, paused or not. */
function epochRow(code, index, dueAt = NoTraffic, isPaused = false) {
  return {
    key: { chain_code: code },
    value: { chain_code: code, current_epoch_index: index, due_at: dueAt, is_paused: isPaused }
  }
}

/** One chain's v6 KV `outpcons` row: the depot accepted a winner for `epochIndex` last. */
function consensusRow(code, epochIndex) {
  return { key: { chain_code: code }, value: { chain_code: code, epoch_index: epochIndex } }
}

/**
 * A {@link import("../external/depot-epoch-gate.mjs").DepotClio} answering every call with the
 * next of `results` (the last repeats), recording each call's args.
 */
function scriptedClio(...results) {
  const calls = []
  const clio = async args => {
    calls.push(args)
    return results.length > 1 ? results.shift() : results[0]
  }
  return { clio, calls }
}

/** A successful `get table` result carrying `rows`. */
function tableResult(rows) {
  return { exitCode: 0, stdout: JSON.stringify({ rows, more: false }), stderr: "" }
}

/**
 * A {@link import("../external/depot-epoch-gate.mjs").DepotClio} over a live depot: each
 * `get table` answers the table's current rows in `tables` (mutable between readings), each
 * `push action` lands, and every pushed chain is recorded.
 */
function depotClio(tables) {
  const pushed = []
  const clio = async args => {
    if (args.includes("push")) {
      pushed.push(JSON.parse(args[args.indexOf(NotetrafficAction) + 1]).chain_code)
      return { exitCode: 0, stdout: "{}", stderr: "" }
    }
    return tableResult(tables[args[args.indexOf("table") + 2]])
  }
  return { clio, pushed }
}

test("readDepotEpochStates reads every chain's epochstate row in one bounded get table, keyed by codename", async () => {
  const { clio, calls } = scriptedClio(tableResult([epochRow(EthereumCode, 4), epochRow(SolanaCode, 2)]))
  const states = await readDepotEpochStates(clio)
  Assert.deepEqual(Object.keys(states).sort(), ["ETHEREUM", "SOLANA"])
  Assert.equal(states.ETHEREUM.current_epoch_index, 4)
  Assert.deepEqual(calls, [
    ["get", "table", SysioEpochAccount, EpochStateTable, "-S", SysioEpochAccount, "-l", String(EpochStateRowLimit)]
  ])
})

test("readDepotEpochStates is null on a failed clio or output that does not parse", async () => {
  Assert.equal(await readDepotEpochStates(scriptedClio({ exitCode: 1, stdout: "", stderr: "refused" }).clio), null)
  Assert.equal(await readDepotEpochStates(scriptedClio({ exitCode: 0, stdout: "not json", stderr: "" }).clio), null)
})

test("readDepotOutpostConsensus reads every chain's outpcons row in one bounded get table, keyed by codename", async () => {
  const { clio, calls } = scriptedClio(tableResult([consensusRow(EthereumCode, 7), consensusRow(SolanaCode, 14)]))
  const consensus = await readDepotOutpostConsensus(clio)
  Assert.equal(consensus.ETHEREUM.epoch_index, 7)
  Assert.equal(consensus.SOLANA.epoch_index, 14)
  Assert.deepEqual(calls, [
    ["get", "table", SysioMsgchAccount, OutpostConsensusTable, "-S", SysioMsgchAccount, "-l", String(EpochStateRowLimit)]
  ])
  Assert.equal(await readDepotOutpostConsensus(scriptedClio({ exitCode: 1, stdout: "", stderr: "" }).clio), null)
})

test("a chain waits until its outpcons records a winner past its baseline, a missing row included", () => {
  const baseline = { ETHEREUM: 7, SOLANA: 14 }
  Assert.deepEqual(
    chainsAwaitingConsensus(baseline, { ETHEREUM: { epoch_index: 8 }, SOLANA: { epoch_index: 15 } }, Chains),
    []
  )
  Assert.deepEqual(
    chainsAwaitingConsensus(baseline, { ETHEREUM: { epoch_index: 7 }, SOLANA: { epoch_index: 15 } }, Chains),
    ["ETHEREUM"]
  )
  Assert.deepEqual(chainsAwaitingConsensus(baseline, { ETHEREUM: { epoch_index: 9 } }, Chains), ["SOLANA"])
  Assert.deepEqual(chainsAwaitingConsensus(baseline, null, Chains), Chains)
})

test("only a chain at or below its baseline may still be given traffic", () => {
  const baseline = { ETHEREUM: 7, SOLANA: 14 }
  Assert.deepEqual(chainsAwaitingAdvance(baseline, { ETHEREUM: 7, SOLANA: 14 }, Chains), Chains)
  Assert.deepEqual(chainsAwaitingAdvance(baseline, { ETHEREUM: 8, SOLANA: 14 }, Chains), ["SOLANA"])
  Assert.deepEqual(chainsAwaitingAdvance(baseline, { ETHEREUM: 8, SOLANA: 15 }, Chains), [])
  Assert.deepEqual(chainsAwaitingAdvance(baseline, { ETHEREUM: 7, SOLANA: 14 }, ["SOLANA"]), ["SOLANA"])
})

test("the first complete reading sets each chain's own baseline and passes nothing", async () => {
  const { clio } = depotClio({
    [EpochStateTable]: [epochRow(EthereumCode, 7), epochRow(SolanaCode, 14)],
    [OutpostConsensusTable]: [consensusRow(EthereumCode, 7), consensusRow(SolanaCode, 14)]
  })
  Assert.deepEqual(await readDepotEpoch(clio, Chains, null), {
    baseline: { ETHEREUM: 7, SOLANA: 14 },
    indices: { ETHEREUM: 7, SOLANA: 14 },
    decided: { ETHEREUM: 7, SOLANA: 14 },
    waitingChains: Chains,
    idleChains: Chains,
    passed: false
  })
})

test("Ethereum moving 7 to 8 while Solana stays at 14 does not pass, and only Solana is given traffic", async () => {
  const tables = {
      [EpochStateTable]: [epochRow(EthereumCode, 8), epochRow(SolanaCode, 14)],
      [OutpostConsensusTable]: [consensusRow(EthereumCode, 8), consensusRow(SolanaCode, 14)]
    },
    { clio, pushed } = depotClio(tables),
    reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.equal(reading.passed, false)
  Assert.deepEqual(reading.waitingChains, ["SOLANA"])
  Assert.deepEqual(await keepDepotChainsDue(clio, reading.idleChains, WalletUrl), ["SOLANA"])
  Assert.deepEqual(pushed, ["SOLANA"])
  Assert.match(describeDepotEpoch(reading), /SOLANA epoch=14 decided=14 \(from 14\); waiting on SOLANA$/)
})

test("a chain whose outpcons decided past its baseline after its epochstate read gets no traffic, only the pending chain does", async () => {
  // The review's two readings: epochstate has Ethereum idle at its baseline 7, then outpcons shows
  // it decided 8 while Solana is still pending at 14.
  const { clio, pushed } = depotClio({
      [EpochStateTable]: [epochRow(EthereumCode, 7), epochRow(SolanaCode, 14)],
      [OutpostConsensusTable]: [consensusRow(EthereumCode, 8), consensusRow(SolanaCode, 14)]
    }),
    reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.equal(reading.passed, false)
  Assert.deepEqual(reading.waitingChains, ["SOLANA"])
  Assert.deepEqual(reading.idleChains, ["SOLANA"])
  Assert.deepEqual(await keepDepotChainsDue(clio, reading.idleChains, WalletUrl), ["SOLANA"])
  Assert.deepEqual(pushed, ["SOLANA"])
})

test("an advance on the consensus decided before the gate does not pass, and adds no traffic", async () => {
  const { clio } = depotClio({
    [EpochStateTable]: [epochRow(EthereumCode, 8), epochRow(SolanaCode, 15)],
    [OutpostConsensusTable]: [consensusRow(EthereumCode, 7), consensusRow(SolanaCode, 14)]
  })
  const reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.equal(reading.passed, false)
  Assert.deepEqual(reading.waitingChains, Chains)
  Assert.deepEqual(reading.idleChains, [])
})

test("a chain at baseline+1 with outpcons still at the baseline is waited on without traffic, an idle chain at its baseline gets traffic", async () => {
  const { clio, pushed } = depotClio({
      [EpochStateTable]: [epochRow(EthereumCode, 8), epochRow(SolanaCode, 14)],
      [OutpostConsensusTable]: [consensusRow(EthereumCode, 7), consensusRow(SolanaCode, 14)]
    }),
    reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.equal(reading.passed, false)
  Assert.deepEqual(reading.waitingChains, Chains)
  Assert.deepEqual(reading.idleChains, ["SOLANA"])
  Assert.deepEqual(await keepDepotChainsDue(clio, reading.idleChains, WalletUrl), ["SOLANA"])
  Assert.deepEqual(pushed, ["SOLANA"])
})

test("both chains deciding an epoch past their baselines passes, with nothing left to pump", async () => {
  const { clio } = depotClio({
    [EpochStateTable]: [epochRow(EthereumCode, 9), epochRow(SolanaCode, 15)],
    [OutpostConsensusTable]: [consensusRow(EthereumCode, 8), consensusRow(SolanaCode, 15)]
  })
  const reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.equal(reading.passed, true)
  Assert.deepEqual(reading.waitingChains, [])
  Assert.deepEqual(reading.idleChains, [])
  Assert.equal(describeDepotEpoch(reading), "ETHEREUM epoch=9 decided=8 (from 7), SOLANA epoch=15 decided=15 (from 14)")
})

test("a waiting chain with traffic or paused is not given traffic", async () => {
  const { clio } = depotClio({
    [EpochStateTable]: [epochRow(EthereumCode, 7, Due), epochRow(SolanaCode, 14, NoTraffic, true)],
    [OutpostConsensusTable]: [consensusRow(EthereumCode, 7)]
  })
  const reading = await readDepotEpoch(clio, Chains, { ETHEREUM: 7, SOLANA: 14 })
  Assert.deepEqual(reading.waitingChains, Chains)
  Assert.deepEqual(reading.decided, { ETHEREUM: 7, SOLANA: null })
  Assert.deepEqual(reading.idleChains, [])
})

test("readDepotEpoch reads nothing while an expected chain has no epochstate row, or a read fails", async () => {
  const missing = depotClio({ [EpochStateTable]: [epochRow(EthereumCode, 7)], [OutpostConsensusTable]: [] })
  Assert.equal(await readDepotEpoch(missing.clio, Chains, null), null)
  Assert.equal(await readDepotEpoch(scriptedClio({ exitCode: 1, stdout: "", stderr: "" }).clio, ["ETHEREUM"], null), null)
  const consensusDown = scriptedClio(tableResult([epochRow(EthereumCode, 7)]), { exitCode: 1, stdout: "", stderr: "" })
  Assert.equal(await readDepotEpoch(consensusDown.clio, ["ETHEREUM"], null), null)
})

test("keepDepotChainsDue pushes one notetraffic since now per chain, declared by sysio.msgch@active through the wallet", async () => {
  const { clio, calls } = scriptedClio({ exitCode: 0, stdout: "{}", stderr: "" })
  Assert.deepEqual(await keepDepotChainsDue(clio, Chains, WalletUrl), Chains)
  Assert.equal(NotetrafficPermission, "sysio.msgch@active")
  Assert.deepEqual(calls, Chains.map(chain => [
    "--wallet-url", WalletUrl,
    "push", "action", SysioEpochAccount, NotetrafficAction,
    JSON.stringify({ chain_code: chain, since: TrafficSinceNow }),
    "-p", NotetrafficPermission
  ]))
  Assert.equal(TrafficSinceNow, NoTraffic)
})

test("keepDepotChainsDue reports only the pushes that landed, and pushes nothing for no chains", async () => {
  const { clio } = scriptedClio(
    { exitCode: 1, stdout: "", stderr: "missing authority of sysio.msgch" },
    { exitCode: 0, stdout: "{}", stderr: "" }
  )
  Assert.deepEqual(await keepDepotChainsDue(clio, Chains, WalletUrl), ["SOLANA"])
  const idle = scriptedClio({ exitCode: 0, stdout: "{}", stderr: "" })
  Assert.deepEqual(await keepDepotChainsDue(idle.clio, [], WalletUrl), [])
  Assert.equal(idle.calls.length, 0)
})
