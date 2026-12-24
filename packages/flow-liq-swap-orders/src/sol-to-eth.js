"use strict";
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {createRequire} = require("node:module");
const ct = require("@wireio/cluster-tool");
const {Asset, KeyType, Name, PrivateKey, Serializer, SysioContracts, createClassicSigner} = require("@wireio/sdk-core");
const C = require("./constants.js");
const {nextReturnId} = require("./returns.js");
const {join} = require("node:path");
const u64 = n => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(n));
  return bytes;
};
const packed = object => Buffer.from(Serializer.encode({object}).array);
const packedBytes = hex => Buffer.concat([Buffer.from([hex.length / 2]),Buffer.from(hex,"hex")]);
const syndForSwap = createHash("sha256").update("global:synd_for_swap").digest().subarray(0,8);
const {createNativeAcquisitionInstruction} = require("./tools/index.js");
const SolanaBudget = 1_350_000;
const wait = submitted => submitted.then(tx => tx.wait());
const time = [C.CirculationTimeoutMs, C.CirculationPollMs];

async function lookupTable(connection, payer, instructions, web3) {
  const {AddressLookupTableProgram,Transaction,sendAndConfirmTransaction} = web3;
  const slot = await connection.getSlot("finalized");
  const [create, address] = AddressLookupTableProgram.createLookupTable({
    authority:payer.publicKey,payer:payer.publicKey,recentSlot:slot
  });
  const accounts = [...new Map(
    instructions.flat().flatMap(ix => ix.keys).filter(meta => !meta.isSigner)
      .map(meta => [meta.pubkey.toBase58(), meta.pubkey])
  ).values()];
  await sendAndConfirmTransaction(connection,new Transaction().add(create),[payer],{commitment:"confirmed"});
  for (let offset=0; offset<accounts.length; offset+=20) {
    const extend = AddressLookupTableProgram.extendLookupTable({
      payer:payer.publicKey,authority:payer.publicKey,lookupTable:address,addresses:accounts.slice(offset,offset+20)
    });
    await sendAndConfirmTransaction(connection,new Transaction().add(extend),[payer],{commitment:"confirmed"});
  }
  return ct.pollFor("Solana address lookup table is active", async () => {
    const table = (await connection.getAddressLookupTable(address,{commitment:"confirmed"})).value;
    return table && await connection.getSlot("confirmed") > table.state.lastExtendedSlot ? table : undefined;
  },30_000,300);
}

