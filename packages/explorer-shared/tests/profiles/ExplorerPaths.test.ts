import Path from "node:path"

import { createExplorerPathsDefaultOptions, ExplorerPaths, type NetworkProfile } from "@wireio/explorer-shared"

const Home = "/home/tester"

describe("ExplorerPaths", () => {
  it("defaults to the process environment and home", () => {
    const { environment, homePath } = createExplorerPathsDefaultOptions()
    expect(environment).toBe(process.env)
    expect(homePath.length).toBeGreaterThan(0)
  })

  it("puts configuration under ~/.config/wex without $XDG_CONFIG_HOME", () => {
    expect(ExplorerPaths.configPath({ environment: {}, homePath: Home })).toBe("/home/tester/.config/wex")
  })

  it("puts configuration under $XDG_CONFIG_HOME/wex when set", () => {
    expect(ExplorerPaths.configPath({ environment: { XDG_CONFIG_HOME: "/xdg/config" }, homePath: Home })).toBe(
      "/xdg/config/wex"
    )
  })

  it("ignores an empty $XDG_CACHE_HOME", () => {
    expect(ExplorerPaths.cachePath({ environment: { XDG_CACHE_HOME: "" }, homePath: Home })).toBe("/home/tester/.cache/wex")
  })

  it("keeps each profile's cache in its own directory", () => {
    expect(ExplorerPaths.profileCachePath("hoodi-bdj5", { environment: { XDG_CACHE_HOME: "/xdg/cache" }, homePath: Home })).toBe(
      "/xdg/cache/wex/hoodi-bdj5"
    )
  })

  it.each([1, 560_048])("keeps what is read from chain %i in a directory of the profile's", chainId => {
    const network: NetworkProfile.Named = {
        name: "dev",
        profile: { ethereum: { chainId, rpc: { url: "https://rpc.example" }, beacon: [], addressBook: "/book.json", deployBlock: 0, labels: {} } }
      },
      options = { environment: { XDG_CACHE_HOME: "/xdg/cache" }, homePath: Home }
    expect(ExplorerPaths.networkCachePath(network, options)).toBe(`/xdg/cache/wex/dev/${chainId}`)
  })

  it("reads the profiles from networks.json in the configuration directory", () => {
    expect(ExplorerPaths.networksFile({ environment: {}, homePath: Home })).toBe("/home/tester/.config/wex/networks.json")
  })

  it("reads the profiles from $WEX_NETWORKS_FILE when set", () => {
    expect(ExplorerPaths.networksFile({ environment: { WEX_NETWORKS_FILE: "/etc/wex.json" }, homePath: Home })).toBe(
      "/etc/wex.json"
    )
  })

  describe("resolveDocumentPath", () => {
    const documentPath = "/home/tester/.config/wex",
      options = { homePath: Home }

    it("expands a leading ~ to the home directory", () => {
      expect(ExplorerPaths.resolveDocumentPath("~/dev/testing/book.json", documentPath, options)).toBe(
        "/home/tester/dev/testing/book.json"
      )
      expect(ExplorerPaths.resolveDocumentPath("~", documentPath, options)).toBe(Home)
    })

    it("takes a relative path from the document's directory", () => {
      expect(ExplorerPaths.resolveDocumentPath("books/hoodi.json", documentPath, options)).toBe(
        Path.join(documentPath, "books/hoodi.json")
      )
    })

    it("keeps an absolute path, and a ~ that is not a home prefix", () => {
      expect(ExplorerPaths.resolveDocumentPath("/data/book.json", documentPath, options)).toBe("/data/book.json")
      expect(ExplorerPaths.resolveDocumentPath("~other/book.json", documentPath, options)).toBe(
        Path.join(documentPath, "~other/book.json")
      )
    })
  })
})
