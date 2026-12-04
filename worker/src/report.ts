import { fmt } from './manifest.js'
import { gbText, type EgressEstimate, type RestoreReport, type RunDoc } from './model.js'

/**
 * The emails the worker sends: the drill report and run failures. Same look as the account emails (api/src/emails.ts):
 * cream page, white card, 560 px wide, table layout. Built for a phone first: the verdict and what to do come first,
 * only tables that need attention are listed (stacked, never a wide table), everything else is one click away.
 */

export interface Mail {
  subject: string
  html: string
  text: string
}

const C = { ink: '#14212B', soft: '#5A4A3E', paper: '#FFF4E6', card: '#FFFFFF', rule: '#EAD9C2', flare: '#F2541B', ok: '#1F6B5A', okBg: '#E3F1EC', bad: '#B3261E', badBg: '#FBE7E5', warn: '#8A5A00', warnBg: '#FDF0D5' }
const FOOT = 'Liferaft · Sascha Heyer · hello@liferaftbackups.com'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const dur = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`
}
/** "Dec 4, 17:07 UTC" */
const when = (ms: number) => {
  const d = new Date(ms)
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${d.toISOString().slice(11, 16)} UTC`
}
const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : `−${fmt(-n)}`)

type Tone = 'ok' | 'bad' | 'warn'

interface Body {
  subject: string
  preheader: string
  tone: Tone
  /** short status word in the pill: "Drill passed", "Needs attention" */
  status: string
  heading: string
  /** HTML blocks, in order */
  blocks: string[]
  button: { label: string; url: string }
  reason: string
}

const p = (t: string, extra = '') => `<p style="margin:0 0 14px;font-size:16px;line-height:1.5;color:${C.ink};${extra}">${t}</p>`

/** Two to four key facts, one per line (label left, value right), so nothing runs wider than a phone. */
function facts(rows: [string, string][]): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 18px;border-top:1px solid ${C.rule};">
${rows.map(([k, v]) => `<tr><td style="padding:9px 0;border-bottom:1px solid ${C.rule};font-size:14px;color:${C.soft};">${esc(k)}</td><td align="right" style="padding:9px 0;border-bottom:1px solid ${C.rule};font-size:14px;font-weight:700;color:${C.ink};">${esc(v)}</td></tr>`).join('\n')}
</table>`
}

function steps(items: string[]): string {
  return `<p style="margin:6px 0 8px;font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${C.soft};">What to do</p>
<ol style="margin:0 0 18px;padding-left:20px;font-size:16px;line-height:1.5;color:${C.ink};">${items.map((i) => `<li style="margin:0 0 6px;">${i}</li>`).join('')}</ol>`
}

function layout(b: Body): string {
  const pill = b.tone === 'ok' ? `background:${C.okBg};color:${C.ok};` : b.tone === 'warn' ? `background:${C.warnBg};color:${C.warn};` : `background:${C.badBg};color:${C.bad};`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(b.subject)}</title></head>
<body style="margin:0;padding:0;background:${C.paper};font-family:Helvetica,Arial,sans-serif;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(b.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.paper};"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="padding:0 4px 16px;font-size:22px;font-weight:800;letter-spacing:-0.5px;color:${C.ink};"><span style="display:inline-block;width:14px;height:14px;border:4px solid ${C.flare};border-radius:50%;vertical-align:-3px;margin-right:8px;"></span>Liferaft</td></tr>
<tr><td style="background:${C.card};border:1px solid ${C.rule};border-radius:18px;padding:24px 20px 10px;">
<p style="margin:0 0 12px;"><span style="display:inline-block;${pill}border-radius:99px;padding:4px 12px;font-size:13px;font-weight:700;">${esc(b.status)}</span></p>
<h1 style="margin:0 0 14px;font-weight:800;font-size:24px;line-height:1.2;letter-spacing:-0.4px;color:${C.ink};">${esc(b.heading)}</h1>
${b.blocks.join('\n')}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 18px;"><tr><td style="background:${C.ink};border-radius:99px;">
<a href="${esc(b.button.url)}" style="display:inline-block;padding:13px 24px;font-size:16px;font-weight:700;color:${C.paper};text-decoration:none;">${esc(b.button.label)}</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:18px 4px 0;font-size:12px;line-height:1.6;color:${C.soft};">${esc(b.reason)}<br>${esc(FOOT)}<br>Questions? Just reply.</td></tr>
</table></td></tr></table></body></html>`
}

