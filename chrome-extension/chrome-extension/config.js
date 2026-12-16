// Shared audio settings and user preference defaults.
// The API address and key are NOT stored here: the user enters them in Settings
// and they live in chrome.storage.local (see getTranscriptionSettings below).

globalThis.EXTENSION_CONFIG = Object.freeze({
  DEFAULT_SETTINGS: Object.freeze({
    mic: true,
    autoRecord: false
  }),
  TRANSCRIPTION: Object.freeze({
    DEFAULT_API_URL: 'http://localhost:8003',
    HEALTH_CHECK_INTERVAL_MS: 15000,
    // After this many failed uploads a recording is marked "error" and waits for a manual retry.
    MAX_ATTEMPTS: 5,
    RETRY_BASE_DELAY_MS: 30000,
    RETRY_MAX_DELAY_MS: 900000
  }),
  AUDIO: Object.freeze({
    SAMPLE_RATE_HZ: 16000,
    CHANNELS: 1,
    BITS_PER_SAMPLE: 16,
    PLAYBACK_LATENCY_HINT: 'playback',
    MANUAL_MIME_TYPE: 'audio/webm;codecs=opus',
    MANUAL_BITRATE: 96000
  })
});

// Read the Whisper API address and key saved from the Settings page.
// Offscreen documents cannot use chrome.storage, so there the service worker answers on their behalf.
globalThis.getTranscriptionSettings = async function getTranscriptionSettings() {
  let stored;
  if (chrome.storage?.local) {
    stored = await chrome.storage.local.get({ apiUrl: '', apiKey: '' });
  } else {
    stored = (await chrome.runtime.sendMessage({ type: 'GET_TRANSCRIPTION_SETTINGS' })) || {};
  }
  return {
    apiUrl: (stored.apiUrl || EXTENSION_CONFIG.TRANSCRIPTION.DEFAULT_API_URL).trim().replace(/\/+$/, ''),
    apiKey: (stored.apiKey || '').trim()
  };
};
