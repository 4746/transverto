import path from 'node:path'

import type {IConfig} from './config.js'
import type {ILabelAddConflict, ILabelAddPlan} from './entities/label-add.js'
import type {ITranslationBatchOutput, ITranslationFailed} from './entities/translation-batch.js'

import {LABEL_VALIDATION_DEFAULT} from './config.js'
import {LabelAddExecutor} from './label-add-executor.js'
import {inspectLabelAddKey, LabelAddPlanner} from './label-add-planner.js'
import {LabelAddRepository} from './label-add.repository.js'
import {resolveTranslationBatchConfig} from './translation-batch.config.js'
import {TranslationBatchService} from './translation-batch.service.js'
import {TranslationService} from './translation.service.js'

export type TLabelAddOutcome = 'empty' | 'engine' | 'preserved' | 'provided' | 'source'

export interface ILabelAddServiceInput {
  /** Translate target languages without a provided value with the configured engine. */
  autoTranslate?: boolean
  /** Translation cache file shared with the CLI; required when the engine is used. */
  cacheFile?: string
  config: IConfig
  cwd: string
  /** Validate and plan only; nothing is translated or written. */
  dryRun?: boolean
  key: string
  /** Required to replace a key that already exists in any language. */
  overwrite?: boolean
  sourceLanguage?: string
  sourceText: string
  translations?: Readonly<Record<string, string>>
}

export interface ILabelAddLanguageResult {
  language: string
  outcome: TLabelAddOutcome
  /** Final value; `null` for engine translations in a dry run and for preserved values. */
  value: null | string
}

export interface ILabelAddServiceResult {
  dryRun: boolean
  existing: string[]
  /** Changed files, relative to the project directory. */
  files: string[]
  key: string
  languages: ILabelAddLanguageResult[]
  sourceLanguage: string
}

const pathConflictMessage = (conflicts: readonly ILabelAddConflict[]): string => conflicts
  .map(conflict => `Translation key "${conflict.key}" has a path conflict in ${conflict.language}.`)
  .join(' ')

const translationFailureMessage = (batch: ITranslationBatchOutput): string => {
  const lines = [
    'Engine translation failed; label was not added:',
    ...batch.failed.map((failed: ITranslationFailed) =>
      `- ${failed.request.to} [${failed.category}]: ${failed.message}`),
    ...batch.conflicts.map(conflict =>
      `- ${conflict.request.to} [placeholder]: expected ${conflict.sourcePlaceholders.join(', ') || 'none'}, received ${conflict.translatedPlaceholders.join(', ') || 'none'}`),
    ...batch.skipped.map(skipped => `- ${skipped.request.to} [skipped]: ${skipped.reason}`),
    ...batch.remaining.map(remaining => `- ${remaining.request.to} [not translated]: ${remaining.reason}`),
  ]
  return lines.join('\n')
}

const RESERVED_KEY_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

// Runs before planning so a dry run rejects exactly the keys a real write would reject.
const validateKey = (config: IConfig, key: string): void => {
  if (typeof key !== 'string' || key.trim() === '') throw new Error('Label key must not be empty.')
  const pattern = config.labelValidation || LABEL_VALIDATION_DEFAULT
  if (!new RegExp(pattern).test(key)) {
    throw new Error(`Label key "${key}" does not match labelValidation ${pattern}.`)
  }

  const segments = key.split('.')
  if (segments.includes('')) {
    throw new Error(`Label key "${key}" must not contain empty segments (leading, trailing or repeated dots).`)
  }

  const reserved = segments.find(segment => RESERVED_KEY_SEGMENTS.has(segment))
  if (reserved) throw new Error(`Label key "${key}" must not contain the reserved segment "${reserved}".`)
}

