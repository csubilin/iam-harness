/**
 * Publishing core behind the `iam_app_publish` tool and `dsh app publish`.
 *
 * A published app is a portable folder around one of the platform's base
 * executables: the frozen workflows are data, so publishing the second app is
 * the same file copy with a different selection. Nothing here rebuilds a
 * capability, and nothing calls a model.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** A request the publisher refuses; the tool returns it as a value. */
export class PublishRefusalError extends Error {}

/** The deployment does not provide what publishing needs; the call failed. */
export class PublishUnavailableError extends Error {}

const here = dirname(fileURLToPath(import.meta.url))
/** This package's own directory, in a checkout and in an installed profile alike. */
const packageRoot = resolve(here, '..')

/** One frozen workflow, read from its manifest. */
export interface WorkflowSource {
  readonly name: string
  readonly title: string
  readonly version: string | null
  /** The directory the manifest and entry live in. */
  readonly directory: string
  readonly entry: string
  /** The evidence the publish gate verified, copied into publish.json. */
  readonly acceptanceEvidence?: Record<string, unknown>
  /** The ribbon caption; the workflow name when absent. */
  readonly label?: LocalizedLabel
  /** The ribbon group an app function belongs to, instead of the name prefix. */
  readonly group?: LocalizedLabel
}

/** One ribbon group as `iam-app.json` spells it. */
export interface WorkflowGroupConfig {
  readonly label: LocalizedLabel
  readonly items: readonly { readonly workflow: string; readonly label: LocalizedLabel }[]
}

/**
 * A ribbon caption that may be one string or one per interface language.  The
 * native host picks by its own language setting; a plain string is used for
 * both, which is what a workflow name wants.
 */
export type LocalizedLabel = string | { readonly en: string; readonly zh: string }

/**
 * A deterministic capability the publisher can add to the ribbon.
 *
 * A published app has no Node and no Harness, so a plugin's host code cannot
 * ship.  A plugin whose work is a native executable can: this catalog names the
 * executable(s), and `functions/<id>/` holds the manifest and Python program
 * that drive them.  The program is emitted as a frozen workflow, so the app's
 * existing dialog, bridge runner and publish receipt cover it unchanged.
 */
export interface AppFunction {
  readonly id: string
  readonly label: LocalizedLabel
  readonly group: LocalizedLabel
  /** Native tool stems that must travel beside the app executable. */
  readonly executables: readonly string[]
}

/** The app functions this publisher ships today. */
export const APP_FUNCTIONS: readonly AppFunction[] = [
  {
    id: 'import-document',
    label: { en: 'Import', zh: '导入' },
    group: { en: 'Tools', zh: '工具' },
    executables: ['IamImportTool', 'IaxDrawingImportTool'],
  },
  {
    id: 'render-document',
    label: { en: 'Render', zh: '渲染' },
    group: { en: 'Tools', zh: '工具' },
    executables: ['IamNativeHeadlessMining'],
  },
]

/** `iam-app.json`, the file the native host reads beside the executable. */
export interface AppConfig {
  readonly schemaVersion: number
  readonly title: string
  readonly workflows: string
  readonly workspace: string
  readonly python: string
  readonly bridge: string
  readonly pythonPath: readonly string[]
  readonly timeoutSeconds: number
  readonly tabs: readonly { readonly label: LocalizedLabel; readonly groups: readonly WorkflowGroupConfig[] }[]
}

export interface PublishOptions {
  readonly base: 'drawing' | 'mining'
  readonly nativeDirectory: string
  readonly workflowsRoot: string
  readonly outputDirectory: string
  /** A portable Python install directory; copied whole into `python-runtime/`. */
  readonly pythonDirectory: string
  readonly bridgePath: string
  /** Directory holding `iam_algorithms/`. */
  readonly algorithmsRoot: string
  /** Directory holding `iam/`. */
  readonly iamRoot: string
  readonly fontsDirectory?: string
  readonly resourceDirectory?: string
  readonly workflowNames?: readonly string[]
  /** App functions from {@link APP_FUNCTIONS}, emitted as workflows. */
  readonly functions?: readonly string[]
  readonly title?: string
  readonly tabLabel?: string
  readonly groupLabel?: string
  readonly zip?: boolean
  readonly force?: boolean
  /** How long to wait for another freeze/publish in this workspace (tests use a short value). */
  readonly lockTimeoutMs?: number
}

export interface PublishResult {
  readonly outputDirectory: string
  readonly configPath: string
  readonly workflows: readonly WorkflowSource[]
  /** The app functions emitted beside the workflows, when any were selected. */
  readonly functions?: readonly string[]
  readonly zipPath?: string
}

/** Deployment-varying inputs; the environment fills whatever a row does not. */
export interface PublishConfig {
  readonly nativeDir?: string
  readonly fonts?: string
  readonly resource?: string
  readonly bridge?: string
  readonly algorithms?: string
  readonly iam?: string
  /** A portable Python directory, or an interpreter inside one. */
  readonly python?: string
}

