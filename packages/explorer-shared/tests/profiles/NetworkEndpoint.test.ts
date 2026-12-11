import { NetworkEndpoint, NetworkEndpointSchema } from "@wireio/explorer-shared"

const KeyedUrl = "https://ethereum-hoodi.blockpi.network/v1/rpc/0123456789abcdef"

describe("NetworkEndpointSchema", () => {
  it("accepts a URL or a variable name", () => {
    expect(NetworkEndpointSchema.parse({ url: "https://ethereum-rpc.publicnode.com" })).toEqual({
      url: "https://ethereum-rpc.publicnode.com"
    })
    expect(NetworkEndpointSchema.parse({ env: "WEX_HOODI_RPC" })).toEqual({ env: "WEX_HOODI_RPC" })
  })

  it("refuses a non-HTTP URL, an invalid variable name, and both members at once", () => {
    expect(NetworkEndpointSchema.safeParse({ url: "ftp://node" }).success).toBe(false)
    expect(NetworkEndpointSchema.safeParse({ env: "1BAD-NAME" }).success).toBe(false)
    expect(NetworkEndpointSchema.safeParse({ url: "https://node", env: "X" }).success).toBe(false)
  })
})

describe("NetworkEndpoint", () => {
  describe("resolve", () => {
    it("returns a written URL", () => {
      expect(NetworkEndpoint.resolve({ url: "http://127.0.0.1:8545" }, {})).toBe("http://127.0.0.1:8545")
    })

    it("reads a variable's URL", () => {
      expect(NetworkEndpoint.resolve({ env: "WEX_HOODI_RPC" }, { WEX_HOODI_RPC: KeyedUrl })).toBe(KeyedUrl)
    })

    it("names an unset or empty variable without any value", () => {
      expect(() => NetworkEndpoint.resolve({ env: "WEX_HOODI_RPC" }, {})).toThrow(
        "the endpoint $WEX_HOODI_RPC is not set: export WEX_HOODI_RPC=<url> to use it"
      )
      expect(() => NetworkEndpoint.resolve({ env: "WEX_HOODI_RPC" }, { WEX_HOODI_RPC: "" })).toThrow("$WEX_HOODI_RPC")
    })
  })

  describe("describe", () => {
    it("shows a URL's host and port only, never its path or credentials", () => {
      expect(NetworkEndpoint.describe({ url: KeyedUrl })).toBe("ethereum-hoodi.blockpi.network")
      expect(NetworkEndpoint.describe({ url: "http://user:secret@127.0.0.1:8545/key?k=1" })).toBe("127.0.0.1:8545")
    })

    it("shows a variable by its name", () => {
      expect(NetworkEndpoint.describe({ env: "WEX_MAINNET_BEACON" })).toBe("$WEX_MAINNET_BEACON")
    })
  })

  it("accepts a URL fetch takes, and refuses the others without quoting them", async () => {
    expect(() => NetworkEndpoint.assertFetchable("https://node.example/v1/secret?key=secret")).not.toThrow()
    const refused = {
      "https://someone:secret@node.example/v1": "node.example: its URL holds a user or a password, which an HTTP request cannot carry",
      "https://secret@node.example/v1": "node.example: its URL holds a user or a password, which an HTTP request cannot carry",
      "not a url/secret": `${NetworkEndpoint.InvalidUrlDescription}: it cannot be dialled`
    }
    for (const [url, message] of Object.entries(refused)) {
      expect(() => NetworkEndpoint.assertFetchable(url)).toThrow(new Error(message))
      await expect(fetch(url)).rejects.toThrow("secret")
    }
  })

  it("describes an unparsable URL without echoing it", () => {
    expect(NetworkEndpoint.describeUrl("not a url/secret")).toBe(NetworkEndpoint.InvalidUrlDescription)
  })
})
