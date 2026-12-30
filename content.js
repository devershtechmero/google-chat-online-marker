/**
 * Google Chat Presence Alerts - Content Script
 *
 * Detects when watched contacts change presence in Google Chat / Gmail Chat.
 *
 * Design notes (why it looks like this):
 * - State is keyed by the *watched entry* (what the user typed), never by whatever
 *   text was found on the page. Keying by found text made a contact's online and
 *   offline readings land under different keys, so the next real "came online"
 *   was never seen as a transition.
 * - Presence is read only inside the contact's own row. Climbing to big ancestors
 *   picked up other contacts' green dots and reported the wrong person online.
 * - Scans are throttled (guaranteed to run within ~250ms of a DOM change), not
 *   debounced: Chat mutates the DOM constantly, so a trailing debounce never fired
 *   and detection fell back to the slow periodic scan.
 */

(() => {
  const LOG_PREFIX = '[ChatPresence]';

  // Chrome can start this script in an extension context that is already
  // disconnected (e.g. the copy injected during an extension reload/update that
  // was superseded before it ran). There, chrome.storage / chrome.runtime.id are
  // undefined and touching them throws. Nothing useful can run, so exit quietly.
  const hasExtensionContext = () => {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime?.id && !!chrome.storage?.local;
    } catch (e) {
      return false;
    }
  };
  if (!hasExtensionContext()) {
    console.info(LOG_PREFIX, 'Extension context unavailable (extension was reloaded). Refresh this tab if alerts stop.');
    return;
  }

  // A newer copy takes over from an older one in the same tab, so two copies
  // never scan and report side by side.
  try {
    window.__chatPresenceInstance?.shutdown?.('replaced by a newer copy');
  } catch (e) { /* old copy already gone */ }
  const MIN_SCAN_GAP_MS = 250;      // fastest rescan after a DOM change
  const MAX_SCAN_GAP_MS = 2000;     // upper bound when scans get expensive
  const FAILSAFE_SCAN_MS = 5000;    // periodic scan in case no mutation fires
  const ROW_TEXT_LIMIT = 240;       // a contact row never holds more text than this
  const ROW_SELECTOR = [
    '[role="listitem"]', '[role="treeitem"]', '[role="option"]', '[role="row"]',
    '[data-member-id]', '[data-group-id]', 'li'
  ].join(', ');

  const ONLINE_LABEL = /\b(active|online|available)\b|सक्रिय|उपलब्ध/i;
  const OFFLINE_LABEL = /\b(away|offline|do not disturb|busy|idle|inactive|last active|active \d+\s*(m|min|h|hr|d)\w* ago)\b/i;
  const GREEN_FILLS = new Set(['#137333', '#188038', '#0d652d', '#34a853', '#1e8e3e']);

  // { [watchKey]: { status: 'online'|'offline', name: string, since: number } }
  const stateCache = new Map();

  let watchList = [];        // [{ key, label }]
  let customSelectors = null;
  let observer = null;
  let scanTimer = null;
  let failsafeInterval = null;
  let lastScanAt = 0;
  let scanGapMs = MIN_SCAN_GAP_MS;
  let stopped = false;

  function log(...args) {
    console.log(LOG_PREFIX, ...args);
  }

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  const extensionAlive = hasExtensionContext;

  /**
   * After the extension is reloaded/updated, this copy of the script is orphaned
   * (it can no longer message the worker). Stop cleanly; the worker re-injects a
   * fresh copy into open Chat tabs.
   */
  function shutdown(reason) {
    if (stopped) return;
    stopped = true;
    if (observer) observer.disconnect();
    clearTimeout(scanTimer);
    clearInterval(failsafeInterval);
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch (e) { /* context already gone */ }
    console.info(LOG_PREFIX, 'Stopped:', reason);
  }

  function loadConfig() {
    if (stopped) return;
    if (!extensionAlive()) return shutdown('extension was reloaded');
    chrome.storage.local.get(['watchList', 'customSelectors'], (res) => {
      if (!extensionAlive()) return shutdown('extension was reloaded');
      if (chrome.runtime.lastError || !res) return;
      watchList = (res.watchList || [])
        .map(name => String(name).trim())
        .filter(Boolean)
        .map(label => ({ key: label.toLowerCase(), label }));
      customSelectors = res.customSelectors || null;

      // Forget state for contacts no longer watched
      const keys = new Set(watchList.map(w => w.key));
      for (const k of stateCache.keys()) if (!keys.has(k)) stateCache.delete(k);

      log(`Watching ${watchList.length} contact(s):`, watchList.map(w => w.label));
      runScan();
    });
  }

  function onStorageChanged(changes, area) {
    if (area === 'local' && (changes.watchList || changes.customSelectors)) {
      loadConfig();
    }
  }

  // ---------------------------------------------------------------------------
  // Finding contacts
  // ---------------------------------------------------------------------------

  /**
   * One pass over the page for all watched contacts.
   * Returns Map<watchKey, Array<{ el, score }>>; higher score = stronger match.
   */
  function collectCandidates() {
    const found = new Map(watchList.map(w => [w.key, []]));

    // Attribute matches (cheap, native selector engine)
    for (const { key } of watchList) {
      const q = CSS.escape(key);
      const list = found.get(key);
      document.querySelectorAll(`[data-hovercard-id="${q}" i], [data-email="${q}" i]`)
        .forEach(el => list.push({ el, score: 3 }));
      document.querySelectorAll(`[data-hovercard-id*="${q}" i], [data-email*="${q}" i], [data-name*="${q}" i]`)
        .forEach(el => list.push({ el, score: 2 }));
      document.querySelectorAll(`[title*="${q}" i], [aria-label*="${q}" i]`)
        .forEach(el => {
          const val = (el.getAttribute('title') || el.getAttribute('aria-label') || '');
          if (val.length <= ROW_TEXT_LIMIT) list.push({ el, score: 2 });
        });
    }

    // Visible text matches: a single walk serves every watched contact
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue;
      if (!raw || raw.length < 2 || raw.length > 80) continue;
      const text = raw.trim().toLowerCase();
      if (text.length < 2) continue;
      for (const { key } of watchList) {
        if (!text.includes(key)) continue;
        const parent = node.parentElement;
        if (!parent || parent.tagName === 'SCRIPT' || parent.tagName === 'STYLE') continue;
        const score = text === key ? 3 : text.startsWith(key) ? 2 : 1;
        found.get(key).push({ el: parent, score });
      }
    }

    return found;
  }

  function rowSelector() {
    return customSelectors?.itemSelector
      ? `${customSelectors.itemSelector}, ${ROW_SELECTOR}`
      : ROW_SELECTOR;
  }

  function isCompact(node) {
    return (node.textContent || '').length <= ROW_TEXT_LIMIT;
  }

  /**
   * The smallest container that represents this contact's row — and only theirs.
   */
  function findRow(el) {
    let row = null;
    try {
      row = el.closest(rowSelector());
    } catch (e) {
      row = el.closest(ROW_SELECTOR); // invalid custom selector
    }
    if (row && row !== document.body && isCompact(row)) return row;

    // No recognisable row: climb only while the ancestor still looks like one
    // contact (small text), so we never reach a list of other people.
    let cur = el;
    for (let depth = 0; depth < 6; depth++) {
      const parent = cur.parentElement;
      if (!parent || parent === document.body || !isCompact(parent)) break;
      cur = parent;
    }
    return cur;
  }

  function isGreenColor(str) {
    if (!str) return false;
    const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);
    if (!m) return false;
    if (m[4] !== undefined && parseFloat(m[4]) < 0.5) return false;
    const r = +m[1], g = +m[2], b = +m[3];
    return g > 85 && g > r * 1.2 && g > b * 1.2;
  }

  /**
   * Presence inside one contact row: explicit labels first, then a small green dot.
   */
  function detectPresenceInRow(row) {
    const labelled = [row, ...row.querySelectorAll('[aria-label], [title], [data-status]')];
    let sawOnline = false;
    let sawOffline = false;
    for (const el of labelled) {
      const status = (el.getAttribute('data-status') || '').toLowerCase();
      if (status === 'active' || status === 'online') sawOnline = true;
      else if (status) sawOffline = true;

      for (const attr of ['aria-label', 'title']) {
        const label = el.getAttribute(attr);
        if (!label || label.length > 80) continue;
        if (OFFLINE_LABEL.test(label)) sawOffline = true;
        else if (ONLINE_LABEL.test(label)) sawOnline = true;
      }
    }
    if (sawOffline && !sawOnline) return 'offline';
    if (sawOnline) return 'online';

    if (customSelectors?.badgeSelector) {
      try {
        if (row.matches(customSelectors.badgeSelector) || row.querySelector(customSelectors.badgeSelector)) {
          return 'online';
        }
      } catch (e) { /* invalid selector */ }
    }

    // Green presence dot (SVG fill, CSS background, currentColor icons)
    const els = row.querySelectorAll('svg, circle, path, [role="img"], span, div, img');
    for (let i = 0; i < els.length && i < 300; i++) {
      const el = els[i];
      const fillAttr = (el.getAttribute('fill') || '').toLowerCase();
      const isBadgeFill = GREEN_FILLS.has(fillAttr);
      if (!isBadgeFill) {
        const tag = el.tagName.toLowerCase();
        const cs = window.getComputedStyle(el);
        const greenish = isGreenColor(cs.backgroundColor) || isGreenColor(cs.fill) ||
          ((tag === 'svg' || tag === 'circle' || tag === 'path') && isGreenColor(cs.color));
        if (!greenish) continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.width <= 24 && rect.height > 0 && rect.height <= 24) {
        return 'online';
      }
    }

    return 'offline';
  }

  function extractDisplayName(row, fallback) {
    const named = row.querySelector('[data-name]');
    const val = named && named.getAttribute('data-name');
    if (val && !OFFLINE_LABEL.test(val) && !ONLINE_LABEL.test(val)) return normalizeText(val);

    for (const t of row.querySelectorAll('span[dir="auto"], div[dir="auto"]')) {
      const txt = normalizeText(t.textContent);
      if (txt && txt.toLowerCase().includes(fallback.toLowerCase()) && txt.length <= 60) return txt;
    }
    return fallback;
  }

  /**
   * Resolve each watched contact to 'online' | 'offline' | null (not on page).
   */
  function resolveContact(watch, candidates) {
    if (!candidates.length) return null;

    // Prefer strong matches (exact name / attribute). Weak matches are names that
    // merely appear inside other text, e.g. a chat message mentioning them.
    const best = Math.max(...candidates.map(c => c.score));
    const pool = candidates.filter(c => c.score >= Math.min(best, 2));

    const rows = new Set();
    for (const { el } of pool) rows.add(findRow(el));

    let firstRow = null;
    for (const row of rows) {
      firstRow = firstRow || row;
      if (detectPresenceInRow(row) === 'online') {
        return { status: 'online', name: extractDisplayName(row, watch.label) };
      }
    }
    return { status: 'offline', name: extractDisplayName(firstRow, watch.label) };
  }

  // ---------------------------------------------------------------------------
  // Scanning & state
  // ---------------------------------------------------------------------------

  function runScan() {
    if (stopped) return;
    if (!extensionAlive()) return shutdown('extension was reloaded');
    if (watchList.length === 0) return;

    const t0 = performance.now();
    const candidates = collectCandidates();
    for (const watch of watchList) {
      const result = resolveContact(watch, candidates.get(watch.key) || []);
      if (result) updateContactState(watch, result.status, result.name);
    }
    const cost = performance.now() - t0;
    lastScanAt = performance.now();

    // Keep CPU use bounded on huge pages: gap is ~10x the scan cost (250ms..2s)
    scanGapMs = Math.min(MAX_SCAN_GAP_MS, Math.max(MIN_SCAN_GAP_MS, cost * 10));
  }

  function requestScan() {
    if (stopped || scanTimer) return;
    const wait = Math.max(0, scanGapMs - (performance.now() - lastScanAt));
    scanTimer = setTimeout(() => {
      scanTimer = null;
      runScan();
    }, wait);
  }

  function updateContactState(watch, currentStatus, displayName) {
    const prev = stateCache.get(watch.key);
    const now = Date.now();

    if (prev && prev.status === currentStatus) return;
    stateCache.set(watch.key, { status: currentStatus, name: displayName, since: now });

    if (!prev) {
      log(`Contact found: "${displayName}" is currently ${currentStatus.toUpperCase()}`);
      // Already online when the page loaded: alert (as before), flagged as initial
      notifyPresenceChange(watch, displayName, currentStatus, true);
      return;
    }

    if (currentStatus === 'online') {
      log(`🚀 "${displayName}" went ${prev.status} -> ONLINE. Dispatching alert...`);
    } else {
      log(`"${displayName}" is now ${currentStatus.toUpperCase()}`);
    }
    notifyPresenceChange(watch, displayName, currentStatus, false);
  }

  function notifyPresenceChange(watch, name, status, initial, attempt = 1) {
    if (!extensionAlive()) return shutdown('extension was reloaded');
    let pending;
    try {
      pending = chrome.runtime.sendMessage({
        type: 'PRESENCE_CHANGED',
        contactKey: watch.key,
        name,
        status,
        initial,
        timestamp: Date.now()
      });
    } catch (err) {
      return shutdown(err.message);
    }
    Promise.resolve(pending).then(res => {
      if (status === 'online') log(`Alert dispatched for "${name}" -> worker:`, res);
    }).catch(err => {
      if (!extensionAlive()) return shutdown('extension was reloaded');
      if (attempt < 3) {
        // Worker may be restarting; retry quickly rather than lose the event
        setTimeout(() => notifyPresenceChange(watch, name, status, initial, attempt + 1), 300 * attempt);
      } else {
        console.warn(LOG_PREFIX, 'Failed to message background worker:', err.message);
      }
    });
  }

  // Debug helpers (run in DevTools with this extension's context selected)
  window.__presenceScanOnce = runScan;
  window.__testScanPresence = () => {
    const candidates = collectCandidates();
    for (const watch of watchList) {
      const list = candidates.get(watch.key) || [];
      log(`"${watch.label}": ${list.length} candidate element(s)`);
      list.forEach(({ el, score }, i) => {
        const row = findRow(el);
        log(`  #${i + 1} score=${score} <${el.tagName.toLowerCase()}> -> ${detectPresenceInRow(row).toUpperCase()}`, { element: el, row });
      });
    }
    runScan();
    log('State:', Object.fromEntries(stateCache));
    log(`Scan gap: ${Math.round(scanGapMs)}ms`);
  };

  function init() {
    if (stopped) return;
    log('Content script loaded on', window.location.href);
    window.__chatPresenceInstance = { shutdown };
    chrome.storage.onChanged.addListener(onStorageChanged);
    loadConfig();

    observer = new MutationObserver(requestScan);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-label', 'title', 'class', 'style', 'fill', 'data-status']
    });

    failsafeInterval = setInterval(runScan, FAILSAFE_SCAN_MS);

    // Background tabs get throttled timers; catch up immediately when shown again
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') runScan();
    });

    // Ask the worker to keep this tab from being discarded by Memory Saver,
    // which would silently stop all detection.
    try {
      chrome.runtime.sendMessage({ type: 'CONTENT_READY' }).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
