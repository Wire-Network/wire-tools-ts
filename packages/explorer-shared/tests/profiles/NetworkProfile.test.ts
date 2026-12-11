import { NetworkProfilesDocumentCodec, NetworkProfileSchema } from "@wireio/explorer-shared"

const Profile = {
  description: "bdj5 on Hoodi",
  ethereum: {
    chainId: 560048,
    rpc: { url: "https://ethereum-hoodi-rpc.publicnode.com" },
    beacon: [{ url: "https://lodestar.example" }, { env: "WEX_HOODI_BEACON" }],
    addressBook: "~/dev/testing/liqeth-addrs-hoodi-bdj5.json",
    deployBlock: 3_780_844,
    artifactsPath: "~/dev/wire-platform/wire-ethereum",
    labels: { "0x8950f8c02FC146068F05C795B6Bc313A90290800": "deployer" }
  }
}

describe("NetworkProfileSchema", () => {
  it("accepts a complete profile", () => {
    expect(NetworkProfileSchema.parse(Profile)).toEqual(Profile)
  })

  it("defaults beacon nodes and labels to none", () => {
    const { beacon: _beacon, labels: _labels, ...ethereum } = Profile.ethereum,
      parsed = NetworkProfileSchema.parse({ ethereum })
    expect(parsed.ethereum.beacon).toEqual([])
    expect(parsed.ethereum.labels).toEqual({})
  })

  it("refuses a label keyed by something other than an address, and unknown members", () => {
    expect(
      NetworkProfileSchema.safeParse({ ethereum: { ...Profile.ethereum, labels: { deployer: "0x8950" } } }).success
    ).toBe(false)
    expect(NetworkProfileSchema.safeParse({ ...Profile, extra: true }).success).toBe(false)
  })

  it("refuses a negative deploy block and a zero chain id", () => {
    expect(NetworkProfileSchema.safeParse({ ethereum: { ...Profile.ethereum, deployBlock: -1 } }).success).toBe(false)
    expect(NetworkProfileSchema.safeParse({ ethereum: { ...Profile.ethereum, chainId: 0 } }).success).toBe(false)
  })
})

describe("NetworkProfilesDocumentCodec", () => {
  it("round-trips a document", () => {
    const document = { networks: { "hoodi-bdj5": Profile } }
    expect(NetworkProfilesDocumentCodec.deserialize(NetworkProfilesDocumentCodec.serialize(document))).toEqual(document)
  })

  it("refuses a profile name that cannot be a directory name", () => {
    expect(() => NetworkProfilesDocumentCodec.deserialize(JSON.stringify({ networks: { "Hoodi/BDJ5": Profile } }))).toThrow()
  })
})
