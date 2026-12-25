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

test('PostgreSQL predictions keep their score after an app restart', { skip: !databaseUrl }, async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-postgres-test-'))
  const testId = randomUUID()
  const email = `persistence-${testId}@krikbuzz.test`
  const adminEmail = `persistence-admin-${testId}@krikbuzz.test`
  const adminPassword = 'PersistentAdminPassword2026!'
  const password = 'PersistentTestPassword2026!'
  const database = new Pool({ connectionString: databaseUrl })
  let apiProcess
  let stderr = ''
  let databaseReady = false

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
        SIMULATOR_INTERVAL_MS: '60000',
        DATABASE_URL: databaseUrl,
        JWT_SECRET: 'postgres-auth-test-secret',
        ADMIN_EMAIL: adminEmail,
        ADMIN_PASSWORD: adminPassword,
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
        if (response.ok) {
          databaseReady = true
          return { port }
        }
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
    const signup = await signupResponse.json()
    const chatResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/matches/demo/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${signup.token}` },
      body: JSON.stringify({ text: 'This cheer should survive a restart.' }),
    })
    assert.equal(chatResponse.status, 201)
    const match = (await (await fetch(`http://127.0.0.1:${firstRun.port}/api/matches`)).json())[0]
    const predictionResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${signup.token}` },
      body: JSON.stringify({ innings: match.innings, over: match.currentOver, bucket: '6-10' }),
    })
    assert.equal(predictionResponse.status, 201)

    const adminLoginResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    })
    const adminLogin = await adminLoginResponse.json()
    assert.equal(adminLoginResponse.status, 200)
    const adminHeaders = { authorization: `Bearer ${adminLogin.token}` }
    let currentMatch = match
    while (currentMatch.innings === match.innings && currentMatch.legalBalls < 6) {
      const ballResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: adminHeaders,
      })
      assert.equal(ballResponse.status, 202)
      currentMatch = (await (await fetch(`http://127.0.0.1:${firstRun.port}/api/matches`)).json())[0]
    }
    assert.equal(currentMatch.legalBalls, 6)
    const scoredResponse = await fetch(`http://127.0.0.1:${firstRun.port}/api/matches/demo/predictions/mine`, {
      headers: { authorization: `Bearer ${signup.token}` },
    })
    const scored = await scoredResponse.json()
    assert.equal(scored.scoredCount, 1)
    assert.equal(scored.predictions[0].status, 'scored')
    const scoredPoints = scored.predictions[0].points
    assert.ok([0, 3, 10].includes(scoredPoints))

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
    const restartedMatch = (await (await fetch(`http://127.0.0.1:${secondRun.port}/api/matches`)).json())[0]
    assert.equal(restartedMatch.matchNumber, match.matchNumber + 1)
    const historyResponse = await fetch(`http://127.0.0.1:${secondRun.port}/api/matches/demo/predictions/mine`, {
      headers: { authorization: `Bearer ${login.token}` },
    })
    const history = await historyResponse.json()
    assert.equal(history.totalPoints, scoredPoints)
    assert.equal(history.scoredCount, 1)
    assert.equal(history.predictions[0].matchNumber, match.matchNumber)
    assert.equal(history.predictions[0].status, 'scored')
    const leaderboardResponse = await fetch(`http://127.0.0.1:${secondRun.port}/api/matches/demo/leaderboard`)
    const leaderboard = await leaderboardResponse.json()
    const returningFan = leaderboard.leaderboard.find((entry) => entry.userId === login.user.id)
    assert.equal(returningFan.points, scoredPoints)
    const chatHistoryResponse = await fetch(`http://127.0.0.1:${secondRun.port}/api/matches/demo/chat`)
    const chatHistory = await chatHistoryResponse.json()
    assert.ok(chatHistory.messages.some((message) => message.userId === login.user.id && message.text === 'This cheer should survive a restart.'))
  } finally {
    await stopServer()
    if (databaseReady) {
      await database.query(`
        DELETE FROM krikbuzz_predictions
        WHERE user_id IN (
          SELECT id FROM krikbuzz_users WHERE email = ANY($1::text[])
        )
      `, [[email, adminEmail]])
      await database.query(`
        DELETE FROM krikbuzz_chat_messages
        WHERE user_id IN (
          SELECT id FROM krikbuzz_users WHERE email = ANY($1::text[])
        )
      `, [[email, adminEmail]])
      await database.query('DELETE FROM krikbuzz_users WHERE email = ANY($1::text[])', [[email, adminEmail]])
    }
    await database.end()
    fs.rmSync(dataDirectory, { recursive: true, force: true })
  }
})