async function runSolOriginOrders(ctx, signal) {
  const web3 = createRequire(join(ctx.config.solanaPath,"package.json"))("@solana/web3.js");
  const {ComputeBudgetProgram,TransactionInstruction,TransactionMessage,VersionedTransaction} = web3;
  const {Contract,Wallet} = createRequire(join(ctx.config.ethereumPath,"package.json"))("ethers");
  const holder = C.UserAccount;
  const keeper = "swap.solkeep";
  const keeperKey = PrivateKey.generate(KeyType.K1);
  await ctx.wire.createAccount("sysio",keeper,keeperKey.toPublic().toString(),keeperKey.toPublic().toString());
  ctx.wire.addSigner(keeper,createClassicSigner(keeperKey));
  const authorization = actor => [{actor,permission:"active"}];
  const call = (account,name,actor,data) =>
    ctx.wire.invokeTransaction([{account,name,authorization:authorization(actor),data}]);
  const order = (name,actor,data) => call("sysio.swap",name,actor,{holder,...data});

  // Both external wallets are linked. This WIRE grant and the destination
  // ERC-20 allowances are issued once, before either Solana transaction.
  await call("sysio","setacctram","sysio",{account:holder,ram_bytes:8192});
  await call("sysio","setacctram","sysio",{account:keeper,ram_bytes:8192});
  await order("allowswap",holder,{keeper});
  const connection = ctx.solana.connection;
  const userKey = ct.SolanaFundingTool.loadKeypair(ctx.config.dataPath,C.UserKeypairName);
  const payer = ct.SolanaFundingTool.createDeployerKeypair(ctx.config.dataPath);
  const sourceSigner = ct.solanaSignerFromKeypair?.(userKey) ?? {publicKey:userKey.publicKey};
  const walletName = C.EthereumWalletName;
  const receiver = ct.EthereumFundingTool.signer(ctx,walletName);
  const ethKey = ct.EthereumFundingTool.compressedPubkey(ctx,walletName);
  const receiverAddress = await receiver.getAddress();
  const provider = ctx.ethereum.provider;
  const executor = Wallet.createRandom().connect(provider);
  const other = Wallet.createRandom().connect(provider);
  await ctx.ethereum.setBalance(executor.address,C.EthereumExecutorGasWei);
  await ctx.ethereum.setBalance(other.address,1_000_000_000_000_000_000n);
  const pool = ct.EthereumSyndicationTool.loadSyndicationPool(ctx,receiver);
  const token = ct.EthereumSyndicationTool.loadLiqEthToken(ctx,receiver);
  const outpostAddresses = ct.EthereumSyndicationTool.readDeployAddresses(ctx,"outpost-addrs.json");
  const artifact = createRequire(join(ctx.config.ethereumPath,"package.json"))(
    "./artifacts/contracts/outpost/EthSwapSettlement.sol/EthSwapSettlement.json");
  const conversion = new Contract(outpostAddresses.EthSwapSettlement,artifact.abi,provider);
  const conversionAddress = await conversion.getAddress();
  const liqethAddresses = ct.EthereumSyndicationTool.readDeployAddresses(ctx,"liqeth-addrs.json");
  const fastExitArtifact = createRequire(join(ctx.config.ethereumPath,"package.json"))(
    "./artifacts/contracts/swap/LiqETHSplitParityPool.sol/LiqETHSplitParityPool.json");
  const fastExit = new Contract(liqethAddresses.LiqETHSplitParityPool,fastExitArtifact.abi,provider);
  assert.equal((await conversion.fastExitPool()).toLowerCase(),(await fastExit.getAddress()).toLowerCase(),
    "deployment must wire the canonical fast exit pool");
  const manager = ct.EthereumSyndicationTool.loadDepositManager(ctx,receiver);
  await wait(manager.deposit({value:500_000_000_000_000_000n}));
  const shopApproval = 100_000_000_000_000_000n;
  await wait(token.approve(conversionAddress,3_000_000_000_000_000_000n));
  await wait(token.approve(other.address,shopApproval));
  const startingLiqEth = await token.balanceOf(receiverAddress);

  const deadline = String(Math.floor(Date.now()/1000)+C.OrderLifetimeSec);
  const terms = {
    input:"0.500000000 LIQSOL",
    min_return:"0.200000000 LIQETH",
    // Quote the live EVM pair against a 1 LIQETH gross ceiling for this fixture.
    // The cap is still part of the terms approved by each Solana transaction.
    max_fee:await ct.WireSyndicationTool.readDesyndicationFee(ctx,"1.000000000 LIQETH"),
    destination:{linked_key:ethKey.slice(2),token_account:"",pool:"",terms_id:"00".repeat(32),
      min_native:"200000000",deadline}
  };
  const termsHash = (id, grantVersion) => {
    const d = terms.destination;
    return createHash("sha256").update(Buffer.concat([
      ...["sysio.swap",holder,keeper].map(name => packed(Name.from(name))),
      u64(grantVersion),u64(id),packed(Asset.from(terms.input)),packed(Asset.from(terms.min_return)),u64(terms.max_fee),
      ...[d.linked_key,d.token_account,d.pool,d.terms_id].map(packedBytes),u64(d.min_native),u64(d.deadline)
    ])).digest("hex");
  };
  const ids = ["201","202"];
  const revocationProbe = "203";
  const approvalIds = [...ids,revocationProbe];
  const proposals = [];
  for (const id of approvalIds) {
    const proposed = await order("proposeord",keeper,{keeper,id,...terms});
    if (ids.includes(id)) proposals.push(proposed.transaction_id);
  }
  const rows = async () => (await ctx.wire.getTableRows({account:"sysio.swap",scope:holder,table:"swaporders",limit:10})).rows;
  const proposedRows = (await rows()).filter(row => row.status === "proposed");
  assert.equal(proposedRows.length,approvalIds.length);
  const grantVersion = proposedRows[0].grant_version;
  const approvalHashes = approvalIds.map(id => termsHash(id,grantVersion));
  for (const hash of approvalHashes) {
    assert.ok(proposedRows.some(row => row.destination.terms_id.toLowerCase() === hash),
      "the Solana transaction must approve the exact declared terms and grant version");
  }
  const hashes = approvalHashes.slice(0,ids.length);
  const shortOrder = "204";
  const expiry = Math.floor(Date.now()/1000)+35;
  await order("authorder",holder,{id:shortOrder,...terms,destination:{...terms.destination,deadline:String(expiry)}});
  await assert.rejects(order("execorder",keeper,{id:ids[0]}),/order is not pending/);
  await assert.rejects(order("onsrcorder",keeper,{
    id:ids[0],chain_code:"0",terms_id:hashes[0],credited:"500000000",token_code:"0",source_key:""
  }),/invalid inline sender/);

  const syndication = ct.SolanaLiqSyndicationTool;
  const credits = [600_000_000n,700_000_000n,800_000_000n];
  const deposits = [1_200_000_000n,1_300_000_000n,1_400_000_000n];
  const originRevisionAddress = (program, hash) => web3.PublicKey.findProgramAddressSync(
    [Buffer.from("origin_conversion"),userKey.publicKey.toBuffer(),hash],program
  )[0];
  const instructions = [];
  for (const [i,id] of approvalIds.entries()) {
    const acquisition = await createNativeAcquisitionInstruction(ctx,userKey.publicKey,deposits[i],credits[i],910+i);
    const synd = (await syndication.syndTransaction(ctx,sourceSigner,credits[i])).instructions.at(-1);
    const hash = Buffer.from(approvalHashes[i],"hex");
    const approve = new TransactionInstruction({
      programId:synd.programId,
      keys:[
        ...synd.keys,
        {pubkey:web3.SystemProgram.programId,isSigner:false,isWritable:false},
        {pubkey:originRevisionAddress(synd.programId,hash),isSigner:false,isWritable:true}
      ],
      data:Buffer.concat([syndForSwap,u64(credits[i]),u64(id),hash])
    });
    instructions.push([acquisition,approve]);
  }
  const alt = await lookupTable(connection,payer,instructions,web3);
  const sources = [];
  const balance = code => ct.WireSyndicationTool.readLiqBalance(ctx,holder,code);
  const initialSol = await balance("LIQSOL");
  const initialEth = await balance("LIQETH");
  for (const [i,writes] of instructions.entries()) {
    const label = `SOL origin swap approval ${approvalIds[i]}`;
    await syndication.waitForEpochRewardsIdle(ctx,label);
    let signature;
    await syndication.submitWithEpochRewardsRetry(ctx,label,async () => {
      signal.throwIfAborted();
      const latest = await connection.getLatestBlockhash("confirmed");
      const message = new TransactionMessage({
        payerKey:userKey.publicKey,recentBlockhash:latest.blockhash,
        instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:SolanaBudget}),
          ComputeBudgetProgram.requestHeapFrame({bytes:C.SolanaAcquisitionHeapBytes}),...writes]
      }).compileToV0Message([alt]);
      assert.equal(message.header.numRequiredSignatures,1);
      const tx = new VersionedTransaction(message);
      tx.sign([userKey]);
      // Submit the exact bytes signed by the wallet. The fixture and the recording
      // client load separate web3.js instances, so submit via the raw RPC method.
      const submitted = await connection.sendRawTransaction(tx.serialize(),{
        preflightCommitment:"confirmed",maxRetries:5
      });
      const {value:{err}} = await connection.confirmTransaction({...latest,signature:submitted},"confirmed");
      assert.equal(err,null,`${label} transaction ${submitted} failed: ${JSON.stringify(err)}`);
      signature = submitted;
    });
    const mined = await ct.pollFor("the confirmed SOL swap transaction is queryable",() =>
      connection.getTransaction(signature,{commitment:"confirmed",maxSupportedTransactionVersion:0}),30_000,300);
    assert.ok(!mined.meta?.err);
    assert.equal(mined.transaction.signatures.length,1);
    assert.ok(mined.transaction.message.staticAccountKeys[0].equals(userKey.publicKey));
    sources.push(signature);
  }

  await ct.pollUntil("both SOL orders approved by finalized OPP",async () => {
    const current = await rows();
    return approvalHashes.every(hash => current.some(row => row.destination.terms_id.toLowerCase()===hash && row.status === "pending"));
  },...time);

  const chainCode = ct.Constants.SOLANA_CHAIN_CODENAME;
  const epochs = new Set();
  for (const credited of credits) {
    const envelope = await ct.pollFor("SOL swap deposit is held on WIRE", () =>
      ct.WireSyndicationTool.readHeldEnvelope(ctx,chainCode,"LIQSOL",SysioContracts.SysioSyndItemKind.SYNDICATION,
        credited,userKey.publicKey.toBuffer().toString("hex")), ...time);
    epochs.add(Number(envelope.epoch_index));
  }
  for (const epoch of epochs) {
    await ct.WireSyndicationTool.runResolveEnvelope(ctx,{
      kind:"WireSyndicationTool.ResolveEnvelopeInput",chainCode,tokenCode:"LIQSOL",epoch
    },signal);
  }
  await call("sysio.synd","crank",keeper,{limit:ct.SyndicationScenario.CrankLimit});
  const totalInput = credits.reduce((a,b)=>a+b,0n);
  await ct.pollUntil("both real SOL deposits were credited",async () => await balance("LIQSOL")===initialSol+totalInput,...time);

  console.log("SOL_ORIGIN_APPROVAL_PASS",JSON.stringify({
    ids,hashes,sources,proposals,feeCap:terms.max_fee,epochs:[...epochs]
  }));
  // Moving fungible LIQSOL out of the holder must leave the approved order pending.
  const buffer = "swap.buffer";
  await ctx.wire.createAccount("sysio",buffer,ct.Constants.DEV_K1_PUBLIC_KEY,ct.Constants.DEV_K1_PUBLIC_KEY);
  const holding = await balance("LIQSOL");
  const quantity = Asset.fromUnits(holding, Asset.Symbol.fromParts("LIQSOL",9)).toString();
  await call("sysio.liq","transfer",holder,{from:holder,to:buffer,quantity,memo:"exercise insufficient balance"});
  await assert.rejects(order("execorder",keeper,{id:ids[0]}),/overdrawn balance/);
  assert.equal(await balance("LIQSOL"),0n);
  assert.ok((await rows()).some(row => row.destination.terms_id===hashes[0] && row.status === "pending"),
    "an approved order must survive an insufficient-balance retry");
  await call("sysio.liq","transfer",buffer,{from:buffer,to:holder,quantity,memo:"replenish the holder"});

  await ct.pollUntil("the deliberately short order's deadline passes",
    async () => Math.floor(Date.now()/1000) >= expiry+2,60_000,500);
  await assert.rejects(order("execorder",keeper,{id:shortOrder}),/swap order: expired/);

  const firstRequest = await nextReturnId(ctx);
  const returns = [firstRequest,firstRequest+1n];
  for (const id of returns) assert.equal(await pool.desyndicationsPaid(id),false);
  const beforeReturns = await provider.getBlockNumber();
  const executions = [];
  for (const id of ids) executions.push((await order("execorder",keeper,{id})).transaction_id);
  await assert.rejects(order("execorder",keeper,{id:ids[0]}),/order is not pending/);
  assert.equal(await balance("LIQSOL"),initialSol+totalInput-1_000_000_000n);
  assert.equal(await balance("LIQETH"),initialEth);

  await ct.pollUntil("both actual OPP returns paid liqETH",async () =>
    (await Promise.all(returns.map(id=>pool.desyndicationsPaid(id)))).every(Boolean),...time);
  const executedOrders = await rows();
  const expectedReturns = hashes.map(hash => {
    const row = executedOrders.find(entry => entry.destination.terms_id===hash);
    assert.equal(row?.status,"executed");
    const amount = BigInt(row.conversion_amount);
    assert.ok(amount > 0n);
    return amount;
  });
  const payouts = await pool.queryFilter(pool.filters.Desyndicated(receiverAddress),beforeReturns);
  for (const [index,id] of returns.entries()) {
    const matches = payouts.filter(event => event.args.requestId===id);
    assert.equal(matches.length,1,`ordinary return ${id} must pay exactly once`);
    assert.equal(matches[0].args.depotAmount,expectedReturns[index]);
  }
  assert.ok(await token.balanceOf(receiverAddress) > startingLiqEth,"normal custody returned liqETH");
  // Open the independent conversion, then interleave destination, WIRE and origin edits.
  const keys = hashes.map(hash=>`0x${hash}`);
  for (const key of keys) assert.equal((await conversion.autoConversions(key)).recipient, "0x" + "0".repeat(40));
  for (const id of ids) await order("emitconv",keeper,{id});
  await ct.pollUntil("the initial Ethereum conversion requests arrived",async () =>
    (await Promise.all(keys.map(key=>conversion.autoConversions(key))))
      .every(row=>row.recipient.toLowerCase()===receiverAddress.toLowerCase()),...time);
  const wireReduction = 333n;
  const destinationReduction = 444n;
  await wait(conversion.connect(receiver).updateEthSwapOrder(keys[0],destinationReduction,false));
  for (const delta of [111n,wireReduction-111n]) {
    await order("updateorder",holder,{id:ids[0],min_return_delta:"0",min_native_delta:String(delta)});
  }
  // Optional amendments are separate transactions; the initial swap still needed only one.
  const core = instructions[0][1].programId;
  const hash = Buffer.from(hashes[0],"hex");
  const revisionAccount = originRevisionAddress(core,hash);
  const [outboundBuffer] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from("outbound_message_buffer")],core);
  const updateDiscriminator = createHash("sha256").update("global:update_origin_conversion").digest().subarray(0,8);
  const originMinimum = 190_000_000n;
  const updatedMin = originMinimum-wireReduction-destinationReduction;
  const reduction = 200_000_000n-originMinimum;
  const update = delta => new TransactionInstruction({programId:core,keys:[
    {pubkey:userKey.publicKey,isSigner:true,isWritable:true},
    {pubkey:revisionAccount,isSigner:false,isWritable:true},
    {pubkey:outboundBuffer,isSigner:false,isWritable:true}
  ],data:Buffer.concat([updateDiscriminator,hash,u64(ids[0]),u64(0n),u64(delta),Buffer.from([0])])});
  // Two equal positive reductions are independent updates, not duplicate values.
  for (const delta of [reduction/2n,reduction-reduction/2n]) {
    await web3.sendAndConfirmTransaction(connection,new web3.Transaction().add(update(delta)),[userKey]);
  }
  await ct.pollUntil("Solana revision accepted on WIRE",async () =>
    (await rows()).some(row=>row.destination.terms_id===hashes[0] && BigInt(row.source_revision)===2n),...time);
  assert.equal(BigInt((await rows()).find(row=>row.destination.terms_id===hashes[0]).revision),1n);
  await order("emitconv",keeper,{id:ids[0]});
  await ct.pollUntil("the WIRE snapshot adds to the Ethereum wallet's reduction",async () =>
    (await conversion.autoConversions(keys[0])).minDepotEth===updatedMin,...time);
  const delivered = await Promise.all(keys.map(key=>conversion.autoConversions(key)));
  assert.equal(delivered[0].minDepotEth,updatedMin);
  assert.equal(delivered[0].revision,1n);
  assert.equal(delivered[0].wireMinDepotEth,originMinimum-wireReduction);
  assert.deepEqual(delivered.map(row => row.depotInput),expectedReturns);
  const conversionAllowance = await token.allowance(receiverAddress,conversionAddress);
  for (const row of delivered) {
    assert.ok(row.depotInput>0n);
    assert.equal(row.filled,false);
  }
  const otherUse = await wait(token.connect(other).transferFrom(receiverAddress,other.address,shopApproval));
  assert.equal(await token.allowance(receiverAddress,conversionAddress),conversionAllowance);
  assert.equal(await token.allowance(receiverAddress,other.address),0n);

  const nativeBefore = await provider.getBalance(receiverAddress,"pending");
  const poolNativeBefore = await provider.getBalance(await fastExit.getAddress(),"pending");
  const customerNonce = await provider.getTransactionCount(receiverAddress,"pending");
  let totalNativeWei = 0n;
  const fills = [];
  for (const i of [1,0]) {
    const mined = await wait(conversion.connect(executor).settleEthSwapOrder(keys[i],{
      gasLimit:C.EthereumSettlementGas
    }));
    assert.equal(mined.from.toLowerCase(),executor.address.toLowerCase());
    const filled = await conversion.autoConversions(keys[i]);
    assert.equal(filled.filled,true);
    const event = mined.logs.filter(log=>log.address.toLowerCase()===conversionAddress.toLowerCase())
      .map(log=>conversion.interface.parseLog(log)).find(log=>log?.name==="EthSwapFilled");
    assert.ok(event);
    const value = event.args.ethAmount;
    assert.ok(value >= delivered[i].minDepotEth*1_000_000_000n);
    totalNativeWei += value;
    assert.equal(event.args.recipient.toLowerCase(),receiverAddress.toLowerCase());
    fills.push({id:ids[i],requestId:String(returns[i]),transaction:mined.hash,wei:String(value),
      liqEthWei:String(event.args.liqEthAmount)});
  }
  // The third SOL approval was genuine and pending. Revoking the one-time
  // permission prevents it from spending without disturbing either completed swap.
  const heldBeforeRevocation = await balance("LIQSOL");
  await order("allowswap",holder,{keeper:""});
  await assert.rejects(order("execorder",keeper,{id:revocationProbe}),/grant revoked/);
  assert.equal(await balance("LIQSOL"),heldBeforeRevocation);

  const nativeAfter = await provider.getBalance(receiverAddress,"pending");
  assert.equal(nativeAfter-nativeBefore,totalNativeWei);
  assert.equal(poolNativeBefore-await provider.getBalance(await fastExit.getAddress(),"pending"),totalNativeWei,
    "the actual fast exit pool supplies every wei of native payout");
  assert.equal(await provider.getTransactionCount(receiverAddress,"pending"),customerNonce,
    "Ethereum settlement must not require a customer transaction");
  console.log("SOL_ORIGIN_SWAP_PASS",JSON.stringify({
    ids,returns:returns.map(String),hashes,proposals,sources:sources.slice(0,2),executions,fills,
    credited:credits.slice(0,2).map(String),revocationProbe:{id:revocationProbe,source:sources[2]},
    authorizedLiqEth:delivered.map(row=>String(row.depotInput)),epochs:[...epochs],
    originWallet:userKey.publicKey.toBase58(),recipient:receiverAddress,keeper,keeperKey:keeperKey.toPublic().toString(),
    executor:executor.address,fastExitPool:await fastExit.getAddress(),
    unrelatedAllowanceTransaction:otherUse.hash,totalNativeWei:String(nativeAfter-nativeBefore)
  }));
}
module.exports = {runSolOriginOrders};
