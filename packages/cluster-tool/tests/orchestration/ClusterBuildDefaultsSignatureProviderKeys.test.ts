import Path from "node:path"
import { OperatorType } from "@wireio/opp-typescript-models"
import { KeyType, PrivateKey, PublicKey } from "@wireio/sdk-core"
import {
  AWSAccountName,
  SignatureProviderType
} from "@wireio/cluster-tool-shared"
import { Constants } from "@wireio/cluster-tool/Constants"
import type { ClusterBuildOptions } from "@wireio/cluster-tool/config"
import { ClusterBuildDefaults } from "@wireio/cluster-tool/orchestration"
import {
  FixtureJudgePublicKey,
  fixtureResolveEnvironment,
  type ResolveEnvironment
} from "../config/resolveEnvironmentFixture.js"
import {
  collectPhaseNames,
  collectStepNames,
  findPhase
} from "./clusterBuildFixture.js"

const mockSend = jest.fn()
// An SSM cluster ADOPTS its genesis keys from their parameters during config
// resolution (`ClusterConfigProvider.resolveWithBiosKeys`), so a suite that
// only asserts PHASE ORDERING still performs that read — answer it locally
// rather than reaching for real AWS credentials. Answering every id keeps
// generation (and its `clio` / `sys-util` shell-outs, which the fixture's
// build dir only stubs) out of the picture entirely.
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  GetParameterCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "GetParameter", input })),
  PutParameterCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ kind: "PutParameter", input }))
}))

/** The captured command input — only the parameter id is read here. */
interface MockCommandInput {
  Name: string
}

/** The shape the mocked `@aws-sdk/client-ssm` command constructors produce. */
interface MockCommand {
  kind: string
  input: MockCommandInput
}

/** SSM parameter `Type` carrying an encrypted value (the only type read). */
const SecureStringType = "SecureString"

/** The K1 SSM holds for each delegate account, distinct from the genesis key. */
const DelegateKey = PrivateKey.generate(KeyType.K1)

/** Whether `secretId` names a delegate account's key. */
function isDelegateSecretId(secretId: string): boolean {
  return Constants.DELEGATE_ACCOUNTS.some(account => secretId.includes(`/${account}/`))
}

/**
 * The private key SSM holds at `secretId`, chain-native: {@link DelegateKey} for a
 * delegate account, else the deterministic dev key for the curve `secretId` names.
 */
function publishedKey(secretId: string): string {
  if (isDelegateSecretId(secretId)) return DelegateKey.toNativeString()
  const keyType = secretId.slice(secretId.lastIndexOf("/") + 1)
  return PrivateKey.from(
    keyType === KeyType[KeyType.BLS]
      ? Constants.DEV_BLS_PRIVATE_KEY
      : Constants.DEV_K1_PRIVATE_KEY
  ).toNativeString()
}


