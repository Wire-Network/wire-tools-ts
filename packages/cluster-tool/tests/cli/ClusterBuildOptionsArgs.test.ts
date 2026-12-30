import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import type { Argv } from "yargs"
import { LiqPoolSpec, TokenAmount } from "@wireio/opp-typescript-models"
import { KeyType, SlugName } from "@wireio/sdk-core"
import {
  AWSAccountName,
  ClusterSignatureProviderTypes,
  EthereumReadBlockTag,
  NodeopReadMode,
  OutpostChainCodenames,
  QueryEngineReadModeSchema,
  SignatureProviderKeyPolicy,
  SignatureProviderType
} from "@wireio/cluster-tool-shared"
import { Constants } from "@wireio/cluster-tool/Constants"
import {
  ClusterConfigProvider,
  QueryEngineConfigProvider,
  type ClusterBuildOptions
} from "@wireio/cluster-tool/config"
import {
  applyClusterBuildOptionsArgs,
  AWSClusterNodeConfigFlag,
  buildOptionShape,
  ClusterBuildOptionsFileFlag,
  ClusterPathFlag,
  describeQueryEngineLimitFlag,
  describeQueryEngineReadModeFlag,
  environmentPathDefaults,
  flattenOptionLeaves,
  hasCommandLineFlag,
  loadClusterBuildOptionsFile,
  mergeAWSClusterNodeConfig,
  mergeSignatureProviderKMS,
  mergeSignatureProviderSSM,
  OptionLeafType,
  QueryEngineOptionKey,
  readCommandLineFlag,
  SignatureProviderKMSFlag,
  toAWSClusterNodeConfig,
  toAWSKMSSignatureProviderOptions,
  toClusterBuildOptions,
  toAWSSSMSignatureProviderOptions,
  toFlag,
  toQueryEngineFlag,
  type OptionLeaf
} from "@wireio/cluster-tool/cli/ClusterBuildOptionsArgs"
import { PersistedFixture } from "../config/clusterConfigFixture.js"
import { MockLiqPoolSeedFixture as mockLiqPoolSeed } from "../config/mockLiqPoolSeedFixture.js"

// `yargs` is ESM-only as of v18 and jest's CJS runtime can't load it (see
// debugging-client-tool-tui/tests/cli.test.ts). The design under test needs no
// real yargs: registration is exercised via a `.option()` recorder, and the
// reverse parse is fed a hand-built argv (exactly the flat `Record` yargs yields).

/** One captured `.option(flag, config)` registration. */
interface RecordedOption {
  type?: string
  describe?: string
  default?: unknown
  demandOption?: boolean
  requiresArg?: boolean
  alias?: string
  choices?: readonly string[]
}

/** A minimal `Argv` stand-in paired with the registrations it captured. */
interface YargsRecorder {
  /** The `Argv`-typed facade handed to `applyClusterBuildOptionsArgs`. */
  argv: Argv
  /** Every `.option(flag, config)` registration, keyed by flag. */
  options: Map<string, RecordedOption>
}

/** A minimal `Argv` stand-in that records every `.option(flag, config)` call. */
function createYargsRecorder(): YargsRecorder {
  const options = new Map<string, RecordedOption>(),
    recorder = {
      option(flag: string, config: RecordedOption) {
        options.set(flag, config)
        return recorder
      }
    }
  return { argv: recorder as Argv, options }
}

/**
 * Register `defaults` onto a fresh recorder and return the captured option map.
 * `environment` defaults EMPTY so a developer shell's `WIRE_*` exports can never
 * leak into the deterministic registration assertions.
 */
function register(
  defaults = {},
  environment: NodeJS.ProcessEnv = {}
): Map<string, RecordedOption> {
  const { argv, options } = createYargsRecorder()
  applyClusterBuildOptionsArgs(argv, defaults, environment)
  return options
}

/** Look one flattened leaf up by its kebab flag (throws if absent). */
function leafByFlag(leaves: OptionLeaf[], flag: string): OptionLeaf {
  const found = leaves.find(leaf => leaf.flag === flag)
  if (!found) {
    throw new Error(`no leaf for flag: ${flag}`)
  }
  return found
}

/** The four always-required roots. */
const RequiredPaths = {
  clusterPath: "/tmp/wire-cluster",
  buildPath: "/tmp/wire-build",
  ethereumPath: "/tmp/wire-eth",
  solanaPath: "/tmp/wire-sol"
}

/**
 * Ports replayed from the persisted fixture (never a literal): its one API-node
 * pair, and the http ports of its two ad-hoc pairs.
 */
const [apiPorts] = PersistedFixture.bind.nodeop.ports.api,
  fixturePairs = PersistedFixture.bind.nodeop.ports.adHoc.map(({ http }) => ({
    http
  }))

describe("toFlag", () => {
  it("kebab-cases each dotted segment and joins with '-'", () => {
    expect(toFlag(["bind", "kiod", "port"])).toBe("bind-kiod-port")
    expect(toFlag(["epochDurationSec"])).toBe("epoch-duration-sec")
    expect(toFlag(["bind", "nodeop", "ports", "bios", "http"])).toBe(
      "bind-nodeop-ports-bios-http"
    )
    expect(toFlag(["bind", "debuggingServer", "port"])).toBe(
      "bind-debugging-server-port"
    )
  })

  it("passes numeric array-index segments through unchanged", () => {
    expect(toFlag(["bind", "nodeop", "ports", "producers", "0", "http"])).toBe(
      "bind-nodeop-ports-producers-0-http"
    )
  })

  it("keeps letter↔digit boundaries intact (p2p, not p-2-p)", () => {
    expect(toFlag(["bind", "nodeop", "ports", "bios", "p2p"])).toBe(
      "bind-nodeop-ports-bios-p2p"
    )
    expect(toFlag(["terminateWindowMs"])).toBe("terminate-window-ms")
    expect(toFlag(["terminateMinimumPercentSamples"])).toBe(
      "terminate-minimum-percent-samples"
    )
  })
})

describe("toQueryEngineFlag", () => {
  it("spells every query-engine flag from the shared key (the spelling create-api-node registers)", () => {
    expect(QueryEngineOptionKey).toBe("queryEngine")
    expect(toQueryEngineFlag("readMode")).toBe("query-engine-read-mode")
    expect(toQueryEngineFlag("maxInFlight")).toBe("query-engine-max-in-flight")
    expect(toQueryEngineFlag("timeoutMs")).toBe("query-engine-timeout-ms")
  })
})

describe("query-engine help text", () => {
  it("describeQueryEngineReadModeFlag names the option, every accepted mode, the omission default, and the rejected mode", () => {
    const text = describeQueryEngineReadModeFlag()
    expect(text).toContain(Constants.READ_MODE_OPTION)
    QueryEngineReadModeSchema.options.forEach(mode =>
      expect(text).toContain(mode)
    )
    // head is also an accepted mode, so the omission default is pinned by its own clause.
    expect(text).toContain(`default (${NodeopReadMode.head})`)
    // speculative is no accepted mode; the text names it as the one the plugin rejects.
    expect(text).toContain(NodeopReadMode.speculative)
  })

  it("describeQueryEngineLimitFlag names the limit's option and that omitting it keeps the plugin's default", () => {
    const limit = Constants.QUERY_ENGINE_LIMIT_OPTIONS.find(
        ({ member }) => member === "maxGroups"
      ),
      text = describeQueryEngineLimitFlag(limit)
    expect(text).toContain(limit.option)
    expect(text).toContain("omit for the plugin's default")
  })

  it("describeQueryEngineLimitFlag names the harness default the query deadline resolves to when omitted", () => {
    const limit = Constants.QUERY_ENGINE_LIMIT_OPTIONS.find(
        ({ member }) => member === "timeoutMs"
      ),
      text = describeQueryEngineLimitFlag(limit)
    expect(text).toContain(limit.option)
    expect(text).toContain(
      `omit for ${QueryEngineConfigProvider.DefaultTimeoutMs}`
    )
    expect(text).not.toContain("the plugin's default")
  })

  it("registers every --query-engine-* flag with exactly its helper's text", () => {
    // The registration and the helper are one spelling — create-api-node reads the same helpers.
    const options = register()
    expect(options.get(toQueryEngineFlag("readMode"))?.describe).toBe(
      describeQueryEngineReadModeFlag()
    )
    Constants.QUERY_ENGINE_LIMIT_OPTIONS.forEach(limit =>
      expect(options.get(toQueryEngineFlag(limit.member))?.describe).toBe(
        describeQueryEngineLimitFlag(limit)
      )
    )
  })
})

