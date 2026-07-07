/**
 * xai-stt — Cliente xAI Grok STT na Cloudflare (Arquitetura Serverless Assíncrona)
 * Workers + R2 (presigned URLs via aws4fetch) + AI Gateway + D1.
 *
 * Fluxo (conforme ClientSTT.pdf):
 *  1. POST /v1/uploads            → URL PUT pré-assinada (o binário nunca passa pela RAM do Worker)
 *     ou PUT /v1/audio/:name      → upload direto em streaming (request.body → R2, sem buffer)
 *  2. POST /v1/transcriptions     → gera presigned GET, envia só o `url` à xAI via AI Gateway
 *  3. GET  /v1/transcriptions/:id → resultado persistido no D1 (texto + segmentos diarizados)
 */

import { normalizeTranscript, extractClinical } from "./clinical";
import { matchCid, matchDcb } from "./taxonomy";

export interface Env {
  AUDIO: R2Bucket;
  DB: D1Database;
  QUEUE: Queue;
  CF_ACCOUNT_ID: string;
  GATEWAY_ID: string;
  BUCKET_NAME: string;
  DEFAULT_LANGUAGE: string;
  GROK_MODEL: string;
  REASONING_EFFORT: string;
  MAX_COMPLETION_TOKENS: string;
  // secrets
  XAI_API_KEY: string;
  AIG_TOKEN: string;
  WORKER_API_KEY: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
}

interface Word { text: string; start: number; end: number; speaker?: number }
interface SttResponse {
  text?: string; language?: string; duration?: number;
  words?: Word[]; channels?: { words?: Word[]; text?: string }[];
}
interface Segment { speaker: string; start: number; end: number; text: string }

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Api-Key",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });

/**
 * Presigned URL SigV4 (query, host-only) implementada manualmente com WebCrypto.
 * Substitui o aws4fetch, que gerava assinatura inválida para keys com espaços —
 * o R2 devolvia XML de erro e a xAI falhava com "Could not detect audio format".
 */
const enc = new TextEncoder();
async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha256hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function presign(env: Env, method: "GET" | "PUT", key: string, expires = 3600): Promise<string> {
  const host = `${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  // encoda cada segmento do path (espaços → %20), preservando as barras
  const path = `/${env.BUCKET_NAME}/` + key.split("/").map(rfc3986).join("/");
  const t = new Date();
  const amzdate = t.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const datestamp = amzdate.slice(0, 8);
  const scope = `${datestamp}/auto/s3/aws4_request`;
  const q: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${env.R2_ACCESS_KEY_ID}/${scope}`],
    ["X-Amz-Date", amzdate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const cq = q.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).sort().join("&");
  const canonical = `${method}\n${path}\n${cq}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const sts = `AWS4-HMAC-SHA256\n${amzdate}\n${scope}\n${await sha256hex(canonical)}`;
  let k: ArrayBuffer | Uint8Array = enc.encode("AWS4" + env.R2_SECRET_ACCESS_KEY);
  for (const part of [datestamp, "auto", "s3", "aws4_request"]) k = await hmac(k, part);
  const sig = hex(await hmac(k, sts));
  return `https://${host}${path}?${cq}&X-Amz-Signature=${sig}`;
}

/** Algoritmo de reconstrução sequencial de diarização (words[] → turnos de fala). */
function reconstruct(words: Word[], speakerPrefix = "Locutor"): Segment[] {
  const segments: Segment[] = [];
  let cur: Segment | null = null;
  let curSpeaker: number | undefined;
  for (const w of words) {
    if (cur && w.speaker === curSpeaker) {
      cur.text += " " + w.text;
      cur.end = w.end;
    } else {
      if (cur) segments.push(cur);
      curSpeaker = w.speaker;
      cur = {
        speaker: w.speaker === undefined ? speakerPrefix : `${speakerPrefix} ${w.speaker + 1}`,
        start: w.start,
        end: w.end,
        text: w.text,
      };
    }
  }
  if (cur) segments.push(cur);
  return segments;
}

interface TranscribeParams {
  language: string;
  diarize: boolean;
  format: boolean;
  filler_words: boolean;
  keyterms: string[];
  multichannel: boolean;
  channels?: number;
  speaker_prefix: string;
}

