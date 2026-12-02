import path from 'node:path'

const queues = new Map<string, Promise<unknown>>()

/**
 * Runs write operations for the same project one after another. Parallel calls (an agent may issue several tool
 * calls at once) would otherwise plan against the same snapshot and all but one would fail the file preconditions.
 * Writes from other processes are still guarded by the file locks of the transaction.
 */
export const runInProjectQueue = async <T>(cwd: string, action: () => Promise<T>): Promise<T> => {
  const project = path.resolve(cwd)
  const previous = queues.get(project) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(action)
  queues.set(project, current)
  try {
    return await current
  } finally {
    if (queues.get(project) === current) queues.delete(project)
  }
}
