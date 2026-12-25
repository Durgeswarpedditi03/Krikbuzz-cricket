import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import cors from 'cors'
import express from 'express'
import jwt from 'jsonwebtoken'
import { Pool } from 'pg'
import { WebSocketServer } from 'ws'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const dataDirectory = process.env.DATA_DIR || path.join(dirname, 'data')
const dataPath = path.join(dataDirectory, 'store.json')
const port = Number(process.env.PORT || 4000)
const simulatorIntervalMs = Number(process.env.SIMULATOR_INTERVAL_MS || 3000)
if (!Number.isInteger(simulatorIntervalMs) || simulatorIntervalMs < 1) {
  throw new Error('SIMULATOR_INTERVAL_MS must be a positive integer.')
}
const jwtSecret = process.env.JWT_SECRET || 'local-development-secret-change-me'
const databasePool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : null
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in production.')
}
if (process.env.NODE_ENV === 'production' && !databasePool) {
  throw new Error('DATABASE_URL must be set in production.')
}
databasePool?.on('error', (error) => {
  console.error('PostgreSQL pool error:', error.message)
})
const app = express()
const server = (await import('node:http')).createServer(app)
const sockets = new Set()
const matchBreakMs = 10000

const demoTeams = {
  IND: {
    name: 'India',
    coach: 'Gautam Gambhir',
    playingXI: ['Abhishek Sharma', 'Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Suryakumar Yadav', 'Hardik Pandya', 'Rishabh Pant', 'Ravindra Jadeja', 'Axar Patel', 'Jasprit Bumrah', 'Mohammed Siraj'],
    batters: ['Abhishek Sharma', 'Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Suryakumar Yadav', 'Hardik Pandya', 'Rishabh Pant'],
    bowlers: ['Jasprit Bumrah', 'Mohammed Siraj', 'Ravindra Jadeja', 'Axar Patel', 'Hardik Pandya'],
  },
  AUS: {
    name: 'Australia',
    coach: 'Andrew McDonald',
    playingXI: ['Travis Head', 'David Warner', 'Mitchell Marsh', 'Steve Smith', 'Glenn Maxwell', 'Josh Inglis', 'Marcus Stoinis', 'Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa'],
    batters: ['Travis Head', 'David Warner', 'Mitchell Marsh', 'Steve Smith', 'Glenn Maxwell', 'Josh Inglis', 'Marcus Stoinis'],
    bowlers: ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa', 'Mitchell Marsh'],
  },
}

function newMatch(matchNumber, battingTeam) {
  const bowlingTeam = battingTeam === 'IND' ? 'AUS' : 'IND'
  return {
    id: 'demo',
    instanceId: randomUUID(),
    title: 'The Night Derby',
    venue: 'Wankhede Stadium, Mumbai',
    matchNumber,
    status: 'live',
    teams: demoTeams,
    tossWinner: battingTeam,
    innings: [{ number: 1, battingTeam, bowlingTeam, runs: 0, wickets: 0, legalBalls: 0 }],
    startedOvers: [],
  }
}

const initialStore = () => ({
  users: [],
  balls: [],
  nextBallSeq: 1,
  matchHistory: [],
  predictions: [],
  chat: [],
  match: newMatch(1, 'IND'),
})

fs.mkdirSync(dataDirectory, { recursive: true })
const hasPersistedStore = fs.existsSync(dataPath)
let store = hasPersistedStore ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : initialStore()
if (!store.match || !Array.isArray(store.balls) || !Array.isArray(store.users)) {
  throw new Error('The persisted match store has an invalid shape.')
}
if (!Array.isArray(store.match.innings) || !store.match.innings.length) {
  throw new Error('The persisted match has no innings.')
}

function persist() {
  const temporaryPath = `${dataPath}.tmp`
  fs.writeFileSync(temporaryPath, JSON.stringify(store, null, 2))
  fs.renameSync(temporaryPath, dataPath)
}

let migrated = false
if (!store.match.teams) {
  store.match.teams = demoTeams
  migrated = true
}
if (!Array.isArray(store.match.startedOvers)) {
  store.match.startedOvers = []
  migrated = true
}
if (!Array.isArray(store.matchHistory)) {
  store.matchHistory = []
  migrated = true
}
if (!Array.isArray(store.predictions)) {
  store.predictions = []
  migrated = true
}
if (!Array.isArray(store.chat)) {
  store.chat = []
  migrated = true
}
if (!Number.isInteger(store.match.matchNumber) || !store.match.matchNumber) {
  store.match.matchNumber = 1
  migrated = true
}
if (!store.match.instanceId) {
  store.match.instanceId = randomUUID()
  migrated = true
}
for (const prediction of store.predictions) {
  if (!prediction.matchInstanceId) {
    prediction.matchInstanceId = store.match.instanceId
    migrated = true
  }
  if (!prediction.matchNumber) {
    prediction.matchNumber = store.match.matchNumber
    migrated = true
  }
  if (!prediction.status) {
    prediction.status = prediction.points === null ? 'pending' : 'scored'
    migrated = true
  }
}
if (!Number.isInteger(store.nextBallSeq)) {
  store.nextBallSeq = store.balls.length ? store.balls[store.balls.length - 1].seq + 1 : 1
  migrated = true
}
if (store.match.innings.some((innings) => innings.number > 2 || innings.runs >= 300)) {
  store.matchHistory.push({
    matchNumber: store.match.matchNumber,
    status: 'archived',
    result: 'Archived when the demo was updated to enforce match scoring limits.',
    innings: store.match.innings,
    balls: store.balls,
  })
  store.balls = []
  store.predictions = []
  store.match = newMatch(1, 'IND')
  migrated = true
}
if (migrated) persist()

function userFromDatabase(row) {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    name: row.name,
    role: row.role,
  }
}

