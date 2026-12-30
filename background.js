/**
 * Google Chat Presence Alerts - Background Service Worker
 *
 * Deduplication/cooldown, local Chrome notifications, forwarding to the Firebase
 * Cloud Function, and the presence history behind the timing charts.
 */

const LOG_PREFIX = '[PresenceWorker]';
const DEFAULT_COOLDOWN_MINUTES = 30;
const STAGGER_DELAY_MS = 2500;          // gap between consecutive alerts
const BACKEND_TIMEOUT_MS = 10000;
const BACKEND_RETRIES = 2;
const HISTORY_MAX_EVENTS = 3000;        // per contact
const HISTORY_MAX_DAYS = 180;
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000; // same transition reported by a second tab
const CHAT_URL_PATTERNS = ['https://chat.google.com/*', 'https://mail.google.com/*'];

// ---------------------------------------------------------------------------
// Storage lock: several tabs can report at once; read-modify-write must not race
// ---------------------------------------------------------------------------
let storageLock = Promise.resolve();
function withStorageLock(fn) {
  const run = storageLock.then(fn, fn);
  storageLock = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'PRESENCE_CHANGED') {
    handlePresenceChanged(message)
      .then(result => sendResponse({ success: true, result }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'TEST_ALERT') {
    handleTestAlert(message)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === 'CONTENT_READY') {
    // Memory Saver can discard a background Chat tab, which silently stops detection
    if (sender.tab?.id !== undefined) {
      chrome.tabs.update(sender.tab.id, { autoDiscardable: false }).catch(() => {});
    }
    sendResponse({ success: true });
    return false;
  }
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

// Clicking an alert jumps straight to Chat so you can message them right away
chrome.notifications.onClicked.addListener(async (notifId) => {
  chrome.notifications.clear(notifId);
  try {
    const [tab] = await chrome.tabs.query({ url: 'https://chat.google.com/*' });
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: 'https://chat.google.com/' });
    }
  } catch (err) {
    console.warn(LOG_PREFIX, 'Could not open Chat:', err.message);
  }
});

// After install/update/reload, the copies of content.js in open Chat tabs are
// orphaned and stop reporting. Inject a fresh copy so no page refresh is needed.
chrome.runtime.onInstalled.addListener(async () => {
  try {
    const tabs = await chrome.tabs.query({ url: CHAT_URL_PATTERNS });
    for (const tab of tabs) {
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
        .catch(err => console.warn(LOG_PREFIX, `Re-inject failed for tab ${tab.id}:`, err.message));
    }
  } catch (err) {
    console.warn(LOG_PREFIX, 'Re-inject skipped:', err.message);
  }
});

const alertQueue = [];
let isProcessingQueue = false;
let lastDeliveryAt = 0;

/**
 * Handles a presence change reported by a content script.
 * Every change is recorded for the timing charts; only "online" may alert.
 */
async function handlePresenceChanged({ contactKey, name, status, timestamp, initial }) {
  if (!name || (status !== 'online' && status !== 'offline')) return { skipped: 'invalid' };
  const key = (contactKey || name).toLowerCase().trim();
  const now = timestamp || Date.now();

  const decision = await withStorageLock(async () => {
    const config = await chrome.storage.local.get([
      'cooldownMinutes', 'backendUrl', 'sharedSecret', 'cooldownHistory', 'presenceHistory'
    ]);

    // 1. History for the charts
    const history = config.presenceHistory || {};
    const recorded = recordHistoryEvent(history, key, name, status, now, !!initial);
    if (recorded) await chrome.storage.local.set({ presenceHistory: history });

    if (status !== 'online') return { alert: false, reason: 'offline' };

    // 2. Per-contact cooldown
    const cooldownMinutes = Number(config.cooldownMinutes) || DEFAULT_COOLDOWN_MINUTES;
    const cooldownMs = cooldownMinutes * 60 * 1000;
    const cooldownHistory = config.cooldownHistory || {};
    const lastAlertTime = cooldownHistory[key] || 0;
    if (now - lastAlertTime < cooldownMs) {
      const remainingMin = Math.ceil((cooldownMs - (now - lastAlertTime)) / 60000);
      console.log(LOG_PREFIX, `Cooldown active for "${name}" (${remainingMin}m left). Skipping alert.`);
      return { alert: false, reason: 'cooldown', remainingMin };
    }
    cooldownHistory[key] = now;
    await chrome.storage.local.set({ cooldownHistory });
    return { alert: true, config: { ...config, cooldownMinutes } };
  });

  if (!decision.alert) return decision;

  if (alertQueue.some(item => item.key === key)) return { queued: true };
  console.log(LOG_PREFIX, `Queuing alert for "${name}" (queue size: ${alertQueue.length + 1})`);
  alertQueue.push({ key, name, status, timestamp: now, config: decision.config });
  processAlertQueue();
  return { queued: true };
}

/**
 * Appends a transition to the contact's history.
 * Event format (compact, storage-friendly): [timestampMs, online ? 1 : 0, initial ? 1 : 0]
 * `initial` = state seen when Chat was opened, not an observed change.
 */
