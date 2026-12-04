/**
 * Copies a project's Storage files (the objects themselves, not only the storage.objects rows the database dump has).
 * Needs the project's secret (service role) key, which is an optional second step in the dashboard. Incremental: a file
 * already copied with the same size and etag is skipped, so a nightly run only moves new or changed files.
 */
export interface StorageTarget {
  /** true when this exact version is already stored */
  has(path: string, size: number, etag: string): Promise<boolean>
  put(path: string, body: Buffer, meta: { contentType: string; etag: string }): Promise<void>
}

export interface CopyResult {
  buckets: number
  files: number
  copied: number
  skipped: number
  bytes: number
  failed: { path: string; error: string }[]
}

interface Entry {
  name: string
  id: string | null
  metadata?: { size?: number; eTag?: string; mimetype?: string } | null
}

export async function copyStorageFiles(o: {
  projectUrl: string
  secretKey: string
  target: StorageTarget
  fetch?: typeof fetch
  maxFiles?: number
  log?: (m: string, e?: Record<string, unknown>) => void
}): Promise<CopyResult> {
  const f = o.fetch ?? fetch
  const base = o.projectUrl.replace(/\/$/, '')
  const headers = { authorization: `Bearer ${o.secretKey}`, apikey: o.secretKey }
  const res: CopyResult = { buckets: 0, files: 0, copied: 0, skipped: 0, bytes: 0, failed: [] }
  const max = o.maxFiles ?? 200_000

  const br = await f(`${base}/storage/v1/bucket`, { headers })
  if (!br.ok) throw new Error(`Storage bucket list failed: HTTP ${br.status}`)
  const buckets = (await br.json()) as { id: string; name: string }[]
  res.buckets = buckets.length

  async function walk(bucket: string, prefix: string): Promise<void> {
    for (let offset = 0; ; offset += 1000) {
      const r = await f(`${base}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }),
      })
      if (!r.ok) throw new Error(`Storage list of ${bucket} failed: HTTP ${r.status}`)
      const items = (await r.json()) as Entry[]
      for (const it of items) {
        const path = prefix ? `${prefix}/${it.name}` : it.name
        if (it.id === null) {
          await walk(bucket, path) // a folder
          continue
        }
        if (res.files >= max) return
        res.files++
        const size = it.metadata?.size ?? 0
        const etag = (it.metadata?.eTag ?? '').replaceAll('"', '')
        const key = `${bucket}/${path}`
        if (await o.target.has(key, size, etag)) {
          res.skipped++
          continue
        }
        try {
          const d = await f(`${base}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${path.split('/').map(encodeURIComponent).join('/')}`, { headers })
          if (!d.ok) throw new Error(`HTTP ${d.status}`)
          const body = Buffer.from(await d.arrayBuffer())
          await o.target.put(key, body, { contentType: it.metadata?.mimetype || 'application/octet-stream', etag })
          res.copied++
          res.bytes += body.length
        } catch (e) {
          res.failed.push({ path: key, error: e instanceof Error ? e.message : String(e) })
        }
      }
      if (items.length < 1000) return
    }
  }

  for (const b of buckets) await walk(b.id, '')
  o.log?.('storage: copied', { ...res, failed: res.failed.length })
  return res
}