async function initializeUserPersistence() {
  if (!databasePool) return

  await databasePool.query(`
    CREATE TABLE IF NOT EXISTS krikbuzz_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('fan', 'admin')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)

  for (const user of store.users) {
    await databasePool.query(`
      INSERT INTO krikbuzz_users (id, email, password_hash, name, role)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (email) DO NOTHING
    `, [
      user.id,
      user.email.trim().toLowerCase(),
      user.passwordHash,
      user.name,
      user.role === 'admin' ? 'admin' : 'fan',
    ])
  }

  const { rows } = await databasePool.query(`
    SELECT id, email, password_hash, name, role
    FROM krikbuzz_users
    ORDER BY created_at, id
  `)
  store.users = rows.map(userFromDatabase)
}

await initializeUserPersistence()

async function initializeChatPersistence() {
  if (!databasePool) return

  await databasePool.query(`
    CREATE TABLE IF NOT EXISTS krikbuzz_chat_messages (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 280),
      created_at TIMESTAMPTZ NOT NULL
    )
  `)
  await databasePool.query(`
    CREATE INDEX IF NOT EXISTS krikbuzz_chat_match_created_idx
    ON krikbuzz_chat_messages (match_id, created_at DESC, id DESC)
  `)
  await databasePool.query(`
    CREATE INDEX IF NOT EXISTS krikbuzz_chat_user_created_idx
    ON krikbuzz_chat_messages (user_id, created_at DESC)
  `)

  for (const message of store.chat) {
    await databasePool.query(`
      INSERT INTO krikbuzz_chat_messages (id, match_id, user_id, user_name, text, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (id) DO NOTHING
    `, [message.id, store.match.id, message.userId, message.name, message.text, message.createdAt])
  }
}

await initializeChatPersistence()

function predictionFromDatabase(row) {
  return {
    id: row.id,
    matchInstanceId: row.match_instance_id,
    matchNumber: Number(row.match_number),
    userId: row.user_id,
    name: row.user_name,
    innings: Number(row.innings),
    over: Number(row.over_number),
    bucket: row.bucket,
    points: row.points === null ? null : Number(row.points),
    actualBucket: row.actual_bucket,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
  }
}

async function initializePredictionPersistence() {
  if (!databasePool) return

  await databasePool.query(`
    CREATE TABLE IF NOT EXISTS krikbuzz_predictions (
      id TEXT PRIMARY KEY,
      match_instance_id TEXT NOT NULL,
      match_number INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      innings INTEGER NOT NULL CHECK (innings > 0),
      over_number INTEGER NOT NULL CHECK (over_number > 0),
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER,
      actual_bucket TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'scored', 'void')),
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE (match_instance_id, innings, over_number, user_id)
    )
  `)

  const archivedPredictions = store.matchHistory.flatMap((match) => (match.predictions || []).map((prediction) => ({
    ...prediction,
    matchInstanceId: prediction.matchInstanceId || match.matchInstanceId || `legacy-${match.matchNumber}`,
    matchNumber: match.matchNumber,
    status: prediction.status || (prediction.points === null ? 'pending' : 'scored'),
  })))
  const currentPredictions = store.predictions.map((prediction) => ({
    ...prediction,
    matchInstanceId: prediction.matchInstanceId || store.match.instanceId,
    matchNumber: prediction.matchNumber || store.match.matchNumber,
    status: prediction.status || (prediction.points === null ? 'pending' : 'scored'),
  }))
  for (const prediction of [...archivedPredictions, ...currentPredictions]) {
    await databasePool.query(`
      INSERT INTO krikbuzz_predictions (
        id, match_instance_id, match_number, user_id, user_name,
        innings, over_number, bucket, points, actual_bucket, status, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT DO NOTHING
    `, [
      prediction.id,
      prediction.matchInstanceId,
      prediction.matchNumber,
      prediction.userId,
      prediction.name,
      prediction.innings,
      prediction.over,
      prediction.bucket,
      prediction.points,
      prediction.actualBucket || null,
      prediction.status,
      prediction.createdAt || new Date().toISOString(),
    ])
  }

  const { rows: [latestMatch] } = await databasePool.query(`
    SELECT COALESCE(MAX(match_number), 0) AS match_number
    FROM krikbuzz_predictions
  `)
  const latestMatchNumber = Number(latestMatch.match_number)
  if (!hasPersistedStore && latestMatchNumber >= store.match.matchNumber) {
    const nextMatchNumber = latestMatchNumber + 1
    store.match = newMatch(nextMatchNumber, nextMatchNumber % 2 === 0 ? 'AUS' : 'IND')
    store.balls = []
    store.predictions = []
  }

  await databasePool.query(`
    UPDATE krikbuzz_predictions
    SET status = 'void'
    WHERE status = 'pending' AND match_instance_id <> $1
  `, [store.match.instanceId])

  const { rows } = await databasePool.query(`
    SELECT id, match_instance_id, match_number, user_id, user_name,
           innings, over_number, bucket, points, actual_bucket, status, created_at
    FROM krikbuzz_predictions
    WHERE match_instance_id = $1
    ORDER BY created_at
  `, [store.match.instanceId])
  store.predictions = rows.map(predictionFromDatabase)
  if (!hasPersistedStore) persist()
}

await initializePredictionPersistence()

const pendingPredictionScoreWrites = new Map()
const failedPredictionScoreWrites = new Map()

async function persistPredictionScores(matchInstanceId, innings, over, actualBucket) {
  const key = `${matchInstanceId}:${innings}:${over}`
  const write = databasePool.query(`
    UPDATE krikbuzz_predictions
    SET points = CASE
          WHEN bucket = $4 THEN 10
          WHEN (bucket = '0-5' AND $4 = '6-10')
            OR (bucket = '6-10' AND $4 IN ('0-5', '11+'))
            OR (bucket = '11+' AND $4 = '6-10') THEN 3
          ELSE 0
        END,
        actual_bucket = $4,
        status = 'scored'
    WHERE match_instance_id = $1
      AND innings = $2
      AND over_number = $3
      AND status = 'pending'
  `, [matchInstanceId, innings, over, actualBucket])
  pendingPredictionScoreWrites.set(key, write)
  try {
    await write
    failedPredictionScoreWrites.delete(key)
  } catch (error) {
    failedPredictionScoreWrites.set(key, { matchInstanceId, innings, over, actualBucket })
    throw error
  } finally {
    pendingPredictionScoreWrites.delete(key)
  }
}

async function ensurePredictionScoresPersisted() {
  await Promise.all(pendingPredictionScoreWrites.values())
  for (const failed of failedPredictionScoreWrites.values()) {
    await persistPredictionScores(failed.matchInstanceId, failed.innings, failed.over, failed.actualBucket)
  }
}

function currentInnings() {
  return store.match.innings[store.match.innings.length - 1]
}

function currentOverNumber(innings = currentInnings()) {
  return Math.floor(innings.legalBalls / 6) + 1
}

function overKey(innings, over) {
  return `${innings}:${over}`
}

function asMatchSummary() {
  const innings = currentInnings()
  return {
    id: store.match.id,
    title: store.match.title,
    venue: store.match.venue,
    matchNumber: store.match.matchNumber,
    status: store.match.status,
    result: store.match.result || null,
    winner: store.match.winner || null,
    innings: innings.number,
    inningsCount: store.match.innings.length,
    currentOver: Math.min(currentOverNumber(innings), 20),
    battingTeam: innings.battingTeam,
    bowlingTeam: innings.bowlingTeam,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    overs: `${Math.floor(innings.legalBalls / 6)}.${innings.legalBalls % 6}`,
    runRate: innings.legalBalls ? Number((innings.runs * 6 / innings.legalBalls).toFixed(2)) : 0,
    target: innings.number === 2 ? store.match.innings[0].runs + 1 : null,
    predictionLocked: store.match.status !== 'live' || inningsComplete(innings) || store.match.startedOvers.includes(overKey(innings.number, currentOverNumber(innings))),
    lastSeq: store.balls.length ? store.balls[store.balls.length - 1].seq : 0,
  }
}

function publicUser(user) {
  return { id: user.id, email: user.email, name: user.name, role: user.role }
}

function issueToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, jwtSecret, { expiresIn: '7d' })
}

async function requireAuth(request, response, next) {
  const match = request.headers.authorization?.match(/^Bearer (.+)$/i)
  if (!match) return response.status(401).json({ error: 'Sign in to continue.' })
  let payload
  try {
    payload = jwt.verify(match[1], jwtSecret)
  } catch {
    return response.status(401).json({ error: 'Your session is invalid or expired.' })
  }
  let user
  if (databasePool) {
    try {
      const { rows } = await databasePool.query(`
        SELECT id, email, password_hash, name, role
        FROM krikbuzz_users
        WHERE id = $1
      `, [payload.sub])
      user = rows[0] ? userFromDatabase(rows[0]) : null
    } catch (error) {
      console.error('Could not validate account session:', error.message)
      return response.status(503).json({ error: 'Account storage is unavailable. Please try again shortly.' })
    }
  } else {
    user = store.users.find((entry) => entry.id === payload.sub)
  }
  if (!user) return response.status(401).json({ error: 'Your session is no longer valid.' })
  request.user = user
  return next()
}

function requireAdmin(request, response, next) {
  if (request.user.role !== 'admin') return response.status(403).json({ error: 'Admin access is required.' })
  return next()
}

function validMatch(request, response, next) {
  if (request.params.id !== store.match.id) return response.status(404).json({ error: 'Match not found.' })
  return next()
}

function sendToMatch(matchId, message) {
  const payload = JSON.stringify(message)
  for (const socket of sockets) {
    if (socket.readyState === 1 && socket.matchId === matchId) socket.send(payload)
  }
}

function localCommentary(ball) {
  if (ball.wicket) return `${ball.bowler} finds the breakthrough — ${ball.batter} is gone.`
  if (ball.runs === 6) return `Up and away! ${ball.batter} sends it over the rope for six.`
  if (ball.runs === 4) return `Timed to perfection — ${ball.batter} picks up four.`
  if (ball.runs === 0) return `${ball.bowler} keeps it tight; no run from that delivery.`
  return `${ball.batter} works ${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'} into the total.`
}

async function gemini(prompt, timeout = 2500) {
  const key = process.env.GEMINI_API_KEY
  if (!key) return null
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new Error(`Gemini returned HTTP ${response.status}.`)
  const result = await response.json()
  return result.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim() || null
}

async function enrichCommentary(ball) {
  try {
    const line = await gemini(`Write one vivid, short cricket commentary line using only these facts. Do not add stats or events. Return only the line.\n${JSON.stringify({
      batter: ball.batter,
      bowler: ball.bowler,
      runs: ball.runs,
      wicket: ball.wicket,
      extraType: ball.extraType,
    })}`)
    if (!line) return
    const savedBall = store.balls.find((entry) => entry.seq === ball.seq)
    if (!savedBall) return
    savedBall.commentary = line.replace(/\s+/g, ' ').slice(0, 180)
    persist()
    sendToMatch('demo', { type: 'commentary', seq: ball.seq, commentary: savedBall.commentary })
  } catch (error) {
    console.error('AI commentary enrichment failed:', error.message)
  }
}

const blockedPhrases = ['fuck', 'shit', 'bitch', 'cunt', 'asshole', 'kill yourself', 'rape']
async function isAbusive(text) {
  if (process.env.GEMINI_API_KEY) {
    const result = await gemini(`Classify this chat message for abusive, hateful, threatening, or sexually harassing language. Reply with only BLOCK or ALLOW.\nMessage: ${JSON.stringify(text)}`)
    if (!result) throw new Error('Gemini moderation returned no decision.')
    return result.toUpperCase().includes('BLOCK')
  }
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ')
  return blockedPhrases.some((phrase) => new RegExp(`(^|\\s)${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|\\s)`, 'i').test(normalized))
}

function bucketFor(runs) {
  if (runs <= 5) return '0-5'
  if (runs <= 10) return '6-10'
  return '11+'
}

function scorePredictions(inningsNumber, overNumber, force = false) {
  const deliveries = store.balls.filter((ball) => ball.innings === inningsNumber && ball.over === overNumber)
  if (!deliveries.length || (!force && !deliveries.some((ball) => ball.legal && ball.ball === 6))) return false
  const actual = bucketFor(deliveries.reduce((total, ball) => total + ball.runs, 0))
  const buckets = ['0-5', '6-10', '11+']
  let updated = false
  for (const prediction of store.predictions) {
    if (prediction.matchInstanceId !== store.match.instanceId ||
        prediction.innings !== inningsNumber ||
        prediction.over !== overNumber ||
        prediction.status !== 'pending' ||
        prediction.points !== null) continue
    const distance = Math.abs(buckets.indexOf(prediction.bucket) - buckets.indexOf(actual))
    prediction.points = distance === 0 ? 10 : distance === 1 ? 3 : 0
    prediction.actualBucket = actual
    prediction.status = 'scored'
    updated = true
  }
  if (databasePool) {
    void persistPredictionScores(store.match.instanceId, inningsNumber, overNumber, actual)
      .catch((error) => console.error('Prediction scoring remains pending in PostgreSQL:', error.message))
  }
  return updated
}

function inningsComplete(innings) {
  return innings.legalBalls >= 120 || innings.wickets >= 10
}

function completeMatch(innings) {
  const [firstInnings] = store.match.innings
  let winner
  let result
  if (innings.runs > firstInnings.runs) {
    winner = innings.battingTeam
    result = `${store.match.teams[winner].name} won by ${10 - innings.wickets} wickets.`
  } else if (innings.runs < firstInnings.runs) {
    winner = firstInnings.battingTeam
    result = `${store.match.teams[winner].name} won by ${firstInnings.runs - innings.runs} runs.`
  } else {
    winner = store.match.tossWinner
    result = `${store.match.teams[winner].name} won the demo tie-break after a level score.`
  }
  store.match.status = 'completed'
  store.match.winner = winner
  store.match.result = result
  store.match.completedAt = new Date().toISOString()
  setTimeout(startNextMatch, matchBreakMs)
}

function startNextMatch() {
  const { match, balls, predictions } = store
  store.matchHistory.push({
    matchNumber: match.matchNumber,
    matchInstanceId: match.instanceId,
    status: match.status,
    winner: match.winner,
    result: match.result,
    completedAt: match.completedAt,
    innings: match.innings,
    balls,
    predictions,
  })
  const nextMatchNumber = match.matchNumber + 1
  store.balls = []
  store.predictions = []
  store.match = newMatch(nextMatchNumber, nextMatchNumber % 2 === 0 ? 'AUS' : 'IND')
  persist()
}

function createBall() {
  if (store.match.status !== 'live') return null
  let innings = currentInnings()
  if (inningsComplete(innings) && innings.number === 1) {
    const nextInnings = {
      number: 2,
      battingTeam: innings.bowlingTeam,
      bowlingTeam: innings.battingTeam,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
    }
    store.match.innings.push(nextInnings)
    innings = currentInnings()
  }
  if (inningsComplete(innings)) return null

  const over = currentOverNumber(innings)
  const key = overKey(innings.number, over)
  if (!store.match.startedOvers.includes(key)) store.match.startedOvers.push(key)

  const roll = Math.random()
  const wicket = roll < 0.055
  let wide = !wicket && roll >= 0.88
  const outcomes = [0, 1, 1, 1, 2, 2, 3, 4, 4, 6]
  let batRuns = wicket || wide ? 0 : outcomes[Math.floor(Math.random() * outcomes.length)]
  if (innings.runs >= 299) {
    wide = false
    batRuns = 0
  } else if (wide && innings.runs === 298) {
    batRuns = 0
  } else {
    batRuns = Math.min(batRuns, 299 - innings.runs - Number(wide))
  }
  const runs = batRuns + (wide ? 1 : 0)
  const legal = !wide
  const ballNumber = innings.legalBalls % 6 + 1
  if (legal) innings.legalBalls += 1
  innings.runs += runs
  if (wicket) innings.wickets += 1

  const battingTeam = store.match.teams[innings.battingTeam]
  const bowlingTeam = store.match.teams[innings.bowlingTeam]
  const batter = battingTeam.batters[Math.floor(Math.random() * battingTeam.batters.length)]
  const bowler = bowlingTeam.bowlers[Math.floor(Math.random() * bowlingTeam.bowlers.length)]
  const ball = {
    type: 'ball',
    seq: store.nextBallSeq++,
    matchNumber: store.match.matchNumber,
    innings: innings.number,
    over,
    ball: ballNumber,
    batter,
    bowler,
    runs,
    batRuns,
    extras: runs - batRuns,
    extraType: wide ? 'wide' : null,
    legal,
    wicket,
    createdAt: new Date().toISOString(),
  }
  ball.commentary = localCommentary(ball)
  store.balls.push(ball)
  const chasedTarget = innings.number === 2 && innings.runs > store.match.innings[0].runs
  const inningsEnded = inningsComplete(innings) || chasedTarget
  ball.leaderboardChanged = ((legal && ball.ball === 6) || inningsEnded)
    ? scorePredictions(innings.number, over, inningsEnded)
    : false
  if (innings.number === 2 && inningsEnded) completeMatch(innings)
  persist()
  sendToMatch(store.match.id, ball)
  void enrichCommentary(ball)
  return ball
}

function normalizeSearch(value) {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')
}

function questionInnings(query, defaultToMatch = false) {
  const numbered = query.match(/\binnings?\s+(\d+)\b|\b(\d+)(?:st|nd|rd|th)\s+innings\b/)
  if (numbered) return [Number(numbered[1] || numbered[2])]
  if (/\b(first|1st)\s+innings\b/.test(query)) return [1]
  if (/\b(second|2nd)\s+innings\b/.test(query)) return [2]
  if (/\b(third|3rd)\s+innings\b/.test(query)) return [3]
  if (defaultToMatch || /\b(all innings|both innings|entire match|whole match|across the match|in the match|match scorecard|full scorecard|overall)\b/.test(query)) {
    const activeInnings = store.match.innings.map((innings) => innings.number)
    return activeInnings.length ? activeInnings : [currentInnings().number]
  }
  return [currentInnings().number]
}

function deliveriesFor(inningsNumbers) {
  const selected = new Set(inningsNumbers)
  return store.balls.filter((ball) => selected.has(ball.innings))
}

function summaryForInnings(number) {
  const saved = store.match.innings.find((innings) => innings.number === number)
  const balls = store.balls.filter((ball) => ball.innings === number)
  const legalBalls = balls.filter((ball) => ball.legal).length
  const runs = balls.reduce((total, ball) => total + ball.runs, 0)
  const wickets = balls.filter((ball) => ball.wicket).length
  return {
    number,
    battingTeam: saved?.battingTeam || (number % 2 === 1 ? 'IND' : 'AUS'),
    bowlingTeam: saved?.bowlingTeam || (number % 2 === 1 ? 'AUS' : 'IND'),
    runs: saved ? saved.runs : runs,
    wickets: saved ? saved.wickets : wickets,
    legalBalls: saved ? saved.legalBalls : legalBalls,
  }
}

function battingFigures(balls) {
  const players = new Map()
  for (const ball of balls) {
    const figures = players.get(ball.batter) || { name: ball.batter, runs: 0, balls: 0, fours: 0, sixes: 0, dismissals: 0 }
    figures.runs += ball.batRuns
    if (ball.extraType !== 'wide') figures.balls += 1
    if (ball.batRuns === 4) figures.fours += 1
    if (ball.batRuns === 6) figures.sixes += 1
    if (ball.wicket) figures.dismissals += 1
    players.set(ball.batter, figures)
  }
  return [...players.values()]
}

function bowlingFigures(balls) {
  const players = new Map()
  for (const ball of balls) {
    const figures = players.get(ball.bowler) || { name: ball.bowler, runs: 0, legalBalls: 0, wickets: 0, wides: 0, boundaries: 0 }
    figures.runs += ball.runs
    if (ball.legal) figures.legalBalls += 1
    if (ball.wicket) figures.wickets += 1
    if (ball.extraType === 'wide') figures.wides += 1
    if (ball.batRuns === 4 || ball.batRuns === 6) figures.boundaries += 1
    players.set(ball.bowler, figures)
  }
  return [...players.values()]
}

function boundaryFigures(balls) {
  return {
    fours: balls.filter((ball) => ball.batRuns === 4).length,
    sixes: balls.filter((ball) => ball.batRuns === 6).length,
  }
}

function formatBoundaryCounts({ fours, sixes }) {
  return `${fours} four${fours === 1 ? '' : 's'} and ${sixes} six${sixes === 1 ? '' : 'es'}`
}

function oversText(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

function formatBatter(figures) {
  const strikeRate = figures.balls ? (figures.runs * 100 / figures.balls).toFixed(1) : '0.0'
  const status = figures.dismissals ? `dismissed ${figures.dismissals} ${figures.dismissals === 1 ? 'time' : 'times'}` : 'not out so far'
  return `${figures.name}: ${figures.runs} runs off ${figures.balls} balls (${formatBoundaryCounts(figures)}; SR ${strikeRate}; ${status})`
}

function formatBowler(figures) {
  const economy = figures.legalBalls ? (figures.runs * 6 / figures.legalBalls).toFixed(2) : '0.00'
  return `${figures.name}: ${oversText(figures.legalBalls)} overs, ${figures.runs} runs, ${figures.wickets} ${figures.wickets === 1 ? 'wicket' : 'wickets'} (econ ${economy}; ${figures.wides} wides)`
}

function findPlayer(query) {
  const normalizedQuery = ` ${normalizeSearch(query)} `
  const aliases = {
    'a sharma': ['abhishek sharma', 'abhishek'],
    'v kohli': ['virat kohli', 'virat', 'kohli'],
    'j hazlewood': ['josh hazlewood', 'josh', 'hazlewood'],
    'p cummins': ['pat cummins', 'pat', 'cummins'],
  }
  const observedNames = [...new Set(store.balls.flatMap((ball) => [ball.batter, ball.bowler]))]
  const rosterNames = [...new Set(Object.values(store.match.teams).flatMap((team) => team.playingXI))]
  const allNames = [...new Set([...observedNames, ...rosterNames])]
  const firstNames = new Map()
  const lastNames = new Map()
  for (const name of allNames) {
    const words = normalizeSearch(name).split(' ')
    firstNames.set(words[0], (firstNames.get(words[0]) || 0) + 1)
    lastNames.set(words[words.length - 1], (lastNames.get(words[words.length - 1]) || 0) + 1)
  }
  const matchFrom = (names) => names
    .map((name) => {
      const normalizedName = normalizeSearch(name)
      const words = normalizedName.split(' ')
      const terms = [
        normalizedName,
        ...(firstNames.get(words[0]) === 1 ? [words[0]] : []),
        ...(lastNames.get(words[words.length - 1]) === 1 ? [words[words.length - 1]] : []),
        ...(aliases[normalizedName] || []),
      ]
      return { name, terms }
    })
    .filter((player) => player.terms.some((term) => term && normalizedQuery.includes(` ${term} `)))
    .sort((a, b) => Math.max(...b.terms.map((term) => term.length)) - Math.max(...a.terms.map((term) => term.length)))[0]?.name
  return matchFrom(observedNames) || matchFrom(rosterNames)
}

function teamsMentioned(query) {
  const mentionsIndia = /\b(india|indian|ind)\b/.test(query)
  const mentionsAustralia = /\b(australia|australian|aus)\b/.test(query)
  if (mentionsIndia && !mentionsAustralia) return ['IND']
  if (mentionsAustralia && !mentionsIndia) return ['AUS']
  return ['IND', 'AUS']
}

function isRosterQuestion(query) {
  return /\b(playing xi|playing 11|playing eleven|starting xi|player list|players list|full squad|squad|lineup|players playing)\b|\bwho .*(players|playing)\b|\bshow.*players\b/.test(query)
}

function matchDetailsAnswer(query) {
  const asksCoach = /\bcoach|coaches\b/.test(query)
  const namedPlayer = findPlayer(query)
  const asksPlayerStatus = Boolean(namedPlayer && /\b(playing|selected)\b/.test(query))
  const asksPlayers = isRosterQuestion(query) || asksPlayerStatus
  const rosterNames = Object.values(store.match.teams).flatMap((team) => team.playingXI)
  const legacyRosterNames = {
    'a sharma': 'Abhishek Sharma',
    'v kohli': 'Virat Kohli',
    'j hazlewood': 'Josh Hazlewood',
    'p cummins': 'Pat Cummins',
  }
  const canonicalPlayer = namedPlayer && (
    rosterNames.find((name) => normalizeSearch(name) === normalizeSearch(namedPlayer))
    || legacyRosterNames[normalizeSearch(namedPlayer)]
  )
  const teamCodes = canonicalPlayer
    ? Object.entries(store.match.teams).filter(([, team]) => team.playingXI.includes(canonicalPlayer)).map(([code]) => code)
    : asksPlayerStatus ? [] : teamsMentioned(query)
  if (asksPlayerStatus && !teamCodes.length) return `${namedPlayer} is not listed in either demo playing XI.`
  if (canonicalPlayer && teamCodes.length) {
    const team = store.match.teams[teamCodes[0]]
    return `${canonicalPlayer} is listed in ${team.name}'s demo playing XI. Head coach: ${team.coach}.`
  }
  return teamCodes.map((code) => {
    const team = store.match.teams[code]
    const details = [`${team.name} (${code})`]
    if (asksCoach || asksPlayers) details.push(`Head coach: ${team.coach}`)
    if (asksPlayers) details.push(`Demo playing XI: ${team.playingXI.join(', ')}`)
    return details.join('\n')
  }).join('\n\n')
}

function playerAnswer(name, query, inningsNumbers) {
  const balls = deliveriesFor(inningsNumbers)
  const batter = battingFigures(balls).find((figures) => figures.name === name)
  const bowler = bowlingFigures(balls).find((figures) => figures.name === name)
  if (!batter && !bowler) {
    return `I don't have recorded deliveries for ${name} in those innings yet. Try another player name or ask for the current scorecard.`
  }
  const asksBatting = /\b(bat|batting|batter|strike rate|fours|sixes)\b/.test(query)
  const asksBowling = /\b(bowl|bowling|bowler|economy|wides)\b/.test(query)
  if (asksBatting && !asksBowling) return batter ? formatBatter(batter) : `No batting deliveries for ${name} are recorded in those innings.`
  if (asksBowling && !asksBatting) return bowler ? formatBowler(bowler) : `No bowling deliveries for ${name} are recorded in those innings.`
  return [
    `${name} — match figures from recorded deliveries`,
    batter ? `Batting: ${formatBatter(batter)}` : 'Batting: no recorded entries.',
    bowler ? `Bowling: ${formatBowler(bowler)}` : 'Bowling: no recorded entries.',
  ].join('\n')
}

function scorecardAnswer(inningsNumbers) {
  if (!inningsNumbers.length) return 'No innings are available in the stored match data yet.'
  return inningsNumbers.map((number) => {
    const innings = summaryForInnings(number)
    const balls = store.balls.filter((ball) => ball.innings === number)
    const runRate = innings.legalBalls ? (innings.runs * 6 / innings.legalBalls).toFixed(2) : '0.00'
    const batters = battingFigures(balls).sort((a, b) => b.runs - a.runs).map(formatBatter)
    const bowlers = bowlingFigures(balls).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs).map(formatBowler)
    return [
      `Innings ${number} · ${innings.battingTeam} ${innings.runs}/${innings.wickets} (${oversText(innings.legalBalls)} overs, RR ${runRate})`,
      `Batting: ${batters.length ? batters.join(' | ') : 'no deliveries yet'}`,
      `Bowling: ${bowlers.length ? bowlers.join(' | ') : 'no deliveries yet'}`,
    ].join('\n')
  }).join('\n\n')
}

function askFromStoredData(question) {
  const query = normalizeSearch(question)
  if (/\bcoach|coaches\b/.test(query) || isRosterQuestion(query) || (/\bplaying\b|\bselected\b/.test(query) && findPlayer(query))) {
    return matchDetailsAnswer(query)
  }
  const namedPlayer = findPlayer(query)
  const inningsNumbers = questionInnings(query, Boolean(namedPlayer))
  const balls = deliveriesFor(inningsNumbers)

  if (!store.balls.length) return 'No deliveries are recorded yet. The simulator will start shortly, then I can look up player and innings stats.'
  if (namedPlayer) return playerAnswer(namedPlayer, query, inningsNumbers)
  if (/\b(which|who|what).*(team).*(batting|bowling)|\b(batting team|bowling team|team batting|team bowling)\b/.test(query)) {
    const innings = summaryForInnings(currentInnings().number)
    const team = /\bbowl/.test(query) ? innings.bowlingTeam : innings.battingTeam
    const role = /\bbowl/.test(query) ? 'bowling' : 'batting'
    return `${team} are ${role} in innings ${innings.number}, currently ${innings.runs}/${innings.wickets} after ${oversText(innings.legalBalls)} overs.`
  }

  if (/\b(scorecard|score card|batting card|bowling card|full score|match summary|innings summary)\b/.test(query)) {
    return scorecardAnswer(questionInnings(query, true))
  }
  if (/\b(all player stats|all players|each player|every player|players? performances?|show all players)\b/.test(query)) {
    return scorecardAnswer(questionInnings(query, true))
  }
  if (/\b(batting figures|batting stats|batting info|batting performance|all batters|all batsmen|batter stats|batsman stats|batters)\b/.test(query)) {
    const figures = battingFigures(balls).sort((a, b) => b.runs - a.runs)
    return figures.length ? `Batting figures:\n${figures.map(formatBatter).join('\n')}` : 'No batting deliveries are recorded in those innings yet.'
  }
  if (/\b(bowling figures|bowling stats|bowling info|bowling performance|all bowlers|bowler stats|bowlers|show bowlers)\b/.test(query)) {
    const figures = bowlingFigures(balls).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)
    return figures.length ? `Bowling figures:\n${figures.map(formatBowler).join('\n')}` : 'No bowling deliveries are recorded in those innings yet.'
  }
  if (/\b(top scorer|most runs|highest scorer|who scored|leading run scorer)\b/.test(query)) {
    const totals = battingFigures(balls).sort((a, b) => b.runs - a.runs)
    if (!totals.length) return 'There are no batting entries in those innings yet.'
    return `${formatBatter(totals[0])}${inningsNumbers.length > 1 ? ' across the selected innings' : ' in this innings'}.`
  }
  if (/\b(top bowler|most wickets|leading wicket taker|best bowling|best bowler)\b/.test(query)) {
    const totals = bowlingFigures(balls).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)
    if (!totals.length) return 'There are no bowling entries in those innings yet.'
    return `${formatBowler(totals[0])}${inningsNumbers.length > 1 ? ' across the selected innings' : ' in this innings'}.`
  }
  if (/\b(most runs conceded|most expensive bowler|gave away most runs)\b/.test(query)) {
    const totals = bowlingFigures(balls).sort((a, b) => b.runs - a.runs)
    if (!totals.length) return 'There are no bowling entries in those innings yet.'
    return `${formatBowler(totals[0])}${inningsNumbers.length > 1 ? ' across the selected innings' : ' in this innings'}.`
  }
  if (/\b(most economical|best economy|lowest economy)\b/.test(query)) {
    const totals = bowlingFigures(balls).filter((figures) => figures.legalBalls).sort((a, b) => a.runs / a.legalBalls - b.runs / b.legalBalls)
    if (!totals.length) return 'There are no completed bowling deliveries to compare yet.'
    return `${formatBowler(totals[0])}${inningsNumbers.length > 1 ? ' across the selected innings' : ' in this innings'}.`
  }
  if (/\bover by over|over summary|over wise\b/.test(query)) {
    const grouped = new Map()
    for (const ball of balls) {
      const key = `${ball.innings}:${ball.over}`
      const over = grouped.get(key) || { innings: ball.innings, number: ball.over, runs: 0, wickets: 0, legalBalls: 0 }
      over.runs += ball.runs
      over.wickets += Number(ball.wicket)
      over.legalBalls += Number(ball.legal)
      grouped.set(key, over)
    }
    return grouped.size
      ? `Over-by-over runs:\n${[...grouped.values()].map((over) => `Innings ${over.innings}, over ${over.number}: ${over.runs} runs, ${over.wickets} wickets (${oversText(over.legalBalls)} legal balls)`).join('\n')}`
      : 'No overs are recorded in those innings yet.'
  }
  const asksBoundaries = /\bboundar|fours|sixes|sixers\b/.test(query)
  const asksExtras = /\bextras|wides|no balls|byes|leg byes\b/.test(query)
  if (asksBoundaries && asksExtras) {
    const { fours, sixes } = boundaryFigures(balls)
    const extras = balls.reduce((total, ball) => total + (ball.extras ?? ball.runs - ball.batRuns), 0)
    const wides = balls.filter((ball) => ball.extraType === 'wide').length
    return `Recorded boundaries: ${formatBoundaryCounts({ fours, sixes })}. Extras: ${extras} run${extras === 1 ? '' : 's'}, including ${wides} wide${wides === 1 ? '' : 's'}.`
  }
  if (asksBoundaries) {
    const { fours, sixes } = boundaryFigures(balls)
    return `Recorded boundaries: ${formatBoundaryCounts({ fours, sixes })} (${fours + sixes} total).`
  }
  if (asksExtras) {
    const extras = balls.reduce((total, ball) => total + (ball.extras ?? ball.runs - ball.batRuns), 0)
    const wides = balls.filter((ball) => ball.extraType === 'wide').length
    return `Recorded extras: ${extras} run${extras === 1 ? '' : 's'}, including ${wides} wide${wides === 1 ? '' : 's'}. The simulator currently records wides as its extra type.`
  }
  if (/\bfall of wickets|wicket details|who got out|dismissals\b/.test(query)) {
    const wickets = balls.filter((ball) => ball.wicket)
    return wickets.length
      ? `Wickets in the selected innings: ${wickets.map((ball) => `${ball.batter} ( ${ball.bowler}, ${ball.over}.${ball.ball} )`).join('; ')}.`
      : 'No wickets have fallen in the selected innings.'
  }
  const overMatch = query.match(/\bover\s+(\d+)\b|\b(\d+)(?:st|nd|rd|th)\s+over\b/)
  if (overMatch) {
    const overNumber = Number(overMatch[1] || overMatch[2])
    const overBalls = balls.filter((ball) => ball.over === overNumber)
    if (!overBalls.length) return `No deliveries are recorded for over ${overNumber} in those innings.`
    const runs = overBalls.reduce((total, ball) => total + ball.runs, 0)
    const wickets = overBalls.filter((ball) => ball.wicket).length
    const legalBalls = overBalls.filter((ball) => ball.legal).length
    const inningsLabel = inningsNumbers.length === 1 ? `innings ${inningsNumbers[0]}, ` : ''
    return `Over ${overNumber} (${inningsLabel}${oversText(legalBalls)} legal balls): ${runs} runs, ${wickets} ${wickets === 1 ? 'wicket' : 'wickets'}, including ${overBalls.filter((ball) => ball.extraType).length} extras.`
  }
  if (/\blast ball|last delivery|previous ball\b/.test(query)) {
    const ball = balls[balls.length - 1]
    if (!ball) return 'No delivery is recorded in those innings yet.'
    return `Latest recorded ball: ${ball.batter} faced ${ball.bowler} at ${ball.over}.${ball.ball}; ${ball.runs} run${ball.runs === 1 ? '' : 's'}${ball.wicket ? ', wicket' : ''}${ball.extraType ? `, ${ball.extraType}` : ''}.`
  }
  if (/\brun rate|scoring rate|economy rate\b/.test(query)) {
    return inningsNumbers.map((number) => {
      const innings = summaryForInnings(number)
      const rate = innings.legalBalls ? (innings.runs * 6 / innings.legalBalls).toFixed(2) : '0.00'
      return `Innings ${number}: run rate ${rate} runs per over.`
    }).join('\n')
  }
  if (/\bwicket|out\b/.test(query)) {
    return inningsNumbers.map((number) => {
      const innings = summaryForInnings(number)
      return `Innings ${number}: ${innings.wickets} ${innings.wickets === 1 ? 'wicket' : 'wickets'} have fallen.`
    }).join('\n')
  }
  if (/\bscore|runs|overs|innings|total\b/.test(query)) {
    return inningsNumbers.map((number) => {
      const innings = summaryForInnings(number)
      return `${innings.battingTeam} are ${innings.runs}/${innings.wickets} after ${oversText(innings.legalBalls)} overs in innings ${number}.`
    }).join('\n')
  }
  return 'I can look up recorded batting and bowling figures, player performance, innings scorecards, an over, wickets, boundaries, extras and run rate. Ask about a player, innings or stat from this match.'
}

