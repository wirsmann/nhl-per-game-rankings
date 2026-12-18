# NHL Per-Game Skater Rankings

Ranks NHL skaters per game for a categories fantasy league (G, A, +/-, PIM, PPP, GWG, SOG, HIT, BLK).
Each stat is divided by games played, turned into a z-score against every skater with at least the
minimum games, and the z-scores are summed.

- `index.html` is the page (served by GitHub Pages).
- `scripts/update-stats.mjs` saves stats from NHL.com's public stats API to `data/`.
- `.github/workflows/update-stats.yml` runs it every hour and commits any changes.