describe("flattenOptionLeaves + buildOptionShape", () => {
  it("emits a kebab flag for every leaf at any depth", () => {
    const flags = flattenOptionLeaves(buildOptionShape({})).map(
      leaf => leaf.flag
    )
    expect(flags).toEqual(
      expect.arrayContaining([
        "cluster-path",
        "build-path",
        "epoch-duration-sec",
        "force",
        "bind-all",
        "chain-state-db-size-mb",
        "bind-kiod-port",
        "bind-kiod-address",
        "bind-nodeop-ports-bios-http",
        "bind-nodeop-ports-bios-p2p",
        "bind-nodeop-ports-producers-0-http",
        "bind-solana-ports-faucet",
        "bind-debugging-server-port",
        "logging-levels-console",
        "logging-file-format"
      ])
    )
  })

  it("infers the yargs type from each leaf's default value", () => {
    const leaves = flattenOptionLeaves(buildOptionShape({}))
    expect(leafByFlag(leaves, "epoch-duration-sec").type).toBe(
      OptionLeafType.number
    )
    expect(leafByFlag(leaves, "force").type).toBe(OptionLeafType.boolean)
    expect(leafByFlag(leaves, "logging-levels-console").type).toBe(
      OptionLeafType.string
    )
    // a null-defaulted bind port carries its explicit type
    expect(leafByFlag(leaves, "bind-kiod-port").type).toBe(
      OptionLeafType.number
    )
  })

  it("carries a non-empty describe for every generated flag", () => {
    flattenOptionLeaves(buildOptionShape({})).forEach(leaf =>
      expect(leaf.describe.length).toBeGreaterThan(0)
    )
  })

  it("marks the four root paths required and everything else optional", () => {
    const leaves = flattenOptionLeaves(buildOptionShape({}))
    expect(leafByFlag(leaves, "cluster-path").required).toBe(true)
    expect(leafByFlag(leaves, "build-path").required).toBe(true)
    expect(leafByFlag(leaves, "epoch-duration-sec").required).toBe(false)
    expect(leafByFlag(leaves, "bind-kiod-port").required).toBe(false)
  })

  it("sizes the node-port arrays from the topology counts", () => {
    const flags = flattenOptionLeaves(
      buildOptionShape({ nodeCount: 2, underwriterCount: 2 })
    ).map(leaf => leaf.flag)
    expect(flags).toContain("bind-nodeop-ports-producers-0-http")
    expect(flags).toContain("bind-nodeop-ports-producers-1-http")
    expect(flags).toContain("bind-nodeop-ports-underwriters-1-p2p")
    expect(flags).not.toContain("bind-nodeop-ports-producers-2-http")
  })

  it("sizes the api node-port arrays from apiCount", () => {
    const flags = flattenOptionLeaves(buildOptionShape({ apiCount: 2 })).map(
      leaf => leaf.flag
    )
    expect(flags).toContain("bind-nodeop-ports-api-0-http")
    expect(flags).toContain("bind-nodeop-ports-api-1-p2p")
    expect(flags).not.toContain("bind-nodeop-ports-api-2-http")
    expect(
      flattenOptionLeaves(buildOptionShape({})).map(leaf => leaf.flag)
    ).not.toContain("bind-nodeop-ports-api-0-http")
  })

  it("yields no flags for empty-by-default arrays (collateral)", () => {
    const flags = flattenOptionLeaves(buildOptionShape({})).map(
      leaf => leaf.flag
    )
    expect(flags.some(flag => flag.startsWith("req-prod-collat"))).toBe(false)
    expect(flags.some(flag => flag.startsWith("underwriter-collateral"))).toBe(
      false
    )
  })
})

