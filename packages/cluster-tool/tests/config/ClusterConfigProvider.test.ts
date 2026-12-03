import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import {
  AWSAccountName,
  ClusterDeploymentKind,
  DefaultChainStateDbSizeMb,
  EthereumReadBlockTag,
  ExternalOutpostConfigSchemaCodec,
  MaximumPort,
  NodeopReadMode,
  createUnsetEthereumReadConfirmationConfig,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  type AWSKMSSignatureProviderOptionsInput,
  type ClusterSignatureProviderOptions
} from "@wireio/cluster-tool-shared"
import { LiqPoolSpec, TokenAmount } from "@wireio/opp-typescript-models"
import { Base58, KeyType, PrivateKey, PublicKey, SlugName } from "@wireio/sdk-core"
import { NestedError } from "@wireio/shared"
import { Constants } from "@wireio/cluster-tool/Constants"

import { KeyGenerator, WireClient } from "@wireio/cluster-tool/clients/wire"
import {
  BindConfigProvider,
  ClusterConfigProvider,
  NodeConfig,
  NodeRole,
  QueryEngineConfigProvider,
  type ClusterBuildOptions
} from "@wireio/cluster-tool/config"
import { fixtureConfig, PersistedFixture } from "./clusterConfigFixture.js"
import {
  ExternalOutpostChainId,
  FixtureJudgePublicKey,
  FixturePanicPublicKey,
  fixtureExternalOutpostConfig,
  fixtureExternalOutposts,
  fixtureResolveEnvironment,
  type ResolveEnvironment
} from "./resolveEnvironmentFixture.js"
import {
  fixtureEthereumPublicKeySpellings,
  fixtureWebAuthnPublicKey
} from "../utils/publicKeyFixture.js"

/**
 * PREFERRED kiod pin for the partial-bind-config merge test — one ABOVE the
 * kiod default, so the assertion distinguishes "the file's pin was honored"
 * from "the resolver fell back to its own default".
 *
 * This is only the preference handed to {@link BindConfigProvider.findAvailable};
 * the port actually used comes from that registry-aware picker, never from a
 * bare literal and never from a hand-rolled socket grab. Preferring a value
 * BELOW the OS ephemeral range (`/proc/sys/net/ipv4/ip_local_port_range`,
 * 32768+) additionally keeps `resolve`'s own UNPINNED draws — which the kernel
 * can only satisfy from the ephemeral range — from being handed this port
 * partway through the same resolve.
 */
const PartialMergeKiodPin = BindConfigProvider.DefaultKiod + 1

/** The SSM secret-id pattern the SSM fixtures resolve with. */
const FixtureSecretIdPattern = "/wire/{cluster}/{account}/{keyType}"

/** The SSM signature provider and AWS placement of an SSM cluster, for spreading into options. */
function fixtureSSMOptions(): ClusterBuildOptions {
  return {
    signatureProvider: {
      type: SignatureProviderType.SSM,
      ssm: { awsSecretIdPattern: FixtureSecretIdPattern }
    },
    awsClusterNodeConfig: {
      account: AWSAccountName.dev,
      regions: ["us-east-1"],
      ssm: null,
      kms: null
    }
  }
}

/** The role the KMS fixture names as `bond.judge`'s signer. */
const FixtureJudgeSignerArn = "arn:aws:iam::123456789012:role/wire-judge-signer"
/** The role the KMS fixture names as `andon.panic`'s signer. */
const FixturePanicSignerArn = "arn:aws:iam::123456789012:role/wire-panic-signer"
/** The role the KMS fixture names as the delegate keys' administrator. */
const FixtureDelegateKeyAdminArn = "arn:aws:iam::123456789012:role/wire-governance-admin"

/**
 * {@link fixtureSSMOptions} with KMS settings custodying only the outpost curves (a
 * delegate account's K1 lives in KMS whatever `keyTypes` names) and naming both
 * delegates' signers, plus `kms` overrides.
 */
function fixtureKMSOptions(
  kms: Partial<AWSKMSSignatureProviderOptionsInput> = {}
): ClusterBuildOptions {
  const ssm = fixtureSSMOptions()
  return {
    ...ssm,
    signatureProvider: {
      ...ssm.signatureProvider,
      kms: {
        awsKeyAliasPattern: "alias/wire/{cluster}/{account}/{keyType}",
        awsRegion: "us-east-1",
        keyTypes: [KeyType.EM, KeyType.ED],
        judgeSignerArn: FixtureJudgeSignerArn,
        panicSignerArn: FixturePanicSignerArn,
        delegateKeyAdminArn: FixtureDelegateKeyAdminArn,
        ...kms
      }
    }
  }
}

