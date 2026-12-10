import {
  BeaconClient,
  BeaconUnavailableError,
  BeaconValidatorStatus,
  createBeaconClientDefaultOptions,
  HttpError
} from "@wireio/explorer-shared"
import { identity } from "lodash"

const KeyedUrl = "https://ethereum-hoodi.blockpi.network/v1/beacon/0123456789abcdef/",
  PublicUrl = "https://lodestar.example",
  Validator: BeaconClient.Validator = {
    index: "1657045",
    balance: "32004500000",
    status: BeaconValidatorStatus.active_ongoing,
    validator: {
      pubkey: `0x${"aa".repeat(48)}`,
      withdrawal_credentials: `0x02${"00".repeat(11)}${"bb".repeat(20)}`,
      effective_balance: "32000000000",
      slashed: false,
      activation_eligibility_epoch: "1000",
      activation_epoch: "1005",
      exit_epoch: "18446744073709551615",
      withdrawable_epoch: "18446744073709551615"
    }
  }

/** A JSON response carrying `data`. */
function respond(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), { status, statusText: status === 200 ? "OK" : "Error" })
}

/** Stub `fetch` with one response per call, in order; returns the stub. */
function stubFetch(...responses: Array<Response | Error>): jest.SpyInstance {
  const stub = jest.spyOn(globalThis, "fetch")
  responses.forEach(response =>
    response instanceof Error ? stub.mockRejectedValueOnce(response) : stub.mockResolvedValueOnce(response)
  )
  return stub
}

/** The URL of a `fetch` stub's nth call. */
function calledUrl(stub: jest.SpyInstance, call: number): string {
  return String(stub.mock.calls[call][0])
}

