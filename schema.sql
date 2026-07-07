CREATE TABLE IF NOT EXISTS transcriptions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | processing | done | error
  audio_key TEXT,
  audio_url TEXT,
  language TEXT,
  diarize INTEGER NOT NULL DEFAULT 0,
  params TEXT,          -- JSON: parâmetros enviados à xAI
  duration_sec REAL,
  text TEXT,            -- transcrição consolidada
  segments TEXT,        -- JSON: [{speaker,start,end,text}] quando diarize=true
  raw TEXT,             -- JSON bruto retornado pela xAI
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_transcriptions_created ON transcriptions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transcriptions_status ON transcriptions(status);
