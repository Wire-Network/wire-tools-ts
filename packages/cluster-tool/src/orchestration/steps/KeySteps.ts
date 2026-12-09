import Assert from "node:assert"
import { asOption, Either } from "@3fv/prelude-ts"
import { isEqual, range, uniq } from "lodash"
import { match } from "ts-pattern"
import { KeyType, PrivateKey } from "@wireio/sdk-core"
import { OperatorType } from "@wireio/opp-typescript-models"
import { NestedError } from "@wireio/shared"
import {
  isKMSCustodiableKeyType,
  KMSCustodiedKeyTypes,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  type ClusterConfig,
  type KeyCustodySettings,
  type KMSCustodiedKeyType
} from "@wireio/cluster-tool-shared"
import type { Tag } from "@aws-sdk/client-ssm"
import type { Tag as KMSTag } from "@aws-sdk/client-kms"
import { eachSeries, mapSeries } from "../../utils/asyncUtils.js"
import {
  ethereumKeyPairFromKmsPublicKey,
  keyPairFromPrivate,
  privateKeyFromNativeString,
  solanaKeyPairFromKmsPublicKey,
  wireKeyPairFromKmsPublicKey
} from "../../utils/keyPairUtils.js"
import { Constants } from "../../Constants.js"
import { KeyGenerator } from "../../clients/wire/KeyGenerator.js"
import { WireWallet } from "../../clients/wire/WireWallet.js"
import { ClusterConfigProvider } from "../../config/ClusterConfigProvider.js"
import { KMSClientProvider } from "../../config/KMSClientProvider.js"
import { NodeConfig, NodeRole } from "../../config/NodeConfig.js"
import { SSMClientProvider } from "../../config/SSMClientProvider.js"
import { STSClientProvider } from "../../config/STSClientProvider.js"
import { getLogger } from "../../logging/Logger.js"
import { Report } from "../../report/Report.js"
import { StepExtraRecorder } from "../../report/tools/StepExtraRecorder.js"
import type { KeyPair, SigningKeySet } from "../../types/KeyPair.js"
import { isNotEmpty } from "../../utils/predicateUtils.js"
import { ClusterBuildContext } from "../ClusterBuildContext.js"
import { ClusterBuildPhase } from "../ClusterBuildPhase.js"
import type { ClusterBuildParent } from "../ClusterBuildPhaseBase.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../ClusterBuildStep.js"
import { ClusterKeyStore } from "../outputs/ClusterKeyStore.js"
import type { StepInput } from "../StepRunner.js"

const log = getLogger(__filename)

/** Steps that generate the cluster {@link ClusterKeyStore} + set up the kiod wallet. */
export namespace KeySteps {
  /**
   * SSM tag key recording which platform version a published key belongs to.
   * Its value is the cluster's `signatureProvider.ssm.version`; absent when the
   * cluster's SSM settings carry no version.
   */
  export const PlatformVersionTagKey = "wire:platform-version"

  /**
   * The {@link KeyGenerator.Context} every key-generation site in a run shares:
   * the build's `sys-util`. Resolved in ONE place so every site generates with
   * the same tooling. Every key the facade mints is random — there is no
   * mnemonic, seed or index to thread through here.
   *
   * @param ctx - The build context.
   * @returns The generation context.
   */
  export function keyGeneratorContext(ctx: ClusterBuildContext): KeyGenerator.Context {
    return KeyGenerator.context(ctx.config.buildPath)
  }

  /**
   * Generate the cluster's key material — one K1+BLS set per producer node —
   * and store it in {@link ClusterKeyStore} for downstream node-config, wallet,
   * authex, and registration steps. Operator identities accumulate into the
   * same store from their own materialization steps.
   */
  export function planGenerateNodeKeys<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, null> {
    return ClusterBuildStep.create<C, null>(
      actor,
      name,
      description,
      options,
      null,
      runGenerateNodeKeys
    )
  }

  /** Named runner — generate node + operator keys into `ctx.outputs`. */
  export async function runGenerateNodeKeys<C extends ClusterBuildContext>(
    ctx: C,
    _input: null,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const keyContext = keyGeneratorContext(ctx)
    // Producer NODE signing sets (K1+BLS per node), pushed into THE key store.
    // Operator identities (producer / batch / underwriter accounts) accumulate
    // into the same store per-label as their provisioning phases materialize
    // them — producers referencing their node's set from here.
    //
    // The nodes come from `NodeConfig.plan`, the SAME source
    // `signatureProviderKeyPublications` enumerates, so a node's secret-id
    // `{account}` segment here and at publish time can never drift.
    const nodes: ClusterKeyStore.NodeKeys[] = await mapSeries(
      producerNodes(ctx.config),
      async node => ({
        index: node.index,
        keys: await adoptOrCreateProducerKeySet(
          ctx.config,
          keyContext,
          node.name,
          `producer ${node.name} signing set`
        )
      })
    )
    ctx.keyStore.pushNodes(...nodes)
  }

  /** Input for {@link planImportPersistedKey}. */
  export interface ImportPersistedKeyInput extends StepInput {
    readonly kind: "KeySteps.ImportPersistedKeyInput"
    /** The key's durable handle ({@link WireWallet.createKey}). */
    readonly keyName: string
    /** The key's public half: the Report's record, and what the persisted key must match. */
    readonly publicKey: string
  }

