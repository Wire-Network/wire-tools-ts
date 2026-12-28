"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {createRequire} = require("node:module");
const ct = require("@wireio/cluster-tool");
const {Asset, KeyType, Name, PrivateKey, Serializer, SysioContracts, createClassicSigner} = require("@wireio/sdk-core");
const C = require("./constants.js");
const {nextReturnId} = require("./returns.js");
const {join} = require("node:path");
const SOL = 1_000_000_000n;
const op = {commitment:"confirmed",maxRetries:5};
const text = s => Buffer.from(s);
const u64 = n => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u16 = n => { const b=Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const sig = s => createHash("sha256").update("global:"+s).digest().subarray(0,8);
const ro = (pubkey,isSigner=false) => ({pubkey,isSigner,isWritable:false});
const rw = (pubkey,isSigner=false) => ({pubkey,isSigner,isWritable:true});

async function runRoutedReturns(ctx, signal) {
  const req = createRequire(join(ctx.config.solanaPath,"package.json"));
  const {PublicKey,Keypair,Transaction,TransactionInstruction,SystemProgram,LAMPORTS_PER_SOL,
    ComputeBudgetProgram,sendAndConfirmTransaction} = req("@solana/web3.js");
  const spl = req("@solana/spl-token");
  const {BorshAccountsCoder} = req("@coral-xyz/anchor");
  const coreIdl = req("./target/idl/liqsol_core.json");
  const accountCoder = new BorshAccountsCoder(coreIdl);
  const pda = (program,...seeds) => PublicKey.findProgramAddressSync(seeds.map(s => typeof s === "string" ? text(s) : s),program)[0];
  const inst = (programId,name,keys,...args) => new TransactionInstruction({programId,keys,data:Buffer.concat([sig(name),...args])});
  const ata = (owner,mint,token=spl.TOKEN_2022_PROGRAM_ID) => spl.getAssociatedTokenAddressSync(mint,owner,true,token);
  const get = (connection, address) => spl.getAccount(connection,address,"confirmed",spl.TOKEN_2022_PROGRAM_ID);
  const connection = ctx.solana.connection;
  const solanaPath = ctx.config.solanaPath;
  const user = ct.SolanaFundingTool.loadKeypair(ctx.config.dataPath,C.UserKeypairName);
  const payer = ct.SolanaFundingTool.createDeployerKeypair(ctx.config.dataPath);
  const other = Keypair.generate();
  const Outpost = ct.SolanaOutpostProgramTool;
  const core = Outpost.assertProgramId(solanaPath,"liqsol_core");
  const tokenProgram = Outpost.assertProgramId(solanaPath,"liqsol_token");
  const hook = Outpost.assertProgramId(solanaPath,"transfer_hook");
  const swap = Outpost.assertProgramId(solanaPath,"liq_swap");
  assert.ok((await connection.getAccountInfo(swap,"confirmed"))?.executable,"fixture liq-swap must be loaded at genesis");
  const mint = pda(tokenProgram,"liqsol_mint");
  const normal = ata(user.publicKey,mint);
  const sys = SystemProgram.programId;
  const t22 = spl.TOKEN_2022_PROGRAM_ID;
  const sourceSeed = "liqsol-swap";
  const source = await PublicKey.createWithSeed(user.publicKey,sourceSeed,t22);
  const atp = spl.ASSOCIATED_TOKEN_PROGRAM_ID;
  const distrib = pda(core,"distribution_state");
  const bucketAuth = pda(core,"liqsol_bucket");
  const bucket = ata(bucketAuth,mint);
  const record = token => pda(core,"user_record",token.toBuffer());
  const extras = pda(hook,"extra-account-metas",mint.toBuffer());
  const pool = pda(swap,"pool",user.publicKey.toBuffer());
  const vault = pda(swap,"native",pool.toBuffer());
  const lp = pda(swap,"lp_mint",pool.toBuffer());
  const poolLiq = ata(vault,mint);
  const delegate = pda(swap,"auto-conversion-delegate",user.publicKey.toBuffer());
  const feePayer = payer.publicKey;
  const preference = pda(core,"liq_payout_destination",user.publicKey.toBuffer(),mint.toBuffer());
  const conversionAuthority = pda(swap,"auto_conversion_authority");
  const rewards = token => [
    ro(core),rw(mint),rw(distrib),ro(bucketAuth),rw(bucket),rw(record(bucket)),
    rw(record(poolLiq)),rw(record(token)),ro(extras),ro(hook),ro(t22),ro(sys),ro(atp)
  ];
  const tx = async (instructions, ...signers) => sendAndConfirmTransaction(connection,
    new Transaction({feePayer}).add(
      ComputeBudgetProgram.setComputeUnitLimit({units:1000000}),
      ComputeBudgetProgram.requestHeapFrame({bytes:262144}),...instructions),
    [payer,...signers],op);
  const move = async (from,to,owner,amount) => spl.createTransferCheckedWithTransferHookInstruction(
    connection,from,mint,to,owner,amount,9,[],"confirmed",t22);
  const init = inst(swap,"initialize_pool",[
    ...rewards(normal),ro(mint),ro(t22),ro(sys),ro(atp),rw(user.publicKey,true),rw(pool),rw(vault),
    rw(poolLiq),rw(lp),rw(normal),rw(ata(user.publicKey,lp,spl.TOKEN_PROGRAM_ID)),ro(spl.TOKEN_PROGRAM_ID)
  ],u64(20n*SOL),u16(30),u16(45));
  await tx([SystemProgram.transfer({fromPubkey:feePayer,toPubkey:user.publicKey,lamports:25*LAMPORTS_PER_SOL}),init],user);
  // The swap pool keeps 1 SOL as its native pricing floor, in addition to rent.
  const availableNative = BigInt(await connection.getBalance(vault,"confirmed") -
    await connection.getMinimumBalanceForRentExemption(0)) - SOL;
  assert.ok(availableNative > 2n*SOL,"native reserve above the floor must cover both sales");
  const mintInfo = await spl.getMint(connection,mint,"confirmed",t22);
  const space = spl.getAccountLenForMint(mintInfo);
  await tx([
    SystemProgram.createAccountWithSeed({fromPubkey:feePayer,newAccountPubkey:source,basePubkey:user.publicKey,seed:sourceSeed,
      lamports:await connection.getMinimumBalanceForRentExemption(space),space,programId:t22}),
    spl.createInitializeAccount3Instruction(source,mint,user.publicKey,t22),
    inst(core,"register_user",[rw(user.publicKey,true),ro(source),rw(record(source)),
      rw(distrib),ro(bucketAuth),rw(bucket),ro(sys)]),
    inst(core,"set_payout_destination",[rw(user.publicKey,true),ro(mint),ro(source),ro(record(source)),rw(preference),ro(t22),ro(sys)]),
    spl.createApproveCheckedInstruction(source,mint,delegate,user.publicKey,3n*SOL,9,[],t22),
    spl.createApproveCheckedInstruction(normal,mint,other.publicKey,user.publicKey,SOL,9,[],t22)
  ],user);
  // A small actual token donation seeds the existing native/liqSOL pool.
  await tx([await move(normal,poolLiq,user.publicKey,SOL/10n)],user);
  const normalBefore = (await get(connection,normal)).amount;
  assert.ok(normalBefore >= SOL/10n,"normal account needs enough for unrelated delegate spend");
  assert.equal((await get(connection,source)).amount,0n);

  const first = await nextReturnId(ctx);
  const ids = [first,first+1n];
  const holder = C.UserAccount;
  const keeper = "swap.keep";
  const keeperKey = PrivateKey.generate(KeyType.K1);
  await ctx.wire.createAccount("sysio", keeper, keeperKey.toPublic().toString(), keeperKey.toPublic().toString());
  ctx.wire.addSigner(keeper, createClassicSigner(keeperKey));
  const balance = token => ct.WireSyndicationTool.readLiqBalance(ctx,holder,token);
  assert.equal(await balance("LIQETH"),0n,"the two swaps must use their actual ETH deposits");
  const startingSol = await balance(C.LIQTokenCodename);
  const auth = actor => [{actor,permission:"active"}];
  const call = (account,name,actor,data) =>
    ctx.wire.invokeTransaction([{account,name,authorization:auth(actor),data}]);
  const swapCall = (name,actor,data) => call("sysio.swap",name,actor,{holder,...data});
  // One-time WIRE onboarding. The dapp pays RAM for each proposed order.
  await call("sysio","setacctram","sysio",{account:holder,ram_bytes:8192});
  await call("sysio","setacctram","sysio",{account:keeper,ram_bytes:8192});
  await swapCall("allowswap",holder,{keeper});
  const deadline = String(Math.floor(Date.now()/1000) + C.OrderLifetimeSec);
  const orderTerms = {
    input:"0.500000000 LIQETH",
    min_return:`0.200000000 ${C.LIQTokenCodename}`,
    max_fee:"1000000",
    destination:{
      linked_key:user.publicKey.toBuffer().toString("hex"),
      token_account:source.toBuffer().toString("hex"),
      pool:pool.toBuffer().toString("hex"),
      terms_id:"00".repeat(32),
      min_native:"10000000",
      deadline
    }
  };
  const packed = object => Buffer.from(Serializer.encode({object}).array);
  const packedBytes = hex => Buffer.concat([Buffer.from([hex.length / 2]),Buffer.from(hex,"hex")]);
  const termsHash = (id, grantVersion) => {
    const {input,min_return,max_fee,destination} = orderTerms;
    return createHash("sha256").update(Buffer.concat([
      ...["sysio.swap",holder,keeper].map(account => packed(Name.from(account))),
      u64(grantVersion),u64(id),packed(Asset.from(input)),packed(Asset.from(min_return)),u64(max_fee),
      ...[destination.linked_key,destination.token_account,destination.pool,destination.terms_id].map(packedBytes),
      u64(destination.min_native),u64(destination.deadline)
    ])).digest("hex");
  };
  const orderIds = ["101","102"];
  const proposals = [];
  for (const id of [...orderIds,"103"]) {
    const result = await swapCall("proposeord",keeper,{keeper,id,...orderTerms});
    if (id !== "103") proposals.push(result.transaction_id);
  }
  const readOrders = async () => (await ctx.wire.getTableRows({
    account:"sysio.swap",scope:holder,table:"swaporders",limit:10
  })).rows;
  const orderAt = (rows,hash) => rows.find(row => row.destination.terms_id.toLowerCase() === hash);
  const proposed = await readOrders();
  const proposal = proposed.find(row => row.status === "proposed");
  assert.ok(proposal);
  const terms = orderIds.map(id => termsHash(id,proposal.grant_version));
  for (const hash of terms) assert.equal(orderAt(proposed,hash)?.status,"proposed","exact terms must be proposed");
  await swapCall("cancelorder",holder,{id:"103"});
  await assert.rejects(swapCall("execorder",keeper,{id:"103"}), /order is not pending/);
  await assert.rejects(swapCall("execorder",keeper,{id:"101"}), /order is not pending/);
  await assert.rejects(swapCall("onsrcorder",keeper,{
    id:"101",chain_code:"0",terms_id:terms[0],credited:"500000000",token_code:"0",source_key:""
  }), /invalid inline sender/);


  const wallet = C.EthereumWalletName;
  const eth = ct.EthereumFundingTool.signer(ctx,wallet);
  const publicKey = ct.EthereumFundingTool.compressedPubkey(ctx,wallet);
  const poolContract = ct.EthereumSyndicationTool.loadSyndicationPool(ctx,eth);
  const ethRequire = createRequire(join(ctx.config.ethereumPath,"package.json"));
  const {Contract} = ethRequire("ethers");
  const originArtifact = ethRequire("./artifacts/contracts/outpost/EthSwapOrigin.sol/EthSwapOrigin.json");
  const addresses = ct.EthereumSyndicationTool.readDeployAddresses(ctx,"outpost-addrs.json");
  const origin = new Contract(addresses.EthSwapOrigin,originArtifact.abi,eth);
  const sourceTransactions = [];
  const credits = [];
  const nativeValues = [600_000_000_000_000_000n,700_000_000_000_000_000n];
  const initialNonce = await eth.getNonce("pending");
  for (const [i,id] of orderIds.entries()) {
    const send = await origin.syndicateEthForSwap(
      publicKey,id,`0x${terms[i]}`,500_000_000n,deadline,
      {value:nativeValues[i]}
    );
    const mined = await send.wait();
    assert.equal(mined.status,1);
    assert.equal(mined.from.toLowerCase(),(await eth.getAddress()).toLowerCase());
    assert.equal(send.nonce,initialNonce+i,"exactly one Ethereum transaction per user order");
    const events = mined.logs.filter(log => log.address.toLowerCase() === String(poolContract.target).toLowerCase())
      .map(log => poolContract.interface.parseLog(log)).filter(event => event?.name === "Syndicated");
    assert.equal(events.length,1);
    const credited = BigInt(events[0].args.depotAmount);
    const initiated = mined.logs.filter(log => log.address.toLowerCase() === String(origin.target).toLowerCase())
      .map(log => origin.interface.parseLog(log)).filter(event => event?.name === "EthSwapInitiated");
    assert.equal(initiated.length,1);
    assert.equal(initiated[0].args.user.toLowerCase(),(await eth.getAddress()).toLowerCase());
    assert.equal(BigInt(initiated[0].args.credited),credited);
    assert.ok(credited >= 500_000_000n);
    credits.push(credited);
    sourceTransactions.push(mined.hash);
  }
  assert.equal(await eth.getNonce("pending"),initialNonce+2);
  const sourceChain = ct.Constants.ETHEREUM_CHAIN_CODENAME;
  const sourceToken = "LIQETH";
  const kind = SysioContracts.SysioSyndItemKind.SYNDICATION;
  const envelopes = new Set();
  for (const credited of credits) {
    const envelope = await ct.pollFor("ETH swap principal arrives in the normal syndication queue",() =>
      ct.WireSyndicationTool.readHeldEnvelope(ctx,sourceChain,sourceToken,kind,credited,publicKey.slice(2)),
      C.CirculationTimeoutMs,C.CirculationPollMs);
    envelopes.add(Number(envelope.epoch_index));
  }
  await ct.pollUntil("both Ethereum transactions approve the exact WIRE terms",async () => {
    const rows = await readOrders();
    return terms.every(hash => orderAt(rows,hash)?.status === "pending");
  },C.CirculationTimeoutMs,C.CirculationPollMs);
  for (const epoch of envelopes) {
    await ct.WireSyndicationTool.runResolveEnvelope(ctx,{
      kind:"WireSyndicationTool.ResolveEnvelopeInput",chainCode:sourceChain,tokenCode:sourceToken,epoch
    },signal);
  }
  await call("sysio.synd","crank",keeper,{limit:ct.SyndicationScenario.CrankLimit});
  const startingEth = credits.reduce((total,credit) => total+credit,0n);
  await ct.pollUntil("both real deposits are credited to the linked WIRE holder",
    async () => await balance("LIQETH") === startingEth,C.CirculationTimeoutMs,C.CirculationPollMs);

  await assert.rejects(call("sysio.liq","ordmove",keeper,{holder,id:"101"}),/invalid custodian/);
  await assert.rejects(call("sysio.synd","desyndorder",keeper,{holder,id:"101"}),/invalid inline sender/);
  const executes = [];
  for (const id of orderIds) {
    const result = await swapCall("execorder",keeper,{id});
    executes.push(result.transaction_id);
  }
  await assert.rejects(swapCall("execorder",keeper,{id:"101"}), /order is not pending/);
  assert.equal(await balance("LIQETH"),startingEth-SOL,"consume exactly the two approved inputs");
  assert.equal(await balance(C.LIQTokenCodename),startingSol,"return the purchased quantity only");
  console.log("ETH_ORIGIN_ORDER_PASS",JSON.stringify({
    orderIds,returns:ids.map(String),proposals,terms,sourceTransactions,executes,credits:credits.map(String),
    keeper,keeperPublicKey:keeperKey.toPublic().toString(),ethereumSender:await eth.getAddress(),
    originEnvelopeEpochs:[...envelopes]
  }));

  // Wait for the standard payouts before emitting either conversion. A
  // missing conversion must not hold or change the desyndication.
  const executedOrders = await readOrders();
  const expectedReturns = terms.map(hash => {
    const order = orderAt(executedOrders,hash);
    assert.equal(order?.status,"executed");
    const amount = BigInt(order.conversion_amount);
    assert.ok(amount > 0n);
    return amount;
  });
  const delivered = expectedReturns.reduce((sum,amount) => sum+amount,0n);
  await ct.pollUntil("both ordinary OPP returns reached the holder's preferred account",async () =>
    (await get(connection,source)).amount >= delivered,C.CirculationTimeoutMs,C.CirculationPollMs);
  assert.equal((await get(connection,source)).amount,delivered);
  const initialNative = await connection.getBalance(user.publicKey,"confirmed");
  const unrelated = await tx([await move(normal,poolLiq,other.publicKey,SOL/10n)],other);
  assert.equal((await get(connection,normal)).delegatedAmount,9n*SOL/10n);
  assert.equal((await get(connection,source)).delegatedAmount,3n*SOL);
  const order = hash => pda(core,"auto_conversion",Buffer.from(hash,"hex"));
  const readConversion = async hash => {
    const account = await connection.getAccountInfo(order(hash),"confirmed");
    return account && accountCoder.decode("AutoConversionOrder",account.data);
  };
  assert.equal(await readConversion(terms[0]),null);
  for (const id of orderIds) await swapCall("emitconv",keeper,{id});
  await ct.pollUntil("independent OPP messages open both conversion orders",async () =>
    (await Promise.all(terms.map(readConversion))).every(Boolean),C.CirculationTimeoutMs,C.CirculationPollMs);
  assert.deepEqual((await Promise.all(terms.map(readConversion))).map(order => BigInt(order.amount.toString())),
    expectedReturns);
  const originMinimum = 9_000_000n;
  const wireReduction = 333n;
  const destinationReduction = 444n;
  const updatedMin = originMinimum-wireReduction-destinationReduction;
  const reduction = 10_000_000n-originMinimum;
  // Unsent WIRE edits accumulate in one snapshot, independently of origin replay protection.
  for (const delta of [111n,wireReduction-111n]) {
    await swapCall("updateorder",holder,{id:orderIds[1],min_return_delta:"0",min_native_delta:String(delta)});
  }
  const amend = (hash, delta, cancelled = false) => inst(core,"update_auto_conversion",
    [ro(user.publicKey,true),rw(order(hash))],u64(delta),Buffer.from([Number(cancelled)]));
  await tx([amend(terms[1],destinationReduction)],user);
  for (const delta of [reduction/2n,reduction-reduction/2n]) {
    await (await origin.updateSwapOrder(publicKey,`0x${terms[1]}`,0n,delta,false)).wait();
  }
  await ct.pollUntil("post-return origin update is recorded on WIRE",async () =>
    BigInt(orderAt(await readOrders(),terms[1])?.source_revision ?? 0) === 2n,C.CirculationTimeoutMs,C.CirculationPollMs);
  assert.equal(BigInt(orderAt(await readOrders(),terms[1]).revision),1n);
  await swapCall("emitconv",keeper,{id:orderIds[1]});
  await ct.pollUntil("Solana receives the revised native floor",async () =>
    BigInt((await readConversion(terms[1]))?.minimum?.toString() ?? 0) === updatedMin,
    C.CirculationTimeoutMs,C.CirculationPollMs);
  assert.equal(BigInt((await readConversion(terms[1])).revision.toString()),1n);
  assert.equal(BigInt((await readConversion(terms[1])).wire_minimum.toString()),originMinimum-wireReduction);
  assert.equal((await get(connection,normal)).amount,normalBefore-SOL/10n);
  const sell = hash => inst(swap,"settle_auto_conversion",[
    ...rewards(source),rw(order(hash)),ro(conversionAuthority),ro(pool),rw(vault),rw(poolLiq),ro(lp),
    rw(user.publicKey),rw(source),ro(delegate)
  ]);
  const orderStatus = async hash => (await readConversion(hash)).filled;
  const statusBeforeMove = await orderStatus(terms[1]);
  await tx([await move(source,normal,user.publicKey,delivered)],user);
  await assert.rejects(tx([sell(terms[1])]), error =>
    /SpendUnavailable/.test([error.message,...(error.logs ?? [])].join("\n")));
  assert.equal(await orderStatus(terms[1]),statusBeforeMove);
  assert.equal((await get(connection,source)).amount,0n);
  await tx([await move(normal,source,user.publicKey,delivered)],user);

  const settleSignatures = [];
  for (const hash of [...terms].reverse()) {
    const beforeSale = await connection.getBalance(user.publicKey,"confirmed");
    settleSignatures.push(await tx([sell(hash)]));
    assert.equal(await orderStatus(hash),true,"order must be settled");
    const received = await connection.getBalance(user.publicKey,"confirmed") - beforeSale;
    assert.ok(BigInt(received) >= (hash === terms[1] ? updatedMin : BigInt(orderTerms.destination.min_native)),"SOL payout must meet signed minimum");
  }
  assert.equal((await get(connection,source)).amount,0n);
  assert.equal((await get(connection,normal)).delegatedAmount,9n*SOL/10n);
  assert.ok((await connection.getBalance(user.publicKey,"confirmed"))>initialNative);
  console.log("ROUTED_LIVE_PASS",JSON.stringify({ids:ids.map(String),delivered:delivered.toString(),unrelated,settleSignatures}));
}

module.exports = {runRoutedReturns};
