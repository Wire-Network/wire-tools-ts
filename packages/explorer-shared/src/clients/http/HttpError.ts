import { match, P } from "ts-pattern"

/** A node's HTTP answer that is not a success. The message names the status only, never the URL. */
export class HttpError extends Error {
  /**
   * @param status - The HTTP status.
   * @param statusText - Its reason phrase.
   */
  constructor(
    readonly status: number,
    statusText: string
  ) {
    super(`HTTP ${status} ${statusText}`)
  }
}

export namespace HttpError {
  /** The status of a rate limit. */
  export const TooManyRequestsStatus = 429
  /** The first status of a server-side failure. */
  export const ServerErrorStatus = 500

  /**
   * Whether a status is one another try may not meet: a server failure (a
   * gateway timeout) or a rate limit.
   *
   * @param status - The HTTP status.
   * @returns `true` when it is transient.
   */
  export function isTransientStatus(status: number): boolean {
    return status >= ServerErrorStatus || status === TooManyRequestsStatus
  }

  /**
   * Whether a failure is an {@link HttpError} with a transient status.
   *
   * @param error - The failure.
   * @returns `true` when it is.
   */
  export function isTransient(error: unknown): boolean {
    return match(error)
      .with(P.instanceOf(HttpError), ({ status }) => isTransientStatus(status))
      .otherwise(() => false)
  }
}