describe("applyClusterBuildOptionsArgs registration", () => {
  it("registers ad-hoc-count seeded from a scenario's defaults", () => {
    // The seam a flow's reservation travels: `FlowCLI` registers `Scenario.defaults` as the
    // yargs defaults, so a leaf missing from the option TREE never reaches argv and
    // `toClusterBuildOptions` drops it — the flow then resolves 0 ad-hoc pairs and fails at
    // cluster-build time on its first `claimAdHocPorts`, which no unit test reaches.
    expect(register({ adHocCount: 2 }).get("ad-hoc-count")).toMatchObject({
      type: "number",
      default: 2
    })
    // Absent from a scenario's defaults, no pairs are reserved.
    expect(register().get("ad-hoc-count")).toMatchObject({ default: 0 })
  })

  it("registers api-count with a 0 default and no alias", () => {
    expect(register().get("api-count")).toMatchObject({
      type: "number",
      default: 0
    })
    expect(register().get("api-count")?.alias).toBeUndefined()
  })

  it("registers api-count seeded from a scenario's defaults", () => {
    // The seam a flow's API nodes travel: `FlowCLI` registers `Scenario.defaults` as the
    // yargs defaults, so a leaf missing from the option TREE never reaches argv.
    expect(register({ apiCount: 2 }).get("api-count")).toMatchObject({
      type: "number",
      default: 2
    })
  })

  it("describes the api port leaves like every other role", () => {
    expect(
      register({ apiCount: 1 }).get("bind-nodeop-ports-api-0-http")?.describe
    ).toBe("api[0] nodeop http listen port")
  })

  it("registers a described, typed yargs option for every deep flag", () => {
    const options = register()
    expect(options.get("bind-kiod-port")).toMatchObject({
      type: "number",
      describe: "kiod listen port"
    })
    expect(options.get("bind-nodeop-ports-producers-0-http")).toMatchObject({
      type: "number",
      describe: "producer[0] nodeop http listen port"
    })
    expect(options.get("epoch-duration-sec")).toMatchObject({
      type: "number",
      describe:
        "minimum consensus epoch duration in seconds of every outpost chain without its own --outpost-epoch-duration-sec-<chain>; omit for each chain's default (ETHEREUM 60, SOLANA 30)"
    })
    expect(options.get("force")).toMatchObject({ type: "boolean" })
    expect(options.get("logging-levels-console")).toMatchObject({
      type: "string"
    })
  })

  it("gives EVERY registered flag a non-empty describe (--help completeness)", () => {
    register().forEach(config =>
      expect(
        typeof config.describe === "string" && config.describe.length > 0
      ).toBe(true)
    )
  })

  it("EVERY non-boolean flag requires its argument, so a bare flag errors at the parser instead of reading as unset", () => {
    register().forEach(config =>
      expect(config.requiresArg).toBe(config.type !== "boolean")
    )
  })

  it("demands the four root paths only when a default is not seeded", () => {
    const bare = register()
    expect(bare.get("cluster-path")?.demandOption).toBe(true)
    expect(bare.get("build-path")?.demandOption).toBe(true)

    const seeded = register(RequiredPaths)
    expect(seeded.get("cluster-path")?.demandOption).toBe(false)
    expect(seeded.get("cluster-path")?.default).toBe(RequiredPaths.clusterPath)
  })

  it("seeds a flag default from the passed defaults", () => {
    const options = register({ ...RequiredPaths, epochDurationSec: 42 })
    expect(options.get("epoch-duration-sec")?.default).toBe(42)
  })

  it("registers --epoch-duration-sec and --economic-epoch-duration-sec with NO seeded default", () => {
    // `optionalLeaf`s, deliberately: a seeded consensus duration would reach resolve as the
    // caller's duration for every chain, so no chain would take its own default — and the
    // economic default would follow it instead of standing on its own.
    const registered = register(RequiredPaths)
    ;["epoch-duration-sec", "economic-epoch-duration-sec"].forEach(flag => {
      expect(registered.get(flag)).toMatchObject({ type: "number", demandOption: false })
      expect(registered.get(flag)?.default).toBeUndefined()
    })
    expect(registered.get("economic-epoch-duration-sec")?.describe).toContain(
      `at least ${ClusterConfigProvider.MinimumEconomicEpochDurationSec}), else ${ClusterConfigProvider.DefaultEconomicEpochDurationSec}`
    )
  })

  it("registers --syndication-challenge-window-sec with NO seeded default, a scenario pin seeding it", () => {
    const flag = "syndication-challenge-window-sec",
      registered = register(RequiredPaths)
    expect(registered.get(flag)).toMatchObject({ type: "number", demandOption: false })
    expect(registered.get(flag)?.default).toBeUndefined()
    expect(registered.get(flag)?.describe).toContain(
      `omit for ${ClusterConfigProvider.DefaultSyndicationChallengeWindowSec}`
    )
    expect(
      register({ ...RequiredPaths, syndicationChallengeWindowSec: 60 }).get(flag)?.default
    ).toBe(60)
  })

  it("registers --chain-state-db-size-mb with NO seeded default (SHARED-31)", () => {
    // An `optionalLeaf`, deliberately: a seeded default would make yargs ALWAYS
    // supply a value, so ClusterConfigProvider.resolve's
    // `?? DefaultChainStateDbSizeMb` would become unreachable dead code and the
    // 1024 fallback would gain a second author.
    const registered = register(RequiredPaths).get("chain-state-db-size-mb")
    expect(registered).toMatchObject({ type: "number", demandOption: false })
    expect(registered?.default).toBeUndefined()
    expect(registered?.describe).toContain("MiB")
  })

  it("registers the query-engine read mode as an UNSEEDED head|irreversible choice", () => {
    const option = register().get(toQueryEngineFlag("readMode"))
    expect(option).toMatchObject({
      type: "string",
      choices: [NodeopReadMode.head, NodeopReadMode.irreversible]
    })
    expect(option?.default).toBeUndefined()
    expect(option?.describe).toContain(Constants.READ_MODE_OPTION)
  })

  it("registers one UNSEEDED number leaf per query-engine limit, named from the plugin's option", () => {
    const options = register()
    Constants.QUERY_ENGINE_LIMIT_OPTIONS.forEach(({ member, option }) => {
      const flag = toQueryEngineFlag(member)
      expect(options.get(flag)).toMatchObject({ type: "number" })
      expect(options.get(flag)?.default).toBeUndefined()
      expect(options.get(flag)?.describe).toContain(option)
    })
    expect(options.has("query-engine-max-in-flight")).toBe(true)
    expect(options.has("query-engine-max-response-bytes")).toBe(true)
    // The member column checked against the plugin's own option names, spelled
    // here rather than derived through toFlag.
    Constants.QUERY_ENGINE_LIMIT_OPTIONS.forEach(({ member, option }) =>
      expect(toQueryEngineFlag(member)).toBe(
        `query-engine-${option.replace(/^query-/, "")}`
      )
    )
    // The twelve plugin limits plus the read mode; nothing else has the prefix.
    expect(
      [...options.keys()].filter(flag => flag.startsWith("query-engine-"))
    ).toHaveLength(13)
  })

  it("registers the Ethereum read confirmation as UNSEEDED leaves: a tag choice and two numbers", () => {
    const options = register()
    const blockTag = options.get("ethereum-read-block-tag")
    expect(blockTag).toMatchObject({
      type: "string",
      choices: Object.values(EthereumReadBlockTag)
    })
    expect(blockTag?.default).toBeUndefined()
    ;["ethereum-read-confirmations", "ethereum-read-max-finality-lag-sec"].forEach(
      flag => {
        expect(options.get(flag)).toMatchObject({ type: "number" })
        expect(options.get(flag)?.default).toBeUndefined()
      }
    )
    expect(
      [...options.keys()].filter(flag => flag.startsWith("ethereum-read-"))
    ).toHaveLength(3)
  })

  it("seeds a query-engine leaf from a scenario's defaults", () => {
    expect(
      register({ queryEngine: { maxInFlight: 8 } }).get(
        toQueryEngineFlag("maxInFlight")
      )
    ).toMatchObject({ type: "number", default: 8 })
  })

  it("wires the historical short aliases", () => {
    const options = register()
    expect(options.get("cluster-path")?.alias).toBe("d")
    expect(options.get("batch-operator-count")?.alias).toBe("b")
  })
})

describe("WIRE_* environment seeding (the run-flow.mjs / e2e-gate contract)", () => {
  const environment: NodeJS.ProcessEnv = {
    WIRE_CLUSTER_PATH: "/tmp/env-cluster",
    WIRE_BUILD_PATH: "/tmp/env-build",
    WIRE_ETH_PATH: "/tmp/env-ethereum",
    WIRE_SOLANA_PATH: "/tmp/env-solana"
  }

  it("environmentPathDefaults maps the four WIRE_* variables (empty ones omitted)", () => {
    expect(environmentPathDefaults(environment)).toEqual({
      clusterPath: "/tmp/env-cluster",
      buildPath: "/tmp/env-build",
      ethereumPath: "/tmp/env-ethereum",
      solanaPath: "/tmp/env-solana"
    })
    expect(environmentPathDefaults({ WIRE_BUILD_PATH: "" })).toEqual({})
    expect(environmentPathDefaults({})).toEqual({})
  })

  it("env-seeded path flags become optional with the env value as default", () => {
    const options = register({}, environment)
    expect(options.get("cluster-path")).toMatchObject({
      demandOption: false,
      default: "/tmp/env-cluster"
    })
    expect(options.get("ethereum-path")).toMatchObject({
      demandOption: false,
      default: "/tmp/env-ethereum"
    })
  })

  it("the environment (per-invocation operator intent) beats scenario defaults", () => {
    const options = register(
      { clusterPath: "/tmp/scenario-cluster" },
      environment
    )
    expect(options.get("cluster-path")?.default).toBe("/tmp/env-cluster")
  })

  it("scenario defaults still seed leaves the environment does not carry", () => {
    const options = register({ epochDurationSec: 42 }, environment)
    expect(options.get("epoch-duration-sec")?.default).toBe(42)
  })
})

