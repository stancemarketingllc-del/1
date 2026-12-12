'use strict';
/**
 * Owner-triggered, one-shot MAINNET acceptance for independently authorized
 * spot trading. NOT a maker/holder/volume loop.
 *
 * Uses actual bot QA-branch modules: RaydiumSwap, quoteCpmmExactInput,
 * prepareStandaloneJupiterOrder, Jupiter instruction/signed-order validation,
 * and both journal/receipt pipelines.
 * --self-test is deterministic and never loads a signer or sends a transaction.
 * --live makes at most ONE bounded buy and ONE closing sell.
 */
const path=require('path');
const fs=require('fs');
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {createRequire}=require('module');
const requireBot=createRequire(path.resolve(__dirname,'../bot/src/package.json'));
const SOL='So11111111111111111111111111111111111111112';
const RAY='4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R';
const CPMM_POOL='HcRKPTNnd6av9CUYAPmDZFvxFNdGQQXTxqa7ysYHG12o';
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const BUY_LAMPORTS=1000000n; // 0.001 SOL, immutable.
const MAX_BUY_DEBIT=6500000n; // rent and network fees included
const MAX_ROUTE_FEE=200000n;
const results={mode:process.argv[2]||'',sourceRevision:process.env.QA_BOT_SHA||'',test:'authorized-spot',events:[]};
const tick=()=>performance.now();
const elapsed=t=>Math.round((tick()-t)*100)/100;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const safe=e=>String(e?.message||e).replace(/https?:\/\/\S+/g,'[private URL redacted]').slice(0,170);
function log(event,details){const item={event,...details};results.events.push(item);console.log('AUTO_SPOT_QA '+JSON.stringify(item));}
function checkSigner(){
  const {Keypair}=requireBot('@solana/web3.js');
  const filename=process.env.QA_WALLET_BACKUP_PATH;
  if(!filename||!path.isAbsolute(filename))throw Error('OWNER_BACKUP_FILE_REQUIRED');
  const st=fs.lstatSync(filename);
  if(!st.isFile()||st.isSymbolicLink()||st.size>2000)throw Error('OWNER_BACKUP_FILE_INVALID');
  const values=JSON.parse(fs.readFileSync(filename,'utf8'));
  if(!Array.isArray(values)||values.length!==64||
     !values.every(x=>Number.isInteger(x)&&x>=0&&x<=255))throw Error('OWNER_BACKUP_FORMAT_INVALID');
  const key=Keypair.fromSecretKey(Uint8Array.from(values));values.fill(0);
  if(key.publicKey.toBase58()!==OWNER)throw Error('OWNER_BACKUP_ADDRESS_MISMATCH');
  return key;
}
const chooser=()=>require('../bot/src/autoSpotRoute.ts');
async function selfTest(){
  const {chooseAuthorizedSpotRoute:choose}=chooser();
  const {assertSpotVenueDispatch:bind}=require('../bot/src/spotVenueIntent.ts');
  const request={inputMint:SOL,outputMint:RAY,inputAmountBaseUnits:'1000000'};
  const now=Date.now();
  const quote=(venue,out,fee='20000')=>({
    venue,inputMint:SOL,outputMint:RAY,inputAmountBaseUnits:'1000000',
    expectedOutputBaseUnits:out,estimatedNativeFeeLamports:fee,observedAtMs:now,
  });
  let at=tick();
  const a=choose(request,[quote('raydium-direct','100000'),quote('jupiter','95000')],{nowMs:now});
  assert.equal(a.chosen,'raydium-direct');assert.equal(a.compared,true);
  log('ROUTE_DIRECT_BRANCH_PASS',{decision:a,decisionMs:elapsed(at)});
  at=tick();
  const b=choose(request,[quote('raydium-direct','100000'),quote('jupiter','115000')],{nowMs:now});
  assert.equal(b.chosen,'jupiter');assert.equal(b.compared,true);
  log('ROUTE_JUPITER_BRANCH_PASS',{decision:b,decisionMs:elapsed(at)});
  at=tick();
  const c=choose(request,[quote('jupiter','100000')],{nowMs:now});
  assert.equal(c.chosen,'jupiter');assert.equal(c.compared,false);
  log('JUPITER_ONLY_PASS',{decisionMs:elapsed(at)});
  const sellRequest={inputMint:RAY,outputMint:SOL,inputAmountBaseUnits:'900000'};
  const s=choose(sellRequest,[
    {venue:'raydium-direct',inputMint:RAY,outputMint:SOL,inputAmountBaseUnits:'900000',expectedOutputBaseUnits:'990000',estimatedNativeFeeLamports:'12000',observedAtMs:now},
    {venue:'jupiter',inputMint:RAY,outputMint:SOL,inputAmountBaseUnits:'900000',expectedOutputBaseUnits:'999000',estimatedNativeFeeLamports:'5000',observedAtMs:now}
  ],{nowMs:now});
  assert.equal(s.chosen,'jupiter');
  log('SELL_NET_SOL_COMPARISON_PASS',{decision:s});
  assert.throws(()=>choose(request,[{...quote('jupiter','100000'),observedAtMs:now-9000}],{nowMs:now}),/STALE/);
  assert.throws(()=>choose(request,[{...quote('jupiter','100000'),inputAmountBaseUnits:'2000000'}],{nowMs:now}),/STALE/);
  assert.throws(()=>choose(request,[],{nowMs:now}),/NO_EXECUTABLE/);
  log('STALE_MISMATCHED_EMPTY_ROUTES_REJECTED',{count:3});
  // Prove that the selected adapter and route payload cannot be crossed.
  const intent={inputMint:SOL,outputMint:RAY,inputAmountBaseUnits:'1000000',owner:OWNER};
  const pool={id:CPMM_POOL,
    programId:'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    mintA:{address:SOL},mintB:{address:RAY}};
  const direct={kind:'raydium-direct',pool,poolId:CPMM_POOL,poolType:'CPMM'};
  const jupiter={kind:'jupiter',order:{
    source:'jupiter-v2-unexecuted-order',router:'metis',messageVersion:'v0',
    signed:false,broadcast:false,readyForAutomaticExecution:false,
    inputMint:SOL,outputMint:RAY,inputAmountBaseUnits:'1000000',
    expectedOutputAmountBaseUnits:'50100',taker:OWNER,feePayer:OWNER,
    requiredSigners:[OWNER],transactionBase64:'A'.repeat(124),
  }};
  bind('raydium-direct',intent,direct);
  bind('jupiter',intent,jupiter);
  assert.throws(()=>bind('raydium-direct',intent,jupiter),/CROSS_VENUE/);
  assert.throws(()=>bind('jupiter',intent,direct),/CROSS_VENUE/);
  assert.throws(()=>bind('raydium-direct',intent,{...direct,pool:{...pool,
    programId:'SomeUnknownDexProgram111111111111111111'}}),/PROGRAM_MISMATCH/);
  assert.throws(()=>bind('raydium-direct',intent,{...direct,pool:{...pool,
    mintA:{address:OWNER}}}),/MINT_MISMATCH/);
  assert.throws(()=>bind('jupiter',intent,{...jupiter,
    order:{...jupiter.order,outputMint:OWNER}}),/INTENT_MISMATCH/);
  assert.throws(()=>bind('jupiter',intent,{...jupiter,
    order:{...jupiter.order,router:'dflow'}}),/INTENT_MISMATCH/);
  log('VENUE_DISPATCH_CROSS_WIRE_REJECTION_PASS',{valid:2,invalidRejected:6});
  results.passed=true;
}
async function ownedToken(conn,PublicKey){
  const wallet=new PublicKey(OWNER),mint=new PublicKey(RAY);
  const rows=await conn.getParsedTokenAccountsByOwner(wallet,{mint},'finalized');
  let units=0n,decimals;
  for(const {account} of rows.value){
    const entry=account.data?.parsed?.info?.tokenAmount;
    if(!entry||!/^(0|[1-9][0-9]*)$/.test(entry.amount))throw Error('UNVERIFIED_TOKEN_UNITS');
    if(decimals!==undefined&&entry.decimals!==decimals)throw Error('INCONSISTENT_DECIMALS');
    decimals=entry.decimals;units+=BigInt(entry.amount);
  }
  if(decimals===undefined){
    const mintInfo=await conn.getParsedAccountInfo(mint,'finalized');
    decimals=mintInfo.value?.data?.parsed?.info?.decimals;
  }
  if(!Number.isInteger(decimals)||decimals<0||decimals>18)throw Error('MINT_DECIMALS_UNVERIFIED');
  return {units,decimals};
}
function receiptOwnedDelta(rows,owner,mint){
  let sum=0n;
  for(const x of rows||[]){
    if(x.mint===mint && x.owner===owner){
      if(!/^(0|[1-9][0-9]*)$/.test(x.uiTokenAmount?.amount??''))throw Error('RECEIPT_TOKEN_AMOUNT_MISSING');
      sum+=BigInt(x.uiTokenAmount.amount);
    }
  }
  return sum;
}
async function finalizedReceipt(conn,signature,direction,venue){
  const start=tick();
  for(let i=0;i<45;i++){
    let rec=null;
    try{rec=await conn.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});}catch{}
    if(rec){
      if(!rec.meta||rec.meta.err||rec.transaction.signatures[0]!==signature||
         rec.transaction.message.staticAccountKeys[0]?.toBase58()!==OWNER)
        throw Error('WRONG_OR_FAILED_FINALIZED_RECEIPT_'+signature);
      const pre=receiptOwnedDelta(rec.meta.preTokenBalances,OWNER,RAY);
      const post=receiptOwnedDelta(rec.meta.postTokenBalances,OWNER,RAY);
      const delta=post-pre;
      const solDelta=BigInt(rec.meta.postBalances[0])-BigInt(rec.meta.preBalances[0]);
      if(direction==='buy'&&(delta<=0n||solDelta>=0n||-solDelta>MAX_BUY_DEBIT))
        throw Error('BUY_FINALIZED_DELTA_OR_DEBIT_OUTSIDE_CAP');
      if(direction==='sell'&&(delta>=0n||solDelta<=0n))
        throw Error('SELL_FINALIZED_DELTA_INVALID');
      const result={direction,venue,signature,slot:rec.slot,tokenDelta:delta.toString(),
        nativeSolDelta:solDelta.toString(),networkFeeLamports:rec.meta.fee,
        finalizedWaitMs:elapsed(start),explorerUrl:'https://solscan.io/tx/'+signature};
      log('FINALIZED_CHAIN_RECEIPT',result);
      return {...result,delta};
    }
    await sleep(2000);
  }
  throw Error('UNKNOWN_FINALIZATION_NO_RETRY_'+signature);
}
async function quoteDirect(sdk,BN,quoteCpmmExactInput,inputMint,amount){
  const started=tick();
  const {poolInfo,rpcData}=await sdk.cpmm.getPoolInfoFromRpc(CPMM_POOL);
  const a=poolInfo.mintA?.address,b=poolInfo.mintB?.address;
  if(!((a===SOL&&b===RAY)||(a===RAY&&b===SOL))||
     poolInfo.programId!=='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C')
    throw Error('DIRECT_CPMM_POOL_IDENTITY_CHANGED');
  const baseIn=inputMint===a;
  const quoted=quoteCpmmExactInput(rpcData,new BN(amount.toString()),baseIn);
  const output=quoted?.outputAmount?.toString();
  if(!output||!/^[1-9][0-9]*$/.test(output))throw Error('DIRECT_CPMM_QUOTE_UNAVAILABLE');
  log('DIRECT_POOL_QUOTED',{direction:inputMint===SOL?'buy':'sell',quoteMs:elapsed(started),
    outputBaseUnits:output,poolId:CPMM_POOL});
  return {poolInfo,output};
}
async function quoteBoth({conn,key,sdk,BN,quoteCpmmExactInput,amount,inputMint,outputMint}){
  const started=tick(),now=Date.now();
  const {prepareStandaloneJupiterOrder}=require('../bot/src/jupiterOrder.ts');
  // Jupiter Metis can route across Raydium, Meteora, Orca and other supported pools.
  // Non-Metis RFQ routes require a different signer-side policy; never approve
  // them without that independent review.
  const [direct,jupiter]=await Promise.allSettled([
    quoteDirect(sdk,BN,quoteCpmmExactInput,inputMint,amount),
    prepareStandaloneJupiterOrder({
      inputMint,outputMint,inputAmountBaseUnits:amount.toString(),
      maxInputAmountBaseUnits:amount.toString(),taker:OWNER,
      slippageBps:100,maxFeeBps:200,excludeRouters:'jupiterz,dflow,okx',
      priorityFeeLamports:50000,broadcastFeeType:'maxCap',timeoutMs:15000,
    }),
  ]);
  const quotes=[];
  let raydiumPool=null,jupiterOrder=null;
  if(direct.status==='fulfilled'){
    raydiumPool=direct.value.poolInfo;
    quotes.push({venue:'raydium-direct',inputMint,outputMint,
      inputAmountBaseUnits:amount.toString(),
      expectedOutputBaseUnits:direct.value.output,
      estimatedNativeFeeLamports:'35000',observedAtMs:Date.now()});
  }
  if(jupiter.status==='fulfilled'){
    const order=jupiter.value;
    if(order.router!=='metis'||order.inputMint!==inputMint||
       order.outputMint!==outputMint)
       throw Error('JUPITER_ROUTER_OR_MINT_UNSUPPORTED');
    const {reviewStandaloneJupiterInstructions}=require('../bot/src/jupiterInstructionPolicy.ts');
    const reviewStart=tick();
    try{
      // Score only a transaction the actual signer-side instruction policy
      // can accept. The upstream 50k lamport priority value is a MAX CAP,
      // not the actual fee included in the returned transaction.
      const review=await reviewStandaloneJupiterInstructions(order,conn);
      const actualPriority=BigInt(review.maxPriorityFeeLamports);
      const estimatedFee=actualPriority+5000n; // one signature
      if(estimatedFee>200000n)throw Error('JUPITER_FEE_EXCEEDS_ROUTE_BUDGET');
      jupiterOrder=order;
      quotes.push({venue:'jupiter',inputMint,outputMint,
        inputAmountBaseUnits:amount.toString(),
        expectedOutputBaseUnits:order.expectedOutputAmountBaseUnits,
        estimatedNativeFeeLamports:estimatedFee.toString(),observedAtMs:Date.now()});
      log('JUPITER_PREPARED_ORDER_REVIEW_PASS',{
        direction:inputMint===SOL?'buy':'sell',
        instructionCount:review.instructionCount,
        priorityFeeLamports:actualPriority.toString(),
        estimatedNativeFeeLamports:estimatedFee.toString(),
        policyReviewMs:elapsed(reviewStart),
      });
    }catch(e){
      log('JUPITER_PREPARED_ORDER_UNUSABLE',{
        direction:inputMint===SOL?'buy':'sell',
        reason:safe(e),policyReviewMs:elapsed(reviewStart)});
    }
  }
  if(direct.status==='rejected'||jupiter.status==='rejected'){
    log('ROUTE_UNAVAILABLE_USE_VALID_ALTERNATIVE',{
      direction:inputMint===SOL?'buy':'sell',
      directStatus:direct.status,jupiterStatus:jupiter.status,
      directReason:direct.status==='rejected'?safe(direct.reason):undefined,
      jupiterReason:jupiter.status==='rejected'?safe(jupiter.reason):undefined});
  }
  if(quotes.length===0)throw Error('NO_VALID_SPOT_ROUTE_NO_SEND');
  const decision=chooser().chooseAuthorizedSpotRoute(
    {inputMint,outputMint,inputAmountBaseUnits:amount.toString()},quotes,
    {nowMs:Date.now(),maxAgeMs:25000}
  );
  log('AUTOMATIC_ROUTE_DECISION',{direction:inputMint===SOL?'buy':'sell',
    chosen:decision.chosen,reason:decision.reason,compared:decision.compared,
    quoteAndDecisionMs:elapsed(started),quotes:quotes.map(q=>({
      venue:q.venue,expectedOutputBaseUnits:q.expectedOutputBaseUnits,
      feeBudgetLamports:q.estimatedNativeFeeLamports})),
    computedScores:{direct:decision.directScore,jupiter:decision.jupiterScore}});
  return {decision,raydiumPool,jupiterOrder,routeMs:elapsed(started)};
}
async function jupiterSubmit({conn,key,order,direction,amount}){
  const {VersionedTransaction}=requireBot('@solana/web3.js');
  const {reviewStandaloneJupiterInstructions}=require('../bot/src/jupiterInstructionPolicy.ts');
  const {validateWalletSignedStandaloneJupiterOrder}=require('../bot/src/jupiterSignedOrder.ts');
  const {prepareStandaloneSpotJournal,markStandaloneSpotJournal}=require('../bot/src/jupiterSpotJournal.ts');
  const {reconcileFinalizedStandaloneJupiterOrder}=require('../bot/src/jupiterReceipt.ts');
  const {reconcileFinalizedJupiterSell}=require('../bot/src/jupiterSpotSellReceipt.ts');
  const {classifyStandaloneJupiterExecuteResponse}=require('../bot/src/jupiterExecutionOutcome.ts');
  const prepared=tick();
  const review=await reviewStandaloneJupiterInstructions(order,conn);
  if(BigInt(review.maxPriorityFeeLamports)>MAX_ROUTE_FEE)throw Error('JUPITER_PRIORITY_CAP_EXCEEDED');
  const height=await conn.getBlockHeight('confirmed');
  const minOutput=BigInt(order.expectedOutputAmountBaseUnits)*98n/100n;
  if(minOutput<=0n)throw Error('JUPITER_MINIMUM_OUTPUT_INVALID');
  const tx=VersionedTransaction.deserialize(Buffer.from(order.transactionBase64,'base64'));
  tx.sign([key]);
  const encoded=Buffer.from(tx.serialize()).toString('base64');
  const signed=validateWalletSignedStandaloneJupiterOrder(order,encoded,{
    currentBlockHeight:height,maxInputAmountBaseUnits:amount.toString(),
    minOutputAmountBaseUnits:minOutput.toString(),maxFeeBps:200,maxOrderAgeMs:30000,
  });
  const sim=await conn.simulateTransaction(tx,{commitment:'confirmed',sigVerify:true,replaceRecentBlockhash:false});
  if(!sim?.value||sim.value.err!==null)throw Error('JUPITER_SIGNED_SIMULATION_FAILED_NO_SEND');
  const preparedMs=elapsed(prepared);
  const sig=signed.signature;
  prepareStandaloneSpotJournal(order,sig,encoded); // fsynced before network
  log('JUPITER_PREPARED',{direction,signature:sig,preparationMs:preparedMs});
  const submitted=tick();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
  let status=null,body=null;
  try{
    const resp=await fetch('https://api.jup.ag/swap/v2/execute',{
      method:'POST',signal:controller.signal,
      headers:{'Content-Type':'application/json',
       ...(process.env.JUPITER_API_KEY?{'x-api-key':process.env.JUPITER_API_KEY}:{})},
      body:JSON.stringify({signedTransaction:encoded,requestId:order.requestId})
    });
    status=resp.status;try{body=await resp.json();}catch{}
  }catch{}finally{clearTimeout(timer);}
  const submitMs=elapsed(submitted);
  const reported=classifyStandaloneJupiterExecuteResponse(signed,{
    httpStatus:status,body},minOutput.toString());
  markStandaloneSpotJournal(sig,
    reported.kind==='provider-reported-success-unfinalized'?'submitted':'unknown',reported.reason);
  log('JUPITER_SUBMIT_ONCE',{direction,signature:sig,submitMs,status,providerOutcome:reported.kind,
    neverRetry:true});
  // The original signed transaction must settle before another trade from
  // this one-shot QA wallet. Unknown outcome MUST block any next trade.
  for(let i=0;i<35;i++){
    let rec=null;
    try{
      rec=direction==='buy'
        ?await reconcileFinalizedStandaloneJupiterOrder(conn,order,{
            signature:sig,minOutputBaseUnits:minOutput.toString(),
            maxNetSolDebitLamports:MAX_BUY_DEBIT.toString()})
        :await reconcileFinalizedJupiterSell(conn,order,{
            signature:sig,maxInputTokenBaseUnits:amount.toString(),
            minNetSolCreditLamports:
              (minOutput>75000n?minOutput-75000n:1n).toString()});
    }catch{}
    if(rec?.kind==='finalized-verified'){
      markStandaloneSpotJournal(sig,'finalized-verified',rec.reason);
      return {signature:sig,preparationMs:preparedMs,submitMs};
    }
    if(rec?.kind==='finalized-execution-failed'||rec?.kind==='finalized-policy-violation'){
      markStandaloneSpotJournal(sig,
        rec.kind==='finalized-execution-failed'?'finalized-failed':'finalized-policy-violation',
        rec.reason);
      throw Error('JUPITER_FINALIZED_FAILURE_NO_RETRY_'+sig);
    }
    await sleep(2000);
  }
  throw Error('JUPITER_UNRESOLVED_DO_NOT_RETRY_'+sig);
}
async function preflight(){
  if(!process.env.RPC_URL || !process.env.RPC_URL.startsWith('https://'))
    throw Error('CONFIGURED_RPC_URL_REQUIRED_FOR_READONLY_PREFLIGHT');
  const {Connection,Keypair,PublicKey}=requireBot('@solana/web3.js');
  const {Raydium}=requireBot('@raydium-io/raydium-sdk-v2');
  const BN=requireBot('bn.js');
  const {quoteCpmmExactInput}=require('../bot/src/RaydiumSwap.ts');
  const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed',disableRetryOnRateLimit:true});
  const started=tick();
  const [solBalance,token]=await Promise.all([
    conn.getBalance(new PublicKey(OWNER),'confirmed'),
    ownedToken(conn,PublicKey),
  ]);
  log('READONLY_WALLET_STATE',{wallet:OWNER,lamports:solBalance,
    existingTokenUnits:token.units.toString(),tokenDecimals:token.decimals});
  const disposableReadOnlyKey=Keypair.generate();
  const sdk=await Raydium.load({owner:disposableReadOnlyKey,connection:conn,
    cluster:'mainnet',disableFeatureCheck:true,disableLoadToken:true,
    blockhashCommitment:'confirmed'});
  const route=await quoteBoth({conn,key:disposableReadOnlyKey,sdk,BN,
    quoteCpmmExactInput,amount:BUY_LAMPORTS,inputMint:SOL,outputMint:RAY});
  log('READONLY_MAINNET_PREFLIGHT_PASS',{decision:route.decision.chosen,
    compared:route.decision.compared,quoteMs:route.routeMs,
    totalReadOnlyMs:elapsed(started),signing:false,broadcast:false,solSpent:0});
  results.passed=true;
}