app.use(cors())
app.use(express.json({ limit: '32kb' }))

app.get('/api/health', (_request, response) => response.json({ status: 'ok' }))

app.post('/api/auth/signup', async (request, response) => {
  const { email, password, name } = request.body || {}
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof password !== 'string' || password.length < 8 ||
      typeof name !== 'string' || !name.trim()) {
    return response.status(400).json({ error: 'Provide a valid email, a name, and a password with at least 8 characters.' })
  }
  const normalizedEmail = email.trim().toLowerCase()
  if (!databasePool && store.users.some((user) => user.email.toLowerCase() === normalizedEmail)) {
    return response.status(409).json({ error: 'An account with that email already exists.' })
  }
  let user = {
    id: randomUUID(),
    email: normalizedEmail,
    passwordHash: await bcrypt.hash(password, 12),
    name: name.trim(),
    role: 'fan',
  }
  if (databasePool) {
    try {
      const { rows } = await databasePool.query(`
        INSERT INTO krikbuzz_users (id, email, password_hash, name, role)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id, email, password_hash, name, role
      `, [user.id, user.email, user.passwordHash, user.name, user.role])
      user = userFromDatabase(rows[0])
    } catch (error) {
      if (error.code === '23505') {
        return response.status(409).json({ error: 'An account with that email already exists.' })
      }
      console.error('Account signup could not be saved:', error.message)
      return response.status(503).json({ error: 'Account storage is unavailable. Please try again shortly.' })
    }
  }
  store.users.push(user)
  if (!databasePool) persist()
  return response.status(201).json({ token: issueToken(user), user: publicUser(user) })
})

