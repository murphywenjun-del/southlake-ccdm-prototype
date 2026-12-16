"""v45.37 — append-only Audit Trail + expired-document deletion (Admin only).

Storage: SQLite (data/state/audit.db, stdlib only — no new dependency).

  audit_log          append-only. BEFORE UPDATE / BEFORE DELETE triggers abort, so even a
                     direct SQL client cannot rewrite history through this database. Each row
                     carries a SHA-256 hash chained to the previous row → verify_chain()
                     detects any out-of-band edit of the file.
  deleted_documents  tombstones (append-only too): which registry documents were deleted, so
                     every browser/machine hides them, and a document cannot be deleted twice.

Deletion is atomic: the document's files are first renamed to a staging name, then the
audit row + tombstone are committed in ONE transaction, and only then are the staged files
removed. If the commit fails, the files are renamed back — no deletion without its audit row.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

ADMIN_ROLE_ID = "legal"
ADMIN_ROLE_LABEL = "Admin (Legal & Compliance)"

# Event types. DOCUMENT_DELETED / DOCUMENT_DELETE_DENIED are written by the server only;
# clients may append the others through POST /api/audit.
SERVER_ONLY_ACTIONS = {"DOCUMENT_DELETED", "DOCUMENT_DELETE_DENIED", "AUDIT_ACCESS_DENIED"}
CLIENT_ACTIONS = {
    "DOCUMENT_UPLOADED", "DOCUMENT_FILED", "DOCUMENT_RETIRED", "DOCUMENT_UNRETIRED",
    "DOCUMENT_SHARED", "DOCUMENT_FOLLOWED", "DOCUMENT_UNFOLLOWED", "DOCUMENT_DISPOSAL_APPROVED",
    "PAPER_COPIES_DISPOSED", "FLAG_UPDATED", "FLAG_DEFERRED", "FLAG_DEFER_CLEARED",
    "NOTE_ADDED", "COMMENT_ADDED", "ROLE_SWITCHED", "USER_SIGNED_IN", "USER_SIGNED_OUT",
    "ACTIVITY",
}
ALL_ACTIONS = sorted(SERVER_ONLY_ACTIONS | CLIENT_ACTIONS)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            TEXT NOT NULL,          -- UTC ISO-8601, server clock
  actor_name    TEXT NOT NULL,
  actor_id      TEXT NOT NULL,
  actor_email   TEXT NOT NULL,
  actor_role    TEXT NOT NULL,          -- role id at the time of the action
  actor_role_label TEXT NOT NULL,       -- role label at the time of the action
  action        TEXT NOT NULL,
  description   TEXT NOT NULL,
  target_num    INTEGER,
  target_name   TEXT,
  target_type   TEXT,
  target_meta   TEXT,                   -- JSON: snapshot of the target (survives deletion)
  ip            TEXT NOT NULL,
  user_agent    TEXT NOT NULL,
  source        TEXT NOT NULL,          -- application source (e.g. web-dashboard/Documents)
  endpoint      TEXT NOT NULL,          -- HTTP method + path that produced the entry
  prev_hash     TEXT NOT NULL,
  hash          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS ix_audit_action ON audit_log(action);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

CREATE TABLE IF NOT EXISTS deleted_documents (
  num        INTEGER PRIMARY KEY,
  deleted_at TEXT NOT NULL,
  audit_id   INTEGER NOT NULL REFERENCES audit_log(id)
);
CREATE TRIGGER IF NOT EXISTS deleted_documents_no_update BEFORE UPDATE ON deleted_documents
  BEGIN SELECT RAISE(ABORT, 'deleted_documents is append-only'); END;
CREATE TRIGGER IF NOT EXISTS deleted_documents_no_delete BEFORE DELETE ON deleted_documents
  BEGIN SELECT RAISE(ABORT, 'deleted_documents is append-only'); END;
"""

