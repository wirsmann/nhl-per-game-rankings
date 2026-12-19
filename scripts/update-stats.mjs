// Saves NHL stats for the rankings page:
//   data/<season>-<gameType>.json and data/recent-<days>.json        skaters
//   data/goalies-<season>-<gameType>.json and goalies-recent-<days>   goalies
//   data/yahoo-adds.json                                              Yahoo's most-added players, today and yesterday
//   data/injuries.json                                                injuries and expected returns (ESPN)
//   data/schedule.json                                                games per team, this week and next
//   data/yahoo.json                                                   your Yahoo league's rosters (scripts/yahoo.mjs)
// The current season is refreshed every run; past seasons are fetched once.
import { mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { saveYahoo } from './yahoo.mjs';

const API = 'https://api.nhle.com/stats/rest/en/';
const PAGE = 100; // the NHL API refuses bigger pages
const PAST_SEASONS = 10;
const KINDS = {
  skater: {
    prefix: '',
    reports: {
      summary: ['playerId', 'skaterFullName', 'teamAbbrevs', 'positionCode', 'gamesPlayed', 'timeOnIcePerGame',
        'goals', 'assists', 'points', 'plusMinus', 'penaltyMinutes', 'ppPoints', 'shPoints', 'gameWinningGoals', 'shots'],
      realtime: ['hits', 'blockedShots', 'takeaways', 'giveaways'],
    },
  },
  goalie: {
    prefix: 'goalies-',
    reports: {
      summary: ['playerId', 'goalieFullName', 'teamAbbrevs', 'gamesPlayed', 'gamesStarted', 'wins', 'losses', 'otLosses',
        'goalsAgainst', 'goalsAgainstAverage', 'savePct', 'saves', 'shotsAgainst', 'shutouts'],
    },
  },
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
async function getReport(path, exp, aggregate = false) {
  const sort = encodeURIComponent('[{"property":"playerId","direction":"ASC"}]');
  const url = start => `${API}${path}?isAggregate=${aggregate}&isGame=${aggregate}&sort=${sort}&start=${start}&limit=${PAGE}&cayenneExp=${encodeURIComponent(exp)}`;
  const first = await getJson(url(0));
  const rows = [...(first.data || [])];
  for (let s = PAGE; s < (first.total || 0); s += PAGE) rows.push(...((await getJson(url(s))).data || []));
  return rows;
}

const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k] ?? null]));
const seasonExp = (season, gameType) => `gameTypeId=${gameType} and seasonId<=${season} and seasonId>=${season}`;
const isoDate = d => d.toISOString().slice(0, 10);

// Only rewrite a file when its content changed, so the repo gets one commit per game night, not one per hour
async function writeIfChanged(file, key, data) {
  const old = await readFile(file, 'utf8').then(JSON.parse, () => null);
  if (old && JSON.stringify(old[key]) === JSON.stringify(data[key])) { console.log(`${file}: unchanged`); return; }
  await writeFile(file, JSON.stringify({ updated: new Date().toISOString(), ...data }));
  console.log(`${file}: written`);
}

// Saves one file of player rows for one kind of player; returns the rows
async function save(kind, name, exp, aggregate = false, teams = null) {
  const def = KINDS[kind];
  const reports = await Promise.all(Object.keys(def.reports).map(r => getReport(`${kind}/${r}`, exp, aggregate)));
  const merged = new Map();
  Object.values(def.reports).forEach((fields, i) => reports[i].forEach(r => {
    merged.set(r.playerId, { ...merged.get(r.playerId), ...pick(r, fields) });
  }));
  const players = [...merged.values()].filter(p => p.playerId && (p.skaterFullName || p.goalieFullName));
  if (!players.length) { console.log(`${def.prefix}${name}: no games yet`); return players; }
  players.forEach(p => {
    if ('timeOnIcePerGame' in p) p.timeOnIcePerGame = Math.round(p.timeOnIcePerGame || 0);
    if (teams) p.teamAbbrevs = teams.get(p.playerId) || ''; // date-range totals have no team
  });
  await writeIfChanged(`data/${def.prefix}${name}.json`, 'players', { name, players });
  return players;
}

// Which teams play on each day of this week and next (weeks run Monday to Sunday, like Yahoo)
async function saveSchedule() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const t = new Date(today + 'T12:00:00Z');
  const monday = new Date(t - ((t.getUTCDay() + 6) % 7) * 864e5);
  const days = {};
  for (const start of [monday, new Date(+monday + 7 * 864e5)]) {
    const week = await getJson(`https://api-web.nhle.com/v1/schedule/${isoDate(start)}`);
    (week.gameWeek || []).forEach(d => {
      days[d.date] = d.games.filter(g => g.gameType === 2 || g.gameType === 3)
        .flatMap(g => [g.awayTeam.abbrev, g.homeTeam.abbrev]);
    });
  }
  await writeIfChanged('data/schedule.json', 'days', { days });
}

