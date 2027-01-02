// Smoke tests of the built wex (run by `test:unit` after the build): the shipped
// bin, the real yargs parser, exit codes, the stdout data channel, and a decode
// against a node:http stand-in for a WIRE node on a registry-issued port.
import Assert from "node:assert/strict"
import { spawn } from "node:child_process"
import Fs from "node:fs"
import Http from "node:http"
import { createRequire } from "node:module"
import Os from "node:os"
import Path from "node:path"
import { after, before, describe, it } from "node:test"

const require = createRequire(import.meta.url),
  { BindConfigProvider, Localhost, toURL } = require("@wireio/cluster-tool"),
  PackagePath = Path.resolve(import.meta.dirname, "..", ".."),
  WexBin = Path.join(PackagePath, "bin", "wire-explorer"),
  Sandbox = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-cli-test-")),
  RunTimeoutMs = 60_000,
  TransactionId = "ab".repeat(32),
  StubChainId = "0x1",
  ProfileChainId = 560_048,
  BlockId = `0000000c${"0".repeat(56)}`

/** The node's chain info: head and last irreversible block 12. */
const Info = {
  server_version: "00000000",
  chain_id: "c".repeat(64),
  head_block_num: 12,
  last_irreversible_block_num: 12,
  last_irreversible_block_id: BlockId,
  head_block_id: BlockId,
  head_block_time: "2026-12-04T18:35:00.000",
  head_block_producer: "sysio",
  virtual_block_cpu_limit: 1,
  virtual_block_net_limit: 1,
  block_cpu_limit: 1,
  block_net_limit: 1
}

/** A traced transfer whose params the node decoded; its contract's ABI is not served. */
const Trace = {
  id: TransactionId,
  block_num: 12,
  block_time: "2026-12-04T18:35:00.000",
  actions: [
    {
      receiver: "sysio.token",
      account: "sysio.token",
      name: "transfer",
      data: "",
      params: { from: "alice", to: "bob", quantity: "1.0000 WIRE", memo: "hi" },
      action_ordinal: 1,
      creator_action_ordinal: 0,
      authorization: [{ actor: "alice", permission: "active" }]
    }
  ]
}

/** The environment every run gets: the test's own, without a cluster path to fall back to. */
const RunEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "WIRE_CLUSTER_PATH"))

/** Run the wex bin with `args` (in `environment`); resolves its exit status and output. */
function run(args, environment = RunEnvironment) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WexBin, ...args], { cwd: Sandbox, env: environment }),
      stdout = [],
      stderr = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, RunTimeoutMs)
    child.stdout.on("data", chunk => stdout.push(chunk))
    child.stderr.on("data", chunk => stderr.push(chunk))
    child.once("error", error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", status => {
      clearTimeout(timer)
      const output = { status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }
      if (timedOut) reject(new Error(`wex ${args.join(" ")} did not exit within ${RunTimeoutMs} ms: ${output.stderr}`))
      else resolve(output)
    })
  })
}

