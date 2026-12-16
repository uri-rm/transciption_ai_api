// Capture, process, and persist recordings from the offscreen document.
const OffscreenRecording = (() => {
  function initialize() {
    const CONFIG = globalThis.EXTENSION_CONFIG;
    // Any normal web page can be recorded; browser-internal pages (chrome://, about:...) cannot.
    const isRecordableUrl = (url) => /^https?:\/\//i.test(url || '');
    
    // Manual mode (popup, tab capture)
    let mediaRecorder = null;
    let audioChunks = [];
    let streams = [];
    let audioContext = null;
    let stopPromise = null;
    
    // Automatic mode (audio chunks sent by the recorder running inside the page)
    let rtc = null;   // { sid, chunks, title, finalizing, endedPromise, markEnded, total }
    let rtcPaused = false;
    let rtcPausedCallId = null;
    
    let startedAt = 0;
    let meta = {};
    let apiAvailable = null;
    let apiCheckInProgress = false;
    let queueProcessing = false;
    let rtcConnected = false;
    
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      switch (message.type) {
        case 'WEBRTC_STATE_CHANGE':
          rtcConnected = message.connected === true;
          sendResponse({ rtcConnected });
          return;
    
        case 'GET_RECORDING_STATUS':
          sendResponse({
            recording: mediaRecorder?.state === 'recording' || (!!rtc && !rtc.finalizing),
            auto: !!rtc,
            startedAt,
            rtcConnected
          });
          return;

        case 'TRANSCRIPTION_SETTINGS_CHANGED':
          // New API address or key from Settings: re-check right away.
          apiAvailable = null;
          checkApiAvailability();
          return;

        case 'GET_API_STATUS':
          sendResponse({ available: apiAvailable === true });
          return;

        case 'RETRY_TRANSCRIPTION':
          retryTranscription(message.recordingId)
            .then(sendResponse)
            .catch((error) => sendResponse({ ok: false, error: String(error.message || error) }));
          return true;
    
        case 'START_RECORDING':
          console.info('[offscreen] Start recording requested.');
          startCallRecording(message)
            .then((r) => sendResponse(r))
            .catch((err) => sendResponse({ recording: false, error: err.toString() }));
          return true;
    
        case 'STOP_RECORDING':
          console.info('[offscreen] Stop recording requested.');
          rtcPaused = false;
          rtcPausedCallId = null;
          (rtc ? stopRtc(message.immediate === true) : stopRecording()).then((r) => sendResponse(r));
          return true;
    
        case 'RTC_CALL_ENDED':
          rtcPaused = false;
          rtcPausedCallId = null;
          return;
    
        // Automatic mode 
        case 'RTC_BEGIN':
          rtcBegin(message).then((r) => sendResponse(r));
          return true;
    
        case 'RTC_CHUNK':
          if (rtc && message.sid === rtc.sid && !rtc.finalizing) {
            rtc.chunks.push({ seq: message.seq, bytes: base64ToBytes(message.data) });
          }
          return;
    
        case 'RTC_ENDED':
          if (rtc && message.sid === rtc.sid) {
            rtc.total = message.total;
            rtc.markEnded();
            stopRtc(true, message.reason === 'offline' || message.reason === 'connection-lost').then(sendResponse);
          } else {
            sendResponse({ recording: false, saved: false });
          }
          return true;
      }
    });
    
    function base64ToBytes(b64) {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    
    // Automatic mode
    async function rtcBegin({ sid, partNumber, title, url }) {
      if (!isRecordableUrl(url)) return { ok: false, error: 'This page cannot be recorded' };
      if (mediaRecorder || rtc || stopPromise || (rtcPaused && (!rtcPausedCallId || !sid.startsWith(`${rtcPausedCallId}_part_`)))) {
        console.warn('[offscreen] Automatic start rejected; another recording is in progress.');
        return { ok: false, error: 'A recording is already in progress' };
      }
    
      // Claim the slot before any await so two sessions cannot start together.
      let markEnded;
      const endedPromise = new Promise((resolve) => { markEnded = resolve; });
      const sessionId = `part${Math.max(1, Number(partNumber) || 1)}`;
      rtc = { sid, chunks: [], title: title || 'call', sessionId, finalizing: false, endedPromise, markEnded, total: null };
      rtcPaused = false;
      rtcPausedCallId = null;
      startedAt = Date.now();
      meta = { title: rtc.title, micOk: null, sessionId };
    
      chrome.runtime.sendMessage({ type: 'RECORDING_STATE_CHANGED', recording: true })
        .catch((err) => console.error('[offscreen] Could not update the badge state.', err));
      console.info('[offscreen] Automatic recording started.', { sid });
      return { ok: true, startedAt };
    }
    
    function stopRtc(immediate, paused = false) {
      if (!rtc) return Promise.resolve({ recording: false, saved: false });
      if (rtc.stopPromise) return rtc.stopPromise;
    
      const session = rtc;
      session.stopPromise = (async () => {
        // Popup stop: give the page a moment to flush its last chunk.
        if (!immediate) await Promise.race([session.endedPromise, sleep(2500)]);
        // Wait briefly for chunks still travelling.
        for (let i = 0; i < 15 && session.total != null && session.chunks.length < session.total; i++) await sleep(100);
    
        session.finalizing = true;
        chrome.runtime.sendMessage({ type: 'RECORDING_STATE_CHANGED', recording: false, paused })
          .catch((err) => console.error('[offscreen] Could not clear the badge.', err));
    
        let result;
        const parts = session.chunks.sort((a, b) => a.seq - b.seq).map((c) => c.bytes);
        if (!parts.length) {
          result = { recording: false, saved: false, error: 'No audio was received' };
        } else {
          result = await persistRecording(new Blob(parts, { type: 'audio/webm' }), session.title, session.sessionId);
        }
        startedAt = 0;
        rtc = null;
        rtcPaused = paused;
        rtcPausedCallId = paused ? session.sid.replace(/_part_\d+$/, '') : null;
        return result;
      })();
      return session.stopPromise;
    }
    
    // Manual mode (tab capture, started from the popup)
    async function startCallRecording({ streamId, mic, title, url, sessionId }) {
      if (!isRecordableUrl(url)) return { recording: false, error: 'This page cannot be recorded' };
    
      if (mediaRecorder || rtc || rtcPaused) {
        console.warn('[offscreen] Start rejected; a recording is already active.');
        return { recording: false, error: 'A recording is already in progress' };
      }
      try {
        console.info('[offscreen] Requesting tab audio.');
    
        // Capture tab audio.
        const streamTab = await navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
          video: false
        });
        streams = [streamTab];
        console.info('[offscreen] Tab audio obtained.');
    
        // Listen for the track ending due to a tab reload or closure.
        const tabAudioTrack = streamTab.getAudioTracks()[0];
        if (tabAudioTrack) {
          tabAudioTrack.addEventListener('ended', () => {
            console.info('[offscreen] Tab audio track ended (reload/close). Stopping recording...');
            stopRecording();
          });
        }
    
        // Microphone (optional).
        let micOk = null;
        let streamMic = null;
        if (mic) {
          try {
            streamMic = await navigator.mediaDevices.getUserMedia({
              audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            });
            streams.push(streamMic);
            micOk = true;
            console.info('[offscreen] Microphone obtained.');
          } catch (micErr) {
            console.warn('[offscreen] Microphone unavailable; recording tab audio only:', micErr);
            micOk = false;
          }
        }
    
        // Mix audio sources.
        audioContext = new AudioContext({ latencyHint: CONFIG.AUDIO.PLAYBACK_LATENCY_HINT });
        if (audioContext.state === 'suspended') await audioContext.resume();
        const destination = audioContext.createMediaStreamDestination();
    
        const sourceTab = audioContext.createMediaStreamSource(streamTab);
        sourceTab.connect(destination);
        sourceTab.connect(audioContext.destination);
    
        if (streamMic) audioContext.createMediaStreamSource(streamMic).connect(destination);
    
        audioChunks = [];
        mediaRecorder = new MediaRecorder(destination.stream, {
          mimeType: CONFIG.AUDIO.MANUAL_MIME_TYPE,
          audioBitsPerSecond: CONFIG.AUDIO.MANUAL_BITRATE
        });
        mediaRecorder.ondataavailable = (e) => e.data?.size > 0 && audioChunks.push(e.data);
        mediaRecorder.start(1000);
    
        chrome.runtime.sendMessage({ type: 'RECORDING_STATE_CHANGED', recording: true })
          .catch((err) => console.error('[offscreen] Could not update the badge state.', err));
    
        startedAt = Date.now();
        const normalizedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'part1';
        meta = { title: title || 'call', micOk, sessionId: normalizedSessionId };
        console.info('[offscreen] Recording started.', { startedAt, microphoneIncluded: micOk === true, sessionId: normalizedSessionId });
        return { recording: true, startedAt, micOk, sessionId: normalizedSessionId };
      } catch (err) {
        console.error('[offscreen] Could not start capture.', { error: String(err.message || err) });
        releaseResources();
        mediaRecorder = null;
        throw err;
      }
    }
    
    function stopRecording() {
      if (stopPromise) {
        console.info('[offscreen] Stop already in progress; returning the existing operation.');
        return stopPromise;
      }
      if (!mediaRecorder || mediaRecorder.state === 'inactive') {
        console.info('[offscreen] Stop skipped; no active recording.');
        return Promise.resolve({ recording: false, saved: false });
      }
    
      const recorder = mediaRecorder;
      console.info('[offscreen] Stopping recorder and processing audio...');
      stopPromise = new Promise((resolve) => {
        recorder.onstop = async () => {
          console.info('[offscreen] Recorder stopped.', { chunkCount: audioChunks.length });
    
          chrome.runtime.sendMessage({ type: 'RECORDING_STATE_CHANGED', recording: false })
            .catch((err) => console.error('[offscreen] Could not clear the badge.', err));
    
          releaseResources();
          mediaRecorder = null;
          startedAt = 0;
          const raw = new Blob(audioChunks, { type: 'audio/webm' });
          audioChunks = [];
          resolve(await persistRecording(raw, meta.title));
          stopPromise = null;
        };
        recorder.stop();
      });
      return stopPromise;
    }
    
    function releaseResources() {
      streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
      streams = [];
      if (audioContext && audioContext.state !== 'closed') audioContext.close();
      audioContext = null;
    }
    
    // Shared: WebM -> WAV, save, announce
    async function persistRecording(rawWebm, title, sessionId = meta.sessionId || 'part1') {
      try {
        const wav = await convertWebMToWav(rawWebm);
        const bytesPerSecond = CONFIG.AUDIO.SAMPLE_RATE_HZ * CONFIG.AUDIO.CHANNELS * CONFIG.AUDIO.BITS_PER_SAMPLE / 8;
        const duration = (wav.size - 44) / bytesPerSecond;
        const createdAt = Date.now();
        const recording = {
          blob: wav,
          duration,
          createdAt,
          title,
          sessionId,
          recordingId: crypto.randomUUID(),
          transcriptionStatus: 'queued',
          attempts: 0,
          nextAttemptAt: 0
        };
        // The WAV is only a temporary upload-queue entry; it is deleted once the transcription is saved.
        await DB.putRecording(recording);
        chrome.runtime.sendMessage({ type: 'RECORDING_SAVED', createdAt, sessionId }).catch(() => {});

        checkApiAvailability();

        console.info('[offscreen] Recording processed and queued for transcription.', {
          durationSeconds: Number(duration.toFixed(2)),
          sizeBytes: wav.size
        });
        return { recording: false, saved: true };
      } catch (err) {
        console.error('[offscreen] Could not process or save audio.', { error: String(err.message || err) });
        return { recording: false, saved: false, error: err.toString() };
      }
    }

    async function checkApiAvailability() {
      if (apiCheckInProgress) return;
      apiCheckInProgress = true;
      let available = false;
      let failure;
      try {
        const { apiUrl } = await getTranscriptionSettings();
        const response = await fetch(`${apiUrl}/health`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`Health check returned HTTP ${response.status}`);
        const health = await response.json();
        available = health.status === 'ok';
        if (!available) throw new Error('Health check did not report status "ok"');
      } catch (error) {
        failure = error;
      } finally {
        apiCheckInProgress = false;
      }

      if (!available && apiAvailable !== false) {
        console.warn('[offscreen] Transcription API is unavailable.', failure);
      }
      if (apiAvailable !== available) {
        apiAvailable = available;
        chrome.runtime.sendMessage({ type: 'API_STATUS_CHANGED', available }).catch(() => {});
      }
      if (available) await processQueuedRecordings();
    }

    async function processQueuedRecordings() {
      if (queueProcessing || apiAvailable !== true) return;
      queueProcessing = true;
      try {
        const recordings = (await DB.getRecordings())
          .filter((recording) => recording.transcriptionStatus === 'queued' && (recording.nextAttemptAt || 0) <= Date.now())
          .sort((a, b) => a.createdAt - b.createdAt);
        for (const recording of recordings) {
          if (apiAvailable !== true) break;
          await transcribeRecording(recording);
        }
      } catch (error) {
        console.error('[offscreen] Could not process queued recordings.', error);
      } finally {
        queueProcessing = false;
      }
    }

    // Count a failed upload. After MAX_ATTEMPTS the recording waits for a manual retry; before that it is
    // retried later with exponential backoff.
    async function markUploadFailed(recording, message) {
      const { MAX_ATTEMPTS, RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS } = CONFIG.TRANSCRIPTION;
      const attempts = (recording.attempts || 0) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await DB.putRecording({ ...recording, transcriptionStatus: 'error', attempts, transcriptionError: message });
        chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_FAILED', error: message }).catch(() => {});
        return;
      }
      const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempts - 1), RETRY_MAX_DELAY_MS);
      await DB.putRecording({
        ...recording,
        transcriptionStatus: 'queued',
        attempts,
        nextAttemptAt: Date.now() + delay,
        transcriptionError: message
      });
    }

    async function transcribeRecording(recording) {
      await DB.putRecording({ ...recording, transcriptionStatus: 'uploading', transcriptionError: '' });
      chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_STARTED' }).catch(() => {});
      const { apiUrl, apiKey } = await getTranscriptionSettings();
      const form = new FormData();
      form.append('file', recording.blob, `${recording.recordingId}.wav`);
      form.append('recording_id', recording.recordingId);
      form.append('title', recording.title || 'Call recording');
      form.append('session_id', recording.sessionId || 'part1');
      form.append('recorded_at', String(recording.createdAt));
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};

      let response;
      try {
        response = await fetch(`${apiUrl}/transcribe/`, { method: 'POST', headers, body: form });
      } catch (error) {
        await markUploadFailed(recording, String(error.message || error));
        apiAvailable = false;
        chrome.runtime.sendMessage({ type: 'API_STATUS_CHANGED', available: false }).catch(() => {});
        return;
      }

      const result = await response.json().catch(() => ({}));
      if (!response.ok && response.status >= 500) {
        await markUploadFailed(recording, result.detail || result.error || `Whisper API error ${response.status}`);
        apiAvailable = false;
        chrome.runtime.sendMessage({ type: 'API_STATUS_CHANGED', available: false }).catch(() => {});
        return;
      }
      if (!response.ok) {
        const message = response.status === 401
          ? 'Invalid API key. Check it in Settings, then retry.'
          : result.detail || result.error || `Whisper API error ${response.status}`;
        await DB.putRecording({ ...recording, transcriptionStatus: 'error', transcriptionError: message });
        chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_FAILED', error: message }).catch(() => {});
        return;
      }

      // The transcription now lives on the server, so the local audio is no longer needed.
      await DB.deleteRecording(recording.recordingId);
      chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_SAVED' }).catch(() => {});
    }

    async function retryTranscription(recordingId) {
      const recording = (await DB.getRecordings()).find((item) => item.recordingId === recordingId);
      if (!recording) return { ok: false, error: 'Recording not found' };
      await DB.putRecording({
        ...recording,
        transcriptionStatus: 'queued',
        attempts: 0,
        nextAttemptAt: 0,
        transcriptionError: ''
      });
      checkApiAvailability();
      return { ok: true };
    }

    // On startup: interrupted uploads go back to the queue; audio of recordings already transcribed
    // (left by older versions) is deleted.
    async function recoverInterruptedUploads() {
      const recordings = await DB.getRecordings();
      for (const recording of recordings) {
        if (recording.transcriptionStatus === 'uploading') {
          await DB.putRecording({ ...recording, transcriptionStatus: 'queued' });
        } else if (recording.transcriptionStatus === 'done') {
          await DB.deleteRecording(recording.recordingId);
        }
      }
    }

    recoverInterruptedUploads()
      .then(checkApiAvailability)
      .catch((error) => console.error('[offscreen] Could not restore queued recordings.', error));
    setInterval(checkApiAvailability, CONFIG.TRANSCRIPTION.HEALTH_CHECK_INTERVAL_MS);

    // WebM -> WAV PCM 16-bit, mono, 16 kHz
    async function convertWebMToWav(blob) {
      const TARGET_RATE = CONFIG.AUDIO.SAMPLE_RATE_HZ;
      const tempCtx = new AudioContext();
      const decoded = await tempCtx.decodeAudioData(await blob.arrayBuffer());
      tempCtx.close();
    
      const offline = new OfflineAudioContext(CONFIG.AUDIO.CHANNELS, Math.ceil(decoded.duration * TARGET_RATE), TARGET_RATE);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start();
      const pcm = (await offline.startRendering()).getChannelData(0);
    
      const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
      const str = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
      str(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      str(36, 'data'); view.setUint32(40, pcm.length * 2, true);
      for (let i = 0; i < pcm.length; i++) {
        const s = Math.max(-1, Math.min(1, pcm[i]));
        view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
      return new Blob([view], { type: 'audio/wav' });
    }
    
  }
  return { initialize };
})();