_HASHED_FIELDS = (
    "ts", "actor_name", "actor_id", "actor_email", "actor_role", "actor_role_label", "action",
    "description", "target_num", "target_name", "target_type", "target_meta", "ip",
    "user_agent", "source", "endpoint",
)
GENESIS = "0" * 64


class AuditError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _row_hash(prev_hash: str, row: Dict[str, Any]) -> str:
    canon = json.dumps({k: row.get(k) for k in _HASHED_FIELDS}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256((prev_hash + canon).encode("utf-8")).hexdigest()


def _add_years(d: date, years: int) -> date:
    # Mirror JS Date.setFullYear(): Feb 29 + N years → Mar 1 when the target year is not a leap year.
    try:
        return d.replace(year=d.year + years)
    except ValueError:
        return date(d.year + years, 3, 1)


def retention_state(doc: Dict[str, Any], today: str) -> Dict[str, Any]:
    """Python port of retentionState() in src/data.ts (keep in sync)."""
    exp = doc.get("expiryDate")
    if not exp:
        return {"until": "", "daysLeft": 0, "status": "retained"}
    until = _add_years(date.fromisoformat(exp), int(doc.get("retentionYears") or 0))
    days_left = (until - date.fromisoformat(today)).days
    if days_left < 0:
        status = "elapsed"
    elif days_left <= 90:
        status = "imminent"
    elif exp < today:
        status = "hold"
    else:
        status = "retained"
    return {"until": until.isoformat(), "daysLeft": days_left, "status": status}


class AuditStore:
    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as conn:
            conn.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10, isolation_level=None)  # explicit BEGIN/COMMIT
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def _conn(self):
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    # ── writes ────────────────────────────────────────────────────────────
    @staticmethod
    def _insert(conn: sqlite3.Connection, entry: Dict[str, Any]) -> int:
        """Insert one audit row inside an open transaction (caller holds BEGIN IMMEDIATE)."""
        last = conn.execute("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1").fetchone()
        prev = last["hash"] if last else GENESIS
        row = {k: entry.get(k) for k in _HASHED_FIELDS}
        row["ts"] = row["ts"] or _now_iso()
        for k in ("actor_name", "actor_id", "actor_email", "actor_role", "actor_role_label",
                  "description", "ip", "user_agent", "source", "endpoint"):
            row[k] = str(row.get(k) or "unknown")[:500]
        if isinstance(row.get("target_meta"), (dict, list)):
            row["target_meta"] = json.dumps(row["target_meta"], ensure_ascii=False, sort_keys=True)
        row["hash"] = _row_hash(prev, row)
        row["prev_hash"] = prev
        cols = list(_HASHED_FIELDS) + ["prev_hash", "hash"]
        cur = conn.execute(
            f"INSERT INTO audit_log ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
            [row[c] for c in cols],
        )
        return int(cur.lastrowid)

    def append(self, entry: Dict[str, Any]) -> Dict[str, Any]:
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            new_id = self._insert(conn, entry)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()
        return self.get(new_id)

    # ── reads ─────────────────────────────────────────────────────────────
    @staticmethod
    def _to_dict(r: sqlite3.Row) -> Dict[str, Any]:
        d = dict(r)
        try:
            d["target_meta"] = json.loads(d["target_meta"]) if d.get("target_meta") else None
        except ValueError:
            pass
        return d

    def get(self, entry_id: int) -> Dict[str, Any]:
        with self._conn() as conn:
            r = conn.execute("SELECT * FROM audit_log WHERE id = ?", (entry_id,)).fetchone()
        return self._to_dict(r) if r else {}

    def query(self, action: str = "", actor: str = "", q: str = "", date_from: str = "",
              date_to: str = "", limit: int = 200, offset: int = 0) -> Dict[str, Any]:
        where, args = [], []
        if action:
            where.append("action = ?"); args.append(action)
        if actor:
            where.append("(actor_name LIKE ? OR actor_id LIKE ? OR actor_email LIKE ? OR actor_role_label LIKE ?)")
            args += [f"%{actor}%"] * 4
        if q:
            where.append("(description LIKE ? OR target_name LIKE ? OR target_type LIKE ? OR CAST(target_num AS TEXT) = ? OR ip LIKE ? OR source LIKE ?)")
            args += [f"%{q}%", f"%{q}%", f"%{q}%", q.lstrip("#"), f"%{q}%", f"%{q}%"]
        if date_from:  # YYYY-MM-DD, inclusive (UTC)
            where.append("ts >= ?"); args.append(date_from)
        if date_to:    # YYYY-MM-DD, inclusive (UTC) → compare against the next day
            where.append("ts < ?"); args.append(date_to + "￿")
        clause = (" WHERE " + " AND ".join(where)) if where else ""
        limit = max(1, min(int(limit), 1000))
        with self._conn() as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM audit_log{clause}", args).fetchone()[0]
            rows = conn.execute(
                f"SELECT * FROM audit_log{clause} ORDER BY id DESC LIMIT ? OFFSET ?",  # newest first
                args + [limit, max(0, int(offset))],
            ).fetchall()
        return {"total": total, "entries": [self._to_dict(r) for r in rows]}

    def verify_chain(self) -> Dict[str, Any]:
        prev = GENESIS
        n = 0
        with self._conn() as conn:
            for r in conn.execute("SELECT * FROM audit_log ORDER BY id ASC"):
                d = dict(r)
                if d["prev_hash"] != prev or _row_hash(prev, d) != d["hash"]:
                    return {"ok": False, "entries": n, "broken_at_id": d["id"]}
                prev = d["hash"]
                n += 1
        return {"ok": True, "entries": n, "head": prev}

    def deleted(self) -> List[Dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute("SELECT num, deleted_at, audit_id FROM deleted_documents ORDER BY num").fetchall()
        return [dict(r) for r in rows]

    def is_deleted(self, num: int) -> bool:
        with self._conn() as conn:
            return conn.execute("SELECT 1 FROM deleted_documents WHERE num = ?", (num,)).fetchone() is not None

    # ── atomic delete ─────────────────────────────────────────────────────
    def delete_document(self, entry: Dict[str, Any], num: int, files: Iterable[Path],
                        rel_to: Optional[Path] = None) -> Dict[str, Any]:
        """Stage files → commit audit row + tombstone → remove staged files.

        Raises AuditError(409) if the document is already deleted. Any failure before
        COMMIT restores the files, so the archive never loses a file without its audit row.
        """
        staged: List[tuple] = []
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")  # write lock: serialises concurrent deletes
            if conn.execute("SELECT 1 FROM deleted_documents WHERE num = ?", (num,)).fetchone():
                raise AuditError(409, f"Document #{num} has already been deleted.")
            token = uuid.uuid4().hex[:8]
            for f in files:
                tmp = f.with_name(f"{f.name}.deleting-{token}")
                f.rename(tmp)
                staged.append((f, tmp))
            entry = dict(entry)
            meta = dict(entry.get("target_meta") or {})
            def _show(f: Path) -> str:
                try:
                    return str(f.relative_to(rel_to)) if rel_to else str(f)
                except ValueError:
                    return str(f)
            meta["files_removed"] = [_show(f) for f, _ in staged]
            entry["target_meta"] = meta
            audit_id = self._insert(conn, entry)
            conn.execute(
                "INSERT INTO deleted_documents (num, deleted_at, audit_id) VALUES (?, ?, ?)",
                (num, _now_iso(), audit_id),
            )
            conn.execute("COMMIT")
        except BaseException:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            for orig, tmp in reversed(staged):
                if tmp.exists() and not orig.exists():
                    tmp.rename(orig)
            raise
        finally:
            conn.close()
        leftovers = []
        for _, tmp in staged:
            try:
                tmp.unlink()
            except OSError:
                leftovers.append(str(tmp))  # committed; the archive health check can sweep these
        result = self.get(audit_id)
        result["_leftover_staged_files"] = leftovers
        return result
