import asyncio
import logging
from functools import lru_cache
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from auth import require_api_key
from database import save_transcription
from helpers.transcriber import WhisperTranscriber, env_int, whisper_iso_codes

logger = logging.getLogger("whisper-api")

router = APIRouter(
    prefix="/transcribe",
    tags=["transcribe"],
    responses={404: {"description": "Not found"}},
)

MAX_UPLOAD_BYTES = env_int("MAX_UPLOAD_MB", 300) * 1024 * 1024
# Jobs run one at a time by default so a CPU is not shared between several heavy requests.
_jobs = asyncio.Semaphore(env_int("MAX_CONCURRENT_JOBS", 1))


@lru_cache(maxsize=1)
def get_transcriber() -> WhisperTranscriber:
    return WhisperTranscriber()


@router.post("/")
async def transcribe(
    file: UploadFile = File(...),
    language: Optional[str] = None,  # "es", "en", etc. Default: None (auto-detect)
    task: str = "transcribe",        # "transcribe" | "translate"
    recording_id: Optional[str] = Form(None),
    title: Optional[str] = Form(None),
    session_id: Optional[str] = Form(None),
    recorded_at: Optional[int] = Form(None),
    _: None = Depends(require_api_key),
):
    # The extension sends audio/wav (or audio/webm); accept any audio/*, video/webm and unknown binary types.
    ctype = (file.content_type or "").lower()
    if not (ctype.startswith("audio/") or ctype in ("video/webm", "application/octet-stream")):
        return JSONResponse({"error": f"Unsupported file type: {ctype}"}, status_code=400)
    if language and language not in whisper_iso_codes:
        return JSONResponse({"error": f"Unsupported language: {language}"}, status_code=400)
    if task not in ("transcribe", "translate"):
        return JSONResponse({"error": f"Unsupported task: {task}"}, status_code=400)

    # Read in blocks and stop as soon as the limit is exceeded, instead of loading an oversized upload.
    too_large = JSONResponse(
        {"error": f"The file is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB (MAX_UPLOAD_MB)"},
        status_code=413,
    )
    audio_buffer = bytearray()
    while block := await file.read(1024 * 1024):
        audio_buffer.extend(block)
        if len(audio_buffer) > MAX_UPLOAD_BYTES:
            return too_large
    audio_bytes = bytes(audio_buffer)
    if not audio_bytes:
        return JSONResponse({"error": "The uploaded file is empty"}, status_code=400)

    async with _jobs:
        try:
            transcriber = await run_in_threadpool(get_transcriber)
            transcript, info = await run_in_threadpool(
                transcriber.transcribe_audio, audio_bytes, language, task
            )
            result = await run_in_threadpool(
                save_transcription,
                recording_id=recording_id,
                title=title,
                session_id=session_id,
                recorded_at=recorded_at,
                language=info.language,
                language_probability=round(info.language_probability, 3),
                duration_seconds=round(info.duration, 2),
                text=transcript,
            )
        except Exception:
            # Details go to the server log only; the client gets a generic message.
            logger.exception("Failed to process audio")
            return JSONResponse({"error": "Failed to process audio"}, status_code=500)

    return JSONResponse(result)
