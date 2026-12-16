"""Whisper transcription on top of faster-whisper.

The service picks the best available hardware on its own:

* NVIDIA GPU present  -> CUDA with float16 (or the best type the GPU supports).
* No GPU (laptop, VM, ARM server, Mac with Docker...) -> CPU with int8.

Everything can be overridden with environment variables (see ``load_runtime_config``).
"""
import io
import logging
import os
from dataclasses import asdict, dataclass
from typing import Optional

import numpy as np
import soundfile as sf
from faster_whisper import BatchedInferencePipeline, WhisperModel

logger = logging.getLogger("whisper-api")

# Whisper expects 16 kHz mono audio.
WHISPER_SAMPLE_RATE = 16000

# Supported languages for Whisper
whisper_iso_codes = [
    "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo",
    "br", "bs", "ca", "cs", "cy", "da", "de", "el", "en", "es",
    "et", "eu", "fa", "fi", "fo", "fr", "fy", "ga", "gd", "gl",
    "gu", "ha", "he", "hi", "hr", "ht", "hu", "hy", "id", "is",
    "it", "ja", "jw", "ka", "kk", "km", "kn", "ko", "la", "lb",
    "ln", "lo", "lt", "lv", "mg", "mi", "mk", "ml", "mn", "mr",
    "ms", "mt", "my", "ne", "nl", "nn", "no", "oc", "or", "pa",
    "pl", "ps", "pt", "ro", "ru", "sa", "sd", "si", "sk", "sl",
    "sn", "so", "sq", "sr", "su", "sv", "sw", "ta", "te", "tg",
    "th", "tk", "tl", "tr", "tt", "uk", "ur", "uz", "vi", "yi",
    "yo", "zh", "yue"
]


def env_str(name: str, default: Optional[str] = None) -> Optional[str]:
    value = os.getenv(name)
    return value.strip() if value and value.strip() else default


def env_int(name: str, default: int) -> int:
    value = env_str(name)
    if value is None:
        return default
    try:
        return max(1, int(value))
    except ValueError:
        logger.warning("%s=%r is not a number; using %s", name, value, default)
        return default


def env_bool(name: str, default: bool) -> bool:
    value = env_str(name)
    if value is None:
        return default
    return value.lower() in ("1", "true", "yes", "on")


def cuda_available() -> bool:
    """True when CTranslate2 can see at least one NVIDIA GPU (no PyTorch needed)."""
    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:  # missing driver, CPU-only build, etc.
        return False


def resolve_device(requested: Optional[str] = None) -> str:
    requested = (requested or env_str("WHISPER_DEVICE", "auto")).lower()
    if requested not in ("auto", "cpu", "cuda"):
        logger.warning("WHISPER_DEVICE=%r is not valid (auto, cpu or cuda); using auto", requested)
        requested = "auto"
    has_gpu = cuda_available()
    if requested == "cuda" and not has_gpu:
        logger.warning("WHISPER_DEVICE=cuda but no NVIDIA GPU is available; falling back to CPU")
        return "cpu"
    if requested == "auto":
        return "cuda" if has_gpu else "cpu"
    return requested


def resolve_compute_type(device: str, requested: Optional[str] = None) -> str:
    """Pick a compute type the hardware really supports (older GPUs have no fast float16)."""
    requested = (requested or env_str("WHISPER_COMPUTE_TYPE", "auto")).lower()
    try:
        import ctranslate2
        supported = set(ctranslate2.get_supported_compute_types(device))
    except Exception:
        supported = {"float32"}

    preferred = ["float16", "int8_float16", "int8", "float32"] if device == "cuda" else ["int8", "float32"]
    best = next((c for c in preferred if c in supported), "float32")

    if requested == "auto":
        return best
    if requested not in supported:
        logger.warning("compute type %r is not supported on %s (supported: %s); using %s",
                       requested, device, ", ".join(sorted(supported)), best)
        return best
    return requested


