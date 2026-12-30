import { z } from "zod"

import { SchemaCodec } from "../schema/index.js"
import { UnsignedDecimalStringSchema } from "../types/decimalStrings.js"
import {
  OutpostChainCodename,
  OutpostChainCodenames
} from "../types/outpostChainCodenames.js"

/** Exclusive limit per leg in depot atoms, from sysio.swap::inittoken (INIT_MAX). */
export const PoolSeedLimit = 10n ** 15n

/** Both legs use nine decimals. Keep canonical decimal strings through the ABI boundary. */
const SeedAmountSchema = UnsignedDecimalStringSchema.refine(
  amount =>
    !amount.startsWith("0") && amount.length < PoolSeedLimit.toString().length,
  {
    message: `expected positive integer atoms below ${PoolSeedLimit} without leading zeros`
  }
)

/** Local test quantities only. The registry owns token identity and all pool tuning. */
export const MockLiqPoolSeedConfigSchema = z.strictObject({
  version: z.literal(1),
  pools: z
    .array(
      z.strictObject({
        chainCode: z.enum(OutpostChainCodename),
        initialChainAmount: SeedAmountSchema,
        initialWireAmount: SeedAmountSchema
      })
    )
    .length(OutpostChainCodenames.length)
    .refine(
      pools =>
        new Set(pools.map(pool => pool.chainCode)).size ===
        OutpostChainCodenames.length,
      { message: "provide exactly one mock LIQ pool per outpost chain" }
    )
})

/** The validated local fixture persisted alongside the mock pool switch. */
export type MockLiqPoolSeedConfig = z.infer<typeof MockLiqPoolSeedConfigSchema>

/** The same decoder for the fixture file and the build-options document. */
export const MockLiqPoolSeedConfigSchemaCodec =
  SchemaCodec.create<MockLiqPoolSeedConfig>(MockLiqPoolSeedConfigSchema)
