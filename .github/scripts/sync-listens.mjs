// Incrementally syncs ListenBrainz listens into data/listenbrainz-counts.json
// Steady state: 1 request (newest page only). First run / rebuild: full history.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const USER = process.env.LB_USER;
const OUT = process.env.OUT_FILE || "data/listenbrainz-counts.json";
const API = process.env.LB_API || "https://api.listenbrainz.org/1";
const REBUILD = process.env.REBUILD === "true";
const TOKEN = process.env.LB_TOKEN; // optional: higher rate limits
const FALLBACK_MS = 210000;         // 3.5 min when a listen has no duration
if (!USER) throw new Error("LB_USER is required");

const headers = TOKEN ? { Authorization: `Token ${TOKEN}` } : {};
const keyOf = (artist, track) => `${artist}|${track}`.toLowerCase().trim();

const empty = () => ({ user: USER, lastTs: 0, updatedAt: null, totalMs: 0, totalListens: 0, tracks: {}, artists: {} });
let db = !REBUILD && existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : empty();
const startTs = db.lastTs;

let pageSize = startTs ? 100 : 1000;   // incremental: small page; full build: try big pages, fall back to 100
let maxTs, newest = db.lastTs, added = 0, requests = 0, done = false;

async function page() {
  while (true) {
    const url = `${API}/user/${encodeURIComponent(USER)}/listens?count=${pageSize}${maxTs ? `&max_ts=${maxTs}` : ""}`;
    requests++;
    const res = await fetch(url, { headers });
    if (res.status === 429) {                       // rate limited: wait and retry
      const wait = Number(res.headers.get("x-ratelimit-reset-in") ?? 5) + 1;
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok && pageSize > 100) { pageSize = 100; continue; }
    if (!res.ok) throw new Error(`ListenBrainz ${res.status}`);
    if (res.status === 204) return [];
    return (await res.json()).payload.listens;
  }
}

while (!done) {
  const listens = await page();
  if (!listens.length) break;
  for (const l of listens) {
    if (l.listened_at <= startTs) { done = true; break; }   // already counted
    newest = Math.max(newest, l.listened_at);
    const tm = l.track_metadata, ai = tm.additional_info ?? {};
    const tk = keyOf(tm.artist_name, tm.track_name);
    const ak = tm.artist_name.toLowerCase().trim();
    db.tracks[tk] = (db.tracks[tk] ?? 0) + 1;
    db.artists[ak] = (db.artists[ak] ?? 0) + 1;
    db.totalMs += ai.duration_ms ?? (ai.duration ? ai.duration * 1000 : FALLBACK_MS);
    db.totalListens++;
    added++;
  }
  maxTs = listens.at(-1).listened_at;
}

console.log(`requests=${requests} newListens=${added} totalListens=${db.totalListens}`);
if (added === 0 && existsSync(OUT) && !REBUILD) process.exit(0);   // nothing changed -> no commit

db.lastTs = newest;
db.updatedAt = new Date().toISOString();
db.trackCount = Object.keys(db.tracks).length;
db.artistCount = Object.keys(db.artists).length;
db.playHours = Math.round(db.totalMs / 3600000);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(db));