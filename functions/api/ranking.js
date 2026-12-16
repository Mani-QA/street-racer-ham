const DATA_KEY = 'street-racer-ham.json';
const MAX_RETRIES = 5;
const MAX_LEADERBOARD = 50;
const RUN_TTL_MS = 2 * 60 * 60 * 1000;
const USED_RUN_TTL_MS = 15 * 60 * 1000;
const MAX_RUNS = 500;
const MAX_DIST = 500000;

// Game physics from street-racer-ham/index.html:
// V0 = 125 m/s, ACC = 0.55 m/s^2, VMAX = 175 m/s
const V0 = 125;
const ACC = 0.55;
const VMAX = 175;
const TMAX = (VMAX - V0) / ACC;
const D_TMAX = V0 * TMAX + 0.5 * ACC * TMAX * TMAX;

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function istDateStr(ms = Date.now()) {
  const d = new Date(ms + 5.5 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function minTimeForDist(dist) {
  if (dist <= 0) return 0;
  if (dist <= D_TMAX) return (-V0 + Math.sqrt(V0 * V0 + 2 * ACC * dist)) / ACC;
  return TMAX + (dist - D_TMAX) / VMAX;
}

function isTimingPlausible(dist, sec, wallSec) {
  if (!Number.isFinite(sec) || sec < 0 || !Number.isFinite(wallSec) || wallSec < 0) return false;
  const theoretical = minTimeForDist(dist);
  // Lenient bounds to tolerate early go-latency, rounding, and small jitter
  const minClientSec = Math.max(0, theoretical * 0.65 - 6);
  const minWallSec = Math.max(0, theoretical * 0.6 - 10);
  if (sec < minClientSec) return false;
  if (wallSec < minWallSec) return false;
  if (sec > wallSec + 15) return false;
  return true;
}

function normalizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ');
}

function isValidName(name) {
  return name.length >= 2 && name.length <= 12 && /^[\p{L}\p{N}_ ]+$/u.test(name);
}

function isValidSession(session) {
  return typeof session === 'string' && session.length >= 8 && session.length <= 256;
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randomSeed() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return (arr[0] & 0x7fffffff) || 1;
}

function emptyData(today) {
  return {
    users: {},
    runs: {},
    scores: {
      todayDate: today,
      today: [],
      all: [],
    },
  };
}

function ensureDataShape(raw, today) {
  if (!raw || typeof raw !== 'object') return emptyData(today);
  const users = raw.users && typeof raw.users === 'object' && !Array.isArray(raw.users) ? raw.users : {};
  const runs = raw.runs && typeof raw.runs === 'object' && !Array.isArray(raw.runs) ? raw.runs : {};
  const s = raw.scores && typeof raw.scores === 'object' ? raw.scores : {};
  const scores = {
    todayDate: typeof s.todayDate === 'string' ? s.todayDate : today,
    today: Array.isArray(s.today) ? s.today : [],
    all: Array.isArray(s.all) ? s.all : [],
  };
  return { users, runs, scores };
}

function pruneRuns(runs, now) {
  const keys = Object.keys(runs);
  for (const k of keys) {
    const r = runs[k];
    if (!r || typeof r !== 'object') {
      delete runs[k];
      continue;
    }
    const age = now - (r.startedAt || 0);
    if (age > RUN_TTL_MS || (r.used && now - (r.usedAt || r.startedAt || 0) > USED_RUN_TTL_MS)) {
      delete runs[k];
    }
  }
  const remaining = Object.keys(runs);
  if (remaining.length > MAX_RUNS) {
    remaining.sort((a, b) => {
      const ra = runs[a];
      const rb = runs[b];
      if (!!ra.used !== !!rb.used) return ra.used ? -1 : 1;
      return (ra.startedAt || 0) - (rb.startedAt || 0);
    });
    const drop = remaining.length - MAX_RUNS;
    for (let i = 0; i < drop; i++) delete runs[remaining[i]];
  }
}

function formatList(list) {
  return list.slice(0, MAX_LEADERBOARD).map(e => ({ name: e.name, wave: e.dist }));
}

function upsertBest(list, displayName, dist, dateStr) {
  const lower = displayName.toLowerCase();
  const idx = list.findIndex(e => String(e.name || '').toLowerCase() === lower);
  if (idx >= 0) {
    list[idx].name = displayName;
    if (dist > list[idx].dist) {
      list[idx].dist = dist;
      list[idx].date = dateStr;
    }
  } else {
    list.push({ name: displayName, dist, date: dateStr });
  }
  list.sort((a, b) => b.dist - a.dist);
  if (list.length > MAX_LEADERBOARD) list.length = MAX_LEADERBOARD;
  const pos = list.findIndex(e => String(e.name || '').toLowerCase() === lower);
  return pos >= 0 ? pos + 1 : 0;
}

async function readData(bucket, today) {
  const obj = await bucket.get(DATA_KEY);
  if (!obj) return { data: emptyData(today), etag: null };
  try {
    const parsed = await obj.json();
    return { data: ensureDataShape(parsed, today), etag: obj.etag };
  } catch {
    return { data: emptyData(today), etag: obj.etag };
  }
}

async function updateData(bucket, mutate) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const today = istDateStr();
    const { data, etag } = await readData(bucket, today);
    const outcome = await mutate(data, today);
    if (!outcome.write) return outcome.result;

    const onlyIf = etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' };
    try {
      const putRes = await bucket.put(DATA_KEY, JSON.stringify(data), {
        httpMetadata: { contentType: 'application/json' },
        onlyIf,
      });
      if (putRes) return outcome.result;
    } catch (err) {
      const msg = String(err && err.message || err || '');
      const isConflict = (err && (err.status === 412 || err.code === 412)) || /412|precondition|etag/i.test(msg);
      if (!isConflict) throw err;
    }

    if (attempt < MAX_RETRIES) {
      const delay = 20 + Math.floor(Math.random() * 40 * (attempt + 1));
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return { ok: false, error: 'wait' };
}

async function handleClaim(bucket, body) {
  const name = normalizeName(body.name);
  if (!isValidName(name)) return { ok: false, error: 'ng' };
  if (!isValidSession(body.session)) return { ok: false, error: 'ng' };

  const sessionHash = await sha256Hex(body.session);
  const lower = name.toLowerCase();

  return updateData(bucket, data => {
    const now = Date.now();
    const existing = data.users[lower];
    if (existing) {
      if (existing.sessionHash !== sessionHash) {
        return { write: false, result: { ok: false, error: 'taken' } };
      }
      if (existing.name === name) {
        return { write: false, result: { ok: true, name } };
      }
      existing.name = name;
      existing.updatedAt = now;
      return { write: true, result: { ok: true, name } };
    }

    // Move binding from any previously claimed name owned by this session
    for (const [k, u] of Object.entries(data.users)) {
      if (u && u.sessionHash === sessionHash) delete data.users[k];
    }
    data.users[lower] = { name, sessionHash, updatedAt: now };
    return { write: true, result: { ok: true, name } };
  });
}

async function handleStart(bucket, body) {
  const tok = randomToken();
  const seed = randomSeed();
  const game = String(body.game || 'bakusou-hamster').slice(0, 40);
  const dev = String(body.dev || '').slice(0, 64);

  return updateData(bucket, data => {
    const now = Date.now();
    pruneRuns(data.runs, now);
    data.runs[tok] = {
      game,
      dev,
      seed,
      startedAt: now,
      goAt: 0,
      cps: [],
      used: false,
    };
    return { write: true, result: { ok: true, tok, seed } };
  });
}

async function handleGo(bucket, body) {
  const tok = typeof body.tok === 'string' ? body.tok : '';
  if (!tok) return { ok: false, error: 'ng' };

  return updateData(bucket, data => {
    const run = data.runs[tok];
    if (!run || run.used) return { write: false, result: { ok: false, error: 'ng' } };
    if (run.goAt > 0) return { write: false, result: { ok: true } };
    run.goAt = Date.now();
    return { write: true, result: { ok: true } };
  });
}

async function handleCp(bucket, body) {
  const tok = typeof body.tok === 'string' ? body.tok : '';
  const n = Number(body.n);
  const sec = Number(body.sec);
  if (!tok || !Number.isInteger(n) || n < 1 || n > 1000 || !Number.isFinite(sec) || sec < 0) {
    return { ok: false, error: 'ng' };
  }

  return updateData(bucket, data => {
    const run = data.runs[tok];
    if (!run || run.used || !run.goAt) return { write: false, result: { ok: false, error: 'ng' } };
    const cps = Array.isArray(run.cps) ? run.cps : (run.cps = []);
    const last = cps.length ? cps[cps.length - 1] : null;
    const lastN = last ? last.n : 0;

    if (n === lastN) return { write: false, result: { ok: true } };
    if (n < lastN || n > lastN + 10) return { write: false, result: { ok: false, error: 'ng' } };
    if (last && sec < last.sec - 1) return { write: false, result: { ok: false, error: 'ng' } };

    const now = Date.now();
    const wallSec = (now - run.goAt) / 1000;
    if (!isTimingPlausible(n * 1000, sec, wallSec)) {
      return { write: false, result: { ok: false, error: 'ng' } };
    }

    cps.push({ n, sec, at: now });
    return { write: true, result: { ok: true } };
  });
}

async function handleSubmit(bucket, body) {
  const tok = typeof body.tok === 'string' ? body.tok : '';
  const name = normalizeName(body.name);
  const dist = Number(body.dist);
  const sec = Number(body.sec);

  if (!tok || !isValidName(name) || !isValidSession(body.session)) {
    return { ok: false, error: 'ng' };
  }
  if (!Number.isInteger(dist) || dist <= 0 || dist > MAX_DIST) {
    return { ok: false, error: 'ng' };
  }
  if (!Number.isFinite(sec) || sec < 0) {
    return { ok: false, error: 'ng' };
  }

  const sessionHash = await sha256Hex(body.session);
  const lower = name.toLowerCase();

  return updateData(bucket, (data, todayStr) => {
    const user = data.users[lower];
    if (!user) return { write: false, result: { ok: false, error: 'unclaimed' } };
    if (user.sessionHash !== sessionHash) return { write: false, result: { ok: false, error: 'taken' } };

    const run = data.runs[tok];
    if (!run || run.used || !run.goAt) return { write: false, result: { ok: false, error: 'ng' } };

    const cps = Array.isArray(run.cps) ? run.cps : [];
    const last = cps.length ? cps[cps.length - 1] : null;
    const lastN = last ? last.n : 0;
    const expectedCp = Math.floor(Math.floor(dist / 1000) / 5) * 5;

    if (lastN < expectedCp) return { write: false, result: { ok: false, error: 'ng' } };
    if (lastN * 1000 > dist + 50) return { write: false, result: { ok: false, error: 'ng' } };
    if (last && sec < last.sec - 1) return { write: false, result: { ok: false, error: 'ng' } };

    const now = Date.now();
    const wallSec = (now - run.goAt) / 1000;
    if (!isTimingPlausible(dist, sec, wallSec)) {
      return { write: false, result: { ok: false, error: 'ng' } };
    }

    run.used = true;
    run.usedAt = now;

    if (data.scores.todayDate !== todayStr) {
      data.scores.todayDate = todayStr;
      data.scores.today = [];
    }

    const displayName = user.name || name;
    const todayRank = upsertBest(data.scores.today, displayName, dist, todayStr);
    const allRank = upsertBest(data.scores.all, displayName, dist, todayStr);

    pruneRuns(data.runs, now);

    return {
      write: true,
      result: {
        ok: true,
        today: formatList(data.scores.today),
        all: formatList(data.scores.all),
        rank: { today: todayRank, all: allRank },
      },
    };
  });
}

export async function onRequestGet({ env }) {
  const bucket = env && env.RANKINGS;
  if (!bucket) return jsonResponse({ ok: false, error: 'ng' }, 500);

  const today = istDateStr();
  const { data } = await readData(bucket, today);
  const todayList = data.scores.todayDate === today ? data.scores.today : [];

  return jsonResponse({
    today: formatList(todayList),
    all: formatList(data.scores.all),
  });
}

export async function onRequestPost({ request, env }) {
  const bucket = env && env.RANKINGS;
  if (!bucket) return jsonResponse({ ok: false, error: 'ng' }, 500);

  let body;
  try {
    const text = await request.text();
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ ok: false, error: 'ng' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return jsonResponse({ ok: false, error: 'ng' }, 400);
  }

  try {
    let result;
    switch (body.act) {
      case 'claim':
        result = await handleClaim(bucket, body);
        break;
      case 'start':
        result = await handleStart(bucket, body);
        break;
      case 'go':
        result = await handleGo(bucket, body);
        break;
      case 'cp':
        result = await handleCp(bucket, body);
        break;
      case 'submit':
        result = await handleSubmit(bucket, body);
        break;
      default:
        return jsonResponse({ ok: false, error: 'ng' }, 400);
    }
    return jsonResponse(result);
  } catch {
    return jsonResponse({ ok: false, error: 'wait' }, 500);
  }
}

export async function onRequest({ request, env }) {
  if (request.method === 'GET') return onRequestGet({ request, env });
  if (request.method === 'POST') return onRequestPost({ request, env });
  return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
}
