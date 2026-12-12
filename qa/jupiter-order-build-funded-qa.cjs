'use strict';
/**
 * Manual, independently authorized Solana mainnet acceptance: ONE bounded
 * spot purchase per GitHub Actions invocation, NOT scheduled volume trading.
 *
 * Lanes:
 *   order-auto         Unrestricted Jupiter Order (4 routers compete).
 *   order-metis        Order, proceed only if the winning route is Metis.
 *   order-jupiterz     Order, proceed only if JupiterZ actually wins.
 *   order-dflow        Order, proceed only if DFlow actually wins.
 *   order-okx          Order, proceed only if OKX actually wins.
 *   build-rpc          Jupiter Build (Metis) and real one-shot RPC send.
 *   build-jito-route   Build with forJitoBundle=true, REAL RPC send;
 *                      does NOT claim a Jito BUNDLE was submitted.
 *
 * A router not selected by /order is an honest NOT_SELECTED_NO_SPEND,
 * never a passing funded proof. A successful quote/simulation is not a
 * finalized trade. We never substitute a route or replay a signed tx.
 */
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {createRequire}=require('node:module');
const botRequire=createRequire(path.resolve(__dirname,'../bot/src/package.json'));
const {Connection,Keypair,PublicKey,VersionedTransaction,TransactionInstruction,
  TransactionMessage,ComputeBudgetProgram,AddressLookupTableAccount,
  SystemProgram}=botRequire('@solana/web3.js');
const bs58=botRequire('bs58');
const SOL='So11111111111111111111111111111111111111112';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const METIS='JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const JUPITERZ_V2='fd3nMFYTQjX1yr5ER8u7tPdHJB7qt8RpDpNtLQX2Br5';
const JUPITERZ_LEGACY='2En5Y11SEAGLNmEezTuRUCwTyzyNReHaMbSnS5gjGsL1';
const DFLOW='DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH';
const OKX='proVF4pMXVaYqmy4NjniPh4pqKNfMmsihgd4wdkCX3u';
const INPUT=1000000n; // Hard cap: exactly 0.001 SOL spent for input.
const MAX_TOTAL_SOL_DEBIT=9000000n; // Includes account rent + all fees.
const MIN_SOL_RESERVE=5000000n;
const MAX_EIGHT_LEG_TOTAL_BUY_SOL_DEBIT=12000000n;
const MAX_PRIORITY_FEE=100000n;
const ALLOWED=new Set(['order-auto','order-metis','order-jupiterz',
  'order-dflow','order-okx','build-rpc','build-jito-route']);
const EXPECTED={
  'order-metis':'metis','order-jupiterz':'jupiterz',
  'order-dflow':'dflow','order-okx':'okx',
};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const cleanError=e=>String(e && e.message||e)
  .replace(/https?:\/\/\S+/g,'[endpoint hidden]')
  .slice(0,175);
