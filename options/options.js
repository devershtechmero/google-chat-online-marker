/**
 * Google Chat Presence Alerts - Options Page Script
 */

let watchList = [];

// DOM Elements
const newContactInput = document.getElementById('newContactInput');
const addContactBtn = document.getElementById('addContactBtn');
const contactList = document.getElementById('contactList');
const emptyContactNotice = document.getElementById('emptyContactNotice');

const cooldownMinutesInput = document.getElementById('cooldownMinutes');
const clearCooldownBtn = document.getElementById('clearCooldownBtn');

const backendUrlInput = document.getElementById('backendUrl');
const sharedSecretInput = document.getElementById('sharedSecret');
const toggleSecretBtn = document.getElementById('toggleSecretBtn');

const itemSelectorInput = document.getElementById('itemSelector');
const badgeSelectorInput = document.getElementById('badgeSelector');

const saveBtn = document.getElementById('saveBtn');
const testBtn = document.getElementById('testBtn');
const saveStatus = document.getElementById('saveStatus');

/**
 * Load settings from chrome.storage.local
 */
function loadSettings() {
  chrome.storage.local.get([
    'watchList',
    'cooldownMinutes',
    'backendUrl',
    'sharedSecret',
    'customSelectors'
  ], (items) => {
    watchList = items.watchList || [];
    renderWatchList();

    if (items.cooldownMinutes !== undefined) {
      cooldownMinutesInput.value = items.cooldownMinutes;
    }
    if (items.backendUrl) {
      backendUrlInput.value = items.backendUrl;
    }
    if (items.sharedSecret) {
      sharedSecretInput.value = items.sharedSecret;
    }
    if (items.customSelectors) {
      itemSelectorInput.value = items.customSelectors.itemSelector || '';
      badgeSelectorInput.value = items.customSelectors.badgeSelector || '';
    }
  });
}

/**
 * Render contact tags
 */
function renderWatchList() {
  contactList.innerHTML = '';
  if (watchList.length === 0) {
    emptyContactNotice.style.display = 'block';
    return;
  }
  emptyContactNotice.style.display = 'none';

  watchList.forEach((name, index) => {
    const li = document.createElement('li');
    li.className = 'tag-item';
    li.innerHTML = `
      <span>${escapeHtml(name)}</span>
      <button type="button" class="remove-btn" title="Remove" data-index="${index}">&times;</button>
    `;
    contactList.appendChild(li);
  });
}

/**
 * Add a new contact
 */
function addContact() {
  const name = newContactInput.value.trim();
  if (!name) return;

  if (watchList.some(n => n.toLowerCase() === name.toLowerCase())) {
    showStatus('Contact already in list', 'error');
    return;
  }

  watchList.push(name);
  renderWatchList();
  newContactInput.value = '';
  newContactInput.focus();
}

/**
 * Remove a contact
 */
contactList.addEventListener('click', (e) => {
  if (e.target.classList.contains('remove-btn')) {
    const index = parseInt(e.target.dataset.index, 10);
    watchList.splice(index, 1);
    renderWatchList();
  }
});

/**
 * Save settings to chrome.storage.local
 */
function saveSettings() {
  const cooldown = parseInt(cooldownMinutesInput.value, 10) || 30;
  const backendUrl = backendUrlInput.value.trim();
  const sharedSecret = sharedSecretInput.value.trim();

  const customSelectors = {};
  if (itemSelectorInput.value.trim()) customSelectors.itemSelector = itemSelectorInput.value.trim();
  if (badgeSelectorInput.value.trim()) customSelectors.badgeSelector = badgeSelectorInput.value.trim();

  chrome.storage.local.set({
    watchList,
    cooldownMinutes: cooldown,
    backendUrl,
    sharedSecret,
    customSelectors: Object.keys(customSelectors).length > 0 ? customSelectors : null
  }, () => {
    showStatus('Settings saved successfully!', 'success');
  });
}

/**
 * Send test notification
 */
function sendTestNotification() {
  testBtn.disabled = true;
  testBtn.textContent = 'Sending...';

  const testName = watchList[0] || 'Example Contact';

  chrome.runtime.sendMessage({
    type: 'TEST_ALERT',
    name: testName
  }, (response) => {
    testBtn.disabled = false;
    testBtn.textContent = 'Send Test Notification';

    if (chrome.runtime.lastError) {
      showStatus(`Error: ${chrome.runtime.lastError.message}`, 'error');
      return;
    }

    if (response && response.success) {
      let msg = 'Test notification triggered!';
      if (response.backendResult?.success) {
        msg += ' (Sent to Cloud Function)';
      } else if (response.backendResult?.skipped) {
        msg += ' (Local notification only - backend not configured)';
      }
      showStatus(msg, 'success');
    } else {
      showStatus(`Failed: ${response?.error || 'Unknown error'}`, 'error');
    }
  });
}

/**
 * Clear cooldown history
 */
function clearCooldowns() {
  chrome.storage.local.remove('cooldownHistory', () => {
    showStatus('Active cooldowns cleared. All contacts are ready to trigger alerts.', 'success');
  });
}

/**
 * Helper to display status message
 */
function showStatus(text, type = 'success') {
  saveStatus.textContent = text;
  saveStatus.className = `status-msg ${type}`;
  setTimeout(() => {
    if (saveStatus.textContent === text) {
      saveStatus.textContent = '';
      saveStatus.className = 'status-msg';
    }
  }, 4000);
}

function escapeHtml(str) {
  return str.replace(/[&<>'"]/g, tag => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[tag] || tag));
}

// Event Listeners
addContactBtn.addEventListener('click', addContact);
newContactInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addContact();
  }
});

toggleSecretBtn.addEventListener('click', () => {
  if (sharedSecretInput.type === 'password') {
    sharedSecretInput.type = 'text';
    toggleSecretBtn.textContent = '🔒';
  } else {
    sharedSecretInput.type = 'password';
    toggleSecretBtn.textContent = '👁️';
  }
});

clearCooldownBtn.addEventListener('click', clearCooldowns);
saveBtn.addEventListener('click', saveSettings);
testBtn.addEventListener('click', sendTestNotification);

// Initialize on load
document.addEventListener('DOMContentLoaded', loadSettings);
