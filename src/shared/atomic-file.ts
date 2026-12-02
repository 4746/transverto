import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export interface IFileMutation {
  content?: Buffer | string
  delete?: boolean
  file: string
}

export interface IFilePrecondition {
  expected: Buffer | null
  file: string
}

export interface IFileTransactionOptions {
  preconditions?: IFilePrecondition[]
}

const LOCK_TIMEOUT_MS = 10_000
const LOCK_STALE_MS = 30_000
const LOCK_RETRY_MS = 20

const readFileState = async (file: string): Promise<Buffer | null> => {
  const stat = fs.statSync(file, {throwIfNoEntry: false})
  if (!stat) return null
  if (!stat.isFile()) throw new Error(`Transaction target is not a file: ${file}`)
  return fs.promises.readFile(file)
}

const writeFileAtomic = async (file: string, content: Buffer | string): Promise<void> => {
  const directory = path.dirname(file)
  const temporaryFile = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`)

  await fs.promises.mkdir(directory, {recursive: true})

  try {
    await fs.promises.writeFile(temporaryFile, content, {flag: 'wx'})
    await fs.promises.rename(temporaryFile, file)
  } finally {
    await fs.promises.rm(temporaryFile, {force: true})
  }
}

const lockPath = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.lock`)

const sleep = async (ms: number): Promise<void> => new Promise(resolve => {
  setTimeout(resolve, ms)
})

const acquireLock = async (file: string): Promise<string> => {
  const lock = lockPath(file)
  await fs.promises.mkdir(path.dirname(lock), {recursive: true})
  const deadline = Date.now() + LOCK_TIMEOUT_MS

  for (;;) {
    try {
      await fs.promises.writeFile(lock, String(process.pid), {flag: 'wx'})
      return lock
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }

    // A lock left behind by a crashed process is removed once it is clearly older than any transaction.
    const stat = fs.statSync(lock, {throwIfNoEntry: false})
    if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
      await fs.promises.rm(lock, {force: true})
      continue
    }

    if (Date.now() > deadline) throw new Error(`Timed out waiting for another write to finish: ${file}`)
    await sleep(LOCK_RETRY_MS)
  }
}

/**
 * Runs `action` while holding a lock file next to every given file. Locks are taken in sorted order, so
 * transactions running at the same time in this or another process (for example the CLI and the MCP server)
 * are serialized without deadlocks.
 */
const withFileLocks = async <T>(files: string[], action: () => Promise<T>): Promise<T> => {
  const locks: string[] = []
  try {
    for (const file of [...new Set(files.map(item => path.resolve(item)))].sort()) {
      // eslint-disable-next-line no-await-in-loop
      locks.push(await acquireLock(file))
    }

    return await action()
  } finally {
    await Promise.all(locks.map(lock => fs.promises.rm(lock, {force: true})))
  }
}

export async function applyFileTransaction(
  mutations: IFileMutation[],
  options: IFileTransactionOptions = {},
): Promise<void> {
  const targets = mutations.map(({file}) => path.resolve(file))
  if (new Set(targets).size !== targets.length) {
    throw new Error('A file transaction cannot mutate the same path more than once.')
  }

  const preconditions = options.preconditions ?? []
  const preconditionTargets = preconditions.map(({file}) => path.resolve(file))
  if (new Set(preconditionTargets).size !== preconditionTargets.length) {
    throw new Error('A file transaction cannot check the same precondition path more than once.')
  }

  // The precondition check and the writes must not interleave with another transaction on the same files;
  // otherwise both pass the check and the later write silently replaces the earlier one.
  await withFileLocks([...targets, ...preconditionTargets], async () => {
    const snapshots = new Map<string, Buffer | null>()
    for (const file of targets) {
      snapshots.set(file, await readFileState(file))
    }

    for (const [index, precondition] of preconditions.entries()) {
      const file = preconditionTargets[index]
      const current = snapshots.has(file) ? snapshots.get(file) ?? null : await readFileState(file)
      const matches = precondition.expected === null
        ? current === null
        : current !== null && current.equals(precondition.expected)
      if (!matches) throw new Error(`File changed after sync planning: ${file}`)
    }

    const applied: string[] = []
    try {
      for (const mutation of mutations) {
        const file = path.resolve(mutation.file)
        if (mutation.delete) await fs.promises.rm(file, {force: true})
        else if (mutation.content === undefined) throw new Error(`Missing content for ${file}.`)
        else await writeFileAtomic(file, mutation.content)
        applied.push(file)
      }
    } catch (error) {
      for (const file of applied.reverse()) {
        const snapshot = snapshots.get(file)
        if (snapshot === null) await fs.promises.rm(file, {force: true})
        else if (snapshot) await writeFileAtomic(file, snapshot)
      }

      throw error
    }
  })
}

export {withFileLocks, writeFileAtomic}
