import hmac
import os
from typing import Optional

from fastapi import Header, HTTPException


def require_api_key(authorization: Optional[str] = Header(default=None)) -> None:
    expected_key = os.getenv("TRANSCRIPTIONS_API_KEY", "").strip()
    if not expected_key:
        raise HTTPException(status_code=503, detail="TRANSCRIPTIONS_API_KEY is not configured")

    scheme, _, supplied_key = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(supplied_key, expected_key):
        raise HTTPException(status_code=401, detail="Invalid API key")