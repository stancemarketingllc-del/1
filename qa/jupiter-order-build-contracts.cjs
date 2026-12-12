'use strict';
/**
 * Read-only acceptance contracts for Jupiter Order and Build.
 * This module does not load wallets, sign transactions or submit trades.
 *
 * Live-funds capability must only be declared after separately verified
 * on-chain receipts. A price, simulated instruction, API response or a
 * route predicted but not selected is not proof.
 */
const ROUTERS=Object.freeze(['metis','jupiterz','dflow','okx']);
const SOL='So11111111111111111111111111111111111111112';
const USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MAX_FEE=100000n;
const BUY_INPUT=1000000n;
const LEGS=Object.freeze([
  // Scenario A: each method buys and independently closes its own purchase.
  {name:'order-buy-a',channel:'order',direction:'buy'},
  {name:'build-buy-a',channel:'build',direction:'buy'},
  {name:'build-sell-a',channel:'build',direction:'sell',source:'build-buy-a'},
  {name:'order-sell-a',channel:'order',direction:'sell',source:'order-buy-a'},
  // Scenario B: purchases are closed on the OPPOSITE execution method.
  {name:'order-buy-cross',channel:'order',direction:'buy'},
  {name:'build-sell-cross',channel:'build',direction:'sell',source:'order-buy-cross'},
  {name:'build-buy-cross',channel:'build',direction:'buy'},
  {name:'order-sell-cross',channel:'order',direction:'sell',source:'build-buy-cross'},
]);
function checkUnits(value,label,zero=false){
  if(typeof value!=='string'||!(zero?/^(0|[1-9][0-9]*)$/:/^[1-9][0-9]*$/).test(value))
    throw Error('INVALID_'+label);
  const n=BigInt(value);
  if(n>(1n<<64n)-1n)throw Error('OUT_OF_RANGE_'+label);
  return n;
}
function assertPairQuote(x,req){
  if(!x||typeof x!=='object'||x.inputMint!==req.inputMint||
      x.outputMint!==req.outputMint)
    throw Error('QUOTE_PAIR_MISMATCH');
  if(checkUnits(String(x.inAmount),'INPUT')!==checkUnits(req.amount,'REQUEST_AMOUNT'))
    throw Error('QUOTE_INPUT_AMOUNT_MISMATCH');
  checkUnits(String(x.outAmount),'OUTPUT');
}
function validateOrder(x,req){
  assertPairQuote(x,req);
  if(!ROUTERS.includes(x.router))throw Error('ORDER_UNKNOWN_ROUTER');
  const prepared=typeof x.transaction==='string'&&x.transaction.length>100;
  const unavailable=x.transaction===''&&Number.isInteger(x.errorCode);
  if(x.transaction!==null&&!prepared&&!unavailable)
    throw Error('ORDER_UNKNOWN_TRANSACTION_SHAPE');
  if(prepared && (typeof x.requestId!=='string'||x.requestId.length<2))
    throw Error('ORDER_MISSING_REQUEST_ID');
  return {router:x.router,hasPreparedTransaction:prepared,
    executable:prepared,reason:prepared?'PREPARED_UNVERIFIED':unavailable?
    'UNEXECUTABLE_ORDER_CODE_'+x.errorCode:'QUOTE_ONLY',
    transport:'order-execute'};
}
function validateBuild(x,req){
  assertPairQuote(x,req);
  const ix=x.swapInstruction;
  if(!ix||typeof ix.programId!=='string'||typeof ix.data!=='string'||
    !Array.isArray(ix.accounts))
    throw Error('BUILD_SWAP_INSTRUCTION_MISSING');
  for(const name of ['computeBudgetInstructions','setupInstructions','otherInstructions']){
    if(x[name]!=null&&!Array.isArray(x[name]))
      throw Error('BUILD_INVALID_'+name);
  }
  const tables=x.addressesByLookupTableAddress;
  if(tables!=null&&(typeof tables!=='object'||Array.isArray(tables)))
    throw Error('BUILD_INVALID_LOOKUP_TABLES');
  return {router:'metis',hasPreparedTransaction:false,
    executable:false,reason:'INSTRUCTIONS_RECEIVED_NEED_BUILD_SIGN_AND_FINALITY',
    transport:'build-rpc-or-submit'};
}
function newLedger(){
  return {step:0,receipts:[],uniqueSignatures:[],acquired:{},sold:{}};
}
function nextIntent(state){
  if(state.step===LEGS.length)return null;
  const leg=LEGS[state.step];
  const amount=leg.direction==='buy'?
    BUY_INPUT.toString():state.acquired[leg.source];
  if(!amount)throw Error('CANNOT_SELL_UNPROVEN_ACQUISITION');
  return {leg:leg.name,channel:leg.channel,direction:leg.direction,
    inputMint:leg.direction==='buy'?SOL:USDC,
    outputMint:leg.direction==='buy'?USDC:SOL,inputAmountBaseUnits:amount};
}
function addVerifiedReceipt(state,receipt){
  if(!state||!receipt||state.step>=LEGS.length)
    throw Error('NO_FURTHER_ACCEPTANCE_LEG');
  const intent=nextIntent(state);
  if(receipt.leg!==intent.leg||receipt.direction!==intent.direction||
    receipt.channel!==intent.channel)
    throw Error('WRONG_RECEIPT_LEG');
  if(receipt.state!=='finalized-verified'||receipt.originalMessageVerified!==true||
    !Number.isSafeInteger(receipt.slot)||receipt.slot<=0)
    throw Error('UNVERIFIED_RECEIPT');
  if(typeof receipt.signature!=='string'||receipt.signature.length<60||
    !/^[1-9A-HJ-NP-Za-km-z]+$/.test(receipt.signature))
    throw Error('BAD_RECEIPT_SIGNATURE');
  if(state.uniqueSignatures.includes(receipt.signature))
    throw Error('DUPLICATE_RECEIPT_SIGNATURE');
  const inAmount=checkUnits(receipt.inputAmountBaseUnits,'RECEIPT_INPUT');
  if(inAmount!==checkUnits(intent.inputAmountBaseUnits,'EXPECTED_LEG_INPUT'))
    throw Error('RECEIPT_INPUT_MISMATCH');
  const output=checkUnits(receipt.outputAmountBaseUnits,'RECEIPT_OUTPUT');
  const fee=checkUnits(receipt.networkFeeLamports,'FEE',true);
  if(fee>MAX_FEE)throw Error('RECEIPT_FEE_EXCEEDS_CAP');
  if(receipt.channel==='order'&&!ROUTERS.includes(receipt.router))
    throw Error('RECEIPT_UNRECOGNIZED_ORDER_ROUTER');
  if(receipt.channel==='build'&&receipt.router!=='metis')
    throw Error('BUILD_RECEIPT_MUST_BE_METIS');
  const acquired={...state.acquired},sold={...state.sold};
  if(intent.direction==='buy'){
    if(inAmount!==BUY_INPUT)throw Error('BUY_INPUT_LIMIT_CHANGED');
    acquired[intent.leg]=output.toString();
  }else{
    if(inAmount!==BigInt(acquired[LEGS[state.step].source]))
      throw Error('SELL_NOT_MATCHING_ACQUISITION');
    sold[intent.leg]=inAmount.toString();
  }
  return {step:state.step+1,receipts:[...state.receipts,{...receipt}],
    uniqueSignatures:[...state.uniqueSignatures,receipt.signature],
    acquired,sold};
}
function outcome(state){
  const complete=state.step===LEGS.length &&
    state.receipts.length===LEGS.length &&
    state.uniqueSignatures.length===LEGS.length;
  const pairs=LEGS.filter(x=>x.direction==='sell');
  const closedOwnedTestPositions=complete&&pairs.every(x=>
    state.acquired[x.source]===state.sold[x.name] &&
    /^[1-9][0-9]*$/.test(state.acquired[x.source]));
  return {complete,expectedTransactions:LEGS.length,
    finalizedTransactions:state.receipts.length,
    distinctOrderRouters:[...new Set(state.receipts
      .filter(r=>r.channel==='order').map(r=>r.router))],
    buildFinalized:state.receipts.filter(r=>r.channel==='build').length,
    orderFinalized:state.receipts.filter(r=>r.channel==='order').length,
    closedOwnedTestPositions,scenarios:{
      sameMethodBuysAndSells:complete&&state.receipts.slice(0,4).length===4,
      crossMethodExits:complete&&state.receipts.slice(4,8).length===4,
    }};
}
module.exports={SOL,USDC,BUY_INPUT,ROUTERS,LEGS,assertPairQuote,
  validateOrder,validateBuild,newLedger,nextIntent,addVerifiedReceipt,outcome};
