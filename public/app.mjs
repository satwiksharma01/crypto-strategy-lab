import { parseStrategy, validateStrategy } from './core/strategy.mjs';
import { runBacktest } from './core/engine.mjs';
import { createAgentTask, parseAgentResult, interpretWithGemini, DEFAULT_GEMINI_MODEL } from './core/interpreter.mjs';

const $ = id => document.getElementById(id);
const examples = {
  sma: 'Buy BTC when its 10-day moving average crosses above its 30-day moving average; sell on the reverse cross.',
  rsi: 'Buy ETH when RSI(14) is below 30; sell when RSI is above 70.',
  hold: 'Buy and hold BTC.',
};
const controls = ['prompt', 'symbol', 'capital', 'start-date', 'end-date', 'fee', 'slippage', 'allocation'];
const money = value => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 }).format(value);
const percent = (value, signed = false) => `${signed && value > 0 ? '+' : ''}${(value * 100).toFixed(2)}%`;
const date = value => new Date(value).toISOString().slice(0, 10);
let manifest, dataset, datasetMeta, datasetHash, reviewed, lastRun, revision = 0, loadingRequest = 0;
let interpretationRequest, agentTask, chartIndex = null;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function notice(message, error = false) {
  $('notice').textContent = message;
  $('notice').classList.toggle('error', error);
  $('notice').hidden = !message;
}

function actionStatus(message = '') {
  showStatus('action-status', message);
}

function showStatus(id, message) {
  $(id).textContent = message;
  if (message) $(id).scrollIntoView({ block: 'nearest' });
}

function reveal(target, heading) {
  heading.focus({ preventScroll: true });
  target.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
}

function setReviewed(ready) {
  $('review-box').hidden = !ready;
  $('draft-label').textContent = ready ? 'REVIEWED' : 'DRAFT';
  $('draft-label').classList.toggle('reviewed', ready);
  $('review-button').classList.toggle('primary', !ready);
  $('review-button').classList.toggle('secondary', ready);
}

function formError(message = '') {
  $('form-error').textContent = message;
  $('form-error').hidden = !message;
  if (message) $('form-error').focus();
}

function invalidate(keepAgentTask = false) {
  interpretationRequest?.abort();
  interpretationRequest = null;
  setInterpreting(false);
  if (keepAgentTask !== true) {
    agentTask = null;
    $('agent-exchange').hidden = true;
    $('agent-result').value = '';
    $('agent-result-file').value = '';
  }
  notice('');
  revision++;
  reviewed = null;
  lastRun = null;
  chartIndex = null;
  actionStatus();
  $('form-status').textContent = '';
  setReviewed(false);
  $('report-results').hidden = true;
  $('empty-report').hidden = false;
  $('share-fallback').hidden = true;
  $('report-status').textContent = 'AWAITING A TEST';
  $('report-status').classList.remove('complete');
  formError();
}

function optionsFromForm() {
  return {
    initialCash: $('capital').valueAsNumber,
    feeBps: $('fee').valueAsNumber,
    slippageBps: $('slippage').valueAsNumber,
    allocationPct: $('allocation').valueAsNumber,
    startDate: $('start-date').value,
    endDate: $('end-date').value,
  };
}