app.post('/api/auth/login', async (request, response) => {
  const { email, password } = request.body || {}
  if (typeof email !== 'string' || typeof password !== 'string') {
    return response.status(400).json({ error: 'Email and password are required.' })
  }
  let user
  if (databasePool) {
    try {
      const { rows } = await databasePool.query(`
        SELECT id, email, password_hash, name, role
        FROM krikbuzz_users
        WHERE email = $1
      `, [email.trim().toLowerCase()])
      user = rows[0] ? userFromDatabase(rows[0]) : null
    } catch (error) {
      console.error('Account login could not reach PostgreSQL:', error.message)
      return response.status(503).json({ error: 'Account storage is unavailable. Please try again shortly.' })
    }
  } else {
    user = store.users.find((entry) => entry.email === email.trim().toLowerCase())
  }
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return response.status(401).json({ error: 'Email or password is incorrect.' })
  }
  return response.json({ token: issueToken(user), user: publicUser(user) })
})

app.get('/api/matches', (_request, response) => response.json([asMatchSummary()]))

app.get('/api/matches/:id/balls', validMatch, (request, response) => {
  const since = request.query.since === undefined ? 0 : Number(request.query.since)
  if (!Number.isInteger(since) || since < 0) return response.status(400).json({ error: 'since must be a non-negative sequence number.' })
  return response.json({ balls: store.balls.filter((ball) => ball.seq > since) })
})

