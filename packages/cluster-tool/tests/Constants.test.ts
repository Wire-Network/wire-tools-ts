import { OutpostChainCodename, OutpostChainCodenames } from "@wireio/cluster-tool-shared"
import { Constants, ProtocolTiming } from "@wireio/cluster-tool/Constants"

describe("Constants", () => {
  describe("BasisPoints", () => {
    it("is 10_000 basis points per whole — 1 bps = 1/10_000 — as a bigint", () => {
      expect(Constants.BasisPoints).toBe(10_000n)
      // 25 bps of 10_000 base units is exactly 25.
      expect((10_000n * 25n) / Constants.BasisPoints).toBe(25n)
    })
  })
  describe("LIQSOL_CODENAME", () => {
    it("is the codename the syndication scenario trades", () => {
      expect(Constants.LIQSOL_CODENAME).toBe("LIQSOL")
    })
  })
  describe("liqSymbol", () => {
    it("renders a liq token's shadow symbol at the liq-token precision", () => {
      expect(Constants.LIQ_TOKEN_PRECISION).toBe(9)
      expect(Constants.liqSymbol("LIQSOL")).toBe("9,LIQSOL")
      expect(Constants.liqSymbol("LIQETHP")).toBe("9,LIQETHP")
    })
  })
  describe("outpost chain codenames", () => {
    it("lists every outpost chain once, Ethereum first, under its sysio.chains code", () => {
      expect(OutpostChainCodenames).toEqual([
        Constants.ETHEREUM_CHAIN_CODENAME,
        Constants.SOLANA_CHAIN_CODENAME
      ])
      expect(Constants.ETHEREUM_CHAIN_CODENAME).toBe("ETHEREUM")
      expect(Constants.SOLANA_CHAIN_CODENAME).toBe("SOLANA")
    })

    it("aliases the shared enum rather than re-declaring it", () => {
      expect(Constants.OutpostChainCodename).toBe(OutpostChainCodename)
      expect(Constants.ETHEREUM_CHAIN_CODENAME).toBe(OutpostChainCodename.ETHEREUM)
      expect(Constants.SOLANA_CHAIN_CODENAME).toBe(OutpostChainCodename.SOLANA)
    })

    it("names the same chains the native and shadow liq pairs key by", () => {
      expect(Constants.NATIVE_TOKEN_PAIRS.map(([chain]) => chain)).toEqual([
        ...OutpostChainCodenames
      ])
      expect(Constants.SHADOW_LIQ_TOKEN_PAIRS.map(([chain]) => chain)).toEqual([
        ...OutpostChainCodenames
      ])
    })
  })
  describe("shadow liq pairs", () => {
    it("pairs each outpost chain with its liq token, Ethereum first", () => {
      expect(Constants.SHADOW_LIQ_TOKEN_PAIRS).toEqual([
        [Constants.ETHEREUM_CHAIN_CODENAME, "LIQETH"],
        [Constants.SOLANA_CHAIN_CODENAME, Constants.LIQSOL_CODENAME]
      ])
      expect([Constants.ETHEREUM_CHAIN_CODENAME, Constants.SOLANA_CHAIN_CODENAME]).toEqual([
        "ETHEREUM",
        "SOLANA"
      ])
    })

    it("names a chain's liq token, refusing a chain with none", () => {
      expect(Constants.liqTokenCode("SOLANA")).toBe("LIQSOL")
      expect(Constants.liqTokenCode("ETHEREUM")).toBe("LIQETH")
      expect(() => Constants.liqTokenCode("WIRE")).toThrow(/WIRE has no shadow liq token/)
    })

    it("names a liq token's pool pair code with the pair suffix", () => {
      expect(Constants.LIQ_POOL_PAIR_SUFFIX).toBe("P")
      expect(Constants.liqPoolPairCode("LIQSOL")).toBe("LIQSOLP")
      expect(Constants.liqSymbol(Constants.liqPoolPairCode("LIQETH"))).toBe("9,LIQETHP")
    })

    it("carries WIRE's nine-decimal precision", () => {
      expect(Constants.WIRE_PRECISION).toBe(9)
    })
  })
  describe("snapshot attestation", () => {
    it("requires f + 1 matching votes of the 21-finalizer set", () => {
      const faultyFinalizers = Math.floor((Constants.MAX_PRODUCERS - 1) / 3)
      expect(faultyFinalizers).toBe(6)
      expect(Constants.SNAPSHOT_ATTESTATION_MIN_PROVIDERS).toBe(faultyFinalizers + 1)
    })

    it("stays inside the range setsnpcfg accepts", () => {
      // `setsnpcfg` refuses 0, anything above `max_snap_providers` (30), and a zero spacing.
      expect(Constants.SNAPSHOT_ATTESTATION_MIN_PROVIDERS).toBeGreaterThan(0)
      expect(Constants.SNAPSHOT_ATTESTATION_MIN_PROVIDERS).toBeLessThanOrEqual(30)
      expect(Constants.SNAPSHOT_ATTESTATION_BLOCK_SPACING).toBeGreaterThan(0)
    })

    it("attests at the contract's default cadence", () => {
      expect(Constants.SNAPSHOT_ATTESTATION_BLOCK_SPACING).toBe(25_000)
    })
  })
  describe("nodeOwnerCommitment", () => {
    it("commits each tier's allocation times its owner cap: 341.5M WIRE at the defaults", () => {
      expect(Constants.nodeOwnerCommitment(Constants.EMISSION_CONFIG_DEFAULTS)).toBe(
        341_500_000n * 10n ** 9n
      )
      expect(
        Constants.nodeOwnerCommitment({
          ...Constants.EMISSION_CONFIG_DEFAULTS,
          t1_allocation: 1,
          t2_allocation: 0,
          t3_allocation: 0
        })
      ).toBe(BigInt(Constants.T1_MAX_NODE_OWNERS))
    })
  })

  describe("batchOperatorLabels", () => {
    it("lists the bootstrap batch-operator labels in index order", () => {
      expect(Constants.batchOperatorLabels(3)).toEqual([
        "batchop.a",
        "batchop.b",
        "batchop.c"
      ])
      expect(Constants.batchOperatorLabels(0)).toEqual([])
    })
  })
  describe("development keys", () => {
    it("derives a deterministic dev K1 public key (SYS-prefixed)", () => {
      expect(Constants.DEV_K1_PUBLIC_KEY).toMatch(/^SYS/)
      expect(Constants.DEV_K1_PRIVATE_KEY.length).toBeGreaterThan(0)
    })
    it("derives a deterministic dev BLS public key (PUB_BLS-prefixed)", () => {
      expect(Constants.DEV_BLS_PUBLIC_KEY).toMatch(/^PUB_BLS/)
      expect(Constants.DEV_BLS_PROOF_OF_POSSESSION.length).toBeGreaterThan(0)
    })
  })

  describe("operator-label generators", () => {
    it("names batch operators by letter and wraps at 26", () => {
      expect(Constants.batchOperatorLabel(0)).toBe("batchop.a")
      expect(Constants.batchOperatorLabel(1)).toBe("batchop.b")
      expect(Constants.batchOperatorLabel(26)).toBe("batchop.a")
    })
    it("BatchOperatorLabelPrefix is the prefix every generated batch-operator label carries", () => {
      expect(Constants.BatchOperatorLabelPrefix).toBe("batchop.")
      Constants.batchOperatorLabels(26).forEach(label =>
        expect(label.startsWith(Constants.BatchOperatorLabelPrefix)).toBe(true)
      )
    })
    it("isBatchOperatorLabel recognizes exactly the bootstrap batch-operator labels", () => {
      Constants.batchOperatorLabels(3).forEach(label =>
        expect(Constants.isBatchOperatorLabel(label)).toBe(true)
      )
      expect(Constants.isBatchOperatorLabel(Constants.underwriterLabel(0))).toBe(
        false
      )
      // A node name, a flow's handle, and a dot-less lookalike are not bootstrap batch operators.
      expect(Constants.isBatchOperatorLabel("node_00")).toBe(false)
      expect(Constants.isBatchOperatorLabel("depositoraaa")).toBe(false)
      expect(Constants.isBatchOperatorLabel("batchopaaaa")).toBe(false)
      expect(Constants.isBatchOperatorLabel("")).toBe(false)
    })
    it("names underwriters by letter", () => {
      expect(Constants.underwriterLabel(0)).toBe("uwrit.a")
      expect(Constants.underwriterLabel(1)).toBe("uwrit.b")
    })
  })

  describe("formatSignatureProvider", () => {
    it("produces the nodeop signature-provider spec", () => {
      expect(
        Constants.formatSignatureProvider("n", "wire", "wire", "PUB", "PVT")
      ).toBe("n,wire,wire,PUB,KEY:PVT")
    })
    it("devSignatureProvider embeds the dev K1 key", () => {
      expect(Constants.devSignatureProvider()).toContain(
        Constants.DEV_K1_PUBLIC_KEY
      )
    })
  })

  describe("account + contract sets", () => {
    it("lists the OPP system accounts", () => {
      expect(Constants.OPP_SYSTEM_ACCOUNTS).toContain("sysio.epoch")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).toContain("sysio.dclaim")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).not.toContain("sysio.councl")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).not.toContain("sysio.authex")
    })
    it("maps OPP contract paths", () => {
      expect(Constants.OPP_CONTRACT_PATHS["sysio.opreg"]).toBe(
        "contracts/sysio.opreg"
      )
      expect(Constants.SYSTEM_ACCOUNTS).toContain("sysio.councl")
      expect(Constants.OPP_CONTRACT_PATHS["sysio.councl"]).toBe(
        "contracts/sysio.councl"
      )
    })
    it("creates the underwriting, syndication and emergency-stop accounts", () => {
      expect(Constants.SYSTEM_ACCOUNTS).toEqual(
        expect.arrayContaining(["sysio.andon", "sysio.bond", "sysio.synd"])
      )
    })
    it("creates the kicker account, which is privileged rather than granted @sysio.code", () => {
      expect(Constants.SYSTEM_ACCOUNTS).toContain("sysio.kicker")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).not.toContain("sysio.kicker")
    })
    it("maps the underwriting, syndication and emergency-stop contract paths", () => {
      expect(Constants.OPP_CONTRACT_PATHS["sysio.andon"]).toBe("contracts/sysio.andon")
      expect(Constants.OPP_CONTRACT_PATHS["sysio.bond"]).toBe("contracts/sysio.bond")
      expect(Constants.OPP_CONTRACT_PATHS["sysio.synd"]).toBe("contracts/sysio.synd")
    })
    it("grants @sysio.code to sysio.bond and sysio.synd, never to sysio.andon (it sends no inline action)", () => {
      expect(Constants.OPP_SYSTEM_ACCOUNTS).toContain("sysio.bond")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).toContain("sysio.synd")
      expect(Constants.OPP_SYSTEM_ACCOUNTS).not.toContain("sysio.andon")
    })
    it("names a panic account outside the sysio.* system namespace", () => {
      expect(Constants.PANIC_ACCOUNT).toBe("andon.panic")
      expect(Constants.SYSTEM_ACCOUNTS).not.toContain(Constants.PANIC_ACCOUNT)
    })
    it("names a judge account outside the sysio.* system namespace", () => {
      expect(Constants.JUDGE_ACCOUNT).toBe("bond.judge")
      expect(Constants.SYSTEM_ACCOUNTS).not.toContain(Constants.JUDGE_ACCOUNT)
    })
    it("derives one reserved name prefix per delegate account, none of them a sysio.* or system account", () => {
      expect([...Constants.DELEGATE_ACCOUNTS]).toEqual(["andon.panic", "bond.judge"])
      expect(Constants.DELEGATE_NAME_PREFIXES).toEqual(["andon", "bond"])
      Constants.DELEGATE_NAME_PREFIXES.forEach(prefix => {
        expect(prefix).not.toContain(Constants.ACCOUNT_NAME_SEPARATOR)
        expect(Constants.SYSTEM_ACCOUNTS).not.toContain(prefix)
      })
    })
    it("refuses a delegate account with no name prefix, whose reservation would take its own name", () => {
      expect(Constants.delegateNamePrefix("bond.judge")).toBe("bond")
      expect(() => Constants.delegateNamePrefix("judge")).toThrow(/must sit under a name prefix/)
      expect(() => Constants.delegateNamePrefix(".judge")).toThrow(/must sit under a name prefix/)
    })
    it("creates both governance authorities as system accounts", () => {
      expect([...Constants.GOVERNANCE_AUTHORITY_ACCOUNTS]).toEqual([
        "sysio.nodes",
        "sysio.cncl"
      ])
      expect(Constants.SYSTEM_ACCOUNTS).toEqual(
        expect.arrayContaining([...Constants.GOVERNANCE_AUTHORITY_ACCOUNTS])
      )
      // Neither sends an inline action: sysio.councl writes them.
      Constants.GOVERNANCE_AUTHORITY_ACCOUNTS.forEach(account =>
        expect(Constants.OPP_SYSTEM_ACCOUNTS).not.toContain(account)
      )
    })
    it("recognizes exactly the governance authorities", () => {
      Constants.GOVERNANCE_AUTHORITY_ACCOUNTS.forEach(account =>
        expect(Constants.isGovernanceAuthorityAccount(account)).toBe(true)
      )
      ;["sysio", "sysio.councl", Constants.NULL_ACCOUNT, "sysio.node"].forEach(account =>
        expect(Constants.isGovernanceAuthorityAccount(account)).toBe(false)
      )
    })
    it("keeps the genesis accounts out of the bootstrap-created set", () => {
      expect(Constants.NULL_ACCOUNT).toBe("sysio.null")
      expect(Constants.PRODUCERS_ACCOUNT).toBe("sysio.prods")
      expect(Constants.SYSTEM_ACCOUNTS).not.toContain(Constants.NULL_ACCOUNT)
      expect(Constants.SYSTEM_ACCOUNTS).not.toContain(Constants.PRODUCERS_ACCOUNT)
    })
  })

  describe("governance authority RAM", () => {
    it("adds 640 bytes: 21 member entries of 32 bytes less the placeholder entry", () => {
      expect(Constants.GOVERNANCE_AUTHORITY_RAM_BYTES).toBe(640)
      expect(Constants.GOVERNANCE_AUTHORITY_RAM_BYTES).toBe(
        (Constants.T1_MAX_NODE_OWNERS -
          Constants.GOVERNANCE_AUTHORITY_PLACEHOLDER_ENTRIES) *
          Constants.GOVERNANCE_AUTHORITY_MEMBER_RAM_BYTES
      )
    })
  })

  describe("plugin sets", () => {
    // SHARED-25 AC#4: trace_api's presence is role-gated
    // (`NodeConfig.runsTraceApiPlugin`), like producer_api and the query
    // engine; `TRACE_API_PLUGIN` is the one spelling every surface reads. It
    // cannot ride the unconditional producer set — an entry here would re-arm
    // it on the production-shaped external tree's producer / bios nodes.
    it("keeps trace_api OUT of PRODUCER_PLUGINS", () => {
      expect([...Constants.PRODUCER_PLUGINS]).toEqual([
        "sysio::producer_plugin",
        "sysio::producer_api_plugin"
      ])
      expect([...Constants.PRODUCER_PLUGINS]).not.toContain(
        Constants.TRACE_API_PLUGIN
      )
    })

    it("carries the ONE trace-api plugin spelling both surfaces read", () => {
      expect(Constants.TRACE_API_PLUGIN).toBe("sysio::trace_api_plugin")
    })

    it("carries ONE spelling of each base plugin, and COMPOSES BASE_PLUGINS from them", () => {
      // The individual constants exist so a standalone artifact (the API node's
      // config.ini) can name the two it wants WITHOUT spreading BASE_PLUGINS —
      // otherwise a future cluster-wide base plugin would silently land in a
      // file the API-node baseline governs. The composition keeps the cluster
      // set byte-identical, so nothing is re-spelled to buy that.
      expect(Constants.NET_PLUGIN).toBe("sysio::net_plugin")
      expect(Constants.CHAIN_API_PLUGIN).toBe("sysio::chain_api_plugin")
      expect([...Constants.BASE_PLUGINS]).toEqual([
        Constants.NET_PLUGIN,
        Constants.CHAIN_API_PLUGIN
      ])
      expect([...Constants.BASE_PLUGINS]).toEqual([
        "sysio::net_plugin",
        "sysio::chain_api_plugin"
      ])
    })

    it("carries the ONE chain-state DB size option spelling (SHARED-31)", () => {
      // Consumed bare as an ini key + a yargs flag name, and as `--${…}` in the
      // nodeop argv — three surfaces, one string.
      expect(Constants.CHAIN_STATE_DB_SIZE_MB_OPTION).toBe(
        "chain-state-db-size-mb"
      )
      expect(Constants.CHAIN_STATE_DB_SIZE_MB_OPTION.startsWith("--")).toBe(
        false
      )
    })

    it("keeps producer_api in the unconditional producer set", () => {
      // Only trace_api moved out — producer_api stays role-gated but
      // deployment-blind (the bios/producer argv emits it on every cluster).
      expect([...Constants.PRODUCER_PLUGINS]).toContain(
        "sysio::producer_api_plugin"
      )
    })

    it("carries the ONE producer-api plugin spelling both surfaces read", () => {
      expect(Constants.PRODUCER_API_PLUGIN).toBe("sysio::producer_api_plugin")
    })

    it("carries the ONE query-engine plugin spelling, outside every unconditional set", () => {
      // The query engine is role-gated (API nodes only), so neither the base
      // set every node loads nor the producer set may carry it.
      expect(Constants.QUERY_ENGINE_PLUGIN).toBe("sysio::query_engine_plugin")
      expect([...Constants.BASE_PLUGINS]).not.toContain(
        Constants.QUERY_ENGINE_PLUGIN
      )
      expect([...Constants.PRODUCER_PLUGINS]).not.toContain(
        Constants.QUERY_ENGINE_PLUGIN
      )
    })

    it("carries the ONE read-mode option spelling (bare — an ini key and a --flag stem)", () => {
      expect(Constants.READ_MODE_OPTION).toBe("read-mode")
      expect(Constants.READ_MODE_OPTION.startsWith("--")).toBe(false)
    })

    it("spells the twelve query-* limit options in the plugin's own order, one per unique member", () => {
      // Independent oracle for the spellings every surface reads off this table.
      expect(
        Constants.QUERY_ENGINE_LIMIT_OPTIONS.map(({ option }) => option)
      ).toEqual([
        "query-worker-threads",
        "query-max-in-flight",
        "query-max-query-bytes",
        "query-timeout-ms",
        "query-max-capture-ms",
        "query-max-abi-bytes",
        "query-max-scan-rows",
        "query-max-raw-bytes",
        "query-max-memory-bytes",
        "query-max-groups",
        "query-max-result-rows",
        "query-max-response-bytes"
      ])
      const members = Constants.QUERY_ENGINE_LIMIT_OPTIONS.map(
        ({ member }) => member
      )
      expect(new Set(members).size).toBe(members.length)
    })
  })

  describe("NODEOP_EXTRA_ARGS", () => {
    // SHARED-25: the ini these feed is read via `--config-dir` on BOTH launch
    // forms, so only PHASE-INDEPENDENT values may live here. The three deadline
    // knobs are phase- and role-dependent and belong solely to NodeopProcess's
    // companion constants — an entry here would resurrect a value the
    // post-bootstrap argv deliberately omits.
    it("carries exactly the phase-independent extras", () => {
      expect(Object.keys(Constants.NODEOP_EXTRA_ARGS).sort()).toEqual([
        "connectionCleanupPeriod",
        "voteThreads"
      ])
    })

    it("carries NO deadline knobs", () => {
      expect(Constants.NODEOP_EXTRA_ARGS).not.toHaveProperty(
        "maxTransactionTime"
      )
      expect(Constants.NODEOP_EXTRA_ARGS).not.toHaveProperty(
        "abiSerializerMaxTimeMs"
      )
      expect(Constants.NODEOP_EXTRA_ARGS).not.toHaveProperty(
        "httpMaxResponseTimeMs"
      )
    })
  })

  describe("EMISSION_CONFIG_DEFAULTS", () => {
    it("keeps the category split under 10000 bps", () => {
      const c = Constants.EMISSION_CONFIG_DEFAULTS
      expect(c.compute_bps + c.capex_bps + c.governance_bps).toBeLessThanOrEqual(
        10_000
      )
      expect(c.producer_bps + c.batch_op_bps).toBe(10_000)
    })

    it("reserves a standby retainer slice of the producer pool, inside the pool", () => {
      // 8% keeps the economics where the weight-based model left them (28 of 343 weight units
      // at full attendance); the contract rejects anything over the whole pool.
      const c = Constants.EMISSION_CONFIG_DEFAULTS
      expect(c.standby_bps).toBe(800)
      expect(c.standby_bps).toBeLessThanOrEqual(10_000)
    })
  })

  describe("EMISSION_CONFIG_DEFAULTS", () => {
    // Tier caps are TN_MAX_NODE_OWNERS in wire-sysio
    // contracts/sysio.system/include/sysio.system/emissions.hpp.
    const T1Cap = 21
    const T2Cap = 84
    const T3Cap = 1000

    it("issues 1,000,000,000 WIRE at 9 decimals", () => {
      expect(Constants.WIRE_SUPPLY).toBe(1_000_000_000_000_000_000n)
    })

    it("sets tier allocations PER OWNER, not per tier", () => {
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t1_allocation).toBe(7_500_000_000_000_000)
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t2_allocation).toBe(1_000_000_000_000_000)
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t3_allocation).toBe(100_000_000_000_000)
    })

    it("commits 341,500,000 WIRE at tier caps, inside the WIRE supply", () => {
      const { t1_allocation, t2_allocation, t3_allocation } =
        Constants.EMISSION_CONFIG_DEFAULTS
      const committed =
        t1_allocation * T1Cap + t2_allocation * T2Cap + t3_allocation * T3Cap
      expect(committed).toBe(341_500_000_000_000_000)
      expect(BigInt(committed)).toBeLessThan(Constants.WIRE_SUPPLY)
    })

    it("vests over 12 / 24 / 36 months on a 30-day month", () => {
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t1_duration).toBe(31_104_000)
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t2_duration).toBe(62_208_000)
      expect(Constants.EMISSION_CONFIG_DEFAULTS.t3_duration).toBe(93_312_000)
    })
  })
})

