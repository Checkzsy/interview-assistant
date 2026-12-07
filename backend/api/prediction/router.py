from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel

from core.resource_lanes import ResourceLaneBusyError, run_low_priority
from services import prediction
from services.storage import prediction as storage

router = APIRouter(prefix="/prediction", tags=["prediction"])


class GenerateRequest(BaseModel):
    jd_text: str


@router.post("/reports", status_code=201)
async def generate_report(body: GenerateRequest):
    jd_text = body.jd_text.strip()
    if not 20 <= len(jd_text) <= 20000:
        raise HTTPException(400, "岗位 JD 去除首尾空白后须为 20–20000 字符。")
    try:
        return await run_low_priority(prediction.generate_report, jd_text)
    except ResourceLaneBusyError:
        raise HTTPException(429, "后台低优先级队列繁忙，请稍后重试。") from None
    except prediction.PredictionLLMError as exc:
        raise HTTPException(502, str(exc)) from None


@router.get("/reports")
def list_reports(limit: int = Query(default=20, ge=1, le=50)):
    return {"items": storage.list_reports(limit=limit)}


@router.get("/reports/{report_id}")
def get_report(report_id: str):
    report = storage.get_report(report_id)
    if report is None:
        raise HTTPException(404, "押题报告不存在。")
    return report


@router.delete("/reports/{report_id}", status_code=204)
def delete_report(report_id: str):
    if not storage.delete_report(report_id):
        raise HTTPException(404, "押题报告不存在。")
    return Response(status_code=204)
