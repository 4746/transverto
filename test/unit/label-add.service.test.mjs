import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {test} from 'node:test'

import {LabelAddService} from '../../dist/shared/label-add.service.js'
import {readProjectConfig} from '../../dist/shared/project-config.js'
import {startOpenAiServer} from '../helpers/http-server.mjs'
import {createConfig, createProject, readBytes, readJson} from '../helpers/project-fixture.mjs'

const projectFor = (testContext, dictionaries = {}, overrides = {}) => createProject(testContext, {
  config: createConfig({languages: ['en', 'uk', 'de'], source: 'en', ...overrides}),
  dictionaries: {de: {}, en: {}, uk: {}, ...dictionaries},
})

const addTo = async (project, input) => LabelAddService.add({
  cacheFile: path.join(project.cacheRoot, 'translations.json'),
  config: await readProjectConfig(project.root),
  cwd: project.root,
  ...input,
})

test('writes agent translations, leaves missing languages empty and reports outcomes', async testContext => {
  const project = await projectFor(testContext)

  const result = await addTo(project, {key: 'btn.save', sourceText: 'Save', translations: {uk: 'Зберегти'}})

  assert.deepEqual(result.languages, [
    {language: 'en', outcome: 'source', value: 'Save'},
    {language: 'uk', outcome: 'provided', value: 'Зберегти'},
    {language: 'de', outcome: 'empty', value: ''},
  ])
  assert.deepEqual(result.files, ['dist/i18n/en.json', 'dist/i18n/uk.json', 'dist/i18n/de.json', 'dist/i18n/language.ts'])
  assert.deepEqual(await readJson(project.file('uk')), {btn: {save: 'Зберегти'}})
  assert.deepEqual(await readJson(project.file('de')), {btn: {save: ''}})
})

test('dry run validates and plans without touching files', async testContext => {
  const project = await projectFor(testContext)
  const before = await readBytes(project.file('en'))

  const result = await addTo(project, {dryRun: true, key: 'btn.save', sourceText: 'Save', translations: {de: 'Speichern', uk: 'Зберегти'}})

  assert.equal(result.dryRun, true)
  assert.deepEqual(result.files, [])
  assert.deepEqual(await readBytes(project.file('en')), before)
  assert.equal(fs.existsSync(project.typesFile), false)
})

test('refuses an existing key unless overwrite is set', async testContext => {
  const project = await projectFor(testContext, {de: {btn: {save: 'Alt'}}, en: {btn: {save: 'Old'}}})

  await assert.rejects(
    addTo(project, {key: 'btn.save', sourceText: 'Save'}),
    /already exists in en, de\. Pass overwrite: true/,
  )

  const result = await addTo(project, {key: 'btn.save', overwrite: true, sourceText: 'Save', translations: {uk: 'Зберегти'}})
  assert.deepEqual(result.existing, ['en', 'de'])
  assert.deepEqual(result.languages.map(item => item.outcome), ['source', 'provided', 'preserved'])
  assert.deepEqual(await readJson(project.file('de')), {btn: {save: 'Alt'}})
  assert.deepEqual(await readJson(project.file('en')), {btn: {save: 'Save'}})
})

test('validates the key against labelValidation and placeholders against the source', async testContext => {
  const project = await projectFor(testContext)

  await assert.rejects(addTo(project, {key: 'Bad Key', sourceText: 'Save'}), /does not match labelValidation/)
  await assert.rejects(
    addTo(project, {key: 'btn.hello', sourceText: 'Hello {name}', translations: {uk: 'Привіт'}}),
    /Placeholders do not match the source text: uk: expected \{name\}, received none/,
  )
  await assert.rejects(addTo(project, {key: 'btn.hello', sourceText: '  '}), /Source text must not be empty/)
})

test('dry run rejects the same malformed keys as a real write', async testContext => {
  const project = await projectFor(testContext)

  for (const dryRun of [true, false]) {
    await assert.rejects(addTo(project, {dryRun, key: 'test.', sourceText: 'Test'}), /must not contain empty segments/)
    await assert.rejects(addTo(project, {dryRun, key: 'a..b', sourceText: 'Test'}), /must not contain empty segments/)
    await assert.rejects(
      addTo(project, {dryRun, key: '__proto__.polluted', sourceText: 'Test'}),
      /reserved segment "__proto__"/,
    )
  }

  assert.equal({}.polluted, undefined)
})

test('fills languages without provided values with the configured engine', async testContext => {
  const server = await startOpenAiServer(testContext, () => ({
    body: {choices: [{message: {content: 'Speichern'}}]}, status: 200,
  }))
  const project = await projectFor(testContext, {}, {
    engine: 'fixture',
    engines: {fixture: {baseUrl: 'http://placeholder.invalid/v1', model: 'fixture-model', provider: 'openai-compatible'}},
  })
  const config = await readProjectConfig(project.root)
  config.engines.fixture.baseUrl = server.baseUrl

  const result = await LabelAddService.add({
    autoTranslate: true,
    cacheFile: path.join(project.cacheRoot, 'translations.json'),
    config,
    cwd: project.root,
    key: 'btn.save',
    sourceText: 'Save',
    translations: {uk: 'Зберегти'},
  })

  assert.equal(server.requests.length, 1)
  assert.deepEqual(result.languages.map(item => [item.language, item.outcome, item.value]), [
    ['en', 'source', 'Save'],
    ['uk', 'provided', 'Зберегти'],
    ['de', 'engine', 'Speichern'],
  ])
  assert.deepEqual(await readJson(project.file('de')), {btn: {save: 'Speichern'}})
})

test('engine failure aborts the write', async testContext => {
  const server = await startOpenAiServer(testContext, () => ({body: {error: {message: 'boom'}}, status: 500}))
  const project = await projectFor(testContext, {}, {
    engine: 'fixture',
    engines: {fixture: {baseUrl: 'http://placeholder.invalid/v1', model: 'fixture-model', provider: 'openai-compatible'}},
  })
  const config = await readProjectConfig(project.root)
  config.engines.fixture.baseUrl = server.baseUrl
  const before = await readBytes(project.file('en'))

  await assert.rejects(LabelAddService.add({
    autoTranslate: true,
    cacheFile: path.join(project.cacheRoot, 'translations.json'),
    config,
    cwd: project.root,
    key: 'btn.save',
    sourceText: 'Save',
  }), /Engine translation failed; label was not added/)
  assert.deepEqual(await readBytes(project.file('en')), before)
})
