import type { Argv } from "yargs"

// `yargs` is ESM-only (v18) and jest's CommonJS runtime cannot load it; flag
// registration is exercised through this recorder (cluster-tool's established
// pattern), and the real parser by the node:test smoke tests in tests/node/.

/** One captured `.option(flag, config)` or `.positional(name, config)` registration (examples: `.example(pairs)`). */
export interface RecordedOption {
  alias?: string
  type?: string
  describe?: string
  demandOption?: boolean
  array?: boolean
  choices?: string[]
  implies?: string
}

/** The recorder pair returned by {@link createYargsRecorder}. */
export interface YargsRecorder {
  argv: Argv
  options: Map<string, RecordedOption>
  examples: [string, string][]
}

/**
 * A minimal `Argv` stand-in that records every `.option` / `.positional` call.
 *
 * @returns The stand-in and what it recorded.
 */
export function createYargsRecorder(): YargsRecorder {
  const options = new Map<string, RecordedOption>(),
    examples: [string, string][] = [],
    recorder = {
      option(flag: string, config: RecordedOption) {
        options.set(flag, config)
        return recorder
      },
      positional(name: string, config: RecordedOption) {
        options.set(name, config)
        return recorder
      },
      example(added: [string, string][]) {
        examples.push(...added)
        return recorder
      }
    }
  return { argv: recorder as unknown as Argv, options, examples }
}
