/* Owner QA wallet live readiness — never sign or submit */
const fs=require('fs'), ts=require('typescript');
require.extensions['.ts']=(mod,filename)=>{
 const code=fs.readFileSync(filename,'utf8');
 mod._compile(ts.transpileModule(code,{compilerOptions:{
   module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true
 }}).outputText,filename);
};
const {Connection,PublicKey}=require('@solana/web3.js');
const {prepareStandaloneJupiterOrder}=require('./jupiterOrder.ts');
const {reviewStandaloneJupiterInstructions}=require('./jupiterInstructionPolicy.ts');
const {simulateStandaloneJupiterOrder}=require('./jupiterOrderSimulation.ts');
const wallet='J2jT394dEdrNyM4HWdctzwv9UMcFk1ziNqsZVteEmRdb';
const token='J8xJDFv4WL4JaFqWqiEwmE5NY44mYcCH7ZxjxmeJJXbU';
const SOL='So11111111111111111111111111111111111111112';
const rpcUrl=process.env.RPC_URL||'https://solana-rpc.publicnode.com';
const conn=new Connection(rpcUrl,{commitment:'confirmed',disableRetryOnRateLimit:true});
const safe=e=>String(e?.message||e).replace(/https?:\/\/\S+/g,'[redacted]').slice(0,100);
(async()=>{
 const balance=await conn.getBalance(new PublicKey(wallet),'finalized');
 const signatureHistory=await conn.getSignaturesForAddress(new PublicKey(wallet),{limit:5},'finalized');
 console.log('QA_READINESS_WALLET='+JSON.stringify({
  wallet,balanceLamports:balance,sol:balance/1e9,
  fundedForPilot:balance>=15000000, recentTransactionCount:signatureHistory.length,
  newestSignature:signatureHistory[0]?.signature||null,signingAvailable:false,
 }));
 if(balance<15000000)throw Error('QA_WALLET_BALANCE_INSUFFICIENT_FOR_PILOT');
 const req={inputMint:SOL,outputMint:token,inputAmountBaseUnits:'5000000',
  maxInputAmountBaseUnits:'5000000',taker:wallet,slippageBps:50,maxFeeBps:200,
  priorityFeeLamports:50000,broadcastFeeType:'maxCap',
  excludeRouters:'jupiterz,dflow,okx',timeoutMs:15000};
 for(let attempt=1;attempt<=2;attempt++){
   const order=await prepareStandaloneJupiterOrder(req);
   try{
     const inspection=await reviewStandaloneJupiterInstructions(order,conn);
     const sim=await simulateStandaloneJupiterOrder(order,conn);
     const result={
       attempt,wallet,token,amountSOL:'0.005',
       router:order.router,feeBps:order.quotedFeeBps,
       expectedOutputBaseUnits:order.expectedOutputAmountBaseUnits,
       instructionCount:inspection.instructionCount,
       priorityFeeMaxLamports:inspection.maxPriorityFeeLamports,
       transactionBytes:order.transactionBytes,signers:order.requiredSigners.length,
       status:sim.status,simulationSlot:sim.slot,unitsConsumed:sim.unitsConsumed,
       signed:false,broadcast:false,realSolSpent:0,
     };
     console.log('QA_READINESS_JUPITER='+JSON.stringify(result));
     if(sim.status!=='simulated-success')throw Error('QA_SIMULATION_NOT_SUCCESS');
     return;
   }catch(e) {
      console.log('QA_READINESS_ROUTE_FAILURE='+JSON.stringify({attempt,reason:safe(e)}));
      if(attempt===2 || !['JUPITER_INSTRUCTION_UNSAFE_ATA_SETUP','JUPITER_INSTRUCTION_ATA_IDENTITY'].includes(String(e.message)))throw e;
   }
 }
})().catch(e=>{console.error('QA_READINESS_BLOCKED='+safe(e));process.exitCode=2;});
