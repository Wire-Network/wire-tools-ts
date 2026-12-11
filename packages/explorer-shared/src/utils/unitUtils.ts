import type { NativeAmount } from "../model/index.js"

/**
 * Amounts and ratios as the staking views print them: wei, gwei and liqETH as
 * {@link NativeAmount}s, a fixed number of decimals, and percentages.
 */
export namespace unitUtils {
  /** The symbol of Ether. */
  export const EtherSymbol = "ETH"
  /** Decimal places between wei and one Ether (also one liqETH). */
  export const EtherDecimals = 18
  /** Wei in one gwei (the beacon chain's balance unit). */
  export const WeiPerGwei = 1_000_000_000n
  /** Decimal places an amount prints with by default. */
  export const DefaultFractionDigits = 4
  /** Decimal places a percentage prints with by default. */
  export const DefaultPercentDigits = 2
  /** Percent in a whole. */
  export const PercentPerWhole = 100n
  /** The decimal point. */
  export const DecimalPoint = "."
  /** The minus sign. */
  export const MinusSign = "-"
  /** The percent sign. */
  export const PercentSign = "%"

  /**
   * An amount of Ether.
   *
   * @param wei - The amount, in wei.
   * @returns The amount.
   */
  export function ether(wei: bigint): NativeAmount {
    return { value: wei, symbol: EtherSymbol, decimals: EtherDecimals }
  }

  /**
   * An amount of Ether given in gwei, as the beacon chain reports balances.
   *
   * @param gwei - The amount, in gwei.
   * @returns The amount, in wei.
   */
  export function etherFromGwei(gwei: bigint): NativeAmount {
    return ether(gwei * WeiPerGwei)
  }

  /**
   * An amount of a token with 18 decimals (liqETH).
   *
   * @param value - The amount, in base units.
   * @param symbol - The token's symbol.
   * @returns The amount.
   */
  export function token(value: bigint, symbol: string): NativeAmount {
    return { value, symbol, decimals: EtherDecimals }
  }

  /**
   * An amount rounded half away from zero to a fixed number of decimals, every
   * decimal printed (`32.0045`), so a column of them lines up.
   *
   * @param amount - The amount.
   * @param fractionDigits - The decimals to print (at most the amount's own).
   * @param withSymbol - Whether to append the symbol.
   * @returns The text (`32.0045 ETH`).
   */
  export function formatAmount(amount: NativeAmount, fractionDigits = DefaultFractionDigits, withSymbol = true): string {
    const text = formatDecimal(amount.value, amount.decimals, fractionDigits)
    return withSymbol ? `${text} ${amount.symbol}` : text
  }

  /**
   * A fixed-point number rounded half away from zero to a fixed number of
   * decimals, every decimal printed (`1.002839973` for an index scaled by 10^27).
   *
   * @param value - The number, scaled by 10^`decimals`.
   * @param decimals - Its decimal places.
   * @param fractionDigits - The decimals to print (at most `decimals`).
   * @returns The text.
   */
  export function formatDecimal(value: bigint, decimals: number, fractionDigits = DefaultFractionDigits): string {
    return formatScaled(value, decimals, Math.min(fractionDigits, decimals))
  }

  /**
   * A ratio as a percentage, rounded half away from zero (`3.14%`).
   *
   * @param numerator - The part.
   * @param denominator - The whole (not zero).
   * @param fractionDigits - The decimals to print.
   * @returns The text, with the percent sign.
   */
  export function formatPercent(numerator: bigint, denominator: bigint, fractionDigits = DefaultPercentDigits): string {
    if (denominator === 0n) throw new RangeError("formatPercent: the whole is zero")
    const scale = 10n ** BigInt(fractionDigits),
      scaled = divideRounded(numerator * PercentPerWhole * scale, denominator)
    return `${formatScaled(scaled, fractionDigits, fractionDigits)}${PercentSign}`
  }

  /**
   * A fraction as a percentage, rounded half away from zero (`0.0261` → `2.61%`).
   *
   * @param fraction - The fraction.
   * @param fractionDigits - The percentage's decimals to print.
   * @returns The text, with the percent sign.
   */
  export function formatFraction(fraction: number, fractionDigits = DefaultPercentDigits): string {
    const scale = 10 ** fractionDigits,
      scaled = Math.sign(fraction) * Math.round(Math.abs(fraction) * Number(PercentPerWhole) * scale)
    return `${formatScaled(BigInt(scaled), fractionDigits, fractionDigits)}${PercentSign}`
  }

  /** A value with `decimals` decimal places, rounded to `digits` of them, every one printed. */
  function formatScaled(value: bigint, decimals: number, digits: number): string {
    const rounded = divideRounded(value, 10n ** BigInt(decimals - digits)),
      negative = rounded < 0n,
      magnitude = negative ? -rounded : rounded,
      scale = 10n ** BigInt(digits),
      whole = (magnitude / scale).toString(),
      fraction = (magnitude % scale).toString().padStart(digits, "0")
    return `${negative ? MinusSign : ""}${whole}${digits > 0 ? `${DecimalPoint}${fraction}` : ""}`
  }

  /** A quotient rounded half away from zero. */
  function divideRounded(numerator: bigint, denominator: bigint): bigint {
    const negative = numerator < 0n !== denominator < 0n,
      [top, bottom] = [numerator < 0n ? -numerator : numerator, denominator < 0n ? -denominator : denominator],
      quotient = (top + bottom / 2n) / bottom
    return negative ? -quotient : quotient
  }
}
