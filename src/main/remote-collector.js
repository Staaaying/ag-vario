'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const sqliteReader = require('./sqlite-reader');
const pricing = require('../core/pricing');
const session = require('../core/session');
const context = require('../core/context');
const usage = require('../core/usage');

const UNAVAILABLE = Object.freeze({ ok: false, error: 'SSH remote connection unavailable' });
const REMOTE_CACHE_VERSION = 1;
const MAX_REMOTE_SESSION_CACHE = 64;
const TRAJECTORIES_CACHE_TTL_MS = 3000;
// GetAllCascadeTrajectories is heavy (hundreds of KB): refresh it slowly when the
// focused chat is quiet, and a bit faster while it shows new steps/calls.
const INDEX_IDLE_TTL_MS = 60 * 1000;
const INDEX_ACTIVE_TTL_MS = 15 * 1000;
const REMOTE_SCAN_CONCURRENCY = 3;
const SEARCH_LIMIT = 1000;

function parseIsoMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value).trim());
  return Number.isFinite(ms) ? ms : null;
}

function stepTypeMatches(step, num, name) {
  const t = step?.type ?? step?.stepType ?? step?.step_type;
  return t === num || t === name;
}

function stepHasError(step) {
  if (!step || typeof step !== 'object') return false;
  const status = String(step.status || '').toUpperCase();
  if (status === 'CORTEX_STEP_STATUS_ERROR' || status === 'CORTEX_STEP_STATUS_FAILED') {
    return true;
  }
  const err = step.error || step.errorDetails || step.error_details;
  if (typeof err === 'string' && err.trim().length > 0) return true;
  if (err && typeof err === 'object' && Object.keys(err).length > 0) return true;
  return false;
}

function extractSubagentLinksFromStep(step) {
  const out = [];
  const inv = step?.invokeSubagent || step?.invoke_subagent;
  if (!inv || typeof inv !== 'object') return out;
  const specs = Array.isArray(inv.subagents) ? inv.subagents : [];
  const results = Array.isArray(inv.results) ? inv.results : [];
  const createdMs = parseIsoMs(step?.metadata?.createdAt ?? step?.metadata?.created_at);

  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    const cid = String(res?.conversationId ?? res?.conversation_id ?? '').trim();
    if (!sqliteReader.isValidConversationId(cid)) continue;
    const spec = specs[i] || specs[0] || {};
    const role = String(spec.role || '').trim();
    const typeName = String(spec.typeName ?? spec.type_name ?? '').trim();
    const model = typeof spec.model === 'string' ? spec.model.trim() : '';
    out.push({
      conversationId: cid,
      kind: 'subagent',
      title: role || typeName || cid.slice(0, 8),
      role,
      agentName: typeName,
      model,
      createdMs
    });
  }
  return out;
}

function analyzeTrajectorySteps(steps = [], startIndex = 0) {
  let turnsDelta = 0;
  let checkpointDelta = 0;
  let lastStepHasError = false;
  const stepTimes = [];
  const subagentLinks = [];

  const list = Array.isArray(steps) ? steps : [];
  for (let i = 0; i < list.length; i++) {
    const step = list[i];
    if (!step || typeof step !== 'object') continue;
    if (stepTypeMatches(step, 14, 'CORTEX_STEP_TYPE_USER_INPUT')) turnsDelta++;
    if (stepTypeMatches(step, 23, 'CORTEX_STEP_TYPE_CHECKPOINT')) checkpointDelta++;
    if (i === list.length - 1) {
      lastStepHasError = stepHasError(step);
    }
    const createdMs = parseIsoMs(step?.metadata?.createdAt ?? step?.metadata?.created_at);
    if (createdMs !== null) {
      stepTimes.push([startIndex + i, createdMs]);
    }
    const links = extractSubagentLinksFromStep(step);
    for (const link of links) subagentLinks.push(link);
  }

  return {
    count: list.length,
    turnsDelta,
    checkpointDelta,
    lastStepHasError,
    stepTimes,
    subagentLinks
  };
}

function compactRpcCall(item, stepTimeByIdx = null, fallbackTimestampMs = null) {
  if (!item || typeof item !== 'object') return null;
  const cm = item.chatModel && typeof item.chatModel === 'object' ? item.chatModel : item;
  if (!cm || typeof cm !== 'object') return null;

  const norm = session.normalizeCall({ chatModel: cm });
  if (!norm) return null;

  let timestampMs = null;
  const indices = Array.isArray(item.stepIndices)
    ? item.stepIndices
    : Array.isArray(item.step_indices)
      ? item.step_indices
      : [];
  if (stepTimeByIdx && indices.length > 0) {
    for (const si of indices) {
      const idx = Number(si);
      if (stepTimeByIdx.has(idx)) {
        timestampMs = stepTimeByIdx.get(idx);
        break;
      }
    }
  }
  if (timestampMs === null && Number.isFinite(fallbackTimestampMs)) {
    timestampMs = fallbackTimestampMs;
  }

  return {
    timestampMs,
    dateKey: timestampMs !== null ? session.toLocalDateKey(timestampMs) : null,
    modelNum: norm.modelInput.modelNum,
    modelEnum: norm.modelInput.modelEnum,
    responseModel: norm.modelInput.responseModel,
    modelDisplayName: norm.modelInput.modelDisplayName,
    model: norm.modelInput.model,
    inputTokens: norm.inputTokens,
    outputTokens: norm.outputTokens,
    cacheReadTokens: norm.cacheReadTokens,
    cacheWriteTokens: norm.cacheWriteTokens,
    thinkingOutputTokens: norm.thinkingOutputTokens,
    responseOutputTokens: norm.responseOutputTokens,
    ttftMs: norm.ttftMs,
    streamingMs: norm.streamingMs,
    maxContextTokens: norm.maxContextTokens,
    startStepIndex: norm.startStepIndex,
    checkpointIndex: norm.checkpointIndex,
    truncationReason: norm.truncationReason
  };
}