const evidence={
  version:1,kind:'manual-independent-spot-acceptance',network:'mainnet-beta',
  lane:process.env.ACCEPTANCE_LANE||'',
  testedAt:new Date().toISOString(),owner:OWNER,
  pair:'SOL/USDC',inputLamports:INPUT.toString(),
  broadcastCount:0,passed:false,reason:'NOT_STARTED',legs:[],
  router:null,signature:null,finalizedSlot:null,transactionFeeLamports:null,
  inputSolDebitLamports:null,receivedUsdcBaseUnits:null,
};
function event(label,obj={}){
  const safe={event:label,...obj};
  console.log('JUPITER_FUNDED_QA '+JSON.stringify(safe));
}
function finish(reason,passed=false){
  evidence.reason=reason;evidence.passed=passed;
  if(process.env.QA_PUBLIC_REPORT_PATH){
    const f=path.resolve(process.env.QA_PUBLIC_REPORT_PATH);
    fs.mkdirSync(path.dirname(f),{recursive:true});
    fs.writeFileSync(f,JSON.stringify(evidence,null,2),{mode:0o600});
  }
  event('FINAL_PUBLIC_EVIDENCE',evidence);
}
function readOwnerKey(){
  const f=process.env.QA_WALLET_BACKUP_PATH;
  if(!f||!path.isAbsolute(f))throw Error('QA_WALLET_BACKUP_PATH_REQUIRED');
  const s=fs.lstatSync(f);
  if(!s.isFile()||s.isSymbolicLink()||s.size>2000)
    throw Error('QA_WALLET_FILE_INVALID');
  const value=JSON.parse(fs.readFileSync(f,'utf8'));
  if(!Array.isArray(value)||value.length!==64||
     value.some(x=>!Number.isInteger(x)||x<0||x>255))
    throw Error('QA_WALLET_KEY_BYTES_INVALID');
  const key=Keypair.fromSecretKey(Uint8Array.from(value));
  value.fill(0);
  if(key.publicKey.toBase58()!==OWNER)
    throw Error('QA_WALLET_OWNER_MISMATCH');
  return key;
}
function assertSpotIntent(data,intent){
  if(!data || data.inputMint!==intent.inputMint ||
     data.outputMint!==intent.outputMint ||
     String(data.inAmount)!==intent.inputAmountBaseUnits ||
     !/^[1-9][0-9]*$/.test(String(data.outAmount)) ||
     BigInt(data.outAmount)<=0n)
    throw Error('ORDER_OR_BUILD_INPUT_OUTPUT_MISMATCH');
  if(intent.direction==='sell' &&
     BigInt(data.outAmount)>10000000n)
    throw Error('SELL_QUOTE_EXCEEDS_0_01_SOL_LIMIT');
}
function makeIntent(direction,amount,leg){
  if(direction!=='buy'&&direction!=='sell')throw Error('INVALID_LEG_DIRECTION');
  if(!/^[1-9][0-9]*$/.test(String(amount))||BigInt(amount)>(1n<<64n)-1n)
    throw Error('INVALID_LEG_AMOUNT');
  if(direction==='buy'&&BigInt(amount)!==INPUT)
    throw Error('BUY_LAMPORTS_CAP_VIOLATED');
  return {direction,inputMint:direction==='buy'?SOL:USDC,
    outputMint:direction==='buy'?USDC:SOL,inputAmountBaseUnits:String(amount),leg};
}
async function requestJson(url){
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),12000);
  try{
    const res=await fetch(url,{
      signal:ctrl.signal,headers:{Accept:'application/json',
      ...(process.env.JUPITER_API_KEY?
        {'x-api-key':process.env.JUPITER_API_KEY}:{})}});
    if(!res.ok)throw Error('JUPITER_QUOTE_HTTP_'+res.status);
    return await res.json();
  } finally {clearTimeout(timer);}
}
async function postOne(url,payload){
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),20000);
  try{
    const res=await fetch(url,{
      method:'POST',signal:ctrl.signal,
      headers:{'Content-Type':'application/json',Accept:'application/json',
        ...(process.env.JUPITER_API_KEY?
          {'x-api-key':process.env.JUPITER_API_KEY}:{})},
      body:JSON.stringify(payload),
    });
    let parsed=null;
    try{parsed=await res.json();}catch{}
    return {status:res.status,parsed};
  } catch {
    return {status:null,parsed:null}; // UNKNOWN: NEVER automatically resend.
  } finally {clearTimeout(timer);}
}
function programIds(tx,accounts){
  return tx.message.compiledInstructions.map(ix=>
    accounts.get(ix.programIdIndex).toBase58());
}
async function accountKeys(conn,tx){
  const tables=[];
  for(const item of tx.message.addressTableLookups){
    const data=await conn.getAddressLookupTable(item.accountKey);
    if(!data.value||!data.value.key.equals(item.accountKey))
      throw Error('LOOKUP_TABLE_MISSING');
    tables.push(data.value);
  }
  return tx.message.getAccountKeys({addressLookupTableAccounts:tables});
}
function ownerSignerIndex(tx){
  const header=tx.message.header;
  const index=tx.message.staticAccountKeys.findIndex(key=>key.toBase58()===OWNER);
  if(index<0||index>=header.numRequiredSignatures)throw Error('OWNER_NOT_REQUIRED_SIGNER');
  return index;
}
function totalOwnedTokens(rows,owner,mint){
  let n=0n;
  const seen=new Set();
  for(const row of rows||[]){
    if(row.mint!==mint)continue;
    if(row.owner==null)throw Error('TOKEN_OWNER_MISSING_IN_RECEIPT');
    if(row.owner!==owner)continue;
    if(seen.has(row.accountIndex))throw Error('DUPLICATE_TOKEN_ACCOUNT_INDEX');
    seen.add(row.accountIndex);
    const qty=row.uiTokenAmount && row.uiTokenAmount.amount;
    if(typeof qty!=='string'||!/^(0|[1-9][0-9]*)$/.test(qty))
      throw Error('INVALID_TOKEN_ACCOUNT_BALANCE');
    n+=BigInt(qty);
  }
  return n;
}
async function waitFinalReceipt(conn,signature,originalMessage,intent,router,pathLabel){
  for(let attempt=0;attempt<35;attempt++){
    let rec=null;
    try{
      rec=await conn.getTransaction(signature,{
        commitment:'finalized',maxSupportedTransactionVersion:0});
    }catch{}
    if(rec){
      if(!rec.meta||rec.meta.err||rec.transaction.signatures[0]!==signature||
        !Buffer.from(rec.transaction.message.serialize()).equals(originalMessage))
        throw Error('FINALIZED_MESSAGE_OR_STATUS_INVALID');
      const ownerIdx=rec.transaction.message.staticAccountKeys
        .findIndex(x=>x.toBase58()===OWNER);
      if(ownerIdx<0||!Array.isArray(rec.meta.preBalances)||
         !Array.isArray(rec.meta.postBalances))
        throw Error('FINALIZED_OWNER_BALANCE_MISSING');
      const solDelta=BigInt(rec.meta.postBalances[ownerIdx])-
        BigInt(rec.meta.preBalances[ownerIdx]);
      const usdcDelta=totalOwnedTokens(rec.meta.postTokenBalances,OWNER,USDC)-
        totalOwnedTokens(rec.meta.preTokenBalances,OWNER,USDC);
      if(intent.direction==='buy'){
        if(solDelta> -INPUT||solDelta< -MAX_TOTAL_SOL_DEBIT||usdcDelta<=0n)
          throw Error('FINALIZED_BUY_OWNER_DELTA_OR_OUTPUT_INVALID');
      }else{
        if(usdcDelta!== -BigInt(intent.inputAmountBaseUnits) ||
           solDelta<=0n||solDelta>10000000n)
          throw Error('FINALIZED_SELL_OWNER_DELTA_OR_SOL_CREDIT_INVALID');
      }
      if(!Number.isSafeInteger(rec.meta.fee)||rec.meta.fee<0||
         rec.meta.fee>Number(MAX_PRIORITY_FEE))
        throw Error('FINALIZED_NETWORK_FEE_EXCEEDED');
      const proof={
        step:intent.leg,direction:intent.direction,path:pathLabel,router,
        signature,finalizedSlot:rec.slot,tokenDeltaBaseUnits:usdcDelta.toString(),
        nativeSolDeltaLamports:solDelta.toString(),networkFeeLamports:rec.meta.fee,
        originalMessageVerified:true,explorer:'https://solscan.io/tx/'+signature,
      };
      evidence.legs.push(proof);
      evidence.signature=signature;
      evidence.finalizedSlot=rec.slot;
      evidence.transactionFeeLamports=rec.meta.fee;
      event('FINALIZED_VERIFIED_LEG',proof);
      return proof;
    }
    await sleep(1600);
  }
  throw Error('FINALIZED_OUTCOME_UNKNOWN_NO_RESUBMISSION_'+signature);
}
function durableCommit(signature,message,leg){
  // Local journal must be fsynced BEFORE the only submission.
  // No keys or raw signed bytes stored in artifacts.
  const dirname=process.env.QA_PRIVATE_JOURNAL_DIR;
  if(!dirname||!path.isAbsolute(dirname))throw Error('PRIVATE_JOURNAL_DIR_REQUIRED');
  fs.mkdirSync(dirname,{recursive:true,mode:0o700});
  const dest=path.join(dirname,'prepared-'+process.env.GITHUB_RUN_ID+'-'+leg+'.json');
  const checksum=crypto.createHash('sha256').update(message).digest('hex');
  const fd=fs.openSync(dest,'wx',0o600);
  try{
    fs.writeFileSync(fd,JSON.stringify({owner:OWNER,signature,
      requestLane:evidence.lane,leg,messageSha256:checksum,createdAt:Date.now()}));
    fs.fsyncSync(fd);
  }finally{fs.closeSync(fd);}
  const dirfd=fs.openSync(dirname,'r');
  try{fs.fsyncSync(dirfd);}finally{fs.closeSync(dirfd);}
}
async function verifyWalletBudget(conn,key){
  const balance=BigInt(await conn.getBalance(key.publicKey,'finalized'));
  if(balance<MAX_TOTAL_SOL_DEBIT+MIN_SOL_RESERVE)
    throw Error('INSUFFICIENT_CAPPED_QA_WALLET_BALANCE');
  event('BUDGET_CHECK',{balanceLamports:balance.toString(),
    inputLamports:INPUT.toString(),maxTotalDebitLamports:MAX_TOTAL_SOL_DEBIT.toString()});
}
async function orderLane(conn,key,intent,{preflightOnly=false}={}){
  const query=new URLSearchParams({
    inputMint:intent.inputMint,outputMint:intent.outputMint,
    amount:intent.inputAmountBaseUnits,taker:OWNER,
    // Jupiter API V2: maxCap bounds the priority fee while maintaining the
    // existing 50,000-lamport instruction-policy cap as a second guard.
    priorityFeeLamports:'30000',broadcastFeeType:'maxCap',
  });
  // All routers remain eligible, though a fee override can change routing
  // and selects Jupiter's 'manual' transaction-building mode.
  const raw=await requestJson('https://api.jup.ag/swap/v2/order?'+query);
  assertSpotIntent(raw,intent);
  if(!['metis','jupiterz','dflow','okx'].includes(raw.router))
    throw Error('ORDER_UNRECOGNIZED_ROUTER');
  evidence.router=raw.router;
  event('UNRESTRICTED_ORDER_QUOTE',{selectedRouter:raw.router,
    expectedUsdcBaseUnits:String(raw.outAmount),mode:raw.mode,
    hasExecutableTransaction:typeof raw.transaction==='string'&&raw.transaction.length>80});
  if(typeof raw.transaction!=='string'||raw.transaction.length<80||
    typeof raw.requestId!=='string'||raw.requestId.length<3)
    throw Error('ORDER_EXECUTABLE_TRANSACTION_NOT_AVAILABLE');
  if(raw.transactionVersion!=null&&Number(raw.transactionVersion)!==0)
    throw Error('ORDER_UNSUPPORTED_TRANSACTION_VERSION');
  const rawBytes=Buffer.from(raw.transaction,'base64');
  if(rawBytes.length>1232||rawBytes.length<100)
    throw Error('ORDER_TRANSACTION_BYTES_INVALID');
  const tx=VersionedTransaction.deserialize(rawBytes);
  if(tx.version!==0||tx.message.header.numRequiredSignatures>2)
    throw Error('ORDER_UNSUPPORTED_SIGNING_LAYOUT');
  const signerIdx=ownerSignerIndex(tx);
  const payer=tx.message.staticAccountKeys[0].toBase58();
  // Sponsor/market maker payer is supported only on the JupiterZ branch.
  if(payer!==OWNER && raw.router!=='jupiterz')
    throw Error('ORDER_NONOWNER_PAYER_NOT_APPROVED');
  if(raw.router!=='jupiterz' && tx.message.header.numRequiredSignatures!==1)
    throw Error('ORDER_MULTISIGNER_OUTSIDE_JUPITERZ');
  const keys=await accountKeys(conn,tx);
  const programs=programIds(tx,keys);
  const expectedPrograms={
    metis:[METIS],jupiterz:[JUPITERZ_V2,JUPITERZ_LEGACY,METIS],
    dflow:[DFLOW],okx:[OKX],
  }[raw.router];
  if(!programs.some(p=>expectedPrograms.includes(p)))
    throw Error('ORDER_EXPECTED_ROUTER_PROGRAM_NOT_PRESENT');
  // Reject direct unauthorized system SOL transfers over the 0.001 SOL
  // swap input + a bounded rent margin. Other transaction instructions
  // remain from the original Jupiter API response, never modified.
  if(tx.message.compiledInstructions.length<1||
     tx.message.compiledInstructions.length>24)
    throw Error('ORDER_UNREVIEWED_INSTRUCTION_COUNT');
  const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,
    getAssociatedTokenAddressSync}=botRequire('@solana/spl-token');
  const permittedOrder=new Set([
    ...expectedPrograms,SystemProgram.programId.toBase58(),
    ComputeBudgetProgram.programId.toBase58(),
    TOKEN_PROGRAM_ID.toBase58(),TOKEN_2022_PROGRAM_ID.toBase58(),
    ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
    'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  ]);
  const wsolAta=getAssociatedTokenAddressSync(
    new PublicKey(SOL),key.publicKey,false,TOKEN_PROGRAM_ID);
  let orderPriceMicroLamports=0n,orderComputeLimit=200000n;
  for(const ix of tx.message.compiledInstructions){
    const pid=keys.get(ix.programIdIndex).toBase58();
    if(!permittedOrder.has(pid))
      throw Error('ORDER_UNREVIEWED_PROGRAM');
    const data=Buffer.from(ix.data);
    const acct=index=>keys.get(ix.accountKeyIndexes[index]);
    if(pid===ComputeBudgetProgram.programId.toBase58()){
      if(data[0]===2&&data.length===5){
        orderComputeLimit=BigInt(data.readUInt32LE(1));
        if(orderComputeLimit<1n||orderComputeLimit>1400000n)
          throw Error('ORDER_COMPUTE_LIMIT_INVALID');
      }else if(data[0]===3&&data.length===9){
        orderPriceMicroLamports=data.readBigUInt64LE(1);
      }else throw Error('ORDER_UNREVIEWED_COMPUTE_INSTRUCTION');
    }
    if(pid===SystemProgram.programId.toBase58()){
      if(data.length!==12||data.readUInt32LE(0)!==2||
         acct(0).toBase58()!==OWNER||!acct(1).equals(wsolAta)||
         data.readBigUInt64LE(4)>INPUT)
        throw Error('ORDER_UNAUTHORIZED_NATIVE_TRANSFER');
    }
    if(pid===TOKEN_PROGRAM_ID.toBase58()||
       pid===TOKEN_2022_PROGRAM_ID.toBase58()){
      const opcode=data[0];
      if(opcode===17){
        if(!acct(0).equals(wsolAta))
          throw Error('ORDER_WRONG_SYNC_NATIVE_ACCOUNT');
      }else if(opcode===9){
        if(!acct(0).equals(wsolAta)||
           !acct(1).equals(key.publicKey)||!acct(2).equals(key.publicKey))
          throw Error('ORDER_UNEXPECTED_TOKEN_ACCOUNT_CLOSE');
      }else throw Error('ORDER_UNAPPROVED_DIRECT_TOKEN_OPERATION');
    }
    if(pid===ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()){
      const mintAddr=acct(3),ownerAddr=acct(2),ata=acct(1);
      if(!ownerAddr.equals(key.publicKey)||
         !acct(5)?.equals(TOKEN_PROGRAM_ID)||
         ![SOL,USDC].includes(mintAddr.toBase58())||
         !ata.equals(getAssociatedTokenAddressSync(mintAddr,
           key.publicKey,false,TOKEN_PROGRAM_ID))||
         data.length>1||![0,1].includes(data[0]??0))
        throw Error('ORDER_UNAUTHORIZED_TOKEN_ACCOUNT_CREATE');
    }
  }
  const orderPriorityEstimate=orderPriceMicroLamports*orderComputeLimit/1000000n;
  event('ORDER_FEE_BUDGET',{leg:intent.leg,router:raw.router,
    computeUnitLimit:orderComputeLimit.toString(),
    computePriceMicroLamports:orderPriceMicroLamports.toString(),
    predictedPriorityLamports:orderPriorityEstimate.toString(),
    configuredFeeCapLamports:MAX_PRIORITY_FEE.toString()});
  if(orderPriorityEstimate > MAX_PRIORITY_FEE)
    throw Error('ORDER_PRIORITY_FEE_EXCEEDS_CAP');
  if(raw.router==='metis'&&payer===OWNER){
    // Reuse audited signer-side instruction allowlist from the bot.
    const {reviewStandaloneJupiterInstructions}=
      require('../bot/src/jupiterInstructionPolicy.ts');
    const formatted={
      source:'jupiter-v2-unexecuted-order',
      inputMint:intent.inputMint,outputMint:intent.outputMint,
      taker:OWNER,feePayer:OWNER,requiredSigners:[OWNER],
      inputAmountBaseUnits:intent.inputAmountBaseUnits,
      expectedOutputAmountBaseUnits:String(raw.outAmount),
      transactionBase64:raw.transaction,transactionBytes:rawBytes.length,
      messageVersion:'v0',router:'metis',readyForAutomaticExecution:false,
      signed:false,broadcast:false,
    };
    await reviewStandaloneJupiterInstructions(formatted,conn);
  }
  const validHeight=Number(raw.lastValidBlockHeight);
  if(raw.router==='jupiterz'){
    // RFQ quotes expire quickly. Reject if no usable timestamp exists.
    let until=Number(raw.expireAt);
    if(Number.isFinite(until)&&until<10000000000)until*=1000;
    if(!Number.isFinite(until))until=Date.parse(String(raw.expireAt));
    if(!Number.isFinite(until)||until<=Date.now())
      throw Error('JUPITERZ_RFQ_EXPIRED_OR_UNKNOWN_TIMESTAMP');
  }else if(!Number.isSafeInteger(validHeight)||
    validHeight<await conn.getBlockHeight('confirmed'))
    throw Error('ORDER_LAST_VALID_HEIGHT_EXPIRED');
  if(preflightOnly){
    // Public wallet identity only; never creates a signature or POST.
    // The quote is not a funded proof, but the assembled transaction and
    // program ownership must pass the exact same checks as funded execution.
    event('ORDER_BUY_PRE_SIGN_PREFLIGHT',{router:raw.router,
      intendedInputBaseUnits:intent.inputAmountBaseUnits,
      selectedProgramIds:programs.filter(p=>expectedPrograms.includes(p)),
      requiredSignatures:tx.message.header.numRequiredSignatures,
      signed:false,broadcast:false});
    return {router:raw.router,validated:true};
  }
  tx.sign([key]); // partial; RFQ market maker may co-sign at /execute
  const signedOwn=tx.signatures[signerIdx];
  if(!signedOwn||signedOwn.every(b=>b===0))
    throw Error('ORDER_OWNER_SIGNATURE_MISSING');
  // On aggregator single-signer routes, locally simulate signed bytes.
  // RFQ may intentionally need the counterparty's signature at /execute.
  if(tx.message.header.numRequiredSignatures===1){
    const sim=await conn.simulateTransaction(tx,{
      sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'});
    if(!sim.value||sim.value.err!==null)
      throw Error('ORDER_SIGNED_SIMULATION_FAILED');
  }
  // RFQ's final signature may be added by MM; checkpoint by wallet signature
  // and requestId before one POST. Never auto resend an uncertain request.
  durableCommit(bs58.encode(signedOwn),Buffer.from(tx.message.serialize()),intent.leg);
  evidence.broadcastCount++;
  const response=await postOne('https://api.jup.ag/swap/v2/execute',{
    signedTransaction:Buffer.from(tx.serialize()).toString('base64'),
    requestId:raw.requestId,
  });
  const signedResult=response.parsed;
  if(!signedResult||typeof signedResult.signature!=='string'||
    signedResult.signature.length<60)
    throw Error('ORDER_EXECUTE_RESULT_UNKNOWN_NO_RESUBMISSION');
  const signature=signedResult.signature;
  event('ORDER_EXECUTE_RESULT',{router:raw.router,signature,
    providerStatus:signedResult.status,providerCode:signedResult.code});
  // Trust only independently finalized on-chain settlement, not provider success.
  return await waitFinalReceipt(conn,signature,Buffer.from(tx.message.serialize()),
    intent,raw.router,'order');
}
function buildInstruction(raw){
  if(!raw||typeof raw.programId!=='string'||!Array.isArray(raw.accounts)||
     typeof raw.data!=='string')throw Error('BUILD_INSTRUCTION_INVALID');
  const programId=new PublicKey(raw.programId);
  const keys=raw.accounts.map(k=>{
    const key=new PublicKey(k.pubkey);
    if(k.isSigner&&key.toBase58()!==OWNER)
      throw Error('BUILD_UNEXPECTED_ADDITIONAL_SIGNER');
    return {pubkey:key,isSigner:k.isSigner===true,isWritable:k.isWritable===true};
  });
  const bytes=Buffer.from(raw.data,'base64');
  if(bytes.toString('base64')!==raw.data)
    throw Error('BUILD_INSTRUCTION_ENCODING');
  return new TransactionInstruction({programId,keys,data:bytes});
}
function lookupTables(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return [];
  const entries=Object.entries(raw);
  if(entries.length>8)throw Error('BUILD_LOOKUP_TABLES_TOO_MANY');
  return entries.map(([address,list])=>{
    if(!Array.isArray(list)||list.length>256)
      throw Error('BUILD_LOOKUP_TABLE_INVALID');
    return new AddressLookupTableAccount({
      key:new PublicKey(address),state:{
        deactivationSlot:BigInt('18446744073709551615'),
        lastExtendedSlot:0,lastExtendedSlotStartIndex:0,
        addresses:list.map(s=>new PublicKey(s)),
      }});
  });
}
async function buildLane(conn,key,intent,{preflightOnly=false}={}){
  const query=new URLSearchParams({
    inputMint:intent.inputMint,outputMint:intent.outputMint,
    amount:intent.inputAmountBaseUnits,taker:OWNER,slippageBps:'100',
  });
  // Build returns Metis instructions; Jito bundle route filtering is a separate test.
  const b=await requestJson('https://api.jup.ag/swap/v2/build?'+query);
  assertSpotIntent(b,intent);
  evidence.router='metis';
  if(b.transactionVersion!=null&&Number(b.transactionVersion)!==0)
    throw Error('BUILD_V1_NOT_SUPPORTED_IN_QA');
  if(!b.swapInstruction||b.swapInstruction.programId!==METIS)
    throw Error('BUILD_MAIN_SWAP_NOT_METIS');
  if(b.tipInstruction)throw Error('BUILD_UNEXPECTED_TIP_NO_TIP_REQUESTED');
  if(!b.blockhashWithMetadata||!Array.isArray(b.blockhashWithMetadata.blockhash)||
    b.blockhashWithMetadata.blockhash.length!==32)
    throw Error('BUILD_BLOCKHASH_INVALID');
  const lastValid=b.blockhashWithMetadata.lastValidBlockHeight;
  if(!Number.isSafeInteger(lastValid)||lastValid<await conn.getBlockHeight('confirmed'))
    throw Error('BUILD_BLOCKHASH_EXPIRED');
  const hash=bs58.encode(Buffer.from(b.blockhashWithMetadata.blockhash));
  const tables=lookupTables(b.addressesByLookupTableAddress);
  const setup=(b.setupInstructions||[]).map(buildInstruction);
  const cleanup=b.cleanupInstruction?[buildInstruction(b.cleanupInstruction)]:[];
  const others=(b.otherInstructions||[]).map(buildInstruction);
  const compute=(b.computeBudgetInstructions||[]).map(buildInstruction);
  const swap=buildInstruction(b.swapInstruction);
  // Defend against unexpected SystemProgram transfers and compute spikes.
  const rawSteps=[...setup,swap,...cleanup,...others];
  const permitted=new Set([
    METIS,SystemProgram.programId.toBase58(),
    'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    'TokenzQdBNbLqP5VEhdkAS6EPF6txFVk2zC1v7v8bZ',
    'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
    ComputeBudgetProgram.programId.toBase58(),
  ]);
  const {TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID,ASSOCIATED_TOKEN_PROGRAM_ID,
    getAssociatedTokenAddressSync}=botRequire('@solana/spl-token');
  const owner=key.publicKey;
  const wrappedAta=getAssociatedTokenAddressSync(new PublicKey(SOL),owner,false,
    TOKEN_PROGRAM_ID);
  let swapIxs=0;
  for(const ix of rawSteps){
    const p=ix.programId.toBase58();
    if(!permitted.has(p))throw Error('BUILD_UNREVIEWED_TOP_LEVEL_PROGRAM');
    if(p===METIS){swapIxs++;if(ix!==swap)
      throw Error('BUILD_METIS_INSTRUCTION_OUTSIDE_SWAP');}
    if(ix.programId.equals(ComputeBudgetProgram.programId))
      throw Error('BUILD_COMPUTE_PROGRAM_OUTSIDE_COMPUTE_SECTION');
    if(ix.programId.equals(SystemProgram.programId)){
      if(ix.data.length!==12||ix.data.readUInt32LE(0)!==2||
        ix.keys[0]?.pubkey.toBase58()!==OWNER||
        !ix.keys[1]?.pubkey.equals(wrappedAta)||
        ix.data.readBigUInt64LE(4)>INPUT)
        throw Error('BUILD_UNAUTHORIZED_SYSTEM_TRANSFER');
    }
    if(ix.programId.equals(TOKEN_PROGRAM_ID)||ix.programId.equals(TOKEN_2022_PROGRAM_ID)){
      const opcode=ix.data[0];
      if(opcode===17){
        if(!ix.keys[0]?.pubkey.equals(wrappedAta))
          throw Error('BUILD_SYNC_NATIVE_NON_WSOLA');
      }else if(opcode===9){
        if(!ix.keys[0]?.pubkey.equals(wrappedAta)||
          !ix.keys[1]?.pubkey.equals(owner)||
          !ix.keys[2]?.pubkey.equals(owner))
          throw Error('BUILD_CLOSE_NON_OWNER_WSOLA');
      }else throw Error('BUILD_UNAPPROVED_DIRECT_TOKEN_OPERATION');
    }
    if(ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)){
      const mintKey=ix.keys[3]?.pubkey;
      const ataKey=ix.keys[1]?.pubkey;
      const ownerKey=ix.keys[2]?.pubkey;
      const tokenProg=ix.keys[5]?.pubkey;
      if(!mintKey||!ataKey||!ownerKey?.equals(owner)||
        !tokenProg?.equals(TOKEN_PROGRAM_ID)||
        ![SOL,USDC].includes(mintKey.toBase58())||
        !ataKey.equals(getAssociatedTokenAddressSync(
          mintKey,owner,false,TOKEN_PROGRAM_ID))||
        ![0,1].includes(ix.data[0]??0)||ix.data.length>1)
        throw Error('BUILD_UNAUTHORIZED_ASSOCIATED_TOKEN_CREATE');
    }
  }
  if(swapIxs!==1)throw Error('BUILD_REQUIRES_ONE_METIS_SWAP');
  let unitPrice=0n;
  for(const ix of compute){
    if(!ix.programId.equals(ComputeBudgetProgram.programId))
      throw Error('BUILD_INVALID_COMPUTE_PROGRAM');
    if(ix.data[0]===3&&ix.data.length===9)
      unitPrice=ix.data.readBigUInt64LE(1);
    else throw Error('BUILD_UNEXPECTED_COMPUTE_OPCODE');
  }
  if(unitPrice*1400000n/1000000n>MAX_PRIORITY_FEE)
    throw Error('BUILD_PRIORITY_FEE_TOO_HIGH');
  const finalIxs=[...rawSteps]; // Add only verified compute price + dynamic limit.
  const make=(limit,recentBlockhash=hash)=>new VersionedTransaction(new TransactionMessage({
    payerKey:key.publicKey,recentBlockhash,
    instructions:[
      ComputeBudgetProgram.setComputeUnitLimit({units:limit}),
      ...compute,...finalIxs,
    ],
  }).compileToV0Message(tables));
  const pre=make(1400000);
  if(pre.serialize().length>1232)throw Error('BUILD_TX_TOO_LARGE');
  const preliminary=await conn.simulateTransaction(pre,{
    commitment:'confirmed',replaceRecentBlockhash:true,sigVerify:false});
  if(!preliminary.value||preliminary.value.err!==null)
    throw Error('BUILD_COMPUTE_PREFLIGHT_FAILED');
  const units=Math.min(1400000,Math.max(120000,
    Math.ceil((preliminary.value.unitsConsumed||1000000)*1.2)));
  // Jupiter's returned blockhash can be unfamiliar to the submission RPC.
  // The first preflight deliberately replaces the hash and therefore cannot
  // establish that this hash will be accepted when the transaction is signed.
  // Refresh from the SAME RPC used for simulation and submission instead.
  const originalHashValid=await conn.isBlockhashValid(hash,{
    commitment:'confirmed'}).then(x=>x.value).catch(()=>null);
  const recent=await conn.getLatestBlockhash('confirmed');
  if(!recent?.blockhash||!Number.isSafeInteger(recent.lastValidBlockHeight))
    throw Error('BUILD_RPC_FRESH_BLOCKHASH_UNAVAILABLE');
  let tx=make(units,recent.blockhash);
  if(tx.serialize().length>1232)throw Error('BUILD_FINAL_TX_TOO_LARGE');
  let unsigned=await conn.simulateTransaction(tx,{
    commitment:'confirmed',replaceRecentBlockhash:false,sigVerify:false});
  event('BUILD_BLOCKHASH_AND_UNSIGNED_CHECK',{
    leg:intent.leg,originalJupiterHashRecognized:originalHashValid,
    refreshedFromSigningRpc:true,simulationErr:unsigned?.value?.err??null,
    unitsConsumed:unsigned?.value?.unitsConsumed??null,
    signed:false,broadcast:false,
  });
  if(!unsigned?.value||unsigned.value.err!==null)
    throw Error('BUILD_FRESH_UNSIGNED_SIMULATION_FAILED_'+
      JSON.stringify(unsigned?.value?.err??'NO_VALUE').slice(0,160));
  if(preflightOnly){
    event('BUILD_BUY_PRE_SIGN_PREFLIGHT',{router:'metis',
      intendedInputBaseUnits:intent.inputAmountBaseUnits,
      computeUnits:units,serializedBytes:tx.serialize().length,
      signed:false,broadcast:false});
    return {router:'metis',validated:true};
  }
  tx.sign([key]);
  if(tx.message.staticAccountKeys[0].toBase58()!==OWNER||
     tx.message.header.numRequiredSignatures!==1)
    throw Error('BUILD_INVALID_SIGNER_LAYOUT');
  const checked=await conn.simulateTransaction(tx,{
    commitment:'confirmed',replaceRecentBlockhash:false,sigVerify:true});
  if(!checked.value||checked.value.err!==null){
    const reason=JSON.stringify(checked?.value?.err??'NO_VALUE').slice(0,170);
    const logs=checked?.value?.logs||[];
    event('BUILD_SIGNED_SIMULATION_DIAGNOSTIC',{
      leg:intent.leg,reason,lastProgramLogs:logs.slice(-4).map(s=>String(s).slice(0,130)),
      signed:true,broadcast:false,
    });
    throw Error('BUILD_SIGNED_MAINNET_SIMULATION_FAILED_'+reason);
  }
  const signature=bs58.encode(Buffer.from(tx.signatures[0]));
  event('BUILD_SIGNED_READY',{leg:intent.leg,signature,computeUnits:units,
    forJitoBundleRequested:false,
    submissionTransport:'RPC_NOT_JITO_BUNDLE'});
  durableCommit(signature,Buffer.from(tx.message.serialize()),intent.leg);
  evidence.broadcastCount++;
  // One exact send. No SDK execute() and no hidden RPC retries.
  let sendError=null;
  try{
    const returned=await conn.sendRawTransaction(tx.serialize(),{
      skipPreflight:false,maxRetries:0,
    });
    if(returned!==signature)throw Error('BUILD_BROADCAST_SIGNATURE_MISMATCH');
  }catch(error){sendError=cleanError(error);}
  // Even when transport failed, transaction might have landed. Reconcile the
  // originally signed signature; never build or send a replacement.
  event('BUILD_SUBMISSION',{signature,transportError:sendError});
  return await waitFinalReceipt(conn,signature,Buffer.from(tx.message.serialize()),
    intent,'metis','build');
}
async function ownedUsdc(conn,key){
  const rows=await conn.getParsedTokenAccountsByOwner(key.publicKey,{
    mint:new PublicKey(USDC)},'finalized');
  let units=0n;
  for(const row of rows.value){
    const info=row.account.data?.parsed?.info;
    if(info?.mint!==USDC||info?.owner!==OWNER)
      throw Error('WALLET_TOKEN_ACCOUNT_IDENTITY_INVALID');
    const amount=info?.tokenAmount?.amount;
    if(typeof amount!=='string'||!/^(0|[1-9][0-9]*)$/.test(amount))
      throw Error('WALLET_TOKEN_BALANCE_INVALID');
    units+=BigInt(amount);
  }
  return units;
}
function selfTest(){
  const {LEGS,nextIntent,newLedger}=require('./jupiter-order-build-contracts.cjs');
  if(INPUT!==1000000n||MAX_TOTAL_SOL_DEBIT>9000000n||
     LEGS.length!==8||LEGS.filter(l=>l.direction==='buy').length!==4||
     LEGS.filter(l=>l.direction==='sell').length!==4)
    throw Error('SELF_TEST_BUDGET_OR_SEQUENCE_MISMATCH');
  const first=nextIntent(newLedger());
  if(first.leg!=='order-buy-a'||first.inputAmountBaseUnits!=='1000000')
    throw Error('SELF_TEST_FIRST_LEG_INVALID');
  // Check the actual functions exist: the four-leg path below is the only
  // permitted funded mode. We do not load a key or make network calls here.
  if(typeof orderLane!=='function'||typeof buildLane!=='function'||
     typeof waitFinalReceipt!=='function')throw Error('SELF_TEST_EXECUTORS_MISSING');
  event('SELF_TEST_OK',{sequence:LEGS.map(x=>x.name),
    maxInputEachBuyLamports:INPUT.toString(),
    noPrivateKeyLoaded:true,neverSubmitInSelfTest:true});
}
async function preflightNoSigner(){
  if(!process.env.RPC_URL?.startsWith('https://'))
    throw Error('PREFLIGHT_RPC_MISSING');
  // Not even a generated private key is loaded in this path.
  const conn=new Connection(process.env.RPC_URL,{
    commitment:'confirmed',disableRetryOnRateLimit:true});
  const publicSigner={publicKey:new PublicKey(OWNER)};
  const buy=makeIntent('buy',INPUT.toString(),'preflight-buy');
  const order=await orderLane(conn,publicSigner,buy,{preflightOnly:true});
  await sleep(process.env.JUPITER_API_KEY?1150:2300);
  const build=await buildLane(conn,publicSigner,buy,{preflightOnly:true});
  if(!order.validated||!build.validated)
    throw Error('PREFLIGHT_BUY_EXECUTABLE_CANDIDATE_MISSING');
  // Validate the sell adapters too. Historical USDC already belongs to
  // the owner following the earlier finalized funded Order buy; this is a
  // read-only quote/construction probe and never sells those tokens.
  const owned=await ownedUsdc(conn,publicSigner);
  const sellAmount=20000n;
  if(owned<sellAmount)throw Error('PREFLIGHT_PUBLIC_WALLET_USDC_TOO_LOW');
  const sell=makeIntent('sell',sellAmount.toString(),'preflight-sell');
  await sleep(process.env.JUPITER_API_KEY?1150:2300);
  const orderSell=await orderLane(conn,publicSigner,sell,{preflightOnly:true});
  await sleep(process.env.JUPITER_API_KEY?1150:2300);
  const buildSell=await buildLane(conn,publicSigner,sell,{preflightOnly:true});
  if(!orderSell.validated||!buildSell.validated)
    throw Error('PREFLIGHT_SELL_EXECUTABLE_CANDIDATE_MISSING');
  event('ORDER_AND_BUILD_MAINNET_BUY_SELL_TRANSACTION_PREFLIGHT_PASS',{
    buy:{orderRouter:order.router,buildRouter:build.router},
    sell:{orderRouter:orderSell.router,buildRouter:buildSell.router},
    publicUsdcBalanceBaseUnits:owned.toString(),
    signaturesCreated:0,transactionBroadcasts:0});
}
async function main(){
  if(process.argv[2]==='--self-test'){selfTest();return;}
  if(process.argv[2]==='--preflight'){await preflightNoSigner();return;}
  if(process.argv[2]!=='--funded'||
     process.env.ACCEPTANCE_LANE!=='order-build-8leg')
    throw Error('FUNDED_EIGHT_LEG_MODE_REQUIRED');
  if(process.env.DRY_RUN!=='false'||process.env.QA_LIVE_APPROVAL!==
    'EXPLICIT_FUNDED_JUPITER_ORDER_BUILD_TEST')
    throw Error('FUNDED_OWNER_APPROVAL_GATE_NOT_MET');
  if(process.env.GITHUB_RUN_ATTEMPT!=='1'||!process.env.GITHUB_RUN_ID)
    throw Error('FUNDED_WORKFLOW_RETRY_OR_NON_ACTION_BLOCKED');
  if(!process.env.RPC_URL||!process.env.RPC_URL.startsWith('https://'))
    throw Error('RPC_URL_NOT_CONFIGURED');
  const {newLedger,nextIntent,addVerifiedReceipt,outcome}=
    require('./jupiter-order-build-contracts.cjs');
  const key=readOwnerKey();
  const conn=new Connection(process.env.RPC_URL,{
    commitment:'confirmed',disableRetryOnRateLimit:true});
  await verifyWalletBudget(conn,key);
  const [startingSol,startingUsdc]=await Promise.all([
    conn.getBalance(key.publicKey,'finalized'),ownedUsdc(conn,key)]);
  evidence.startingSolLamports=String(startingSol);
  evidence.startingUsdcBaseUnits=startingUsdc.toString();
  let ledger=newLedger();
  let totalBuyDebit=0n;
  for(let ordinal=0;ordinal<8;ordinal++){
    const intent=nextIntent(ledger);
    if(!intent)throw Error('EIGHT_LEG_SEQUENCE_ENDED_TOO_EARLY');
    if(intent.direction==='buy')await verifyWalletBudget(conn,key);
    if(intent.direction==='sell'){
      const held=await ownedUsdc(conn,key);
      if(held<BigInt(intent.inputAmountBaseUnits))
        throw Error('UNFUNDED_SELL_INTENT_BLOCKED');
    }
    event('BEGIN_FUNDED_LEG',{step:ordinal+1,name:intent.leg,
      direction:intent.direction,channel:intent.channel,
      inputBaseUnits:intent.inputAmountBaseUnits});
    // Each leg quotes afresh and sends at most one signed transaction.
    // A pending/unknown receipt halts the remaining legs, even if a quote
    // from the other path is still available. No venue substitution.
    const proof=intent.channel==='order'
      ?await orderLane(conn,key,intent)
      :await buildLane(conn,key,intent);
    const actualOutput=intent.direction==='buy'
      ?proof.tokenDeltaBaseUnits:proof.nativeSolDeltaLamports;
    const verified={
      leg:intent.leg,channel:intent.channel,direction:intent.direction,
      signature:proof.signature,state:'finalized-verified',
      originalMessageVerified:proof.originalMessageVerified===true,
      slot:proof.finalizedSlot,
      inputAmountBaseUnits:intent.inputAmountBaseUnits,
      outputAmountBaseUnits:actualOutput,
      networkFeeLamports:String(proof.networkFeeLamports),
      router:proof.router,
    };
    ledger=addVerifiedReceipt(ledger,verified);
    if(intent.direction==='buy'){
      const thisBuyDebit= -BigInt(proof.nativeSolDeltaLamports);
      if(thisBuyDebit<INPUT||thisBuyDebit>MAX_TOTAL_SOL_DEBIT)
        throw Error('EIGHT_LEG_INDIVIDUAL_BUY_SOL_DEBIT_OUT_OF_BOUNDS');
      totalBuyDebit+=thisBuyDebit;
      if(totalBuyDebit>MAX_EIGHT_LEG_TOTAL_BUY_SOL_DEBIT)
        throw Error('EIGHT_LEG_CUMULATIVE_SOL_BUDGET_EXCEEDED');
    }
    if(ledger.step!==ordinal+1)throw Error('LEDGER_ADVANCE_INVALID');
    event('VERIFIED_EIGHT_LEG_PROGRESS',{
      completed:ledger.step,total:8,
      finalizedSignatures:ledger.uniqueSignatures.length,
      cumulativeBuySolDebitLamports:totalBuyDebit.toString(),
      acceptedRouter:proof.router,
    });
    // Jupiter's keyless tier requires pacing between API quote requests.
    if(ordinal<7)await sleep(process.env.JUPITER_API_KEY?1150:2300);
  }
  const result=outcome(ledger);
  if(!result.complete||!result.closedOwnedTestPositions||
     result.finalizedTransactions!==8||result.buildFinalized!==4||
     result.orderFinalized!==4||ledger.uniqueSignatures.length!==8)
    throw Error('EIGHT_LEG_SETTLEMENT_INCOMPLETE');
  const [endingSol,endingUsdc]=await Promise.all([
    conn.getBalance(key.publicKey,'finalized'),ownedUsdc(conn,key)]);
  evidence.endingSolLamports=String(endingSol);
  evidence.endingUsdcBaseUnits=endingUsdc.toString();
  evidence.netSolChangeLamports=(BigInt(endingSol)-BigInt(startingSol)).toString();
  evidence.netUsdcChangeBaseUnits=(endingUsdc-startingUsdc).toString();
  if(endingUsdc!==startingUsdc)
    throw Error('EIGHT_LEG_USDC_WALLET_NOT_RECONCILED');
  evidence.distinctOrderRouters=result.distinctOrderRouters;
  evidence.eightLegReceiptVerified=true;
  evidence.cumulativeBuySolDebitLamports=totalBuyDebit.toString();
  evidence.preexistingUsdcPreserved=endingUsdc===startingUsdc;
  finish('EIGHT_DISTINCT_FINALIZED_TRANSACTIONS_EXACT_USDC_RECONCILED',true);
}
main().catch(e=>{
  finish(cleanError(e),false);
  process.exitCode=1;
});
