# Video Call Audio Recorder and Transcription Tool

This tool records audio from a video call in the browser and converts it into text through a self-hosted Whisper service. Recording can start manually or automatically when WebRTC audio is detected.

During my professional internship, I developed a similar tool for a company. That experience helped me identify a recurring need: having a written record of conversations quickly. Adapting the concept for personal use seemed like a good idea, since it allows me to keep video call transcriptions readily available and review topics, agreements, decisions and important notes afterward.

The project solves the problem of relying on memory or incomplete notes after a call. Each recording is converted into a temporary WAV file, sent to the transcription service and deleted as soon as the transcription is saved. Only the text and its metadata are retained.

## Technologies Used

| Component | Technologies |
| :--- | :--- |
| Chrome extension | Manifest V3, JavaScript, HTML, CSS, Chrome APIs, WebRTC and IndexedDB |
| Transcription API | Python 3.10+, FastAPI, Uvicorn and `faster-whisper` |
| Audio processing | Whisper, CPU and NVIDIA CUDA/GPU support, 16 kHz mono WAV conversion |
| Persistence | SQLite for text and metadata |
| Infrastructure | Docker and Docker Compose |
| Security | API key with Bearer authentication |

## How It Works

1. The extension captures tab audio and, optionally, the microphone.
2. It converts the recording to WAV and temporarily stores it in IndexedDB.
3. It checks whether the Whisper API is available and uploads the audio.
4. The API transcribes the content using CPU or GPU and returns the text.
5. The text and metadata are saved in SQLite, and the local audio is deleted.

**The project does not retain audio files after a transcription succeeds.**

## Table of Contents

