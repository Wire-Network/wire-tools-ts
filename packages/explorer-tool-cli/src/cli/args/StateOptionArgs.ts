import type { StateOptions } from "@wireio/explorer-shared"
import { pick } from "lodash"
import type { Argv } from "yargs"

import type { OutputOptions } from "./OutputArgs.js"
import { assertWholeNumber } from "./wholeNumberUtils.js"

/** Parsed flags that choose what of a contract's state to read, and how its lists print. */
export interface StateOptionArgs extends StateOptions {
  /** `--empty-slots`: print every slot of the state's lists, empty ones included (text). */
  emptySlots?: boolean
}

/** The {@link StateOptions} members the state flags carry. */
export const StateOptionKeys = ["call", "account", "table", "scope", "limit"] as const

/**
 * Register the flags that choose what of a contract's state to read, and how its lists print.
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
    .option("empty-slots", {
      type: "boolean",
      describe: "print every slot of the state's lists, empty ones included (default: used slots only; JSON holds every slot)"
    })
}

/**
 * What of the state the flags ask for.
 * @param args - The parsed flags.
 * @returns The state options.
 * @throws {@link ExplorerUsageError} when `--limit` is not a whole number of at least 1.
 */
export function toStateOptions(args: StateOptionArgs): StateOptions {
  assertWholeNumber("limit", args.limit, 1)
  return pick(args, StateOptionKeys)
}

/**
 * The output of a command that prints a contract's state: `output`, with the
 * state's lists printing every slot when `--empty-slots` asks for it.
 * @param output - The command's output options.
 * @param args - The parsed state flags.
 * @returns The output options with the empty-slot choice.
 */
export function toStateOutputOptions(output: OutputOptions, args: StateOptionArgs): OutputOptions {
  const { emptySlots = false } = args
  return { ...output, render: { ...output.render, emptySlots } }
}
