import Fs from "node:fs"
import Path from "node:path"
import { getValue } from "@wireio/shared"

/** Resolve real system binaries independently of the test runner's PATH. */
function systemExecutable(name: string): string {
  const binary = ["/bin", "/usr/bin"]
    .map(directory => Path.join(directory, name))
    .find(file =>
      getValue(() => {
        Fs.accessSync(file, Fs.constants.X_OK)
        return Fs.statSync(file).isFile()
      }, false)
    )
  if (!binary) throw new Error(`Missing executable fixture: ${name}`)
  return binary
}

/** Portable stand-ins for daemon startup, failure and termination. */
export namespace ExecutableFixture {
  export const Success = systemExecutable("true")
  export const Failure = systemExecutable("false")
  export const Sleep = systemExecutable("sleep")
}
