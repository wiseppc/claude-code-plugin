// The proxy layer of wiseppc-live: puts the three local sign-in tools and the remote WisePPC tools
// behind one MCP server.
//
// - tools/list: the local tools, then the remote tools exactly as the server sent them. A remote tool
//   with a local tool's name is dropped (the local one wins) and a warning goes to stderr.
// - tools/call: a local name runs locally; every other name is forwarded and the result comes back
//   verbatim (content, structuredContent, isError).
// - tools/list reads every page of the remote list and answers with all of them. Only such a complete
//   list is cached.
// - Signed out, or the server unreachable: tools/list still answers with the local tools plus the
//   remote list cached from the last session, and a remote call returns an isError result that says
//   what to do. A server that does not answer is given 3 s when there is a cached list (one request
//   timeout when there is none); if its list arrives later and differs, tools/list_changed is sent.
// - When the sign-in changes (this process or another one), the remote session is dropped and
//   notifications/tools/list_changed is sent.
// - Every successful submit_mutation records its mutation ids (and the login generation) in this
//   session's store (lib/mutations.mjs) and tells `onMutationRecorded`, so the event poller follows it.
// - The remote server's own `instructions` are cached next to the tool list (remote-instructions.json),
//   so the next session can hand them to Claude Code in its own initialize reply. A profile that has
//   none yet waits up to 2 s for them (firstInstructions).
// - Cache writes run in the background, one after another; close() waits for them (bounded).
import { readFileSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateJson } from './files.mjs';
import { createMutationStore, extractMutationIds } from './mutations.mjs';
import { OAuthError, SignedOutError } from './oauth.mjs';
import { CALL_TIMEOUT_MS, RemoteError, SETUP_TIMEOUT_MS } from './remote.mjs';
import { STATE_FILE, ensureProfileDir, isSignedIn, profileDir, readState } from './store.mjs';

const CACHE_FILE = 'remote-tools.json';
const INSTRUCTIONS_FILE = 'remote-instructions.json';
export const MAX_INSTRUCTIONS_CHARS = 32 * 1024;
export const MAX_LIST_PAGES = 50;
const SIGN_IN_HINT = 'Run wiseppc_live_login to sign in to WisePPC.';

const text = (message, isError = false) => ({ content: [{ type: 'text', text: message }], ...(isError ? { isError: true } : {}) });
const isTool = value => value !== null && typeof value === 'object' && typeof value.name === 'string';

/** The promise's value, or undefined when it takes longer than ms. */
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** A tool-call failure rewritten for the model: what happened, and what to do about it. */
export function describeRemoteFailure(error) {
  if (error instanceof SignedOutError) return error.message; // already says to run wiseppc_live_login
  if (error instanceof OAuthError) return `Could not refresh the WisePPC sign-in right now (${error.message}). Try again in a moment.`;
  if (error instanceof RemoteError) {
    switch (error.kind) {
      case 'unauthorized': return `WisePPC rejected the stored sign-in. ${SIGN_IN_HINT}`;
      case 'rate_limited': return error.message;
      case 'rpc': return `WisePPC returned an error${error.code === undefined ? '' : ` (${error.code})`}: ${error.message}`;
      case 'forbidden': return 'WisePPC refused the request (HTTP 403). The connection may not be allowed to do this.';
      default: return error.message;
    }
  }
  return 'The WisePPC request failed unexpectedly. Try again.';
}

/**
 * @param {object} options
 * @param {object[]} options.localTools                 the local tool definitions
 * @param {(name: string) => Promise<object | null>} options.callLocal   null when the name is not local
 * @param {ReturnType<import('./remote.mjs').createRemote>} options.remote
 * @param {() => void} options.toolsChanged             sends notifications/tools/list_changed
 * @param {string} options.origin                       the server origin; a cached list is only used for the same one
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {ReturnType<typeof createMutationStore>} [options.mutations]
 * @param {() => void} [options.onMutationRecorded]    called after ids were stored (wakes the event poller)
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.pollMs]                     how often to re-check the sign-in file besides fs.watch
 * @param {number} [options.listWaitMs]                 how long tools/list waits for the server when a list is cached
 * @param {number} [options.coldListWaitMs]             the same with nothing cached
 * @param {number} [options.instructionsWaitMs]         how long firstInstructions() waits
 * @param {number} [options.flushMs]                    how long close() waits for cache writes
 * @param {typeof writePrivateJson} [options.writeJson] test seam
 */
