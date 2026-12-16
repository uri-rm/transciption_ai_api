// Initialize settings controls and persist extension preferences.
const $ = (id) => document.getElementById(id);
const CONFIG = globalThis.EXTENSION_CONFIG;

async function initializeAutoRecord() {
  const { autoRecord } = await chrome.storage.local.get({ autoRecord: CONFIG.DEFAULT_SETTINGS.autoRecord });
  const status = $('autoRecordMsg');
  const describe = (enabled) => {
    status.textContent = enabled
      ? 'Automatic recording is on. Calls on any website are recorded as soon as they connect.'
      : 'Automatic recording is off. Use the popup to record manually.';
    status.className = 'settings-message recorder-status ' + (enabled ? 'ok' : '');
  };

  $('autoRecord').checked = autoRecord === true;
  describe(autoRecord === true);

  // Pages pick the change up immediately (rtc-bridge.js listens to storage), no reload needed.
  $('autoRecord').addEventListener('change', async () => {
    const enabled = $('autoRecord').checked;
    await chrome.storage.local.set({ autoRecord: enabled });
    describe(enabled);
  });
}

async function initializeApiSettings() {
  const { apiUrl, apiKey } = await chrome.storage.local.get({ apiUrl: '', apiKey: '' });
  $('apiUrl').value = apiUrl;
  $('apiUrl').placeholder = CONFIG.TRANSCRIPTION.DEFAULT_API_URL;
  $('apiKey').value = apiKey;

  const say = (text, kind) => {
    $('apiMsg').textContent = text;
    $('apiMsg').className = 'settings-message recorder-status ' + (kind || '');
  };

  $('saveApi').addEventListener('click', async () => {
    const url = ($('apiUrl').value.trim() || CONFIG.TRANSCRIPTION.DEFAULT_API_URL).replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error('Unsupported protocol');
    } catch (_) {
      return say('Enter a valid address such as http://localhost:8003 or https://api.example.com', 'err');
    }

    // https and localhost are already allowed by the manifest; other http hosts need the user's approval.
    const isLocal = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (parsed.protocol === 'http:' && !isLocal) {
      const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
      if (!granted) return say('Permission to contact that server was denied.', 'err');
    }

    await chrome.storage.local.set({
      apiUrl: url === CONFIG.TRANSCRIPTION.DEFAULT_API_URL ? '' : url,
      apiKey: $('apiKey').value.trim()
    });
    say('Saved.', 'ok');
  });
}

initializeAutoRecord();
initializeApiSettings();

$('grant').addEventListener('click', async () => {
  const out = $('micMsg');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    out.textContent = 'Microphone permission granted.';
    out.className = 'recorder-status ok';
  } catch (err) {
    out.textContent = 'Permission denied. Allow microphone access in Chrome extension settings.';
    out.className = 'recorder-status err';
  }
});