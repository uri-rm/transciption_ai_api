// Detect call join/end controls in the page and notify the extension background.
// Keywords to search for in the HTML (lowercase for case-insensitive matching)
const TARGET_TEXTS = [
  'unirse a la video cita',
  'unirse a la vidoe cita',
  'unirse a la videocita',
  'unirse a la vidoe',
  'unirse a la llamada',
  'join video call',
  'join call',
  'iniciar videollamada',
  'iniciar videocita'
];

const STOP_TEXTS = [
  'finalizar llamada',
  'terminar llamada',
  'end call',
  'finalizar videollamada',
  'terminar videollamada',
  'end video call',
  'salir de la videollamada',
  'salir de la videocita'
];

// Short generic labels only count when they are the WHOLE button text, so a container that merely
// contains the word "salir" or "terminar" somewhere does not stop the recording by mistake.
const STOP_EXACT_TEXTS = ['finalizar', 'terminar', 'salir'];
// Real call buttons have short labels; longer text means a container or a paragraph.
const MAX_BUTTON_TEXT_LENGTH = 60;

const TARGET_ID_PREFIX = ['cy-toggle-call', "cy-start-videochat"];
const BUTTON_SELECTOR = `button, a, div[role="button"], span[role="button"], input[type="button"], ${TARGET_ID_PREFIX.map(prefix => `[id^="${prefix}"]`).join(', ')}`;
const trackedButtons = new WeakSet();

function safeSendMessage(message) {
  try {
    if (!chrome.runtime?.id) {
      console.warn('[Content Script] Extension context is no longer active. Reload this page after reloading or updating the extension; message was not sent.', { type: message.type });
      return Promise.resolve(null);
    }
    return chrome.runtime.sendMessage(message).catch((error) => {
      console.warn('[Content Script] Runtime message failed.', { type: message.type, error });
      return null;
    });
  } catch (error) {
    console.warn('[Content Script] Unable to send runtime message because the extension context was invalidated.', error);
    return Promise.resolve(null);
  }
}

function normalizeSearchText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
}

function getButtonSearchText(element) {
  if (!(element instanceof Element)) return '';
  const values = [
    element.textContent,
    element.getAttribute('title'),
    element.getAttribute('aria-label'),
    element.title
  ];

  return values.filter(Boolean).join(' ');
}

function isJoinButtonText(value) {
  const text = normalizeSearchText(value);
  if (!text || text.length > MAX_BUTTON_TEXT_LENGTH) return false;

  return TARGET_TEXTS.some(target => text.includes(normalizeSearchText(target))) ||
    (text.includes('unirse') && (
      text.includes('video') ||
      text.includes('vidoe') ||
      text.includes('videocita') ||
      text.includes('videollamada') ||
      text.includes('llamada')
    ));
}

function isStopButtonText(value) {
  const text = normalizeSearchText(value);
  if (!text || text.length > MAX_BUTTON_TEXT_LENGTH) return false;

  // textContent, title and aria-label are joined, so "finalizar finalizar" is still the same bare label.
  const words = new Set(text.split(' '));
  if (words.size === 1 && STOP_EXACT_TEXTS.includes(text.split(' ')[0])) return true;

  return STOP_TEXTS.some(target => text.includes(normalizeSearchText(target))) ||
    (text.includes('finalizar') && (
      text.includes('llamada') ||
      text.includes('videollamada') ||
      text.includes('videocita')
    )) ||
    (text.includes('salir') && (
      text.includes('videollamada') ||
      text.includes('videocita') ||
      text.includes('video llamada')
    ));
}

// Match both the visible text and the accessible/title metadata.
function isTargetButton(element) {
  return (element instanceof Element && TARGET_ID_PREFIX.some(prefix => element.id.startsWith(prefix))) ||
    isJoinButtonText(getButtonSearchText(element));
}

function isStopButton(element) {
  return isStopButtonText(getButtonSearchText(element));
}

function handleButtonClick(event) {
  if (!event.isTrusted) {
    console.info('[Content Script] Ignored a synthetic click on a call button.');
    return;
  }

  const buttonText = getButtonSearchText(event.currentTarget);
  if (isStopButtonText(buttonText)) {
    console.info('[Content Script] Call button requests stop.', { buttonText });
    safeSendMessage({ type: 'USER_STOP_CLICKED' });
    return;
  }

  if (isJoinButtonText(buttonText)) {
    console.info('[Content Script] Call button requests start.', { buttonText });
    safeSendMessage({ type: 'USER_JOIN_CLICKED', timestamp: Date.now() });
    return;
  }

  console.warn('[Content Script] Clicked call button has no recognized start/stop label.', { buttonText });
}

// Attach one handler so a button that changes its label never receives both actions.
function attachButtonHandler(element) {
  if (!(element instanceof Element)) return;
  if (trackedButtons.has(element)) return;
  trackedButtons.add(element);
  element.addEventListener('click', handleButtonClick);
  console.log('[Content Script] Call-button listener attached:', element);
}

function attachDetectedButton(element) {
  if (!(element instanceof Element) || !element.matches(BUTTON_SELECTOR)) return;
  if (isTargetButton(element) || isStopButton(element)) attachButtonHandler(element);
}

// Button search happens here: scanExistingButtons checks current elements, and the observer below checks newly added ones.
// 1. Scan elements already present in the HTML
function scanExistingButtons() {
  const elements = document.querySelectorAll(BUTTON_SELECTOR);
  elements.forEach(attachDetectedButton);
}

// 2. Watch for buttons rendered by React/ACS after the page loads
const domObserver = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (!(node instanceof Element)) continue;
      attachDetectedButton(node);
      node.querySelectorAll?.(BUTTON_SELECTOR).forEach(attachDetectedButton);
    }
  }
});

// Start scanning and observing the page
scanExistingButtons();
domObserver.observe(document.body, { childList: true, subtree: true });