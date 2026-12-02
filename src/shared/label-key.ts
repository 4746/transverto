import type {IConfig} from './config.js'

import {LABEL_VALIDATION_DEFAULT} from './config.js'

const RESERVED_KEY_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Rejects key paths with empty segments and with object-prototype segments, which would otherwise make the
 * dictionary path helpers walk into `Object.prototype`.
 */
export const validateKeySegments = (key: string, name = 'Label key'): void => {
  if (typeof key !== 'string' || key.trim() === '') throw new Error(`${name} must not be empty.`)
  const segments = key.split('.')
  if (segments.includes('')) {
    throw new Error(`${name} "${key}" must not contain empty segments (leading, trailing or repeated dots).`)
  }

  const reserved = segments.find(segment => RESERVED_KEY_SEGMENTS.has(segment))
  if (reserved) throw new Error(`${name} "${key}" must not contain the reserved segment "${reserved}".`)
}

/**
 * Validates a label key that is about to be written: it must match `labelValidation` and pass
 * {@link validateKeySegments}. Used before planning, so a dry run rejects exactly the keys a real write would reject.
 */
export const validateLabelKey = (config: IConfig, key: string, name = 'Label key'): void => {
  if (typeof key !== 'string' || key.trim() === '') throw new Error(`${name} must not be empty.`)
  const pattern = config.labelValidation || LABEL_VALIDATION_DEFAULT
  if (!new RegExp(pattern).test(key)) {
    throw new Error(`${name} "${key}" does not match labelValidation ${pattern}.`)
  }

  validateKeySegments(key, name)
}
