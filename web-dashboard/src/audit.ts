// v45.37 — audit trail client.
// Server of record: web-dashboard/audit_store.py (append-only, hash-chained) behind
// GET /api/audit · GET /api/audit/verify · POST /api/audit · GET /api/documents/deleted ·
// DELETE /api/documents/{num}.
// The client only *appends observed events* and *reads*; time/IP/role are re-derived
// server-side from request headers (X-CCDM-*) — a client can never write its own ts/ip.
import type { Role } from './data'
import { ROLES } from './data'

export interface AuditTarget {
  num?: number
  name?: string
  type?: string
}

// ── Actor (role + user) applied to every audit request via X-CCDM-* headers ──
// App calls setAuditActor whenever the in-memory role or login identity changes
// (deep links set the in-memory role without touching localStorage, so the panel
// must read from here — not from localStorage — or it would 403 while logged in as Admin).
let actor: { role: Role | null; userId: string; context: string } = { role: null, userId: 'demo-session', context: 'web-dashboard' }

export function setAuditActor(role: Role | null, userId: string, context: string) {
  actor = { role, userId, context }
  window.dispatchEvent(new CustomEvent('ccdm:audit-actor'))
}

/** Current actor as set by the app (falls back to the persisted deep-link role). */
export function currentAuditActor(): { role: Role | null; userId: string; context: string } {
  if (actor.role || actor.userId !== 'demo-session') return actor
  try {
    const id = localStorage.getItem('sl_role')
    if (id) actor = { role: ROLES.find((r) => r.id === id) || null, userId: id, context: actor.context }
  } catch { /* localStorage unavailable */ }
  return actor
}

function actorHeaders(): Record<string, string> {
  const role = currentAuditActor().role
  return {
    'x-ccdm-role': role?.id || '',
    'x-ccdm-user': role?.user || 'demo',
    'x-ccdm-user-id': currentAuditActor().userId || 'demo-session',
    'x-ccdm-user-email': role?.email || 'demo@example.org',
    'x-ccdm-source': currentAuditActor().context || 'web-dashboard',
  }
}

// Map shared-activity kinds → server action types (audit_store.CLIENT_ACTIONS).
// Unknown kinds fall back to 'ACTIVITY' — every event is still recorded.
export const ACTIVITY_TO_AUDIT: Record<string, string> = {
  comment: 'COMMENT_ADDED',
  annotation: 'NOTE_ADDED',
  note: 'NOTE_ADDED',
  share: 'DOCUMENT_SHARED',
  follow: 'DOCUMENT_FOLLOWED',
  unfollow: 'DOCUMENT_UNFOLLOWED',
  resolve: 'FLAG_UPDATED',
  defer: 'FLAG_DEFERRED',
  dispose: 'DOCUMENT_DISPOSAL_APPROVED',
  file: 'DOCUMENT_FILED',
  upload: 'DOCUMENT_UPLOADED',
  delete: 'DOCUMENT_RETIRED',
}

/** Append a client-observed audit event. Best-effort: failures are logged, never thrown
 *  into the UI flow that triggered the event. */
export async function postAudit(action: string, description: string, target?: AuditTarget): Promise<void> {
  try {
    const res = await fetch('/api/audit', {
      method: 'POST',
      headers: { ...actorHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, description, target: target ?? {} }),
    })
    if (!res.ok) {
      const detail = (await res.json().catch(() => ({}))).detail
      console.warn(`[audit] ${action} rejected (${res.status}): ${detail}`)
    }
  } catch (e) {
    console.warn(`[audit] ${action} not recorded (API offline):`, e)
  }
}

/** Server tombstones for permanently deleted documents (merged with the local cache so
 *  the document list stays consistent even if the API is briefly offline).
 *  Throws when the API is unreachable — callers distinguish offline from "none deleted". */
export async function fetchDeletedNums(): Promise<number[]> {
  const res = await fetch('/api/documents/deleted')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data: { deleted?: { num: number }[] } = await res.json()
  const serverNums: number[] = (data.deleted || []).map((d) => d.num)
  let cached: number[] = []
  try { cached = JSON.parse(localStorage.getItem('ccdm_deleted_docs') || '[]') } catch { /* cache is optional */ }
  return [...new Set([...serverNums, ...cached])]
}

export interface DeleteResult {
  ok: boolean
  num: number
  audit_id: number
  ts: string
  files_removed: string[]
}

/** Admin-only: permanently delete an expired (retention-elapsed) document.
 *  The server re-checks role + expiry and writes the audit row atomically.
 *  Throws Error with the server detail on 4xx (modal shows the message). */
export async function deleteExpiredDocument(num: number, reason: string): Promise<DeleteResult> {
  const res = await fetch(`/api/documents/${num}`, {
    method: 'DELETE',
    headers: { ...actorHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  })
  const body: Partial<DeleteResult> & { detail?: string } = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(body.detail || `Deletion refused (#${num}) — status ${res.status}`)
  }
  return body as DeleteResult
}