/** The directories one publish copies from. */
export interface PublishSources {
  readonly nativeDirectory: string
  readonly pythonDirectory: string
  readonly bridgePath: string
  readonly algorithmsRoot: string
  readonly iamRoot: string
  readonly fontsDirectory: string
  readonly resourceDirectory: string
}

/** The native executable a base names, on this host. */
export function baseExecutableName(base: 'drawing' | 'mining'): string {
  // The IAX rename: the base apps are IamDrawing / IamMining.
  const stem = base === 'drawing' ? 'IamDrawing' : 'IamMining'
  return process.platform === 'win32' ? `${stem}.exe` : stem
}

/** A companion native tool's file name on this host. */
function toolExecutableName(stem: string): string {
  return process.platform === 'win32' ? `${stem}.exe` : stem
}

/** The interpreter layouts a portable runtime may use, relative to its root. */
const PYTHON_LAYOUTS: readonly (readonly string[])[] = [
  ['python.exe'],
  ['bin', 'python.exe'],
  ['bin', 'python3'],
  ['bin', 'python3.exe'],
]

/** The layout of the interpreter a runtime root carries, or undefined. */
function pythonLayout(root: string): readonly string[] | undefined {
  return PYTHON_LAYOUTS.find(layout => existsSync(join(root, ...layout)))
}

function requireFile(path: string, what: string): void {
  if (!existsSync(path)) throw new PublishUnavailableError(`${what} is missing: ${path}`)
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * The platform's program hash: UTF-8 source text with newlines normalized.
 *
 * The forge records this hash in `source_sha256`; hashing the file's bytes
 * would call every Windows-frozen workflow changed because `write_text` stores
 * CRLF while the bridge reads with universal newlines.
 */
function workflowSourceSha256(path: string): string {
  const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The descriptor version the native host understands. */
export const APP_SCHEMA_VERSION = 1

/** The input kinds the native dialog draws. Mirrors the forge's kind list. */
const SUPPORTED_INPUT_KINDS = new Set([
  'path', 'resource-id', 'enum', 'number', 'list', 'material-label', 'boolean',
])

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith('todo:')
}

function requireText(problems: string[], where: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim().length === 0) problems.push(`${where} is empty`)
  else if (isPlaceholder(value)) problems.push(`${where} is still a TODO placeholder`)
}

function validateInputs(
  problems: string[],
  where: string,
  value: unknown,
  required: boolean,
  names: Set<string>,
): void {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    problems.push(`${where} must be an array`)
    return
  }
  value.forEach((entry: unknown, index: number) => {
    const at = `${where}[${index}]`
    if (!isObject(entry)) {
      problems.push(`${at} must be an object`)
      return
    }
    const name = entry.name
    if (typeof name !== 'string' || name.trim().length === 0) problems.push(`${at}.name is empty`)
    else if (names.has(name)) problems.push(`${at}.name "${name}" is repeated`)
    else names.add(name)
    const kind = entry.kind
    if (typeof kind !== 'string' || !SUPPORTED_INPUT_KINDS.has(kind)) {
      problems.push(`${at}.kind "${String(kind)}" is not one the dialog draws`)
    }
    requireText(problems, `${at}.means`, entry.means)
    if (required) requireText(problems, `${at}.refused_when`, entry.refused_when)
    if (entry.why_not_inferred !== undefined)
      requireText(problems, `${at}.why_not_inferred`, entry.why_not_inferred)
    const choices = entry.choices
    if (kind === 'enum' && (!Array.isArray(choices) || choices.length === 0))
      problems.push(`${at}.choices is empty for an enum`)
    if (choices !== undefined) {
      if (!Array.isArray(choices) || choices.length === 0)
        problems.push(`${at}.choices must be a non-empty array`)
      else if (!(choices as unknown[]).every(choice => typeof choice === 'string' && choice.length > 0))
        problems.push(`${at}.choices must be non-empty strings`)
    }
  })
}

/**
 * What the dialog needs in order not to be a dead form.
 *
 * The forge's full validator is the real gate at freeze time; this is the
 * publisher's narrower one: title and answers, a label for every input, the
 * refusal a required input can raise, choices for an enum, and only kinds the
 * app draws.  It refuses rather than publishes a dialog with blank help or a
 * combo nobody can answer.  Empty `steps`/`resume`-style optionals are fine.
 */
export function validateManifest(name: string, manifest: Record<string, unknown>): string[] {
  const problems: string[] = []
  requireText(problems, 'title', manifest.title)
  requireText(problems, 'answers', manifest.answers)
  if (manifest.inputs !== undefined) {
    if (!isObject(manifest.inputs)) problems.push('inputs must be an object')
    else {
      const names = new Set<string>()
      validateInputs(problems, 'inputs.required', manifest.inputs.required, true, names)
      validateInputs(problems, 'inputs.optional', manifest.inputs.optional, false, names)
    }
  }
  return problems.map(problem => `workflow ${name}: ${problem}`)
}

