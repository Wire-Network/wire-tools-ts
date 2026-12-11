import { BindConfigProvider, toURL } from "@wireio/cluster-tool"
import { ChainInspector, InterfaceResolver } from "@wireio/explorer-shared"
import { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainInspectorSVM } from "@wireio/explorer-shared/inspectors/svm"
import { ChainInspectorWIRE } from "@wireio/explorer-shared/inspectors/wire"
import { ChainKind } from "@wireio/opp-typescript-models"

describe("ChainInspector.create", () => {
  let anvilUrl: string, solanaUrl: string, wireUrl: string

  beforeAll(async () => {
    anvilUrl = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil))
    solanaUrl = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultSolanaRpc))
    wireUrl = toURL(await BindConfigProvider.findAvailable(BindConfigProvider.DefaultBiosHttp))
  })

  it.each([
    ["EVM", ChainKind.EVM, () => anvilUrl, ChainInspectorEVM],
    ["SVM", ChainKind.SVM, () => solanaUrl, ChainInspectorSVM],
    ["WIRE", ChainKind.WIRE, () => wireUrl, ChainInspectorWIRE]
  ])("creates the %s backend, sharing the caller's resolver", (_name, chain, endpoint, backend) => {
    const interfaces = new InterfaceResolver(),
      inspector = ChainInspector.create(chain, { endpoint: endpoint(), interfaces })
    expect(inspector).toBeInstanceOf(backend)
    expect(inspector.chain).toBe(chain)
    expect(inspector.interfaces).toBe(interfaces)
    inspector.close()
  })

  it("refuses a chain kind it has no backend for", () => {
    expect(() =>
      ChainInspector.create(ChainKind.UNKNOWN, { endpoint: wireUrl, interfaces: new InterfaceResolver() })
    ).toThrow(/no inspector for chain kind UNKNOWN/)
  })

  it("names its defaults", () => {
    expect(ChainInspector.DefaultPollIntervalMs).toBe(2_000)
    expect(ChainInspector.DefaultStateLimit).toBe(20)
  })
})
