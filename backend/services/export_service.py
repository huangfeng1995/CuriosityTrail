import io
from docx import Document as DocxDocument
from models import Report

class ExportService:
    @staticmethod
    def export_to_txt(report: Report) -> str:
        lines = [
            f"标题：{report.title}",
            f"创建时间：{report.created_at.strftime('%Y-%m-%d %H:%M:%S')}",
            f"修改时间：{report.modified_at.strftime('%Y-%m-%d %H:%M:%S')}",
            "",
            "=" * 50,
            "",
            report.content or "",
        ]

        if report.documents:
            lines.append("")
            lines.append("=" * 50)
            lines.append("关联文献：")
            for doc in report.documents:
                lines.append(f"- {doc.name}")

        return "\n".join(lines)

    @staticmethod
    def export_to_docx_stream(report: Report):
        doc = DocxDocument()
        doc.add_heading(report.title, 0)

        meta = doc.add_paragraph()
        meta.add_run(f"创建时间：{report.created_at.strftime('%Y-%m-%d %H:%M:%S')}\n")
        meta.add_run(f"修改时间：{report.modified_at.strftime('%Y-%m-%d %H:%M:%S')}")

        doc.add_heading("内容", level=1)
        doc.add_paragraph(report.content or "")

        if report.documents:
            doc.add_heading("关联文献", level=1)
            for doc_item in report.documents:
                doc.add_paragraph(f"- {doc_item.name}", style='List Bullet')

        buffer = io.BytesIO()
        doc.save(buffer)
        buffer.seek(0)

        from fastapi.responses import StreamingResponse
        return StreamingResponse(
            buffer,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={"Content-Disposition": f"attachment; filename={report.title}.docx"}
        )