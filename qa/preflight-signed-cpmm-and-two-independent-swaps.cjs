'use strict';
/**
 * SIGNED, READ-ONLY preview for two unrelated spot swaps plus CPMM pool build.
 * Uses actual RPC + pinned SDK but deliberately BLOCKS every send method.
 * The second temporary signer never receives SOL and is never broadcast.
 * No replacement trade, no platform fee, no pool deployment.
 */
const path=require('path'),{createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey,VersionedTransaction}=req('@solana/web3.js');
const {Raydium,TxVersion,CREATE_CPMM_POOL_PROGRAM,CREATE_CPMM_POOL_FEE_ACC}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js'),bs58=req('bs58');
const RaydiumSwap=req('./RaydiumSwap').default;
const RAY='4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R';
const BONK='DezXAZ8z7PnrnRJjz3wXBoRgixCaKG7YaB1pPB263';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL='So11111111111111111111111111111111111111112';
const PROGRAM=CREATE_CPMM_POOL_PROGRAM.toBase58();
const AMM_PROGRAM='675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const OWNER='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const rpc=process.env.RPC_URL;
if(!rpc||!/^https:\/\//.test(rpc))throw Error('MAINNET_RPC_REQUIRED');
if(process.env.JITO_ENABLED==='true')throw Error('JITO_SUBMISSION_NOT_ALLOWED_IN_PREVIEW');
const redact=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[RPC URL hidden]').slice(0,290);
const report={
  mode:'READ_ONLY',actualMainnet:true,noBroadcast:true,
  walletKeysUploaded:false,balancesRequiredForExecution:false,
  attempts:{},poolBuilder:{},walletSolLamports:null,assetBalances:{}
};
async function getPool(mint){
  const url='https://api-v3.raydium.io/pools/info/mint?'+
    'mint1='+mint+'&mint2='+WSOL+'&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=100&page=1';
  const response=await fetch(url,{signal:AbortSignal.timeout(14000)});
  if(!response.ok)throw Error('RAYDIUM_POOL_SEARCH_HTTP_'+response.status);
  const j=await response.json();
  const pools=j.data?.data||[];
  const hits=pools.filter(p=>
    [PROGRAM,AMM_PROGRAM].includes(p.programId) &&
    [p.mintA?.address,p.mintB?.address].includes(mint)&&
    [p.mintA?.address,p.mintB?.address].includes(WSOL));
  // Use a real CPMM for RAY and an unrelated AMM v4 for USDC.
  // AMM builder requires the FULL Raydium pool record, not just its id.
  const selected=hits.find(p=>p.programId===(mint===RAY?PROGRAM:AMM_PROGRAM))||hits[0];
  return selected?{
    id:selected.id,programId:selected.programId,
    poolType:selected.programId===PROGRAM?'CPMM':'AMM',
    mintA:selected.mintA?.address,mintB:selected.mintB?.address,
    liquidity:selected.tvl||null,sdkPoolInfo:selected
  }:null;
}
async function main(){
  let secret;try{secret=JSON.parse(process.env.QA_WALLET_BACKUP_JSON||'null')}
  catch{throw Error('OWNER_BACKUP_FORMAT_INVALID')};
  delete process.env.QA_WALLET_BACKUP_JSON;
  if(!Array.isArray(secret)||secret.length!==64||
     secret.some(v=>!Number.isInteger(v)||v<0||v>255))throw Error('OWNER_BACKUP_UNAVAILABLE');
  const owner=Keypair.fromSecretKey(Uint8Array.from(secret));secret.fill(0);
  if(owner.publicKey.toBase58()!==OWNER)throw Error('QA_OWNER_KEY_MISMATCH');
  const conn=new Connection(rpc,{commitment:'confirmed'});
  if((await conn.getGenesisHash())!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
    throw Error('NOT_MAINNET');
  // Defense in depth: all SDK and swap modules use this same guarded connection.
  for(const key of ['sendRawTransaction','sendTransaction','sendEncodedTransaction'])
    conn[key]=()=>{throw Error('MAINNET_BROADCAST_PROHIBITED_IN_PREVIEW')};
  const second=Keypair.generate(); // NEVER funded; its secret never logged/persisted.
  const [ownerBalance,poolRAY,poolBONK,poolUSDC,mintAccount,ownerRAY,feeConfigs]=await Promise.all([
    conn.getBalance(owner.publicKey,'finalized'),
    getPool(RAY),getPool(BONK),getPool(USDC),
    conn.getParsedAccountInfo(new PublicKey(RAY),'finalized'),
    conn.getParsedTokenAccountsByOwner(owner.publicKey,{mint:new PublicKey(RAY)},'finalized'),
    // Uses the actual installed SDK and current config, not a hardcoded fee.
    (async()=>{const sdk=await Raydium.load({
      owner,connection:conn,cluster:'mainnet',disableFeatureCheck:true,
      disableLoadToken:true,blockhashCommitment:'finalized'
    });return {sdk,configs:await sdk.api.getCpmmConfigs()}})()
  ]);
  report.walletSolLamports=ownerBalance;
  report.assetBalances.RAY=(ownerRAY.value||[]).map(x=>x.account.data.parsed.info.tokenAmount.amount);
  const publicPool=p=>p&&({
    id:p.id,programId:p.programId,poolType:p.poolType,
    mintA:p.mintA,mintB:p.mintB,liquidity:p.liquidity
  });
  report.pools={RAY:publicPool(poolRAY),BONK:publicPool(poolBONK),USDC:publicPool(poolUSDC)};
  report.sdkFeeAccount=CREATE_CPMM_POOL_FEE_ACC.toBase58();
  const secondPool=poolUSDC||poolBONK;
  const secondMint=poolUSDC?USDC:BONK;
  if(!poolRAY||!secondPool)throw Error('DISTINCT_VERIFIED_MAINNET_RAYDIUM_POOLS_NOT_FOUND');
  const runBuild=async(signer,mint,pool)=>{
    const swap=new RaydiumSwap(rpc,bs58.encode(signer.secretKey));
    swap.connection=conn;
    const tx=await swap.buildTx('buy',0.001,mint,pool.sdkPoolInfo,pool.poolType,0.03);
    if(!(tx instanceof VersionedTransaction))throw Error('DEX_BUILDER_DID_NOT_RETURN_V0');
    if(!tx.message.staticAccountKeys[0].equals(signer.publicKey))
      throw Error('DEX_BUILDER_PAYER_MISMATCH');
    if(tx.signatures[0].every(x=>x===0))throw Error('DEX_BUILDER_UNSIGNED');
    const programs=tx.message.compiledInstructions.map(ix=>
      tx.message.staticAccountKeys[ix.programIdIndex]?.toBase58()||'address-lookup');
    if(!programs.includes(pool.programId))throw Error('DEX_BUILDER_WRONG_PROGRAM');
    return {
      token:mint,poolId:pool.id,signed:true,payerRole:signer===owner?'admin':'ephemeral',
      instructionCount:programs.length,programId:pool.programId,poolType:pool.poolType,
      blockhashValid:(await conn.isBlockhashValid(
        tx.message.recentBlockhash,{commitment:'confirmed'})).value,
      txBytes:tx.serialize().length,
    };
  };
  for(const [name,signer,mint,pool] of [
    ['main_wallet_RAY_buy',owner,RAY,poolRAY],
    ['unfunded_temporary_wallet_independent_buy',second,secondMint,secondPool]
  ]){
    try{report.attempts[name]={ok:true,...await runBuild(signer,mint,pool)}}
    catch(e){report.attempts[name]={ok:false,reason:redact(e)}}
  }
  // Pool construction preview using ACTUAL admin's existing RAY ATA.
  // Never call execute, do not sign or submit the pool transaction.
  try{
    const {sdk,configs}=feeConfigs;
    await sdk.account.fetchWalletTokenAccounts({forceUpdate:true});
    const feeConfig=configs.find(c=>Number(c.index)===0);
    if(!feeConfig)throw Error('STANDARD_FEE_CONFIG_MISSING');
    const built=await sdk.cpmm.createPool({
      programId:CREATE_CPMM_POOL_PROGRAM,
      poolFeeAccount:CREATE_CPMM_POOL_FEE_ACC,
      mintA:{address:RAY,decimals:6,programId:'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'},
      mintB:{address:WSOL,decimals:9,programId:'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'},
      mintAAmount:new BN('10000'), // 0.01 RAY
      mintBAmount:new BN('1000000'), // 0.001 SOL
      startTime:new BN(0),feeConfig,
      associatedOnly:true,ownerInfo:{useSOLBalance:true},
      txVersion:TxVersion.V0,
      computeBudgetConfig:{units:600000,microLamports:50000},
    });
    const tx=built.transaction;
    report.poolBuilder={
      built:true,hasTransaction:tx instanceof VersionedTransaction,
      hasExecute:typeof built.execute==='function',
      returnedKeys:Object.keys(built),
      poolId:built.extInfo?.address?.poolId?.toBase58?.()||null,
      lpMint:built.extInfo?.address?.lpMint?.toBase58?.()||null,
      programId:PROGRAM,
      sdkFeeReceiver:CREATE_CPMM_POOL_FEE_ACC.toBase58(),
      sdkCreateFeeLamports:String(feeConfig.createPoolFee||'150000000'),
      estimatedPoolRentAndOtherLamports:50000000,
      alreadyExistingRAYWSOLPool:true,
      mainnetPoolCreationNotAttempted:true
    };
    if(!(tx instanceof VersionedTransaction))
      throw Error('CPMM_SDK_DID_NOT_RETURN_TRANSACTION');
    const programList=tx.message.compiledInstructions.map(x=>
      tx.message.staticAccountKeys[x.programIdIndex]?.toBase58()||'address-lookup');
    report.poolBuilder.hasCpmmInstruction=programList.includes(PROGRAM);
    if(!report.poolBuilder.hasCpmmInstruction)
      throw Error('CPMM_POOL_BUILD_WITHOUT_MAINNET_PROGRAM');
  }catch(e){
    report.poolBuilder={...report.poolBuilder,built:false,error:redact(e)};
  }
  console.log('TWO_SWAP_AND_POOL_SIGNED_PREVIEW '+JSON.stringify(report));
  // Guarded preview can fail for the unfunded second wallet; report the
  // precise funding/dependency blocker rather than inventing a pass.
  if(!report.attempts.main_wallet_RAY_buy?.ok || !report.poolBuilder.built ||
    !report.poolBuilder.hasCpmmInstruction)throw Error('SIGNED_BUILDER_PREVIEW_INCOMPLETE');
}
main().catch(e=>{
  console.error('TWO_SWAP_AND_POOL_SIGNED_PREVIEW_FAILED '+redact(e));
  process.exitCode=1;
});