describe("ProtocolTiming", () => {
  it("pins each envelope class to its top value", () => {
    expect(ProtocolTiming.EpochExtensionMaxSec).toBe(30)
    expect(ProtocolTiming.CollateralVerifyBudgetMs).toBe(360_000)
    expect(ProtocolTiming.SingleHopBudgetMs).toBe(420_000)
    expect(ProtocolTiming.DoubleHopBudgetMs).toBe(840_000)
    expect(ProtocolTiming.PollDeadlineBufferMs).toBe(30_000)
  })

  it("orders the classes: collateral < single hop < double hop = 2x single", () => {
    expect(ProtocolTiming.CollateralVerifyBudgetMs).toBeLessThan(
      ProtocolTiming.SingleHopBudgetMs
    )
    expect(ProtocolTiming.DoubleHopBudgetMs).toBe(
      2 * ProtocolTiming.SingleHopBudgetMs
    )
  })

  it("effectiveEpochSec adds the max delivery extension", () => {
    expect(ProtocolTiming.effectiveEpochSec(60)).toBe(90)
    expect(ProtocolTiming.effectiveEpochSec(300)).toBe(330)
  })

  it("effectiveSlowerEpochSec extends whichever clock is slower", () => {
    expect(ProtocolTiming.effectiveSlowerEpochSec(60, 60)).toBe(90)
    expect(ProtocolTiming.effectiveSlowerEpochSec(60, 360)).toBe(390)
    expect(ProtocolTiming.effectiveSlowerEpochSec(300, 60)).toBe(330)
  })

  it("slowestOutpostEpochSec picks the slowest outpost chain's consensus epoch", () => {
    expect(
      ProtocolTiming.slowestOutpostEpochSec({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 60,
        [Constants.SOLANA_CHAIN_CODENAME]: 150
      })
    ).toBe(150)
    expect(
      ProtocolTiming.slowestOutpostEpochSec({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 300,
        [Constants.SOLANA_CHAIN_CODENAME]: 60
      })
    ).toBe(300)
    expect(
      ProtocolTiming.slowestOutpostEpochSec({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 90,
        [Constants.SOLANA_CHAIN_CODENAME]: 90
      })
    ).toBe(90)
  })

  it("effectiveEpochsMs spans N extension-inclusive epochs of one clock", () => {
    expect(ProtocolTiming.effectiveEpochsMs(60, 3)).toBe(3 * (60 + ProtocolTiming.EpochExtensionMaxSec) * 1_000)
    expect(ProtocolTiming.effectiveEpochsMs(150, 1)).toBe(
      ProtocolTiming.effectiveEpochSec(150) * ProtocolTiming.MsPerSecond
    )
    expect(ProtocolTiming.effectiveEpochsMs(60, 0)).toBe(0)
  })

  describe("epochAdvanceBudgetMs", () => {
    it("pins the OPP circulation restart floor at four minutes", () => {
      expect(ProtocolTiming.OppCirculationRestartMs).toBe(240_000)
    })

    it("spans EpochVerifyEpochCount effective epochs of a chain long enough to clear the floor", () => {
      ;[60, 150, 300].forEach(epochDurationSec =>
        expect(ProtocolTiming.epochAdvanceBudgetMs(epochDurationSec)).toBe(
          ProtocolTiming.effectiveEpochsMs(epochDurationSec, ProtocolTiming.EpochVerifyEpochCount)
        )
      )
    })

    it("never drops below the OPP circulation restart for a short epoch", () => {
      // The 30 s Solana default: 3 × 60 s = 180 s of epochs, under the restart a first close can need.
      expect(
        ProtocolTiming.effectiveEpochsMs(30, ProtocolTiming.EpochVerifyEpochCount)
      ).toBeLessThan(ProtocolTiming.OppCirculationRestartMs)
      ;[10, 15, 30, 49].forEach(epochDurationSec =>
        expect(ProtocolTiming.epochAdvanceBudgetMs(epochDurationSec)).toBe(
          ProtocolTiming.OppCirculationRestartMs
        )
      )
    })

    it("meets the floor exactly where the epochs reach it", () => {
      // 3 × (50 + 30) s = 240 s.
      expect(ProtocolTiming.epochAdvanceBudgetMs(50)).toBe(ProtocolTiming.OppCirculationRestartMs)
      expect(ProtocolTiming.epochAdvanceBudgetMs(51)).toBeGreaterThan(ProtocolTiming.OppCirculationRestartMs)
    })
  })

  it("pollStepOptions sits the Step's ceiling one poll buffer above the poll", () => {
    expect(ProtocolTiming.pollStepOptions(90_000)).toEqual({
      timeoutMs: 90_000 + ProtocolTiming.PollDeadlineBufferMs
    })
    expect(ProtocolTiming.pollStepOptions(0).timeoutMs).toBe(ProtocolTiming.PollDeadlineBufferMs)
  })

  describe("irreversibilityBudgetMs", () => {
    it("pins the two constants the budget is built from", () => {
      expect(ProtocolTiming.IrreversibilityBaseMs).toBe(60_000)
      expect(ProtocolTiming.IrreversibilityPerFinalizerMs).toBe(6_000)
    })

    it("is the floor plus one increment per finalizer", () => {
      expect(ProtocolTiming.irreversibilityBudgetMs(1)).toBe(66_000)
      expect(ProtocolTiming.irreversibilityBudgetMs(3)).toBe(78_000)
      expect(ProtocolTiming.irreversibilityBudgetMs(21)).toBe(186_000)
    })

    // The budget exists because a flat 60s failed `create-acct` on 2026-08-04
    // against a MEASURED 49.4s irreversibility at 21 finalizers. If this margin
    // ever drops back toward 1x, the timeout it was written to prevent is armed
    // again — so the relationship is pinned, not just the arithmetic.
    it("clears the measured 21-finalizer latency with real margin", () => {
      const measuredMs = 49_400,
        budget = ProtocolTiming.irreversibilityBudgetMs(21)
      expect(budget).toBeGreaterThan(measuredMs * 3)
    })

    it("keeps small dev/flow topologies near the previous flat budget", () => {
      // Every flow bootstraps a handful of finalizers; the floor must not make
      // those runs materially slower to fail than the 60s they used to get.
      ;[1, 2, 3].forEach(count =>
        expect(ProtocolTiming.irreversibilityBudgetMs(count)).toBeLessThanOrEqual(
          80_000
        )
      )
    })

    it("never returns less than the single-finalizer budget", () => {
      // 0 is reachable: `WireClientConfig.finalizerCount` is optional and
      // `withFinality` passes `?? 0`, so the floor is load-bearing, not defensive.
      const floor = ProtocolTiming.irreversibilityBudgetMs(1)
      expect(ProtocolTiming.irreversibilityBudgetMs(0)).toBe(floor)
      expect(ProtocolTiming.irreversibilityBudgetMs(-5)).toBe(floor)
    })

    it("grows monotonically with the finalizer set", () => {
      const budgets = [1, 5, 9, 21, 43].map(
        ProtocolTiming.irreversibilityBudgetMs
      )
      budgets.slice(1).forEach((budget, index) => {
        expect(budget).toBeGreaterThan(budgets[index])
      })
    })
  })
})