app.post('/api/matches/:id/predictions', requireAuth, validMatch, async (request, response) => {
  const { innings, over, bucket } = request.body || {}
  if (!Number.isInteger(innings) || !Number.isInteger(over) || !['0-5', '6-10', '11+'].includes(bucket)) {
    return response.status(400).json({ error: 'Provide innings, over, and a valid runs bucket.' })
  }
  if (store.match.status !== 'live') {
    return response.status(409).json({ error: 'Predictions are closed because this match has ended.' })
  }
  const current = currentInnings()
  if (inningsComplete(current)) {
    return response.status(409).json({ error: 'This innings is complete; predictions will open with the next innings.' })
  }
  if (innings !== current.number || over !== currentOverNumber(current)) {
    return response.status(409).json({ error: 'Predictions are only open for the upcoming over.' })
  }
  if (store.match.startedOvers.includes(overKey(innings, over))) {
    return response.status(409).json({ error: 'This over has started; predictions are locked.' })
  }
  if (!databasePool && store.predictions.some((prediction) =>
    prediction.matchInstanceId === store.match.instanceId &&
    prediction.userId === request.user.id &&
    prediction.innings === innings &&
    prediction.over === over
  )) {
    return response.status(409).json({ error: 'You already predicted this over.' })
  }
  const prediction = {
    id: randomUUID(),
    matchInstanceId: store.match.instanceId,
    matchNumber: store.match.matchNumber,
    userId: request.user.id,
    name: request.user.name,
    innings,
    over,
    bucket,
    points: null,
    actualBucket: null,
    status: 'pending',
    createdAt: new Date().toISOString(),
  }
  if (databasePool) {
    try {
      await databasePool.query(`
        INSERT INTO krikbuzz_predictions (
          id, match_instance_id, match_number, user_id, user_name,
          innings, over_number, bucket, points, actual_bucket, status, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `, [
        prediction.id,
        prediction.matchInstanceId,
        prediction.matchNumber,
        prediction.userId,
        prediction.name,
        prediction.innings,
        prediction.over,
        prediction.bucket,
        prediction.points,
        prediction.actualBucket,
        prediction.status,
        prediction.createdAt,
      ])
    } catch (error) {
      if (error.code === '23505') {
        return response.status(409).json({ error: 'You already predicted this over.' })
      }
      console.error('Could not save prediction:', error.message)
      return response.status(503).json({ error: 'Prediction storage is unavailable. Please try again shortly.' })
    }
  }
  store.predictions.push(prediction)
  if (!databasePool) persist()
  return response.status(201).json({ prediction })
})

