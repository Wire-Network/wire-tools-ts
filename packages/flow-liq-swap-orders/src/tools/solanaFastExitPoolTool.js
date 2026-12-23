"use strict";
const {createRequire} = require("node:module");
const {join} = require("node:path");
const {SolanaFundingTool,SolanaOutpostProgramTool} = require("@wireio/cluster-tool");
const C = require("../constants.js");

/** Resolve the actual fast pool and its canonical reward accounts from the selected build. */
function createSolanaFastExitPoolAccounts(ctx,user) {
  const source = createRequire(join(ctx.config.solanaPath,"package.json")),
    web3 = source("@solana/web3.js"), spl = source("@solana/spl-token"),
    anchor = source("@coral-xyz/anchor"),
    authority = SolanaFundingTool.createDeployerKeypair(ctx.config.dataPath),
    programId = name => SolanaOutpostProgramTool.assertProgramId(ctx.config.solanaPath,name),
    core = programId("liqsol_core"), hook = programId("transfer_hook"),
    mintProgram = programId("liqsol_token"), swap = programId("liq_swap"),
    pda = (program,...seeds) => web3.PublicKey.findProgramAddressSync(
      seeds.map(seed => typeof seed === "string" ? Buffer.from(seed) : seed.toBuffer()),program)[0],
    ata = (owner,mint,token=spl.TOKEN_2022_PROGRAM_ID) =>
      spl.getAssociatedTokenAddressSync(mint,owner,true,token),
    mint = pda(mintProgram,"liqsol_mint"), pool = pda(swap,"pool",authority.publicKey),
    vault = pda(swap,"native",pool), poolLiq = ata(vault,mint),
    lp = pda(swap,"lp_mint",pool), bucketAuthority = pda(core,"liqsol_bucket"),
    bucket = ata(bucketAuthority,mint), userLiq = ata(user,mint),
    record = token => pda(core,"user_record",token),
    rewards = {
      core,liqsolMint:mint,distributionState:pda(core,"distribution_state"),bucketAuthority,bucket,
      bucketRecord:record(bucket),poolRecord:record(poolLiq),userRecord:record(userLiq),
      extraMetas:pda(hook,"extra-account-metas",mint),hookProgram:hook,
      liqTokenProgram:spl.TOKEN_2022_PROGRAM_ID,systemProgram:web3.SystemProgram.programId,
      associatedTokenProgram:spl.ASSOCIATED_TOKEN_PROGRAM_ID
    },
    custody = {
      rewards,liqsolMint:mint,liqTokenProgram:spl.TOKEN_2022_PROGRAM_ID,
      systemProgram:web3.SystemProgram.programId,associatedTokenProgram:spl.ASSOCIATED_TOKEN_PROGRAM_ID,
      pool,nativeVault:vault,poolLiq,user,userLiq
    },
    provider = new anchor.AnchorProvider(ctx.solana.connection,new anchor.Wallet(authority),
      {commitment:"confirmed"}),
    program = new anchor.Program(source("./target/idl/liq_swap.json"),provider);
  return {authority,program,anchor,web3,spl,pda,ata,core,mintProgram,mint,pool,vault,poolLiq,lp,rewards,custody};
}

/** Build only: the contract recomputes both route quotes when the customer transaction executes. */
async function createNativeAcquisitionInstruction(ctx,user,budget,minimum,seed) {
  const a = createSolanaFastExitPoolAccounts(ctx,user),
    {program,anchor,web3,pda,core,mintProgram,vault} = a,
    ephemeralStake = await web3.PublicKey.createWithSeed(vault,`ephemeral_${seed}`,web3.StakeProgram.programId),
    userEphemeralStake = await web3.PublicKey.createWithSeed(user,`ephemeral_${seed}`,web3.StakeProgram.programId),
    deadline = await ctx.solana.connection.getSlot("confirmed") + C.SolanaAcquisitionDeadlineSlots;
  return program.methods.acquireNativeLiq(new anchor.BN(budget.toString()),new anchor.BN(minimum.toString()),
    new anchor.BN(deadline),seed).accountsStrict({
      swap:{
        operation:{custody:a.custody,lpMint:a.lp},
        conversion:{
          depositAuthority:pda(core,"deposit_authority"),liqsolProgram:mintProgram,
          payRateHistory:pda(core,"pay_rate_history"),stakeProgram:web3.StakeProgram.programId,
          mintAuthority:pda(mintProgram,"mint_authority"),reservePool:pda(core,"reserve_pool"),
          stakeVault:pda(core,"vault"),ephemeralStake,controllerState:pda(core,"stake_controller"),
          globalConfig:pda(core,"global_config"),payoutState:pda(core,"payout_state"),
          instructionsSysvar:web3.SYSVAR_INSTRUCTIONS_PUBKEY,clock:web3.SYSVAR_CLOCK_PUBKEY,
          stakeHistory:web3.SYSVAR_STAKE_HISTORY_PUBKEY,rent:web3.SYSVAR_RENT_PUBKEY
        }
      },userEphemeralStake
    }).instruction();
}
module.exports = {createSolanaFastExitPoolAccounts,createNativeAcquisitionInstruction};
