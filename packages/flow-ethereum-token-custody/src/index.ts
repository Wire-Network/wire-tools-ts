import { FlowCLI } from "@wireio/cluster-tool"
import { EthereumTokenCustodyScenario } from "./EthereumTokenCustodyScenario.js"

async function main(): Promise<void> {
  const report = await FlowCLI.create(EthereumTokenCustodyScenario).run()
  process.exit(report.succeeded ? 0 : 1)
}

void main()
