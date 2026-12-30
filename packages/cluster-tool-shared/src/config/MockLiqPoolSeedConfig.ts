import { UInt256 } from "@wireio/sdk-core"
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

/** Positive, bounded SDK fixed-point USD. No exponential notation, floats or live feed calls. */
const NativeUsdSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,17})(\.\d{1,18})?$/)
  .refine(value => /[1-9]/.test(value), "native USD must be positive")

/** Version one assumes one native token per LIQ for display only. */
const HubPricingSchema = z.strictObject({
  observedAt: z.iso.datetime(),
  nativeUsd: z.record(z.enum(OutpostChainCodename), NativeUsdSchema),
  assumedNativePerLiq: z.literal("1")
})

/** Fixture depth guard in price units times depot atoms, separate from launch settings. */
const MinimumPricedShadow =
  10_000n * BigInt(UInt256.SCALE.toString()) * 10n ** 9n
/** Start the test pairs within one basis point before any trades or yield. */
const AgreementScale = 10_000n

/** The registry owns token identity and all pool tuning. */
export const MockLiqPoolSeedConfigSchema = z
  .strictObject({
    version: z.literal(1),
    hubPricing: HubPricingSchema.optional(),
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
  .superRefine(({ pools, hubPricing }, context) => {
    if (
      context.issues.length > 0 ||
      hubPricing == null ||
      pools.length !== OutpostChainCodenames.length
    )
      return
    const [first, second] = pools.map(pool => {
      const price = UInt256.from(hubPricing.nativeUsd[pool.chainCode]),
        priced =
          BigInt(price.raw().toString()) * BigInt(pool.initialChainAmount)
      if (priced < MinimumPricedShadow) {
        context.addIssue({
          code: "custom",
          message: `${pool.chainCode} shadow depth below $10,000`
        })
      }
      return { priced, wire: BigInt(pool.initialWireAmount) }
    })
    // Cross multiply before display rounding. The seed has no accrued yield.
    const left = first.priced * second.wire,
      right = second.priced * first.wire,
      [low, high] = left < right ? [left, right] : [right, left]
    if ((high - low) * AgreementScale > low) {
      context.addIssue({
        code: "custom",
        message: "Hub seed WIRE values disagree by more than one basis point"
      })
    }
  })

/** The validated local fixture persisted alongside the mock pool switch. */
export type MockLiqPoolSeedConfig = z.infer<typeof MockLiqPoolSeedConfigSchema>

/** The same decoder for the fixture file and the build-options document. */
export const MockLiqPoolSeedConfigSchemaCodec =
  SchemaCodec.create<MockLiqPoolSeedConfig>(MockLiqPoolSeedConfigSchema)
