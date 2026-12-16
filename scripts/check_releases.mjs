#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FEED_PATH = path.resolve(process.cwd(), 'release_feed.json');
const TMDB_KEY = process.env.TMDB_API_KEY || '8476a7ab80ad76f0936744df0430e67c';
const NYENDER_RESOLVE_BASE = 'https://nyender.my.id/api/resolve';
const CINESRC_API = 'https://cinesrc.st/api/stream';
const CINESRC_KEY = '392948';
const EVENT_NAME = process.env.GITHUB_EVENT_NAME || '';
const DRY_RUN = process.env.DRY_RUN === '1';
const NON_LATIN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u0e7f]/;

function isoOffsetDays(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function base64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function fetchJson(url, headers = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(t);
  }
}

async function getFcmAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const sig = base64Url(signer.sign(sa.private_key));
  const assertion = `${unsigned}.${sig}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) {
    throw new Error(`OAuth token HTTP ${res.status}`);
  }
  const tok = await res.json();
  return tok.access_token;
}

async function sendFcmTopicData(projectId, accessToken, topic, dataPayload, ttlSeconds = 86400) {
  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const stringData = {};
  for (const [k, v] of Object.entries(dataPayload)) {
    if (v !== undefined && v !== null) stringData[k] = String(v);
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        topic,
        data: stringData,
        android: {
          priority: 'HIGH',
          ttl: `${ttlSeconds}s`,
        },
      },
    }),
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`FCM HTTP ${res.status}: ${errTxt}`);
  }
  return res.json();
}

async function fetchCandidateMovies() {
  const minDate = isoOffsetDays(-90);
  const maxDate = isoOffsetDays(35);
  const endpoints = [
    { lang: 'id', url: `https://api.themoviedb.org/3/trending/movie/week?api_key=${TMDB_KEY}&language=id-ID&page=1` },
    { lang: 'en', url: `https://api.themoviedb.org/3/trending/movie/week?api_key=${TMDB_KEY}&language=en-US&page=1` },
    { lang: 'id', url: `https://api.themoviedb.org/3/movie/upcoming?api_key=${TMDB_KEY}&language=id-ID&region=ID&page=1` },
    { lang: 'en', url: `https://api.themoviedb.org/3/movie/upcoming?api_key=${TMDB_KEY}&language=en-US&region=US&page=1` },
    { lang: 'id', url: `https://api.themoviedb.org/3/movie/now_playing?api_key=${TMDB_KEY}&language=id-ID&region=ID&page=1` },
    { lang: 'en', url: `https://api.themoviedb.org/3/movie/now_playing?api_key=${TMDB_KEY}&language=en-US&region=US&page=1` },
    { lang: 'id', url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_KEY}&language=id-ID&sort_by=popularity.desc&primary_release_date.gte=${minDate}&primary_release_date.lte=${maxDate}&include_adult=false&page=1` },
    { lang: 'en', url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_KEY}&language=en-US&sort_by=popularity.desc&primary_release_date.gte=${minDate}&primary_release_date.lte=${maxDate}&include_adult=false&page=1` },
    { lang: 'id', url: `https://api.themoviedb.org/3/discover/movie?api_key=${TMDB_KEY}&language=id-ID&sort_by=popularity.desc&primary_release_date.gte=${minDate}&primary_release_date.lte=${maxDate}&include_adult=false&page=2` },
  ];

  const map = new Map();
  const enTitleMap = new Map();
  const responses = await Promise.all(
    endpoints.map(async (ep) => ({ lang: ep.lang, res: await fetchJson(ep.url, {}, 8000) }))
  );
  for (const { lang, res: r } of responses) {
    const list = r.data?.results;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = Number(item?.id || 0);
      if (!id || !item?.poster_path) continue;
      const relDate = String(item.release_date || '').slice(0, 10);
      if (!relDate || relDate < minDate) continue;
      const title = String(item.title || item.original_title || '').trim();
      if (!title) continue;
      if (lang === 'en' && !NON_LATIN_RE.test(title) && !enTitleMap.has(id)) {
        enTitleMap.set(id, title);
      }
      const existing = map.get(id);
      const preferThisTitle =
        !existing ||
        (NON_LATIN_RE.test(existing.title) && !NON_LATIN_RE.test(title)) ||
        (lang === 'id' && !NON_LATIN_RE.test(title) && existing.lang !== 'id');
      if (!existing) {
        map.set(id, {
          id,
          title,
          lang,
          releaseDate: String(item.release_date || '').slice(0, 10),
          popularity: Number(item.popularity || 0),
        });
      } else {
        map.set(id, {
          id,
          title: preferThisTitle ? title : existing.title,
          lang: preferThisTitle ? lang : existing.lang,
          releaseDate: existing.releaseDate || String(item.release_date || '').slice(0, 10),
          popularity: Math.max(existing.popularity, Number(item.popularity || 0)),
        });
      }
    }
  }
  const candidates = [...map.values()].map((m) => ({
    id: m.id,
    title: NON_LATIN_RE.test(m.title) && enTitleMap.has(m.id) ? enTitleMap.get(m.id) : m.title,
    releaseDate: m.releaseDate,
    popularity: m.popularity,
  }));
  return {
    candidates: candidates.sort((a, b) => b.popularity - a.popularity),
    enTitleMap,
  };
}

