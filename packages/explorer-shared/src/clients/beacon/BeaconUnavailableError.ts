import { NestedError } from "@wireio/shared"

/**
 * No configured beacon node answered a request: each node's failure is a
 * cause. A view that adds beacon columns catches it and shows them unavailable
 * instead of failing.
 */
export class BeaconUnavailableError extends NestedError {}
