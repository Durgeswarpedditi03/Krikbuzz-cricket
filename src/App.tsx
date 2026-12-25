import { FormEvent, memo, useCallback, useEffect, useRef, useState } from 'react'

type User = { id: string; email: string; name: string; role: 'fan' | 'admin' }
type Ball = {
  type: 'ball'
  seq: number
  matchNumber?: number
  innings: number
  over: number
  ball: number
  batter: string
  bowler: string
  runs: number
  batRuns: number
  extraType: string | null
  wicket: boolean
  legal: boolean
  commentary: string
  createdAt: string
  leaderboardChanged?: boolean
}
type Match = {
  id: string
  title: string
  venue: string
  matchNumber: number
  status: 'live' | 'completed'
  result: string | null
  winner: string | null
  innings: number
  inningsCount: number
  currentOver: number
  battingTeam: string
  bowlingTeam: string
  runs: number
  wickets: number
  legalBalls: number
  overs: string
  runRate: number
  target: number | null
  predictionLocked: boolean
  lastSeq: number
}
type ChatMessage = { id: string; userId: string; name: string; text: string; createdAt: string }
type Leader = { rank: number; userId: string; name: string; points: number; predictions: number; pendingPredictions: number }
type PredictionBucket = '0-5' | '6-10' | '11+'
type MyPrediction = {
  id: string
  matchNumber: number
  innings: number
  over: number
  bucket: PredictionBucket
  points: number | null
  actualBucket: PredictionBucket | null
  status: 'pending' | 'scored' | 'void'
}
type MyPredictionHistory = {
  totalPoints: number
  scoredCount: number
  pendingCount: number
  predictions: MyPrediction[]
}

const API = '/api'
const buckets: PredictionBucket[] = ['0-5', '6-10', '11+']
const savedToken = localStorage.getItem('krikbuzz-token')
const savedUser = localStorage.getItem('krikbuzz-user')

async function api<T>(route: string, options: RequestInit = {}, token?: string): Promise<T> {
  const response = await fetch(`${API}${route}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`)
  return result as T
}