/**
 * Refuse to ship a capability whose declared acceptance was never checked.
 *
 * A freeze with `acceptance_checks` records the result it evaluated and each
 * verdict; publishing is the last point at which the result is still in this
 * workspace, so the hash is verified here rather than trusted from the
 * manifest.  Capabilities with no checks keep publishing: this gate is for the
 * claims a manifest actually makes, not for adding a requirement the contract
 * never declared.
 */
function requireAcceptanceEvidence(workspace: string, name: string, manifest: Record<string, unknown>): void {
  const checks = manifest.acceptance_checks
  if (checks === undefined) return
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new PublishRefusalError(
      `workflow ${name}: acceptance_checks must be a non-empty list; re-freeze it`,
    )
  }
  for (const check of checks) {
    if (!isObject(check) || typeof check.id !== 'string' || check.id.length === 0
        || typeof check.assert !== 'string' || check.assert.trim().length === 0) {
      throw new PublishRefusalError(
        `workflow ${name}: an acceptance check needs a non-empty id and assert; re-freeze it`,
      )
    }
  }
  const evidence = manifest.acceptance_evidence
  if (!isObject(evidence)) {
    throw new PublishRefusalError(
      `workflow ${name} declares acceptance_checks but records no acceptance_evidence; `
      + 're-freeze it before publishing',
    )
  }
  if (evidence.passed !== true) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance evidence does not record a passing result; re-freeze it`,
    )
  }
  const declaredIds = checks
    .filter(isObject)
    .map(check => (typeof check.id === 'string' ? check.id : ''))
  const verdicts = evidence.checks
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance evidence records no verdicts; re-freeze it`,
    )
  }
  const evidenceIds: string[] = []
  for (const verdict of verdicts) {
    if (!isObject(verdict) || typeof verdict.id !== 'string' || verdict.id.length === 0) {
      throw new PublishRefusalError(
        `workflow ${name}: the acceptance evidence carries a verdict without an id; re-freeze it`,
      )
    }
    if (verdict.pass !== true) {
      throw new PublishRefusalError(
        `workflow ${name}: acceptance check '${verdict.id}' did not pass; re-freeze it`,
      )
    }
    evidenceIds.push(verdict.id)
  }
  if (evidenceIds.join('\u0000') !== declaredIds.join('\u0000')) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance evidence names checks ${evidenceIds.join(', ')} `
      + `but the manifest declares ${declaredIds.join(', ')}; re-freeze it`,
    )
  }
  const result = evidence.result
  if (!isObject(result)
      || typeof result.path !== 'string' || result.path.length === 0
      || typeof result.sha256 !== 'string' || result.sha256.length === 0) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance evidence must name the result path and its sha256; `
      + 're-freeze it',
    )
  }
  const root = realpathSync(workspace)
  let candidate: string
  try {
    candidate = realpathSync(resolve(root, result.path))
  }
  catch {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance result is missing: ${result.path}; re-freeze it`,
    )
  }
  if (leaves(relative(root, candidate))) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance result escapes the workspace: ${result.path}`,
    )
  }
  if (sha256(candidate) !== result.sha256) {
    throw new PublishRefusalError(
      `workflow ${name}: the acceptance result changed after the freeze: ${result.path}; `
      + 're-freeze it before publishing',
    )
  }
}

/**
 * Read the selected workflows from a workspace's `.iax/workflows`.
 *
 * Order is the caller's when names are given: a ribbon whose buttons move
 * between publishes is a ribbon nobody learns.  Without names, discovery is
 * sorted by name.  A draft is refused rather than shipped: the platform already
 * refuses to run one.
 */
