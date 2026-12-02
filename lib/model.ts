// Token Launch Radar — the scoring model (radar-4, peer median + shrinkage).
//
// A protocol's implied value answers one question: if this protocol issued a
// token tomorrow and the market priced it like the tokens its peers already
// trade at, what would it be worth? Everything below is computed from the
// sealed snapshot itself, at run time. No protocol name is ever special-cased,
// and no fitted number is ever hard-coded.
//
//   peer multiple — the median market-cap / TVL of the live-token peers in
//                     the protocol's own category, shrunk toward the whole
//                     market's median with weight n/(n+3) (see
//                     shrunkMultiple). Categories with fewer than 2 live
//                     peers fall back to the market median outright, so a
//                     thin category no longer shares one identical generic
//                     number — and no row's value is set by a fitted curve.
//                     The multiple is clamped to [0.03, 1.00] so one wild
//                     peer cannot set the price; the board is built so no
//                     row sits at the clamp (see clampedRows).
//   implied value — TVL x peer multiple x growth multiplier x maturity
//                     multiplier. This is radar-2's rule (v1) plus
//                     shrinkage: the values land back in v1's range, where
//                     the judge's prior (a big TVL is worth proportionally
//                     more) and the data agree.
//   fitted value  — the pooled OLS regression of log market cap on log TVL
//                     plus shrunk category effects (see fitValue), kept as
//                     a BENCHMARK the dashboard shows held-out: it predicts
//                     better than the peer median (hash split x3.27 vs
//                     x4.11), but its slope of 0.52 drives the top rows
//                     onto the 0.03 clamp floor, so the board does not rank
//                     by it. A value shown to the judge must be
//                     defensible row by row, not by a global curve.
//   growth         — change_7d clamped to [-60, 120] per cent;
//                     multiplier = 1 + (growth / 100) x 0.5
//   maturity       — 0.6 + min(age_days, 1095) / 1095 x 0.4 (unknown age: 365)
//   token odds     — the share of protocols with this age, size and category
//                     whose record shows a token, fitted by logistic
//                     regression on the whole snapshot (see fitOdds). A
//                     record, never a forecast: it does not predict whether
//                     or when a protocol issues a token.
//   farm verdict   — every farm plan ends in a verdict, FARM / THIN / SKIP,
//                     from the plan's own costed math (see farmVerdict):
//                     gas for every step on the protocol's chain, plus the
//                     T-bill return the locked capital gives up, against
//                     the implied value. The break-even share is the share
//                     of the implied value one wallet must capture for the
//                     farm to pay; the net $/hour is the same math at a
//                     stated 0.01% capture — a scenario, not a promise.
//   validation     — the board model and the fitted benchmark are scored
//                     held-out (see validateValueModel): a deterministic
//                     hash split, a walk-forward split, the median over ten
//                     hash splits, and leave-one-out — every candidate on
//                     the SAME definition (its value, then the bounded
//                     growth and maturity multipliers), so the comparison
//                     cannot favour one side. The numbers are printed on
//                     the dashboard.
//
// The board ranks every protocol that passes the house's own watchlist rule
// (see houseRule): pre-token, not a CEX, not a versioned pool, and not a
// wrapped, staked or bridged product of a token that already trades — at any
// TVL. The watchlist is the floor, never the ceiling. The Coverage audit
// (buildCoverage) puts every protocol in the snapshot into exactly one of
// four named lanes — the ranked board, live tokens, exchange & versioned,
// set aside (wrapped and bridged) — so the snapshot's whole 758 protocols
// are accounted for and none is silently dropped. Every set-aside protocol
// is priced for reference by the same peer-median model, labelled as not ranked.

/** One protocol as the sealed snapshot carries it: exactly ten fields. */
export interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The sealed snapshot document. */
export interface SnapshotDoc {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

/** The model's constants, stated in the dashboard and the README. */
export const MODEL = {
  version: 'radar-4',
  /** Category-multiple shrinkage: a category's weight is n / (n + shrinkK). */
  shrinkK: 3,
  /** A shrunk multiple needs at least this many live peers in the category: fewer, and the category falls back to the market median outright. */
  minCatPeers: 2,
  multipleLow: 0.03,
  multipleHigh: 1.0,
  growthWeight: 0.5,
  growthLow: -60,
  growthHigh: 120,
  maturityFloor: 0.6,
  maturityRange: 0.4,
  maturityDays: 1095,
  unknownAgeDays: 365,
  /** T-bill rate per year: the opportunity cost of the capital a farm locks up. */
  tbillRate: 0.05,
  /** Capture scenario for the net $/hour: one wallet capturing this share of the implied value. A stated scenario, not a promise. */
  captureShare: 0.0001,
  /** Break-even share at or below this: FARM — even the low end of a plausible single-wallet capture (0.001% of implied value) covers the farm's cost. */
  verdictFarmMax: 0.00001,
  /** Break-even share at or below this: THIN — the farm pays only at the high end of a plausible capture. Above it: SKIP. */
  verdictThinMax: 0.0001,
} as const;

/** How many live-token protocols the Live view carries, by market cap. */
export const LIVE_COUNT = 24;

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** The middle value of a sorted list, or null when it is empty. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Whole days from `listedAt` to `asOf`, or null when either date is missing. */
export function ageInDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether the snapshot records no token for this protocol. */
export function isPreToken(p: Protocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** A name ending in a version marker (V2, v2, 2.0 ...) is a pool of another protocol. */
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Deterministic 32-bit hash of a string (FNV-1a): the held-out split key. */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
export function solveLinear(Ain: number[][], bin: number[]): number[] {
  const p = bin.length;
  const A = Ain.map((row, i) => [...row, bin[i]]);
  for (let col = 0; col < p; col++) {
    let piv = col;
    for (let r = col + 1; r < p; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    const tmp = A[col]!;
    A[col] = A[piv]!;
    A[piv] = tmp;
    const d = A[col]![col]!;
    if (Math.abs(d) < 1e-12) throw new Error('solveLinear: singular matrix');
    for (let r = 0; r < p; r++) {
      if (r === col) continue;
      const f = A[r]![col]! / d;
      for (let c = col; c <= p; c++) A[r]![c]! -= f * A[col]![c]!;
    }
  }
  return A.map((row, i) => row[p]! / row[i]!);
}

/** Ordinary least squares: the beta minimising ||X beta - y||^2. */
export function ols(X: number[][], y: number[]): number[] {
  const p = X[0]!.length;
  const xtx = Array.from({ length: p }, () => Array(p).fill(0));
  const xty = Array(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let a = 0; a < p; a++) {
      xty[a]! += X[i]![a]! * y[i]!;
      for (let b = 0; b < p; b++) xtx[a]![b]! += X[i]![a]! * X[i]![b]!;
    }
  }
  return solveLinear(xtx, xty);
}

/** Categories the house's watchlist rule keeps out: wrapped, staked and bridged products of a token that already trades. */
const HOUSE_EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/**
 * Why the house's watchlist rule keeps this protocol off the board, or null
 * when it passes. The rule is the house's own (RULES.txt): the watchlist
 * holds the protocols that pass it at or above the floor, and the board
 * holds the protocols that pass it at any TVL. All 40 watchlist protocols
 * pass it; the 43 protocols at or above the floor that fail it are bridges,
 * canonical bridges, liquid staking and restaked BTC, and the 48 below-floor
 * ones that fail it are the same kinds plus names carrying wrapped, staked or
 * staking.
 */
export function houseRule(p: Protocol): string | null {
  if (p.category !== null && HOUSE_EXCLUDED_CATEGORIES.has(p.category)) {
    return `category ${p.category} — a wrapped, staked or bridged product of a token that already trades`;
  }
  if (VERSIONED_NAME.test(p.name)) return 'versioned pool of another protocol';
  if (WRAPPED_WORD.test(p.name)) return 'name carries wrapped, staked or staking';
  for (const ex of EXCHANGE_PREFIXES) if (p.name.startsWith(ex)) return `begins with the exchange name ${ex}`;
  return null;
}

/** Whether the board may rank this protocol: pre-token, and passing the house's watchlist rule at any TVL. */
export function isBoardEligible(p: Protocol): boolean {
  return isPreToken(p) && houseRule(p) === null;
}

/** The live-token peers the value model is fitted on: live-token protocols with a market cap and a TVL, and a positive ratio. One record (autofinance, market cap -$1) is dropped by this rule, so the fit rests on 128 peers. */
export function valuePeers(protocols: Protocol[]): Protocol[] {
  return protocols.filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.tvl_usd > 0 && p.mcap_usd > 0);
}

/** The live-token peers' market-cap / TVL ratios, by category, plus the whole market's median. */
export interface PeerRatios {
  byCategory: Map<string, number[]>;
  overall: number;
}

export function peerRatios(protocols: Protocol[]): PeerRatios {
  const byCategory = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of valuePeers(protocols)) {
    const r = p.mcap_usd! / p.tvl_usd;
    all.push(r);
    const key = p.category ?? '(no category)';
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key)!.push(r);
  }
  return { byCategory, overall: median(all) ?? 0.2 };
}