describe("toClusterBuildOptions reverse parse", () => {
  it("re-nests deep + array leaves back into ClusterBuildOptions", () => {
    const options = toClusterBuildOptions({
      "cluster-path": RequiredPaths.clusterPath,
      "build-path": RequiredPaths.buildPath,
      "bind-kiod-port": 1234,
      "epoch-duration-sec": 30,
      "bind-nodeop-ports-bios-http": 5555,
      "bind-nodeop-ports-producers-0-http": 6001
    })

    expect(options.bind?.kiod?.port).toBe(1234)
    expect(options.epochDurationSec).toBe(30)
    expect(options.bind?.nodeop?.ports?.bios?.http).toBe(5555)
    expect(options.bind?.nodeop?.ports?.producers?.[0]?.http).toBe(6001)
  })

  it("sizes reverse array leaves from argv's own counts", () => {
    const options = toClusterBuildOptions({
      "node-count": 2,
      "bind-nodeop-ports-producers-1-http": 7001
    })
    expect(options.bind?.nodeop?.ports?.producers?.[1]?.http).toBe(7001)
  })

  it("carries the NON-FLAG collateral leaves over from the caller defaults", () => {
    const requiredBatchOperatorCollateral = [
      { chainCode: 11, tokenCode: 22, minimumBond: 2_000_000 },
      { chainCode: 33, tokenCode: 44, minimumBond: 2_000_000 }
    ]
    const options = toClusterBuildOptions(
      { "epoch-duration-sec": 60 },
      { requiredBatchOperatorCollateral }
    )
    expect(options.requiredBatchOperatorCollateral).toEqual(
      requiredBatchOperatorCollateral
    )
    // absent defaults stay absent — flags never set these leaves
    expect(options.requiredUnderwriterCollateral).toBeUndefined()
  })

  it("reads the launch-data export flags and carries the flag-less lcoImport from the defaults", () => {
    const lcoImport = {
        solana: {
          nativePriceUsd: "15000000000",
          pool: LiqPoolSpec.create({ fee: 25, clipFloor: 10n })
        }
      },
      options = toClusterBuildOptions(
        {
          "ethereum-bootstrap-json-file": "/exports/ethereum.json",
          "solana-bootstrap-json-file": "/exports/solana.json"
        },
        { lcoImport }
      )
    expect(options.ethereumBootstrapJsonFile).toBe("/exports/ethereum.json")
    expect(options.solanaBootstrapJsonFile).toBe("/exports/solana.json")
    expect(options.lcoImport).toBe(lcoImport)
    expect(toClusterBuildOptions({}).lcoImport).toBeUndefined()
  })

  it("reverse-parses ad-hoc-count, and sizes the ad-hoc bind array from it", () => {
    const options = toClusterBuildOptions({
      "ad-hoc-count": 2,
      "bind-nodeop-ports-ad-hoc-1-http": 4321
    })
    expect(options.adHocCount).toBe(2)
    expect(options.bind?.nodeop?.ports?.adHoc?.[1]?.http).toBe(4321)
  })

  it("reverse-parses api-count, and sizes the api bind array from it", () => {
    const options = toClusterBuildOptions({
      "api-count": 2,
      "bind-nodeop-ports-api-1-http": apiPorts.http
    })
    expect(options.apiCount).toBe(2)
    expect(options.bind?.nodeop?.ports?.api?.[1]?.http).toBe(apiPorts.http)
  })

  it.each([1.5, -1, 2 ** 53])(
    "does not size the api bind array from an api-count of %s (resolve rejects the count by name)",
    apiCount => {
      const options = toClusterBuildOptions({
        "api-count": apiCount,
        "bind-nodeop-ports-api-0-http": apiPorts.http
      })
      expect(options.apiCount).toBe(apiCount)
      expect(options.bind?.nodeop?.ports?.api).toBeUndefined()
    }
  )

  it("absolutizes path leaves and leaves unset bind ports absent", () => {
    const options = toClusterBuildOptions({
      "cluster-path": "relative/cluster",
      "build-path": RequiredPaths.buildPath,
      "bind-kiod-port": 1234
    })
    expect(options.clusterPath).toBe(Path.resolve("relative/cluster"))
    expect(options.buildPath).toBe(Path.resolve(RequiredPaths.buildPath))
    // an override never supplied stays absent → BindConfig auto-picks it
    expect(options.bind?.anvil?.port).toBeUndefined()
  })

  it("coerces boolean flags", () => {
    expect(toClusterBuildOptions({ "bind-all": true }).bindAll).toBe(true)
    expect(toClusterBuildOptions({ "bind-all": false }).bindAll).toBe(false)
    expect(
      toClusterBuildOptions({ "enable-mock-liq-pools": true })
        .enableMockLiqPools
    ).toBe(true)
    expect(
      toClusterBuildOptions({ "enable-mock-liq-pools": false })
        .enableMockLiqPools
    ).toBe(false)
  })

  it("round trips the mock syndication import leaf", () => {
    expect(
      toClusterBuildOptions({ "enable-mock-syndication-import": true })
        .enableMockSyndicationImport
    ).toBe(true)
    expect(
      toClusterBuildOptions({ "enable-mock-syndication-import": false })
        .enableMockSyndicationImport
    ).toBe(false)
  })

  it("round trips the judge public key leaf, absent by default", () => {
    expect(
      toClusterBuildOptions({ "judge-public-key": "PUB_K1_judge" }).judgePublicKey
    ).toBe("PUB_K1_judge")
    expect(toClusterBuildOptions({}).judgePublicKey).toBeUndefined()
  })

  it("round trips the panic public key leaf, absent by default", () => {
    expect(
      toClusterBuildOptions({ "panic-public-key": "PUB_K1_panic" }).panicPublicKey
    ).toBe("PUB_K1_panic")
    expect(toClusterBuildOptions({}).panicPublicKey).toBeUndefined()
  })

  it("round trips the batch-operator underwriting leaf, off by default", () => {
    expect(
      toClusterBuildOptions({ "enable-batch-operator-underwriting": true })
        .enableBatchOperatorUnderwriting
    ).toBe(true)
    expect(
      toClusterBuildOptions({ "enable-batch-operator-underwriting": false })
        .enableBatchOperatorUnderwriting
    ).toBe(false)
  })

  it("reads --chain-state-db-size-mb, and leaves it ABSENT when omitted", () => {
    // Registration is MANDATORY: this reverse parse reads argv ONLY through
    // flattenOptionLeaves(buildOptionShape(...)), so an unregistered field is
    // silently dropped here and never reaches the resolved config.
    expect(
      toClusterBuildOptions({ "chain-state-db-size-mb": 2048 })
        .chainStateDbSizeMb
    ).toBe(2048)
    // Absent ⇒ ClusterConfigProvider.resolve's DefaultChainStateDbSizeMb applies.
    expect(toClusterBuildOptions({}).chainStateDbSizeMb).toBeUndefined()
  })

  it("reverse-parses the query-engine leaves into options.queryEngine", () => {
    const options = toClusterBuildOptions({
      "query-engine-read-mode": NodeopReadMode.irreversible,
      "query-engine-worker-threads": 4,
      "query-engine-max-result-rows": 500
    })
    expect(options.queryEngine).toEqual({
      readMode: NodeopReadMode.irreversible,
      workerThreads: 4,
      maxResultRows: 500
    })
  })

  it("reverse-parses the Ethereum read leaves into options.ethereumRead, absent when none is given", () => {
    expect(
      toClusterBuildOptions({
        "ethereum-read-block-tag": EthereumReadBlockTag.latest,
        "ethereum-read-confirmations": 20,
        "ethereum-read-max-finality-lag-sec": 600
      }).ethereumRead
    ).toEqual({
      blockTag: EthereumReadBlockTag.latest,
      confirmations: 20,
      maxFinalityLagSec: 600
    })
    expect(toClusterBuildOptions({}).ethereumRead).toBeUndefined()
  })

  it("maps the economic clock flags onto their options", () => {
    const options = toClusterBuildOptions({
      "economic-epoch-duration-sec": 360,
      "economic-start-time": "2026-11-01T06:00:00"
    })
    expect(options.economicEpochDurationSec).toBe(360)
    expect(options.economicStartTime).toBe("2026-11-01T06:00:00")
  })

  it("leaves the economic clock unset when no flag names it, so resolve picks the defaults", () => {
    const options = toClusterBuildOptions({ "epoch-duration-sec": 60 })
    expect(options.economicEpochDurationSec).toBeUndefined()
    expect(options.economicStartTime).toBeUndefined()
  })

  it("registers one unseeded consensus epoch duration flag per outpost chain, naming its default", () => {
    const options = register()
    OutpostChainCodenames.forEach(chain => {
      const option = options.get(`outpost-epoch-duration-sec-${chain.toLowerCase()}`)
      expect(option).toMatchObject({ type: "number" })
      expect(option?.describe).toContain(chain)
      expect(option?.describe).toContain(
        `else ${ClusterConfigProvider.DefaultOutpostEpochDurationSec[chain]}`
      )
      expect(option?.default).toBeUndefined()
    })
  })

  it("maps a per-chain consensus epoch duration flag onto that chain alone", () => {
    const options = toClusterBuildOptions({
      "epoch-duration-sec": 60,
      "outpost-epoch-duration-sec-solana": 150
    })
    expect(options.epochDurationSec).toBe(60)
    expect(options.outpostEpochDurationSec).toEqual({
      [Constants.SOLANA_CHAIN_CODENAME]: 150
    })
  })

  it("leaves every chain's duration unset when no per-chain flag names one", () => {
    const options = toClusterBuildOptions({ "epoch-duration-sec": 60 })
    expect(options.outpostEpochDurationSec?.[Constants.ETHEREUM_CHAIN_CODENAME]).toBeUndefined()
    expect(options.outpostEpochDurationSec?.[Constants.SOLANA_CHAIN_CODENAME]).toBeUndefined()
  })

  it("reads the camelCase alias yargs also emits", () => {
    // yargs stores both kebab + camelCase; the reverse falls back to camelCase
    expect(
      toClusterBuildOptions({ epochDurationSec: 15 }).epochDurationSec
    ).toBe(15)
  })
})

