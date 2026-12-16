import os
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Optional


def _connect() -> sqlite3.Connection:
    database_path = Path(os.getenv("TRANSCRIPTIONS_DB_PATH", "data/transcriptions.sqlite3"))
    database_path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(database_path, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout = 30000")
    return connection


def initialize_database() -> None:
    connection = _connect()
    try:
        with connection:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS transcriptions (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT '',
                    session_id TEXT NOT NULL DEFAULT '',
                    recorded_at INTEGER,
                    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                    language TEXT NOT NULL,
                    language_probability REAL NOT NULL,
                    duration_seconds REAL NOT NULL,
                    text TEXT NOT NULL
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS ix_transcriptions_created_at "
                "ON transcriptions(created_at DESC, id DESC)"
            )
    finally:
        connection.close()


def save_transcription(
    *,
    recording_id: Optional[str],
    title: Optional[str],
    session_id: Optional[str],
    recorded_at: Optional[int],
    language: str,
    language_probability: float,
    duration_seconds: float,
    text: str,
) -> dict[str, Any]:
    transcription_id = recording_id or str(uuid.uuid4())
    connection = _connect()
    try:
        with connection:
            connection.execute(
                """
                INSERT INTO transcriptions (
                    id, title, session_id, recorded_at, language,
                    language_probability, duration_seconds, text
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    session_id = excluded.session_id,
                    recorded_at = excluded.recorded_at,
                    created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                    language = excluded.language,
                    language_probability = excluded.language_probability,
                    duration_seconds = excluded.duration_seconds,
                    text = excluded.text
                """,
                (
                    transcription_id,
                    title or "",
                    session_id or "",
                    recorded_at,
                    language,
                    language_probability,
                    duration_seconds,
                    text,
                ),
            )
        return get_transcription(transcription_id)
    finally:
        connection.close()


def list_transcriptions(limit: int, offset: int) -> tuple[list[dict[str, Any]], int]:
    connection = _connect()
    try:
        total = connection.execute("SELECT COUNT(*) FROM transcriptions").fetchone()[0]
        rows = connection.execute(
            """
            SELECT id, title, session_id, recorded_at, created_at, language,
                   language_probability, duration_seconds, text
            FROM transcriptions
            ORDER BY created_at DESC, id DESC
            LIMIT ? OFFSET ?
            """,
            (limit, offset),
        ).fetchall()
        return [dict(row) for row in rows], total
    finally:
        connection.close()


def get_transcription(transcription_id: str) -> Optional[dict[str, Any]]:
    connection = _connect()
    try:
        row = connection.execute(
            "SELECT id, title, session_id, recorded_at, created_at, language, "
            "language_probability, duration_seconds, text FROM transcriptions WHERE id = ?",
            (transcription_id,),
        ).fetchone()
        return dict(row) if row else None
    finally:
        connection.close()


def delete_transcription(transcription_id: str) -> bool:
    connection = _connect()
    try:
        with connection:
            cursor = connection.execute("DELETE FROM transcriptions WHERE id = ?", (transcription_id,))
        return cursor.rowcount > 0
    finally:
        connection.close()