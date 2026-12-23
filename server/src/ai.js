const config = require('./config');
const { getDb } = require('./db');
const { computeScorecard } = require('./scorecard');

const BANNED_TERMS = [
  'fuck',
  'shit',
  'bitch',
  'asshole',
  'bastard',
  'dick',
  'cunt',
  'slut',
  'whore',
  'retard',
  'faggot',
  'nigger',
  'chutiya',
  'madarchod',
  'behenchod',
  'bhosdike',
  'harami',
  'kamina',
  'kill yourself',
  'kys',
  'die ',
  'rape',
  'terrorist',
  'scam',
  'spam link',
];

function hasLlmKey() {
  if (config.llmProvider === 'gemini' && config.geminiApiKey) return true;
  if (config.llmProvider === 'openai' && config.openaiApiKey) return true;
  if (config.llmProvider === 'groq' && config.groqApiKey) return true;
  return Boolean(config.geminiApiKey || config.openaiApiKey || config.groqApiKey);
}

async function callLlm(systemPrompt, userPrompt, maxTokens = 180) {
  if (config.geminiApiKey && (config.llmProvider === 'gemini' || (!config.openaiApiKey && !config.groqApiKey))) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  }

  const isGroq = config.groqApiKey && (config.llmProvider === 'groq' || !config.openaiApiKey);
  const apiKey = isGroq ? config.groqApiKey : config.openaiApiKey;
  if (!apiKey) return '';

  const endpoint = isGroq
    ? 'https://api.groq.com/openai/v1/chat/completions'
    : 'https://api.openai.com/v1/chat/completions';
  const model = isGroq ? 'llama-3.1-8b-instant' : 'gpt-4o-mini';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.2,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  return data?.choices?.[0]?.message?.content?.trim() || '';
}

function deterministicCommentary(ball) {
  const overLabel = `${ball.over - 1}.${ball.ball}`;
  if (ball.isWicket) {
    return `${overLabel}: OUT! ${ball.bowler} strikes — ${ball.batsman} ${ball.dismissalText || ball.wicketType || 'is dismissed'}!`;
  }
  if (ball.extraType === 'wd') {
    return `${overLabel}: Wide down the leg side by ${ball.bowler}, ${ball.extras} extra run added.`;
  }
  if (ball.extraType === 'nb') {
    return `${overLabel}: No-ball from ${ball.bowler}! ${ball.runsOffBat > 0 ? `${ball.batsman} scores ${ball.runsOffBat} off it.` : 'Free hit coming up.'}`;
  }
  if (ball.runsOffBat === 6) {
    return `${overLabel}: MASSIVE SIX! ${ball.batsman} launches ${ball.bowler} cleanly over the ropes!`;
  }
  if (ball.runsOffBat === 4) {
    return `${overLabel}: FOUR! ${ball.batsman} threads the gap off ${ball.bowler} for a crisp boundary.`;
  }
  if (ball.runsOffBat === 0) {
    return `${overLabel}: Tight delivery by ${ball.bowler}, ${ball.batsman} defends with no run.`;
  }
  return `${overLabel}: ${ball.batsman} works ${ball.bowler} away for ${ball.runsOffBat} ${ball.runsOffBat === 1 ? 'run' : 'runs'}.`;
}

async function generateBallCommentary(ball) {
  const fallback = deterministicCommentary(ball);
  if (!hasLlmKey()) return fallback;
  try {
    const system =
      'You are a cricket commentator. Write ONE short, punchy sentence of commentary using ONLY the JSON ball data provided. Do not invent any player stats, match totals, or details not in the JSON.';
    const text = await callLlm(system, JSON.stringify(ball), 80);
    return text || fallback;
  } catch {
    return fallback;
  }
}

