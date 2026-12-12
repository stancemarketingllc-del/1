'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {
 SOL,USDC,BUY_INPUT,ROUTERS,LEGS,validateOrder,validateBuild,
 newLedger,nextIntent,addVerifiedReceipt,outcome
}=require('./jupiter-order-build-contracts.cjs');
const req={inputMint:SOL,outputMint:USDC,amount:BUY_INPUT.toString()};
const quote={inputMint:SOL,outputMint:USDC,inAmount:BUY_INPUT.toString(),
  outAmount:'200000'};
const order={...quote,router:'metis',transaction:'X'.repeat(120),requestId:'req-123'};
const build={...quote,swapInstruction:{
  programId:'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  accounts:[],data:'AA==',
},setupInstructions:[],otherInstructions:[],computeBudgetInstructions:[]};
const good=(s,index)=>({
  leg:s.leg,channel:s.channel,direction:s.direction,
  signature:String(index+1).repeat(70),state:'finalized-verified',
  originalMessageVerified:true,slot:1000+index,
  inputAmountBaseUnits:s.inputAmountBaseUnits,
  outputAmountBaseUnits:s.direction==='buy'?'25000':'950000',
  networkFeeLamports:'5000',router:s.channel==='build'?'metis':'jupiterz',
});
function complete(){
  let s=newLedger();
  for(let i=0;i<8;i++)s=addVerifiedReceipt(s,good(nextIntent(s),i));
  return s;
}
test('Order accepts each actual winning router, never forces it',()=>{
  for(const router of ROUTERS){
    const r=validateOrder({...order,router},req);
    assert.equal(r.router,router);assert.equal(r.executable,true);
  }
});
test('Order quote-only is explicitly not executable',()=>{
  const x=validateOrder({...order,transaction:null},req);
  assert.equal(x.executable,false);
});
test('Order error code without assembled transaction is not funded proof',()=>{
  const x=validateOrder({...order,transaction:'',errorCode:2},req);
  assert.equal(x.executable,false);
});
test('Order fails unknown router',()=>{
  assert.throws(()=>validateOrder({...order,router:'unknown'},req),/UNKNOWN_ROUTER/);
});
test('Order fails mismatched token pair',()=>{
  assert.throws(()=>validateOrder({...order,outputMint:SOL},req),/PAIR_MISMATCH/);
});
test('Order fails wrong input amount',()=>{
  assert.throws(()=>validateOrder({...order,inAmount:'100'},req),/AMOUNT_MISMATCH/);
});
test('Build accepts instruction container but NOT as completed execution',()=>{
  const x=validateBuild(build,req);
  assert.equal(x.router,'metis');assert.equal(x.executable,false);
  assert.equal(x.transport,'build-rpc-or-submit');
});
test('Build fails missing swap instruction',()=>{
  assert.throws(()=>validateBuild({...build,swapInstruction:null},req),
    /SWAP_INSTRUCTION_MISSING/);
});
test('Build fails wrong pair',()=>{
  assert.throws(()=>validateBuild({...build,inputMint:USDC},req),/PAIR_MISMATCH/);
});
test('Build fails invalid lookup-table format',()=>{
  assert.throws(()=>validateBuild({...build,addressesByLookupTableAddress:[]},req),
    /LOOKUP_TABLES/);
});
test('Initial test cannot sell before proving source acquisition',()=>{
  const s=newLedger();
  assert.equal(nextIntent(s).leg,'order-buy-a');
  assert.equal(s.step,0);
});
test('Eight distinct finalized receipts cover same-path and cross-path closures',()=>{
  const s=complete();
  assert.equal(outcome(s).complete,true);
  assert.equal(outcome(s).finalizedTransactions,8);
  assert.equal(outcome(s).closedOwnedTestPositions,true);
  assert.equal(outcome(s).buildFinalized,4);
  assert.equal(outcome(s).orderFinalized,4);
  assert.equal(outcome(s).scenarios.crossMethodExits,true);
});
test('Eight independent inputs use expected venues, direction, and source only',()=>{
  let s=newLedger();
  const expected=[
    ['order-buy-a','buy','order','1000000'],
    ['build-buy-a','buy','build','1000000'],
    ['build-sell-a','sell','build','25000'],
    ['order-sell-a','sell','order','25000'],
    ['order-buy-cross','buy','order','1000000'],
    ['build-sell-cross','sell','build','25000'],
    ['build-buy-cross','buy','build','1000000'],
    ['order-sell-cross','sell','order','25000'],
  ];
  for(const [leg,direction,channel,amount] of expected){
    const i=nextIntent(s);
    assert.deepEqual([i.leg,i.direction,i.channel,i.inputAmountBaseUnits],
      [leg,direction,channel,amount]);
    s=addVerifiedReceipt(s,good(i,s.step));
  }
  assert.equal(outcome(s).complete,true);
  assert.equal(outcome(s).closedOwnedTestPositions,true);
});
test('Cross-path sell cannot consume a previous trade or preexisting USDC',()=>{
  let s=newLedger();
  for(let i=0;i<5;i++)s=addVerifiedReceipt(s,good(nextIntent(s),i));
  const i=nextIntent(s);
  assert.equal(i.leg,'build-sell-cross');
  assert.equal(i.inputAmountBaseUnits,'25000');
  assert.throws(()=>addVerifiedReceipt(s,{...good(i,5),
    inputAmountBaseUnits:'50000'}),/INPUT_MISMATCH/);
});
test('An unknown submitted outcome stops the series',()=>{
  const s=newLedger(),intent=nextIntent(s);
  assert.throws(()=>addVerifiedReceipt(s,{...good(intent,0),
    state:'pending-or-unknown'}),/UNVERIFIED_RECEIPT/);
});
test('A receipt from another leg cannot unlock next leg',()=>{
  const s=newLedger(),intent=nextIntent(s);
  assert.throws(()=>addVerifiedReceipt(s,{...good(intent,0),
    leg:'build-buy-a'}),/WRONG_RECEIPT_LEG/);
});
test('A forged or unverified message cannot unlock the next leg',()=>{
  const s=newLedger(),intent=nextIntent(s);
  assert.throws(()=>addVerifiedReceipt(s,{...good(intent,0),
    originalMessageVerified:false}),/UNVERIFIED_RECEIPT/);
});
test('A duplicate signature cannot count as two transactions',()=>{
  let s=newLedger();
  s=addVerifiedReceipt(s,good(nextIntent(s),0));
  const duplicate={...good(nextIntent(s),1),signature:s.receipts[0].signature};
  assert.throws(()=>addVerifiedReceipt(s,duplicate),/DUPLICATE/);
});
test('Sell must use exactly prior finalized acquisition, not wallet inventory',()=>{
  let s=newLedger();
  s=addVerifiedReceipt(s,good(nextIntent(s),0));
  s=addVerifiedReceipt(s,good(nextIntent(s),1));
  const sell=good(nextIntent(s),2);
  assert.equal(sell.inputAmountBaseUnits,'25000');
  assert.throws(()=>addVerifiedReceipt(s,{...sell,inputAmountBaseUnits:'25001'}),
    /INPUT_MISMATCH/);
});
test('High network fee fails independently of a valid signature',()=>{
  const s=newLedger();
  assert.throws(()=>addVerifiedReceipt(s,{...good(nextIntent(s),0),
    networkFeeLamports:'100001'}),/FEE_EXCEEDS_CAP/);
});
test('Build receipt cannot be attributed to a non-Metis route',()=>{
  let s=newLedger();
  s=addVerifiedReceipt(s,good(nextIntent(s),0));
  assert.throws(()=>addVerifiedReceipt(s,{...good(nextIntent(s),1),
    router:'dflow'}),/MUST_BE_METIS/);
});
test('Completed ledger cannot authorize a ninth test transaction',()=>{
  const s=complete();
  assert.equal(nextIntent(s),null);
  assert.throws(()=>addVerifiedReceipt(s,good({leg:'extra',channel:'order',
    direction:'buy',inputAmountBaseUnits:'1000000'},4)),/NO_FURTHER/);
});
