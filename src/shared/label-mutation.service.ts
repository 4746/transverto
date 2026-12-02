import path from 'node:path'

import type {IFileMutation} from './atomic-file.js'
import type {IConfig} from './config.js'
import type {ILabelAddProjectSnapshot} from './entities/label-add.js'
import type {ILabelMutationConflict, ILabelMutationPlan} from './entities/label-mutation.js'

import {applyFileTransaction} from './atomic-file.js'
import {LabelAddRepository} from './label-add.repository.js'
import {validateKeySegments, validateLabelKey} from './label-key.js'
import {LabelMutationExecutor} from './label-mutation-executor.js'
import {LabelMutationPlanner} from './label-mutation-planner.js'
import {LabelMutationRepository} from './label-mutation.repository.js'
import {comparePlaceholders} from './placeholder.js'
import {runInProjectQueue} from './project-queue.js'
import {cloneSyncDictionary, inspectSyncPath, serializeSyncDictionary, setSyncPath} from './sync.repository.js'

interface IProjectInput {
  config: IConfig
  cwd: string
  /** Validate and plan only; nothing is written. */
  dryRun?: boolean
}

export interface ILabelRenameInput extends IProjectInput {
  /** Languages to rename in; defaults to every configured language. */
  languages?: string[]
  newKey: string
  oldKey: string
  /** Replace values that already exist under the new key. */
  overwrite?: boolean
}

export interface ILabelDeleteInput extends IProjectInput {
  exclude?: string[]
  include?: string[]
  /** Languages to delete from; defaults to every configured language. */
  languages?: string[]
  /** Exact key, branch prefix, or a pattern with `*` at the start or the end. */
  pattern: string
}

export interface ILabelReplaceInput extends IProjectInput {
  key: string
  /** New values keyed by language code; may include the source language. */
  translations: Readonly<Record<string, string>>
}

export interface ILabelMutationChangeResult {
  from: string
  language: string
  overwritten: string[]
  to: null | string
  value: string
}

export interface ILabelMutationServiceResult {
  changes: ILabelMutationChangeResult[]
  dryRun: boolean
  /** Changed files, relative to the project directory. */
  files: string[]
  languages: string[]
  matchedKeys: string[]
  operation: 'delete' | 'rename'
}

export interface ILabelReplaceLanguageResult {
  changed: boolean
  language: string
  previous: null | string
  value: string
}

export interface ILabelReplacePlaceholderWarning {
  expected: string[]
  language: string
  received: string[]
}

export interface ILabelReplaceResult {
  dryRun: boolean
  files: string[]
  key: string
  languages: ILabelReplaceLanguageResult[]
  /** Languages that were not replaced and whose placeholders no longer match the new source text. */
  placeholderWarnings: ILabelReplacePlaceholderWarning[]
}

const relativeFiles = (cwd: string, files: string[]): string[] =>
  files.map(file => path.relative(cwd, file).split(path.sep).join('/'))

const conflictMessage = (conflicts: readonly ILabelMutationConflict[]): string => [
  'The change was not applied because of conflicts:',
  ...conflicts.map(conflict => {
    const destination = conflict.to ? ` -> ${conflict.to}` : ''
    return `- ${conflict.language ?? 'all languages'}: ${conflict.from}${destination} (${conflict.reason}: ${conflict.targets.join(', ')})`
  }),
].join('\n')

const runMutation = async (
  input: IProjectInput & {languages?: string[]},
  plan: (snapshot: Awaited<ReturnType<typeof LabelMutationRepository.load>>) => ILabelMutationPlan,
  notFound: string,
): Promise<ILabelMutationServiceResult> => runInProjectQueue(input.cwd, async () => {
  const snapshot = await LabelMutationRepository.load(input.config, {cwd: input.cwd, languages: input.languages})
  const mutation = plan(snapshot)
  // Changes are planned even when they conflict, so no changes means nothing matched at all.
  if (mutation.changes.length === 0) throw new Error(notFound)
  if (mutation.conflicts.length > 0) throw new Error(conflictMessage(mutation.conflicts))

  const written = input.dryRun ? [] : await LabelMutationExecutor.apply(mutation, snapshot)
  return {
    changes: mutation.changes.map(change => ({
      from: change.from,
      language: change.language,
      overwritten: [...change.overwritten],
      to: change.to,
      value: change.value,
    })),
    dryRun: input.dryRun ?? false,
    files: relativeFiles(snapshot.cwd, written),
    languages: [...mutation.languages],
    matchedKeys: [...new Set(mutation.changes.map(change => change.from))].sort(),
    operation: mutation.operation as 'delete' | 'rename',
  }
})

/** Renames one key in every (or the selected) language and regenerates the types, in one transaction. */
const rename = async (input: ILabelRenameInput): Promise<ILabelMutationServiceResult> => {
  validateKeySegments(input.oldKey, 'Old key')
  validateLabelKey(input.config, input.newKey, 'New key')
  return runMutation(input, snapshot => LabelMutationPlanner.create(snapshot, {
    newPath: input.newKey,
    oldPath: input.oldKey,
    operation: 'rename',
    overwrite: input.overwrite ?? false,
  }), `Label "${input.oldKey}" was not found.`)
}