async function sha256(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function loadDataset(resetDates = false) {
  const request = ++loadingRequest;
  dataset = null;
  $('review-button').disabled = true;
  $('retry-data').hidden = true;
  $('data-status-text').textContent = 'Loading historical dataset…';
  $('data-status').classList.remove('negative');
  $('data-status').firstElementChild.className = 'status-dot loading';
  try {
    if (!manifest) {
      const response = await fetch('./data/manifest.json');
      if (!response.ok) throw new Error('The dataset manifest could not be loaded.');
      manifest = await response.json();
    }
    const meta = manifest.datasets.find(item => item.symbol === $('symbol').value);
    if (!meta) throw new Error('No dataset is available for this market.');
    const response = await fetch(meta.file);
    if (!response.ok) throw new Error('The historical dataset could not be loaded.');
    const raw = await response.text();
    const hash = await sha256(raw);
    if (meta.sha256 && hash !== meta.sha256.toLowerCase()) throw new Error('The data fingerprint does not match the manifest. This test is unavailable.');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.candles) || !parsed.candles.length || parsed.symbol !== meta.symbol) throw new Error('The dataset is incomplete or belongs to a different market.');
    if (request !== loadingRequest) return;
    dataset = parsed;
    datasetMeta = meta;
    datasetHash = hash;
    const start = date(parsed.candles[0].time), end = date(parsed.candles.at(-1).time);
    for (const [id, fallback] of [['start-date', start], ['end-date', end]]) {
      const input = $(id);
      input.min = start;
      input.max = end;
      if (resetDates || !input.value) input.value = fallback;
    }
    $('data-status-text').textContent = `${parsed.candles.length} daily candles · ${start} to ${end}`;
    $('data-status').firstElementChild.className = 'status-dot';
    $('review-button').disabled = false;
  } catch (error) {
    if (request !== loadingRequest) return;
    $('data-status-text').textContent = error.message;
    $('data-status').classList.add('negative');
    $('data-status').firstElementChild.className = 'status-dot failed';
    $('retry-data').hidden = false;
  }
}

function addDefinition(list, title, value) {
  list.append(node('dt', title), node('dd', value));
}

async function reviewStrategy(event) {
  event.preventDefault();
  if (interpretationRequest) return;
  invalidate();
  formError();
  if (!$('strategy-form').reportValidity() || !dataset) return;
  const currentRevision = revision;
  let request;
  try {
    if ($('start-date').value >= $('end-date').value) throw new Error('Choose an end date after the start date.');
    if ($('interpreter').value === 'agent') {
      agentTask = createAgentTask($('prompt').value, $('symbol').value);
      $('agent-task-status').textContent = `Task ${agentTask.id}. Send the task to your local agent. Changes to the strategy or test settings require a new task.`;
      $('agent-exchange').hidden = false;
      $('download-agent-task').focus();
      return;
    }
    let interpreted;
    if ($('interpreter').value === 'gemini') {
      request = new AbortController();
      interpretationRequest = request;
      setInterpreting(true);
      interpreted = await interpretWithGemini({prompt: $('prompt').value, symbol: $('symbol').value, apiKey: $('gemini-key').value, model: $('gemini-model').value, signal: request.signal});
      if (currentRevision !== revision || request.signal.aborted) return;
      if (interpreted.status === 'reject') throw new Error(interpreted.issues.join(' '));
    } else interpreted = { spec: parseStrategy($('prompt').value), provenance: { kind: 'rules', model: null } };
    showReview(interpreted);
  } catch (error) {
    if (currentRevision !== revision || request?.signal.aborted) return;
    formError(error.message);
  } finally {
    if (currentRevision === revision) {
      interpretationRequest = null;
      setInterpreting(false);
    }
  }
}

function showReview(interpreted) {
    const spec = validateStrategy(interpreted.spec);
    if (spec.symbol !== $('symbol').value) throw new Error(`The prompt names ${spec.symbol.replace('USDT', '')}. Choose that market or update your strategy text.`);
    reviewed = { spec, options: optionsFromForm(), revision, interpretation: interpreted.provenance };
    $('rule-summary').textContent = spec.summary;
    $('rule-details').replaceChildren();
    addDefinition($('rule-details'), 'Market', `${spec.symbol.replace('USDT', '')} / USDT · 1 day`);
    addDefinition($('rule-details'), 'Rule type', { sma: 'Moving average crossover', rsi: 'RSI threshold conditions', hold: 'Buy and hold' }[spec.type]);
    if (spec.type === 'sma') addDefinition($('rule-details'), 'Windows', `${spec.fast} / ${spec.slow} completed daily closes`);
    if (spec.type === 'rsi') addDefinition($('rule-details'), 'Thresholds', `RSI(${spec.period}) below ${spec.entry}: enter; above ${spec.exit}: exit`);
    addDefinition($('rule-details'), 'Allocation', `${reviewed.options.allocationPct}% of available cash`);
    addDefinition($('rule-details'), 'Costs per side', `${reviewed.options.feeBps} bps fee + ${reviewed.options.slippageBps} bps slippage`);
    addDefinition($('rule-details'), 'Interpreter', interpretationLabel(interpreted.provenance));
    $('interpretation-warning').hidden = interpreted.provenance.kind === 'rules';
    setReviewed(true);
    $('run-button').disabled = false;
    reveal($('review-box'), $('review-title'));
}

