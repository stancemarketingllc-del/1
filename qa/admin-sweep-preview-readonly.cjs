'use strict';
/**
 * GitHub Actions preflight: read-only proof of admin signer identity, recovered
 * source-key coverage and finalized mainnet SOL balances. No build or send.
 */
const fs=require('node:fs'),path=require('node:path');
const {signerInventory}=require('./admin-sweep-key-utils.cjs');
const scope=JSON.parse(fs.readFileSync(path.join(__dirname,'consolidation-wallet-public-inventory.json'),'utf8'));
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const err=e=>String(e?.message||e).replace(/https?:\/\/[^\s"<>]+/gi,'[RPC URL]').slice(0,180);
async function run(){
 if(!/^https:\/\//.test(process.env.RPC_URL||''))throw Error('RPC_URL_NOT_CONFIGURED_IN_ENV');
 const signers=signerInventory();
 const known=new Map(scope.addresses.map(x=>[x.address,x]));
 const active=scope.requiredActivePublicKeys;
 const unknown=signers.sources.map(x=>x.address).filter(a=>!known.has(a));
 const knownSigners=signers.sources.map(x=>x.address).filter(a=>known.has(a));
 const missing=active.filter(x=>!knownSigners.includes(x) && x!==signers.admin?.address);
 const adminIsQaSession=signers.admin?.address==='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
 let reqId=0;
 const query=async(method,params)=>{
  for(let i=0;i<3;i++){
   try{
    const r=await fetch(process.env.RPC_URL,{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:++reqId,method,params}),
      signal:AbortSignal.timeout(18000)});
    if(!r.ok)throw Error('RPC_HTTP_'+r.status);
    const j=await r.json();
    if(j.error)throw Error('RPC_RESULT_ERROR_'+method);
    return j.result;
   }catch(e){if(i===2)throw e;await new Promise(done=>setTimeout(done,(i+1)*700))}
  }
 };
 if((await query('getGenesisHash',[]))!==GENESIS)throw Error('NOT_SOLANA_MAINNET');
 const addressList=scope.addresses.map(x=>x.address);
 const snapshot=await query('getMultipleAccounts',[addressList,{commitment:'finalized',encoding:'base64'}]);
 if(snapshot.value.length!==addressList.length)throw Error('RPC_INCOMPLETE_SCOPE');
 const live=scope.addresses.map((w,i)=>({
   address:w.address,group:w.group,lamports:snapshot.value[i]?.lamports||0,
   tokenAccountsAtPriorAudit:w.tokenAccounts,hasKey:knownSigners.includes(w.address)
 }));
 const walletAdmin=signers.admin?.address||null;
 let adminLamports=null;
 if(walletAdmin){
  if(known.has(walletAdmin))adminLamports=live.find(x=>x.address===walletAdmin).lamports;
  else adminLamports=(await query('getBalance',[walletAdmin,{commitment:'finalized'}])).value;
 }
 const available=live.filter(x=>x.hasKey&&x.address!==walletAdmin);
 const totalWalletSol=live.filter(x=>x.group!=='exclude_platform_fee_wallet')
   .reduce((v,x)=>v+x.lamports,0);
 const tokenPrograms=[
  ['SPL','TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
  ['Token2022','TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']
 ];
 const sourceTokenHealth=[];
 for(const address of knownSigners.filter(x=>x!==walletAdmin)){
  for(const [program,programId] of tokenPrograms){
   const found=await query('getTokenAccountsByOwner',[
    address,{programId},{commitment:'finalized',encoding:'jsonParsed'}
   ]);
   for(const item of found.value||[]){
    const info=item.account?.data?.parsed?.info;
    if(!info)throw Error('CANNOT_PARSE_SOURCE_TOKEN_ACCOUNT');
    const mint=info.mint;
    const mintInfo=await query('getAccountInfo',[mint,{
     encoding:'jsonParsed',commitment:'finalized'
    }]);
    const frozen=String(info.state||'').toLowerCase()==='frozen';
    const freezeAuthority=mintInfo.value?.data?.parsed?.info?.freezeAuthority??null;
    sourceTokenHealth.push({
     sourceWallet:address,tokenAccount:item.pubkey,mint,program,
     state:info.state||'unknown',frozen,rawAmount:info.tokenAmount?.amount,
     freezeAuthority,canThawWithAdminOrSource:!!freezeAuthority&&
      (freezeAuthority===walletAdmin||freezeAuthority===address)
    });
   }
  }
 }
 const frozenSources=[...new Set(sourceTokenHealth.filter(x=>x.frozen&&x.rawAmount!=='0').map(x=>x.sourceWallet))];
 const frozenSolOnlySources=available.filter(x=>frozenSources.includes(x.address)&&x.lamports>100_000);
 const normalRecoverSources=available.filter(x=>!frozenSources.includes(x.address));
 const report={
  schemaVersion:1,checkedAt:new Date().toISOString(),chain:'solana-mainnet-beta',
  scannedPublicAddresses:live.length,previouslyActiveWallets:active.length,
  adminConfigured:!!walletAdmin,adminWallet:walletAdmin,
  adminSecretNames:signers.adminNames,adminSol:adminLamports===null?null:adminLamports/1e9,
  adminIsQaSession,adminAppearsInAuditedScope:!!walletAdmin&&known.has(walletAdmin),
  availableSourceAddresses:available.map(x=>x.address),availableSourceCount:available.length,
  availableSourceTokenHealth:sourceTokenHealth,frozenNonzeroSourceWallets:frozenSources,
  frozenSolOnlySourceAddresses:frozenSolOnlySources.map(x=>x.address),
  frozenSolOnlySourceSolBeforeFee:frozenSolOnlySources.reduce((v,x)=>v+x.lamports,0)/1e9,
  knownSourceBalanceSol:available.reduce((v,x)=>v+x.lamports,0)/1e9,
  missingActiveSourceKeyAddresses:missing,missingActiveSourceKeyCount:missing.length,
  unknownSourceKeyAddresses:unknown,
  historicalWalletSolExcludingFee:totalWalletSol/1e9,
  readyForAvailableSweep:adminIsQaSession&&adminLamports>=30_000_000&&(normalRecoverSources.length>0||frozenSolOnlySources.length>0)&&unknown.length===0,
  readyForCompleteSweep:adminIsQaSession&&adminLamports>=30_000_000&&available.length>0&&missing.length===0&&unknown.length===0&&frozenSources.length===0,
  warning:'Frozen-token source wallets permit SOL-only recovery with signed simulation, but their frozen tokens/rent remain untouched and full consolidation is not complete. All live transfers require an explicit manual run.',
  privateKeysLogged:false,signedTransactions:0,broadcasts:0
 };
 const root=process.env.SWEEP_EVIDENCE_DIR||path.join(process.cwd(),'sweep-evidence');
 fs.mkdirSync(root,{recursive:true,mode:0o700});
 fs.writeFileSync(path.join(root,'public-preview.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
 console.log('ADMIN_SWEEP_READ_ONLY_PREVIEW '+JSON.stringify(report));
 console.log('ADMIN_SWEEP_READINESS '+JSON.stringify({
  adminConfigured:report.adminConfigured,available:available.length,missing:missing.length,
  readyAvailable:report.readyForAvailableSweep,readyComplete:report.readyForCompleteSweep
 }));
}
run().catch(e=>{console.error('SWEEP_PREFLIGHT_STOPPED '+err(e));process.exitCode=1});