app.get('/api/matches/:id/predictions/mine', requireAuth, validMatch, async (request, response) => {
  try {
    if (databasePool) {
      await ensurePredictionScoresPersisted()
      const [history, totals] = await Promise.all([
        databasePool.query(`
          SELECT id, match_instance_id, match_number, user_id, user_name,
                 innings, over_number, bucket, points, actual_bucket, status, created_at
          FROM krikbuzz_predictions
          WHERE user_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 30
        `, [request.user.id]),
        databasePool.query(`
          SELECT
            COALESCE(SUM(points) FILTER (WHERE status = 'scored'), 0)::integer AS total_points,
            COUNT(*) FILTER (WHERE status = 'scored')::integer AS scored_count,
            COUNT(*) FILTER (WHERE status = 'pending')::integer AS pending_count
          FROM krikbuzz_predictions
          WHERE user_id = $1
        `, [request.user.id]),
      ])
      const [summary] = totals.rows
      return response.json({
        totalPoints: Number(summary.total_points),
        scoredCount: Number(summary.scored_count),
        pendingCount: Number(summary.pending_count),
        predictions: history.rows.map(predictionFromDatabase),
      })
    }

    const history = [
      ...store.matchHistory.flatMap((match) => (match.predictions || []).map((prediction) => ({
        ...prediction,
        matchNumber: match.matchNumber,
        status: prediction.status || (prediction.points === null ? 'pending' : 'scored'),
      }))),
      ...store.predictions,
    ].filter((prediction) => prediction.userId === request.user.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    return response.json({
      totalPoints: history.reduce((total, prediction) => total + (prediction.status === 'scored' ? prediction.points || 0 : 0), 0),
      scoredCount: history.filter((prediction) => prediction.status === 'scored').length,
      pendingCount: history.filter((prediction) => prediction.status === 'pending').length,
      predictions: history.slice(0, 30),
    })
  } catch (error) {
    console.error('Could not load prediction history:', error.message)
    return response.status(503).json({ error: 'Prediction history is temporarily unavailable.' })
  }
})

app.get('/api/matches/:id/leaderboard', validMatch, async (_request, response) => {
  if (databasePool) {
    try {
      await ensurePredictionScoresPersisted()
      const { rows } = await databasePool.query(`
        SELECT user_id AS "userId",
               MAX(user_name) AS name,
               COALESCE(SUM(points) FILTER (WHERE status = 'scored'), 0)::integer AS points,
               COUNT(*) FILTER (WHERE status = 'scored')::integer AS predictions,
               COUNT(*) FILTER (WHERE status = 'pending')::integer AS pending_predictions
        FROM krikbuzz_predictions
        WHERE status IN ('scored', 'pending')
        GROUP BY user_id
        ORDER BY points DESC, predictions DESC, pending_predictions DESC
      `)
      const leaderboard = rows.map((entry, index) => ({
        rank: index + 1,
        ...entry,
        pendingPredictions: entry.pending_predictions,
      }))
      return response.json({ leaderboard })
    } catch (error) {
      console.error('Could not load prediction leaderboard:', error.message)
      return response.status(503).json({ error: 'Prediction leaderboard is temporarily unavailable.' })
    }
  }

  const ranked = new Map()
  const allPredictions = [
    ...store.matchHistory.flatMap((match) => match.predictions || []),
    ...store.predictions,
  ]
  for (const prediction of allPredictions) {
    if (prediction.status === 'void') continue
    const entry = ranked.get(prediction.userId) || {
      userId: prediction.userId,
      name: prediction.name,
      points: 0,
      predictions: 0,
      pendingPredictions: 0,
    }
    entry.points += prediction.points || 0
    if (prediction.points === null) entry.pendingPredictions += 1
    else entry.predictions += 1
    ranked.set(prediction.userId, entry)
  }
  const leaderboard = [...ranked.values()]
    .sort((a, b) => b.points - a.points || b.predictions - a.predictions || b.pendingPredictions - a.pendingPredictions)
    .map((entry, index) => ({ rank: index + 1, ...entry }))
  return response.json({ leaderboard })
})

app.post('/api/matches/:id/chat', requireAuth, validMatch, async (request, response) => {
  const { text } = request.body || {}
  if (typeof text !== 'string' || !text.trim() || text.trim().length > 280) {
    return response.status(400).json({ error: 'Chat messages must be between 1 and 280 characters.' })
  }
  if (!databasePool) {
    const recentMessages = store.chat.filter((message) => message.userId === request.user.id && Date.now() - Date.parse(message.createdAt) < 10000)
    if (recentMessages.length >= 5) return response.status(429).json({ error: 'Slow down — you can send 5 messages every 10 seconds.' })
  }
  let abusive
  try {
    abusive = await isAbusive(text.trim())
  } catch (error) {
    console.error('AI moderation failed:', error.message)
    return response.status(503).json({ error: 'Chat moderation is temporarily unavailable. Please try again.' })
  }
  if (abusive) return response.status(422).json({ error: 'That message did not pass our community standards.' })
  const message = {
    id: randomUUID(),
    userId: request.user.id,
    name: request.user.name,
    text: text.trim(),
    createdAt: new Date().toISOString(),
  }
  if (databasePool) {
    let client
    let transactionOpen = false
    try {
      client = await databasePool.connect()
      await client.query('BEGIN')
      transactionOpen = true
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`krikbuzz-chat:${request.user.id}`])
      const { rows: [rate] } = await client.query(`
        SELECT COUNT(*)::integer AS count
        FROM krikbuzz_chat_messages
        WHERE user_id = $1 AND created_at > NOW() - INTERVAL '10 seconds'
      `, [request.user.id])
      if (rate.count >= 5) {
        await client.query('ROLLBACK')
        transactionOpen = false
        return response.status(429).json({ error: 'Slow down — you can send 5 messages every 10 seconds.' })
      }
      const { rows: [savedMessage] } = await client.query(`
        INSERT INTO krikbuzz_chat_messages (id, match_id, user_id, user_name, text, created_at)
        VALUES ($1, $2, $3, $4, $5, NOW())
        RETURNING created_at
      `, [message.id, store.match.id, message.userId, message.name, message.text])
      message.createdAt = new Date(savedMessage.created_at).toISOString()
      await client.query('COMMIT')
      transactionOpen = false
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query('ROLLBACK')
        } catch (rollbackError) {
          console.error('Could not roll back chat transaction:', rollbackError.message)
        }
      }
      console.error('Could not save chat message:', error.message)
      return response.status(503).json({ error: 'Chat storage is temporarily unavailable. Please try again shortly.' })
    } finally {
      client?.release()
    }
  }
  store.chat.push(message)
  if (store.chat.length > 500) store.chat = store.chat.slice(-500)
  if (!databasePool) persist()
  sendToMatch(store.match.id, { type: 'chat', message })
  return response.status(201).json({ message })
})

