import Assert from "node:assert"
import { Deferred } from "@wireio/shared"

/** The `@aws-sdk/client-sts` module surface, loaded lazily (type-only static import). */
type STSModule = typeof import("@aws-sdk/client-sts")

let importSTSModuleDeferred: Deferred<STSModule> = null

/**
 * Load `@aws-sdk/client-sts` once through a single cached accessor
 * (`dynamic-import-esm-only-deps.md`), as `KMSClientProvider` loads KMS. Cache
 * assigned SYNCHRONOUSLY so concurrent callers share the one in-flight import.
 */
function importSTSModule(): Promise<STSModule> {
  if (importSTSModuleDeferred === null) {
    importSTSModuleDeferred = new Deferred()
    import("@aws-sdk/client-sts")
      .then(stsModule => importSTSModuleDeferred.resolve(stsModule))
      .catch(error => {
        const failed = importSTSModuleDeferred
        importSTSModuleDeferred = null
        failed.reject(error)
      })
  }
  return importSTSModuleDeferred.promise
}

/**
 * The AWS account the harness's credentials act in, from
 * `sts:GetCallerIdentity` (which needs no IAM grant): the account every key the
 * harness creates belongs to.
 */
export namespace STSClientProvider {
  /** An AWS account, with the partition its ARNs are in. */
  export interface Account {
    /** The ARN partition (`aws`, `aws-us-gov`, …). */
    readonly partition: string
    /** The 12-digit account id. */
    readonly accountId: string
  }

  /** The caller ARN's partition and account (`arn:<partition>:sts::<account>:…` / `…:iam::…`). */
  const CallerArnPattern = /^arn:(aws[a-z-]*):(?:sts|iam)::(\d{12}):/

  /** Per-region caller account, resolved once. */
  const callerAccounts = new Map<string, Promise<Account>>()

  /**
   * The account the harness's credentials act in, asked of STS in `region` once
   * and cached.
   *
   * @param region - The region to ask in (the KMS key region).
   * @returns The caller's account and partition.
   * @throws When STS answers with no recognizable caller ARN.
   */
  export function callerAccount(region: string): Promise<Account> {
    if (!callerAccounts.has(region)) {
      const pending = readCallerAccount(region)
      callerAccounts.set(region, pending)
      // A failed read is not cached: the next caller asks again.
      pending.catch(() => callerAccounts.delete(region))
    }
    return callerAccounts.get(region)
  }

  /** One `GetCallerIdentity` in `region`. */
  async function readCallerAccount(region: string): Promise<Account> {
    const sts = await importSTSModule(),
      client = new sts.STSClient({ region }),
      { Arn: arn } = await client.send(new sts.GetCallerIdentityCommand({})),
      [, partition, accountId] = CallerArnPattern.exec(arn ?? "") ?? []
    Assert.ok(
      partition != null && accountId != null,
      `STSClientProvider: GetCallerIdentity in ${region} returned no caller ARN with an account (got ${arn})`
    )
    return { partition, accountId }
  }
}