  /**
   * Import a persisted WIRE key ({@link WireWallet.createKey}) into the kiod
   * wallet, so the account it controls can sign — a flow's identity whose key
   * its pre-bootstrap stage created, so its plan already carries the public
   * half. The runner refuses a persisted key whose public half is not
   * `publicKey`.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param keyName - The key's durable handle.
   * @param publicKey - The key's public half.
   * @returns The definition step.
   */
  export function planImportPersistedKey<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    keyName: string,
    publicKey: string
  ): ClusterBuildStep<C, ImportPersistedKeyInput> {
    return ClusterBuildStep.create<C, ImportPersistedKeyInput>(
      actor,
      name,
      description,
      options,
      { kind: "KeySteps.ImportPersistedKeyInput", keyName, publicKey },
      runImportPersistedKey
    )
  }

  /** Named runner — read the key back by handle, then ONE wallet import of its private half. */
  export async function runImportPersistedKey<C extends ClusterBuildContext>(
    ctx: C,
    input: ImportPersistedKeyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const keyPair = WireWallet.loadKeyPair(ctx.config.dataPath, input.keyName)
    Assert.strictEqual(
      keyPair.publicKey,
      input.publicKey,
      `KeySteps: the WIRE key persisted as "${input.keyName}" is not the planned ${input.publicKey}`
    )
    const wallet = await ctx.wire.wallet.getOrCreate()
    await wallet.addPrivateKey(keyPair.privateKey)
  }

  /**
   * Open the kiod wallet and import every key needed for the run: the BIOS dev
   * K1 + BLS keys plus every generated node K1/BLS and operator K1. Requires
   * {@link planGenerateNodeKeys} to have run first.
   */
  export function planCreateWallet<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, null> {
    return ClusterBuildStep.create<C, null>(
      actor,
      name,
      description,
      options,
      null,
      runCreateWallet
    )
  }

  /** Named runner — `wallet.getOrCreate()` then import the BIOS + generated keys. */
  export async function runCreateWallet<C extends ClusterBuildContext>(
    ctx: C,
    _input: null,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const wallet = await ctx.wire.wallet.getOrCreate(),
      nodeKeys = ctx.keyStore.nodes.flatMap(node => [
        node.keys.wire.privateKey,
        node.keys.wireFinalizer.privateKey
      ]),
      // The GENESIS identities, from the key store rather than the dev
      // constants. Under SSM `resolveWithBiosKeys` GENERATES these, and
      // `genesis.initial_key` carries the generated public half — so importing
      // `DEV_K1_PRIVATE_KEY` here left the wallet unable to sign as `sysio` for
      // every bootstrap action (setcode, feature activation, setprodkeys).
      // Under KEY/KIOD the seeded values ARE the dev keys, so this is
      // byte-identical there.
      genesisKeys = asOption(ctx.keyStore.operator(NodeConfig.BiosName))
        .map(identity =>
          [identity.wire?.privateKey, identity.wireFinalizer?.privateKey].filter(
            isNotEmpty
          )
        )
        .getOrElse([])
    // DEDUPED: `kiod` rejects a re-import with `key_exist_exception`.
    //
    // Each batch/underwriter operator's UNIQUE wire key is imported by its own
    // materialize step.
    await wallet.addPrivateKey(...new Set([...genesisKeys, ...nodeKeys]))
  }

  // ── D21 adopt-existing (the GENERATION seam) ───────────────────────────────

  /**
   * Obtain `account`'s `keyType` signing key: ADOPT the key the custody store
   * already holds — the SSM parameter, or the KMS key behind the rendered alias
   * for a KMS-custodied key — else GENERATE a new one (in KMS, for a
   * KMS-custodied key; a random local pair otherwise). Which keys KMS
   * custodies is `ClusterConfigProvider.custodySource`'s decision: the curves
   * `kms.keyTypes` names, a K1 among them for a BATCH OPERATOR's account only
   * (a producer node's block-signing K1 always stays in SSM — nodeop requires
   * it local).
   *
   * D21 — an existing key is the account's DURABLE key identity and is never
   * regenerated. The read happens HERE, where key material is FIRST created,
   * and deliberately NOT at publication time: a producer node's keys are
   * imported into the kiod wallet and rendered into its `config.ini` right
   * after generation, and an operator's identity sets its ON-CHAIN authority
   * (`newaccount`) and both authex links, all long before its publish step
   * runs. Adopting at publish time would leave SSM holding key B while the
   * wallet, the chain authority, both links and the emitted external config all
   * held key A — silently, and only on the SECOND create in an account.
   *
   * The batch-operator key policy gates the CREATE arm: under
   * {@link SignatureProviderKeyPolicy.adoptOnly} a bootstrap batch operator's
   * missing key fails the step naming the id, because a real launch pre-creates
   * and pre-funds those keys and a silently minted replacement would orphan
   * that funding. Every other identity, and every operator under
   * `adoptOrCreate`, creates as before.
   *
   * Under a non-SSM provider there is no custody store to adopt from and this
   * is exactly `KeyGenerator.create` (plus the policy gate).
   *
   * @param config - The resolved cluster config.
   * @param keyType - The curve to obtain.
   * @param account - The key's DURABLE handle (the secret-id / alias `{account}`).
   * @param keyContext - The tooling the generation backends require.
   * @param options - Generation extras (the purpose).
   * @returns The adopted or generated pair.
   */
  export async function adoptOrCreateSignatureProviderKey<T extends KeyType>(
    settings: KeyCustodySettings,
    keyType: T,
    account: string,
    keyContext: KeyGenerator.Context,
    options: KeyGenerator.CreateOptions = {}
  ): Promise<KeyPair<T>> {
    const source = ClusterConfigProvider.custodySource(
        settings,
        account,
        keyType
      ),
      adopted = await match(source?.type)
        .with(SignatureProviderType.KMS, () =>
          adoptKMSKey(settings, source, account, keyType)
        )
        .with(SignatureProviderType.SSM, () =>
          adoptSSMKey(settings, source, account, keyType)
        )
        .otherwise(async (): Promise<KeyPair> => null)
    // The ONE cast — the adopt backends return the concrete curve's pair.
    if (adopted != null) return adopted as KeyPair<T>
    assertKeyCreatable(settings, account, keyType, source)
    return source?.type === SignatureProviderType.KMS
      ? ((await createKMSKey(settings, source, account, keyType, options)) as KeyPair<T>)
      : KeyGenerator.create(keyType, keyContext, options)
  }

  /** Input for {@link planAdoptOrCreateDelegateKey}. */
  export interface AdoptOrCreateDelegateKeyInput extends StepInput {
    readonly kind: "KeySteps.AdoptOrCreateDelegateKeyInput"
    /** The custodied delegate account (`ClusterConfigProvider.custodiedDelegateAccounts`). */
    readonly account: Constants.DelegateAccount
  }

  /**
   * Adopt or create a custodied delegate account's K1 key in KMS by its alias
   * ({@link runAdoptOrCreateDelegateKey}). Composed before the step that creates
   * the account, which reads the key from the key store when it runs.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param account - The custodied delegate account.
   * @returns The step.
   */
  export function planAdoptOrCreateDelegateKey<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    account: Constants.DelegateAccount
  ): ClusterBuildStep<C, AdoptOrCreateDelegateKeyInput> {
    return ClusterBuildStep.create<C, AdoptOrCreateDelegateKeyInput>(
      actor,
      name,
      description,
      options,
      { kind: "KeySteps.AdoptOrCreateDelegateKeyInput", account },
      runAdoptOrCreateDelegateKey
    )
  }

  /**
   * Named runner — adopt or create the delegate's KMS K1 through
   * {@link adoptOrCreateSignatureProviderKey}, as a batch operator's KMS key is (a
   * new key carries `KMSClientProvider.delegateKeyPolicy`); refuse a development key
   * against external outposts (`ClusterConfigProvider.assertCustodiedDelegateKey`);
   * and store it in the key store under the account name. A KMS key never enters
   * kiod: the bootstrap key still signs a delegated `andon` or `bond` permission
   * through its `sysio@active` member.
   */
  export async function runAdoptOrCreateDelegateKey<C extends ClusterBuildContext>(
    ctx: C,
    input: AdoptOrCreateDelegateKeyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { account } = input
    // Adopting and creating both need the principals the key policy names.
    ClusterConfigProvider.assertDelegateKeyAdminArn(ctx.config)
    ClusterConfigProvider.assertDelegateSignerArn(ctx.config, account)
    const wire = await adoptOrCreateSignatureProviderKey(
        ctx.config,
        KeyType.K1,
        account,
        keyGeneratorContext(ctx),
        { purpose: `${account} owner and active` }
      )
    ClusterConfigProvider.assertCustodiedDelegateKey(ctx.config, account, wire.publicKey)
    ctx.keyStore.setOperator({
      label: account,
      publicationLabel: account,
      account,
      type: OperatorType.UNKNOWN,
      wire
    })
  }

  /**
   * The custody REFERENCE of a source — `SSM:<secretId>` or
   * `KMS:<region>:<alias>` — the public, material-free pointer a key listing
   * reports.
   *
   * @param source - An SSM / KMS custody source.
   * @returns The rendered reference.
   */
  export function custodyReference(
    source: KeyGenerator.SignatureProviderSource
  ): string {
    return `${source.type}:${custodyId(source)}`
  }

  /** The id a custody source adopts by, for diagnostics (`<region>:<alias>` / the secret id). */
  function custodyId(source: KeyGenerator.SignatureProviderSource): string {
    return match(source.type)
      .with(
        SignatureProviderType.KMS,
        () => `${source.awsKmsRegion}:${source.awsKmsKeyId}`
      )
      .otherwise(() => source.awsSecretId)
  }

  /** Adopt the SSM parameter the AWS account already holds under the rendered secret id, or nothing. */
  async function adoptSSMKey(
    settings: KeyCustodySettings,
    source: KeyGenerator.SignatureProviderSource,
    account: string,
    keyType: KeyType
  ): Promise<KeyPair> {
    const secretId = source.awsSecretId,
      adopted = await SSMClientProvider.getParameterAcrossRegions(
        replicationRegions(settings),
        secretId
      )
    if (adopted == null) return null
    log.info(
      `[keys] adopting the existing ${KeyType[keyType]} key for ${account} from ${secretId} — NOT regenerating`
    )
    StepExtraRecorder.note(
      `adopted ${account}'s existing ${KeyType[keyType]} key from SSM`,
      { account, keyType: KeyType[keyType], secretId }
    )
    return keyPairFromPrivate(keyType, adopted)
  }

  /**
   * The curve of a KMS source, narrowed to the ones KMS can custody — a source
   * for any other curve is a renderer bug, not a configuration a key can be
   * adopted or created for.
   */
  function assertKMSCustodiableKeyType(
    keyType: KeyType,
    account: string
  ): KMSCustodiedKeyType {
    if (isKMSCustodiableKeyType(keyType)) return keyType
    throw new Error(
      `KeySteps: ${account}'s ${KeyType[keyType]} key cannot live in KMS — KMS custodies ${KMSCustodiedKeyTypes.map(
        curve => KeyType[curve]
      ).join(", ")} keys only`
    )
  }

  /**
   * The stored pair of a KMS key's public identity: K1 → the wire pair
   * (`PUB_K1_…`, a batch operator's account key), EM → the ethereum pair
   * (`PUB_EM_…` + address), ED → the solana pair (`PUB_ED_…`); each carries the
   * source's key reference and NO material.
   */
  function kmsKeyPair(
    identity: KMSClientProvider.PublicKey,
    source: KeyGenerator.SignatureProviderSource
  ): KeyPair {
    const { awsKmsRegion, awsKmsKeyId } = source
    return match(identity.keyType)
      .with(KeyType.K1, () =>
        wireKeyPairFromKmsPublicKey(identity.publicKey, awsKmsRegion, awsKmsKeyId)
      )
      .with(KeyType.EM, () =>
        ethereumKeyPairFromKmsPublicKey(identity.publicKey, awsKmsRegion, awsKmsKeyId)
      )
      .with(KeyType.ED, () =>
        solanaKeyPairFromKmsPublicKey(identity.publicKey, awsKmsRegion, awsKmsKeyId)
      )
      .exhaustive()
  }

  /**
   * Adopt the KMS key behind the rendered alias, or nothing. The adopted pair
   * carries the key's public identity and its reference — never material. The
   * note records whether the key is multi-Region. A single-Region key is
   * adopted all the same — it keeps working — but WARNED about: AWS fixes the
   * property at creation, so it can never be replicated into another region,
   * and a multi-Region key means a NEW key under a NEW alias, which the
   * `kms.version` alias segment mints as a new generation.
   */
  async function adoptKMSKey(
    settings: KeyCustodySettings,
    source: KeyGenerator.SignatureProviderSource,
    account: string,
    keyType: KeyType
  ): Promise<KeyPair> {
    const { awsKmsRegion, awsKmsKeyId } = source,
      existing = await KMSClientProvider.tryGetPublicKey(
        awsKmsRegion,
        awsKmsKeyId,
        assertKMSCustodiableKeyType(keyType, account)
      )
    if (existing == null) return null
    if (Constants.isDelegateAccount(account)) {
      await assertDelegateKeyFamily(settings, source, account, existing.keyArn)
    }
    log.info(
      `[keys] adopting the existing ${KeyType[keyType]} key for ${account} from KMS ${awsKmsRegion}:${awsKmsKeyId} (${existing.keyArn}) — NOT regenerating`
    )
    if (!existing.multiRegion) {
      log.warn(
        `[keys] ${account}'s ${KeyType[keyType]} key ${existing.keyArn} (KMS ${awsKmsRegion}:${awsKmsKeyId}) is a single-Region key — it can never be replicated into another region (AWS fixes the multi-Region property at creation); a multi-Region key needs a NEW key under a NEW alias, which the kms.version alias segment mints as a new generation`
      )
    }
    StepExtraRecorder.note(
      `adopted ${account}'s existing ${KeyType[keyType]} key from KMS`,
      {
        account,
        keyType: KeyType[keyType],
        awsKmsRegion,
        awsKmsKeyId,
        keyArn: existing.keyArn,
        multiRegion: existing.multiRegion
      }
    )
    return kmsKeyPair(existing, source)
  }

  /**
   * Refuse to adopt a delegate account's KMS key unless every key sharing its key
   * material — the key, or a multi-Region key's primary and every replica, each in its
   * own region, consistently described — was generated in KMS, carries only the
   * default key policy, that policy is exactly the one {@link createKMSKey} would set
   * (`KMSClientProvider.delegateKeyPolicy` for the key's account and the configured
   * admin and signer), and carries no grant. Anything else may let another principal
   * sign or change who signs.
   */
  async function assertDelegateKeyFamily(
    settings: KeyCustodySettings,
    source: KeyGenerator.SignatureProviderSource,
    account: Constants.DelegateAccount,
    keyArn: string
  ): Promise<void> {
    const adminArn = ClusterConfigProvider.assertDelegateKeyAdminArn(settings),
      signerArn = ClusterConfigProvider.assertDelegateSignerArn(settings, account),
      remedy = `fix it, or name ${account}'s public key (${ClusterConfigProvider.delegatePublicKeyOption(account)}) instead`,
      keys = await KMSClientProvider.relatedKeys(source.awsKmsRegion, keyArn)
    await eachSeries(keys, async ({ arn, region, origin, generatedInKMS }) => {
      const key = `${account}'s KMS key ${arn} in ${region} (alias ${source.awsKmsKeyId})`
      Assert.ok(
        generatedInKMS,
        `KeySteps: ${key} has key material of origin ${origin}, not generated in KMS, so it may also be held outside KMS — name ${account}'s public key (${ClusterConfigProvider.delegatePublicKeyOption(account)}) instead`
      )
      const expected = KMSClientProvider.delegateKeyPolicy(
          KMSClientProvider.arnAccountOf(arn),
          adminArn,
          signerArn
        ),
        policyNames = await KMSClientProvider.listKeyPolicyNames(region, arn)
      Assert.ok(
        !policyNames.truncated &&
          isEqual(policyNames.items, [KMSClientProvider.DefaultKeyPolicyName]),
        `KeySteps: ${key} carries key policies ${policyNames.items.join(", ")}${policyNames.truncated ? " and more" : ""}, not the one default policy — ${remedy}`
      )
      Assert.ok(
        KMSClientProvider.isSameKeyPolicy(
          await KMSClientProvider.getKeyPolicy(region, arn),
          expected
        ),
        `KeySteps: ${key} carries a key policy other than the one create sets for the configured admin and signer, so another principal may sign with it or change who does — ${remedy}`
      )
      const grants = await KMSClientProvider.listGrantIds(region, arn)
      Assert.ok(
        grants.items.length === 0 && !grants.truncated,
        `KeySteps: ${key} carries grants (${grants.items.join(", ")}${grants.truncated ? ", and more" : ""}), which may let another principal sign — revoke them, or name ${account}'s public key (${ClusterConfigProvider.delegatePublicKeyOption(account)}) instead`
      )
    })
  }

  /**
   * The policy gate on the CREATE arm — see
   * {@link adoptOrCreateSignatureProviderKey}. Throws for a bootstrap batch
   * operator under `adoptOnly`; every other identity may always create.
   */
  function assertKeyCreatable(
    settings: KeyCustodySettings,
    account: string,
    keyType: KeyType,
    source: KeyGenerator.SignatureProviderSource
  ): void {
    Assert.ok(
      settings.signatureProvider.batchOperatorKeyPolicy !==
        SignatureProviderKeyPolicy.adoptOnly ||
        !Constants.isBatchOperatorLabel(account),
      `KeySteps: batchOperatorKeyPolicy is ${SignatureProviderKeyPolicy.adoptOnly} and no existing ${KeyType[keyType]} key was found for batch operator ${account}${
        source != null ? ` at ${custodyId(source)}` : ""
      } — pre-create its keys (wire-cluster-tool create-batch-operator-keys) before bootstrapping`
    )
  }

  /**
   * Generate a KMS-custodied key: a new key of the curve's spec inside KMS
   * (secp256k1 for K1 / EM, Ed25519 for ED), a multi-Region PRIMARY like every
   * key the harness creates, bound to the rendered alias. The pair carries the
   * key's public identity + reference, recorded in the step's `extra` the way
   * `KeyGenerator.create` records a local generation (public half, purpose,
   * mechanism, the multi-Region mark — never material, of which KMS has none
   * to give). A delegate account's key is created under
   * `KMSClientProvider.delegateKeyPolicy`, so only its configured signer may sign.
   */
  async function createKMSKey(
    settings: KeyCustodySettings,
    source: KeyGenerator.SignatureProviderSource,
    account: string,
    keyType: KeyType,
    options: KeyGenerator.CreateOptions
  ): Promise<KeyPair> {
    const { awsKmsRegion, awsKmsKeyId } = source,
      { kms } = settings.signatureProvider,
      tags: KMSTag[] =
        kms.version != null
          ? [{ TagKey: PlatformVersionTagKey, TagValue: kms.version }]
          : [],
      // A delegate's key is administered by its configured admin and signed by its
      // configured signer alone; every other key keeps AWS's default policy.
      policy = Constants.isDelegateAccount(account)
        ? KMSClientProvider.delegateKeyPolicy(
            await STSClientProvider.callerAccount(awsKmsRegion),
            ClusterConfigProvider.assertDelegateKeyAdminArn(settings),
            ClusterConfigProvider.assertDelegateSignerArn(settings, account)
          )
        : null,
      created = await KMSClientProvider.createKey(
        awsKmsRegion,
        awsKmsKeyId,
        assertKMSCustodiableKeyType(keyType, account),
        options.purpose ?? `${account} ${KeyType[keyType]} signing key`,
        tags,
        policy
      ),
      keyPair = kmsKeyPair(created, source)
    StepExtraRecorder.record({
      client: KMSKeygenClient,
      kind: "keygen",
      keyType: KeyType[keyType],
      purpose: options.purpose ?? null,
      keyArn: created.keyArn,
      multiRegion: created.multiRegion,
      ...keyPair
    })
    return keyPair
  }

  /** The `extra` client label of a KMS key generation (beside `sys-util` / `sdk-core` / `ethers`). */
  const KMSKeygenClient = "aws-kms"

  /**
   * A producer node's composite K1 + BLS key set — each half adopted or
   * generated independently via {@link adoptOrCreateSignatureProviderKey},
   * since SSM custody is per-parameter (a rotation could legitimately leave one
   * curve published and the other not).
   *
   * @param config - The resolved cluster config.
   * @param keyContext - The tooling the generation backends require.
   * @param nodeName - The node's name (the secret-id `{account}` segment).
   * @param purpose - What the set is FOR (lands in the step's `extra` record).
   * @returns The node's signing set.
   */
  export async function adoptOrCreateProducerKeySet(
    config: ClusterConfig,
    keyContext: KeyGenerator.Context,
    nodeName: string,
    purpose: string
  ): Promise<ClusterKeyStore.ProducerKeySet> {
    const [wire, wireFinalizer] = await Promise.all([
      adoptOrCreateSignatureProviderKey(config, KeyType.K1, nodeName, keyContext, {
        purpose: `${purpose} — block signing (K1)`
      }),
      adoptOrCreateSignatureProviderKey(config, KeyType.BLS, nodeName, keyContext, {
        purpose: `${purpose} — finalizer (BLS)`
      })
    ])
    return { wire, wireFinalizer }
  }

  /**
   * The SSM secret id `account`'s `keyType` key is published under, or nothing
   * when the key is not SSM-custodied — under KEY / KIOD, or for a key KMS
   * custodies (`ClusterConfigProvider.isKMSCustodiedKey`), which has no
   * parameter. Rendered through the
   * SAME `ClusterConfigProvider.signatureProviderSource` the daemon
   * `--signature-provider` args use, so the adopt read, the publish write and
   * the rendered spec can never disagree on an id.
   *
   * @param config - The resolved cluster config.
   * @param account - The key's DURABLE handle (the secret-id `{account}`).
   * @param keyType - The key's curve.
   * @returns The rendered secret id, or nothing when there is no parameter.
   */
  export function signatureProviderSecretId(
    settings: KeyCustodySettings,
    account: string,
    keyType: KeyType
  ): string {
    const source = ClusterConfigProvider.custodySource(settings, account, keyType)
    return source?.type === SignatureProviderType.SSM ? source.awsSecretId : null
  }

  /**
   * Every AWS region an SSM cluster replicates its parameters to. `regions` on
   * `awsClusterNodeConfig` is the ONE author; `ssm.awsRegions` is derived from
   * it at resolve time and only fills in for settings that reached here without
   * going through `ClusterConfigProvider.resolve`.
   */
  function replicationRegions(settings: KeyCustodySettings): string[] {
    const { ssm } = settings.signatureProvider
    Assert.ok(
      ssm != null,
      "KeySteps: SSM signature provider requires ssm settings"
    )
    Assert.ok(
      settings.awsClusterNodeConfig != null,
      "KeySteps: SSM signature provider requires awsClusterNodeConfig (the secret-id {cluster} source + the replication regions)"
    )
    const { regions } = settings.awsClusterNodeConfig,
      { awsRegions = regions } = ssm
    return awsRegions
  }

  /** The planned PRODUCER nodes, whose names are the node keys' `{account}` segments. */
  function producerNodes(config: ClusterConfig): NodeConfig[] {
    return NodeConfig.plan(config).filter(
      node => node.role === NodeRole.producer
    )
  }

  // ── SSM key publication (create --signature-provider-type SSM) ─────────────

  /**
   * WHEN a key is published, which is independent of WHERE it lives.
   *
   * The genesis identity is why this is its own axis: its keys are provisioned
   * with the operators, but they must be in SSM BEFORE the bios node starts —
   * and the operator publish phase composes long after it.
   */
  export enum SignatureKeyPublishPhase {
    /** Before `BiosNode` — every key a nodeop fetches at startup. */
    beforeNodes = "beforeNodes",
    /** After operator provisioning — keys that do not exist until then. */
    afterOperators = "afterOperators"
  }

  /**
   * One identity whose keys are published to SSM — the walker's unit.
   *
   * `label` is the key-store handle the private key is read from;
   * `publicationLabel` is the secret-id `{account}` segment the daemon renders —
   * the same value the identity's `OperatorAccount.publicationLabel` records.
   * They are equal for every identity that owns its keys. They differ for a
   * genesis producer that is its node's only hosted producer: it signs with the
   * node's own keys, so its parameters live under the NODE's name
   * (`NodeConfig.producerPublicationLabel`). The genesis identity's label is
   * itself the node name (`node_bios`), which is what the bios daemon resolves
   * its specs against.
   */
  interface SignatureProviderKeyIdentity {
    /** The operator handle — the key-store key the private key is read from. */
    label: string
    /** The secret-id `{account}` segment this identity's keys publish under. */
    publicationLabel: string
    /** Which publish phase this identity's keys belong to. */
    publishPhase: SignatureKeyPublishPhase
    /** Every curve this identity publishes. */
    keyTypes: readonly KeyType[]
  }

  /** One signing key to publish to SSM — metadata ONLY (never key material). */
  export interface SignatureProviderKeyPublication {
    /** Which publish phase this key belongs to. */
    publishPhase: SignatureKeyPublishPhase
    /** The key's operator label — the key-store handle the private key is read from. */
    label: string
    /**
     * The secret-id `{account}` segment — equal to the recorded
     * `OperatorAccount.publicationLabel` of {@link label}'s identity.
     */
    publicationLabel: string
    /** The key's curve — selects which key of the source. */
    keyType: KeyType
    /**
     * EVERY AWS region the parameter is published to. There is no primary
     * region: the key is replicated to all of them so a disaster-recovery
     * migration into any one finds it already present.
     */
    awsRegions: string[]
    /** The rendered SSM secret id (via `toSecretId`) — NEVER the private key. */
    secretId: string
    /**
     * The cluster's `{version}` token value — carried as the
     * {@link PlatformVersionTagKey} tag on the `PutParameter`. Absent when the
     * cluster's SSM settings declare no version.
     */
    version?: string
  }

  /** Typed input for {@link planPublishSignatureProviderKey}. */
  export interface PublishSignatureProviderKeyInput
    extends SignatureProviderKeyPublication,
      StepInput {
    /** Step-input discriminator. */
    kind: "KeySteps.PublishSignatureProviderKeyInput"
  }

  /** Renders ONE publication row — an identity's curve with its `secretId`, never key material. */
  type SignatureProviderKeyPublicationRenderer = (
    identity: SignatureProviderKeyIdentity,
    keyType: KeyType
  ) => SignatureProviderKeyPublication

  /**
   * The ONE renderer every publication row goes through, so a row composed by
   * the config walker and a row composed by a flow's provisioning phase can
   * never disagree on an id. The `{account}` pattern token renders the
   * identity's DURABLE `publicationLabel` — a node's name, an operator's handle —
   * never the on-chain account.
   */
  function publicationRenderer(
    settings: KeyCustodySettings
  ): SignatureProviderKeyPublicationRenderer {
    const awsRegions = replicationRegions(settings),
      { ssm } = settings.signatureProvider
    return (identity, keyType) => ({
      publishPhase: identity.publishPhase,
      label: identity.label,
      publicationLabel: identity.publicationLabel,
      keyType,
      awsRegions,
      // The SAME renderer the adopt read + the daemon spec go through.
      secretId: signatureProviderSecretId(
        settings,
        identity.publicationLabel,
        keyType
      ),
      version: ssm.version
    })
  }

  /** The curves every OPP operator materializes: wire K1 + both outpost curves. */
  const OperatorKeyTypes = [KeyType.K1, KeyType.EM, KeyType.ED] as const
  /** A collateral-backed PRODUCER adds a finalizer key of its own. */
  const ProducerOperatorKeyTypes = [...OperatorKeyTypes, KeyType.BLS] as const

  /**
   * The curves an OPP operator's identity materializes and publishes, in
   * publication order: wire K1 + EM ethereum + ED solana for every operator,
   * plus BLS for a collateral-backed PRODUCER — it needs a finalizer key of its
   * own to hold a rank position at all, while batch operators and underwriters
   * have no finality role and get none. This is the set
   * `WireOperatorProvisioningTool.runIdentityMaterialization` materializes.
   *
   * @param type - The operator's proto type.
   * @returns The curves to publish.
   */
  export function operatorKeyTypes(type: OperatorType): readonly KeyType[] {
    return match(type)
      .with(OperatorType.PRODUCER, () => ProducerOperatorKeyTypes)
      .otherwise(() => OperatorKeyTypes)
  }

  /**
   * The walker's row for an OPP operator identity: published under its OWN
   * handle (it owns its generated keys), read from the operator map, and part
   * of the `afterOperators` phase (the keys do not exist until its
   * provisioning phase materializes them).
   */
  function operatorKeyIdentity(
    label: string,
    type: OperatorType
  ): SignatureProviderKeyIdentity {
    return {
      label,
      publicationLabel: label,
      publishPhase: SignatureKeyPublishPhase.afterOperators,
      keyTypes: operatorKeyTypes(type)
    }
  }

  /**
   * The publications of ONE materialized OPP operator — one per curve of
   * {@link operatorKeyTypes}, under the operator's own handle. The bootstrap's
   * batch operators and underwriters ride exactly this shape inside
   * {@link signatureProviderKeyPublications}; a FLOW-provisioned operator,
   * whose label no config enumeration can know, is published through this
   * directly by its provisioning phase — the daemon it later starts renders
   * `SSM:` specs for these very ids.
   *
   * @param config - The resolved cluster config (SSM signature provider).
   * @param label - The operator's durable handle (the secret-id `{account}`).
   * @param type - The operator's proto type (selects the curves).
   * @returns The per-key publications.
   */
  export function operatorKeyPublications(
    settings: KeyCustodySettings,
    label: string,
    type: OperatorType
  ): SignatureProviderKeyPublication[] {
    const render = publicationRenderer(settings),
      identity = operatorKeyIdentity(label, type)
    return publishedKeyTypes(settings, identity).map(keyType =>
      render(identity, keyType)
    )
  }

  /**
   * The curves of `identity` that are PUBLISHED to SSM — every curve it
   * materializes except the ones KMS custodies FOR IT
   * (`ClusterConfigProvider.isKMSCustodiedKey`, gated on the identity's
   * publication label: a batch operator's K1 is excluded when `kms.keyTypes`
   * names K1, a producer's or the genesis identity's never is). A
   * KMS-custodied key has no material to put, and its daemon spec resolves
   * through `KMS:` rather than an SSM parameter.
   */
  function publishedKeyTypes(
    settings: KeyCustodySettings,
    identity: SignatureProviderKeyIdentity
  ): readonly KeyType[] {
    return identity.keyTypes.filter(
      keyType =>
        !ClusterConfigProvider.isKMSCustodiedKey(
          settings,
          identity.publicationLabel,
          keyType
        )
    )
  }

  /**
   * Whether the bootstrap's own publish phases cover `label` — true for every
   * identity {@link signatureProviderKeyPublications} enumerates from the
   * config (the genesis identity, every genesis producer account (under its
   * publication label), the bootstrapped batch operators and underwriters). A FLOW-provisioned operator is never in
   * that set, so its provisioning phase publishes its keys itself; the two
   * mechanisms therefore never plan the same parameter twice.
   *
   * @param config - The resolved cluster config (SSM signature provider).
   * @param label - The operator's durable handle.
   * @returns Whether the bootstrap publishes `label`'s keys.
   */
  export function isPublishedAtBootstrap(
    config: ClusterConfig,
    label: string
  ): boolean {
    return signatureProviderKeyPublications(config).some(
      publication => publication.label === label
    )
  }

  /**
   * Enumerate every generated signing key to publish for an SSM cluster —
   * plan-time fan-out over {@link SignatureProviderKeyIdentity} rows: the
   * genesis identity (bios K1/BLS), every
   * genesis producer account (K1/BLS, under the publication label
   * `NodeConfig.producerPublicationLabel` derives), and every
   * batch/underwriter operator (K1 wire / EM ethereum / ED solana).
   *
   * Under SSM the bios node is NOT exempt — it renders `SSM:` specs like any
   * other node, so its keys MUST be published or it cannot start. Each entry
   * carries its pre-rendered `secretId` (never key material); the runner reads
   * the private key from `ctx.keyStore`. No two entries share a `secretId`.
   *
   * @param config - The resolved cluster config (SSM signature provider).
   * @returns The per-key publications.
   */
  export function signatureProviderKeyPublications(
    config: ClusterConfig
  ): SignatureProviderKeyPublication[] {
    const render = publicationRenderer(config),
      // ONE enumeration of every identity that renders a `--signature-provider`
      // spec. Adding a row is the ONLY way to add a published key, so an
      // identity cannot be silently omitted the way the bios node was: it
      // renders `SSM:/…/node_bios/{K1,BLS}` from `node.name`, but the walker
      // enumerated producers only, so nothing ever wrote those parameters and
      // the bios daemon could not start on any SSM cluster.
      identities: SignatureProviderKeyIdentity[] = [
        // The genesis identity — bios block signing + finality. Its keys live in
        // the OPERATOR map (not `keyStore.nodes`, which `ConsensusSteps` turns
        // into the finalizer policy — a bios entry there would shift the
        // threshold), while its secret-id segment is the NODE name the daemon
        // renders. That split is exactly why it needs an explicit row.
        {
          label: NodeConfig.BiosName,
          publicationLabel: NodeConfig.BiosName,
          publishPhase: SignatureKeyPublishPhase.beforeNodes,
          keyTypes: [KeyType.K1, KeyType.BLS]
        },
        // Producer ACCOUNTS — a producing node renders every `--signature-provider` spec from a
        // hosted account's `publicationLabel` (the block-signing K1 from its first hosted
        // account, one finalizer BLS per hosted account), so these rows are the ONLY producer
        // publications; nothing is published for a node on its own behalf.
        //
        // A node hosting ONE producer: that producer signs and votes with the node's own K1 +
        // BLS, published under the NODE's name — the path a deployment fetches by node.
        // A node hosting SEVERAL: each account owns a BLS finalizer key (`regfinkey` enforces a
        // global uniqueness check, so siblings cannot share the node's), published under its
        // own label alongside the node K1 it signs blocks with, so every parameter an account's
        // specs point at holds exactly the key it names.
        ...producerNodes(config).flatMap(node =>
          node.producers.map(label => ({
            label,
            publicationLabel: NodeConfig.producerPublicationLabel(node, label),
            // beforeNodes, not afterOperators: a producing node renders these accounts'
            // `--signature-provider ...SSM:` specs at LAUNCH, so the parameters have to exist
            // by then. `ProducerIdentities` materializes the keys just before this runs.
            publishPhase: SignatureKeyPublishPhase.beforeNodes,
            keyTypes: [KeyType.K1, KeyType.BLS]
          }))
        ),
        // Batch operators + underwriters — wire + both outpost curves, the same
        // row a flow's operator publishes through `operatorKeyPublications`.
        ...range(config.batchOperatorCount).map(index =>
          operatorKeyIdentity(Constants.batchOperatorLabel(index), OperatorType.BATCH)
        ),
        ...range(config.underwriterCount).map(index =>
          operatorKeyIdentity(Constants.underwriterLabel(index), OperatorType.UNDERWRITER)
        )
      ],
      publications = identities.flatMap(identity =>
        publishedKeyTypes(config, identity).map(keyType =>
          render(identity, keyType)
        )
      ),
      duplicateSecretIds = publications
        .map(publication => publication.secretId)
        .filter((secretId, index, secretIds) => secretIds.indexOf(secretId) !== index)
    // Two rows on one id would publish two different keys to the same parameter — the second
    // write is refused as a stale copy, or worse, retained over the key its daemon signs with.
    Assert.ok(
      duplicateSecretIds.length === 0,
      `KeySteps: signature-provider publications collide on ${uniq(duplicateSecretIds).join(", ")}`
    )
    return publications
  }

  /**
   * Compose ONE publish phase for an SSM cluster — the `source`-class subset of
   * {@link signatureProviderKeyPublications}, one step per key, self-registered
   * on `parent`. `ClusterBuildDefaults` composes it at the point where the
   * source's keys EXIST but their SSM-fetching consumers have NOT started:
   * `node` keys right after `WalletAndKeys` (producer nodes fetch them from SSM
   * at startup), `operator` keys right after operator provisioning (the
   * operator daemons fetch theirs at startup). Publishing any later leaves the
   * consumer's `SSM:<region>:<secretId>` spec pointing at a parameter that does
   * not exist yet, aborting nodeop startup.
   *
   * @param parent - The build / group the phase self-registers on.
   * @param name - The phase name.
   * @param description - The phase description.
   * @param options - Step options applied to every publish step.
   * @param config - The resolved cluster config (SSM signature provider).
   * @param source - Which key-store class this phase publishes.
   * @returns The publish phase.
   */
  export function planSignatureProviderKeyPublications<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    parent: ClusterBuildParent<C>,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    config: ClusterConfig,
    publishPhase: SignatureKeyPublishPhase
  ): ClusterBuildPhase<C> {
    const phase = ClusterBuildPhase.create<C>(parent, name, description)
    signatureProviderKeyPublications(config)
      .filter(publication => publication.publishPhase === publishPhase)
      .forEach(publication =>
        phase.push(
          planPublishSignatureProviderKey<C>(
            Report.Actor.Sysio,
            `publish-${publication.publicationLabel}-${KeyType[publication.keyType]}`,
            publication.publicationLabel === publication.label
              ? `publish ${publication.label} ${KeyType[publication.keyType]} key → SSM`
              : `publish ${publication.label} key ${publication.publicationLabel} ${KeyType[publication.keyType]} → SSM`,
            options,
            publication
          )
        )
      )
    return phase
  }

  /**
   * Plan the publication of ONE generated signing key to AWS SSM.
   *
   * @param actor - The report actor.
   * @param name - The step name.
   * @param description - The step description.
   * @param options - Step options.
   * @param publication - The per-key publication descriptor (metadata only).
   * @returns The publish step.
   */
  export function planPublishSignatureProviderKey<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    publication: SignatureProviderKeyPublication
  ): ClusterBuildStep<C, PublishSignatureProviderKeyInput> {
    return ClusterBuildStep.create<C, PublishSignatureProviderKeyInput>(
      actor,
      name,
      description,
      options,
      { kind: "KeySteps.PublishSignatureProviderKeyInput", ...publication },
      runPublishSignatureProviderKey
    )
  }

  /**
   * Named runner — read the private key from `ctx.keyStore` and `PutParameter`
   * its CHAIN-NATIVE string (SecureString). The stored key is the WIRE
   * `PVT_<type>_…` form; the parameter value MUST be the native form
   * (`toNativeString()`: K1 WIF, EM 0x-hex, ED base58 of the 64-byte secret,
   * BLS `PVT_BLS_…`) — nodeop's ssm plugin parses the fetched value with the
   * per-chain NATIVE parser (`from_native_string_to_private_key`), the same
   * contract as the inline `KEY:` spec segment.
   *
   * The id is re-probed and written PER REGION, not once for the key: a key
   * ADOPTED out of `us-east-1` still has to be written to `eu-west-1`, or
   * replication silently breaks the moment a disaster-recovery migration
   * targets a region that never received it. The probe is also what lets the
   * write stay `Overwrite: false` — the alternative would rotate a live key out
   * from under every consumer already holding it. A parameter that IS there is
   * retained only if it holds this run's key ({@link assertPublishedKeyMatches});
   * a stale copy fails the step rather than a daemon start.
   *
   * The step's input is built at COMPOSE time from config alone, before any key
   * exists, so it deliberately carries no "was this adopted?" flag — whether a
   * given region already holds the parameter is a RUNTIME fact this runner
   * discovers per region.
   */
  export async function runPublishSignatureProviderKey<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: PublishSignatureProviderKeyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    // EVERY published identity is an operator account in the key store, read by its handle --
    // including the genesis one, whose label is the node name the bios daemon renders, and a
    // node's sole producer, whose keys ARE the node's. The account's RECORDED publication label
    // is what every daemon spec and persisted ref renders from, so a plan-time row that drifted
    // from it fails HERE rather than at a daemon's start.
    const operator = ctx.keyStore.assertOperator(input.label)
    Assert.ok(
      operator.publicationLabel === input.publicationLabel,
      `KeySteps: ${input.label} publishes under ${input.publicationLabel}, but its keys were recorded under ${operator.publicationLabel}`
    )
    await publishSignatureProviderKey(
      input,
      identityPrivateKey(operator, input.keyType, input.label)
    )
  }

  /**
   * Publish ONE signing key to every region of its publication — the
   * probe-then-put loop {@link runPublishSignatureProviderKey} runs inside a
   * Step, extracted so a cluster-less command (`create-batch-operator-keys`,
   * which has no `ctx.keyStore`) publishes through the SAME primitive. The
   * parameter value is the key's CHAIN-NATIVE string; it is never logged.
   *
   * @param publication - The per-key publication descriptor (metadata only).
   * @param privateKey - The key's WIRE-canonical private key.
   */
  export async function publishSignatureProviderKey(
    publication: SignatureProviderKeyPublication,
    privateKey: string
  ): Promise<void> {
    const nativePrivateKey = PrivateKey.from(privateKey).toNativeString(),
      tags: Tag[] =
        publication.version != null
          ? [{ Key: PlatformVersionTagKey, Value: publication.version }]
          : []
    await eachSeries(publication.awsRegions, async region => {
      const existing = await SSMClientProvider.tryGetParameter(
        region,
        publication.secretId
      )
      if (existing != null) {
        assertPublishedKeyMatches(publication, region, existing, nativePrivateKey)
        log.info(
          `[keys] ${publication.secretId} is already published in ${region} and holds this run's key — retained`
        )
        return
      }
      await SSMClientProvider.putParameter(
        region,
        publication.secretId,
        nativePrivateKey,
        tags
      )
    })
  }

  /**
   * An existing parameter is retained ONLY when it holds the key this run
   * materialized. A different value is a stale copy: the daemon whose `SSM:`
   * spec fetches this id would sign with a key the chain never saw — the
   * republished K1 of a producer account after its node's key was rotated is
   * the canonical case — and retaining it silently would abort that daemon's
   * next start far from here. So it fails HERE, naming the parameter and
   * region an operator has to rotate or delete; a parameter is never
   * overwritten. Values are compared in their canonical NATIVE form, so an
   * equivalently-encoded copy is not mistaken for a different key.
   */
  function assertPublishedKeyMatches(
    publication: SignatureProviderKeyPublication,
    region: string,
    existing: string,
    nativePrivateKey: string
  ): void {
    const { secretId, label } = publication,
      curve = KeyType[publication.keyType],
      existingNative = Either.try(() =>
        privateKeyFromNativeString(publication.keyType, existing).toNativeString()
      )
        .ifLeft(error => {
          throw new NestedError(
            `KeySteps: ${secretId} in ${region} holds a value that is not a ${curve} private key`,
            { cause: error, context: { secretId, region, label, curve } }
          )
        })
        .getOrThrow()
    Assert.ok(
      existingNative === nativePrivateKey,
      `KeySteps: ${secretId} in ${region} already holds a DIFFERENT ${curve} key than the one materialized for ${label} — rotate or delete the stale parameter (it is never overwritten)`
    )
  }

  /**
   * The private key of an identity for `keyType` (K1 wire / BLS finalizer /
   * EM ethereum / ED solana) — what a publish step puts.
   *
   * @param identity - The identity's signing key set.
   * @param keyType - The curve.
   * @param label - The identity's handle, for diagnostics.
   * @returns The WIRE-canonical private key.
   */
  export function identityPrivateKey(
    identity: SigningKeySet,
    keyType: KeyType,
    label: string
  ): string {
    const assertPresent = <T>(key: T, curve: string): T => {
      Assert.ok(key != null, `KeySteps: ${label} has no ${curve} key`)
      return key
    }
    return match(keyType)
      .with(KeyType.K1, () => identity.wire.privateKey)
      .with(
        KeyType.BLS,
        () => assertPresent(identity.wireFinalizer, "wireFinalizer").privateKey
      )
      .with(
        KeyType.EM,
        () => assertPresent(identity.ethereum, "ethereum").privateKey
      )
      .with(
        KeyType.ED,
        () => assertPresent(identity.solana, "solana").privateKey
      )
      .otherwise(() => {
        throw new Error(`KeySteps: ${label} has no ${KeyType[keyType]} key`)
      })
  }
}
