import "source-map-support/register.js"

import { configureCommandLogging } from "@wireio/cluster-tool"

import { ExplorerContext } from "./context/index.js"
import { ExplorerExitCode } from "./exit/index.js"
import { executeCommandLine, ExplorerParser } from "./ExplorerParser.js"

/**
 * The `wex` process entry: route diagnostics to stderr and data to stdout, stop
 * a followed history on the first Ctrl-C (exit at once on the second), and run
 * the command line.
 *
 * @param argv - The arguments (default: the process's, without node and script).
 * @param context - The run (default: stdout output and the real inspectors).
 * @returns The exit code; the bin script applies it.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  context: ExplorerContext = new ExplorerContext()
): Promise<ExplorerExitCode> {
  configureCommandLogging(ExplorerParser.DefaultLogLevel)
  const interrupt = () =>
    context.signal.aborted ? process.exit(ExplorerExitCode.interrupted) : context.interrupt()
  process.on("SIGINT", interrupt)
  return executeCommandLine(argv, context).finally(() => process.off("SIGINT", interrupt))
}
