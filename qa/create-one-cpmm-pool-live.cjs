'use strict';
/**
 * Raydium CPMM MAINNET creation acceptance.
 * Requires separate owner approval and >=0.28 SOL BEFORE any broadcast.
 * Creates ONE fresh test SPL mint, seeds a tiny publicly visible CPMM pool
 * through the bot's production Jito sender, verifies pool vaults and LP mint.
 * Permanent Raydium creation fee 0.15 SOL is NONREFUNDABLE.
 * Never burns LP, never auto-trades, never pretends a dry-run created a pool.
 */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createRequire}=require('module'),req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,Transaction,SystemProgram,VersionedTransaction}=req('@solana/web3.js');
const {
  createInitializeMintInstruction,createAssociatedTokenAccountInstruction,
  createMintToInstruction,getAssociatedTokenAddressSync,getMinimumBalanceForRentExemptMint,
  getMint,TOKEN_PROGRAM_ID,MINT_SIZE,
}=req('@solana/spl-token');
const {Raydium,TxVersion,CREATE_CPMM_POOL_PROGRAM,CREATE_CPMM_POOL_FEE_ACC}
  =req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js'),bs58=req('bs58');
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const WSOL='So11111111111111111111111111111111111111112';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LABEL='qa-cpmm-new-mint-pool-2026-12-11-v1';
const SESSION='qa_cpmm_new_mint_pool_20261211_v1';
const APPROVAL='AUTHORIZE_ONE_REAL_CPMM_POOL_WITH_NONREFUNDABLE_FEE';
const MIN_OWNER_LAMPORTS=280000000; // 0.28 SOL
const TOKEN_SUPPLY=100000000000n;   // 100,000 test tokens at decimals=6
const POOL_TOKEN_UNITS=20000000000n; // 20,000 tokens
const POOL_SOL_LAMPORTS=5000000;    // 0.005 SOL
const JITO_TIP=10000;
const live=process.argv[2]==='--live';
if(!['--live','--preflight'].includes(process.argv[2]))
  throw Error('EXPLICIT_MODE_REQUIRED');
if(live&&(process.env.CPMM_QA_APPROVAL!==APPROVAL||
  process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||
  process.env.GITHUB_RUN_ATTEMPT!=='1'||
  process.env.DRY_RUN!=='false'||
  process.env.JITO_ENABLED!=='true'))
  throw Error('REAL_CPMM_POOL_SPENDING_APPROVAL_REQUIRED');