app.get('/api/matches/:id/chat', validMatch, async (_request, response) => {
  if (databasePool) {
    try {
      const { rows } = await databasePool.query(`
        SELECT id, "userId", name, text, "createdAt"
        FROM (
          SELECT id, user_id AS "userId", user_name AS name, text, created_at AS "createdAt"
          FROM krikbuzz_chat_messages
          WHERE match_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 50
        ) recent
        ORDER BY "createdAt", id
      `, [store.match.id])
      return response.json({
        messages: rows.map((message) => ({ ...message, createdAt: new Date(message.createdAt).toISOString() })),
      })
    } catch (error) {
      console.error('Could not load chat messages:', error.message)
      return response.status(503).json({ error: 'Chat history is temporarily unavailable.' })
    }
  }
  return response.json({ messages: store.chat.slice(-50) })
})

app.post('/api/matches/:id/ask', validMatch, (request, response) => {
  const { question } = request.body || {}
  if (typeof question !== 'string' || !question.trim() || question.length > 300) {
    return response.status(400).json({ error: 'Ask a question of up to 300 characters.' })
  }
  return response.json({ answer: askFromStoredData(question.trim()) })
})

app.post('/api/matches/:id/simulate', requireAuth, requireAdmin, validMatch, (_request, response) => {
  const ball = createBall()
  if (!ball) return response.status(409).json({ error: 'The match is complete and the next match is being prepared.' })
  return response.status(202).json({ status: 'ball simulated', ball })
})

