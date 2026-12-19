// Reads your Yahoo Fantasy Hockey league's rosters with the official Yahoo Fantasy API
// and saves them to data/yahoo.json, so the page can flag free agents.
// Needs these GitHub secrets: YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET, YAHOO_LEAGUE_ID, and a first sign-in:
// run the "Update NHL stats" workflow by hand with the code Yahoo shows you (or set YAHOO_REFRESH_TOKEN).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const API = 'https://fantasysports.yahooapis.com/fantasy/v2/';
// Yahoo can replace the refresh token on any sign-in and revoke the old one. A GitHub job can't
// update its own secrets, so the newest token is kept here, encrypted with a key made from the
// client secret (which only the GitHub secrets hold).
const TOKEN_FILE = 'data/yahoo-token.enc';
const tokenKey = env => createHash('sha256').update('nhl-rankings-token:' + env.YAHOO_CLIENT_SECRET).digest();

async function storedToken(env) {
  try {
    const buf = Buffer.from(await readFile(TOKEN_FILE, 'utf8'), 'base64');
    const d = createDecipheriv('aes-256-gcm', tokenKey(env), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}
async function storeToken(env, token) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', tokenKey(env), iv);
  const enc = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  await writeFile(TOKEN_FILE, Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64'));
  console.log('yahoo: saved a new refresh token');
}

async function signIn(env, refreshToken, code) {
  const res = await fetch('https://api.login.yahoo.com/oauth2/get_token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${env.YAHOO_CLIENT_ID}:${env.YAHOO_CLIENT_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(code
      ? { grant_type: 'authorization_code', code, redirect_uri: 'oob' }
      : { grant_type: 'refresh_token', refresh_token: refreshToken, redirect_uri: 'oob' }),
  });
  if (!res.ok) throw new Error(`Yahoo sign-in failed: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function accessToken(env) {
  // First sign-in: the code Yahoo showed you, passed in when running the job by hand
  if (env.YAHOO_AUTH_CODE) {
    const t = await signIn(env, null, env.YAHOO_AUTH_CODE.trim());
    await storeToken(env, t.refresh_token);
    return t.access_token;
  }
  // Newest saved token first; the GitHub secret is the starting point (or a reset after re-running the sign-in script)
  const saved = await storedToken(env);
  const tries = [...new Set([saved, env.YAHOO_REFRESH_TOKEN].filter(Boolean))];
  let lastErr;
  for (const refresh of tries) {
    try {
      const t = await signIn(env, refresh);
      const next = t.refresh_token || refresh;
      if (next !== saved) await storeToken(env, next);
      return t.access_token;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function get(token, path) {
  const res = await fetch(API + path + (path.includes('?') ? '&' : '?') + 'format=json', { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error(`Yahoo API ${path}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).fantasy_content;
}

// Yahoo's JSON nests objects inside arrays of one-key objects; this merges them into one object
function merge(x) {
  if (!Array.isArray(x)) return x || {};
  return x.reduce((o, v) => Object.assign(o, Array.isArray(v) ? merge(v) : v), {});
}
// Yahoo lists collections as {"0": {...}, "1": {...}, count: n}
const items = coll => Object.keys(coll || {}).filter(k => /^\d+$/.test(k)).map(k => coll[k]);

export async function saveYahoo(env, writeIfChanged) {
  if (!env.YAHOO_CLIENT_SECRET || !env.YAHOO_LEAGUE_ID) { console.log('yahoo: no secrets set, skipped'); return; }
  if (!env.YAHOO_AUTH_CODE && !env.YAHOO_REFRESH_TOKEN && !(await storedToken(env))) { console.log('yahoo: not signed in yet, skipped'); return; }
  const token = await accessToken(env);
  const leagueId = String(env.YAHOO_LEAGUE_ID).match(/(\d+)\/?$/)[1];
  // The league key starts with this season's NHL game id, e.g. 465.l.12345
  const game = merge((await get(token, 'game/nhl')).game);
  const league = `${game.game_key}.l.${leagueId}`;
  const data = (await get(token, `league/${league}/teams/roster`)).league;
  // The repo is public, so only player names and which ones are yours are saved: no team or manager names
  const players = [];
  items(data[1].teams).forEach(t => {
    const info = merge(t.team[0]);
    const roster = t.team.slice(1).map(merge).find(o => o.roster);
    const mine = !!info.is_owned_by_current_login;
    items(roster && roster.roster['0'] && roster.roster['0'].players).forEach(p => {
      const pi = merge(p.player[0]);
      players.push({
        name: pi.name && pi.name.full, team: (pi.editorial_team_abbr || '').toUpperCase(),
        pos: pi.display_position, mine,
      });
    });
  });
  if (!players.length) throw new Error('Yahoo returned no rostered players');
  players.sort((a, b) => a.name.localeCompare(b.name)); // no roster order either
  await writeIfChanged('data/yahoo.json', 'players', { players });
  await saveWeeks(token, league, writeIfChanged);
}

// Visits every object and array inside Yahoo's JSON
function walk(x, fn) {
  if (!x || typeof x !== 'object') return;
  fn(x);
  (Array.isArray(x) ? x : Object.values(x)).forEach(v => walk(v, fn));
}

// Each team's category totals for this week and last week, so the page can compare your week
// with every team's. Teams are saved by number only (no team or manager names; the repo is public).
async function saveWeeks(token, league, writeIfChanged) {
  const meta = merge((await get(token, `league/${league}`)).league);
  const current = Number(meta.current_week);
  const settings = (await get(token, `league/${league}/settings`)).league;
  const cats = [];
  walk(settings, o => {
    if (!o.stat_categories) return;
    walk(o.stat_categories, s => {
      const st = s.stat;
      if (!st || st.stat_id == null || st.is_only_display_stat == 1 || st.enabled == 0) return;
      cats.push({ id: String(st.stat_id), name: st.display_name || st.abbr || st.name, higherBetter: String(st.sort_order) !== '0', group: st.position_type || '' });
    });
  });
  if (!cats.length) throw new Error('Yahoo settings had no stat categories');

  const weeks = [];
  for (const week of [current, current - 1].filter(w => w >= 1)) {
    const board = (await get(token, `league/${league}/scoreboard;week=${week}`)).league;
    const teams = [];
    walk(board, o => {
      if (!o.matchup) return;
      const inMatchup = [];
      walk(o.matchup, t => {
        if (!Array.isArray(t.team)) return;
        const info = merge(t.team[0]);
        const statsObj = t.team.slice(1).map(merge).find(x => x.team_stats);
        const stats = {};
        walk(statsObj && statsObj.team_stats, s => {
          if (s.stat && s.stat.stat_id != null) stats[String(s.stat.stat_id)] = s.stat.value;
        });
        inMatchup.push({ n: Number(info.team_id), mine: !!info.is_owned_by_current_login, stats });
      });
      inMatchup.forEach(t => { t.opp = (inMatchup.find(u => u !== t) || {}).n ?? null; teams.push(t); });
    });
    teams.sort((a, b) => a.n - b.n);
    weeks.push({ week, teams });
  }
  await writeIfChanged('data/yahoo-weeks.json', 'weeks', { cats, weeks });
}
