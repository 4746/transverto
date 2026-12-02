import assert from 'node:assert/strict'
import {test} from 'node:test'

import {LabelAddExecutor} from '../../dist/shared/label-add-executor.js'
import {LabelAddPlanner} from '../../dist/shared/label-add-planner.js'
import {LabelAddRepository} from '../../dist/shared/label-add.repository.js'
import {createConfig, createProject, readJson} from '../helpers/project-fixture.mjs'

const snapshotFor = dictionaries => {
  const languages = ['en', 'uk', 'de', 'pl'].filter(language => Object.hasOwn(dictionaries, language))
  return {
    config: createConfig({languages, source: 'en'}),
    cwd: process.cwd(),
    dictionaries: languages.map(code => ({
      bytes: Buffer.from(`${JSON.stringify(dictionaries[code])}\n`),
      code,
      dictionary: dictionaries[code],
      file: `${code}.json`,
      flat: new Map(),
    })),
    types: {bytes: null, file: 'language.ts'},
  }
}

test('provided translations replace engine requests for their languages', () => {
  const plan = LabelAddPlanner.create(snapshotFor({de: {}, en: {}, pl: {}, uk: {}}), {
    autoTranslate: true,
    key: 'btn.save',
    source: 'en',
    sourceText: 'Save {name}',
    translations: {uk: 'Зберегти {name}'},
  })

  assert.deepEqual(plan.provided, [{language: 'uk', text: 'Зберегти {name}'}])
  assert.deepEqual(plan.requests.map(request => request.to), ['de', 'pl'])
  assert.deepEqual(plan.emptyTargets, [])
})

test('provided translations without auto-translate leave the rest empty', () => {
  const plan = LabelAddPlanner.create(snapshotFor({de: {}, en: {}, uk: {}}), {
    autoTranslate: false,
    key: 'btn.save',
    source: 'en',
    sourceText: 'Save',
    translations: {de: 'Speichern'},
  })

  assert.deepEqual(plan.provided, [{language: 'de', text: 'Speichern'}])
  assert.deepEqual(plan.requests, [])
  assert.deepEqual(plan.emptyTargets, ['uk'])
})

test('provided translation replaces an existing target value instead of preserving it', () => {
  const plan = LabelAddPlanner.create(snapshotFor({de: {btn: {save: 'Alt'}}, en: {btn: {save: 'Old'}}, uk: {}}), {
    autoTranslate: false,
    key: 'btn.save',
    source: 'en',
    sourceText: 'Save',
    translations: {de: 'Speichern'},
  })

  assert.deepEqual(plan.provided, [{language: 'de', text: 'Speichern'}])
  assert.deepEqual(plan.preserved, [])
})

test('rejects invalid provided translations', () => {
  const snapshot = snapshotFor({de: {}, en: {}, uk: {}})
  const base = {autoTranslate: false, key: 'btn.save', source: 'en', sourceText: 'Save {name}'}

  assert.throws(
    () => LabelAddPlanner.create(snapshot, {...base, translations: {fr: 'Enregistrer {name}'}}),
    /Language "fr" is not configured/,
  )
  assert.throws(
    () => LabelAddPlanner.create(snapshot, {...base, translations: {en: 'Save {name}'}}),
    /source language "en"/,
  )
  assert.throws(
    () => LabelAddPlanner.create(snapshot, {...base, translations: {uk: '  '}}),
    /Translation for "uk" must be a non-empty string/,
  )
  assert.throws(
    () => LabelAddPlanner.create(snapshot, {...base, translations: {de: 'Speichern', uk: 'Зберегти {імʼя}'}}),
    /Placeholders do not match.*uk: expected \{name\}, received \{імʼя\}/s,
  )
})

test('executor writes provided translations and regenerates types', async testContext => {
  const project = await createProject(testContext, {
    config: createConfig({languages: ['en', 'uk', 'de'], source: 'en'}),
    dictionaries: {de: {}, en: {home: {title: 'Home'}}, uk: {}},
  })
  const snapshot = await LabelAddRepository.load(project.config, {cwd: project.root})
  const plan = LabelAddPlanner.create(snapshot, {
    autoTranslate: false,
    key: 'btn.save',
    source: 'en',
    sourceText: 'Save',
    translations: {de: 'Speichern', uk: 'Зберегти'},
  })

  await LabelAddExecutor.apply({batch: null, plan, snapshot})

  assert.deepEqual(await readJson(project.file('en')), {btn: {save: 'Save'}, home: {title: 'Home'}})
  assert.deepEqual(await readJson(project.file('uk')), {btn: {save: 'Зберегти'}})
  assert.deepEqual(await readJson(project.file('de')), {btn: {save: 'Speichern'}})
  const types = await import('node:fs').then(fs => fs.promises.readFile(project.typesFile, 'utf8'))
  assert.match(types, /btn\.save/)
})