export function readWorkflowSources(
  workflowsRoot: string,
  names?: readonly string[],
  allowEmpty = false,
): WorkflowSource[] {
  if (!existsSync(workflowsRoot)) {
    if (allowEmpty) return []
    throw new PublishRefusalError(`the workflow root is missing: ${workflowsRoot}`)
  }
  // An explicit empty selection means "no workflows": the tool distinguishes
  // "the user chose none" from "nobody asked", and only the latter discovers.
  const discovered = names === undefined
    ? readdirSync(workflowsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort()
    : [...names]
  if (discovered.length === 0) {
    if (allowEmpty) return []
    throw new PublishRefusalError(`no workflows found under ${workflowsRoot}`)
  }

  const sources: WorkflowSource[] = []
  for (const name of discovered) {
    const directory = join(workflowsRoot, name)
    const manifestPath = join(directory, 'manifest.json')
    if (!existsSync(manifestPath)) {
      throw new PublishRefusalError(`workflow ${name}: no manifest.json in ${directory}`)
    }
    let manifest: Record<string, unknown>
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    }
    catch (error) {
      throw new PublishRefusalError(`workflow ${name}: manifest.json is not JSON (${String(error)})`)
    }
    if (manifest.status === 'draft') {
      throw new PublishRefusalError(`workflow ${name} is a draft; freeze it before publishing`)
    }
    requireAcceptanceEvidence(dirname(dirname(resolve(workflowsRoot))), name, manifest)
    const problems = validateManifest(name, manifest)
    if (problems.length > 0) throw new PublishRefusalError(problems.join('\n'))
    const entry = typeof manifest.entry === 'string' ? manifest.entry : 'workflow.py'
    const entryPath = resolve(directory, entry)
    if (leaves(relative(directory, entryPath))) {
      throw new PublishRefusalError(`workflow ${name}: entry ${entry} escapes its directory`)
    }
    requireFile(entryPath, `workflow ${name}: entry`)
    const expectedSource = manifest.source_sha256
    if (typeof expectedSource === 'string' && expectedSource.length > 0
        && workflowSourceSha256(entryPath) !== expectedSource) {
      throw new PublishRefusalError(
        `workflow ${name}: the program changed after it was frozen; freeze it again before publishing`,
      )
    }
    sources.push({
      name,
      title: typeof manifest.title === 'string' && manifest.title.length > 0 ? manifest.title : name,
      version: typeof manifest.version === 'string' ? manifest.version : null,
      directory,
      entry,
      ...(isObject(manifest.acceptance_evidence)
        ? { acceptanceEvidence: manifest.acceptance_evidence }
        : {}),
    })
  }
  return sources
}

/**
 * Group workflows for the ribbon.
 *
 * A capability name is `<domain>-<stage>` (CapabilityForge's D11), so the text
 * before the last hyphen is the domain a ribbon group is named after.  An app
 * function names its group (they share one), and an explicit group label
 * overrides all of it and puts everything in one group.
 */
export function groupWorkflows(sources: readonly WorkflowSource[], groupLabel?: string): WorkflowGroupConfig[] {
  const items = sources.map(source => ({
    workflow: source.name,
    label: source.label ?? source.name,
  }))
  if (groupLabel !== undefined && groupLabel.length > 0) return [{ label: groupLabel, items }]
  type Group = { label: LocalizedLabel; items: { workflow: string; label: LocalizedLabel }[] }
  const groups = new Map<string, Group>()
  sources.forEach((source, index) => {
    const item = items[index]!
    let label: LocalizedLabel
    let key: string
    if (source.group !== undefined) {
      label = source.group
      key = `group:${JSON.stringify(label)}`
    } else {
      const dash = source.name.lastIndexOf('-')
      label = dash > 0 ? source.name.slice(0, dash) : '流程'
      key = `name:${label}`
    }
    const group = groups.get(key)
    if (group === undefined) groups.set(key, { label, items: [item] })
    else group.items.push(item)
  })
  return [...groups.values()]
}

/** The selected app functions, in the caller's order, without repeats. */
function resolveAppFunctions(names: readonly string[] | undefined): AppFunction[] {
  const selected: AppFunction[] = []
  for (const name of names ?? []) {
    const spec = APP_FUNCTIONS.find(candidate => candidate.id === name)
    if (spec === undefined) {
      throw new PublishRefusalError(
        `unknown app function "${name}"; this publisher ships `
        + APP_FUNCTIONS.map(candidate => candidate.id).join(', '),
      )
    }
    if (!selected.includes(spec)) selected.push(spec)
  }
  return selected
}

/**
 * Copy one app function's workflow into the staging folder.
 *
 * The publisher's own data is not a frozen capability and carries no evidence,
 * but the runtime and the receipt both treat a published workflow as frozen:
 * the manifest names the function and records the program hash the bridge
 * verifies before running it.
 */
