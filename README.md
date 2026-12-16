# Southlake CCDM — Critical Corporate Document Management (Prototype)

A working prototype that helps Southlake Health identify and manage risk in critical
corporate documents (contracts, agreements, policies). Documents never leave the machine:
OCR, compliance checks, and AI assistance all run locally.

All sample documents in this repository are **synthetic** — they contain no real PHI
or real Southlake data.

## Quick start

Requirements: Python 3.10+, Node 18+, Ollama (local LLM, optional for AI features).

```bash
# 1. Frontend dev server (http://localhost:5173)
cd web-dashboard
npm install
npm run dev

# 2. Backend API (http://localhost:8000)
#    from this repo's root:
./start_server.sh
#    or:  cd web-dashboard && uvicorn server:app --reload --port 8000
```

Open http://localhost:5173/critical-corporate-document-management/ and sign in with
any employee ID (roles are simulated in the browser). The **Admin (Legal & Compliance)**
role unlocks the retention-deletion workflow.

## What's in this repo

| Path | Contents |
|---|---|
| `web-dashboard/` | The application: React + TypeScript frontend (`src/`), FastAPI backend (`server.py`), demo contract archive (`data/archive/`) |
| `start_server.sh` | Backend launch script |
| `uploads/` | Landing directory for documents uploaded through the Filing workflow (kept empty here; files created at runtime) |
| `SOW_Signed_Version.docx` | Signed statement of work |
| `CCDM-Trial-Installation-Spec-v45.31.docx` | Trial installation specification |

## Where files land at runtime

Everything stays inside the install directory:

- Uploaded originals → `uploads/`
- Confirmed filings → `web-dashboard/data/archive/<Category>/<Subcategory>/`
- Application state (resolved/deferred flags, follows, audit log) → `web-dashboard/data/state/`
- AI analysis outputs → `web-dashboard/data/results/`

## Notes for the review team

- The demo archive (`web-dashboard/data/archive/`) ships with 13 synthetic agreements
  across the five categories so every tab has real content to work with.
- `web-dashboard/data/state/handoff.json` ships empty (all flags open). State written
  during use persists in that file plus `data/state/audit.db`.
- The AI features (clause review, executive summary, fix-wizard drafts) call Ollama on
  `localhost:11434`. If Ollama is not running, the rest of the prototype still works.