function interpretationLabel(provenance) {
  return provenance.kind === 'gemini' ? `Gemini · ${provenance.model}` : provenance.kind === 'agent' ? 'Your local agent · validated task result' : 'Deterministic supported-rule parser';
}

function setInterpreting(pending) {
  $('strategy-form').setAttribute('aria-busy', String(pending));
  $('review-button').disabled = pending || !dataset;
  $('review-button').textContent = pending ? 'Interpreting with Gemini…' : $('interpreter').value === 'agent' ? 'Prepare local agent task' : 'Review strategy';
  $('cancel-interpretation').hidden = !pending;
}

function updateConnection() {
  $('gemini-settings').hidden = $('interpreter').value !== 'gemini';
  $('agent-settings').hidden = $('interpreter').value !== 'agent';
  if ($('interpreter').value !== 'gemini') $('gemini-key').value = '';
  $('interpreter-help').textContent = $('interpreter').value === 'rules'
    ? 'Use an example; edit its asset, periods, or thresholds. No external model request.'
    : 'SMA crossovers, Wilder RSI thresholds, or buy-and-hold on daily BTC/ETH spot. Other conditions must be rejected; review every interpretation.';
  invalidate();
}

function downloadJson(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], {type: 'application/json'}));
  const link = node('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function reviewAgentResult() {
  invalidate(true);
  try {
    if (!agentTask) throw new Error('Prepare a new local agent task first.');
    if (!$('strategy-form').reportValidity() || !dataset) return;
    if ($('start-date').value >= $('end-date').value) throw new Error('Choose an end date after the start date.');
    const interpreted = parseAgentResult($('agent-result').value, agentTask);
    if (interpreted.status === 'reject') throw new Error(interpreted.issues.join(' '));
    showReview(interpreted);
  } catch (error) { formError(error.message); }
}

async function runReviewed() {
  if (!reviewed || reviewed.revision !== revision || !dataset) return;
  const current = reviewed;
  $('run-button').disabled = true;
  $('run-button').textContent = 'Running historical test…';
  $('report-status').textContent = 'CALCULATING';
  formError();
  await new Promise(requestAnimationFrame);
  try {
    if (current.revision !== revision) return;
    const result = runBacktest(dataset.candles, current.spec, current.options);
    chartIndex = null;
    actionStatus();
    $('share-fallback').hidden = true;
    lastRun = { result, spec: current.spec, options: current.options, interpretation: current.interpretation, dataset: { symbol: dataset.symbol, interval: dataset.interval, source: dataset.source || datasetMeta.source, start: date(dataset.candles[0].time), end: date(dataset.candles.at(-1).time), bars: dataset.candles.length, sha256: datasetHash } };
    renderReport(lastRun);
    reveal($('report-title'), $('report-title'));
  } catch (error) {
    formError(error.message);
    $('report-status').textContent = 'TEST FAILED';
  } finally {
    $('run-button').disabled = false;
    $('run-button').textContent = 'Run backtest';
  }
}

function renderMetric(label, value, sub, sign) {
  const item = node('div');
  item.append(node('p', label, 'metric-label'), node('p', value, `metric-value${sign > 0 ? ' positive' : sign < 0 ? ' negative' : ''}`));
  if (sub) item.append(node('p', sub, 'metric-sub'));
  $('metrics').append(item);
}

