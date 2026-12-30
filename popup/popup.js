/**
 * Google Chat Presence Alerts - Popup Script
 */

let watchList = [];

// DOM Elements
const quickContactInput = document.getElementById('quickContactInput');
const quickAddBtn = document.getElementById('quickAddBtn');
const popupContactList = document.getElementById('popupContactList');
const emptyNotice = document.getElementById('emptyNotice');
const contactCountBadge = document.getElementById('contactCountBadge');
const backendStatusIcon = document.getElementById('backendStatusIcon');
const backendStatusText = document.getElementById('backendStatusText');
const testAlertBtn = document.getElementById('testAlertBtn');
const openOptionsBtn = document.getElementById('openOptionsBtn');
const openFullSettingsBtn = document.getElementById('openFullSettingsBtn');
const popupFeedback = document.getElementById('popupFeedback');

function init() {
  chrome.storage.local.get(['watchList', 'backendUrl', 'sharedSecret'], (data) => {
    watchList = data.watchList || [];
    renderContacts();

    if (data.backendUrl && data.sharedSecret) {
      backendStatusIcon.textContent = '🟢';
      backendStatusText.textContent = 'Firebase Push: Active';
    } else {
      backendStatusIcon.textContent = '⚪';
      backendStatusText.textContent = 'Local desktop alerts only';
    }
  });
}

function renderContacts() {
  popupContactList.innerHTML = '';
  contactCountBadge.textContent = watchList.length;

  if (watchList.length === 0) {
    emptyNotice.style.display = 'block';
    return;
  }
  emptyNotice.style.display = 'none';

  watchList.forEach((name, index) => {
    const li = document.createElement('li');
    li.className = 'tag-item';
    li.innerHTML = `
      <span>${escapeHtml(name)}</span>
      <button type="button" class="remove-btn" title="Remove" data-index="${index}">&times;</button>
    `;
    popupContactList.appendChild(li);
  });
}

function addContact() {
  const name = quickContactInput.value.trim();
  if (!name) return;

  if (watchList.some(n => n.toLowerCase() === name.toLowerCase())) {
    showFeedback('Contact already in list', 'error');
    return;
  }

  watchList.push(name);
  chrome.storage.local.set({ watchList }, () => {
    renderContacts();
    quickContactInput.value = '';
    showFeedback('Contact added!', 'success');
  });
}

popupContactList.addEventListener('click', (e) => {
  if (e.target.classList.contains('remove-btn')) {
    const idx = parseInt(e.target.dataset.index, 10);
    watchList.splice(idx, 1);
    chrome.storage.local.set({ watchList }, () => {
      renderContacts();
    });
  }
});

function sendTestAlert() {
  testAlertBtn.disabled = true;
  testAlertBtn.textContent = 'Sending...';

  const testName = watchList[0] || 'Demo Contact';

  chrome.runtime.sendMessage({
    type: 'TEST_ALERT',
    name: testName
  }, (response) => {
    testAlertBtn.disabled = false;
    testAlertBtn.textContent = 'Send Test Alert';

    if (response && response.success) {
      showFeedback('Test alert triggered!', 'success');
    } else {
      showFeedback('Failed: ' + (response?.error || 'Unknown error'), 'error');
    }
  });
}

function openSettings() {
  chrome.runtime.openOptionsPage();
}

function showFeedback(text, type = 'success') {
  popupFeedback.textContent = text;
  popupFeedback.className = `feedback-msg ${type}`;
  popupFeedback.style.display = 'block';
  setTimeout(() => {
    popupFeedback.style.display = 'none';
  }, 2500);
}

function escapeHtml(str) {
  return (str || '').replace(/[&<>'"]/g, tag => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[tag] || tag));
}

const resetCooldownBtn = document.getElementById('resetCooldownBtn');

function resetCooldowns() {
  chrome.storage.local.remove('cooldownHistory', () => {
    showFeedback('Cooldowns reset! All contacts ready to alert.', 'success');
  });
}

// Event Listeners
quickAddBtn.addEventListener('click', addContact);
quickContactInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addContact();
  }
});
testAlertBtn.addEventListener('click', sendTestAlert);
if (resetCooldownBtn) resetCooldownBtn.addEventListener('click', resetCooldowns);
openOptionsBtn.addEventListener('click', openSettings);
openFullSettingsBtn.addEventListener('click', openSettings);

document.addEventListener('DOMContentLoaded', init);
