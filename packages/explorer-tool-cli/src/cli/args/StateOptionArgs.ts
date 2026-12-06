import type { StateOptions } from "@wireio/explorer-shared"
import { pick } from "lodash"
import type { Argv } from "yargs"

/** Parsed flags that choose what of a contract's state to read. */
export interface StateOptionArgs extends StateOptions {}

/** The {@link StateOptions} members the state flags carry. */
export const StateOptionKeys = ["call", "account", "table", "scope", "limit"] as const

/**
 * Register the flags that choose what of a contract's state to read.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStateOptionArgs(builder: Argv): Argv {
  return builder
    .option("call", {
      type: "string",
      describe: "EVM: read one function instead of every argument-less view, as name(arg, …)"
    })
    .option("account", { type: "string", describe: "SVM: decode this one account instead of every account the program owns" })
    .option("table", { type: "string", describe: "WIRE: read this one table instead of every table" })
    .option("scope", { type: "string", describe: "WIRE: the table scope (default: the contract account)" })
    .option("limit", { type: "number", describe: "at most this many rows per WIRE table / accounts per SVM type" })
}

/**
 * What of the state the flags ask for.
 * @param args - The parsed flags.
 * @returns The state options.
 */
export function toStateOptions(args: StateOptionArgs): StateOptions {
  return pick(args, StateOptionKeys)
}
