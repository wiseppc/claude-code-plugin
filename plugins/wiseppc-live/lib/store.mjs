// Per-profile credential storage for wiseppc-live, on Node built-ins only.
//
// Layout: ~/.wiseppc/claude-code/profiles/<profile>/   (directory 0700)
//           oauth.json   (file 0600): client registration, tokens, expiry, counters
//           oauth.lock   (file 0600): cross-process lock, held only while refreshing or writing
//
// Rules this module enforces:
// - The profile directory and oauth.json are never followed through a symlink.
// - oauth.json is replaced atomically (temp file, fsync, rename), so a reader sees the old file or
//   the new one, never a partial write.
// - The lock is a file created with O_EXCL. A lock is stale after 60 s, or when its owner is a dead
//   process on this host. Stale locks are stolen by renaming them away.
// - Tokens belong to the server that issued them (`issuer`). A profile whose tokens are from another
//   server than the configured one is not signed in (isSignedIn), and those tokens are left alone.
// - On Windows a lock file that is being deleted, or that another handle has open, answers EPERM,
//   EACCES or EBUSY for a moment, so every lock operation retries those (retryBusy).
// This is unsafe on NFS home directories (O_EXCL is not reliable there); the plan accepts that.

import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isBusyError, renameWithRetry, retryBusy } from './files.mjs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_MCP_URL = 'https://mcp.wiseppc.com/mcp';
export const STATE_FILE = 'oauth.json';
export const LOCK_FILE = 'oauth.lock';
const IS_WINDOWS = process.platform === 'win32';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class StoreError extends Error {}
/** oauth.json is a regular file, but not a usable one. */
export class DamagedStateError extends StoreError {}
export class LockTimeoutError extends Error {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** WISEPPC_LIVE_PROFILE, default "default". Restricted so it can only name a directory. */
export function profileName(env = process.env) {
  const name = (env.WISEPPC_LIVE_PROFILE ?? '').trim() || 'default';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new StoreError('WISEPPC_LIVE_PROFILE may only contain letters, digits, dot, dash and underscore (max 64).');
  }
  return name;
}

/** WISEPPC_LIVE_MCP_URL, default production. https only, except http on a loopback host (used by tests). */
export function mcpUrl(env = process.env) {
  const raw = (env.WISEPPC_LIVE_MCP_URL ?? '').trim() || DEFAULT_MCP_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new StoreError('WISEPPC_LIVE_MCP_URL is not a valid URL.');
  }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !loopbackHttp) || url.username || url.password || url.search || url.hash) {
    throw new StoreError('WISEPPC_LIVE_MCP_URL must be an https URL without credentials, query or fragment.');
  }
  return url;
}

export function profileDir(env = process.env) {
  return join(homedir(), '.wiseppc', 'claude-code', 'profiles', profileName(env));
}

/** Create the profile directory chain (each new level 0700) and force the profile directory to 0700. */
export async function ensureProfileDir(env = process.env) {
  const dir = profileDir(env);
  const levels = [join(homedir(), '.wiseppc'), join(homedir(), '.wiseppc', 'claude-code'), join(homedir(), '.wiseppc', 'claude-code', 'profiles'), dir];
  for (const level of levels) {
    try {
      await mkdir(level, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new StoreError('The profile path is not a plain directory; refusing to use it.');
  if (!IS_WINDOWS) await chmod(dir, 0o700);
  return dir;
}

export const emptyState = () => ({ version: 1, generation: 0, login_generation: 0 });

/**
 * The origin of the server the stored tokens belong to when that is not the configured one, else null.
 * Every version has stored `issuer` with the tokens; a file without it is taken to be production's.
 */
export function otherServer(state, env = process.env) {
  if (!state.access_token && !state.refresh_token) return null;
  const issuer = state.issuer ?? new URL(DEFAULT_MCP_URL).origin;
  return issuer === mcpUrl(env).origin ? null : issuer;
}

/** Whether the state holds a sign-in to the configured server. */
export const isSignedIn = (state, env = process.env) =>
  typeof state.access_token === 'string' && typeof state.refresh_token === 'string' && otherServer(state, env) === null;

/** Read oauth.json. A missing file is an empty state; a symlink or non-file is an error. */
export async function readState(env = process.env) {
  const path = join(profileDir(env), STATE_FILE);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new StoreError(`${STATE_FILE} is not a regular file; refusing to read it.`);
  // readFile opens, reads and closes in one call, so no handle outlives the read (on Windows an open
  // handle makes a concurrent rename-over fail). A read that collides with a rename is retried.
  let text;
  try {
    text = await retryBusy(() => readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) }), { attempts: 6, maxMs: 500 });
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState(); // replaced between the lstat and the read
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return { ...emptyState(), ...parsed };
  } catch {
    throw new DamagedStateError(`${STATE_FILE} is unreadable. Run wiseppc_live_logout, then sign in again.`);
  }
}

/**
 * Replace oauth.json atomically. Call under the lock when the new value depends on the old one.
 * The rename is retried on EPERM/EACCES/EBUSY (Windows, while another handle is open); if it still
 * fails the temp file is removed and the error is thrown. `options.rename` / `options.wait` are test hooks.
 */
