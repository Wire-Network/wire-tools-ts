import type { DecodedArgument, DecodedValue } from "../../model/index.js"
import type { OppPayloadRule } from "./OppPayloadRule.js"

/**
 * One OPP payload a transaction carries, as found: the rule that located it
 * and every argument of the function, event, instruction or action carrying
 * it (the payload's own included), so the payload's type, length and chunk
 * position can be read from its siblings.
 */
export interface OppPayload {
  /** The rule that located the payload. */
  rule: OppPayloadRule
  /** The carrying member's arguments, as decoded. */
  arguments: DecodedArgument[]
}

export namespace OppPayload {
  /**
   * One argument of the member carrying the payload.
   * @param payload - The payload.
   * @param name - The argument's name.
   * @returns Its decoded value; `undefined` when the member has no such argument.
   */
  export function argument(payload: OppPayload, name: string): DecodedValue {
    return payload.arguments.find(candidate => candidate.name === name)?.value
  }

  /**
   * The payload argument's own value.
   * @param payload - The payload.
   * @returns The value of the argument its rule names.
   */
  export function value(payload: OppPayload): DecodedValue {
    return argument(payload, payload.rule.argument)
  }
}
