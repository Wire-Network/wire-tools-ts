import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"
import { ethers } from "ethers"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { EthereumWallet } from "@wireio/cluster-tool/clients/ethereum"
import {
  ClusterBuildContext,
  EthereumOutpostBootstrapper,
  OutputStore,
  outputKey,
  type ClusterBuildStep
} from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import {
  EthereumFundingTool,
  EthereumTokenCustodyTool
} from "@wireio/cluster-tool/tools/ethereum"
import { ethereumKeyPairFromWallet } from "@wireio/cluster-tool/utils"

/** `TokenCustody`, trimmed from wire-ethereum's hardhat artifact. */
const CustodyFixture = "tokenCustody.abi.json"
/** `MockFiatToken` and its proxy, trimmed the same way, with placeholder bytecode. */
const TokenFixture = "mockFiatToken.abi.json"
const ProxyFixture = "mockFiatTokenProxy.abi.json"

const CustodyAddress = "0x00000000000000000000000000000000000000B1"
const TokenAddress = "0x00000000000000000000000000000000000000b2"
const ImplementationAddress = "0x00000000000000000000000000000000000000B3"
const HolderWalletName = "holder"
const TokenCode = "USDCETH"
const Amount = 120_000_000n
const Refusal = "WIRE_RiskTierMismatch"
const { TOKEN_RISK_TIER_STRICT, TOKEN_RISK_TIER_ISSUER_RISK } =
  SysioContracts.SysioCustTokenRiskTier
const { TokenFunction, TokenContract } = EthereumTokenCustodyTool

const Token = outputKey<string>("token", "the custodied token")
const Implementation = outputKey<string>("implementation", "its implementation")
const StepArguments: [Report.Actor, string, string, ClusterBuildStep.Any["options"]] = [
  Report.Actor.EthereumOutpost,
  "step",
  "a step",
  {}
]

/** A hardhat artifact, as far as the tool reads it. */
interface ArtifactFixture {
  abi: ethers.InterfaceAbi
  bytecode?: string
}

function fixture(name: string): ArtifactFixture {
  return JSON.parse(
    Fs.readFileSync(Path.join(__dirname, "..", "..", "fixtures", name), "utf8")
  )
}

const custodyInterface = new ethers.Interface(fixture(CustodyFixture).abi),
  tokenInterface = new ethers.Interface(fixture(TokenFixture).abi),
  proxyArtifact = fixture(ProxyFixture)

