#!/usr/bin/env node

const {main} = await import('../dist/mcp/cli.js')

try {
  await main()
} catch (error) {
  process.stderr.write(`ctv-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