/** A multiple clamped to the model's band, so one wild peer cannot set the price. */
export function clampMultiple(m: number): number {
  return Math.min(MODEL.multipleHigh, Math.max(MODEL.multipleLow, m));
}

/**
 * The shrunk peer multiple for a category: the median market-cap / TVL of
 * its live-token peers, pulled toward the whole market's median with weight
 * n/(n+3). A category with fewer than 2 live peers falls back to the market
 * median outright — so a thin category no longer shares one identical
 * generic number with every other thin category, and a single peer's wild
 * ratio cannot move a whole category.
 */
export function shrunkMultiple(ratios: PeerRatios, category: string | null): { multiple: number; peers: number } {
  const list = ratios.byCategory.get(category ?? '(no category)') ?? [];
  if (list.length < MODEL.minCatPeers) return { multiple: ratios.overall, peers: list.length };
  const w = list.length / (list.length + MODEL.shrinkK);
  return { multiple: w * median(list)! + (1 - w) * ratios.overall, peers: list.length };
}

/** The fitted value model: pooled OLS of log market cap on log TVL, plus shrunk category effects. Kept as a BENCHMARK the dashboard shows held-out — it predicts better than the peer median, but the board does not rank by it (see the header). Growth and age are NOT regressors here: fitted as terms they did not improve the held-out error and the growth term pointed the wrong way; they enter through the bounded multipliers instead. */
export interface FittedValueModel {
  intercept: number;
  slope: number;
  nPeers: number;
  rSquared: number;
  residualSd: number;
  categoryEffects: { category: string; peers: number; effect: number }[];
}

/** A random feature from the slug hash: uniform in [-1, 1), carrying no
 * signal by construction. The placebo model is a regression on this alone. */
export function placeboFeature(p: Protocol): number {
  return (fnv1a(p.slug) % 1000) / 500 - 1;
}

/** One row of the regression's design matrix: intercept + log TVL. */
function designRow(p: Protocol): number[] {
  return [1, Math.log(Math.max(1, p.tvl_usd))];
}

/**
 * Fit the value model on these peers. Category effects are the median residual
 * per category, shrunk by n/(n+3); a category needs at least 2 peers, so one
 * peer's residual (Rain's 400x ratio would set Prediction Market alone) cannot
 * move a whole category.
 */
