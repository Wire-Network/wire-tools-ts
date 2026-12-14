import { BeaconClient, BeaconTime } from "@wireio/explorer-shared"

/** Hoodi's genesis time. */
const GenesisTime = 1_742_213_400n

describe("BeaconTime", () => {
  const time = new BeaconTime(GenesisTime, 12n, 32n)

  it("times slots and epochs from genesis", () => {
    expect(time.secondsPerEpoch).toBe(384n)
    expect(time.slotTime(0n)).toEqual(new Date(Number(GenesisTime) * 1_000))
    expect(time.slotTime(10n)).toEqual(new Date((Number(GenesisTime) + 120) * 1_000))
    expect(time.epochSlot(142_350n)).toBe(4_555_200n)
    expect(time.epochTime(2n)).toEqual(new Date((Number(GenesisTime) + 768) * 1_000))
  })

  it("finds the slot and epoch of a time, clamping times before genesis to zero", () => {
    expect(time.slotAt(new Date((Number(GenesisTime) + 395) * 1_000))).toBe(32n)
    expect(time.epochAt(new Date((Number(GenesisTime) + 395) * 1_000))).toBe(1n)
    expect(time.slotAt(new Date(0))).toBe(0n)
  })

  it("refuses a slot or epoch without a length", () => {
    expect(() => new BeaconTime(GenesisTime, 0n, 32n)).toThrow("a slot and an epoch must have a length")
  })

  it("reads its constants from the node's genesis and spec", () => {
    const genesis = { genesis_time: String(GenesisTime) } as BeaconClient.Genesis,
      fromNode = BeaconTime.fromBeacon(genesis, { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32" } as BeaconClient.Spec)
    expect([fromNode.genesisTime, fromNode.secondsPerSlot, fromNode.slotsPerEpoch]).toEqual([GenesisTime, 12n, 32n])
    expect(() => BeaconTime.fromBeacon(genesis, { SECONDS_PER_SLOT: "12" } as BeaconClient.Spec)).toThrow("SLOTS_PER_EPOCH")
  })

  it("knows an epoch is set only when it is neither zero, absent nor the far-future marker", () => {
    expect(BeaconTime.isSet(5n)).toBe(true)
    expect(BeaconTime.isSet(0n)).toBe(false)
    expect(BeaconTime.isSet(undefined)).toBe(false)
    expect(BeaconTime.isSet(BeaconTime.FarFutureEpoch)).toBe(false)
  })

  it("turns Unix seconds into a date", () => {
    expect(BeaconTime.toDate(1n)).toEqual(new Date(1_000))
  })

  it("turns a date into whole Unix seconds, dropping the fraction", () => {
    expect(BeaconTime.toSeconds(new Date(1_999))).toBe(1n)
    expect(BeaconTime.toSeconds(BeaconTime.toDate(1_796_759_040n))).toBe(1_796_759_040n)
  })
})
