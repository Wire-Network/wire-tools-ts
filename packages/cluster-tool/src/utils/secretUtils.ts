/**
 * Redaction of secret-bearing command lines at the RECORDING boundary.
 *
 * Every `StepExtraRecorder.record` payload is serialized verbatim into
 * `<cluster>/reports/cluster-build.{csv,md,html}` by the Report renderers, so a
 * command line captured with its secret intact publishes that secret to every
 * consumer of the Report — including CI artifacts. Mask at the ONE point the
 * argv becomes a record, never at the renderers (three of them) and never at
 * the call sites (dozens).
 */

/** Replaces a redacted value; a fixed marker so a report stays greppable. */
export const RedactedMarker = "<redacted>"

/**
 * Flags whose FOLLOWING argv entry is the secret itself —
 * `clio wallet import --private-key PVT_K1_…`, `wallet unlock --password …`.
 */
const SecretArgFlags: ReadonlySet<string> = new Set([
  "--private-key",
  "--password"
])

/**
 * A secret embedded INSIDE a larger token rather than passed as its own arg —
 * `nodeop --signature-provider <pubkey>=KEY:PVT_K1_…`. The key (the capture
 * group) runs to the end of the token, so everything after `KEY:` is replaced.
 */
const InlineKeySpecPattern = /KEY:([^\s,"']+)/g

/**
 * `argv` with every secret replaced by {@link RedactedMarker} — the form safe
 * to record, log, or render into a Report.
 *
 * Handles both shapes a secret takes on a command line: a value in the entry
 * AFTER a {@link SecretArgFlags} flag, and an inline `KEY:` spec segment. The
 * executable path and every non-secret argument are preserved verbatim, so the
 * record still says exactly what ran.
 *
 * @param argv - The full command line, executable first.
 * @returns A new array with secrets masked; the input is never mutated.
 */
export function maskSecretArgs(argv: readonly string[]): string[] {
  return argv.map((arg, index) =>
    index > 0 && SecretArgFlags.has(argv[index - 1])
      ? RedactedMarker
      : arg.replace(InlineKeySpecPattern, `KEY:${RedactedMarker}`)
  )
}

/**
 * The secrets `argv` carries — each entry after a {@link SecretArgFlags} flag and
 * each inline `KEY:` spec's key — for redacting them from what the command
 * produced ({@link redactSecrets}).
 *
 * @param argv - The full command line.
 * @returns Every non-empty secret value, in argv order.
 */
export function secretArgValues(argv: readonly string[]): string[] {
  return argv
    .flatMap((arg, index) =>
      index > 0 && SecretArgFlags.has(argv[index - 1])
        ? [arg]
        : [...arg.matchAll(InlineKeySpecPattern)].map(([, value]) => value)
    )
    .filter(secret => secret.length > 0)
}

/**
 * `text` with every occurrence of each of `secrets` replaced by
 * {@link RedactedMarker}.
 *
 * @param text - Text a command produced or an error carries.
 * @param secrets - The values to remove ({@link secretArgValues}).
 * @returns The redacted text.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (redacted, secret) => redacted.split(secret).join(RedactedMarker),
    text
  )
}

/** The string members of a failed subprocess error that can repeat its argv or output. */
const ErrorTextMembers = ["message", "stack", "cmd", "stdout", "stderr"] as const

/**
 * Remove `secrets` from a failed subprocess error IN PLACE — its message, stack,
 * command line and captured streams (node's `execFile` rejection repeats the
 * full argv in `message`, `stack` and `cmd`). The same error is returned, so its
 * identity, its other members and any cause chain survive. Duck-typed: jest gives
 * each module registry its own `Error`, so `instanceof` is unreliable.
 *
 * @param error - The caught value.
 * @param secrets - The values to remove ({@link secretArgValues}).
 * @returns `error`, redacted.
 */
export function redactErrorSecrets<T>(error: T, secrets: readonly string[]): T {
  if (error == null || typeof error !== "object" || secrets.length === 0)
    return error
  const members = error as Record<string, unknown>
  ErrorTextMembers.forEach(member => {
    const value = members[member]
    if (typeof value === "string") members[member] = redactSecrets(value, secrets)
  })
  return error
}
