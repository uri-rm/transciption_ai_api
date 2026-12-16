const PAGE_SIZE = 20;
let offset = 0;

const $ = (id) => document.getElementById(id);
const list = $('transcriptionList');
const status = $('transcriptionStatus');
const pagination = $('transcriptionPagination');
const pendingSection = $('pendingSection');
const pendingList = $('pendingList');
const pendingStatus = $('pendingStatus');

function setStatus(message, kind = '') {
  status.textContent = message;
  status.className = `transcription-status ${kind}`;
}

async function apiRequest(path, options = {}) {
  const { apiUrl, apiKey } = await getTranscriptionSettings();
  if (!apiKey) throw new Error('No API key set. Add it in Settings.');
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${apiKey}`);

  const response = await fetch(`${apiUrl}${path}`, { ...options, headers });
  if (!response.ok) {
    if (response.status === 401) throw new Error('Invalid API key. Check it in Settings.');
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail || error.error || `API error ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
}

function formatDate(recording) {
  const timestamp = Number(recording.recorded_at) || Date.parse(recording.created_at);
  if (!Number.isFinite(timestamp)) return 'Date unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);
}

function renderTranscription(recording) {
  const article = document.createElement('article');
  article.className = 'transcription-item';

  const heading = document.createElement('div');
  heading.className = 'transcription-item-heading';
  const title = document.createElement('h2');
  title.textContent = recording.title || 'Call recording';
  const remove = document.createElement('button');
  remove.className = 'transcription-delete';
  remove.type = 'button';
  remove.textContent = 'Delete';
  remove.setAttribute('aria-label', `Delete transcription: ${title.textContent}`);
  remove.addEventListener('click', () => deleteTranscription(recording));
  heading.append(title, remove);

  const metadata = document.createElement('p');
  metadata.className = 'transcription-metadata';
  const details = [
    formatDate(recording),
    recording.language || 'Unknown language',
    `${Number(recording.duration_seconds || 0).toFixed(1)} sec`,
    recording.session_id
  ].filter(Boolean);
  metadata.textContent = details.join(' | ');

  const text = document.createElement('p');
  text.className = 'transcription-text';
  text.textContent = recording.text;
  article.append(heading, metadata, text);
  return article;
}

const STATUS_LABELS = {
  queued: 'Waiting for the API',
  uploading: 'Transcribing...',
  error: 'Failed'
};

// A recording that is still waiting for its transcription. No audio player or download: only status and actions.
function renderPendingRecording(recording) {
  const article = document.createElement('article');
  article.className = 'transcription-item';

  const heading = document.createElement('div');
  heading.className = 'transcription-item-heading';
  const title = document.createElement('h2');
  title.textContent = recording.title || 'Call recording';
  const remove = document.createElement('button');
  remove.className = 'transcription-delete';
  remove.type = 'button';
  remove.textContent = 'Discard';
  remove.addEventListener('click', async () => {
    if (!window.confirm('Discard this recording? It has not been transcribed and cannot be recovered.')) return;
    try {
      await DB.deleteRecording(recording.recordingId);
      await loadPending();
    } catch (error) {
      pendingStatus.textContent = `Could not discard the recording: ${error.message || error}`;
    }
  });
  heading.append(title, remove);

  const metadata = document.createElement('p');
  metadata.className = 'transcription-metadata';
  metadata.textContent = [
    new Date(recording.createdAt).toLocaleString(),
    `${Number(recording.duration || 0).toFixed(1)} sec`,
    STATUS_LABELS[recording.transcriptionStatus] || recording.transcriptionStatus
  ].join(' | ');
  article.append(heading, metadata);

  if (recording.transcriptionError) {
    const error = document.createElement('p');
    error.className = 'transcription-text';
    error.textContent = recording.transcriptionError;
    article.append(error);
  }

  if (recording.transcriptionStatus === 'error') {
    const retry = document.createElement('button');
    retry.className = 'recorder-button';
    retry.type = 'button';
    retry.textContent = 'Retry transcription';
    retry.addEventListener('click', async () => {
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'RETRY_TRANSCRIPTION',
          recordingId: recording.recordingId
        });
        if (!result?.ok) {
          pendingStatus.textContent = result?.error || 'Could not retry this transcription.';
          return;
        }
        await loadPending();
      } catch (error) {
        pendingStatus.textContent = `Could not retry this transcription: ${error.message || error}`;
      }
    });
    article.append(retry);
  }
  return article;
}

async function loadPending() {
  try {
    const recordings = (await DB.getRecordings()).sort((a, b) => b.createdAt - a.createdAt);
    pendingList.replaceChildren(...recordings.map(renderPendingRecording));
    pendingSection.hidden = recordings.length === 0;
    pendingStatus.textContent = recordings.length
      ? `${recordings.length} recording${recordings.length === 1 ? '' : 's'} waiting. Audio is deleted as soon as its transcription is saved.`
      : '';
  } catch (error) {
    pendingSection.hidden = false;
    pendingStatus.textContent = `Could not load pending recordings: ${error.message || error}`;
  }
}

async function loadTranscriptions() {
  await loadPending();
  setStatus('Loading transcriptions...');
  list.replaceChildren();
  pagination.hidden = true;
  try {
    const result = await apiRequest(`/transcriptions?limit=${PAGE_SIZE}&offset=${offset}`);
    if (result.items.length === 0 && offset > 0) {
      offset = Math.max(0, offset - PAGE_SIZE);
      return loadTranscriptions();
    }

    if (result.items.length === 0) {
      setStatus('No transcriptions yet. New recordings will appear here after processing.');
    } else {
      list.replaceChildren(...result.items.map(renderTranscription));
      const first = offset + 1;
      const last = Math.min(offset + result.items.length, result.total);
      $('pageSummary').textContent = `${first}-${last} of ${result.total}`;
      $('previousPage').disabled = offset === 0;
      $('nextPage').disabled = offset + result.items.length >= result.total;
      pagination.hidden = false;
      setStatus(`${result.total} saved transcription${result.total === 1 ? '' : 's'}`);
    }
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

async function deleteTranscription(recording) {
  if (!window.confirm(`Delete the transcription for "${recording.title || 'Call recording'}"?`)) return;
  try {
    await apiRequest(`/transcriptions/${encodeURIComponent(recording.id)}`, { method: 'DELETE' });
    await loadTranscriptions();
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

$('refreshTranscriptions').addEventListener('click', loadTranscriptions);
$('previousPage').addEventListener('click', () => {
  offset = Math.max(0, offset - PAGE_SIZE);
  loadTranscriptions();
});
$('nextPage').addEventListener('click', () => {
  offset += PAGE_SIZE;
  loadTranscriptions();
});
$('transcriptionSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('closeTranscriptions').addEventListener('click', () => window.close());

(async () => {
  document.body.classList.add('dark-mode');
  await loadTranscriptions();
})();

chrome.runtime.onMessage.addListener((message) => {
  if (['RECORDING_SAVED', 'TRANSCRIPTION_STARTED', 'TRANSCRIPTION_SAVED', 'TRANSCRIPTION_FAILED'].includes(message?.type)) {
    loadPending();
    if (message.type === 'TRANSCRIPTION_SAVED') loadTranscriptions();
  }
});
