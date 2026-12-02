// Token Launch Radar — the entry program (Node 22, standard library only).
//
// Beacon-root rebuild (29 Nov 2026): this repository was started with
// `makefun init` so its root commit holds .makefun/freshness.json alone;
// the v2 code (758 audit + lanes) is replayed here unchanged from the
// previous repo, whose pre-make.fun root commit the submit gate refused
// (freshness_missing).
//
// radar-4 (2 Dec 2026): the board is back to the peer median, shrunk
// toward the market median (radar-2's rule plus shrinkage) — the fitted
// regression stays as a held-out benchmark the dashboard shows, and every
// farm plan ends in a costed verdict (FARM / THIN / SKIP) with its
// break-even share and net $/hour against a T-bill. The board holds every
// protocol that passes the house's watchlist rule, at any TVL, and the
// set-aside is priced by the same peer-median model.
//
// Reads the sealed snapshot (/input/snapshot.json, or --input <file|dir>),
// scores every pre-token protocol with the model in lib/model.ts, and writes:
//   /output/board.json     the ranked board (rows with farm plans)
//   /output/data.js        the dashboard's data, as window.RADAR
//   /output/dashboard/    a copy of this repository's dashboard/
//   /output/screenshots/  a copy of this repository's screenshots/
//   /output/dossier.json  the judge's dossier, via vendor/makefun-board.ts
//
// The program runs twice in the grader and both runs must write the same
// bytes: every sort has a slug tie-break, nothing reads the clock or the
// network, and the dossier is rebuilt from the same files each time.
//
// Local run:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, clampedRows, coverageIssue, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));
const TEXT_CAP = 65_536;

/** The value of `--name <value>` or `--name=<value>`, else `fallback`. */
function flag(name: string, fallback: string): string {
  const argv = process.argv;
  const at = argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < argv.length) return argv[at + 1]!;
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function fail(message: string): never {
  process.stderr.write(`token-radar: ${message}\n`);
  process.exit(1);
}

const inputArg = flag('input', '/input');
const snapshotPath = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(snapshotPath)) {
  fail(`no snapshot at ${snapshotPath}: pass --input <snapshot.json|directory> or mount the sealed /input`);
}
const outDir = flag('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(snapshotPath, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const problem = boardIssue(board, snapshot);
if (problem !== null) fail(`the model wrote a board the gate refuses: ${problem}`);
const coverProblem = coverageIssue(radar.coverage, snapshot);
if (coverProblem !== null) fail(`the coverage audit does not reconcile: ${coverProblem}`);
// The v4 gate: no row's value may sit at the clamp. A top-10 row at the
// clamp would mean the board's most visible values come from an arbitrary
// bound, not from the row's peers — the exact failure v3 shipped.
const clamped = clampedRows(board);
const clampedTop10 = clamped.filter((r) => r.rank <= 10);
if (clampedTop10.length > 0) {
  fail(
    `clamp gate: ${clampedTop10.length} top-10 row(s) sit at the clamp (${clampedTop10.map((r) => r.slug).join(', ')}); ${clamped.length} clamped in all`,
  );
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board, coverage: radar.coverage })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

/** Copy a directory's regular files (no dot-names, no subdirectories) into `to`. */
function copyDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const names: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    names.push(name);
  }
  return names;
}

const dashboardFiles = copyDir(join(REPO_ROOT, 'dashboard'), join(outDir, 'dashboard'));
if (!dashboardFiles.includes('index.html')) fail('dashboard/ holds no index.html');
if (!dashboardFiles.some((f) => f.endsWith('.css'))) fail('dashboard/ holds no .css file');
if (!dashboardFiles.some((f) => f.endsWith('.js'))) fail('dashboard/ holds no .js file');

const shots = copyDir(join(REPO_ROOT, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} image(s): hand in 3, the board, a detail view and a filtered view`);
for (const name of shots) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
}

writeFileSync(
  join(outDir, 'dossier.json'),
  buildDossier(outDir, {
    text_max_bytes: TEXT_CAP,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 };
for (const r of board) verdictCounts[r.verdict]++;
process.stdout.write(
  `token-radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ` +
    `${board.length} rows (${radar.early_size} early finds, ${radar.live_size} live-token reference)\n` +
    `token-radar: coverage ${radar.coverage.total} in 4 lanes — ` +
    radar.coverage.lanes.map((l) => `${l.id} ${l.count}`).join(', ') +
    `, ${radar.coverage.unaccounted} unaccounted\n` +
    `token-radar: top 1 ${board[0]!.slug} $${board[0]!.implied_value_usd.toLocaleString('en-US')} (multiple ${board[0]!.model.peer_multiple}×, ${board[0]!.model.category_peers} peers); clamp hits ${clamped.length} in all, ${clampedTop10.length} in the top 10; verdicts FARM ${verdictCounts.FARM} / THIN ${verdictCounts.THIN} / SKIP ${verdictCounts.SKIP}\n` +
    `token-radar: validation hash split shrunk ×${radar.validation.split.shrunk.toFixed(2)} vs category ×${radar.validation.split.category.toFixed(2)} vs market ×${radar.validation.split.market.toFixed(2)} (fitted benchmark ×${radar.validation.split.fitted.toFixed(2)}, placebo ×${radar.validation.split.placebo.toFixed(2)}); walk-forward shrunk ×${radar.validation.walkforward.shrunk.toFixed(2)}; LOO fitted ×${radar.validation.loo.fitted.toFixed(2)} vs shrunk ×${radar.validation.loo.shrunk.toFixed(2)} vs category ×${radar.validation.loo.category.toFixed(2)}; odds log-loss ${radar.odds.logLossFitted.toFixed(3)} vs base ${radar.odds.logLossBase.toFixed(3)}, Brier ${radar.odds.brierFitted.toFixed(3)} vs base ${radar.odds.brierBase.toFixed(3)}\n` +
    `token-radar: wrote board.json, data.js, dashboard/ (${dashboardFiles.length} files), ` +
    `screenshots/ (${shots.length} images) and dossier.json to ${outDir}\n`,
);