describe("register → parse round-trip", () => {
  it("every non-required leaf's default survives a parse of the defaulted argv", () => {
    // Simulate yargs producing an argv from ONLY the registered defaults (no
    // user flags): each option's `default` under its flag key.
    const registered = register(RequiredPaths),
      argv: Record<string, unknown> = {}
    registered.forEach((config, flag) => {
      argv[flag] = config.default
    })

    const options = toClusterBuildOptions(argv)
    expect(options.clusterPath).toBe(Path.resolve(RequiredPaths.clusterPath))
    // unseeded epoch durations never materialize — resolve gives each chain its default
    expect(options.epochDurationSec).toBeUndefined()
    expect(options.economicEpochDurationSec).toBeUndefined()
    expect(options.nodeCount).toBe(1)
    expect(options.bindAll).toBe(false)
    expect(options.enableMockLiqPools).toBe(false)
    expect(options.enableMockSyndicationImport).toBe(false)
    // unseeded (null-default) bind ports never materialize
    expect(options.bind?.kiod?.port).toBeUndefined()
    // …and neither does the unseeded chain-state DB size (SHARED-31) — the
    // resolve-time default is its ONE author.
    expect(options.chainStateDbSizeMb).toBeUndefined()
    expect(options.apiCount).toBe(0)
    // nothing seeded, nothing materializes: nodeop / the plugin own every default
    expect(options.queryEngine).toBeUndefined()
  })

  it("carries the epoch-group + termination overrides through the full defaults→argv→options round-trip", () => {
    // The slashing-flow shape: scenario defaults set the epoch-group + termination
    // overrides; they MUST survive registration → the defaulted argv → the reverse
    // parse. A field absent from buildOptionShape is silently dropped on this path
    // — the exact gap this guards (a ClusterBuildOptions field reaches the config
    // only once it is registered as a shape leaf).
    const registered = register({
        ...RequiredPaths,
        operatorsPerEpoch: 3,
        epochRetentionEnvelopeLogCount: 200,
        terminateMaxConsecutiveMisses: 5,
        terminateMaxPercentMisses24h: 99,
        terminateMinimumPercentSamples: 100,
        terminateWindowMs: 3_600_000,
        enableMockLiqPools: true,
        enableMockSyndicationImport: true,
        chainStateDbSizeMb: 8_192,
        apiCount: 2,
        queryEngine: { readMode: NodeopReadMode.irreversible, maxInFlight: 8 }
      }),
      argv: Record<string, unknown> = {}
    registered.forEach((config, flag) => {
      argv[flag] = config.default
    })

    const options = toClusterBuildOptions(argv)
    expect(options.operatorsPerEpoch).toBe(3)
    expect(options.epochRetentionEnvelopeLogCount).toBe(200)
    expect(options.terminateMaxConsecutiveMisses).toBe(5)
    expect(options.terminateMaxPercentMisses24h).toBe(99)
    expect(options.terminateMinimumPercentSamples).toBe(100)
    expect(options.terminateWindowMs).toBe(3_600_000)
    // …and the one the liq-yield flow's pools ride
    expect(options.enableMockLiqPools).toBe(true)
    expect(options.enableMockSyndicationImport).toBe(true)
    // the same scenario-defaults path carries the SHARED-31 override
    expect(options.chainStateDbSizeMb).toBe(8_192)
    // …and a flow's API nodes + their query engine
    expect(options.apiCount).toBe(2)
    expect(options.queryEngine).toEqual({
      readMode: NodeopReadMode.irreversible,
      maxInFlight: 8
    })
  })
})

const SecretIdPattern = "/wire/{cluster}/{account}/{keyType}"
const SSMJson = `{"awsSecretIdPattern":"${SecretIdPattern}"}`
const SSMFlag = "signature-provider-ssm"

describe("toAWSSSMSignatureProviderOptions", () => {
  it("parses inline JSON (regions are DERIVED, never authored here)", () => {
    const ssm = toAWSSSMSignatureProviderOptions({ [SSMFlag]: SSMJson })
    expect(ssm?.awsSecretIdPattern).toBe(SecretIdPattern)
    expect(ssm?.awsRegions).toBeUndefined()
  })

  it("parses the OPTIONAL version token value", () => {
    const ssm = toAWSSSMSignatureProviderOptions({
      [SSMFlag]: `{"awsSecretIdPattern":"${SecretIdPattern}/{version}","version":"v3"}`
    })
    expect(ssm?.version).toBe("v3")
  })

  it("parses a file path", () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "ssm-opts-")),
      file = Path.join(dir, "ssm.json")
    Fs.writeFileSync(file, SSMJson)
    try {
      expect(
        toAWSSSMSignatureProviderOptions({ [SSMFlag]: file })
          ?.awsSecretIdPattern
      ).toBe(SecretIdPattern)
    } finally {
      Fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null when the flag is absent", () => {
    expect(toAWSSSMSignatureProviderOptions({})).toBeNull()
  })

  it("throws on a malformed SSM payload (missing awsSecretIdPattern)", () => {
    expect(() =>
      toAWSSSMSignatureProviderOptions({
        [SSMFlag]: '{"awsRegions":["us-east-1"]}'
      })
    ).toThrow()
  })
})

describe("mergeSignatureProviderSSM", () => {
  it("is a no-op when no source carries settings", () => {
    const options: ClusterBuildOptions = {
      signatureProvider: { type: SignatureProviderType.SSM }
    }
    expect(
      mergeSignatureProviderSSM(options, {}).signatureProvider?.ssm
    ).toBeUndefined()
  })

  it("merges the SSM payload into signatureProvider.ssm", () => {
    const options: ClusterBuildOptions = {
        signatureProvider: { type: SignatureProviderType.SSM }
      },
      merged = mergeSignatureProviderSSM(options, { [SSMFlag]: SSMJson })
    expect(merged.signatureProvider?.ssm?.awsSecretIdPattern).toBe(
      SecretIdPattern
    )
  })

  it("falls back to the options-file document's signatureProvider.ssm", () => {
    const merged = mergeSignatureProviderSSM(
      {},
      {},
      {
        signatureProvider: {
          ssm: { awsSecretIdPattern: "/from/{cluster}/{account}/{keyType}" }
        }
      }
    )
    expect(merged.signatureProvider?.ssm?.awsSecretIdPattern).toBe(
      "/from/{cluster}/{account}/{keyType}"
    )
  })

  it("falls back LAST to the awsClusterNodeConfig's own ssm", () => {
    const merged = mergeSignatureProviderSSM(
      {
        awsClusterNodeConfig: {
          account: AWSAccountName.dev,
          regions: ["us-east-1"],
          ssm: { awsSecretIdPattern: "/node-config/{account}/{keyType}" },
          kms: null
        }
      },
      {}
    )
    expect(merged.signatureProvider?.ssm?.awsSecretIdPattern).toBe(
      "/node-config/{account}/{keyType}"
    )
  })

  it("prefers the flag over the file, and the file over the node config", () => {
    const fileOptions = {
        signatureProvider: { ssm: { awsSecretIdPattern: "/file/{account}" } }
      },
      nodeConfigOptions = {
        awsClusterNodeConfig: {
          account: AWSAccountName.dev,
          regions: ["us-east-1"],
          ssm: { awsSecretIdPattern: "/node-config/{account}" },
          kms: null
        }
      }
    expect(
      mergeSignatureProviderSSM(
        { ...nodeConfigOptions },
        { [SSMFlag]: SSMJson },
        fileOptions
      ).signatureProvider?.ssm?.awsSecretIdPattern
    ).toBe(SecretIdPattern)
    expect(
      mergeSignatureProviderSSM({ ...nodeConfigOptions }, {}, fileOptions)
        .signatureProvider?.ssm?.awsSecretIdPattern
    ).toBe("/file/{account}")
  })
})

