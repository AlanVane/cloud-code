// Local Docker API proxy that injects configured bind mounts into the
// project's dev container. Used only by scripts/devLocal.mjs.

import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_CREATE_BODY_BYTES = 1024 * 1024

function isContainerCreate(req) {
  if (req.method !== 'POST' || typeof req.url !== 'string') {
    return false
  }
  const pathname = req.url.split('?', 1)[0]
  return pathname.endsWith('/containers/create')
}

function matchesImage(image, imagePrefixes) {
  return (
    typeof image === 'string' &&
    imagePrefixes.some((prefix) => image.startsWith(prefix))
  )
}

function injectMounts(createBody, options) {
  const { mounts, imagePrefixes, log } = options
  let data
  try {
    data = JSON.parse(createBody.toString('utf8'))
  } catch (error) {
    log(
      `[mount] Failed to parse container create request: ${error instanceof Error ? error.message : String(error)}`,
    )
    return createBody
  }

  if (!matchesImage(data?.Image, imagePrefixes)) {
    return createBody
  }

  const hostConfig =
    data.HostConfig && typeof data.HostConfig === 'object'
      ? data.HostConfig
      : (data.HostConfig = {})
  const existingMounts = Array.isArray(hostConfig.Mounts)
    ? hostConfig.Mounts
    : (hostConfig.Mounts = [])

  let injected = false
  for (const mount of mounts) {
    if (existingMounts.some((entry) => entry?.Target === mount.Target)) {
      continue
    }
    existingMounts.push({ ...mount })
    injected = true
    log(
      `[mount] Injected bind ${mount.Source} -> ${mount.Target}${mount.ReadOnly ? ' (ro)' : ' (rw)'}`,
    )
  }

  return injected ? Buffer.from(JSON.stringify(data)) : createBody
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0

    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_CREATE_BODY_BYTES) {
        reject(new Error('Container create request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
    req.on('aborted', () =>
      reject(new Error('Client aborted container create request')),
    )
  })
}

function forwardError(res, error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!res.headersSent) {
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message }))
  } else {
    res.destroy()
  }
}

export async function startDockerMountProxy(options) {
  const {
    socketPath,
    dockerSocketPath,
    mounts,
    imagePrefixes,
    log = console.log,
  } = options

  mkdirSync(dirname(socketPath), { recursive: true })
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error
      }
    }
  }

  const server = createServer((req, res) => {
    if (!isContainerCreate(req)) {
      const headers = { ...req.headers }
      delete headers.expect
      const upstream = httpRequest(
        {
          socketPath: dockerSocketPath,
          method: req.method,
          path: req.url,
          headers,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        },
      )
      upstream.on('error', (error) => forwardError(res, error))
      req.on('error', () => upstream.destroy())
      req.pipe(upstream)
      return
    }

    readBody(req)
      .then((body) => {
        const nextBody = injectMounts(body, {
          mounts,
          imagePrefixes,
          log,
        })
        const headers = {
          ...req.headers,
          'content-length': String(nextBody.length),
        }
        delete headers['transfer-encoding']
        delete headers.expect

        const upstream = httpRequest(
          {
            socketPath: dockerSocketPath,
            method: req.method,
            path: req.url,
            headers,
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
            upstreamRes.pipe(res)
          },
        )
        upstream.on('error', (error) => forwardError(res, error))
        upstream.end(nextBody)
      })
      .catch((error) => forwardError(res, error))
  })

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = connect(dockerSocketPath)
    const lines = []
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    }
    const requestHead = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${lines.join('\r\n')}\r\n\r\n`

    upstream.once('connect', () => {
      upstream.write(requestHead)
      if (head.length > 0) {
        upstream.write(head)
      }
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
    upstream.on('close', () => clientSocket.destroy())
    clientSocket.on('close', () => upstream.destroy())
  })

  server.on('clientError', (_error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.removeListener('error', reject)
      try {
        chmodSync(socketPath, 0o600)
      } catch {
        // Best effort only; the current user owns the socket directory.
      }
      resolve()
    })
  })

  return server
}
