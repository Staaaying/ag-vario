'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const rpcClient = require('./rpc-client');
const sqliteReader = require('./sqlite-reader');
const remoteCollector = require('./remote-collector');
const pricing = require('../core/pricing');
const pricingSync = require('../core/pricing-sync');
const quota = require('../core/quota');
const session = require('../core/session');
const context = require('../core/context');
const usage = require('../core/usage');

const DEFAULT_STATE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'ag-vario');
const DEFAULT_QUOTA_TTL_MS = 4 * 60 * 1000;
const DEFAULT_USAGE_SCAN_THROTTLE_MS = 10 * 1000;
const DEFAULT_PRICING_TTL_MS = 24 * 60 * 60 * 1000;
const PRICING_RETRY_MS = 6 * 60 * 60 * 1000;
const MAX_PRICING_DOC_BYTES = 512 * 1024;
const PRICING_CACHE_VERSION = 1;
const AVATAR_POS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AVATAR_NEG_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_CONV_DB_CACHE_ENTRIES = 128;

function lookupPublicHost(hostname, options, callback) {
  // Validate both families and return these exact answers to the socket. A
  // separate preflight lookup would allow the address to change before connect.
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.some(({ address }) => isPrivateOrLocalHostname(address))) {
      return callback(new Error('Private or local hosts are not permitted'));
    }
    const matches = options.family ? addresses.filter((a) => a.family === options.family) : addresses;
    if (!matches.length) return callback(new Error('No address for requested family'));
    if (options.all) return callback(null, matches);
    callback(null, matches[0].address, matches[0].family);
  });
}

function httpsGetLimited(
  url,
  {
    timeoutMs = 6000,
    maxBytes = MAX_PRICING_DOC_BYTES,
    redirectsLeft = 3,
    requireImage = false,
    rejectPrivateHosts = false,
    getFn = https.get
  } = {}
) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error('Invalid URL'));
      return;
    }
    if (parsed.protocol !== 'https:') {
      reject(new Error('Only HTTPS URLs are permitted'));
      return;
    }
    if (rejectPrivateHosts && isPrivateOrLocalHostname(parsed.hostname)) {
      reject(new Error('Private or local hosts are not permitted'));
      return;
    }
    let aborted = false;
    const requestOptions = { timeout: timeoutMs, headers: { 'User-Agent': 'ag-vario' } };
    if (rejectPrivateHosts) {
      requestOptions.lookup = lookupPublicHost;
      requestOptions.agent = false;
    }
    const req = getFn(parsed, requestOptions, (res) => {
      if (
        (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) &&
        res.headers?.location &&
        redirectsLeft > 0
      ) {
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsed).toString();
        } catch {
          res.resume?.();
          reject(new Error('Invalid redirect URL'));
          return;
        }
        res.resume?.();
        resolve(
          httpsGetLimited(nextUrl, {
            timeoutMs,
            maxBytes,
            redirectsLeft: redirectsLeft - 1,
            requireImage,
            rejectPrivateHosts,
            getFn
          })
        );
        return;
      }
      if (res.statusCode !== 200) {
        res.resume?.();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const contentType = String(res.headers?.['content-type'] || 'image/png').split(';')[0].trim();
      if (requireImage && !contentType.startsWith('image/')) {
        res.resume?.();
        reject(new Error('Non-image content type'));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          aborted = true;
          req.destroy(new Error('Response exceeds size limit'));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (aborted) return;
        const buffer = Buffer.concat(chunks);
        resolve(requireImage ? { contentType, buffer } : buffer.toString('utf8'));
      });
    });
    req.setTimeout(timeoutMs, () => {
      aborted = true;
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', reject);
  });
}

function defaultFetchText(url, timeoutMs = 6000, redirectsLeft = 3) {
  return httpsGetLimited(url, { timeoutMs, maxBytes: MAX_PRICING_DOC_BYTES, redirectsLeft, requireImage: false });
}

function defaultFetchImage(url, timeoutMs = 4000, redirectsLeft = 3) {
  return httpsGetLimited(url, {
    timeoutMs,
    maxBytes: MAX_AVATAR_BYTES,
    redirectsLeft,
    requireImage: true,
    rejectPrivateHosts: true
  });
}

