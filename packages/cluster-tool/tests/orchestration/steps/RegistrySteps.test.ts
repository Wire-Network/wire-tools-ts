import { createUniformOutpostEpochDurations } from "@wireio/cluster-tool-shared"
import {
  ClusterBuild,
  ClusterBuildContext,
  ClusterBuildPhase,
  Steps
} from "@wireio/cluster-tool/orchestration"
import { getLogger } from "@wireio/cluster-tool/logging"
import { Report } from "@wireio/cluster-tool/report"
import { Constants, ProtocolTiming } from "@wireio/cluster-tool/Constants"
import { fixtureConfig } from "../../config/clusterConfigFixture.js"

/** A fresh build root (a `ClusterBuildParent`) for the reserve phase to register on. */
function newBuild(): ClusterBuild {
  return ClusterBuild.forContext(
    new ClusterBuildContext(fixtureConfig(), getLogger("registry-test"))
  )
}

describe("Steps.registry", () => {
  it("seedRegistry builds an input-less step with a runner", () => {
    const step = Steps.registry.planSeedRegistry(
      Report.Actor.Sysio,
      "seed-registry",
      "register chains + tokens + chain-tokens",
      {}
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input).toBeNull()
    expect(typeof step.runner).toBe("function")
  })

  describe("planShadowLiqTokens", () => {
    const LiqethCode = "LIQETH"
    const SolanaCode = "SOLANA"

    it("returns a Phase of one Sysio create step per liq token", () => {
      const phase = Steps.registry.planShadowLiqTokens(
        newBuild(),
        "ShadowLiqTokens",
        "open the shadow symbols",
        {}
      )
      expect(phase).toBeInstanceOf(ClusterBuildPhase)
      expect(phase.steps).toHaveLength(2)
      expect(phase.steps.every(step => step.actor === Report.Actor.Sysio)).toBe(
        true
      )
      expect(phase.steps.map(step => step.name)).toEqual([
        "create-shadow-liqeth",
        "create-shadow-liqsol"
      ])
      phase.steps.forEach(step => {
        expect(step.input.kind).toBe("LiqContractSteps.CreateInput")
      })
    })

    it("opens each shadow at the liq precision, bound to its own chain and token", () => {
      const rows = Steps.registry.ShadowLiqTokenRegistrations
      expect(rows).toHaveLength(2)
      const liqeth = rows.find(row => row.token_code === LiqethCode)
      expect(liqeth?.sym).toBe("9,LIQETH")
      expect(liqeth?.chain_code).toBe("ETHEREUM")
      const liqsol = rows.find(row => row.chain_code === SolanaCode)
      expect(liqsol?.sym).toBe("9,LIQSOL")
      expect(liqsol?.token_code).toBe("LIQSOL")
    })
  })

  describe("planMockLiqPools", () => {
    const LiqsolCode = "LIQSOL"
    // The dev-config seeds; the horizon and fee are the dev cluster's own, and the
    // clip cap is the fee, the widest sysio.swap::setyield accepts.
    const PoolSeed = 10_000_000_000
    const PoolFee = 500
    const HorizonSec = 30
    const DepthCapBps = 500
    const ClipFloor = 1000

    it("returns a Phase of one Sysio regliqpool step per shadow", () => {
      const phase = Steps.registry.planMockLiqPools(
        newBuild(),
        "MockLiqPools",
        "seed the mock yield pools",
        {}
      )
      expect(phase).toBeInstanceOf(ClusterBuildPhase)
      expect(phase.steps).toHaveLength(2)
      expect(phase.steps.every(step => step.actor === Report.Actor.Sysio)).toBe(
        true
      )
      expect(phase.steps.map(step => step.name)).toEqual([
        "seed-liq-pool-ethereum-liqeth",
        "seed-liq-pool-solana-liqsol"
      ])
      phase.steps.forEach(step => {
        expect(step.input.kind).toBe("LiqContractSteps.RegliqpoolInput")
      })
    })

    it("seeds only the registrations it is given", () => {
      const liqsol = Steps.registry.MockLiqPoolRegistrations.filter(
          row => row.token_code === LiqsolCode
        ),
        phase = Steps.registry.planMockLiqPools(
          newBuild(),
          "MockLiqPools",
          "seed the mock yield pools",
          {},
          liqsol
        )
      expect(phase.steps.map(step => [step.name, step.input])).toEqual([
        [
          "seed-liq-pool-solana-liqsol",
          { kind: "LiqContractSteps.RegliqpoolInput", data: liqsol[0] }
        ]
      ])
    })

    it("names each pair token after its shadow, seeds both legs equally, and caps each clip at the fee", () => {
      const rows = Steps.registry.MockLiqPoolRegistrations
      expect(rows).toHaveLength(2)
      const liqsol = rows.find(row => row.token_code === LiqsolCode)
      expect(liqsol?.pair_symbol).toBe("9,LIQSOLP")
      expect(liqsol?.chain_code).toBe("SOLANA")
      expect(liqsol?.initial_chain_amount).toBe(PoolSeed)
      expect(liqsol?.initial_wire_amount).toBe(PoolSeed)
      expect(liqsol?.fee).toBe(PoolFee)
      expect(liqsol?.locked_shares).toBe(0)
      expect(liqsol?.conversion_horizon_sec).toBe(HorizonSec)
      expect(liqsol?.depth_cap_bps).toBe(DepthCapBps)
      rows.forEach(row => expect(row.depth_cap_bps).toBeLessThanOrEqual(row.fee))
      expect(liqsol?.clip_floor).toBe(ClipFloor)
      expect(rows.find(row => row.pair_symbol === "9,LIQETHP")).toBeDefined()
    })
  })

  describe("planKicker", () => {
    it("deploys sysio.kicker through setsyscode, reads its privilege back, then configures it", () => {
      const phase = Steps.registry.planKicker(
        newBuild(),
        "Kicker",
        "deploy and configure the kicker",
        {}
      )
      expect(phase).toBeInstanceOf(ClusterBuildPhase)
      expect(phase.steps.map(step => step.name)).toEqual([
        "deploy-kicker",
        "verify-kicker-privileged",
        "configure-kicker"
      ])
      expect(phase.steps.every(step => step.actor === Report.Actor.Sysio)).toBe(true)
      const [deploy, privileged, configure] = phase.steps
      expect(deploy.input).toEqual(
        expect.objectContaining({
          kind: "ContractSteps.DeployInput",
          contract: "kicker",
          mode: Steps.contract.DeployMode.system
        })
      )
      expect(privileged.input).toEqual({
        kind: "ContractSteps.VerifyPrivilegedInput",
        account: "sysio.kicker"
      })
      expect(configure.input).toEqual({
        kind: "KickerContractSteps.SetconfigInput",
        data: Steps.registry.KickerConfiguration
      })
    })

    it("configures a one-million-WIRE budget, a one-minute minimum interval and the contract's 50 % spot guard", () => {
      expect(Steps.registry.KickerConfiguration).toEqual({
        cfg: {
          budget_remaining: 1_000_000_000_000_000,
          min_interval_sec: 60,
          twap_window_sec: 86_400,
          max_spot_deviation_bps: 5_000
        }
      })
    })
  })

  describe("planKickerPools", () => {
    it("adds one pool per shadow at the contract defaults: 200 bps, one-WIRE minimum, 1,000-WIRE daily ceiling", () => {
      expect(Steps.registry.KickerPoolRegistrations).toEqual([
        { sym: "LIQETH", rate_bps: 200, min_gift: 1_000_000_000, max_gift_per_day: 1_000_000_000_000 },
        { sym: "LIQSOL", rate_bps: 200, min_gift: 1_000_000_000, max_gift_per_day: 1_000_000_000_000 }
      ])
    })

    it("returns a Phase of one Sysio addpool step per shadow", () => {
      const phase = Steps.registry.planKickerPools(
        newBuild(),
        "KickerPools",
        "start each token's accrual",
        {}
      )
      expect(phase).toBeInstanceOf(ClusterBuildPhase)
      expect(phase.steps.map(step => step.name)).toEqual([
        "add-kicker-pool-liqeth",
        "add-kicker-pool-liqsol"
      ])
      phase.steps.forEach((step, index) => {
        expect(step.actor).toBe(Report.Actor.Sysio)
        expect(step.input).toEqual({
          kind: "KickerContractSteps.AddpoolInput",
          data: Steps.registry.KickerPoolRegistrations[index]
        })
      })
    })
  })
})