function materializeAppFunction(spec: AppFunction, build: string): WorkflowSource {
  const template = join(packageRoot, 'functions', spec.id)
  const manifestPath = join(template, 'manifest.json')
  const programPath = join(template, 'workflow.py')
  requireFile(manifestPath, `the ${spec.id} app function manifest`)
  requireFile(programPath, `the ${spec.id} app function program`)
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  }
  catch (error) {
    throw new PublishUnavailableError(`the ${spec.id} app function manifest is not JSON (${String(error)})`)
  }
  const problems = validateManifest(spec.id, manifest)
  if (problems.length > 0) throw new PublishUnavailableError(problems.join('\n'))
  const destination = join(build, 'workflows', spec.id)
  copyDirectory(template, destination)
  manifest.name = spec.id
  manifest.source_sha256 = workflowSourceSha256(programPath)
  writeFileSync(join(destination, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return {
    name: spec.id,
    title: typeof manifest.title === 'string' && manifest.title.length > 0 ? manifest.title : spec.id,
    version: null,
    directory: destination,
    entry: 'workflow.py',
    label: spec.label,
    group: spec.group,
  }
}

/** One frozen workflow a caller can choose to ship. */
export interface SelectionWorkflow {
  readonly name: string
  readonly title: string
  readonly status: 'active' | 'draft' | 'unreadable'
  /** Only an active workflow with a readable manifest can be published. */
  readonly publishable: boolean
}

/** One app function a caller can choose to ship. */
export interface SelectionFunction {
  readonly id: string
  readonly title: string
  readonly label: LocalizedLabel
}

/**
 * What can be published from a workspace, for a call that named no selection.
 *
 * This is a lenient scan, not the publish gate: a draft or a broken manifest is
 * listed with its status so the caller can tell the user why it cannot ship,
 * instead of hiding it and leaving the user to wonder where a capability went.
 */
export function discoverPublishSelection(workspace: string): {
  readonly workflows: readonly SelectionWorkflow[]
  readonly functions: readonly SelectionFunction[]
} {
  const workflowsRoot = join(workspace, '.iax', 'workflows')
  const workflows: SelectionWorkflow[] = []
  if (existsSync(workflowsRoot)) {
    for (const entry of readdirSync(workflowsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      let manifest: Record<string, unknown> | undefined
      try {
        manifest = JSON.parse(readFileSync(join(workflowsRoot, entry.name, 'manifest.json'), 'utf8')) as Record<string, unknown>
      }
      catch {
        // Missing or unreadable: listed as unusable so the choice shows it.
        manifest = undefined
      }
      const status = manifest === undefined
        ? 'unreadable'
        : manifest.status === 'draft' ? 'draft' : 'active'
      workflows.push({
        name: entry.name,
        title: typeof manifest?.title === 'string' && manifest.title.length > 0
          ? manifest.title
          : entry.name,
        status,
        publishable: status === 'active',
      })
    }
  }
  workflows.sort((left, right) => left.name.localeCompare(right.name))
  const functions = APP_FUNCTIONS.map((spec): SelectionFunction => {
    let title = spec.id
    try {
      const manifest = JSON.parse(
        readFileSync(join(packageRoot, 'functions', spec.id, 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>
      if (typeof manifest.title === 'string' && manifest.title.length > 0) title = manifest.title
    }
    catch {
      // The publisher's own template is missing or broken; the id still names
      // the function, and publishing it will report the real problem.
    }
    return { id: spec.id, title, label: spec.label }
  })
  return { workflows, functions }
}

/** The `iam-app.json` record, separated from the copying so it can be tested. */
export function buildAppConfig(
  sources: readonly WorkflowSource[],
  options: { readonly base: 'drawing' | 'mining'; readonly python: string; readonly title?: string; readonly tabLabel?: string; readonly groupLabel?: string },
): AppConfig {
  return {
    schemaVersion: APP_SCHEMA_VERSION,
    title: options.title ?? `${options.base === 'mining' ? 'Mining' : 'Drawing'} 工作台`,
    workflows: 'workflows',
    workspace: 'workspace',
    python: options.python,
    bridge: 'python/bridge.py',
    pythonPath: ['python/vendor'],
    timeoutSeconds: 1800,
    tabs: [{
      label: options.tabLabel ?? { en: 'Capabilities', zh: '能力' },
      groups: groupWorkflows(sources, options.groupLabel),
    }],
  }
}

function copyDirectory(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true })
}

/** Whether a relative path leaves the directory it was taken from. */
function leaves(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)
}

/**
 * A publish target may not be, contain, or sit inside the capability root.
 *
 * `out` is confined to the workspace, but the workspace also holds the frozen
 * capabilities a publish reads.  A target beside them is fine; a target at them
 * -- or an ancestor of them -- would let `force` delete the source it is meant
 * to copy.
 */
function refuseWorkflowRoot(output: string, workflowsRoot: string): void {
  // A functions-only publish can start in a workspace that never froze a
  // capability; with no root there is no source the target could replace.
  if (!existsSync(workflowsRoot)) return
  const root = realpathSync(workflowsRoot)
  if (!leaves(relative(root, output)) || !leaves(relative(output, root))) {
    throw new PublishRefusalError(
      `the output cannot replace or contain the workflow root: ${output}; choose a directory beside it`,
    )
  }
}

/** Move a fully built staging directory into place, keeping the old one on failure. */
function replaceOutput(staging: string, output: string): void {
  let backup: string | undefined
  if (existsSync(output)) {
    backup = `${output}.old-${process.pid}-${Date.now()}`
    renameSync(output, backup)
  }
  try {
    renameSync(staging, output)
  }
  catch (error) {
    if (backup !== undefined) {
      try {
        renameSync(backup, output)
      }
      catch {
        // The original error is the one worth reporting; the backup path is
        // visible beside the target if restoring it also failed.
      }
    }
    throw error
  }
  if (backup !== undefined) {
    try {
      rmSync(backup, { recursive: true, force: true })
    }
    catch {
      // The new app is already in place; an undeletable old copy is litter,
      // not a failed publish.
    }
  }
}

const LOCK_STALE_SECONDS = 60 * 60

/** A blocking sleep without a dependency; `Atomics.wait` is synchronous. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function lockStarted(lock: string): number | undefined {
  try {
    const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')) as { started?: unknown }
    const started = Number(owner.started)
    if (Number.isFinite(started)) return started
  }
  catch {
    // Fall through to the directory's mtime.
  }
  try {
    return statSync(lock).mtimeMs / 1000
  }
  catch {
    return undefined
  }
}

/**
 * The publisher's half of the same lock the bridge/forge use.
 *
 * A directory created with `mkdirSync` is the atomic operation both languages
 * share.  The owner file is diagnostic; a lock older than an hour is assumed
 * to belong to a process that died, while a live lock is never taken away.
 */
function acquireWorkspaceLock(
  workspace: string,
  purpose: string,
  timeoutMs = 60_000,
): () => void {
  const locks = join(workspace, '.iax', 'locks')
  mkdirSync(locks, { recursive: true })
  const lock = join(locks, 'workspace.lock')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lock)
      break
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const started = lockStarted(lock)
      if (started !== undefined && Date.now() / 1000 - started > LOCK_STALE_SECONDS) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new PublishRefusalError(
          `another capability operation is running in this workspace (lock: ${lock}); `
          + 'wait for it or remove the lock if no other session is active',
        )
      }
      sleepSync(100)
    }
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, purpose, started: Date.now() / 1000,
    }))
  }
  catch {
    // The directory is the lock; the owner file is diagnostic only.
  }
  return () => {
    try {
      rmSync(lock, { recursive: true, force: true })
    }
    catch {
      // A stale lock is reclaimed by the age check on the next operation.
    }
  }
}

