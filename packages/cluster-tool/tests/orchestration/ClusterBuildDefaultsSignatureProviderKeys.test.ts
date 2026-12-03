import Path from "node:path"
import { KeyType, PrivateKey } from "@wireio/sdk-core"
import {
  AWSAccountName,
  SignatureProviderType
} from "@wireio/cluster-tool-shared"
import { Constants } from "@wireio/cluster-tool/Constants"
import {
  ClusterConfigProvider,
  type ClusterBuildOptions
} from "@wireio/cluster-tool/config"
import { ClusterBuildDefaults } from "@wireio/cluster-tool/orchestration"
import {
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

const mockKmsSend = jest.fn()
// A KMS cluster's delegate keys are adopted or created by a reported step when the
// build RUNS; composing it must never reach KMS.
jest.mock("@aws-sdk/client-kms", () => ({
  ...jest.requireActual("@aws-sdk/client-kms"),
  KMSClient: jest.fn().mockImplementation(() => ({ send: mockKmsSend }))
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

/** The deterministic dev private key, chain-native, for the curve `secretId` names. */
function publishedKey(secretId: string): string {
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

  /** {@link ssmOptions} with KMS settings for the outpost curves, naming the delegates' signers and admin. */
  function kmsOptions(): ClusterBuildOptions {
    const ssm = ssmOptions()
    return {
      ...ssm,
      signatureProvider: {
        ...ssm.signatureProvider,
        kms: {
          awsKeyAliasPattern: "alias/wire/{cluster}/{account}/{keyType}",
          awsRegion: "us-east-1",
          keyTypes: [KeyType.EM, KeyType.ED],
          judgeSignerArn: "arn:aws:iam::123456789012:role/wire-judge-signer",
          panicSignerArn: "arn:aws:iam::123456789012:role/wire-panic-signer",
          delegateKeyAdminArn: "arn:aws:iam::123456789012:role/wire-governance-admin"
        }
      }
    }
  }

  it("composes one delegate key step per unnamed delegate before the delegate accounts on a KMS cluster, calling KMS only when it runs", async () => {
    mockKmsSend.mockReset()
    const cluster = await ClusterBuildDefaults.create(kmsOptions()),
      names = collectPhaseNames(cluster.children),
      steps = collectStepNames(cluster.children)
    expect(names.indexOf("DelegateKeys")).toBeGreaterThan(-1)
    expect(names.indexOf("DelegateKeys")).toBeLessThan(names.indexOf("PanicAccount"))
    expect(findPhase(cluster.children, "DelegateKeys").steps.map(step => step.input)).toEqual(
      ClusterConfigProvider.custodiedDelegateAccounts(cluster.context.config).map(account => ({
        kind: "KeySteps.AdoptOrCreateDelegateKeyInput",
        account
      }))
    )
    expect(steps.indexOf(`adopt-or-create-${Constants.PANIC_ACCOUNT}-key`)).toBeLessThan(
      steps.indexOf("create-panic-account")
    )
    expect(steps.indexOf(`adopt-or-create-${Constants.JUDGE_ACCOUNT}-key`)).toBeLessThan(
      steps.indexOf("create-judge-account")
    )
    expect(mockKmsSend).not.toHaveBeenCalled()
  })

  it("makes no KMS call for a launch configuration compose refuses", async () => {
    mockKmsSend.mockReset()
    await expect(
      ClusterBuildDefaults.create({ ...kmsOptions(), terminateWindowMs: 1 })
    ).rejects.toThrow(/terminate_window_ms 1/)
    expect(mockKmsSend).not.toHaveBeenCalled()
  })

  it("composes no delegate key step on an SSM cluster without KMS settings", async () => {
    const cluster = await ClusterBuildDefaults.create(ssmOptions())
    expect(collectPhaseNames(cluster.children)).not.toContain("DelegateKeys")
  })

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
})
