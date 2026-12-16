// Relay WebRTC hook events to the service worker and return its stop/finalization messages.
window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data?.type) return;

  if (event.data.type === 'RTC_HOOK_STARTED') {
    chrome.runtime.sendMessage({
      type: 'RTC_STARTED',
      sid: event.data.sid,
      partNumber: event.data.partNumber,
      title: event.data.title,
      url: event.data.url
    });
  }

  if (event.data.type === 'RTC_HOOK_CHUNK') {
    chrome.runtime.sendMessage({
      type: 'RTC_CHUNK',
      sid: event.data.sid,
      seq: event.data.seq,
      data: event.data.data
    });
  }

  if (event.data.type === 'RTC_HOOK_ENDED') {
    chrome.runtime.sendMessage({
      type: 'RTC_ENDED',
      sid: event.data.sid,
      total: event.data.total,
      reason: event.data.reason,
      partNumber: event.data.partNumber
    }).then((result) => {
      window.postMessage({
        type: 'RTC_HOOK_SEGMENT_FINALIZED',
        sid: event.data.sid,
        partNumber: event.data.partNumber,
        reason: event.data.reason,
        saved: result?.saved === true
      }, '*');
    }).catch((error) => {
      console.error('[RTC bridge] Could not finalize recording segment:', error);
    });
  }

  if (event.data.type === 'RTC_HOOK_CALL_ENDED') {
    chrome.runtime.sendMessage({ type: 'RTC_CALL_ENDED', sid: event.data.sid });
  }
});

// "Automatic recording" is opt-in. Tell the hook whether it is on, now and whenever it changes.
let autoRecordEnabled = false;
let autoRecordLoaded = false;
const pushAutoRecordSetting = () => {
  if (autoRecordLoaded) window.postMessage({ type: 'RTC_HOOK_CONFIG', enabled: autoRecordEnabled }, '*');
};
try {
  chrome.storage.local.get({ autoRecord: false }).then(({ autoRecord }) => {
    autoRecordEnabled = autoRecord === true;
    autoRecordLoaded = true;
    pushAutoRecordSetting();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.autoRecord) return;
    autoRecordEnabled = changes.autoRecord.newValue === true;
    pushAutoRecordSetting();
  });
} catch (error) {
  console.warn('[RTC bridge] Could not read the automatic-recording setting:', error);
}
window.addEventListener('message', (event) => {
  if (event.source === window && event.data?.type === 'RTC_HOOK_READY') pushAutoRecordSetting();
});

// Listen for stop commands from background.js and forward them to rtc-hook.
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'RTC_COMMAND') {
    window.postMessage({ type: 'RTC_HOOK_COMMAND', cmd: message.cmd }, '*');
  }
});