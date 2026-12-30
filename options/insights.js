/**
 * Online Timing Insights (options page)
 *
 * Reads the presence history recorded by the background worker and shows:
 *  - stat tiles: typical time online, busiest hour, times seen, average session
 *  - an hour-of-day histogram for the selected contact (or everyone)
 *  - a contact x hour heatmap, sorted by typical time, so people who come online
 *    at the same time sit next to each other
 *  - "often online together": pairs that came online within N minutes on the same day
 *  - a table view of the per-contact summary
 *
 * History event format: [timestampMs, online ? 1 : 0, initial ? 1 : 0]
 */
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MAX_SESSION_MS = 16 * 60 * 60 * 1000;
  const MIN_FOR_TYPICAL = 3;
  const HEAT_STEPS = ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#1b64be', '#0e3d7e'];
  const HEAT_EMPTY = '#f3f4f6';

  const $ = (id) => document.getElementById(id);
  const els = {
    contact: $('insContact'),
    range: $('insRange'),
    from: $('insFrom'),
    to: $('insTo'),
    customFields: document.querySelectorAll('.ins-custom'),
    log: $('insLog'),
    logSummary: $('insLogSummary'),
    logMore: $('insLogMore'),
    logExport: $('insLogExport'),
    days: $('insDays'),
    measure: $('insMeasure'),
    together: $('insTogether'),
    includeInitial: $('insIncludeInitial'),
    tiles: $('insTiles'),
    histTitle: $('insHistTitle'),
    hist: $('insHistogram'),
    heat: $('insHeatmap'),
    heatLegend: $('insHeatLegend'),
    pairs: $('insPairs'),
    table: $('insTable'),
    note: $('insNote'),
    clear: $('insClearBtn'),
    tooltip: $('insTooltip')
  };
  if (!els.hist) return;

  let history = {};
  let watchList = [];
  const LOG_PAGE_DAYS = 7;
  let logDaysShown = LOG_PAGE_DAYS;
  let lastLogDays = [];

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------
  function fmtClock(minutes) {
    const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60);
    const mm = String(m % 60).padStart(2, '0');
    return `${h % 12 === 0 ? 12 : h % 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
  }
  function fmtHour(h) {
    h = ((h % 24) + 24) % 24;
    return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
  }
  function fmtHourRange(h) {
    const a = ((h % 24) + 24) % 24;
    const b = (a + 1) % 24;
    const num = (x) => (x % 12 === 0 ? 12 : x % 12);
    const mer = (x) => (x < 12 ? 'AM' : 'PM');
    return mer(a) === mer(b) ? `${num(a)}–${num(b)} ${mer(a)}` : `${num(a)} ${mer(a)}–${num(b)} ${mer(b)}`;
  }
  function fmtDuration(ms) {
    const min = Math.round(ms / 60000);
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return rest ? `${h} h ${rest} min` : `${h} h`;
  }
  function minutesOfDay(ts) {
    const d = new Date(ts);
    return d.getHours() * 60 + d.getMinutes();
  }
  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function startOfDay(ts, addDays = 0) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays).getTime();
  }
  function toInputDate(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function fromInputDate(value) {
    const [y, m, d] = String(value || '').split('-').map(Number);
    return y && m && d ? new Date(y, m - 1, d).getTime() : null;
  }
  function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function fmtDay(ts, opts = { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }) {
    return new Date(ts).toLocaleDateString([], opts);
  }

  /**
   * The selected period as [from, to) in ms, using calendar days so "Last 7 days"
   * means today plus the 6 days before it.
   */
  function periodBounds() {
    const now = Date.now();
    const today = startOfDay(now);
    const v = els.range.value;
    if (v === 'today') return { from: today, to: startOfDay(now, 1), label: 'today' };
    if (v === 'yesterday') return { from: startOfDay(now, -1), to: today, label: 'yesterday' };
    if (v === 'custom') {
      let a = fromInputDate(els.from.value) ?? startOfDay(now, -6);
      let b = fromInputDate(els.to.value) ?? today;
      if (a > b) [a, b] = [b, a];
      const short = { day: 'numeric', month: 'short', year: 'numeric' };
      const label = a === b ? fmtDay(a, short) : `${fmtDay(a, short)} – ${fmtDay(b, short)}`;
      return { from: a, to: startOfDay(b, 1), label };
    }
    const days = Number(v) || 0;
    if (!days) return { from: 0, to: Infinity, label: 'all time' };
    return { from: startOfDay(now, -(days - 1)), to: startOfDay(now, 1), label: `last ${days} days` };
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------
  function filters() {
    return {
      contact: els.contact.value || '__all',
      ...periodBounds(),
      days: els.days.value,
      measure: els.measure.value,
      togetherMin: Number(els.together.value) || 15,
      includeInitial: els.includeInitial.checked
    };
  }

  /** All contacts that are watched or have history, with a display name. */
  function contacts() {
    const map = new Map();
    for (const label of watchList) {
      const key = label.trim().toLowerCase();
      if (key) map.set(key, history[key]?.name || label.trim());
    }
    for (const [key, entry] of Object.entries(history)) {
      if (!map.has(key)) map.set(key, entry.name || key);
    }
    return [...map.entries()].map(([key, name]) => ({ key, name }));
  }

  function passesTimeFilters(ts, f) {
    if (ts < f.from || ts >= f.to) return false;
    const dow = new Date(ts).getDay();
    if (f.days === 'weekdays' && (dow === 0 || dow === 6)) return false;
    if (f.days === 'weekends' && dow !== 0 && dow !== 6) return false;
    return true;
  }

  /** Timestamps at which this contact came online, after filters. */
  function onlineTimes(key, f) {
    const events = history[key]?.events || [];
    let times = events
      .filter(e => e[1] === 1 && (f.includeInitial || !e[2]) && passesTimeFilters(e[0], f))
      .map(e => e[0]);

    if (f.measure === 'first') {
      const firstPerDay = new Map();
      for (const t of times) {
        const k = dayKey(t);
        if (!firstPerDay.has(k) || t < firstPerDay.get(k)) firstPerDay.set(k, t);
      }
      times = [...firstPerDay.values()];
    }
    return times.sort((a, b) => a - b);
  }

  /** Online-session lengths: an observed "came online" followed by an observed "went offline". */
  function sessionLengths(key, f) {
    const events = history[key]?.events || [];
    const out = [];
    for (let i = 0; i < events.length - 1; i++) {
      const [t, s, init] = events[i];
      const [t2, s2, init2] = events[i + 1];
      if (s === 1 && !init && s2 === 0 && !init2 && t2 - t < MAX_SESSION_MS && passesTimeFilters(t, f)) {
        out.push(t2 - t);
      }
    }
    return out;
  }

  /** Circular mean of minutes-of-day, so 11:50 PM and 12:10 AM average to midnight. */
  function circularMean(minutes) {
    let sin = 0;
    let cos = 0;
    for (const m of minutes) {
      const a = (m / 1440) * 2 * Math.PI;
      sin += Math.sin(a);
      cos += Math.cos(a);
    }
    return ((Math.atan2(sin, cos) / (2 * Math.PI)) * 1440 + 1440) % 1440;
  }

  /**
   * Hour histogram, plus the "typical time": the centre of the 60-minute window
   * holding the most come-online times. A plain average misleads when someone
   * comes online twice a day (9:30 and 2:00 average to an hour they never use).
   * `share` = fraction of all times inside that window.
   */
  function summarize(times) {
    const hist = new Array(24).fill(0);
    const minutes = times.map(minutesOfDay).sort((a, b) => a - b);
    for (const m of minutes) hist[Math.floor(m / 60)]++;
    const n = minutes.length;

    let typical = null;
    let share = null;
    if (n >= MIN_FOR_TYPICAL) {
      let bestStart = 0;
      let bestCount = 0;
      let end = 0;
      const ext = minutes.concat(minutes.map(m => m + 1440)); // wrap past midnight
      for (let i = 0; i < n; i++) {
        if (end < i) end = i;
        while (end < i + n && ext[end] < ext[i] + 60) end++;
        if (end - i > bestCount) {
          bestCount = end - i;
          bestStart = i;
        }
      }
      typical = circularMean(ext.slice(bestStart, bestStart + bestCount));
      share = bestCount / n;
    }
    const peak = n > 0 ? hist.indexOf(Math.max(...hist)) : null;
    return { n, hist, typical, share, peak };
  }

  function regularity(share) {
    if (share === null) return '';
    if (share >= 0.6) return 'very regular';
    if (share >= 0.35) return 'fairly regular';
    return 'varies a lot';
  }

  /** Pairs that came online within `windowMin` of each other, counted in distinct days. */
  function togetherPairs(list, f) {
    const windowMs = f.togetherMin * 60000;
    const timesByKey = new Map(list.map(c => [c.key, onlineTimes(c.key, { ...f, measure: 'all' })]));
    const pairs = [];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = timesByKey.get(list[i].key);
        const b = timesByKey.get(list[j].key);
        if (!a.length || !b.length) continue;
        const days = new Set();
        const matchMinutes = [];
        let p = 0;
        for (const ta of a) {
          while (p < b.length && b[p] < ta - windowMs) p++;
          if (p < b.length && Math.abs(b[p] - ta) <= windowMs) {
            const k = dayKey(ta);
            if (!days.has(k)) {
              days.add(k);
              matchMinutes.push(ta);
            }
          }
        }
        if (days.size > 0) {
          pairs.push({ a: list[i], b: list[j], days: days.size, typical: circularMean(matchMinutes.map(minutesOfDay)) });
        }
      }
    }
    return pairs.sort((x, y) => y.days - x.days);
  }

  // ---------------------------------------------------------------------------
  // Rendering helpers
  // ---------------------------------------------------------------------------
  function svgEl(tag, attrs = {}, parent) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (parent) parent.appendChild(el);
    return el;
  }
  function htmlEl(tag, className, text, parent) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    if (parent) parent.appendChild(el);
    return el;
  }

  function showTooltip(evt, value, label) {
    const tip = els.tooltip;
    tip.textContent = '';
    htmlEl('strong', null, value, tip);
    htmlEl('span', null, label, tip);
    tip.hidden = false;
    const rect = evt.currentTarget.getBoundingClientRect();
    const x = evt.clientX ?? rect.left + rect.width / 2;
    const y = evt.clientY ?? rect.top;
    const tw = tip.offsetWidth;
    tip.style.left = `${Math.min(window.innerWidth - tw - 8, Math.max(8, x - tw / 2))}px`;
    tip.style.top = `${Math.max(8, y - tip.offsetHeight - 12)}px`;
  }
  function hideTooltip() {
    els.tooltip.hidden = true;
  }
  function bindTooltip(target, value, label) {
    target.setAttribute('tabindex', '0');
    target.setAttribute('aria-label', `${label}: ${value}`);
    const show = (e) => showTooltip(e, value, label);
    target.addEventListener('pointerenter', show);
    target.addEventListener('pointermove', show);
    target.addEventListener('focus', show);
    target.addEventListener('pointerleave', hideTooltip);
    target.addEventListener('blur', hideTooltip);
  }

  function emptyState(container, text) {
    container.textContent = '';
    htmlEl('p', 'ins-empty', text, container);
  }

  // ---------------------------------------------------------------------------
  // Sections
  // ---------------------------------------------------------------------------
  function renderTiles(summary, sessions, label) {
    els.tiles.textContent = '';
    const avgSession = sessions.length ? sessions.reduce((s, x) => s + x, 0) / sessions.length : null;
    const tiles = [
      {
        title: 'Usually comes online',
        value: summary.typical !== null ? fmtClock(summary.typical) : '—',
        sub: summary.typical !== null
          ? `${Math.round(summary.share * 100)}% within this hour · ${regularity(summary.share)}`
          : `needs ${MIN_FOR_TYPICAL}+ sightings`
      },
      {
        title: 'Busiest hour',
        value: summary.peak !== null ? fmtHourRange(summary.peak) : '—',
        sub: summary.peak !== null ? `${summary.hist[summary.peak]} of ${summary.n} times` : 'no data yet'
      },
      {
        title: 'Times came online',
        value: String(summary.n),
        sub: label
      },
      {
        title: 'Avg. time online',
        value: avgSession !== null ? fmtDuration(avgSession) : '—',
        sub: sessions.length ? `from ${sessions.length} session${sessions.length === 1 ? '' : 's'}` : 'needs a seen on → off'
      }
    ];
    for (const t of tiles) {
      const tile = htmlEl('div', 'ins-tile', null, els.tiles);
      htmlEl('div', 'ins-tile-title', t.title, tile);
      htmlEl('div', 'ins-tile-value', t.value, tile);
      htmlEl('div', 'ins-tile-sub', t.sub, tile);
    }
  }

  function renderHistogram(summary, whoLabel) {
    const box = els.hist;
    box.textContent = '';
    if (summary.n === 0) {
      emptyState(box, 'No come-online times recorded for this selection yet. Keep a Google Chat tab open — every time a watched contact comes online, the time is recorded here.');
      return;
    }

    const W = Math.max(320, box.clientWidth || 600);
    const H = 220;
    const m = { top: 28, right: 8, bottom: 26, left: 30 };
    const pw = W - m.left - m.right;
    const ph = H - m.top - m.bottom;
    const slot = pw / 24;
    const barW = Math.max(2, slot - 2); // 2px surface gap between bars
    const max = Math.max(...summary.hist);
    const step = max <= 5 ? 1 : max <= 10 ? 2 : Math.ceil(max / 5);
    const yMax = Math.ceil(max / step) * step;
    const y = (v) => m.top + ph - (v / yMax) * ph;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'ins-svg', role: 'img',
      'aria-label': `When ${whoLabel} comes online, by hour of day. Busiest hour ${fmtHourRange(summary.peak)}.`
    }, box);

    // Gridlines + y ticks
    for (let v = 0; v <= yMax; v += step) {
      svgEl('line', { x1: m.left, x2: W - m.right, y1: y(v), y2: y(v), class: v === 0 ? 'ins-baseline' : 'ins-grid' }, svg);
      const t = svgEl('text', { x: m.left - 6, y: y(v) + 4, class: 'ins-tick', 'text-anchor': 'end' }, svg);
      t.textContent = String(v);
    }
    // X ticks every 3 hours
    for (let h = 0; h <= 21; h += 3) {
      const t = svgEl('text', { x: m.left + h * slot + slot / 2, y: H - 8, class: 'ins-tick', 'text-anchor': 'middle' }, svg);
      t.textContent = fmtHour(h);
    }

    // Bars: rounded data-end, square baseline
    summary.hist.forEach((count, h) => {
      const x = m.left + h * slot + 1;
      if (count > 0) {
        const top = y(count);
        const bh = m.top + ph - top;
        const r = Math.min(4, barW / 2, bh);
        svgEl('path', {
          class: `ins-bar${h === summary.peak ? ' is-peak' : ''}`,
          d: `M${x},${m.top + ph} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${m.top + ph} Z`
        }, svg);
      }
      // Hit target: whole column, bigger than the mark
      const hit = svgEl('rect', { x: m.left + h * slot, y: m.top, width: slot, height: ph, class: 'ins-hit' }, svg);
      const pct = summary.n ? Math.round((count / summary.n) * 100) : 0;
      bindTooltip(hit, `${count} time${count === 1 ? '' : 's'} (${pct}%)`, fmtHourRange(h));
    });

    // Typical-time marker
    if (summary.typical !== null) {
      const x = m.left + (summary.typical / 60) * slot;
      svgEl('line', { x1: x, x2: x, y1: m.top - 6, y2: m.top + ph, class: 'ins-marker' }, svg);
      const label = svgEl('text', {
        x: Math.min(Math.max(x, m.left + 40), W - m.right - 40), y: m.top - 12,
        class: 'ins-marker-label', 'text-anchor': 'middle'
      }, svg);
      label.textContent = `Usually ${fmtClock(summary.typical)}`;
    }
  }

  function heatColor(share) {
    if (share <= 0) return HEAT_EMPTY;
    const idx = Math.min(HEAT_STEPS.length - 1, Math.floor(share * HEAT_STEPS.length * 1.6));
    return HEAT_STEPS[idx];
  }

  function renderHeatmap(rows, selectedKey) {
    const box = els.heat;
    box.textContent = '';
    const withData = rows.filter(r => r.summary.n > 0);
    if (withData.length === 0) {
      emptyState(box, 'Once contacts have come online a few times, this shows who tends to come online at the same hours.');
      els.heatLegend.hidden = true;
      return;
    }
    els.heatLegend.hidden = false;

    // Sort by typical time so people with similar times sit together
    const sorted = [...withData].sort((a, b) => (a.summary.typical ?? 9999) - (b.summary.typical ?? 9999));

    const W = Math.max(320, box.clientWidth || 600);
    const labelW = Math.min(150, Math.round(W * 0.24));
    const rightW = 70;
    const rowH = 26;
    const top = 4;
    const bottom = 22;
    const pw = W - labelW - rightW;
    const slot = pw / 24;
    const H = top + sorted.length * rowH + bottom;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'ins-svg', role: 'img',
      'aria-label': 'Heatmap of the hours each contact comes online. Rows are sorted by typical time.'
    }, box);

    sorted.forEach((row, i) => {
      const y0 = top + i * rowH;
      const isSel = row.key === selectedKey;
      const name = svgEl('text', { x: labelW - 8, y: y0 + rowH / 2 + 4, 'text-anchor': 'end', class: `ins-row-label${isSel ? ' is-selected' : ''}` }, svg);
      name.textContent = row.name.length > 20 ? `${row.name.slice(0, 19)}…` : row.name;

      row.summary.hist.forEach((count, h) => {
        const share = count / row.summary.n;
        const cell = svgEl('rect', {
          x: labelW + h * slot + 1, y: y0 + 1, width: Math.max(1, slot - 2), height: rowH - 2, rx: 3,
          fill: heatColor(share), class: `ins-cell${isSel ? ' is-selected' : ''}`
        }, svg);
        bindTooltip(cell, `${count} time${count === 1 ? '' : 's'} (${Math.round(share * 100)}%)`, `${row.name} · ${fmtHourRange(h)}`);
      });

      if (row.summary.typical !== null) {
        const cx = labelW + (row.summary.typical / 60) * slot;
        svgEl('circle', { cx, cy: y0 + rowH / 2, r: 4, class: 'ins-typical-dot' }, svg);
      }
      const typ = svgEl('text', { x: W - rightW + 8, y: y0 + rowH / 2 + 4, class: 'ins-row-value' }, svg);
      typ.textContent = row.summary.typical !== null ? fmtClock(row.summary.typical) : `${row.summary.n} seen`;
    });

    for (let h = 0; h <= 21; h += 3) {
      const t = svgEl('text', { x: labelW + h * slot + slot / 2, y: H - 6, class: 'ins-tick', 'text-anchor': 'middle' }, svg);
      t.textContent = fmtHour(h);
    }
  }

  function renderPairs(list, f) {
    const box = els.pairs;
    box.textContent = '';
    if (list.length < 2) {
      emptyState(box, 'Watch two or more contacts to see who comes online together.');
      return;
    }
    let pairs = togetherPairs(list, f);
    if (f.contact !== '__all') pairs = pairs.filter(p => p.a.key === f.contact || p.b.key === f.contact);
    if (pairs.length === 0) {
      emptyState(box, `No two contacts have come online within ${f.togetherMin} minutes of each other in this period yet.`);
      return;
    }
    const ul = htmlEl('ul', 'ins-pairs', null, box);
    for (const p of pairs.slice(0, 6)) {
      const li = htmlEl('li', null, null, ul);
      htmlEl('strong', null, `${p.a.name} & ${p.b.name}`, li);
      const when = p.typical !== null ? `, usually around ${fmtClock(p.typical)}` : '';
      htmlEl('span', null, ` — within ${f.togetherMin} min of each other on ${p.days} day${p.days === 1 ? '' : 's'}${when}`, li);
    }
  }

  function renderTable(rows) {
    const box = els.table;
    box.textContent = '';
    const table = htmlEl('table', 'ins-table', null, box);
    const head = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
    for (const h of ['Contact', 'Usually online', 'Within that hour', 'Busiest hour', 'Times', 'Avg. online']) htmlEl('th', null, h, head);
    const body = htmlEl('tbody', null, null, table);
    for (const r of rows) {
      const tr = htmlEl('tr', null, null, body);
      const avg = r.sessions.length ? r.sessions.reduce((s, x) => s + x, 0) / r.sessions.length : null;
      htmlEl('td', null, r.name, tr);
      htmlEl('td', null, r.summary.typical !== null ? fmtClock(r.summary.typical) : '—', tr);
      htmlEl('td', 'num', r.summary.share !== null ? `${Math.round(r.summary.share * 100)}%` : '—', tr);
      htmlEl('td', null, r.summary.peak !== null ? fmtHourRange(r.summary.peak) : '—', tr);
      htmlEl('td', 'num', String(r.summary.n), tr);
      htmlEl('td', null, avg !== null ? fmtDuration(avg) : '—', tr);
    }
  }

  function renderNote() {
    let first = Infinity;
    let initialCount = 0;
    for (const entry of Object.values(history)) {
      for (const e of entry.events || []) {
        if (e[0] < first) first = e[0];
        if (e[1] === 1 && e[2]) initialCount++;
      }
    }
    const parts = [];
    if (first !== Infinity) parts.push(`Recording since ${new Date(first).toLocaleDateString()}.`);
    else parts.push('Nothing recorded yet.');
    if (!els.includeInitial.checked && initialCount > 0) {
      parts.push(`${initialCount} sighting${initialCount === 1 ? '' : 's'} where the contact was already online when you opened Chat ${initialCount === 1 ? 'is' : 'are'} hidden (the real come-online time is unknown).`);
    }
    parts.push('History stays in this browser only and is kept for 180 days.');
    els.note.textContent = parts.join(' ');
  }

  // ---------------------------------------------------------------------------
  // Day-by-day log
  // ---------------------------------------------------------------------------

  /**
   * Online sessions for one contact. end === null means no "went offline" was seen
   * (Chat tab closed, or still online). initial = already online when Chat opened,
   * so the real start was earlier.
   */
  function sessionsFor(key) {
    const events = history[key]?.events || [];
    const out = [];
    for (let i = 0; i < events.length; i++) {
      const [t, s, init] = events[i];
      if (s !== 1) continue;
      const next = events[i + 1];
      let end = null;
      if (next && next[1] === 0 && !next[2] && next[0] - t < MAX_SESSION_MS) end = next[0];
      out.push({ start: t, end, initial: !!init, ongoing: !next });
    }
    return out;
  }

  /** [{ day, sessions: [{ contact, start, end, initial, ongoing }] }], newest day first. */
  function buildLog(list, f) {
    const chosen = f.contact === '__all' ? list : list.filter(c => c.key === f.contact);
    const byDay = new Map();
    for (const c of chosen) {
      for (const s of sessionsFor(c.key)) {
        if (!passesTimeFilters(s.start, f)) continue;
        const day = startOfDay(s.start);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push({ contact: c, ...s });
      }
    }
    return [...byDay.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([day, sessions]) => ({ day, sessions: sessions.sort((a, b) => a.start - b.start) }));
  }

  function sessionText(s, day) {
    const startTxt = s.initial ? `already online at ${fmtTime(s.start)}` : fmtTime(s.start);
    if (s.end === null) {
      return { range: `${startTxt} → ${s.ongoing ? 'no offline seen yet' : 'offline time not seen'}`, dur: '' };
    }
    const nextDay = s.end >= startOfDay(day, 1) ? ' (next day)' : '';
    return { range: `${startTxt} → ${fmtTime(s.end)}${nextDay}`, dur: `${s.initial ? 'at least ' : ''}${fmtDuration(s.end - s.start)}` };
  }

  function renderDayTimeline(container, day, sessions) {
    const people = [...new Map(sessions.map(s => [s.contact.key, s.contact])).values()];
    const W = Math.max(320, container.clientWidth || 600);
    const labelW = Math.min(140, Math.round(W * 0.22));
    const rowH = 22;
    const H = people.length * rowH + 20;
    const pw = W - labelW - 8;
    const dayEnd = startOfDay(day, 1);
    const dayLen = dayEnd - day; // 23 or 25 h on daylight-saving days
    const x = (ts) => labelW + ((Math.min(ts, dayEnd) - day) / dayLen) * pw;
    const now = Date.now();

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'ins-svg', role: 'img',
      'aria-label': `Online times on ${fmtDay(day)}`
    }, container);

    for (let h = 0; h <= 24; h += 3) {
      svgEl('line', { x1: labelW + (h / 24) * pw, x2: labelW + (h / 24) * pw, y1: 0, y2: H - 18, class: 'ins-grid' }, svg);
      if (h < 24) {
        const t = svgEl('text', { x: labelW + (h / 24) * pw, y: H - 4, class: 'ins-tick', 'text-anchor': 'middle' }, svg);
        t.textContent = fmtHour(h);
      }
    }

    people.forEach((c, i) => {
      const y0 = i * rowH;
      const name = svgEl('text', { x: labelW - 8, y: y0 + rowH / 2 + 4, 'text-anchor': 'end', class: 'ins-row-label' }, svg);
      name.textContent = c.name.length > 18 ? `${c.name.slice(0, 17)}…` : c.name;
      svgEl('rect', { x: labelW, y: y0 + 4, width: pw, height: rowH - 8, rx: 3, fill: HEAT_EMPTY }, svg);

      for (const s of sessions.filter(se => se.contact.key === c.key)) {
        // Unknown end: draw to "now" if it is still today, else a short stub
        const knownEnd = s.end !== null;
        const endTs = knownEnd ? s.end : (s.ongoing && now < dayEnd ? now : s.start + 15 * 60000);
        const x1 = x(s.start);
        const w = Math.max(4, x(endTs) - x1);
        const bar = svgEl('rect', {
          x: x1, y: y0 + 4, width: w, height: rowH - 8, rx: 3,
          class: `ins-session${knownEnd && !s.initial ? '' : ' is-uncertain'}`
        }, svg);
        const txt = sessionText(s, day);
        bindTooltip(bar, txt.range, `${c.name}${txt.dur ? ` · ${txt.dur}` : ''}`);
      }
    });
  }

  function renderLog(list, f) {
    const box = els.log;
    box.textContent = '';
    const days = buildLog(list, f);
    lastLogDays = days;
    els.logExport.disabled = days.length === 0;

    if (days.length === 0) {
      els.logSummary.textContent = '';
      els.logMore.hidden = true;
      emptyState(box, `No online times recorded for ${f.label}. Pick another period or contact, or keep a Chat tab open to start recording.`);
      return;
    }

    const total = days.reduce((n, d) => n + d.sessions.length, 0);
    els.logSummary.textContent = `${total} time${total === 1 ? '' : 's'} online across ${days.length} day${days.length === 1 ? '' : 's'} (${f.label}). Hover a bar for exact times. Light dashed bars have an unknown start or end.`;

    for (const { day, sessions } of days.slice(0, logDaysShown)) {
      const card = htmlEl('section', 'ins-day', null, box);
      const head = htmlEl('div', 'ins-day-head', null, card);
      htmlEl('strong', null, fmtDay(day), head);
      const firstReal = sessions.find(s => !s.initial) || sessions[0];
      const people = new Set(sessions.map(s => s.contact.key)).size;
      htmlEl('span', null, `${people} contact${people === 1 ? '' : 's'} · first online ${fmtTime(firstReal.start)} (${firstReal.contact.name})`, head);

      renderDayTimeline(htmlEl('div', 'ins-day-chart', null, card), day, sessions);

      const table = htmlEl('table', 'ins-table ins-day-table', null, card);
      const tr0 = htmlEl('tr', null, null, htmlEl('thead', null, null, table));
      for (const h of ['Contact', 'Online', 'For']) htmlEl('th', null, h, tr0);
      const body = htmlEl('tbody', null, null, table);
      for (const s of sessions) {
        const tr = htmlEl('tr', null, null, body);
        const txt = sessionText(s, day);
        htmlEl('td', null, s.contact.name, tr);
        htmlEl('td', 'num', txt.range, tr);
        htmlEl('td', 'num', txt.dur || '—', tr);
      }
    }

    const remaining = days.length - logDaysShown;
    els.logMore.hidden = remaining <= 0;
    els.logMore.textContent = `Show ${Math.min(LOG_PAGE_DAYS, remaining)} more day${Math.min(LOG_PAGE_DAYS, remaining) === 1 ? '' : 's'}`;
  }

  function csvCell(v) {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportLogCsv() {
    const rows = [['Date', 'Contact', 'Came online', 'Went offline', 'Online (minutes)', 'Note']];
    for (const { day, sessions } of lastLogDays) {
      for (const s of sessions) {
        rows.push([
          toInputDate(day),
          s.contact.name,
          fmtTime(s.start),
          s.end !== null ? fmtTime(s.end) : '',
          s.end !== null ? Math.round((s.end - s.start) / 60000) : '',
          s.initial ? 'Already online when Chat opened' : (s.end === null ? 'Offline time not seen' : '')
        ]);
      }
    }
    const blob = new Blob([rows.map(r => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `chat-online-times-${toInputDate(Date.now())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function syncContactOptions(list) {
    const current = els.contact.value || '__all';
    els.contact.textContent = '';
    const all = htmlEl('option', null, 'All contacts', els.contact);
    all.value = '__all';
    for (const c of list) {
      const o = htmlEl('option', null, c.name, els.contact);
      o.value = c.key;
    }
    els.contact.value = list.some(c => c.key === current) ? current : '__all';
  }

  function render() {
    hideTooltip(); // the hovered mark is about to be replaced
    const list = contacts();
    syncContactOptions(list);
    const f = filters();

    const rows = list.map(c => {
      const times = onlineTimes(c.key, f);
      return { ...c, summary: summarize(times), times, sessions: sessionLengths(c.key, f) };
    });

    let times;
    let sessions;
    let whoLabel;
    if (f.contact === '__all') {
      times = rows.flatMap(r => r.times);
      sessions = rows.flatMap(r => r.sessions);
      whoLabel = 'your contacts';
    } else {
      const row = rows.find(r => r.key === f.contact);
      times = row ? row.times : [];
      sessions = row ? row.sessions : [];
      whoLabel = row ? row.name : 'this contact';
    }
    const summary = summarize(times);
    const rangeText = f.label;

    els.histTitle.textContent = f.measure === 'first'
      ? `When ${whoLabel} first come${f.contact === '__all' ? '' : 's'} online each day`
      : `When ${whoLabel} come${f.contact === '__all' ? '' : 's'} online`;

    renderTiles(summary, sessions, rangeText);
    renderHistogram(summary, whoLabel);
    renderHeatmap(rows, f.contact);
    renderPairs(list, f);
    renderTable(rows.filter(r => r.summary.n > 0 || watchList.some(w => w.trim().toLowerCase() === r.key)));
    renderLog(list, f);
    renderNote();
  }

  function load() {
    chrome.storage.local.get(['presenceHistory', 'watchList'], (res) => {
      history = res.presenceHistory || {};
      watchList = res.watchList || [];
      render();
    });
  }

  function onFilterChange() {
    logDaysShown = LOG_PAGE_DAYS;
    const custom = els.range.value === 'custom';
    els.customFields.forEach(el => { el.hidden = !custom; });
    if (custom && !els.from.value) {
      els.from.value = toInputDate(startOfDay(Date.now(), -6));
      els.to.value = toInputDate(Date.now());
    }
    render();
  }

  els.from.max = els.to.max = toInputDate(Date.now());
  for (const el of [els.contact, els.range, els.days, els.measure, els.together, els.includeInitial, els.from, els.to]) {
    el.addEventListener('change', onFilterChange);
  }
  els.logMore.addEventListener('click', () => {
    logDaysShown += LOG_PAGE_DAYS;
    render();
  });
  els.logExport.addEventListener('click', exportLogCsv);

  els.clear.addEventListener('click', () => {
    if (!confirm('Delete all recorded online times? This cannot be undone.')) return;
    chrome.storage.local.remove('presenceHistory', load);
  });

  // Live update while the page is open
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.presenceHistory || changes.watchList)) load();
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 150);
  });

  document.addEventListener('DOMContentLoaded', load);
  if (document.readyState !== 'loading') load();
})();
