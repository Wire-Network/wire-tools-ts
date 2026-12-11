import { match, P } from "ts-pattern"
import { z } from "zod"

/** The URL schemes an RPC or beacon endpoint may use. */
const EndpointProtocolPattern = /^https?$/

/** An environment variable name (`WEX_MAINNET_BEACON`). */
const EnvironmentVariablePattern = /^[A-Za-z_][A-Za-z0-9_]*$/

/** An endpoint written into the profile itself: a URL that carries no access key. */
export const NetworkEndpointUrlSchema = z.strictObject({
  /** The endpoint's URL. */
  url: z.url({ protocol: EndpointProtocolPattern })
})

/**
 * An endpoint whose URL is held by an environment variable: one that carries an
 * access key (a keyed RPC or beacon URL), so it never appears in the profile, on
 * a command line, or in `wex` output.
 */
export const NetworkEndpointVariableSchema = z.strictObject({
  /** The environment variable holding the endpoint's URL. */
  env: z.string().regex(EnvironmentVariablePattern)
})

/** An RPC or beacon endpoint of a network profile: a URL, or the variable holding one. */
export const NetworkEndpointSchema = z.union([NetworkEndpointUrlSchema, NetworkEndpointVariableSchema])

/** An RPC or beacon endpoint of a network profile. */
export type NetworkEndpoint = z.infer<typeof NetworkEndpointSchema>

/** Reading and naming a {@link NetworkEndpoint}. */
export namespace NetworkEndpoint {
  /** What an endpoint held by a variable is shown as: `$<NAME>`. */
  export const VariablePrefix = "$"
  /** What {@link describeUrl} shows for a URL that does not parse. */
  export const InvalidUrlDescription = "<invalid url>"

  /**
   * The URL to dial.
   *
   * @param endpoint - The endpoint.
   * @param environment - Where variables are read (default `process.env`).
   * @returns The URL.
   * @throws When the variable naming it is unset or empty; the message names
   *   the variable, never a value.
   */
  export function resolve(endpoint: NetworkEndpoint, environment: NodeJS.ProcessEnv = process.env): string {
    return match(endpoint)
      .with({ url: P.string }, ({ url }) => url)
      .with({ env: P.string }, ({ env }) => {
        const url = environment[env]
        if (url == null || url === "") {
          throw new Error(`the endpoint ${VariablePrefix}${env} is not set: export ${env}=<url> to use it`)
        }
        return url
      })
      .exhaustive()
  }

  /**
   * How messages name an endpoint without revealing an access key: a URL's
   * host (and port), never its path, query or credentials; a variable's name.
   *
   * @param endpoint - The endpoint.
   * @returns `ethereum-hoodi-rpc.publicnode.com`, or `$WEX_MAINNET_BEACON`.
   */
  export function describe(endpoint: NetworkEndpoint): string {
    return match(endpoint)
      .with({ url: P.string }, ({ url }) => describeUrl(url))
      .with({ env: P.string }, ({ env }) => `${VariablePrefix}${env}`)
      .exhaustive()
  }

  /**
   * A dialled URL's host (and port), the only part of it messages show.
   *
   * @param url - The URL.
   * @returns Its host, or `<invalid url>` when it does not parse.
   */
  export function describeUrl(url: string): string {
    return URL.canParse(url) ? new URL(url).host : InvalidUrlDescription
  }

  /**
   * Assert that a URL is one `fetch` takes. It refuses one that does not parse
   * or that holds a user or a password, with an error that quotes the whole
   * URL; this one shows no more than its host.
   *
   * @param url - The URL.
   * @throws When `fetch` would refuse it.
   */
  export function assertFetchable(url: string): void {
    if (!URL.canParse(url)) throw new Error(`${InvalidUrlDescription}: it cannot be dialled`)
    const { username, password } = new URL(url)
    if (username.length + password.length > 0) {
      throw new Error(`${describeUrl(url)}: its URL holds a user or a password, which an HTTP request cannot carry`)
    }
  }
}
