/**
 * Smart Cron Sync Runner for THE FITRAH SHIELD Co-Admin Pipeline.
 * Checks SHA-256 fingerprints of watched local data & source files against
 * data/co-admin-cron-state.json and executes `node scripts/co-admin-sync.mjs`
 * only when new data or changes are detected (or when `--force` is passed).
 *
 * Usage:
 *   node scripts/co-admin-cron-sync.mjs [--check-only] [--force] [--init]
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

const ROOT_DIR = process.cwd();
const STATE_PATH = path.join(ROOT_DIR, 'data', 'co-admin-cron-state.json');
const LOCK_PATH = path.join(ROOT_DIR, 'data', '.co-admin-cron.lock');
const LOG_DIR = path.join(ROOT_DIR, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'co-admin-cron.log');
const MAX_LOG_BYTES = 1024 * 1024; // 1 MB

const WATCHED_FILES = [
  'Assets/News Deepdive.xlsx',
  'data/members.json',
  'data/store_products.json',
  'data/ocean_articles_override.json',
  'public/api-data/ocean.json',
  'public/api-data/oneshot.json',
  'package.json',
  'wrangler.toml',
];

const WATCHED_DIRS = [
  'Assets/SAFE oneshot chapter',
  'Assets/SAFE deep ocean',
  'src',
  'functions',
];

const argv = new Set(process.argv.slice(2));
const CHECK_ONLY = argv.has('--check-only') || argv.has('--dry-run');
const FORCE = argv.has('--force');
const INIT_ONLY = argv.has('--init');
const WITH_DISCORD = argv.has('--with-discord');

function nowBkk() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok', hour12: false }) + ' +07:00';
}

function log(message) {
  const line = `[${nowBkk()}] ${message}`;
  console.log(line);
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
      const content = fs.readFileSync(LOG_PATH, 'utf8');
      const lines = content.split(/\r?\n/);
      fs.writeFileSync(LOG_PATH, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n', 'utf8');
    }
    fs.appendFileSync(LOG_PATH, line + '\n', 'utf8');
  } catch {
    // Non-fatal if log file cannot be written
  }
}

function collectWatchedPaths() {
  const result = new Set();

  for (const rel of WATCHED_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      result.add(rel.replace(/\\/g, '/'));
    }
  }

  function walkDir(relDir) {
    const absDir = path.join(ROOT_DIR, relDir);
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('~$') || entry.name === '.DS_Store') continue;
      const relPath = path.join(relDir, entry.name).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        walkDir(relPath);
      } else if (entry.isFile()) {
        result.add(relPath);
      }
    }
  }

  for (const dir of WATCHED_DIRS) {
    walkDir(dir);
  }

  return Array.from(result).sort();
}

function hashFile(absPath) {
  const buf = fs.readFileSync(absPath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeFingerprints() {
  const paths = collectWatchedPaths();
  const hashes = {};
  const lockedFiles = [];

  for (const rel of paths) {
    const abs = path.join(ROOT_DIR, rel);
    try {
      hashes[rel] = hashFile(abs);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        lockedFiles.push(rel);
      } else {
        throw err;
      }
    }
  }

  return { hashes, lockedFiles };
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { lastCheckedAt: null, lastSyncedAt: null, lastStatus: 'never', hashes: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { lastCheckedAt: null, lastSyncedAt: null, lastStatus: 'corrupt-reset', hashes: {} };
  }
}

function saveState(state) {
  const dir = path.dirname(STATE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function diffHashes(prevHashes, nextHashes) {
  const changed = [];
  const prevKeys = new Set(Object.keys(prevHashes || {}));
  const nextKeys = new Set(Object.keys(nextHashes || {}));

  for (const k of nextKeys) {
    if (!prevKeys.has(k) || prevHashes[k] !== nextHashes[k]) {
      changed.push(k);
    }
  }
  for (const k of prevKeys) {
    if (!nextKeys.has(k)) {
      changed.push(`${k} (deleted)`);
    }
  }
  return changed;
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireLock() {
  if (fs.existsSync(LOCK_PATH)) {
    try {
      const lockInfo = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      const ageMs = Date.now() - (lockInfo.startedAtMs || 0);
      if (ageMs < 70 * 60 * 1000 && isProcessAlive(lockInfo.pid)) {
        return false;
      }
      log(`🧹 Removing stale lock from dead/expired PID ${lockInfo.pid || 'unknown'}.`);
    } catch {
      // Stale or invalid lock file; overwrite
    }
  }
  fs.writeFileSync(
    LOCK_PATH,
    JSON.stringify({ pid: process.pid, startedAt: nowBkk(), startedAtMs: Date.now() }),
    'utf8'
  );
  return true;
}

function runCommandWithLog(cmd, args = []) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const child = spawn(cmd, args, {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: { ...process.env, CI: 'true' },
    });

    const appendChunk = (chunk, targetStream) => {
      targetStream.write(chunk);
      try {
        fs.appendFileSync(LOG_PATH, chunk);
      } catch {
        // Non-fatal if log file append fails
      }
    };

    child.stdout.on('data', (d) => appendChunk(d, process.stdout));
    child.stderr.on('data', (d) => appendChunk(d, process.stderr));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed (${cmd} ${args.join(' ')}) with exit code ${code}`));
    });
  });
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) fs.unlinkSync(LOCK_PATH);
  } catch {
    // Ignore cleanup errors
  }
}

async function main() {
  if (!CHECK_ONLY && !acquireLock()) {
    log('⏳ Another co-admin cron sync is already in progress; skipping overlapping run.');
    return;
  }

  try {
    const state = loadState();
    const { hashes, lockedFiles } = computeFingerprints();

    if (lockedFiles.length > 0) {
      log(
        `🔒 Deferred: file(s) currently locked by another process (${lockedFiles.join(', ')}). Will check again on next schedule.`
      );
      if (!CHECK_ONLY) {
        saveState({
          ...state,
          lastCheckedAt: nowBkk(),
          lastStatus: `deferred-locked:${lockedFiles.join(',')}`,
        });
      }
      return;
    }

    const changed = diffHashes(state.hashes, hashes);

    if (INIT_ONLY) {
      saveState({
        lastCheckedAt: nowBkk(),
        lastSyncedAt: state.lastSyncedAt || nowBkk(),
        lastStatus: 'baseline-initialized',
        hashes,
      });
      log(`📌 Baseline initialized across ${Object.keys(hashes).length} watched files.`);
      return;
    }

    if (!FORCE && changed.length === 0) {
      log(`✅ No new data changes detected across ${Object.keys(hashes).length} watched files. Skipping sync.`);
      if (!CHECK_ONLY) {
        saveState({
          ...state,
          lastCheckedAt: nowBkk(),
          lastStatus: 'no-changes',
        });
      }
      return;
    }

    const preview = changed.slice(0, 8).join(', ') + (changed.length > 8 ? ` (+${changed.length - 8} more)` : '');
    if (CHECK_ONLY) {
      log(`🔍 [CHECK-ONLY] Detected ${changed.length} changed file(s): ${preview || 'forced'}`);
      return;
    }

    const syncArgs = ['scripts/co-admin-sync.mjs'];
    if (!WITH_DISCORD) {
      syncArgs.push('--skip-discord');
    }

    log(`🔄 Detected ${changed.length} changed file(s): ${preview || 'forced'}. Running co-admin:sync${WITH_DISCORD ? ' (with Discord)' : ' (R2+D1+Pages; Discord deferred to Cloud +30m)'}...`);
    await runCommandWithLog(process.execPath, syncArgs);

    // Re-hash after sync in case co-admin-sync touched any watched artifacts
    const postSync = computeFingerprints();
    saveState({
      lastCheckedAt: nowBkk(),
      lastSyncedAt: nowBkk(),
      lastStatus: 'synced',
      lastChangedFiles: changed.slice(0, 50),
      hashes: postSync.lockedFiles.length === 0 ? postSync.hashes : hashes,
    });
    log(`🎉 Smart cron co-admin:sync completed successfully.`);
  } catch (err) {
    log(`❌ Smart cron co-admin:sync failed: ${err?.message || err}`);
    try {
      const state = loadState();
      saveState({
        ...state,
        lastCheckedAt: nowBkk(),
        lastStatus: `error:${err?.message || 'unknown'}`,
      });
    } catch {
      // Ignore secondary error
    }
    process.exitCode = 1;
  } finally {
    if (!CHECK_ONLY) releaseLock();
  }
}

main();