function renderReport(run) {
  const { result, spec } = run, metrics = result.metrics;
  $('empty-report').hidden = true;
  $('report-results').hidden = false;
  $('report-status').textContent = 'TEST COMPLETE';
  $('report-status').classList.add('complete');
  $('result-name').textContent = `${spec.symbol.replace('USDT', '')} / USDT · ${{ sma: 'MA crossover', rsi: 'RSI thresholds', hold: 'Buy & hold' }[spec.type]}`;
  $('result-period').textContent = `${date(result.period.start)} — ${date(result.period.end)}`;
  $('metrics').replaceChildren();
  renderMetric('Net return', percent(metrics.totalReturn, true), `${money(metrics.finalEquity)} USDT final equity`, metrics.totalReturn);
  renderMetric('Buy & hold return', percent(metrics.benchmarkReturn, true), 'Same costs and allocation', metrics.benchmarkReturn);
  renderMetric('Max drawdown', percent(metrics.maxDrawdown), 'Largest peak-to-trough decline');
  renderMetric('Net win rate', metrics.tradeCount ? percent(metrics.netWinRate) : '—', 'Completed trades, after fees');
  renderMetric('Completed trades', String(metrics.tradeCount), `${result.period.bars} daily bars in test`);
  renderMetric('Trading fees', `${money(metrics.totalFees)}`, 'USDT · slippage included in fills');
  $('trade-count').textContent = metrics.tradeCount;
  renderTrades(result.trades);
  renderEvidence(run);
  selectReportTab('equity', false);
}

const compact = value => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 5 }).format(value);

function chartTicks(low, high) {
  const rough = (high - low || high * .05 || 1) / 4, power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].find(factor => factor * power >= rough) * power;
  const first = Math.floor(low / step), last = Math.max(Math.ceil(high / step), first + 1);
  return Array.from({ length: last - first + 1 }, (_, index) => Number(((first + index) * step).toPrecision(12)));
}

