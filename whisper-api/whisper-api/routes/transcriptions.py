from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from fastapi.concurrency import run_in_threadpool

from auth import require_api_key
from database import delete_transcription, list_transcriptions

router = APIRouter(
    prefix="/transcriptions",
    tags=["transcriptions"],
    dependencies=[Depends(require_api_key)],
)


@router.get("/")
async def get_transcriptions(
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> dict:
    items, total = await run_in_threadpool(list_transcriptions, limit, offset)
    return {"items": items, "total": total, "limit": limit, "offset": offset}


@router.delete("/{transcription_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_transcription(transcription_id: str) -> Response:
    deleted = await run_in_threadpool(delete_transcription, transcription_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Transcription not found")
    return Response(status_code=status.HTTP_204_NO_CONTENT)