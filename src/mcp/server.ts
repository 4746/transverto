import {McpServer} from '@modelcontextprotocol/server'
import {z} from 'zod'

import {LabelAddService} from '../shared/label-add.service.js'
import {LabelMutationService} from '../shared/label-mutation.service.js'
import {LabelSearchService} from '../shared/label-search.service.js'
import {readProjectConfig} from '../shared/project-config.js'
import {StatusService} from '../shared/status.service.js'

export interface ITransvertoMcpServerOptions {
  /** Translation cache file shared with the `ctv` CLI. */
  cacheFile?: string
  /** Project directory that holds `.ctv.config.json`. */
  cwd: string
  version: string
}

const INSTRUCTIONS = [
  'Transverto manages the i18n JSON dictionaries of this project and the generated TypeScript label types.',
  'Before adding UI text, call get_project_info to learn the languages and the key format, then search_labels',
  '(mode "text" searches by value) to reuse an existing label. To add a label, write the translations for every',
  'configured language yourself, keep placeholders such as {name}, {{name}} and %s unchanged, and call add_label.',
  'Use replace_label to change the text of an existing label, rename_label to change its key and delete_label to',
  'remove labels that are no longer used. Use dryRun: true to validate first, especially before deleting.',
  'Never edit the dictionary JSON files or the generated types directly.',
].join(' ')

const toolResult = (data: object) => ({
  content: [{text: JSON.stringify(data, null, 2), type: 'text' as const}],
  structuredContent: data as Record<string, unknown>,
})

const toolError = (error: unknown) => ({
  content: [{text: error instanceof Error ? error.message : String(error), type: 'text' as const}],
  isError: true,
})

const run = async (action: () => Promise<object>) => {
  try {
    return toolResult(await action())
  } catch (error) {
    return toolError(error)
  }
}