describe("Steps.registry — underwriting and syndication configuration", () => {
  /** The consensus epoch duration the registration tests size the refill for (s). */
  const EpochDurationSec = 60

  describe("syndicationRefillPerSecond", () => {
    it("refills one bucket per consensus epoch: about 16,667 tokens a second at 60 s", () => {
      expect(Steps.registry.syndicationRefillPerSecond(60)).toBe(16_666_666_666_667)
      expect(Steps.registry.syndicationRefillPerSecond(300)).toBe(3_333_333_333_334)
    })

    it("rounds up, so one epoch of elapsed seconds restores a whole emptied bucket", () => {
      ;[60, 300, 7].forEach(epochDurationSec => {
        const refill = Steps.registry.syndicationRefillPerSecond(epochDurationSec)
        expect(refill * epochDurationSec).toBeGreaterThanOrEqual(
          Steps.registry.SyndicationBucketSize
        )
        expect((refill - 1) * epochDurationSec).toBeLessThan(
          Steps.registry.SyndicationBucketSize
        )
      })
    })

    it("is exact when the epoch divides the bucket", () => {
      expect(Steps.registry.syndicationRefillPerSecond(100)).toBe(
        Steps.registry.SyndicationBucketSize / 100
      )
    })
  })

  describe("syndicationConfigRegistrations", () => {
    const rows = Steps.registry.syndicationConfigRegistrations(
        createUniformOutpostEpochDurations(EpochDurationSec),
        ProtocolTiming.SyndicationChallengeWindowSec
      )

    it("configures every shadow pair: ETHEREUM/LIQETH and SOLANA/LIQSOL", () => {
      expect(rows.map(row => [row.chain_code, row.token_code])).toEqual([
        ["ETHEREUM", "LIQETH"],
        ["SOLANA", "LIQSOL"]
      ])
    })

    it("charges no syndication fee and posts no bounty", () => {
      rows.forEach(row => {
        expect(row.synd_fee_bps).toBe(Steps.registry.SyndicationFeeBps)
        expect(row.synd_fee_bps).toBe(0)
        expect(row.bounty).toBe(0)
      })
    })

    it("charges 5 bps plus the pair flat fee for both legs of gas", () => {
      expect(Steps.registry.DesyndicationFeeBps).toBe(5)
      rows.forEach(row => {
        expect(row.desynd_fee_bps).toBe(Steps.registry.DesyndicationFeeBps)
        expect(row.desynd_fee_bps).toBe(5)
      })
    })

    /** Validator slashing is tolerated for LIQETH; other shadow tokens keep strict backing. */
    it("configures a 1% shortfall allowance for LIQETH and zero for LIQSOL", () => {
      const onePercentBps = 100
      expect(Steps.registry.LiqEthCustodyShortfallBps).toBe(onePercentBps)
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            token_code: "LIQETH",
            custody_shortfall_bps: onePercentBps
          }),
          expect.objectContaining({
            token_code: "LIQSOL",
            custody_shortfall_bps: 0
          })
        ])
      )
    })

    it("sets both buckets far above any flow's amount, refilling per second one burst each consensus epoch", () => {
      const refill = Steps.registry.syndicationRefillPerSecond(EpochDurationSec)
      rows.forEach(row => {
        expect(row.synd_burst).toBe(Steps.registry.SyndicationBucketSize)
        expect(row.synd_refill).toBe(refill)
        expect(row.desynd_burst).toBe(Steps.registry.SyndicationBucketSize)
        expect(row.desynd_refill).toBe(refill)
        expect(Number(row.synd_burst)).toBeGreaterThan(0)
        // The contract adds the refill once per second: it must not restore a burst in one.
        expect(Number(row.synd_refill)).toBeLessThan(Number(row.synd_burst))
      })
    })

    it("sizes each pair's refill from its own chain's consensus epoch duration", () => {
      const perChain = Steps.registry.syndicationConfigRegistrations(
        {
          ...createUniformOutpostEpochDurations(EpochDurationSec),
          [Constants.SOLANA_CHAIN_CODENAME]: 300
        },
        ProtocolTiming.SyndicationChallengeWindowSec
      )
      perChain.forEach(row => {
        const refill = Steps.registry.syndicationRefillPerSecond(
          row.chain_code === Constants.SOLANA_CHAIN_CODENAME ? 300 : EpochDurationSec
        )
        expect(row.synd_refill).toBe(refill)
        expect(row.desynd_refill).toBe(refill)
      })
    })

    it("sizes the refill from the epoch duration it is given", () => {
      Steps.registry
        .syndicationConfigRegistrations(
          createUniformOutpostEpochDurations(300),
          ProtocolTiming.SyndicationChallengeWindowSec
        )
        .forEach(row => {
          expect(row.synd_refill).toBe(3_333_333_333_334)
          expect(row.desynd_refill).toBe(3_333_333_333_334)
        })
    })

    it("writes the challenge window it is given", () => {
      Steps.registry
        .syndicationConfigRegistrations(
          createUniformOutpostEpochDurations(EpochDurationSec),
          900
        )
        .forEach(row => expect(row.window_sec).toBe(900))
    })

    it("pins pair-specific flat fees below the gross minimum", () => {
      expect(rows.map(row => [row.desynd_fee_flat, row.min_desyndicate])).toEqual([
        [5_000_000, 100_000_000],
        [100_000, 50_000_000]
      ])
      rows.forEach(row =>
        expect(Number(row.desynd_fee_flat)).toBeLessThan(Number(row.min_desyndicate))
      )
    })

    it("takes the challenge window from ProtocolTiming and a non-zero challenge charge", () => {
      rows.forEach(row => {
        expect(row.window_sec).toBe(
          ProtocolTiming.SyndicationChallengeWindowSec
        )
        expect(Number(row.challenge_extra)).toBeGreaterThan(0)
      })
    })

    it("keeps every amount within an asset's range", () => {
      const AssetAmountMax = 2n ** 62n - 1n
      rows.forEach(row => {
        ;[
          row.synd_burst,
          row.synd_refill,
          row.desynd_burst,
          row.desynd_refill,
          row.challenge_extra
        ].forEach(amount =>
          expect(BigInt(amount)).toBeLessThanOrEqual(AssetAmountMax)
        )
      })
    })
  })

  describe("planSyndicationConfig", () => {
    const phase = Steps.registry.planSyndicationConfig(
      newBuild(),
      "SyndicationConfig",
      "configure sysio.bond + sysio.synd",
      {},
      createUniformOutpostEpochDurations(EpochDurationSec),
      ProtocolTiming.SyndicationChallengeWindowSec
    )

    it("returns one Sysio phase: bond config, one synd config per pair, then the verifies", () => {
      expect(phase).toBeInstanceOf(ClusterBuildPhase)
      expect(phase.steps.map(step => step.name)).toEqual([
        "configure-bond",
        "configure-syndication-ethereum-liqeth",
        "configure-syndication-solana-liqsol",
        "verify-shadow-precision",
        "verify-liq-token-ethereum-liqeth",
        "verify-liq-token-solana-liqsol"
      ])
      expect(phase.steps.every(step => step.actor === Report.Actor.Sysio)).toBe(
        true
      )
    })

    it("sets sysio.bond's hold bond and exemption minimum to the contract defaults", () => {
      const [bond] = phase.steps
      expect(bond.input).toEqual({
        kind: "BondContractSteps.SetconfigInput",
        data: {
          hold_bps: Steps.registry.BondHoldBps,
          exempt_min_increments: Steps.registry.BondExemptMinimumIncrements
        }
      })
      expect(Steps.registry.BondHoldBps).toBe(1000)
      expect(Steps.registry.BondExemptMinimumIncrements).toBe(100)
    })

    it("writes each pair's row from syndicationConfigRegistrations at the given epoch duration", () => {
      const [, ethereum, solana] = phase.steps
      expect(ethereum.input).toEqual({
        kind: "SyndContractSteps.SetconfigInput",
        data: Steps.registry.syndicationConfigRegistrations(
        createUniformOutpostEpochDurations(EpochDurationSec),
        ProtocolTiming.SyndicationChallengeWindowSec
      )[0]
      })
      expect(solana.input).toEqual({
        kind: "SyndContractSteps.SetconfigInput",
        data: Steps.registry.syndicationConfigRegistrations(
        createUniformOutpostEpochDurations(EpochDurationSec),
        ProtocolTiming.SyndicationChallengeWindowSec
      )[1]
      })
    })

    it("verifies both shadows' precision and both liq tokens' registration", () => {
      const [, , , precision, liqeth, liqsol] = phase.steps
      expect(precision.input).toEqual({
        kind: "WireSyndicationTool.VerifyShadowPrecisionInput",
        symbolCodes: ["LIQETH", "LIQSOL"]
      })
      expect(liqeth.input).toEqual({
        kind: "WireSyndicationTool.VerifyLiqTokenActiveInput",
        chainCode: "ETHEREUM",
        tokenCode: "LIQETH"
      })
      expect(liqsol.input).toEqual({
        kind: "WireSyndicationTool.VerifyLiqTokenActiveInput",
        chainCode: "SOLANA",
        tokenCode: "LIQSOL"
      })
    })
  })
})