function zipDirectory(directory: string): string {
  const zipPath = `${directory}.zip`
  rmSync(zipPath, { force: true })
  const parent = dirname(directory)
  const name = basename(directory)
  const result = process.platform === 'win32'
    ? spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
      ['-a', '-cf', zipPath, '-C', parent, name], { stdio: 'inherit' })
    : spawnSync('zip', ['-r', zipPath, name], { cwd: parent, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`zipping ${directory} failed (${String(result.status)})`)
  return zipPath
}

/**
 * Build the portable folder.
 *
 * The layout is the bridge's own contract rather than a new one: `python/`
 * holds `bridge.py` and `python/vendor`, so `bridge.py`'s `PACKAGE_ROOT` is the
 * app root and its packaged workflow root is `<app>/workflows`.  The host sets
 * `IAM_PYTHON_PACKAGE_DIR` and `IAX_PLATFORM_ROOT` from the same folder.
 */
export function publish(options: PublishOptions): PublishResult {
  const workspace = dirname(dirname(resolve(options.workflowsRoot)))
  const release = acquireWorkspaceLock(workspace, 'publish', options.lockTimeoutMs)
  try {
    return publishLocked(options, workspace)
  }
  finally {
    release()
  }
}

function publishLocked(options: PublishOptions, workspace: string): PublishResult {
  const executableName = baseExecutableName(options.base)
  const executablePath = join(options.nativeDirectory, executableName)
  requireFile(executablePath, 'the base executable')
  // The other viewer travels too: a run whose result is the other domain's
  // document opens with the other program, and it must be beside this one.
  const otherBase = options.base === 'mining' ? 'drawing' : 'mining'
  const otherExecutableName = baseExecutableName(otherBase)
  const otherExecutablePath = join(options.nativeDirectory, otherExecutableName)
  requireFile(otherExecutablePath, `the ${otherBase} viewer`)
  requireFile(options.bridgePath, 'bridge.py')
  requireFile(join(options.algorithmsRoot, 'iam_algorithms', '__init__.py'), 'the iam_algorithms package')
  requireFile(join(options.iamRoot, 'iam', '__init__.py'), 'the iam package')

  const layout = pythonLayout(options.pythonDirectory)
  if (layout === undefined) {
    throw new PublishUnavailableError(
      `the Python runtime has no interpreter: ${options.pythonDirectory} `
      + '(expected python.exe, bin/python.exe, bin/python3 or bin/python3.exe)',
    )
  }

  const functions = resolveAppFunctions(options.functions)
  const sources = readWorkflowSources(
    options.workflowsRoot,
    options.workflowNames,
    functions.length > 0 || options.workflowNames !== undefined,
  )
  const collision = functions.find(spec => sources.some(source => source.name === spec.id))
  if (collision !== undefined) {
    throw new PublishRefusalError(
      `the app function "${collision.id}" and a published workflow have the same name; `
      + 'rename the workflow or leave the function out',
    )
  }
  if (sources.length === 0 && functions.length === 0) {
    throw new PublishRefusalError(
      'nothing was selected: pass at least one workflow or app function',
    )
  }
  // `workspace` is <workspace> for the tool's <workspace>/.iax/workflows root;
  // the lock lives beside it at <workspace>/.iax/specs/<name>.lock.json.
  const output = resolve(options.outputDirectory)
  refuseWorkflowRoot(output, options.workflowsRoot)
  if (existsSync(output)) {
    if (options.force !== true && readdirSync(output).length > 0) {
      throw new PublishRefusalError(`the output directory is not empty: ${output} (pass force to replace it)`)
    }
  }

  // BUILDING IS NOT PUBLISHING.  The folder is assembled beside its target and
  // renamed into place only after every copy succeeded; a failure half way
  // leaves the previous app exactly as it was.  The staging directory shares
  // the target's parent so the rename stays on one filesystem (and on Windows
  // the old target is moved aside first, because rename does not replace).
  mkdirSync(dirname(output), { recursive: true })
  const staging = mkdtempSync(join(dirname(output), `.${basename(output)}.publish-`))
  try {
    const build = staging
    cpSync(executablePath, join(build, executableName))
    cpSync(otherExecutablePath, join(build, otherExecutableName))
    // An app function runs a native tool that must travel with it: the base
    // executable already looks beside itself for the importers, and the render
    // function does the same.
    for (const spec of functions) {
      for (const stem of spec.executables) {
        const executable = toolExecutableName(stem)
        const toolPath = join(options.nativeDirectory, executable)
        requireFile(toolPath, `the ${spec.id} tool (${executable})`)
        cpSync(toolPath, join(build, executable))
      }
    }
    for (const entry of readdirSync(options.nativeDirectory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.dll')) {
        cpSync(join(options.nativeDirectory, entry.name), join(build, entry.name))
      }
    }
    if (options.fontsDirectory !== undefined && existsSync(options.fontsDirectory)) {
      copyDirectory(options.fontsDirectory, join(build, 'Fonts'))
    }
    if (options.resourceDirectory !== undefined && existsSync(options.resourceDirectory)) {
      copyDirectory(options.resourceDirectory, join(build, 'resource'))
    }

    mkdirSync(join(build, 'workflows'), { recursive: true })
    for (const source of sources) {
      const destination = join(build, 'workflows', source.name)
      copyDirectory(source.directory, destination)
      // The lock lives outside the workflow directory; carry it so a field
      // reader can see the catalog/algorithm/ABI/schema versions it was frozen
      // with, even though the runtime verifies the manifest and entry hashes.
      const lock = join(workspace, '.iax', 'specs', `${source.name}.lock.json`)
      if (existsSync(lock)) cpSync(lock, join(destination, 'lock.json'))
    }
    const functionSources = functions.map(spec => materializeAppFunction(spec, build))
    const publishedSources = [...sources, ...functionSources]

    mkdirSync(join(build, 'python', 'vendor'), { recursive: true })
    cpSync(options.bridgePath, join(build, 'python', 'bridge.py'))
    copyDirectory(join(options.algorithmsRoot, 'iam_algorithms'),
      join(build, 'python', 'vendor', 'iam_algorithms'))
    copyDirectory(join(options.iamRoot, 'iam'), join(build, 'python', 'vendor', 'iam'))
    copyDirectory(options.pythonDirectory, join(build, 'python-runtime'))
    mkdirSync(join(build, 'workspace'), { recursive: true })

    const python = ['python-runtime', ...layout].join('/')
    const config = buildAppConfig(publishedSources, {
      base: options.base,
      python,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.tabLabel === undefined ? {} : { tabLabel: options.tabLabel }),
      ...(options.groupLabel === undefined ? {} : { groupLabel: options.groupLabel }),
    })
    writeFileSync(join(build, 'iam-app.json'), `${JSON.stringify(config, null, 2)}\n`)

    const receipt = {
      base: options.base,
      executable: executableName,
      createdAt: new Date().toISOString(),
      python,
      workflows: publishedSources.map(source => ({
        name: source.name,
        title: source.title,
        version: source.version,
        manifestSha256: sha256(join(source.directory, 'manifest.json')),
        entrySha256: sha256(join(source.directory, source.entry)),
        ...(source.acceptanceEvidence === undefined
          ? {}
          : { acceptanceEvidence: source.acceptanceEvidence }),
      })),
    }
    writeFileSync(join(build, 'publish.json'), `${JSON.stringify(receipt, null, 2)}\n`)

    replaceOutput(staging, output)
  }
  catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }

  const configPath = join(output, 'iam-app.json')
  const zipPath = options.zip === true ? zipDirectory(output) : undefined
  return {
    outputDirectory: output,
    configPath,
    workflows: sources,
    ...(functions.length === 0 ? {} : { functions: functions.map(spec => spec.id) }),
    ...(zipPath === undefined ? {} : { zipPath }),
  }
}

