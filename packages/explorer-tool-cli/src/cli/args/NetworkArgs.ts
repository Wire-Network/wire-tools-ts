import { ExplorerPaths, NetworkProfiles, type NetworkProfile } from "@wireio/explorer-shared"
import type { Argv } from "yargs"

import { ExplorerUsageError } from "../exit/index.js"

/** Parsed flags of a network command: the profile it reads. */
export interface NetworkArgs {
  /** `-n` / `--network`: the network profile's name. */
  network?: string
  /** `--networks-file`: the profiles file (default `$WEX_NETWORKS_FILE`, else `~/.config/wex/networks.json`). */
  networksFile?: string
}

/**
 * Register the network flags every network command takes.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyNetworkArgs(builder: Argv): Argv {
  return builder
    .option("network", {
      alias: "n",
      type: "string",
      describe: "the network profile to read (a name in the profiles file)"
    })
    .option("networks-file", {
      type: "string",
      describe: `the network profiles file (default $${ExplorerPaths.NetworksFileVariable}, else ~/.config/${ExplorerPaths.AppDirectoryName}/${ExplorerPaths.NetworksFilename})`
    })
}

/**
 * The network profile the flags name.
 * @param args - The parsed flags.
 * @param environment - Where the profiles file's variable is read (default the process's).
 * @returns The profile, its paths resolved.
 * @throws {@link ExplorerUsageError} when no profile is named; the profiles file's own error when it is missing or names no such profile.
 */
export function toNetwork(args: NetworkArgs, environment: NodeJS.ProcessEnv = process.env): NetworkProfile.Named {
  const { network, networksFile } = args
  if (network == null || network === "") throw new ExplorerUsageError("name the network profile with -n <profile>")
  return NetworkProfiles.load(networksFile, { environment }).assert(network)
}
