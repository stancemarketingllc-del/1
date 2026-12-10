/**
 * Production custody transaction executed by a real local Solana banks runtime.
 * The runtime is completely in-process. No real SOL, external RPC, pool trades
 * or mainnet transactions. These are one-off custody transfer acceptance checks.
 */
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import bs58 from 'bs58';
const { start } = require(path.resolve(__dirname, '../../../qa/runtime/node_modules/solana-bankrun')) as { start: (...args: any[]) => Promise<any> };
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { submitCustodyTransfer } from '../../src/custodySettlement';
import { listCustodyJournal, reconcileCustodyJournal } from '../../src/custodyJournal';

describe('real local SVM execution: production custody signed bytes and journaling', () => {
  let dir: string;
  let oldDir: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-bankrun-settlement-'));
    oldDir = process.env.CUSTODY_JOURNAL_DIR;
    process.env.CUSTODY_JOURNAL_DIR = dir;
  });
  afterEach(() => {
    if (oldDir === undefined) delete process.env.CUSTODY_JOURNAL_DIR;
    else process.env.CUSTODY_JOURNAL_DIR = oldDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = async () => {
    const context = await start([], []);
    const client = context.banksClient;
    const payer = context.payer;
    const receiver = Keypair.generate();
    let submitCount = 0;
    let loseAcknowledgment = false;
    const rpc: any = {
      getLatestBlockhash: jest.fn(async () => ({
        blockhash: context.lastBlockhash, lastValidBlockHeight: 1_000_000,
      })),
      getBlockHeight: jest.fn(async () => 0),
      getBalance: jest.fn(async (pubkey: any) =>
        Number((await client.getBalance(pubkey)) ?? 0n)),
      sendRawTransaction: jest.fn(async (raw: Buffer | Uint8Array) => {
        submitCount++;
        const signed = Transaction.from(Buffer.from(raw));
        const sig = bs58.encode(signed.signature!);
        await client.processTransaction(signed);  // Actual Solana System Program execution
        if (loseAcknowledgment) throw Error('SYNTHETIC_ACK_LOST_AFTER_BANK_EXECUTION');
        return sig;
      }),
      getSignatureStatuses: jest.fn(async (signatures: string[]) => {
        const statuses = await Promise.all(signatures.map(async signature => {
          const result: any = await client.getTransactionStatus(signature);
          if (!result) return null;
          return { slot: Number(result.slot ?? 1n), confirmationStatus: 'confirmed', err: result.err ?? null };
        }));
        return { value: statuses };
      }),
    };
    const tx = new Transaction().add(SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: receiver.publicKey,
      lamports: 12_345_678,
    }));
    return {
      client, payer, receiver, tx, rpc,
      lostAck: () => { loseAcknowledgment = true; },
      sendCount: () => submitCount,
    };
  };

  test('real SVM executes exact production-signed transfer; durable receipt matches credited lamports', async () => {
    const { client, payer, receiver, tx, rpc, sendCount } = await setup();
    const before = await client.getBalance(receiver.publicKey);
    expect(before ?? 0n).toBe(0n);
    const payerBefore = (await client.getBalance(payer.publicKey))!;
    const signature = await submitCustodyTransfer(rpc, tx, payer, [], {
      sessionId: 'local_runtime_success', pollIntervalMs: 1, timeoutMs: 15000,
    });
    expect(typeof signature).toBe('string');
    expect(sendCount()).toBe(1);
    const after = await client.getBalance(receiver.publicKey);
    expect(after).toBe(12_345_678n);
    expect((await client.getBalance(payer.publicKey))!).toBeLessThan(payerBefore - 12_345_678n);
    const record = listCustodyJournal('local_runtime_success');
    expect(record).toHaveLength(1);
    expect(record[0].state).toBe('confirmed');
    expect(record[0].signature).toBe(signature);
    expect(record[0].transactionSha256).toMatch(/^[0-9a-f]{64}$/);
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(fs.statSync(path.join(dir, files[0])).mode & 0o777).toBe(0o600);
    const reconciled = await reconcileCustodyJournal(rpc, 'local_runtime_success');
    expect(reconciled).toMatchObject({ unresolved: 0, confirmed: 1, failed: 0 });
    expect(sendCount()).toBe(1);
  }, 30000);

  test('real bank executes funds but acknowledgement is lost; same signature reconciles; no second send', async () => {
    const { client, payer, receiver, tx, rpc, sendCount, lostAck } = await setup();
    lostAck();
    const first = await submitCustodyTransfer(rpc, tx, payer, [], {
      sessionId: 'local_runtime_lost_ack', pollIntervalMs: 1, timeoutMs: 15000,
    });
    expect(first).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,100}$/);
    expect(await client.getBalance(receiver.publicKey)).toBe(12_345_678n);
    expect(sendCount()).toBe(1);
    const journal = listCustodyJournal('local_runtime_lost_ack');
    expect(journal).toHaveLength(1);
    expect(journal[0].signature).toBe(first);
    expect(journal[0].state).toBe('confirmed');
    const status = await reconcileCustodyJournal(rpc, 'local_runtime_lost_ack');
    expect(status).toMatchObject({ unresolved: 0, confirmed: 1 });
    expect(sendCount()).toBe(1);
  }, 30000);
});
