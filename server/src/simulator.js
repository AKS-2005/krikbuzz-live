const { getDb } = require('./db');
const { formatBall, computeScorecard } = require('./scorecard');
const { deterministicCommentary, generateBallCommentary, generateInningsSummary } = require('./ai');
const { scoreCompletedOver, getLeaderboard } = require('./predictions');

const TEAMS = {
  India: {
    batters: [
      'Rohit Sharma',
      'Yashasvi Jaiswal',
      'Virat Kohli',
      'Suryakumar Yadav',
      'Hardik Pandya',
      'Rinku Singh',
      'Ravindra Jadeja',
      'Axar Patel',
      'Jasprit Bumrah',
      'Arshdeep Singh',
      'Kuldeep Yadav',
    ],
    bowlers: ['Jasprit Bumrah', 'Arshdeep Singh', 'Hardik Pandya', 'Kuldeep Yadav', 'Ravindra Jadeja'],
  },
  Australia: {
    batters: [
      'Travis Head',
      'Mitchell Marsh',
      'Steve Smith',
      'Glenn Maxwell',
      'Marcus Stoinis',
      'Tim David',
      'Alex Carey',
      'Pat Cummins',
      'Mitchell Starc',
      'Adam Zampa',
      'Josh Hazlewood',
    ],
    bowlers: ['Mitchell Starc', 'Pat Cummins', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'],
  },
};

function pickOutcome(isChasePressure) {
  const r = Math.random();
  if (r < 0.05) return { type: 'wide', runsOffBat: 0, extras: 1, extraType: 'wd', legalBall: 0, isWicket: 0 };
  if (r < 0.07) return { type: 'noball', runsOffBat: 1, extras: 1, extraType: 'nb', legalBall: 0, isWicket: 0 };
  if (r < 0.13) {
    const types = ['caught', 'bowled', 'lbw', 'caught behind'];
    const wicketType = types[Math.floor(Math.random() * types.length)];
    return { type: 'wicket', runsOffBat: 0, extras: 0, extraType: null, legalBall: 1, isWicket: 1, wicketType };
  }
  if (r < 0.36) return { type: 'dot', runsOffBat: 0, extras: 0, extraType: null, legalBall: 1, isWicket: 0 };
  if (r < 0.68) return { type: 'single', runsOffBat: 1, extras: 0, extraType: null, legalBall: 1, isWicket: 0 };
  if (r < 0.78) return { type: 'double', runsOffBat: 2, extras: 0, extraType: null, legalBall: 1, isWicket: 0 };
  if (r < (isChasePressure ? 0.90 : 0.91)) {
    return { type: 'four', runsOffBat: 4, extras: 0, extraType: null, legalBall: 1, isWicket: 0 };
  }
  return { type: 'six', runsOffBat: 6, extras: 0, extraType: null, legalBall: 1, isWicket: 0 };
}

class MatchSimulator {
  constructor(wsHub, intervalMs = 2500) {
    this.wsHub = wsHub;
    this.intervalMs = intervalMs;
    this.timers = new Map();
    this.state = new Map(); // matchId -> { seqFloor, strikerIdx, nonStrikerIdx, nextBatterIdx, pauseTicks }
  }

  ensureState(matchId) {
    if (!this.state.has(matchId)) {
      const db = getDb();
      const row = db.prepare('SELECT MAX(seq) AS maxSeq FROM balls WHERE match_id = ?').get(matchId);
      this.state.set(matchId, {
        seqFloor: Number(row?.maxSeq || 0),
        strikerIdx: 0,
        nonStrikerIdx: 1,
        nextBatterIdx: 2,
        pauseTicks: 0,
      });
    }
    return this.state.get(matchId);
  }

  start(matchId = 'demo') {
    if (this.timers.has(matchId)) return;
    this.ensureState(matchId);
    const timer = setInterval(() => {
      try {
        this.step(matchId);
      } catch (err) {
        console.error(`[Simulator] Error stepping ${matchId}:`, err.message);
      }
    }, this.intervalMs);
    if (timer.unref) timer.unref();
    this.timers.set(matchId, timer);
  }

  stop(matchId = 'demo') {
    const timer = this.timers.get(matchId);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(matchId);
    }
  }

  isRunning(matchId = 'demo') {
    return this.timers.has(matchId);
  }

  resetMatchCycle(matchId) {
    const db = getDb();
    const st = this.ensureState(matchId);
    const maxRow = db.prepare('SELECT MAX(seq) AS maxSeq FROM balls WHERE match_id = ?').get(matchId);
    st.seqFloor = Math.max(st.seqFloor, Number(maxRow?.maxSeq || 0));
    st.strikerIdx = 0;
    st.nonStrikerIdx = 1;
    st.nextBatterIdx = 2;
    st.pauseTicks = 0;

    db.prepare('DELETE FROM balls WHERE match_id = ?').run(matchId);
    db.prepare('DELETE FROM innings_summaries WHERE match_id = ?').run(matchId);
    db.prepare('DELETE FROM predictions WHERE match_id = ?').run(matchId);
    db.prepare("UPDATE matches SET current_innings = 1, status = 'live', cycle = cycle + 1 WHERE id = ?").run(matchId);

    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    this.wsHub.broadcast(matchId, {
      type: 'match_reset',
      matchId,
      cycle: match.cycle,
    });
  }

  step(matchId = 'demo') {
    const db = getDb();
    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) return null;

    const st = this.ensureState(matchId);
    const rawBalls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
    const scorecard = computeScorecard(match, rawBalls);

    // If match is completed, pause 2 ticks then loop cleanly for always-live demo
    if (scorecard.status === 'completed') {
      if (matchId === 'demo') {
        st.pauseTicks += 1;
        if (st.pauseTicks >= 2) {
          this.resetMatchCycle(matchId);
        }
      }
      return null;
    }

    let currentInnings = scorecard.currentInnings;
    if (currentInnings === 1 && scorecard.innings[1].completed) {
      currentInnings = 2;
      st.strikerIdx = 0;
      st.nonStrikerIdx = 1;
      st.nextBatterIdx = 2;
      db.prepare('UPDATE matches SET current_innings = 2 WHERE id = ?').run(matchId);
    }

    const battingTeam = currentInnings === 1 ? match.team_a : match.team_b;
    const bowlingTeam = currentInnings === 1 ? match.team_b : match.team_a;
    const batLineup = TEAMS[battingTeam]?.batters || TEAMS.India.batters;
    const bowlLineup = TEAMS[bowlingTeam]?.bowlers || TEAMS.Australia.bowlers;

    const innStats = scorecard.innings[currentInnings];
    const overNum = Math.floor(innStats.legalBalls / 6) + 1;
    const ballInOver = (innStats.legalBalls % 6) + 1;
    const bowler = bowlLineup[(overNum - 1) % bowlLineup.length];

    // Reconstruct striker/non-striker safely if server restarted mid-innings
    if (innStats.legalBalls === 0 && rawBalls.filter((b) => b.innings === currentInnings).length === 0) {
      st.strikerIdx = 0;
      st.nonStrikerIdx = 1;
      st.nextBatterIdx = 2;
    } else {
      st.strikerIdx = Math.min(st.strikerIdx, batLineup.length - 1);
      st.nonStrikerIdx = Math.min(st.nonStrikerIdx, batLineup.length - 1);
    }

    const batsman = batLineup[st.strikerIdx];
    const nonStriker = batLineup[st.nonStrikerIdx];
    const outcome = pickOutcome(currentInnings === 2);
    const totalRuns = outcome.runsOffBat + outcome.extras;
    const dismissalText = outcome.isWicket ? `${outcome.wicketType} b ${bowler}` : null;

    const maxSeqRow = db.prepare('SELECT MAX(seq) AS maxSeq FROM balls WHERE match_id = ?').get(matchId);
    const nextSeq = Math.max(st.seqFloor, Number(maxSeqRow?.maxSeq || 0)) + 1;
    st.seqFloor = nextSeq;

    const draftBall = {
      seq: nextSeq,
      matchId,
      innings: currentInnings,
      over: overNum,
      ball: ballInOver,
      legalBall: Boolean(outcome.legalBall),
      batsman,
      nonStriker,
      bowler,
      runsOffBat: outcome.runsOffBat,
      extras: outcome.extras,
      extraType: outcome.extraType,
      totalRuns,
      isWicket: Boolean(outcome.isWicket),
      wicketType: outcome.wicketType || null,
      dismissalText,
      battingTeam,
      bowlingTeam,
    };

    const initialCommentary = deterministicCommentary(draftBall);
    const now = new Date().toISOString();

    const insertRes = db
      .prepare(
        `INSERT INTO balls (
          match_id, seq, innings, over_num, ball_in_over, legal_ball,
          batsman, non_striker, bowler, runs_off_bat, extras, extra_type,
          total_runs, is_wicket, wicket_type, dismissal_text, commentary,
          batting_team, bowling_team, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        matchId,
        nextSeq,
        currentInnings,
        overNum,
        ballInOver,
        outcome.legalBall,
        batsman,
        nonStriker,
        bowler,
        outcome.runsOffBat,
        outcome.extras,
        outcome.extraType,
        totalRuns,
        outcome.isWicket,
        outcome.wicketType || null,
        dismissalText,
        initialCommentary,
        battingTeam,
        bowlingTeam,
        now
      );

    const savedRow = db.prepare('SELECT * FROM balls WHERE id = ?').get(insertRes.lastInsertRowid);
    const formattedBall = formatBall(savedRow);

    // Broadcast immediately so live feed is < 10ms
    this.wsHub.broadcast(matchId, {
      type: 'ball',
      ...formattedBall,
    });

    // Update strike / wickets for next delivery
    if (outcome.isWicket) {
      st.strikerIdx = Math.min(st.nextBatterIdx, batLineup.length - 1);
      st.nextBatterIdx += 1;
    } else if (outcome.runsOffBat % 2 === 1) {
      [st.strikerIdx, st.nonStrikerIdx] = [st.nonStrikerIdx, st.strikerIdx];
    }

    const newLegalBalls = innStats.legalBalls + outcome.legalBall;
    const overJustCompleted = outcome.legalBall === 1 && newLegalBalls % 6 === 0;

    if (overJustCompleted) {
      [st.strikerIdx, st.nonStrikerIdx] = [st.nonStrikerIdx, st.strikerIdx];
      const scored = scoreCompletedOver(matchId, currentInnings, overNum);
      if (scored.scoredCount > 0) {
        this.wsHub.broadcast(matchId, {
          type: 'leaderboard',
          matchId,
          innings: currentInnings,
          over: overNum,
          overRuns: scored.overRuns,
          actualBucket: scored.actualBucket,
          leaderboard: getLeaderboard(matchId),
        });
      }
    }

    // Check if innings just ended
    const updatedBalls = [...rawBalls, savedRow];
    const updatedScorecard = computeScorecard(match, updatedBalls);
    const updatedInn = updatedScorecard.innings[currentInnings];

    if (updatedInn.completed) {
      const innBalls = updatedBalls.filter((b) => b.innings === currentInnings);
      generateInningsSummary(match, updatedInn, innBalls)
        .then((highlights) => {
          db.prepare(
            `INSERT OR REPLACE INTO innings_summaries (match_id, innings, batting_team, total_runs, wickets, overs, highlights_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            matchId,
            currentInnings,
            updatedInn.battingTeam,
            updatedInn.runs,
            updatedInn.wickets,
            updatedInn.overs,
            JSON.stringify(highlights),
            new Date().toISOString()
          );

          this.wsHub.broadcast(matchId, {
            type: 'innings_summary',
            matchId,
            innings: currentInnings,
            battingTeam: updatedInn.battingTeam,
            totalRuns: updatedInn.runs,
            wickets: updatedInn.wickets,
            overs: updatedInn.overs,
            highlights,
          });
        })
        .catch(() => {});

      if (currentInnings === 1) {
        db.prepare('UPDATE matches SET current_innings = 2 WHERE id = ?').run(matchId);
      }
    }

    if (updatedScorecard.status === 'completed') {
      db.prepare("UPDATE matches SET status = 'completed' WHERE id = ?").run(matchId);
    }

    // Non-blocking AI commentary enrichment when LLM key is configured
    generateBallCommentary(draftBall)
      .then((aiText) => {
        if (aiText && aiText !== initialCommentary) {
          db.prepare('UPDATE balls SET commentary = ? WHERE id = ?').run(aiText, savedRow.id);
          this.wsHub.broadcast(matchId, {
            type: 'commentary',
            matchId,
            seq: formattedBall.seq,
            commentary: aiText,
          });
        }
      })
      .catch(() => {});

    return formattedBall;
  }
}

module.exports = { MatchSimulator };