function sttParams(p: TranscribeParams): [string, string][] {
  const fields: [string, string][] = [
    ["language", p.language],
    ["diarize", String(p.diarize)],
    ["format", String(p.format)],
    ["filler_words", String(p.filler_words)],
  ];
  if (p.multichannel) {
    fields.push(["multichannel", "true"]);
    if (p.channels) fields.push(["channels", String(p.channels)]);
  }
  for (const k of p.keyterms.slice(0, 100)) fields.push(["keyterm", k.slice(0, 50)]);
  return fields;
}

const XAI_HEADERS = (env: Env) => ({
  Authorization: `Bearer ${env.XAI_API_KEY}`,
});
const XAI_STT_URL = "https://api.x.ai/v1/stt";

/** Modo `url`: a xAI baixa o áudio do R2 via presigned GET. Chamada direta, sem AI Gateway. */
async function callXaiUrl(env: Env, audioUrl: string, p: TranscribeParams): Promise<Response> {
  const form = new FormData();
  form.set("url", audioUrl);
  for (const [k, v] of sttParams(p)) form.append(k, v);
  return fetch(XAI_STT_URL, { method: "POST", headers: XAI_HEADERS(env), body: form });
}

/**
 * Modo `file` em STREAMING: monta o multipart manualmente e faz pipe do objeto R2
 * para a xAI via FixedLengthStream — o áudio não passa pela RAM do Worker.
 * Necessário para M4A/MP4 com `moov` no final (gravadores móveis), que o
 * downloader de URL da xAI rejeita com "Could not detect audio format".
 */
async function callXaiFileStream(env: Env, key: string, p: TranscribeParams): Promise<Response> {
  const obj = await env.AUDIO.get(key);
  if (!obj) throw new Error(`objeto '${key}' desapareceu do bucket`);
  const boundary = "----xaistt" + crypto.randomUUID().replace(/-/g, "");
  const filename = (key.split("/").pop() ?? "audio").replace(/"/g, "");
  const contentType = obj.httpMetadata?.contentType?.startsWith("audio/") || obj.httpMetadata?.contentType?.startsWith("video/")
    ? obj.httpMetadata.contentType
    : "audio/mp4";
  let head = "";
  for (const [k, v] of sttParams(p)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`;
  const prefix = enc.encode(head);
  const suffix = enc.encode(`\r\n--${boundary}--\r\n`);
  const total = prefix.byteLength + obj.size + suffix.byteLength;

  const { readable, writable } = new FixedLengthStream(total);
  const pump = (async () => {
    const writer = writable.getWriter();
    await writer.write(prefix);
    writer.releaseLock();
    await obj.body.pipeTo(writable, { preventClose: true });
    const w2 = writable.getWriter();
    await w2.write(suffix);
    await w2.close();
  })();

  const res = await fetch(XAI_STT_URL, {
    method: "POST",
    headers: { ...XAI_HEADERS(env), "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: readable,
  });
  await pump;
  return res;
}

async function callXai(env: Env, audioUrl: string, p: TranscribeParams, audioKey?: string): Promise<SttResponse> {
  let res = await callXaiUrl(env, audioUrl, p);
  if (!res.ok && audioKey) {
    const errText = await res.clone().text().catch(() => "");
    if (res.status === 400 && /audio format|file header/i.test(errText)) {
      // fallback: upload direto em streaming (arquivos sem fast-start)
      res = await callXaiFileStream(env, audioKey, p);
    }
  }
  if (!res.ok) throw new Error(`xAI STT ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res.json<SttResponse>();
}

/** Salva a transcrição de volta no bucket: transcripts/<nome-do-audio>/<nome>.txt|.json */
async function saveOutputs(env: Env, audioKey: string, text: string, payload: unknown): Promise<string> {
  const base = (audioKey.split("/").pop() ?? audioKey).replace(/\.[A-Za-z0-9]{1,5}$/, "");
  const folder = `transcripts/${base}`;
  await Promise.all([
    env.AUDIO.put(`${folder}/${base}.txt`, text, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    }),
    env.AUDIO.put(`${folder}/${base}.json`, JSON.stringify(payload, null, 2), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    }),
  ]);
  return folder;
}