function drawChart(points) {
  const width = Math.round($('equity-chart').getBoundingClientRect().width);
  if (!width) return;
  const start = lastRun.options.initialCash;
  const values = [start, ...points.flatMap(point => [point.equity, point.benchmark])];
  const ticks = chartTicks(Math.min(...values), Math.max(...values)), labels = ticks.map(compact);
  const min = ticks[0], max = ticks.at(-1);
  const NS = 'http://www.w3.org/2000/svg', height = width < 400 ? 230 : 280, right = 12, top = 12, bottom = 34;
  const left = Math.max(48, Math.max(...labels.map(label => label.length)) * 7.5 + 12);
  const svg = document.createElementNS(NS, 'svg');
  const x = i => left + i / Math.max(points.length - 1, 1) * (width - left - right);
  const y = value => top + (max - value) / (max - min) * (height - top - bottom);
  const identical = points.every(point => Math.abs(point.equity - point.benchmark) < .005);
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('aria-hidden', 'true');
  $('chart-summary').textContent = `Equity in USDT for ${points.length} daily observations. Strategy equity at the first daily close is ${money(points[0].equity)} and ends at ${money(points.at(-1).equity)}; buy and hold ends at ${money(points.at(-1).benchmark)}. Use the arrow keys to read values by date.`;
  $('legend-strategy').textContent = identical ? 'Strategy and buy & hold (identical), after costs' : 'Strategy, after costs';
  $('legend-benchmark').hidden = identical;
  $('legend-start').textContent = `Starting capital, ${compact(start)}`;
  function element(tag, attributes, text) {
    const item = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value);
    if (text !== undefined) item.textContent = text;
    svg.append(item);
    return item;
  }
  ticks.forEach((value, i) => {
    const pos = y(value);
    element('line', { x1: left, x2: width - right, y1: pos, y2: pos, stroke: '#2a363b', 'stroke-width': 1 });
    element('text', { x: left - 9, y: pos + 4, fill: 'var(--muted)', 'font-size': 12, 'text-anchor': 'end', 'font-family': 'inherit' }, labels[i]);
  });
  element('line', { x1: left, x2: width - right, y1: y(start), y2: y(start), stroke: 'var(--control-line)', 'stroke-width': 1 });
  const dateTicks = width < 400 ? 3 : 4;
  for (let i = 0; i < dateTicks; i++) {
    const index = Math.round(i / (dateTicks - 1) * (points.length - 1));
    element('text', { x: x(index), y: height - 10, fill: 'var(--muted)', 'font-size': 12, 'text-anchor': i === 0 ? 'start' : i === dateTicks - 1 ? 'end' : 'middle' }, new Date(points[index].time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }));
  }
  const series = identical ? [['equity', 'var(--mint)', false]] : [['benchmark', 'var(--benchmark)', true], ['equity', 'var(--mint)', false]];
  for (const [key, color, dashed] of series) {
    const attributes = { d: points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(2)},${y(point[key]).toFixed(2)}`).join(' '), stroke: color, 'stroke-width': 2, fill: 'none', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
    if (dashed) attributes['stroke-dasharray'] = '4 5';
    element('path', attributes);
  }
  const guide = element('line', { y1: top, y2: height - bottom, stroke: 'var(--muted)', 'stroke-width': 1 });
  const markers = series.map(([key, color]) => [key, element('circle', { r: 4, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 })]);
  const chart = $('equity-chart');
  const select = index => {
    const active = index !== null, shown = active ? Math.min(Math.max(index, 0), points.length - 1) : points.length - 1, point = points[shown];
    chartIndex = active ? shown : null;
    for (const item of [guide, ...markers.map(marker => marker[1])]) item.style.display = active ? '' : 'none';
    guide.setAttribute('x1', x(shown));
    guide.setAttribute('x2', x(shown));
    for (const [key, marker] of markers) { marker.setAttribute('cx', x(shown)); marker.setAttribute('cy', y(point[key])); }
    const text = `${date(point.time)} · Strategy ${money(point.equity)} · Buy & hold ${money(point.benchmark)}`;
    $('chart-readout').textContent = text.split(' · ').map(part => part.replaceAll(' ', '\u00a0')).join(' · ');
    chart.setAttribute('aria-valuenow', shown);
    chart.setAttribute('aria-valuetext', text);
  };
  chart.setAttribute('aria-valuemin', 0);
  chart.setAttribute('aria-valuemax', points.length - 1);
  chart.onpointerdown = chart.onpointermove = event => select(Math.round((event.clientX - chart.getBoundingClientRect().left - left) / (width - left - right) * (points.length - 1)));
  chart.onpointerleave = event => { if (event.pointerType === 'mouse') select(null); };
  chart.onblur = () => select(null);
  chart.onkeydown = event => {
    const current = chartIndex ?? points.length - 1;
    const next = { ArrowLeft: current - 1, ArrowDown: current - 1, ArrowRight: current + 1, ArrowUp: current + 1, PageDown: current - 30, PageUp: current + 30, Home: 0, End: points.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(next);
  };
  chart.replaceChildren(svg);
  select(chartIndex);
}

function renderTrades(trades) {
  const body = $('trade-body');
  body.replaceChildren();
  for (const trade of trades) {
    const row = node('tr'), timing = node('td', date(trade.entryTime));
    timing.append(node('small', `${date(trade.exitTime)} · ${trade.exitReason}`));
    row.append(timing, node('td', `${trade.netPnl > 0 ? '+' : ''}${money(trade.netPnl)}`, trade.netPnl > 0 ? 'positive' : trade.netPnl < 0 ? 'negative' : ''), node('td', money(trade.entryPrice)), node('td', money(trade.exitPrice)), node('td', money(trade.fees)));
    body.append(row);
  }
  if (!trades.length) {
    const cell = node('td', 'No completed trades in this period. The rules did not produce an executable entry.');
    cell.colSpan = 5;
    body.append(node('tr'));
    body.firstChild.append(cell);
  }
  $('trades-note').textContent = 'Prices include slippage. Net P&L subtracts both entry and exit fees. Remaining positions close at the final test close.';
}

function renderEvidence(run) {
  const list = $('evidence-details');
  const source = run.dataset.source;
  list.replaceChildren();
  addDefinition(list, 'Data source', typeof source === 'object' && source !== null ? source.name || JSON.stringify(source) : String(source));
  if (typeof source === 'string' && source.startsWith('https://')) {
    const link = node('a', 'Binance public historical data ↗');
    link.href = source;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = 'source-link';
    list.lastChild.replaceChildren(link);
  }
  addDefinition(list, 'Market', `${run.dataset.symbol} · ${run.dataset.interval} candles`);
  addDefinition(list, 'Snapshot', `${run.dataset.start} to ${run.dataset.end} · ${run.dataset.bars} bars`);
  addDefinition(list, 'Test period', `${date(run.result.period.start)} to ${date(run.result.period.end)}`);
  addDefinition(list, 'SHA-256', run.dataset.sha256);
  addDefinition(list, 'Interpreter', interpretationLabel(run.interpretation));
  addDefinition(list, 'Quote asset', 'USDT; equivalence to USD is not guaranteed');
  $('assumptions').replaceChildren(...run.result.assumptions.map(text => node('li', text)));
}

function selectReportTab(name, focus = true) {
  for (const key of ['equity', 'trades', 'evidence']) {
    $(`tab-${key}`).setAttribute('aria-selected', String(key === name));
    $(`tab-${key}`).tabIndex = key === name ? 0 : -1;
    $(`view-${key}`).hidden = key !== name;
  }
  if (focus) $(`tab-${name}`).focus();
  if (name === 'equity' && lastRun) drawChart(lastRun.result.equity);
}

function navigate(page, focus = true) {
  for (const key of ['research', 'methodology']) {
    $(`${key}-view`).hidden = page !== key;
    $(`nav-${key}`).classList.toggle('active', page === key);
    if (page === key) $(`nav-${key}`).setAttribute('aria-current', 'page');
    else $(`nav-${key}`).removeAttribute('aria-current');
  }
  $('page-crumb').textContent = page === 'research' ? 'Research' : 'Methodology';
  if (focus) $('main').focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

async function exportEvidence() {
  if (!lastRun) return;
  const run = lastRun;
  try {
    const payload = { schemaVersion: 'crypto-strategy-lab/report/v1', generatedAt: new Date().toISOString(), engineVersion: '0.1.0', ...run };
    const payloadJson = JSON.stringify(payload);
    const report = { payload, integrity: { algorithm: 'SHA-256', serialization: 'JSON.stringify(payload)', sha256: await sha256(payloadJson) } };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const link = node('a');
    link.href = url;
    link.download = `strategy-lab-${run.spec.symbol}-${run.options.startDate}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    actionStatus('Evidence exported with the dataset fingerprint and a SHA-256 checksum.');
  } catch (error) { actionStatus(`The evidence export failed: ${error.message}`); }
}