interface TableResult {
  schema: string
  name: string
  expected: number
  restored: number | null
  ok: boolean
}

/** Each table that did not match as a small stacked block: name, then backup → restored and the difference. */
function problemTables(bad: TableResult[]): string {
  const shown = bad.slice(0, 8)
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">
${shown
  .map((t) => {
    const diff = t.restored === null ? 'missing after restore' : `${signed(t.restored - t.expected)} rows`
    return `<tr><td style="padding:10px 12px;background:${C.badBg};border-radius:10px;">
<div style="font:600 14px/1.35 ui-monospace,Menlo,Consolas,monospace;color:${C.ink};word-break:break-all;">${esc(`${t.schema}.${t.name}`)}</div>
<div style="font-size:14px;line-height:1.4;color:${C.ink};margin-top:2px;">${fmt(t.expected)} in the backup → ${t.restored === null ? 'none' : fmt(t.restored)} restored · <b style="color:${C.bad};">${esc(diff)}</b></div>
</td></tr><tr><td style="height:6px;line-height:6px;font-size:0;">&nbsp;</td></tr>`
  })
  .join('\n')}
${bad.length > shown.length ? `<tr><td style="font-size:14px;color:${C.soft};">and ${bad.length - shown.length} more tables, listed on the project page</td></tr>` : ''}
</table>`
}

/** "7 backups, 1 download, 1 drill": what touched the project, as one line instead of a list. */
function accessLine(access: { action: string }[]): string {
  const n = (re: RegExp) => access.filter((a) => re.test(a.action)).length
  const parts: string[] = []
  const backups = n(/pg_dump/)
  const downloads = n(/download/)
  const roles = n(/login role created/)
  if (backups) parts.push(`${backups} backup${backups === 1 ? '' : 's'}`)
  if (downloads) parts.push(`${downloads} download link${downloads === 1 ? '' : 's'}`)
  if (roles) parts.push(`${roles} temporary login role${roles === 1 ? '' : 's'} (each deleted after its run)`)
  return parts.length ? parts.join(', ') : 'nothing besides this drill'
}

/** The drill report. Passed: one line of good news and the facts. Failed: what is wrong, what to do, the tables that differ. */
export function drillMail(o: { projectName: string; projectId: string; run: RunDoc; appUrl: string; access: { at: number; action: string; detail: string }[] }): Mail {
  const d = o.run.drill!
  const url = `${o.appUrl}/app/projects/${o.projectId}`
  const bad = d.tables.filter((t) => !t.ok)
  const missingRows = bad.reduce((s, t) => s + Math.max(0, t.expected - (t.restored ?? 0)), 0)
  const reason = `You get this because Liferaft runs restore drills for ${o.projectName}. Change which emails you get on the project page.`
  const fn = d.functions
  const fnLine = fn ? (fn.failed.length ? `${fn.failed.length} of ${fn.count} damaged` : `${fmt(fn.count)}, all intact`) : null

  if (d.passed) {
    const subject = `Drill passed: ${fmt(d.restoredRows)} rows came back (${o.projectName})`
    const html = layout({
      subject,
      preheader: `Every table of ${o.projectName} restored with the same row count. Nothing to do.`,
      tone: 'ok',
      status: 'Drill passed',
      heading: `All ${fmt(d.restoredRows)} rows of ${o.projectName} came back.`,
      blocks: [
        p(`We restored your newest copy into a fresh Postgres and counted every table. <b>Nothing to do.</b>`),
        facts([
          ['Copy tested', when(d.backupAt)],
          ['Tables', `${fmt(d.tables.length)}, all matching`],
          ...(fnLine ? [['Edge Functions', fnLine] as [string, string]] : []),
          ['Restore took', dur(o.run.durationMs ?? 0)],
          ['Since the last report', accessLine(o.access)],
        ]),
      ],
      button: { label: 'See every table', url },
      reason,
    })
    const text = [
      `All ${fmt(d.restoredRows)} rows of ${o.projectName} came back. Nothing to do.`,
      '',
      `Copy tested: ${when(d.backupAt)}`,
      `Tables: ${d.tables.length}, all matching`,
      ...(fnLine ? [`Edge Functions: ${fnLine}`] : []),
      `Restore took: ${dur(o.run.durationMs ?? 0)}`,
      `Since the last report: ${accessLine(o.access)}`,
      '',
      `See every table: ${url}`,
      '',
      reason,
      FOOT,
    ].join('\n')
    return { subject, html, text }
  }

  const badFns = fn?.failed ?? []
  const heading =
    bad.length === 0 && badFns.length
      ? `${badFns.length === 1 ? `The Edge Function ${badFns[0]} does` : `${badFns.length} Edge Functions do`} not match the stored checksum.`
      : bad.length === 1
        ? `${bad[0].schema}.${bad[0].name} did not restore completely.`
        : `${bad.length} tables did not restore completely.`
  const fnBlock = badFns.length
    ? [p(`Edge Functions that no longer match the checksum taken at backup time: <b>${esc(badFns.slice(0, 8).join(', '))}</b>${badFns.length > 8 ? ` and ${badFns.length - 8} more` : ''}.`)]
    : []
  const subject = `Action needed: restore drill failed for ${o.projectName}`
  const lostLine = missingRows ? ` ${fmt(missingRows)} row${missingRows === 1 ? '' : 's'} that were in your database at backup time did not come back.` : ''
  const todo = [
    `Press <b>Back up now</b> on the project page to make a fresh copy, then <b>Run a drill</b>.`,
    `If the new drill passes, you're covered again. If it fails the same way, reply to this email and we'll look at it with you.`,
  ]
  const html = layout({
    subject,
    preheader: `Your newest copy of ${o.projectName} would not fully restore. Your live database is not affected.`,
    tone: 'bad',
    status: 'Needs attention',
    heading,
    blocks: [
      p(`We restored your copy of ${esc(when(d.backupAt))} and counted every table.${esc(lostLine)} <b>Your live Supabase database is not affected</b>, but this copy can't be trusted for a restore.`),
      steps(todo),
      ...fnBlock,
      ...(bad.length
        ? [
            p('Tables that differ:', `font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${C.soft};margin:6px 0 8px;`),
            problemTables(bad),
            p(`${fmt(d.tables.length - bad.length)} other tables matched.`, `font-size:14px;color:${C.soft};`),
          ]
        : [p(`All ${fmt(d.tables.length)} tables matched.`, `font-size:14px;color:${C.soft};`)]),
    ],
    button: { label: 'Open the project', url },
    reason,
  })
  const text = [
    `ACTION NEEDED: ${heading}`,
    '',
    `We restored your copy of ${when(d.backupAt)}.${lostLine} Your live Supabase database is not affected, but this copy can't be trusted for a restore.`,
    '',
    'What to do:',
    '1. Press "Back up now" on the project page, then "Run a drill".',
    "2. If it fails the same way, reply to this email and we'll look at it with you.",
    '',
    ...(badFns.length ? [`Edge Functions that do not match their checksum: ${badFns.join(', ')}`, ''] : []),
    bad.length ? 'Tables that differ:' : `All ${d.tables.length} tables matched.`,
    ...bad.slice(0, 8).map((t) => `- ${t.schema}.${t.name}: ${fmt(t.expected)} in the backup, ${t.restored === null ? 'none' : fmt(t.restored)} restored`),
    ...(bad.length > 8 ? [`- and ${bad.length - 8} more`] : []),
    '',
    `Open the project: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

/** What a failure means and what to do, from the error text. */
function explain(kind: 'backup' | 'drill', error: string): { heading: string; meaning: string; todo: string[] } {
  const e = error.toLowerCase()
  if (kind === 'drill' && e.includes('checksum'))
    return {
      heading: 'Your newest copy is damaged.',
      meaning: 'The stored file no longer matches the checksum we recorded when we made it, so it would not restore. Your live database is not affected.',
      todo: ['Press <b>Back up now</b> on the project page to make a fresh copy, then <b>Run a drill</b>.', 'If this happens again, reply to this email.'],
    }
  if (/password authentication|authentication failed|role .* does not exist|no supabase authorization|refresh|invalid_grant|unauthorized|401/.test(e))
    return {
      heading: 'Liferaft can no longer log in to your database.',
      meaning: 'The backup could not start, so no new copy was made. Your earlier copies are untouched.',
      todo: [
        'If you connected with Supabase: open the project page and connect again (the authorization may have been revoked).',
        'If you pasted a connection string: the role or its password changed. Run the role SQL from the project page again and save the new connection string.',
      ],
    }
  if (/permission denied/.test(e))
    return {
      heading: "Liferaft's role can't read everything.",
      meaning: 'The backup stopped because the role lacks read access to part of the database. Your earlier copies are untouched.',
      todo: ['Run the role SQL from the project page again (it grants read access to every table).', 'Then press <b>Back up now</b>.'],
    }
  if (/paused|could not translate host|timeout|timed out|econnrefused|enotfound/.test(e))
    return {
      heading: "Liferaft couldn't reach your database.",
      meaning: 'Most often the Supabase project is paused or was restarted. Your earlier copies are untouched.',
      todo: ['Check the project is running in the Supabase dashboard.', 'Then press <b>Back up now</b>. The next scheduled run also tries again.'],
    }
  return {
    heading: kind === 'backup' ? "The backup didn't finish." : "The restore drill didn't finish.",
    meaning: kind === 'backup' ? 'No new copy was made this time. Your earlier copies are untouched.' : 'We could not check your newest copy this time. Your live database and your copies are not changed.',
    todo: [`Press <b>${kind === 'backup' ? 'Back up now' : 'Run a drill'}</b> on the project page to try again.`, 'If it keeps failing, reply to this email with the error below.'],
  }
}

export function failureMail(o: { projectName: string; projectId: string; kind: 'backup' | 'drill'; error: string; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}`
  const x = explain(o.kind, o.error)
  const subject = `Action needed: ${o.kind === 'backup' ? 'backup' : 'restore drill'} failed for ${o.projectName}`
  const reason = `You get this because Liferaft backs up ${o.projectName}. Failures are always emailed.`
  const html = layout({
    subject,
    preheader: x.meaning,
    tone: 'bad',
    status: 'Needs attention',
    heading: x.heading,
    blocks: [
      p(esc(x.meaning)),
      steps(x.todo),
      `<p style="margin:0 0 6px;font-size:13px;color:${C.soft};">The error, for reference:</p>
<p style="margin:0 0 18px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;background:${C.paper};border-radius:10px;padding:10px 12px;color:${C.ink};word-break:break-all;overflow-wrap:anywhere;">${esc(o.error)}</p>`,
    ],
    button: { label: 'Open the project', url },
    reason,
  })
  const strip = (t: string) => t.replace(/<[^>]+>/g, '')
  const text = [
    `ACTION NEEDED: ${x.heading}`,
    '',
    x.meaning,
    '',
    'What to do:',
    ...x.todo.map((t, i) => `${i + 1}. ${strip(t)}`),
    '',
    `Error: ${o.error}`,
    '',
    `Open the project: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

/**
 * The egress heads-up: this project's backups alone read about 4 GB or more a month from Supabase, close to Supabase
 * Free's 5 GB once the app's own traffic is added. Sent once per crossing (model.ts egressMailDue), whatever the report
 * setting. Calm: it is a cost note, not a failure.
 */
export function egressMail(o: { projectName: string; projectId: string; estimate: EgressEstimate; backupEveryDays: number; supabasePlan: string | null; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}#backup-frequency`
  const e = o.estimate
  const runs = Math.round(e.backupsPerMonth)
  const daily = o.backupEveryDays < 7
  const subject = `${o.projectName} may exceed Supabase Free's egress`
  const filesPart = e.filesBytes > 0 ? ` plus ${gbText(e.filesBytes)} of changed Storage files` : ''
  const intro = `Each backup reads the whole database out of Supabase, which counts as egress on your Supabase bill. ${o.projectName} is ${gbText(e.dbBytes)} uncompressed${filesPart}, backed up ${runs} times a month: about ${gbText(e.monthlyBytes)} a month. Supabase Free includes 5 GB a month, and your app's own traffic comes on top.`
  const planNote = o.supabasePlan === 'free' ? '' : ' We could not read the Supabase plan of this project. If it is on a paid Supabase plan (250 GB included), you can ignore this.'
  const weeklyBytes = Math.round((e.dbBytes + e.filesBytes) * (30 / 7))
  const todo = [
    ...(daily ? [`Switch this project to weekly backups on the project page: about ${gbText(weeklyBytes)} a month (4 backups).`] : []),
    'Or upgrade the Supabase project to a paid plan if daily copies matter to you (250 GB of egress included).',
  ]
  const reason = `You get this because Liferaft backs up ${o.projectName}. We send it once when the estimate goes above 4 GB a month, whatever your report setting.`
  const html = layout({
    subject,
    preheader: `About ${gbText(e.monthlyBytes)} a month read from Supabase by backups.`,
    tone: 'warn',
    status: 'Heads-up',
    heading: subject,
    blocks: [
      p(esc(intro + planNote)),
      facts([
        ['Database (uncompressed)', gbText(e.dbBytes)],
        ['Backups per month', String(runs)],
        ['Read from Supabase', `≈ ${gbText(e.monthlyBytes)}/month`],
      ]),
      steps(todo.map(esc)),
    ],
    button: { label: daily ? 'Switch to weekly' : 'Open the project', url },
    reason,
  })
  const text = [
    subject,
    '',
    intro + planNote,
    '',
    `Database (uncompressed): ${gbText(e.dbBytes)}`,
    `Backups per month: ${runs}`,
    `Read from Supabase: about ${gbText(e.monthlyBytes)}/month`,
    '',
    'What to do:',
    ...todo.map((t, i) => `${i + 1}. ${t}`),
    '',
    `Open the project: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

/** "167 rows in Supabase's own tables (auth.schema_migrations, storage.migrations) were not copied: the new project has its own." */
export function notCopiedLine(r: Pick<RestoreReport, 'notCopied'>): string {
  const n = r.notCopied ?? []
  if (!n.length) return ''
  const rows = n.reduce((s, t) => s + t.rows, 0)
  return `${fmt(rows)} ${rows === 1 ? 'row' : 'rows'} in Supabase's own tables (${n.map((t) => `${t.schema}.${t.name}`).join(', ')}) were not copied: the new project has its own.`
}

/** After a restore into another Supabase project: what came back, and the secrets to set. */
export function restoreMail(o: { projectName: string; projectId: string; run: RunDoc; appUrl: string }): Mail {
  const r = o.run.restore!
  const url = `${o.appUrl}/app/projects/${o.projectId}`
  const target = `${r.targetName} (${r.targetRef})`
  const date = r.backupAt ? new Date(r.backupAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : 'the chosen copy'
  const reason = `You get this because someone started a restore of ${o.projectName} on Liferaft.`
  const finished = r.tables.length > 0
  const secretsLine = r.secrets.length ? `Set these Edge Function secrets in ${r.targetName} (Edge Functions › Secrets): ${r.secrets.join(', ')}. Liferaft never stores their values.` : ''
  const fnText = `${fmt(r.functions.deployed)} ${r.functions.deployed === 1 ? 'function' : 'functions'}`
  if (o.run.status === 'ok') {
    const subject = r.staging
      ? `Staging copy of ${date} in ${r.targetName}: ${fmt(r.restoredRows)} rows, personal data masked`
      : `Restored copy of ${date} into ${r.targetName}: ${fmt(r.restoredRows)} rows, ${fmt(r.files.uploaded)} files, ${fnText}`
    const todo = [
      ...(r.secrets.length ? [`Set these Edge Function secrets in ${esc(r.targetName)} (Edge Functions › Secrets): <b>${esc(r.secrets.join(', '))}</b>. Liferaft never stores their values.`] : []),
      'Point your app at the new project’s URL and API keys.',
    ]
    const html = layout({
      subject,
      preheader: `${fmt(r.restoredRows)} rows restored into ${target}.`,
      tone: 'ok',
      status: 'Restore done',
      heading: `${o.projectName} is restored into ${r.targetName}.`,
      blocks: [
        p(`Your copy of ${esc(o.projectName)} from ${esc(when(r.backupAt))} is now in <b>${esc(target)}</b>. We counted every table there: all match the copy.`),
        facts([
          ['Rows', `${fmt(r.restoredRows)} in ${fmt(r.tables.length)} tables`],
          ['Storage files', `${fmt(r.files.uploaded)} uploaded`],
          ['Edge Functions', `${fmt(r.functions.deployed)} deployed`],
          ['Took', dur(o.run.durationMs ?? 0)],
        ]),
        ...(notCopiedLine(r) ? [p(esc(notCopiedLine(r)), `font-size:14px;color:${C.soft};`)] : []),
        steps(todo),
        ...(r.staging ?[p(`<b>Masked before anything reached ${esc(r.targetName)}:</b>`), `<ul style="margin:0 0 18px;padding-left:20px;font-size:14px;line-height:1.5;color:${C.ink};">${r.staging.masked.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`] : []),
        ...r.notes.map((n) => p(esc(n), `font-size:14px;color:${C.soft};`)),
      ],
      button: { label: 'See every table', url },
      reason,
    })
    const text = [
      `${o.projectName} is restored into ${target}.`,
      '',
      `Copy: ${when(r.backupAt)}`,
      `Rows: ${fmt(r.restoredRows)} in ${r.tables.length} tables, all matching`,
      `Storage files: ${r.files.uploaded} uploaded`,
      `Edge Functions: ${r.functions.deployed} deployed`,
      ...(notCopiedLine(r) ? [notCopiedLine(r)] : []),
      ...(secretsLine ? ['', secretsLine] : []),
      ...(r.staging ?['', `Masked before anything reached ${r.targetName}:`, ...r.staging.masked.map((m) => `- ${m}`)] : []),
      ...r.notes.map((n) => `Note: ${n}`),
      '',
      `See every table: ${url}`,
      '',
      reason,
      FOOT,
    ].join('\n')
    return { subject, html, text }
  }
  const bad = r.tables.filter((t) => !t.ok)
  const subject = `Action needed: restore into ${r.targetName} ${finished ? 'is not complete' : 'did not finish'} (${o.projectName})`
  const heading = finished ? `The restore into ${r.targetName} is not complete.` : `The restore into ${r.targetName} did not run to the end.`
  const html = layout({
    subject,
    preheader: o.run.error ?? 'The restore needs a look.',
    tone: 'bad',
    status: 'Needs attention',
    heading,
    blocks: [
      p(esc(o.run.error ?? 'The restore stopped.')),
      ...(bad.length ? [p('Tables that differ:', `font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${C.soft};margin:6px 0 8px;`), problemTables(bad)] : []),
      ...r.notes.map((n) => p(esc(n), `font-size:14px;color:${C.soft};`)),
      ...(r.restoreErrors.length
        ? [`<p style="margin:0 0 18px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;background:${C.paper};border-radius:10px;padding:10px 12px;color:${C.ink};word-break:break-all;overflow-wrap:anywhere;">${esc(r.restoreErrors[0])}</p>`]
        : []),
      steps(
        finished
          ? ['Open the project page to see every table.', 'Reply to this email and we will look at it with you. Your Liferaft copies and your original project are not changed.']
          : ['Fix what the message says, then start the restore again from the project page.', 'Your Liferaft copies and your original project are not changed.'],
      ),
    ],
    button: { label: 'Open the project', url },
    reason,
  })
  const text = [
    `ACTION NEEDED: ${heading}`,
    '',
    o.run.error ?? '',
    ...bad.slice(0, 8).map((t) => `- ${t.schema}.${t.name}: ${fmt(t.expected)} in the copy, ${t.restored === null ? 'none' : fmt(t.restored)} restored`),
    ...r.notes.map((n) => `Note: ${n}`),
    ...(secretsLine ? ['', secretsLine] : []),
    '',
    `Open the project: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

// ---------------------------------------------------------------- pause guard

/** Supabase's current rule (supabase.com/docs/guides/platform/free-project-pausing, checked 2026-12-04). */
export const RESUME_WINDOW = '1 year'
const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const strip = (t: string) => t.replace(/<[^>]+>/g, '')
const link = (url: string, label: string) => `<a href="${esc(url)}" style="color:${C.ink};font-weight:700;">${esc(label)}</a>`
const mono = (t: string) =>
  `<p style="margin:0 0 18px;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;background:${C.paper};border-radius:10px;padding:10px 12px;color:${C.ink};word-break:break-all;overflow-wrap:anywhere;">${esc(t)}</p>`
const code = (t: string) => `<code style="font:13px ui-monospace,Menlo,Consolas,monospace;word-break:break-all;">${esc(t)}</code>`

/** The project was paused by Supabase (or, with a connection string, fails the way a paused project fails). Once per pause. */
export function pausedMail(o: { projectName: string; projectId: string; ref: string | null; source: 'api' | 'connection'; since: number; newestCopyAt: number | null; error?: string; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}`
  const dash = o.ref ? `https://supabase.com/dashboard/project/${o.ref}` : 'https://supabase.com/dashboard/projects'
  const sure = o.source === 'api'
  const subject = sure ? `${o.projectName} was paused by Supabase` : `${o.projectName} looks paused by Supabase`
  const intro = sure
    ? 'Supabase pauses projects on its Free plan after a week of low activity. While the project is paused, your app can’t reach its database, API or Storage.'
    : 'The last two backups could not reach the database, and they failed the way a paused Supabase project fails. Supabase pauses projects on its Free plan after a week of low activity; while paused, your app can’t reach its database, API or Storage.'
  const copy = o.newestCopyAt ? `The newest is from ${when(o.newestCopyAt)}.` : 'There is no finished copy yet.'
  const rest = sure
    ? `${copy} We make no new backups while the project is paused, and we delete none of the copies we have.`
    : `${copy} We keep trying on schedule, delete none of the copies we have, and don’t email about each failed backup until one gets through again.`
  const todo = [
    `Resume it in the Supabase dashboard: open ${link(dash, 'the project')} and click <b>Resume project</b>.`,
    `Supabase lets you resume a paused project for up to ${RESUME_WINDOW} (its rule as of December 2026). After that it can’t be resumed from the dashboard, and once Supabase deletes the project its own backups are gone too. Your Liferaft copies stay either way.`,
    ...(sure ? [] : ['Not paused? Then the connection string or the backup role changed: run the role SQL from the project page again.']),
    'Projects on a paid Supabase plan are never paused for inactivity.',
  ]
  const reason = `You get this once per pause of ${o.projectName}, whatever your report setting.`
  const html = layout({
    subject,
    preheader: 'Your app is offline until it is resumed. Your Liferaft copies are safe.',
    tone: 'warn',
    status: sure ? 'Paused by Supabase' : 'Looks paused',
    heading: subject,
    blocks: [
      p(esc(intro)),
      p(`<b>Your Liferaft copies are safe.</b> ${esc(rest)}`),
      facts([
        [sure ? 'Paused since' : 'Unreachable since', when(o.since)],
        ['Newest Liferaft copy', o.newestCopyAt ? when(o.newestCopyAt) : 'none yet'],
        ['Supabase resume window', RESUME_WINDOW],
      ]),
      steps(todo),
      ...(o.error ? [`<p style="margin:0 0 6px;font-size:13px;color:${C.soft};">The last error:</p>`, mono(o.error)] : []),
    ],
    button: { label: 'Open the project in Liferaft', url },
    reason,
  })
  const text = [
    subject,
    '',
    intro,
    '',
    `Your Liferaft copies are safe. ${rest}`,
    '',
    'What to do:',
    `1. Resume it in the Supabase dashboard: ${dash} → Resume project.`,
    ...todo.slice(1).map((t, i) => `${i + 2}. ${strip(t)}`),
    '',
    ...(o.error ? [`Last error: ${o.error}`, ''] : []),
    `Open the project in Liferaft: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

/** The project runs again after a pause. Only with "Every report". */
export function backOnlineMail(o: { projectName: string; projectId: string; pausedSince: number; at: number; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}`
  const subject = `${o.projectName} is back online`
  const body = `${o.projectName} is running again (paused since ${when(o.pausedSince)}, running again by ${when(o.at)}). Liferaft backs it up on schedule again.`
  const reason = `You get this because ${o.projectName} is set to every report. Change which emails you get on the project page.`
  const html = layout({ subject, preheader: 'Backups run on schedule again.', tone: 'ok', status: 'Back online', heading: subject, blocks: [p(esc(body))], button: { label: 'Open the project', url }, reason })
  return { subject, html, text: [subject, '', body, '', `Open the project: ${url}`, '', reason, FOOT].join('\n') }
}

// ---------------------------------------------------------------- pg_cron monitor

interface CronJobLike {
  id: number
  name: string
  command: string
  schedule: string
  lastRunAt: number | null
  lastError: string | null
  lastErrorAt: number | null
  runs24h: number
  failed24h: number
}

const historySql = (id: number) => `select status, start_time, return_message from cron.job_run_details where jobid = ${id} order by start_time desc limit 20;`
const cronReason = (name: string) => `You get this because Liferaft watches the pg_cron jobs of ${name}: one email per incident, at most one a day per job. Mute cron emails on the project page.`

/** A pg_cron job failed. Once per incident (cron.ts mergeCron). */
export function cronFailedMail(o: { projectName: string; projectId: string; job: CronJobLike; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}#cron`
  const j = o.job
  const subject = `Cron job ${j.name} failed (${o.projectName})`
  const often = `${fmt(j.failed24h)} of ${fmt(j.runs24h)} run${j.runs24h === 1 ? '' : 's'} failed`
  const intro = `pg_cron ran ${j.name} in ${o.projectName}${j.lastErrorAt ? ` at ${when(j.lastErrorAt)}` : ''} and it ended with an error. Liferaft only reads the job history; nothing was changed.`
  const todo = [
    'Run the command by hand in the Supabase SQL Editor to see the full error.',
    `See its recent runs: ${code(historySql(j.id))}`,
    'Once a run succeeds, the incident is closed; a new failure after that emails again.',
  ]
  const reason = cronReason(o.projectName)
  const html = layout({
    subject,
    preheader: j.lastError ?? 'A pg_cron job ended with an error.',
    tone: 'bad',
    status: 'Cron job failed',
    heading: `The cron job ${j.name} failed.`,
    blocks: [
      p(esc(intro)),
      facts([
        ['Failed at', j.lastErrorAt ? when(j.lastErrorAt) : 'recently'],
        ['Last 24 hours', often],
        ['Schedule', j.schedule],
      ]),
      ...(j.lastError ? [`<p style="margin:0 0 6px;font-size:13px;color:${C.soft};">The error:</p>`, mono(j.lastError)] : []),
      `<p style="margin:0 0 6px;font-size:13px;color:${C.soft};">The command:</p>`,
      mono(j.command),
      steps(todo),
    ],
    button: { label: 'See all scheduled jobs', url },
    reason,
  })
  const text = [
    `The cron job ${j.name} failed.`,
    '',
    intro,
    '',
    `Failed at: ${j.lastErrorAt ? when(j.lastErrorAt) : 'recently'}`,
    `Last 24 hours: ${often}`,
    `Schedule: ${j.schedule}`,
    ...(j.lastError ? [`Error: ${j.lastError}`] : []),
    `Command: ${j.command}`,
    '',
    'What to do:',
    ...todo.map((t, i) => `${i + 1}. ${strip(t)}`),
    '',
    `See all scheduled jobs: ${url}`,
    '',
    reason,
    FOOT,
  ].join('\n')
  return { subject, html, text }
}

/** A pg_cron job has not run for more than twice its schedule's gap. Once until it runs again. */
export function cronMissedMail(o: { projectName: string; projectId: string; job: CronJobLike; gap: string; appUrl: string }): Mail {
  const url = `${o.appUrl}/app/projects/${o.projectId}#cron`
  const j = o.job
  const subject = j.lastRunAt ? `Cron job ${j.name} hasn’t run since ${day(j.lastRunAt)} (${o.projectName})` : `Cron job ${j.name} hasn’t run yet (${o.projectName})`
  const intro = `Its schedule (${j.schedule}) asks for a run at least every ${o.gap}, but ${j.lastRunAt ? `the newest run in cron.job_run_details started ${when(j.lastRunAt)}` : 'cron.job_run_details has no run of it'}.`
  const why = 'Usually the pg_cron background worker stopped (a database restart or upgrade can do that), the previous run is still going (pg_cron skips a run while the last one is busy), or the job was scheduled again under a new name.'
  const todo = [
    `See its recent runs: ${code(historySql(j.id))}`,
    `Check that pg_cron’s worker runs: ${code("select pid, backend_start from pg_stat_activity where backend_type = 'pg_cron launcher';")} No row means it stopped; restarting the project in the Supabase dashboard starts it again.`,
    'We email again only after the job has run and then misses again.',
  ]
  const reason = cronReason(o.projectName)
  const html = layout({
    subject,
    preheader: intro,
    tone: 'warn',
    status: 'Cron job missed',
    heading: j.lastRunAt ? `${j.name} hasn’t run since ${when(j.lastRunAt)}.` : `${j.name} hasn’t run yet.`,
    blocks: [p(esc(intro)), p(esc(why)), `<p style="margin:0 0 6px;font-size:13px;color:${C.soft};">The command:</p>`, mono(j.command), steps(todo)],
    button: { label: 'See all scheduled jobs', url },
    reason,
  })
  const text = [subject, '', intro, why, '', `Command: ${j.command}`, '', 'What to do:', ...todo.map((t, i) => `${i + 1}. ${strip(t)}`), '', `See all scheduled jobs: ${url}`, '', reason, FOOT].join('\n')
  return { subject, html, text }
}
