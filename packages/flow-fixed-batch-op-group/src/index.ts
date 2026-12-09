import { FlowCLI } from "@wireio/cluster-tool"
import { FixedBatchOpGroupScenario } from "./FixedBatchOpGroupScenario.js"

/** Run the fixed-batch-op-group flow as an executable — exit code = report success. */
async function main(): Promise<void> {
  const report = await FlowCLI.create(FixedBatchOpGroupScenario).run()
  process.exit(report.succeeded ? 0 : 1)
}

void main()