export function createProxy(options) {
  const {
    localTools,
    callLocal,
    remote,
    toolsChanged,
    origin,
    env = process.env,
    mutations = createMutationStore({ env }),
    onMutationRecorded = () => {},
    log = () => {},
    pollMs = 3000,
    listWaitMs = 3000,
    coldListWaitMs = SETUP_TIMEOUT_MS,
    instructionsWaitMs = 2000,
    flushMs = 1000,
    writeJson = writePrivateJson,
  } = options;
  const localNames = new Set(localTools.map(tool => tool.name));
  const warned = new Set();

  // --- background cache writes -------------------------------------------------------------------

  const closing = new AbortController();
  let writes = Promise.resolve(); // the tail of the queue; the jobs never reject
  function queueWrite(job) {
    if (!closing.signal.aborted) writes = writes.then(job);
  }

  // --- the cached remote list --------------------------------------------------------------------

  let latest; // the last complete list this process read; it also stands in for a cache that cannot be written

  async function readCache() {
    if (latest) return latest;
    try {
      const cache = JSON.parse(await readFile(join(await ensureProfileDir(env), CACHE_FILE), 'utf8'));
      return cache?.origin === origin && Array.isArray(cache.tools) ? cache.tools.filter(isTool) : [];
    } catch {
      return [];
    }
  }

  async function writeCache(tools) {
    try {
      await writeJson(await ensureProfileDir(env), CACHE_FILE, { version: 1, origin, tools });
    } catch (error) {
      log(`could not cache the tool list: ${error.message}`);
    }
  }

  // --- the cached server instructions --------------------------------------------------------------

  /** The instructions the remote server sent last time (same origin only), or ''. Synchronous: initialize cannot wait. */
  function cachedInstructions() {
    try {
      const cache = JSON.parse(readFileSync(join(profileDir(env), INSTRUCTIONS_FILE), 'utf8'));
      return cache?.origin === origin && typeof cache.instructions === 'string' && cache.instructions.length <= MAX_INSTRUCTIONS_CHARS ? cache.instructions : '';
    } catch {
      return '';
    }
  }

  let received = ''; // the instructions the server sent in this session

  /** Keep the server's instructions for the next session. Never throws. */
  function rememberInstructions(instructions) {
    if (typeof instructions !== 'string' || !instructions || instructions.length > MAX_INSTRUCTIONS_CHARS) return;
    received = instructions;
    queueWrite(() => writeInstructions(instructions));
  }

  async function writeInstructions(instructions) {
    if (instructions === cachedInstructions()) return;
    try {
      await writeJson(await ensureProfileDir(env), INSTRUCTIONS_FILE, { version: 1, origin, instructions });
    } catch (error) {
      log(`could not cache the server instructions: ${error.message}`);
    }
  }

  /**
   * For a profile with nothing cached: when signed in, connect now and wait briefly for the server's
   * instructions. Resolves '' when there are none in time (they are cached if they come later). Never throws.
   */
  async function firstInstructions() {
    const connect = async () => {
      if (isSignedIn(await readState(env), env)) await remote.connect();
    };
    try {
      await within(connect(), instructionsWaitMs);
    } catch (error) {
      if (!(error instanceof SignedOutError)) log(`could not get the server instructions: ${error.message}`);
    }
    return received;
  }

  // --- tools/list --------------------------------------------------------------------------------

  /** The remote page, or null when it cannot be had (signed out, offline, rate limited, ...). */
  async function fetchRemotePage(params) {
    try {
      const page = await remote.request('tools/list', params, { signal: closing.signal });
      if (!Array.isArray(page?.tools)) throw new RemoteError('The WisePPC tool list was malformed.', { kind: 'protocol' });
      return page;
    } catch (error) {
      if (!(error instanceof SignedOutError)) log(`remote tools/list failed: ${error.message}`);
      return null;
    }
  }

  function withoutCollisions(tools) {
    return tools.filter(tool => {
      if (!localNames.has(tool.name)) return true;
      if (!warned.has(tool.name)) {
        warned.add(tool.name);
        log(`warning: the remote tool "${tool.name}" has the same name as a local wiseppc-live tool; the local tool is used`);
      }
      return false;
    });
  }

  /**
   * Read the remote list page by page. `complete` is true only when every page was read and all of them
   * belong to one list; if the list may have changed in between, start over once. Never throws.
   */
  async function fetchList() {
    let tools = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      tools = [];
      let cursor;
      let epoch;
      for (let pages = 1; ; pages++) {
        const page = await fetchRemotePage(cursor === undefined ? undefined : { cursor });
        if (pages === 1) epoch = remote.listEpoch; // the first page may itself have started the session
        else if (remote.listEpoch !== epoch) break;
        if (!page) return { tools, complete: false };
        tools.push(...page.tools);
        if (typeof page.nextCursor !== 'string') return { tools, complete: true };
        cursor = page.nextCursor;
        if (pages === MAX_LIST_PAGES) return { tools, complete: false, nextCursor: cursor }; // the client can read on
      }
    }
    log('the remote tool list kept changing while it was read');
    return { tools, complete: false };
  }

  let listsStarted = 0;
  let newestList = 0; // the number of the newest list kept; an older one that arrives later is ignored
  let served; // the remote tools in our last answer, as JSON

  /** Keep a complete list for later sessions and as the fallback in this one. False when it is not usable. */
  function keepList(number, list) {
    if (!list.complete || number < newestList || closing.signal.aborted) return false;
    newestList = number;
    latest = list.tools;
    queueWrite(() => writeCache(list.tools));
    return true;
  }

  function answerList(tools, nextCursor) {
    served = JSON.stringify(tools);
    return { tools: [...localTools, ...withoutCollisions(tools)], ...(nextCursor === undefined ? {} : { nextCursor }) };
  }

  async function listTools(params = {}) {
    if (typeof params.cursor === 'string') { // reading on after MAX_LIST_PAGES
      const page = await fetchRemotePage({ cursor: params.cursor });
      return { tools: withoutCollisions(page?.tools ?? []), ...(typeof page?.nextCursor === 'string' ? { nextCursor: page.nextCursor } : {}) };
    }
    const number = ++listsStarted;
    const fetching = fetchList();
    const cached = await readCache();
    const list = await within(fetching, cached.length > 0 ? listWaitMs : coldListWaitMs);
    if (list) {
      keepList(number, list);
      return list.complete || list.nextCursor !== undefined || cached.length === 0 ? answerList(list.tools, list.nextCursor) : answerList(cached);
    }
    // No answer in time. The request goes on (a token refresh must not be cut off); announce its list if it is news.
    void fetching.then(late => {
      if (!keepList(number, late) || JSON.stringify(late.tools) === served) return;
      served = JSON.stringify(late.tools);
      toolsChanged();
    });
    return answerList(cached);
  }

  // --- tools/call --------------------------------------------------------------------------------

  async function recordMutations(result) {
    const ids = extractMutationIds(result);
    if (ids.length === 0) return;
    try {
      await mutations.record(ids, (await readState(env)).login_generation, result);
      onMutationRecorded();
    } catch (error) {
      log(`could not record the submitted mutation: ${error.message}`); // never fails the call
    }
  }

  async function callTool(name, args, signal, params) {
    const local = await callLocal(name);
    if (local !== null) return local;
    try {
      const result = await remote.request('tools/call', params, { signal, timeoutMs: CALL_TIMEOUT_MS });
      if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new RemoteError('The WisePPC server sent a malformed tool result.', { kind: 'protocol' });
      if (name === 'submit_mutation') await recordMutations(result);
      return result;
    } catch (error) {
      if (error instanceof RemoteError && error.kind === 'aborted') throw error; // cancelled: the stdio layer sends nothing
      if (signal?.aborted) throw error;
      return text(describeRemoteFailure(error), true);
    }
  }

  // --- sign-in changes ---------------------------------------------------------------------------

  let signature; // what the sign-in looked like when we last looked
  const currentSignature = async () => {
    const state = await readState(env);
    return `${isSignedIn(state, env)}:${state.login_generation}`; // a token refresh changes neither part
  };

  /** Compare with the last look; on a change drop the session and announce the new tool list. */
  async function checkSignIn() {
    try {
      const now = await currentSignature();
      if (signature === undefined) {
        signature = now;
        return false;
      }
      if (now === signature) return false;
      signature = now;
      newestList = ++listsStarted; // a list still on its way belongs to the old sign-in
      remote.resetSession();
      toolsChanged();
      return true;
    } catch (error) {
      log(`could not read the sign-in state: ${error.message}`);
      return false;
    }
  }

  let watcher;
  let timer;
  let debounce;
  /** Watch the profile directory (oauth.json is replaced by rename, so the file itself cannot be watched). */
  async function startWatching() {
    await checkSignIn(); // sets the baseline
    try {
      watcher = watch(await ensureProfileDir(env), { persistent: false }, (_event, file) => {
        if (file && String(file) !== STATE_FILE) return; // not oauth.json.<pid>.<rand>.tmp: reading mid-write races the rename
        clearTimeout(debounce);
        debounce = setTimeout(checkSignIn, 50);
        debounce.unref();
      });
      watcher.on('error', () => {}); // the poll below still covers us
    } catch (error) {
      log(`not watching the sign-in file (${error.message}); polling instead`);
    }
    timer = setInterval(checkSignIn, pollMs);
    timer.unref();
  }

  function stopWatching() {
    watcher?.close();
    clearInterval(timer);
    clearTimeout(debounce);
  }

  /** Shutdown: start nothing new, and wait for the cache writes under way, at most flushMs. Never throws. */
  async function close() {
    closing.abort();
    remote.close();
    stopWatching();
    await within(writes, flushMs);
  }

  return { close, firstInstructions, listTools, callTool, checkSignIn, startWatching, stopWatching, mutations, remote, cachedInstructions, rememberInstructions };
}