export const createTransvertoMcpServer = (options: ITransvertoMcpServerOptions): McpServer => {
  const server = new McpServer(
    {name: 'transverto', title: 'Transverto', version: options.version},
    {instructions: INSTRUCTIONS},
  )
  // The configuration is read on every call so edits to .ctv.config.json apply without restarting the server.
  const config = () => readProjectConfig(options.cwd)

  server.registerTool('get_project_info', {
    annotations: {openWorldHint: false, readOnlyHint: true},
    description: 'Source language, configured languages, dictionary and types paths, the label key pattern and the configured translation engines.',
    inputSchema: z.object({}),
    title: 'Get Transverto project info',
  }, async () => run(async () => {
    const current = await config()
    return {
      cwd: options.cwd,
      engine: current.engine ?? null,
      engines: Object.keys(current.engines ?? {}),
      labelValidation: current.labelValidation,
      languages: current.languages,
      sourceLanguage: current.langCodeDefault,
      translationsPath: current.basePath,
      typesPath: current.basePathEnum,
    }
  }))

  server.registerTool('search_labels', {
    annotations: {openWorldHint: false, readOnlyHint: true},
    description: 'Find existing labels and their translations. Modes: "prefix" (key or key subtree, default), "exact" key, "glob" key pattern (* and **), "text" substring of any translation value.',
    inputSchema: z.object({
      ignoreCase: z.boolean().optional().describe('Case-insensitive matching.'),
      languages: z.array(z.string()).optional().describe('Languages to search and return; defaults to all configured languages.'),
      limit: z.number().int().min(1).max(500).optional().describe('Maximum number of keys to return (default 50).'),
      mode: z.enum(['prefix', 'exact', 'glob', 'text']).optional(),
      query: z.string().min(1).describe('Key, key prefix, glob pattern or text to search for.'),
    }),
    title: 'Search labels',
  }, async input => run(async () => LabelSearchService.search(await config(), {
    cwd: options.cwd,
    ignoreCase: input.ignoreCase,
    languages: input.languages,
    limit: input.limit ?? 50,
    mode: input.mode,
    query: input.query,
  })))

  server.registerTool('get_status', {
    annotations: {openWorldHint: false, readOnlyHint: true},
    description: 'Translation health report: keys missing, extra, empty or identical to the source in target languages, and placeholder mismatches.',
    inputSchema: z.object({
      exclude: z.array(z.string()).optional().describe('Key glob patterns to skip.'),
      include: z.array(z.string()).optional().describe('Key glob patterns to check.'),
      languages: z.array(z.string()).optional().describe('Target languages to check; defaults to all.'),
      problems: z.array(z.enum(['missing', 'extra', 'empty', 'same', 'placeholder'])).optional(),
    }),
    title: 'Get translation status',
  }, async input => run(async () => StatusService.analyze({
    cwd: options.cwd,
    exclude: input.exclude,
    failOn: 'never',
    include: input.include,
    languages: input.languages,
    problems: input.problems,
  })))

  server.registerTool('add_label', {
    annotations: {destructiveHint: true, idempotentHint: false, openWorldHint: false, readOnlyHint: false},
    description: [
      'Add a label to every dictionary and regenerate the TypeScript label types in one atomic write.',
      'Provide the translations yourself in "translations"; placeholders must match the source text.',
      'Languages without a translation are left empty, or translated by the configured engine when autoTranslate is true.',
      'An existing key is only replaced with overwrite: true. Use dryRun: true to validate without writing.',
    ].join(' '),
    inputSchema: z.object({
      autoTranslate: z.boolean().optional().describe('Translate languages missing from "translations" with the configured engine (default false).'),
      dryRun: z.boolean().optional().describe('Validate and return the plan without writing files (default false).'),
      key: z.string().min(1).describe('Label key, for example "checkout.button.pay". Must match labelValidation from get_project_info.'),
      overwrite: z.boolean().optional().describe('Replace the key if it already exists (default false).'),
      sourceLanguage: z.string().optional().describe('Language of sourceText; defaults to the project source language.'),
      sourceText: z.string().min(1).describe('Text in the source language.'),
      translations: z.record(z.string(), z.string()).optional().describe('Translations keyed by language code, without the source language.'),
    }),
    title: 'Add label',
  }, async input => run(async () => LabelAddService.add({
    autoTranslate: input.autoTranslate,
    cacheFile: options.cacheFile,
    config: await config(),
    cwd: options.cwd,
    dryRun: input.dryRun,
    key: input.key,
    overwrite: input.overwrite,
    sourceLanguage: input.sourceLanguage,
    sourceText: input.sourceText,
    translations: input.translations,
  })))

  server.registerTool('replace_label', {
    annotations: {destructiveHint: true, idempotentHint: true, openWorldHint: false, readOnlyHint: false},
    description: [
      'Change the text of an existing label in one or more languages in one atomic write.',
      'The key must exist in the source language. Translations must keep the placeholders of the source text.',
      'When the source text changes, the result lists languages whose untouched translations no longer match it.',
    ].join(' '),
    inputSchema: z.object({
      dryRun: z.boolean().optional().describe('Validate and return the changes without writing files (default false).'),
      key: z.string().min(1).describe('Existing label key.'),
      translations: z.record(z.string(), z.string()).describe('New texts keyed by language code; may include the source language.'),
    }),
    title: 'Replace label text',
  }, async input => run(async () => LabelMutationService.replace({
    config: await config(),
    cwd: options.cwd,
    dryRun: input.dryRun,
    key: input.key,
    translations: input.translations,
  })))

  server.registerTool('rename_label', {
    annotations: {destructiveHint: true, idempotentHint: false, openWorldHint: false, readOnlyHint: false},
    description: [
      'Rename a label key in every dictionary and regenerate the TypeScript label types in one atomic write.',
      'The new key must match labelValidation. An existing new key is only replaced with overwrite: true.',
      'Update the code that uses the old key afterwards.',
    ].join(' '),
    inputSchema: z.object({
      dryRun: z.boolean().optional().describe('Validate and return the changes without writing files (default false).'),
      languages: z.array(z.string()).optional().describe('Languages to rename in; defaults to all configured languages.'),
      newKey: z.string().min(1).describe('New label key.'),
      oldKey: z.string().min(1).describe('Existing label key.'),
      overwrite: z.boolean().optional().describe('Replace values that already exist under the new key (default false).'),
    }),
    title: 'Rename label',
  }, async input => run(async () => LabelMutationService.rename({
    config: await config(),
    cwd: options.cwd,
    dryRun: input.dryRun,
    languages: input.languages,
    newKey: input.newKey,
    oldKey: input.oldKey,
    overwrite: input.overwrite,
  })))

  server.registerTool('delete_label', {
    annotations: {destructiveHint: true, idempotentHint: true, openWorldHint: false, readOnlyHint: false},
    description: [
      'Delete labels from every dictionary and regenerate the TypeScript label types in one atomic write.',
      'The pattern is an exact key, a key prefix (deletes the whole branch) or a pattern with * at the start or end',
      '(for example "*.deprecated"). Deleting every label is not allowed. Run with dryRun: true first and check matchedKeys.',
    ].join(' '),
    inputSchema: z.object({
      dryRun: z.boolean().optional().describe('Return the keys that would be deleted without writing files (default false).'),
      exclude: z.array(z.string()).optional().describe('Key patterns to keep.'),
      include: z.array(z.string()).optional().describe('Only delete keys matching these patterns.'),
      languages: z.array(z.string()).optional().describe('Languages to delete from; defaults to all configured languages.'),
      pattern: z.string().min(1).describe('Exact key, key prefix, or edge-wildcard pattern.'),
    }),
    title: 'Delete labels',
  }, async input => run(async () => LabelMutationService.remove({
    config: await config(),
    cwd: options.cwd,
    dryRun: input.dryRun,
    exclude: input.exclude,
    include: input.include,
    languages: input.languages,
    pattern: input.pattern,
  })))

  return server
}
