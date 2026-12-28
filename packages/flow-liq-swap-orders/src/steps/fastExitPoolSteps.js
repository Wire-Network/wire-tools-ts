"use strict";
const {createRequire} = require("node:module");
const {join} = require("node:path");
const {ClusterBuildStep,EthereumFundingTool,EthereumSyndicationTool} = require("@wireio/cluster-tool");
const C = require("../constants.js");
const {createSolanaFastExitPoolAccounts} = require("../tools/index.js");

/** One real LP join, reported independently from swap execution. */
async function runFundFastExitPool(ctx,input,signal) {
  signal.throwIfAborted();
  const requireEthereum = createRequire(join(ctx.config.ethereumPath,"package.json"));
  const {Contract} = requireEthereum("ethers");
  const artifact = requireEthereum("./artifacts/contracts/swap/LiqETHSplitParityPool.sol/LiqETHSplitParityPool.json");
  const book = EthereumSyndicationTool.readDeployAddresses(ctx,"liqeth-addrs.json");
  const signer = EthereumFundingTool.signer(ctx,C.FastExitPoolWalletName);
  const pool = new Contract(book.LiqETHSplitParityPool,artifact.abi,signer);
  const deadline = Math.floor(Date.now()/1000)+C.FastExitFundingDeadlineSec;
  await (await pool.join(input.value,deadline,{value:input.value})).wait();
}

/** Fund the actual Ethereum fast exit pool with LP capital before either swap. */
function planFundFastExitPool(actor,name,description,options) {
  return ClusterBuildStep.create(actor,name,description,options,
    {kind:"FastExitPoolFunding",value:C.FastExitPoolFundingWei},runFundFastExitPool);
}
/** Initialize the real SOL/liqSOL pool in one independently reported LP transaction. */
async function runInitializeSolanaFastExitPool(ctx,input,signal) {
  signal.throwIfAborted();
  const {SolanaFundingTool} = require("@wireio/cluster-tool"),
    payer = SolanaFundingTool.createDeployerKeypair(ctx.config.dataPath),
    a = createSolanaFastExitPoolAccounts(ctx,payer.publicKey),
    {program,anchor,spl,ata,mint,lp,rewards,custody} = a;
  await program.methods.initializePool(new anchor.BN(input.value.toString()),
    C.SolanaFastExitFeeBps,C.SolanaFastExitPeakSurchargeBps).accountsStrict({
      rewards,liqsolMint:mint,liqTokenProgram:custody.liqTokenProgram,
      systemProgram:custody.systemProgram,associatedTokenProgram:custody.associatedTokenProgram,
      authority:payer.publicKey,pool:a.pool,nativeVault:a.vault,poolLiq:a.poolLiq,
      lpMint:lp,userLiq:custody.userLiq,userLp:ata(payer.publicKey,lp,spl.TOKEN_PROGRAM_ID),
      lpTokenProgram:spl.TOKEN_PROGRAM_ID
    }).preInstructions([
      a.web3.ComputeBudgetProgram.setComputeUnitLimit({units:C.SolanaPoolComputeUnits}),
      a.web3.ComputeBudgetProgram.requestHeapFrame({bytes:C.SolanaAcquisitionHeapBytes})
    ]).rpc();
}

/** Create the source acquisition pool without changing the production deployment scripts. */
function planInitializeSolanaFastExitPool(actor,name,description,options) {
  return ClusterBuildStep.create(actor,name,description,options,
    {kind:"SolanaFastExitPoolFunding",value:C.SolanaFastExitFundingLamports},runInitializeSolanaFastExitPool);
}
module.exports = {planFundFastExitPool,planInitializeSolanaFastExitPool};