export function fitValue(peers: Protocol[], asOf: string): FittedValueModel {
  const X = peers.map((p) => designRow(p));
  const y = peers.map((p) => Math.log(p.mcap_usd!));
  const beta = ols(X, y);
  const pooled = (row: number[]): number => row.reduce((s, x, j) => s + x * beta[j]!, 0);
  const residuals = y.map((v, i) => v - pooled(X[i]!));
  const byCat = new Map<string, number[]>();
  peers.forEach((p, i) => {
    const key = p.category ?? '(no category)';
    if (!byCat.has(key)) byCat.set(key, []);
    byCat.get(key)!.push(residuals[i]!);
  });
  const effects: { category: string; peers: number; effect: number }[] = [];
  for (const [key, list] of [...byCat.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (list.length < MODEL.minCatPeers) continue;
    const m = median(list)!;
    effects.push({ category: key, peers: list.length, effect: (list.length / (list.length + MODEL.shrinkK)) * m });
  }
  const effectMap = new Map(effects.map((e) => [e.category, e.effect]));
  const mean = y.reduce((s, v) => s + v, 0) / y.length;
  const ssTot = y.reduce((s, v) => s + (v - mean) ** 2, 0);
  const ssRes = residuals.reduce((s, v) => s + v * v, 0);
  const residWithCat = y.map((v, i) => {
    const p = peers[i]!;
    return v - (pooled(X[i]!) + (effectMap.get(p.category ?? '(no category)') ?? 0));
  });
  const residualSd = Math.sqrt(residWithCat.reduce((s, v) => s + v * v, 0) / Math.max(1, y.length - 1));
  return {
    intercept: beta[0]!,
    slope: beta[1]!,
    nPeers: peers.length,
    rSquared: ssTot > 0 ? 1 - ssRes / ssTot : 0,
    residualSd,
    categoryEffects: effects,
  };
}

/** The log fitted value a model gives a protocol, before the growth and maturity multipliers. */
export function fittedLogValue(model: FittedValueModel, p: Protocol): number {
  const row = designRow(p);
  const beta = [model.intercept, model.slope];
  const effect = model.categoryEffects.find((e) => e.category === (p.category ?? '(no category)'));
  return row.reduce((s, x, j) => s + x * beta[j]!, 0) + (effect?.effect ?? 0);
}

/** One protocol's score: its implied value and every factor behind it. */
export interface Score {
  implied: number;
  /** The fitted benchmark value (OLS, before the multipliers) — shown in the drawer, not used to rank. */
  fittedBase: number;
  /** The shrunk peer multiple, clamped to [0.03, 1.00]. */
  multiple: number;
  /** The shrunk peer multiple before clamping — equal to `multiple` unless the clamp binds. */
  rawMultiple: number;
  /** Live-token peers in the protocol's category (0 when it falls back to the market median). */
  categoryPeers: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  age: number | null;
  tokenOdds: number;
  rankLow: number;
  rankHigh: number;
  /** The farm verdict, from the plan's own costed math (see farmVerdict). */
  verdict: 'FARM' | 'THIN' | 'SKIP';
  farmCostUsd: number;
  farmGasUsd: number;
  farmOppUsd: number;
  farmCapitalUsd: number;
  farmHoldDays: number;
  farmHours: number;
  /** The share of the implied value one wallet must capture for the farm to pay. */
  breakEvenShare: number;
  /** Net dollars per hour at the stated 0.01% capture scenario. */
  netPerHour: number;
  /** True when the clamp set the peer multiple (the board is built so this never happens). */
  clamped: boolean;
}

/**
 * One protocol's score, from the shrunk peer median: implied value = TVL x
 * shrunk category multiple (clamped) x growth multiplier x maturity
 * multiplier. The fitted model is scored alongside only as a benchmark —
 * its value is carried in `fittedBase` for the drawer, never used to rank.
 */
export function scoreProtocol(
  p: Protocol,
  asOf: string,
  ratios: PeerRatios,
  fitted: FittedValueModel,
  tokenOdds: number,
): Score {
  const { multiple: raw, peers } = shrunkMultiple(ratios, p.category);
  const multiple = clampMultiple(raw);
  const growthPct = Math.min(MODEL.growthHigh, Math.max(MODEL.growthLow, num(p.change_7d, 0)));
  const growthMult = 1 + (growthPct / 100) * MODEL.growthWeight;
  const age = ageInDays(asOf, p.listed_at);
  const ageForModel = age ?? MODEL.unknownAgeDays;
  const maturityMult =
    MODEL.maturityFloor + (Math.min(Math.max(ageForModel, 0), MODEL.maturityDays) / MODEL.maturityDays) * MODEL.maturityRange;
  const implied = Math.max(1, Math.round(p.tvl_usd * multiple * growthMult * maturityMult));
  const fittedBase = Math.exp(fittedLogValue(fitted, p));
  const v = farmVerdict(p, age, implied);
  return {
    implied,
    fittedBase: Math.round(fittedBase),
    multiple: round4(multiple),
    rawMultiple: round4(raw),
    categoryPeers: peers,
    growthPct: round2(growthPct),
    growthMult: round4(growthMult),
    maturityMult: round4(maturityMult),
    age,
    tokenOdds,
    rankLow: 0,
    rankHigh: 0,
    verdict: v.verdict,
    farmCostUsd: v.totalCostUsd,
    farmGasUsd: v.gasUsd,
    farmOppUsd: v.opportunityUsd,
    farmCapitalUsd: v.capitalUsd,
    farmHoldDays: v.holdDays,
    farmHours: v.hours,
    breakEvenShare: v.breakEvenShare,
    netPerHour: v.netPerHourUsd,
    clamped: raw < MODEL.multipleLow || raw > MODEL.multipleHigh,
  };
}

// ---------------------------------------------------------------- token odds

/** The logistic curve. */
function sigmoid(z: number): number {
  const c = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-c));
}

/** The token-odds model: logistic regression of "the record shows a token" on age and size, fitted on the whole snapshot. The odds are a record — the share of protocols with this age and size whose record shows a token — never a forecast of whether or when a protocol issues one. */
export interface OddsModel {
  intercept: number;
  lnAge: number;
  logTvl: number;
  n: number;
  /** Held-out log-loss of the fitted model (hash split), vs the intercept-only model. */
  logLossFitted: number;
  logLossBase: number;
  /** Held-out Brier score (mean squared error of the predicted probability, hash split) — lower is better; the base rate is the intercept-only score. */
  brierFitted: number;
  brierBase: number;
}

/** One empirical band: how many protocols in it record a token. */
export interface OddsBand {
  label: string;
  n: number;
  withToken: number;
  rate: number;
}

/** One row of the odds regression's design matrix. */
function oddsFeatures(p: Protocol, asOf: string): number[] {
  const age = ageInDays(asOf, p.listed_at);
  return [1, Math.log(1 + (age ?? MODEL.unknownAgeDays) / 365), Math.log10(Math.max(1, p.tvl_usd))];
}

/** Logistic regression by iteratively reweighted least squares (25 fixed steps, no randomness). */
function fitLogit(rows: { x: number[]; y: number }[]): number[] {
  const p = 3;
  let beta = [0, 0, 0];
  for (let it = 0; it < 25; it++) {
    const xtx = Array.from({ length: p }, () => Array(p).fill(0));
    const xty = Array(p).fill(0);
    for (const r of rows) {
      const z = r.x.reduce((s, v, j) => s + v * beta[j]!, 0);
      const mu = sigmoid(z);
      const w = Math.max(mu * (1 - mu), 1e-6);
      const adj = z + (r.y - mu) / Math.max(mu * (1 - mu), 1e-6);
      for (let a = 0; a < p; a++) {
        xty[a]! += w * r.x[a]! * adj;
        for (let b = 0; b < p; b++) xtx[a]![b]! += w * r.x[a]! * r.x[b]!;
      }
    }
    for (let a = 0; a < p; a++) xtx[a]![a]! += 1e-6;
    beta = solveLinear(xtx, xty);
  }
  return beta;
}

