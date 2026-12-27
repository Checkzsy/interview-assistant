from fastapi import APIRouter, Query
from services.storage.knowledge import get_summary, get_history, reset_all

router = APIRouter()
ABILITY_SESSION_TYPES = ("assist",)


@router.get("/knowledge/summary")
async def api_knowledge_summary():
    return {"tags": get_summary(ABILITY_SESSION_TYPES)}


@router.get("/knowledge/history")
async def api_knowledge_history(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
):
    return get_history(page, page_size, ABILITY_SESSION_TYPES)


@router.delete("/knowledge/reset")
async def api_knowledge_reset():
    reset_all()
    return {"ok": True}
