import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { after, test } from 'node:test'

import { cleanup, fakeTools, loadToolHost, mkdtemp, pluginRoot } from './helpers.mjs'

after(cleanup)

const publisher = await loadToolHost('app-publisher', ['tools', 'publish'])
const { name, inject, apply } = publisher.index
const { APP_PUBLISH } = publisher.tools
const { baseExecutableName, resolvePublishSources, publish: publishDirect } = publisher.publish

/** Mount the plugin the way a profile does, with an optional session seam. */
function mount(config = {}, workingDirectory) {
  const tools = fakeTools()
  const ctx = {
    tools,
    effect: (fn) => fn(),
    inject: (_deps, fn) => fn(workingDirectory === undefined ? {} : { workingDirectory }),
  }
  apply(ctx, config)
  return tools
}

/** Call a tool the way the Harness does: a value, rendered by the definition. */
async function call(tools, toolName, args) {
  const definition = tools.registered.get(toolName)
  assert.ok(definition, `${toolName} is not registered`)
  const value = await definition.execute(args, { signal: new AbortController().signal })
  assert.ok(value !== null && typeof value === 'object', `${toolName} must return an object`)
  const blocks = definition.output.render(args, value)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${toolName} rendered nothing`)
  return { value, text: blocks[0].text }
}

function writeWorkflow(root, label, manifest = {}) {
  const directory = join(root, label)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
    name: label,
    title: `Title ${label}`,
    answers: `Runs ${label}.`,
    version: '1.0.0',
    inputs: { required: [], optional: [] },
    ...manifest,
  }))
  writeFileSync(join(directory, 'workflow.py'), 'def run(**kwargs):\n    return {}\n')
}

/** A workflow with the acceptance result it was frozen against, under the workspace. */
function acceptedWorkflow(workspace, workflowsRoot, label, checks = [{ id: 'one', assert: 'True' }]) {
  const resultPath = join(workspace, '.iax', 'runs', `run-20261101-120000-${label}`, 'result.json')
  mkdirSync(dirname(resultPath), { recursive: true })
  writeFileSync(resultPath, JSON.stringify({ value: 1, artifacts: [], verdicts: [] }))
  const digest = createHash('sha256').update(readFileSync(resultPath)).digest('hex')
  writeWorkflow(workflowsRoot, label, {
    acceptance: checks.map((check) => check.id),
    acceptance_checks: checks,
    acceptance_evidence: {
      result: { path: relative(workspace, resultPath).split('\\').join('/'), sha256: digest },
      passed: true,
      checks: checks.map((check) => ({
        id: check.id, value: null, threshold: null, pass: true, measured: `assert: ${check.assert}`,
      })),
    },
  })
  return resultPath
}

/** A workspace with two frozen capabilities, and the trees publishing copies. */
function fixture() {
  const root = mkdtemp('iam-app-publisher-')
  const workspace = join(root, 'workspace')
  const workflowsRoot = join(workspace, '.iax', 'workflows')
  mkdirSync(workflowsRoot, { recursive: true })
  writeWorkflow(workflowsRoot, 'orebody-model')
  writeWorkflow(workflowsRoot, 'orebody-report')

  const nativeDirectory = join(root, 'native')
  mkdirSync(nativeDirectory, { recursive: true })
  writeFileSync(join(nativeDirectory, process.platform === 'win32' ? 'IamMining.exe' : 'IamMining'), 'exe')
  writeFileSync(join(nativeDirectory, process.platform === 'win32' ? 'IamDrawing.exe' : 'IamDrawing'), 'exe')
  writeFileSync(join(nativeDirectory, 'IAXCoreRuntime.dll'), 'dll')

  const pythonDirectory = join(root, 'python')
  mkdirSync(pythonDirectory, { recursive: true })
  writeFileSync(join(pythonDirectory, 'python.exe'), 'python')

  const algorithmsRoot = join(root, 'algorithms')
  mkdirSync(join(algorithmsRoot, 'iam_algorithms'), { recursive: true })
  writeFileSync(join(algorithmsRoot, 'iam_algorithms', '__init__.py'), '')
  const iamRoot = join(root, 'iam')
  mkdirSync(join(iamRoot, 'iam'), { recursive: true })
  writeFileSync(join(iamRoot, 'iam', '__init__.py'), '')

  const bridgeDirectory = join(root, 'bridge')
  mkdirSync(bridgeDirectory, { recursive: true })
  writeFileSync(join(bridgeDirectory, 'bridge.py'), '# bridge\n')

  return {
    root,
    workspace,
    workflowsRoot,
    config: {
      workspace,
      nativeDir: nativeDirectory,
      python: pythonDirectory,
      algorithms: algorithmsRoot,
      iam: iamRoot,
      bridge: join(bridgeDirectory, 'bridge.py'),
    },
  }
}

test('registers the one publish tool behind the tools registry', () => {
  assert.equal(name, 'iam-app-publisher')
  assert.deepEqual(inject, ['tools'])
  const tools = mount()
  assert.deepEqual([...tools.registered.keys()], [APP_PUBLISH])
  const definition = tools.registered.get(APP_PUBLISH)
  assert.deepEqual(definition.parameters.required, ['out'])
  assert.equal(definition.parameters.properties.base.default, 'mining')
})

test('publishes the selected workflows into a folder the native host reads', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, {
    out: 'dist/mining-workbench',
    workflows: ['orebody-report', 'orebody-model'],
    functions: [],
    title: 'Mine workbench',
  })

  assert.equal(value.ok, true)
  assert.equal(value.workflows.join(','), 'orebody-report,orebody-model')
  const output = value.output
  // Both viewers travel: a result whose type is the other domain's opens with
  // the other program, without asking the user to find one.
  assert.ok(existsSync(join(output, baseExecutableName('mining'))))
  assert.ok(existsSync(join(output, baseExecutableName('drawing'))))
  assert.ok(existsSync(join(output, 'IAXCoreRuntime.dll')))
  assert.ok(existsSync(join(output, 'python', 'vendor', 'iam_algorithms', '__init__.py')))
  assert.ok(existsSync(join(output, 'python-runtime', 'python.exe')))
  assert.ok(existsSync(join(output, 'workspace')))

  const configFile = JSON.parse(readFileSync(join(output, 'iam-app.json'), 'utf8'))
  assert.equal(configFile.title, 'Mine workbench')
  // Selection order is the ribbon order, not the directory's.
  assert.deepEqual(configFile.tabs[0].groups[0].items.map(item => item.workflow),
    ['orebody-report', 'orebody-model'])
  assert.match(text, /published: /)
})

test('asks the user to choose instead of publishing a default selection', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'plain')
  writeWorkflow(workflowsRoot, 'draft-model', { status: 'draft' })
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, { out: 'dist/all' })

  assert.equal(value.ok, false)
  assert.equal(value.needs_selection, true)
  // Every directory is offered, and the ones that cannot ship say why.
  assert.deepEqual(value.selection.workflows.map(workflow => workflow.name),
    ['draft-model', 'orebody-model', 'orebody-report', 'plain'])
  assert.deepEqual(value.selection.workflows.map(workflow => workflow.publishable),
    [false, true, true, true])
  assert.deepEqual(value.selection.functions.map(fn => fn.id), ['import-document', 'render-document'])
  assert.match(text, /selection needed/)
  assert.match(text, /orebody-model \(active\)/)
  assert.equal(existsSync(join(workspace, 'dist')), false)

  // Omitting one side is not a decision about it: still a selection request.
  const partial = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: ['plain'],
  })
  assert.equal(partial.value.needs_selection, true)
  // An explicit empty pair selects nothing to publish.
  const empty = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: [],
    functions: [],
  })
  assert.equal(empty.value.needs_selection, true)
  assert.match(empty.value.refused, /nothing was selected/)
})

test('publishes the explicit selection, grouped by domain', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  writeWorkflow(workflowsRoot, 'plain')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/all',
    workflows: ['orebody-model', 'orebody-report', 'plain'],
    functions: [],
  })

  assert.equal(value.ok, true)
  assert.deepEqual(value.workflows, ['orebody-model', 'orebody-report', 'plain'])
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.deepEqual(appConfig.tabs[0].groups.map(group => group.label), ['orebody', '流程'])
})

test('puts the workflows in one group when the caller names it', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/grouped',
    workflows: ['orebody-model', 'orebody-report'],
    functions: [],
    group: '全部',
  })

  assert.equal(value.ok, true)
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.deepEqual(appConfig.tabs[0].groups.map(group => group.label), ['全部'])
})

test('refuses a manifest the parameter dialog cannot draw', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  writeWorkflow(workflowsRoot, 'broken-model', {
    inputs: { required: [{ name: 'mode', kind: 'enum', means: 'Pick one.', refused_when: 'None given.' }] },
  })
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/broken',
    workflows: ['broken-model'],
    functions: [],
  })

  assert.equal(value.ok, false)
  assert.match(value.refused, /choices/)
})

test('refuses a draft rather than publishing it, and writes nothing', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'draft-model', { status: 'draft' })
  const tools = mount(config, { ensure: async () => workspace })
  const { value, text } = await call(tools, APP_PUBLISH, {
    out: 'dist/app',
    workflows: ['draft-model'],
    functions: [],
  })

  assert.equal(value.ok, false)
  assert.match(value.refused, /draft/i)
  assert.doesNotMatch(text, /published:/)
  assert.equal(existsSync(join(root, 'dist')), false)
})

test('refuses a workflow that declares acceptance checks with no evidence', async () => {
  const { workspace, workflowsRoot, root, config } = fixture()
  writeWorkflow(workflowsRoot, 'unchecked', {
    acceptance: ['one'],
    acceptance_checks: [{ id: 'one', assert: 'True' }],
  })
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/unchecked',
    workflows: ['unchecked'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /records no acceptance_evidence/)
  assert.equal(existsSync(join(root, 'dist')), false)
})

test('refuses acceptance evidence whose result changed after the freeze', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  const resultPath = acceptedWorkflow(workspace, workflowsRoot, 'orebody-model')
  writeFileSync(resultPath, JSON.stringify({ value: 2, artifacts: [], verdicts: [] }))
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/changed',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /changed after the freeze/)
})

test('publishes a workflow whose acceptance evidence still matches its result', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  acceptedWorkflow(workspace, workflowsRoot, 'orebody-model')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/accepted',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  const manifest = JSON.parse(readFileSync(
    join(value.output, 'workflows', 'orebody-model', 'manifest.json'), 'utf8'))
  assert.equal(manifest.acceptance_evidence.passed, true)
  const receipt = JSON.parse(readFileSync(join(value.output, 'publish.json'), 'utf8'))
  assert.deepEqual(receipt.workflows[0].acceptanceEvidence, manifest.acceptance_evidence)
})

test('keeps writes inside the workspace and refuses to replace it', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })

  const selection = { workflows: ['orebody-model'], functions: [] }
  const escaped = await call(tools, APP_PUBLISH, { ...selection, out: '../outside' })
  assert.equal(escaped.value.ok, false)
  assert.match(escaped.value.refused, /escapes the workspace/i)

  const rootTarget = await call(tools, APP_PUBLISH, { ...selection, out: '.' })
  assert.equal(rootTarget.value.ok, false)
  assert.match(rootTarget.value.refused, /cannot be the workspace itself/i)
})

test('refuses the capability and agent directories, at any depth', async () => {
  // The workflow root lives under `.iax`; allowing a descendant target would
  // let `force` delete the capabilities the publish is reading.
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  for (const out of ['.iax', '.iax/dist', '.iax/workflows', '.agents/cache']) {
    const { value } = await call(tools, APP_PUBLISH, {
      out,
      workflows: ['orebody-model'],
      functions: [],
    })
    assert.equal(value.ok, false, out)
    assert.match(value.refused, /cannot replace/i)
  }
})

test('a failed force publish leaves the previous app untouched', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const selection = { workflows: ['orebody-model'], functions: [] }
  const first = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(first.value.ok, true)
  const previous = readFileSync(join(first.value.output, 'iam-app.json'), 'utf8')
  // A missing source is refused before staging starts; the already published
  // folder must not be deleted to make room for a build that cannot finish.
  rmSync(join(config.iam, 'iam'), { recursive: true, force: true })
  await assert.rejects(
    () => call(tools, APP_PUBLISH, { ...selection, out: 'dist/app', force: true }),
    /iam package/,
  )
  assert.equal(readFileSync(join(first.value.output, 'iam-app.json'), 'utf8'), previous)
  const leftovers = readdirSync(join(workspace, 'dist')).filter(name => name.includes('.publish-'))
  assert.deepEqual(leftovers, [], 'a failed publish left its staging directory behind')
})

test('carries the capability lock beside the published workflow', async () => {
  const { workspace, config } = fixture()
  const specs = join(workspace, '.iax', 'specs')
  mkdirSync(specs, { recursive: true })
  writeFileSync(join(specs, 'orebody-model.lock.json'), '{"schema":"test"}\n')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/lock',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  assert.equal(
    readFileSync(join(value.output, 'workflows', 'orebody-model', 'lock.json'), 'utf8'),
    '{"schema":"test"}\n',
  )
})

test('refuses a program changed after it was frozen', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  const directory = join(workflowsRoot, 'orebody-model')
  const workflow = join(directory, 'workflow.py')
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  manifest.source_sha256 = createHash('sha256')
    .update(readFileSync(workflow, 'utf8').replace(/\r\n?/g, '\n'), 'utf8')
    .digest('hex')
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(workflow, 'def run(**kwargs):\n    return {"tampered": True}\n')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/tampered',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /changed after it was frozen/i)
})

test('refuses while another capability operation holds the workspace lock', async () => {
  const { workspace, config } = fixture()
  const lock = join(workspace, '.iax', 'locks', 'workspace.lock')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({
    pid: process.pid, purpose: 'freeze', started: Date.now() / 1000,
  }))
  const sources = resolvePublishSources(process.env, {
    nativeDir: config.nativeDir,
    python: config.python,
    algorithms: config.algorithms,
    iam: config.iam,
    bridge: config.bridge,
  })
  assert.throws(() => publishDirect({
    ...sources,
    base: 'mining',
    workflowsRoot: join(workspace, '.iax', 'workflows'),
    outputDirectory: join(workspace, 'dist', 'locked'),
    lockTimeoutMs: 30,
  }), /another capability operation/)
})

test('refuses a job name that is a path, not a workflow directory', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['../escape'], functions: [] },
      { signal: new AbortController().signal }),
    /not a workflow name/,
  )
})

test('requires force to replace a non-empty output', async () => {
  const { workspace, config } = fixture()
  const tools = mount(config, { ensure: async () => workspace })
  const selection = { workflows: ['orebody-model'], functions: [] }
  const first = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(first.value.ok, true)

  const second = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app' })
  assert.equal(second.value.ok, false)
  assert.match(second.value.refused, /not empty/i)

  const forced = await call(tools, APP_PUBLISH, { ...selection, out: 'dist/app', force: true })
  assert.equal(forced.value.ok, true)
})

test('treats a runtime whose interpreter sits under bin/ as a portable root', async () => {
  const { root, workspace, config } = fixture()
  const staged = join(root, 'staged-runtime')
  mkdirSync(join(staged, 'bin'), { recursive: true })
  writeFileSync(join(staged, 'bin', 'python.exe'), 'python')

  // The staged runtime the Desktop ships names its interpreter, not its root;
  // copying the bin/ directory alone would leave the stdlib behind.
  const sources = resolvePublishSources({
    IAM_BRIDGE_PYTHON: join(staged, 'bin', 'python.exe'),
    IAM_BRIDGE_SCRIPT: config.bridge,
    IAM_NATIVE_DIR: config.nativeDir,
    IAM_PYTHON_PACKAGE_DIR: config.algorithms,
    IAM_MINING_PYTHON_DIR: config.iam,
  }, {})
  assert.equal(sources.pythonDirectory, staged)

  const tools = mount({ ...config, python: staged }, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/staged',
    workflows: ['orebody-model'],
    functions: [],
  })
  assert.equal(value.ok, true)
  const appConfig = JSON.parse(readFileSync(join(value.output, 'iam-app.json'), 'utf8'))
  assert.equal(appConfig.python, 'python-runtime/bin/python.exe')
  assert.ok(existsSync(join(value.output, 'python-runtime', 'bin', 'python.exe')))
})

test('fails the call when the deployment has no base executable', async () => {
  const { workspace, config } = fixture()
  const empty = join(config.nativeDir, 'missing')
  const tools = mount({ ...config, nativeDir: empty }, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['orebody-model'], functions: [] },
      { signal: new AbortController().signal }),
    /base executable is missing/,
  )
})

/** The native tools the shipped app functions run. */
function addFunctionTools(nativeDirectory) {
  for (const stem of ['IamImportTool', 'IaxDrawingImportTool', 'IamNativeHeadlessMining']) {
    writeFileSync(join(nativeDirectory, process.platform === 'win32' ? `${stem}.exe` : stem), 'exe')
  }
}

test('publishes app functions as workflows that carry their native tools', async () => {
  const { workspace, config } = fixture()
  addFunctionTools(config.nativeDir)
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/tools',
    workflows: [],
    functions: ['import-document', 'render-document'],
  })

  assert.equal(value.ok, true)
  assert.deepEqual(value.functions, ['import-document', 'render-document'])
  // The explicit empty workflow selection is honored: only functions ship.
  assert.deepEqual(value.workflows, [])
  const output = value.output
  for (const stem of ['IamImportTool', 'IaxDrawingImportTool', 'IamNativeHeadlessMining']) {
    assert.ok(existsSync(join(output, process.platform === 'win32' ? `${stem}.exe` : stem)), stem)
  }
  const program = join(output, 'workflows', 'render-document', 'workflow.py')
  assert.ok(existsSync(program))
  const manifest = JSON.parse(readFileSync(
    join(output, 'workflows', 'render-document', 'manifest.json'), 'utf8'))
  assert.equal(manifest.name, 'render-document')
  // The runtime verifies this hash before running a published workflow.
  assert.equal(
    manifest.source_sha256,
    createHash('sha256').update(readFileSync(program, 'utf8').replace(/\r\n?/g, '\n'), 'utf8').digest('hex'),
  )

  const appConfig = JSON.parse(readFileSync(join(output, 'iam-app.json'), 'utf8'))
  const toolGroup = appConfig.tabs[0].groups.find(group => group.label.zh === '工具')
  assert.ok(toolGroup, 'the functions have their own group')
  assert.deepEqual(toolGroup.items.map(item => item.workflow),
    ['import-document', 'render-document'])
  assert.deepEqual(toolGroup.items.map(item => item.label.zh), ['导入', '渲染'])

  const receipt = JSON.parse(readFileSync(join(output, 'publish.json'), 'utf8'))
  assert.deepEqual(receipt.workflows.map(workflow => workflow.name).sort(),
    ['import-document', 'render-document'])
})

test('publishes functions into a workspace that has no workflows', async () => {
  const { root, config } = fixture()
  addFunctionTools(config.nativeDir)
  const empty = join(root, 'empty-workspace')
  mkdirSync(empty, { recursive: true })
  // The probe only answers a call that carries an agent; pin the deployment
  // workspace so the fixture's own workflows are out of scope.
  const tools = mount({ ...config, workspace: empty })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/functions-only',
    workflows: [],
    functions: ['import-document'],
  })
  assert.equal(value.ok, true)
  assert.deepEqual(value.workflows, [])
  assert.deepEqual(value.functions, ['import-document'])
  assert.ok(existsSync(join(value.output, 'workflows', 'import-document', 'manifest.json')))
})

test('refuses an unknown app function and a missing native tool', async () => {
  const { workspace, config } = fixture()
  addFunctionTools(config.nativeDir)
  const tools = mount(config, { ensure: async () => workspace })
  const unknown = await call(tools, APP_PUBLISH, {
    out: 'dist/x',
    workflows: [],
    functions: ['does-not-exist'],
  })
  assert.equal(unknown.value.ok, false)
  assert.match(unknown.value.refused, /unknown app function/i)

  rmSync(join(config.nativeDir, process.platform === 'win32'
    ? 'IamNativeHeadlessMining.exe' : 'IamNativeHeadlessMining'))
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/x', workflows: [], functions: ['render-document'] },
      { signal: new AbortController().signal }),
    /render-document tool/,
  )
})

test('refuses a function whose name a published workflow already uses', async () => {
  const { workspace, workflowsRoot, config } = fixture()
  addFunctionTools(config.nativeDir)
  writeWorkflow(workflowsRoot, 'import-document')
  const tools = mount(config, { ensure: async () => workspace })
  const { value } = await call(tools, APP_PUBLISH, {
    out: 'dist/collision',
    workflows: ['import-document'],
    functions: ['import-document'],
  })
  assert.equal(value.ok, false)
  assert.match(value.refused, /have the same name/)
})

test('the shipped function programs name products and encode PPM frames', () => {
  const python = process.env.IAX_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const probe = spawnSync(python, ['-c', 'import sys'], { encoding: 'utf8' })
  if (probe.status !== 0) return
  const script = [
    'import importlib.util, sys, tempfile',
    'from pathlib import Path',
    'def load(name, path):',
    '    spec = importlib.util.spec_from_file_location(name, path)',
    '    module = importlib.util.module_from_spec(spec)',
    '    spec.loader.exec_module(module)',
    '    return module',
    'render = load("render_wf", sys.argv[1])',
    'ppm = b"P6\\n2 1\\n255\\n" + bytes([1, 2, 3, 4, 5, 6])',
    'png, width, height = render._ppm_to_png(ppm)',
    'assert png[:8] == b"\\x89PNG\\r\\n\\x1a\\n"',
    'assert (width, height) == (2, 1)',
    'try:',
    '    render._ppm_to_png(ppm[:-1])',
    'except render.WorkflowError:',
    '    pass',
    'else:',
    '    raise SystemExit("truncated PPM accepted")',
    'importer = load("import_wf", sys.argv[2])',
    'base = Path(tempfile.mkdtemp())',
    'assert importer._product(base / "a.dmf", "drawing", {})[0].suffix == ".iamp"',
    'assert importer._product(base / "a.dmf", None, {})[0].suffix == ".iam"',
    'assert importer._product(base / "a.dmb", None, {})[0].suffix == ".iamh"',
    'product, tool, _ = importer._product(base / "a.dwg", "mining", {})',
    'assert product.suffix == ".iamp" and tool == "IaxDrawingImportTool"',
    'print("ok")',
  ].join('\n')
  const outcome = spawnSync(python, ['-X', 'utf8', '-c', script,
    join(pluginRoot, 'app-publisher', 'functions', 'render-document', 'workflow.py'),
    join(pluginRoot, 'app-publisher', 'functions', 'import-document', 'workflow.py'),
  ], {
    encoding: 'utf8',
    // Importing the shipped programs must not litter the package with
    // __pycache__: the files list ships the sources, not build output.
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  assert.equal(outcome.status, 0, outcome.stderr)
})

test('fails the call when the other viewer is missing', async () => {
  // A mining app carries IamDrawing too: a drawing result opens with it, and
  // publishing without it would leave that result unopenable.
  const { workspace, config } = fixture()
  rmSync(join(config.nativeDir, baseExecutableName('drawing')))
  const tools = mount(config, { ensure: async () => workspace })
  await assert.rejects(
    () => tools.registered.get(APP_PUBLISH).execute(
      { out: 'dist/app', workflows: ['orebody-model'], functions: [] },
      { signal: new AbortController().signal }),
    /drawing viewer is missing/,
  )
})