async function ensureLatinTitle(movieId, title, enTitleMap) {
  if (!NON_LATIN_RE.test(title)) return title;
  if (enTitleMap.has(movieId)) return enTitleMap.get(movieId);
  const r = await fetchJson(
    `https://api.themoviedb.org/3/movie/${movieId}?api_key=${TMDB_KEY}&language=en-US`,
    {},
    6000
  );
  const en = String(r.data?.title || '').trim();
  if (en && !NON_LATIN_RE.test(en)) return en;
  return title;
}

function parseStreamPayload(data) {
  if (!data || !Array.isArray(data.url)) {
    return { status: 'unavailable', quality: null };
  }
  const camRe = /\b(cam|hdcam|camrip|telesync|hdts|ts)\b/i;
  const topMeta = `${data.max_quality || ''} ${data.quality || ''} ${data.provider || ''}`;
  let validCount = 0;
  let camCount = 0;
  for (const u of data.url) {
    const raw = String(u?.url || '').trim();
    if (!raw) continue;
    validCount++;
    const meta = `${topMeta} ${u?.quality || ''} ${u?.label || ''} ${u?.name || ''} ${u?.source || ''}`;
    if (camRe.test(meta)) camCount++;
  }
  if (validCount === 0) {
    return { status: 'unavailable', quality: null };
  }
  return {
    status: 'available',
    quality: camCount === validCount ? 'cam' : 'unknown',
  };
}

async function probeMovieStream(movieId) {
  // 1. Utamakan server resmi Nyender (/api/resolve, mencakup LIGHT/EREBUS/NEBULA/AURORA/dll.)
  const nyRes = await fetchJson(
    `${NYENDER_RESOLVE_BASE}/${movieId}?type=movie`,
    { 'User-Agent': 'NyenderReleaseMonitor/1.4' },
    12000
  );
  if (nyRes.ok && nyRes.data) {
    return parseStreamPayload(nyRes.data);
  }
  if (nyRes.status === 404) {
    return { status: 'unavailable', quality: null };
  }

  // 2. Cadangan cinesrc.st hanya jika server utama sedang tidak terjangkau / 5xx
  const url = `${CINESRC_API}?apiKey=${CINESRC_KEY}&id=${movieId}&type=movie`;
  const r = await fetchJson(
    url,
    {
      Referer: 'https://cinesrc.st/',
      Origin: 'https://cinesrc.st',
      'User-Agent': 'NyenderReleaseMonitor/1.4',
    },
    7000
  );
  if (r.status === 0 || r.status >= 500) {
    return { status: 'transient_error', quality: null };
  }
  if (r.status === 404 || !r.ok) {
    return { status: 'unavailable', quality: null };
  }
  return parseStreamPayload(r.data);
}

