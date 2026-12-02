import {Client} from '@modelcontextprotocol/client'
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {createConfig, createProject, readJson} from '../helpers/project-fixture.mjs'

const serverFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/mcp.js')

const connect = async (testContext, project) => {
  const client = new Client({name: 'transverto-test', version: '1.0.0'})
  const transport = new StdioClientTransport({
    args: [serverFile, '--cwd', project.root],
    command: process.execPath,
    env: {...process.env, LOCALAPPDATA: project.cacheRoot, XDG_CACHE_HOME: project.cacheRoot},
    stderr: 'pipe',
  })
  await client.connect(transport)
  testContext.after(async () => client.close())
  return client
}

const call = async (client, name, args = {}) => client.callTool({arguments: args, name})

const projectFor = testContext => createProject(testContext, {
  config: createConfig({languages: ['en', 'uk', 'de'], source: 'en'}),
  dictionaries: {
    de: {home: {title: 'Startseite'}},
    en: {greeting: 'Hello {name}', home: {title: 'Home'}},
    uk: {home: {title: 'Головна'}},
  },
})

test('lists the Transverto tools with read-only hints', async testContext => {
  const client = await connect(testContext, await projectFor(testContext))

  const {tools} = await client.listTools()
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))

  assert.deepEqual(Object.keys(byName).sort(), [
    'add_label',
    'delete_label',
    'get_project_info',
    'get_status',
    'rename_label',
    'replace_label',
    'search_labels',
  ])
  assert.equal(byName.search_labels.annotations.readOnlyHint, true)
  assert.equal(byName.add_label.annotations.readOnlyHint, false)
  for (const name of ['replace_label', 'rename_label', 'delete_label']) {
    assert.equal(byName[name].annotations.destructiveHint, true)
  }

  assert.ok(byName.add_label.inputSchema.properties.translations)
  assert.match(client.getInstructions() ?? '', /search_labels/)
})

test('reads project info, searches labels and reports status', async testContext => {
  const project = await projectFor(testContext)
  const client = await connect(testContext, project)

  const info = await call(client, 'get_project_info')
  assert.equal(info.isError, undefined)
  assert.deepEqual(info.structuredContent.languages, ['en', 'uk', 'de'])
  assert.equal(info.structuredContent.sourceLanguage, 'en')

  const found = await call(client, 'search_labels', {ignoreCase: true, mode: 'text', query: 'головна'})
  assert.deepEqual(found.structuredContent.results.map(result => result.key), ['home.title'])

  const status = await call(client, 'get_status', {problems: ['missing']})
  assert.deepEqual(
    status.structuredContent.findings.map(finding => [finding.language, finding.key]).sort(),
    [['de', 'greeting'], ['uk', 'greeting']],
  )
})

test('adds a label with agent translations and regenerates types', async testContext => {
  const project = await projectFor(testContext)
  const client = await connect(testContext, project)
  const args = {key: 'btn.save', sourceText: 'Save', translations: {de: 'Speichern', uk: 'Зберегти'}}

  const dryRun = await call(client, 'add_label', {...args, dryRun: true})
  assert.equal(dryRun.structuredContent.dryRun, true)
  assert.equal(fs.existsSync(project.typesFile), false)

  const added = await call(client, 'add_label', args)
  assert.equal(added.isError, undefined)
  assert.deepEqual(added.structuredContent.languages.map(item => item.outcome), ['source', 'provided', 'provided'])
  assert.deepEqual((await readJson(project.file('uk'))).btn, {save: 'Зберегти'})
  assert.match(await fs.promises.readFile(project.typesFile, 'utf8'), /btn\.save/)

  const again = await call(client, 'add_label', args)
  assert.equal(again.isError, true)
  assert.match(again.content[0].text, /already exists/)
})

test('returns tool errors for invalid input instead of crashing', async testContext => {
  const client = await connect(testContext, await projectFor(testContext))

  const badPlaceholder = await call(client, 'add_label', {
    key: 'btn.hello',
    sourceText: 'Hello {name}',
    translations: {uk: 'Привіт'},
  })
  assert.equal(badPlaceholder.isError, true)
  assert.match(badPlaceholder.content[0].text, /Placeholders do not match/)

  const info = await call(client, 'get_project_info')
  assert.equal(info.isError, undefined)
})

test('replaces, renames and deletes labels through MCP', async testContext => {
  const project = await projectFor(testContext)
  const client = await connect(testContext, project)

  const replaced = await call(client, 'replace_label', {key: 'home.title', translations: {uk: 'Головна сторінка'}})
  assert.equal(replaced.isError, undefined)
  assert.equal((await readJson(project.file('uk'))).home.title, 'Головна сторінка')

  const renamed = await call(client, 'rename_label', {newKey: 'page.home.title', oldKey: 'home.title'})
  assert.equal(renamed.isError, undefined)
  assert.deepEqual(await readJson(project.file('de')), {page: {home: {title: 'Startseite'}}})
  assert.match(await fs.promises.readFile(project.typesFile, 'utf8'), /'page\.home\.title'/)

  const preview = await call(client, 'delete_label', {dryRun: true, pattern: 'page'})
  assert.deepEqual(preview.structuredContent.matchedKeys, ['page.home.title'])
  assert.deepEqual(preview.structuredContent.files, [])

  const deleted = await call(client, 'delete_label', {pattern: 'page'})
  assert.equal(deleted.isError, undefined)
  assert.equal((await readJson(project.file('en'))).page, undefined)

  const everything = await call(client, 'delete_label', {pattern: '*'})
  assert.equal(everything.isError, true)
  assert.match(everything.content[0].text, /deleting every label is not allowed/)
})
