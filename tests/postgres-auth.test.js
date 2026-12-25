import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import { Pool } from 'pg'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const databaseUrl = process.env.TEST_DATABASE_URL

test('PostgreSQL accounts survive an app restart', { skip: !databaseUrl }, async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-postgres-test-'))
  const email = `persistence-${randomUUID()}@krikbuzz.test`
  const password = 'PersistentTestPassword2026!'
  const database = new Pool({ connectionString: databaseUrl })
  let apiProcess
  let stderr = ''
  let userCreated = false

  async function reservePort() {
    const socket = createServer()
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const { port } = socket.address()
    await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()))
    return port
  }

  async function startServer() {
    const port = await reservePort()
    apiProcess = spawn(process.execPath, ['server/index.js'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        DATA_DIR: dataDirectory,
        DATABASE_URL: databaseUrl,
        JWT_SECRET: 'postgres-auth-test-secret',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    apiProcess.stderr.setEncoding('utf8')
    apiProcess.stderr.on('data', (chunk) => { stderr += chunk })

    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (apiProcess.exitCode !== null) throw new Error(`API exited early: ${stderr}`)
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`)
        if (response.ok) return { port }
      } catch {
        await delay(100)
      }
    }
    throw new Error(`API did not become ready: ${stderr}`)
  }

  async function stopServer() {
    if (!apiProcess || apiProcess.exitCode !== null) return
    apiProcess.kill()
    await Promise.race([once(apiProcess, 'exit'), delay(3000)])
  }

  try {
    const firstRun = await startServer()
    const signupResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'Persistence Test' }),
    })
    assert.equal(signupResponse.status, 201)
    userCreated = true
    await stopServer()

    fs.rmSync(dataDirectory, { recursive: true, force: true })
    const secondRun = await startServer()
    const loginResponse = await fetch(`http://127.0.0.1:${secondRun.port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    const login = await loginResponse.json()
    assert.equal(loginResponse.status, 200)
    assert.equal(login.user.email, email)
  } finally {
    await stopServer()
    if (userCreated) await database.query('DELETE FROM krikbuzz_users WHERE email = $1', [email])
    await database.end()
    fs.rmSync(dataDirectory, { recursive: true, force: true })
  }
})
