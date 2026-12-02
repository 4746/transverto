import {serveStdio} from '@modelcontextprotocol/server/stdio'
import {Config} from '@oclif/core'
import {readFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

import {CTV_TRANSLATION_CACHE_FILE} from '../shared/constants.js'
import {createTransvertoMcpServer} from './server.js'

const HELP = `Transverto MCP server (stdio).

Usage: ctv-mcp [--cwd <project directory>]

Options:
  --cwd <dir>     Directory with .ctv.config.json (default: current directory)
  -h, --help      Show this help
  -v, --version   Show the version
`

const packageVersion = (): string => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json')
  return (JSON.parse(readFileSync(file, 'utf8')) as {version: string}).version
}

// The translation cache lives where the ctv CLI keeps it, so both share cached engine results.
const cacheFile = async (): Promise<string | undefined> => {
  try {
    const config = await Config.load(import.meta.url)
    return path.join(config.cacheDir, CTV_TRANSLATION_CACHE_FILE)
  } catch {
    return undefined
  }
}

export const main = async (argv: string[] = process.argv.slice(2)): Promise<void> => {
  const {values} = parseArgs({
    args: argv,
    options: {
      cwd: {type: 'string'},
      help: {short: 'h', type: 'boolean'},
      version: {short: 'v', type: 'boolean'},
    },
    strict: true,
  })

  // stdout is reserved for protocol messages; everything human-readable goes to stderr.
  if (values.help) {
    process.stderr.write(HELP)
    return
  }

  const version = packageVersion()
  if (values.version) {
    process.stderr.write(`${version}\n`)
    return
  }

  const cwd = path.resolve(values.cwd ?? process.cwd())
  const options = {cacheFile: await cacheFile(), cwd, version}
  serveStdio(() => createTransvertoMcpServer(options), {
    onerror: error => process.stderr.write(`[ctv-mcp] ${error.message}\n`),
  })
}