/** Deletes the matching keys in every (or the selected) language and regenerates the types, in one transaction. */
const remove = async (input: ILabelDeleteInput): Promise<ILabelMutationServiceResult> => {
  if (typeof input.pattern !== 'string' || input.pattern.replaceAll(/[*.]/g, '') === '') {
    throw new Error('Delete pattern must name a key or a key prefix; deleting every label is not allowed.')
  }

  validateKeySegments(input.pattern.replaceAll(/^\*+|\*+$/g, 'x'), 'Delete pattern')
  return runMutation(input, snapshot => LabelMutationPlanner.create(snapshot, {
    exclude: input.exclude,
    include: input.include,
    oldPath: input.pattern,
    operation: 'delete',
  }), `No labels match "${input.pattern}".`)
}

const validateReplaceTranslations = (config: IConfig, translations: unknown): Map<string, string> => {
  if (!translations || typeof translations !== 'object' || Array.isArray(translations)) {
    throw new TypeError('Translations must be an object keyed by language code.')
  }

  const entries = Object.entries(translations as Record<string, unknown>)
  if (entries.length === 0) throw new Error('At least one translation is required.')
  for (const [language, text] of entries) {
    if (!config.languages.includes(language)) throw new Error(`Language "${language}" is not configured.`)
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`Translation for "${language}" must be a non-empty string.`)
    }
  }

  return new Map(entries as Array<[string, string]>)
}

const currentSourceText = (snapshot: ILabelAddProjectSnapshot, key: string): string => {
  const {langCodeDefault} = snapshot.config
  const source = snapshot.dictionaries.find(dictionary => dictionary.code === langCodeDefault)
  const state = inspectSyncPath(source.dictionary, key)
  if (state.kind === 'leaf') return state.value
  throw new Error(
    state.kind === 'missing'
      ? `Label "${key}" does not exist in the source language "${langCodeDefault}". Use add_label to create it.`
      : `Label "${key}" is not a text value in the source language "${langCodeDefault}".`,
  )
}

const assertPlaceholders = (sourceLanguage: string, sourceText: string, provided: Map<string, string>): void => {
  const mismatches: string[] = []
  for (const [language, text] of provided) {
    if (language === sourceLanguage) continue
    const placeholders = comparePlaceholders(sourceText, text)
    if (!placeholders.matches) {
      mismatches.push(`${language}: expected ${placeholders.source.join(', ') || 'none'}, received ${placeholders.translated.join(', ') || 'none'}`)
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Placeholders do not match the source text: ${mismatches.join('; ')}.`)
  }
}

const placeholderWarning = (
  language: string,
  sourceText: string,
  previous: null | string,
): ILabelReplacePlaceholderWarning | undefined => {
  if (previous === null) return
  const placeholders = comparePlaceholders(sourceText, previous)
  if (placeholders.matches) return
  return {expected: placeholders.source, language, received: placeholders.translated}
}

/** Replaces the values of an existing key in the given languages, in one transaction. */
const replace = async (input: ILabelReplaceInput): Promise<ILabelReplaceResult> => {
  const {config} = input
  validateKeySegments(input.key)
  const provided = validateReplaceTranslations(config, input.translations)
  const sourceLanguage = config.langCodeDefault

  return runInProjectQueue(input.cwd, async () => {
    const snapshot = await LabelAddRepository.load(config, {cwd: input.cwd})
    const sourceText = provided.get(sourceLanguage) ?? currentSourceText(snapshot, input.key)
    assertPlaceholders(sourceLanguage, sourceText, provided)

    const languages: ILabelReplaceLanguageResult[] = []
    const placeholderWarnings: ILabelReplacePlaceholderWarning[] = []
    const mutations: IFileMutation[] = []
    for (const dictionary of snapshot.dictionaries) {
      const state = inspectSyncPath(dictionary.dictionary, input.key)
      if (state.kind !== 'leaf' && state.kind !== 'missing') {
        throw new Error(`Label "${input.key}" has a path conflict in ${dictionary.code}.`)
      }

      const previous = state.kind === 'leaf' ? state.value : null
      if (!provided.has(dictionary.code)) {
        // Only a new source text can leave the untouched targets with outdated placeholders.
        const warning = provided.has(sourceLanguage) && placeholderWarning(dictionary.code, sourceText, previous)
        if (warning) placeholderWarnings.push(warning)
        continue
      }

      const value = provided.get(dictionary.code)
      languages.push({changed: previous !== value, language: dictionary.code, previous, value})
      const next = cloneSyncDictionary(dictionary.dictionary)
      setSyncPath(next, input.key, value)
      const content = serializeSyncDictionary(next)
      if (!Buffer.from(content).equals(dictionary.bytes)) mutations.push({content, file: dictionary.file})
    }

    if (!input.dryRun && mutations.length > 0) {
      await applyFileTransaction(mutations, {
        preconditions: snapshot.dictionaries.map(dictionary => ({expected: dictionary.bytes, file: dictionary.file})),
      })
    }

    return {
      dryRun: input.dryRun ?? false,
      files: input.dryRun ? [] : relativeFiles(snapshot.cwd, mutations.map(mutation => mutation.file)),
      key: input.key,
      languages,
      placeholderWarnings,
    }
  })
}

export const LabelMutationService = {remove, rename, replace}