/**
 * Multiple independent buy/sell ROUTING decisions using live mainnet quotes.
 * No wallet signer is loaded. No positions are opened/closed.
 * Measures whether BOTH adapters can prepare usable routes across sizes and
 * directions without misrepresenting read-only tests as funded transactions.
 */
async function quoteMatrix(){
  if(!process.env.RPC_URL?.startsWith('https://'))throw Error('RPC_URL_REQUIRED_MATRIX');
  const {Connection,Keypair,PublicKey}=requireBot('@solana/web3.js');
  const {Raydium}=requireBot('@raydium-io/raydium-sdk-v2');
  const BN=requireBot('bn.js');
  const {quoteCpmmExactInput}=require('../bot/src/RaydiumSwap.ts');
  const {chooseAuthorizedSpotRoute}=chooser();
  const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed',disableRetryOnRateLimit:true});
  const ownerMintBalance=await ownedToken(conn,PublicKey);
  const disposableKey=Keypair.generate(); // public identity only, never a live signer
  const sdk=await Raydium.load({owner:disposableKey,connection:conn,
    cluster:'mainnet',disableFeatureCheck:true,disableLoadToken:true,
    blockhashCommitment:'confirmed'});
  const owned=ownerMintBalance.units;
  const samples=[
    {direction:'buy',amount:750000n},
    {direction:'sell',amount:owned/4n},
    {direction:'buy',amount:1000000n},
    {direction:'sell',amount:owned/2n},
    {direction:'buy',amount:1500000n},
    {direction:'sell',amount:owned*3n/4n},
  ];
  const choices=[];
  for(let i=0;i<samples.length;i++){
    const sample=samples[i];
    if(sample.amount<1n){log('ROUTE_MATRIX_CASE_SKIPPED',{
      index:i+1,direction:sample.direction,reason:'NO_EXISTING_SELL_POSITION'});continue;}
    // Quote endpoints are rate-limited; spaced read-only requests do not
    // measure order selection latency. quoteAndDecisionMs measures the operation.
    if(i>0)await sleep(process.env.JUPITER_API_KEY?1200:2300);
    const buy=sample.direction==='buy';
    const clock=tick();
    const result=await quoteBoth({conn,key:disposableKey,sdk,BN,quoteCpmmExactInput,
      amount:sample.amount,inputMint:buy?SOL:RAY,outputMint:buy?RAY:SOL});
    const {assertSpotVenueDispatch:bind}=require('../bot/src/spotVenueIntent.ts');
    const intent={inputMint:buy?SOL:RAY,outputMint:buy?RAY:SOL,
      inputAmountBaseUnits:sample.amount.toString(),owner:OWNER};
    if(result.raydiumPool){
      bind('raydium-direct',intent,{kind:'raydium-direct',pool:result.raydiumPool,
        poolId:CPMM_POOL,poolType:'CPMM'});
    }
    if(result.jupiterOrder){
      bind('jupiter',intent,{kind:'jupiter',order:result.jupiterOrder});
    }
    const item={index:i+1,direction:sample.direction,
      inputBaseUnits:sample.amount.toString(),
      chosen:result.decision.chosen,compared:result.decision.compared,
      jupiterOrderBuilt:Boolean(result.jupiterOrder),directPoolValidated:Boolean(result.raydiumPool),
      quoteAndDecisionMs:result.routeMs,caseTotalMs:elapsed(clock)};
    choices.push(item);
    log('ROUTE_MATRIX_CASE',item);
  }
  if(choices.length<3)throw Error('ROUTE_MATRIX_NOT_ENOUGH_MAINNET_CASES');
  // Deterministic selector benchmark isolates the decision from provider IO.
  const syntheticNow=Date.now();
  const req={inputMint:SOL,outputMint:RAY,inputAmountBaseUnits:'1000000'};
  let directWins=0,jupiterWins=0;
  const timings=[];
  for(let i=0;i<1000;i++){
    const t=tick();
    const q=[{
      venue:'raydium-direct',inputMint:SOL,outputMint:RAY,
      inputAmountBaseUnits:'1000000',expectedOutputBaseUnits:'50000',
      estimatedNativeFeeLamports:'35000',observedAtMs:syntheticNow
    },{
      venue:'jupiter',inputMint:SOL,outputMint:RAY,
      inputAmountBaseUnits:'1000000',
      expectedOutputBaseUnits:i%2===0?'60000':'48000',
      estimatedNativeFeeLamports:'55000',observedAtMs:syntheticNow
    }];
    const selection=chooseAuthorizedSpotRoute(req,q,{nowMs:syntheticNow});
    timings.push(elapsed(t));
    if(selection.chosen==='jupiter')jupiterWins++;
    else directWins++;
  }
  assert.equal(jupiterWins,500);assert.equal(directWins,500);
  timings.sort((a,b)=>a-b);
  const stat={samples:1000,directWins,jupiterWins,
    decisionP50Ms:timings[499],decisionP95Ms:timings[949],decisionMaxMs:timings[999]};
  log('ROUTE_SELECTOR_1000_DECISIONS_PASS',stat);
  const both=choices.filter(c=>c.compared).length;
  const withJupiter=choices.filter(c=>c.jupiterOrderBuilt).length;
  const summary={requestedCases:samples.length,completedCases:choices.length,
    comparedBothRoutes:both,jupiterExecutableOrders:withJupiter,
    successfulDirectQuotes:choices.filter(c=>c.directPoolValidated).length,
    chosenRaydium:choices.filter(c=>c.chosen==='raydium-direct').length,
    chosenJupiter:choices.filter(c=>c.chosen==='jupiter').length,
    syntheticSelector:stat,
    onchainTrades:0,realSolSpent:0,jupiterLiveExecutionProven:false,
    originalTradingWorkerIntegrated:false
  };
  results.matrix=summary;
  log('ROUTE_MATRIX_COMPLETE',summary);
  results.passed=withJupiter>0 && choices.length>=5;
  if(!results.passed)throw Error('ROUTE_MATRIX_JUPITER_EXECUTABLE_ORDER_COVERAGE_INSUFFICIENT');
}

