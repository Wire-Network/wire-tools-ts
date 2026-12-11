import { unitUtils } from "@wireio/explorer-shared"

describe("unitUtils", () => {
  describe("amounts", () => {
    it("makes ether from wei and from gwei, and a token amount at 18 decimals", () => {
      expect(unitUtils.ether(5n)).toEqual({ value: 5n, symbol: "ETH", decimals: 18 })
      expect(unitUtils.etherFromGwei(32_000_000_000n)).toEqual({ value: 32n * 10n ** 18n, symbol: "ETH", decimals: 18 })
      expect(unitUtils.token(7n, "liqETH")).toEqual({ value: 7n, symbol: "liqETH", decimals: 18 })
    })
  })

  describe("formatAmount", () => {
    it("prints every decimal it keeps, rounding half away from zero, with the symbol unless told not to", () => {
      expect(unitUtils.formatAmount(unitUtils.ether(32_082_849_999_999_999_999n))).toBe("32.0828 ETH")
      expect(unitUtils.formatAmount(unitUtils.ether(32_082_850_000_000_000_000n))).toBe("32.0829 ETH")
      expect(unitUtils.formatAmount(unitUtils.ether(32n * 10n ** 18n), 4, false)).toBe("32.0000")
      expect(unitUtils.formatAmount(unitUtils.ether(-1_500_000_000_000_000_000n), 0)).toBe("-2 ETH")
      expect(unitUtils.formatAmount(unitUtils.ether(0n), 2)).toBe("0.00 ETH")
    })

    it("never prints more decimals than the amount has", () => {
      expect(unitUtils.formatAmount({ value: 123n, symbol: "X", decimals: 2 }, 6)).toBe("1.23 X")
    })
  })

  describe("formatPercent", () => {
    it("prints a share as a percentage, rounded half away from zero", () => {
      expect(unitUtils.formatPercent(1n, 3n)).toBe("33.33%")
      expect(unitUtils.formatPercent(2n, 3n, 1)).toBe("66.7%")
      expect(unitUtils.formatPercent(-1n, 8n, 0)).toBe("-13%")
      expect(unitUtils.formatPercent(5n, 5n)).toBe("100.00%")
    })

    it("refuses a zero whole", () => {
      expect(() => unitUtils.formatPercent(1n, 0n)).toThrow(RangeError)
    })
  })

  describe("formatFraction", () => {
    it("prints a fraction as a percentage, rounded half away from zero", () => {
      expect(unitUtils.formatFraction(0.025099)).toBe("2.51%")
      expect(unitUtils.formatFraction(0.0261, 1)).toBe("2.6%")
      expect(unitUtils.formatFraction(-0.00125)).toBe("-0.13%")
      expect(unitUtils.formatFraction(0)).toBe("0.00%")
    })
  })

  describe("formatDecimal", () => {
    it("prints a fixed-point number rounded to the decimals asked for, at most its own", () => {
      expect(unitUtils.formatDecimal(1_002_839_973_199_599_462_740_457_358n, 27, 9)).toBe("1.002839973")
      expect(unitUtils.formatDecimal(1_002_839_973_500_000_000_000_000_000n, 27, 9)).toBe("1.002839974")
      expect(unitUtils.formatDecimal(-25n, 1, 3)).toBe("-2.5")
      expect(unitUtils.formatDecimal(5n, 0)).toBe("5")
    })
  })
})