describe("EthereumTokenCustodyTool", () => {
  let root: string
  let ethereumPath: string
  let dataPath: string
  const estimateGas = jest.fn()
  const sendTransaction = jest.fn()
  const wait = jest.fn()
  const call = jest.fn()

  function context(): ClusterBuildContext {
    const outputs = new OutputStore()
    outputs.set(Token, TokenAddress)
    outputs.set(Implementation, ImplementationAddress)
    return {
      config: { ethereumPath, dataPath },
      ethereum: { provider: { provider: null, call } },
      outputs
    } as unknown as ClusterBuildContext
  }

  const run = (step: ClusterBuildStep.Any, ctx = context()) =>
    step.runner(ctx, step.input, new AbortController().signal)

  /** The one transaction a runner sent. */
  function sent(): ethers.TransactionRequest {
    expect(sendTransaction).toHaveBeenCalledTimes(1)
    return sendTransaction.mock.calls[0][0]
  }

  function stage(subpath: string[], name: string, artifact: ArtifactFixture): void {
    const directory = Path.join(ethereumPath, "artifacts", "contracts", ...subpath)
    Fs.mkdirSync(directory, { recursive: true })
    Fs.writeFileSync(
      Path.join(directory, `${name}.json`),
      JSON.stringify(artifact)
    )
  }

  beforeAll(() => {
    root = Fs.mkdtempSync(Path.join(Os.tmpdir(), "eth-custody-"))
    ethereumPath = Path.join(root, "wire-ethereum")
    dataPath = Path.join(root, "data")
    ;[HolderWalletName, EthereumWallet.DeployerWalletName].forEach(name =>
      EthereumWallet.saveWallet(
        dataPath,
        name,
        ethereumKeyPairFromWallet(ethers.Wallet.createRandom())
      )
    )
    const { CustodyArtifactSubpath, CustodyContractName, TokenArtifactSubpath } =
      EthereumTokenCustodyTool
    stage(
      [...CustodyArtifactSubpath, `${CustodyContractName}.sol`],
      CustodyContractName,
      fixture(CustodyFixture)
    )
    stage(TokenArtifactSubpath, TokenContract.MockFiatToken, fixture(TokenFixture))
    stage(TokenArtifactSubpath, TokenContract.MockFiatTokenProxy, proxyArtifact)
    const deployments = Path.join(dataPath, "ethereum-deployments")
    Fs.mkdirSync(deployments, { recursive: true })
    Fs.writeFileSync(
      Path.join(deployments, EthereumOutpostBootstrapper.OutpostAddressesFile),
      JSON.stringify({ TokenCustody: CustodyAddress })
    )
  })

  afterAll(() => Fs.rmSync(root, { recursive: true, force: true }))

  beforeEach(() => {
    jest.resetAllMocks()
    estimateGas.mockResolvedValue(100_000n)
    wait.mockResolvedValue({ status: 1, contractAddress: TokenAddress })
    sendTransaction.mockResolvedValue({ wait })
    jest.spyOn(EthereumFundingTool, "signer").mockImplementation((_, name) =>
      Object.assign(Object.create(ethers.Wallet.prototype), {
        address: EthereumWallet.loadKeyPair(dataPath, name).address,
        provider: { getTransactionCount: async () => 0 },
        getAddress: async () => EthereumWallet.loadKeyPair(dataPath, name).address,
        estimateGas,
        sendTransaction
      })
    )
  })

  afterEach(() => jest.restoreAllMocks())

  it("deploys the implementation and records its address", async () => {
    const ctx = context()
    await run(
      EthereumTokenCustodyTool.planDeployTokenImplementation(
        ...StepArguments,
        Implementation
      ),
      ctx
    )
    expect(sent().data).toBe(fixture(TokenFixture).bytecode)
    expect(ctx.outputs.assert(Implementation)).toBe(TokenAddress)
  })

  it("deploys a proxy initialised to the deployer", async () => {
    await run(
      EthereumTokenCustodyTool.planDeployToken(
        ...StepArguments,
        Implementation,
        6,
        Token
      )
    )
    const [implementation, initialization] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["address", "bytes"],
      `0x${String(sent().data).slice(proxyArtifact.bytecode.length)}`
    )
    expect(implementation).toBe(ethers.getAddress(ImplementationAddress))
    expect(
      tokenInterface.decodeFunctionData(TokenFunction.initialize, initialization)
    ).toEqual(
      expect.arrayContaining([
        EthereumWallet.loadKeyPair(dataPath, EthereumWallet.DeployerWalletName)
          .address,
        6n
      ])
    )
  })

  it("fails a deployment whose receipt names no contract", async () => {
    wait.mockResolvedValue({ status: 1 })
    await expect(
      run(
        EthereumTokenCustodyTool.planDeployTokenImplementation(
          ...StepArguments,
          Implementation
        )
      )
    ).rejects.toThrow("has no address")
  })

  it("names the custodied token as the deploy owner", async () => {
    await run(
      EthereumTokenCustodyTool.planSetCustodyToken(
        ...StepArguments,
        Token,
        TokenCode
      )
    )
    expect(EthereumFundingTool.signer).toHaveBeenCalledWith(
      expect.anything(),
      EthereumWallet.DeployerWalletName
    )
    expect(sent().to).toBe(CustodyAddress)
    expect([
      ...custodyInterface.decodeFunctionData("setCustodyToken", String(sent().data))
    ]).toEqual([ethers.getAddress(TokenAddress), BigInt(SlugName.from(TokenCode))])
  })

  describe("token calls", () => {
    const holder = () =>
      EthereumWallet.loadKeyPair(dataPath, HolderWalletName).address
    const {
      planMint,
      planApprove,
      planSetPaused,
      planSetBlacklisted
    } = EthereumTokenCustodyTool

    it.each([
      [TokenFunction.mint, planMint(...StepArguments, Token, HolderWalletName, Amount), () => [holder(), Amount]],
      [TokenFunction.approve, planApprove(...StepArguments, Token, HolderWalletName, Amount), () => [CustodyAddress, Amount]],
      [TokenFunction.pause, planSetPaused(...StepArguments, Token, true), () => []],
      [TokenFunction.unpause, planSetPaused(...StepArguments, Token, false), () => []],
      [TokenFunction.blacklist, planSetBlacklisted(...StepArguments, Token, HolderWalletName, true), () => [holder()]],
      [TokenFunction.unBlacklist, planSetBlacklisted(...StepArguments, Token, HolderWalletName, false), () => [holder()]]
    ])("encodes %s", async (name, step: ClusterBuildStep.Any, args) => {
      await run(step)
      expect(sent().to).toBe(TokenAddress)
      expect([
        ...tokenInterface.decodeFunctionData(name, String(sent().data))
      ]).toEqual(args())
    })

    it("fails a reverted call", async () => {
      wait.mockResolvedValue({ status: 0 })
      await expect(
        run(planSetPaused(...StepArguments, Token, true))
      ).rejects.toThrow("reverted")
    })
  })

  describe("syndicate", () => {
    const plan = (refusal?: string) =>
      EthereumTokenCustodyTool.planSyndicate(
        ...StepArguments,
        HolderWalletName,
        Amount,
        1n,
        refusal ? TOKEN_RISK_TIER_STRICT : TOKEN_RISK_TIER_ISSUER_RISK,
        7n,
        refusal
      )
    const revert = (name: string) =>
      estimateGas.mockRejectedValue(
        ethers.makeError("execution reverted", "CALL_EXCEPTION", {
          action: "estimateGas",
          data: custodyInterface.getError(name).selector,
          reason: null,
          transaction: { to: CustodyAddress, data: "0x" },
          invocation: null,
          revert: null
        })
      )

    it("encodes the deposit with the depositor's compressed key", async () => {
      await run(plan())
      expect([
        ...custodyInterface.decodeFunctionData("syndicate", String(sent().data))
      ]).toEqual([
        Amount,
        EthereumFundingTool.compressedPubkey(context(), HolderWalletName),
        1n,
        BigInt(TOKEN_RISK_TIER_ISSUER_RISK),
        7n
      ])
    })

    it("passes when the deposit reverts as the step expects", async () => {
      revert(Refusal)
      await expect(run(plan(Refusal))).resolves.toBeUndefined()
      expect(sendTransaction).not.toHaveBeenCalled()
    })

    it.each([
      ["another refusal", Refusal, "WIRE_DepositsClosed"],
      ["an unexpected refusal", undefined, Refusal]
    ])("fails on %s", async (_, refusal, reverted) => {
      revert(reverted)
      await expect(run(plan(refusal))).rejects.toThrow(
        "Unexpected TokenCustody.syndicate failure"
      )
    })

    it("fails when a deposit that must be refused succeeds", async () => {
      await expect(run(plan(Refusal))).rejects.toThrow("unexpectedly succeeded")
    })

    it("names no revert for a failure that carries none", () => {
      expect(
        EthereumTokenCustodyTool.revertName(
          EthereumTokenCustodyTool.loadCustody(context(), null),
          new Error("offline")
        )
      ).toBeUndefined()
    })
  })

  it("pays a stored desyndication", async () => {
    await run(
      EthereumTokenCustodyTool.planPayPendingDesyndication(
        ...StepArguments,
        HolderWalletName,
        3n
      )
    )
    expect([
      ...custodyInterface.decodeFunctionData(
        "payPendingDesyndication",
        String(sent().data)
      )
    ]).toEqual([3n])
  })

  describe("reads", () => {
    it("addresses the vault by the deploy record", () => {
      expect(EthereumTokenCustodyTool.custodyAddress(context())).toBe(
        CustodyAddress
      )
    })

    it("reads the token balance", async () => {
      call.mockResolvedValue(
        tokenInterface.encodeFunctionResult("balanceOf", [Amount])
      )
      expect(
        await EthereumTokenCustodyTool.readTokenBalance(
          context(),
          Token,
          CustodyAddress
        )
      ).toBe(Amount)
    })

    it("reads the custody state by name", async () => {
      const [state] = custodyInterface.getFunction("custodyState").outputs
      call.mockResolvedValue(
        custodyInterface.encodeFunctionResult("custodyState", [
          state.components.map(({ name, type }) =>
            type === "address"
              ? TokenAddress
              : type === "bool"
                ? false
                : name === "liability"
                  ? Amount
                  : 0n
          )
        ])
      )
      const { liability, revision, incidentSequence } =
        await EthereumTokenCustodyTool.readState(context())
      expect([liability, revision, incidentSequence]).toEqual([Amount, 0n, 0n])
    })

    it("reads a desyndication by name", async () => {
      const { Pending } = EthereumTokenCustodyTool.DesyndicationState,
        { VaultFrozen } = EthereumTokenCustodyTool.DesyndicationReason
      call.mockResolvedValue(
        custodyInterface.encodeFunctionResult("desyndication", [
          [ethers.ZeroHash, TokenAddress, Amount, Pending, VaultFrozen, 1]
        ])
      )
      const desyndication = await EthereumTokenCustodyTool.readDesyndication(
        context(),
        1n
      )
      expect(desyndication.amount).toBe(Amount)
      expect(Number(desyndication.state)).toBe(Pending)
      expect(Number(desyndication.reason)).toBe(VaultFrozen)
    })

    it("fails when wire-ethereum is not compiled", () => {
      const ctx = context()
      Object.assign(ctx.config, { ethereumPath: Path.join(root, "absent") })
      expect(() =>
        EthereumTokenCustodyTool.loadToken(ctx, TokenAddress, null)
      ).toThrow("compile wire-ethereum first")
    })
  })
})