export async function writeState(state, env = process.env, options = {}) {
  const dir = await ensureProfileDir(env);
  const path = join(dir, STATE_FILE);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new StoreError(`${STATE_FILE} is not a regular file; refusing to replace it.`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = join(dir, `${STATE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await renameWithRetry(temp, path, options);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  if (!IS_WINDOWS) {
    // Persist the rename itself. Best effort: not every filesystem lets a directory be opened.
    const dirHandle = await open(dir, constants.O_RDONLY).catch(() => null);
    await dirHandle?.sync().catch(() => {});
    await dirHandle?.close();
  }
}

// --- cross-process lock ------------------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM'; // exists but belongs to another user
  }
}

async function readLock(path) {
  let text;
  let mtimeMs;
  try {
    [text, mtimeMs] = await retryBusy(async () => [await readFile(path, 'utf8'), (await lstat(path)).mtimeMs]);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const lock = JSON.parse(text);
    return { pid: lock.pid, host: lock.host, nonce: lock.nonce, ts: Number(lock.ts), mtimeMs };
  } catch {
    // Created but not yet written (or damaged): judge it by file age alone.
    return { pid: undefined, host: undefined, nonce: undefined, ts: mtimeMs, mtimeMs };
  }
}

function isStale(lock, staleMs) {
  if (Date.now() - lock.ts > staleMs) return true;
  return lock.host === hostname() && lock.pid !== undefined && !pidAlive(lock.pid);
}

/** Move a stale lock aside. If it turns out to be a fresh lock someone just created, put it back. */
async function stealLock(path, seen) {
  const aside = `${path}.stale.${randomBytes(6).toString('hex')}`;
  try {
    const moved = await retryBusy(async () => {
      // Checked on every try: while we waited, the stale lock may have become someone's fresh one.
      const now = await readLock(path);
      if (now?.nonce !== seen.nonce || now?.ts !== seen.ts) return false;
      await rename(path, aside);
      return true;
    });
    if (!moved) return;
  } catch (error) {
    if (error.code === 'ENOENT') return; // someone else already removed it
    throw error;
  }
  const taken = await readLock(aside);
  if (taken?.nonce !== undefined && taken.nonce !== seen.nonce) {
    // We moved a lock that is not the stale one. Restore it unless a new lock already exists. One without a
    // nonce is not restored: nobody would recognise it, and its creator, who writes the nonce before it
    // confirms the lock, cannot hold it yet. It finds the lock gone and tries again.
    await retryBusy(() => open(path, 'wx', 0o600)).then(async handle => {
      await handle.writeFile(JSON.stringify({ pid: taken.pid, host: taken.host, nonce: taken.nonce, ts: taken.ts }));
      await handle.close();
    }).catch(() => {});
  }
  await retryBusy(() => unlink(aside)).catch(() => {});
}

/** Wait for the lock and take it under `nonce`. */
async function acquireLock(path, nonce, { waitMs, staleMs }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await retryBusy(() => open(path, 'wx', 0o600));
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), nonce, ts: Date.now() }));
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    // Re-read: confirm no one stole it in between. A stealer may also have moved our new lock aside
    // and put it back, so a lock with our nonce is ours even when this round did not create it.
    const seen = await readLock(path);
    if (seen?.nonce === nonce) return;
    if (seen && isStale(seen, staleMs)) {
      await stealLock(path, seen);
      continue;
    }
    if (Date.now() >= deadline) throw new LockTimeoutError('Timed out waiting for another WisePPC Live process to finish refreshing the sign-in.');
    await sleep(100 + Math.random() * 400);
  }
}

/** Remove our lock. Never throws, and never touches a lock that belongs to someone else. */
async function releaseLock(path, nonce) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const lock = await readLock(path).catch(() => null);
    if (lock?.nonce === nonce) {
      await retryBusy(() => unlink(path)).catch(async error => {
        // It cannot be deleted: mark it stale, so others steal it instead of waiting for it to age.
        if (error.code !== 'ENOENT') await writeFile(path, JSON.stringify({ pid: process.pid, host: hostname(), nonce, ts: 0 }));
      }).catch(() => {});
      return;
    }
    if (lock?.nonce !== undefined) return;
    // Missing or half written: a stealer may have moved it aside and be putting it back. Look again,
    // or the restored lock would have no owner left to remove it.
    await sleep(25);
  }
}

/**
 * Run fn while holding oauth.lock. fn receives { stillHeld } to re-check ownership before an
 * irreversible step (the lock could have been stolen if fn ran longer than staleMs).
 * Throws LockTimeoutError when the lock cannot be had, whether it is held or its file is unusable.
 */
export async function withLock(fn, { waitMs = 30_000, staleMs = 60_000, env = process.env } = {}) {
  const dir = await ensureProfileDir(env);
  const path = join(dir, LOCK_FILE);
  const nonce = randomBytes(12).toString('hex');
  try {
    await acquireLock(path, nonce, { waitMs, staleMs });
  } catch (error) {
    if (isBusyError(error)) throw new LockTimeoutError(`The sign-in lock file ${LOCK_FILE} could not be used (${error.code}). Try again.`);
    throw error;
  }
  try {
    return await fn({ stillHeld: async () => (await readLock(path).catch(() => null))?.nonce === nonce });
  } finally {
    await releaseLock(path, nonce);
  }
}

/** Read-modify-write oauth.json under the lock. mutate(state) returns the new state. */
export async function updateState(mutate, options = {}) {
  return withLock(async () => {
    const next = await mutate(await readState(options.env));
    await writeState(next, options.env, options);
    return next;
  }, options);
}