if(!live&&process.env.DRY_RUN!=='true')throw Error('PREFLIGHT_ONLY_NO_BROADCAST');
const rpc=process.env.RPC_URL;
if(!rpc||!/^https:\/\//.test(rpc))throw Error('RPC_URL_REQUIRED');
const root=process.env.CPMM_QA_OUT;
if(!root||!path.isAbsolute(root))throw Error('ABSOLUTE_RECOVERY_OUTPUT_DIR_REQUIRED');
fs.mkdirSync(root,{recursive:true,mode:0o700});
const state={session:SESSION,mode:live?'LIVE':'PREVIEW',expected:{
  protocolNonRefundablePoolCreationFeeLamports:150000000,
  conservativeRequiredStartingLamports:MIN_OWNER_LAMPORTS,
  tokenSupplyUnits:TOKEN_SUPPLY.toString(),
  poolTokenUnits:POOL_TOKEN_UNITS.toString(),
  initialSolLiquidityLamports:POOL_SOL_LAMPORTS,
  jitoTipLamports:JITO_TIP
},stages:[],pool:null,publicToken:null};
function stage(name,data={}){
  state.stages.push({name,...data});
  fs.writeFileSync(path.join(root,'public-results.json'),
    JSON.stringify(state,null,2),{mode:0o600});
  console.log('CPMM_POOL_QA_'+name+' '+JSON.stringify(data));
}
const safe=e=>String(e?.message??e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,450);
const conn=new Connection(rpc,{commitment:'confirmed'});
if(!live){
  for(const n of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
    conn[n]=()=>{throw Error('BROADCAST_PROHIBITED_PREVIEW')};
}
async function finalized(signature){
  for(let i=0;i<40;i++){
    const status=await conn.getSignatureStatus(signature,{searchTransactionHistory:true});
    if(status.value?.err)
      throw Error('CHAIN_TX_FAILED '+signature+' '+JSON.stringify(status.value.err));
    if(status.value?.confirmationStatus==='finalized'){
      const tx=await conn.getParsedTransaction(signature,{
        commitment:'finalized',maxSupportedTransactionVersion:0
      });
      if(tx?.meta&&!tx.meta.err)return tx;
    }
    if(i<39)await new Promise(r=>setTimeout(r,1200));
  }
  throw Error('SIGNED_RECEIPT_UNVERIFIED_STOP_NO_RETRY '+signature);
}
async function main(){
  let raw;try{raw=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
  catch{throw Error('UNREADABLE_OWNER_BACKUP')};
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(raw)||raw.length!==64||
     raw.some(x=>!Number.isInteger(x)||x<0||x>255))
    throw Error('PROTECTED_OWNER_KEY_REQUIRED');
  const adminKey=Keypair.fromSecretKey(Uint8Array.from(raw));raw.fill(0);
  if(adminKey.publicKey.toBase58()!==OWNER)throw Error('UNEXPECTED_OWNER');
  const seed=crypto.createHmac('sha512',adminKey.secretKey).update(LABEL).digest().subarray(0,32);
  const mintKey=Keypair.fromSeed(seed);seed.fill(0);
  const mint=mintKey.publicKey.toBase58();state.publicToken=mint;
  if((await conn.getGenesisHash())!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
  const [balance,alreadyMint,cpmmProgram,feeReceiver,rent]=await Promise.all([
    conn.getBalance(adminKey.publicKey,'finalized'),
    conn.getAccountInfo(mintKey.publicKey,'finalized'),
    conn.getAccountInfo(CREATE_CPMM_POOL_PROGRAM,'finalized'),
    conn.getAccountInfo(CREATE_CPMM_POOL_FEE_ACC,'finalized'),
    getMinimumBalanceForRentExemptMint(conn)
  ]);
  if(alreadyMint)throw Error('DETERMINISTIC_TEST_MINT_ALREADY_EXISTS_NEVER_DUPLICATE');
  if(!cpmmProgram?.executable||!feeReceiver)throw Error('RAYDIUM_MAINNET_PROGRAM_OR_FEE_ACCOUNT_NOT_VALID');
  stage('READ_ONLY_VERIFIED',{adminBalanceLamports:balance,
    freshTestMint:mint,mainnetProgram:CREATE_CPMM_POOL_PROGRAM.toBase58(),
    sdkFeeReceiver:CREATE_CPMM_POOL_FEE_ACC.toBase58(),
    mintRentLamports:rent,
    sufficientFunds:balance>=MIN_OWNER_LAMPORTS});
  if(!live)return;
  if(balance<MIN_OWNER_LAMPORTS)throw Error('UNDERFUNDED_CPMM_POOL_NO_BROADCAST: require 0.28 SOL minimum');
  process.env.SESSION_ENCRYPTION_KEY=crypto.createHmac('sha256',adminKey.secretKey)
    .update('cpmm-mainnet-create-qa-backup-v1').digest('hex');
  process.env.SESSION_DIR=path.join(root,'sessions');
  process.env.TRADE_JOURNAL_DIR=path.join(root,'trade-journal');
  process.env.CUSTODY_JOURNAL_DIR=path.join(root,'custody-journal');
  process.env.BOT_SESSION_ID=SESSION;
  const Wallet=req('./wallet').default;
  const {swapConfig}=req('./swapConfig');
  const {saveSession}=req('./utility');
  const {submitCustodyTransfer}=req('./custodySettlement');
  const {sendJitoBundle}=req('./jito');
  const {listTradeJournal}=req('./tradeJournal');
  if(swapConfig.DRY_RUN||!swapConfig.JITO_ENABLED||
    swapConfig.SESSION_ENCRYPTION_KEY!==process.env.SESSION_ENCRYPTION_KEY)
    throw Error('LIVE_POOL_RUNTIME_UNSAFE');
  const admin=Wallet.fromPrivateKey(bs58.encode(adminKey.secretKey),0);
  const mintWallet=Wallet.fromPrivateKey(bs58.encode(mintKey.secretKey),1);
  const file=SESSION+'_session.json';
  fs.mkdirSync(process.env.SESSION_DIR,{recursive:true,mode:0o700});
  if(!await saveSession(admin,[mintWallet],process.env.SESSION_DIR,
    'RaydiumCpmmPoolQA',new Date().toISOString(),mint,null,file))
    throw Error('ENCRYPTED_MINT_BACKUP_FAILED');
  const saved=JSON.parse(fs.readFileSync(
    path.join(process.env.SESSION_DIR,file),'utf8'));
  if(!saved.admin.privateKey.includes(':')||
    saved.wallets[0].address!==mint||
    !saved.wallets[0].privateKey.includes(':'))
    throw Error('ENCRYPTED_MINT_BACKUP_NOT_VERIFIED');
  stage('ENCRYPTED_MINT_BACKUP_OK',{mintAddress:mint});
  // Phase 1: initialize unique SPL mint and create owner ATA in ONE signed,
  // durable custody-journaled transaction. Mint authority stays with owner
  // during QA, freeze authority is null. No token burn or LP lock.
  const ownerATA=getAssociatedTokenAddressSync(
    mintKey.publicKey,adminKey.publicKey);
  const mintTx=new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey:adminKey.publicKey,newAccountPubkey:mintKey.publicKey,
      lamports:rent,space:MINT_SIZE,programId:TOKEN_PROGRAM_ID
    }),
    createInitializeMintInstruction(mintKey.publicKey,6,adminKey.publicKey,null),
    createAssociatedTokenAccountInstruction(
      adminKey.publicKey,ownerATA,adminKey.publicKey,mintKey.publicKey),
    createMintToInstruction(mintKey.publicKey,ownerATA,adminKey.publicKey,
      TOKEN_SUPPLY)
  );
  const mintSig=await submitCustodyTransfer(conn,mintTx,adminKey,[mintKey],{sessionId:SESSION});
  stage('NEW_SPL_MINT_SUBMITTED',{mintSig,mintAddress:mint});
  await finalized(mintSig);
  const info=await getMint(conn,mintKey.publicKey,'finalized');
  if(info.decimals!==6||info.supply!==TOKEN_SUPPLY||info.freezeAuthority!==null)
    throw Error('MINT_SUPPLY_OR_AUTHORITY_NOT_VERIFIED');
  stage('NEW_SPL_MINT_FINALIZED',{mintSig,mintAddress:mint,
    tokenSupplyUnits:info.supply.toString()});
  // Phase 2: Build with exactly the same SDK CPMM method + index-0 fee
  // config as the production dashboard and CLI source paths.
  const raydium=await Raydium.load({
    owner:adminKey,connection:conn,cluster:'mainnet',disableFeatureCheck:true,
    disableLoadToken:true,blockhashCommitment:'finalized'
  });
  await raydium.account.fetchWalletTokenAccounts({forceUpdate:true});
  const configs=await raydium.api.getCpmmConfigs();
  const config=configs.find(c=>Number(c.index)===0);
  if(!config||String(config.createPoolFee)!=='150000000')
    throw Error('CPMM_LIVE_FEE_CONFIG_UNEXPECTED_NO_POOL_SEND');
  const built=await raydium.cpmm.createPool({
    programId:CREATE_CPMM_POOL_PROGRAM,poolFeeAccount:CREATE_CPMM_POOL_FEE_ACC,
    mintA:{address:mint,decimals:6,programId:TOKEN_PROGRAM_ID.toBase58()},
    mintB:{address:WSOL,decimals:9,programId:TOKEN_PROGRAM_ID.toBase58()},
    mintAAmount:new BN(POOL_TOKEN_UNITS.toString()),
    mintBAmount:new BN(POOL_SOL_LAMPORTS.toString()),
    startTime:new BN(0),feeConfig:config,associatedOnly:true,
    ownerInfo:{useSOLBalance:true},txVersion:TxVersion.V0,
    computeBudgetConfig:{units:600000,microLamports:50000}
  });
  const poolId=built.extInfo?.address?.poolId?.toBase58?.();
  const lpMint=built.extInfo?.address?.lpMint?.toBase58?.();
  const vaultA=built.extInfo?.address?.vaultA?.toBase58?.();
  const vaultB=built.extInfo?.address?.vaultB?.toBase58?.();
  const tx=built.transaction;
  if(!(tx instanceof VersionedTransaction)||!poolId||!lpMint||!vaultA||!vaultB)
    throw Error('POOL_BUILDER_MISSING_SIGNED_V0_OR_DERIVED_ADDRESSES');
  if(await conn.getAccountInfo(new PublicKey(poolId),'finalized'))
    throw Error('CPMM_POOL_ALREADY_EXISTS_REFUSE_DUPLICATE');
  const allSigners=[adminKey,...(built.signers||[]).filter(k=>!k.publicKey.equals(adminKey.publicKey))];
  tx.sign(allSigners);
  if(!tx.message.staticAccountKeys[0]?.equals(adminKey.publicKey)||
    tx.signatures.some(sig=>sig.every(x=>x===0)))
    throw Error('POOL_TX_MISSING_FEE_PAYER_OR_SIGNER');
  const programs=tx.message.compiledInstructions.map(ix=>
    tx.message.staticAccountKeys[ix.programIdIndex]?.toBase58()||'lookup');
  if(!programs.includes(CREATE_CPMM_POOL_PROGRAM.toBase58()))
    throw Error('CPMM_PROGRAM_NOT_IN_SIGNED_TRANSACTION');
  const sim=await fetch(rpc,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:7,method:'simulateTransaction',params:[
      Buffer.from(tx.serialize()).toString('base64'),
      {encoding:'base64',sigVerify:true,replaceRecentBlockhash:false,commitment:'confirmed'}
    ]}),signal:AbortSignal.timeout(24000)
  });
  if(!sim.ok)throw Error('CPMM_SIGNED_SIM_HTTP_'+sim.status);
  const simData=await sim.json();
  if(simData.error||simData.result?.value?.err)
    throw Error('CPMM_POOL_SIMULATION_NOT_ACCEPTED_NO_BROADCAST '+
      JSON.stringify(simData.error||simData.result?.value?.err).slice(0,250));
  state.pool={poolId,lpMint,vaultA,vaultB,mint,feeReceiver:CREATE_CPMM_POOL_FEE_ACC.toBase58()};
  stage('POOL_SIGNED_SIMULATION_PASS',{...state.pool,
    simulationComputeUnits:simData.result.value.unitsConsumed,
    createPoolFeeLamports:String(config.createPoolFee)});
  // One real Jito bundle containing the pool-init transaction and 10k tip.
  const response=await sendJitoBundle([tx],conn,adminKey,JITO_TIP,SESSION);
  state.pool.bundleId=response.bundleId;
  stage('POOL_BUNDLE_RESPONSE',{bundleId:response.bundleId,status:response.status,
    poolId,lpMint});
  if(response.status!=='landed')throw Error('POOL_BUNDLE_STATUS_UNCERTAIN_NO_RETRY');
  const journal=listTradeJournal(SESSION);
  if(journal.length!==2||journal.some(x=>x.state!=='confirmed')||
    new Set(journal.map(x=>x.slot)).size!==1)
    throw Error('POOL_BUNDLE_ATOMIC_RECEIPTS_NOT_PROVEN');
  await Promise.all(journal.map(x=>finalized(x.signature)));
  const [poolAccount,vaultAAmt,vaultBAmt,lpInfo,lpATA,ownerMint]=await Promise.all([
    conn.getAccountInfo(new PublicKey(poolId),'finalized'),
    conn.getTokenAccountBalance(new PublicKey(vaultA),'finalized'),
    conn.getTokenAccountBalance(new PublicKey(vaultB),'finalized'),
    getMint(conn,new PublicKey(lpMint),'finalized'),
    conn.getTokenAccountsByOwner(adminKey.publicKey,{mint:new PublicKey(lpMint)},'finalized'),
    getMint(conn,mintKey.publicKey,'finalized')
  ]);
  if(!poolAccount?.owner.equals(CREATE_CPMM_POOL_PROGRAM) ||
     BigInt(vaultAAmt.value.amount)<=0n ||
     BigInt(vaultBAmt.value.amount)<=0n ||
     lpInfo.supply<=0n ||
     lpATA.value.length<1 ||
     ownerMint.supply!==TOKEN_SUPPLY)
    throw Error('CREATED_POOL_LP_OR_RESERVES_NOT_VERIFIED');
  state.pool={...state.pool,confirmed:true,
    bundleSignatures:journal.map(x=>x.signature),
    slot:journal[0].slot,lpSupplyUnits:lpInfo.supply.toString(),
    vaultAUnits:vaultAAmt.value.amount,vaultBUnits:vaultBAmt.value.amount,
    ownerLPAccountCount:lpATA.value.length};
  stage('REAL_MAINNET_CPMM_POOL_AND_LP_VERIFIED',state.pool);
}
main().catch(e=>{
  stage('STOPPED',{error:safe(e),mintAddress:state.publicToken||null,
    poolId:state.pool?.poolId||null,
    safety:'If mint or pool submitted, reconcile archived receipts and encrypted keys. Never rerun.'});
  process.exitCode=1;
});