/**
 * Cek tipe rilis resmi di TMDB (/movie/{id}/release_dates):
 * type 1/2/3 = Premiere / Bioskop saja -> kalau sudah ada stream, berarti rekaman bioskop (CAM/HDCAM/TS).
 * type 4/5/6 = Digital (WEB-DL) / Blu-ray / TV sudah rilis -> kualitas HD jernih.
 */
async function resolveReleaseQuality(movieId, releaseDate, streamHint) {
  if (streamHint === 'cam') return 'cam';
  const today = isoOffsetDays(0);
  if (releaseDate && releaseDate > today) {
    // Belum lewat tanggal rilis resmi sama sekali tapi sudah bocor stream -> pasti CAM / leak awal
    return 'cam';
  }
  const r = await fetchJson(
    `https://api.themoviedb.org/3/movie/${movieId}/release_dates?api_key=${TMDB_KEY}`,
    {},
    6500
  );
  if (!r.ok || !Array.isArray(r.data?.results)) {
    return 'hd';
  }
  let hasAnyPastRelease = false;
  let hasDigitalOrPhysical = false;
  for (const country of r.data.results) {
    for (const rel of country.release_dates || []) {
      const dt = String(rel?.release_date || '').slice(0, 10);
      if (!dt || dt > today) continue;
      hasAnyPastRelease = true;
      if (rel.type === 4 || rel.type === 5 || rel.type === 6) {
        hasDigitalOrPhysical = true;
        break;
      }
    }
    if (hasDigitalOrPhysical) break;
  }
  if (hasDigitalOrPhysical) return 'hd';
  if (hasAnyPastRelease) return 'cam';
  return 'cam';
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

async function main() {
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  const sa = rawSa ? JSON.parse(rawSa) : null;
  let accessToken = null;
  if (sa?.project_id && sa?.private_key) {
    accessToken = await getFcmAccessToken(sa);
  }

  // Jika dipicu oleh rilis APK baru di GitHub Releases, langsung dorong sinyal update ke semua HP
  if (EVENT_NAME === 'release' && sa && accessToken) {
    await sendFcmTopicData(sa.project_id, accessToken, 'nyender_app_updates', {
      kind: 'app_update',
      ts: Date.now(),
    });
    console.log('Sent FCM app_update push.');
    return;
  }

  let feed = {
    bootstrapped: false,
    updatedAt: 0,
    lastWakeupAt: 0,
    knownStreamableIds: [],
    pendingMovies: {},
    recentDrops: [],
  };

  if (fs.existsSync(FEED_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(FEED_PATH, 'utf8'));
      feed = { ...feed, ...parsed };
    } catch {}
  }

  const knownSet = new Set((feed.knownStreamableIds || []).map(Number).filter(Boolean));
  const pendingMap = { ...(feed.pendingMovies || {}) };
  const { candidates, enTitleMap } = await fetchCandidateMovies();

  // Gabungkan film yang sebelumnya pending (belum ada stream) agar tetap dipantau sampai videonya masuk
  const byId = new Map();
  for (const c of candidates) {
    byId.set(c.id, c);
  }
  for (const [idStr, meta] of Object.entries(pendingMap)) {
    const id = Number(idStr);
    if (id && !knownSet.has(id) && !byId.has(id)) {
      byId.set(id, {
        id,
        title: meta.title || `Movie ${id}`,
        releaseDate: meta.releaseDate || '',
        popularity: meta.popularity || 0,
      });
    }
  }

  const toProbe = [...byId.values()]
    .filter((m) => !knownSet.has(m.id))
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .slice(0, 45);
  console.log(`Candidates=${candidates.length}, probing=${toProbe.length}, bootstrapped=${feed.bootstrapped}`);

  const probeResults = await runPool(toProbe, 4, async (movie) => {
    const res = await probeMovieStream(movie.id);
    return { movie, ...res };
  });

  const now = Date.now();
  const minDropDate = isoOffsetDays(-90);
  const recentCutoff = isoOffsetDays(-14);
  const newlyDropped = [];

  for (const item of probeResults) {
    const { movie, status, quality } = item;
    const idKey = String(movie.id);
    if (status === 'available') {
      const wasPending = Boolean(pendingMap[idKey]);
      delete pendingMap[idKey];
      knownSet.add(movie.id);

      if (feed.bootstrapped) {
        const isNotOldClassic = Boolean(movie.releaseDate && movie.releaseDate >= minDropDate);
        const isFreshReleaseOrUpcoming = Boolean(movie.releaseDate && movie.releaseDate >= recentCutoff);
        if (isNotOldClassic && (wasPending || isFreshReleaseOrUpcoming)) {
          const [detectedQuality, cleanTitle] = await Promise.all([
            resolveReleaseQuality(movie.id, movie.releaseDate, quality),
            ensureLatinTitle(movie.id, movie.title, enTitleMap),
          ]);
          newlyDropped.push({
            id: idKey,
            title: cleanTitle,
            releaseDate: movie.releaseDate,
            quality: detectedQuality,
            popularity: movie.popularity || 0,
            detectedAt: now + newlyDropped.length,
          });
        }
      }
    } else if (status === 'unavailable') {
      if (movie.releaseDate && movie.releaseDate >= minDropDate) {
        pendingMap[idKey] = {
          title: movie.title,
          releaseDate: movie.releaseDate,
          popularity: movie.popularity,
          firstSeenAt: pendingMap[idKey]?.firstSeenAt || now,
        };
      }
    }
  }

  newlyDropped.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
  const cleanDrops = newlyDropped.map(({ popularity: _p, ...rest }, idx) => ({
    ...rest,
    detectedAt: now + idx,
  }));

  // Batasi pendingMovies maks 120 judul terbaru agar tetap ringan
  const pendingEntries = Object.entries(pendingMap);
  if (pendingEntries.length > 120) {
    pendingEntries
      .sort((a, b) => (b[1]?.popularity || 0) - (a[1]?.popularity || 0))
      .slice(120)
      .forEach(([k]) => delete pendingMap[k]);
  }

  if (DRY_RUN) {
    console.log('[DRY_RUN] newlyDropped:', cleanDrops.map((d) => `${d.id} | ${d.title} (${d.releaseDate}, ${d.quality})`));
    console.log(`[DRY_RUN] Done. knownStreamable=${knownSet.size}, pending=${Object.keys(pendingMap).length}, newDrops=${cleanDrops.length}`);
    return;
  }

  // Kirim push FCM untuk film yang baru saja tembus bisa diputar (maks 2 per siklus supaya tidak beruntun)
  if (feed.bootstrapped && cleanDrops.length > 0) {
    feed.recentDrops = [...cleanDrops, ...(feed.recentDrops || [])].slice(0, 30);
    if (sa && accessToken) {
      for (const drop of cleanDrops.slice(0, 2)) {
        await sendFcmTopicData(sa.project_id, accessToken, 'nyender_releases', {
          kind: 'movie_drop',
          id: drop.id,
          mediaType: 'movie',
          title: drop.title,
          quality: drop.quality,
        });
        console.log(`Sent FCM movie_drop for: ${drop.title} (${drop.quality})`);
      }
    }
  }

  // Kirim sinyal wakeup tiap ~3 jam supaya HP yang menutup aplikasi tetap mengecek daftar personal "Ingatkan Saya"
  if (sa && accessToken && now - (feed.lastWakeupAt || 0) >= 2.8 * 3600 * 1000) {
    await sendFcmTopicData(
      sa.project_id,
      accessToken,
      'nyender_wakeup',
      { kind: 'wakeup', ts: now },
      14400
    );
    feed.lastWakeupAt = now;
    console.log('Sent periodic nyender_wakeup ping.');
  }

  feed.bootstrapped = true;
  feed.updatedAt = now;
  feed.knownStreamableIds = [...knownSet].slice(-600);
  feed.pendingMovies = pendingMap;

  fs.writeFileSync(FEED_PATH, JSON.stringify(feed, null, 2) + '\n', 'utf8');
  console.log(
    `Done. knownStreamable=${feed.knownStreamableIds.length}, pending=${Object.keys(pendingMap).length}, newDrops=${cleanDrops.length}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
