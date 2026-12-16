// Handle popup recording controls, status updates, and page navigation.
const $ = (id) => document.getElementById(id);
const DEFAULTS = { ...EXTENSION_CONFIG.DEFAULT_SETTINGS };
const PERSISTED = ['mic'];

let timerId = null;

const msg = (m) => chrome.runtime.sendMessage(m);
const fmt = (s) => { s = Math.floor(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
function setStatus(text, kind = '') { $('status').textContent = text; $('status').className = 'recorder-status ' + kind; }
function setNote(text) { $('note').hidden = !text; $('note').textContent = text || ''; }
function openSettingsLink(text) {
  const note = $('note');
  note.hidden = false;
  note.textContent = text + ' ';
  const link = document.createElement('a');
  link.href = '#';
  link.textContent = 'Open settings';
  link.addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  note.append(link);
}
function setApiStatus(available) {
  $('apiStatus').textContent = available
    ? 'Transcription API available'
    : 'API unavailable — recordings wait on this device until it is back';
  $('apiStatus').classList.toggle('is-available', available);
}

function setRecordingControls(isRecording, startedAt) {
  $('start').disabled = isRecording;
  $('stop').disabled = !isRecording;
  $('recorderControls').classList.toggle('is-recording', isRecording);
  $('mic').disabled = isRecording;
  $('dot').classList.toggle('live', isRecording);
  clearInterval(timerId);
  if (isRecording) {
    const tick = () => ($('timer').textContent = fmt((Date.now() - startedAt) / 1000));
    tick(); timerId = setInterval(tick, 500);
    setStatus('Recording…', 'rec');
  }
}

// Events 
$('start').addEventListener('click', async () => {
  setNote('');
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id || /^(chrome|edge|about|chrome-extension):/.test(tab.url || '')) {
      return setNote('Open your video call tab (Meet, Zoom web, Teams…) and try again.');
    }
    await msg({ type: 'PREPARE_OFFSCREEN' });
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const r = await msg({ type: 'START_RECORDING', streamId, mic: $('mic').checked, title: tab.title, url: tab.url });
    if (!r?.recording) throw new Error(r?.error || 'Could not start recording.');

    setRecordingControls(true, r.startedAt);
    if (r.micOk === false) {
      openSettingsLink('Microphone permission is unavailable; only tab audio will be recorded.');
    }
  } catch (err) {
    console.error('[popup] Error starting recording:', err);
    setStatus('Could not start recording', 'err');
    setNote(String(err.message || err));
  }
});

$('stop').addEventListener('click', async () => {
  $('stop').disabled = true;
  setStatus('Processing audio…');
  try {
    const r = await msg({ type: 'STOP_RECORDING' });
    setRecordingControls(false);
    if (!r?.saved) return setStatus('Could not save recording', 'err'), setNote(r?.error || '');
    setStatus('Recording saved; transcribing when the API is available', 'ok');
  } catch (err) {
    console.error('[popup] Error while stopping:', err);
    setRecordingControls(false);
  }
});

$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('help').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('views/help.html') }));
$('viewTranscriptions').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('views/transcriptions.html') });
});

// Live updates (automatic mode starts and stops without the popup) 
async function syncState() {
  const st = await msg({ type: 'GET_RECORDING_STATUS' }).catch(() => null);
  setRecordingControls(st?.recording === true, st?.startedAt);
  if (st?.recording) {
    setStatus(st.auto ? 'Recording automatically…' : 'Recording…', 'rec');
  }
}

chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === 'RECORDING_STATE_CHANGED') syncState();
  else if (m?.type === 'API_STATUS_CHANGED') setApiStatus(m.available === true);
  else if (m?.type === 'RECORDING_SAVED') setStatus('Recording saved; transcribing when the API is available', 'ok');
  else if (m?.type === 'TRANSCRIPTION_STARTED') setStatus('Transcribing recording…');
  else if (m?.type === 'TRANSCRIPTION_SAVED') setStatus('Transcription saved', 'ok');
  else if (m?.type === 'TRANSCRIPTION_FAILED') {
    setStatus('Recording saved; transcription failed', 'err');
    setNote(m.error || 'Check the API address and key in Settings.');
  }
});

// Initialization 
(async () => {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  document.body.classList.add('dark-mode');
  PERSISTED.forEach((id) => {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = cfg[id]; else el.value = cfg[id];
    el.addEventListener('change', () => chrome.storage.local.set({ [id]: el.type === 'checkbox' ? el.checked : el.value }));
  });
  try {
    await msg({ type: 'PREPARE_OFFSCREEN' });
    const st = await msg({ type: 'GET_RECORDING_STATUS' });
    const apiStatus = await msg({ type: 'GET_API_STATUS' });
    setApiStatus(apiStatus?.available === true);
    setRecordingControls(st?.recording === true, st?.startedAt);
    if (st?.recording && st.auto) setStatus('Recording automatically…', 'rec');
  } catch (err) { console.error('[popup] Error synchronizing recording state:', err); }
})();
