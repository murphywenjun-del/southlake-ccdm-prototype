// v45.37 — audit trail views (server: audit_store.py, hash-chained append-only SQLite).
// Read access is Admin-only (GET /api/audit enforces the role server-side); the UI
// renders a "restricted" notice instead of a broken table when that happens.
import { useEffect, useState } from 'react'
import type { ContractDoc } from './data'
import { currentAuditActor } from './audit'

interface AuditEntry {
  id: number
  ts: string
  actor_name: string
  actor_id: string
  actor_role_label: string
  action: string
  description: string
  target_num: number | null
  target_name: string | null
  target_type: string | null
  ip: string
  source: string
}

const card: React.CSSProperties = {
  border: '1px solid var(--border, rgba(148,163,184,.25))', borderRadius: 10,
  background: 'rgba(15,23,42,.6)', padding: '12px 16px', fontSize: 13, color: 'var(--foreground, #e2e8f0)',
}
const th: React.CSSProperties = { textAlign: 'left', padding: '6px 8px', fontSize: 11, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--muted-foreground, #94a3b8)' }
const td: React.CSSProperties = { padding: '6px 8px', verticalAlign: 'top', borderTop: '1px solid rgba(148,163,184,.15)' }

function auditHeaders(): Record<string, string> {
  // Role comes from the app's live actor (deep links set the in-memory role without
  // writing localStorage) — falling back to the persisted id keeps logged-in sessions working.
  const a = currentAuditActor()
  return {
    'x-ccdm-role': a.role?.id || '',
    'x-ccdm-user': a.role?.user || 'demo',
    'x-ccdm-user-id': a.userId || 'demo-session',
    'x-ccdm-user-email': a.role?.email || 'demo@example.org',
    'x-ccdm-source': a.context || 'web-dashboard/AuditTrail',
  }
}

export function AuditTrailView({ refreshKey }: { refreshKey: number }) {
  const [entries, setEntries] = useState<AuditEntry[]>([])
  const [total, setTotal] = useState(0)
  const [chain, setChain] = useState<{ ok: boolean; entries: number; broken_at_id?: number; head?: string } | null>(null)
  const [restricted, setRestricted] = useState(false)
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(true)
  const [actorTick, setActorTick] = useState(0)

  // Refetch whenever the app's role/identity changes (setAuditActor emits this).
  useEffect(() => {
    const onActor = () => setActorTick((t) => t + 1)
    window.addEventListener('ccdm:audit-actor', onActor)
    return () => window.removeEventListener('ccdm:audit-actor', onActor)
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const params = new URLSearchParams()
      if (q.trim()) params.set('q', q.trim())
      const res = await fetch(`/api/audit?${params.toString()}`, { headers: auditHeaders() })
      if (res.status === 403) { if (!cancelled) { setRestricted(true); setLoading(false) } return }
      const data = await res.json()
      if (cancelled) return
      setRestricted(false)
      setEntries(data.entries || [])
      setTotal(data.total ?? 0)
      const v = await fetch('/api/audit/verify', { headers: auditHeaders() }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      if (!cancelled) { setChain(v); setLoading(false) }
    })()
    return () => { cancelled = true }
  }, [refreshKey, q, actorTick])

  if (restricted) {
    return (
      <div style={card}>
        <strong>Audit Trail</strong>
        <div style={{ marginTop: 8, opacity: .7 }}>
          Restricted to <strong>Admin (Legal &amp; Compliance)</strong>. Switch roles to view the log.
        </div>
      </div>
    )
  }

  return (
    <div style={card}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <strong>Audit Trail <span style={{ fontWeight: 400, fontSize: 12, opacity: .65 }}>append-only · hash-chained · {total} entries</span></strong>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search description / document # / IP…"
          style={{ background: 'transparent', border: '1px solid var(--border, rgba(148,163,184,.3))', borderRadius: 6, padding: '4px 8px', fontSize: 12, color: 'inherit', width: 220 }}
        />
      </div>

      {chain && (
        <div style={{ marginTop: 8, fontSize: 12, opacity: .8 }}>
          {chain.ok
            ? <>✅ Hash chain verified across {chain.entries} entries — no tampering detected <span style={{ opacity: .6 }}>(head {String(chain.head || '').slice(0, 16)}…)</span></>
            : <>⚠️ Hash chain broken at entry #{chain.broken_at_id} — {chain.entries} entries verified before the break</>}
        </div>
      )}

      <div style={{ marginTop: 10, overflowX: 'auto' }}>
        {loading ? <div style={{ opacity: .6 }}>Loading audit log…</div>
          : entries.length === 0
            ? <div style={{ opacity: .6 }}>No audit entries match.</div>
            : (
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={th}>#</th><th style={th}>Time (UTC)</th><th style={th}>Action</th>
                    <th style={th}>Actor</th><th style={th}>Description</th><th style={th}>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((e) => (
                    <tr key={e.id}>
                      <td style={td}>{e.id}</td>
                      <td style={td}>{e.ts.replace('T', ' ').slice(0, 19)}</td>
                      <td style={td}><span style={{ fontFamily: 'monospace', fontSize: 11 }}>{e.action}</span></td>
                      <td style={td}>{e.actor_name}<br /><span style={{ opacity: .6, fontSize: 11 }}>{e.actor_role_label}</span></td>
                      <td style={td}>
                        {e.description}
                        {e.target_num != null && <div style={{ opacity: .65, fontSize: 11 }}>doc #{e.target_num}{e.target_name ? ` — ${e.target_name}` : ''}</div>}
                      </td>
                      <td style={{ ...td, opacity: .6, fontSize: 11 }}>{e.source}<br />{e.ip}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
      </div>
      <div style={{ marginTop: 8, fontSize: 11, opacity: .5 }}>
        Reads are recorded (AUDIT_ACCESS_DENIED is appended for non-Admin roles). Deletions are written server-side only.
      </div>
    </div>
  )
}

// ── Admin-only permanent-deletion confirmation modal ───────────────────────
export function DeleteDocumentModal({ doc, actorLabel, onCancel, onConfirm }: {
  doc: ContractDoc
  actorLabel: string
  onCancel: () => void
  onConfirm: (reason: string) => Promise<void> | void
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!reason.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await onConfirm(reason.trim())
    } catch (e) {
      // Server refused (403/409/5xx) — show the detail instead of pretending it worked.
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <div
      onClick={(e) => { e.stopPropagation() }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
    >
      <div style={{ maxWidth: 480, width: '92%', background: '#0f172a', border: '1px solid rgba(248,113,113,.4)', borderRadius: 12, padding: 20, color: '#e2e8f0', fontSize: 13 }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: '#f87171' }}>Permanently delete document #{doc.num}?</div>
        <div style={{ marginTop: 6, opacity: .8 }}>
          {doc.displayName} ({doc.type}){doc.expiryDate ? ` · expired ${doc.expiryDate}` : ''}
        </div>
        <div style={{ marginTop: 8, fontSize: 12, opacity: .65 }}>
          This removes the document files and its archive folder state. The action is written to the
          append-only audit trail as <code>DOCUMENT_DELETED</code> by the server and cannot be undone.
        </div>
        <label style={{ display: 'block', marginTop: 12, fontSize: 12, opacity: .75 }}>Deletion reason (required, recorded in the audit trail)</label>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          placeholder="e.g. Retention period elapsed 2026-09-30; approved for disposal per Records Policy §4.2"
          style={{ marginTop: 4, width: '100%', boxSizing: 'border-box', background: 'rgba(15,23,42,.8)', border: '1px solid rgba(148,163,184,.35)', borderRadius: 8, padding: '8px 10px', color: 'inherit', fontSize: 13, resize: 'vertical' }}
        />
        {error && <div style={{ marginTop: 8, color: '#f87171', fontSize: 12 }}>⚠️ {error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <button onClick={onCancel} disabled={busy} style={{ padding: '7px 14px', borderRadius: 8, border: '1px solid rgba(148,163,184,.4)', background: 'transparent', color: 'inherit', fontSize: 13, cursor: 'pointer' }}>Cancel</button>
          <button
            onClick={submit}
            disabled={!reason.trim() || busy}
            style={{ padding: '7px 14px', borderRadius: 8, border: 'none', background: '#dc2626', color: '#fff', fontSize: 13, cursor: 'pointer', opacity: (!reason.trim() || busy) ? .45 : 1 }}
          >
            {busy ? 'Deleting…' : 'Permanently delete'}
          </button>
        </div>
        <div style={{ marginTop: 10, fontSize: 11, opacity: .45 }}>Acting as {actorLabel}</div>
      </div>
    </div>
  )
}