describe("wex", () => {
  let server, rpcUrl

  before(async () => {
    const port = await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp)
    await BindConfigProvider.clearPortLocks()
    rpcUrl = toURL(port)
    server = Http.createServer((request, response) => {
      const chunks = []
      request.on("data", chunk => chunks.push(chunk))
      request.on("end", () => {
        const body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8")),
          answer = (status, json) => {
            response.writeHead(status, { "content-type": "application/json" })
            response.end(JSON.stringify(json))
          }
        if (request.url === "/" && body.method === "eth_chainId") answer(200, { jsonrpc: "2.0", id: body.id, result: StubChainId })
        else if (request.url === "/v1/chain/get_info") answer(200, Info)
        else if (request.url === "/v1/trace_api/get_transaction_trace" && body.id === TransactionId) answer(200, Trace)
        else answer(404, { code: 404, message: "Not Found", error: { what: `no ${request.url}` } })
      })
    })
    await new Promise(resolve => server.listen(port, Localhost, resolve))
  })

  after(async () => {
    await new Promise(resolve => server.close(resolve))
    Fs.rmSync(Sandbox, { recursive: true, force: true })
  })

  it("lists its commands and exits 0", async () => {
    const { status, stdout } = await run(["--help"])
    Assert.equal(status, 0)
    for (const command of ["wex state", "wex history", "wex tx <id>", "wex contracts", "wex activity", "wex inspect <contract>", "wex trace <id>"])
      Assert.match(stdout, new RegExp(command))
    Assert.match(stdout, /Platform commands \(contracts, activity, inspect, trace\) read a whole cluster/)
  })

  it("shows examples in a command's help and the completion hint in the main help", async () => {
    const main = await run(["--help"]),
      state = await run(["state", "--help"])
    Assert.match(main.stdout, /wex completion >> ~\/\.bashrc/)
    Assert.match(state.stdout, /Examples:/)
    Assert.match(state.stdout, /sysio\.epoch --table epochstate/)
  })

  it("prints a completion script and completes commands, flags and choices", async () => {
    const script = await run(["completion"]),
      commands = await run(["--get-yargs-completions", "wex", ""]),
      choices = await run(["--get-yargs-completions", "wex", "state", "--chain", ""])
    Assert.equal(script.status, 0)
    Assert.match(script.stdout, /--get-yargs-completions/)
    Assert.deepEqual(
      commands.stdout
        .split("\n")
        .filter(line => /^(state|history|tx|contracts|activity|inspect|trace|completion)\b/.test(line))
        .map(line => line.split(":")[0])
        .sort(),
      ["activity", "completion", "contracts", "history", "inspect", "state", "trace", "tx"]
    )
    Assert.match(choices.stdout, /EVM/)
    Assert.match(choices.stdout, /WIRE/)
  })

  it("exits 2 on an unknown command or a missing required flag", async () => {
    Assert.equal((await run(["bogus"])).status, 2)
    const missing = await run(["state", "--chain", "WIRE", "--address", "sysio.token"])
    Assert.equal(missing.status, 2)
    Assert.match(
      missing.stderr,
      /name the node with --chain and --rpc, or a network profile with -n <profile> \(wex --help lists the commands\)/
    )
    Assert.doesNotMatch(missing.stderr, /state failed/)
    const both = await run(["state", "-n", "any-profile", "--rpc", "node", "--address", "sysio.token"])
    Assert.equal(both.status, 2)
    Assert.match(both.stderr, /-n <profile> names the node: leave out --rpc/)
  })

  it("decodes a WIRE transaction as text on stdout, diagnostics on stderr", async () => {
    const { status, stdout, stderr } = await run(["tx", TransactionId, "--chain", "WIRE", "--rpc", rpcUrl, "--no-color"])
    Assert.equal(status, 0, stderr)
    Assert.match(stdout, new RegExp(`^WIRE ${TransactionId}  block 12 `))
    Assert.match(stdout, /action {2}sysio\.token {2}sysio\.token::transfer/)
    Assert.match(stdout, /quantity {2}\? {2}1\.0000 WIRE/)
    Assert.match(stdout, /blockStatus irreversible\n/)
    Assert.doesNotMatch(stdout, /\(debug\)|\(info\)/)
  })

  it("prints the same transaction as JSON with --json", async () => {
    const { status, stdout } = await run(["tx", TransactionId, "--chain", "WIRE", "--rpc", rpcUrl, "--json"]),
      decoded = JSON.parse(stdout)
    Assert.equal(status, 0)
    Assert.equal(decoded.chain, "WIRE")
    Assert.equal(decoded.sender.address, "alice")
    Assert.equal(decoded.calls[0].function, "sysio.token::transfer")
  })

  it("exits 1 when the node does not hold the transaction", async () => {
    const { status, stdout, stderr } = await run(["tx", "cd".repeat(32), "--chain", "WIRE", "--rpc", rpcUrl])
    Assert.equal(status, 1)
    Assert.equal(stdout, "")
    Assert.match(stderr, /\[wex\] tx failed/)
  })

  it("shows a platform command's examples in its help", async () => {
    const trace = await run(["trace", "--help"])
    Assert.equal(trace.status, 0)
    Assert.match(trace.stdout, /Examples:/)
    Assert.match(trace.stdout, /wex trace 0x9c1f… -d \/tmp\/wire-cluster/)
    Assert.match(trace.stdout, /--cluster-path/)
  })

  it("exits 2 when a platform command names no cluster", async () => {
    const { status, stderr } = await run(["contracts"])
    Assert.equal(status, 2)
    Assert.match(stderr, /name the cluster with -d <cluster-path> or \$WIRE_CLUSTER_PATH \(wex --help lists the commands\)/)
  })

  it("reads a relative instant after --from and --to as the flag's value", async () => {
    const { status, stderr } = await run(["activity", "--from", "-10m", "--to", "-1m"])
    Assert.equal(status, 2)
    Assert.doesNotMatch(stderr, /Unknown arguments/)
    Assert.match(stderr, /name the cluster with -d <cluster-path>/)
  })

  it("exits 2 when trace is given --hops without --follow, or a hop count below 1", async () => {
    const id = `0x${"ab".repeat(32)}`,
      withoutFollow = await run(["trace", id, "-d", Sandbox, "--hops", "2"]),
      noHops = await run(["trace", id, "-d", Sandbox, "--follow", "--hops", "0"])
    Assert.equal(withoutFollow.status, 2)
    Assert.match(withoutFollow.stderr, /hops -> follow/)
    Assert.equal(noHops.status, 2)
    Assert.match(noHops.stderr, /--hops must be a whole number of at least 1, got 0/)
  })

  it("lists the staking views with the summary as the default, which a bare staking runs (exiting 2 without a profile)", async () => {
    const help = await run(["staking", "--help"]),
      bare = await run(["staking"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /wex staking summary .*\[default\]/)
    Assert.match(help.stdout, /wex staking validator <id>/)
    Assert.match(help.stdout, /wex staking validators/)
    Assert.match(help.stdout, /wex staking operators/)
    Assert.match(help.stdout, /wex staking flows/)
    Assert.match(help.stdout, /wex staking rounds/)
    Assert.match(help.stdout, /wex staking submittal/)
    Assert.match(help.stdout, /wex staking yield/)
    Assert.match(help.stdout, /wex staking capture/)
    Assert.equal(bare.status, 2)
    Assert.match(bare.stderr, /name the network profile with -n <profile>/)
  })

  it("shows the validator view's id and --readings in its help, and exits 2 without an id, without a profile or with a bad --readings", async () => {
    const help = await run(["staking", "validator", "--help"]),
      noId = await run(["staking", "validator"]),
      noProfile = await run(["staking", "validator", "1657046"]),
      badReadings = await run(["staking", "validator", "1657046", "-n", "stub-net", "--readings", "-1"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /--readings/)
    Assert.match(help.stdout, /wex staking validator 1657046 -n hoodi-bdj5 --readings 30/)
    Assert.equal(noId.status, 2)
    Assert.equal(noProfile.status, 2)
    Assert.match(noProfile.stderr, /name the network profile with -n <profile>/)
    Assert.equal(badReadings.status, 2)
    Assert.match(badReadings.stderr, /--readings must be a whole number of at least 0, got -1/)
  })

  it("shows the summary view's examples in its help", async () => {
    const help = await run(["staking", "summary", "--help"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /wex staking summary -n hoodi-bdj5/)
    Assert.match(help.stdout, /wex staking summary -n mainnet --json/)
  })

  it("shows the rounds view's flags and examples in its help, and exits 2 without a profile or with a bad --last", async () => {
    const help = await run(["staking", "rounds", "--help"]),
      bare = await run(["staking", "rounds"]),
      badLast = await run(["staking", "rounds", "-n", "stub-net", "--last", "0"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /--last/)
    Assert.match(help.stdout, /--earnings/)
    Assert.match(help.stdout, /wex staking rounds -n hoodi-bdj4 --last 3 --earnings/)
    Assert.equal(bare.status, 2)
    Assert.equal(badLast.status, 2)
    Assert.match(badLast.stderr, /--last must be a whole number of at least 1/)
  })

  it("shows the submittal view's --at and examples in its help, takes a relative --at, and exits 2 without a profile or with a bad --at", async () => {
    const help = await run(["staking", "submittal", "--help"]),
      relative = await run(["staking", "submittal", "--at", "-2h"]),
      badAt = await run(["staking", "submittal", "-n", "stub-net", "--at", "yesterday"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /--at/)
    Assert.match(help.stdout, /UTC/)
    Assert.match(help.stdout, /wex staking submittal -n mainnet --at "2026-12-13 06:30"/)
    Assert.equal(relative.status, 2)
    Assert.match(relative.stderr, /name the network profile with -n <profile>/)
    Assert.equal(badAt.status, 2)
    Assert.match(badAt.stderr, /--at must be an instant/)
  })

  it("shows the flows view's flags and examples in its help, and exits 2 without a profile", async () => {
    const help = await run(["staking", "flows", "--help"]),
      bare = await run(["staking", "flows"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /--network/)
    Assert.match(help.stdout, /wex staking flows -n hoodi-bdj5/)
    Assert.match(help.stdout, /wex staking flows -n mainnet --json/)
    Assert.equal(bare.status, 2)
  })

  it("shows the yield view's flags and examples in its help, and exits 2 without a profile", async () => {
    const help = await run(["staking", "yield", "--help"]),
      bare = await run(["staking", "yield"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /--network/)
    Assert.match(help.stdout, /wex staking yield -n hoodi-bdj5/)
    Assert.match(help.stdout, /wex staking yield -n mainnet --json/)
    Assert.equal(bare.status, 2)
  })

  it("shows the validators and operators views' selections and examples in their help", async () => {
    const validators = await run(["staking", "validators", "--help"]),
      operators = await run(["staking", "operators", "--help"])
    Assert.equal(validators.status, 0)
    Assert.match(validators.stdout, /--state/)
    Assert.match(validators.stdout, /"registered"/)
    Assert.match(validators.stdout, /--operator/)
    Assert.match(validators.stdout, /wex staking validators -n hoodi-bdj5 --state registered deposited/)
    Assert.equal(operators.status, 0)
    Assert.match(operators.stdout, /--can-add/)
    Assert.match(operators.stdout, /wex staking operators -n mainnet --can-add/)
  })

  it("exits 2 when a staking view names no profile", async () => {
    const { status, stderr } = await run(["staking", "validators"])
    Assert.equal(status, 2)
    Assert.match(stderr, /name the network profile with -n <profile>/)
  })

  it("exits 2 when --block names no block, rather than reading the first", async () => {
    const blocks = ["--block", "--block=", "--no-block", "--block=-1", "--block=1.5", "--block=latest", "--block=1 --block=2"],
      outcomes = await Promise.all(blocks.map(block => run(["staking", "validators", "-n", "stub-net", ...block.split(" ")])))
    outcomes.forEach(({ status, stderr }, position) => {
      Assert.equal(status, 2, blocks[position])
      Assert.match(stderr, /--block must be a whole number of at least 0, got "/)
    })
  })

  it("exits 2 when --concurrency is not a number of reads, capturing nothing", async () => {
    const out = Path.join(Sandbox, "no-copy"),
      values = ["--concurrency=abc", "--concurrency=", "--no-concurrency", "--concurrency=0", "--concurrency=-1", "--concurrency=1.5", "--concurrency=1 --concurrency=2"],
      outcomes = await Promise.all(values.map(value => run(["staking", "capture", "-n", "stub-net", "--out", out, ...value.split(" ")])))
    outcomes.forEach(({ status, stderr }, position) => {
      Assert.equal(status, 2, values[position])
      Assert.match(stderr, /--concurrency must be a whole number of at least 1, got /)
    })
    Assert.equal(Fs.existsSync(out), false)
  })

  it("exits 1 on a Solana pool before reading the profile's node", async () => {
    const networksFile = Path.join(Sandbox, "solana-networks.json")
    Fs.writeFileSync(
      networksFile,
      JSON.stringify({
        networks: {
          "stub-net": {
            ethereum: { chainId: ProfileChainId, rpc: { url: `${rpcUrl}/` }, addressBook: "./book.json", deployBlock: 0, artifactsPath: Sandbox }
          }
        }
      })
    )
    const { status, stdout, stderr } = await run(["staking", "operators", "-n", "stub-net", "--networks-file", networksFile, "--chain", "SVM"])
    Assert.equal(status, 1)
    Assert.equal(stdout, "")
    Assert.match(stderr, /Solana staking is not supported yet/)
    Assert.doesNotMatch(stderr, /chain id/)
  })

  it("shows staking capture's flags and examples in its help", async () => {
    const { status, stdout } = await run(["staking", "capture", "--help"])
    Assert.equal(status, 0)
    Assert.match(stdout, /--network/)
    Assert.match(stdout, /--networks-file/)
    Assert.match(stdout, /wex staking capture -n hoodi-bdj4 --out/)
  })

  it("exits 2 when staking capture names no profile", async () => {
    const { status, stderr } = await run(["staking", "capture", "--out", Path.join(Sandbox, "copy")])
    Assert.equal(status, 2)
    Assert.match(stderr, /name the network profile with -n <profile>/)
  })

  it("exits 1 when the profile's node reports another chain, naming its host but never its URL's path", async () => {
    const networksFile = Path.join(Sandbox, "networks.json")
    Fs.writeFileSync(
      networksFile,
      JSON.stringify({
        networks: {
          "stub-net": {
            ethereum: {
              chainId: ProfileChainId,
              rpc: { url: `${rpcUrl}/` },
              addressBook: "./book.json",
              deployBlock: 0,
              artifactsPath: Sandbox
            }
          }
        }
      })
    )
    const { status, stdout, stderr } = await run([
      "staking",
      "capture",
      "-n",
      "stub-net",
      "--networks-file",
      networksFile,
      "--out",
      Path.join(Sandbox, "copy")
    ])
    Assert.equal(status, 1)
    Assert.equal(stdout, "")
    Assert.match(stderr, new RegExp(`reports chain id 1, but the profile names ${ProfileChainId}`))
    Assert.equal(Fs.existsSync(Path.join(Sandbox, "copy")), false)
  })

  it("exits 1 when the cluster directory holds no cluster", async () => {
    const { status, stdout, stderr } = await run(["contracts", "-d", Sandbox])
    Assert.equal(status, 1)
    Assert.equal(stdout, "")
    Assert.match(stderr, /\[wex\] contracts failed/)
  })
})

/** A liqETH pool of one validator behind stub Ethereum and beacon nodes, recorded twice by the built `wex staking record`. */
describe("wex staking record", () => {
  const ValidatorIndex = "1657045",
    /** The finalized epoch, its first slot — which has no block — and the finalized block's slot, whose state the node no longer has. */
    FinalizedEpoch = "142046",
    FinalizedSlot = "4545472",
    FinalizedBlockSlot = "4545470",
    Balance = "32082923579",
    HeadBlock = 100,
    BlockTimestamp = 1_796_759_040,
    StakingModuleAddress = `0x${"a1".repeat(20)}`,
    IndexesAbi = [{ type: "function", name: "getAllValIndexes", inputs: [], outputs: [{ name: "", type: "uint64[]" }], stateMutability: "view" }],
    /** `getAllValIndexes()`'s selector, and its answer `[1657045]` ABI-encoded (both computed with ethers). */
    IndexesSelector = "0x5c8db746",
    IndexesAnswer = `0x${"20".padStart(64, "0")}${"1".padStart(64, "0")}${(1_657_045).toString(16).padStart(64, "0")}`,
    ZeroWord = `0x${"00".repeat(32)}`,
    CacheHome = Path.join(Sandbox, "record-cache"),
    NetworksFile = Path.join(Sandbox, "record-networks.json"),
    /** The access key in the profile's RPC URL, which nothing may print. */
    RpcKey = "0123456789abcdef"
  let ethereumServer, beaconServer, balanceReads = 0, refusesBalances = false
  /** How many of the next HTTP requests naming a method the Ethereum node answers with a 504, by method. */
  const gatewayTimeouts = new Map()

  /** Whether an HTTP request to the Ethereum node is to meet a 504, counting it when it is. */
  function meetsGatewayTimeout(body) {
    const method = [body].flat().map(request => request.method).find(name => gatewayTimeouts.get(name) > 0)
    if (method != null) gatewayTimeouts.set(method, gatewayTimeouts.get(method) - 1)
    return method != null
  }

  /** A JSON-RPC quantity. */
  function quantity(value) {
    return `0x${value.toString(16)}`
  }

  /** One JSON-RPC answer of the stub Ethereum node. */
  function ethereumAnswer({ id, method, params }) {
    const result = {
      eth_chainId: () => quantity(ProfileChainId),
      eth_blockNumber: () => quantity(HeadBlock),
      eth_getBlockByNumber: () => ({
        number: params[0],
        hash: `0x${"11".repeat(32)}`,
        parentHash: `0x${"22".repeat(32)}`,
        timestamp: quantity(BlockTimestamp),
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
        miner: `0x${"00".repeat(20)}`,
        extraData: "0x",
        baseFeePerGas: "0x1",
        transactions: []
      }),
      eth_getStorageAt: () => ZeroWord,
      eth_getCode: () => "0x6001",
      eth_call: () => (params[0].data === IndexesSelector ? IndexesAnswer : "0x")
    }[method]
    return result == null ? { jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } } : { jsonrpc: "2.0", id, result: result() }
  }

  /** One beacon API answer of the stub beacon node, by path. */
  function beaconAnswer(url) {
    const [path] = url.split("?")
    if (path === "/eth/v1/beacon/genesis") {
      return { genesis_time: "1742213400", genesis_validators_root: ZeroWord, genesis_fork_version: "0x10000910" }
    }
    if (path === "/eth/v1/config/spec") return { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32" }
    if (path === "/eth/v1/beacon/headers/finalized") return { root: ZeroWord, canonical: true, header: { message: { slot: FinalizedBlockSlot } } }
    if (path === "/eth/v1/beacon/states/head/finality_checkpoints") {
      const checkpoint = { epoch: FinalizedEpoch, root: ZeroWord }
      return { previous_justified: checkpoint, current_justified: checkpoint, finalized: checkpoint }
    }
    if (path === `/eth/v1/beacon/states/${FinalizedSlot}/validator_balances` && !refusesBalances) {
      balanceReads++
      return [{ index: ValidatorIndex, balance: Balance }]
    }
    return undefined
  }

  /** A JSON HTTP server on a registry-issued port. */
  async function listen(preferredPort, handle) {
    const port = await BindConfigProvider.findAvailable(preferredPort),
      server = Http.createServer((request, response) => {
        const chunks = []
        request.on("data", chunk => chunks.push(chunk))
        request.on("end", () => {
          const [status, json] = handle(request.url, chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8")))
          response.writeHead(status, { "content-type": "application/json" })
          response.end(JSON.stringify(json))
        })
      })
    await new Promise(resolve => server.listen(port, Localhost, resolve))
    return { server, url: toURL(port) }
  }

  before(async () => {
    const ethereum = await listen(BindConfigProvider.DefaultAnvil, (_url, body) =>
        meetsGatewayTimeout(body)
          ? [504, { message: "gateway timeout" }]
          : [200, Array.isArray(body) ? body.map(ethereumAnswer) : ethereumAnswer(body)]
      ),
      beacon = await listen(BindConfigProvider.DefaultBiosHttp, url => {
        const data = beaconAnswer(url)
        return data == null ? [404, { code: 404, message: `no ${url}` }] : [200, { data }]
      })
    await BindConfigProvider.clearPortLocks()
    ethereumServer = ethereum.server
    beaconServer = beacon.server
    const artifactPath = Path.join(Sandbox, "pool-ethereum", "artifacts", "contracts", "liqEth", "StakingModule.sol")
    Fs.mkdirSync(artifactPath, { recursive: true })
    Fs.writeFileSync(
      Path.join(artifactPath, "StakingModule.json"),
      JSON.stringify({ contractName: "StakingModule", abi: IndexesAbi, deployedBytecode: "0x6001" })
    )
    Fs.writeFileSync(Path.join(Sandbox, "pool-book.json"), JSON.stringify({ StakingModule: StakingModuleAddress }))
    Fs.writeFileSync(
      NetworksFile,
      JSON.stringify({
        networks: {
          "stub-pool": {
            ethereum: {
              chainId: ProfileChainId,
              rpc: { url: `${ethereum.url}/v1/rpc/${RpcKey}` },
              beacon: [{ url: beacon.url }],
              addressBook: "./pool-book.json",
              deployBlock: 0,
              artifactsPath: Path.join(Sandbox, "pool-ethereum")
            }
          }
        }
      })
    )
  })

  after(async () => {
    await new Promise(resolve => ethereumServer.close(resolve))
    await new Promise(resolve => beaconServer.close(resolve))
  })

  it("shows its examples in its help, and is listed among the staking views", async () => {
    const help = await run(["staking", "record", "--help"]),
      views = await run(["staking", "--help"])
    Assert.equal(help.status, 0)
    Assert.match(help.stdout, /wex staking record -n hoodi-bdj5/)
    Assert.match(views.stdout, /wex staking record/)
  })

  it("stores the finalized epoch's balance, though its first slot has no block, into the profile's cache, then finds it stored", async () => {
    const environment = { ...RunEnvironment, XDG_CACHE_HOME: CacheHome },
      args = ["staking", "record", "-n", "stub-pool", "--networks-file", NetworksFile, "--json"],
      first = await run(args, environment),
      second = await run(args, environment)
    Assert.equal(first.status, 0, first.stderr)
    Assert.equal(second.status, 0, second.stderr)
    const firstRun = JSON.parse(first.stdout),
      secondRun = JSON.parse(second.stdout)
    Assert.equal(firstRun.network, "stub-pool")
    Assert.equal(firstRun.validators, 1)
    Assert.equal(firstRun.beacon.read, true)
    Assert.equal(firstRun.beacon.nodes.length, 1)
    Assert.deepEqual(
      firstRun.records.map(record => [record.slot, record.reason, record.outcome, record.stored]),
      [[Number(FinalizedSlot), "finalizedEpoch", "stored", 1]]
    )
    Assert.deepEqual(
      secondRun.records.map(record => [record.slot, record.outcome, record.stored]),
      [[Number(FinalizedSlot), "alreadyStored", 0]]
    )
    Assert.equal(balanceReads, 1)
    const stored = Fs.readFileSync(Path.join(CacheHome, "wex", "stub-pool", String(ProfileChainId), "balances", "4500000.jsonl"), "utf8").trim().split("\n")
    Assert.equal(stored.length, 1)
    Assert.deepEqual(JSON.parse(stored[0]).balances, { [ValidatorIndex]: Balance })
  })

  it("prints the run as a table", async () => {
    const { status, stdout } = await run(["staking", "record", "-n", "stub-pool", "--networks-file", NetworksFile], {
      ...RunEnvironment,
      XDG_CACHE_HOME: CacheHome
    })
    Assert.equal(status, 0)
    Assert.match(stdout, /1 validator · 0 balance\(s\) stored/)
    Assert.match(stdout, /4545472 {2}\S+ \S+ {2}finalized epoch {2}already stored/)
  })

  it("prints a run the beacon node gives no balances to, and exits 1 saying why", async () => {
    refusesBalances = true
    const { status, stdout, stderr } = await run(["staking", "record", "-n", "stub-pool", "--networks-file", NetworksFile], {
      ...RunEnvironment,
      XDG_CACHE_HOME: Path.join(Sandbox, "refused-cache")
    })
    refusesBalances = false
    Assert.equal(status, 1)
    Assert.match(stdout, /1 validator · 0 balance\(s\) stored/)
    Assert.match(
      stderr,
      /staking record failed: the finalized epoch's balances were not recorded: beacon unavailable: no node answered \/eth\/v1\/beacon\/states\/4545472\/validator_balances/
    )
  })

  it("reads past a node's gateway timeouts, naming the node by its host only", async () => {
    gatewayTimeouts.set("eth_chainId", 1).set("eth_getCode", 1).set("eth_call", 1)
    const { status, stdout, stderr } = await run(["staking", "record", "-n", "stub-pool", "--networks-file", NetworksFile, "--json"], {
      ...RunEnvironment,
      XDG_CACHE_HOME: Path.join(Sandbox, "retry-cache")
    })
    Assert.equal(status, 0, stderr)
    Assert.deepEqual([...gatewayTimeouts.values()], [0, 0, 0])
    Assert.equal(JSON.parse(stdout).validators, 1)
    Assert.match(stderr, /eth_chainId on 127\.0\.0\.1:\d+ attempt 1\/5 failed: HTTP 504/)
    Assert.match(stderr, /eth_call\S* on 127\.0\.0\.1:\d+ attempt 1\/5 failed: server response 504/)
    Assert.ok(!`${stdout}${stderr}`.includes(RpcKey), stderr)
  })
})