/**
 * Twenty seconds of mainnet route-selection under real quote latency.
 * Alternate independent buy and sell INTENTS, not offsetting on-chain trades.
 * No signer, token transfer, transaction submission, or wallet modification.
 */
async function runTimedRouteSession(durationMs){
  if(durationMs!==20000 && durationMs!==120000)throw Error('INVALID_ROUTE_SESSION_DURATION');
  if(!process.env.RPC_URL?.startsWith('https://'))throw Error('RPC_URL_REQUIRED_ROUTING_SESSION');
  async function withRpcThrottleRetry(operation,fn){
    const backoff=[0,1800,3500,6500];
    for(let i=0;i<backoff.length;i++){
      if(backoff[i])await sleep(backoff[i]);
      try{return await fn();}
      catch(error){
        if(!/\\b429\\b|too many requests|rate limit/i.test(String(error?.message||error))||
          i===backoff.length-1)throw error;
        log('RPC_THROTTLED_RETRY',{operation,retry:i+1,delayMs:backoff[i+1]});
      }
    }
  }
  const {Connection,Keypair,PublicKey}=requireBot('@solana/web3.js');
  const {Raydium}=requireBot('@raydium-io/raydium-sdk-v2');
  const BN=requireBot('bn.js');
  const {quoteCpmmExactInput}=require('../bot/src/RaydiumSwap.ts');
  const {assertSpotVenueDispatch:bind}=require('../bot/src/spotVenueIntent.ts');
  const conn=new Connection(process.env.RPC_URL,{
    commitment:'confirmed',disableRetryOnRateLimit:true});
  const account=await withRpcThrottleRetry('owned-token-baseline',()=>ownedToken(conn,PublicKey));
  const readOnlyIdentity=Keypair.generate(); // never signs or broadcasts
  const sdk=await withRpcThrottleRetry('raydium-sdk-initialization',()=>Raydium.load({
    owner:readOnlyIdentity,connection:conn,cluster:'mainnet',
    disableFeatureCheck:true,disableLoadToken:true,blockhashCommitment:'confirmed'}));
  const started=tick(),deadline=started+durationMs;
  // Transient provider/RPC read failures can invalidate every quote even
  // when a real route exists. Refresh read-only quotes with bounded backoff;
  // no transactions are built, signed or submitted by this session.
  async function getFreshEligibleRoute(params,attemptNumber){
    for(let n=0;n<3;n++){
      try{return await quoteBoth(params);}
      catch(error){
        const unavailable=/NO_VALID_SPOT_ROUTE_NO_SEND/.test(String(error?.message||error));
        if(!unavailable||n===2||deadline-tick()<3500)throw error;
        const pause=n===0?950:1600;
        log('TRANSIENT_ALL_ROUTES_UNAVAILABLE_REQUOTE',{
          intent:attemptNumber,retry:n+1,delayMs:pause,reason:'fresh-quote-required'});
        await sleep(pause);
      }
    }
  }
  const observations=[],errors=[];
  let previous=null,switched=0;
  const buyAmounts=[750000n,1000000n,1500000n];
  const sellAmounts=[
    account.units>0n?account.units/4n:10000n,
    account.units>0n?account.units/2n:20000n,
    account.units>0n?account.units*3n/4n:30000n,
  ];
  const initialSellUnits=account.units.toString();
  let attempted=0;
  while(tick()<deadline){
    const ordinal=attempted++;
    const buy=ordinal%2===0;
    const units=buy?buyAmounts[Math.floor(ordinal/2)%3]:
      sellAmounts[Math.floor(ordinal/2)%3];
    if(units<=0n)throw Error('TIMED_SESSION_UNQUOTABLE_SELL_AMOUNT');
    const inputMint=buy?SOL:RAY,outputMint=buy?RAY:SOL;
    const direction=buy?'buy':'sell';
    const began=tick();
    try{
      const selected=await getFreshEligibleRoute({conn,key:readOnlyIdentity,sdk,BN,
        quoteCpmmExactInput,amount:units,inputMint,outputMint},ordinal+1);
      const intent={inputMint,outputMint,inputAmountBaseUnits:units.toString(),owner:OWNER};
      if(selected.decision.chosen==='raydium-direct'){
        bind('raydium-direct',intent,{kind:'raydium-direct',pool:selected.raydiumPool,
          poolId:CPMM_POOL,poolType:'CPMM'});
      }else{
        bind('jupiter',intent,{kind:'jupiter',order:selected.jupiterOrder});
      }
      const change=previous!==null && previous!==selected.decision.chosen;
      if(change)switched++;
      previous=selected.decision.chosen;
      const event={attempt:ordinal+1,startedMs:elapsed(started),
        direction,amountBaseUnits:units.toString(),
        selected:selected.decision.chosen,switched:change,
        compared: selected.decision.compared,
        raydiumEligible:Boolean(selected.raydiumPool),
        jupiterOrderReviewed:Boolean(selected.jupiterOrder),
        quoteAndDecisionMs:selected.routeMs,cycleMs:elapsed(began),
        adapterBound:true};
      observations.push(event);log('TIMED_ROUTE_DECISION',event);
    }catch(e){
      const entry={attempt:ordinal+1,direction,atMs:elapsed(started),
        reason:safe(e)};
      errors.push(entry);log('TIMED_ROUTE_ERROR',entry);
    }
    const remaining=deadline-tick();
    // An API key is optional. Allow space between Jupiter /order calls
    // so a burst of quotes is not mistaken for a failed router.
    if(remaining>0)await sleep(Math.min(remaining,process.env.JUPITER_API_KEY?1200:2300));
  }
  const latencies=observations.map(x=>x.quoteAndDecisionMs).sort((a,b)=>a-b);
  const p=q=>latencies.length?latencies[Math.min(latencies.length-1,
    Math.max(0,Math.ceil(latencies.length*q)-1))]:null;
  const summary={configuredDurationMs:durationMs,
    elapsedMs:elapsed(started),intentsAttempted:attempted,
    decisionsMade:observations.length,failedDecisions:errors.length,
    buys:observations.filter(x=>x.direction==='buy').length,
    sells:observations.filter(x=>x.direction==='sell').length,
    chosenJupiter:observations.filter(x=>x.selected==='jupiter').length,
    chosenRaydium:observations.filter(x=>x.selected==='raydium-direct').length,
    venueSwitches:switched,
    simultaneousValidQuotes:observations.filter(x=>x.compared).length,
    confirmedCorrectAdapter:observations.filter(x=>x.adapterBound).length,
    quoteAndDecisionP50Ms:p(.50),quoteAndDecisionP95Ms:p(.95),
    quoteAndDecisionMaxMs:p(1),
    initialOwnedRayBaseUnits:initialSellUnits,
    actualTradingSession:false,onchainTrades:0,realSolSpent:0,
    originalTradingWorkerIntegrated:false,
    noSingleVenuePinning: true};
  results.timedRoutingSession={summary,observations,errors};
  log('TIMED_ROUTING_EVALUATION',summary);
  results.passed=observations.length >= (durationMs===120000?30:4) && errors.length===0;
  if(!results.passed)throw Error('TIMED_ROUTING_ACCEPTANCE_FAILED');
}