function readCustomAvatar(stateDir) {
  const candidates = [
    ['avatar-custom.png', 'image/png'],
    ['avatar-custom.jpg', 'image/jpeg'],
    ['avatar-custom.jpeg', 'image/jpeg'],
    ['avatar-custom.webp', 'image/webp']
  ];
  for (const [filename, mime] of candidates) {
    const filePath = path.join(stateDir, filename);
    try {
      if (!fs.existsSync(filePath)) continue;
      const st = fs.statSync(filePath);
      if (st.size <= 0 || st.size > MAX_AVATAR_BYTES) continue;
      const b64 = fs.readFileSync(filePath).toString('base64');
      return `data:${mime};base64,${b64}`;
    } catch {}
  }
  return null;
}

function extractChatModelCalls(generatorMetadata = []) {
  const out = [];
  for (const item of Array.isArray(generatorMetadata) ? generatorMetadata : []) {
    if (!item || typeof item !== 'object') continue;
    const cm = item.chatModel || item;
    if (!cm || typeof cm !== 'object') continue;
    out.push({
      ...item,
      chatModel: cm
    });
  }
  return out;
}

function hasContextSectionsOrTools(cm) {
  if (!cm || typeof cm !== 'object') return false;
  const secs = cm.promptSections || cm.prompt_sections || [];
  const tools = cm.tools || [];
  const msgs = cm.messagePrompts || cm.message_prompts || [];
  return secs.length > 0 || tools.length > 0 || msgs.length > 0;
}

function countUserTurnsFromSteps(steps = []) {
  let turns = 0;
  for (const s of Array.isArray(steps) ? steps : []) {
    const t = s?.type ?? s?.stepType ?? s?.step_type;
    if (t === 14 || t === 'CORTEX_STEP_TYPE_USER_INPUT') turns++;
  }
  return turns;
}

function countCheckpointsFromSteps(steps = []) {
  let count = 0;
  for (const s of Array.isArray(steps) ? steps : []) {
    const t = s?.type ?? s?.stepType ?? s?.step_type;
    if (t === 23 || t === 'CORTEX_STEP_TYPE_CHECKPOINT') count++;
  }
  return count;
}

/**
 * Normalizes an IPC backend descriptor. Only an absent backend (legacy callers)
 * or an explicit `{ kind: 'local' }` maps to local; any other malformed value
 * fails closed as `invalid` so it can never fall through to local data.
 */
function normalizeBackend(backend) {
  if (backend === undefined || backend === null) {
    return { kind: 'local', hostId: null, label: null, key: 'local' };
  }
  if (typeof backend === 'object' && backend.kind === 'local') {
    return { kind: 'local', hostId: null, label: null, key: 'local' };
  }
  if (
    typeof backend === 'object' &&
    backend.kind === 'ssh' &&
    typeof backend.hostId === 'string' &&
    backend.hostId.trim()
  ) {
    const hostId = backend.hostId.trim();
    const label = typeof backend.label === 'string' && backend.label.trim() ? backend.label.trim() : hostId;
    return { kind: 'ssh', hostId, label, key: `ssh:${hostId}` };
  }
  return { kind: 'invalid', hostId: null, label: null, key: 'invalid' };
}

const INVALID_BACKEND_RESULT = Object.freeze({ ok: false, error: 'Unrecognized window backend' });

const PRIVATE_IPV4_RANGES = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0a80000, 16]
];

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((p) => p > 255)) return true;
    const ip = ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
    return PRIVATE_IPV4_RANGES.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return ((ip & mask) >>> 0) === base;
    });
  }
  if (h.includes(':')) {
    // Canonicalize expanded IPv6 and scoped link-local answers from DNS.
    let address;
    try {
      address = new URL(`https://[${h.split('%')[0]}]/`).hostname.slice(1, -1);
    } catch {
      return true;
    }
    if (address === '::' || address === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(address)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(address)) return true;
    if (address.startsWith('::ffff:')) return true;
  }
  return false;
}