function App() {
  const [match, setMatch] = useState<Match | null>(null)
  const [balls, setBalls] = useState<Ball[]>([])
  const [leaders, setLeaders] = useState<Leader[]>([])
  const [myPredictions, setMyPredictions] = useState<MyPredictionHistory | null>(null)
  const [predictionHistoryOpen, setPredictionHistoryOpen] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [user, setUser] = useState<User | null>(() => savedUser ? JSON.parse(savedUser) as User : null)
  const [token, setToken] = useState<string | undefined>(savedToken || undefined)
  const [booted, setBooted] = useState(false)
  const [connection, setConnection] = useState<'connecting' | 'live' | 'offline'>('connecting')
  const [authOpen, setAuthOpen] = useState(false)
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login')
  const [simulating, setSimulating] = useState(false)
  const [error, setError] = useState('')
  const askSignIn = useCallback(() => setAuthOpen(true), [])
  const lastSeq = useRef(0)
  const activeMatchNumber = useRef<number | null>(null)
  const inningsBalls = balls.filter((ball) => ball.innings === match?.innings)
  const thisOverBalls = inningsBalls.filter((ball) => ball.over === (match?.currentOver ?? 1))
  const previousOvers = [...new Set(inningsBalls
    .filter((ball) => ball.over < (match?.currentOver ?? 1))
    .map((ball) => ball.over))]
    .sort((a, b) => b - a)
    .slice(0, 2)
  const historyBalls = inningsBalls.filter((ball) => previousOvers.includes(ball.over))
  const currentPredictionOver = Math.floor((match?.legalBalls || 0) / 6) + 1
  const currentUserPrediction = myPredictions?.predictions.find((prediction) =>
    prediction.matchNumber === match?.matchNumber &&
    prediction.innings === match?.innings &&
    prediction.over === currentPredictionOver &&
    prediction.status !== 'void'
  )

  const refreshLeaderboard = useCallback(async (matchId: string) => {
    const leaderboard = await api<{ leaderboard: Leader[] }>(`/matches/${matchId}/leaderboard`)
    setLeaders(leaderboard.leaderboard)
  }, [])

  const refreshMyPredictions = useCallback(async (matchId: string) => {
    if (!token) {
      setMyPredictions(null)
      return
    }
    const history = await api<MyPredictionHistory>(`/matches/${matchId}/predictions/mine`, {}, token)
    setMyPredictions(history)
  }, [token])

  const refreshPredictionData = useCallback(async (matchId: string) => {
    await Promise.all([
      refreshLeaderboard(matchId),
      refreshMyPredictions(matchId),
    ])
  }, [refreshLeaderboard, refreshMyPredictions])

  const refreshChat = useCallback(async (matchId: string) => {
    const chat = await api<{ messages: ChatMessage[] }>(`/matches/${matchId}/chat`)
    setMessages(chat.messages)
  }, [])

  const refreshSidebars = useCallback(async (matchId: string) => {
    await Promise.all([refreshLeaderboard(matchId), refreshChat(matchId)])
  }, [refreshChat, refreshLeaderboard])

  const refreshMatch = useCallback(async () => {
    const matches = await api<Match[]>('/matches')
    if (matches[0]) setMatch(matches[0])
  }, [])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const [matches, history] = await Promise.all([
          api<Match[]>('/matches'),
          api<{ balls: Ball[] }>('/matches/demo/balls?since=0'),
        ])
        if (!active) return
        setMatch(matches[0] || null)
        activeMatchNumber.current = matches[0]?.matchNumber ?? 1
        setBalls(history.balls.slice(-60).reverse())
        lastSeq.current = history.balls.length ? history.balls[history.balls.length - 1].seq : 0
        await refreshSidebars('demo')
        if (active) setBooted(true)
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : 'Could not load the live match.')
          setBooted(true)
        }
      }
    }
    void load()
    return () => { active = false }
  }, [refreshSidebars])

  useEffect(() => {
    let active = true
    if (!token) {
      setMyPredictions(null)
      return () => { active = false }
    }
    void api<MyPredictionHistory>('/matches/demo/predictions/mine', {}, token)
      .then((history) => { if (active) setMyPredictions(history) })
      .catch((historyError) => {
        if (active) setError(historyError instanceof Error ? historyError.message : 'Could not load your prediction scores.')
      })
    return () => { active = false }
  }, [token])

  useEffect(() => {
    if (!booted) return
    let socket: WebSocket | undefined
    let retryTimer: number | undefined
    let stopped = false
    let hasConnected = false
    let retry = 700
    const connect = () => {
      if (stopped) return
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${protocol}//${window.location.host}/ws?matchId=demo&since=${lastSeq.current}`)
      socket.onopen = () => {
        retry = 700
        setConnection('live')
        if (hasConnected) void refreshChat('demo').catch((chatError) => setError(chatError.message))
        hasConnected = true
      }
      socket.onmessage = (event) => {
        const payload = JSON.parse(event.data) as Ball | { type: 'commentary'; seq: number; commentary: string } | { type: 'chat'; message: ChatMessage }
        if (payload.type === 'ball') {
          const incoming = payload as Ball
          if (incoming.seq <= lastSeq.current) return
          lastSeq.current = incoming.seq
          const incomingMatchNumber = incoming.matchNumber ?? activeMatchNumber.current ?? 1
          const newMatchStarted = incomingMatchNumber !== activeMatchNumber.current
          if (newMatchStarted) {
            activeMatchNumber.current = incomingMatchNumber
            setBalls([incoming])
          } else {
            setBalls((current) => [incoming, ...current].slice(0, 60))
          }
          void refreshMatch().catch((refreshError) => setError(refreshError.message))
          if (newMatchStarted || incoming.leaderboardChanged) {
            void refreshLeaderboard('demo').catch((refreshError) => setError(refreshError.message))
            if (incoming.leaderboardChanged && token) {
              void refreshMyPredictions('demo').catch((historyError) => setError(historyError.message))
            }
          }
        } else if (payload.type === 'commentary') {
          setBalls((current) => current.map((ball) => ball.seq === payload.seq ? { ...ball, commentary: payload.commentary } : ball))
        } else if (payload.type === 'chat') {
          setMessages((current) => [...current.filter((entry) => entry.id !== payload.message.id), payload.message].slice(-50))
        }
      }
      socket.onclose = () => {
        if (stopped) return
        setConnection('offline')
        retryTimer = window.setTimeout(connect, retry)
        retry = Math.min(retry * 1.8, 8000)
      }
      socket.onerror = () => socket?.close()
    }
    connect()
    return () => {
      stopped = true
      if (retryTimer) window.clearTimeout(retryTimer)
      socket?.close()
    }
  }, [booted, refreshChat, refreshLeaderboard, refreshMatch, refreshMyPredictions, token])

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const form = new FormData(event.currentTarget)
    const route = authMode === 'signup' ? '/auth/signup' : '/auth/login'
    const fields = authMode === 'signup'
      ? { name: form.get('name'), email: form.get('email'), password: form.get('password') }
      : { email: form.get('email'), password: form.get('password') }
    try {
      const result = await api<{ token: string; user: User }>(route, { method: 'POST', body: JSON.stringify(fields) })
      localStorage.setItem('krikbuzz-token', result.token)
      localStorage.setItem('krikbuzz-user', JSON.stringify(result.user))
      setToken(result.token)
      setUser(result.user)
      setAuthOpen(false)
      void refreshSidebars('demo').catch((refreshError) => setError(refreshError.message))
    } catch (authError) {
      setError(authError instanceof Error ? authError.message : 'Could not authenticate.')
    }
  }

  function signOut() {
    localStorage.removeItem('krikbuzz-token')
    localStorage.removeItem('krikbuzz-user')
    setToken(undefined)
    setUser(null)
    setMyPredictions(null)
    setPredictionHistoryOpen(false)
    void refreshSidebars('demo').catch((refreshError) => setError(refreshError.message))
  }

  async function simulateBall() {
    if (!token) return
    setSimulating(true)
    setError('')
    try {
      await api('/matches/demo/simulate', { method: 'POST' }, token)
    } catch (simulateError) {
      setError(simulateError instanceof Error ? simulateError.message : 'Could not simulate a ball.')
    } finally {
      setSimulating(false)
    }
  }

  if (!booted) return <main className="loading-screen"><span className="brand-mark">K</span><p>Finding the middle...</p></main>

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />
      <header className="topbar">
        <a className="wordmark" href="#" aria-label="Krikbuzz Live home"><span className="brand-mark">K</span><span>krikbuzz<span className="wordmark-live">LIVE</span></span></a>
        <nav className="main-nav" aria-label="Main navigation">
          <a className="active" href="#match">Match centre</a><a href="#crowd">The crowd</a><a href="#ask">Ask AI</a>
        </nav>
        <div className="top-actions">
          <span className={`connection-pill ${connection}`}><i />{connection === 'live' ? 'LIVE' : connection === 'offline' ? 'RECONNECTING' : 'CONNECTING'}</span>
          {user?.role === 'admin' && <button className="admin-sim-button" onClick={simulateBall} disabled={simulating}>{simulating ? 'SIMULATING' : '＋ BALL'}</button>}
          {user ? <>
            <div className="profile-button"><span>{user.name.slice(0, 1).toUpperCase()}</span><b>{user.name}</b></div>
            <button className="logout-button" type="button" onClick={signOut}>Log out</button>
          </> : <button className="signin-button" onClick={() => { setAuthMode('login'); setAuthOpen(true) }}>Sign in <span>↗</span></button>}
        </div>
      </header>

      <section id="match" className={`match-hero ${match?.status === 'completed' ? 'celebrating' : ''}`}>
        <div className="hero-topline"><span className="eyebrow"><span className="live-dot" /> MATCH {String(match?.matchNumber ?? 1).padStart(2, '0')} <span className="eyebrow-divider">/</span> T20 INTERNATIONAL</span><span className="venue">{match?.venue || 'Wankhede Stadium, Mumbai'} <span>·</span> Innings {match?.innings || 1}{match?.target ? ` · Target ${match.target}` : ''}</span></div>
        {match?.status === 'completed' && match.winner && <div className="match-celebration" role="status" aria-live="polite">
          <span className="celebration-kicker">MATCH COMPLETE</span>
          <strong>{match.winner} WON!</strong>
          <span className="celebration-result">{match.result}</span>
          <div className="celebration-sparks" aria-hidden="true">{Array.from({ length: 8 }, (_, index) => <i className={`spark spark-${index + 1}`} key={index}>✦</i>)}</div>
        </div>}
        <div className="score-grid">
          <div className="team-block team-home"><span className={`team-flag ${match?.battingTeam === 'AUS' ? 'aus-flag' : 'india-flag'}`}><i /><i /><i /></span><div><span className="team-label">{match?.battingTeam || 'IND'} <small>BAT</small></span><div className="score-number">{match?.runs ?? 0}<span className="wickets">/{match?.wickets ?? 0}</span></div></div></div>
          <div className="score-middle"><div className="overs-label">OVERS</div><div className="overs-value">{match?.overs || '0.0'}<span> / 20</span></div><div className="run-rate">RUN RATE <strong>{(match?.runRate ?? 0).toFixed(2)}</strong></div>{match?.target && <div className="target-rate">TARGET <strong>{match.target}</strong></div>}</div>
          <div className="team-block team-away"><div className="team-copy"><span className="team-label">{match?.bowlingTeam || 'AUS'} <small>BOWL</small></span><div className="opponent-name">{match?.bowlingTeam === 'IND' ? 'India' : 'Australia'}</div></div><span className={`team-flag ${match?.bowlingTeam === 'IND' ? 'india-flag' : 'aus-flag'}`}><i /><i /><i /></span></div>
        </div>
        <div className={`match-footer ${match?.status === 'completed' ? 'match-complete' : ''}`}><span><span className="live-dot" /> {match?.status === 'completed' ? 'MATCH COMPLETE' : `INNINGS ${match?.innings || 1} IN PROGRESS`}</span><span>{match?.status === 'completed' ? 'NEXT MATCH STARTS SOON' : <>POWERED BY THE CROWD <b>✳</b></>}</span></div>
        <div className="hero-radar"><span /><span /><span /><b>LIVE<br />BALL</b></div>
      </section>

      {error && <div className="toast-error" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}

      <div className="content-grid">
        <section className="panel feed-panel" aria-labelledby="feed-title">
          <div className="section-head"><div><span className="section-kicker">EVERY BALL, AS IT HAPPENS</span><h1 id="feed-title">The live feed<span className="title-period">.</span></h1></div><span className="live-counter"><i /> BALL BY BALL</span></div>
          <div className="over-strip"><span className="strip-label">THIS OVER</span><div className="over-balls">{thisOverBalls.slice().reverse().map((ball) => <span key={ball.seq} className={`over-chip ${ball.wicket ? 'chip-wicket' : ball.runs === 4 || ball.runs === 6 ? 'chip-boundary' : ''}`}>{ball.wicket ? 'W' : ball.extraType ? `${ball.runs} wd` : ball.runs}</span>)}{thisOverBalls.length === 0 && <span className="muted">Waiting for over {match?.currentOver ?? 1}...</span>}</div><span className="over-arrow">↗</span></div>
          <div className="history-caption">LAST 2 COMPLETED OVERS</div>
          <div className="feed-list">
            {previousOvers.length ? previousOvers.map((overNumber) => {
              const overBalls = historyBalls.filter((ball) => ball.over === overNumber)
              const runs = overBalls.reduce((total, ball) => total + ball.runs, 0)
              const wickets = overBalls.filter((ball) => ball.wicket).length
              return <section className="history-over-group" key={`${match?.innings}-${overNumber}`} aria-label={`Over ${overNumber} history`}>
                <div className="history-over-heading"><span>OVER {String(overNumber).padStart(2, '0')}</span><span>{runs} RUNS · {wickets} WICKETS</span></div>
                {overBalls.map((ball) => <article className="ball-row" key={ball.seq}>
                  <div className="ball-marker"><span className={`ball-result ${ball.wicket ? 'result-wicket' : ball.runs === 4 || ball.runs === 6 ? 'result-boundary' : ''}`}>{ball.wicket ? 'W' : ball.extraType ? `${ball.runs} wd` : ball.runs}</span><span className="ball-sequence">{ball.over}.{ball.ball}</span></div>
                  <div className="ball-copy"><p>{ball.commentary}</p><span>{ball.batter} <i>·</i> {ball.bowler}{ball.extraType ? ` · ${ball.extraType.toUpperCase()}` : ''}</span></div>
                  <time>{new Date(ball.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                </article>)}
              </section>
            }) : <div className="empty-history"><p>Completed overs will appear here.</p><small>Only the latest two are kept in view.</small></div>}
          </div>
          <div className="feed-foot"><span>Showing at most two completed overs</span><span>SEQ <b>{lastSeq.current.toString().padStart(4, '0')}</b></span></div>
        </section>

        <aside className="right-rail">
          <PredictionCard match={match} token={token} existingPrediction={currentUserPrediction} askSignIn={askSignIn} onError={setError} onRefresh={() => {
            if (match) void refreshPredictionData(match.id).catch((refreshError) => setError(refreshError.message))
          }} />
          <section className="panel leaderboard-panel" aria-labelledby="leader-title">
            <div className="compact-head"><div><span className="section-kicker">ALL-TIME STANDINGS</span><h2 id="leader-title">Fan leaderboard</h2></div><span className="trophy">✳</span></div>
            {leaders.length ? <ol className="leader-list">{leaders.slice(0, 4).map((entry) => <li key={entry.rank}><span className={`leader-rank rank-${entry.rank}`}>{String(entry.rank).padStart(2, '0')}</span><span className="leader-avatar">{entry.name.slice(0, 1).toUpperCase()}</span><span className="leader-name">{entry.name}{user?.id === entry.userId && <small> YOU</small>}</span><span className="leader-score"><b>{entry.points}</b><small>PTS</small><small>{entry.predictions} SCORED · {entry.pendingPredictions} PENDING</small></span></li>)}</ol> : <div className="leader-empty"><span>◎</span><p>Predict the next over to join the board.</p><small>Your entry appears now; points post when that over ends.</small></div>}
            <div className="points-note"><span>✦</span> 10 pts exact <i>·</i> 3 pts one bucket away</div>
            <button className="prediction-history-toggle" type="button" aria-expanded={Boolean(user && predictionHistoryOpen)} onClick={() => {
              if (!user) {
                askSignIn()
                return
              }
              setPredictionHistoryOpen((open) => !open)
            }}>
              <span><small>MY PREDICTIONS</small><b>{user ? 'See your picks and results' : 'Sign in to check your scores'}</b></span>
              <strong>{user ? `${myPredictions?.totalPoints ?? 0} PTS` : '↗'}</strong>
              <i aria-hidden="true">{predictionHistoryOpen ? '−' : '+'}</i>
            </button>
            {user && predictionHistoryOpen && <section className="prediction-history" aria-label="Your prediction history" aria-live="polite">
              {myPredictions ? <>
                <p className="prediction-history-summary">{myPredictions.scoredCount} scored <i>·</i> {myPredictions.pendingCount} pending</p>
                {myPredictions.predictions.length ? <ol>{myPredictions.predictions.map((prediction) => <li key={prediction.id}>
                  <span><b>Match {String(prediction.matchNumber).padStart(2, '0')} · Innings {prediction.innings} · Over {String(prediction.over).padStart(2, '0')}</b><small>You picked {prediction.bucket}{prediction.actualBucket ? ` · Actual ${prediction.actualBucket}` : ''}</small></span>
                  <strong className={`prediction-history-result ${prediction.status}`}>{prediction.status === 'scored' ? `+${prediction.points} pts` : prediction.status === 'pending' ? 'PENDING' : 'NO SCORE'}</strong>
                </li>)}</ol> : <p className="prediction-history-empty">No predictions yet. Pick a runs bucket before the next over starts.</p>}
              </> : <p className="prediction-history-empty">Loading your prediction scores...</p>}
            </section>}
          </section>
          <AskCard matchId={match?.id || 'demo'} />
        </aside>
      </div>

      <section id="crowd" className="crowd-panel panel">
        <div className="crowd-heading"><div><span className="section-kicker">THE STANDS ARE OPEN</span><h2>One match. <em>A million feelings.</em></h2><p>Keep it kind. Keep it cricket.</p></div><div className="crowd-count"><span className="live-dot" /> FAN CHAT <b>{messages.length.toString().padStart(2, '0')}</b></div></div>
        <ChatPanel messages={messages} token={token} askSignIn={askSignIn} onError={setError} />
      </section>
      <footer className="page-footer"><span className="wordmark footer-mark"><span className="brand-mark">K</span><span>krikbuzz<span className="wordmark-live">LIVE</span></span></span><span>MADE FOR THE MOMENT <b>✳</b></span><span>LIVE SCORE · LIVE ENERGY</span></footer>

      {authOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setAuthOpen(false) }}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
        <button className="modal-close" onClick={() => setAuthOpen(false)} aria-label="Close">×</button><span className="section-kicker">YOUR SEAT IS WAITING</span><h2 id="auth-title">{authMode === 'login' ? 'Welcome back.' : 'Join the noise.'}</h2><p>Sign in to call the over and join the stands.</p>{error && <p className="auth-error" role="alert">{error}</p>}
        <form onSubmit={submitAuth}>{authMode === 'signup' && <label>Your name<input required name="name" autoComplete="name" placeholder="How fans know you" /></label>}<label>Email address<input required name="email" type="email" autoComplete="email" placeholder="you@example.com" /></label><label>Password<input required name="password" type="password" minLength={authMode === 'signup' ? 8 : undefined} autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} placeholder={authMode === 'signup' ? 'At least 8 characters' : 'Your password'} /></label><button className="primary-button auth-submit" type="submit">{authMode === 'login' ? 'Sign in' : 'Create account'} <span>↗</span></button></form>
        <button className="text-switch" onClick={() => setAuthMode(authMode === 'login' ? 'signup' : 'login')}>{authMode === 'login' ? 'New around here? Create an account' : 'Already a fan? Sign in'}</button>
      </section></div>}
    </main>
  )
}

