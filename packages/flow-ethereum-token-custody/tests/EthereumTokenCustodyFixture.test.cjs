const assert = require("node:assert/strict")
const { afterEach, mock, test } = require("node:test")
const { SysioContracts } = require("@wireio/sdk-core")
const {
  EthereumFundingTool,
  OutputStore,
  Report,
  WireCustodyTool,
  outputKey
} = require("@wireio/cluster-tool")
const {
  TokenRegistryAction,
  depotAddress,
  planClearIncidentConfig,
  planScreenWallet,
  planTokenRegistry,
  planUnscreenWallet
} = require("../lib/EthereumTokenCustodyFixture.js")

const Address = "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01"
const DepotAddress = "abcdef0123456789abcdef0123456789abcdef01"
const Fixture = {
  token: outputKey("token", "token"),
  pair: { chain_code: "ETHEREUM", token_code: "USDCETH" },
  decimals: 6
}
const StepArguments = [Report.Actor.Sysio, "step", "a step", {}]
const Signal = new AbortController().signal

afterEach(() => mock.restoreAll())

/** A context that records every contract action it is asked to push. */
function recordingContext() {
  const pushed = []
  const contract = {
    actions: new Proxy(
      {},
      {
        get: (_, action) => ({
          invoke: async data => pushed.push({ action, data })
        })
      }
    )
  }
  const outputs = new OutputStore()
  outputs.set(Fixture.token, Address)
  return { pushed, ctx: { outputs, wire: { getSysioContract: () => contract } } }
}

test("a depot address is bare lower-case hex", () => {
  assert.equal(depotAddress(Address), DepotAddress)
})

test("the registry steps register and activate the token and its chain binding", async () => {
  const { ctx, pushed } = recordingContext()
  for (const action of Object.values(TokenRegistryAction)) {
    const step = planTokenRegistry(...StepArguments, action, Fixture)
    await step.runner(ctx, step.input, Signal)
  }
  assert.deepEqual(
    pushed.map(({ action }) => action),
    ["regtoken", "activtoken", "regctok", "activctok"]
  )
  assert.equal(pushed[0].data.address.address, DepotAddress)
  assert.equal(pushed[0].data.precision, 6)
  assert.deepEqual(pushed[1].data, { code: "USDCETH" })
  assert.equal(pushed[2].data.contract_addr, DepotAddress)
  assert.equal(pushed[2].data.is_native, false)
  assert.deepEqual(pushed[3].data, Fixture.pair)
})

test("screening names the wallet's 20-byte address", async () => {
  mock.method(EthereumFundingTool, "signer", () => ({ address: Address }))
  const { ctx, pushed } = recordingContext()
  for (const plan of [planScreenWallet, planUnscreenWallet]) {
    const step = plan(...StepArguments, "wallet")
    await step.runner(ctx, step.input, Signal)
  }
  assert.deepEqual(
    pushed.map(({ action }) => action),
    ["screen", "unscreen"]
  )
  assert.deepEqual(pushed[0].data.addresses, [
    {
      kind: SysioContracts.SysioCustChainKind.CHAIN_KIND_EVM,
      account: "",
      address: DepotAddress
    }
  ])
  assert.deepEqual(pushed[1].data, pushed[0].data)
})

test("the clearing config names the open outpost incident", async () => {
  mock.method(WireCustodyTool, "readIncident", async () => ({
    outpost_clear_applied: false,
    outpost_incident_sequence: 7
  }))
  const { ctx, pushed } = recordingContext()
  const step = planClearIncidentConfig(...StepArguments, Fixture, { min_deposit: "1" })
  await step.runner(ctx, step.input, Signal)
  assert.equal(pushed[0].action, "setconfig")
  assert.equal(pushed[0].data.clear_incident_sequence, "7")
  assert.equal(pushed[0].data.token_code, "USDCETH")
})

test("the clearing config refuses a pair with no incident to clear", async () => {
  for (const incident of [undefined, { outpost_clear_applied: true }]) {
    mock.method(WireCustodyTool, "readIncident", async () => incident)
    const { ctx, pushed } = recordingContext()
    const step = planClearIncidentConfig(...StepArguments, Fixture, {})
    await assert.rejects(
      step.runner(ctx, step.input, Signal),
      /no outpost incident to clear/
    )
    assert.deepEqual(pushed, [])
    mock.restoreAll()
  }
})

test("an aborted step pushes nothing", async () => {
  const { ctx, pushed } = recordingContext()
  const step = planTokenRegistry(
    ...StepArguments,
    TokenRegistryAction.Regtoken,
    Fixture
  )
  await assert.rejects(step.runner(ctx, step.input, AbortSignal.abort()))
  assert.deepEqual(pushed, [])
})
