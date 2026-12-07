import { PublicKey } from "@solana/web3.js"
import { ListSlots } from "@wireio/explorer-shared"

const UsedKey = "E1B6jnLZKtUqooc8ZriNUp28qvTvbUmz5jrToGXMXaMq",
  ZeroEthereumAddress = "0x0000000000000000000000000000000000000000"

/** An unused operator slot as a Solana account holds it: every field zero. */
function blankOperator(): Record<string, string | number | bigint> {
  return { wire_name: 0n, sol_address: ListSlots.ZeroSolanaAddress, role: 0, status: 0 }
}

/** An unused validator slot marked with a sentinel instead of zero. */
function sentinelValidator(): Record<string, string | number | boolean> {
  return { vote_account: ListSlots.ZeroSolanaAddress, registry_index: 65535, pdas_initialized: false }
}

describe("ListSlots", () => {
  describe("isBlank", () => {
    it("holds zero, false, empty, all-zero bytes and the all-zero addresses blank", () => {
      ;[0, 0n, false, "", "0x", "0x0000", ZeroEthereumAddress, ListSlots.ZeroSolanaAddress].forEach(value =>
        expect(ListSlots.isBlank(value)).toBe(true)
      )
      expect(ListSlots.ZeroSolanaAddress).toBe(PublicKey.default.toBase58())
    })

    it("holds a record or list blank only when every member is", () => {
      expect(ListSlots.isBlank(blankOperator())).toBe(true)
      expect(ListSlots.isBlank([0, [false, "0x00"], {}])).toBe(true)
      expect(ListSlots.isBlank({ ...blankOperator(), status: 3 })).toBe(false)
      expect(ListSlots.isBlank([0, 0, 1n])).toBe(false)
    })

    it("holds any other value used", () => {
      ;[1, -1, 2n, true, "a", "0x01", UsedKey, "1111"].forEach(value => expect(ListSlots.isBlank(value)).toBe(false))
    })
  })

  describe("used", () => {
    it("keeps every element of a list with no empty slot", () => {
      expect(ListSlots.used([1, 2n, "a"])).toEqual([
        { index: 0, value: 1 },
        { index: 1, value: 2n },
        { index: 2, value: "a" }
      ])
      expect(ListSlots.used([])).toEqual([])
    })

    it("leaves out blank slots wherever they are, keeping each used slot's position", () => {
      const used = { ...blankOperator(), sol_address: UsedKey, status: 3 }
      expect(ListSlots.used([blankOperator(), used, blankOperator(), blankOperator()])).toEqual([{ index: 1, value: used }])
      expect(ListSlots.used([UsedKey, ListSlots.ZeroSolanaAddress, UsedKey])).toEqual([
        { index: 0, value: UsedKey },
        { index: 2, value: UsedKey }
      ])
    })

    it("leaves out a trailing run of identical records marked with a sentinel", () => {
      const validator = { ...sentinelValidator(), vote_account: UsedKey, registry_index: 0, pdas_initialized: true }
      expect(
        ListSlots.used([validator, ...Array.from({ length: ListSlots.MinimumFillerRun }, sentinelValidator)])
      ).toEqual([{ index: 0, value: validator }])
      expect(ListSlots.used(Array.from({ length: 200 }, sentinelValidator))).toEqual([])
    })

    it("keeps identical records too few to be filler, and identical trailing scalars", () => {
      const short = Array.from({ length: ListSlots.MinimumFillerRun - 1 }, sentinelValidator)
      expect(ListSlots.used(short)).toHaveLength(short.length)
      expect(ListSlots.used([5, 5, 5, 5])).toHaveLength(4)
    })
  })
})
