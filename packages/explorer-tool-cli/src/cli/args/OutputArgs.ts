import { OutputFormat, type RenderOptions } from "@wireio/explorer-shared"
import { match } from "ts-pattern"
import type { Argv } from "yargs"

/** Parsed output flags. */
export interface OutputArgs {
  /** `--json`: print JSON instead of text. */
  json?: boolean
  /** `--color` / `--no-color`: terminal colours in text (default: on when stdout is a terminal). */
  color?: boolean
  /** `--full`: print long hex values in full. */
  full?: boolean
}

/** How a command prints what it read. */
export interface OutputOptions {
  /** Text or JSON. */
  format: OutputFormat
  /** The renderer's options. */
  render: RenderOptions
}

/**
 * Register the output flags every command takes.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyOutputArgs(builder: Argv): Argv {
  return builder
    .option("json", {
      type: "boolean",
      describe: "print JSON (bigints as decimal strings); a history prints one JSON document per line"
    })
    .option("color", {
      type: "boolean",
      describe: "colour the text output (default: when stdout is a terminal)"
    })
    .option("full", {
      type: "boolean",
      describe: "print hex values longer than 32 bytes in full"
    })
}

/**
 * The output the flags ask for.
 *
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal (the colour default).
 * @returns The format and renderer options.
 */
export function toOutputOptions(args: OutputArgs, stdoutIsTTY: boolean): OutputOptions {
  const { json = false, color = stdoutIsTTY, full = false } = args
  return {
    format: json ? OutputFormat.json : OutputFormat.text,
    render: { color: color && !json, fullValues: full }
  }
}

/**
 * The output of a command that writes many documents as they arrive: JSON is
 * one document per line (JSON Lines), text as {@link toOutputOptions}.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal (the colour default).
 * @returns The format and renderer options.
 */
export function toStreamOutputOptions(args: OutputArgs, stdoutIsTTY: boolean): OutputOptions {
  const output = toOutputOptions(args, stdoutIsTTY)
  return { ...output, render: { ...output.render, pretty: false } }
}

/**
 * One rendered document of a stream as written: a text block is followed by a
 * blank line so blocks stay apart; a JSON line is written as is.
 * @param format - The stream's format.
 * @param text - The rendered document.
 * @returns The text to write.
 */
export function toStreamText(format: OutputFormat, text: string): string {
  return match(format)
    .with(OutputFormat.text, () => `${text}\n`)
    .with(OutputFormat.json, () => text)
    .exhaustive()
}
