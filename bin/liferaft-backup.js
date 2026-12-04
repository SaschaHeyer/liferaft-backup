#!/usr/bin/env node
// Entry point for running the CLI straight from GitHub (npx github:SaschaHeyer/liferaft-backup). There the worker is a
// folder next to the CLI, not an installed package, so `liferaft-worker` is resolved to it here.
import * as nodeModule from 'node:module'

const worker = new URL('../worker/dist/src/index.js', import.meta.url).href
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: (s, c, next) => next(s === 'liferaft-worker' ? worker : s, c) })
} else {
  nodeModule.register(`data:text/javascript,${encodeURIComponent(`export function resolve(s, c, next) { return next(s === 'liferaft-worker' ? ${JSON.stringify(worker)} : s, c) }`)}`)
}

const { main } = await import('../cli/dist/src/cli.js')
main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  },
)