async function moderateChatMessage(text) {
  const normalized = String(text || '').toLowerCase();
  for (const term of BANNED_TERMS) {
    if (normalized.includes(term)) {
      return { allowed: false, reason: 'Message violates community guidelines (abusive or harassing language).' };
    }
  }
  if (/(.)\1{9,}/.test(normalized) || (text.length > 12 && (text.match(/https?:\/\//g) || []).length >= 2)) {
    return { allowed: false, reason: 'Message flagged as spam.' };
  }

  if (hasLlmKey()) {
    try {
      const system =
        'You are a strict chat moderator for a live cricket fan chat. Reply with JSON only: {"allowed": true} or {"allowed": false, "reason": "..."}. Block hate speech, slurs, profanity, harassment, threats, or spam. Allow normal sports banter.';
      const reply = await callLlm(system, `Message: "${text}"`, 80);
      const match = reply.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (typeof parsed.allowed === 'boolean') {
          return parsed;
        }
      }
    } catch {
      // Fall back to deterministic check above
    }
  }

  return { allowed: true };
}

function deterministicAskMatch(scorecard, rawBalls, question) {
  const q = String(question || '').toLowerCase().trim();
  if (!q) {
    return 'Please ask a specific question about the current match.';
  }

  const allBatters = [...scorecard.innings[1].battingCard, ...scorecard.innings[2].battingCard];
  const allBowlers = [...scorecard.innings[1].bowlingCard, ...scorecard.innings[2].bowlingCard];

  if (rawBalls.length === 0) {
    return 'No balls have been bowled in this match yet, so no match statistics are available.';
  }

  // Explicitly refuse out-of-scope / ungrounded questions
  const unanswerableKeywords = [
    'weather',
    'rain',
    'temperature',
    'pitch',
    'stadium',
    'crowd',
    'umpire',
    'salary',
    'age',
    'birth',
    'wife',
    'girlfriend',
    'world cup',
    'ipl',
    'next match',
    'yesterday',
    'head to head',
    'rank',
    'icc',
    'who will win',
    'predict',
    'forecast',
  ];
  if (unanswerableKeywords.some((k) => q.includes(k))) {
    return 'I cannot answer that from the stored match data. I can only answer questions about runs, wickets, overs, run rate, batters, bowlers, boundaries, and ball-by-ball events in this match.';
  }

  if (q.includes('top scorer') || q.includes('most runs') || q.includes('highest score') || q.includes('leading run')) {
    const sorted = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    if (sorted.length === 0) return 'No batting data is recorded yet.';
    const top = sorted[0];
    return `${top.name} is the top scorer with ${top.runs} runs off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes, SR ${top.strikeRate}).`;
  }

  if (q.includes('best bowler') || q.includes('most wickets') || q.includes('top bowler') || q.includes('leading wicket')) {
    const sorted = [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
    if (sorted.length === 0) return 'No bowling data is recorded yet.';
    const top = sorted[0];
    return `${top.name} leads the bowling with ${top.wickets} wicket(s) for ${top.runs} runs in ${top.overs} overs (econ ${top.economy}).`;
  }

  if (q.includes('six') || q.includes('four') || q.includes('boundar')) {
    const totalFours = scorecard.innings[1].fours + scorecard.innings[2].fours;
    const totalSixes = scorecard.innings[1].sixes + scorecard.innings[2].sixes;
    return `So far in the match, ${totalFours} four(s) and ${totalSixes} six(es) have been hit (${scorecard.innings[1].fours}x4, ${scorecard.innings[1].sixes}x6 in innings 1; ${scorecard.innings[2].fours}x4, ${scorecard.innings[2].sixes}x6 in innings 2).`;
  }

  if (q.includes('wicket') || q.includes('out') || q.includes('dismiss')) {
    const wicketBalls = rawBalls.filter((b) => b.is_wicket);
    if (wicketBalls.length === 0) return 'No wickets have fallen in the match so far.';
    const lastW = wicketBalls[wicketBalls.length - 1];
    return `${wicketBalls.length} wicket(s) have fallen so far. Most recent: ${lastW.batsman} (${lastW.dismissal_text || lastW.wicket_type}) off ${lastW.bowler} at over ${lastW.over_num - 1}.${lastW.ball_in_over}.`;
  }

  if (q.includes('target') || q.includes('need') || q.includes('chase')) {
    if (scorecard.target === null) {
      return `The target has not been set yet. ${scorecard.innings[1].battingTeam} are currently ${scorecard.innings[1].runs}/${scorecard.innings[1].wickets} in ${scorecard.innings[1].overs} overs.`;
    }
    return `The target is ${scorecard.target}. ${scorecard.innings[2].battingTeam} need ${scorecard.runsNeeded} more run(s) from ${scorecard.ballsRemaining} ball(s).`;
  }

  if (q.includes('score') || q.includes('over') || q.includes('run rate') || q.includes('status') || q.includes('who is batting') || q.includes('who is bowling')) {
    const act = scorecard.activeInnings;
    const last = scorecard.lastBall;
    const tail = last ? ` Currently at crease: ${last.batsman} & ${last.nonStriker}; bowling: ${last.bowler}.` : '';
    return `${act.battingTeam} are ${act.runs}/${act.wickets} in ${act.overs} overs (RR ${act.runRate}).${tail}${scorecard.resultText ? ` Result: ${scorecard.resultText}.` : ''}`;
  }

  // Check if question mentions a specific player name
  const playerMatch = allBatters.find((b) => q.includes(b.name.toLowerCase())) || allBowlers.find((b) => q.includes(b.name.toLowerCase()));
  if (playerMatch) {
    const bat = allBatters.find((b) => b.name === playerMatch.name);
    const bowl = allBowlers.find((b) => b.name === playerMatch.name);
    const parts = [];
    if (bat && bat.balls > 0) parts.push(`Batting: ${bat.runs} runs (${bat.balls} balls, ${bat.fours}x4, ${bat.sixes}x6, ${bat.dismissalText})`);
    if (bowl && bowl.legalBalls > 0) parts.push(`Bowling: ${bowl.wickets}/${bowl.runs} in ${bowl.overs} overs (econ ${bowl.economy})`);
    if (parts.length > 0) return `${playerMatch.name} — ${parts.join('; ')}.`;
  }

  return 'I cannot find an answer to that in the stored match data. Try asking about the score, top scorer, best bowler, wickets, boundaries, or target.';
}

async function askMatch(matchId, question) {
  const db = getDb();
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    const err = new Error('Match not found');
    err.status = 404;
    throw err;
  }
  const rawBalls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
  const scorecard = computeScorecard(match, rawBalls);

  if (!hasLlmKey()) {
    return deterministicAskMatch(scorecard, rawBalls, question);
  }

  const contextPayload = {
    match: {
      title: scorecard.title,
      status: scorecard.status,
      oversLimit: scorecard.oversLimit,
      target: scorecard.target,
      runsNeeded: scorecard.runsNeeded,
      resultText: scorecard.resultText,
    },
    innings1: scorecard.innings[1],
    innings2: scorecard.innings[2],
    lastBall: scorecard.lastBall,
    totalBallsRecorded: rawBalls.length,
  };

  try {
    const system =
      'You are Krikbuzz Match Analyst. Answer the user question strictly and ONLY from the provided JSON match data. Never invent, guess, or extrapolate any number, player, or event. If the stored data cannot answer the question, explicitly refuse and state what data is missing.';
    const answer = await callLlm(
      system,
      `Match Data:\n${JSON.stringify(contextPayload)}\n\nQuestion: ${question}`,
      220
    );
    return answer || deterministicAskMatch(scorecard, rawBalls, question);
  } catch {
    return deterministicAskMatch(scorecard, rawBalls, question);
  }
}

async function generateInningsSummary(match, inningsStats, inningsBalls) {
  const topBat = [...inningsStats.battingCard].sort((a, b) => b.runs - a.runs)[0];
  const topBowl = [...inningsStats.bowlingCard].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  const fallbackHighlights = [
    `${inningsStats.battingTeam} posted ${inningsStats.runs}/${inningsStats.wickets} in ${inningsStats.overs} overs (RR ${inningsStats.runRate}).`,
    topBat
      ? `${topBat.name} led the batting with ${topBat.runs} off ${topBat.balls} balls (${topBat.fours}x4, ${topBat.sixes}x6).`
      : `Boundary count: ${inningsStats.fours} fours and ${inningsStats.sixes} sixes.`,
    topBowl
      ? `${topBowl.name} was the pick of the bowlers with ${topBowl.wickets}/${topBowl.runs} in ${topBowl.overs} overs.`
      : `${inningsBalls.length} total deliveries bowled in the innings.`,
  ];

  if (!hasLlmKey()) return fallbackHighlights;

  try {
    const system =
      'Generate exactly 3 short bullet highlights (JSON array of 3 strings) summarizing this cricket innings using ONLY the provided stats. Never invent numbers.';
    const reply = await callLlm(
      system,
      JSON.stringify({
        match: match.title,
        inningsStats,
      }),
      200
    );
    const arrMatch = reply.match(/\[[\s\S]*\]/);
    if (arrMatch) {
      const parsed = JSON.parse(arrMatch[0]);
      if (Array.isArray(parsed) && parsed.length === 3) {
        return parsed.map(String);
      }
    }
  } catch {
    // fallback
  }
  return fallbackHighlights;
}

module.exports = {
  generateBallCommentary,
  deterministicCommentary,
  moderateChatMessage,
  askMatch,
  generateInningsSummary,
};