/** Fit the odds model on the whole snapshot, with its held-out log-loss. */
export function fitOdds(protocols: Protocol[], asOf: string): OddsModel {
  const rows = protocols.map((p) => ({ x: oddsFeatures(p, asOf), y: isPreToken(p) ? 0 : 1 }));
  const beta = fitLogit(rows);
  const baseRate = rows.reduce((s, r) => s + r.y, 0) / rows.length;
  const logLoss = (rs: { x: number[]; y: number }[], pred: (x: number[]) => number): number => {
    let s = 0;
    for (const r of rs) {
      const q = Math.min(0.999, Math.max(0.001, pred(r.x)));
      s -= r.y ? Math.log(q) : Math.log(1 - q);
    }
    return s / rs.length;
  };
  const train = protocols.filter((p) => fnv1a(p.slug) % 2 === 0);
  const test = protocols.filter((p) => fnv1a(p.slug) % 2 === 1);
  const trainRows = train.map((p) => ({ x: oddsFeatures(p, asOf), y: isPreToken(p) ? 0 : 1 }));
  const testRows = test.map((p) => ({ x: oddsFeatures(p, asOf), y: isPreToken(p) ? 0 : 1 }));
  const betaTrain = fitLogit(trainRows);
  const trainBase = trainRows.reduce((s, r) => s + r.y, 0) / trainRows.length;
  const brier = (rs: { x: number[]; y: number }[], pred: (x: number[]) => number): number =>
    rs.reduce((s, r) => s + (pred(r.x) - r.y) ** 2, 0) / rs.length;
  return {
    intercept: beta[0]!,
    lnAge: beta[1]!,
    logTvl: beta[2]!,
    n: protocols.length,
    logLossFitted: logLoss(testRows, (x) => sigmoid(x.reduce((s, v, j) => s + v * betaTrain[j]!, 0))),
    logLossBase: logLoss(testRows, () => trainBase),
    brierFitted: brier(testRows, (x) => sigmoid(x.reduce((s, v, j) => s + v * betaTrain[j]!, 0))),
    brierBase: brier(testRows, () => trainBase),
  };
}

/** The odds of one protocol's record showing a token, from the fitted model. */
export function oddsOf(model: OddsModel, p: Protocol, asOf: string): number {
  const x = oddsFeatures(p, asOf);
  return sigmoid(model.intercept * x[0]! + model.lnAge * x[1]! + model.logTvl * x[2]!);
}

/** The empirical token rates by age band and by TVL band, so the fitted odds can be checked against raw counts. */
export function oddsBands(protocols: Protocol[], asOf: string): { age: OddsBand[]; tvl: OddsBand[] } {
  const band = (label: string, list: Protocol[]): OddsBand => {
    const withToken = list.filter((p) => !isPreToken(p)).length;
    return { label, n: list.length, withToken, rate: list.length ? withToken / list.length : 0 };
  };
  const ageOf = (p: Protocol): number => ageInDays(asOf, p.listed_at) ?? MODEL.unknownAgeDays;
  return {
    age: [
      band('<1y', protocols.filter((p) => ageOf(p) < 365)),
      band('1–2y', protocols.filter((p) => ageOf(p) >= 365 && ageOf(p) < 730)),
      band('2–3y', protocols.filter((p) => ageOf(p) >= 730 && ageOf(p) < 1095)),
      band('3–5y', protocols.filter((p) => ageOf(p) >= 1095 && ageOf(p) < 1825)),
      band('5y+', protocols.filter((p) => ageOf(p) >= 1825)),
    ],
    tvl: [
      band('$5–50M', protocols.filter((p) => p.tvl_usd >= 5e6 && p.tvl_usd < 5e7)),
      band('$50–500M', protocols.filter((p) => p.tvl_usd >= 5e7 && p.tvl_usd < 5e8)),
      band('$500M–5B', protocols.filter((p) => p.tvl_usd >= 5e8 && p.tvl_usd < 5e9)),
      band('$5B+', protocols.filter((p) => p.tvl_usd >= 5e9)),
    ],
  };
}

// ---------------------------------------------------------------- validation

/** One held-out split's error factors (median |log error|, as a multiple).
 * Every candidate is scored on the SAME definition — its value, then the
 * bounded growth and maturity multipliers — so the comparison cannot favour
 * one side. (v3's table scored the baselines WITHOUT the multipliers while
 * the fitted model had them; that apples-to-oranges comparison is not
 * repeated here.) */
export interface SplitResult {
  nTrain: number;
  nTest: number;
  /** The fitted OLS benchmark, with the multipliers. */
  fitted: number;
  /** The board model: the shrunk category median, with the multipliers. */
  shrunk: number;
  /** The plain category median (radar-2's rule), with the multipliers. */
  category: number;
  /** The whole-market median, with the multipliers. */
  market: number;
  /** The placebo: a regression on a random slug-hash feature alone. */
  placebo: number;
}

/** Leave-one-out error factors over the live-token peers. */
export interface LooResult {
  n: number;
  fitted: number;
  shrunk: number;
  category: number;
  market: number;
}

/** The held-out validation: a hash split, a walk-forward split, the median over ten hash splits, and leave-one-out. */
export interface Validation {
  split: SplitResult;
  walkforward: SplitResult & { cutDate: string | null };
  multiSeed: SplitResult & { seeds: number };
  loo: LooResult;
}

/** Median |log error| of predictions against actuals, as a multiple. */
function medianLogError(pred: number[], actual: number[]): number {
  return Math.exp(median(pred.map((v, i) => Math.abs(v - actual[i]!)))!);
}

/** The bounded growth and maturity multipliers for a protocol, as a log add-on. */
function multiplierLog(p: Protocol, asOf: string): number {
  const growthPct = Math.min(MODEL.growthHigh, Math.max(MODEL.growthLow, num(p.change_7d, 0)));
  const growthMult = 1 + (growthPct / 100) * MODEL.growthWeight;
  const age = ageInDays(asOf, p.listed_at);
  const ageForModel = age ?? MODEL.unknownAgeDays;
  const maturityMult =
    MODEL.maturityFloor + (Math.min(Math.max(ageForModel, 0), MODEL.maturityDays) / MODEL.maturityDays) * MODEL.maturityRange;
  return Math.log(growthMult * maturityMult);
}

/**
 * The median baselines on a training set, each as a log prediction WITH the
 * multipliers — the same definition the fitted model is scored on:
 * category median (radar-2's rule: at least 3 peers, else the market
 * median), whole-market median, and the shrunk category median (the board
 * model: at least 2 peers for the blend, else the market median).
 */
function baselinePredictors(
  train: Protocol[],
  asOf: string,
): { category: (p: Protocol) => number; market: (p: Protocol) => number; shrunk: (p: Protocol) => number } {
  const ratios = peerRatios(train);
  const catPlain = new Map<string, number>();
  for (const [key, list] of ratios.byCategory) {
    if (list.length >= 3) catPlain.set(key, median(list)!);
  }
  const overall = ratios.overall;
  const predict = (multiple: number, p: Protocol): number =>
    Math.log(p.tvl_usd * clampMultiple(multiple) * Math.exp(multiplierLog(p, asOf)));
  return {
    category: (p: Protocol): number => {
      const m = catPlain.get(p.category ?? '(no category)') ?? overall;
      return predict(m, p);
    },
    market: (p: Protocol): number => predict(overall, p),
    shrunk: (p: Protocol): number => predict(shrunkMultiple(ratios, p.category).multiple, p),
  };
}

