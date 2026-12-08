import { DecodedValue } from "@wireio/explorer-shared"

describe("DecodedValue", () => {
  describe("bytesToHex", () => {
    it("writes every byte as two hex digits after 0x", () => {
      expect(DecodedValue.bytesToHex(Uint8Array.from([0, 15, 255]))).toBe("0x000fff")
      expect(DecodedValue.bytesToHex([1, 2])).toBe("0x0102")
    })

    it("writes no bytes as 0x", () => {
      expect(DecodedValue.bytesToHex([])).toBe(DecodedValue.HexPrefix)
    })
  })

  describe("toBigInt", () => {
    it("reads a bigint or a number as a bigint", () => {
      expect(DecodedValue.toBigInt(5n)).toBe(5n)
      expect(DecodedValue.toBigInt(7)).toBe(7n)
    })

    it("gives undefined for anything else", () => {
      expect(DecodedValue.toBigInt("5")).toBeUndefined()
      expect(DecodedValue.toBigInt(undefined)).toBeUndefined()
      expect(DecodedValue.toBigInt([1n])).toBeUndefined()
    })
  })

  describe("fromJson", () => {
    it("keeps primitives", () => {
      expect(DecodedValue.fromJson("a")).toBe("a")
      expect(DecodedValue.fromJson(7)).toBe(7)
      expect(DecodedValue.fromJson(false)).toBe(false)
      expect(DecodedValue.fromJson(7n)).toBe(7n)
    })

    it("writes an absent value as an empty string", () => {
      expect(DecodedValue.fromJson(null)).toBe("")
      expect(DecodedValue.fromJson(undefined)).toBe("")
    })

    it("writes bytes as hex and converts lists and records recursively", () => {
      expect(
        DecodedValue.fromJson({ list: [1, Uint8Array.from([10])], nested: { flag: true, none: null } })
      ).toEqual({ list: [1, "0x0a"], nested: { flag: true, none: "" } })
    })

    it("writes any other object with its own string form", () => {
      class Named {
        toString(): string {
          return "named"
        }
      }
      expect(DecodedValue.fromJson(new Named())).toBe("named")
    })
  })

  describe("toJsonSafe", () => {
    it("writes bigints as decimal strings at any depth", () => {
      expect(DecodedValue.toJsonSafe({ a: 1n, b: [2n, "x", true], c: { d: 3 } })).toEqual({
        a: "1",
        b: ["2", "x", true],
        c: { d: 3 }
      })
    })

    it("keeps a scalar", () => {
      expect(DecodedValue.toJsonSafe("text")).toBe("text")
      expect(DecodedValue.toJsonSafe(10n)).toBe("10")
    })
  })

  it("names the hex encoding it uses", () => {
    expect(DecodedValue.HexRadix).toBe(16)
    expect(DecodedValue.HexDigitsPerByte).toBe(2)
  })
})
