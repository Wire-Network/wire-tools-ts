"use strict";
const {createHash} = require("node:crypto");
const {createReadStream} = require("node:fs");
const {
  ClusterBuildPhase, Constants, EthereumFundingTool, FlowCLI, FlowScenario, ProtocolTiming, Report,
  SolanaFundingTool, SolanaLiqSyndicationTool, Steps, SyndicationScenario, SyndicationUserSteps,
  WireState, verifyStep
} = require("@wireio/cluster-tool");
const {SlugName} = require("@wireio/sdk-core");
const C = require("./constants.js");
const {runRoutedReturns} = require("./eth-to-sol.js");
const {runSolOriginOrders} = require("./sol-to-eth.js");
const {planFundFastExitPool,planInitializeSolanaFastExitPool} = require("./steps/index.js");

class LIQSwapOrdersScenario extends FlowScenario {
  name = "flow-liq-swap-orders";
  description = "Execute two order-authorized swaps in each direction through the live Ethereum and Solana relays";
  defaults = {
    enableMockLiqPools: true,
    epochDurationSec: 60,
    producerCount: 3,
    batchOperatorCount: 3,
    underwriterCount: 0
  };

  plan(cluster) {
    const {Actor} = Report;
    const write = SyndicationScenario.WriteOptions;
    const outpost = {...SyndicationScenario.OutpostOptions,timeoutMs:180_000};
    ClusterBuildPhase.create(cluster,"SwapWalletSetup","Prepare and link both external wallets").push(
      verifyStep(Actor.User,"record-relay-binary","Record the nodeop binary shared by both relay directions",
        async ctx => {
          const hash = createHash("sha256");
          for await (const chunk of createReadStream(ctx.config.executables.nodeop)) hash.update(chunk);
          console.log(`nodeop SHA-256: ${hash.digest("hex")}`);
        }),
      SolanaLiqSyndicationTool.planSetLiqTokenAddress(Actor.SolanaOutpost,"map-liqsol","Bind liqSOL",
        outpost,BigInt(SlugName.from(C.LIQTokenCodename))),
      SolanaFundingTool.planKeypairAirdrop(Actor.User,"fund-sol-swap-wallet","Fund the SOL test wallet",
        outpost,C.UserKeypairName,C.UserFloorLamports),
      SolanaLiqSyndicationTool.planDepositForLiqsol(Actor.User,"mint-sol-test-liquidity","Mint SOL liquidity for the test",
        outpost,C.UserKeypairName,C.DepositLamports),
      SolanaLiqSyndicationTool.planSetWireState(Actor.SolanaOutpost,"enter-launching","Enter Launching",
        outpost,WireState.launching),
      SolanaLiqSyndicationTool.planSetWireState(Actor.SolanaOutpost,"enter-post-launch","Enter PostLaunch",
        outpost,WireState.postLaunch),
      Steps.account.planCreateKeyed(Actor.User,"create-swap-holder","Create the WIRE holder",
        write,C.UserAccount,Constants.DEV_K1_PUBLIC_KEY),
      SyndicationUserSteps.planLinkSolanaKey(Actor.User,"link-swap-sol","Link the Solana wallet",
        write,C.UserAccount,C.UserKeypairName),
      EthereumFundingTool.planCreateWallet(Actor.User,"create-swap-eth-wallet","Create the Ethereum wallet",
        write,C.EthereumWalletName,C.UserAccount),
      EthereumFundingTool.planSetBalance(Actor.User,"fund-swap-eth-wallet","Fund the Ethereum test wallet",
        outpost,C.EthereumWalletName,3_000_000_000_000_000_000n),
      SyndicationUserSteps.planLinkEthereumKey(Actor.User,"link-swap-eth","Link the Ethereum wallet",
        write,C.UserAccount,C.EthereumWalletName)
    );
    // Real SOL syndications establish recorded outpost principal for the later SOL returns.
    ClusterBuildPhase.create(cluster,"EthereumFastExitLiquidity","Fund the actual Ethereum fast exit pool").push(
      EthereumFundingTool.planCreateWallet(Actor.User,"create-fast-exit-provider","Create the pool liquidity provider",
        write,C.FastExitPoolWalletName),
      EthereumFundingTool.planSetBalance(Actor.User,"fund-fast-exit-provider","Fund the pool liquidity provider",
        outpost,C.FastExitPoolWalletName,C.FastExitPoolFundingWei+C.EthereumExecutorGasWei),
      planFundFastExitPool(Actor.User,"join-fast-exit-pool","Join the actual liqETH fast exit pool",outpost)
    );
    ClusterBuildPhase.create(cluster,"SolanaFastExitLiquidity","Fund the actual Solana acquisition pool").push(
      planInitializeSolanaFastExitPool(Actor.User,"initialize-solana-fast-exit-pool",
        "Fund the native SOL pool used by on-chain origin route selection",outpost)
    );
    ClusterBuildPhase.create(cluster,"SolToEthOrders","Two Solana-origin swap orders").push(
      verifyStep(Actor.User,"sol-to-eth-orders","Verify signed approvals, stalled-order retry and ETH settlement",
        runSolOriginOrders,ProtocolTiming.pollStepOptions(C.ScenarioBudgetMs))
    );
    ClusterBuildPhase.create(cluster,"EthToSolOrders","Two Ethereum-origin swap orders").push(
      verifyStep(Actor.User,"eth-to-sol-orders","Verify signed approvals, actual OPP returns and SOL settlement",
        runRoutedReturns,ProtocolTiming.pollStepOptions(C.ScenarioBudgetMs))
    );
  }
}

FlowCLI.create(LIQSwapOrdersScenario).run().then(report => process.exit(report.succeeded ? 0 : 1));
