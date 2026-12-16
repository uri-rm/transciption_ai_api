import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from database import initialize_database
from helpers.transcriber import env_bool, load_runtime_config
from routes.transcribe import get_transcriber
from routes.transcribe import router as transcribe_router
from routes.transcriptions import router as transcriptions_router

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("whisper-api")


@asynccontextmanager
async def lifespan(app: FastAPI):
    initialize_database()
    # Load the model at start-up so the first request is fast and a bad setup fails right away.
    # Set WHISPER_PRELOAD=false to load it on the first request instead.
    if env_bool("WHISPER_PRELOAD", True):
        get_transcriber()
    yield


app = FastAPI(
    title="Whisper API",
    description="API for speech transcription services. Runs on an NVIDIA GPU when available, otherwise on CPU.",
    version="0.2.0",
    lifespan=lifespan,
)

# The Chrome extension calls this API with host permissions, so it does not need CORS.
# Only enable CORS for browser pages you control: CORS_ALLOW_ORIGINS=https://app.example.com,https://other.example.com
_cors_origins = [o.strip() for o in os.getenv("CORS_ALLOW_ORIGINS", "").split(",") if o.strip()]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["Authorization", "Content-Type"],
    )


# Basic health check endpoints
@app.get("/", tags=["system"])
async def read_root() -> dict[str, str]:
    return {"message": "Whisper API is running"}


@app.get("/health", tags=["system"])
async def health_check() -> dict:
    """Service status plus how the model runs (device, compute type, model, threads)."""
    runtime = load_runtime_config()
    return {
        "status": "ok",
        "device": runtime.device,
        "compute_type": runtime.compute_type,
        "model": runtime.model,
        "cpu_threads": runtime.cpu_threads,
        "model_loaded": get_transcriber.cache_info().currsize > 0,
    }


# Include the transcribe router
app.include_router(transcribe_router)
app.include_router(transcriptions_router)