/** The platform's native build directory name, the one `build.ps1`/`build.sh` writes. */
function platformDirectory(): string | undefined {
  const names: Record<string, string> = { win32: 'win-native', linux: 'linux-native', darwin: 'macos-native' }
  return names[process.platform]
}

/**
 * A portable Python root, from a directory or an interpreter path.
 *
 * The interpreter may sit at the root or under `bin/`, which is the layout of
 * both the MSYS2 prefix the bindings are built with and the staged runtime the
 * Desktop ships; an interpreter path answers the directory that carries its
 * `lib/`. A bare name such as `python` runs the bridge in-process but is not a
 * runtime a published app can carry, so it answers undefined rather than
 * publishing a folder that cannot start.
 */
function portablePython(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value === undefined || value === '' || !isAbsolute(value)) continue
    for (const root of [value, dirname(value), dirname(dirname(value))]) {
      // A `bin` directory is the interpreter's home, not the runtime root:
      // copying it alone would leave the stdlib behind.
      if (basename(root).toLowerCase() === 'bin') continue
      if (pythonLayout(root) !== undefined) return root
    }
  }
  return undefined
}

/**
 * Where publishing copies from on this deployment.
 *
 * The packaged Desktop names everything through environment variables; a
 * checkout falls back to the sibling IAX build.  A row's `config:` wins over
 * both, so a deployment can point at another tree without editing this file.
 */