function compactGeneratorMetadataList(list = [], stepTimeByIdx = null, fallbackTimestampMs = null) {
  const out = [];
  let lastKnownTs = Number.isFinite(fallbackTimestampMs) ? fallbackTimestampMs : null;
  for (const item of Array.isArray(list) ? list : []) {
    const compacted = compactRpcCall(item, stepTimeByIdx, lastKnownTs);
    if (!compacted) continue;
    if (compacted.timestampMs !== null) {
      lastKnownTs = compacted.timestampMs;
    }
    out.push(compacted);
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

function parseRemoteTrajectoriesIndex(allRes = null, searchRes = null, { searchLimit = SEARCH_LIMIT } = {}) {
  const byId = new Map();
  const childrenByRoot = new Map();

  const summariesObj =
    allRes && typeof allRes.trajectorySummaries === 'object' && allRes.trajectorySummaries
      ? allRes.trajectorySummaries
      : {};

  for (const [id, raw] of Object.entries(summariesObj)) {
    if (!sqliteReader.isValidConversationId(id) || !raw || typeof raw !== 'object') continue;
    const tm = raw.trajectoryMetadata && typeof raw.trajectoryMetadata === 'object' ? raw.trajectoryMetadata : {};
    const subSpec = tm.subagentSpec && typeof tm.subagentSpec === 'object' ? tm.subagentSpec : {};

    let parentId = String(tm.parentConversationId ?? raw.parentConversationId ?? '').trim();
    let rootFromMeta = String(tm.rootConversationId ?? raw.rootConversationId ?? '').trim();
    if (!sqliteReader.isValidConversationId(parentId) || parentId === id) parentId = '';
    if (!sqliteReader.isValidConversationId(rootFromMeta)) rootFromMeta = '';
    const agentName = String(tm.agentName ?? subSpec.typeName ?? raw.agentName ?? '').trim();
    const role = String(subSpec.role || '').trim();
    const nestingDepth = Number(tm.nestingDepth ?? raw.nestingDepth) || 0;

    let kind = 'main';
    if (nestingDepth > 0 || parentId) {
      kind = 'subagent';
    } else if (agentName || (rootFromMeta && rootFromMeta !== id)) {
      kind = 'workflow';
    }

    let rootConversationId = kind !== 'main' ? rootFromMeta || parentId || id : id;
    // A child that points at itself has no real parent: account for it as a main session.
    if (kind !== 'main' && rootConversationId === id) {
      kind = 'main';
      rootConversationId = id;
    }
    const isChild = kind !== 'main';

    const title = String(raw.summary || role || agentName || id.slice(0, 8)).trim();
    const createdMs = parseIsoMs(raw.createdTime ?? tm.createdAt) || 0;
    const lastModifiedMs = parseIsoMs(raw.lastModifiedTime ?? raw.lastUserInputTime) || createdMs;
    const stepCount = Number(raw.stepCount) || 0;
    const status = String(raw.status || '');
    const killed = Boolean(raw.killed);

    const item = {
      conversationId: id,
      source: 'summary',
      kind,
      isChild,
      title,
      role,
      agentName,
      parentConversationId: isChild ? parentId || (rootConversationId !== id ? rootConversationId : '') : '',
      rootConversationId,
      status,
      killed,
      normalizedStatus: session.normalizeSubagentStatus({ status, killed }),
      stepCount,
      createdMs,
      lastModifiedMs,
      subagentModel: typeof subSpec.model === 'string' ? subSpec.model : ''
    };
    byId.set(id, item);

    if (isChild) {
      const kids = childrenByRoot.get(rootConversationId) || [];
      kids.push(item);
      childrenByRoot.set(rootConversationId, kids);
    }
  }

  const searchResults = Array.isArray(searchRes?.results) ? searchRes.results : null;
  if (searchResults) {
    for (const r of searchResults) {
      const id = String(r?.cascadeId ?? r?.conversationId ?? '').trim();
      if (!sqliteReader.isValidConversationId(id)) continue;
      const lastModifiedMs = parseIsoMs(r?.lastModifiedTime) || 0;
      const title = String(r?.title || '').trim();
      const existing = byId.get(id);
      if (existing) {
        if ((!existing.title || existing.title === id.slice(0, 8)) && title) {
          existing.title = title;
        }
        if (lastModifiedMs > existing.lastModifiedMs) {
          existing.lastModifiedMs = lastModifiedMs;
        }
      } else {
        byId.set(id, {
          conversationId: id,
          source: 'search',
          kind: 'main',
          isChild: false,
          title: title || id.slice(0, 8),
          role: '',
          agentName: '',
          parentConversationId: '',
          rootConversationId: id,
          status: '',
          killed: false,
          normalizedStatus: 'Done',
          stepCount: null,
          createdMs: 0,
          lastModifiedMs,
          subagentModel: ''
        });
      }
    }
  }

  const searchCount = searchResults ? searchResults.length : 0;
  let oldestSearchMs = null;
  if (searchResults) {
    for (const r of searchResults) {
      const ms = parseIsoMs(r?.lastModifiedTime);
      if (ms !== null && (oldestSearchMs === null || ms < oldestSearchMs)) oldestSearchMs = ms;
    }
  }
  return {
    byId,
    childrenByRoot,
    list: Array.from(byId.values()),
    // Only a non-empty list that stayed under the request limit proves completeness.
    hasFullList: Boolean(searchResults) && searchCount > 0 && searchCount < searchLimit,
    truncated: Boolean(searchResults) && searchCount >= searchLimit,
    oldestSearchMs
  };
}

async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  const runners = [];
  for (let i = 0; i < limit; i++) {
    runners.push(
      (async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          await worker(items[idx], idx);
        }
      })()
    );
  }
  await Promise.all(runners);
}

