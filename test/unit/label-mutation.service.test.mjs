import assert from 'node:assert/strict'
import fs from 'node:fs'
import {test} from 'node:test'

import {LabelMutationService} from '../../dist/shared/label-mutation.service.js'
import {readProjectConfig} from '../../dist/shared/project-config.js'
import {createConfig, createProject, readBytes, readJson} from '../helpers/project-fixture.mjs'

const projectFor = (testContext, dictionaries) => createProject(testContext, {
  config: createConfig({languages: ['en', 'uk', 'de'], source: 'en'}),
  dictionaries,
})

const sample = {
  de: {btn: {cancel: 'Abbrechen', save: 'Speichern'}, greeting: 'Hallo {name}'},
  en: {btn: {cancel: 'Cancel', save: 'Save'}, greeting: 'Hello {name}'},
  uk: {btn: {cancel: 'Скасувати', save: 'Зберегти'}, greeting: 'Привіт {name}'},
}

const context = async project => ({config: await readProjectConfig(project.root), cwd: project.root})

test('rename moves a key in every language and regenerates the types', async testContext => {
  const project = await projectFor(testContext, sample)

  const result = await LabelMutationService.rename({...await context(project), newKey: 'actions.save', oldKey: 'btn.save'})

  assert.equal(result.operation, 'rename')
  assert.deepEqual(result.matchedKeys, ['btn.save'])
  assert.deepEqual(result.changes.map(change => [change.language, change.to]), [
    ['en', 'actions.save'], ['uk', 'actions.save'], ['de', 'actions.save'],
  ])
  assert.deepEqual(await readJson(project.file('uk')), {
    actions: {save: 'Зберегти'}, btn: {cancel: 'Скасувати'}, greeting: 'Привіт {name}',
  })
  const types = await fs.promises.readFile(project.typesFile, 'utf8')
  assert.match(types, /'actions\.save'/)
  assert.doesNotMatch(types, /'btn\.save'/)
})

test('rename validates the new key and refuses to overwrite without overwrite', async testContext => {
  const project = await projectFor(testContext, sample)
  const base = await context(project)

  await assert.rejects(LabelMutationService.rename({...base, newKey: 'Bad Key', oldKey: 'btn.save'}), /does not match labelValidation/)
  await assert.rejects(LabelMutationService.rename({...base, newKey: 'btn.save', oldKey: 'missing.key'}), /was not found/)
  await assert.rejects(
    LabelMutationService.rename({...base, newKey: 'btn.cancel', oldKey: 'btn.save'}),
    /not applied because of conflicts:[\s\S]*target_exists/,
  )

  const result = await LabelMutationService.rename({...base, newKey: 'btn.cancel', oldKey: 'btn.save', overwrite: true})
  assert.deepEqual(result.changes[0].overwritten, ['btn.cancel'])
  assert.deepEqual((await readJson(project.file('en'))).btn, {cancel: 'Save'})
})

test('delete removes exact keys and branches, and dry run writes nothing', async testContext => {
  const project = await projectFor(testContext, sample)
  const base = await context(project)
  const before = await readBytes(project.file('en'))

  const preview = await LabelMutationService.remove({...base, dryRun: true, pattern: 'btn'})
  assert.deepEqual(preview.matchedKeys, ['btn.cancel', 'btn.save'])
  assert.deepEqual(preview.files, [])
  assert.deepEqual(await readBytes(project.file('en')), before)

  const result = await LabelMutationService.remove({...base, pattern: 'btn.save'})
  assert.deepEqual(result.matchedKeys, ['btn.save'])
  assert.deepEqual(await readJson(project.file('de')), {btn: {cancel: 'Abbrechen'}, greeting: 'Hallo {name}'})
  assert.doesNotMatch(await fs.promises.readFile(project.typesFile, 'utf8'), /'btn\.save'/)
})

test('delete refuses patterns that would remove every label and reports unknown keys', async testContext => {
  const project = await projectFor(testContext, sample)
  const base = await context(project)

  for (const pattern of ['*', '**', '*.*', '']) {
    await assert.rejects(LabelMutationService.remove({...base, pattern}), /deleting every label is not allowed/)
  }

  await assert.rejects(LabelMutationService.remove({...base, pattern: 'nothing.here'}), /No labels match/)
  const result = await LabelMutationService.remove({...base, pattern: '*.cancel'})
  assert.deepEqual(result.matchedKeys, ['btn.cancel'])
})

test('replace updates values in the given languages only', async testContext => {
  const project = await projectFor(testContext, sample)
  const base = await context(project)
  const deBefore = await readBytes(project.file('de'))

  const result = await LabelMutationService.replace({...base, key: 'btn.save', translations: {uk: 'Зберегти зміни'}})

  assert.deepEqual(result.languages, [{changed: true, language: 'uk', previous: 'Зберегти', value: 'Зберегти зміни'}])
  assert.deepEqual(result.files, ['dist/i18n/uk.json'])
  assert.equal((await readJson(project.file('uk'))).btn.save, 'Зберегти зміни')
  assert.deepEqual(await readBytes(project.file('de')), deBefore)
})

test('replace checks placeholders and warns about targets left behind by a new source text', async testContext => {
  const project = await projectFor(testContext, sample)
  const base = await context(project)

  await assert.rejects(
    LabelMutationService.replace({...base, key: 'greeting', translations: {uk: 'Привіт'}}),
    /Placeholders do not match the source text: uk: expected \{name\}, received none/,
  )
  await assert.rejects(
    LabelMutationService.replace({...base, key: 'missing.key', translations: {uk: 'x'}}),
    /does not exist in the source language "en"\. Use add_label/,
  )
  await assert.rejects(
    LabelMutationService.replace({...base, key: 'btn.save', translations: {fr: 'Enregistrer'}}),
    /Language "fr" is not configured/,
  )

  const result = await LabelMutationService.replace({
    ...base,
    key: 'greeting',
    translations: {en: 'Hello {user}', uk: 'Привіт {user}'},
  })
  assert.deepEqual(result.placeholderWarnings, [{expected: ['{user}'], language: 'de', received: ['{name}']}])
  assert.equal((await readJson(project.file('en'))).greeting, 'Hello {user}')
})