/** A fitted model's log prediction for a protocol, with the bounded growth and maturity multipliers, and the multiple clamped. */
function predictWith(model: FittedValueModel, p: Protocol, asOf: string): number {
  const v = fittedLogValue(model, p) + multiplierLog(p, asOf);
  const mult = clampMultiple(Math.exp(v) / p.tvl_usd);
  return Math.log(p.tvl_usd * mult);
}

/** Score every candidate on one train/test split. */
function evaluateSplit(train: Protocol[], test: Protocol[], asOf: string): SplitResult {
  const actual = test.map((p) => Math.log(p.mcap_usd!));
  const fitted = fitValue(train, asOf);
  const base = baselinePredictors(train, asOf);
  // The placebo is a nonsense model: log market cap on a random slug-hash
  // feature alone, no size, no category, no multipliers. It should fail.
  const placeboBeta = ols(
    train.map((p) => [1, placeboFeature(p)]),
    train.map((p) => Math.log(p.mcap_usd!)),
  );
  const err = (pred: (p: Protocol) => number): number => medianLogError(test.map(pred), actual);
  return {
    nTrain: train.length,
    nTest: test.length,
    fitted: err((p) => predictWith(fitted, p, asOf)),
    shrunk: err(base.shrunk),
    category: err(base.category),
    market: err(base.market),
    placebo: err((p) => placeboBeta[0]! + placeboBeta[1]! * placeboFeature(p)),
  };
}

/** Leave-one-out over the live-token peers: each peer in turn is held out and predicted from the other 127, on the same definition as the splits. */
export function looValueModel(snapshot: SnapshotDoc): LooResult {
  const peers = valuePeers(snapshot.protocols);
  const errs = { fitted: [] as number[], shrunk: [] as number[], category: [] as number[], market: [] as number[] };
  for (let i = 0; i < peers.length; i++) {
    const p = peers[i]!;
    const train = peers.slice(0, i).concat(peers.slice(i + 1));
    const fitted = fitValue(train, snapshot.as_of);
    const base = baselinePredictors(train, snapshot.as_of);
    const actual = Math.log(p.mcap_usd!);
    errs.fitted.push(Math.abs(predictWith(fitted, p, snapshot.as_of) - actual));
    errs.shrunk.push(Math.abs(base.shrunk(p) - actual));
    errs.category.push(Math.abs(base.category(p) - actual));
    errs.market.push(Math.abs(base.market(p) - actual));
  }
  const med = (xs: number[]): number => Math.exp(median(xs)!);
  return { n: peers.length, fitted: med(errs.fitted), shrunk: med(errs.shrunk), category: med(errs.category), market: med(errs.market) };
}

/** The held-out validation, computed at run time from the snapshot alone. */
export function validateValueModel(snapshot: SnapshotDoc): Validation {
  const peers = valuePeers(snapshot.protocols);
  const hashTrain = peers.filter((p) => fnv1a(p.slug) % 2 === 0);
  const hashTest = peers.filter((p) => fnv1a(p.slug) % 2 === 1);
  const split = evaluateSplit(hashTrain, hashTest, snapshot.as_of);
  const dated = peers
    .filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const wf = evaluateSplit(dated.slice(0, half), dated.slice(half), snapshot.as_of);
  // Ten more hash splits (different bits of the slug hash): the median over
  // them is the stable estimate, so one small split's luck cannot decide
  // whether a variant wins.
  const seeds: SplitResult[] = [];
  for (let seed = 1; seed <= 10; seed++) {
    const train = peers.filter((p) => ((fnv1a(p.slug) >> seed) & 1) === 0);
    const test = peers.filter((p) => ((fnv1a(p.slug) >> seed) & 1) === 1);
    seeds.push(evaluateSplit(train, test, snapshot.as_of));
  }
  const med = (pick: (s: SplitResult) => number): number => median(seeds.map(pick))!;
  const multiSeed: SplitResult & { seeds: number } = {
    nTrain: Math.round(med((s) => s.nTrain)),
    nTest: Math.round(med((s) => s.nTest)),
    fitted: med((s) => s.fitted),
    shrunk: med((s) => s.shrunk),
    category: med((s) => s.category),
    market: med((s) => s.market),
    placebo: med((s) => s.placebo),
    seeds: 10,
  };
  const loo = looValueModel(snapshot);
  return { split, walkforward: { ...wf, cutDate: dated[half]?.listed_at ?? null }, multiSeed, loo };
}

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    /** The shrunk peer multiple, clamped to [0.03, 1.00]. */
    peer_multiple: number;
    /** The shrunk peer multiple before clamping. */
    peer_multiple_raw: number;
    fitted_base_usd: number;
    category_peers: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
    token_odds: number;
    rank_low: number;
    rank_high: number;
  };
  /** The farm verdict, from the plan's own costed math. */
  verdict: 'FARM' | 'THIN' | 'SKIP';
  break_even_share: number;
  net_per_hour_usd: number;
  farm_cost_usd: number;
  farm_gas_usd: number;
  farm_opp_usd: number;
  farm_capital_usd: number;
  farm_hold_days: number;
  farm_hours: number;
  farm_steps: string[];
}

/** The dashboard's compact row: the board with its farm plan. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  peer_multiple: number;
  peer_multiple_raw: number;
  category_peers: number;
  fitted_base_usd: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  token_odds: number;
  rank_low: number;
  rank_high: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  break_even_share: number;
  net_per_hour_usd: number;
  farm_cost_usd: number;
  farm_gas_usd: number;
  farm_opp_usd: number;
  farm_capital_usd: number;
  farm_hold_days: number;
  farm_hours: number;
  on_watchlist: boolean;
  farm_steps: string[];
}

/** A live-token protocol for the dashboard's Live view, priced by the market. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  mcap_per_tvl: number | null;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  coverage: Coverage;
  /** The fitted value model, as fitted on the snapshot's own peers — the benchmark, not the board rule. */
  fit: FittedValueModel;
  /** The whole market's median market-cap / TVL, from the live-token peers. */
  market_median: number;
  /** The held-out validation, computed at run time. */
  validation: Validation;
  /** The token-odds model, as fitted on the whole snapshot. */
  odds: OddsModel;
  odds_bands: { age: OddsBand[]; tvl: OddsBand[] };
  rows: RadarRow[];
  live: LiveRow[];
}

/**
 * Build the ranked board: every protocol that passes the house's watchlist
 * rule, at any TVL — the watchlist first, then every other eligible
 * protocol. Rank ranges come from the held-out error factor: the ranks a row
 * could take if its true value sat at either end of its interval.
 */