function remoteUsageCacheFilename(hostId) {
  const hash = crypto.createHash('sha256').update(String(hostId)).digest('hex').slice(0, 16);
  return `remote-usage-${hash}-v1.json`;
}

function isUsageRecord(rec) {
  return Boolean(rec && typeof rec === 'object' && !Array.isArray(rec) && Array.isArray(rec.calls));
}

/**
 * Loads the per-host usage cache into a prototype-free dictionary so remote
 * conversation IDs can never collide with Object.prototype members.
 */
function loadRemoteCache(cachePath) {
  const entries = Object.create(null);
  const loaded = sqliteReader.loadCache(cachePath);
  if (loaded && loaded.version === REMOTE_CACHE_VERSION && loaded.entries && typeof loaded.entries === 'object') {
    for (const [id, rec] of Object.entries(loaded.entries)) {
      if (sqliteReader.isValidConversationId(id) && isUsageRecord(rec)) {
        entries[id] = rec;
      }
    }
  }
  return { version: REMOTE_CACHE_VERSION, entries };
}

function scopeRank(scope) {
  const s = String(scope || '30D').toUpperCase();
  if (s === 'ALL') return 3;
  if (s === '30D' || s === '7D') return 2;
  return 1; // TODAY
}

function scopeCutoffDateKey(scope, nowMs) {
  const s = String(scope || '30D').toUpperCase();
  if (s === 'ALL') return null;
  if (s === 'TODAY') return session.toLocalDateKey(nowMs);
  return usage.buildDateRange('30D', nowMs).startKey;
}

function isClientError(err) {
  const code = Number(err?.statusCode);
  return Number.isInteger(code) && code >= 400 && code < 500;
}

function crossesLocalMidnight(item) {
  if (!item || !item.isChild) return false;
  const created = Number(item.createdMs) || 0;
  const modified = Number(item.lastModifiedMs) || 0;
  if (created <= 0 || modified <= 0) return false;
  return session.toLocalDateKey(created) !== session.toLocalDateKey(modified);
}

function createSessionEntry() {
  return {
    gmOffset: 0,
    calls: [],
    stepOffset: 0,
    turns: 0,
    checkpointCount: 0,
    lastStepHasError: false,
    stepTimeByIdx: new Map(),
    subagentLinksById: new Map(),
    // Child cursors live with their parent, outside the active-session LRU.
    children: new Map(),
    hasLoadedOnce: false,
    needsResync: false
  };
}

function resetEntrySteps(entry) {
  entry.stepOffset = 0;
  entry.turns = 0;
  entry.checkpointCount = 0;
  entry.lastStepHasError = false;
  entry.stepTimeByIdx.clear();
  entry.subagentLinksById.clear();
  entry.children.clear();
  entry.hasLoadedOnce = false;
}

function resetEntryGm(entry) {
  entry.gmOffset = 0;
  entry.calls = [];
  entry.hasLoadedOnce = false;
}

function applyStepsDelta(entry, delta) {
  entry.stepOffset += delta.count;
  entry.turns += delta.turnsDelta;
  entry.checkpointCount += delta.checkpointDelta;
  if (delta.count > 0) entry.lastStepHasError = delta.lastStepHasError;
  for (const [idx, ts] of delta.stepTimes) entry.stepTimeByIdx.set(idx, ts);
  for (const link of delta.subagentLinks) entry.subagentLinksById.set(link.conversationId, link);
}

function readConnectionEpoch(client) {
  if (typeof client.getConnectionEpoch !== 'function') return undefined;
  try {
    return client.getConnectionEpoch() ?? null;
  } catch {
    return null;
  }
}

