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

CREATE TABLE IF NOT EXISTS clinical_notes (
  id TEXT PRIMARY KEY,
  transcription_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'processing', -- processing | done | error
  model TEXT,
  reasoning_effort TEXT,
  doctor_name TEXT,
  patient_name TEXT,
  soap TEXT,          -- JSON {subjective,objective,assessment,plan}
  birp TEXT,          -- JSON {behavior,intervention,response,plan}
  cid TEXT,           -- JSON [{suspicion, matches:[{code,name,score,method}]}]
  medications TEXT,   -- JSON [{substance,dosage,route, matches:[...]}]
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_clinical_transcription ON clinical_notes(transcription_id);