async function liveTrade(){
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
     process.env.GITHUB_RUN_ATTEMPT!=='1'||
     process.env.QA_LIVE_APPROVAL!=='EXPLICIT_ONE_TIME_AUTO_SPOT_MAINNET'||
     process.env.DRY_RUN!=='false')
    throw Error('ONE_TIME_WORKFLOW_DISPATCH_APPROVAL_REQUIRED');
  if(!process.env.RPC_URL?.startsWith('https://'))throw Error('PRIVATE_MAINNET_RPC_REQUIRED');
  if(!process.env.JUPITER_API_KEY) log('JUPITER_KEYLESS_ACCESS',{generalApiLimitRps:0.5});
  const {Connection,PublicKey}=requireBot('@solana/web3.js');
  const {Raydium}=requireBot('@raydium-io/raydium-sdk-v2');
  const BN=requireBot('bn.js');
  const {quoteCpmmExactInput}=require('../bot/src/RaydiumSwap.ts');
  const RaydiumSwap=require('../bot/src/RaydiumSwap.ts').default;
  const {exactPurchasedAmount,assertSoldOnlyNewPurchase}=require('../bot/src/qaPurchasedPosition.ts');
  const key=checkSigner(),conn=new Connection(process.env.RPC_URL,{
    commitment:'confirmed',disableRetryOnRateLimit:true});
  const balance=BigInt(await conn.getBalance(key.publicKey,'finalized'));
  const baseline=await ownedToken(conn,PublicKey);
  if(balance<MAX_BUY_DEBIT+10000000n)throw Error('OWNER_WALLET_LOW_BALANCE_NO_SEND');
  log('LIVE_PREFLIGHT',{wallet:OWNER,solLamports:balance.toString(),
    existingRayBaseUnits:baseline.units.toString(),maxPurchaseLamports:BUY_LAMPORTS.toString(),
    maxNetBuyDebitLamports:MAX_BUY_DEBIT.toString(),oneBuyOneSell:true});
  const sdk=await Raydium.load({owner:key,connection:conn,cluster:'mainnet',
    disableFeatureCheck:true,disableLoadToken:true,blockhashCommitment:'confirmed'});
  const direct=new RaydiumSwap(process.env.RPC_URL,
    requireBot('bs58').encode(key.secretKey));
  const doTrade=async(direction,units)=>{
    const inputMint=direction==='buy'?SOL:RAY, outputMint=direction==='buy'?RAY:SOL;
    const selected=await quoteBoth({conn,key,sdk,BN,quoteCpmmExactInput,
      amount:units,inputMint,outputMint});
    const {assertSpotVenueDispatch:bind}=require('../bot/src/spotVenueIntent.ts');
    const intent={inputMint,outputMint,inputAmountBaseUnits:units.toString(),owner:OWNER};
    if(selected.decision.chosen==='raydium-direct'){
      bind('raydium-direct',intent,{kind:'raydium-direct',
        pool:selected.raydiumPool,poolId:CPMM_POOL,poolType:'CPMM'});
    } else {
      bind('jupiter',intent,{kind:'jupiter',order:selected.jupiterOrder});
    }
    log('VENUE_DISPATCH_BOUND',{direction,selected:selected.decision.chosen,
      intentVerified:true,poolOrOrder:'correct-venue'});
    let signature,adapterMs;
    if(selected.decision.chosen==='raydium-direct'){
      const amt=direction==='buy'?Number(units)/1e9:
        exactPurchasedAmount(0n,units,units,baseline.decimals).adapterAmount;
      const started=tick();
      if(!selected.raydiumPool)throw Error('DIRECT_ROUTE_MISSING_VALIDATED_POOL_NO_SEND');
      signature=await direct.swap(direction,amt,RAY,selected.raydiumPool,'CPMM',0.02);
      adapterMs=elapsed(started);
      log('DIRECT_SWAP_ADAPTER_RETURNED',{direction,signature,adapterMs,
        includesBuildSubmissionAndConfirmedReceipt:true});
    }else{
      if(!selected.jupiterOrder)throw Error('JUPITER_ROUTE_MISSING_VALIDATED_ORDER_NO_SEND');
      const sent=await jupiterSubmit({conn,key,order:selected.jupiterOrder,direction,amount:units});
      signature=sent.signature;adapterMs=sent.preparationMs+sent.submitMs;
    }
    const chain=await finalizedReceipt(conn,signature,direction,selected.decision.chosen);
    return {signature,venue:selected.decision.chosen,decision:selected.decision,
      routeMs:selected.routeMs,adapterMs,chain};
  };
  const buy=await doTrade('buy',BUY_LAMPORTS);
  const afterBuy=await ownedToken(conn,PublicKey);
  if(baseline.decimals!==afterBuy.decimals)throw Error('TOKEN_DECIMALS_CHANGED');
  const acquired=exactPurchasedAmount(baseline.units,afterBuy.units,buy.chain.delta,baseline.decimals);
  log('BUY_POSITION_VERIFIED',{purchasedBaseUnits:acquired.purchasedBaseUnits.toString()});
  // This is a true round-trip on an established asset, not repeated volume
  // generation. A sell is performed only after the exact buy is finalized.
  const sell=await doTrade('sell',acquired.purchasedBaseUnits);
  const finalBalance=await ownedToken(conn,PublicKey);
  assertSoldOnlyNewPurchase(baseline.units,finalBalance.units,acquired.purchasedBaseUnits,sell.chain.delta);
  log('CLOSED_PURCHASED_POSITION',{sameTokenBalanceAsStart:true,
    boughtVia:buy.venue,soldVia:sell.venue,buySignature:buy.signature,sellSignature:sell.signature});
  results.live={buySignature:buy.signature,sellSignature:sell.signature,
    routes:[buy.venue,sell.venue],finalTokenBalanceMatchesStart:true};
  results.passed=true;
}
(async()=>{
  try{
    if(process.argv[2]==='--self-test')await selfTest();
    else if(process.argv[2]==='--preflight')await preflight();
    else if(process.argv[2]==='--matrix')await quoteMatrix();
    else if(process.argv[2]==='--20s')await runTimedRouteSession(20000);
    else if(process.argv[2]==='--120s')await runTimedRouteSession(120000);
    else if(process.argv[2]==='--live')await liveTrade();
    else throw Error('ARGUMENT_MUST_BE_--self-test_OR_--live');
  }catch(e){results.passed=false;results.error=safe(e);console.error('AUTO_SPOT_QA_FAILED '+safe(e));process.exitCode=1;}
  finally{
    const destination=process.env.QA_PUBLIC_REPORT_PATH;
    if(destination){fs.mkdirSync(path.dirname(destination),{recursive:true});
      fs.writeFileSync(destination,JSON.stringify(results,null,2));}
  }
})();