const KmsAliasPattern = "alias/wire/{cluster}/{account}/{keyType}"
const KmsRegion = "us-east-1"
const KmsJson = `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}"}`
const KmsFlag = "signature-provider-kms"
/** The codec-resolved form of {@link KmsJson}: `keyTypes` defaulted to every custodiable curve. */
const ResolvedKmsOptions = {
  awsKeyAliasPattern: KmsAliasPattern,
  awsRegion: KmsRegion,
  keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED]
}

describe("toAWSKMSSignatureProviderOptions", () => {
  it("is the --signature-provider-kms flag", () => {
    expect(SignatureProviderKMSFlag).toBe(KmsFlag)
  })

  it("parses inline JSON — the alias pattern + the ONE key region, keyTypes defaulting to K1 + EM + ED", () => {
    expect(toAWSKMSSignatureProviderOptions({ [KmsFlag]: KmsJson })).toEqual(
      ResolvedKmsOptions
    )
  })

  it("parses an authored keyTypes (K1 included), and rejects a repeated or non-custodiable curve", () => {
    expect(
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["EM"]}`
      }).keyTypes
    ).toEqual([KeyType.EM])
    expect(
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["K1"]}`
      }).keyTypes
    ).toEqual([KeyType.K1])
    // The pre-#768 roster — K1 kept in SSM.
    expect(
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["EM","ED"]}`
      }).keyTypes
    ).toEqual([KeyType.EM, KeyType.ED])
    expect(() =>
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["ED","ED"]}`
      })
    ).toThrow(/must not repeat a curve/)
    expect(() =>
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["BLS"]}`
      })
    ).toThrow()
    expect(() =>
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":[]}`
      })
    ).toThrow()
  })

  it("parses the OPTIONAL version token value", () => {
    expect(
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}/{version}","awsRegion":"${KmsRegion}","version":"v3"}`
      }).version
    ).toBe("v3")
  })

  it("parses a file path", () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "kms-opts-")),
      file = Path.join(dir, "kms.json")
    Fs.writeFileSync(file, KmsJson)
    try {
      expect(toAWSKMSSignatureProviderOptions({ [KmsFlag]: file })).toEqual(
        ResolvedKmsOptions
      )
    } finally {
      Fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null when the flag is absent or blank", () => {
    expect(toAWSKMSSignatureProviderOptions({})).toBeNull()
    expect(toAWSKMSSignatureProviderOptions({ [KmsFlag]: "  " })).toBeNull()
  })

  it("throws on a malformed KMS payload (missing awsRegion / missing pattern)", () => {
    expect(() =>
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}"}`
      })
    ).toThrow()
    expect(() =>
      toAWSKMSSignatureProviderOptions({
        [KmsFlag]: `{"awsRegion":"${KmsRegion}"}`
      })
    ).toThrow()
  })
})

describe("mergeSignatureProviderKMS", () => {
  /** A node config whose own kms block is the LOWEST-precedence source. */
  function nodeConfigOptions(awsKeyAliasPattern: string): ClusterBuildOptions {
    return {
      awsClusterNodeConfig: {
        account: AWSAccountName.dev,
        regions: [KmsRegion],
        ssm: null,
        kms: {
          awsKeyAliasPattern,
          awsRegion: KmsRegion,
          keyTypes: [KeyType.EM, KeyType.ED]
        }
      }
    }
  }

  it("is a no-op when no source carries settings", () => {
    const options: ClusterBuildOptions = {
      signatureProvider: { type: SignatureProviderType.SSM }
    }
    expect(mergeSignatureProviderKMS(options, {}).signatureProvider).toEqual({
      type: SignatureProviderType.SSM
    })
    expect(mergeSignatureProviderKMS({}, {}).signatureProvider).toBeUndefined()
  })

  it("merges the flag's payload into signatureProvider.kms, keeping the other members", () => {
    const merged = mergeSignatureProviderKMS(
      {
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: { awsSecretIdPattern: SecretIdPattern }
        }
      },
      { [KmsFlag]: KmsJson }
    )
    expect(merged.signatureProvider).toEqual({
      type: SignatureProviderType.SSM,
      ssm: { awsSecretIdPattern: SecretIdPattern },
      kms: ResolvedKmsOptions
    })
  })

  it("carries an authored keyTypes from the flag and from the document alike", () => {
    expect(
      mergeSignatureProviderKMS(
        {},
        {
          [KmsFlag]: `{"awsKeyAliasPattern":"${KmsAliasPattern}","awsRegion":"${KmsRegion}","keyTypes":["EM"]}`
        }
      ).signatureProvider.kms.keyTypes
    ).toEqual([KeyType.EM])
    expect(
      mergeSignatureProviderKMS(
        {},
        {},
        {
          signatureProvider: {
            kms: {
              awsKeyAliasPattern: KmsAliasPattern,
              awsRegion: KmsRegion,
              keyTypes: [KeyType.ED]
            }
          }
        }
      ).signatureProvider.kms.keyTypes
    ).toEqual([KeyType.ED])
  })

  it("falls back to the options-file document's signatureProvider.kms", () => {
    expect(
      mergeSignatureProviderKMS(
        {},
        {},
        {
          signatureProvider: {
            kms: { awsKeyAliasPattern: "alias/from/{account}", awsRegion: KmsRegion }
          }
        }
      ).signatureProvider?.kms?.awsKeyAliasPattern
    ).toBe("alias/from/{account}")
  })

  it("falls back LAST to the awsClusterNodeConfig's own kms", () => {
    expect(
      mergeSignatureProviderKMS(nodeConfigOptions("alias/node-config/{account}"), {})
        .signatureProvider?.kms?.awsKeyAliasPattern
    ).toBe("alias/node-config/{account}")
  })

  it("prefers the flag over the file, and the file over the node config", () => {
    const fileOptions = {
      signatureProvider: {
        kms: { awsKeyAliasPattern: "alias/file/{account}", awsRegion: KmsRegion }
      }
    }
    expect(
      mergeSignatureProviderKMS(
        nodeConfigOptions("alias/node-config/{account}"),
        { [KmsFlag]: KmsJson },
        fileOptions
      ).signatureProvider?.kms?.awsKeyAliasPattern
    ).toBe(KmsAliasPattern)
    expect(
      mergeSignatureProviderKMS(
        nodeConfigOptions("alias/node-config/{account}"),
        {},
        fileOptions
      ).signatureProvider?.kms?.awsKeyAliasPattern
    ).toBe("alias/file/{account}")
  })

  it("re-validates a document / node-config kms block through the ONE codec, naming the source", () => {
    expect(() =>
      mergeSignatureProviderKMS(
        {},
        {},
        {
          signatureProvider: {
            kms: { awsKeyAliasPattern: KmsAliasPattern } as ClusterBuildOptions["signatureProvider"]["kms"]
          }
        }
      )
    ).toThrow(
      /signatureProvider\.kms in --cluster-build-options-file: invalid KMS settings \(awsKeyAliasPattern and awsRegion are required\)/
    )
    expect(() =>
      mergeSignatureProviderKMS(
        {
          awsClusterNodeConfig: {
            account: AWSAccountName.dev,
            regions: [KmsRegion],
            ssm: null,
            kms: {
              awsRegion: KmsRegion
            } as ClusterBuildOptions["awsClusterNodeConfig"]["kms"]
          }
        },
        {}
      )
    ).toThrow(/kms in --aws-cluster-node-config: invalid KMS settings/)
  })
})

