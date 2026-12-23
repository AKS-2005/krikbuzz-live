function formatBall(row) {
  return {
    id: row.id,
    seq: row.seq,
    matchId: row.match_id,
    innings: row.innings,
    over: row.over_num,
    ball: row.ball_in_over,
    legalBall: Boolean(row.legal_ball),
    batsman: row.batsman,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    runsOffBat: row.runs_off_bat,
    extras: row.extras,
    extraType: row.extra_type || null,
    totalRuns: row.total_runs,
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type || null,
    dismissalText: row.dismissal_text || null,
    commentary: row.commentary || '',
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    createdAt: row.created_at,
  };
}

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function computeInningsStats(balls, oversLimit) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let extras = 0;
  let fours = 0;
  let sixes = 0;
  const batters = new Map();
  const bowlers = new Map();

  for (const b of balls) {
    runs += b.total_runs;
    extras += b.extras;
    if (b.legal_ball) legalBalls += 1;
    if (b.is_wicket) wickets += 1;
    if (b.runs_off_bat === 4) fours += 1;
    if (b.runs_off_bat === 6) sixes += 1;

    if (!batters.has(b.batsman)) {
      batters.set(b.batsman, {
        name: b.batsman,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissalText: 'not out',
      });
    }
    const bat = batters.get(b.batsman);
    bat.runs += b.runs_off_bat;
    if (b.extra_type !== 'wd') {
      bat.balls += 1;
    }
    if (b.runs_off_bat === 4) bat.fours += 1;
    if (b.runs_off_bat === 6) bat.sixes += 1;
    if (b.is_wicket) {
      bat.out = true;
      bat.dismissalText = b.dismissal_text || b.wicket_type || 'out';
    }

    if (!batters.has(b.non_striker)) {
      batters.set(b.non_striker, {
        name: b.non_striker,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissalText: 'not out',
      });
    }

    if (!bowlers.has(b.bowler)) {
      bowlers.set(b.bowler, {
        name: b.bowler,
        legalBalls: 0,
        runs: 0,
        wickets: 0,
      });
    }
    const bowl = bowlers.get(b.bowler);
    if (b.legal_ball) bowl.legalBalls += 1;
    if (b.extra_type !== 'lb' && b.extra_type !== 'b') {
      bowl.runs += b.total_runs;
    }
    if (b.is_wicket && b.wicket_type !== 'run out') {
      bowl.wickets += 1;
    }
  }

  const overs = formatOvers(legalBalls);
  const runRate = legalBalls > 0 ? Number((runs / (legalBalls / 6)).toFixed(2)) : 0;
  const completed = wickets >= 10 || legalBalls >= oversLimit * 6;
  const currentOver = Math.floor(legalBalls / 6) + 1;
  const ballsInCurrentOver = legalBalls % 6;

  return {
    battingTeam: balls[0]?.batting_team || null,
    bowlingTeam: balls[0]?.bowling_team || null,
    runs,
    wickets,
    legalBalls,
    overs,
    runRate,
    extras,
    fours,
    sixes,
    completed,
    currentOver,
    ballsInCurrentOver,
    battingCard: Array.from(batters.values()).map((bat) => ({
      ...bat,
      strikeRate: bat.balls > 0 ? Number(((bat.runs / bat.balls) * 100).toFixed(1)) : 0,
    })),
    bowlingCard: Array.from(bowlers.values()).map((bowl) => ({
      name: bowl.name,
      overs: formatOvers(bowl.legalBalls),
      legalBalls: bowl.legalBalls,
      runs: bowl.runs,
      wickets: bowl.wickets,
      economy: bowl.legalBalls > 0 ? Number((bowl.runs / (bowl.legalBalls / 6)).toFixed(2)) : 0,
    })),
  };
}

function computeScorecard(match, rawBalls) {
  const inn1Balls = rawBalls.filter((b) => b.innings === 1);
  const inn2Balls = rawBalls.filter((b) => b.innings === 2);

  const innings1 = computeInningsStats(inn1Balls, match.overs_limit);
  innings1.battingTeam = innings1.battingTeam || match.team_a;
  innings1.bowlingTeam = innings1.bowlingTeam || match.team_b;

  const innings2 = computeInningsStats(inn2Balls, match.overs_limit);
  innings2.battingTeam = innings2.battingTeam || match.team_b;
  innings2.bowlingTeam = innings2.bowlingTeam || match.team_a;

  const target = inn1Balls.length > 0 && innings1.completed ? innings1.runs + 1 : null;
  const activeInningsNum = match.current_innings || (innings1.completed && inn2Balls.length > 0 ? 2 : 1);
  const active = activeInningsNum === 2 ? innings2 : innings1;

  let resultText = null;
  if (target !== null && innings2.runs >= target) {
    resultText = `${match.team_b} won by ${10 - innings2.wickets} wickets`;
  } else if (target !== null && innings2.completed) {
    if (innings2.runs === target - 1) {
      resultText = 'Match Tied';
    } else {
      resultText = `${match.team_a} won by ${target - 1 - innings2.runs} runs`;
    }
  }

  const lastBall = rawBalls.length > 0 ? formatBall(rawBalls[rawBalls.length - 1]) : null;
  const latestSeq = lastBall ? lastBall.seq : 0;

  // Next over available for predictions:
  // If current over hasn't started (0 legal balls in it AND no illegal balls in it), currentOver is open;
  // Once any ball is bowled in currentOver, next open over is currentOver + 1.
  const activeRawBalls = activeInningsNum === 2 ? inn2Balls : inn1Balls;
  const hasBallInCurrentOver = activeRawBalls.some((b) => b.over_num === active.currentOver);
  const nextPredictableOver = hasBallInCurrentOver ? active.currentOver + 1 : active.currentOver;

  return {
    matchId: match.id,
    title: match.title,
    teamA: match.team_a,
    teamB: match.team_b,
    teamAShort: match.team_a_short,
    teamBShort: match.team_b_short,
    oversLimit: match.overs_limit,
    status: resultText ? 'completed' : match.status,
    currentInnings: activeInningsNum,
    cycle: match.cycle,
    latestSeq,
    target,
    runsNeeded: target !== null ? Math.max(0, target - innings2.runs) : null,
    ballsRemaining: activeInningsNum === 2 ? Math.max(0, match.overs_limit * 6 - innings2.legalBalls) : null,
    resultText,
    activeInnings: active,
    nextPredictableOver: nextPredictableOver <= match.overs_limit ? nextPredictableOver : null,
    innings: {
      1: innings1,
      2: innings2,
    },
    lastBall,
  };
}

module.exports = {
  formatBall,
  formatOvers,
  computeScorecard,
  computeInningsStats,
};