async function shareRun() {
  if (!lastRun) return;
  const url = new URL(location.href);
  url.hash = `draft=${encodeURIComponent(JSON.stringify({ v: 1, spec: lastRun.spec, options: lastRun.options }))}`;
  try {
    await navigator.clipboard.writeText(url.href);
    actionStatus('Remix link copied.');
  } catch {
    $('share-url').value = url.href;
    $('share-fallback').hidden = false;
    $('share-url').focus();
    $('share-url').select();
    actionStatus('Automatic copy is unavailable. Copy the selected link below.');
  }
}

function promptFromSpec(spec) {
  const symbol = spec.symbol.replace('USDT', '');
  if (spec.type === 'hold') return `Buy and hold ${symbol}.`;
  if (spec.type === 'rsi') return `Buy ${symbol} when RSI(${spec.period}) is below ${spec.entry}; sell when RSI is above ${spec.exit}.`;
  return `Buy ${symbol} when its ${spec.fast}-day moving average crosses above its ${spec.slow}-day moving average; sell on the reverse cross.`;
}

function restoreDraft() {
  if (!location.hash.startsWith('#draft=')) return;
  try {
    if (location.hash.length > 6000) throw new Error('The shared draft is too large.');
    const draft = JSON.parse(decodeURIComponent(location.hash.slice(7)));
    if (draft.v !== 1) throw new Error('The shared draft uses an unsupported version.');
    const spec = validateStrategy(draft.spec);
    for (const [key, min, max] of [['initialCash', 100, 1e6], ['feeBps', 0, 100], ['slippageBps', 0, 100], ['allocationPct', 1, 100]]) {
      const value = draft.options?.[key];
      if (!Number.isFinite(value) || value < min || value > max) throw new Error('The shared settings contain an invalid number.');
    }
    for (const key of ['startDate', 'endDate']) {
      const value = draft.options[key];
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || date(`${value}T00:00:00Z`) !== value) throw new Error('The shared settings contain an invalid date.');
    }
    $('prompt').value = promptFromSpec(spec);
    $('symbol').value = spec.symbol;
    for (const [key, id] of [['initialCash', 'capital'], ['feeBps', 'fee'], ['slippageBps', 'slippage'], ['allocationPct', 'allocation'], ['startDate', 'start-date'], ['endDate', 'end-date']]) {
      if (typeof draft.options?.[key] !== (key.endsWith('Date') ? 'string' : 'number')) throw new Error('The shared settings are incomplete.');
      $(id).value = draft.options[key];
    }
    notice('Shared draft loaded. Review the rules and settings, then run a fresh backtest.');
  } catch (error) {
    $('prompt').value = examples.sma;
    $('symbol').value = 'BTCUSDT';
    notice(`Could not restore this draft: ${error.message}`, true);
  }
}

