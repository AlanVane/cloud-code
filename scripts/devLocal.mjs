#!/usr/bin/env node
// Local dev launcher. Reads optional host bind mounts from
// mounts/.dev.mounts.json, routes local Docker API calls through a proxy that
// injects them into the project container, then runs `wrangler dev`.

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startDockerMountProxy } from './dockerMountProxy.mjs'

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_FILE = join(PROJECT_ROOT, 'mounts', '.dev.mounts.json')
const DEFAULT_IMAGE_PREFIX = 'cloudflare-dev/agentcontainer:'

function isOverlappingTarget(left, right) {
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  )
}

function expandHome(value) {
  if (value === '~') {
    return homedir()
  }
  if (value.startsWith('~/')) {
    return join(homedir(), value.slice(2))
  }
  return value
}

function normalizeTarget(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new Error(`Mount Target must be an absolute path: ${String(value)}`)
  }
  const normalized = posix.normalize(value).replace(/\/+$/, '') || '/'
  if (normalized === '/') {
    throw new Error('Mount Target must not be the container root')
  }
  return normalized
}

function loadMounts() {
  let configStat
  try {
    configStat = lstatSync(CONFIG_FILE)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return []
    }
    throw error
  }

  if (configStat.isSymbolicLink() && !existsSync(CONFIG_FILE)) {
    throw new Error(`Mount config symlink is broken: ${CONFIG_FILE}`)
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch (error) {
    throw new Error(
      `Failed to read mount config ${CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.mounts)) {
    throw new Error(`Mount config ${CONFIG_FILE} must contain a "mounts" array`)
  }

  const mounts = []
  for (const [index, entry] of parsed.mounts.entries()) {
    const label = `mounts[${index}]`
    if (!entry || typeof entry !== 'object') {
      throw new Error(`${label} must be an object`)
    }
    if (entry.Type !== 'bind') {
      throw new Error(`${label}.Type must be "bind"`)
    }
    if (typeof entry.Source !== 'string' || entry.Source.length === 0) {
      throw new Error(`${label}.Source must be a non-empty string`)
    }
    if (typeof entry.Target !== 'string' || entry.Target.length === 0) {
      throw new Error(`${label}.Target must be a non-empty string`)
    }

    const expandedSource = expandHome(entry.Source)
    if (!isAbsolute(expandedSource)) {
      throw new Error(
        `${label}.Source must be absolute or start with "~/": ${entry.Source}`,
      )
    }
    let sourceStat
    try {
      sourceStat = statSync(expandedSource)
    } catch (error) {
      throw new Error(
        `${label}.Source does not exist: ${expandedSource} (${error instanceof Error ? error.message : String(error)})`,
      )
    }
    if (!sourceStat.isDirectory()) {
      throw new Error(`${label}.Source must be a directory: ${expandedSource}`)
    }

    const source = realpathSync(expandedSource)
    const target = normalizeTarget(entry.Target)
    const readOnly = entry.ReadOnly === undefined ? true : entry.ReadOnly
    if (typeof readOnly !== 'boolean') {
      throw new Error(`${label}.ReadOnly must be a boolean`)
    }

    for (const existing of mounts) {
      if (isOverlappingTarget(existing.Target, target)) {
        throw new Error(
          `${label}.Target overlaps another mount: ${existing.Target} and ${target}`,
        )
      }
    }

    mounts.push({
      Type: 'bind',
      Source: source,
      Target: target,
      ReadOnly: readOnly,
    })
  }

  return mounts
}

function resolveDockerSocketPath() {
  const dockerBin = process.env.WRANGLER_DOCKER_BIN ?? 'docker'
  let dockerHost = process.env.WRANGLER_DOCKER_HOST ?? process.env.DOCKER_HOST

  if (!dockerHost) {
    const result = spawnSync(dockerBin, ['context', 'ls', '--format', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    if (result.status === 0) {
      for (const line of result.stdout.trim().split('\n')) {
        if (!line) {
          continue
        }
        try {
          const context = JSON.parse(line)
          if (context.Current && context.DockerEndpoint) {
            dockerHost = context.DockerEndpoint
            break
          }
        } catch {
          // Ignore non-JSON lines from older Docker versions.
        }
      }
    }
  }

  if (!dockerHost) {
    dockerHost =
      process.platform === 'win32'
        ? '//./pipe/docker_engine'
        : 'unix:///var/run/docker.sock'
  }

  if (!dockerHost.startsWith('unix://')) {
    throw new Error(
      `Local container mounts require a Unix Docker socket, got: ${dockerHost}`,
    )
  }

  const socketPath = dockerHost.slice('unix://'.length)
  if (!existsSync(socketPath)) {
    throw new Error(`Docker socket not found: ${socketPath}`)
  }

  return socketPath
}

function chooseProxySocketPath() {
  const preferred = join(PROJECT_ROOT, '.wrangler', 'docker-mount-proxy.sock')
  if (Buffer.byteLength(preferred) < 100) {
    return preferred
  }
  return join(tmpdir(), `cloud-code-mount-${process.pid}.sock`)
}

function runWrangler(extraEnv, onExit) {
  const child = spawn(
    'pnpm',
    ['exec', 'wrangler', 'dev', ...process.argv.slice(2)],
    {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv },
    },
  )

  let exitHandled = false
  const finish = (code, signal) => {
    if (exitHandled) {
      return
    }
    exitHandled = true
    onExit?.()
    if (signal) {
      const signalCode =
        signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1
      process.exit(signalCode)
    }
    process.exit(code ?? 1)
  }

  child.on('exit', finish)
  child.on('error', (error) => {
    console.error(`[mount] Failed to start wrangler dev: ${error.message}`)
    finish(1)
  })

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (!child.killed) {
        child.kill(signal)
      }
    })
  }
}

async function main() {
  let mounts
  try {
    mounts = loadMounts()
  } catch (error) {
    console.error(
      `[mount] ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }

  if (mounts.length === 0) {
    runWrangler({})
    return
  }

  let dockerSocketPath
  let socketPath
  let server
  try {
    dockerSocketPath = resolveDockerSocketPath()
    socketPath = chooseProxySocketPath()
    mkdirSync(dirname(socketPath), { recursive: true })

    console.log(`[mount] Config: ${CONFIG_FILE}`)
    for (const mount of mounts) {
      console.log(
        `[mount] Bind ${mount.Source} -> ${mount.Target}${mount.ReadOnly ? ' (ro)' : ' (rw)'}`,
      )
    }

    server = await startDockerMountProxy({
      socketPath,
      dockerSocketPath,
      mounts,
      imagePrefixes: [
        process.env.DOCKER_MOUNT_IMAGE_PREFIX ?? DEFAULT_IMAGE_PREFIX,
      ],
    })
  } catch (error) {
    console.error(
      `[mount] ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }

  const proxyUrl = `unix://${socketPath}`
  console.log(`[mount] Docker proxy ${proxyUrl} -> unix://${dockerSocketPath}`)

  let cleaned = false
  const cleanup = () => {
    if (cleaned) {
      return
    }
    cleaned = true
    server?.close()
    try {
      if (existsSync(socketPath)) {
        unlinkSync(socketPath)
      }
    } catch {
      // Ignore cleanup failures on exit.
    }
  }

  runWrangler(
    { DOCKER_HOST: proxyUrl, WRANGLER_DOCKER_HOST: proxyUrl },
    cleanup,
  )
}

main()