1. [Architecture](#1-architecture)
2. [Whisper API](#2-whisper-api)
3. [Chrome Extension](#3-chrome-extension)
4. [Sending Audio to the API](#4-sending-audio-to-the-whisper-api)
5. [Complete Setup](#5-complete-setup)
6. [Transcription Storage and View](#6-transcription-storage-and-view)
7. [Troubleshooting](#7-troubleshooting)

## 1. Architecture

```
 Video-call page (any site)                    Server
┌──────────────────────────┐                ┌────────────────────────┐
│ Chrome extension         │   WAV (16 kHz) │ Whisper API :8003      │
│  - hook on WebRTC audio  │ ─────────────► │  POST /transcribe/     │
│  - manual tab capture    │                │  faster-whisper        │
│  - temp WAV queue        │ ◄───────────── │  SQLite (text only)    │
└──────────────────────────┘ JSON + text   └────────────────────────┘
                                                        │
                                                        ▼
                                          Extension transcription view
```

| Part | What it does | Where it runs |
| :--- | :--- | :--- |
| Chrome extension | Captures call audio, mixes the microphone, queues a WAV until it is transcribed | The user's browser |
| Whisper API and SQLite | Transcribes audio and stores text/metadata, not audio | Server (Docker, CPU or GPU) |
| Extension transcription view | Lists, paginates and deletes saved transcriptions; shows recordings still waiting | The user's browser |

## 2. Whisper API

FastAPI service on `faster-whisper`. The device is detected automatically, so an NVIDIA GPU is optional. It is not a vLLM server or an OpenAI-compatible API.

### Requirements

- **Docker on CPU:** Docker on Linux, macOS or Windows.
- **Docker on GPU (optional):** Linux, Docker, NVIDIA Container Toolkit. Check with `docker run --rm --gpus all nvidia/cuda:12.3.2-base-ubuntu22.04 nvidia-smi`.
- **Without Docker:** Python 3.10+ and `ffmpeg`.
- Internet access once, to download the model from Hugging Face.

### Models and hardware

- Default model: `small` on CPU, `large-v3` on GPU ([Systran/faster-whisper-large-v3](https://huggingface.co/Systran/faster-whisper-large-v3)).
- The compute type is chosen from what the hardware supports (GPU: `float16`, else `int8_float16`/`int8`; CPU: `int8`).
- Approximate CPU memory: `small` ≈ 1 GB, `medium` ≈ 2–3 GB, `large-v3` ≈ 4–5 GB. On CPU, `medium` and `large-v3` are much slower.

### Build and run

The files are in `whisper-api/whisper-api`.
From that directory, copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell) and replace `TRANSCRIPTIONS_API_KEY` with a long random key (`python -c "import secrets; print(secrets.token_hex(32))"`). The generated `.env` is ignored by Git; never commit the real key. The repository also ignores Python virtual environments and bytecode caches, plus the root-level `cosas.txt`. Docker builds exclude those files as well as `.env`, `.git`, and Markdown files. Enter the same API key in the extension's Settings (it is never stored in the extension's source). The API refuses transcription/list/delete requests when the key is missing or incorrect.

```bash
cd whisper-api/whisper-api
docker compose up -d --build                               # CPU
docker compose --profile gpu up -d --build whisper-api-gpu # NVIDIA GPU
```

From the repository root in PowerShell, the equivalent CPU command is:

```powershell
Copy-Item .\whisper-api\whisper-api\.env.example .\whisper-api\whisper-api\.env
# Edit .\whisper-api\whisper-api\.env and replace the sample API key first.
docker compose -f .\whisper-api\whisper-api\docker-compose.yml up -d --build
```

For NVIDIA GPU deployment from the API directory, use the GPU Compose command above. Configure the same key in the extension's Settings.

Plain Docker:

```bash
docker volume create whisper-transcriptions

# CPU
docker build -t whisper-api .
docker run -d --name whisper-api -p 8003:8003 \
  -e TRANSCRIPTIONS_API_KEY=replace-with-your-key \
  -e TRANSCRIPTIONS_DB_PATH=/data/transcriptions.sqlite3 \
  -v whisper-transcriptions:/data whisper-api

# NVIDIA GPU
docker build -f Dockerfile.gpu -t whisper-api-gpu .
docker run -d --name whisper-api-gpu --gpus all -p 8003:8003 \
  -e TRANSCRIPTIONS_API_KEY=replace-with-your-key \
  -e TRANSCRIPTIONS_DB_PATH=/data/transcriptions.sqlite3 \
  -v whisper-transcriptions:/data whisper-api-gpu
```

Use either the CPU or GPU container, not both at once. Configure the same API key in the extension Settings.

Another model in the CPU image: `docker build --build-arg WHISPER_MODEL=medium -t whisper-api .`. The model is downloaded during the build; `--build-arg PRELOAD_MODEL=false` downloads it on first start instead.

Without Docker:

macOS/Linux:

```bash
cd whisper-api/whisper-api
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
export TRANSCRIPTIONS_API_KEY='replace-with-your-key'
export TRANSCRIPTIONS_DB_PATH='./data/transcriptions.sqlite3'
uvicorn main:app --host 0.0.0.0 --port 8003
```

Windows PowerShell (from `whisper-api/whisper-api`):

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
$env:TRANSCRIPTIONS_API_KEY = 'replace-with-your-key'
$env:TRANSCRIPTIONS_DB_PATH = '.\data\transcriptions.sqlite3'
uvicorn main:app --host 0.0.0.0 --port 8003
```

### Configuration (environment variables)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `WHISPER_DEVICE` | `auto` | `auto`, `cpu` or `cuda`. `cuda` without a GPU falls back to CPU with a warning. |
| `WHISPER_MODEL` | `large-v3` (GPU) / `small` (CPU) | Model name or local path. |
| `WHISPER_COMPUTE_TYPE` | `auto` | `float16`, `int8_float16`, `int8`, `float32`; unsupported values fall back to the best supported one. |
| `WHISPER_CPU_THREADS` | auto | CPU threads for inference. |
| `WHISPER_NUM_WORKERS` | `1` | Parallel workers inside the model. |
| `WHISPER_BATCH_SIZE` | `16` GPU / `8` CPU | Batch size. |
| `WHISPER_PRELOAD` | `true` | Load the model at startup; `false` loads it on the first request. |
| `MAX_UPLOAD_MB` | `300` | Maximum upload size; larger files get `413`. |
| `MAX_CONCURRENT_JOBS` | `1` | Transcriptions processed at once; the rest wait. |
| `TRANSCRIPTIONS_DB_PATH` | `data/transcriptions.sqlite3` | SQLite database path. Compose stores it in the persistent `transcriptions-data` volume. |
| `TRANSCRIPTIONS_API_KEY` | Required | Bearer key used by the extension for transcription, listing and deletion. |
| `CORS_ALLOW_ORIGINS` | empty | Comma-separated browser origins allowed by CORS. Empty disables CORS; the extension does not need it. |

### Endpoints

Base URL `http://<server-ip>:8003`; interactive docs at `/docs`.

- `GET /` → `{"message":"Whisper API is running"}`
- `GET /health` → status and hardware in use:

```json
{"status":"ok","device":"cpu","compute_type":"int8","model":"small","cpu_threads":8,"model_loaded":true}
```

- `POST /transcribe/` (`multipart/form-data`, `Authorization: Bearer <key>`). It transcribes the upload and saves only text and metadata; audio bytes are not written to SQLite.

`language` and `task` are query parameters. The `file`, `recording_id`, `title`, `session_id` and `recorded_at` values are multipart fields.

| Name | Location | Type | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `file` | Multipart | File | Yes | — | Audio (`audio/*`, `video/webm` or `application/octet-stream`). |
| `language` | Query | String | No | auto-detect | `es`, `en`… Skips detection. |
| `task` | Query | String | No | `transcribe` | `transcribe` or `translate` (to English). |
| `recording_id` | Multipart | String | No | generated | Stable recording ID used to prevent duplicate rows on retry. |
| `title` | Multipart | String | No | empty | Recording title. |
| `session_id` | Multipart | String | No | empty | Recording part identifier. |
| `recorded_at` | Multipart | Integer | No | empty | Recording creation time in milliseconds since epoch. |

```bash
curl -X POST "http://<server-ip>:8003/transcribe/?language=es" \
  -H "Authorization: Bearer <key>" -F "file=@audio.wav"
```

```json
{"id":"recording-uuid","title":"Call","session_id":"part1","language":"es","language_probability":0.986,"duration_seconds":12.34,"text":"Recognized speech appears here."}
```

Errors: `401` invalid key; `503` key not configured; `422` missing `file`; `413` too large; `400` unsupported file, language, task, or empty audio; `500` processing failed (details only in the server log).

- `GET /transcriptions/?limit=20&offset=0` (`Authorization: Bearer <key>`) returns the newest results and total count. `limit` is capped at 100.
- `DELETE /transcriptions/{id}` (`Authorization: Bearer <key>`) deletes one transcription and returns `204`.

## 3. Chrome Extension

Records audio from video calls on any `https://` site (Meet, Zoom web, Teams, Jitsi, the medical system…) and on `localhost`. The recording is processed in the browser, converted to WAV (16 kHz mono) and stored locally.

### How it records

- **Automatic (opt-in):** a hook in the page detects the call's incoming WebRTC audio, mixes the remote tracks (one per participant) and the local microphone, and records. Turn it on with **Record calls automatically** in Settings; it is **off by default**.
- **Manual:** open the popup on the call tab and click **Record**. Chrome requires this direct action to authorize tab capture.
- **Stopping:** from the popup, by ending the call (the page closing its connection), or with the call-end button on the medical system.
- **Interruptions:** if the network or connection drops, the segment is saved and a new numbered part starts when it recovers.
- Each recording part is kept in IndexedDB only until it is transcribed, then deleted. Audio is never downloaded.

### Requirements

- Google Chrome 116 or later.
- `http(s)` pages only; `chrome://`, `edge://` and `about:blank` cannot be captured.
- Automatic recording only works for calls that use WebRTC in the page; others need manual recording.
- After installing or updating, reload the call page so the hook is injected.

### Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. **Load unpacked** and select the `chrome-extension/chrome-extension` folder.
3. Pin the extension.
4. In Settings, click **Grant microphone permission** to include your microphone.
5. Optionally enable **Record calls automatically**.
6. In Settings → **Transcription service**, enter the API address and key. The key must match `TRANSCRIPTIONS_API_KEY` in the server's `.env` file.

### Usage

Manual: open the call page → extension icon → keep **Include my microphone** on if wanted → **Record** → **Stop**. The popup shows **Recording saved; transcribing when the API is available**. While recording, the icon shows a red `REC` badge.

Automatic: with the setting on, recording starts when the call connects and the popup shows the automatic status. Turning the setting on in the middle of a call starts recording immediately; turning it off saves the segment and stops.

### Settings

- **Grant microphone permission:** without it only the tab audio is recorded.
- **Record calls automatically:** see above (off by default; applies immediately).
- The extension always uses a dark color theme across the popup, settings, help and transcription pages.
- **Transcription service:** API address and key, saved in the browser's local extension storage (not in the source code). For an `http` server that is not localhost, Chrome asks for permission when you save.

### Files

- `manifest.json`: permissions, content scripts, popup and service worker.
- `config.js`: extension defaults, audio parameters, retry limits, and the helper that reads the API address/key from storage.
- `background.js`: coordinates popup, offscreen document and stop events; serves the API settings to the offscreen document.
- `recording-controllers/rtc-hook.js`: runs in the page, detects remote audio, records chunks.
- `recording-controllers/rtc-bridge.js`: relays between the page hook and the extension, and passes the automatic-recording setting.
- `offscreen.js`: manual tab capture, chunk assembly, WAV conversion, upload queue with retries.
- `content-script.js`: end-call button helper, medical system only.
- `db.js`: IndexedDB for the temporary upload queue.
- `transcriptions.js`, `views/transcriptions.html`: paginated transcription view and deletion.
- `popup.js`, `options.js`, `help.js`, `views/`, `styles.css`, `icons/`: interface.

## 4. Sending Audio to the Whisper API

After each recording part is queued locally, the extension sends its WAV to `POST /transcribe/` with the configured Bearer key. The WAV is processed in memory and is not stored by the API; SQLite retains only its transcription and metadata. When the API confirms, the extension deletes its local copy of the audio. Failed uploads are retried with exponential backoff (30 s, 1 min, 2 min…, max 15 min); after 5 failures the recording is marked as failed and waits for a manual **Retry** in the transcriptions page.

Minimal client example (JavaScript):

```js
async function transcribe(wavBlob, apiUrl, apiKey, { language = 'es' } = {}) {
  const form = new FormData();
  form.append('file', wavBlob, 'recording.wav');
  const baseUrl = apiUrl.replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/transcribe/?language=${encodeURIComponent(language)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });
  if (!res.ok) throw new Error(`Whisper API error ${res.status}`);
  return res.json(); // { language, language_probability, duration_seconds, text }
}
```

Notes:

- Whoever makes the request (the extension, or the application backend that receives the audio) must be able to reach the server on port `8003`. A page served over `https` cannot call an `http` API directly (mixed content), so put the API behind HTTPS or call it from a backend.
- The transcription endpoints require the configured Bearer key. Use HTTPS for remote API hosts and keep the key private; do not expose the service without network controls.
- A call recorded in several parts produces several files: transcribe each part and join the texts in order (`part1`, `part2`…).
- Long audio on CPU can take longer than the audio itself. With the default `MAX_CONCURRENT_JOBS=1`, simultaneous requests wait in line, so the client needs a generous timeout or an asynchronous flow.

## 5. Complete Setup

1. Copy `.env.example` to `.env`, set a long `TRANSCRIPTIONS_API_KEY`, then start the Whisper API with Compose (CPU or GPU).
2. Verify `curl http://<server-ip>:8003/health`.
3. Install the extension, grant microphone permission, and enter the API address/key in Settings.
4. Record a short test call, manually or automatically. The WAV is queued locally until the API health check succeeds, then uploaded and deleted.
5. Open **View transcriptions** in the extension popup to browse, page through, or delete server transcriptions and to see recordings still waiting.

## 6. Transcription Storage and View

The extension transcription view and API persistence are implemented:

- The extension checks `/health` every 15 seconds and does not upload audio until the API reports `status: ok`. Queued audio is sent automatically when the API becomes available.
- SQLite stores transcription text and metadata only. Audio is never stored on the server and is removed from the extension once transcribed (only recordings that have not been transcribed yet remain, so they are not lost).
- The extension view shows pending/failed recordings (status, retry, discard) and 20 server transcriptions per page, newest first.
- Compose persists the database in the `transcriptions-data` volume. Back up that volume to preserve results.
- A separate transcription section in the main application is not implemented. Transcriptions remain sensitive; use a private API key, HTTPS for remote hosts, and an appropriate retention policy.

## 7. Troubleshooting

**Whisper API**

- Check `device` in `/health`. If you expected `cuda` and see `cpu`, read `docker logs` for the fallback warning and make sure you used `Dockerfile.gpu` and `--gpus all`.
- Slow on CPU: use a smaller model (`base` or `small`) and set `WHISPER_CPU_THREADS` to the number of physical cores.
- Out of memory: use a smaller model, lower `MAX_CONCURRENT_JOBS` or `WHISPER_BATCH_SIZE`.
- From other computers, replace `localhost` with the server IP and open port `8003`.
- `401` from transcription/list/delete: verify the key in the extension's Settings matches `TRANSCRIPTIONS_API_KEY` in `.env`. `503` means the server key is not configured.

**Extension**

- *Recording does not start:* the tab must be `http(s)`; reload the call page after installing; for manual recording click **Record** from the popup; for automatic recording check the page console for `[AR hook] Installed`. If the hook is installed but nothing is detected, the call may not use WebRTC; record manually.
- *Automatic recording does not activate:* confirm **Record calls automatically** is on (it is off by default). It starts on an incoming WebRTC audio track, not on the join button.
- *Microphone not working:* click **Grant microphone permission** in Settings and review the browser permissions. Tab audio is still recorded without it.
- *Cannot save:* check the offscreen document console and that the extension has the `storage` permission.
- The popup's **?** button opens the in-extension help page.