describe("BeaconClient", () => {
  afterEach(() => jest.restoreAllMocks())

  it("has defaults that suit a public beacon node", () => {
    expect(createBeaconClientDefaultOptions()).toEqual({
      timeoutMs: BeaconClient.DefaultTimeoutMs,
      retries: BeaconClient.DefaultRetries,
      batchSize: BeaconClient.DefaultBatchSize,
      environment: process.env
    })
  })

  describe("create", () => {
    it("names its nodes by host or variable, in order", () => {
      const client = BeaconClient.create([{ env: "WEX_BEACON" }, { url: PublicUrl }], { environment: { WEX_BEACON: KeyedUrl } })
      expect(client.configured).toBe(true)
      expect(client.describe()).toBe("$WEX_BEACON, lodestar.example")
    })

    it("leaves out a node whose variable is unset", () => {
      const client = BeaconClient.create([{ env: "WEX_BEACON" }], { environment: {} })
      expect(client.configured).toBe(false)
      expect(client.describe()).toBe(BeaconClient.NoNodesDescription)
    })

    it("keeps a default for an option given as undefined", () => {
      expect(BeaconClient.create([], { timeoutMs: undefined }).config.timeoutMs).toBe(BeaconClient.DefaultTimeoutMs)
    })
  })

  describe("request", () => {
    it("asks the next node when one refuses, joining paths without a doubled slash", async () => {
      const stub = stubFetch(respond(null, 404), respond({ genesis_time: "1742213400" })),
        client = BeaconClient.create([{ env: "WEX_BEACON" }, { url: PublicUrl }], { environment: { WEX_BEACON: KeyedUrl } })
      await expect(client.genesis()).resolves.toEqual({ genesis_time: "1742213400" })
      expect(stub).toHaveBeenCalledTimes(2)
      expect(calledUrl(stub, 0)).toBe("https://ethereum-hoodi.blockpi.network/v1/beacon/0123456789abcdef/eth/v1/beacon/genesis")
      expect(calledUrl(stub, 1)).toBe("https://lodestar.example/eth/v1/beacon/genesis")
    })

    it("sends a node's own query with each request, showing it in no failure", async () => {
      const stub = stubFetch(respond({ genesis_time: "1742213400" }), respond([Validator]), respond(null, 404)),
        client = BeaconClient.create([{ url: "https://node.example/beacon?key=sample" }])
      await client.genesis()
      await client.validators(BeaconClient.NamedState.head, ["1", "2"])
      expect(calledUrl(stub, 0)).toBe("https://node.example/beacon/eth/v1/beacon/genesis?key=sample")
      expect(calledUrl(stub, 1)).toBe("https://node.example/beacon/eth/v1/beacon/states/head/validators?key=sample&id=1,2")
      const failure = (await client.spec().catch(identity<unknown>)) as BeaconUnavailableError
      expect(failure.message).toContain("(node.example)")
      expect(failure.stack).not.toContain("sample")
    })

    it("retries a node after a transient failure, but not after a refusal", async () => {
      const stub = stubFetch(respond(null, 503), respond({ SECONDS_PER_SLOT: "12" })),
        client = BeaconClient.create([{ url: PublicUrl }])
      await expect(client.spec()).resolves.toEqual({ SECONDS_PER_SLOT: "12" })
      expect(stub).toHaveBeenCalledTimes(2)
      stub.mockReset()
      stubFetch(respond(null, 404))
      await expect(client.spec()).rejects.toBeInstanceOf(BeaconUnavailableError)
      expect(stub).toHaveBeenCalledTimes(1)
    })

    it("reports every node's failure without any URL when none answers", async () => {
      stubFetch(new Error("connect ECONNREFUSED"), new Error("connect ECONNREFUSED"), respond(null, 404))
      const client = BeaconClient.create([{ env: "WEX_BEACON" }, { url: PublicUrl }], { environment: { WEX_BEACON: KeyedUrl } }),
        failure = (await client.validators(BeaconClient.NamedState.head, ["1"]).catch(identity<unknown>)) as BeaconUnavailableError
      expect(failure).toBeInstanceOf(BeaconUnavailableError)
      expect(failure.message).toBe(
        "beacon unavailable: no node answered /eth/v1/beacon/states/head/validators ($WEX_BEACON, lodestar.example)"
      )
      expect(failure.message).not.toContain("0123456789abcdef")
      expect(failure.causes.map(({ message }) => message)).toEqual(["connect ECONNREFUSED", "HTTP 404 Error"])
    })

    it("refuses a URL holding a password without showing it, and asks the next node", async () => {
      const stub = stubFetch(respond({ genesis_time: "1742213400" })),
        client = BeaconClient.create([{ url: "https://someone:secret@node.example" }, { url: PublicUrl }])
      await expect(client.genesis()).resolves.toEqual({ genesis_time: "1742213400" })
      expect(stub).toHaveBeenCalledTimes(1)
      stub.mockReset()
      const failure = (await BeaconClient.create([{ url: "https://someone:secret@node.example" }])
        .genesis()
        .catch(identity<unknown>)) as BeaconUnavailableError
      expect(failure.causes.map(({ message }) => message)).toEqual([
        "node.example: its URL holds a user or a password, which an HTTP request cannot carry"
      ])
      expect(failure.stack).not.toContain("secret")
    })

    it("fails with no node configured", async () => {
      await expect(BeaconClient.create([]).genesis()).rejects.toThrow(`beacon unavailable: no node answered /eth/v1/beacon/genesis (${BeaconClient.NoNodesDescription})`)
    })
  })

  describe("typed reads", () => {
    it("reads validators and balances in batches, concatenated in order", async () => {
      const stub = stubFetch(respond([Validator]), respond([{ ...Validator, index: "7" }])),
        client = BeaconClient.create([{ url: PublicUrl }], { batchSize: 2 })
      await expect(client.validators(BeaconClient.NamedState.finalized, ["1657045", "1", "7"])).resolves.toEqual([
        Validator,
        { ...Validator, index: "7" }
      ])
      expect(calledUrl(stub, 0)).toBe(`${PublicUrl}/eth/v1/beacon/states/finalized/validators?id=1657045,1`)
      expect(calledUrl(stub, 1)).toBe(`${PublicUrl}/eth/v1/beacon/states/finalized/validators?id=7`)
      stub.mockReset()
      stubFetch(respond([{ index: "1657045", balance: "32004500000" }]))
      await expect(client.balances(123, ["1657045"])).resolves.toEqual([{ index: "1657045", balance: "32004500000" }])
      expect(calledUrl(stub, 0)).toBe(`${PublicUrl}/eth/v1/beacon/states/123/validator_balances?id=1657045`)
    })

    it("asks for nothing when there are no ids", async () => {
      const stub = jest.spyOn(globalThis, "fetch")
      await expect(BeaconClient.create([{ url: PublicUrl }]).validators(BeaconClient.NamedState.head, [])).resolves.toEqual([])
      expect(stub).not.toHaveBeenCalled()
    })

    it("reads a state's finality checkpoints", async () => {
      const checkpoints = { finalized: { epoch: "142350", root: "0x01" } },
        stub = stubFetch(respond(checkpoints))
      await expect(BeaconClient.create([{ url: PublicUrl }]).finalityCheckpoints(BeaconClient.NamedState.head)).resolves.toEqual(checkpoints)
      expect(calledUrl(stub, 0)).toBe(`${PublicUrl}/eth/v1/beacon/states/head/finality_checkpoints`)
    })

    it("reads a header and the pending deposits", async () => {
      const stub = stubFetch(respond({ root: "0x01" }), respond([{ pubkey: "0xaa", amount: "32000000000" }])),
        client = BeaconClient.create([{ url: PublicUrl }])
      await expect(client.header(BeaconClient.NamedState.finalized)).resolves.toEqual({ root: "0x01" })
      await expect(client.pendingDeposits(BeaconClient.NamedState.head)).resolves.toEqual([{ pubkey: "0xaa", amount: "32000000000" }])
      expect(calledUrl(stub, 0)).toBe(`${PublicUrl}/eth/v1/beacon/headers/finalized`)
      expect(calledUrl(stub, 1)).toBe(`${PublicUrl}/eth/v1/beacon/states/head/pending_deposits`)
    })
  })

  describe("helpers", () => {
    it("treats network errors, 429 and 5xx as transient, other statuses not", () => {
      expect(BeaconClient.isTransient(new Error("timeout"))).toBe(true)
      expect(BeaconClient.isTransient(new HttpError(429, "Too Many Requests"))).toBe(true)
      expect(BeaconClient.isTransient(new HttpError(502, "Bad Gateway"))).toBe(true)
      expect(BeaconClient.isTransient(new HttpError(404, "Not Found"))).toBe(false)
    })

    it("builds a request's URL from the node's path and both queries, as they are written", () => {
      const path = "/eth/v1/beacon/states/head/validators"
      expect(BeaconClient.requestUrl("https://node.example", path)).toBe(`https://node.example${path}`)
      expect(BeaconClient.requestUrl("https://node.example/beacon//", `${path}?id=1,2`)).toBe(`https://node.example/beacon${path}?id=1,2`)
      expect(BeaconClient.requestUrl("http://node.example:5052/?a=x%2Fy%3D&b=1#top", path)).toBe(`http://node.example:5052${path}?a=x%2Fy%3D&b=1`)
    })

    it("builds state paths and drops a query from a path", () => {
      expect(BeaconClient.statePath(BeaconClient.NamedState.genesis)).toBe("/eth/v1/beacon/states/genesis")
      expect(BeaconClient.pathOnly("/eth/v1/beacon/states/head/validators?id=1,2")).toBe("/eth/v1/beacon/states/head/validators")
    })
  })
})
