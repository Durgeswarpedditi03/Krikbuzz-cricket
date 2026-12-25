import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import WebSocket from 'ws'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-api-test-'))
const adminEmail = 'test-admin@krikbuzz.test'
const adminPassword = 'Matchday2026!'
let port
let apiProcess
let stderr = ''

async function reservePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port: availablePort } = socket.address()
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()))
  return availablePort
}

async function waitForApi() {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (apiProcess.exitCode !== null) throw new Error(`API exited early: ${stderr}`)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (response.ok) return
    } catch {
      await delay(100)
    }
  }
  throw new Error(`API did not become ready: ${stderr}`)
}

async function request(route, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, options)
  return { response, body: await response.json() }
}

after(async () => {
  if (apiProcess && apiProcess.exitCode === null) {
    apiProcess.kill()
    await Promise.race([once(apiProcess, 'exit'), delay(3000)])
  }
  fs.rmSync(dataDirectory, { recursive: true, force: true })
})

test('API contract, roles, chat limits, ball replay, and WebSocket sequence', async () => {
  port = await reservePort()
  const environment = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDirectory,
    NODE_ENV: 'test',
    JWT_SECRET: 'api-contract-test-secret',
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
  }
  delete environment.DATABASE_URL
  delete environment.GEMINI_API_KEY
  apiProcess = spawn(process.execPath, ['server/index.js'], { cwd: projectRoot, env: environment, stdio: ['ignore', 'ignore', 'pipe'] })
  apiProcess.stderr.setEncoding('utf8')
  apiProcess.stderr.on('data', (chunk) => { stderr += chunk })
  await waitForApi()

  const health = await request('/api/health')
  assert.deepEqual(health.body, { status: 'ok' })

  if (fs.existsSync(path.join(projectRoot, 'dist', 'index.html'))) {
    const frontend = await fetch(`http://127.0.0.1:${port}/`)
    assert.match(frontend.headers.get('cache-control'), /no-store/)

    const missingAsset = await fetch(`http://127.0.0.1:${port}/assets/missing-build-file.js`)
    assert.equal(missingAsset.status, 404)
    assert.doesNotMatch(missingAsset.headers.get('content-type'), /text\/html/)
  }

  const signup = await request('/api/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'fan@example.test', password: 'Matchday2026!', name: 'Test Fan' }),
  })
  assert.equal(signup.response.status, 201)
  assert.equal(signup.body.user.role, 'fan')
  const fanToken = signup.body.token
  const fanLogin = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'fan@example.test', password: 'Matchday2026!' }),
  })
  assert.equal(fanLogin.body.user.id, signup.body.user.id)

  const openingPrediction = await request('/api/matches/demo/predictions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
  })
  assert.equal(openingPrediction.response.status, 201)
  const pendingHistory = await request('/api/matches/demo/predictions/mine', {
    headers: { authorization: `Bearer ${fanToken}` },
  })
  assert.equal(pendingHistory.body.pendingCount, 1)
  assert.equal(pendingHistory.body.predictions[0].status, 'pending')
  const pendingLeaderboard = await request('/api/matches/demo/leaderboard')
  assert.deepEqual(pendingLeaderboard.body.leaderboard[0], {
    rank: 1,
    userId: signup.body.user.id,
    name: 'Test Fan',
    points: 0,
    predictions: 0,
    pendingPredictions: 1,
  })

  const deniedSimulation = await request('/api/matches/demo/simulate', {
    method: 'POST',
    headers: { authorization: `Bearer ${fanToken}` },
  })
  assert.equal(deniedSimulation.response.status, 403)

  const blockedMessage = await request('/api/matches/demo/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ text: 'You are a shit person' }),
  })
  assert.equal(blockedMessage.response.status, 422)

  for (let index = 0; index < 5; index += 1) {
    const sent = await request('/api/matches/demo/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: `Cheering for the team ${index}` }),
    })
    assert.equal(sent.response.status, 201)
  }
  const rateLimited = await request('/api/matches/demo/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ text: 'One too many' }),
  })
  assert.equal(rateLimited.response.status, 429)
  const chatHistory = await request('/api/matches/demo/chat')
  assert.equal(chatHistory.body.messages.length, 5)
  assert.equal(chatHistory.body.messages[0].text, 'Cheering for the team 0')

  const adminLogin = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  })
  assert.equal(adminLogin.body.user.role, 'admin')
  const adminHeaders = { authorization: `Bearer ${adminLogin.body.token}` }
  const simulated = await request('/api/matches/demo/simulate', { method: 'POST', headers: adminHeaders })
  assert.equal(simulated.response.status, 202)

  const ask = (question) => request('/api/matches/demo/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question }),
  })
  const batting = await ask(`How did ${simulated.body.ball.batter} bat?`)
  assert.match(batting.body.answer, new RegExp(simulated.body.ball.batter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(batting.body.answer, /runs off \d+ balls/)
  const bowling = await ask(`How did ${simulated.body.ball.bowler} bowl?`)
  assert.match(bowling.body.answer, new RegExp(simulated.body.ball.bowler.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(bowling.body.answer, /overs, \d+ runs/)
  const scorecard = await ask('Show the full scorecard')
  assert.match(scorecard.body.answer, /Batting:/)
  assert.match(scorecard.body.answer, /Bowling:/)
  const extras = await ask('How many boundaries and extras?')
  assert.match(extras.body.answer, /boundaries: \d+ fours? and \d+ six(?:es)?/)
  assert.match(extras.body.answer, /Extras: \d+ runs?/)
  const indiaRoster = await ask('Who are the players who are playing for India?')
  assert.match(indiaRoster.body.answer, /India \(IND\)/)
  assert.match(indiaRoster.body.answer, /Demo playing XI:.*Abhishek Sharma/)
  assert.doesNotMatch(indiaRoster.body.answer, /Australia \(AUS\)/)
  const coaches = await ask('Who are the coaches?')
  assert.match(coaches.body.answer, /Gautam Gambhir/)
  assert.match(coaches.body.answer, /Andrew McDonald/)
  const playerStatus = await ask('Is Virat Kohli playing?')
  assert.match(playerStatus.body.answer, /Virat Kohli is listed in India's demo playing XI/)

  const match = (await request('/api/matches')).body[0]
  const lockedPrediction = await request('/api/matches/demo/predictions', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ innings: match.innings, over: Math.floor(match.legalBalls / 6) + 1, bucket: '0-5' }),
  })
  assert.equal(lockedPrediction.response.status, 409)

  const replay = await request('/api/matches/demo/balls?since=0')
  assert.ok(replay.body.balls.length > 0)
  assert.ok(replay.body.balls.every((ball, index, balls) => index === 0 || balls[index - 1].seq < ball.seq))
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`)
  const replayed = []
  const expectedCount = replay.body.balls.length
  await once(socket, 'open')
  await Promise.race([
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket replay timed out')), 4000)
      socket.on('message', (data) => {
        replayed.push(JSON.parse(data.toString()))
        if (replayed.length >= expectedCount) {
          clearTimeout(timer)
          resolve()
        }
      })
      socket.once('error', reject)
    }),
  ]).catch((error) => {
    socket.close()
    throw error
  })
  socket.close()
  assert.deepEqual(replayed.slice(0, expectedCount).map((ball) => ball.seq), replay.body.balls.map((ball) => ball.seq))

  const groundedAnswer = await request('/api/matches/demo/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'What is the current score?' }),
  })
  assert.match(groundedAnswer.body.answer, /are \d+\/\d+ after \d+\.\d+ overs/)

  let completedMatch
  let leaderboardUpdateBroadcast = false
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const matches = await request('/api/matches')
    if (matches.body[0].status === 'completed') {
      completedMatch = matches.body[0]
      break
    }
    const nextBall = await request('/api/matches/demo/simulate', { method: 'POST', headers: adminHeaders })
    assert.equal(nextBall.response.status, 202)
    leaderboardUpdateBroadcast ||= nextBall.body.ball.leaderboardChanged === true
  }
  assert.ok(completedMatch, 'the demo match should complete within two T20 innings')
  assert.ok(leaderboardUpdateBroadcast, 'a ball that scores a prediction should signal a leaderboard update')
  assert.equal(completedMatch.inningsCount, 2)
  assert.ok(completedMatch.winner)
  assert.match(completedMatch.result, /won/)
  const completedStore = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'store.json'), 'utf8'))
  assert.ok(completedStore.match.innings.every((innings) => innings.runs < 300))
  const scoredLeaderboard = await request('/api/matches/demo/leaderboard')
  assert.equal(scoredLeaderboard.body.leaderboard[0].pendingPredictions, 0)
  assert.equal(scoredLeaderboard.body.leaderboard[0].predictions, 1)
  const scoredHistory = await request('/api/matches/demo/predictions/mine', {
    headers: { authorization: `Bearer ${fanToken}` },
  })
  assert.equal(scoredHistory.body.scoredCount, 1)
  assert.equal(scoredHistory.body.pendingCount, 0)
  assert.equal(scoredHistory.body.totalPoints, scoredLeaderboard.body.leaderboard[0].points)
  assert.equal(scoredHistory.body.predictions[0].status, 'scored')
  assert.ok([0, 3, 10].includes(scoredHistory.body.predictions[0].points))

  let nextMatch
  const restartDeadline = Date.now() + 15000
  while (Date.now() < restartDeadline) {
    const matches = await request('/api/matches')
    if (matches.body[0].matchNumber > completedMatch.matchNumber) {
      nextMatch = matches.body[0]
      break
    }
    await delay(250)
  }
  assert.ok(nextMatch, 'the next demo match should start after the result break')
  assert.equal(nextMatch.matchNumber, completedMatch.matchNumber + 1)
  assert.equal(nextMatch.status, 'live')
  assert.equal(nextMatch.innings, 1)
  assert.equal(nextMatch.inningsCount, 1)
  assert.equal(nextMatch.battingTeam, 'AUS')
  let nextMatchBalls
  const firstBallDeadline = Date.now() + 4000
  while (Date.now() < firstBallDeadline) {
    nextMatchBalls = await request(`/api/matches/demo/balls?since=${completedMatch.lastSeq}`)
    if (nextMatchBalls.body.balls.length) break
    await delay(250)
  }
  assert.ok(nextMatchBalls.body.balls.length, 'the new match should resume the live ball feed')
  assert.ok(nextMatchBalls.body.balls.every((ball) => ball.matchNumber === nextMatch.matchNumber))
  assert.ok(nextMatchBalls.body.balls.every((ball, index, balls) => index === 0 || balls[index - 1].seq < ball.seq))
  const nextMatchLeaderboard = await request('/api/matches/demo/leaderboard')
  assert.equal(nextMatchLeaderboard.body.leaderboard.length, 1)
  assert.equal(nextMatchLeaderboard.body.leaderboard[0].userId, signup.body.user.id)
  assert.equal(nextMatchLeaderboard.body.leaderboard[0].points, scoredLeaderboard.body.leaderboard[0].points)
  assert.equal((await request('/api/matches/demo/chat')).body.messages.length, 5)
})
