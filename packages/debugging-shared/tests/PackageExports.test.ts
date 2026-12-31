import { execFileSync } from "node:child_process"

// Jest maps both packages to source. Native ESM loads their built import
// targets and checks named imports against CommonJS dependencies.
it("loads the debugging and cluster codecs through their public ESM exports", () => {
  const imports = `
    import { decodeAttestation, parseJsonLogLine } from "@wireio/debugging-shared"
    import { ClusterConfigSchemaCodec, ExternalClusterConfigSchemaCodec } from "@wireio/cluster-tool-shared"
  `
  expect(() =>
    execFileSync(process.execPath, ["--input-type=module", "-e", imports], { cwd: __dirname, stdio: "pipe" })
  ).not.toThrow()
})