describe("ClusterBuildDefaults — SSM signature-provider key-publication gating", () => {
  let environment: ResolveEnvironment

  beforeEach(() => {
    environment = fixtureResolveEnvironment("ssm-publish-")
    mockSend.mockReset()
    mockSend.mockImplementation(async ({ kind, input }: MockCommand) =>
      kind === "GetParameter"
        ? {
            Parameter: {
              Type: SecureStringType,
              Value: publishedKey(input.Name)
            }
          }
        : {}
    )
  })

  afterEach(() => {
    environment.cleanup()
  })

  function baseOptions() {
    return {
      clusterPath: Path.join(environment.rootPath, "cluster"),
      buildPath: environment.buildPath,
      ethereumPath: "/fake/eth",
      solanaPath: "/fake/sol"
    }
  }

  function ssmOptions(): ClusterBuildOptions {
    return {
      ...baseOptions(),
      signatureProvider: {
        type: SignatureProviderType.SSM,
        // No `awsRegions` — they derive from awsClusterNodeConfig.regions.
        ssm: { awsSecretIdPattern: "/wire/{cluster}/{account}/{keyType}" }
      },
      awsClusterNodeConfig: {
        account: AWSAccountName.dev,
        regions: ["us-east-1", "eu-west-1"],
        ssm: null,
        kms: null
      }
    }
  }

  it("omits both publish phases under the default KEY provider", async () => {
    const cluster = await ClusterBuildDefaults.create(baseOptions())
    const names = collectPhaseNames(cluster.children)
    expect(names).not.toContain("PublishNodeSignatureProviderKeys")
    expect(names).not.toContain("PublishOperatorSignatureProviderKeys")
  })

  it("publishes node keys AFTER WalletAndKeys and BEFORE any node starts (SSM)", async () => {
    const cluster = await ClusterBuildDefaults.create(ssmOptions())
    const names = collectPhaseNames(cluster.children)
    const publishIndex = names.indexOf("PublishNodeSignatureProviderKeys")
    // Directly after `OperatorKeys`, which follows `ProducerIdentities` and `WalletAndKeys`:
    // the walker publishes each producer ACCOUNT's keys too, and reads them off the key store
    // — so it has to run after they are materialized and before any node fetches them.
    expect(publishIndex).toBe(names.indexOf("OperatorKeys") + 1)
    expect(names.indexOf("OperatorKeys")).toBe(
      names.indexOf("ProducerIdentities") + 1
    )
    expect(names.indexOf("ProducerIdentities")).toBe(
      names.indexOf("WalletAndKeys") + 1
    )
    // The consumers — the SSM-spec'd producer nodes — start strictly after.
    expect(publishIndex).toBeLessThan(names.indexOf("BiosNode"))
    expect(publishIndex).toBeLessThan(names.indexOf("ProducerNodes"))
  })

  it("publishes operator keys right behind the node keys — AFTER OperatorKeys materializes them, BEFORE any node, provisioning or daemon (SSM)", async () => {
    const cluster = await ClusterBuildDefaults.create(ssmOptions())
    const names = collectPhaseNames(cluster.children)
    const publishIndex = names.indexOf("PublishOperatorSignatureProviderKeys")
    // The batch operators' keys exist from `OperatorKeys` on, so their parameters are
    // written in prerequisites alongside the node keys rather than after provisioning.
    expect(publishIndex).toBe(
      names.indexOf("PublishNodeSignatureProviderKeys") + 1
    )
    expect(publishIndex).toBeGreaterThan(names.indexOf("OperatorKeys"))
    expect(publishIndex).toBeLessThan(names.indexOf("BiosNode"))
    expect(publishIndex).toBeLessThan(names.indexOf("Create batchops & uws"))
    expect(publishIndex).toBeLessThan(names.indexOf("OperatorNodes"))
  })

  it("creates each unnamed delegate account under the K1 SSM holds for it, seeded into the key store (SSM)", async () => {
    const cluster = await ClusterBuildDefaults.create(ssmOptions())
    Constants.DELEGATE_ACCOUNTS.forEach(account => {
      const delegate = cluster.context.keyStore.assertOperator(account)
      expect(delegate).toMatchObject({
        label: account,
        publicationLabel: account,
        account,
        type: OperatorType.UNKNOWN
      })
      expect(PublicKey.from(delegate.wire.publicKey).equals(DelegateKey.toPublic())).toBe(true)
    })
    ;[
      ["PanicAccount", Constants.PANIC_ACCOUNT],
      ["JudgeAccount", Constants.JUDGE_ACCOUNT]
    ].forEach(([phase, account]) =>
      expect(findPhase(cluster.children, phase).steps[0].input).toMatchObject({
        account,
        publicKey: cluster.context.keyStore.assertOperator(account).wire.publicKey
      })
    )
    expect(
      PublicKey.from(cluster.context.config.initialKey).equals(DelegateKey.toPublic())
    ).toBe(false)
  })

  it("publishes each custodied delegate's K1, and nothing else of it, with the genesis keys (SSM)", async () => {
    const cluster = await ClusterBuildDefaults.create(ssmOptions()),
      published = findPhase(cluster.children, "PublishNodeSignatureProviderKeys").steps.map(
        step => step.name
      ),
      steps = collectStepNames(cluster.children)
    Constants.DELEGATE_ACCOUNTS.forEach(account => {
      expect(published).toContain(`publish-${account}-${KeyType[KeyType.K1]}`)
      expect(steps.filter(step => step.startsWith(`publish-${account}-`))).toHaveLength(1)
    })
  })

  it("creates a delegate's K1 when SSM holds none, and publishes it (SSM)", async () => {
    mockSend.mockImplementation(async ({ kind, input }: MockCommand) => {
      if (kind !== "GetParameter") return {}
      if (isDelegateSecretId(input.Name))
        throw Object.assign(new Error(`Parameter ${input.Name} not found.`), {
          name: "ParameterNotFound"
        })
      return { Parameter: { Type: SecureStringType, Value: publishedKey(input.Name) } }
    })
    const cluster = await ClusterBuildDefaults.create(ssmOptions()),
      judge = cluster.context.keyStore.assertOperator(Constants.JUDGE_ACCOUNT)
    expect(judge.wire.type).toBe(KeyType.K1)
    expect(PublicKey.from(judge.wire.publicKey).equals(DelegateKey.toPublic())).toBe(false)
    expect(findPhase(cluster.children, "JudgeAccount").steps[0].input).toMatchObject({
      publicKey: judge.wire.publicKey
    })
    expect(collectStepNames(cluster.children)).toContain(
      `publish-${Constants.JUDGE_ACCOUNT}-${KeyType[KeyType.K1]}`
    )
  })

  it("creates a delegate account under the key the caller names, custodying nothing for it (SSM)", async () => {
    const cluster = await ClusterBuildDefaults.create({
        ...ssmOptions(),
        judgePublicKey: FixtureJudgePublicKey
      }),
      steps = collectStepNames(cluster.children)
    expect(cluster.context.keyStore.operator(Constants.JUDGE_ACCOUNT)).toBeUndefined()
    expect(findPhase(cluster.children, "JudgeAccount").steps[0].input).toMatchObject({
      publicKey: FixtureJudgePublicKey
    })
    expect(steps.filter(step => step.startsWith(`publish-${Constants.JUDGE_ACCOUNT}-`))).toEqual([])
    // The other delegate is still custodied.
    expect(steps).toContain(`publish-${Constants.PANIC_ACCOUNT}-${KeyType[KeyType.K1]}`)
  })

  it("custodies no delegate key under the default KEY provider", async () => {
    const cluster = await ClusterBuildDefaults.create(baseOptions())
    Constants.DELEGATE_ACCOUNTS.forEach(account =>
      expect(cluster.context.keyStore.operator(account)).toBeUndefined()
    )
    expect(findPhase(cluster.children, "JudgeAccount").steps[0].input).toMatchObject({
      publicKey: cluster.context.config.initialKey
    })
  })
})