function createRemoteHostStore({
  hostId,
  label = '',
  stateDir,
  client,
  usageScanThrottleMs = 10 * 1000,
  nowFn = Date.now,
  resolveContextLimit
}) {
  const sessionCache = new Map();
  const syncInFlight = new Map();
  let trajectoriesCache = null;
  let trajectoriesInFlight = null;
  let connectionEpoch;
  let generation = 0;

  const usageCachePath = path.join(stateDir, remoteUsageCacheFilename(hostId));
  let usageMemoryCache = null;
  let usageCachePendingPersist = false;
  let usageScanInFlight = null;
  let lastScanState = null; // { scannedAtMs, rank, sessions, stats }

  function resetVolatileState() {
    generation++;
    sessionCache.clear();
    syncInFlight.clear();
    trajectoriesCache = null;
    trajectoriesInFlight = null;
    usageScanInFlight = null;
    usageMemoryCache = null;
    usageCachePendingPersist = false;
    lastScanState = null;
  }

  /**
   * Drops all in-memory cursors when Antigravity reconnects the host with a new
   * SshConnection instance. The persistent usage cache stays valid because it
   * is keyed by remote trajectory fingerprints.
   */
  function checkConnectionEpoch() {
    const epoch = readConnectionEpoch(client);
    if (connectionEpoch !== undefined && epoch !== connectionEpoch) resetVolatileState();
    connectionEpoch = epoch;
    return epoch !== null;
  }

  // Re-read the connection after RPCs even if no other request observed the reconnect.
  function isCurrent(gen) {
    return checkConnectionEpoch() && gen === generation;
  }

  function requireCurrent(gen) {
    if (!isCurrent(gen)) throw new Error(UNAVAILABLE.error);
  }

  function evictOverflow() {
    while (sessionCache.size > MAX_REMOTE_SESSION_CACHE) {
      const oldest = sessionCache.keys().next().value;
      if (oldest === undefined) break;
      sessionCache.delete(oldest);
    }
  }

  function touchSessionEntry(conversationId) {
    let entry = sessionCache.get(conversationId);
    if (entry) {
      sessionCache.delete(conversationId);
      sessionCache.set(conversationId, entry);
      return entry;
    }
    entry = createSessionEntry();
    sessionCache.set(conversationId, entry);
    evictOverflow();
    return entry;
  }

  function retainSessionEntry(conversationId, entry) {
    sessionCache.delete(conversationId);
    sessionCache.set(conversationId, entry);
    evictOverflow();
  }

  function singleFlight(key, fn) {
    const existing = syncInFlight.get(key);
    if (existing) return existing;
    const promise = (async () => fn())().finally(() => {
      if (syncInFlight.get(key) === promise) syncInFlight.delete(key);
    });
    syncInFlight.set(key, promise);
    return promise;
  }

  async function getTrajectoriesIndexCached({ force = false, maxAgeMs = TRAJECTORIES_CACHE_TTL_MS } = {}) {
    const nowMs = nowFn();
    if (!force && trajectoriesCache && nowMs - trajectoriesCache.fetchedAtMs < maxAgeMs) {
      return trajectoriesCache.index;
    }
    if (trajectoriesInFlight) return trajectoriesInFlight;
    const gen = generation;
    const promise = (async () => {
      try {
        const allRes = await client.getAllCascadeTrajectories();
        const index = parseRemoteTrajectoriesIndex(allRes, null);
        if (isCurrent(gen)) trajectoriesCache = { fetchedAtMs: nowFn(), index };
        return index;
      } catch {
        return null;
      }
    })().finally(() => {
      if (trajectoriesInFlight === promise) trajectoriesInFlight = null;
    });
    trajectoriesInFlight = promise;
    return promise;
  }

  async function fetchStepsFull(conversationId, entry, gen) {
    const startOffset = entry.stepOffset;
    try {
      const traj = await client.getCascadeTrajectory(conversationId);
      if (!isCurrent(gen) || entry.stepOffset !== startOffset) return false;
      const steps = Array.isArray(traj?.trajectory?.steps) ? traj.trajectory.steps : [];
      resetEntrySteps(entry);
      applyStepsDelta(entry, analyzeTrajectorySteps(steps, 0));
      return true;
    } catch {
      return false;
    }
  }

  async function fetchStepsIncremental(conversationId, entry, gen) {
    const startOffset = entry.stepOffset;
    let res;
    try {
      res = await client.getCascadeTrajectorySteps(conversationId, startOffset);
    } catch (err) {
      if (!isCurrent(gen)) return false;
      if (startOffset === 0) return fetchStepsFull(conversationId, entry, gen);
      // An offset beyond a rewritten/shortened trajectory: resync both streams.
      if (isClientError(err) && entry.stepOffset === startOffset) entry.needsResync = true;
      return false;
    }
    // A concurrent writer already advanced this cursor; never apply the same page twice.
    if (!isCurrent(gen) || entry.stepOffset !== startOffset) return false;
    const steps = Array.isArray(res?.steps) ? res.steps : [];
    applyStepsDelta(entry, analyzeTrajectorySteps(steps, startOffset));
    return true;
  }

  async function fetchGeneratorMetadataIncremental(conversationId, entry, fallbackTimestampMs = null) {
    const gen = generation;
    const startOffset = entry.gmOffset;
    let res;
    try {
      res = await client.getCascadeTrajectoryGeneratorMetadata(conversationId, {
        offset: startOffset,
        includeMessages: false
      });
    } catch (err) {
      if (!isCurrent(gen)) return UNAVAILABLE;
      if (startOffset > 0 && isClientError(err) && entry.gmOffset === startOffset) entry.needsResync = true;
      return { ok: false, error: err?.message || String(err) };
    }
    if (!isCurrent(gen)) return UNAVAILABLE;
    if (entry.gmOffset !== startOffset) return { ok: true, error: null };
    const list = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
    if (list.length > 0) {
      const compacted = compactGeneratorMetadataList(list, entry.stepTimeByIdx, fallbackTimestampMs);
      entry.calls.push(...compacted);
      entry.gmOffset += list.length;
    }
    return { ok: true, error: null };
  }

  /**
   * Incremental Steps + GM read. When nothing changed the LS answers each with a
   * 2-byte `{}`, so this is the cheap change detector; the heavy trajectory index
   * is refreshed separately and only on a slow cadence or after new activity.
   */
  async function syncMainEntry(conversationId, entry, meta) {
    const stepsBefore = entry.stepOffset;
    const gmBefore = entry.gmOffset;
    const gen = generation;
    const stepsOk = await fetchStepsIncremental(conversationId, entry, gen);
    if (!isCurrent(gen)) return UNAVAILABLE;
    const gmRes = await fetchGeneratorMetadataIncremental(conversationId, entry, meta?.lastModifiedMs || null);
    if (!isCurrent(gen)) return UNAVAILABLE;
    entry.hasLoadedOnce = gmRes.ok && stepsOk;
    return {
      ok: gmRes.ok,
      error: gmRes.error,
      activity: entry.stepOffset !== stepsBefore || entry.gmOffset !== gmBefore
    };
  }

  // Share cursor resets with concurrent polls as well as the initial incremental reads.
  async function syncSession(conversationId, entry, gen) {
    const cachedMeta = trajectoriesCache?.index.byId.get(conversationId);
    const rebuild = (meta) => {
      entry.needsResync = false;
      resetEntrySteps(entry);
      resetEntryGm(entry);
      return syncMainEntry(conversationId, entry, meta);
    };
    let syncRes = await syncMainEntry(conversationId, entry, cachedMeta);
    if (!isCurrent(gen)) return UNAVAILABLE;
    const forceIndex = entry.needsResync;
    if (forceIndex) {
      syncRes = await rebuild(cachedMeta);
      if (!isCurrent(gen)) return UNAVAILABLE;
    }
    if (!syncRes.ok) return syncRes;

    const index = await getTrajectoriesIndexCached({
      force: forceIndex,
      maxAgeMs: syncRes.activity || !entry.hasLoadedOnce ? INDEX_ACTIVE_TTL_MS : INDEX_IDLE_TTL_MS
    });
    if (!isCurrent(gen)) return UNAVAILABLE;
    let trajIndex = index || trajectoriesCache?.index || parseRemoteTrajectoriesIndex();
    // Appends routinely outrun the slow index. Only a successful fresh read
    // can confirm a rollback when both incremental streams are quiet.
    if (!syncRes.activity && trajIndex.byId.get(conversationId)?.stepCount < entry.stepOffset) {
      const fresh = await getTrajectoriesIndexCached({ force: true });
      if (!isCurrent(gen)) return UNAVAILABLE;
      if (fresh) trajIndex = fresh;
      const meta = fresh?.byId.get(conversationId);
      if (meta && meta.normalizedStatus !== 'Running' && Number.isInteger(meta.stepCount) &&
          meta.stepCount >= 0 && meta.stepCount < entry.stepOffset) {
        syncRes = await rebuild(meta);
        if (!isCurrent(gen)) return UNAVAILABLE;
        if (!syncRes.ok) return syncRes;
      }
    }
    return { ok: true, trajIndex };
  }

  async function getSessionSnapshot({ conversationId, contextLimitHint = null } = {}) {
    if (!conversationId) return { ok: false, error: 'Missing conversationId' };
    if (!sqliteReader.isValidConversationId(conversationId)) {
      return { ok: false, error: 'Invalid conversationId' };
    }

    if (!checkConnectionEpoch()) return UNAVAILABLE;
    const gen = generation;
    const entry = touchSessionEntry(conversationId);
    const result = await singleFlight(entry, () => syncSession(conversationId, entry, gen));
    if (!isCurrent(gen)) return UNAVAILABLE;
    if (!result.ok) return { ok: false, error: result.error || 'Remote session RPC failed' };
    const { trajIndex } = result;
    const meta = trajIndex.byId.get(conversationId);
    const mainStats = session.computeSessionStats({
      conversationId,
      title: meta?.title || conversationId.slice(0, 8),
      turns: entry.turns,
      checkpointCount: entry.checkpointCount,
      calls: entry.calls,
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

    // Merge child subagents from live trajectories index + parent invokeSubagent steps (deduplicated by ID)
    const childMap = new Map();
    for (const childMeta of trajIndex.childrenByRoot.get(conversationId) || []) {
      if (childMeta.conversationId === conversationId) continue;
      childMap.set(childMeta.conversationId, { ...childMeta });
    }
    for (const link of entry.subagentLinksById.values()) {
      if (link.conversationId === conversationId) continue;
      if (!childMap.has(link.conversationId)) {
        childMap.set(link.conversationId, {
          conversationId: link.conversationId,
          kind: link.kind || 'subagent',
          title: link.title,
          role: link.role,
          agentName: link.agentName,
          status: '',
          killed: false,
          normalizedStatus: 'Done',
          stepCount: null,
          lastModifiedMs: link.createdMs || meta?.lastModifiedMs || 0,
          subagentModel: link.model || ''
        });
      } else {
        const existing = childMap.get(link.conversationId);
        if ((!existing.title || existing.title === existing.conversationId.slice(0, 8)) && link.title) {
          existing.title = link.title;
        }
      }
    }

    for (const id of entry.children.keys()) {
      if (!childMap.has(id)) entry.children.delete(id);
    }
    const childStatsList = [];
    for (const childMeta of childMap.values()) {
      const childId = childMeta.conversationId;
      let childEntry = entry.children.get(childId);
      if (!childEntry) {
        childEntry = { gmOffset: 0, calls: [], doneFingerprint: null };
        entry.children.set(childId, childEntry);
      }
      const isRunning = childMeta.normalizedStatus === 'Running';
      const childFp = `${childMeta.lastModifiedMs || 0}:${childMeta.stepCount ?? ''}:${childMeta.status || ''}`;
      if (isRunning || childEntry.doneFingerprint !== childFp) {
        childEntry.doneFingerprint = null;
        const fetchChild = () => fetchGeneratorMetadataIncremental(childId, childEntry, childMeta.lastModifiedMs || null);
        const gmChild = await singleFlight(childEntry, async () => {
          const res = await fetchChild();
          if (!isCurrent(gen) || !childEntry.needsResync) return res;
          childEntry.needsResync = false;
          resetEntryGm(childEntry);
          return fetchChild();
        });
        if (!isCurrent(gen)) return UNAVAILABLE;
        if (gmChild.ok && !isRunning) childEntry.doneFingerprint = childFp;
      }

      const childStats = session.computeSessionStats({
        conversationId: childId,
        title: childMeta.title,
        calls: childEntry.calls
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
        normalizedStatus: childMeta.normalizedStatus
      });
    }

    if (!isCurrent(gen)) return UNAVAILABLE;
    retainSessionEntry(conversationId, entry);

    const combined = session.combineSessionWithSubagents(mainStats, childStatsList);
    return {
      ok: true,
      conversationId,
      source: 'remote-rpc',
      data: combined
    };
  }

  async function getContextBreakdown({ conversationId, contextLimitHint = null } = {}) {
    if (!conversationId) return { ok: false, error: 'Missing conversationId' };
    if (!sqliteReader.isValidConversationId(conversationId)) {
      return { ok: false, error: 'Invalid conversationId' };
    }
    if (!checkConnectionEpoch()) return UNAVAILABLE;
    const gen = generation;

    let chatModel = null;
    try {
      const res = await client.getCascadeTrajectoryGeneratorMetadata(conversationId, {
        offset: 0,
        includeMessages: true
      });
      if (!isCurrent(gen)) return UNAVAILABLE;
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
    } catch (err) {
      return { ok: false, error: err?.message || 'Remote context RPC failed' };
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
      source: 'remote-rpc',
      data: context.computeContextBreakdown(chatModel, { contextLimit: limit })
    };
  }

  function buildSessionsFromCache(cacheEntries, indexById) {
    const sessions = [];
    for (const id of Object.keys(cacheEntries)) {
      const rec = cacheEntries[id];
      if (!sqliteReader.isValidConversationId(id) || !isUsageRecord(rec)) continue;
      const idxItem = indexById.get(id);
      const calls = rec.calls;
      const subagentModel = idxItem?.subagentModel || rec.subagentModel || '';
      const primaryModel =
        calls.length > 0
          ? session.pickFirstValidModel(calls)
          : pricing.resolveModelIdentity(subagentModel ? { model: subagentModel } : null);

      let isChild = idxItem ? idxItem.isChild : Boolean(rec.isChild);
      let rootConversationId = (idxItem?.rootConversationId || rec.rootConversationId || id);
      if (isChild && rootConversationId === id) {
        isChild = false;
      }
      if (!isChild) rootConversationId = id;
      sessions.push({
        conversationId: id,
        kind: isChild ? idxItem?.kind || rec.kind || 'subagent' : 'main',
        isChild,
        title: idxItem?.title || rec.title || id.slice(0, 8),
        role: idxItem?.role || rec.role || '',
        agentName: idxItem?.agentName || rec.agentName || '',
        parentConversationId: isChild ? idxItem?.parentConversationId || rec.parentConversationId || '' : '',
        rootConversationId,
        status: idxItem?.status || '',
        killed: Boolean(idxItem?.killed),
        lastModifiedMs: idxItem?.lastModifiedMs || rec.lastModifiedMs || 0,
        turns: rec.turns || 0,
        primaryModel,
        calls
      });
    }
    return sessions;
  }

  async function runUsageScan(scope, reqRank, gen) {
    const startMs = nowFn();
    if (!usageMemoryCache) {
      usageMemoryCache = loadRemoteCache(usageCachePath);
    }

    const [allSettled, searchSettled] = await Promise.allSettled([
      client.getAllCascadeTrajectories(),
      client.searchConversations({ query: '', limit: SEARCH_LIMIT })
    ]);

    requireCurrent(gen);
    const allRes = allSettled.status === 'fulfilled' ? allSettled.value : null;
    const searchRes = searchSettled.status === 'fulfilled' ? searchSettled.value : null;

    if (!allRes && !searchRes) {
      const errMsg = searchSettled.reason?.message || allSettled.reason?.message || 'Remote usage RPC failed';
      throw new Error(errMsg);
    }

    const index = parseRemoteTrajectoriesIndex(allRes, searchRes);
    if (allRes) {
      trajectoriesCache = { fetchedAtMs: nowFn(), index: parseRemoteTrajectoriesIndex(allRes, null) };
    }

    const cutoffKey = scopeCutoffDateKey(scope, nowFn());
    const inScope = (ms) => {
      if (!cutoffKey) return true;
      const k = Number(ms) > 0 ? session.toLocalDateKey(Number(ms)) : null;
      return !k || k >= cutoffKey;
    };
    const entries = usageMemoryCache.entries;
    let cacheDirty = false;
    let cacheHits = 0;
    let scanned = 0;
    const errors = [];

    // 1. Index items within scope whose fingerprint changed (or that are only partially cached)
    const candidates = [];
    const previousChildren = new Set();
    for (const item of index.list) {
      if (!inScope(item.lastModifiedMs)) continue;
      const fp = `${item.lastModifiedMs || 0}:${item.stepCount ?? ''}`;
      const cached = entries[item.conversationId];
      const sameMod = cached && Number(cached.lastModifiedMs || 0) === Number(item.lastModifiedMs || 0);
      const sameSteps = cached && (item.stepCount === null || cached.stepCount === item.stepCount);
      if (cached && !cached.partial && (cached.fingerprint === fp || (sameMod && sameSteps))) {
        cacheHits++;
      } else {
        candidates.push({ item, fp });
      }
    }

    await runWithConcurrency(candidates, REMOTE_SCAN_CONCURRENCY, async ({ item, fp }) => {
      const id = item.conversationId;
      requireCurrent(gen);
      let gmRes;
      try {
        gmRes = await client.getCascadeTrajectoryGeneratorMetadata(id, { offset: 0, includeMessages: false });
      } catch (err) {
        errors.push({ conversationId: id, error: err?.message || String(err) });
        return;
      }
      requireCurrent(gen);
      let stepsError = null;
      let turns = 0;
      let childLinks = [];
      let stepTimeByIdx = null;
      if (!item.isChild || crossesLocalMidnight(item)) {
        try {
          const stepsRes = await client.getCascadeTrajectorySteps(id, 0);
          const analyzed = analyzeTrajectorySteps(stepsRes?.steps);
          turns = analyzed.turnsDelta;
          stepTimeByIdx = new Map(analyzed.stepTimes);
          childLinks = analyzed.subagentLinks.filter((link) => link.conversationId !== id);
        } catch (err) {
          stepsError = err?.message || String(err);
          childLinks = entries[id]?.childLinks || [];
        }
        requireCurrent(gen);
      }

      if (!item.isChild && !stepsError && Array.isArray(entries[id]?.childLinks)) {
        for (const link of entries[id].childLinks) previousChildren.add(link?.conversationId);
      }
      const calls = compactGeneratorMetadataList(gmRes?.generatorMetadata, stepTimeByIdx, item.lastModifiedMs || null);
      const stepsFailed = stepsError !== null;
      entries[id] = {
        // A failed Steps read leaves the record partial so the next scan retries exact timestamps.
        fingerprint: stepsFailed ? null : fp,
        partial: stepsFailed,
        stepCount: item.stepCount,
        kind: item.kind,
        isChild: item.isChild,
        title: item.title,
        role: item.role,
        agentName: item.agentName,
        parentConversationId: item.parentConversationId,
        rootConversationId: item.rootConversationId,
        createdMs: item.createdMs || 0,
        lastModifiedMs: item.lastModifiedMs,
        subagentModel: item.subagentModel || '',
        childLinks,
        turns,
        calls
      };
      cacheDirty = true;
      scanned++;
      if (stepsFailed) {
        errors.push({
          conversationId: id,
          error: `steps: ${stepsError}`
        });
      }
    });

    requireCurrent(gen);
    // 2. Re-apply persisted parent → child links every scan (cached parents included) so
    //    step-only children are classified consistently and retried after a failure.
    const childCandidates = [];
    const queuedChildren = new Set();
    for (const parentId of Object.keys(entries)) {
      const parent = entries[parentId];
      if (!isUsageRecord(parent) || parent.isChild || !Array.isArray(parent.childLinks)) continue;
      const rootId = parent.rootConversationId || parentId;
      for (const link of parent.childLinks) {
        const childId = link?.conversationId;
        if (!sqliteReader.isValidConversationId(childId) || childId === parentId || childId === rootId) continue;

        previousChildren.delete(childId);
        const idxItem = index.byId.get(childId);
        if (idxItem && idxItem.source === 'search') {
          // Search lists every top-level chat; a parent step proves this one is a subagent.
          idxItem.isChild = true;
          idxItem.kind = 'subagent';
          idxItem.parentConversationId = parentId;
          idxItem.rootConversationId = rootId;
        }
        const childRec = entries[childId];
        if (isUsageRecord(childRec) && (!childRec.isChild || childRec.rootConversationId !== rootId)) {
          childRec.isChild = true;
          childRec.kind = 'subagent';
          childRec.parentConversationId = parentId;
          childRec.rootConversationId = rootId;
          cacheDirty = true;
        }
        if (idxItem || queuedChildren.has(childId)) continue;
        if (!inScope(parent.lastModifiedMs)) continue;

        const childFp = `child:${parent.lastModifiedMs || 0}:${parent.stepCount ?? ''}`;
        if (isUsageRecord(childRec) && childRec.fingerprint === childFp) {
          cacheHits++;
          continue;
        }
        queuedChildren.add(childId);
        childCandidates.push({ childId, link, parentId, rootId, childFp });
      }
    }

    // Remove revoked child records no longer referenced by any parent or live index.
    for (const id of previousChildren) {
      if (!index.byId.has(id) && entries[id]?.isChild) {
        delete entries[id];
        cacheDirty = true;
      }
    }

    if (childCandidates.length > 0) {
      await runWithConcurrency(childCandidates, REMOTE_SCAN_CONCURRENCY, async ({ childId, link, parentId, rootId, childFp }) => {
        requireCurrent(gen);
        try {
          const gmRes = await client.getCascadeTrajectoryGeneratorMetadata(childId, {
            offset: 0,
            includeMessages: false
          });
          requireCurrent(gen);
          const rawList = Array.isArray(gmRes?.generatorMetadata) ? gmRes.generatorMetadata : [];
          const calls = compactGeneratorMetadataList(rawList, null, link.createdMs || null);
          entries[childId] = {
            fingerprint: childFp,
            partial: false,
            kind: 'subagent',
            isChild: true,
            title: link.title || childId.slice(0, 8),
            role: link.role || '',
            agentName: link.agentName || '',
            parentConversationId: parentId,
            rootConversationId: rootId,
            createdMs: link.createdMs || 0,
            lastModifiedMs: link.createdMs || 0,
            subagentModel: link.model || '',
            childLinks: [],
            turns: 0,
            calls
          };
          cacheDirty = true;
          scanned++;
        } catch (err) {
          // No record is written, so the next scan retries this child.
          errors.push({ conversationId: childId, error: err?.message || String(err) });
        }
      });
      requireCurrent(gen);
    }

    // 3. Prune only when both sources answered and the search list is provably complete.
    //    Records older than the oldest search hit are kept in case the server capped the list.
    if (allRes && index.hasFullList && index.oldestSearchMs !== null) {
      const prunable = (rec) => Number(rec.lastModifiedMs || 0) >= index.oldestSearchMs;
      for (const id of Object.keys(entries)) {
        const rec = entries[id];
        if (!isUsageRecord(rec)) {
          delete entries[id];
          cacheDirty = true;
        } else if (!rec.isChild && !index.byId.has(id) && prunable(rec)) {
          delete entries[id];
          cacheDirty = true;
        } else if (
          rec.isChild &&
          rec.rootConversationId &&
          rec.rootConversationId !== id &&
          !index.byId.has(rec.rootConversationId) &&
          !isUsageRecord(entries[rec.rootConversationId])
        ) {
          delete entries[id];
          cacheDirty = true;
        }
      }
    }

    if (cacheDirty) usageCachePendingPersist = true;
    if (usageCachePendingPersist) {
      try {
        await sqliteReader.saveCacheAtomicAsync(usageCachePath, usageMemoryCache, () => requireCurrent(gen));
        requireCurrent(gen);
        usageCachePendingPersist = false;
      } catch {
        requireCurrent(gen); // Retry ordinary disk failures on the next scan.
      }
    }

    const result = {
      scannedAtMs: nowFn(),
      // The rank reflects only what this scan actually covered.
      rank: reqRank,
      sessions: buildSessionsFromCache(entries, index.byId),
      stats: {
        hostId,
        label,
        totalDbs: index.list.length,
        cacheHits,
        scanned,
        errors,
        truncated: index.truncated,
        elapsedMs: nowFn() - startMs
      }
    };
    requireCurrent(gen);
    lastScanState = result;
    return result;
  }

  /**
   * At most one usage scan writes per host. Wider requests wait for a narrower
   * in-flight scan and then re-check, so overlapping TODAY/30D/ALL requests
   * collapse into ordered scans instead of racing on the shared cache.
   */
  async function ensureRemoteUsageScan({ scope = '30D', force = false } = {}) {
    const reqRank = scopeRank(scope);
    if (!checkConnectionEpoch()) throw new Error(UNAVAILABLE.error);
    const gen = generation;

    for (;;) {
      const nowMs = nowFn();
      if (
        !force &&
        lastScanState &&
        lastScanState.rank >= reqRank &&
        nowMs - lastScanState.scannedAtMs < usageScanThrottleMs
      ) {
        return lastScanState;
      }
      const inflight = usageScanInFlight;
      if (!inflight) break;
      if (inflight.rank >= reqRank) return inflight.promise;
      await inflight.promise.catch(() => {});
      requireCurrent(gen);
    }

    const promise = runUsageScan(scope, reqRank, gen).finally(() => {
      if (usageScanInFlight && usageScanInFlight.promise === promise) {
        usageScanInFlight = null;
      }
    });
    usageScanInFlight = { rank: reqRank, promise };
    return promise;
  }

  return {
    hostId,
    label,
    usageCachePath,
    getSessionSnapshot,
    getContextBreakdown,
    ensureRemoteUsageScan
  };
}

module.exports = {
  REMOTE_CACHE_VERSION,
  readConnectionEpoch,
  SEARCH_LIMIT,
  parseIsoMs,
  analyzeTrajectorySteps,
  compactRpcCall,
  compactGeneratorMetadataList,
  parseRemoteTrajectoriesIndex,
  loadRemoteCache,
  remoteUsageCacheFilename,
  createRemoteHostStore
};
