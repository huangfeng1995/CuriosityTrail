from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional, List
from datetime import datetime
from database import get_db
from models import Report, User, Document, report_documents
from auth import get_current_user

router = APIRouter()

class ReportCreate(BaseModel):
    title: str
    content: str = ""

class ReportUpdate(BaseModel):
    title: Optional[str] = None
    content: Optional[str] = None

class ReportResponse(BaseModel):
    id: int
    title: str
    content: str
    created_at: datetime
    modified_at: datetime
    class Config:
        from_attributes = True

@router.get("")
def list_reports(
    search: Optional[str] = None,
    order_by: str = "modified_at",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    query = db.query(Report).filter(Report.user_id == current_user.id)
    if search:
        query = query.filter(Report.title.contains(search))

    if order_by == "created_at":
        query = query.order_by(Report.created_at.desc())
    elif order_by == "title":
        query = query.order_by(Report.title)
    else:
        query = query.order_by(Report.modified_at.desc())

    reports = query.all()
    result = []
    for r in reports:
        doc_count = db.query(report_documents).filter(report_documents.c.report_id == r.id).count()
        result.append({
            **ReportResponse.model_validate(r).model_dump(),
            "document_count": doc_count
        })
    return result

@router.post("")
def create_report(
    report: ReportCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    existing = db.query(Report).filter(
        Report.user_id == current_user.id,
        Report.title == report.title
    ).first()
    if existing:
        raise HTTPException(status_code=400, detail="Report title already exists")

    db_report = Report(
        user_id=current_user.id,
        title=report.title,
        content=report.content
    )
    db.add(db_report)
    db.commit()
    db.refresh(db_report)
    return ReportResponse.model_validate(db_report)

@router.get("/{report_id}")
def get_report(
    report_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    report = db.query(Report).filter(
        Report.id == report_id,
        Report.user_id == current_user.id
    ).first()
    if not report:
        raise HTTPException(status_code=404, detail="Report not found")

    docs = db.query(Document).join(report_documents).filter(report_documents.c.report_id == report_id).all()
    return {
        **ReportResponse.model_validate(report).model_dump(),
        "documents": [{"id": d.id, "name": d.name} for d in docs]
    }

@router.put("/{report_id}")
def update_report(
    report_id: int,
    report_update: ReportUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    report = db.query(Report).filter(
        Report.id == report_id,
        Report.user_id == current_user.id
    ).first()
    if not report:
        raise HTTPException(status_code=404, detail="Report not found")

    if report_update.title is not None:
        existing = db.query(Report).filter(
            Report.user_id == current_user.id,
            Report.title == report_update.title,
            Report.id != report_id
        ).first()
        if existing:
            raise HTTPException(status_code=400, detail="Report title already exists")
        report.title = report_update.title

    if report_update.content is not None:
        report.content = report_update.content

    report.modified_at = datetime.utcnow()
    db.commit()
    db.refresh(report)
    return ReportResponse.model_validate(report)

@router.delete("/{report_id}")
def delete_report(
    report_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    report = db.query(Report).filter(
        Report.id == report_id,
        Report.user_id == current_user.id
    ).first()
    if not report:
        raise HTTPException(status_code=404, detail="Report not found")

    db.query(report_documents).filter(report_documents.c.report_id == report_id).delete()
    db.delete(report)
    db.commit()
    return {"message": "Report deleted"}

@router.get("/{report_id}/export")
def export_report(
    report_id: int,
    format: str = "txt",
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    from services.export_service import ExportService

    report = db.query(Report).filter(
        Report.id == report_id,
        Report.user_id == current_user.id
    ).first()
    if not report:
        raise HTTPException(status_code=404, detail="Report not found")

    docs = db.query(Document).join(report_documents).filter(report_documents.c.report_id == report_id).all()
    report.documents = docs

    if format == "docx":
        return ExportService.export_to_docx_stream(report)
    else:
        content = ExportService.export_to_txt(report)
        from fastapi.responses import StreamingResponse
        from io import BytesIO
        buffer = BytesIO(content.encode('utf-8'))
        return StreamingResponse(buffer, media_type="text/plain", headers={
            "Content-Disposition": f"attachment; filename={report.title}.txt"
        })