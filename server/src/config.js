const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

module.exports = {
  port: Number(process.env.PORT || 3001),
  jwtSecret: process.env.JWT_SECRET || 'krikbuzz-live-dev-secret-change-in-prod',
  dbPath: process.env.DB_PATH
    ? path.resolve(__dirname, '../..', process.env.DB_PATH)
    : path.resolve(__dirname, '../../data/krikbuzz.db'),
  llmProvider: (process.env.LLM_PROVIDER || 'gemini').toLowerCase(),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  groqApiKey: process.env.GROQ_API_KEY || '',
  redisUrl: process.env.REDIS_URL || '',
  simulatorIntervalMs: Math.min(Number(process.env.SIMULATOR_INTERVAL_MS || 2500), 3000),
};
