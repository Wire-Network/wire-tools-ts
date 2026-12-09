import { LiqEthContract, LiqEthReader } from "@wireio/explorer-shared"

import { createDeployment, createFakeInspector } from "./stakingFixtures.js"

describe("LiqEthReader", () => {
  const { deployment } = createDeployment(),
    Block = 4_173_006

  it("makes each distinct call once at its block and records it under <contract>.<function>", async () => {
    const { inspector, calls } = createFakeInspector((_contract, _name, [index]) => BigInt(index as bigint) * 10n),
      reader = new LiqEthReader(inspector, deployment, Block)
    await expect(reader.call(LiqEthContract.KeyBondManager, "statusCounts", [2n])).resolves.toMatchObject({ value: 20n })
    await reader.call(LiqEthContract.KeyBondManager, "statusCounts", [2n])
    await reader.callEach(LiqEthContract.KeyBondManager, "statusCounts", [[2n], [3n]])
    expect(calls).toEqual([
      [LiqEthContract.KeyBondManager, "statusCounts", [2n], Block],
      [LiqEthContract.KeyBondManager, "statusCounts", [3n], Block]
    ])
    expect(reader.records.get("KeyBondManager.statusCounts").map(record => record.arguments)).toEqual([[2n], [3n]])
    expect(reader.callCount).toBe(2)
    expect(reader.errorCount).toBe(0)
  })

  it("treats an address argument the same in any case", async () => {
    const { inspector, calls } = createFakeInspector(() => 1n),
      reader = new LiqEthReader(inspector, deployment, Block),
      operator = "0x8950f8c02FC146068F05C795B6Bc313A90290800"
    await reader.call(LiqEthContract.KeyBondManager, "ops", [operator])
    await reader.call(LiqEthContract.KeyBondManager, "ops", [operator.toLowerCase()])
    expect(calls).toHaveLength(1)
  })

  it("skips a call the deployment's version lacks, recording it", async () => {
    const { inspector, calls } = createFakeInspector(() => 1n),
      reader = new LiqEthReader(inspector, deployment, Block)
    await expect(reader.call(LiqEthContract.KeyBondManager, "retiredPubkeys", ["0x01"])).resolves.toBeUndefined()
    await expect(reader.call(LiqEthContract.KeyBondManager, "statusCounts", [])).resolves.toBeUndefined()
    await expect(reader.call(LiqEthContract.BeaconState, "rootCache", [])).resolves.toBeUndefined()
    expect(calls).toEqual([])
    expect([...reader.skipped]).toEqual(["KeyBondManager.retiredPubkeys/1", "KeyBondManager.statusCounts/0", "BeaconState.rootCache/0"])
    expect(reader.supports(LiqEthContract.KeyBondManager, "getKey", 1)).toBe(true)
  })

  it("reads a public array until its first revert, counting the revert", async () => {
    const { inspector } = createFakeInspector((_contract, _name, [index]) => (BigInt(index as bigint) < 3n ? BigInt(index as bigint) + 100n : { revert: "Panic" })),
      reader = new LiqEthReader(inspector, deployment, Block)
    expect((await reader.callUntilError(LiqEthContract.StakingModule, "allValIndexes")).map(entry => entry.value)).toEqual([100n, 101n, 102n])
    expect((await reader.callUntilError(LiqEthContract.StakingModule, "activationAt", 1)).map(entry => entry.value)).toEqual([101n, 102n])
    expect(reader.errorCount).toBe(2)
    await expect(reader.callUntilError(LiqEthContract.StakingModule, "absent")).resolves.toEqual([])
  })

  it("fails rather than ending an array at a read the node did not answer", async () => {
    const { inspector } = createFakeInspector(() => 1n),
      original = inspector.readFunction,
      reader = new LiqEthReader(inspector, deployment, Block)
    inspector.readFunction = jest.fn((...args: Parameters<typeof original>) =>
      args[2][0] === 2n ? Promise.reject(new Error("allValIndexes() was not answered")) : original(...args)
    )
    await expect(reader.callUntilError(LiqEthContract.StakingModule, "allValIndexes")).rejects.toThrow("was not answered")
  })

  it("stops reading an array at the cap", async () => {
    const { inspector } = createFakeInspector(() => 1n),
      reader = new LiqEthReader(inspector, deployment, Block)
    expect(await reader.callUntilError(LiqEthContract.StakingModule, "_topups")).toHaveLength(LiqEthReader.MaxIndexedReads)
  })

  it("keeps at most `concurrency` calls in flight", async () => {
    let inFlight = 0,
      most = 0
    const { inspector } = createFakeInspector(() => 1n),
      original = inspector.readFunction
    inspector.readFunction = jest.fn(async (...args: Parameters<typeof original>) => {
      inFlight++
      most = Math.max(most, inFlight)
      await new Promise(resolve => setImmediate(resolve))
      inFlight--
      return original(...args)
    })
    await new LiqEthReader(inspector, deployment, Block, 2).callEach(
      LiqEthContract.KeyBondManager,
      "statusCounts",
      [[0n], [1n], [2n], [3n], [4n]]
    )
    expect(most).toBe(2)
  })

  it("names a call by contract, function and lower-cased arguments", () => {
    expect(LiqEthReader.callKey(LiqEthContract.YieldOracle, "submissions", [12n, "0xAbC"])).toBe("YieldOracle.submissions(12,0xabc)")
  })
})