describe("ClusterConfigProvider", () => {
  // A resolve locks its ports, a 64-port validator window among them, in get-port's
  // in-process cache for up to 30 s. Each test's registry is its own, so nothing needs
  // those locks afterwards, and a fast run would otherwise run out of windows.
  afterEach(() => BindConfigProvider.clearPortLocks())

  describe("resolve", () => {
    it("fails fast when buildPath is missing", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          clusterPath: "/c",
          ethereumPath: "/e",
          solanaPath: "/s"
        })
      ).rejects.toThrow(/buildPath is required/)
    })
    it("fails fast when clusterPath is missing", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          buildPath: "/b",
          ethereumPath: "/e",
          solanaPath: "/s"
        })
      ).rejects.toThrow(/clusterPath is required/)
    })
    it("fails fast on a challenge window outside the positive uint32 range, before any port is claimed", async () => {
      for (const syndicationChallengeWindowSec of [0, -1, 1.5, 4_294_967_296]) {
        await expect(
          ClusterConfigProvider.resolve({
            buildPath: "/b",
            clusterPath: "/c",
            ethereumPath: "/e",
            solanaPath: "/s",
            syndicationChallengeWindowSec
          })
        ).rejects.toThrow(
          /syndicationChallengeWindowSec must be a positive uint32/
        )
      }
    })
  })

  describe("resolveBatchOperatorUnderwriting", () => {
    const cap = TokenAmount.create({
      tokenCode: BigInt(SlugName.from("LIQSOL")),
      amount: 2_010_000_000n
    })

    it("is null when the role is off", () => {
      expect(
        ClusterConfigProvider.resolveBatchOperatorUnderwriting({}, 3)
      ).toBeNull()
    })

    it("defaults to every operator funded with 10-token caps for both shadows", () => {
      const resolved = ClusterConfigProvider.resolveBatchOperatorUnderwriting(
        { enableBatchOperatorUnderwriting: true },
        3
      )
      expect(resolved).toEqual({
        fundedOperatorCount: 3,
        maxExposure: ClusterConfigProvider.DefaultBatchUnderwriterMaxExposures
      })
      expect(
        ClusterConfigProvider.DefaultBatchUnderwriterMaxExposure.amount
      ).toBe(10_000_000_000n)
      expect(
        resolved.maxExposure.map(cap => [
          SlugName.toString(Number(cap.tokenCode)),
          cap.amount
        ])
      ).toEqual([
        ["LIQSOL", 10_000_000_000n],
        ["LIQETH", 10_000_000_000n]
      ])
    })

    it("carries a funded-operator count and caps", () => {
      expect(
        ClusterConfigProvider.resolveBatchOperatorUnderwriting(
          {
            enableBatchOperatorUnderwriting: true,
            batchOperatorUnderwriting: {
              fundedOperatorCount: 1,
              maxExposure: [cap]
            }
          },
          3
        )
      ).toEqual({ fundedOperatorCount: 1, maxExposure: [cap] })
    })

    it("refuses tuning with the role off and more funded operators than exist", () => {
      expect(() =>
        ClusterConfigProvider.resolveBatchOperatorUnderwriting(
          { batchOperatorUnderwriting: { fundedOperatorCount: 1 } },
          3
        )
      ).toThrow(/enableBatchOperatorUnderwriting is off/)
      expect(() =>
        ClusterConfigProvider.resolveBatchOperatorUnderwriting(
          {
            enableBatchOperatorUnderwriting: true,
            batchOperatorUnderwriting: { fundedOperatorCount: 4 }
          },
          3
        )
      ).toThrow(/must be 0\.\.3/)
    })

    it("refuses an empty exposure-cap list with the role on", () => {
      expect(() =>
        ClusterConfigProvider.resolveBatchOperatorUnderwriting(
          {
            enableBatchOperatorUnderwriting: true,
            batchOperatorUnderwriting: { maxExposure: [] }
          },
          3
        )
      ).toThrow(/maxExposure must name at least one cap/)
    })

    it("persists the typed config through cluster-config.json, bigints intact", () => {
      const config = {
          ...fixtureConfig(),
          batchOperatorUnderwriting: {
            fundedOperatorCount: 1,
            maxExposure: [cap]
          }
        },
        reloaded = ClusterConfigProvider.deserialize(
          ClusterConfigProvider.serialize(config)
        )
      expect(reloaded.batchOperatorUnderwriting.fundedOperatorCount).toBe(1)
      expect(reloaded.batchOperatorUnderwriting.maxExposure[0].amount).toBe(
        2_010_000_000n
      )
    })
  })

  describe("resolveLcoImport", () => {
    /** Pool tuning a caller sets. */
    const pool = LiqPoolSpec.create({
      fee: 25,
      conversionHorizonSec: 3_600,
      depthCapBps: 20,
      clipFloor: 10n
    })

    it("is null without an export", () => {
      expect(ClusterConfigProvider.resolveLcoImport({})).toBeNull()
      expect(ClusterConfigProvider.resolveLcoImport({ lcoImport: {} })).toBeNull()
    })

    it("resolves each export absolute and leaves every unset value null", () => {
      expect(
        ClusterConfigProvider.resolveLcoImport({
          solanaBootstrapJsonFile: "exports/solana.json",
          lcoImport: {
            solana: { nativePriceUsd: "15000000000", pool },
            dclaimFundingAccount: "lco.treasury"
          }
        })
      ).toEqual({
        ethereum: null,
        solana: {
          bootstrapJsonFile: Path.resolve("exports/solana.json"),
          nativePriceUsd: "15000000000",
          highestTranchePriceUsd: null,
          pool
        },
        dclaimFundingAccount: "lco.treasury"
      })
    })

    it("refuses a chain's options without its export, and options with no export at all", () => {
      expect(() =>
        ClusterConfigProvider.resolveLcoImport({
          solanaBootstrapJsonFile: "/exports/solana.json",
          lcoImport: { ethereum: { nativePriceUsd: "1" } }
        })
      ).toThrow(/lcoImport\.ethereum is set but ethereumBootstrapJsonFile is not/)
      expect(() =>
        ClusterConfigProvider.resolveLcoImport({
          lcoImport: { dclaimFundingAccount: "sysio" }
        })
      ).toThrow(/lcoImport is set but no bootstrap JSON file is/)
    })

    it("persists the import through cluster-config.json, its pool tuning intact", () => {
      const lcoImport = ClusterConfigProvider.resolveLcoImport({
          ethereumBootstrapJsonFile: "/exports/ethereum.json",
          lcoImport: { ethereum: { pool } }
        }),
        reloaded = ClusterConfigProvider.deserialize(
          ClusterConfigProvider.serialize({ ...fixtureConfig(), lcoImport })
        )
      expect(reloaded.lcoImport).toEqual(lcoImport)
      expect(reloaded.lcoImport.ethereum.pool.clipFloor).toBe(10n)
    })
  })

  describe("deserialize", () => {
    it("rehydrates the persisted topology as the plain ClusterConfig shape", () => {
      const cfg = fixtureConfig()
      expect(cfg.bind.nodeop.ports.batch).toHaveLength(3)
      expect(cfg.bind.nodeop.ports.bios.http).toBe(
        BindConfigProvider.DefaultBiosHttp
      )
      expect(cfg.epochDurationSec).toBe(60)
      // Plain data end-to-end — BindConfigProvider owns behavior over the shape.
      expect(BindConfigProvider.allPorts(cfg.bind).length).toBeGreaterThan(0)
    })
  })

  describe("derived paths", () => {
    it("ethereumDeploymentsPath is per-cluster (under dataPath)", () => {
      const cfg = fixtureConfig()
      expect(ClusterConfigProvider.ethereumDeploymentsPath(cfg)).toBe(
        `${cfg.dataPath}/ethereum-deployments`
      )
    })
  })

  describe("serialize / deserialize round-trip", () => {
    it("preserves every scalar field", () => {
      const cfg = fixtureConfig()
      const round = ClusterConfigProvider.deserialize(
        ClusterConfigProvider.serialize(cfg)
      )
      expect(round.buildPath).toBe(PersistedFixture.buildPath)
      expect(round.producerCount).toBe(PersistedFixture.producerCount)
      expect(round.report.formats).toEqual(PersistedFixture.report.formats)
      expect(round.bind.solana.ports.faucet).toBe(
        BindConfigProvider.DefaultSolanaFaucet
      )
    })
  })

  describe("save / loadSync round-trip", () => {
    let dir: string
    beforeEach(() => {
      dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "clustercfg-"))
    })
    afterEach(() => {
      Fs.rmSync(dir, { recursive: true, force: true })
    })

    it("writes cluster-config.json and reloads it", async () => {
      const file = Path.join(dir, ClusterConfigProvider.ConfigFilename)
      // Build a fixture whose clusterPath is the temp dir so save() lands there.
      const cfg = ClusterConfigProvider.deserialize(
        JSON.stringify({
          ...PersistedFixture,
          clusterPath: dir
        })
      )
      const saved = await ClusterConfigProvider.save(cfg)
      expect(saved).toBe(cfg)
      expect(Fs.existsSync(file)).toBe(true)
      const reloaded = ClusterConfigProvider.loadSync(file)
      expect(reloaded.clusterPath).toBe(dir)
      expect(reloaded.bind.nodeop.ports.batch).toHaveLength(3)
    })

    it("loads a cluster-config.json saved before the economic clock, its economic duration the epoch duration", async () => {
      const file = Path.join(dir, ClusterConfigProvider.ConfigFilename),
        saved = JSON.parse(
          JSON.stringify({ ...PersistedFixture, clusterPath: dir, epochDurationSec: 300 })
        )
      delete saved.economicEpochDurationSec
      delete saved.economicStartTime
      Fs.writeFileSync(file, JSON.stringify(saved))
      // `run` and `destroy` both start from this load.
      expect(ClusterConfigProvider.loadSync(file)).toMatchObject({
        epochDurationSec: 300,
        economicEpochDurationSec: 300,
        economicStartTime: null
      })
      await expect(ClusterConfigProvider.load(file)).resolves.toMatchObject({
        epochDurationSec: 300,
        economicEpochDurationSec: 300,
        economicStartTime: null
      })
    })

    it("refuses to load a read confirmation nodeop would refuse, a depth beside a non-latest tag", async () => {
      const file = Path.join(dir, ClusterConfigProvider.ConfigFilename)
      Fs.writeFileSync(
        file,
        JSON.stringify({
          ...PersistedFixture,
          clusterPath: dir,
          ethereumRead: {
            blockTag: EthereumReadBlockTag.safe,
            confirmations: 12,
            maxFinalityLagSec: null
          }
        })
      )
      expect(() => ClusterConfigProvider.loadSync(file)).toThrow(
        /applies only to the latest block tag/
      )
      await expect(ClusterConfigProvider.load(file)).rejects.toThrow(
        /applies only to the latest block tag/
      )
    })
  })

  describe("toSecretId", () => {
    it("renders the canonical 4-segment {cluster}/{account}/{keyType} pattern", () => {
      expect(
        ClusterConfigProvider.toSecretId(
          "/wire/{cluster}/{account}/{keyType}",
          {
            cluster: AWSAccountName.test,
            account: "batchop.a",
            keyType: "K1"
          }
        )
      ).toBe("/wire/test/batchop.a/K1")
    })

    it("renders the OPTIONAL {version} token when the pattern authors it", () => {
      expect(
        ClusterConfigProvider.toSecretId(
          "/wire/{cluster}/{account}/{keyType}/{version}",
          {
            cluster: AWSAccountName.prod,
            account: "node_00",
            keyType: "BLS",
            version: "v2"
          }
        )
      ).toBe("/wire/prod/node_00/BLS/v2")
    })

    it("fails fast on a {version} the pattern authors but no caller filled", () => {
      expect(() =>
        ClusterConfigProvider.toSecretId("/wire/{cluster}/{version}", {
          cluster: AWSAccountName.dev,
          account: "a",
          keyType: "K1"
        })
      ).toThrow(/unknown or unfilled placeholder \{version\}/)
    })

    it("fails fast on an unknown placeholder", () => {
      expect(() =>
        ClusterConfigProvider.toSecretId("/keys/{bogus}", {
          cluster: AWSAccountName.dev,
          account: "a",
          keyType: "K1"
        })
      ).toThrow(/unknown or unfilled placeholder \{bogus\}/)
    })
  })

  describe("signatureProvider / externalOutposts persistence", () => {
    it("defaults signatureProvider to KEY when a persisted config omits it", () => {
      const parsed = JSON.parse(
        ClusterConfigProvider.serialize(fixtureConfig())
      )
      delete parsed.signatureProvider
      delete parsed.externalOutposts
      delete parsed.awsClusterNodeConfig
      const cfg = ClusterConfigProvider.deserialize(JSON.stringify(parsed))
      expect(cfg.signatureProvider).toEqual({
        type: SignatureProviderType.KEY,
        ssm: null,
        kms: null,
        batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
      })
      expect(cfg.externalOutposts).toBeNull()
      expect(cfg.awsClusterNodeConfig).toBeNull()
    })

    it("round-trips an SSM signatureProvider + awsClusterNodeConfig + externalOutposts config", () => {
      const cfg = fixtureConfig({
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: {
            awsRegions: ["us-east-1", "eu-west-1"],
            awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
          },
          kms: null,
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
        },
        awsClusterNodeConfig: {
          account: AWSAccountName.test,
          regions: ["us-east-1", "eu-west-1"],
          ssm: null,
          kms: null
        },
        externalOutposts: fixtureExternalOutposts()
      })
      const round = ClusterConfigProvider.deserialize(
        ClusterConfigProvider.serialize(cfg)
      )
      expect(round.signatureProvider.type).toBe(SignatureProviderType.SSM)
      expect(round.signatureProvider.ssm?.awsRegions).toEqual([
        "us-east-1",
        "eu-west-1"
      ])
      expect(round.awsClusterNodeConfig?.account).toBe(AWSAccountName.test)
      expect(round.awsClusterNodeConfig?.regions).toEqual([
        "us-east-1",
        "eu-west-1"
      ])
      expect(round.externalOutposts).toEqual(fixtureExternalOutposts())
      expect(round.externalOutposts?.ethereum.chainId).toBe(
        ExternalOutpostChainId
      )
    })
  })

  describe("signatureProviderSource renders the label it is GIVEN", () => {
    // The renderer must stay injective: it answers about the identity named,
    // never a different one. Which label holds an identity's keys is a FACT
    // recorded on `OperatorAccount.publicationLabel` where the key set is
    // assigned — resolving it in here made the renderer answer about `node_00`
    // when asked about `defproducera`, and added a third copy of the
    // producer-to-node mapping that had to agree with the other two by hand.
    it("does not rewrite a producer account to its node", () => {
      const config = fixtureConfig({
          signatureProvider: {
            type: SignatureProviderType.SSM,
            ssm: {
              awsRegions: ["us-east-1"],
              awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
            },
            kms: null,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
          },
          awsClusterNodeConfig: {
            account: AWSAccountName.test,
            regions: ["us-east-1"],
            ssm: null,
            kms: null
          }
        }),
        source = ClusterConfigProvider.signatureProviderSource(config),
        producer = NodeConfig.plan(config).find(
          node => node.role === NodeRole.producer
        ).producers[0]
      expect(source(producer, KeyType.BLS)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: `/wire/test/${producer}/BLS`
      })
    })
  })

  describe("signatureProviderSource", () => {
    it("KEY → the inline default source for every key (byte-identical)", () => {
      const source =
        ClusterConfigProvider.signatureProviderSource(fixtureConfig())
      expect(source("node_00", KeyType.K1)).toEqual({
        type: SignatureProviderType.KEY
      })
      expect(source("batchop.a", KeyType.EM)).toEqual({
        type: SignatureProviderType.KEY
      })
    })

    it("SSM → a REGION-LESS per-key secret id keyed by the AWS account, not the cluster dir", () => {
      const config = fixtureConfig({
          clusterPath: "/tmp/wire-cluster-x",
          signatureProvider: {
            type: SignatureProviderType.SSM,
            ssm: {
              awsRegions: ["us-east-1", "eu-west-1"],
              awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
            },
            kms: null,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
          },
          awsClusterNodeConfig: {
            account: AWSAccountName.test,
            regions: ["us-east-1", "eu-west-1"],
            ssm: null,
            kms: null
          }
        }),
        source = ClusterConfigProvider.signatureProviderSource(config)
      // `{cluster}` renders the AWS ACCOUNT (test), never basename(clusterPath).
      expect(source("batchop.a", KeyType.K1)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/K1"
      })
      expect(source("node_00", KeyType.BLS)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/node_00/BLS"
      })
    })

    it("SSM → fills the OPTIONAL {version} token from the ssm settings", () => {
      const config = fixtureConfig({
          signatureProvider: {
            type: SignatureProviderType.SSM,
            ssm: {
              awsRegions: ["us-east-1"],
              awsSecretIdPattern:
                "/wire/{cluster}/{account}/{keyType}/{version}",
              version: "v7"
            },
            kms: null,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
          },
          awsClusterNodeConfig: {
            account: AWSAccountName.prod,
            regions: ["us-east-1"],
            ssm: null,
            kms: null
          }
        }),
        source = ClusterConfigProvider.signatureProviderSource(config)
      expect(source("batchop.a", KeyType.K1).awsSecretId).toBe(
        "/wire/prod/batchop.a/K1/v7"
      )
    })

    it("SSM → fails fast when awsClusterNodeConfig is absent (the {cluster} source)", () => {
      const config = fixtureConfig({
          signatureProvider: {
            type: SignatureProviderType.SSM,
            ssm: {
              awsRegions: ["us-east-1"],
              awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
            },
            kms: null,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
          }
        }),
        source = ClusterConfigProvider.signatureProviderSource(config)
      expect(() => source("batchop.a", KeyType.K1)).toThrow(
        /requires awsClusterNodeConfig/
      )
    })

    it("KIOD → the kiod wallet URL for every key", () => {
      const config = fixtureConfig({
          signatureProvider: {
            type: SignatureProviderType.KIOD,
            ssm: null,
            kms: null,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
          }
        }),
        source = ClusterConfigProvider.signatureProviderSource(config),
        result = source("uwrit.b", KeyType.ED)
      expect(result.type).toBe(SignatureProviderType.KIOD)
      expect(result.kiodUrl).toMatch(/^http:\/\//)
    })

    it("SSM + kms → the KMS source for the EM and ED keys (region + rendered alias per curve), SSM for the K1", () => {
      const source = ClusterConfigProvider.signatureProviderSource(
        fixtureConfig(ssmKmsOverrides())
      )
      expect(source("batchop.a", KeyType.EM)).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-a/EM"
      })
      expect(source("batchop.a", KeyType.ED)).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-a/ED"
      })
      expect(source("batchop.a", KeyType.K1)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/K1"
      })
    })

    it("SSM + kms keyTypes [EM] → the ED key keeps its SSM source", () => {
      const source = ClusterConfigProvider.signatureProviderSource(
        fixtureConfig(ssmKmsOverrides({ keyTypes: [KeyType.EM] }))
      )
      expect(source("batchop.a", KeyType.EM).type).toBe(SignatureProviderType.KMS)
      expect(source("batchop.a", KeyType.ED)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/ED"
      })
    })

    it("SSM + kms keyTypes [K1, EM, ED] → the KMS source for a bootstrap batch operator's K1 (its own alias), the SSM source for a producer node's and the genesis identity's K1", () => {
      const source = ClusterConfigProvider.signatureProviderSource(
        fixtureConfig(
          ssmKmsOverrides({ keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED] })
        )
      )
      expect(source("batchop.a", KeyType.K1)).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-a/K1"
      })
      expect(source("node_00", KeyType.K1)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/node_00/K1"
      })
      expect(source(NodeConfig.BiosName, KeyType.K1)).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: `/wire/test/${NodeConfig.BiosName}/K1`
      })
      // The node's finalizer key has no KMS form at all.
      expect(source("node_00", KeyType.BLS).type).toBe(SignatureProviderType.SSM)
    })
  })

  /** The ONE region the KMS keys live in — one of the fixture's replication regions. */
  const KmsRegion = "us-east-1"
  /** The alias pattern an SSM cluster adopts its KMS-custodied keys from. */
  const KmsAliasPattern = "alias/wire/{cluster}/{account}/{keyType}"

  /** An SSM cluster fixture WITH kms settings (the EM and ED keys live in KMS unless `keyTypes` says otherwise). */
  function ssmKmsOverrides(
    kms: Partial<ClusterSignatureProviderOptions["kms"]> = {}
  ): Partial<typeof PersistedFixture> {
    return {
      signatureProvider: {
        type: SignatureProviderType.SSM,
        ssm: {
          awsRegions: ["us-east-1", "eu-west-1"],
          awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
        },
        kms: {
          awsKeyAliasPattern: KmsAliasPattern,
          awsRegion: KmsRegion,
          keyTypes: [KeyType.EM, KeyType.ED],
          ...kms
        },
        batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
      },
      awsClusterNodeConfig: {
        account: AWSAccountName.test,
        regions: ["us-east-1", "eu-west-1"],
        ssm: null,
        kms: null
      }
    }
  }

  describe("custodySource (the ONE renderer of every custody id)", () => {
    it("SSM → the SSM source carrying the per-key secret id", () => {
      const config = fixtureConfig({
        ...ssmKmsOverrides(),
        signatureProvider: {
          ...ssmKmsOverrides().signatureProvider,
          kms: null
        }
      })
      expect(
        ClusterConfigProvider.custodySource(config, "batchop.a", KeyType.EM)
      ).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/EM"
      })
    })

    it("SSM + kms + EM / ED → the KMS source: the ONE key region + the per-curve alias, `{account}` dots mapped to dashes", () => {
      const config = fixtureConfig(ssmKmsOverrides())
      expect(
        ClusterConfigProvider.custodySource(config, "batchop.a", KeyType.EM)
      ).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-a/EM"
      })
      expect(
        ClusterConfigProvider.custodySource(config, "batchop.a", KeyType.ED)
      ).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-a/ED"
      })
      // A curve the roster does not name never renders a KMS source.
      expect(
        ClusterConfigProvider.custodySource(config, "batchop.a", KeyType.K1).type
      ).toBe(SignatureProviderType.SSM)
    })

    it("SSM + kms + K1 → the KMS source for a bootstrap batch operator's account key ONLY — a producer node's, the genesis identity's and a flow operator's K1 stay SSM", () => {
      const config = fixtureConfig(
        ssmKmsOverrides({ keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED] })
      )
      expect(
        ClusterConfigProvider.custodySource(config, Constants.batchOperatorLabel(1), KeyType.K1)
      ).toEqual({
        type: SignatureProviderType.KMS,
        awsKmsRegion: KmsRegion,
        awsKmsKeyId: "alias/wire/test/batchop-b/K1"
      })
      ;["node_00", NodeConfig.BiosName, "depositoraaa", "batchopaaaa"].forEach(account =>
        expect(
          ClusterConfigProvider.custodySource(config, account, KeyType.K1)
        ).toEqual({
          type: SignatureProviderType.SSM,
          awsSecretId: `/wire/test/${account}/K1`
        })
      )
    })

    it("SSM + kms, a curve the settings do not custody → still an SSM source (K1 when the roster omits it; ED under keyTypes [EM])", () => {
      const config = fixtureConfig(ssmKmsOverrides()),
        ethereumOnly = fixtureConfig(ssmKmsOverrides({ keyTypes: [KeyType.EM] }))
      expect(
        ClusterConfigProvider.custodySource(config, "batchop.a", KeyType.K1)
      ).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/K1"
      })
      expect(
        ClusterConfigProvider.custodySource(ethereumOnly, "batchop.a", KeyType.ED)
      ).toEqual({
        type: SignatureProviderType.SSM,
        awsSecretId: "/wire/test/batchop.a/ED"
      })
      expect(
        ClusterConfigProvider.custodySource(ethereumOnly, "batchop.a", KeyType.EM).type
      ).toBe(SignatureProviderType.KMS)
    })

    it("fills the OPTIONAL {version} token of the KMS alias pattern from the kms settings", () => {
      expect(
        ClusterConfigProvider.custodySource(
          fixtureConfig(
            ssmKmsOverrides({
              awsKeyAliasPattern: `${KmsAliasPattern}/{version}`,
              version: "v7"
            })
          ),
          "batchop.a",
          KeyType.EM
        ).awsKmsKeyId
      ).toBe("alias/wire/test/batchop-a/EM/v7")
    })

    it("KEY / KIOD → nothing: there is no custody store to adopt from or publish to", () => {
      expect(
        ClusterConfigProvider.custodySource(fixtureConfig(), "batchop.a", KeyType.EM)
      ).toBeNull()
      expect(
        ClusterConfigProvider.custodySource(
          fixtureConfig({
            signatureProvider: {
              type: SignatureProviderType.KIOD,
              ssm: null,
              kms: null,
              batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
            }
          }),
          "batchop.a",
          KeyType.K1
        )
      ).toBeNull()
    })

    it("refuses an alias the KMS grammar rejects — a pattern rendering a dotted or unprefixed name", () => {
      expect(() =>
        ClusterConfigProvider.custodySource(
          fixtureConfig(
            ssmKmsOverrides({ awsKeyAliasPattern: "wire/{cluster}/{account}/{keyType}" })
          ),
          "batchop.a",
          KeyType.EM
        )
      ).toThrow(/is not a KMS alias name/)
    })
  })

  describe("isKMSCustodiedKey (the ACCOUNT-level gate over the curve roster)", () => {
    /** Every custodiable curve in KMS — K1 included. */
    const allCurves = fixtureConfig(
        ssmKmsOverrides({ keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED] })
      ),
      /** The outpost curves only — the roster for a nodeop without wire-sysio #768. */
      outpostCurves = fixtureConfig(ssmKmsOverrides())

    it("custodies a BOOTSTRAP batch operator's K1 when the roster names K1 — and every identity's EM / ED", () => {
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(allCurves, "batchop.a", KeyType.K1)
      ).toBe(true)
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(
          allCurves,
          Constants.batchOperatorLabel(8),
          KeyType.K1
        )
      ).toBe(true)
      ;["batchop.a", "node_00", NodeConfig.BiosName, "depositoraaa"].forEach(account => {
        expect(ClusterConfigProvider.isKMSCustodiedKey(allCurves, account, KeyType.EM)).toBe(true)
        expect(ClusterConfigProvider.isKMSCustodiedKey(allCurves, account, KeyType.ED)).toBe(true)
      })
    })

    it("NEVER custodies a producer node's, the genesis identity's or a flow operator's K1 — nodeop requires a block-signing K1 local, and the gate is the batch-operator label", () => {
      ;["node_00", NodeConfig.BiosName, "defproducera", "depositoraaa", "batchopaaaa"].forEach(
        account =>
          expect(
            ClusterConfigProvider.isKMSCustodiedKey(allCurves, account, KeyType.K1)
          ).toBe(false)
      )
    })

    it("keeps a batch operator's K1 in SSM when the roster omits K1, and every key in the cluster-wide provider under KEY / KIOD", () => {
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(outpostCurves, "batchop.a", KeyType.K1)
      ).toBe(false)
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(outpostCurves, "batchop.a", KeyType.EM)
      ).toBe(true)
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(fixtureConfig(), "batchop.a", KeyType.K1)
      ).toBe(false)
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(fixtureConfig(), "batchop.a", KeyType.EM)
      ).toBe(false)
    })

    it("never custodies a BLS key, whatever the account", () => {
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(allCurves, "batchop.a", KeyType.BLS)
      ).toBe(false)
      expect(
        ClusterConfigProvider.isKMSCustodiedKey(allCurves, "node_00", KeyType.BLS)
      ).toBe(false)
    })
  })

  describe("resolveKeyCustody (a cluster-less command's settings — no binaries, no ports)", () => {
    /** The ssm-settings leaf (no `awsRegions` — they are derived). */
    const ssmOptions: ClusterSignatureProviderOptions = {
      type: SignatureProviderType.SSM,
      ssm: { awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}" }
    }
    /** The placement an SSM cluster requires (the two custody slots explicit — the persisted shape). */
    const placement = {
      account: AWSAccountName.dev,
      regions: ["us-east-1", "eu-west-1"],
      ssm: null,
      kms: null
    }

    it("resolves from the signature-provider + node-config options ALONE — no buildPath, clusterPath, ports or binaries", () => {
      const settings = ClusterConfigProvider.resolveKeyCustody({
        signatureProvider: {
          ...ssmOptions,
          kms: { awsKeyAliasPattern: KmsAliasPattern, awsRegion: KmsRegion }
        },
        awsClusterNodeConfig: placement
      })
      expect(settings).toEqual({
        signatureProvider: {
          type: SignatureProviderType.SSM,
          ssm: {
            awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}",
            awsRegions: ["us-east-1", "eu-west-1"]
          },
          // `keyTypes` defaults to every curve KMS can custody — K1 included.
          kms: {
            awsKeyAliasPattern: KmsAliasPattern,
            awsRegion: KmsRegion,
            keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED]
          },
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
        },
        awsClusterNodeConfig: { ...placement, ssm: null, kms: null }
      })
      // Nothing else rides the settings — no paths, no bind, no executables.
      expect(Object.keys(settings).sort()).toEqual([
        "awsClusterNodeConfig",
        "signatureProvider"
      ])
    })

    it("carries an authored kms.keyTypes — [\"EM\"] keeps the ED keys in SSM, [\"K1\"] alone custodies only the batch operators' account keys", () => {
      const resolve = (keyTypes: ClusterSignatureProviderOptions["kms"]["keyTypes"]) =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            kms: { awsKeyAliasPattern: KmsAliasPattern, awsRegion: KmsRegion, keyTypes }
          },
          awsClusterNodeConfig: placement
        }).signatureProvider.kms.keyTypes
      expect(resolve([KeyType.EM])).toEqual([KeyType.EM])
      expect(resolve([KeyType.K1])).toEqual([KeyType.K1])
      expect(resolve([KeyType.EM, KeyType.ED])).toEqual([KeyType.EM, KeyType.ED])
    })

    it("refuses kms.keyTypes that is empty, repeats a curve or names one KMS cannot custody", () => {
      const resolve = (keyTypes: unknown) =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            kms: {
              awsKeyAliasPattern: KmsAliasPattern,
              awsRegion: KmsRegion,
              keyTypes: keyTypes as ClusterSignatureProviderOptions["kms"]["keyTypes"]
            }
          },
          awsClusterNodeConfig: placement
        })
      expect(() => resolve([])).toThrow(/kms\.keyTypes must name at least one curve/)
      expect(() => resolve([KeyType.ED, KeyType.ED])).toThrow(
        /kms\.keyTypes must not repeat a curve/
      )
      expect(() => resolve([KeyType.BLS])).toThrow(
        /KMS custodies K1, EM, ED keys only \(got BLS\)/
      )
    })

    it("refuses a kms alias pattern without {account} or {keyType} — one alias per operator per custodied curve", () => {
      const resolve = (awsKeyAliasPattern: string) =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            kms: { awsKeyAliasPattern, awsRegion: KmsRegion }
          },
          awsClusterNodeConfig: placement
        })
      expect(() => resolve("alias/wire/{cluster}/{account}")).toThrow(
        /awsKeyAliasPattern must carry \{account\} and \{keyType\}/
      )
      expect(() => resolve("alias/wire/{cluster}/{keyType}")).toThrow(
        /awsKeyAliasPattern must carry \{account\} and \{keyType\}/
      )
      expect(resolve(KmsAliasPattern).signatureProvider.kms.awsKeyAliasPattern).toBe(
        KmsAliasPattern
      )
    })

    it("defaults to KEY with no AWS settings and the adopt-or-create policy from empty options", () => {
      expect(ClusterConfigProvider.resolveKeyCustody({})).toEqual({
        signatureProvider: {
          type: SignatureProviderType.KEY,
          ssm: null,
          kms: null,
          batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
        },
        awsClusterNodeConfig: null
      })
    })

    it("refuses kms under a non-SSM provider — KMS complements an SSM cluster only", () => {
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            type: SignatureProviderType.KEY,
            kms: { awsKeyAliasPattern: KmsAliasPattern, awsRegion: KmsRegion }
          },
          awsClusterNodeConfig: placement
        })
      ).toThrow(/signatureProvider\.kms is only valid when type is SSM/)
    })

    it("refuses a kms.awsRegion outside awsClusterNodeConfig.regions, naming the replication set", () => {
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            kms: { awsKeyAliasPattern: KmsAliasPattern, awsRegion: "ap-south-1" }
          },
          awsClusterNodeConfig: placement
        })
      ).toThrow(
        /signatureProvider\.kms\.awsRegion must be one of awsClusterNodeConfig\.regions \(us-east-1, eu-west-1\)/
      )
    })

    it("validates the alias pattern at resolve time — a pattern rendering an illegal alias fails HERE, not at the first key", () => {
      const illegal = [
        // No `alias/` prefix.
        "wire/{cluster}/{account}/{keyType}",
        // A dot outside the mapped `{account}` segment.
        "alias/wire.{cluster}/{account}/{keyType}"
      ]
      illegal.forEach(awsKeyAliasPattern =>
        expect(() =>
          ClusterConfigProvider.resolveKeyCustody({
            signatureProvider: {
              ...ssmOptions,
              kms: { awsKeyAliasPattern, awsRegion: KmsRegion }
            },
            awsClusterNodeConfig: placement
          })
        ).toThrow(/is not a KMS alias name/)
      )
      // An unfilled {version} token fails the same way a secret-id pattern's does.
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            kms: {
              awsKeyAliasPattern: `${KmsAliasPattern}/{version}`,
              awsRegion: KmsRegion
            }
          },
          awsClusterNodeConfig: placement
        })
      ).toThrow(/unknown or unfilled placeholder \{version\}/)
    })

    it("carries an explicit batchOperatorKeyPolicy, and refuses adoptOnly under KIOD (no custody store to adopt from)", () => {
      expect(
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            ...ssmOptions,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
          },
          awsClusterNodeConfig: placement
        }).signatureProvider.batchOperatorKeyPolicy
      ).toBe(SignatureProviderKeyPolicy.adoptOnly)
      // A KEY cluster adopts from its own cluster-keys.json / a held identity.
      expect(
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            type: SignatureProviderType.KEY,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
          }
        }).signatureProvider.batchOperatorKeyPolicy
      ).toBe(SignatureProviderKeyPolicy.adoptOnly)
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: {
            type: SignatureProviderType.KIOD,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
          }
        })
      ).toThrow(
        /batchOperatorKeyPolicy adoptOnly has no custody store to adopt from under KIOD/
      )
    })

    it("still applies every SSM invariant (settings present iff SSM, the placement required)", () => {
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({ signatureProvider: ssmOptions })
      ).toThrow(/awsClusterNodeConfig is required when signatureProvider.type is SSM/)
      expect(() =>
        ClusterConfigProvider.resolveKeyCustody({
          signatureProvider: { type: SignatureProviderType.SSM },
          awsClusterNodeConfig: placement
        })
      ).toThrow(/signatureProvider\.ssm \(awsSecretIdPattern\) is required/)
    })
  })

  describe("dataPath", () => {
    it("is <clusterPath>/data — the ONE derivation resolve persists as config.dataPath", () => {
      expect(ClusterConfigProvider.dataPath("/tmp/wire-cluster")).toBe(
        Path.join("/tmp/wire-cluster", ClusterConfigProvider.DataSubpath)
      )
      const config = fixtureConfig()
      expect(ClusterConfigProvider.dataPath(config.clusterPath)).toBe(
        config.dataPath
      )
    })
  })

  describe("resolve batch-operator default roster", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("batch-roster-")
    })
    afterEach(() => {
      environment.cleanup()
    })

    /** Base create options (fake host paths; binaries fixture-resolved). */
    function rosterOptions(batchOperatorCount?: number) {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol",
        ...(batchOperatorCount == null ? {} : { batchOperatorCount })
      }
    }

    // NO accept case drives a full resolve here: a 7-operator topology claims
    // a cluster's worth of ports under the host-global bind lock, which starves
    // every other suite's resolve. The default roster's accept path is exercised
    // by every other `resolve` test in this file, and the admissible rosters are
    // covered lock-free in ClusterBuildDefaultsEpochShape.

    // The default schedule is one group of the whole roster: 4/20 are even (an
    // even group breaks the strict-majority threshold) and 9 is past the
    // seven-member group ceiling. Each would bootstrap ~15 min and then revert
    // in `sysio.epoch::setconfig`.
    it.each([4, 9, 20])(
      "rejects a roster of %i that one odd group cannot seat",
      async batchOperatorCount => {
        await expect(
          ClusterConfigProvider.resolve(rosterOptions(batchOperatorCount))
        ).rejects.toThrow(/must be ODD and at most 7/)
      }
    )

    // The schedule constants themselves are pinned in BatchOperatorSchedule.test.ts.

    // The explicit-shape acceptance case (`6` with a 1 x 3 shape) is covered
    // lock-free in BatchOperatorSchedule.test.ts — driving it through `resolve`
    // claims a cluster's worth of ports under the host-global bind lock.
  })

  describe("resolve signature-provider + AWS placement", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("aws-placement-")
    })
    afterEach(() => {
      environment.cleanup()
    })

    /** Base create options (fake host paths; binaries fixture-resolved). */
    function baseOptions() {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol"
      }
    }

    /** The SSM ssm-settings leaf (no `awsRegions` — they are derived). */
    function ssmOptions(): ClusterSignatureProviderOptions {
      return {
        type: SignatureProviderType.SSM,
        ssm: { awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}" }
      }
    }

    it("derives ssm.awsRegions from awsClusterNodeConfig.regions and PERSISTS the placement", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        signatureProvider: ssmOptions(),
        awsClusterNodeConfig: {
          account: AWSAccountName.dev,
          regions: ["us-east-1", "eu-west-1"],
          ssm: null,
          kms: null
        }
      })
      expect(config.signatureProvider.ssm?.awsRegions).toEqual([
        "us-east-1",
        "eu-west-1"
      ])
      // The resolved literal must CARRY the placement — an omitted key would
      // silently persist the schema default `null`.
      expect(config.awsClusterNodeConfig).toEqual({
        account: AWSAccountName.dev,
        regions: ["us-east-1", "eu-west-1"],
        ssm: null,
        kms: null
      })
    })

    it("rejects an SSM provider with no awsClusterNodeConfig", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          signatureProvider: ssmOptions()
        })
      ).rejects.toThrow(
        /awsClusterNodeConfig is required when signatureProvider.type is SSM/
      )
    })

    it("rejects authoring BOTH region sources, naming each one", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          signatureProvider: {
            type: SignatureProviderType.SSM,
            ssm: {
              awsRegions: ["us-east-1"],
              awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}"
            }
          },
          awsClusterNodeConfig: {
            account: AWSAccountName.dev,
            regions: ["us-east-1"],
            ssm: null,
            kms: null
          }
        })
      ).rejects.toThrow(
        /signatureProvider\.ssm\.awsRegions and awsClusterNodeConfig\.regions both author/
      )
    })

    it("rejects an awsClusterNodeConfig with no regions", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          awsClusterNodeConfig: {
            account: AWSAccountName.dev,
            regions: [],
            ssm: null,
            kms: null
          }
        })
      ).rejects.toThrow(/must name at least one AWS region/)
    })

    it("accepts an awsClusterNodeConfig under the default KEY provider (unused there)", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        awsClusterNodeConfig: {
          account: AWSAccountName.prod,
          regions: ["us-west-2"],
          ssm: null,
          kms: null
        }
      })
      expect(config.signatureProvider).toEqual({
        type: SignatureProviderType.KEY,
        ssm: null,
        kms: null,
        batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
      })
      expect(config.awsClusterNodeConfig?.account).toBe(AWSAccountName.prod)
    })

    it("PERSISTS the kms custody settings + an adoptOnly policy on an SSM cluster, through the same resolve", async () => {
      // ONE full resolve (it claims a cluster's worth of ports): the validation
      // itself is pinned port-free on `resolveKeyCustody`, which `resolve`
      // shares; this proves the resolved literal CARRIES both members.
      const kms = { awsKeyAliasPattern: KmsAliasPattern, awsRegion: "us-east-1" },
        config = await ClusterConfigProvider.resolve({
          ...baseOptions(),
          signatureProvider: {
            ...ssmOptions(),
            kms,
            batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOnly
          },
          awsClusterNodeConfig: {
            account: AWSAccountName.dev,
            regions: ["us-east-1", "eu-west-1"],
            ssm: null,
            kms: null
          }
        })
      // `keyTypes` resolved to its default — every curve KMS can custody, K1 included.
      expect(config.signatureProvider.kms).toEqual({
        ...kms,
        keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED]
      })
      expect(config.signatureProvider.batchOperatorKeyPolicy).toBe(
        SignatureProviderKeyPolicy.adoptOnly
      )
      // The persisted shape round-trips the kms block as present, never dropped.
      expect(
        ClusterConfigProvider.deserialize(ClusterConfigProvider.serialize(config))
          .signatureProvider.kms
      ).toEqual({ ...kms, keyTypes: [KeyType.K1, KeyType.EM, KeyType.ED] })
    })
  })

  describe("resolve deploymentKind + cluster-wide nodeop settings", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("deployment-kind-")
    })
    afterEach(() => {
      environment.cleanup()
      jest.restoreAllMocks()
    })

    /** Base create options (fake host paths; binaries fixture-resolved). */
    function baseOptions() {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol"
      }
    }

    it("stamps LOCAL and defaults the chain-state DB size to nodeop's own 1024 MiB", async () => {
      // `resolve` IS the create path — only create-external-config's Rebind
      // stamps `external`, and the default must equal nodeop's stock value so
      // the always-emitted flag changes nothing until it is overridden.
      const config = await ClusterConfigProvider.resolve(baseOptions())
      expect(config.deploymentKind).toBe(ClusterDeploymentKind.local)
      expect(config.chainStateDbSizeMb).toBe(DefaultChainStateDbSizeMb)
      expect(DefaultChainStateDbSizeMb).toBe(1_024)
    })

    it("lets an explicit chainStateDbSizeMb override win", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        chainStateDbSizeMb: 2_048
      })
      expect(config.chainStateDbSizeMb).toBe(2_048)
      expect(config.deploymentKind).toBe(ClusterDeploymentKind.local)
    })

    it("defaults apiCount to 0 and resolves no api port pairs", async () => {
      const config = await ClusterConfigProvider.resolve(baseOptions())
      expect(config.apiCount).toBe(ClusterConfigProvider.DefaultApiCount)
      expect(ClusterConfigProvider.DefaultApiCount).toBe(0)
      expect(config.bind.nodeop.ports.api).toEqual([])
      // The harness default deadline is not a caller setting, so it does not
      // demand an API node.
      expect(config.queryEngine).toEqual(
        QueryEngineConfigProvider.createDefaultOptions()
      )
      expect(config.queryEngine.timeoutMs).toBe(
        QueryEngineConfigProvider.DefaultTimeoutMs
      )
    })

    it("persists apiCount and resolves one port pair per API node", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        apiCount: 2
      })
      expect(config.apiCount).toBe(2)
      expect(config.bind.nodeop.ports.api).toHaveLength(2)
    })

    // 2 ** 53 is an integer but not a SAFE one — the bound Number.isSafeInteger pins.
    it.each([1.5, -1, 2 ** 53])(
      "rejects apiCount %s before any port is claimed",
      async apiCount => {
        const bindResolve = jest.spyOn(BindConfigProvider, "resolve")
        await expect(
          ClusterConfigProvider.resolve({ ...baseOptions(), apiCount })
        ).rejects.toThrow(/apiCount must be a non-negative safe integer/)
        expect(bindResolve).not.toHaveBeenCalled()
      }
    )

    it("persists the query-engine config — the defaults, caller values when set", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        apiCount: 1,
        queryEngine: {
          readMode: NodeopReadMode.irreversible,
          maxResultRows: 500
        }
      })
      expect(config.queryEngine.readMode).toBe(NodeopReadMode.irreversible)
      expect(config.queryEngine.maxResultRows).toBe(500)
      expect(config.queryEngine.workerThreads).toBeNull()
      expect(config.queryEngine.timeoutMs).toBe(
        QueryEngineConfigProvider.DefaultTimeoutMs
      )
    })

    it("leaves the Ethereum read confirmation unset by default, so nodeop's defaults govern", async () => {
      const config = await ClusterConfigProvider.resolve(baseOptions())
      expect(config.ethereumRead).toEqual(
        createUnsetEthereumReadConfirmationConfig()
      )
    })

    it("persists a caller's Ethereum read confirmation", async () => {
      const config = await ClusterConfigProvider.resolve({
        ...baseOptions(),
        ethereumRead: { blockTag: EthereumReadBlockTag.safe }
      })
      expect(config.ethereumRead).toEqual({
        blockTag: EthereumReadBlockTag.safe,
        confirmations: null,
        maxFinalityLagSec: null
      })
    })

    it("rejects a confirmation depth beside a non-latest tag before any port is claimed", async () => {
      const bindResolve = jest.spyOn(BindConfigProvider, "resolve")
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          ethereumRead: {
            blockTag: EthereumReadBlockTag.finalized,
            confirmations: 12
          }
        })
      ).rejects.toThrow(/applies only to the latest block tag/)
      expect(bindResolve).not.toHaveBeenCalled()
    })

    it("rejects a caller query deadline when no API node is planned", async () => {
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          queryEngine: { timeoutMs: QueryEngineConfigProvider.DefaultTimeoutMs }
        })
      ).rejects.toThrow(
        /query-engine settings \(timeoutMs\) require at least one API node/
      )
    })

    it("rejects query-engine settings when no API node is planned", async () => {
      const bindResolve = jest.spyOn(BindConfigProvider, "resolve")
      await expect(
        ClusterConfigProvider.resolve({
          ...baseOptions(),
          queryEngine: { maxGroups: 100 }
        })
      ).rejects.toThrow(
        /query-engine settings \(maxGroups\) require at least one API node/
      )
      expect(bindResolve).not.toHaveBeenCalled()
    })
  })

  describe("resolve --bind-config classify/merge", () => {
    let environment: ResolveEnvironment
    let hostRegistryPath: string

    beforeEach(() => {
      hostRegistryPath = BindConfigProvider.registryPath()
      environment = fixtureResolveEnvironment("bind-config-")
    })
    afterEach(() => {
      environment.cleanup()
    })

    /** Write a JSON bind (config or partial override) to the temp dir. */
    function writeBindConfig(bind: unknown): string {
      const file = Path.join(environment.rootPath, "bind.json")
      Fs.writeFileSync(file, JSON.stringify(bind))
      return file
    }
    /** Base create options (fake host paths; binaries fixture-resolved). */
    function baseOptions(bindConfig: string, extra: object = {}) {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol",
        // The fixture bind fed in as a COMPLETE config carries ad-hoc and API pairs, and cardinality
        // is cross-checked per role — so the topology has to declare them.
        adHocCount: PersistedFixture.bind.nodeop.ports.adHoc.length,
        apiCount: PersistedFixture.bind.nodeop.ports.api.length,
        bindConfig,
        ...extra
      }
    }

    it("uses a COMPLETE bind config verbatim (ports not re-picked)", async () => {
      const bind = JSON.parse(JSON.stringify(PersistedFixture.bind)),
        config = await ClusterConfigProvider.resolve(
          baseOptions(writeBindConfig(bind))
        )
      expect(config.bind.kiod.port).toBe(bind.kiod.port)
      expect(config.bind.nodeop.ports.bios.http).toBe(
        bind.nodeop.ports.bios.http
      )
    })

    it("checks local Fetch compatibility of a COMPLETE bind config after CLI overrides", async () => {
      process.env[BindConfigProvider.RegistryPathEnvVar] = hostRegistryPath
      const bind = await BindConfigProvider.resolve(
          {},
          {
            adHocCount: PersistedFixture.bind.nodeop.ports.adHoc.length,
            apiCount: PersistedFixture.bind.nodeop.ports.api.length
          }
        ),
        port = bind.kiod.port,
        options = baseOptions(writeBindConfig(bind)),
        { FetchBlockedPorts } = BindConfigProvider,
        isBlocked = FetchBlockedPorts.has.bind(FetchBlockedPorts),
        policy = jest
          .spyOn(FetchBlockedPorts, "has")
          .mockImplementation(
            candidate => candidate === port || isBlocked(candidate)
          )
      try {
        await expect(ClusterConfigProvider.resolve(options)).rejects.toThrow(
          `--bind-config: locally bound ports blocked by Node Fetch: ${port}`
        )
        const replacement = await BindConfigProvider.findAvailable(
          BindConfigProvider.DefaultKiod
        )
        await expect(
          ClusterConfigProvider.resolve({
            ...options,
            bind: { kiod: { port: replacement } }
          })
        ).resolves.toMatchObject({ bind: { kiod: { port: replacement } } })
      } finally {
        policy.mockRestore()
      }
    })

    it("rejects an out-of-bounds Solana port window in a COMPLETE bind config", async () => {
      const bind = structuredClone(PersistedFixture.bind)
      bind.solana.ports.dynamicRange.last = MaximumPort + 1
      await expect(
        ClusterConfigProvider.resolve(baseOptions(writeBindConfig(bind)))
      ).rejects.toThrow(
        /invalid port range .* for --bind-config solana\.dynamicRange/
      )
    })

    it("rejects a COMPLETE bind config whose node cardinality mismatches the topology", async () => {
      const bind = JSON.parse(JSON.stringify(PersistedFixture.bind))
      bind.nodeop.ports.producers.push({ http: 19_999, p2p: 19_998 })
      await expect(
        ClusterConfigProvider.resolve(baseOptions(writeBindConfig(bind)))
      ).rejects.toThrow(
        /nodeop\.ports\.producers has 2 entries but the cluster topology expects 1/
      )
    })

    it("rejects a COMPLETE bind config whose api cardinality mismatches the topology", async () => {
      const bind = JSON.parse(JSON.stringify(PersistedFixture.bind))
      await expect(
        ClusterConfigProvider.resolve(
          baseOptions(writeBindConfig(bind), { apiCount: 0 })
        )
      ).rejects.toThrow(
        /nodeop\.ports\.api has 1 entries but the cluster topology expects 0/
      )
    })

    it("rejects a remote anvil bind without --external-outpost-config", async () => {
      const bind = JSON.parse(JSON.stringify(PersistedFixture.bind))
      bind.anvil.address = "10.0.0.5"
      await expect(
        ClusterConfigProvider.resolve(baseOptions(writeBindConfig(bind)))
      ).rejects.toThrow(/requires[\s\S]*external-outpost-config/)
    })

    it("merges a PARTIAL bind config over resolver defaults (file pins the kiod port)", async () => {
      const kiodPort =
        await BindConfigProvider.findAvailable(PartialMergeKiodPin)
      // findAvailable LOCKS the port in get-port's in-process cache. Release
      // the locks so resolve's PINNED draw can re-acquire the very port the
      // registry just vetted — without this the pin fails deterministically.
      await BindConfigProvider.clearPortLocks()
      const config = await ClusterConfigProvider.resolve(
        baseOptions(writeBindConfig({ kiod: { port: kiodPort } }))
      )
      expect(config.bind.kiod.port).toBe(kiodPort)
      expect(typeof config.bind.nodeop.ports.bios.http).toBe("number")
    })
  })

  describe("assertClusterPathSource", () => {
    it("throws when the options document AND an explicit --cluster-path both author it", () => {
      expect(() =>
        ClusterConfigProvider.assertClusterPathSource(
          { clusterPath: "/tmp/from-file" },
          true
        )
      ).toThrow(/clusterPath is authored twice/)
    })

    it("accepts a document clusterPath with no explicit flag (env is NOT a conflict)", () => {
      expect(() =>
        ClusterConfigProvider.assertClusterPathSource(
          { clusterPath: "/tmp/from-file" },
          false
        )
      ).not.toThrow()
    })

    it("accepts an explicit flag when the document does not author clusterPath", () => {
      expect(() =>
        ClusterConfigProvider.assertClusterPathSource(
          { epochDurationSec: 60 },
          true
        )
      ).not.toThrow()
      expect(() =>
        ClusterConfigProvider.assertClusterPathSource(null, true)
      ).not.toThrow()
    })
  })

  describe("external outposts vs underwriters", () => {
    let environment: ResolveEnvironment, externalConfigFile: string

    beforeEach(() => {
      environment = fixtureResolveEnvironment("external-underwriters-")
      externalConfigFile = fixtureExternalOutpostConfig(environment.rootPath)
    })

    afterEach(() => {
      environment.cleanup()
    })

    /** Base options for an EXTERNAL-outpost resolve. */
    function externalOptions(extra: object = {}) {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol",
        externalOutpostConfig: externalConfigFile,
        judgePublicKey: FixtureJudgePublicKey,
        panicPublicKey: FixturePanicPublicKey,
        ...extra
      }
    }

    it("rejects an EXPLICIT non-zero underwriterCount, naming the requested value", async () => {
      await expect(
        ClusterConfigProvider.resolve(externalOptions({ underwriterCount: 3 }))
      ).rejects.toThrow(/underwriterCount was set to 3/)
    })

    it("defaults to no retired swap-underwriter daemons", async () => {
      const config = await ClusterConfigProvider.resolve(externalOptions())
      expect(config.underwriterCount).toBe(0)
      expect(config.bind.nodeop.ports.underwriters).toEqual([])
    })

    it("accepts an EXPLICIT underwriterCount of 0", async () => {
      const config = await ClusterConfigProvider.resolve(
        externalOptions({ underwriterCount: 0 })
      )
      expect(config.underwriterCount).toBe(0)
      expect(config.externalOutposts).not.toBeNull()
    })

    it("defaults local mode to zero retired daemons", async () => {
      const config = await ClusterConfigProvider.resolve({
        clusterPath: Path.join(environment.rootPath, "local-cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol"
      })
      expect(config.underwriterCount).toBe(
        ClusterConfigProvider.DefaultUnderwriterCount
      )
    })
  })

  describe("external-outpost config loading", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("external-outpost-load-")
    })

    afterEach(() => {
      environment.cleanup()
    })

    it("carries the trusted config verbatim — every value, rpcUrl included", async () => {
      const outposts = fixtureExternalOutposts()
      outposts.ethereum.rpcUrl = "https://ethereum-rpc.external.example/"
      outposts.solana.rpcUrl = "https://solana-rpc.external.example/"
      const configFile = Path.join(environment.rootPath, "outposts.json")
      Fs.writeFileSync(
        configFile,
        ExternalOutpostConfigSchemaCodec.serialize(outposts)
      )
      const config = await ClusterConfigProvider.resolve({
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol",
        externalOutpostConfig: configFile,
        judgePublicKey: FixtureJudgePublicKey,
        panicPublicKey: FixturePanicPublicKey
      })
      expect(config.externalOutposts).toEqual(outposts)
    })

    it("refuses a config that fails the schema", async () => {
      const configFile = Path.join(environment.rootPath, "outposts.json")
      Fs.writeFileSync(
        configFile,
        JSON.stringify({ ethereum: { chainId: 1 }, solana: {} })
      )
      await expect(
        ClusterConfigProvider.resolve({
          clusterPath: Path.join(environment.rootPath, "cluster"),
          buildPath: environment.buildPath,
          ethereumPath: "/fake/eth",
          solanaPath: "/fake/sol",
          externalOutpostConfig: configFile,
          judgePublicKey: FixtureJudgePublicKey,
          panicPublicKey: FixturePanicPublicKey
        })
      ).rejects.toThrow()
    })
  })

  describe("external outposts vs mock data", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("external-mock-data-")
    })

    afterEach(() => {
      environment.cleanup()
    })

    /** Base options for a LOCAL-outpost resolve over the sandbox. */
    function localOptions(extra: ClusterBuildOptions = {}): ClusterBuildOptions {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol",
        ...extra
      }
    }

    /** Base options for an EXTERNAL-outpost resolve. */
    function externalOptions(
      extra: ClusterBuildOptions = {}
    ): ClusterBuildOptions {
      return localOptions({
        externalOutpostConfig: fixtureExternalOutpostConfig(environment.rootPath),
        judgePublicKey: FixtureJudgePublicKey,
        panicPublicKey: FixturePanicPublicKey,
        ...extra
      })
    }

    it("refuses exactly the two mock-data options", () => {
      expect(ClusterConfigProvider.MockDataOptionKeys).toEqual([
        "enableMockLiqPools",
        "enableMockSyndicationImport"
      ])
    })

    it("refuses before resolving anything else, so no port is claimed", async () => {
      // `buildPath` is asserted before `resolveBind`; omitting it fails there
      // unless the mock-data refusal runs first.
      await expect(
        ClusterConfigProvider.resolve({
          clusterPath: Path.join(environment.rootPath, "cluster"),
          externalOutpostConfig: fixtureExternalOutpostConfig(
            environment.rootPath
          ),
          enableMockLiqPools: true
        })
      ).rejects.toThrow(/Mock data cannot be seeded against external outposts/)
    })

    it.each(ClusterConfigProvider.MockDataOptionKeys)(
      "refuses %s, naming it",
      async key => {
        await expect(
          ClusterConfigProvider.resolve(externalOptions({ [key]: true }))
        ).rejects.toThrow(
          new RegExp(
            `Mock data cannot be seeded against external outposts \\(${key} `
          )
        )
      }
    )

    it("keeps batch-operator underwriting the caller's choice", async () => {
      const config = await ClusterConfigProvider.resolve(
        externalOptions({ enableBatchOperatorUnderwriting: true })
      )
      expect(config.batchOperatorUnderwriting).not.toBeNull()
      expect(config.enableMockLiqPools).toBe(false)
    })

    it("allows both mock flags against LOCAL outposts", async () => {
      const config = await ClusterConfigProvider.resolve(
        localOptions({
          enableMockLiqPools: true,
          enableMockSyndicationImport: true
        })
      )
      expect(config.enableMockLiqPools).toBe(true)
      expect(config.enableMockSyndicationImport).toBe(true)
    })
  })

  describe.each([
    {
      delegate: "judge",
      delegateAccount: Constants.JUDGE_ACCOUNT,
      optionKey: "judgePublicKey",
      signerArnOption: "judgeSignerArn",
      publicKey: FixtureJudgePublicKey,
      otherKeys: { panicPublicKey: FixturePanicPublicKey },
      holds: /bond\.judge rules every sysio\.bond request/,
      acts: /bond\.judge could never rule\./,
      exposes: /anyone could rule a sysio\.bond request/
    },
    {
      delegate: "panic",
      delegateAccount: Constants.PANIC_ACCOUNT,
      optionKey: "panicPublicKey",
      signerArnOption: "panicSignerArn",
      publicKey: FixturePanicPublicKey,
      otherKeys: { judgePublicKey: FixtureJudgePublicKey },
      holds: /andon\.panic pulls and clears the depot emergency stop/,
      acts: /andon\.panic could never pull or clear the depot emergency stop\./,
      exposes: /anyone could pull or clear the depot emergency stop/
    }
  ] as const)(
    "the $delegate key",
    ({ delegateAccount, optionKey, signerArnOption, publicKey, otherKeys, holds, acts, exposes }) => {
      const ethereumKey = PrivateKey.generate(KeyType.EM).toPublic()
      let environment: ResolveEnvironment

      beforeEach(() => {
        environment = fixtureResolveEnvironment(`${optionKey}-`)
      })

      afterEach(() => {
        environment.cleanup()
      })

      /** Base options for a LOCAL-outpost resolve over the sandbox. */
      function localOptions(extra: ClusterBuildOptions = {}): ClusterBuildOptions {
        return {
          clusterPath: Path.join(environment.rootPath, "cluster"),
          buildPath: environment.buildPath,
          ethereumPath: "/fake/eth",
          solanaPath: "/fake/sol",
          ...extra
        }
      }

      /** Base options for an EXTERNAL-outpost resolve that names the other delegate's key. */
      function externalOptions(extra: ClusterBuildOptions = {}): ClusterBuildOptions {
        return localOptions({
          externalOutpostConfig: fixtureExternalOutpostConfig(environment.rootPath),
          ...otherKeys,
          ...extra
        })
      }

      it("leaves the account on the cluster's initial key when a local build names none", async () => {
        const config = await ClusterConfigProvider.resolve(localOptions())
        expect(config[optionKey]).toBeNull()
      })

      it("persists the key a local build names", async () => {
        const config = await ClusterConfigProvider.resolve(
          localOptions({ [optionKey]: publicKey })
        )
        expect(config[optionKey]).toBe(publicKey)
      })

      it("lets a local build name the development key", async () => {
        const config = await ClusterConfigProvider.resolve(
          localOptions({ [optionKey]: Constants.DEV_K1_PUBLIC_KEY })
        )
        expect(config[optionKey]).toBe(
          PublicKey.from(Constants.DEV_K1_PUBLIC_KEY).toString()
        )
      })

      it.each([
        ["legacy", (key: PublicKey) => key.toLegacyString()],
        ["hex-payload", (key: PublicKey) => `PUB_K1_${Buffer.from(key.data.array).toString("hex")}`]
      ])("persists a %s spelling in the canonical one clio parses", async (_case, spell) => {
        const spelling = spell(PublicKey.from(publicKey))
        expect(spelling).not.toBe(publicKey)
        const config = await ClusterConfigProvider.resolve(
          localOptions({ [optionKey]: spelling })
        )
        expect(config[optionKey]).toBe(publicKey)
      })

      it.each(fixtureEthereumPublicKeySpellings(ethereumKey))(
        "persists an EM key spelled %s as its compressed point",
        async (_case, spelling) => {
          const config = await ClusterConfigProvider.resolve(
            localOptions({ [optionKey]: spelling })
          )
          expect(config[optionKey]).toBe(ethereumKey.toString())
        }
      )

      it("persists a WebAuthn key in the base58 spelling clio parses", async () => {
        const key = fixtureWebAuthnPublicKey(),
          spelling = `PUB_WA_${Base58.encodeRipemd160Check(key.data, KeyType.WA)}`
        // sdk-core writes this key as hex, which clio refuses.
        expect(key.toString()).not.toBe(spelling)
        await Promise.all(
          [spelling, key.toString()].map(async named => {
            const config = await ClusterConfigProvider.resolve(
              localOptions({ [optionKey]: named })
            )
            expect(config[optionKey]).toBe(spelling)
          })
        )
      })

      it("refuses a BLS key, which cannot sign a transaction", async () => {
        const resolved = ClusterConfigProvider.resolve(
          localOptions({
            [optionKey]: PrivateKey.generate(KeyType.BLS).toPublic().toString()
          })
        )
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is a BLS key, which cannot sign a transaction`)
        )
        await expect(resolved).rejects.toThrow(acts)
      })

      it.each([KeyType.ED, KeyType.EM, KeyType.R1])(
        "accepts a %s key, whose signatures the chain recovers",
        async type => {
          const named = PrivateKey.generate(type).toPublic().toString(),
            config = await ClusterConfigProvider.resolve(
              localOptions({ [optionKey]: named })
            )
          expect(config[optionKey]).toBe(named)
        }
      )

      it("refuses an external build that names no key for it, before claiming a port", async () => {
        // `buildPath` is asserted before `resolveBind`; omitting it fails there
        // unless the key refusal runs first.
        const resolved = ClusterConfigProvider.resolve({
          clusterPath: Path.join(environment.rootPath, "cluster"),
          externalOutpostConfig: fixtureExternalOutpostConfig(environment.rootPath),
          ...otherKeys
        })
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is required with externalOutpostConfig`)
        )
        await expect(resolved).rejects.toThrow(holds)
      })

      it("accepts an external build that names the key", async () => {
        const config = await ClusterConfigProvider.resolve(
          externalOptions({ [optionKey]: publicKey })
        )
        expect(config[optionKey]).toBe(publicKey)
      })

      it("accepts an external KMS build that names no key for it, custodying the key in KMS", async () => {
        const config = await ClusterConfigProvider.resolve(
          externalOptions(fixtureKMSOptions())
        )
        expect(config[optionKey]).toBeNull()
        expect(ClusterConfigProvider.custodiedDelegateAccounts(config)).toEqual([
          delegateAccount
        ])
      })

      it("refuses an external KMS build that names neither the key nor its signer", async () => {
        await expect(
          ClusterConfigProvider.resolve(
            externalOptions(fixtureKMSOptions({ [signerArnOption]: undefined }))
          )
        ).rejects.toThrow(
          new RegExp(
            `signatureProvider\\.kms\\.${signerArnOption} is required with externalOutpostConfig when ${optionKey} names no key`
          )
        )
      })

      it("refuses an external KMS build that names neither the key nor the delegate keys' admin", async () => {
        await expect(
          ClusterConfigProvider.resolve(
            externalOptions(fixtureKMSOptions({ delegateKeyAdminArn: undefined }))
          )
        ).rejects.toThrow(
          new RegExp(
            `signatureProvider\\.kms\\.delegateKeyAdminArn is required with externalOutpostConfig when ${optionKey} names no key`
          )
        )
      })

      it("accepts an external KMS build that names the key but no signer", async () => {
        const config = await ClusterConfigProvider.resolve(
          externalOptions({
            ...fixtureKMSOptions({ [signerArnOption]: undefined }),
            [optionKey]: publicKey
          })
        )
        expect(config[optionKey]).toBe(publicKey)
      })

      it.each([
        ["no ARN", "wire-signer"],
        ["an account root", "arn:aws:iam::123456789012:root"]
      ])("refuses a signer or admin that is %s", async (_case, arn) => {
        await Promise.all(
          [signerArnOption, "delegateKeyAdminArn"].map(option =>
            expect(
              ClusterConfigProvider.resolve(localOptions(fixtureKMSOptions({ [option]: arn })))
            ).rejects.toThrow(
              new RegExp(`signatureProvider\\.kms\\.${option} must be an IAM role or user ARN`)
            )
          )
        )
      })

      it("refuses an external SSM build without KMS that names no key for it", async () => {
        await expect(
          ClusterConfigProvider.resolve(externalOptions(fixtureSSMOptions()))
        ).rejects.toThrow(
          new RegExp(`${optionKey} is required with externalOutpostConfig without signatureProvider\\.kms`)
        )
      })

      it("refuses the development key against external outposts under KMS too", async () => {
        const resolved = ClusterConfigProvider.resolve(
          externalOptions({
            ...fixtureKMSOptions(),
            [optionKey]: Constants.DEV_K1_PUBLIC_KEY
          })
        )
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is the development key`)
        )
      })

      it("custodies the key of a local KMS build that names none, and not of one that names it", async () => {
        const unnamed = await ClusterConfigProvider.resolve(
            localOptions(fixtureKMSOptions())
          ),
          named = await ClusterConfigProvider.resolve(
            localOptions({ ...fixtureKMSOptions(), [optionKey]: publicKey })
          )
        expect(ClusterConfigProvider.custodiedDelegateAccounts(unnamed)).toContain(
          delegateAccount
        )
        expect(ClusterConfigProvider.custodiedDelegateAccounts(named)).not.toContain(
          delegateAccount
        )
      })

      it("custodies no key without KMS settings, where an unnamed delegate takes the initial key", async () => {
        const keyMode = await ClusterConfigProvider.resolve(localOptions()),
          ssmOnly = await ClusterConfigProvider.resolve(localOptions(fixtureSSMOptions()))
        expect(ClusterConfigProvider.custodiedDelegateAccounts(keyMode)).toEqual([])
        expect(ClusterConfigProvider.custodiedDelegateAccounts(ssmOnly)).toEqual([])
      })

      it.each([
        ["its legacy spelling", Constants.DEV_K1_PUBLIC_KEY],
        ["its PUB_K1 spelling", PublicKey.from(Constants.DEV_K1_PUBLIC_KEY).toString()],
        // The development private key signs for the same point as an EM key too.
        ...fixtureEthereumPublicKeySpellings(
          PublicKey.from(Constants.DEV_K1_PUBLIC_KEY)
        ).map(([spelling, key]) => [`an EM key on its point, ${spelling}`, key])
      ])("refuses the development key against external outposts, in %s", async (_case, developmentKey) => {
        const resolved = ClusterConfigProvider.resolve(
          externalOptions({ [optionKey]: developmentKey })
        )
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is the development key`)
        )
        await expect(resolved).rejects.toThrow(exposes)
      })

      it("refuses a 32-byte EM payload, which is no public key, instead of deriving one from it", async () => {
        const truncated = `PUB_EM_${Buffer.from(ethereumKey.data.array).subarray(1).toString("hex")}`,
          resolved = ClusterConfigProvider.resolve(
            localOptions({ [optionKey]: truncated })
          )
        await expect(resolved).rejects.toBeInstanceOf(NestedError)
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is not a public key`)
        )
      })

      it("refuses a value that is not a public key, keeping the parse error as its cause", async () => {
        const resolved = ClusterConfigProvider.resolve(
          localOptions({ [optionKey]: "not-a-key" })
        )
        await expect(resolved).rejects.toBeInstanceOf(NestedError)
        await expect(resolved).rejects.toThrow(
          new RegExp(`${optionKey} is not a public key`)
        )
        await expect(resolved).rejects.toHaveProperty("cause", expect.any(Error))
      })
    }
  )

  describe("resolveWithBiosKeys", () => {
    let environment: ResolveEnvironment

    beforeEach(() => {
      environment = fixtureResolveEnvironment("bios-keys-")
    })

    afterEach(() => {
      environment.cleanup()
    })

    /** Base options for a KEY-mode resolve. */
    function keyModeOptions() {
      return {
        clusterPath: Path.join(environment.rootPath, "cluster"),
        buildPath: environment.buildPath,
        ethereumPath: "/fake/eth",
        solanaPath: "/fake/sol"
      }
    }

    it("KEY mode returns the well-known dev bios keys — no generation, no SSM I/O", async () => {
      const resolved =
        await ClusterConfigProvider.resolveWithBiosKeys(keyModeOptions())
      expect(resolved.biosWire).toBe(KeyGenerator.BiosK1Key)
      expect(resolved.biosFinalizer).toBe(KeyGenerator.BiosBLSKey)
    })

    it("KEY mode's genesis authority stays byte-identical to the historical bootstrap", async () => {
      const { config } =
        await ClusterConfigProvider.resolveWithBiosKeys(keyModeOptions())
      expect(config.initialKey).toBe(KeyGenerator.BiosK1Key.publicKey)
      expect(config.initialFinalizerKey).toBe(KeyGenerator.BiosBLSKey.publicKey)
    })

    it("names each outpost chain's default consensus epoch and the economic default", () => {
      expect(ClusterConfigProvider.DefaultEthereumEpochDurationSec).toBe(60)
      expect(ClusterConfigProvider.DefaultSolanaEpochDurationSec).toBe(30)
      expect(ClusterConfigProvider.DefaultOutpostEpochDurationSec).toEqual({
        [Constants.ETHEREUM_CHAIN_CODENAME]: ClusterConfigProvider.DefaultEthereumEpochDurationSec,
        [Constants.SOLANA_CHAIN_CODENAME]: ClusterConfigProvider.DefaultSolanaEpochDurationSec
      })
      expect(ClusterConfigProvider.DefaultEconomicEpochDurationSec).toBe(300)
      expect(ClusterConfigProvider.MinimumEconomicEpochDurationSec).toBe(60)
    })

    it("runs each outpost chain at its own default and the economic clock at its default when the caller names no duration", async () => {
      const { config } =
        await ClusterConfigProvider.resolveWithBiosKeys(keyModeOptions())
      expect(config.epochDurationSec).toBeNull()
      expect(config.outpostEpochDurationSec).toEqual(
        ClusterConfigProvider.DefaultOutpostEpochDurationSec
      )
      expect(config.economicEpochDurationSec).toBe(
        ClusterConfigProvider.DefaultEconomicEpochDurationSec
      )
    })

    it("gives a chain the caller names no duration for its own default, beside a named chain", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        outpostEpochDurationSec: { [Constants.SOLANA_CHAIN_CODENAME]: 150 }
      })
      expect(config.epochDurationSec).toBeNull()
      expect(config.outpostEpochDurationSec).toEqual({
        [Constants.ETHEREUM_CHAIN_CODENAME]: ClusterConfigProvider.DefaultEthereumEpochDurationSec,
        [Constants.SOLANA_CHAIN_CODENAME]: 150
      })
      expect(config.economicEpochDurationSec).toBe(
        ClusterConfigProvider.DefaultEconomicEpochDurationSec
      )
    })

    it("persists the resolved durations, so a reload keeps each chain's default", async () => {
      const config = await ClusterConfigProvider.resolve(keyModeOptions()),
        reloaded = ClusterConfigProvider.deserialize(
          ClusterConfigProvider.serialize(config)
        )
      expect(reloaded.epochDurationSec).toBeNull()
      expect(reloaded.outpostEpochDurationSec).toEqual(
        ClusterConfigProvider.DefaultOutpostEpochDurationSec
      )
      expect(reloaded.economicEpochDurationSec).toBe(
        ClusterConfigProvider.DefaultEconomicEpochDurationSec
      )
    })

    it("keeps a caller's epoch duration over the default", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 60
      })
      expect(config.epochDurationSec).toBe(60)
    })

    it("gives every outpost chain the caller's epoch duration over its own default", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 60
      })
      expect(config.outpostEpochDurationSec).toEqual({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 60,
        [Constants.SOLANA_CHAIN_CODENAME]: 60
      })
    })

    it("keeps a caller's duration for one chain, the other at the epoch duration", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 60,
        outpostEpochDurationSec: { [Constants.SOLANA_CHAIN_CODENAME]: 150 }
      })
      expect(config.epochDurationSec).toBe(60)
      expect(config.outpostEpochDurationSec).toEqual({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 60,
        [Constants.SOLANA_CHAIN_CODENAME]: 150
      })
    })

    it("keeps a caller's duration for every chain, the default unused", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        outpostEpochDurationSec: {
          [Constants.ETHEREUM_CHAIN_CODENAME]: 90,
          [Constants.SOLANA_CHAIN_CODENAME]: 120
        }
      })
      expect(config.epochDurationSec).toBeNull()
      expect(config.outpostEpochDurationSec).toEqual({
        [Constants.ETHEREUM_CHAIN_CODENAME]: 90,
        [Constants.SOLANA_CHAIN_CODENAME]: 120
      })
      // Per-chain durations never reach the economic clock.
      expect(config.economicEpochDurationSec).toBe(
        ClusterConfigProvider.DefaultEconomicEpochDurationSec
      )
    })

    it.each([
      ["zero", 0],
      ["negative", -60],
      ["fractional", 60.5]
    ])("refuses a %s chain duration", async (_label, durationSec) => {
      await expect(
        ClusterConfigProvider.resolveWithBiosKeys({
          ...keyModeOptions(),
          outpostEpochDurationSec: { [Constants.ETHEREUM_CHAIN_CODENAME]: durationSec }
        })
      ).rejects.toThrow(
        new RegExp(`the ${Constants.ETHEREUM_CHAIN_CODENAME} consensus epoch duration must be a positive safe integer`)
      )
    })

    it("defaults the economic clock to the epoch duration, anchored at the chain head", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 60
      })
      expect(config.economicEpochDurationSec).toBe(60)
      expect(config.economicStartTime).toBeNull()
    })

    it.each([
      ["below", 15],
      ["just below", 59]
    ])(
      "raises an economic duration derived from an epoch duration %s the depot's economic floor to that floor",
      async (_label, epochDurationSec) => {
        const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
          ...keyModeOptions(),
          epochDurationSec
        })
        expect(config.outpostEpochDurationSec).toEqual({
          [Constants.ETHEREUM_CHAIN_CODENAME]: epochDurationSec,
          [Constants.SOLANA_CHAIN_CODENAME]: epochDurationSec
        })
        expect(config.economicEpochDurationSec).toBe(
          ClusterConfigProvider.MinimumEconomicEpochDurationSec
        )
      }
    )

    it("keeps a caller's economic duration as given, the floor applying only to the derived default", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 15,
        economicEpochDurationSec: 45
      })
      expect(config.economicEpochDurationSec).toBe(45)
    })

    it("keeps a caller's economic duration and past start", async () => {
      const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
        ...keyModeOptions(),
        epochDurationSec: 60,
        economicEpochDurationSec: 360,
        economicStartTime: "2026-11-01T06:00:00"
      })
      expect(config.epochDurationSec).toBe(60)
      expect(config.economicEpochDurationSec).toBe(360)
      expect(config.economicStartTime).toBe("2026-11-01T06:00:00")
    })

    it("refuses an economic start that is not a timestamp", async () => {
      await expect(
        ClusterConfigProvider.resolveWithBiosKeys({
          ...keyModeOptions(),
          economicStartTime: "last tuesday"
        })
      ).rejects.toThrow(/economicStartTime must be an ISO-8601 timestamp/)
    })

    it.each([
      ["a +00:00 offset", "2026-11-20T12:34:56+00:00", "2026-11-20T12:34:56"],
      ["a Z", "2026-11-20T12:34:56Z", "2026-11-20T12:34:56"],
      ["no zone, read as UTC", "2026-11-20T12:34:56.750", "2026-11-20T12:34:56"],
      ["a non-UTC offset", "2026-11-20T14:34:56+02:00", "2026-11-20T12:34:56"]
    ])(
      "normalizes an economic start with %s to the stamp seteconomy pushes",
      async (_form, economicStartTime, expected) => {
        const { config } = await ClusterConfigProvider.resolveWithBiosKeys({
          ...keyModeOptions(),
          economicStartTime
        })
        expect(config.economicStartTime).toBe(expected)
        // The bootstrap step normalizes with the same parser, so it pushes the persisted value.
        expect(WireClient.toChainSeconds(config.economicStartTime)).toBe(expected)
      }
    )

    it("plain resolve already carries the same genesis publics (config-only facade)", async () => {
      const config = await ClusterConfigProvider.resolve(keyModeOptions())
      expect(config.initialKey).toBe(KeyGenerator.BiosK1Key.publicKey)
      expect(config.initialFinalizerKey).toBe(KeyGenerator.BiosBLSKey.publicKey)
    })
  })
})
