/** The `wex` process exit codes. */
export enum ExplorerExitCode {
  /** The command ran to completion; a history that found no transactions included. */
  success = 0,
  /** The command failed: a node refused, an interface file did not load, or a read did not decode. */
  failure = 1,
  /** The command line is not valid. */
  usage = 2,
  /** Interrupted (SIGINT) before the command finished. */
  interrupted = 130
}