describe("Constants — schedule bounds", () => {
  it("pins the contract's min_schedule_size floor, below the producer cap", () => {
    expect(Constants.MIN_SCHEDULE_SIZE).toBe(4)
    expect(Constants.MIN_SCHEDULE_SIZE).toBeLessThan(Constants.MAX_PRODUCERS)
  })
})

describe("ProtocolTiming — producer rounds + outpost writes", () => {
  it("pins the chain's slot + round constants and the outpost write ceiling", () => {
    expect(ProtocolTiming.BlockIntervalMs).toBe(500)
    expect(ProtocolTiming.ProducerRepetitions).toBe(12)
    expect(ProtocolTiming.OutpostWriteBudgetMs).toBe(60_000)
  })

  it("pins the ranked-schedule rebuild throttle: 120 slots of the block interval", () => {
    expect(ProtocolTiming.ScheduleRebuildIntervalMs).toBe(
      120 * ProtocolTiming.BlockIntervalMs
    )
  })

  it("producerRotationMs is one full round-robin: every scheduled producer's 12 half-second slots", () => {
    expect(ProtocolTiming.producerRotationMs(1)).toBe(6_000)
    expect(ProtocolTiming.producerRotationMs(6)).toBe(36_000)
    expect(ProtocolTiming.producerRotationMs(21)).toBe(126_000)
  })

  it("grows linearly with the schedule — topology-derived, never concurrency-derived", () => {
    const [one, two, three] = [1, 2, 3].map(ProtocolTiming.producerRotationMs)
    expect(two - one).toBe(one)
    expect(three - two).toBe(one)
  })

  it("keeps the outpost write ceiling a local-operation budget, under every protocol hop", () => {
    expect(ProtocolTiming.OutpostWriteBudgetMs).toBeLessThan(
      ProtocolTiming.CollateralVerifyBudgetMs
    )
  })
})

describe("ProtocolTiming — the syndication challenge window", () => {
  it("is one default 60 s epoch", () => {
    expect(ProtocolTiming.SyndicationChallengeWindowSec).toBe(60)
  })

  it("is never 0, which sysio.synd::setconfig refuses", () => {
    expect(ProtocolTiming.SyndicationChallengeWindowSec).toBeGreaterThan(0)
  })
})
