// Token Radar — the dashboard. Renders window.RADAR (written by main.ts from
// the sealed snapshot): the ranked board, the live-token reference, and one
// detail view per protocol. No network, no fetch: the data is already here.

(function () {
  'use strict';
  var D = window.RADAR;
  if (!D || !Array.isArray(D.rows)) {
    document.getElementById('board').innerHTML = '<p class="empty">No radar data. Run main.ts first.</p>';
    return;
  }

  var $ = function (id) { return document.getElementById(id); };
  var rowsEl = $('rows'), liveRowsEl = $('live-rows'), countEl = $('count');

  function isWatch(r) { return r.on_watchlist === true; }

  /* ---------------------------------------------------------- formatting */

  function money(n) {
    if (n === null || n === undefined) return '—';
    var abs = Math.abs(n);
    if (abs >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function moneyFull(n) {
    if (n === null || n === undefined) return '—';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  }
  /** A share (0..1) as a percentage, with no sign: token odds are a probability, not a change. */
  function share(v) {
    if (v === null || v === undefined) return '—';
    return (v * 100).toFixed(1) + '%';
  }
  /** A break-even share (a tiny fraction) as a percentage with enough precision to show it: 0.00000% would read as zero. */
  function sharePct(x) {
    if (x === null || x === undefined) return '—';
    var p = x * 100;
    if (p >= 0.1) return p.toFixed(2) + '%';
    if (p >= 0.001) return p.toFixed(4) + '%';
    return p.toExponential(2) + '%';
  }
  function ageText(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days < 30) return days + 'd';
    if (days < 365) return Math.round(days / 30) + 'mo';
    return (days / 365).toFixed(1) + 'y';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ---------------------------------------------------------- header stats */

  function stat(label, value) {
    return '<div><dt>' + label + '</dt><dd>' + value + '</dd></div>';
  }
  $('stats').innerHTML =
    stat('Watchlist', D.watchlist_size) +
    stat('Board rows', D.board_size) +
    stat('Early finds', D.early_size) +
    stat('Live tokens', D.live_size) +
    stat('Set aside', D.coverage.set_aside.length);
  $('model-ver').textContent = D.model_version;
  $('asof').textContent = D.as_of;
  var vs = D.validation ? D.validation.split : null, vw = D.validation ? D.validation.walkforward : null;
  $('integrity').innerHTML =
    'Snapshot ' + esc(D.as_of) + ' &middot; <b>' + D.board_size + ' of ' + D.coverage.total +
    ' protocols ranked</b> &middot; model ' + esc(D.model_version) +
    (vs ? ' &middot; board model (shrunk peer median), held-out error &times;' + vs.shrunk.toFixed(2) + ' vs category &times;' + vs.category.toFixed(2) +
    ' (' + vs.nTest + ' peers) &middot; walk-forward &times;' + vw.shrunk.toFixed(2) + ' &middot; fitted benchmark &times;' + vs.fitted.toFixed(2) : ' &middot; peer median from live-token records') +
    ' &middot; ' + D.coverage.unaccounted + ' unaccounted for';
  $('src').textContent = 'Source: ' + D.source + ' · floor $' + (D.floor_usd / 1e6).toLocaleString('en-US') + 'M TVL.';
  $('how-coverage').textContent =
    'Coverage: all ' + D.coverage.total + ' protocols in the snapshot sit in exactly one of four lanes — ' +
    D.coverage.lanes.map(function (l) { return l.name + ' (' + l.count + ')'; }).join(', ') +
    '. Nothing is silently dropped; the Coverage tab lists every protocol the board does not rank, with the reason from its own record.';

  /* ---------------------------------------------------------- how: validation */

  var valEl = $('validation');
  if (valEl && D.validation && D.validation.multiSeed && D.fit && D.odds && D.odds_bands) {
    var f = D.fit, o = D.odds, vs2 = D.validation.split, vw2 = D.validation.walkforward, vm2 = D.validation.multiSeed, vl = D.validation.loo;
    var vrow = function (label, s) {
      return '<tr><td>' + label + '</td><td class="num">' + s.nTest + '</td><td class="num"><b>&times;' + s.shrunk.toFixed(2) + '</b></td><td class="num">&times;' + s.category.toFixed(2) + '</td><td class="num">&times;' + s.market.toFixed(2) + '</td><td class="num">&times;' + s.fitted.toFixed(2) + '</td><td class="num">&times;' + s.placebo.toFixed(2) + '</td></tr>';
    };
    var bandRow = function (b) {
      return '<tr><td>' + esc(b.label) + '</td><td class="num">' + b.n + '</td><td class="num">' + b.withToken + '</td><td class="num">' + (b.rate * 100).toFixed(1) + '%</td></tr>';
    };
    var preTotal = 0, preOld = 0;
    D.odds_bands.age.forEach(function (b) {
      var pre = b.n - b.withToken;
      preTotal += pre;
      if (b.label === '2–3y' || b.label === '3–5y' || b.label === '5y+') preOld += pre;
    });
    valEl.innerHTML =
      '<h3 class="cov-h">How it was tested</h3>' +
      '<p>Every candidate is scored on the same definition — its value, then the bounded growth and maturity multipliers — held out on peers the fit never saw. The error is the median |log error|, as a multiple. The board model is the shrunk category median; the fitted regression is shown as a benchmark only. The fitted benchmark: log market cap = ' + f.intercept.toFixed(3) + ' + ' + f.slope.toFixed(3) +
      ' &times; log TVL + shrunk category effect, fitted on ' + f.nPeers + ' live-token peers.</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Split</th><th class="num">Test peers</th><th class="num">Shrunk median (board)</th><th class="num">Category median</th><th class="num">Market median</th><th class="num">Fitted benchmark</th><th class="num">Placebo</th></tr></thead><tbody>' +
      vrow('Hash split (FNV slug % 2)', vs2) + vrow('Walk-forward (by listing date, cut ' + (vw2.cutDate || '—') + ')', vw2) +
      vrow('Median of 10 hash splits', vm2) +
      '<tr><td>Leave-one-out (' + vl.n + ' peers)</td><td class="num">' + vl.n + '</td><td class="num"><b>&times;' + vl.shrunk.toFixed(2) + '</b></td><td class="num">&times;' + vl.category.toFixed(2) + '</td><td class="num">&times;' + vl.market.toFixed(2) + '</td><td class="num">&times;' + vl.fitted.toFixed(2) + '</td><td class="num">—</td></tr>' +
      '</tbody></table></div>' +
      '<p>The fitted benchmark predicts best on every check except one: it wins the hash split (&times;' + vs2.fitted.toFixed(2) + '), the median of 10 splits (&times;' + vm2.fitted.toFixed(2) + ') and leave-one-out (&times;' + vl.fitted.toFixed(2) + '), and loses only the small walk-forward split to the placebo. The board still uses the shrunk median: the fitted model\u2019s slope of ' + f.slope.toFixed(2) + ' compresses the top rows — its value for rank 1 would sit on the 0.03 clamp floor. The shrunk median beats both plain medians on the hash split and the median of 10 splits, and loses to the plain market median by a little on the walk-forward split (&times;' + vw2.shrunk.toFixed(2) + ' vs &times;' + vw2.market.toFixed(2) + ') and leave-one-out (&times;' + vl.shrunk.toFixed(2) + ' vs &times;' + vl.market.toFixed(2) + '): shrinkage helps where categories have peers and costs a little where the test set is thin.</p>' +
      '<p>The placebo is a nonsense model: log market cap on a random feature from the slug hash alone, no size, no category. ' +
      'It loses on the hash split (&times;' + vs2.placebo.toFixed(2) + ') and the median of 10 splits (&times;' + vm2.placebo.toFixed(2) + '), and wins the small walk-forward split (48 peers) by luck — a split that small decides nothing on its own, which is why the table shows four checks, not one.</p>' +
      '<h3 class="cov-h">Token odds — fitted, and the raw counts behind it</h3>' +
      '<p>log-odds = ' + o.intercept.toFixed(3) + ' + ' + o.lnAge.toFixed(3) + ' &times; ln(1 + age/365) + ' + o.logTvl.toFixed(3) +
      ' &times; log10 TVL, fitted on all ' + o.n + ' protocols. Held-out log-loss ' + o.logLossFitted.toFixed(3) + ' vs ' + o.logLossBase.toFixed(3) +
      ' intercept-only; Brier score ' + o.brierFitted.toFixed(3) + ' vs ' + o.brierBase.toFixed(3) + ' intercept-only. The empirical rates, by age and by size:</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Age band</th><th class="num">Protocols</th><th class="num">With token</th><th class="num">Rate</th></tr></thead><tbody>' +
      D.odds_bands.age.map(bandRow).join('') + '</tbody></table></div>' +
      '<div class="table-wrap"><table><thead><tr><th>TVL band</th><th class="num">Protocols</th><th class="num">With token</th><th class="num">Rate</th></tr></thead><tbody>' +
      D.odds_bands.tvl.map(bandRow).join('') + '</tbody></table></div>' +
      '<p>The odds rise with age — but age cuts both ways: ' + preOld + ' of ' + preTotal + ' pre-token protocols have already run 2 years or more with no token. A high token odds is no promise a token comes; it is the share of protocols this old and this size whose record already shows one.</p>';
  }
  $('board-note').textContent =
    'Rank 1 is the most valuable launch on the board. Implied value = TVL × shrunk category median × growth × maturity, multiple clamped to 0.03–1.00 — no row sits at the clamp. ' +
    'The verdict on each row comes from its own farm plan: FARM pays even at a 0.001% capture, THIN only at 0.01%, SKIP needs more than any plausible single-wallet capture. ' +
    'Token odds are a record, not a forecast. A protocol is pre-token because its record shows no token, never because it has none.';

  /* ---------------------------------------------------------- filter options */

  function unique(values) {
    var seen = {}, out = [];
    values.forEach(function (v) { if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
    return out.sort();
  }
  var categories = unique(D.rows.map(function (r) { return r.category; }));
  var chains = unique(D.rows.reduce(function (acc, r) { return acc.concat(r.chains); }, []));
  $('cat').innerHTML = '<option value="">All categories</option>' +
    categories.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
  $('chain').innerHTML = '<option value="">All chains</option>' +
    chains.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');

  /* ---------------------------------------------------------- board state */

  var state = { q: '', cat: '', chain: '', status: '', verdict: '', sort: 'value' };
  var maxValue = Math.max.apply(null, D.rows.map(function (r) { return r.implied_value_usd; }));

  function verdictBadge(v) {
    return '<span class="verdict v-' + v.toLowerCase() + '">' + v + '</span>';
  }

  function renderTopPick() {
    var el = $('toppick');
    if (!el) return;
    var r = D.rows[0];
    if (!r) { el.innerHTML = ''; return; }
    var counts = { FARM: 0, THIN: 0, SKIP: 0 };
    D.rows.forEach(function (x) { counts[x.verdict]++; });
    el.innerHTML =
      '<div class="toppick" role="button" tabindex="0" data-slug="' + esc(r.slug) + '">' +
        '<div class="tp-rank">Rank #1</div>' +
        '<div class="tp-body">' +
          '<div class="tp-name">' + esc(r.name) + ' <span class="tp-slug">' + esc(r.slug) + '</span></div>' +
          '<div class="tp-value">' + money(r.implied_value_usd) + ' <span class="tp-sub">implied value · TVL ' + money(r.tvl_usd) + ' · ' + esc(r.category || 'no category') + '</span></div>' +
          '<div class="tp-plan">Farm plan: ' + verdictBadge(r.verdict) +
            ' — cost $' + r.farm_cost_usd.toFixed(2) + ' ($' + r.farm_gas_usd.toFixed(2) + ' gas + $' + r.farm_opp_usd.toFixed(2) + ' T-bill forgone on $' + r.farm_capital_usd + ' for ' + r.farm_hold_days + ' days), ' +
            r.farm_hours.toFixed(2) + ' hours of work, break-even at a ' + sharePct(r.break_even_share) + ' capture of the implied value, net $' + r.net_per_hour_usd.toLocaleString('en-US') + '/hour at a stated 0.01% capture — a scenario, not a promise. ' +
            'Click to open the full 6-step plan.</div>' +
        '</div>' +
        '<div class="tp-counts"><span>' + counts.FARM + ' FARM</span><span>' + counts.THIN + ' THIN</span><span>' + counts.SKIP + ' SKIP</span></div>' +
      '</div>';
    var card = el.querySelector('.toppick');
    if (card) {
      card.addEventListener('click', function () { openDetail(r.slug); });
      card.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } });
    }
  }
  renderTopPick();

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var list = D.rows.filter(function (r) {
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.status === 'watchlist' && !isWatch(r)) return false;
      if (state.status === 'early' && isWatch(r)) return false;
      if (state.verdict && r.verdict !== state.verdict) return false;
      if (q) {
        var hay = (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    var by = {
      value: function (a, b) { return b.implied_value_usd - a.implied_value_usd; },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      growth: function (a, b) { return (b.change_7d || 0) - (a.change_7d || 0); },
      age: function (a, b) { return (b.age_days || 0) - (a.age_days || 0); },
      name: function (a, b) { return a.name.localeCompare(b.name); }
    }[state.sort];
    list.sort(function (a, b) { return by(a, b) || (a.slug < b.slug ? -1 : 1); });
    return list;
  }

  function renderBoard() {
    var list = filtered();
    countEl.textContent = list.length + ' of ' + D.rows.length + ' protocols' +
      (state.status === 'watchlist' ? ' · watchlist only' : state.status === 'early' ? ' · early finds only' : '') +
      (state.verdict ? ' · ' + state.verdict + ' only' : '');
    if (list.length === 0) {
      rowsEl.innerHTML = '<tr><td colspan="10" class="empty">Nothing matches these filters.</td></tr>';
      return;
    }
    rowsEl.innerHTML = list.map(function (r) {
      var chg = r.change_7d;
      var chgCls = chg === null ? '' : chg >= 0 ? 'up' : 'down';
      var bar = Math.max(2, Math.round((r.implied_value_usd / maxValue) * 100));
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td class="num rank">' + r.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '<small>' + esc(r.slug) + '</small></span></td>' +
        '<td><span class="tag' + (isWatch(r) ? ' watch' : '') + '">' + esc(r.category || '—') + '</span></td>' +
        '<td class="chains">' + esc(r.chains.slice(0, 3).join(', ')) + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num ' + chgCls + '">' + pct(chg) + '</td>' +
        '<td class="num"><span class="val">' + money(r.implied_value_usd) + '</span><span class="bar"><i style="width:' + bar + '%"></i></span></td>' +
        '<td>' + verdictBadge(r.verdict) + '</td>' +
        '<td class="num">' + share(r.token_odds) + '</td>' +
        '<td class="num">' + (isWatch(r) ? '<span class="tag watch">Watchlist</span>' : '') + '</td>' +
        '</tr>';
    }).join('');
  }

  rowsEl.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr) openDetail(tr.getAttribute('data-slug'));
  });

  /* ---------------------------------------------------------- detail drawer */

  var drawer = $('drawer'), detailEl = $('detail'), selected = null;

  function stepParts(step) {
    var at = step.lastIndexOf(' Cost: ');
    if (at < 0) return { text: step, meta: '' };
    return { text: step.slice(0, at), meta: step.slice(at + 1) };
  }

  function openDetail(slug) {
    var r = null;
    for (var i = 0; i < D.rows.length; i++) if (D.rows[i].slug === slug) { r = D.rows[i]; break; }
    if (!r) return;
    selected = slug;
    var chg = r.change_7d;
    var rr = r.rank_low === r.rank_high ? 'Rank ' + r.rank_low : 'Ranks ' + r.rank_low + '–' + r.rank_high;
    var steps = (r.farm_steps || []).map(function (s) {
      var p = stepParts(s);
      return '<li>' + esc(p.text) + (p.meta ? '<span class="meta">' + esc(p.meta) + '</span>' : '') + '</li>';
    }).join('');
    detailEl.innerHTML =
      '<h2>' + esc(r.name) + '</h2>' +
      '<p class="slug">Rank #' + r.rank + ' · ' + esc(r.slug) + ' · ' + esc(r.category || 'no category') + '</p>' +
      '<div class="badges">' +
        '<span class="tag watch">' + (isWatch(r) ? 'On the watchlist' : 'Early find') + '</span>' +
        '<span class="tag">Pre-token</span>' +
        '<span class="tag">' + esc(r.chains.slice(0, 3).join(', ') + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') || 'multi-chain') + '</span>' +
      '</div>' +
      '<dl class="metrics">' +
        '<div class="metric"><dt>Implied value</dt><dd>' + money(r.implied_value_usd) + '<small>if it launched at peer prices</small></dd></div>' +
        '<div class="metric"><dt>TVL</dt><dd>' + money(r.tvl_usd) + '<small>' + moneyFull(r.tvl_usd) + '</small></dd></div>' +
        '<div class="metric"><dt>7-day change</dt><dd class="' + (chg === null ? '' : chg >= 0 ? 'up' : 'down') + '">' + pct(chg) + '<small>TVL, last 7 days</small></dd></div>' +
        '<div class="metric"><dt>Running, no token</dt><dd>' + ageText(r.age_days) + '<small>listed ' + esc(r.listed_at || 'unknown') + '</small></dd></div>' +
        '<div class="metric"><dt>Token odds</dt><dd>' + share(r.token_odds) + '<small>protocols this age and size with a token</small></dd></div>' +
      '</dl>' +
      '<h3>Farm verdict — ' + r.verdict + '</h3>' +
      '<p class="verdict-line">' + verdictBadge(r.verdict) +
        ' The farm costs $' + r.farm_cost_usd.toFixed(2) + ' ($' + r.farm_gas_usd.toFixed(2) + ' gas + $' + r.farm_opp_usd.toFixed(2) + ' T-bill forgone on $' + r.farm_capital_usd + ' held ' + r.farm_hold_days + ' days) and ' + r.farm_hours.toFixed(2) + ' hours of work. It pays if one wallet captures ' + sharePct(r.break_even_share) + ' of the implied value; at a stated 0.01% capture it nets $' + r.net_per_hour_usd.toLocaleString('en-US') + ' per hour — a scenario, not a promise. (FARM = pays even at a 0.001% capture; THIN only at 0.01%.)</p>' +
      '<h3>How the value is built</h3>' +
      '<ul class="breakdown">' +
        '<li><span class="k">Peer multiple (' + r.category_peers + ' live peer' + (r.category_peers === 1 ? '' : 's') + ' in ' + esc(r.category || 'no category') + (r.category_peers < 2 ? ' — market median used' : ' — shrunk toward market median') + ')</span><span class="v">' + r.peer_multiple.toFixed(3) + '×</span></li>' +
        '<li><span class="k">Growth multiplier (' + pct(chg) + ')</span><span class="v">' + r.growth_multiplier.toFixed(3) + '×</span></li>' +
        '<li><span class="k">Maturity multiplier (' + ageText(r.age_days) + ')</span><span class="v">' + r.maturity_multiplier.toFixed(3) + '×</span></li>' +
        '<li><span class="k">Fitted benchmark (OLS) — shown, not used to rank</span><span class="v">' + money(r.fitted_base_usd) + '</span></li>' +
        '<li class="total"><span class="k">Implied value</span><span class="v">' + money(r.implied_value_usd) + '</span></li>' +
      '</ul>' +
      '<p class="caveat">TVL &times; peer multiple &times; growth &times; maturity; the multiple is clamped to 0.03–1.00&times; TVL and ' +
        (r.peer_multiple_raw <= 0.030001 || r.peer_multiple_raw >= 0.999999 ? 'this row sits at the clamp, so its value comes from the bound, not its peers. ' : 'this row is not at the clamp. ') +
        'The fitted benchmark (' + money(r.fitted_base_usd) + ', before the multipliers) is shown, not used to rank — its slope of ' + D.fit.slope.toFixed(2) + ' compresses the top rows onto the clamp floor. ' + rr + ' at the board model\u2019s held-out error factor.</p>' +
      '<h3>Farm plan — 6 steps</h3>' +
      '<ol class="steps">' + steps + '</ol>' +
      '<p class="caveat">A plan is a starting point, not advice. Confirm every step on the protocol\u2019s own pages before you move funds.</p>';
    drawer.hidden = false;
    document.querySelectorAll('#rows tr').forEach(function (tr) {
      tr.classList.toggle('sel', tr.getAttribute('data-slug') === slug);
    });
    location.hash = 'detail=' + slug;
  }

  function closeDetail() {
    drawer.hidden = true;
    selected = null;
    document.querySelectorAll('#rows tr').forEach(function (tr) { tr.classList.remove('sel'); });
    if (location.hash.indexOf('detail=') === 1) history.replaceState(null, '', location.pathname + location.search);
  }
  $('drawer-close').addEventListener('click', closeDetail);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDetail(); });

  /* ---------------------------------------------------------- live view */

  liveRowsEl.innerHTML = D.live.map(function (p) {
    var chg = p.change_7d;
    return '<tr>' +
      '<td><span class="name">' + esc(p.name) + '<small>' + esc(p.slug) + '</small></span></td>' +
      '<td><span class="tag">' + esc(p.category || '—') + '</span></td>' +
      '<td class="chains">' + esc(p.chains.slice(0, 3).join(', ')) + '</td>' +
      '<td class="num">' + money(p.tvl_usd) + '</td>' +
      '<td class="num">' + money(p.mcap_usd) + '</td>' +
      '<td class="num"><b>' + (p.mcap_per_tvl === null ? '—' : p.mcap_per_tvl.toFixed(3) + '×') + '</b></td>' +
      '<td class="num ' + (chg === null ? '' : chg >= 0 ? 'up' : 'down') + '">' + pct(chg) + '</td>' +
      '</tr>';
  }).join('');

  /* ---------------------------------------------------------- coverage view */

  var cov = D.coverage;
  $('coverage-lede').textContent =
    'The snapshot holds ' + cov.total + ' protocols. Every one of them sits in exactly one lane: ' +
    cov.lanes.map(function (l) { return l.name + ' (' + l.count + ')'; }).join(', ') +
    '. The board ranks ' + cov.lanes[0].count + '; the rest are shown here or in Live tokens — nothing is silently dropped.';
  $('lanes').innerHTML = cov.lanes.map(function (l) {
    var extra = l.breakdown ? ' · CEX ' + l.breakdown.cex + ' · versioned ' + l.breakdown.versioned : '';
    var shown = l.shown ? ' · ' + l.shown : '';
    return '<div class="lane"><div class="lane-count">' + l.count + '</div>' +
      '<div class="lane-name">' + esc(l.name) + '</div>' +
      '<p>' + esc(l.reason) + extra + shown + '</p></div>';
  }).join('');
  $('coverage-note').textContent =
    'Every row is priced, not just explained. A pre-token row in the set-aside lane carries its peer-median reference value and its token odds, from the same model that ranks the board. ' +
    'An exchange or versioned row carries its market cap instead. Wrapped, staked and bridged products are not a separate lane: each one is classified by the same board rule as everything else.';
  $('cov-rows').innerHTML = cov.set_aside.map(function (p) {
    return '<tr>' +
      '<td><span class="name">' + esc(p.name) + '<small>' + esc(p.slug) + '</small></span></td>' +
      '<td><span class="tag">' + esc(p.category || '—') + '</span></td>' +
      '<td class="num">' + money(p.tvl_usd) + '</td>' +
      '<td class="num">' + money(p.reference_value_usd) + '</td>' +
      '<td class="num">' + (p.token_odds > 0 ? share(p.token_odds) : '—') + '</td>' +
      '<td>' + esc(p.lane === 'set-aside' ? 'Set aside' : 'Exchange & versioned') + '</td>' +
      '<td class="reason">' + esc(p.reason) + '</td>' +
      '</tr>';
  }).join('');
  $('coverage-foot').textContent =
    cov.set_aside.length + ' protocols set aside, by TVL. Live-token protocols: ' + cov.live_slugs.length +
    ' in all — the top ' + cov.live_shown + ' by market cap are in Live tokens. ' + cov.unaccounted + ' unaccounted for.';

  /* ---------------------------------------------------------- tabs + controls */

  function show(view) {
    $('board').hidden = view !== 'board';
    $('controls').style.display = view === 'board' ? '' : 'none';
    $('live').hidden = view !== 'live';
    $('coverage').hidden = view !== 'coverage';
    $('how').hidden = view !== 'how';
    [['tab-board', 'board'], ['tab-live', 'live'], ['tab-coverage', 'coverage'], ['tab-how', 'how']].forEach(function (pair) {
      var active = pair[1] === view;
      $(pair[0]).classList.toggle('active', active);
      $(pair[0]).setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }
  $('tab-board').addEventListener('click', function () { show('board'); });
  $('tab-live').addEventListener('click', function () { show('live'); });
  $('tab-coverage').addEventListener('click', function () { show('coverage'); });
  $('tab-how').addEventListener('click', function () { show('how'); });

  $('q').addEventListener('input', function (e) { state.q = e.target.value; renderBoard(); });
  $('cat').addEventListener('change', function (e) { state.cat = e.target.value; renderBoard(); });
  $('chain').addEventListener('change', function (e) { state.chain = e.target.value; renderBoard(); });
  $('status').addEventListener('change', function (e) { state.status = e.target.value; renderBoard(); });
  $('verdict').addEventListener('change', function (e) { state.verdict = e.target.value; renderBoard(); });
  $('sort').addEventListener('change', function (e) { state.sort = e.target.value; renderBoard(); });

  /* ---------------------------------------------------------- deep links */

  var hash = location.hash.slice(1);
  var params = {};
  hash.split('&').forEach(function (part) {
    var kv = part.split('=');
    if (kv[0]) params[kv[0]] = decodeURIComponent(kv[1] || '');
  });
  if (params.cat) { state.cat = params.cat; $('cat').value = params.cat; }
  if (params.status) { state.status = params.status; $('status').value = params.status; }
  if (params.verdict) { state.verdict = params.verdict; $('verdict').value = params.verdict; }
  if (params.q) { state.q = params.q; $('q').value = params.q; }
  if (params.sort) { state.sort = params.sort; $('sort').value = params.sort; }
  if (params.view === 'live') show('live');
  if (params.view === 'coverage') show('coverage');
  if (params.view === 'how') show('how');
  renderBoard();
  if (params.detail) openDetail(params.detail);
})();