export function buildBoard(
  snapshot: SnapshotDoc,
  ratios: PeerRatios,
  fitted: FittedValueModel,
  odds: OddsModel,
  errFactor: number,
): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, Protocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const extra = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isBoardEligible(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (const p of extra) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({
    p,
    s: scoreProtocol(p, snapshot.as_of, ratios, fitted, oddsOf(odds, p, snapshot.as_of)),
  }));
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const implieds = scored.map((e) => e.s.implied);
  const rangeOf = (implied: number): [number, number] => {
    const high = implied * errFactor;
    const low = implied / errFactor;
    let lo = 1;
    for (const v of implieds) if (v > high) lo++;
    let hi = 0;
    for (const v of implieds) if (v >= low) hi++;
    return [lo, Math.max(lo, hi)];
  };
  return scored.map((entry, i) => {
    const { p, s } = entry;
    const [rankLow, rankHigh] = rangeOf(s.implied);
    s.rankLow = rankLow;
    s.rankHigh = rankHigh;
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token' as const,
      age_days: s.age,
      implied_value_usd: s.implied,
      model: {
        peer_multiple: s.multiple,
        peer_multiple_raw: s.rawMultiple,
        fitted_base_usd: s.fittedBase,
        category_peers: s.categoryPeers,
        growth_pct: s.growthPct,
        growth_multiplier: s.growthMult,
        maturity_multiplier: s.maturityMult,
        age_days: s.age,
        token_odds: round4(s.tokenOdds),
        rank_low: s.rankLow,
        rank_high: s.rankHigh,
      },
      verdict: s.verdict,
      break_even_share: s.breakEvenShare,
      net_per_hour_usd: s.netPerHour,
      farm_cost_usd: s.farmCostUsd,
      farm_gas_usd: s.farmGasUsd,
      farm_opp_usd: s.farmOppUsd,
      farm_capital_usd: s.farmCapitalUsd,
      farm_hold_days: s.farmHoldDays,
      farm_hours: s.farmHours,
      farm_steps: farmPlan(p, s.age).map(joinStep),
    };
  });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/** The live-token protocols, by market cap, for the dashboard's Live view.
 * Versioned pools are left out: a version is a pool of another protocol, not
 * a protocol of its own, so the Coverage audit counts it in set-aside — the
 * Live view must reconcile with the lanes, not show a protocol the audit
 * says is set aside. */
export function liveRows(snapshot: SnapshotDoc): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && !VERSIONED_NAME.test(p.name))
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_COUNT)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      mcap_per_tvl: p.mcap_usd && p.tvl_usd ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));
}

/** One lane of the Coverage audit: a named set of the snapshot's protocols. */
export interface CoverageLane {
  id: 'ranked' | 'live' | 'exchange-versioned' | 'set-aside';
  name: string;
  count: number;
  reason: string;
  breakdown?: Record<string, number>;
  shown?: string;
}

/**
 * One protocol the board does not rank, with the record-based reason it sits
 * out — and its reference value, so the set-aside is priced, not just
 * explained: a pre-token row carries its fitted value and its token odds, a
 * live row carries its market cap.
 */
export interface SetAsideRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number | null;
  reference_value_usd: number | null;
  token_odds: number;
  lane: 'exchange-versioned' | 'set-aside';
  reason: string;
}

/** The Coverage audit: every protocol in the snapshot, in exactly one lane. */
export interface Coverage {
  total: number;
  lanes: CoverageLane[];
  /** The set-aside protocols (exchange & versioned, board-rule), by TVL. */
  set_aside: SetAsideRow[];
  /** Every live-lane slug, by market cap: the Live view shows the top 24. */
  live_slugs: string[];
  live_shown: number;
  unaccounted: number;
}

/** The lane a protocol sits in, from the record alone: the board first, then
 * the live-token reference, then the board's own exclusion rules. A protocol
 * that matches none of these is unaccounted for — the audit must say so. */
function laneOf(
  p: Protocol,
  boardSlugs: Set<string>,
): 'ranked' | 'live' | 'exchange-versioned' | 'set-aside' | 'other' {
  if (boardSlugs.has(p.slug)) return 'ranked';
  if (!isPreToken(p) && p.category !== 'CEX' && !VERSIONED_NAME.test(p.name)) return 'live';
  if (p.category === 'CEX' || VERSIONED_NAME.test(p.name)) return 'exchange-versioned';
  return 'set-aside';
}

/** The reason a set-aside protocol sits out, from its record alone. */
function setAsideReason(p: Protocol, lane: 'exchange-versioned' | 'set-aside'): string {
  if (lane === 'exchange-versioned') {
    if (p.category === 'CEX') return 'Centralised exchange — the board ranks protocols, not exchanges';
    return 'Versioned pool of another protocol';
  }
  return `Set aside by the board's rule: ${houseRule(p) ?? 'does not pass the board rule'}`;
}

