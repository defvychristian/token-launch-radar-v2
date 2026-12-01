// Token Launch Radar — the entry program (Node 22, standard library only).
//
// Beacon-root rebuild (29 Nov 2026): this repository was started with
// `makefun init` so its root commit holds .makefun/freshness.json alone;
// the v2 code (758 audit + lanes) is replayed here unchanged from the
// previous repo, whose pre-make.fun root commit the submit gate refused
// (freshness_missing).
//
// radar-3 (1 Dec 2026): the value model is a regression fitted on the
// live-token peers at run time (log market cap on log TVL, shrunk category
// effects), with token odds from a logistic fit and a held-out validation
// shown on the dashboard; the board holds every protocol that passes the
// house's watchlist rule, at any TVL, and the set-aside is priced.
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
import { boardIssue, buildRadar, coverageIssue, dataScript, parseSnapshot } from './lib/model.ts';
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

process.stdout.write(
  `token-radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ` +
    `${board.length} rows (${radar.early_size} early finds, ${radar.live_size} live-token reference)\n` +
    `token-radar: coverage ${radar.coverage.total} in 4 lanes — ` +
    radar.coverage.lanes.map((l) => `${l.id} ${l.count}`).join(', ') +
    `, ${radar.coverage.unaccounted} unaccounted\n` +
    `token-radar: validation hash split fitted ×${radar.validation.split.fitted.toFixed(2)} vs category ×${radar.validation.split.category.toFixed(2)} vs market ×${radar.validation.split.market.toFixed(2)} (placebo ×${radar.validation.split.placebo.toFixed(2)}, dropped ×${radar.validation.split.dropped.toFixed(2)}); walk-forward ×${radar.validation.walkforward.fitted.toFixed(2)}; odds log-loss ${radar.odds.logLossFitted.toFixed(3)} vs base ${radar.odds.logLossBase.toFixed(3)}\n` +
    `token-radar: wrote board.json, data.js, dashboard/ (${dashboardFiles.length} files), ` +
    `screenshots/ (${shots.length} images) and dossier.json to ${outDir}\n`,
);
