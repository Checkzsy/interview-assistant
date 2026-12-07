"""押题报告及题目的 SQLite 存储。"""
from __future__ import annotations

import json
import sqlite3
import time
import uuid
from contextlib import contextmanager
from typing import Any, Iterator

from services.storage.paths import sqlite_path


@contextmanager
def _connection() -> Iterator[sqlite3.Connection]:
    connection = sqlite3.connect(sqlite_path("prediction.db"), timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys=ON")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def init_db() -> None:
    with _connection() as connection:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            """CREATE TABLE IF NOT EXISTS reports (
                id TEXT PRIMARY KEY,
                created_at REAL NOT NULL,
                jd_text TEXT NOT NULL,
                resume_summary TEXT NOT NULL,
                model TEXT NOT NULL,
                title TEXT NOT NULL,
                summary TEXT NOT NULL
            )"""
        )
        connection.execute(
            """CREATE TABLE IF NOT EXISTS questions (
                report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
                ord INTEGER NOT NULL,
                question TEXT NOT NULL,
                points_json TEXT NOT NULL,
                category TEXT NOT NULL,
                difficulty TEXT NOT NULL,
                PRIMARY KEY (report_id, ord)
            )"""
        )


def save_report(
    *, jd_text: str, resume_summary: str, model: str, draft: dict[str, Any]
) -> dict[str, Any]:
    report = {
        "id": uuid.uuid4().hex,
        "created_at": time.time(),
        "jd_text": jd_text,
        "resume_summary": resume_summary,
        "model": model,
        "title": draft["title"],
        "summary": draft["summary"],
    }
    questions = [
        {**question, "ord": index}
        for index, question in enumerate(draft["questions"], start=1)
    ]
    with _connection() as connection:
        connection.execute(
            """INSERT INTO reports
               (id, created_at, jd_text, resume_summary, model, title, summary)
               VALUES (:id, :created_at, :jd_text, :resume_summary, :model, :title, :summary)""",
            report,
        )
        connection.executemany(
            """INSERT INTO questions
               (report_id, ord, question, points_json, category, difficulty)
               VALUES (?, ?, ?, ?, ?, ?)""",
            [
                (
                    report["id"], question["ord"], question["question"],
                    json.dumps(question["points"], ensure_ascii=False),
                    question["category"], question["difficulty"],
                )
                for question in questions
            ],
        )
        connection.execute(
            """DELETE FROM reports WHERE id NOT IN (
                SELECT id FROM reports ORDER BY created_at DESC, rowid DESC LIMIT 50
            )"""
        )
    return {**report, "questions": questions}


def list_reports(limit: int = 20) -> list[dict[str, Any]]:
    with _connection() as connection:
        rows = connection.execute(
            """SELECT reports.id, created_at, model, title, summary,
                      (SELECT COUNT(*) FROM questions WHERE report_id = reports.id) AS question_count
               FROM reports ORDER BY created_at DESC, rowid DESC LIMIT ?""",
            (max(1, min(50, limit)),),
        ).fetchall()
    return [dict(row) for row in rows]


def get_report(report_id: str) -> dict[str, Any] | None:
    with _connection() as connection:
        report = connection.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
        if report is None:
            return None
        rows = connection.execute(
            "SELECT ord, question, points_json, category, difficulty FROM questions WHERE report_id = ? ORDER BY ord",
            (report_id,),
        ).fetchall()
    questions = []
    for row in rows:
        question = dict(row)
        question["points"] = json.loads(question.pop("points_json"))
        questions.append(question)
    return {**dict(report), "questions": questions}


def delete_report(report_id: str) -> bool:
    with _connection() as connection:
        return connection.execute("DELETE FROM reports WHERE id = ?", (report_id,)).rowcount > 0
