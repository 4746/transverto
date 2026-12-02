import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {test} from 'node:test'

import {applyFileTransaction} from '../../dist/shared/atomic-file.js'
import {LabelAddService} from '../../dist/shared/label-add.service.js'
import {readProjectConfig} from '../../dist/shared/project-config.js'
import {
  createConfig,
  createProject,
  createTemporaryProject,
  readBytes,
  readJson,
  writeText,
} from '../helpers/project-fixture.mjs'

test('concurrent transactions with the same precondition never lose a successful write', async testContext => {
  const project = await createTemporaryProject(testContext)
  const files = ['a.json', 'b.json', 'c.json'].map(name => path.join(project.root, name))
  await Promise.all(files.map(file => writeText(file, 'base')))
  const expected = await readBytes(files[0])
  const preconditions = files.map(file => ({expected, file}))

  const outcomes = await Promise.allSettled(['one', 'two', 'three', 'four'].map(value =>
    applyFileTransaction(files.map(file => ({content: value, file})), {preconditions})))

  const succeeded = outcomes
    .map((outcome, index) => outcome.status === 'fulfilled' ? ['one', 'two', 'three', 'four'][index] : null)
    .filter(Boolean)
  assert.equal(succeeded.length, 1)
  for (const outcome of outcomes.filter(item => item.status === 'rejected')) {
    assert.match(outcome.reason.message, /File changed after sync planning/)
  }

  for (const file of files) assert.equal((await readBytes(file)).toString('utf8'), succeeded[0])
  const leftovers = (await fs.promises.readdir(project.root)).filter(name => name.endsWith('.lock'))
  assert.deepEqual(leftovers, [])
})

test('parallel add_label calls in one project all land in the dictionaries', async testContext => {
  const project = await createProject(testContext, {
    config: createConfig({languages: ['en', 'uk'], source: 'en'}),
    dictionaries: {en: {}, uk: {}},
  })
  const config = await readProjectConfig(project.root)
  const keys = ['btn.one', 'btn.two', 'btn.three', 'btn.four']

  const outcomes = await Promise.allSettled(keys.map(key => LabelAddService.add({
    config,
    cwd: project.root,
    key,
    sourceText: key,
    translations: {uk: key},
  })))

  assert.deepEqual(outcomes.map(outcome => outcome.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
  const en = await readJson(project.file('en'))
  const uk = await readJson(project.file('uk'))
  assert.deepEqual(Object.keys(en.btn).sort(), ['four', 'one', 'three', 'two'])
  assert.deepEqual(Object.keys(uk.btn).sort(), ['four', 'one', 'three', 'two'])
})