async function processJob(env: Env, id: string, audioUrl: string, p: TranscribeParams, audioKey?: string): Promise<void> {
  try {
    const raw = await callXai(env, audioUrl, p, audioKey);
    let segments: Segment[] = [];
    if (raw.channels?.length) {
      // multicanal: cada canal isolado; intercala por tempo de início
      raw.channels.forEach((ch, i) => {
        if (ch.words?.length) {
          segments.push(...reconstruct(ch.words, `Canal ${i + 1} — ${p.speaker_prefix}`));
        }
      });
      segments.sort((a, b) => a.start - b.start);
    } else if (p.diarize && raw.words?.length) {
      segments = reconstruct(raw.words, p.speaker_prefix);
    }
    const rawText =
      segments.length > 0
        ? segments.map((s) => `[${s.speaker}] ${s.text}`).join("\n")
        : raw.text ?? "";

    // Etapa 2 do pipeline: normalização da transcrição (Grok 4.3). Persiste-se
    // APENAS a versão normalizada; se a normalização falhar, mantém-se a bruta.
    let text = rawText;
    if (rawText.trim()) {
      try {
        text = await normalizeTranscript(env, rawText);
      } catch (err) {
        console.error(`normalizeTranscript ${id}: ${err}`);
      }
    }

    await env.DB.prepare(
      `UPDATE transcriptions SET status='done', updated_at=datetime('now'), duration_sec=?, text=?, raw=? WHERE id=?`
    )
      .bind(raw.duration ?? null, text, JSON.stringify(raw), id)
      .run();
    if (audioKey) {
      // sem timestamps/segments: apenas a transcrição normalizada + metadados
      await saveOutputs(env, audioKey, text, {
        id,
        audio_key: audioKey,
        language: raw.language ?? p.language,
        duration_sec: raw.duration ?? null,
        diarize: p.diarize,
        filler_words: p.filler_words,
        keyterms: p.keyterms,
        model_stt: "grok-stt",
        model_normalization: env.GROK_MODEL,
        text,
      });
    }

    // Etapa 3: estruturação clínica SOAP+BIRP sobre a transcrição normalizada.
    // Falha aqui não derruba a transcrição — a nota tem status próprio.
    await processClinical(env, id, text, audioKey);
  } catch (err) {
    await env.DB.prepare(
      `UPDATE transcriptions SET status='error', updated_at=datetime('now'), error=? WHERE id=?`
    )
      .bind(String(err).slice(0, 2000), id)
      .run();
  }
}

/**
 * Estruturação clínica (XAIMed): SOAP+BIRP via Grok 4.3 sobre a transcrição
 * normalizada + normalização CID-10 (DATASUS) e DCB (Anvisa) via D1 FTS5/fuzzy.
 */
