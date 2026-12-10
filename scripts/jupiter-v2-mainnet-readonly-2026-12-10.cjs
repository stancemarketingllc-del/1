/**
 * Real Jupiter Swap V2 /order + Solana mainnet simulation, read-only.
 * NO private keys, signTransaction, /execute, sendTransaction, or broadcasts.
 * Selects a *public* funded, System-owned holder to simulate a hypothetical
 * independent SOL buy; this does not act for that wallet or move funds.
 */
const fs = require('fs');
const ts = require('typescript');
require.extensions['.ts'] = (mod, filename) => {
  const source = fs.readFileSync(filename,'utf8');
  const output = ts.transpileModule(source,{compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,
    esModuleInterop:true,resolveJsonModule:true,
  }}).outputText;
  mod._compile(output,filename);
};
const {Connection,PublicKey,SystemProgram,VersionedTransaction}=require('@solana/web3.js');
const {getAssociatedTokenAddressSync,TOKEN_PROGRAM_ID,TOKEN_2022_PROGRAM_ID}=require('@solana/spl-token');
const {prepareStandaloneJupiterOrder}=require('./jupiterOrder.ts');
const {reviewStandaloneJupiterInstructions}=require('./jupiterInstructionPolicy.ts');
const {simulateStandaloneJupiterOrder}=require('./jupiterOrderSimulation.ts');
const RPC=process.env.RPC_URL||'https://solana-rpc.publicnode.com';
const WSOL='So11111111111111111111111111111111111111112';
const MINTS=[
  'J8xJDFv4WL4JaFqWqiEwmE5NY44mYcCH7ZxjxmeJJXbU',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
];
const conn=new Connection(RPC,{commitment:'confirmed',disableRetryOnRateLimit:true});
const output=[];
function safe(label,e){return String(e?.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,160).replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g,'[address]');}
async function json(url){
  const c=new AbortController(), timer=setTimeout(()=>c.abort(),12000);
  try {const r=await fetch(url,{signal:c.signal,headers:{Accept:'application/json'}});
    if(!r.ok)throw Error('HTTP_'+r.status);
    return await r.json();
  }finally{clearTimeout(timer);}
}
async function getMany(keys){
  const out=[];
  for(let i=0;i<keys.length;i+=8) {
    const b=await conn.getMultipleAccountsInfo(keys.slice(i,i+8),'confirmed');
    out.push(...b);
  }
  return out;
}
async function holderFor(mint){
  const report=await json('https://api.rugcheck.xyz/v1/tokens/'+mint+'/report');
  const holders=Array.isArray(report?.topHolders)?report.topHolders.slice(0,60):[];
  if(!holders.length)throw Error('NO_PUBLIC_HOLDER_INDEX');
  const mintKey=new PublicKey(mint);
  const tokenAccounts=holders.map(h=>{
    try {return new PublicKey(h.address);}catch{return null;}
  }).filter(Boolean);
  if(!tokenAccounts.length)throw Error('NO_TOKEN_ACCOUNT_PUBKEYS');
  const infos=await getMany(tokenAccounts);
  const ownerStrings=new Set();
  for(const a of infos){
    if(!a||!a.data||a.data.length<72||!a.data.subarray(0,32).equals(mintKey.toBuffer()))continue;
    try{
      const owner=new PublicKey(a.data.subarray(32,64));
      if(PublicKey.isOnCurve(owner.toBuffer())) ownerStrings.add(owner.toBase58());
    }catch{}
  }
  if(!ownerStrings.size)throw Error('NO_VALIDATED_HOLDER_OWNER');
  const ownerKeys=[...ownerStrings].slice(0,50).map(x=>new PublicKey(x));
  const walletInfos=await getMany(ownerKeys);
  const eligible=[];
  walletInfos.forEach((w,i)=>{
    if(w && w.owner.equals(SystemProgram.programId)&&w.data.length===0&&w.lamports>=8000000){
      eligible.push({owner:ownerKeys[i],lamports:w.lamports});
    }
  });
  eligible.sort((a,b)=>b.lamports-a.lamports);
  if(!eligible.length)throw Error('NO_FUNDED_SYSTEM_WALLET_FIXTURE');
  return eligible[0].owner.toBase58();
}
async function probe(mint){
  const result={mint,stage:'lookup',signed:false,broadcast:false};
  try{
    const taker=await holderFor(mint);
    result.stage='order';
    const req={inputMint:WSOL,outputMint:mint,inputAmountBaseUnits:'1000000',
      maxInputAmountBaseUnits:'1000000',taker,slippageBps:100,maxFeeBps:200,
      timeoutMs:15000,excludeRouters:'jupiterz,dflow,okx',priorityFeeLamports:50000,broadcastFeeType:'maxCap'};
    const order=await prepareStandaloneJupiterOrder(req,{
      apiKey:process.env.JUPITER_API_KEY||'',
    });
    result.router=order.router;
    result.transactionBytes=order.transactionBytes;
    result.requiredSigners=order.requiredSigners.length;
    result.blockHeightPresent=order.lastValidBlockHeight!==null;
    result.stage='instruction-review';
    try {
      const tx=VersionedTransaction.deserialize(Buffer.from(order.transactionBase64,'base64'));
      const lookupAccounts=[];
      for(const lookup of tx.message.addressTableLookups){
        const table=await conn.getAddressLookupTable(lookup.accountKey);
        if(table.value)lookupAccounts.push(table.value);
      }
      const segments=tx.message.getAccountKeys({addressLookupTableAccounts:lookupAccounts})
        .keySegments().flat().map(x=>x.toBase58());
      const ataProgram='ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
      result.ataInspection=tx.message.compiledInstructions
        .filter(ix=>segments[ix.programIdIndex]===ataProgram)
        .map(ix=>({
          data:Array.from(ix.data),
          accounts:Array.from(ix.accountKeyIndexes).map(i=>segments[i]),
          sourceIsPayer:Array.from(ix.accountKeyIndexes)[0]===0,
        }));
    }catch(e){result.ataInspectionError=safe('',e);}
    const audit=await reviewStandaloneJupiterInstructions(order,conn);
    result.auditPassed=audit.passed;
    result.instructionCount=audit.instructionCount;
    result.topLevelPrograms=audit.programIds;
    result.stage='simulation';
    const simulation=await simulateStandaloneJupiterOrder(order,conn);
    result.status=simulation.status;
    result.unitsConsumed=simulation.unitsConsumed;
    result.simulationSlot=simulation.slot;
    result.error=simulation.err===null?null:JSON.stringify(simulation.err).slice(0,160);
    result.provedOrderBytes=order.transactionBytes>80&&order.transactionBytes<=1232;
    result.signed=false;result.broadcast=false;
    result.pass=simulation.status==='simulated-success'&&result.provedOrderBytes&&
      result.requiredSigners===1&&result.blockHeightPresent&&result.auditPassed===true;
    // Independent token -> SOL order using an existing public holder's
    // on-chain verified ATA balance. Signatures remain absent; simulation only.
    // A sell failure is separately reported and never masked as a pass.
    result.sell={attempted:true,passed:false,stage:'mint-and-ATA-check'};
    try {
      const mintPubkey=new PublicKey(mint),walletPubkey=new PublicKey(taker);
      const mintInfo=await conn.getAccountInfo(mintPubkey,'confirmed');
      if(!mintInfo)throw Error('SELL_MINT_MISSING');
      const tokenProgram=mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)?
        TOKEN_2022_PROGRAM_ID:TOKEN_PROGRAM_ID;
      if(!mintInfo.owner.equals(tokenProgram))throw Error('SELL_UNSUPPORTED_MINT_OWNER');
      const ata=getAssociatedTokenAddressSync(mintPubkey,walletPubkey,false,tokenProgram);
      const ataInfo=await conn.getAccountInfo(ata,'confirmed');
      if(!ataInfo||ataInfo.data.length<72||!ataInfo.owner.equals(tokenProgram)||
        !ataInfo.data.subarray(0,32).equals(mintPubkey.toBuffer())||
        !ataInfo.data.subarray(32,64).equals(walletPubkey.toBuffer()))
        throw Error('SELL_VERIFIED_ATA_UNAVAILABLE');
      const held=ataInfo.data.readBigUInt64LE(64),quoted=BigInt(order.expectedOutputAmountBaseUnits);
      const input=held/10n<quoted?held/10n:quoted;
      if(input<1n)throw Error('SELL_HOLDER_INSUFFICIENT_TOKEN');
      result.sell.stage='order';
      const reverse=await prepareStandaloneJupiterOrder({
        inputMint:mint,outputMint:WSOL,inputAmountBaseUnits:input.toString(),
        maxInputAmountBaseUnits:input.toString(),taker,
        slippageBps:100,maxFeeBps:200,timeoutMs:15000,
        excludeRouters:'jupiterz,dflow,okx',priorityFeeLamports:50000,broadcastFeeType:'maxCap',
      },{apiKey:process.env.JUPITER_API_KEY||''});
      result.sell.router=reverse.router;
      result.sell.transactionBytes=reverse.transactionBytes;
      result.sell.stage='instruction-review';
      const sellAudit=await reviewStandaloneJupiterInstructions(reverse,conn);
      result.sell.auditPassed=sellAudit.passed;
      result.sell.instructionCount=sellAudit.instructionCount;
      result.sell.stage='simulation';
      const sellSimulation=await simulateStandaloneJupiterOrder(reverse,conn);
      result.sell.status=sellSimulation.status;
      result.sell.error=sellSimulation.err===null?null:
        JSON.stringify(sellSimulation.err).slice(0,160);
      result.sell.unitsConsumed=sellSimulation.unitsConsumed;
      result.sell.simulationSlot=sellSimulation.slot;
      result.sell.passed=sellAudit.passed&&sellSimulation.status==='simulated-success'&&
        reverse.requiredSigners.length===1&&
        reverse.transactionBytes>=80&&reverse.transactionBytes<=1232;
    }catch(sellError){
      result.sell.failure=safe('',sellError);result.sell.passed=false;
    }
  }catch(e){result.status='probe-unavailable';result.failure=safe('',e);result.pass=false;}
  output.push(result);
  console.log('JUPITER_MAINNET_READONLY_RESULT '+JSON.stringify(result));
  return result.pass;
}
(async()=>{
  let pass=false;
  for(const mint of MINTS){if(await probe(mint))pass=true;}
  console.log('JUPITER_MAINNET_READONLY_SUMMARY '+JSON.stringify({
    exactSourceCommit:process.env.TARGET_SHA||'unknown',
    attempted:MINTS.length,provedAtLeastOne:pass,transactionsBroadcast:0,
    signersLoaded:0,signedTransactions:0,
  }));
  if(!pass)process.exitCode=2;
})().catch(e=>{
  console.log('JUPITER_MAINNET_READONLY_FATAL '+safe('',e));
  process.exitCode=2;
});
