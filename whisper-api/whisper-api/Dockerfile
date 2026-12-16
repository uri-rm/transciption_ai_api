# ==============================================================================
# Portable image: runs on any x86-64 or ARM64 machine with Docker, no GPU needed.
# If the host has no NVIDIA GPU the API transcribes on the CPU (int8).
# For an NVIDIA GPU use Dockerfile.gpu instead.
#
#   docker build -t whisper-api .
#   docker run -d -p 8003:8003 whisper-api
#
# Choose the model at build time (it is downloaded into the image):
#   docker build --build-arg WHISPER_MODEL=medium -t whisper-api .
# Skip the download (the model is then fetched on first start, needs internet):
#   docker build --build-arg PRELOAD_MODEL=false -t whisper-api .
# ==============================================================================
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# libsndfile1: reads WAV/FLAC. ffmpeg: decodes compressed formats. libgomp1: OpenMP used by CTranslate2.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg libsndfile1 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY . .

ARG WHISPER_MODEL=small
ARG PRELOAD_MODEL=true
ENV WHISPER_MODEL=${WHISPER_MODEL}

RUN if [ "$PRELOAD_MODEL" = "true" ]; then \
      python -c "from faster_whisper.utils import download_model; download_model('${WHISPER_MODEL}')"; \
    fi

EXPOSE 8003

CMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8003"]
