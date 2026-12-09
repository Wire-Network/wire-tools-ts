import {
  maskSecretArgs,
  redactErrorSecrets,
  redactSecrets,
  RedactedMarker,
  secretArgValues
} from "@wireio/cluster-tool/utils/secretUtils"

/** A real `PrivateKey.toString()` shape — the exact thing that leaked. */
const PrivateKey = "PVT_K1_2rfZvwDVmNm1fxbboRuKL4WmRZibgM7wpNTfm1eHqojrLh7s8m"
const PublicKey = "PUB_K1_6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV"

describe("maskSecretArgs", () => {
  it("masks the value FOLLOWING --private-key, keeping the rest verbatim", () => {
    expect(
      maskSecretArgs([
        "/build/bin/clio",
        "wallet",
        "import",
        "-n",
        "default",
        "--private-key",
        PrivateKey
      ])
    ).toEqual([
      "/build/bin/clio",
      "wallet",
      "import",
      "-n",
      "default",
      "--private-key",
      RedactedMarker
    ])
  })

  it("masks the value following --password", () => {
    const masked = maskSecretArgs([
      "/build/bin/clio",
      "wallet",
      "unlock",
      "--password",
      "PW5KQwrpb..."
    ])
    expect(masked.at(-1)).toBe(RedactedMarker)
    expect(masked).toContain("--password")
  })

  it("masks an INLINE KEY: spec while preserving the public key before it", () => {
    const [, spec] = maskSecretArgs([
      "/build/bin/nodeop",
      `--signature-provider=${PublicKey}=KEY:${PrivateKey}`
    ])
    expect(spec).toBe(`--signature-provider=${PublicKey}=KEY:${RedactedMarker}`)
    expect(spec).not.toContain(PrivateKey)
  })

  it("leaves a command with no secret completely untouched", () => {
    const argv = ["/build/bin/clio", "-u", "http://127.0.0.1:8888", "get", "info"]
    expect(maskSecretArgs(argv)).toEqual(argv)
  })

  it("never mutates the input array", () => {
    const argv = ["/build/bin/clio", "--private-key", PrivateKey]
    const copy = [...argv]
    maskSecretArgs(argv)
    expect(argv).toEqual(copy)
  })

  it("does NOT treat a bare leading arg as a secret (index 0 is the executable)", () => {
    // A binary path that happens to sit after nothing must survive.
    expect(maskSecretArgs(["--private-key"])).toEqual(["--private-key"])
  })

  it("masks EVERY occurrence when a secret appears more than once", () => {
    const masked = maskSecretArgs([
      "/build/bin/nodeop",
      `--signature-provider=${PublicKey}=KEY:${PrivateKey}`,
      "--private-key",
      PrivateKey
    ])
    expect(masked.join(" ")).not.toContain(PrivateKey)
  })
})

describe("secretArgValues", () => {
  it("reads the value after each secret flag and each inline KEY: spec's key", () => {
    expect(
      secretArgValues([
        "/build/bin/clio",
        "wallet",
        "import",
        "--private-key",
        PrivateKey,
        `--signature-provider=${PublicKey}=KEY:PVT_K1_inline`,
        "--password",
        "PW5secret"
      ])
    ).toEqual([PrivateKey, "PVT_K1_inline", "PW5secret"])
  })

  it("reads nothing from a command with no secret", () => {
    expect(secretArgValues(["/build/bin/clio", "get", "info"])).toEqual([])
  })
})

describe("redactSecrets", () => {
  it("replaces every occurrence of each secret, leaving the rest verbatim", () => {
    expect(
      redactSecrets(`Command failed: clio --private-key ${PrivateKey}\nbad key ${PrivateKey}`, [
        PrivateKey
      ])
    ).toBe(
      `Command failed: clio --private-key ${RedactedMarker}\nbad key ${RedactedMarker}`
    )
  })

  it("returns text with no secret unchanged", () => {
    expect(redactSecrets("plain output", [PrivateKey])).toBe("plain output")
  })
})

describe("redactErrorSecrets", () => {
  it("redacts the message, stack, command and streams in place, keeping the error and its other members", () => {
    const error = Object.assign(new Error(`Command failed: clio --private-key ${PrivateKey}`), {
        cmd: `clio --private-key ${PrivateKey}`,
        stdout: `stdout ${PrivateKey}`,
        stderr: `stderr ${PrivateKey}`,
        code: 1
      }),
      redacted = redactErrorSecrets(error, [PrivateKey])
    expect(redacted).toBe(error)
    ;[redacted.message, redacted.stack, redacted.cmd, redacted.stdout, redacted.stderr].forEach(
      text => {
        expect(text).not.toContain(PrivateKey)
        expect(text).toContain(RedactedMarker)
      }
    )
    expect(redacted.code).toBe(1)
  })

  it("returns a non-object or a secret-free call unchanged", () => {
    const error = new Error(`clio --private-key ${PrivateKey}`)
    expect(redactErrorSecrets("text", [PrivateKey])).toBe("text")
    expect(redactErrorSecrets(error, []).message).toContain(PrivateKey)
  })
})
