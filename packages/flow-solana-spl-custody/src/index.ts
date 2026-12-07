import { FlowCLI } from "@wireio/cluster-tool"
import { SolanaSplCustodyScenario } from "./SolanaSplCustodyScenario.js"

async function main(): Promise<void> {
  const report = await FlowCLI.create(SolanaSplCustodyScenario).run()
  process.exit(report.succeeded ? 0 : 1)
}

void main()