describe("signature-provider registration (the cluster-wide axis + the batch-operator key policy)", () => {
  const TypeFlag = "signature-provider-type",
    PolicyFlag = "signature-provider-batch-operator-key-policy"

  it("--signature-provider-type offers KEY / SSM / KIOD, defaulting to KEY — never KMS, which is a per-key custody scheme", () => {
    const option = register().get(TypeFlag)
    expect(option).toMatchObject({
      type: "string",
      default: SignatureProviderType.KEY
    })
    expect(option.choices).toEqual([...ClusterSignatureProviderTypes])
    expect(option.choices).not.toContain(SignatureProviderType.KMS)
  })

  it("--signature-provider-batch-operator-key-policy is a choices leaf defaulting to adoptOrCreate", () => {
    const option = register().get(PolicyFlag)
    expect(option).toMatchObject({
      type: "string",
      default: SignatureProviderKeyPolicy.adoptOrCreate
    })
    expect(option.choices).toEqual([
      SignatureProviderKeyPolicy.adoptOrCreate,
      SignatureProviderKeyPolicy.adoptOnly
    ])
    expect(toFlag(["signatureProvider", "batchOperatorKeyPolicy"])).toBe(PolicyFlag)
  })

  it("registers --signature-provider-kms as an out-of-shape string option with a describe", () => {
    const option = register().get(SignatureProviderKMSFlag)
    expect(option).toMatchObject({ type: "string" })
    expect(option.describe.length).toBeGreaterThan(0)
  })

  it("round-trips the policy leaf: a scenario default seeds the flag, and the reverse parse re-nests the flag", () => {
    expect(
      register({
        signatureProvider: {
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
        }
      }).get(PolicyFlag)?.default
    ).toBe(SignatureProviderKeyPolicy.adoptOnly)
    expect(
      toClusterBuildOptions({
        [PolicyFlag]: SignatureProviderKeyPolicy.adoptOnly,
        [TypeFlag]: SignatureProviderType.SSM
      }).signatureProvider
    ).toEqual({
      type: SignatureProviderType.SSM,
      batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
    })
  })
})

describe("raw command-line reads", () => {
  it("readCommandLineFlag reads both `--flag value` and `--flag=value`", () => {
    expect(
      readCommandLineFlag(
        ["create", "--cluster-path", "/tmp/a"],
        ClusterPathFlag
      )
    ).toBe("/tmp/a")
    expect(
      readCommandLineFlag(["create", "--cluster-path=/tmp/b"], ClusterPathFlag)
    ).toBe("/tmp/b")
  })

  it("readCommandLineFlag returns null when the flag is absent", () => {
    expect(
      readCommandLineFlag(["create", "-d", "/tmp/a"], ClusterPathFlag)
    ).toBeNull()
  })

  it("hasCommandLineFlag sees the long form, the `=` form, and the short alias", () => {
    expect(hasCommandLineFlag(["--cluster-path", "/x"], ClusterPathFlag)).toBe(
      true
    )
    expect(hasCommandLineFlag(["--cluster-path=/x"], ClusterPathFlag)).toBe(
      true
    )
    expect(hasCommandLineFlag(["-d", "/x"], ClusterPathFlag)).toBe(true)
    expect(hasCommandLineFlag(["-d=/x"], ClusterPathFlag)).toBe(true)
  })

  it("hasCommandLineFlag is false for a flag that only arrives as a yargs default", () => {
    expect(hasCommandLineFlag(["create", "--force"], ClusterPathFlag)).toBe(
      false
    )
  })
})

