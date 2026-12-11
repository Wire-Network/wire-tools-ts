import Os from "node:os"
import Path from "node:path"

import { defaults } from "lodash"

import type { NetworkProfile } from "./NetworkProfile.js"

/** Environment inputs of path resolution (injectable for tests). */
export interface ExplorerPathsOptions {
  /** Environment variables (default `process.env`). */
  environment?: NodeJS.ProcessEnv
  /** Home directory (default `os.homedir()`). */
  homePath?: string
}

/** Resolved {@link ExplorerPathsOptions}. */
export interface ExplorerPathsConfig extends Required<ExplorerPathsOptions> {}

/**
 * Defaults for {@link ExplorerPathsOptions}.
 *
 * @returns The current process's environment and home.
 */
export function createExplorerPathsDefaultOptions(): ExplorerPathsOptions {
  return { environment: process.env, homePath: Os.homedir() }
}

/**
 * Where `wex` keeps its files, by the XDG base-directory conventions: network
 * profiles under the configuration directory, scanned event logs and recorded
 * readings under the cache directory.
 */
export namespace ExplorerPaths {
  /** The application directory name under each base directory. */
  export const AppDirectoryName = "wex"
  /** The network profiles document, under {@link configPath}. */
  export const NetworksFilename = "networks.json"
  /** Names the network profiles document, overriding {@link networksFile}'s default. */
  export const NetworksFileVariable = "WEX_NETWORKS_FILE"
  /** Names the configuration base directory. */
  export const XdgConfigVariable = "XDG_CONFIG_HOME"
  /** Names the cache base directory. */
  export const XdgCacheVariable = "XDG_CACHE_HOME"
  /** The configuration base directory under the home directory when `$XDG_CONFIG_HOME` is unset. */
  export const XdgConfigSubpath = [".config"] as const
  /** The cache base directory under the home directory when `$XDG_CACHE_HOME` is unset. */
  export const XdgCacheSubpath = [".cache"] as const
  /** The prefix that stands for the home directory in a document's path. */
  export const HomePrefix = "~"

  /** Resolve options over the process defaults. */
  function resolve(options: ExplorerPathsOptions): ExplorerPathsConfig {
    return defaults({ ...options }, createExplorerPathsDefaultOptions()) as ExplorerPathsConfig
  }

  /** The application directory under one base directory. */
  function appDirectory(variable: string, fallback: readonly string[], options: ExplorerPathsOptions): string {
    const { environment, homePath } = resolve(options)
    return Path.join(environment[variable] || Path.join(homePath, ...fallback), AppDirectoryName)
  }

  /**
   * The configuration directory: `$XDG_CONFIG_HOME/wex`, else `~/.config/wex`.
   *
   * @param options - Environment / home overrides.
   * @returns The directory.
   */
  export function configPath(options: ExplorerPathsOptions = {}): string {
    return appDirectory(XdgConfigVariable, XdgConfigSubpath, options)
  }

  /**
   * The cache directory: `$XDG_CACHE_HOME/wex`, else `~/.cache/wex`.
   *
   * @param options - Environment / home overrides.
   * @returns The directory.
   */
  export function cachePath(options: ExplorerPathsOptions = {}): string {
    return appDirectory(XdgCacheVariable, XdgCacheSubpath, options)
  }

  /**
   * The directory of everything cached under a network profile's name:
   * `<cache>/<profile name>`. What is read from a chain goes in
   * {@link networkCachePath}.
   *
   * @param profileName - The profile's name.
   * @param options - Environment / home overrides.
   * @returns The directory.
   */
  export function profileCachePath(profileName: string, options: ExplorerPathsOptions = {}): string {
    return Path.join(cachePath(options), profileName)
  }

  /**
   * A network's cache directory: `<cache>/<profile name>/<chain id>`. Two
   * profiles documents may give one name to networks of different chains, whose
   * logs and balances must not be taken for each other's.
   *
   * @param network - The profile.
   * @param options - Environment / home overrides.
   * @returns The directory.
   */
  export function networkCachePath(network: NetworkProfile.Named, options: ExplorerPathsOptions = {}): string {
    return Path.join(profileCachePath(network.name, options), String(network.profile.ethereum.chainId))
  }

  /**
   * The network profiles document: `$WEX_NETWORKS_FILE`, else
   * `networks.json` under {@link configPath}.
   *
   * @param options - Environment / home overrides.
   * @returns The file.
   */
  export function networksFile(options: ExplorerPathsOptions = {}): string {
    const { environment } = resolve(options)
    return environment[NetworksFileVariable] || Path.join(configPath(options), NetworksFilename)
  }

  /**
   * A path a document names, made absolute: a leading `~` is the home
   * directory, and a relative path is taken from the document's directory.
   *
   * @param path - The path as written.
   * @param documentPath - The directory of the document that names it.
   * @param options - Home override.
   * @returns The absolute path.
   */
  export function resolveDocumentPath(path: string, documentPath: string, options: ExplorerPathsOptions = {}): string {
    const { homePath } = resolve(options),
      expanded = path === HomePrefix || path.startsWith(`${HomePrefix}${Path.sep}`)
        ? Path.join(homePath, path.slice(HomePrefix.length))
        : path
    return Path.resolve(documentPath, expanded)
  }
}
