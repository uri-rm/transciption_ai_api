// Load and initialize the extension service worker's feature controllers.
importScripts(
  'config.js',
  'db.js',
  'recording-controllers/background-recording.js'
);
BackgroundRecording.initialize();