const distPath = path.join(dirname, '..', 'dist')
if (fs.existsSync(distPath)) {
  const indexPath = path.join(distPath, 'index.html')
  const sendIndex = (_request, response) => {
    response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    response.sendFile(indexPath)
  }
  app.use(express.static(distPath, {
    setHeaders(response, filePath) {
      if (path.basename(filePath) === 'index.html') {
        response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
      } else if (filePath.startsWith(path.join(distPath, 'assets') + path.sep)) {
        response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      }
    },
  }))
  app.get(/^\/assets\/.*/, (_request, response) => response.sendStatus(404))
  app.get(/^(?!\/api\/|\/ws$).*/, sendIndex)
}

const websocketServer = new WebSocketServer({ noServer: true })
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`)
  if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== store.match.id) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
    return
  }
  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit('connection', websocket, url)
  })
})

websocketServer.on('connection', (socket, url) => {
  socket.matchId = url.searchParams.get('matchId')
  const since = Number(url.searchParams.get('since') || 0)
  if (!Number.isInteger(since) || since < 0) {
    socket.close(1008, 'since must be a non-negative sequence number')
    return
  }
  for (const ball of store.balls) {
    if (ball.seq > since) socket.send(JSON.stringify(ball))
  }
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', (error) => {
    console.error('WebSocket client error:', error.message)
    sockets.delete(socket)
  })
})

async function bootstrapAdmin() {
  if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) return
  const email = process.env.ADMIN_EMAIL.trim().toLowerCase()
  if (databasePool) {
    const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12)
    const { rows } = await databasePool.query(`
      INSERT INTO krikbuzz_users (id, email, password_hash, name, role)
      VALUES ($1, $2, $3, $4, 'admin')
      ON CONFLICT (email) DO UPDATE
      SET password_hash = EXCLUDED.password_hash,
          name = EXCLUDED.name,
          role = 'admin'
      RETURNING id, email, password_hash, name, role
    `, [randomUUID(), email, passwordHash, 'Match admin'])
    const user = userFromDatabase(rows[0])
    const existingIndex = store.users.findIndex((entry) => entry.email === email)
    if (existingIndex === -1) store.users.push(user)
    else store.users[existingIndex] = user
    return
  }
  const existing = store.users.find((user) => user.email === email)
  if (existing) {
    existing.role = 'admin'
    existing.passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12)
  } else {
    store.users.push({
      id: randomUUID(),
      email,
      passwordHash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12),
      name: 'Match admin',
      role: 'admin',
    })
  }
  persist()
}

await bootstrapAdmin()
server.listen(port, () => console.log(`Krikbuzz API and WebSocket hub listening on http://localhost:${port}`))
if (store.match.status === 'completed') setTimeout(startNextMatch, matchBreakMs)
setInterval(createBall, simulatorIntervalMs)