def default_cpu_threads(device: str) -> int:
    total = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 4)
    # On CPU the cores do the inference; with a GPU they only feed it.
    return total if device == "cpu" else max(1, total // 2)


@dataclass(frozen=True)
class RuntimeConfig:
    device: str
    compute_type: str
    model: str
    cpu_threads: int
    num_workers: int
    batch_size: int


def load_runtime_config() -> RuntimeConfig:
    """Read the environment and work out how the model should run.

    WHISPER_DEVICE        auto (default) | cpu | cuda
    WHISPER_COMPUTE_TYPE  auto (default) | float16 | int8_float16 | int8 | float32
    WHISPER_MODEL         tiny, base, small, medium, large-v3, turbo, distil-large-v3,
                          a Hugging Face repo id or a local folder.
                          Default: large-v3 with a GPU, small on CPU.
    WHISPER_CPU_THREADS   threads used for inference (default: all cores on CPU)
    WHISPER_NUM_WORKERS   parallel decoders (default 1)
    WHISPER_BATCH_SIZE    segments decoded together (default 16 on GPU, 8 on CPU)
    """
    device = resolve_device()
    return RuntimeConfig(
        device=device,
        compute_type=resolve_compute_type(device),
        model=env_str("WHISPER_MODEL") or ("large-v3" if device == "cuda" else "small"),
        cpu_threads=env_int("WHISPER_CPU_THREADS", default_cpu_threads(device)),
        num_workers=env_int("WHISPER_NUM_WORKERS", 1),
        batch_size=env_int("WHISPER_BATCH_SIZE", 16 if device == "cuda" else 8),
    )


class WhisperTranscriber:
    def __init__(self, config: Optional[RuntimeConfig] = None):
        self.config = config or load_runtime_config()
        logger.info("Loading Whisper model %s on %s (%s, %s threads)...",
                    self.config.model, self.config.device, self.config.compute_type, self.config.cpu_threads)
        self.model = WhisperModel(
            self.config.model,
            device=self.config.device,
            compute_type=self.config.compute_type,
            num_workers=self.config.num_workers,
            cpu_threads=self.config.cpu_threads,
        )
        # Batched inference (speeds up medium and long audio by decoding several segments at once).
        self.batched_model = BatchedInferencePipeline(model=self.model)
        logger.info("Whisper model ready.")

    def describe(self) -> dict:
        return asdict(self.config)

    def transcribe_audio(self, audio_bytes: bytes, language: Optional[str], task: str):
        # Fast path: decode with soundfile straight into a NumPy array (only valid at 16 kHz).
        try:
            audio_array, samplerate = sf.read(io.BytesIO(audio_bytes), dtype="float32")
            if samplerate != WHISPER_SAMPLE_RATE:
                # A raw array is assumed to be 16 kHz; let faster-whisper decode and resample instead.
                raise ValueError("sample rate is not 16 kHz")

            # Convert stereo audio to mono
            if len(audio_array.shape) > 1:
                audio_array = audio_array.mean(axis=1)

            # Peak normalization
            max_peak = np.max(np.abs(audio_array)) if audio_array.size else 0
            if max_peak > 0:
                audio_array = audio_array / max_peak

            input_data = audio_array
        except Exception:
            # Compressed or non-16 kHz audio (MP3, AAC, WebM, 44.1 kHz WAV...): faster-whisper decodes it.
            input_data = io.BytesIO(audio_bytes)

        segments, info = self.batched_model.transcribe(
            input_data,
            batch_size=self.config.batch_size,
            language=language,
            task=task,
            beam_size=1,                         # Greedy search
            best_of=1,
            vad_filter=True,                     # Skip silence before inference
            vad_parameters=dict(min_silence_duration_ms=500),
            condition_on_previous_text=False,
        )

        # Consume the generator inside the worker thread
        transcript = " ".join(segment.text.strip() for segment in segments)
        return transcript, info
