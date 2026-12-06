import { NestedError } from "@wireio/shared"

/**
 * A command line that is not valid (an unknown command, a missing or unknown
 * flag, a bad choice): `wex` exits {@link ExplorerExitCode.usage} for it, unlike
 * an operational failure ({@link ExplorerExitCode.failure}).
 */
export class ExplorerUsageError extends NestedError {}
