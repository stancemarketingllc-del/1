'use strict';
// Mainnet READ-ONLY diagnostic of the EXACT pinned Raydium SDK v2 build APIs.
// Do not import owner credentials; synthetic ephemeral owner is unfunded.
const path=require('path');
const {createRequire}=require('module');
const req=createRequire(path.resolve('bot/src/package.json'));
const {Connection,Keypair,PublicKey}=req('@solana/web3.js');
const {Raydium,TxVersion,CREATE_CPMM_POOL_PROGRAM,CREATE_CPMM_POOL_FEE_ACC}=req('@raydium-io/raydium-sdk-v2');
const BN=req('bn.js');
const tokenProgram='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const RAY='4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL='So11111111111111111111111111111111111111112';
const report={readOnly:true,source:'pinned raydium SDK v2',noWalletSecrets:true,noBroadcast:true,results:{}};
const rpc=process.env.RPC_URL;if(!rpc||!/^https:\/\//.test(rpc))throw Error('MAINNET_HTTPS_RPC_REQUIRED');
const conn=new Connection(rpc,{commitment:'finalized'});
for(const m of ['sendTransaction','sendRawTransaction','sendEncodedTransaction'])
  conn[m]=()=>{throw Error('MAINNET_BROADCAST_FORBIDDEN')};
const safe=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/gi,'[REDACTED RPC URL]').slice(0,280);
async function main(){
  if(await conn.getGenesisHash()!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
    throw Error('WRONG_SOLANA_CLUSTER');
  const owner=Keypair.generate();
  const [balance,rayMint,usdcMint,configs]=await Promise.all([
    conn.getBalance(owner.publicKey,'finalized'),
    conn.getParsedAccountInfo(new PublicKey(RAY),'finalized'),
    conn.getParsedAccountInfo(new PublicKey(USDC),'finalized'),
    fetch('https://api-v3.raydium.io/main/cpmm-config',
      {signal:AbortSignal.timeout(16000)}).then(x=>x.json())
  ]);
  if(balance!==0)throw Error('EPHEMERAL_QA_OWNER_UNEXPECTED_FUNDS');
  const cfgRecords=Array.isArray(configs?.data)?configs.data:[];
  report.results.mintChecks={RAY:rayMint.value?.data?.parsed?.info?.decimals,
    USDC:usdcMint.value?.data?.parsed?.info?.decimals};
  report.results.sdkConstants={
    programId:CREATE_CPMM_POOL_PROGRAM?.toBase58?.()||null,
    feeAccount:CREATE_CPMM_POOL_FEE_ACC?.toBase58?.()||null,
    configCount:cfgRecords.length,
    feeTiers:cfgRecords.slice(0,8).map(c=>({index:c.index,tradeFeeRate:c.tradeFeeRate,createPoolFee:c.createPoolFee}))
  };
  const raydium=await Raydium.load({
    owner,connection:conn,cluster:'mainnet',disableFeatureCheck:true,
    disableLoadToken:true,blockhashCommitment:'finalized'
  });
  const liveCfg=await raydium.api.getCpmmConfigs();
  const feeConfig=liveCfg.find(x=>Number(x.index)===0)||liveCfg[0];
  if(!feeConfig)throw Error('CPMM_FEECONFIG_UNAVAILABLE');
  report.results.sdkFeeConfig={
    foundCount:liveCfg.length,index:feeConfig.index,id:feeConfig.id,
    feeRate:feeConfig.tradeFeeRate,createPoolFee:feeConfig.createPoolFee
  };
  // Build-only. DO NOT call execute. The ephemeral wallet is not funded.
  // Building will show whether transaction/extInfo are present on this SDK.
  const input={
    programId:CREATE_CPMM_POOL_PROGRAM,
    poolFeeAccount:CREATE_CPMM_POOL_FEE_ACC,
    mintA:{address:RAY,decimals:6,programId:tokenProgram},
    mintB:{address:WSOL,decimals:9,programId:tokenProgram},
    mintAAmount:new BN('100000'), // 0.1 RAY
    mintBAmount:new BN('1000000'), // 0.001 wSOL
    startTime:new BN(0),
    feeConfig,associatedOnly:false,ownerInfo:{useSOLBalance:true},
    txVersion:TxVersion.V0,
    computeBudgetConfig:{units:600000,microLamports:50000},
  };
  try{
    const built=await raydium.cpmm.createPool(input);
    const tx=built.transaction;
    report.results.createPoolBuild={
      ok:true,keys:Object.keys(built),hasExecute:typeof built.execute==='function',
      hasTransaction:!!tx,transactionType:tx?.constructor?.name||null,
      instructionPrograms:tx?.message?.compiledInstructions?.map(ix=>
        tx.message.staticAccountKeys[ix.programIdIndex]?.toBase58()||'lookup-table')
        .slice(0,20)||[],
      extInfoKeys:Object.keys(built.extInfo||{}),
      poolId:built.extInfo?.address?.poolId?.toBase58?.()||null,
      lpMint:built.extInfo?.address?.lpMint?.toBase58?.()||null,
      transactionSignatures:tx?.signatures?.length||null
    };
  }catch(e){
    report.results.createPoolBuild={
      ok:false,reason:safe(e),classification:'build only, no pool created'
    };
  }
  // Check Raydium's real SOL-quoted CPMM pools for unrelated assets.
  const query=async mint=>{
    const endpoint='https://api-v3.raydium.io/pools/info/mint?'+
      'mint1='+mint+'&mint2='+WSOL+'&poolType=all&poolSortField=liquidity&sortType=desc&pageSize=20&page=1';
    const response=await fetch(endpoint,{signal:AbortSignal.timeout(14000)});
    if(!response.ok)throw Error('RAYDIUM_POOL_SEARCH_HTTP_'+response.status);
    const j=await response.json();
    return (j.data?.data||[]).filter(p=>
      p.programId===CREATE_CPMM_POOL_PROGRAM.toBase58()&&
      [p.mintA?.address,p.mintB?.address].includes(mint)&&
      [p.mintA?.address,p.mintB?.address].includes(WSOL)
    ).slice(0,3).map(p=>({id:p.id,programId:p.programId,
      mintA:p.mintA?.address,mintB:p.mintB?.address,
      liquidity:p.tvl||p.liquidityUsd||null,type:p.type}));
  };
  report.results.verifiedSolCpmmPools={
    RAY:await query(RAY),USDC:await query(USDC)
  };
  if(!Array.isArray(report.results.verifiedSolCpmmPools.RAY)||
     !Array.isArray(report.results.verifiedSolCpmmPools.USDC))
    throw Error('POOL_DISCOVERY_INVALID');
  console.log('RAYDIUM_MAINNET_READ_ONLY_BUILDER_PROBE '+JSON.stringify(report));
}
main().catch(e=>{
  report.error=safe(e);
  console.error('RAYDIUM_MAINNET_BUILDER_PROBE_FAILED '+JSON.stringify(report));
  process.exitCode=1;
});