export function resolvePublishSources(
  environment: NodeJS.ProcessEnv = process.env,
  config: PublishConfig = {},
): PublishSources {
  const platform = platformDirectory()
  if (platform === undefined) {
    throw new PublishUnavailableError(`publishing a native app is not supported on ${process.platform}`)
  }
  const iax = environment.IAX_ROOT ?? environment.IAX_PLATFORM_ROOT
    ?? resolve(packageRoot, '..', '..', '..', '..', 'IAX')
  const bridgePath = config.bridge ?? environment.IAM_BRIDGE_SCRIPT
    ?? join(packageRoot, '..', 'algorithm-bridge', 'python', 'bridge.py')
  const vendor = join(dirname(bridgePath), 'vendor')
  const nativeDirectory = config.nativeDir ?? environment.IAM_NATIVE_DIR
    ?? join(iax, 'build', 'exe', platform)
  const pythonDirectory = portablePython(
    config.python,
    environment.IAX_APP_PYTHON_DIR,
    environment.IAM_BRIDGE_PYTHON,
  )
  if (pythonDirectory === undefined) {
    throw new PublishUnavailableError(
      'publishing bundles a portable Python runtime, and none is configured; '
      + 'set IAX_APP_PYTHON_DIR or IAM_BRIDGE_PYTHON to a runtime directory (or an interpreter inside one), '
      + 'or give the publisher row config.python',
    )
  }
  return {
    nativeDirectory,
    pythonDirectory,
    bridgePath,
    algorithmsRoot: config.algorithms ?? environment.IAM_PYTHON_PACKAGE_DIR
      ?? (existsSync(join(vendor, 'iam_algorithms')) ? vendor : join(iax, 'build', 'CMakePlatforms', platform, 'IAM', 'Host', 'Python')),
    iamRoot: config.iam ?? environment.IAM_MINING_PYTHON_DIR
      ?? (existsSync(join(vendor, 'iam')) ? vendor : join(iax, 'Mining', 'Host', 'python')),
    fontsDirectory: config.fonts ?? environment.IAM_FONTS_DIR ?? environment.ACAD ?? join(iax, 'Fonts'),
    resourceDirectory: config.resource ?? environment.IAX_RESOURCE
      ?? (existsSync(join(nativeDirectory, 'resource')) ? join(nativeDirectory, 'resource') : join(iax, 'resource')),
  }
}

/** Names the tool may not replace or delete, even with force. */
const PROTECTED_OUTPUTS = new Set(['.iax', '.agents'])

/**
 * Resolve a publish target inside a workspace.
 *
 * The tool writes hundreds of megabytes and can replace a directory, so the
 * target is confined to the session workspace the same way the forge confines
 * a validate path, and the directories that hold the user's own data are never
 * themselves replaceable.  The nearest existing ancestor is resolved through
 * symlinks, so a link cannot walk the target out.
 */
export function resolveWorkspaceOutput(workspace: string, target: string): string {
  const root = realpathSync(workspace)
  let resolved = resolve(root, target)
  const missing: string[] = []
  while (!existsSync(resolved)) {
    missing.unshift(basename(resolved))
    const parent = dirname(resolved)
    if (parent === resolved) break
    resolved = parent
  }
  const real = resolve(realpathSync(resolved), ...missing)
  const inside = relative(root, real)
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new PublishRefusalError(`the output escapes the workspace: ${real} is outside ${root}`)
  }
  if (inside === '') throw new PublishRefusalError('the output cannot be the workspace itself')
  const first = inside.split(sep)[0] ?? ''
  if (first === '.git' || PROTECTED_OUTPUTS.has(first)) {
    throw new PublishRefusalError(`the output cannot replace ${inside}; choose a directory beside it`)
  }
  return real
}