$('strategy-form').addEventListener('submit', reviewStrategy);
$('strategy-form').addEventListener('invalid', event => {
  if ($('execution-settings').contains(event.target)) $('execution-settings').open = true;
}, true);
function updateExecutionSummary() {
  $('execution-summary').textContent = `${$('fee').value || '—'} bps fee · ${$('slippage').value || '—'} bps slippage · ${$('allocation').value || '—'}% allocation`;
}
for (const id of ['fee', 'slippage', 'allocation']) $(id).addEventListener('input', updateExecutionSummary);
let chartWidth = 0;
new ResizeObserver(entries => {
  const width = Math.round(entries[0].contentRect.width);
  if (width && width !== chartWidth) {
    chartWidth = width;
    if (lastRun) drawChart(lastRun.result.equity);
  }
}).observe($('equity-chart'));
$('gemini-model').value = DEFAULT_GEMINI_MODEL;
$('interpreter').addEventListener('change', updateConnection);
for (const id of ['gemini-key', 'gemini-model']) $(id).addEventListener('input', invalidate);
$('clear-key').addEventListener('click', () => { $('gemini-key').value = ''; invalidate(); $('gemini-key').focus(); });
$('cancel-interpretation').addEventListener('click', () => { invalidate(); showStatus('form-status', 'Interpretation cancelled. A request already received by Google may still be billed.'); });
$('download-agent-task').addEventListener('click', () => { if (agentTask) downloadJson(agentTask, `strategy-task-${agentTask.id}.json`); });
$('agent-result').addEventListener('input', () => invalidate(true));
$('review-agent-result').addEventListener('click', reviewAgentResult);
$('agent-result-file').addEventListener('change', async () => {
  invalidate(true);
  const currentRevision = revision, file = $('agent-result-file').files[0];
  if (!file) return;
  try {
    if (file.size > 16384) throw new Error('Agent result must be JSON under 16 KiB.');
    const result = await file.text();
    if (currentRevision !== revision) return;
    $('agent-result').value = result;
    reviewAgentResult();
  } catch (error) { if (currentRevision === revision) formError(error.message); }
});
window.addEventListener('pagehide', () => { $('gemini-key').value = ''; interpretationRequest?.abort(); });
$('run-button').addEventListener('click', runReviewed);
$('retry-data').addEventListener('click', () => loadDataset());
for (const id of controls) $(id).addEventListener('input', invalidate);
$('symbol').addEventListener('change', () => loadDataset());
document.querySelectorAll('[data-example]').forEach(button => button.addEventListener('click', () => {
  invalidate();
  $('prompt').value = examples[button.dataset.example];
  const symbol = button.dataset.example === 'rsi' ? 'ETHUSDT' : 'BTCUSDT';
  if ($('symbol').value !== symbol) { $('symbol').value = symbol; loadDataset(); }
  $('prompt').focus();
}));
for (const page of ['research', 'methodology']) $(`nav-${page}`).addEventListener('click', () => navigate(page));
$('methodology-link').addEventListener('click', () => navigate('methodology'));
$('back-research').addEventListener('click', () => navigate('research'));
document.querySelector('.brand').addEventListener('click', event => { event.preventDefault(); navigate('research'); });
const tabs = ['equity', 'trades', 'evidence'];
for (const key of tabs) {
  $(`tab-${key}`).addEventListener('click', () => selectReportTab(key));
  $(`tab-${key}`).addEventListener('keydown', event => {
    let index = tabs.indexOf(key);
    if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') index = (index + tabs.length - 1) % tabs.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = tabs.length - 1;
    else return;
    event.preventDefault();
    selectReportTab(tabs[index]);
  });
}
$('export-button').addEventListener('click', exportEvidence);
$('share-button').addEventListener('click', shareRun);
restoreDraft();
updateExecutionSummary();
loadDataset();
