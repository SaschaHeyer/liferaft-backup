import { describe, expect, it } from 'vitest'
import { isAllowedHost, maskConn, parseConn, projectRef, scrub } from '../src/conn.js'
import { dumpArgs } from '../src/dump.js'
import { copyStorageFiles } from '../src/storagefiles.js'

describe('connection strings', () => {
  const pooler = 'postgresql://liferaft_backup.abcdefghijklmnopqrst:p%40ss:w0rd@aws-0-eu-central-1.pooler.supabase.com:5432/postgres'

  it('parses a Supabase session pooler string', () => {
    const c = parseConn(pooler)
    expect(c).toEqual({ host: 'aws-0-eu-central-1.pooler.supabase.com', port: 5432, user: 'liferaft_backup.abcdefghijklmnopqrst', password: 'p@ss:w0rd', database: 'postgres' })
    expect(projectRef(c)).toBe('abcdefghijklmnopqrst')
  })

  it('masks the password', () => {
    expect(maskConn(pooler)).toBe('postgresql://liferaft_backup.abcdefghijklmnopqrst:********@aws-0-eu-central-1.pooler.supabase.com:5432/postgres')
    expect(maskConn('nonsense')).toBe('postgresql://…')
  })

  it('only allows Supabase hosts (local hosts only in development)', () => {
    expect(isAllowedHost('aws-0-eu-central-1.pooler.supabase.com')).toBe(true)
    expect(isAllowedHost('aws-1-us-east-2.pooler.supabase.com')).toBe(true)
    expect(isAllowedHost('db.abcdefghijklmnopqrst.supabase.co')).toBe(true)
    expect(isAllowedHost('evil.example.com')).toBe(false)
    expect(isAllowedHost('pooler.supabase.com.evil.com')).toBe(false)
    expect(isAllowedHost('169.254.169.254')).toBe(false)
    expect(isAllowedHost('127.0.0.1')).toBe(false)
    expect(isAllowedHost('127.0.0.1', true)).toBe(true)
  })

  it('scrubs connection strings and secrets out of messages', () => {
    expect(scrub(`could not connect to ${pooler} with password=hunter22`, ['hunter22'])).toBe('could not connect to postgresql://… with password=…')
    expect(scrub('FATAL: password authentication failed for user "x" (secret s3cr3t)', ['s3cr3t'])).toBe('FATAL: password authentication failed for user "x" (secret …)')
  })

  it('rejects what is not a connection string', () => {
    expect(() => parseConn('https://example.com')).toThrow(/starts with postgresql/)
    expect(() => parseConn('postgresql://@host/db')).toThrow(/no user/)
  })
})

describe('pg_dump flags', () => {
  it('dumps without owners and grants, skips Supabase-managed schemas, uses the snapshot', () => {
    const a = dumpArgs('00000003-0000001B-1')
    expect(a).toContain('--no-owner')
    expect(a).toContain('--no-privileges')
    expect(a).toContain('--exclude-schema=vault')
    expect(a).not.toContain('--exclude-schema=auth')
    expect(a).not.toContain('--exclude-schema=storage')
    expect(a).toContain('--snapshot=00000003-0000001B-1')
    expect(a.join(' ')).not.toMatch(/password/i)
  })
})

describe('Storage file copy', () => {
  it('walks buckets and folders, copies new files and skips unchanged ones', async () => {
    const stored = new Map<string, { size: number; etag: string; body: string }>([['avatars/old.png', { size: 3, etag: 'e-old', body: 'old' }]])
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-secret')
      const j = (b: unknown) => new Response(JSON.stringify(b))
      if (u.endsWith('/storage/v1/bucket')) return j([{ id: 'avatars', name: 'avatars' }])
      if (u.endsWith('/object/list/avatars')) {
        const { prefix } = JSON.parse(String(init?.body))
        if (prefix === '')
          return j([
            { name: 'old.png', id: '1', metadata: { size: 3, eTag: '"e-old"', mimetype: 'image/png' } },
            { name: 'new.png', id: '2', metadata: { size: 5, eTag: '"e-new"', mimetype: 'image/png' } },
            { name: 'team', id: null },
          ])
        if (prefix === 'team') return j([{ name: 'a b.png', id: '3', metadata: { size: 4, eTag: 'e-ab', mimetype: 'image/png' } }])
      }
      if (u.endsWith('/object/authenticated/avatars/new.png')) return new Response('fresh')
      if (u.endsWith('/object/authenticated/avatars/team/a%20b.png')) return new Response('abab')
      return new Response('nope', { status: 404 })
    }) as typeof fetch
    const r = await copyStorageFiles({
      projectUrl: 'https://abcdefghijklmnopqrst.supabase.co',
      secretKey: 'sk-secret',
      fetch: f,
      target: {
        has: async (p, size, etag) => stored.get(p)?.size === size && stored.get(p)?.etag === etag,
        put: async (p, body, m) => void stored.set(p, { size: body.length, etag: m.etag, body: body.toString() }),
      },
    })
    expect(r).toMatchObject({ buckets: 1, files: 3, copied: 2, skipped: 1, bytes: 9, failed: [] })
    expect(stored.get('avatars/team/a b.png')?.body).toBe('abab')
  })
})