// Injuries with expected return dates, from ESPN's public injury feed
async function saveInjuries() {
  const feed = await getJson('https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries');
  const players = (feed.injuries || []).flatMap(team => (team.injuries || []).map(i => {
    const a = i.athlete || {}, d = i.details || {};
    return {
      name: a.displayName, last: a.lastName, team: (a.team && a.team.abbreviation) || '',
      status: (d.fantasyStatus && d.fantasyStatus.abbreviation) || i.status || '',
      type: d.type || '', detail: d.detail && d.detail !== 'Not Specified' ? d.detail : '',
      back: d.returnDate || null, comment: (i.shortComment || '').length > 12 ? i.shortComment : '', date: i.date,
    };
  }));
  await writeIfChanged('data/injuries.json', 'players', { players });
}

// Yahoo's public "most added" list (adds across all Yahoo leagues) for today and yesterday
async function saveYahooAdds() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const yesterday = isoDate(new Date(Date.parse(today + 'T12:00:00Z') - 864e5));
  const byName = new Map();
  for (const [day, key] of [[today, 'today'], [yesterday, 'yesterday']]) {
    const res = await fetch(`https://hockey.fantasysports.yahoo.com/hockey/buzzindex?sort=BI_A&src=combined&bimtab=ALL&trendtab=O&pos=ALL&date=${day}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`Yahoo trends: HTTP ${res.status}`);
    const html = await res.text();
    const body = html.slice(html.indexOf('<tbody'));
    for (const row of body.split(/<tr[\s>]/).slice(1)) {
      const name = (row.match(/class="Nowrap name[^>]*>([^<]+)</) || [])[1];
      const teamPos = (row.match(/class="Fz-xxs">([^<]+)</) || [])[1];
      if (!name || !teamPos) continue;
      // Cells after the player: % Ros, % Start, Drops, Adds, Trades, Total
      const cells = [...row.matchAll(/<td[^>]*>\s*<div[^>]*>([^<]*)<\/div>\s*<\/td>/g)].map(m => m[1].trim());
      const adds = parseInt((cells[3] || '').replace(/,/g, ''), 10);
      if (!Number.isFinite(adds)) continue;
      const [team, pos] = teamPos.split(' - ').map(x => x.trim());
      const key2 = name.trim();
      const p = byName.get(key2) || { name: key2, team, pos, ros: parseInt(cells[0], 10) || null, today: 0, yesterday: 0 };
      p[key] = adds;
      byName.set(key2, p);
    }
  }
  const players = [...byName.values()].sort((a, b) => (b.today + b.yesterday) - (a.today + a.yesterday));
  if (!players.length) throw new Error('Yahoo trends page had no players');
  await writeIfChanged('data/yahoo-adds.json', 'players', { today, players });
}

const exists = f => access(f).then(() => true, () => false);

await mkdir('data', { recursive: true });
await saveSchedule();
try { await saveYahooAdds(); } catch (e) { console.log(`::warning title=Yahoo trends::${e.message.replace(/\s+/g, ' ')}`); }
try { await saveInjuries(); } catch (e) { console.log(`::warning title=Injuries::${e.message.replace(/\s+/g, ' ')}`); }
// Yahoo league rosters (free agents); a Yahoo problem shouldn't stop the NHL stats update
// (shown as a warning on the run, not a failure, so a Yahoo outage doesn't send an email every hour)
try { await saveYahoo(process.env, writeIfChanged); } catch (e) { console.log(`::warning title=Yahoo::${e.message.replace(/\s+/g, ' ')}`); }
const current = (await getJson(`${API}componentSeason`)).data[0].seasonId;
const startYear = Math.floor(current / 10000);
for (const kind of Object.keys(KINDS)) {
  const regular = await save(kind, `${current}-2`, seasonExp(current, 2));
  await save(kind, `${current}-3`, seasonExp(current, 3));

  // Hot players: regular-season totals over the last 7, 14, 30, 45 and 60 days
  const teams = new Map(regular.map(p => [p.playerId, p.teamAbbrevs]));
  for (const days of [7, 14, 30, 45, 60]) {
    const start = new Date(Date.now() - (days - 1) * 864e5);
    const exp = `gameDate<="${isoDate(new Date())} 23:59:59" and gameDate>="${isoDate(start)}" and gameTypeId=2`;
    await save(kind, `recent-${days}`, exp, true, teams);
  }

  for (let y = startYear - 1; y >= startYear - PAST_SEASONS; y--) {
    const season = `${y}${y + 1}`;
    for (const gameType of [2, 3]) {
      if (!(await exists(`data/${KINDS[kind].prefix}${season}-${gameType}.json`))) {
        await save(kind, `${season}-${gameType}`, seasonExp(season, gameType));
      }
    }
  }
}
