// Capture WebRTC call audio and send recorded segments to the extension bridge.
(function () {
  console.log('[AR hook] Installed');

  const OriginalPeerConnection = window.RTCPeerConnection;
  if (!OriginalPeerConnection) return;

  // Every live remote audio track of the call. Sites such as Meet or Jitsi deliver one track per
  // participant, so all of them are mixed into the recording, not only the last one that arrived.
  const remoteTracks = new Set();
  // The audio graph of the segment being recorded, so tracks that arrive later can join it.
  let mix = null;
  // Automatic recording is opt-in (Settings). The bridge tells us the current value.
  let autoRecordEnabled = false;
  let callId = null;
  let partNumber = 0;
  let recorder = null;
  let segment = null;
  let networkAvailable = navigator.onLine;
  let connected = networkAvailable;
  let activePeerConnection = null;
  let startPromise = null;
  let commandQueue = Promise.resolve();
  const pendingFinalizations = new Map();

  const HookedPeerConnection = function (...args) {
    const pc = new OriginalPeerConnection(...args);

    pc.addEventListener('track', (event) => {
      if (event.track && event.track.kind === 'audio') {
        activePeerConnection = pc;
        const track = event.track;
        remoteTracks.add(track);
        track.addEventListener('ended', () => {
          remoteTracks.delete(track);
          detachFromMix(track);
        });
        attachToMix(track);
        if (!callId) {
          callId = `session_${Date.now()}`;
          partNumber = 0;
        }
        connected = networkAvailable && pc.connectionState === 'connected';
        if (connected) startSegment();
      }
    });

    pc.addEventListener('connectionstatechange', () => {
      if (pc !== activePeerConnection) return;
      connected = networkAvailable && pc.connectionState === 'connected';
      if (connected) {
        commandQueue = commandQueue
          .then(() => startSegment())
          .catch((err) => console.error('[AR hook] Could not resume recording:', err));
      } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        commandQueue = commandQueue
          .then(() => stopSegment('connection-lost'))
          .catch((err) => console.error('[AR hook] Could not pause recording:', err));
      } else if (pc.connectionState === 'closed') {
        commandQueue = commandQueue
          .then(() => handleCommand('stop'))
          .catch((err) => console.error('[AR hook] Could not stop recording:', err));
      }
    });

    // Chrome does not fire 'connectionstatechange' when the page calls pc.close(), so end the call here.
    const originalClose = pc.close.bind(pc);
    pc.close = function () {
      originalClose();
      if (pc === activePeerConnection) endCall();
      return undefined;
    };

    return pc;
  };

  function endCall() {
    commandQueue = commandQueue
      .then(() => handleCommand('stop'))
      .catch((err) => console.error('[AR hook] Could not stop recording:', err));
  }

  // Safety net: the page may drop the connection without close() (tracks just end).
  let emptySince = 0;
  setInterval(() => {
    if (!callId) { emptySince = 0; return; }
    const pc = activePeerConnection;
    const dead = (pc && pc.connectionState === 'closed') || (remoteTracks.size === 0 && recorder?.state === 'recording');
    if (!dead) { emptySince = 0; return; }
    emptySince = emptySince || Date.now();
    if (Date.now() - emptySince > 3000) { emptySince = 0; endCall(); }
  }, 1000);

  // Spreading a large array into String.fromCharCode overflows the call stack, so convert in small blocks.
  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  HookedPeerConnection.prototype = OriginalPeerConnection.prototype;
  // Keep static members such as RTCPeerConnection.generateCertificate() that some call SDKs use.
  Object.setPrototypeOf(HookedPeerConnection, OriginalPeerConnection);
  window.RTCPeerConnection = HookedPeerConnection;
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = HookedPeerConnection;

  function attachToMix(track) {
    if (!mix || mix.attached.has(track) || track.readyState !== 'live') return;
    const stream = new MediaStream([track]);
    // Chrome only feeds Web Audio from a remote WebRTC stream if something also consumes it;
    // a detached, muted <audio> element does that without making any sound.
    const element = new Audio();
    element.muted = true;
    element.srcObject = stream;
    element.play().catch(() => {});
    const source = mix.audioContext.createMediaStreamSource(stream);
    source.connect(mix.destination);
    mix.attached.set(track, { source, element });
  }

  function detachFromMix(track) {
    const entry = mix?.attached.get(track);
    if (!entry) return;
    try { entry.source.disconnect(); } catch (_) { /* already disconnected */ }
    entry.element.srcObject = null;
    mix.attached.delete(track);
  }

  function releaseMix(audioContext) {
    if (!mix || mix.audioContext !== audioContext) return;
    for (const track of [...mix.attached.keys()]) detachFromMix(track);
    mix = null;
  }

  async function startSegment() {
    if (startPromise) return startPromise;
    if (!autoRecordEnabled || !connected || remoteTracks.size === 0 || recorder?.state === 'recording') return;

    const startedCallId = callId;
    startPromise = (async () => {
      let micStream = null;
      let audioContext = null;
      try {
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
          });
        } catch (micErr) {
          console.warn('[AR hook] Local microphone unavailable, recording call audio only:', micErr);
        }

        if (!autoRecordEnabled || !connected || callId !== startedCallId || remoteTracks.size === 0) {
          micStream?.getTracks().forEach((track) => track.stop());
          return;
        }

        audioContext = new AudioContext();
        if (audioContext.state === 'suspended') await audioContext.resume();
        const destination = audioContext.createMediaStreamDestination();
        mix = { audioContext, destination, attached: new Map() };
        remoteTracks.forEach(attachToMix);
        if (micStream) audioContext.createMediaStreamSource(micStream).connect(destination);

        const currentPart = partNumber + 1;
        const sid = `${callId}_part_${currentPart}`;
        const mediaRecorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm;codecs=opus' });
        let seq = 0;
        const currentSegment = { sid, partNumber: currentPart, stopReason: 'manual' };
        recorder = mediaRecorder;
        segment = currentSegment;
        partNumber = currentPart;

        mediaRecorder.ondataavailable = async (event) => {
          if (!event.data || event.data.size === 0) return;
          const chunkSequence = seq++;
          const buffer = await event.data.arrayBuffer();
          const data = arrayBufferToBase64(buffer);
          window.postMessage({ type: 'RTC_HOOK_CHUNK', sid, seq: chunkSequence, data }, '*');
        };

        mediaRecorder.onstop = () => {
          if (micStream) micStream.getTracks().forEach((track) => track.stop());
          releaseMix(audioContext);
          if (audioContext && audioContext.state !== 'closed') audioContext.close();
          if (recorder === mediaRecorder) recorder = null;
          if (segment === currentSegment) segment = null;
          window.postMessage({
            type: 'RTC_HOOK_ENDED',
            sid,
            partNumber: currentPart,
            total: seq,
            reason: currentSegment.stopReason
          }, '*');
        };

        mediaRecorder.start(1000);
        window.postMessage({
          type: 'RTC_HOOK_STARTED',
          sid,
          partNumber: currentPart,
          title: document.title,
          url: window.location.href
        }, '*');
        console.log('[AR hook] Recording segment started:', currentPart);
      } catch (err) {
        if (micStream) micStream.getTracks().forEach((track) => track.stop());
        releaseMix(audioContext);
        if (audioContext && audioContext.state !== 'closed') audioContext.close();
        console.error('[AR hook] Error starting mixed audio recording:', err);
      }
    })().finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  async function stopSegment(reason) {
    if (startPromise) await startPromise;
    const activeRecorder = recorder;
    const activeSegment = segment;
    if (!activeRecorder || !activeSegment || activeRecorder.state === 'inactive') return;

    activeSegment.stopReason = reason;
    const key = `${activeSegment.sid}:${activeSegment.partNumber}`;
    const finalized = new Promise((resolve) => pendingFinalizations.set(key, resolve));
    activeRecorder.stop();
    await finalized;
  }

  async function handleCommand(command) {
    if (command === 'pause') {
      networkAvailable = false;
      connected = false;
      await stopSegment('offline');
      return;
    }

    if (command === 'resume') {
      networkAvailable = true;
      connected = !activePeerConnection || activePeerConnection.connectionState === 'connected';
      if (connected && remoteTracks.size > 0) await startSegment();
      return;
    }

    if (command === 'stop') {
      connected = false;
      const hasActiveSegment = recorder?.state === 'recording';
      await stopSegment('manual');
      if (!hasActiveSegment && callId) {
        window.postMessage({ type: 'RTC_HOOK_CALL_ENDED', sid: callId }, '*');
      }
      remoteTracks.clear();
      callId = null;
      partNumber = 0;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data?.type) return;

    if (event.data.type === 'RTC_HOOK_SEGMENT_FINALIZED') {
      const key = `${event.data.sid}:${event.data.partNumber}`;
      const resolve = pendingFinalizations.get(key);
      if (resolve) {
        pendingFinalizations.delete(key);
        resolve(event.data);
      }
      if (event.data.reason === 'manual') {
        remoteTracks.clear();
        callId = null;
        partNumber = 0;
      }
      return;
    }

    if (event.data.type === 'RTC_HOOK_CONFIG') {
      const enabled = event.data.enabled === true;
      if (enabled === autoRecordEnabled) return;
      autoRecordEnabled = enabled;
      // Turned on in the middle of a call: start now. Turned off: save what we have and stop.
      commandQueue = commandQueue
        .then(() => (enabled ? startSegment() : stopSegment('manual')))
        .catch((err) => console.error('[AR hook] Could not apply the automatic-recording setting:', err));
      return;
    }

    if (event.data.type === 'RTC_HOOK_COMMAND') {
      commandQueue = commandQueue
        .then(() => handleCommand(event.data.cmd))
        .catch((err) => console.error('[AR hook] Recorder command failed:', err));
    }
  });

  // Ask the bridge for the current "Automatic recording" setting.
  window.postMessage({ type: 'RTC_HOOK_READY' }, '*');

  window.addEventListener('offline', () => {
    commandQueue = commandQueue
      .then(() => handleCommand('pause'))
      .catch((err) => console.error('[AR hook] Could not pause recording:', err));
  });

  window.addEventListener('online', () => {
    commandQueue = commandQueue
      .then(() => handleCommand('resume'))
      .catch((err) => console.error('[AR hook] Could not resume recording:', err));
  });
})();