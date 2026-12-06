import Path from "node:path"

import {
  applyChainSelectionArgs,
  applyClusterArgs,
  ClusterPathEnvironmentVariable,
  ExplorerUsageError,
  PlatformChainNames,
  toChainSelection,
  toClusterPath
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("ClusterArgs", () => {
  it("registers -d / --cluster-path and a repeatable --chain of the cluster's chains", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyChainSelectionArgs(applyClusterArgs(argv))).toBe(argv)
    expect(options.get("cluster-path")).toMatchObject({ alias: "d", type: "string" })
    expect(options.get("chain")).toMatchObject({ type: "string", array: true, choices: ["EVM", "SVM", "WIRE"] })
    expect(PlatformChainNames).toEqual(["EVM", "SVM", "WIRE"])
  })

  describe("toClusterPath", () => {
    it("resolves the flag, else the environment variable", () => {
      expect(toClusterPath({ clusterPath: "relative/cluster" }, {})).toBe(Path.resolve("relative/cluster"))
      expect(toClusterPath({}, { [ClusterPathEnvironmentVariable]: "/tmp/from-env" })).toBe("/tmp/from-env")
      expect(toClusterPath({ clusterPath: "/tmp/flag" }, { [ClusterPathEnvironmentVariable]: "/tmp/from-env" })).toBe(
        "/tmp/flag"
      )
    })

    it("is a usage error when neither names a cluster", () => {
      expect(() => toClusterPath({}, {})).toThrow(ExplorerUsageError)
      expect(() => toClusterPath({}, { [ClusterPathEnvironmentVariable]: "" })).toThrow(/-d <cluster-path>/)
    })
  })

  describe("toChainSelection", () => {
    it("selects every chain when none is named", () => {
      expect(toChainSelection({})).toEqual([ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE])
    })

    it("selects the named chains in the registry's order", () => {
      expect(toChainSelection({ chain: ["WIRE", "EVM"] })).toEqual([ChainKind.EVM, ChainKind.WIRE])
    })
  })
})
