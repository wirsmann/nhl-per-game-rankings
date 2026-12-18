// Saves NHL skater stats to data/<season>-<gameType>.json for the rankings page.
// The current season is refreshed every run; past seasons are fetched once.
import { mkdir, writeFile, readFile, access } from 'node:fs/promises';

const API = 'https://api.nhle.com/stats/rest/en/';
const PAGE = 100; // the NHL API refuses bigger pages
const PAST_SEASONS = 10;
const FIELDS = {
  summary: ['playerId', 'skaterFullName', 'teamAbbrevs', 'positionCode', 'gamesPlayed', 'timeOnIcePerGame',
    'goals', 'assists', 'points', 'plusMinus', 'penaltyMinutes', 'ppPoints', 'shPoints', 'gameWinningGoals', 'shots'],
  realtime: ['hits', 'blockedShots', 'takeaways', 'giveaways'],
};

async function getJson(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
      return await res.json();
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await new Promise(r => setTimeout(r, 2000 * i));
    }
  }
}

async function getReport(report, season, gameType) {
  const exp = encodeURIComponent(`gameTypeId=${gameType} and seasonId<=${season} and seasonId>=${season}`);
  const sort = encodeURIComponent('[{"property":"playerId","direction":"ASC"}]');
  const url = start => `${API}skater/${report}?isAggregate=false&isGame=false&sort=${sort}&start=${start}&limit=${PAGE}&cayenneExp=${exp}`;
  const first = await getJson(url(0));
  const rows = [...(first.data || [])];
  for (let s = PAGE; s < (first.total || 0); s += PAGE) rows.push(...((await getJson(url(s))).data || []));
  return rows;
}

const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k] ?? null]));

async function save(season, gameType) {
  const [summary, realtime] = await Promise.all([getReport('summary', season, gameType), getReport('realtime', season, gameType)]);
  const rt = new Map(realtime.map(r => [r.playerId, r]));
  const players = summary.map(s => ({ ...pick(s, FIELDS.summary), ...pick(rt.get(s.playerId) || {}, FIELDS.realtime) }));
  if (!players.length) { console.log(`${season}-${gameType}: no games yet`); return; }
  players.forEach(p => { p.timeOnIcePerGame = Math.round(p.timeOnIcePerGame || 0); });
  const file = `data/${season}-${gameType}.json`;
  // Only rewrite when a stat changed, so the repo gets one commit per game night, not one per hour
  const old = await readFile(file, 'utf8').then(JSON.parse, () => null);
  if (old && JSON.stringify(old.players) === JSON.stringify(players)) { console.log(`${file}: unchanged`); return; }
  await writeFile(file, JSON.stringify({ updated: new Date().toISOString(), season, gameType, players }));
  console.log(`${file}: ${players.length} skaters`);
}

const exists = f => access(f).then(() => true, () => false);

await mkdir('data', { recursive: true });
const current = (await getJson(`${API}componentSeason`)).data[0].seasonId;
const startYear = Math.floor(current / 10000);
await save(current, 2);
await save(current, 3);
for (let y = startYear - 1; y >= startYear - PAST_SEASONS; y--) {
  const season = `${y}${y + 1}`;
  for (const gameType of [2, 3]) {
    if (!(await exists(`data/${season}-${gameType}.json`))) await save(season, gameType);
  }
}
