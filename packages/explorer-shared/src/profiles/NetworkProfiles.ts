import Fs from "node:fs"
import Path from "node:path"

import { StartScriptVariable } from "@wireio/cluster-tool"
import { NestedError } from "@wireio/shared"
import { defaults } from "lodash"

import { createExplorerPathsDefaultOptions, ExplorerPaths, type ExplorerPathsOptions } from "./ExplorerPaths.js"
import {
  NetworkProfilesDocumentCodec,
  type NetworkProfile,
  type NetworkProfilesDocument
} from "./NetworkProfile.js"

/**
 * The network profiles document (`~/.config/wex/networks.json`, or
 * `$WEX_NETWORKS_FILE`), validated, with each profile's paths made absolute.
 */
export class NetworkProfiles {
  /**
   * @param file - The document read.
   * @param document - Its validated content.
   * @param options - The environment and home its paths resolve against.
   */
  private constructor(
    readonly file: string,
    readonly document: NetworkProfilesDocument,
    private readonly options: ExplorerPathsOptions
  ) {}

  /**
   * Read and validate a profiles document.
   *
   * @param file - The document (default {@link ExplorerPaths.networksFile}).
   * @param options - Environment / home overrides (variables and `~` in paths).
   * @returns The profiles.
   * @throws When the file is missing (saying where it is looked for) or invalid
   *   (naming each invalid member).
   */
  static load(file?: string, options: ExplorerPathsOptions = {}): NetworkProfiles {
    const resolved = defaults({ ...options }, createExplorerPathsDefaultOptions()) as ExplorerPathsOptions,
      documentFile = file ?? ExplorerPaths.networksFile(resolved)
    if (!Fs.existsSync(documentFile)) {
      throw new Error(
        `no network profiles at ${documentFile}: write one (see the explorer-tool-cli README, "Network profiles") ` +
          `or name another with --networks-file or $${ExplorerPaths.NetworksFileVariable}`
      )
    }
    try {
      return new NetworkProfiles(
        documentFile,
        NetworkProfilesDocumentCodec.deserialize(Fs.readFileSync(documentFile, "utf8")),
        resolved
      )
    } catch (error) {
      throw new NestedError(`invalid network profiles document ${documentFile}`, { cause: error })
    }
  }

  /** Every profile's name, sorted. */
  get names(): string[] {
    return Object.keys(this.document.networks).sort()
  }

  /**
   * One profile, with its address book, artifacts and snapshot paths absolute: a
   * relative path is taken from the document's directory, `~` is the home
   * directory, and a missing `artifactsPath` is `$WIRE_ETH_PATH`.
   *
   * @param name - The profile's name.
   * @returns The named profile.
   * @throws When no profile has the name (listing the ones that exist), or the
   *   profile names no artifacts path and `$WIRE_ETH_PATH` is unset.
   */
  assert(name: string): NetworkProfile.Named {
    const profile = this.document.networks[name]
    if (profile == null) {
      throw new Error(`no network profile "${name}" in ${this.file}; profiles: ${this.names.join(", ") || "(none)"}`)
    }
    const { environment } = this.options,
      documentPath = Path.dirname(this.file),
      { addressBook, artifactsPath, yieldSnapshotsPath } = profile.ethereum,
      artifacts = artifactsPath ?? environment[StartScriptVariable.WIRE_ETH_PATH]
    if (artifacts == null || artifacts === "") {
      throw new Error(
        `network profile "${name}" names no ethereum.artifactsPath and $${StartScriptVariable.WIRE_ETH_PATH} is unset: ` +
          `name the wire-ethereum checkout whose artifacts decode it`
      )
    }
    return {
      name,
      profile: {
        ...profile,
        ethereum: {
          ...profile.ethereum,
          addressBook: ExplorerPaths.resolveDocumentPath(addressBook, documentPath, this.options),
          artifactsPath: ExplorerPaths.resolveDocumentPath(artifacts, documentPath, this.options),
          ...(yieldSnapshotsPath != null && {
            yieldSnapshotsPath: ExplorerPaths.resolveDocumentPath(yieldSnapshotsPath, documentPath, this.options)
          })
        }
      }
    }
  }
}
