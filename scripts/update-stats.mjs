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

// exp is the NHL API filter; aggregate=true adds up games inside a date range
async function getReport(report, exp, aggregate = false) {
  const sort = encodeURIComponent('[{"property":"playerId","direction":"ASC"}]');
  const url = start => `${API}skater/${report}?isAggregate=${aggregate}&isGame=${aggregate}&sort=${sort}&start=${start}&limit=${PAGE}&cayenneExp=${encodeURIComponent(exp)}`;
  const first = await getJson(url(0));
  const rows = [...(first.data || [])];
  for (let s = PAGE; s < (first.total || 0); s += PAGE) rows.push(...((await getJson(url(s))).data || []));
  return rows;
}

const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k] ?? null]));

const seasonExp = (season, gameType) => `gameTypeId=${gameType} and seasonId<=${season} and seasonId>=${season}`;
const isoDate = d => d.toISOString().slice(0, 10);

// Saves one file of player rows; returns the rows
async function save(name, exp, aggregate = false, teams = null) {
  const [summary, realtime] = await Promise.all([getReport('summary', exp, aggregate), getReport('realtime', exp, aggregate)]);
  const rt = new Map(realtime.map(r => [r.playerId, r]));
  const players = summary.map(s => ({ ...pick(s, FIELDS.summary), ...pick(rt.get(s.playerId) || {}, FIELDS.realtime) }));
  if (!players.length) { console.log(`${name}: no games yet`); return players; }
  players.forEach(p => {
    p.timeOnIcePerGame = Math.round(p.timeOnIcePerGame || 0);
    if (teams) p.teamAbbrevs = teams.get(p.playerId) || ''; // date-range totals have no team
  });
  const file = `data/${name}.json`;
  // Only rewrite when a stat changed, so the repo gets one commit per game night, not one per hour
  const old = await readFile(file, 'utf8').then(JSON.parse, () => null);
  if (old && JSON.stringify(old.players) === JSON.stringify(players)) { console.log(`${file}: unchanged`); return players; }
  await writeFile(file, JSON.stringify({ updated: new Date().toISOString(), name, players }));
  console.log(`${file}: ${players.length} skaters`);
  return players;
}

const exists = f => access(f).then(() => true, () => false);

await mkdir('data', { recursive: true });
const current = (await getJson(`${API}componentSeason`)).data[0].seasonId;
const startYear = Math.floor(current / 10000);
const regular = await save(`${current}-2`, seasonExp(current, 2));
await save(`${current}-3`, seasonExp(current, 3));

// Hot players: regular-season totals over the last 7, 14 and 30 days
const teams = new Map(regular.map(p => [p.playerId, p.teamAbbrevs]));
for (const days of [7, 14, 30]) {
  const start = new Date(Date.now() - (days - 1) * 864e5);
  const exp = `gameDate<="${isoDate(new Date())} 23:59:59" and gameDate>="${isoDate(start)}" and gameTypeId=2`;
  await save(`recent-${days}`, exp, true, teams);
}

for (let y = startYear - 1; y >= startYear - PAST_SEASONS; y--) {
  const season = `${y}${y + 1}`;
  for (const gameType of [2, 3]) {
    if (!(await exists(`data/${season}-${gameType}.json`))) await save(`${season}-${gameType}`, seasonExp(season, gameType));
  }
}
