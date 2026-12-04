import { fmt } from './manifest.js'
import type { RunDoc } from './model.js'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const dur = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} m ${s % 60} s`
}
const when = (ms: number) => new Date(ms).toUTCString().replace(' GMT', ' UTC')

export interface Mail {
  subject: string
  html: string
  text: string
}

const FOOT = 'Liferaft · Sascha Heyer · hello@liferaftbackups.com'

function frame(title: string, body: string, appUrl: string, projectId: string): string {
  return `<!doctype html><html><body style="margin:0;background:#FFF4E6;font:16px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#14212B">
<div style="max-width:620px;margin:0 auto;padding:28px 20px">
<p style="font-weight:800;font-size:20px;margin:0 0 18px">Liferaft</p>
<h1 style="font-size:28px;line-height:1.15;margin:0 0 14px">${esc(title)}</h1>
${body}
<p style="margin:24px 0"><a href="${esc(appUrl)}/app/projects/${esc(projectId)}" style="background:#14212B;color:#FFF4E6;padding:12px 18px;border-radius:999px;text-decoration:none;font-weight:700">Open the project</a></p>
<p style="color:#5A4A3E;font-size:13px">${FOOT}</p></div></body></html>`
}

/** The weekly drill report: the result, every table with expected and restored rows, and what accessed the project. */
export function drillMail(o: { projectName: string; projectId: string; run: RunDoc; appUrl: string; access: { at: number; action: string; detail: string }[] }): Mail {
  const d = o.run.drill!
  const subject = d.passed
    ? `Drill passed: ${fmt(d.restoredRows)} rows came back (${o.projectName})`
    : `Drill FAILED for ${o.projectName}: ${d.tables.filter((t) => !t.ok).length} tables did not match`
  const rows = [...d.tables].sort((a, b) => Number(a.ok) - Number(b.ok) || b.expected - a.expected).slice(0, 40)
  const table = `<table style="width:100%;border-collapse:collapse;font:13px/1.3 ui-monospace,Menlo,monospace">
<tr><th align="left">Table</th><th align="right">Backup</th><th align="right">Restored</th><th align="right">Check</th></tr>
${rows.map((t) => `<tr><td style="border-top:1px solid #EAD9C2;padding:6px 0">${esc(`${t.schema}.${t.name}`)}</td><td align="right">${fmt(t.expected)}</td><td align="right">${t.restored === null ? 'missing' : fmt(t.restored)}</td><td align="right" style="color:${t.ok ? '#1F6B5A' : '#B3261E'};font-weight:600">${t.ok ? 'match' : 'MISMATCH'}</td></tr>`).join('\n')}
${d.tables.length > rows.length ? `<tr><td colspan="4" style="border-top:1px solid #EAD9C2;padding:6px 0">${d.tables.length - rows.length} more tables, all ${d.tables.slice(40).every((t) => t.ok) ? 'matching' : 'listed in the dashboard'}</td></tr>` : ''}
</table>`
  const lead = d.passed
    ? `<p>We restored the backup of ${esc(when(d.backupAt))} into a fresh Postgres ${d.scratchMajor} and counted every table. <b>${fmt(d.restoredRows)} rows in ${d.tables.length} tables, all of them came back</b>, in ${dur(o.run.durationMs ?? 0)}.</p>`
    : `<p>We restored the backup of ${esc(when(d.backupAt))} and the row counts did not match the backup's manifest. The copy is kept; please look at the tables below and reply to this email if you want help.</p>`
  const warn = d.restoreErrorCount
    ? `<p style="font-size:14px;color:#5A4A3E">${d.restoreErrorCount} objects needed Supabase-only extensions and were skipped in the scratch database (rows are not affected), e.g. <code>${esc(d.restoreErrors[0] ?? '')}</code></p>`
    : ''
  const access = o.access.length
    ? `<h2 style="font-size:18px;margin:22px 0 6px">Access this week</h2><ul style="padding-left:18px;font-size:14px">${o.access
        .slice(0, 20)
        .map((a) => `<li>${esc(when(a.at))}: ${esc(a.action)}, ${esc(a.detail)}</li>`)
        .join('')}</ul>`
    : ''
  const html = frame(d.passed ? `${fmt(d.restoredRows)} rows. All of them came back.` : 'The restore drill did not match.', lead + table + warn + access, o.appUrl, o.projectId)
  const text = [
    subject,
    '',
    d.passed ? `Restored the backup of ${when(d.backupAt)}: ${fmt(d.restoredRows)} rows in ${d.tables.length} tables, all matched.` : 'The row counts did not match:',
    ...rows.map((t) => `${t.schema}.${t.name}: ${fmt(t.expected)} -> ${t.restored === null ? 'missing' : fmt(t.restored)} ${t.ok ? 'match' : 'MISMATCH'}`),
    '',
    ...o.access.slice(0, 20).map((a) => `${when(a.at)}: ${a.action}, ${a.detail}`),
    '',
    `${o.appUrl}/app/projects/${o.projectId}`,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

export function failureMail(o: { projectName: string; projectId: string; kind: 'backup' | 'drill'; error: string; appUrl: string }): Mail {
  const subject = `${o.kind === 'backup' ? 'Backup' : 'Restore drill'} failed for ${o.projectName}`
  const body = `<p>Tonight's ${o.kind === 'backup' ? 'backup' : 'restore drill'} did not finish. Your earlier copies are untouched.</p>
<p style="font:13px/1.4 ui-monospace,Menlo,monospace;background:#fff;border-radius:12px;padding:12px">${esc(o.error)}</p>
<p>Most often the role's password changed or the project is paused. Reply to this email if it keeps happening.</p>`
  return { subject, html: frame(subject, body, o.appUrl, o.projectId), text: `${subject}\n\n${o.error}\n\n${o.appUrl}/app/projects/${o.projectId}\n${FOOT}` }
}
