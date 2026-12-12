'use strict';
// Offline, key-free result checker for the real dynamicTrade() two-lap driver.
// Test wallets remain in the disposable runner directory; only aggregate
// public-free metrics are printed or uploaded.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const bs58=require('../bot/src/node_modules/bs58');
const {Keypair}=require('../bot/src/node_modules/@solana/web3.js');
const {decrypt}=require('../bot/src/sessionEncryption');

const expectedSha=process.env.EXPECTED_BOT_SHA;
assert.match(expectedSha||'',/^[0-9a-f]{40}$/i);
assert.equal(process.env.DRY_RUN,'true');
assert.equal(process.env.JITO_ENABLED,'false');
assert.equal(process.env.QA_MAX_LAPS,'2');
const logs=fs.readFileSync(path.join(process.env.RUNNER_TEMP,'two-lap-engine.log'),'utf8')
  .replace(/\x1b\[[0-9;]*m/g,'');
const first=logs.indexOf('Starting Trading Lap 1');
const second=logs.indexOf('Starting Trading Lap 2');
assert(first>=0 && second>first,'Actual engine must enter trading laps one and two');
assert(logs.includes('E2E_VERIFIED_ROTATION_AND_COLLECTION'),
  'Actual engine did not verify completed rotation and collection');
for(const [number,segment] of [['1',logs.slice(first,second)],['2',logs.slice(second)]]){
  assert(segment.includes('Successful Buy'),'No simulated buy recorded in lap '+number);
  assert(segment.includes('Successful Sell'),'No simulated sell recorded in lap '+number);
}
const sessionNames=fs.readdirSync(process.env.SESSION_DIR).filter(x=>x.endsWith('_session.json'));
assert.equal(sessionNames.length,1,'Exactly one saved trading session is required');
const saved=JSON.parse(fs.readFileSync(
  path.join(process.env.SESSION_DIR,sessionNames[0]),'utf8'));
assert.equal(saved.rotation?.stage,'complete','Durable rotation checkpoint is incomplete');
assert(saved.wallets?.length>0,'No final active wallets');
assert(saved.archivedWallets?.length>=4,'First generation missing');
assert(saved.holderWallets?.length>=4,'Retained holder keys missing');

const entries=[saved.admin,...saved.archivedWallets,...saved.wallets,...saved.holderWallets];
for(const record of entries){
  assert(record?.address&&record?.privateKey,'Missing saved wallet identity/key');
  assert.match(record.privateKey,/^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/i,
    'Recovery key must be encrypted at rest');
  const recovered=Keypair.fromSecretKey(bs58.decode(decrypt(record.privateKey)));
  assert.equal(recovered.publicKey.toBase58(),record.address,
    'Wallet recovery private/public key mismatch');
}
const addresses=[...saved.archivedWallets,...saved.wallets].map(x=>x.address);
assert.equal(new Set(addresses).size,addresses.length,
  'Duplicate wallet in active/archived generations');
const result={
  outcome:'PASS',sourceCommit:expectedSha,
  tradingLaps:2,buysAndSellsPerLap:true,
  rotationCheckpoint:saved.rotation.stage,
  activeWallets:saved.wallets.length,
  archivedWallets:saved.archivedWallets.length,
  holderWallets:saved.holderWallets.length,
  recoveredEncryptedRecords:entries.length,
  processCrashAndJournalRecovery:'verified by preceding offline unit suite',
  liveTransactions:0,
};
console.log('TWO_LAP_TRADING_AND_FINAL_RECOVERY_PASS '+JSON.stringify(result));
fs.writeFileSync(path.join(process.env.RUNNER_TEMP,'two-lap-summary.json'),
  JSON.stringify(result,null,2)+'\n',{mode:0o600});