function PredictionCard({ match, token, existingPrediction, askSignIn, onError, onRefresh }: {
  match: Match | null; token?: string; existingPrediction?: MyPrediction; askSignIn: () => void; onError: (message: string) => void; onRefresh: () => void
}) {
  const [selected, setSelected] = useState<PredictionBucket | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const over = Math.floor((match?.legalBalls || 0) / 6) + 1
  const isLocked = match?.status !== 'live' || match?.predictionLocked || (match?.legalBalls || 0) >= 120

  async function predict() {
    if (!token) return askSignIn()
    if (!selected || !match) return
    setSubmitting(true)
    onError('')
    try {
      await api(`/matches/${match.id}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ innings: match.innings, over, bucket: selected }),
      }, token)
      setSubmitted(true)
      onRefresh()
    } catch (requestError) {
      onError(requestError instanceof Error ? requestError.message : 'Prediction could not be saved.')
    } finally {
      setSubmitting(false)
    }
  }

  useEffect(() => {
    setSubmitted(Boolean(existingPrediction))
    setSelected(existingPrediction?.bucket || null)
  }, [existingPrediction?.bucket, existingPrediction?.id, match?.matchNumber, match?.innings, over])

  return <section className="panel prediction-panel" aria-labelledby="prediction-title">
    <div className="prediction-top"><span className="prediction-icon">↗</span><span className="section-kicker">CALL YOUR SHOT</span><span className={`lock-state ${isLocked ? 'locked' : ''}`}><i />{match?.status === 'completed' ? 'MATCH ENDED' : isLocked ? 'LOCKED' : 'OPEN'}</span></div>
    <h2 id="prediction-title">How many runs in this over<span className="title-period">?</span></h2>
    <p className="prediction-sub">Over {String(over).padStart(2, '0')} <span>·</span> Pick the runs bucket</p>
    <div className="bucket-options" role="group" aria-label="Choose runs for the over">{buckets.map((bucket, index) => <button key={bucket} aria-pressed={selected === bucket} disabled={isLocked || submitted} className={`bucket-button ${selected === bucket ? 'selected' : ''}`} onClick={() => setSelected(bucket)}><span>{bucket}</span><small>{['STEADY', 'MOMENTUM', 'FIREWORKS'][index]}</small></button>)}</div>
    <button className="primary-button predict-button" disabled={!selected || isLocked || submitted || submitting} onClick={predict}>{submitted ? 'Prediction locked in' : submitting ? 'Sending...' : 'Lock prediction'} <span>{submitted ? '✓' : '↗'}</span></button>
    <div className="prediction-foot"><span>✦</span> 10 for exact <i>·</i> 3 for adjacent</div>
  </section>
}

const AskCard = memo(function AskCard({ matchId }: { matchId: string }) {
  const [question, setQuestion] = useState('')
  const [history, setHistory] = useState<{ question: string; answer: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const historyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (historyRef.current) historyRef.current.scrollTop = historyRef.current.scrollHeight
  }, [history.length])

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const submittedQuestion = question.trim()
    setLoading(true)
    setError('')
    try {
      const result = await api<{ answer: string }>(`/matches/${matchId}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: submittedQuestion }),
      })
      setHistory((current) => [...current, { question: submittedQuestion, answer: result.answer }].slice(-8))
      setQuestion('')
    } catch (askError) {
      setError(askError instanceof Error ? askError.message : 'Try that question again.')
    } finally {
      setLoading(false)
    }
  }

  return <section id="ask" className="ask-panel panel" aria-labelledby="ask-title">
    <div className="ask-title-row"><span className="ai-spark">✳</span><div><span className="section-kicker">GROUNDED IN THE GAME</span><h2 id="ask-title">Ask the match</h2></div><span className="ai-tag">AI</span></div>
    <p className="ask-prompt">Search players, squads, coaches and match stats.</p>
    <form className="ask-form" onSubmit={ask}><label className="sr-only" htmlFor="match-question">Ask a question about any recorded match statistic</label><input id="match-question" value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Ask a player, over or match stat..." maxLength={300} /><button disabled={!question.trim() || loading} aria-label="Ask question">{loading ? '…' : '↗'}</button></form>
    {history.length > 0 && <div className="ask-conversation" ref={historyRef} aria-live="polite" aria-label="Match questions and answers">{history.map((entry, index) => <article className="ask-turn" key={`${index}-${entry.question}`}><span className="ask-question">YOU <i>·</i> {entry.question}</span><div className="answer-card"><span>THE MATCH SAYS</span><p>{entry.answer}</p></div></article>)}</div>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="suggestion-row">
      <button onClick={() => setQuestion('Show the playing XI and coaches')}>Playing XI <span>↗</span></button>
      <button onClick={() => setQuestion('Who are the coaches?')}>Coaches <span>↗</span></button>
      <button onClick={() => setQuestion('Show all player stats')}>Player stats <span>↗</span></button>
      <button onClick={() => setQuestion('Show the full scorecard')}>Full scorecard <span>↗</span></button>
    </div>
  </section>
})

