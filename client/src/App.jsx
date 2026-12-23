import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  Play,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  StepForward,
  Trophy,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  apiFetch,
  cacheScorecard,
  clearAuth,
  getCachedScorecard,
  getStoredAuth,
  saveAuth,
} from './api';

const MATCH_ID = 'demo';
const BUCKETS = ['0-5', '6-10', '11+'];

function ballBadgeText(b) {
  if (b.isWicket) return 'W';
  if (b.extraType === 'wd') return `${b.totalRuns}wd`;
  if (b.extraType === 'nb') return `${b.totalRuns}nb`;
  return String(b.runsOffBat);
}

function ballBadgeClass(b) {
  if (b.isWicket) return 'ball-pill wicket';
  if (b.runsOffBat === 6) return 'ball-pill six';
  if (b.runsOffBat === 4) return 'ball-pill four';
  return 'ball-pill';
}

export default function App() {
  const [auth, setAuth] = useState(() => getStoredAuth());
  const [authModal, setAuthModal] = useState(null); // 'login' | 'signup' | null
  const [authForm, setAuthForm] = useState({ name: '', email: '', password: '' });
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  const [match, setMatch] = useState(() => getCachedScorecard());
  const [inningsSummaries, setInningsSummaries] = useState([]);
  const [balls, setBalls] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [wsStatus, setWsStatus] = useState('reconnecting'); // 'live' | 'reconnecting' | 'offline'

  const [activeTab, setActiveTab] = useState('feed'); // 'feed' | 'predict' | 'chat' | 'ask'
  const [showScorecardTable, setShowScorecardTable] = useState(false);

  // Predictions & Leaderboard
  const [selectedBucket, setSelectedBucket] = useState('6-10');
  const [myPredictions, setMyPredictions] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [predStatus, setPredStatus] = useState({ type: '', text: '' });

  // Chat
  const [chatMessages, setChatMessages] = useState([]);
  const [chatText, setChatText] = useState('');
  const [chatError, setChatError] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  // Ask the Match
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [askError, setAskError] = useState('');
  const [askBusy, setAskBusy] = useState(false);
  const [listening, setListening] = useState(false);

  // Wicket push notifications
  const [wicketAlerts, setWicketAlerts] = useState(
    () => typeof Notification !== 'undefined' && Notification.permission === 'granted'
  );

  const lastSeqRef = useRef(0);
  const wicketAlertsRef = useRef(wicketAlerts);
  wicketAlertsRef.current = wicketAlerts;

  async function loadSnapshot() {
    try {
      setLoadError('');
      const [matchRes, ballsRes, lbRes, chatRes] = await Promise.all([
        apiFetch(`/api/matches/${MATCH_ID}`),
        apiFetch(`/api/matches/${MATCH_ID}/balls?since=0`),
        apiFetch(`/api/matches/${MATCH_ID}/leaderboard`),
        apiFetch(`/api/matches/${MATCH_ID}/chat`),
      ]);
      setMatch(matchRes.match);
      cacheScorecard(matchRes.match);
      setInningsSummaries(matchRes.inningsSummaries || []);
      const sortedBalls = (ballsRes.balls || []).slice().sort((a, b) => a.seq - b.seq);
      setBalls(sortedBalls);
      if (sortedBalls.length > 0) {
        lastSeqRef.current = sortedBalls[sortedBalls.length - 1].seq;
      }
      setLeaderboard(lbRes.leaderboard || []);
      setChatMessages(chatRes.messages || []);
    } catch (err) {
      if (!navigator.onLine) {
        setWsStatus('offline');
        setLoadError('Offline mode: showing last cached scorecard.');
      } else {
        setLoadError(err.message || 'Failed to load match');
      }
    } finally {
      setLoading(false);
    }
  }

  async function loadMyPredictions() {
    if (!auth.token) {
      setMyPredictions([]);
      return;
    }
    try {
      const res = await apiFetch(`/api/matches/${MATCH_ID}/predictions/me`);
      setMyPredictions(res.predictions || []);
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadSnapshot();
  }, []);

  useEffect(() => {
    loadMyPredictions();
  }, [auth.token]);

  // WebSocket with automatic reconnect & since=<seq> replay
  useEffect(() => {
    let ws;
    let reconnectTimer;
    let cancelled = false;
    let retryMs = 800;

    function connect() {
      if (cancelled) return;
      if (!navigator.onLine) {
        setWsStatus('offline');
        reconnectTimer = setTimeout(connect, 3000);
        return;
      }

      setWsStatus('reconnecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws?matchId=${MATCH_ID}&since=${lastSeqRef.current}`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        retryMs = 800;
        setWsStatus('live');
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'ball') {
            lastSeqRef.current = Math.max(lastSeqRef.current, msg.seq);
            setBalls((prev) => {
              if (prev.some((b) => b.seq === msg.seq)) return prev;
              const next = [...prev, msg];
              return next.slice(-150);
            });
            // Refresh scorecard accurately from server or update optimistically
            apiFetch(`/api/matches/${MATCH_ID}`)
              .then((res) => {
                setMatch(res.match);
                cacheScorecard(res.match);
                setInningsSummaries(res.inningsSummaries || []);
              })
              .catch(() => {});

            if (msg.isWicket && wicketAlertsRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              new Notification('WICKET! Krikbuzz Live', {
                body: `${msg.batsman} ${msg.dismissalText || 'OUT'}! (${msg.battingTeam})`,
              });
            }
          } else if (msg.type === 'commentary') {
            setBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b))
            );
          } else if (msg.type === 'chat') {
            setChatMessages((prev) => [...prev, msg.message].slice(-60));
          } else if (msg.type === 'leaderboard') {
            setLeaderboard(msg.leaderboard || []);
            loadMyPredictions();
          } else if (msg.type === 'innings_summary') {
            setInningsSummaries((prev) => {
              const filtered = prev.filter((s) => s.innings !== msg.innings);
              return [...filtered, msg].sort((a, b) => a.innings - b.innings);
            });
          } else if (msg.type === 'match_reset') {
            setBalls([]);
            setInningsSummaries([]);
            setMyPredictions([]);
            loadSnapshot();
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setWsStatus(navigator.onLine ? 'reconnecting' : 'offline');
        reconnectTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 1.5, 5000);
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connect();
    const onOnline = () => connect();
    const onOffline = () => setWsStatus('offline');
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      cancelled = true;
      clearTimeout(reconnectTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (ws) ws.close();
    };
  }, []);

  const recentBalls = useMemo(() => balls.slice(-8), [balls]);
  const reversedBalls = useMemo(() => balls.slice().reverse(), [balls]);

  async function handleAuthSubmit(e) {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const endpoint = authModal === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const payload =
        authModal === 'signup'
          ? { name: authForm.name, email: authForm.email, password: authForm.password }
          : { email: authForm.email, password: authForm.password };
      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      saveAuth(res.token, res.user);
      setAuth({ token: res.token, user: res.user });
      setAuthModal(null);
      setAuthForm({ name: '', email: '', password: '' });
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  function handleLogout() {
    clearAuth();
    setAuth({ token: null, user: null });
    setMyPredictions([]);
  }

  async function handleSubmitPrediction(e) {
    e.preventDefault();
    setPredStatus({ type: '', text: '' });
    if (!auth.token) {
      setAuthModal('login');
      return;
    }
    if (!match?.nextPredictableOver) {
      setPredStatus({ type: 'error', text: 'No upcoming over open for predictions.' });
      return;
    }
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        body: JSON.stringify({
          innings: match.currentInnings,
          over: match.nextPredictableOver,
          bucket: selectedBucket,
        }),
      });
      setPredStatus({
        type: 'info',
        text: `Locked in ${selectedBucket} runs for Innings ${match.currentInnings}, Over ${match.nextPredictableOver}!`,
      });
      loadMyPredictions();
    } catch (err) {
      setPredStatus({ type: 'error', text: err.message });
    }
  }

  async function handleSendChat(e) {
    e.preventDefault();
    setChatError('');
    if (!auth.token) {
      setAuthModal('login');
      return;
    }
    if (!chatText.trim()) return;
    setChatBusy(true);
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text: chatText.trim() }),
      });
      setChatText('');
    } catch (err) {
      setChatError(err.message);
    } finally {
      setChatBusy(false);
    }
  }

  async function handleAsk(customQuestion) {
    const q = (customQuestion ?? question).trim();
    if (!q) return;
    setAskError('');
    setAskBusy(true);
    try {
      const res = await apiFetch(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: q }),
      });
      setAnswer(res.answer);
      if (customQuestion) setQuestion(customQuestion);
    } catch (err) {
      setAskError(err.message);
    } finally {
      setAskBusy(false);
    }
  }

  function handleVoiceAsk() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setAskError('Voice recognition is not supported in this browser.');
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    setListening(true);
    setAskError('');
    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      setQuestion(transcript);
      if (transcript) handleAsk(transcript);
    };
    recognition.onerror = () => {
      setAskError('Could not capture voice input. Try typing your question.');
    };
    recognition.onend = () => setListening(false);
    recognition.start();
  }

  async function toggleWicketAlerts() {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') {
      setWicketAlerts((v) => !v);
      return;
    }
    const perm = await Notification.requestPermission();
    setWicketAlerts(perm === 'granted');
  }

  async function handleAdminSimulate(action) {
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      loadSnapshot();
    } catch (err) {
      setLoadError(err.message);
    }
  }

  const activeInn = match?.activeInnings;
  const lastBall = match?.lastBall;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-logo" aria-hidden="true">K</div>
          <div>
            <h1>Krikbuzz Live</h1>
            <span className={`status-pill ${wsStatus}`} role="status" aria-live="polite">
              {wsStatus === 'live' && <><span className="pulse-dot" /> Live</>}
              {wsStatus === 'reconnecting' && <><Wifi size={12} /> Reconnecting</>}
              {wsStatus === 'offline' && <><WifiOff size={12} /> Offline</>}
            </span>
          </div>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={toggleWicketAlerts}
            aria-label={wicketAlerts ? 'Disable wicket push alerts' : 'Enable wicket push alerts'}
            title="Wicket push notifications"
          >
            {wicketAlerts ? <Bell size={15} /> : <BellOff size={15} />}
            <span>Wicket Alerts</span>
          </button>

          {auth.user?.role === 'admin' && (
            <>
              <button type="button" className="btn btn-sm" onClick={() => handleAdminSimulate('step')}>
                <StepForward size={14} /> Bowl
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => handleAdminSimulate(match?.simulatorRunning ? 'stop' : 'start')}
              >
                {match?.simulatorRunning ? <Square size={14} /> : <Play size={14} />}
                {match?.simulatorRunning ? 'Pause' : 'Resume'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => handleAdminSimulate('reset')}>
                <RotateCcw size={14} /> Reset
              </button>
            </>
          )}

          {auth.user ? (
            <button type="button" className="btn btn-sm" onClick={handleLogout}>
              <LogOut size={14} />
              <span>{auth.user.name}</span>
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAuthModal('login')}>
              <LogIn size={14} />
              <span>Sign In</span>
            </button>
          )}
        </div>
      </header>

      {loadError && <div className="alert alert-error" role="alert">{loadError}</div>}

      {/* Live Scoreboard */}
      <section className="scoreboard-card" aria-label="Live Scoreboard" aria-live="polite">
        {loading && !match ? (
          <div className="empty-state">Loading live match centre…</div>
        ) : match ? (
          <>
            <p className="match-title">
              {match.title} • Innings {match.currentInnings} of 2 ({match.oversLimit} overs)
            </p>
            <div className="score-header">
              <div>
                <div className="score-main">
                  <span className="team-tag">{activeInn?.battingTeam}</span>
                  <span className="big-score">
                    {activeInn?.runs ?? 0}/{activeInn?.wickets ?? 0}
                  </span>
                  <span className="overs-text">({activeInn?.overs ?? '0.0'} ov)</span>
                </div>
                <div className="score-meta">
                  <span className="meta-chip">CRR: {activeInn?.runRate ?? 0}</span>
                  {match.target !== null && (
                    <span className="meta-chip">
                      Target: {match.target} • Need {match.runsNeeded} off {match.ballsRemaining}b
                    </span>
                  )}
                  {match.resultText && <span className="meta-chip">{match.resultText}</span>}
                </div>
              </div>

              {lastBall && (
                <div className="score-meta">
                  <span className="meta-chip">
                    Bat: <strong>{lastBall.batsman}</strong>* &amp; {lastBall.nonStriker}
                  </span>
                  <span className="meta-chip">
                    Bowl: <strong>{lastBall.bowler}</strong>
                  </span>
                </div>
              )}
            </div>

            <div className="recent-balls-strip" aria-label="Recent deliveries">
              {recentBalls.length === 0 ? (
                <span style={{ color: 'var(--muted)', fontSize: '0.82rem' }}>Waiting for first delivery…</span>
              ) : (
                recentBalls.map((b) => (
                  <span key={b.seq} className={ballBadgeClass(b)} title={b.commentary}>
                    {ballBadgeText(b)}
                  </span>
                ))
              )}
            </div>
          </>
        ) : (
          <div className="empty-state">No live match data available.</div>
        )}
      </section>

      {/* Mobile Tabs */}
      <nav className="tabs-bar mobile-only" role="tablist" aria-label="Match sections">
        {[
          { id: 'feed', label: 'Live' },
          { id: 'predict', label: 'Predict' },
          { id: 'chat', label: 'Chat' },
          { id: 'ask', label: 'Ask AI' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={activeTab === t.id}
            className={`tab-btn ${activeTab === t.id ? 'active' : ''}`}
            onClick={() => setActiveTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <main className="panel-grid">
        {/* Left Column: Ball-by-Ball Commentary & Scorecard */}
        <section
          className="card"
          style={{ display: activeTab === 'feed' || window.innerWidth >= 920 ? 'block' : 'none' }}
          aria-label="Ball by ball feed"
        >
          <div className="card-title">
            <span>Ball-by-Ball Commentary</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowScorecardTable((s) => !s)}
            >
              {showScorecardTable ? 'Show Commentary' : 'Full Scorecard'}
            </button>
          </div>

          {inningsSummaries.map((sum) => (
            <div key={sum.innings} className="alert alert-info" style={{ marginBottom: 10 }}>
              <strong>
                Innings {sum.innings} Summary ({sum.battingTeam}: {sum.totalRuns}/{sum.wickets} in {sum.overs} ov)
              </strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {sum.highlights.map((h, i) => (
                  <li key={i}>{h}</li>
                ))}
              </ul>
            </div>
          ))}

          {showScorecardTable && activeInn ? (
            <div>
              <h3 style={{ fontSize: '0.88rem', margin: '8px 0' }}>Batting ({activeInn.battingTeam})</h3>
              <table className="table">
                <thead>
                  <tr>
                    <th>Batter</th>
                    <th>R</th>
                    <th>B</th>
                    <th>4s</th>
                    <th>6s</th>
                    <th>SR</th>
                  </tr>
                </thead>
                <tbody>
                  {activeInn.battingCard.map((bat) => (
                    <tr key={bat.name}>
                      <td>
                        <div>{bat.name}</div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>{bat.dismissalText}</div>
                      </td>
                      <td>{bat.runs}</td>
                      <td>{bat.balls}</td>
                      <td>{bat.fours}</td>
                      <td>{bat.sixes}</td>
                      <td>{bat.strikeRate}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <h3 style={{ fontSize: '0.88rem', margin: '14px 0 8px' }}>Bowling ({activeInn.bowlingTeam})</h3>
              <table className="table">
                <thead>
                  <tr>
                    <th>Bowler</th>
                    <th>O</th>
                    <th>R</th>
                    <th>W</th>
                    <th>Econ</th>
                  </tr>
                </thead>
                <tbody>
                  {activeInn.bowlingCard.map((bowl) => (
                    <tr key={bowl.name}>
                      <td>{bowl.name}</td>
                      <td>{bowl.overs}</td>
                      <td>{bowl.runs}</td>
                      <td>{bowl.wickets}</td>
                      <td>{bowl.economy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : reversedBalls.length === 0 ? (
            <div className="empty-state">No deliveries yet. The simulator bowls every ~2.5 seconds.</div>
          ) : (
            <div className="feed-list">
              {reversedBalls.map((b) => (
                <article
                  key={b.seq}
                  className={`feed-item ${b.isWicket ? 'wicket' : b.runsOffBat >= 4 ? 'boundary' : ''}`}
                >
                  <div className="over-badge">
                    <span>{b.over - 1}.{b.ball}</span>
                    <span className={ballBadgeClass(b)}>{ballBadgeText(b)}</span>
                  </div>
                  <div>
                    <div style={{ fontSize: '0.88rem', lineHeight: 1.4 }}>{b.commentary}</div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--muted)', marginTop: 4 }}>
                      Inn {b.innings} • Seq #{b.seq}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        {/* Right Column: Predictions, Chat, Ask the Match */}
        <div className="desktop-stack">
          {/* Predictions & Leaderboard */}
          <section
            className="card"
            style={{ display: activeTab === 'predict' || window.innerWidth >= 920 ? 'block' : 'none' }}
            aria-label="Over Predictions and Leaderboard"
          >
            <div className="card-title">
              <span>Over Prediction</span>
              <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>
                10 pts exact • 3 pts adjacent
              </span>
            </div>

            {match?.nextPredictableOver ? (
              <form onSubmit={handleSubmitPrediction}>
                <div style={{ fontSize: '0.84rem', color: 'var(--muted)' }}>
                  Predict runs in <strong>Innings {match.currentInnings}, Over {match.nextPredictableOver}</strong>:
                </div>
                <div className="bucket-grid" role="radiogroup" aria-label="Runs bucket">
                  {BUCKETS.map((b) => (
                    <button
                      key={b}
                      type="button"
                      className={`bucket-btn ${selectedBucket === b ? 'selected' : ''}`}
                      onClick={() => setSelectedBucket(b)}
                    >
                      {b} runs
                    </button>
                  ))}
                </div>
                <button type="submit" className="btn btn-primary" style={{ width: '100%' }}>
                  {auth.token ? 'Lock Prediction' : 'Sign in to Predict'}
                </button>
              </form>
            ) : (
              <div className="empty-state">All overs in this innings have started.</div>
            )}

            {predStatus.text && (
              <div className={`alert ${predStatus.type === 'error' ? 'alert-error' : 'alert-info'}`}>
                {predStatus.text}
              </div>
            )}

            {myPredictions.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 700, marginBottom: 4 }}>Your Predictions</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {myPredictions.slice(0, 5).map((p) => (
                    <span key={p.id} className="meta-chip" style={{ fontSize: '0.75rem' }}>
                      Inn {p.innings} Ov {p.over}: {p.bucket} {p.scored ? `(+${p.points}pt)` : '(pending)'}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <div className="card-title" style={{ marginTop: 16 }}>
              <span><Trophy size={15} style={{ verticalAlign: 'text-bottom' }} /> Leaderboard</span>
            </div>
            {leaderboard.length === 0 ? (
              <div className="empty-state">No predictions scored yet.</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Fan</th>
                    <th>Exact</th>
                    <th>Pts</th>
                  </tr>
                </thead>
                <tbody>
                  {leaderboard.slice(0, 6).map((row) => (
                    <tr key={row.userId}>
                      <td>{row.rank}</td>
                      <td>{row.name}</td>
                      <td>{row.exactHits}</td>
                      <td><strong>{row.points}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* Fan Chat */}
          <section
            className="card"
            style={{ display: activeTab === 'chat' || window.innerWidth >= 920 ? 'block' : 'none' }}
            aria-label="Live Fan Chat"
          >
            <div className="card-title">
              <span><MessageSquare size={15} style={{ verticalAlign: 'text-bottom' }} /> Fan Chat</span>
              <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>AI Moderated</span>
            </div>

            <div className="chat-list" aria-live="polite">
              {chatMessages.length === 0 ? (
                <div className="empty-state">No messages yet. Start the banter!</div>
              ) : (
                chatMessages.map((m) => (
                  <div key={m.id} className="chat-msg">
                    <span className="chat-author">{m.userName}:</span>
                    <span>{m.text}</span>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={handleSendChat} className="input-row">
              <label htmlFor="chat-input" className="sr-only">Fan chat message</label>
              <input
                id="chat-input"
                className="input"
                placeholder={auth.token ? 'Say something about the match…' : 'Sign in to chat…'}
                value={chatText}
                onChange={(e) => setChatText(e.target.value)}
                disabled={chatBusy}
              />
              <button type="submit" className="btn btn-primary" disabled={chatBusy} aria-label="Send message">
                <Send size={15} />
              </button>
            </form>
            {chatError && <div className="alert alert-error" role="alert">{chatError}</div>}
          </section>

          {/* Ask the Match */}
          <section
            className="card"
            style={{ display: activeTab === 'ask' || window.innerWidth >= 920 ? 'block' : 'none' }}
            aria-label="Ask the Match AI"
          >
            <div className="card-title">
              <span><Sparkles size={15} style={{ verticalAlign: 'text-bottom' }} /> Ask the Match</span>
              <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>Grounded in Live Data</span>
            </div>

            <div className="chips">
              {[
                'Who is the top scorer?',
                'Who is the best bowler?',
                'What is the score and run rate?',
                'How many fours and sixes?',
              ].map((q) => (
                <button key={q} type="button" className="chip" onClick={() => handleAsk(q)}>
                  {q}
                </button>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAsk();
              }}
              className="input-row"
            >
              <label htmlFor="ask-input" className="sr-only">Ask a question about the match</label>
              <input
                id="ask-input"
                className="input"
                placeholder="Ask stats, top scorer, target…"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                disabled={askBusy}
              />
              <button
                type="button"
                className="btn"
                onClick={handleVoiceAsk}
                aria-label="Ask by voice"
                title="Voice Ask"
              >
                <Mic size={15} color={listening ? '#ef4444' : 'currentColor'} />
              </button>
              <button type="submit" className="btn btn-primary" disabled={askBusy}>
                {askBusy ? '…' : 'Ask'}
              </button>
            </form>

            {askError && <div className="alert alert-error" role="alert">{askError}</div>}
            {answer && (
              <div className="alert alert-info" role="status">
                {answer}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Auth Modal */}
      {authModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Authentication">
          <div className="modal">
            <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>
              {authModal === 'signup' ? 'Create Fan Account' : 'Sign In to Krikbuzz Live'}
            </h2>
            <form onSubmit={handleAuthSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {authModal === 'signup' && (
                <div>
                  <label htmlFor="auth-name" style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Name</label>
                  <input
                    id="auth-name"
                    className="input"
                    required
                    value={authForm.name}
                    onChange={(e) => setAuthForm((f) => ({ ...f, name: e.target.value }))}
                  />
                </div>
              )}
              <div>
                <label htmlFor="auth-email" style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Email</label>
                <input
                  id="auth-email"
                  type="email"
                  className="input"
                  required
                  value={authForm.email}
                  onChange={(e) => setAuthForm((f) => ({ ...f, email: e.target.value }))}
                />
              </div>
              <div>
                <label htmlFor="auth-password" style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Password</label>
                <input
                  id="auth-password"
                  type="password"
                  className="input"
                  required
                  minLength={6}
                  value={authForm.password}
                  onChange={(e) => setAuthForm((f) => ({ ...f, password: e.target.value }))}
                />
              </div>
              {authError && <div className="alert alert-error">{authError}</div>}
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={authBusy}>
                  {authBusy ? 'Please wait…' : authModal === 'signup' ? 'Sign Up' : 'Sign In'}
                </button>
                <button type="button" className="btn" onClick={() => setAuthModal(null)}>
                  Cancel
                </button>
              </div>
            </form>
            <div style={{ marginTop: 12, fontSize: '0.82rem', color: 'var(--muted)', textAlign: 'center' }}>
              {authModal === 'login' ? (
                <>
                  New fan?{' '}
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', color: 'var(--emerald)', cursor: 'pointer', padding: 0 }}
                    onClick={() => {
                      setAuthError('');
                      setAuthModal('signup');
                    }}
                  >
                    Create an account
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{' '}
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', color: 'var(--emerald)', cursor: 'pointer', padding: 0 }}
                    onClick={() => {
                      setAuthError('');
                      setAuthModal('login');
                    }}
                  >
                    Sign in
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