const describe = (
  plan: ILabelAddPlan,
  engineValues: ReadonlyMap<string, string>,
): ILabelAddLanguageResult[] => {
  const provided = new Map(plan.provided.map(entry => [entry.language, entry.text]))
  const requested = new Set(plan.requests.map(request => request.to))
  const empty = new Set(plan.emptyTargets)

  return plan.languages.map(language => {
    if (language === plan.source) return {language, outcome: 'source', value: plan.sourceText}
    if (provided.has(language)) return {language, outcome: 'provided', value: provided.get(language)}
    if (requested.has(language)) return {language, outcome: 'engine', value: engineValues.get(language) ?? null}
    if (empty.has(language)) return {language, outcome: 'empty', value: ''}
    return {language, outcome: 'preserved', value: null}
  })
}

/**
 * Non-interactive label add used by the MCP server: validates the key and the provided translations,
 * optionally fills the remaining languages with the configured engine and writes every dictionary and
 * the generated types in one file transaction.
 */
const addNow = async (input: ILabelAddServiceInput): Promise<ILabelAddServiceResult> => {
  const {config} = input
  validateKey(config, input.key)
  if (typeof input.sourceText !== 'string' || input.sourceText.trim() === '') {
    throw new Error('Source text must not be empty.')
  }

  const sourceLanguage = input.sourceLanguage ?? config.langCodeDefault
  const snapshot = await LabelAddRepository.load(config, {cwd: input.cwd})
  const inspection = inspectLabelAddKey(snapshot, input.key)
  if (inspection.conflicts.length > 0) throw new Error(pathConflictMessage(inspection.conflicts))
  if (inspection.existing.length > 0 && !input.overwrite) {
    throw new Error(
      `Label "${input.key}" already exists in ${inspection.existing.join(', ')}. Pass overwrite: true to replace it.`,
    )
  }

  const plan = LabelAddPlanner.create(snapshot, {
    autoTranslate: input.autoTranslate ?? false,
    key: input.key,
    source: sourceLanguage,
    sourceText: input.sourceText,
    translations: input.translations,
  })
  if (plan.conflicts.length > 0) throw new Error(pathConflictMessage(plan.conflicts))

  let translationService: TranslationService | undefined
  if (plan.requests.length > 0) {
    if (!input.cacheFile) throw new Error('A translation cache file is required for engine translation.')
    translationService = TranslationService.fromConfig(config, {cacheFile: input.cacheFile, deferCacheWrites: true})
  }

  const result = (files: string[], engineValues: ReadonlyMap<string, string>): ILabelAddServiceResult => ({
    dryRun: input.dryRun ?? false,
    existing: [...inspection.existing],
    files: files.map(file => path.relative(snapshot.cwd, file).split(path.sep).join('/')),
    key: input.key,
    languages: describe(plan, engineValues),
    sourceLanguage,
  })

  if (input.dryRun) return result([], new Map())

  let batch: ITranslationBatchOutput | null = null
  if (translationService) {
    batch = await new TranslationBatchService({
      translate: translationService.translate.bind(translationService),
      translateBatch: translationService.translateBatch.bind(translationService),
    }).execute([...plan.requests], {
      config: resolveTranslationBatchConfig(config.batch),
      dryRun: false,
    })
    const incomplete = batch.failed.length + batch.conflicts.length + batch.skipped.length + batch.remaining.length
    if (incomplete > 0) throw new Error(translationFailureMessage(batch))
  }

  const files = await LabelAddExecutor.apply({batch, plan, snapshot})

  if (translationService && batch) {
    try {
      await translationService.cacheResults(batch.results)
    } catch {
      // The label is already written; a cache failure must not turn the call into an error.
    }
  }

  return result(files, new Map((batch?.results ?? []).map(item => [item.to, item.translatedText])))
}

const queues = new Map<string, Promise<unknown>>()

/**
 * Runs label adds for the same project one after another. Parallel calls (an agent may issue several tool calls at
 * once) would otherwise plan against the same snapshot and all but one would fail the file preconditions.
 * Writes from other processes are still guarded by the file locks of the transaction.
 */
const add = async (input: ILabelAddServiceInput): Promise<ILabelAddServiceResult> => {
  const project = path.resolve(input.cwd)
  const previous = queues.get(project) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(() => addNow(input))
  queues.set(project, current)
  try {
    return await current
  } finally {
    if (queues.get(project) === current) queues.delete(project)
  }
}

export const LabelAddService = {add}
