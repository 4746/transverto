import type {
  ILabelAddConflict,
  ILabelAddPlan,
  ILabelAddProjectSnapshot,
  ILabelAddProvidedTranslation,
} from './entities/label-add.js'

import {comparePlaceholders} from './placeholder.js'
import {inspectSyncPath} from './sync.repository.js'

export interface ILabelAddPlanInput {
  autoTranslate: boolean
  key: string
  source: string
  sourceText: string
  /**
   * Target-language values supplied by the caller (for example an AI agent through MCP).
   * They take precedence over engine translation and replace existing target values.
   */
  translations?: Readonly<Record<string, string>>
}

export interface ILabelAddKeyInspection {
  readonly conflicts: readonly ILabelAddConflict[]
  readonly existing: readonly string[]
}

export const inspectLabelAddKey = (
  snapshot: ILabelAddProjectSnapshot,
  key: string,
): ILabelAddKeyInspection => {
  const conflicts: ILabelAddConflict[] = []
  const existing: string[] = []

  for (const dictionary of snapshot.dictionaries) {
    const state = inspectSyncPath(dictionary.dictionary, key)
    if (state.kind === 'leaf') existing.push(dictionary.code)
    else if (state.kind !== 'missing') {
      conflicts.push({key, language: dictionary.code, reason: 'path_conflict'})
    }
  }

  return Object.freeze({
    conflicts: Object.freeze(conflicts),
    existing: Object.freeze(existing),
  })
}

const validateProvidedTranslations = (
  snapshot: ILabelAddProjectSnapshot,
  input: ILabelAddPlanInput,
): Map<string, string> => {
  const provided = new Map<string, string>()
  if (input.translations === undefined || input.translations === null) return provided
  if (typeof input.translations !== 'object' || Array.isArray(input.translations)) {
    throw new TypeError('Translations must be an object keyed by language code.')
  }

  const mismatches: string[] = []
  for (const [language, text] of Object.entries(input.translations)) {
    if (!snapshot.config.languages.includes(language)) {
      throw new Error(`Language "${language}" is not configured.`)
    }

    if (language === input.source) {
      throw new Error(
        `Translations must not contain the source language "${language}"; pass its value as the source text.`,
      )
    }

    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`Translation for "${language}" must be a non-empty string.`)
    }

    const placeholders = comparePlaceholders(input.sourceText, text)
    if (!placeholders.matches) {
      mismatches.push(
        `${language}: expected ${placeholders.source.join(', ') || 'none'}, received ${placeholders.translated.join(', ') || 'none'}`,
      )
    }

    provided.set(language, text)
  }

  if (mismatches.length > 0) {
    throw new Error(`Placeholders do not match the source text: ${mismatches.join('; ')}.`)
  }

  return provided
}

const create = (
  snapshot: ILabelAddProjectSnapshot,
  input: ILabelAddPlanInput,
): ILabelAddPlan => {
  if (!snapshot.config.languages.includes(input.source)) {
    throw new Error(`Source language "${input.source}" is not configured.`)
  }

  const providedValues = validateProvidedTranslations(snapshot, input)
  const conflicts: ILabelAddPlan['conflicts'][number][] = []
  const emptyTargets: string[] = []
  const preserved: string[] = []
  const provided: ILabelAddProvidedTranslation[] = []
  const requests: ILabelAddPlan['requests'][number][] = []

  for (const dictionary of snapshot.dictionaries) {
    const state = inspectSyncPath(dictionary.dictionary, input.key)
    if (dictionary.code === input.source) {
      if (state.kind !== 'leaf' && state.kind !== 'missing') {
        conflicts.push({key: input.key, language: dictionary.code, reason: 'path_conflict'})
      }

      continue
    }

    if (state.kind !== 'leaf' && state.kind !== 'missing') {
      conflicts.push({key: input.key, language: dictionary.code, reason: 'path_conflict'})
    } else if (providedValues.has(dictionary.code)) {
      provided.push(Object.freeze({language: dictionary.code, text: providedValues.get(dictionary.code)}))
    } else if (state.kind === 'leaf') {
      preserved.push(dictionary.code)
    } else if (input.autoTranslate) {
      requests.push({
        from: input.source,
        key: input.key,
        sourceText: input.sourceText,
        to: dictionary.code,
      })
    } else {
      emptyTargets.push(dictionary.code)
    }
  }

  return Object.freeze({
    autoTranslate: input.autoTranslate,
    conflicts: Object.freeze(conflicts),
    emptyTargets: Object.freeze(emptyTargets),
    key: input.key,
    languages: Object.freeze(snapshot.dictionaries.map(dictionary => dictionary.code)),
    preserved: Object.freeze(preserved),
    provided: Object.freeze(provided),
    requests: Object.freeze(requests.map(request => Object.freeze(request))),
    source: input.source,
    sourceText: input.sourceText,
  })
}

export const LabelAddPlanner = {create}