function recordHistoryEvent(history, key, name, status, ts, initial) {
  const entry = history[key] || (history[key] = { name, events: [] });
  entry.name = name || entry.name;
  const s = status === 'online' ? 1 : 0;
  const last = entry.events[entry.events.length - 1];

  if (last && last[1] === s) {
    // Same state again. A second Chat tab reporting the same change: drop it.
    if (ts - last[0] < DUPLICATE_WINDOW_MS) return false;
    // An "already online/offline at page load" reading that matches what we knew: nothing new.
    if (initial) return false;
  }

  entry.events.push([ts, s, initial ? 1 : 0]);
  if (entry.events.length > HISTORY_MAX_EVENTS) {
    entry.events.splice(0, entry.events.length - HISTORY_MAX_EVENTS);
  }
  return true;
}

/**
 * Delivers queued alerts one by one. The local notification is shown at once;
 * the push request runs alongside it so a slow Cloud Function never delays the
 * next alert.
 */
async function processAlertQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    while (alertQueue.length > 0) {
      // Space alerts STAGGER_DELAY_MS apart, also when the next one arrives just
      // after the previous was delivered (not only when both were queued together)
      const wait = lastDeliveryAt + STAGGER_DELAY_MS - Date.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));

      const item = alertQueue.shift();
      lastDeliveryAt = Date.now();
      console.log(LOG_PREFIX, `Delivering alert for "${item.name}" (${alertQueue.length} remaining)`);

      showLocalNotification(item.name);

      if (item.config?.backendUrl && item.config?.sharedSecret) {
        sendToBackend(item.config.backendUrl, item.config.sharedSecret, {
          name: item.name,
          status: item.status,
          ts: item.timestamp,
          cooldownMinutes: item.config.cooldownMinutes
        });
      }
    }
  } finally {
    isProcessingQueue = false;
  }
}

function showLocalNotification(name, { test = false } = {}) {
  const notifId = `presence-${Date.now()}`;
  chrome.notifications.create(notifId, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: test ? 'Test: Contact Online' : 'Google Chat: Contact Online',
    message: `${name} is now online in Google Chat. Click to open Chat.`,
    priority: 2,
    requireInteraction: false
  }, () => {
    if (chrome.runtime.lastError) {
      console.warn(LOG_PREFIX, 'Notification error:', chrome.runtime.lastError.message);
    }
  });
}

/**
 * POSTs to the Cloud Function with a timeout, retrying network errors and 5xx
 * (cold starts and blips) so a push isn't silently lost.
 */
async function sendToBackend(url, secret, payload) {
  let lastError = null;
  for (let attempt = 0; attempt <= BACKEND_RETRIES; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 1000 * attempt));
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-secret': secret },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS)
      });

      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        console.log(LOG_PREFIX, 'Push request accepted by backend:', data);
        return { success: true, status: response.status, data };
      }

      const errText = await response.text().catch(() => '');
      lastError = `HTTP ${response.status}${errText ? `: ${errText}` : ''}`;
      // 4xx (bad secret, bad request) won't fix itself on retry
      if (response.status < 500) break;
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? `Timed out after ${BACKEND_TIMEOUT_MS / 1000}s` : err.message;
    }
    console.warn(LOG_PREFIX, `Backend attempt ${attempt + 1} failed: ${lastError}`);
  }
  console.error(LOG_PREFIX, 'Push request failed:', lastError);
  return { success: false, error: lastError };
}

/**
 * Test alert from the options page / popup. Marked `test` so the Cloud Function
 * skips its dedupe: a test must not use up a real contact's cooldown.
 */
async function handleTestAlert(message) {
  const testName = message.name || 'Test Contact';
  showLocalNotification(testName, { test: true });

  const config = await chrome.storage.local.get(['backendUrl', 'sharedSecret']);
  if (config.backendUrl && config.sharedSecret) {
    const backendResult = await sendToBackend(config.backendUrl, config.sharedSecret, {
      name: testName,
      status: 'online',
      ts: Date.now(),
      test: true
    });
    return { success: true, localShown: true, backendResult };
  }

  return { success: true, localShown: true, backendResult: { skipped: true, reason: 'Backend not configured' } };
}

// Daily housekeeping: expire old cooldowns and history beyond the retention window
chrome.alarms.create('cooldown_cleanup', { periodInMinutes: 1440 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'cooldown_cleanup') return;
  withStorageLock(async () => {
    const { cooldownHistory, presenceHistory } = await chrome.storage.local.get(['cooldownHistory', 'presenceHistory']);
    const now = Date.now();
    const updates = {};

    if (cooldownHistory) {
      const oneDay = 24 * 60 * 60 * 1000;
      updates.cooldownHistory = Object.fromEntries(
        Object.entries(cooldownHistory).filter(([, ts]) => now - ts < oneDay)
      );
    }

    if (presenceHistory) {
      const cutoff = now - HISTORY_MAX_DAYS * 24 * 60 * 60 * 1000;
      for (const [key, entry] of Object.entries(presenceHistory)) {
        entry.events = (entry.events || []).filter(e => e[0] >= cutoff);
        if (entry.events.length === 0) delete presenceHistory[key];
      }
      updates.presenceHistory = presenceHistory;
    }

    if (Object.keys(updates).length) await chrome.storage.local.set(updates);
  });
});
