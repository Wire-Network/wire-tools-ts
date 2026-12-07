import { createHash } from "node:crypto"
import { Name, SlugName, SysioContracts, UInt64 } from "@wireio/sdk-core"
import { WireCustodyTool } from "@wireio/cluster-tool/tools/wire"
import { fixtureContext } from "../../config/clusterBuildContextFixture.js"

const Pair = { chain_code: "SOLANA", token_code: "SPLONE" }
const PackedPair = {
  chain_code: SlugName.from(Pair.chain_code),
  token_code: SlugName.from(Pair.token_code)
}
const NextPackedPair = {
  ...PackedPair,
  token_code: String(PackedPair.token_code + 1)
}
const UnsafeAsNumber = "9007199254740993"
const { TOKEN_RISK_TIER_STRICT, TOKEN_RISK_TIER_ISSUER_RISK, TOKEN_RISK_TIER_UNSPECIFIED } =
  SysioContracts.SysioCustTokenRiskTier

describe("WireCustodyTool", () => {
  const fixture = () => {
    const { wire } = fixtureContext()
    const rows = jest.spyOn(wire, "getTableRows")
    return { wire, rows }
  }

  afterEach(() => jest.restoreAllMocks())

  it("builds all prototype limits at the mint's native precision", () => {
    expect(
      WireCustodyTool.defaultPolicy(6, 10_000_000n, TOKEN_RISK_TIER_STRICT, false)
    ).toMatchObject({
      mode: SysioContracts.SysioCustAdmission.TOKEN_ADMISSION_ENABLED,
      deposit_fee_bps: 10,
      withdrawal_fee_bps: 10,
      withdrawal_flat_fee: "0",
      min_deposit: "100000000",
      max_deposit: "10000000000",
      min_withdrawal: "1000000",
      position_cap: "100000000000",
      intake_burst: "1000000000000",
      withdrawal_burst: "1000000000000",
      intake_refill: "11574074",
      withdrawal_refill: "11574074",
      challenge_window_sec: 600,
      liqsol_per_token: "10000000",
      risk_tier: TOKEN_RISK_TIER_STRICT,
      screening: false
    })
    expect(
      WireCustodyTool.defaultPolicy(0, 1n, TOKEN_RISK_TIER_STRICT, false)
        .min_withdrawal
    ).toBe("1")
    expect(() =>
      WireCustodyTool.defaultPolicy(10, 1n, TOKEN_RISK_TIER_STRICT, false)
    ).toThrow()
    expect(() =>
      WireCustodyTool.defaultPolicy(6, 0n, TOKEN_RISK_TIER_STRICT, false)
    ).toThrow()
  })

  it("carries an issuer-risk tier and screening onto the policy", () => {
    expect(
      WireCustodyTool.defaultPolicy(6, 1n, TOKEN_RISK_TIER_ISSUER_RISK, true)
    ).toMatchObject({ risk_tier: TOKEN_RISK_TIER_ISSUER_RISK, screening: true })
    expect(() =>
      WireCustodyTool.defaultPolicy(6, 1n, TOKEN_RISK_TIER_UNSPECIFIED, false)
    ).toThrow("Custody risk tier must be specified")
  })

  it.each([
    { table: "config", read: WireCustodyTool.readConfig },
    { table: "stat", read: WireCustodyTool.readStat },
    { table: "incidents", read: WireCustodyTool.readIncident }
  ])(
    "isolates $table to exactly the requested pair",
    async ({ table, read }) => {
      const { wire, rows } = fixture()
      rows.mockResolvedValue({ rows: [], more: false })
      expect(await read(wire, Pair)).toBeUndefined()
      expect(rows).toHaveBeenCalledWith({
        account: "sysio.cust",
        scope: "sysio.cust",
        table,
        limit: 1,
        lowerBound: JSON.stringify(PackedPair),
        upperBound: JSON.stringify(NextPackedPair)
      })
    }
  )

  it.each([
    { table: "deposits", read: WireCustodyTool.readDeposit },
    { table: "returns", read: WireCustodyTool.readReturn }
  ])(
    "uses the full $table receipt id without rounding",
    async ({ table, read }) => {
      const { wire, rows } = fixture()
      const receipt = { key: { ...PackedPair, id: UnsafeAsNumber } }
      rows.mockResolvedValue({ rows: [receipt], more: false })
      expect(await read(wire, Pair, BigInt(UnsafeAsNumber))).toBe(receipt)
      expect(rows).toHaveBeenCalledWith(
        expect.objectContaining({
          table,
          limit: 1,
          lowerBound: JSON.stringify(receipt.key),
          upperBound: JSON.stringify({ ...PackedPair, id: "9007199254740994" })
        })
      )
    }
  )

  it("does not probe bond request zero after the first request-opening crank", async () => {
    const { wire, rows } = fixture()
    rows.mockResolvedValueOnce({
      rows: [{ requested: true, request_id: "0" }],
      more: false
    })
    await expect(
      WireCustodyTool.readBondRequest(wire, Pair, 2n)
    ).rejects.toThrow("Custody crank has not persisted the bond request ID")
    expect(rows).toHaveBeenCalledTimes(1)
  })

  it("reads the bond by the positive ID persisted on the custody deposit", async () => {
    const { wire, rows } = fixture()
    const request = { id: UnsafeAsNumber, issuer: "sysio.cust" }
    rows
      .mockResolvedValueOnce({
        rows: [{ requested: true, request_id: request.id }],
        more: false
      })
      .mockResolvedValueOnce({ rows: [request], more: false })
    expect(await WireCustodyTool.readBondRequest(wire, Pair, 2n)).toBe(request)
    expect(rows).toHaveBeenLastCalledWith(
      expect.objectContaining({
        account: "sysio.bond",
        table: "requests",
        limit: 1,
        lowerBound: JSON.stringify({ id: UnsafeAsNumber }),
        upperBound: JSON.stringify({ id: "9007199254740994" })
      })
    )
  })

  it("bounds spendable units by both pair and account and reads exact base units", async () => {
    const { wire, rows } = fixture()
    rows.mockResolvedValue({ rows: [{ amount: UnsafeAsNumber }], more: false })
    expect(await WireCustodyTool.readBalance(wire, Pair, "alice")).toBe(
      BigInt(UnsafeAsNumber)
    )
    expect(rows).toHaveBeenCalledWith(
      expect.objectContaining({
        table: "accounts",
        limit: 1,
        lowerBound: JSON.stringify({ pair: PackedPair, holder: "alice" }),
        upperBound: JSON.stringify({
          pair: PackedPair,
          holder: Name.from(
            UInt64.from(Name.from("alice").value.adding(1))
          ).toString()
        })
      })
    )
  })

  it("refuses a parked read for a key of any other length", async () => {
    const { wire, rows } = fixture()
    await expect(
      WireCustodyTool.readParked(wire, Pair, Buffer.alloc(20, 7))
    ).rejects.toThrow("Invalid depositor public key")
    expect(rows).not.toHaveBeenCalled()
  })

  it.each([
    ["Solana", 32],
    ["Ethereum", 33]
  ])("uses the %s depositor's SHA-256 index for parked funds", async (_, length) => {
    const { wire, rows } = fixture()
    const key = Buffer.alloc(length, 7)
    const digest = createHash("sha256").update(key).digest("hex")
    rows.mockResolvedValue({ rows: [], more: false })
    expect(await WireCustodyTool.readParked(wire, Pair, key)).toBe(0n)
    expect(rows).toHaveBeenCalledWith(
      expect.objectContaining({
        table: "parked",
        limit: 1,
        lowerBound: JSON.stringify({ pair: PackedPair, depositor: digest }),
        upperBound: JSON.stringify({
          pair: PackedPair,
          depositor: (BigInt("0x" + digest) + 1n).toString(16).padStart(64, "0")
        })
      })
    )
  })
})
