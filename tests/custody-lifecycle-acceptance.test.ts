/**
 * Cross-module offline custody acceptance.
 * This file lives in Stance QA and is copied into the checked-out bot test tree.
 * No Solana network calls, trade execution, signer secrets or broadcasts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import bs58 from 'bs58';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import WalletWithNumber from '../../src/wallet';
import { swapConfig } from '../../src/swapConfig';
import {
  saveSession, appendWalletsToSession, advanceWalletRotationStage,
  loadSessionForRecovery, distributeSol, distributeTokens,
} from '../../src/utility';
import {
  setSimSolBalance, getSimSolBalance, setSimTokenBalance, getSimTokenBalance,
} from '../../src/RaydiumSwap';
import { collectSolAndTokensFromTradingWallets } from '../../src/dynamicTrade';
import { sweepToColdWallet } from '../../src/coldSweep';
import { acquireRecoveryPidFence } from '../../src/recoveryFence';
import { submitCustodyTransfer } from '../../src/custodySettlement';
import { listCustodyJournal, reconcileCustodyJournal } from '../../src/custodyJournal';

jest.mock('../../src/alerts', () => ({
  alertSweep: jest.fn().mockResolvedValue(undefined),
  alertShutdown: jest.fn().mockResolvedValue(undefined),
}));

const wallet = (n: number): WalletWithNumber =>
  WalletWithNumber.fromPrivateKey(bs58.encode(Keypair.generate().secretKey), n);
const balanceLamports = (address: string): number =>
  Math.round(getSimSolBalance(address) * 1_000_000_000);

describe('QA-only integrated wallet custody lifecycle (no broadcast)', () => {
  let dir: string;
  let previousConfig: {
    dry: boolean; encryption: string; feeWallet: string; feeBps: number;
    jitter: number; cold: string; coldMin: number;
  };
  let savedEnvironment: Record<string, string | undefined>;
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stance-custody-qa-'));
    previousConfig = {
      dry: swapConfig.DRY_RUN,
      encryption: swapConfig.SESSION_ENCRYPTION_KEY,
      feeWallet: swapConfig.PLATFORM_FEE_WALLET,
      feeBps: swapConfig.PLATFORM_FEE_BPS,
      jitter: swapConfig.DIST_JITTER_PERCENT,
      cold: swapConfig.COLD_WALLET_ADDRESS,
      coldMin: swapConfig.COLD_WALLET_MIN_KEEP_SOL,
    };
    const envKeys = Object.keys(process.env).filter(k =>
      k.startsWith('WALLET_PRIVATE_KEY_') ||
      ['ADMIN_WALLET_PRIVATE_KEY', 'TOKEN_ADDRESS', 'BOT_SESSION_ID', 'CUSTODY_JOURNAL_DIR'].includes(k)
    );
    savedEnvironment = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
    swapConfig.DRY_RUN = true;
    swapConfig.SESSION_ENCRYPTION_KEY = 'c'.repeat(64); // Synthetic throwaway test key.
    swapConfig.PLATFORM_FEE_WALLET = '';
    swapConfig.PLATFORM_FEE_BPS = 0;
    swapConfig.DIST_JITTER_PERCENT = 0;
    swapConfig.COLD_WALLET_MIN_KEEP_SOL = 0.5;
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.CUSTODY_JOURNAL_DIR = path.join(dir, 'journal');
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    swapConfig.DRY_RUN = previousConfig.dry;
    swapConfig.SESSION_ENCRYPTION_KEY = previousConfig.encryption;
    swapConfig.PLATFORM_FEE_WALLET = previousConfig.feeWallet;
    swapConfig.PLATFORM_FEE_BPS = previousConfig.feeBps;
    swapConfig.DIST_JITTER_PERCENT = previousConfig.jitter;
    swapConfig.COLD_WALLET_ADDRESS = previousConfig.cold;
    swapConfig.COLD_WALLET_MIN_KEEP_SOL = previousConfig.coldMin;
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('WALLET_PRIVATE_KEY_') ||
        ['ADMIN_WALLET_PRIVATE_KEY', 'TOKEN_ADDRESS', 'BOT_SESSION_ID', 'CUSTODY_JOURNAL_DIR'].includes(k)) {
        delete process.env[k];
      }
    }
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value !== undefined) process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('encrypted session → 3 rotations × 20 wallets → simulated funding and token handoff → collection → cold sweep', async () => {
    const noNetwork: any = new Proxy({}, { get() {
      throw Error('QA_NETWORK_CALL_FORBIDDEN');
    }});
    const admin = wallet(0);
    const cold = wallet(9999);
    const mint = Keypair.generate().publicKey;
    const mintText = mint.toBase58();
    const sessionFile = 'qa_integrated_session.json';
    const sessionPath = path.join(dir, sessionFile);
    const original = [wallet(1), wallet(2)];
    const wallets: WalletWithNumber[] = [...original];
    setSimSolBalance(admin.publicKey, 4);
    setSimSolBalance(cold.publicKey, 0);
    setSimTokenBalance(admin.publicKey, mintText, 100_000);
    original.forEach(w => {
      setSimSolBalance(w.publicKey, 0);
      setSimTokenBalance(w.publicKey, mintText, 0);
    });
    expect(await saveSession(
      admin, original, dir, 'QA-SYNTHETIC', new Date().toISOString(),
      mintText, null, sessionFile
    )).toBe(true);
    const initialOnDisk = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    expect(initialOnDisk.admin.privateKey).not.toBe(admin.privateKey);
    expect(initialOnDisk.admin.privateKey.split(':')).toHaveLength(3);
    expect(fs.statSync(sessionPath).mode & 0o777).toBe(0o600);

    for (let generation = 1; generation <= 3; generation++) {
      const next = Array.from({ length: 20 }, (_, index) => wallet(index + 1));
      next.forEach(w => {
        setSimSolBalance(w.publicKey, 0);
        setSimTokenBalance(w.publicKey, mintText, 0);
      });
      expect(await appendWalletsToSession(next, sessionPath)).toBe(true);
      wallets.push(...next);
      const staged = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
      expect(staged.rotation.stage).toBe('prepared');
      expect(staged.rotation.addresses).toEqual(next.map(w => w.publicKey));
      const attemptedReplacement = wallet(3000 + generation);
      const originalBytes = fs.readFileSync(sessionPath, 'utf8');
      expect(await appendWalletsToSession([attemptedReplacement], sessionPath)).toBe(false);
      expect(fs.readFileSync(sessionPath, 'utf8')).toBe(originalBytes);

      // Every stage uses actual production helpers with synthetic balances.
      const stagedRecovery = await loadSessionForRecovery(sessionFile, dir);
      expect(stagedRecovery.rotationStage).toBe('prepared');
      expect(stagedRecovery.wallets).toHaveLength(2 + 20 * generation);
      await distributeSol(admin, next, 0.2, noNetwork, {
        exactTotalLamports: 200_000_000, requireUnfunded: true,
      });
      expect(next.reduce((sum, w) => sum + balanceLamports(w.publicKey), 0)).toBe(200_000_000);
      await advanceWalletRotationStage(sessionPath, next.map(w => w.publicKey), 'prepared', 'sol-funded');

      await distributeTokens(admin, new PublicKey(admin.publicKey), next, mint, 20_000, 6, noNetwork);
      expect(next.reduce((sum, w) => sum + getSimTokenBalance(w.publicKey, mintText), 0)).toBe(20_000);
      const collected = await collectSolAndTokensFromTradingWallets(
        admin, next, mintText, noNetwork, new Set(), 0
      );
      expect(collected).toEqual({ tokenTransfersCompleted: true, solTransfersCompleted: true });
      expect(next.every(w => getSimTokenBalance(w.publicKey, mintText) === 0)).toBe(true);
      await advanceWalletRotationStage(sessionPath, next.map(w => w.publicKey), 'sol-funded', 'complete');
      const loaded = await loadSessionForRecovery(sessionFile, dir);
      expect(loaded.rotationStage).toBe('complete');
      expect(loaded.wallets).toHaveLength(2 + 20 * generation);
      expect(loaded.wallets.map(w => w.publicKey).sort()).toEqual(wallets.map(w => w.publicKey).sort());
      expect(getSimTokenBalance(admin.publicKey, mintText)).toBe(100_000);
      const totalLamports = wallets.reduce((sum, w) => sum + balanceLamports(w.publicKey), 0) +
        balanceLamports(admin.publicKey) + balanceLamports(cold.publicKey);
      expect(Math.abs(totalLamports - 4_000_000_000)).toBeLessThanOrEqual(5);
    }

    const saved = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    expect(saved.archivedWallets).toHaveLength(42);
    expect(saved.wallets).toHaveLength(20);
    expect(new Set([...saved.archivedWallets, ...saved.wallets].map((w: any) => w.address)).size).toBe(62);

    swapConfig.COLD_WALLET_ADDRESS = cold.publicKey;
    const swept = await sweepToColdWallet(admin, noNetwork, 1);
    expect(swept).toBeGreaterThan(2.9);
    expect(balanceLamports(admin.publicKey)).toBeGreaterThanOrEqual(1_000_000_000);
    const finalLamports = wallets.reduce((sum, w) => sum + balanceLamports(w.publicKey), 0) +
      balanceLamports(admin.publicKey) + balanceLamports(cold.publicKey);
    expect(Math.abs(finalLamports - 4_000_000_000)).toBeLessThanOrEqual(5);
    expect(listCustodyJournal('qa_integrated')).toHaveLength(0);
  }, 30000);

  test('prepared generation → signed RPC acknowledgment lost → durable unknown → fenced recovery → confirmed without retransmission', async () => {
    const sessionFile = 'qa_failure_session.json';
    const sessionPath = path.join(dir, sessionFile);
    const admin = wallet(0);
    const oldWallet = wallet(1);
    const next = wallet(2);
    const mintText = Keypair.generate().publicKey.toBase58();
    expect(await saveSession(admin, [oldWallet], dir, 'QA-FAILURE', new Date().toISOString(), mintText, null, sessionFile)).toBe(true);
    expect(await appendWalletsToSession([next], sessionPath)).toBe(true);
    const sessionId = 'qa_failure';
    const sendRawTransaction = jest.fn(async (raw: Buffer) => {
      expect(Transaction.from(Buffer.from(raw)).signature).toBeTruthy();
      throw new Error('SYNTHETIC_RPC_ACK_LOST');
    });
    let receiptLanded = false;
    const getSignatureStatuses = jest.fn(async (_signatures: string[]) => ({
      value: [receiptLanded ? { err: null, confirmationStatus: 'confirmed', slot: 999 } : null],
    }));
    const rpc: any = {
      getLatestBlockhash: jest.fn(async () => ({
        blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 500,
      })),
      sendRawTransaction,
      getSignatureStatuses,
      getBlockHeight: jest.fn(async () => 501),
    };
    const transfer = new Transaction().add(SystemProgram.transfer({
      fromPubkey: admin.keypair.publicKey,
      toPubkey: next.keypair.publicKey,
      lamports: 10_000_000,
    }));
    await expect(submitCustodyTransfer(rpc, transfer, admin.keypair, [], {
      sessionId, pollIntervalMs: 1, timeoutMs: 100,
    })).rejects.toThrow('CUSTODY_OUTCOME_UNKNOWN');
    expect(sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(listCustodyJournal(sessionId)).toHaveLength(1);
    expect(listCustodyJournal(sessionId)[0].state).toBe('unknown');
    expect(JSON.parse(fs.readFileSync(sessionPath, 'utf8')).rotation.stage).toBe('prepared');

    const release = acquireRecoveryPidFence(dir, sessionId);
    try {
      expect(() => acquireRecoveryPidFence(dir, sessionId)).toThrow('CUSTODY_RECOVERY_PID_FENCE_PRESENT');
      const recovered = await loadSessionForRecovery(sessionFile, dir);
      expect(recovered.rotationStage).toBe('prepared');
      expect(recovered.wallets.map(w => w.publicKey).sort()).toEqual(
        [oldWallet.publicKey, next.publicKey].sort()
      );
      expect((await reconcileCustodyJournal(rpc, sessionId)).unresolved).toBe(1);
      expect(sendRawTransaction).toHaveBeenCalledTimes(1);

      receiptLanded = true;
      const result = await reconcileCustodyJournal(rpc, sessionId);
      expect(result).toMatchObject({ unresolved: 0, confirmed: 1, failed: 0 });
      expect(listCustodyJournal(sessionId)[0].state).toBe('confirmed');
      expect(sendRawTransaction).toHaveBeenCalledTimes(1);
      // Receipt alone cannot prove the destination balance; staged rotation
      // remains incomplete until balance verification and explicit checkpoint.
      expect(JSON.parse(fs.readFileSync(sessionPath, 'utf8')).rotation.stage).toBe('prepared');
    } finally {
      release();
    }
    expect(fs.existsSync(path.join(dir, sessionId + '.pid'))).toBe(false);

    const damaged = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    damaged.archivedWallets[0].privateKey = 'CORRUPTED_TEST_KEY';
    fs.writeFileSync(sessionPath, JSON.stringify(damaged));
    await expect(loadSessionForRecovery(sessionFile, dir)).rejects.toThrow();
  }, 15000);
});
