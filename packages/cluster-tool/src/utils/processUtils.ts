import { execFileSync } from "node:child_process"
import Os from "node:os"
import Fs from "node:fs"
import Path from "node:path"
import { getValue } from "@wireio/shared"

/** Maximum time for a standalone query or one registry scan across all owners. */
export const ProcessQueryTimeoutMs = 2_000

/** Read only the process state and executable. Leave comm last to avoid truncation. */
function processCommandBasenameDarwin(
  pid: number,
  deadlineMs: number | null
): string {
  const timeout =
    deadlineMs === null
      ? ProcessQueryTimeoutMs
      : Math.floor(deadlineMs - performance.now())
  // A zero timeout would disable the child process limit.
  if (timeout <= 0) return ""
  const row = execFileSync(
      "/bin/ps",
      ["-ww", "-p", String(pid), "-o", "state=", "-o", "comm="],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout
      }
    ).trim(),
    fields = /^(\S+)\s+(.+)$/.exec(row)
  if (!fields || fields[1].startsWith("Z")) return ""
  // Darwin substitutes a parenthesized short name when it cannot read argv.
  return /^\(.*\)$/.test(fields[2]) ? "" : Path.basename(fields[2])
}

/**
 * Executable basename from procfs or Darwin ps. An unavailable identity
 * cannot authorize a signal or prove that a live registry PID was recycled.
 * @param pid - Process to inspect.
 * @param deadlineMs - Shared performance.now() deadline for Darwin process queries.
 */
export function processCommandBasename(
  pid: number,
  deadlineMs: number | null = null
): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) return ""
  if (Os.platform() === "darwin")
    return getValue(() => processCommandBasenameDarwin(pid, deadlineMs), "")
  const cmdline = getValue(
    () => Fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"),
    ""
  )
  return Path.basename(cmdline.split("\0")[0] ?? "")
}

/**
 * Whether `pid` is alive, via the signal-0 probe. `EPERM` (exists, but owned
 * by another user) counts as ALIVE — the pid is real even though this process
 * may not signal or inspect it.
 *
 * @param pid - Process id to probe.
 * @returns Whether the pid exists right now.
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
