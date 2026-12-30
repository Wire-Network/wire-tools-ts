import "source-map-support/register"
import { FlowCLI } from "@wireio/cluster-tool"
import { AccountCreationFreezeScenario } from "./AccountCreationFreezeScenario.js"

/** Run the account-creation freeze flow as an executable — exit code = report success. */
async function main(): Promise<void> {
  const report = await FlowCLI.create(AccountCreationFreezeScenario).run()
  process.exit(report.succeeded ? 0 : 1)
}

void main()