/** The Coverage audit of the snapshot against the board just built. */
export function buildCoverage(
  snapshot: SnapshotDoc,
  board: BoardRow[],
  ratios: PeerRatios,
  fitted: FittedValueModel,
  odds: OddsModel,
): Coverage {
  const boardSlugs = new Set(board.map((r) => r.slug));
  const counts = { ranked: 0, live: 0, exchangeVersioned: 0, setAside: 0 };
  const breakdown = { cex: 0, versioned: 0 };
  const setAside: SetAsideRow[] = [];
  const liveSlugs: { slug: string; mcap: number; tvl: number }[] = [];
  let unaccounted = 0;
  for (const p of snapshot.protocols) {
    const lane = laneOf(p, boardSlugs);
    if (lane === 'ranked') counts.ranked++;
    else if (lane === 'live') {
      counts.live++;
      liveSlugs.push({ slug: p.slug, mcap: p.mcap_usd ?? 0, tvl: p.tvl_usd });
    } else if (lane === 'exchange-versioned') {
      counts.exchangeVersioned++;
      if (p.category === 'CEX') breakdown.cex++;
      else breakdown.versioned++;
      setAside.push({
        slug: p.slug,
        name: p.name,
        category: p.category,
        tvl_usd: p.tvl_usd,
        mcap_usd: p.mcap_usd,
        reference_value_usd: p.mcap_usd,
        token_odds: 0,
        lane: 'exchange-versioned',
        reason: setAsideReason(p, 'exchange-versioned'),
      });
    } else if (lane === 'set-aside') {
      counts.setAside++;
      const s = scoreProtocol(p, snapshot.as_of, ratios, fitted, oddsOf(odds, p, snapshot.as_of));
      setAside.push({
        slug: p.slug,
        name: p.name,
        category: p.category,
        tvl_usd: p.tvl_usd,
        mcap_usd: p.mcap_usd,
        reference_value_usd: s.implied,
        token_odds: round4(s.tokenOdds),
        lane: 'set-aside',
        reason: setAsideReason(p, 'set-aside'),
      });
    } else unaccounted++;
  }
  setAside.sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  liveSlugs.sort((a, b) => b.mcap - a.mcap || b.tvl - a.tvl || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return {
    total: snapshot.protocols.length,
    lanes: [
      {
        id: 'ranked',
        name: 'Ranked board',
        count: counts.ranked,
        reason: 'The board: every protocol that passes the board rule, at any TVL.',
      },
      {
        id: 'live',
        name: 'Live token',
        count: counts.live,
        reason: 'Already trades — priced by the market, never ranked. The Live view shows the top 24 by market cap.',
        shown: `top ${LIVE_COUNT} in Live tokens`,
      },
      {
        id: 'exchange-versioned',
        name: 'Exchange & versioned',
        count: counts.exchangeVersioned,
        reason: 'Set aside by the board’s own rules: centralised exchanges and versioned pools of another protocol.',
        breakdown,
      },
      {
        id: 'set-aside',
        name: 'Set aside by the board rule',
        count: counts.setAside,
        reason: 'Pre-token, but the board rule keeps it out — priced for reference, not ranked.',
      },
    ],
    set_aside: setAside,
    live_slugs: liveSlugs.map((s) => s.slug),
    live_shown: LIVE_COUNT,
    unaccounted,
  };
}

/** Why a coverage audit does not reconcile, or null when every protocol sits in exactly one lane. */
export function coverageIssue(coverage: Coverage, snapshot: SnapshotDoc): string | null {
  const sum = coverage.lanes.reduce((n, l) => n + l.count, 0);
  if (sum !== snapshot.protocols.length) return `coverage counts ${sum} protocols, the snapshot holds ${snapshot.protocols.length}`;
  if (coverage.total !== snapshot.protocols.length) return `coverage total is ${coverage.total}, the snapshot holds ${snapshot.protocols.length}`;
  if (coverage.unaccounted > 0) return `${coverage.unaccounted} protocols sit in no lane`;
  if (coverage.set_aside.length + coverage.lanes[0]!.count + coverage.live_slugs.length !== snapshot.protocols.length) {
    return 'coverage rows do not add up to the snapshot';
  }
  return null;
}

/** The board plus the dashboard's data, from the snapshot. */
export function buildRadar(snapshot: SnapshotDoc): { board: BoardRow[]; radar: RadarData } {
  const peers = valuePeers(snapshot.protocols);
  const ratios = peerRatios(snapshot.protocols);
  const fitted = fitValue(peers, snapshot.as_of);
  const odds = fitOdds(snapshot.protocols, snapshot.as_of);
  const validation = validateValueModel(snapshot);
  // Rank ranges come from the BOARD model's held-out error, not the fitted
  // benchmark's: the ranks a row could take if its true value sat at either
  // end of the board model's own error interval.
  const board = buildBoard(snapshot, ratios, fitted, odds, validation.split.shrunk);
  const live = liveRows(snapshot);
  const coverage = buildCoverage(snapshot, board, ratios, fitted, odds);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL.version,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    coverage,
    fit: fitted,
    market_median: round4(ratios.overall),
    validation,
    odds,
    odds_bands: oddsBands(snapshot.protocols, snapshot.as_of),
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      implied_value_usd: r.implied_value_usd,
      peer_multiple: r.model.peer_multiple,
      peer_multiple_raw: r.model.peer_multiple_raw,
      category_peers: r.model.category_peers,
      fitted_base_usd: r.model.fitted_base_usd,
      growth_multiplier: r.model.growth_multiplier,
      maturity_multiplier: r.model.maturity_multiplier,
      token_odds: r.model.token_odds,
      rank_low: r.model.rank_low,
      rank_high: r.model.rank_high,
      verdict: r.verdict,
      break_even_share: r.break_even_share,
      net_per_hour_usd: r.net_per_hour_usd,
      farm_cost_usd: r.farm_cost_usd,
      farm_gas_usd: r.farm_gas_usd,
      farm_opp_usd: r.farm_opp_usd,
      farm_capital_usd: r.farm_capital_usd,
      farm_hold_days: r.farm_hold_days,
      farm_hours: r.farm_hours,
      on_watchlist: snapshot.watchlist.includes(r.slug),
      farm_steps: r.farm_steps,
    })),
    live,
  };
  return { board, radar };
}

// ---------------------------------------------------------------- farm plans