const ChatPanel = memo(function ChatPanel({ messages, token, askSignIn, onError }: {
  messages: ChatMessage[]; token?: string; askSignIn: () => void; onError: (message: string) => void
}) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [messages.length])

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!token) return askSignIn()
    if (!text.trim()) return
    setSending(true)
    onError('')
    try {
      const result = await api<{ message: ChatMessage }>('/matches/demo/chat', {
        method: 'POST',
        body: JSON.stringify({ text }),
      }, token)
      setText('')
      if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
      void result
    } catch (sendError) {
      onError(sendError instanceof Error ? sendError.message : 'Message could not be sent.')
    } finally {
      setSending(false)
    }
  }

  return <div className="chat-window">
    <div className="chat-messages" ref={listRef} aria-live="polite" aria-label="Fan chat messages">{messages.length ? messages.slice(-30).map((message) => <article key={message.id} className={`chat-message ${message.userId === 'system' ? 'system-message' : ''}`}><span className="chat-avatar">{message.name.slice(0, 1).toUpperCase()}</span><div><div className="chat-meta"><b>{message.name}</b><time>{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div><p>{message.text}</p></div></article>) : <div className="chat-empty"><span>◌</span><p>First cheer is yours.</p><small>Make some noise for your side.</small></div>}</div>
    <form className="chat-form" onSubmit={send}><span className="chat-form-mark">✳</span><label className="sr-only" htmlFor="fan-message">Write a fan chat message</label><input id="fan-message" maxLength={280} value={text} onChange={(event) => setText(event.target.value)} placeholder={token ? 'Say something about the game...' : 'Sign in to join the conversation'} /><span className="char-count">{text.length}/280</span><button disabled={!text.trim() || sending} aria-label="Send message">{sending ? '…' : '↑'}</button></form>
  </div>
})

export default App
