// Coordinate service-worker messages and lifecycle events for active recordings.
const BackgroundRecording = (() => {
  function initialize() {
    console.info('[background] Recording lifecycle listeners initialized.');
    let offscreenCreation = null;

    // The tab being recorded is kept in storage.session because the service worker
    // is shut down when idle and would otherwise forget it.
    async function getRecordingTab() {
      const { recTabId = null } = await chrome.storage.session.get('recTabId');
      return recTabId;
    }
    async function setRecordingTab(tabId) {
      if (tabId == null) await chrome.storage.session.remove('recTabId');
      else await chrome.storage.session.set({ recTabId: tabId });
    }
    
    // Tell the recorder inside recording-controllers/rtc-hook.js, via recording-controllers/rtc-bridge.js, to stop.
    async function stopPageRecorder(reason) {
      const tabId = await getRecordingTab();
      if (tabId == null) return;
      chrome.tabs.sendMessage(tabId, { type: 'RTC_COMMAND', cmd: 'stop', reason }).catch(() => {});
    }
    
    // Stop everything: the page recorder and the offscreen document that stores the audio.
    async function requestStop(reason, immediate = false) {
      await stopPageRecorder(reason);
      chrome.runtime.sendMessage({ type: 'STOP_RECORDING', immediate }).catch(() => {});
    }
    
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'START_RECORDING' || message?.type === 'STOP_RECORDING' ||
          message?.type === 'RECORDING_STATE_CHANGED' || message?.type === 'RECORDING_SAVED') {
        console.info('[background] Recording lifecycle message received.', {
          type: message.type,
          senderUrl: sender.url,
          recording: message.recording
        });
      }

      // The offscreen document has no chrome.storage, so it asks us for the API address and key.
      if (message.type === 'GET_TRANSCRIPTION_SETTINGS') {
        chrome.storage.local.get({ apiUrl: '', apiKey: '' }).then(sendResponse);
        return true;
      }

      // The call was detected inside the page and its recorder wants to start.
      if (message.type === 'RTC_STARTED') {
        console.info('[background] Automatic recording start requested.', {
          sid: message.sid,
          senderUrl: sender.url
        });
        handleRtcStarted(message, sender).then(sendResponse);
        return true;
      }
    
      if (message.type === 'RTC_CALL_ENDED') {
        setRecordingTab(null);
        chrome.runtime.sendMessage({ type: 'RTC_CALL_ENDED', sid: message.sid }).catch(() => {});
        return;
      }
    
      // Click on "End call".
      if (message.type === 'USER_STOP_CLICKED') {
        console.log('[background] Stopping recording after the end-call click.');
        requestStop('manual');
        return;
      }
    
      // Stop pressed in the popup: the offscreen document already receives this message,
      // we only need to stop the recorder running inside the page.
      if (message.type === 'STOP_RECORDING') {
        stopPageRecorder('manual');
        return;
      }
    
      // Prepare the offscreen document.
      if (message.type === 'PREPARE_OFFSCREEN') {
        createOffscreenDocument()
          .then(() => sendResponse({ status: 'ok' }))
          .catch((e) => sendResponse({ status: 'error', error: String(e) }));
        return true;
      }
    
      // Recording state changed (badge and tab tracking).
      if (message.type === 'RECORDING_STATE_CHANGED') {
        console.info('[background] Recording state changed.', {
          recording: message.recording === true,
          paused: message.paused === true
        });
        setRecordingBadge(message.recording === true);
        if (!message.recording && !message.paused) setRecordingTab(null);
        return;
      }
    
      // Check the recording status.
      if (message.type === 'GET_RECORDING_STATUS') {
        chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' })
          .then((res) => sendResponse(res))
          .catch(() => sendResponse({ recording: false }));
        return true;
      }
    });
    
    // Tell the offscreen document to re-check the API as soon as the address or key changes.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes.apiUrl || changes.apiKey)) {
        chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_SETTINGS_CHANGED' }).catch(() => {});
      }
    });

    async function handleRtcStarted(message, sender) {
      try {
        await createOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          type: 'RTC_BEGIN',
          sid: message.sid,
          partNumber: message.partNumber,
          title: message.title || sender.tab?.title,
          url: message.url || sender.tab?.url
        });
        if (res?.ok) {
          if (sender.tab?.id != null) await setRecordingTab(sender.tab.id);
          return { ok: true };
        }
        console.warn('[background] Automatic recording was rejected:', res?.error);
        return { ok: false, error: res?.error };
      } catch (e) {
        console.error('[background] Could not start automatic recording:', e);
        return { ok: false, error: String(e.message || e) };
      }
    }
    
    // The recorded page reloaded or navigated away: its recorder is gone, save what we have.
    chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
      if (changeInfo.status === 'loading' && tabId === (await getRecordingTab())) {
        console.warn('[background] The recorded tab reloaded. Stopping recording...');
        await setRecordingTab(null);
        chrome.runtime.sendMessage({ type: 'STOP_RECORDING', immediate: true }).catch(() => {});
      }
    });
    
    // The recorded tab was closed.
    chrome.tabs.onRemoved.addListener(async (tabId) => {
      if (tabId === (await getRecordingTab())) {
        console.warn('[background] The recorded tab was closed. Saving recording...');
        await setRecordingTab(null);
        chrome.runtime.sendMessage({ type: 'STOP_RECORDING', immediate: true }).catch(() => {});
      }
    });
    
    async function createOffscreenDocument() {
      if (offscreenCreation) return offscreenCreation;
      offscreenCreation = (async () => {
        const existingContexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (existingContexts.length > 0) return;
    
        await chrome.offscreen.createDocument({
          url: 'views/offscreen.html',
          reasons: ['USER_MEDIA'],
          justification: 'Record the video call audio and the microphone of the user.'
        });
        console.info('[background] Offscreen recording document created.');
      })();
      try {
        await offscreenCreation;
      } finally {
        offscreenCreation = null;
      }
    }

    chrome.runtime.onInstalled.addListener(() => {
      createOffscreenDocument().catch((error) => {
        console.error('[background] Could not start API availability monitoring.', error);
      });
    });
    chrome.runtime.onStartup.addListener(() => {
      createOffscreenDocument().catch((error) => {
        console.error('[background] Could not start API availability monitoring.', error);
      });
    });
    
    function setRecordingBadge(isRecording) {
      if (isRecording) {
        chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
        chrome.action.setBadgeText({ text: 'REC' });
      } else {
        chrome.action.setBadgeText({ text: '' });
      }
    }
    
    (async function syncBadgeOnStartup() {
      try {
        const status = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' }).catch(() => null);
        if (status?.recording) {
          setRecordingBadge(true);
        }
      } catch (e) {
        // Ignore this if the offscreen document does not exist.
      }
    })();
    
  }
  return { initialize };
})();
