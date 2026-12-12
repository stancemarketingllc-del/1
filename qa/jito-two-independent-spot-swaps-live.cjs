'use strict';
/**
 * ONE approved mainnet functional acceptance:
 * 2 independent tiny buys (RAY via Raydium CPMM, USDC via Raydium AMM v4)
 * packed into ONE Jito bundle + Jito tip, then individual sell of purchased
 * units, child token-account closure and exact-zero SOL sweep.
 *
 * Never a volume strategy, never same-market wash trading. One-shot only.
 * Outputs encrypted custody backup, signed transaction journals, public receipts.
 * No auto retries on ambiguous receipts; no hidden trading automation.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,VersionedTransaction}=req('@solana/web3.js');
const bs58=req('bs58');
const RAY='4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL='So11111111111111111111111111111111111111112';
const CPMM='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const AMM='675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='qa-independent-jito-ray-and-usdc-2026-12-11-v1';
const SESSION='qa_jito_two_independent_dex_buys_20261211_v1';
const CHILD_FUND_LAMPORTS=8_000_000,BUY_SOL=0.001,TIP_LAMPORTS=10000;
const APPROVAL='AUTHORIZE_TWO_MARKET_JITO_BUNDLE';
// Lower limit applies ONLY to owner-approved two-round workflow. Normal Jito
// standalone QA retains the original 0.04 SOL reserve; never accept <0.025.
const MIN_OWNER_LAMPORTS=Number(process.env.QA_MIN_OWNER_LAMPORTS??'40000000');
if(!Number.isSafeInteger(MIN_OWNER_LAMPORTS)||
  ![25000000,40000000].includes(MIN_OWNER_LAMPORTS))
  throw Error('UNSUPPORTED_QA_OWNER_RESERVE_LIMIT');
const live=process.argv[2]==='--live';
if(process.argv[2]!=='--live' && process.argv[2]!=='--preflight')
  throw Error('EXPLICIT_EXECUTION_MODE_REQUIRED');
if(live&&(
  process.env.BOT_JITO_QA_APPROVAL!==APPROVAL||
  process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
  process.env.GITHUB_RUN_ATTEMPT!=='1'||
  process.env.DRY_RUN!=='false'||
  process.env.JITO_ENABLED!=='true'
))throw Error('OWNER_APPROVAL_OR_PRODUCTION_MODE_MISSING');
if(!live&&process.env.DRY_RUN!=='true')throw Error('NO_BROADCAST_PREFLIGHT_REQUIRED');
if(!/^https:\/\//.test(process.env.RPC_URL||''))throw Error('HTTPS_RPC_REQUIRED');
const root=process.env.JITO_MULTI_QA_OUT;
if(!root||!path.isAbsolute(root))throw Error('OUTPUT_DIRECTORY_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const report={session:SESSION,live,stages:[],wallet:OWNER,
  limits:{childFundingLamports:CHILD_FUND_LAMPORTS,buySolEach:BUY_SOL,
    tipLamports:TIP_LAMPORTS,mainWalletMinimumLamports:MIN_OWNER_LAMPORTS},
  trades:[],custody:[],bundle:null,final:null};
const scrub=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,340);
function write(stage,value={}){
  report.stages.push({stage,...value});
  fs.writeFileSync(path.join(root,'public-results.json'),JSON.stringify(report,null,2),{mode:0o600});
  console.log('JITO_TWO_MARKET_QA_'+stage+' '+JSON.stringify(value));
}
const conn=new Connection(process.env.RPC_URL,{commitment:'confirmed'});
if(!live){
  for(const n of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])
    conn[n]=()=>{throw Error('MAINNET_BROADCAST_BLOCKED_BY_PREFLIGHT')};
}
async function tokenUnits(owner,mint){
  const reply=await conn.getParsedTokenAccountsByOwner(owner,{mint:new PublicKey(mint)},'finalized');
  const a=reply.value.map(r=>r.account.data.parsed.info.tokenAmount);
  let sum=0n,decimals=null;
  for(const x of a){
    if(decimals!==null&&decimals!==x.decimals)throw Error('MIXED_MINT_DECIMALS');
    decimals=x.decimals;sum+=BigInt(x.amount);
  }
  return {units:sum,decimals:decimals??6};
}
async function finalized(sig){
  for(let i=0;i<35;i++){
    const status=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
    if(status.value?.err)throw Error('ONCHAIN_TRANSACTION_FAILED '+sig+' '+JSON.stringify(status.value.err));
    if(status.value?.confirmationStatus==='finalized'){
      const tx=await conn.getParsedTransaction(sig,{commitment:'finalized',maxSupportedTransactionVersion:0});
      if(tx?.meta&&!tx.meta.err)return tx;
    }
    if(i<34)await new Promise(r=>setTimeout(r,1100));
  }
  throw Error('RECEIPT_UNRESOLVED_NO_RESUBMISSION '+sig);
}
async function fetchPool(mint,program){
  const u='https://api-v3.raydium.io/pools/info/mint?'+
    'mint1='+mint+'&mint2='+WSOL+'&poolType=all&poolSortField=liquidity'+
    '&sortType=desc&pageSize=100&page=1';
  const response=await fetch(u,{signal:AbortSignal.timeout(17000)});
  if(!response.ok)throw Error('POOL_API_HTTP_'+response.status);
  const j=await response.json();
  const pool=(j.data?.data||[]).find(p=>p.programId===program &&
    [p.mintA?.address,p.mintB?.address].includes(mint)&&
    [p.mintA?.address,p.mintB?.address].includes(WSOL));
  if(!pool)throw Error('KNOWN_POOL_NOT_FOUND '+mint);
  const owner=await conn.getAccountInfo(new PublicKey(pool.id),'finalized');
  if(!owner?.owner.equals(new PublicKey(program)))
    throw Error('POOL_ONCHAIN_PROGRAM_MISMATCH '+pool.id);
  return pool;
}
async function run(){
  let input;
  try{input=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
  catch{throw Error('OWNER_KEY_INVALID_JSON')};
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(input)||input.length!==64||
    input.some(n=>!Number.isInteger(n)||n<0||n>255))
    throw Error('OWNER_QA_BACKUP_REQUIRED');
  const ownerKey=Keypair.fromSecretKey(Uint8Array.from(input));input.fill(0);
  if(ownerKey.publicKey.toBase58()!==OWNER)throw Error('WRONG_OWNER_PUBLIC_KEY');
  const seed=crypto.createHmac('sha512',ownerKey.secretKey).update(LABEL).digest().subarray(0,32);
  const childKey=Keypair.fromSeed(seed);seed.fill(0);
  const child=childKey.publicKey.toBase58();
  report.childWallet=child;
  if((await conn.getGenesisHash())!==GENESIS)throw Error('NOT_MAINNET');
  const [mainBal,childBal,childHistory,childAccounts,pRAY,pUSDC,rayBefore,usdcBefore]=await Promise.all([
    conn.getBalance(ownerKey.publicKey,'finalized'),
    conn.getBalance(childKey.publicKey,'finalized'),
    conn.getSignaturesForAddress(childKey.publicKey,{limit:3,commitment:'finalized'}),
    conn.getTokenAccountsByOwner(childKey.publicKey,{programId:new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')},'finalized'),
    fetchPool(RAY,CPMM),fetchPool(USDC,AMM),
    tokenUnits(ownerKey.publicKey,RAY),tokenUnits(childKey.publicKey,USDC),
  ]);
  if(mainBal<MIN_OWNER_LAMPORTS||mainBal<CHILD_FUND_LAMPORTS+15000000)
    throw Error('OWNER_BELOW_APPROVED_QA_MINIMUM_NO_BROADCAST_'+MIN_OWNER_LAMPORTS);
  if(childBal!==0||childHistory.length||childAccounts.value.length||
    usdcBefore.units!==0n)throw Error('EXISTING_CHILD_STATE_NO_BROADCAST');
  write('PREFLIGHT_PASS',{mainLamports:mainBal,childLamports:childBal,
    mainRayPreexistingUnits:rayBefore.units.toString(),
    rayCpmmPool:pRAY.id,usdcAmmPool:pUSDC.id,
    distinctMints:true,distinctPrograms:true,noArtificialVolumeStrategy:true});
  if(!live)return;
  // Store the fully recoverable derived child with fsync BEFORE funding.
  process.env.SESSION_ENCRYPTION_KEY=crypto.createHmac('sha256',ownerKey.secretKey)
    .update('qa-jito-independent-two-markets-2026-12-11').digest('hex');
  process.env.SESSION_DIR=path.join(root,'sessions');
  process.env.TRADE_JOURNAL_DIR=path.join(root,'trade-journal');
  process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
  process.env.BOT_SESSION_ID=SESSION;
  const Wallet=req('./wallet').default;
  const {swapConfig}=req('./swapConfig');
  const {sendSol,saveSession}=req('./utility');
  const {closeTokenAccountsAndSendBalance}=req('./addedOptions');
  const {readCustodyTokenInventory}=req('./custodyInventory');
  const {sendJitoBundle}=req('./jito');
  const {listTradeJournal}=req('./tradeJournal');
  const RaydiumSwap=req('./RaydiumSwap').default;
  if(swapConfig.DRY_RUN||!swapConfig.JITO_ENABLED||
    swapConfig.SESSION_ENCRYPTION_KEY!==process.env.SESSION_ENCRYPTION_KEY)
    throw Error('BOT_SIGNED_BUNDLE_LIVE_RUNTIME_UNSAFE');
  const admin=Wallet.fromPrivateKey(bs58.encode(ownerKey.secretKey),0);
  const kid=Wallet.fromPrivateKey(bs58.encode(childKey.secretKey),1);
  const file=SESSION+'_session.json';
  fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
  if(!await saveSession(admin,[kid],process.env.SESSION_DIR,'IndependentJitoSwapQA',
    new Date().toISOString(),RAY,null,file))throw Error('ENCRYPTED_WALLET_BACKUP_FAILED');
  const saved=JSON.parse(fs.readFileSync(path.join(process.env.SESSION_DIR,file),'utf8'));
  if(!saved.admin.privateKey.includes(':')||
    !saved.wallets[0].privateKey.includes(':')||
    saved.wallets[0].address!==child)throw Error('ENCRYPTED_CHILD_BACKUP_UNVERIFIED');
  write('ENCRYPTED_BACKUP_OK',{childWallet:child,backupVerified:true});
  // EXACTLY one funding transfer, no platform distribution or launch fee.
  const fundingSig=await sendSol(admin,childKey.publicKey,
    CHILD_FUND_LAMPORTS/1e9,conn,CHILD_FUND_LAMPORTS);
  report.custody.push({stage:'fund',signature:fundingSig});
  await finalized(fundingSig);
  const funded=await conn.getBalance(childKey.publicKey,'finalized');
  if(funded!==CHILD_FUND_LAMPORTS)
    throw Error('CHILD_FUNDING_BALANCE_UNCERTAIN_NO_BROADCAST');
  write('CHILD_FUNDED',{signature:fundingSig,lamports:funded});
  const raydex=new RaydiumSwap(process.env.RPC_URL,admin.privateKey);
  const usdcdex=new RaydiumSwap(process.env.RPC_URL,kid.privateKey);
  const tx1=await raydex.buildTx('buy',BUY_SOL,RAY,pRAY,'CPMM',0.03);
  const tx2=await usdcdex.buildTx('buy',BUY_SOL,USDC,pUSDC,'AMM',0.03);
  const signed=[tx1,tx2];
  for(let i=0;i<2;i++){
    const tx=signed[i],expected=i===0?ownerKey.publicKey:childKey.publicKey,
      program=i===0?CPMM:AMM;
    if(!(tx instanceof VersionedTransaction)||
      !tx.message.staticAccountKeys[0]?.equals(expected)||
      tx.signatures[0]?.every(x=>x===0))throw Error('UNSIGNED_OR_WRONG_PAYER_SWAP');
    const programs=tx.message.compiledInstructions.map(ix=>
      tx.message.staticAccountKeys[ix.programIdIndex]?.toBase58()||'lookup');
    if(!programs.includes(program))throw Error('SWAP_WRONG_ONCHAIN_DEX_PROGRAM');
    if(!(await conn.isBlockhashValid(tx.message.recentBlockhash,{commitment:'confirmed'})).value)
      throw Error('SIGNED_SWAP_BLOCKHASH_EXPIRED_NO_BROADCAST');
  }
  write('TWO_SWAPS_SIGNED',{markets:['RAY/WSOL CPMM','USDC/WSOL AMM-v4'],
    bothFeePayersDistinct:true,buySolPerWallet:BUY_SOL});
  // One sendBundle HTTP request. The production helper writes every signed
  // signature to the fsynced trade journal, polls and reconciles same-slot.
  const bundle=await sendJitoBundle(signed,conn,ownerKey,TIP_LAMPORTS,SESSION);
  report.bundle={bundleId:bundle.bundleId,status:bundle.status,
    signatures:bundle.signatures};
  write('BUNDLE_RESPONSE',report.bundle);
  if(bundle.status!=='landed'||bundle.signatures?.length!==2)
    throw Error('JITO_TRADE_BUNDLE_OUTCOME_UNKNOWN_NO_AUTOMATIC_RETRY');
  const journal=listTradeJournal(SESSION);
  if(journal.length!==3||journal.some(x=>x.state!=='confirmed')||
    new Set(journal.map(x=>x.slot)).size!==1)
    throw Error('BUNDLE_THREE_CONFIRMED_SAME_SLOT_JOURNAL_REQUIRED');
  await Promise.all(journal.map(x=>finalized(x.signature)));
  const [rayAfter,usdcAfter]=await Promise.all([
    tokenUnits(ownerKey.publicKey,RAY),tokenUnits(childKey.publicKey,USDC)
  ]);
  const rayDelta=rayAfter.units-rayBefore.units;
  const usdcDelta=usdcAfter.units-usdcBefore.units;
  if(rayDelta<=0n||usdcDelta<=0n)throw Error('BUNDLE_ACQUIRED_TOKEN_DELTA_MISSING');
  write('TWO_LIVE_BUYS_FINALIZED',{slot:journal[0].slot,
    bundleId:bundle.bundleId,rayBoughtUnits:rayDelta.toString(),
    usdcBoughtUnits:usdcDelta.toString(),
    signatures:journal.map(x=>x.signature)});
  const sellRay=await raydex.swap('sell',Number(rayDelta)/Math.pow(10,rayAfter.decimals),
    RAY,pRAY,'CPMM',0.05);
  report.trades.push({stage:'sellRay',signature:sellRay});write('RAY_SELL_SUBMITTED',{signature:sellRay});
  await finalized(sellRay);
  const sellUSDC=await usdcdex.swap('sell',Number(usdcDelta)/Math.pow(10,usdcAfter.decimals),
    USDC,pUSDC,'AMM',0.05);
  report.trades.push({stage:'sellUSDC',signature:sellUSDC});write('USDC_SELL_SUBMITTED',{signature:sellUSDC});
  await finalized(sellUSDC);
  const rayFinal=await tokenUnits(ownerKey.publicKey,RAY);
  const childUsdcFinal=await tokenUnits(childKey.publicKey,USDC);
  if(rayFinal.units!==rayBefore.units||childUsdcFinal.units!==0n)
    throw Error('PREEXISTING_OWNER_TOKENS_OR_CHILD_TOKENS_CHANGED');
  write('TWO_LIVE_SELLS_FINALIZED',{rayFinalUnits:rayFinal.units.toString(),
    existingRayPreserved:true,childUSDCUnits:childUsdcFinal.units.toString()});
  await closeTokenAccountsAndSendBalance(admin,[kid],USDC,conn);
  const [finalChild,remaining]=await Promise.all([
    conn.getBalance(childKey.publicKey,'finalized'),
    readCustodyTokenInventory(conn,childKey.publicKey)
  ]);
  if(finalChild!==0||remaining.length!==0)
    throw Error('CHILD_CUSTODY_NOT_FULLY_RECOVERED_NO_RETRY');
  report.final={confirmed:true,bundleId:bundle.bundleId,slot:journal[0].slot,
    bundleSignatures:journal.map(x=>x.signature),sellSignatures:[sellRay,sellUSDC],
    childFinalLamports:finalChild,childTokenAccounts:remaining.length,
    originalOwnerRayPreserved:true};
  write('ALL_LIVE_BUNDLE_TRADES_AND_CUSTODY_PASS',report.final);
}
run().catch(e=>{write('STOPPED',{error:scrub(e),
  childWallet:report.childWallet||null,
  note:'If a broadcast happened, reconcile signed receipts and archived encrypted child key; DO NOT rerun.'});
  process.exitCode=1;
});