describe("--cluster-build-options-file", () => {
  let dir: string

  beforeEach(() => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "build-options-"))
  })

  afterEach(() => {
    Fs.rmSync(dir, { recursive: true, force: true })
  })

  /** Write `document` to a temp file and return its path. */
  function writeDocument(document: unknown): string {
    const file = Path.join(dir, "cluster-build-options.json")
    Fs.writeFileSync(file, JSON.stringify(document))
    return file
  }

  it("is registered as an out-of-shape string option (so --strict accepts it)", () => {
    const options = register()
    expect(options.get(ClusterBuildOptionsFileFlag)).toMatchObject({
      type: "string"
    })
    expect(options.get(AWSClusterNodeConfigFlag)).toMatchObject({
      type: "string"
    })
  })

  it("accepts either a standalone mock seed or the same object in build options", () => {
    const flag = "mock-liq-pool-seed-file",
      argv = { [flag]: writeDocument(mockLiqPoolSeed) }
    expect(register().get(flag)).toMatchObject({
      type: "string",
      requiresArg: true
    })
    expect(toClusterBuildOptions(argv).mockLiqPoolSeed).toEqual(mockLiqPoolSeed)
    const defaults = loadClusterBuildOptionsFile(
      writeDocument({ mockLiqPoolSeed })
    )
    expect(toClusterBuildOptions({}, defaults).mockLiqPoolSeed).toEqual(
      mockLiqPoolSeed
    )
    expect(() => toClusterBuildOptions(argv, defaults)).toThrow(
      /either mockLiqPoolSeed/
    )
    expect(() => toClusterBuildOptions({ [flag]: "" })).toThrow(
      /requires one file/
    )
    expect(() => toClusterBuildOptions({ [flag]: writeDocument({}) })).toThrow()
    expect(() =>
      loadClusterBuildOptionsFile(writeDocument({ mockLiqPoolSeed: {} }))
    ).toThrow()
  })

  it("loads scalar leaves at every depth, re-nested", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        clusterPath: "/tmp/doc-cluster",
        epochDurationSec: 30,
        bindAll: true,
        bind: {
          kiod: { port: 1234 },
          nodeop: { ports: { bios: { http: 5555 } } }
        },
        logging: { levels: { console: "debug" } }
      })
    )
    expect(loaded.clusterPath).toBe("/tmp/doc-cluster")
    expect(loaded.epochDurationSec).toBe(30)
    expect(loaded.bindAll).toBe(true)
    expect(loaded.bind?.kiod?.port).toBe(1234)
    expect(loaded.bind?.nodeop?.ports?.bios?.http).toBe(5555)
    expect(loaded.logging?.levels?.console).toBe("debug")
  })

  it("decodes the flag-less batchOperatorUnderwriting member, bigint cap intact", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        enableBatchOperatorUnderwriting: true,
        batchOperatorUnderwriting: {
          fundedOperatorCount: 1,
          maxExposure: [
            TokenAmount.toJson(
              TokenAmount.create({
                tokenCode: BigInt(SlugName.from("LIQSOL")),
                amount: 2_010_000_000n
              })
            )
          ]
        }
      })
    )
    expect(loaded.batchOperatorUnderwriting.fundedOperatorCount).toBe(1)
    expect(loaded.batchOperatorUnderwriting.maxExposure[0].amount).toBe(
      2_010_000_000n
    )
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({
          batchOperatorUnderwriting: { fundedOperatorCount: -1 }
        })
      )
    ).toThrow()
  })

  it("decodes the flag-less lcoImport member, its pool tuning a LiqPoolSpec", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        solanaBootstrapJsonFile: "/exports/solana.json",
        lcoImport: {
          solana: {
            nativePriceUsd: "15000000000",
            pool: { fee: 25, depth_cap_bps: 20, clip_floor: "10" }
          },
          dclaimFundingAccount: "lco.treasury"
        }
      })
    )
    expect(loaded.solanaBootstrapJsonFile).toBe("/exports/solana.json")
    expect(loaded.lcoImport.solana.pool).toEqual(
      LiqPoolSpec.create({ fee: 25, depthCapBps: 20, clipFloor: 10n })
    )
    expect(loaded.lcoImport.dclaimFundingAccount).toBe("lco.treasury")
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ lcoImport: { ethereum: { nativePriceUsd: "4000.5" } } })
      )
    ).toThrow(/nativePriceUsd/)
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({
          lcoImport: { ethereum: { nativePriceUSD: "400000000000" } }
        })
      )
    ).toThrow(/nativePriceUSD/)
  })

  it("sizes the bind node-port arrays from the document's own counts", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        nodeCount: 2,
        bind: {
          nodeop: { ports: { producers: [{ http: 7000 }, { http: 7001 }] } }
        }
      })
    )
    expect(loaded.bind?.nodeop?.ports?.producers?.[1]?.http).toBe(7001)
  })

  it("sizes the api bind array from the document's own apiCount", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        apiCount: 2,
        bind: { nodeop: { ports: { api: fixturePairs } } }
      })
    )
    expect(loaded.apiCount).toBe(2)
    expect(loaded.bind?.nodeop?.ports?.api?.[1]?.http).toBe(
      fixturePairs[1].http
    )
  })

  it("sizes the ad-hoc bind array from the document's own adHocCount", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        adHocCount: 2,
        bind: { nodeop: { ports: { adHoc: fixturePairs } } }
      })
    )
    expect(loaded.bind?.nodeop?.ports?.adHoc?.[1]?.http).toBe(
      fixturePairs[1].http
    )
  })

  it("carries a document's queryEngine sub-tree", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        queryEngine: { readMode: NodeopReadMode.irreversible, maxGroups: 100 }
      })
    )
    expect(loaded.queryEngine).toEqual({
      readMode: NodeopReadMode.irreversible,
      maxGroups: 100
    })
  })

  it("carries the flag-less collateral arrays through their shared schemas", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        requiredBatchOperatorCollateral: [
          { chainCode: 11, tokenCode: 22, minimumBond: 2_000_000 }
        ]
      })
    )
    expect(loaded.requiredBatchOperatorCollateral).toEqual([
      { chainCode: 11, tokenCode: 22, minimumBond: 2_000_000 }
    ])
  })

  it("codec-validates the out-of-shape signatureProvider.ssm", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: { awsSecretIdPattern: SecretIdPattern }
        }
      })
    )
    expect(loaded.signatureProvider?.type).toBe(SignatureProviderType.SSM)
    expect(loaded.signatureProvider?.ssm?.awsSecretIdPattern).toBe(
      SecretIdPattern
    )
  })

  it("codec-validates the out-of-shape signatureProvider.kms and carries the batchOperatorKeyPolicy leaf", () => {
    const loaded = loadClusterBuildOptionsFile(
      writeDocument({
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: { awsSecretIdPattern: SecretIdPattern },
          kms: { awsKeyAliasPattern: KmsAliasPattern, awsRegion: KmsRegion },
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
        }
      })
    )
    expect(loaded.signatureProvider).toEqual({
      type: SignatureProviderType.SSM,
      ssm: { awsSecretIdPattern: SecretIdPattern },
      // The document's kms block, codec-resolved: `keyTypes` defaulted to K1 + EM + ED.
      kms: ResolvedKmsOptions,
      batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
    })
  })

  it("rejects a malformed signatureProvider.kms and an unknown batchOperatorKeyPolicy", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({
          signatureProvider: { kms: { awsKeyAliasPattern: KmsAliasPattern } }
        })
      )
    ).toThrow()
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ signatureProvider: { batchOperatorKeyPolicy: "createAlways" } })
      )
    ).toThrow(/"signatureProvider\.batchOperatorKeyPolicy" must be one of/)
  })

  it("rejects an unknown option, naming its dotted path", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ bind: { kiod: { prot: 1 } } })
      )
    ).toThrow(/unknown option "bind\.kiod\.prot"/)
    expect(() =>
      loadClusterBuildOptionsFile(writeDocument({ nope: 1 }))
    ).toThrow(/unknown option "nope"/)
  })

  it("rejects a wrongly-typed leaf, naming its dotted path and the expected type", () => {
    expect(() =>
      loadClusterBuildOptionsFile(writeDocument({ epochDurationSec: "60" }))
    ).toThrow(/"epochDurationSec" must be a number/)
    expect(() =>
      loadClusterBuildOptionsFile(writeDocument({ force: {} }))
    ).toThrow(/"force" must be a boolean/)
  })

  it("rejects a value outside a choices-constrained leaf", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ signatureProvider: { type: "VAULT" } })
      )
    ).toThrow(/"signatureProvider\.type" must be one of/)
  })

  it("rejects a document read mode outside the plugin's choices", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ queryEngine: { readMode: NodeopReadMode.speculative } })
      )
    ).toThrow(/"queryEngine\.readMode" must be one of/)
  })

  it("rejects a string-typed query-engine limit", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({ queryEngine: { maxGroups: "100" } })
      )
    ).toThrow(/"queryEngine\.maxGroups" must be a number/)
  })

  it("rejects awsClusterNodeConfig, pointing at its own flag", () => {
    expect(() =>
      loadClusterBuildOptionsFile(
        writeDocument({
          awsClusterNodeConfig: { account: "dev", regions: ["us-east-1"] }
        })
      )
    ).toThrow(new RegExp(`--${AWSClusterNodeConfigFlag}`))
  })

  it("rejects a non-object document root and invalid JSON", () => {
    expect(() => loadClusterBuildOptionsFile(writeDocument([1, 2]))).toThrow(
      /document root must be a JSON object/
    )
    const badFile = Path.join(dir, "bad.json")
    Fs.writeFileSync(badFile, "{not json")
    expect(() => loadClusterBuildOptionsFile(badFile)).toThrow(
      /could not be read as JSON/
    )
  })

  it.each([
    "nodeCount",
    "batchOperatorCount",
    "underwriterCount",
    "apiCount",
    "adHocCount"
  ])(
    "rejects a non-integer, negative, or unsafe %s before the shape is built",
    key =>
      [1.5, -1, 2 ** 53].forEach(value =>
        expect(() =>
          loadClusterBuildOptionsFile(writeDocument({ [key]: value }))
        ).toThrow(new RegExp(`"${key}" must be a non-negative safe integer`))
      )
  )
})

describe("--aws-cluster-node-config", () => {
  let dir: string

  beforeEach(() => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "aws-node-config-"))
  })

  afterEach(() => {
    Fs.rmSync(dir, { recursive: true, force: true })
  })

  /** Write an `AWSClusterNodeConfig` document and return its path. */
  function writeNodeConfig(document: unknown): string {
    const file = Path.join(dir, "aws-cluster-node-config.json")
    Fs.writeFileSync(file, JSON.stringify(document))
    return file
  }

  it("returns null when the flag is absent", () => {
    expect(toAWSClusterNodeConfig({})).toBeNull()
  })

  it("deserializes the file through the shared AWSClusterNodeConfig codec", () => {
    const file = writeNodeConfig({
      account: AWSAccountName.dev,
      regions: ["us-east-1", "eu-west-1"]
    })
    const config = toAWSClusterNodeConfig({ [AWSClusterNodeConfigFlag]: file })
    expect(config?.account).toBe(AWSAccountName.dev)
    expect(config?.regions).toEqual(["us-east-1", "eu-west-1"])
    // schema default — the slot round-trips through JSON as an explicit null
    expect(config?.ssm).toBeNull()
  })

  it("throws on a malformed node config (no regions)", () => {
    const file = writeNodeConfig({ account: AWSAccountName.dev, regions: [] })
    expect(() =>
      toAWSClusterNodeConfig({ [AWSClusterNodeConfigFlag]: file })
    ).toThrow()
  })

  it("mergeAWSClusterNodeConfig fills options.awsClusterNodeConfig (no-op when absent)", () => {
    const file = writeNodeConfig({
      account: AWSAccountName.test,
      regions: ["us-east-1"]
    })
    expect(
      mergeAWSClusterNodeConfig({}, { [AWSClusterNodeConfigFlag]: file })
        .awsClusterNodeConfig?.account
    ).toBe(AWSAccountName.test)
    expect(
      mergeAWSClusterNodeConfig({}, {}).awsClusterNodeConfig
    ).toBeUndefined()
  })
})