async function processClinical(
  env: Env,
  transcriptionId: string,
  normalizedText: string,
  audioKey?: string,
  reasoningEffort?: string
): Promise<void> {
  const noteId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO clinical_notes (id, transcription_id, status, model, reasoning_effort)
     VALUES (?, ?, 'processing', ?, ?)`
  )
    .bind(noteId, transcriptionId, env.GROK_MODEL, reasoningEffort ?? env.REASONING_EFFORT)
    .run();
  if (!normalizedText.trim()) {
    // áudio sem fala: nota vazia, sem gastar chamada de LLM
    await env.DB.prepare(
      `UPDATE clinical_notes SET status='done', cid='[]', medications='[]' WHERE id=?`
    ).bind(noteId).run();
    return;
  }
  try {
    const doc = await extractClinical(env, normalizedText, reasoningEffort);
    const cid = await Promise.all(
      doc.cid_candidates.map(async (c) => ({
        ...c,
        matches: await matchCid(env.DB, c.suspicion),
      }))
    );
    const medications = await Promise.all(
      doc.medication_candidates.map(async (m) => ({
        ...m,
        matches: await matchDcb(env.DB, m.substance),
      }))
    );
    await env.DB.prepare(
      `UPDATE clinical_notes SET status='done', doctor_name=?, patient_name=?, soap=?, birp=?, cid=?, medications=? WHERE id=?`
    )
      .bind(
        doc.doctor_name,
        doc.patient_name,
        JSON.stringify(doc.soap),
        JSON.stringify(doc.birp),
        JSON.stringify(cid),
        JSON.stringify(medications),
        noteId
      )
      .run();
    if (audioKey) {
      const base = (audioKey.split("/").pop() ?? audioKey).replace(/\.[A-Za-z0-9]{1,5}$/, "");
      const header =
        `Paciente: ${doc.patient_name ?? "—"}\nMédico(a): ${doc.doctor_name ?? "—"}\n` +
        `Modelo: ${env.GROK_MODEL} (reasoning: ${reasoningEffort ?? env.REASONING_EFFORT})\nNota: ${noteId}\n`;
      const fmtMatches = (ms: { code: string; name: string; score: number }[]) =>
        ms.length ? ms.map((m) => `${m.code ? m.code + " " : ""}${m.name} (${m.score})`).join("; ") : "sem correspondência";
      const soapTxt =
        `NOTA SOAP\n${header}\n` +
        `S — Subjetivo:\n${doc.soap.subjective || "—"}\n\n` +
        `O — Objetivo:\n${doc.soap.objective || "—"}\n\n` +
        `A — Avaliação:\n${doc.soap.assessment || "—"}\n\n` +
        `P — Plano:\n${doc.soap.plan || "—"}\n\n` +
        `Suspeitas diagnósticas (CID-10):\n` +
        (cid.length ? cid.map((c) => `- ${c.suspicion} → ${fmtMatches(c.matches)}`).join("\n") : "- nenhuma declarada") +
        `\n\nMedicações (DCB):\n` +
        (medications.length
          ? medications.map((m) => `- ${m.substance}${m.dosage ? " " + m.dosage : ""}${m.route ? " (" + m.route + ")" : ""} → ${fmtMatches(m.matches)}`).join("\n")
          : "- nenhuma declarada") +
        "\n";
      const birpTxt =
        `NOTA BIRP\n${header}\n` +
        `B — Comportamento:\n${doc.birp.behavior || "—"}\n\n` +
        `I — Intervenção:\n${doc.birp.intervention || "—"}\n\n` +
        `R — Resposta:\n${doc.birp.response || "—"}\n\n` +
        `P — Plano:\n${doc.birp.plan || "—"}\n`;
      const putTxt = (name: string, body: string) =>
        env.AUDIO.put(`transcripts/${base}/${base}.${name}.txt`, body, {
          httpMetadata: { contentType: "text/plain; charset=utf-8" },
        });
      await Promise.all([putTxt("soap", soapTxt), putTxt("birp", birpTxt)]);
    }
  } catch (err) {
    await env.DB.prepare(`UPDATE clinical_notes SET status='error', error=? WHERE id=?`)
      .bind(String(err).slice(0, 2000), noteId)
      .run();
  }
}

function authorized(req: Request, env: Env): boolean {
  const key = req.headers.get("X-Api-Key") ?? req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  return !!env.WORKER_API_KEY && key === env.WORKER_API_KEY;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/health") return json({ ok: true, service: "xai-stt", gateway: env.GATEWAY_ID });

    if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

    try {
      // 1) URL pré-assinada de ingestão
      if (path === "/v1/uploads" && request.method === "POST") {
        const body = await request.json<{ filename?: string; expires?: number }>().catch(() => ({} as any));
        const ext = (body.filename?.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] ?? "bin").toLowerCase();
        const key = `uploads/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
        const uploadUrl = await presign(env, "PUT", key, Math.min(body.expires ?? 3600, 86400));
        return json({ key, uploadUrl, expiresIn: Math.min(body.expires ?? 3600, 86400), method: "PUT" });
      }

      // 1b) Upload direto em streaming (áudios grandes, sem passar pela RAM)
      if (path.startsWith("/v1/audio/") && request.method === "PUT") {
        const name = decodeURIComponent(path.slice("/v1/audio/".length));
        if (!name || !request.body) return json({ error: "corpo vazio ou nome ausente" }, 400);
        const key = `uploads/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}-${name}`;
        const obj = await env.AUDIO.put(key, request.body, {
          httpMetadata: { contentType: request.headers.get("Content-Type") ?? "application/octet-stream" },
        });
        return json({ key, size: obj.size, etag: obj.etag }, 201);
      }

      // 2) Criar transcrição (key do R2 ou url externa)
      if (path === "/v1/transcriptions" && request.method === "POST") {
        const b = await request.json<any>().catch(() => null);
        if (!b || (!b.key && !b.url)) return json({ error: "informe `key` (objeto R2) ou `url` (áudio externo)" }, 400);

        const p: TranscribeParams = {
          language: b.language ?? env.DEFAULT_LANGUAGE ?? "pt",
          diarize: true,               // diarização SEMPRE ativa (turnos médico/paciente)
          format: b.format ?? true,    // ITN — números, dosagens ("500 mg") em consulta médica
          filler_words: b.filler_words ?? true, // hesitações preservadas p/ análise clínica (ASL)
          keyterms: Array.isArray(b.keyterms) ? b.keyterms : [],
          multichannel: b.multichannel ?? false,
          channels: b.channels,
          speaker_prefix: b.speaker_prefix ?? "Locutor",
        };

        let audioUrl: string = b.url;
        if (b.key) {
          const head = await env.AUDIO.head(b.key);
          if (!head) return json({ error: `objeto '${b.key}' não encontrado no bucket` }, 404);
          audioUrl = await presign(env, "GET", b.key, 21600);
        }

        const id = crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO transcriptions (id, status, audio_key, audio_url, language, diarize, params)
           VALUES (?, 'processing', ?, ?, ?, ?, ?)`
        )
          .bind(id, b.key ?? null, b.url ?? null, p.language, p.diarize ? 1 : 0, JSON.stringify(p))
          .run();

        if (b.sync) {
          await processJob(env, id, audioUrl, p, b.key);
          const row = await env.DB.prepare(`SELECT * FROM transcriptions WHERE id=?`).bind(id).first();
          return json(present(row));
        }
        // assíncrono via Queue (waitUntil é cancelado ~30s após a resposta; a fila
        // processa 1 áudio por vez com até 15 min por mensagem)
        await env.QUEUE.send({ job: { id, key: b.key ?? null, url: b.url ?? null, params: p } });
        return json({ id, status: "processing", poll: `/v1/transcriptions/${id}` }, 202);
      }

      // 3) Consultar transcrição (inclui a nota clínica mais recente)
      const m = path.match(/^\/v1\/transcriptions\/([0-9a-f-]{36})$/);
      if (m && request.method === "GET") {
        const row = await env.DB.prepare(`SELECT * FROM transcriptions WHERE id=?`).bind(m[1]).first();
        if (!row) return json({ error: "não encontrada" }, 404);
        const note = await env.DB.prepare(
          `SELECT * FROM clinical_notes WHERE transcription_id=? ORDER BY created_at DESC LIMIT 1`
        ).bind(m[1]).first();
        return json({ ...present(row, url.searchParams.get("raw") === "true"), clinical: presentNote(note) });
      }

      // 3b) Reprocessar estruturação clínica sob demanda
      const mn = path.match(/^\/v1\/normalize\/([0-9a-f-]{36})$/);
      if (mn && request.method === "POST") {
        const row = await env.DB.prepare(
          `SELECT id, status, text, audio_key FROM transcriptions WHERE id=?`
        ).bind(mn[1]).first<any>();
        if (!row) return json({ error: "transcrição não encontrada" }, 404);
        if (row.status !== "done" || !row.text) return json({ error: `transcrição em status '${row.status}'` }, 409);
        const b = await request.json<any>().catch(() => ({}));
        await env.QUEUE.send({
          clinical: {
            transcriptionId: row.id,
            reasoning_effort: b?.reasoning_effort ?? null,
            renormalize: b?.renormalize === true, // normaliza a transcrição antes do SOAP/BIRP
          },
        });
        return json({ transcription_id: row.id, status: "processing", renormalize: b?.renormalize === true }, 202);
      }

      // 3c) Busca nas taxonomias (debug/validação)
      if (path === "/v1/taxonomies/search" && request.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const type = url.searchParams.get("type") ?? "cid";
        if (!q) return json({ error: "parâmetro q obrigatório" }, 400);
        const matches = type === "dcb" ? await matchDcb(env.DB, q, 5) : await matchCid(env.DB, q, 5);
        return json({ type, q, matches });
      }

      // Listagem
      if (path === "/v1/transcriptions" && request.method === "GET") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
        const rows = await env.DB.prepare(
          `SELECT id, created_at, status, audio_key, language, diarize, duration_sec, substr(text,1,200) AS preview, error
           FROM transcriptions ORDER BY created_at DESC LIMIT ?`
        ).bind(limit).all();
        return json({ transcriptions: rows.results });
      }

      return json({ error: "rota não encontrada" }, 404);
    } catch (err) {
      return json({ error: String(err).slice(0, 1000) }, 500);
    }
  },
  /**
   * Consumer da fila xai-stt-events (R2 Event Notifications).
   * Todo objeto de áudio criado no bucket dispara transcrição automática;
   * o resultado é salvo em transcripts/<nome>/<nome>.txt|.json e no D1.
   */
  async queue(batch: MessageBatch<any>, env: Env): Promise<void> {
    const AUDIO_EXT = /\.(wav|mp3|ogg|opus|flac|aac|mp4|m4a|mkv|pcm|ulaw|alaw)$/i;
    for (const msg of batch.messages) {
      // reprocessamento clínico vindo de POST /v1/normalize/:id
      if (msg.body?.clinical) {
        const { transcriptionId, reasoning_effort, renormalize } = msg.body.clinical;
        try {
          const row = await env.DB.prepare(
            `SELECT text, audio_key, language, duration_sec FROM transcriptions WHERE id=?`
          ).bind(transcriptionId).first<any>();
          if (row?.text) {
            let text: string = row.text;
            if (renormalize) {
              // backfill: normaliza transcrições criadas antes da camada clínica
              text = await normalizeTranscript(env, row.text);
              await env.DB.prepare(
                `UPDATE transcriptions SET text=?, updated_at=datetime('now') WHERE id=?`
              ).bind(text, transcriptionId).run();
              if (row.audio_key) {
                await saveOutputs(env, row.audio_key, text, {
                  id: transcriptionId,
                  audio_key: row.audio_key,
                  language: row.language,
                  duration_sec: row.duration_sec,
                  model_normalization: env.GROK_MODEL,
                  text,
                });
              }
            }
            await processClinical(env, transcriptionId, text, row.audio_key ?? undefined, reasoning_effort ?? undefined);
          }
          msg.ack();
        } catch (err) {
          console.error(`queue clinical ${transcriptionId}: ${err}`);
          msg.retry({ delaySeconds: 30 });
        }
        continue;
      }
      // mensagem de job vinda de POST /v1/transcriptions (assíncrono)
      if (msg.body?.job) {
        const { id, key, url, params } = msg.body.job;
        try {
          const audioUrl = key ? await presign(env, "GET", key, 21600) : url;
          await processJob(env, id, audioUrl, params, key ?? undefined);
          msg.ack();
        } catch (err) {
          console.error(`queue job ${id}: ${err}`);
          msg.retry({ delaySeconds: 30 });
        }
        continue;
      }
      const key: string | undefined = msg.body?.object?.key;
      try {
        if (!key || key.startsWith("transcripts/") || !AUDIO_EXT.test(key)) {
          msg.ack();
          continue;
        }
        // idempotência: se já existe transcrição done/processing para esta key, ignora
        const existing = await env.DB.prepare(
          `SELECT id FROM transcriptions WHERE audio_key=? AND status IN ('processing','done')`
        ).bind(key).first();
        if (existing) { msg.ack(); continue; }

        const p: TranscribeParams = {
          language: env.DEFAULT_LANGUAGE ?? "pt",
          diarize: true,
          format: true,
          filler_words: true,
          keyterms: [],
          multichannel: false,
          speaker_prefix: "Locutor",
        };
        const id = crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO transcriptions (id, status, audio_key, language, diarize, params)
           VALUES (?, 'processing', ?, ?, 1, ?)`
        ).bind(id, key, p.language, JSON.stringify({ ...p, trigger: "r2-event" })).run();

        const audioUrl = await presign(env, "GET", key, 21600);
        await processJob(env, id, audioUrl, p, key);
        msg.ack();
      } catch (err) {
        console.error(`queue: falha em ${key}: ${err}`);
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env>;

function present(row: any, includeRaw = false): any {
  if (!row) return row;
  return {
    id: row.id,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    audio_key: row.audio_key,
    language: row.language,
    diarize: !!row.diarize,
    duration_sec: row.duration_sec,
    text: row.text,
    error: row.error,
    ...(includeRaw && row.raw ? { raw: JSON.parse(row.raw) } : {}),
  };
}

function presentNote(note: any): any {
  if (!note) return null;
  return {
    id: note.id,
    status: note.status,
    created_at: note.created_at,
    model: note.model,
    reasoning_effort: note.reasoning_effort,
    doctor_name: note.doctor_name,
    patient_name: note.patient_name,
    soap: note.soap ? JSON.parse(note.soap) : null,
    birp: note.birp ? JSON.parse(note.birp) : null,
    cid: note.cid ? JSON.parse(note.cid) : null,
    medications: note.medications ? JSON.parse(note.medications) : null,
    error: note.error,
  };
}
