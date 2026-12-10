// Checks what the published package holds (run by `test:unit` after the build):
// `pnpm pack` lists its files without writing a tarball.
import Assert from "node:assert/strict"
import { execFile } from "node:child_process"
import Fs from "node:fs"
import Path from "node:path"
import { before, describe, it } from "node:test"
import { promisify } from "node:util"

const PackagePath = Path.resolve(import.meta.dirname, "..", ".."),
  PackArguments = ["pack", "--dry-run", "--json"],
  MaximumOutputBytes = 16 * 1024 * 1024,
  SystemdSubpath = Path.join("etc", "systemd")

describe("the published package", () => {
  let packed

  before(async () => {
    const { stdout } = await promisify(execFile)("pnpm", PackArguments, { cwd: PackagePath, maxBuffer: MaximumOutputBytes })
    packed = JSON.parse(stdout).files.map(({ path }) => path)
  })

  it("holds the command, its built library and its README", () => {
    for (const file of ["package.json", "README.md", "bin/wire-explorer", "lib/cjs/index.js"]) Assert.ok(packed.includes(file), `${file} is not packed`)
  })

  it("holds the systemd units its README installs", () => {
    const units = Fs.readdirSync(Path.join(PackagePath, SystemdSubpath)).map(file => Path.posix.join("etc", "systemd", file))
    Assert.deepEqual(units.sort(), ["etc/systemd/wex-staking-record@.service", "etc/systemd/wex-staking-record@.timer"])
    for (const unit of units) Assert.ok(packed.includes(unit), `${unit} is not packed`)
    Assert.match(Fs.readFileSync(Path.join(PackagePath, "README.md"), "utf8"), /cp .*etc\/systemd\/wex-staking-record@\.\{service,timer\}/)
  })
})