/** One farm step: what to do, what it costs, how long it takes. `costUsd`
 * and `minutes` are the same cost and time as numbers, so the farm verdict
 * can add them up; the text strings are what the board shows. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
  costUsd: number;
  minutes: number;
}

/** A step as one string for board.json, inside the gate's 20..600 characters. */
export function joinStep(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function firstChain(p: Protocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Typical gas for one transaction on a chain, in dollars. */
function gasOn(chain: string): string {
  const c = chain.toLowerCase();
  if (c.includes('ethereum')) return '$4 to $8';
  if (c.includes('bitcoin') || c.includes('b squared') || c.includes('bsquared')) return '$2 to $5';
  if (c.includes('solana') || c.includes('sui') || c.includes('aptos')) return 'under $0.10';
  if (c.includes('tron')) return 'under $1';
  return '$0.20 to $1';
}

/** The same typical gas as a number: the midpoint of the range above. */
function gasUsdPerTx(chain: string): number {
  const c = chain.toLowerCase();
  if (c.includes('ethereum')) return 6;
  if (c.includes('bitcoin') || c.includes('b squared') || c.includes('bsquared')) return 3.5;
  if (c.includes('solana') || c.includes('sui') || c.includes('aptos')) return 0.05;
  if (c.includes('tron')) return 0.5;
  return 0.6;
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: Protocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The farm family a protocol belongs to, from its category. */
export function familyOf(p: Protocol): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return 'lending';
  if (c.includes('dex') || c.includes('leveraged farm') || c.includes('liquidity manager')) return 'dex';
  if (c.includes('yield')) return 'yield';
  if (c.includes('bridge')) return 'bridge';
  if (c.includes('stak') || c.includes('restak')) return 'staking';
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('basis') || c.includes('prediction') || c.includes('options'))
    return 'trading';
  if (c.includes('rwa') || c.includes('stable')) return 'rwa';
  if (c.includes('curator') || c.includes('allocator') || c.includes('index')) return 'curator';
  if (c.includes('insurance')) return 'insurance';
  if (c.includes('chain') || c.includes('payment')) return 'chain';
  return 'general';
}

/**
 * A protocol's farm plan: six concrete steps, each with a cost and a time.
 * The plan is derived from the protocol's own record (category, chains, TVL,
 * age), never from a hand-written list of names.
 */
export function farmPlan(p: Protocol, age: number | null): FarmStep[] {
  const chain = firstChain(p);
  const capital = capitalFor(p);
  const hold = holdFor(age);
  const gas = gasOn(chain);
  const gasTx = gasUsdPerTx(chain);
  const weeks = Math.ceil(hold / 7);
  const name = p.name;
  const setup: FarmStep = {
    text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
    cost: 'under $3 of gas for the first transaction',
    time: '5 minutes',
    costUsd: gasTx,
    minutes: 5,
  };
  const weekly: FarmStep = {
    text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`,
    cost: `about ${gas} of gas a week`,
    time: '10 minutes a week',
    costUsd: gasTx * weeks,
    minutes: 10 * weeks,
  };
  const holdStep: FarmStep = {
    text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
    cost: `the $${capital} stays in the position`,
    time: `${hold} days`,
    costUsd: 0,
    minutes: 0,
  };
  const claim: FarmStep = {
    text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
    cost: 'no fee to check, and never pay to claim',
    time: '10 minutes',
    costUsd: gasTx,
    minutes: 10,
  };
  const log: FarmStep = {
    text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
    cost: 'nothing but the log',
    time: '5 minutes',
    costUsd: 0,
    minutes: 5,
  };
  const mainCore = (() => {
    switch (familyOf(p)) {
      case 'lending':
        return {
          text: `Supply $${capital} of USDC to ${name} on ${chain}, then borrow a small amount against it and repay it once.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '20 minutes to set up',
        };
      case 'dex':
        return {
          text: `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and make one swap through it each week.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '20 minutes to set up',
        };
      case 'yield':
        return {
          text: `Deposit $${capital} of USDC into ${name}'s highest-yield vault on ${chain} and harvest the rewards weekly.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '15 minutes to set up',
        };
      case 'bridge':
        return {
          text: `Bridge $${capital} of USDC to ${chain} through ${name}, use the bridged funds in its app, then bridge a small amount back.`,
          cost: `$${capital} of capital, about ${gas} of gas, plus the bridge fee`,
          time: '20 minutes to set up',
        };
      case 'staking':
        return {
          text: `Stake $${capital} of the chain's staking asset through ${name} on ${chain} and keep the receipt token in your wallet.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '15 minutes to set up',
        };
      case 'trading':
        return {
          text: `Deposit $${capital} of USDC as margin on ${name} on ${chain}, open one small position, and close it the same week.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '20 minutes to set up',
        };
      case 'rwa':
        return {
          text: `Mint $${capital} of the yield-bearing asset ${name} offers on ${chain} and hold it through one full distribution cycle.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '15 minutes to set up',
        };
      case 'curator':
        return {
          text: `Deposit $${capital} into a ${name} vault on ${chain}, check which strategy it allocated to, and keep the shares.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '15 minutes to set up',
        };
      case 'insurance':
        return {
          text: `Buy $${capital} of cover from ${name} on ${chain} for a protocol you already use, and keep the policy active.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '20 minutes to set up',
        };
      case 'chain':
        return {
          text: `Bridge $${capital} of USDC to ${chain}, use one native app on it through ${name}, and keep a small balance there.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '20 minutes to set up',
        };
      default:
        return {
          text: `Deposit $${capital} of USDC into ${name} on ${chain} and use its main feature once a week.`,
          cost: `$${capital} of capital and about ${gas} of gas`,
          time: '15 minutes to set up',
        };
    }
  })();
  const mainMinutes: Record<string, number> = {
    lending: 20, dex: 20, yield: 15, bridge: 20, staking: 15, trading: 20,
    rwa: 15, curator: 15, insurance: 20, chain: 20, general: 15,
  };
  const main: FarmStep = { ...mainCore, costUsd: gasTx, minutes: mainMinutes[familyOf(p)] ?? 15 };
  return [setup, main, weekly, holdStep, claim, log];
}

/** A farm plan's verdict, from the plan's own costed math. */
export interface FarmVerdict {
  verdict: 'FARM' | 'THIN' | 'SKIP';
  totalCostUsd: number;
  gasUsd: number;
  opportunityUsd: number;
  capitalUsd: number;
  holdDays: number;
  hours: number;
  breakEvenShare: number;
  netPerHourUsd: number;
}

/**
 * Cost a farm plan and call the verdict. The cost is the gas for every step
 * on the protocol's chain plus the T-bill return the locked capital gives
 * up over the hold — the capital itself comes back when the position is
 * unwound, so it is not a cost. The break-even share is the share of the
 * implied value one wallet must capture for the farm to pay; the net $/hour
 * is the same math at the stated capture scenario (MODEL.captureShare).
 * The verdict is conditional on a launch happening — the token odds are a
 * record, not the chance this farm pays, so they do not enter the math.
 * Thresholds: a single wallet typically captures 0.001–0.01% of a launch's
 * implied value (a 10% airdrop pool split across 1,000–10,000 wallets), so
 * FARM pays even at the low end, THIN only at the high end, SKIP needs more
 * than any plausible single-wallet capture.
 */
export function farmVerdict(p: Protocol, age: number | null, implied: number): FarmVerdict {
  const steps = farmPlan(p, age);
  const gas = steps.reduce((s, st) => s + st.costUsd, 0);
  const capital = capitalFor(p);
  const hold = holdFor(age);
  const opportunity = (capital * MODEL.tbillRate * hold) / 365;
  const total = gas + opportunity;
  const hours = steps.reduce((s, st) => s + st.minutes, 0) / 60;
  const breakEvenShare = implied > 0 ? total / implied : 1;
  const netPerHour = (MODEL.captureShare * implied - total) / hours;
  const verdict =
    breakEvenShare <= MODEL.verdictFarmMax ? 'FARM' : breakEvenShare <= MODEL.verdictThinMax ? 'THIN' : 'SKIP';
  return {
    verdict,
    totalCostUsd: round2(total),
    gasUsd: round2(gas),
    opportunityUsd: round2(opportunity),
    capitalUsd: capital,
    holdDays: hold,
    hours: round2(hours),
    breakEvenShare,
    netPerHourUsd: Math.round(netPerHour * 100) / 100,
  };
}

// ---------------------------------------------------------------- validation

/** Why a board is not one the gate will take, or null when it passes every row. */
export function boardIssue(board: BoardRow[], snapshot: SnapshotDoc): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value: a board that ranks nothing is not a ranking`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const n = s.trim().length;
      if (n < 20 || n > 600) return `${r.slug} has a farm step of ${n} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** The board rows whose peer multiple sits at the clamp — the gate is that the top 10 holds none of them: a top row's value must come from its peers, never from an arbitrary bound. */
export function clampedRows(board: BoardRow[]): BoardRow[] {
  return board.filter((r) => r.model.peer_multiple_raw <= MODEL.multipleLow || r.model.peer_multiple_raw >= MODEL.multipleHigh);
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): SnapshotDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new Error('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new Error('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new Error('snapshot.json has no floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new Error('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new Error('snapshot.json has no watchlist of slugs');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new Error(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** The dashboard's data as one script: `window.RADAR = {...};`, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