function createCollector(options = {}) {
  const dataDir = options.dataDir || sqliteReader.DEFAULT_DATA_DIR;
  const stateDir = options.stateDir || DEFAULT_STATE_DIR;
  const quotaTtlMs = Number.isFinite(Number(options.quotaTtlMs)) ? Number(options.quotaTtlMs) : DEFAULT_QUOTA_TTL_MS;
  const usageScanThrottleMs = Number.isFinite(Number(options.usageScanThrottleMs))
    ? Number(options.usageScanThrottleMs)
    : DEFAULT_USAGE_SCAN_THROTTLE_MS;
  const pricingTtlMs = Number.isFinite(Number(options.pricingTtlMs))
    ? Number(options.pricingTtlMs)
    : DEFAULT_PRICING_TTL_MS;
  const pricingSyncEnabled = options.pricingSyncEnabled !== false;
  const createRpcClientFn = typeof options.createRpcClientFn === 'function'
    ? options.createRpcClientFn
    : rpcClient.createRpcClient;
  const createRemoteRpcClientFn = typeof options.createRemoteRpcClientFn === 'function'
    ? options.createRemoteRpcClientFn
    : rpcClient.createRemoteRpcClient;
  const getRemoteConnectionFn = typeof options.getRemoteConnectionFn === 'function'
    ? options.getRemoteConnectionFn
    : null;
  const fetchUrlFn = typeof options.fetchUrlFn === 'function' ? options.fetchUrlFn : defaultFetchImage;
  const fetchTextFn = typeof options.fetchTextFn === 'function' ? options.fetchTextFn : defaultFetchText;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;

  const rpcClientsByOrigin = new Map();
  const remoteClientsByHost = new Map();
  const remoteHostStores = new Map();
  const accountEpochs = new Map();
  const quotaCacheByKey = new Map();
  const quotaSeqByKey = new Map();
  const profileByBackend = new Map();
  const clientModelConfigsByBackend = new Map();
  let usageScanCache = null;
  let summariesCache = null;
  const convDbCache = new Map();
  const usageCachePath = path.join(stateDir, 'conversations-cache-v1.json');
  let usageMemoryCache = null;
  let usageScanInFlight = null;
  let usagePersistChain = Promise.resolve();
  let usageCachePendingPersist = false;

  function getCachedSummaries() {
    const fp = sqliteReader.getSummaryDbFingerprint(dataDir);
    if (summariesCache && summariesCache.fingerprint === fp) {
      return summariesCache.data;
    }
    const data = sqliteReader.readConversationSummaries(dataDir);
    summariesCache = { fingerprint: fp, data };
    return data;
  }

  function readConversationDbCached(dbPath, { includeCalls = true } = {}) {
    let fp;
    try {
      fp = sqliteReader.getDbFingerprint(dbPath);
    } catch {
      convDbCache.delete(dbPath);
      return null;
    }

    let entry = convDbCache.get(dbPath);
    if (entry && entry.fingerprint === fp) {
      convDbCache.delete(dbPath);
      convDbCache.set(dbPath, entry);
      if (includeCalls) {
        if (entry.full) return entry.full;
      } else if (entry.full || entry.stepsOnly) {
        return entry.full || entry.stepsOnly;
      }
    } else {
      convDbCache.delete(dbPath);
      entry = { fingerprint: fp, stepsOnly: null, full: null };
    }

    const dbRes = sqliteReader.readConversationDb(dbPath, { includeCalls, includeContext: false });
    if (includeCalls) {
      entry.full = dbRes;
      entry.stepsOnly = null;
    } else {
      entry.stepsOnly = dbRes;
    }

    convDbCache.delete(dbPath);
    convDbCache.set(dbPath, entry);
    if (convDbCache.size > MAX_CONV_DB_CACHE_ENTRIES) {
      const oldestKey = convDbCache.keys().next().value;
      if (oldestKey !== undefined) convDbCache.delete(oldestKey);
    }
    return dbRes;
  }

  const pricingCachePath = path.join(stateDir, 'pricing-cache-v1.json');
  let pricingState = {
    fetchedAtMs: 0,
    lastAttemptAtMs: 0,
    sources: { gemini: false, claude: false },
    byVendor: {},
    models: {}
  };
  let pricingRefreshInFlight = null;

  function isPricingSyncComplete(state) {
    return Boolean(state?.sources?.gemini && state?.sources?.claude);
  }

  try {
    if (fs.existsSync(pricingCachePath)) {
      const cached = JSON.parse(fs.readFileSync(pricingCachePath, 'utf8'));
      if (cached && cached.version === PRICING_CACHE_VERSION && cached.models && typeof cached.models === 'object') {
        const fetchedAtMs = Number(cached.fetchedAtMs) || 0;
        const sources =
          cached.sources && typeof cached.sources === 'object'
            ? { gemini: Boolean(cached.sources.gemini), claude: Boolean(cached.sources.claude) }
            : { gemini: true, claude: true };
        const complete = Boolean(sources.gemini && sources.claude);
        pricingState = {
          fetchedAtMs,
          // On startup after a partial sync failure, allow one immediate retry to heal the missing vendor.
          lastAttemptAtMs: complete ? fetchedAtMs : 0,
          sources,
          byVendor: cached.byVendor && typeof cached.byVendor === 'object' ? cached.byVendor : {},
          models: cached.models
        };
        pricing.setDynamicPricing(pricingState.models);
      }
    }
  } catch {}

  async function refreshPricing({ force = false } = {}) {
    if (pricingRefreshInFlight) return pricingRefreshInFlight;
    const nowMs = nowFn();
    if (!force) {
      if (isPricingSyncComplete(pricingState) && pricingState.fetchedAtMs > 0 && nowMs - pricingState.fetchedAtMs < pricingTtlMs) {
        return {
          ok: true,
          updated: false,
          cached: true,
          count: Object.keys(pricingState.models).length,
          sources: { gemini: false, claude: false }
        };
      }
      if (pricingState.lastAttemptAtMs > 0 && nowMs - pricingState.lastAttemptAtMs < PRICING_RETRY_MS) {
        return {
          ok: false,
          updated: false,
          throttled: true,
          count: Object.keys(pricingState.models).length,
          sources: { gemini: false, claude: false }
        };
      }
    }

    pricingRefreshInFlight = (async () => {
      pricingState.lastAttemptAtMs = nowMs;
      const [gemRes, cldRes] = await Promise.allSettled([
        fetchTextFn(pricingSync.OFFICIAL_PRICING_URLS.gemini),
        fetchTextFn(pricingSync.OFFICIAL_PRICING_URLS.claude)
      ]);

      let gemModels = null;
      let cldModels = null;
      if (gemRes.status === 'fulfilled' && typeof gemRes.value === 'string') {
        try {
          const parsed = pricingSync.parseGeminiPricingMarkdown(gemRes.value);
          if (Object.keys(parsed).length > 0) gemModels = parsed;
        } catch {}
      }
      if (cldRes.status === 'fulfilled' && typeof cldRes.value === 'string') {
        try {
          const parsed = pricingSync.parseClaudePricingMarkdown(cldRes.value);
          if (Object.keys(parsed).length > 0) cldModels = parsed;
        } catch {}
      }

      const sources = { gemini: Boolean(gemModels), claude: Boolean(cldModels) };
      if (!sources.gemini && !sources.claude) {
        return {
          ok: false,
          updated: false,
          count: Object.keys(pricingState.models).length,
          sources
        };
      }

      const merged = pricingSync.mergeSyncedPricing(pricingState.byVendor, {
        gemini: gemModels,
        claude: cldModels
      });
      pricingState = {
        fetchedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        sources,
        byVendor: merged.byVendor,
        models: merged.models
      };
      try {
        sqliteReader.saveCacheAtomic(pricingCachePath, {
          version: PRICING_CACHE_VERSION,
          fetchedAtMs: nowMs,
          sources,
          byVendor: merged.byVendor,
          models: merged.models
        });
      } catch {}
      pricing.setDynamicPricing(merged.models);

      return {
        ok: true,
        updated: true,
        count: Object.keys(merged.models).length,
        sources
      };
    })().finally(() => {
      pricingRefreshInFlight = null;
    });

    return pricingRefreshInFlight;
  }

  function maybeRefreshPricing() {
    if (!pricingSyncEnabled || pricingRefreshInFlight) return;
    const nowMs = nowFn();
    if (isPricingSyncComplete(pricingState) && pricingState.fetchedAtMs > 0 && nowMs - pricingState.fetchedAtMs < pricingTtlMs) return;
    if (pricingState.lastAttemptAtMs > 0 && nowMs - pricingState.lastAttemptAtMs < PRICING_RETRY_MS) return;
    void refreshPricing({ force: false }).catch(() => {});
  }

  function syncAccountEpoch(b, client) {
    const epoch = remoteCollector.readConnectionEpoch(client);
    if (accountEpochs.get(b.key) !== epoch) {
      accountEpochs.set(b.key, epoch);
      quotaCacheByKey.delete(`${b.key}|remote`);
      profileByBackend.delete(b.key);
      clientModelConfigsByBackend.delete(b.key);
    }
    return epoch;
  }

  function getClient(origin, backend = null) {
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return null;
    if (b.kind === 'ssh') {
      if (!remoteClientsByHost.has(b.hostId)) {
        if (!getRemoteConnectionFn && createRemoteRpcClientFn === rpcClient.createRemoteRpcClient) {
          return null;
        }
        remoteClientsByHost.set(
          b.hostId,
          createRemoteRpcClientFn({
            hostId: b.hostId,
            getConnection: getRemoteConnectionFn
          })
        );
      }
      const client = remoteClientsByHost.get(b.hostId);
      if (client) syncAccountEpoch(b, client);
      return client;
    }
    if (!origin) return null;
    const norm = rpcClient.normalizeLoopbackOrigin(origin);
    if (!norm) return null;
    if (!rpcClientsByOrigin.has(norm)) {
      rpcClientsByOrigin.set(norm, createRpcClientFn(norm, { dataDir, authBootstrap: options.authBootstrap }));
    }
    return rpcClientsByOrigin.get(norm);
  }

  function getRemoteHostStore(backend) {
    const b = normalizeBackend(backend);
    if (b.kind !== 'ssh') return null;
    const client = getClient(null, b);
    if (!client) return null;
    if (!remoteHostStores.has(b.hostId)) {
      remoteHostStores.set(
        b.hostId,
        remoteCollector.createRemoteHostStore({
          hostId: b.hostId,
          label: b.label,
          stateDir,
          client,
          usageScanThrottleMs,
          nowFn,
          resolveContextLimit: (modelInput, contextLimitHint, callLimit = null) =>
            resolveContextLimit(modelInput, contextLimitHint, callLimit, b)
        })
      );
    }
    return remoteHostStores.get(b.hostId);
  }

  async function resolveAvatarDataUrl({ profilePictureUrl = null, backend = null } = {}) {
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return null;
    // The local custom avatar is a macOS-side preference for the local account only.
    if (b.kind === 'local') {
      const custom = readCustomAvatar(stateDir);
      if (custom) return custom;
    }

    const cleanUrl = String(profilePictureUrl || '').trim();
    if (
      /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(cleanUrl) &&
      cleanUrl.length <= MAX_AVATAR_BYTES * 1.4
    ) {
      return cleanUrl;
    }
    if (!cleanUrl.startsWith('https://')) return null;

    const nowMs = nowFn();
    const hashInput = b.kind === 'ssh' ? `${b.key}\n${cleanUrl}` : cleanUrl;
    const hash = crypto.createHash('sha256').update(hashInput).digest('hex');
    const cacheFile = path.join(stateDir, 'avatars', `${hash}.json`);

    try {
      if (fs.existsSync(cacheFile)) {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        const age = nowMs - Number(cached?.fetchedAtMs || 0);
        if (cached.dataUrl && age < AVATAR_POS_TTL_MS) return cached.dataUrl;
        if (cached.dataUrl === null && age < AVATAR_NEG_TTL_MS) return null;
      }
    } catch {}

    try {
      const res = await fetchUrlFn(cleanUrl);
      if (res && res.buffer && res.buffer.length > 0) {
        const mime = res.contentType || 'image/png';
        const dataUrl = `data:${mime};base64,${res.buffer.toString('base64')}`;
        try {
          sqliteReader.saveCacheAtomic(cacheFile, { dataUrl, fetchedAtMs: nowMs });
        } catch {}
        return dataUrl;
      }
    } catch {}

    try {
      sqliteReader.saveCacheAtomic(cacheFile, { dataUrl: null, fetchedAtMs: nowMs });
    } catch {}
    return null;
  }

  function resolveContextLimit(modelInput, contextLimitHint, callLimit = null, backend = null) {
    const direct = Number(callLimit);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const b = normalizeBackend(backend);
    const configs = clientModelConfigsByBackend.get(b.key) || [];
    const fromConfigs = quota.lookupContextLimit(modelInput, configs);
    if (fromConfigs) return fromConfigs;
    const hint = Number(contextLimitHint);
    return Number.isFinite(hint) && hint > 0 ? hint : null;
  }

  async function getQuotaSnapshot({ origin, backend = null, force = false, currentModel = null } = {}) {
    maybeRefreshPricing();
    const nowMs = nowFn();
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return { ...INVALID_BACKEND_RESULT };
    const normOrigin = rpcClient.normalizeLoopbackOrigin(origin) || '__default__';
    const cacheKey = b.kind === 'ssh' ? `${b.key}|remote` : `${b.key}|${normOrigin}`;
    const client = getClient(origin, b);
    const epoch = accountEpochs.get(b.key);
    if (!client || epoch === null) {
      return {
        ok: false,
        error: b.kind === 'ssh' ? 'SSH remote connection unavailable' : 'Invalid or unavailable local server origin'
      };
    }

    const currentEpoch = () => b.kind !== 'ssh' || syncAccountEpoch(b, client) === epoch;
    const existing = quotaCacheByKey.get(cacheKey);

    if (!force && existing && nowMs - existing.fetchedAtMs < quotaTtlMs) {
      const rebuilt = quota.buildQuotaSnapshot({
        quotaSummaryRes: existing.quotaSummaryRes,
        userStatusRes: existing.userStatusRes,
        nowMs,
        updatedAtMs: existing.fetchedAtMs,
        currentModel
      });
      rebuilt.profile.avatarDataUrl = existing.avatarDataUrl || null;
      return { ok: true, cached: true, data: rebuilt };
    }

    const reqSeq = (quotaSeqByKey.get(cacheKey) || 0) + 1;
    quotaSeqByKey.set(cacheKey, reqSeq);
    const isLatest = () => quotaSeqByKey.get(cacheKey) === reqSeq;

    const [summaryRes, statusRes] = await Promise.allSettled([
      client.retrieveUserQuotaSummary(),
      client.getUserStatus()
    ]);

    if (!currentEpoch()) return { ok: false, error: 'SSH remote connection unavailable' };
    const quotaSummaryRes = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
    const userStatusRes = statusRes.status === 'fulfilled' ? statusRes.value : null;

    if (!quotaSummaryRes && !userStatusRes) {
      const errMsg = summaryRes.reason?.message || statusRes.reason?.message || 'Quota RPC failed';
      return { ok: false, error: errMsg };
    }

    const snap = quota.buildQuotaSnapshot({
      quotaSummaryRes,
      userStatusRes,
      nowMs,
      updatedAtMs: nowMs,
      currentModel
    });

    let avatarDataUrl = existing?.avatarDataUrl || null;
    try {
      avatarDataUrl = await resolveAvatarDataUrl({
        profilePictureUrl: snap.profile.profilePictureUrl,
        backend: b
      });
    } catch {}
    snap.profile.avatarDataUrl = avatarDataUrl;

    if (!currentEpoch()) return { ok: false, error: 'SSH remote connection unavailable' };
    // A slower, older refresh must never overwrite a newer committed snapshot.
    if (!isLatest()) {
      return { ok: true, cached: false, stale: true, data: snap };
    }
    if (Array.isArray(snap.clientModelConfigs) && snap.clientModelConfigs.length > 0) {
      clientModelConfigsByBackend.set(b.key, snap.clientModelConfigs);
    }

    profileByBackend.set(b.key, snap.profile);

    quotaCacheByKey.set(cacheKey, {
      fetchedAtMs: nowMs,
      quotaSummaryRes,
      userStatusRes,
      avatarDataUrl
    });

    return { ok: true, cached: false, data: snap };
  }

  async function loadCallsForConversation(origin, conversationId, { includeMessages = false } = {}) {
    const dbPath = sqliteReader.resolveConversationDbPath(dataDir, conversationId);
    let calls = null;
    let turns = null;
    let checkpointCount = null;
    let lastStepHasError = false;
    let source = 'rpc';

    const client = getClient(origin);
    if (client) {
      try {
        const res = await client.getCascadeTrajectoryGeneratorMetadata(conversationId, {
          offset: 0,
          includeMessages
        });
        const list = extractChatModelCalls(res?.generatorMetadata);
        if (list.length > 0) calls = list;
      } catch {}
    }

    if (dbPath) {
      try {
        const dbRes = readConversationDbCached(dbPath, { includeCalls: !calls });
        if (dbRes) {
          turns = dbRes.turns;
          checkpointCount = dbRes.checkpointCount || 0;
          lastStepHasError = dbRes.lastStepHasError;
          if (!calls) {
            calls = dbRes.calls;
            source = 'sqlite';
          }
        }
      } catch {}
    }

    if (turns === null && client) {
      try {
        const traj = await client.getCascadeTrajectory(conversationId);
        const steps = traj?.trajectory?.steps;
        turns = countUserTurnsFromSteps(steps);
        checkpointCount = countCheckpointsFromSteps(steps);
      } catch {}
    }

    return {
      calls: calls || [],
      turns: turns || 0,
      checkpointCount: checkpointCount || 0,
      lastStepHasError,
      source
    };
  }

  async function getSessionSnapshot({ origin = null, backend = null, conversationId, contextLimitHint = null } = {}) {
    maybeRefreshPricing();
    if (!conversationId) {
      return { ok: false, error: 'Missing conversationId' };
    }
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return { ...INVALID_BACKEND_RESULT };
    if (b.kind === 'ssh') {
      const store = getRemoteHostStore(b);
      if (!store) {
        return { ok: false, error: 'SSH remote connection unavailable' };
      }
      return store.getSessionSnapshot({ conversationId, contextLimitHint });
    }
    if (!sqliteReader.resolveConversationDbPath(dataDir, conversationId)) {
      return { ok: false, error: 'Invalid conversationId' };
    }

    const summaries = getCachedSummaries();
    const meta = summaries.byId.get(conversationId);
    const mainData = await loadCallsForConversation(origin, conversationId, { includeMessages: false });

    const mainStats = session.computeSessionStats({
      conversationId,
      title: meta?.title || conversationId.slice(0, 8),
      turns: mainData.turns,
      checkpointCount: mainData.checkpointCount,
      calls: mainData.calls,
      contextLimit: null
    });
    const resolvedLimit = resolveContextLimit(
      mainStats.latestModel || mainStats.primaryModel,
      contextLimitHint,
      mainStats.waterline?.contextLimit
    );
    if (resolvedLimit && resolvedLimit !== mainStats.waterline?.contextLimit) {
      mainStats.waterline = context.computeContextWaterline(mainStats.currentContextTokens, resolvedLimit);
    }

    const children = summaries.childrenByRoot.get(conversationId) || [];
    const childStatsList = [];
    for (const childMeta of children) {
      const childId = childMeta.conversationId;
      const dbPath = sqliteReader.resolveConversationDbPath(dataDir, childId);
      let childCalls = [];
      let childLastErr = false;

      if (dbPath && childMeta.normalizedStatus === 'Running' && origin) {
        const loaded = await loadCallsForConversation(origin, childId, { includeMessages: false });
        childCalls = loaded.calls;
        childLastErr = loaded.lastStepHasError;
      } else if (dbPath) {
        try {
          const dbRes = readConversationDbCached(dbPath, { includeCalls: true });
          if (dbRes) {
            childCalls = dbRes.calls;
            childLastErr = dbRes.lastStepHasError;
          }
        } catch {}
      }

      const childStats = session.computeSessionStats({
        conversationId: childId,
        title: childMeta.title,
        calls: childCalls
      });
      const childLimit = resolveContextLimit(
        childStats.latestModel || childStats.primaryModel,
        contextLimitHint,
        childStats.waterline?.contextLimit
      );
      if (childLimit && childLimit !== childStats.waterline?.contextLimit) {
        childStats.waterline = context.computeContextWaterline(childStats.currentContextTokens, childLimit);
      }

      childStatsList.push({
        ...childStats,
        kind: childMeta.kind,
        status: childMeta.status,
        killed: childMeta.killed,
        lastStepHasError: childLastErr,
        normalizedStatus: session.normalizeSubagentStatus({
          status: childMeta.status,
          killed: childMeta.killed,
          lastStepHasError: childLastErr
        })
      });
    }

    const combined = session.combineSessionWithSubagents(mainStats, childStatsList);
    return {
      ok: true,
      conversationId,
      source: mainData.source,
      data: combined
    };
  }

  async function getContextBreakdown({ origin = null, backend = null, conversationId, contextLimitHint = null } = {}) {
    if (!conversationId) {
      return { ok: false, error: 'Missing conversationId' };
    }
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return { ...INVALID_BACKEND_RESULT };
    if (b.kind === 'ssh') {
      const store = getRemoteHostStore(b);
      if (!store) {
        return { ok: false, error: 'SSH remote connection unavailable' };
      }
      return store.getContextBreakdown({ conversationId, contextLimitHint });
    }
    const dbPath = sqliteReader.resolveConversationDbPath(dataDir, conversationId);
    if (!dbPath) {
      return { ok: false, error: 'Invalid conversationId' };
    }

    let chatModel = null;
    let source = 'rpc';
    const client = getClient(origin);
    if (client) {
      try {
        const res = await client.getCascadeTrajectoryGeneratorMetadata(conversationId, {
          offset: 0,
          includeMessages: true
        });
        const list = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
        for (let i = list.length - 1; i >= 0; i--) {
          const cm = list[i]?.chatModel;
          if (cm && hasContextSectionsOrTools(cm)) {
            chatModel = cm;
            break;
          }
        }
        if (!chatModel && list.length > 0) {
          chatModel = list[list.length - 1]?.chatModel || null;
        }
      } catch {}
    }

    if (!chatModel || !hasContextSectionsOrTools(chatModel)) {
      if (fs.existsSync(dbPath)) {
        try {
          const detail = sqliteReader.readConversationDb(dbPath, { includeContext: true });
          if (detail.contextChatModel) {
            chatModel = detail.contextChatModel;
            source = 'sqlite';
          }
        } catch {}
      }
    }

    if (!chatModel) {
      return { ok: false, error: 'Context metadata unavailable for this session' };
    }

    const callLimit =
      chatModel.maxContextTokens ??
      chatModel.chatStartMetadata?.contextWindowMetadata?.maxContextTokens ??
      chatModel.chat_start_metadata?.context_window_metadata?.max_context_tokens ??
      null;
    const limit = resolveContextLimit(chatModel, contextLimitHint, callLimit);
    return {
      ok: true,
      conversationId,
      source,
      data: context.computeContextBreakdown(chatModel, { contextLimit: limit })
    };
  }

  function persistUsageCacheSerialized(cacheObj) {
    usagePersistChain = usagePersistChain
      .catch(() => {})
      .then(() => sqliteReader.saveCacheAtomicAsync(usageCachePath, cacheObj));
    return usagePersistChain;
  }

  async function ensureUsageScan(force = false) {
    const nowMs = nowFn();
    if (!force && usageScanCache && nowMs - usageScanCache.scannedAtMs < usageScanThrottleMs) {
      return usageScanCache.scan;
    }
    if (usageScanInFlight) {
      return usageScanInFlight;
    }
    usageScanInFlight = (async () => {
      if (!usageMemoryCache) {
        usageMemoryCache = sqliteReader.loadCache(usageCachePath);
      }
      const summaries = getCachedSummaries();
      const scan = await sqliteReader.scanConversationsIncrementalAsync({
        dataDir,
        cachePath: null,
        summaries,
        cache: usageMemoryCache,
        persist: false
      });
      if (scan.cacheDirty) {
        usageCachePendingPersist = true;
      }
      if (usageCachePendingPersist) {
        try {
          await persistUsageCacheSerialized(usageMemoryCache);
          usageCachePendingPersist = false;
        } catch {}
      }
      usageScanCache = { scannedAtMs: nowFn(), scan };
      return scan;
    })().finally(() => {
      usageScanInFlight = null;
    });
    return usageScanInFlight;
  }

  async function getUsageReport({ backend = null, period = '7D', selectedDateKey = null, force = false } = {}) {
    maybeRefreshPricing();
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return { ...INVALID_BACKEND_RESULT };
    if (b.kind === 'ssh') {
      const store = getRemoteHostStore(b);
      if (!store) {
        return { ok: false, error: 'SSH remote connection unavailable' };
      }
      const scope = String(period || '7D').toUpperCase() === 'ALL' ? 'ALL' : '30D';
      try {
        const scan = await store.ensureRemoteUsageScan({ scope, force });
        const { scanned, cacheHits, errors } = scan.stats;
        if (scanned === 0 && cacheHits === 0 && errors.length > 0) {
          return { ok: false, error: errors[0].error };
        }
        const report = usage.computeUsageReport(scan.sessions, {
          period,
          nowMs: nowFn(),
          selectedDateKey
        });
        return {
          ok: true,
          data: report,
          profile: profileByBackend.get(b.key) || null,
          scanStats: scan.stats
        };
      } catch (err) {
        return { ok: false, error: err?.message || 'Remote usage RPC failed' };
      }
    }

    const scan = await ensureUsageScan(force);
    const report = usage.computeUsageReport(scan.sessions, {
      period,
      nowMs: nowFn(),
      selectedDateKey
    });
    return {
      ok: true,
      data: report,
      profile: profileByBackend.get('local') || null,
      scanStats: scan.stats
    };
  }

  async function getTodayUsageSummary({ backend = null, force = false } = {}) {
    const b = normalizeBackend(backend);
    if (b.kind === 'invalid') return { ...INVALID_BACKEND_RESULT };
    if (b.kind === 'ssh') {
      const store = getRemoteHostStore(b);
      if (!store) {
        return { ok: false, error: 'SSH remote connection unavailable' };
      }
      try {
        const scan = await store.ensureRemoteUsageScan({ scope: 'TODAY', force });
        const { scanned, cacheHits, errors } = scan.stats;
        if (scanned === 0 && cacheHits === 0 && errors.length > 0) {
          return { ok: false, error: errors[0].error };
        }
        const report = usage.computeUsageReport(scan.sessions, {
          period: '7D',
          nowMs: nowFn()
        });
        return {
          ok: true,
          data: report.today
        };
      } catch (err) {
        return { ok: false, error: err?.message || 'Remote usage RPC failed' };
      }
    }

    const scan = await ensureUsageScan(force);
    const report = usage.computeUsageReport(scan.sessions, {
      period: '7D',
      nowMs: nowFn()
    });
    return {
      ok: true,
      data: report.today
    };
  }

  return {
    getQuotaSnapshot,
    getSessionSnapshot,
    getContextBreakdown,
    getUsageReport,
    getTodayUsageSummary,
    resolveAvatarDataUrl,
    refreshPricing
  };
}

module.exports = {
  DEFAULT_STATE_DIR,
  httpsGetLimited,
  createCollector
};
