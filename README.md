# xai-stt — Cliente xAI Grok STT na Cloudflare

Implementação da **Arquitetura 1 (Serverless Assíncrona)** do `ClientSTT.pdf`:
**Worker + R2 (presigned URLs) + AI Gateway + D1**, orientada a transcrição de consultas médicas.

- **URL de produção:** `https://xai-stt.voither.workers.dev`
- **Chamada direta** a `https://api.x.ai/v1/stt` (AI Gateway removido — corrompia multipart em streaming)
- **Bucket R2:** `xai-stt-audio` (CORS habilitado para GET/PUT)
- **D1:** `xai-stt` (tabela `transcriptions`)
- **Auth do cliente:** header `X-Api-Key` — a chave está no Keychain do macOS
  (`security find-generic-password -s xai-stt-worker-api-key -w`)

## Transcrição automática (R2 → Queue → STT)

Todo áudio criado no bucket `xai-stt-audio` (qualquer via: presigned PUT, `PUT /v1/audio/...`,
`wrangler r2 object put`, S3 API) dispara **automaticamente** a transcrição via
R2 Event Notification → Queue `xai-stt-events` → consumer do Worker. O resultado é salvo:

- `transcripts/<nome-do-audio>/<nome>.txt` — texto diarizado (`[Locutor N] ...`)
- `transcripts/<nome-do-audio>/<nome>.json` — segments, words com timestamps, metadados
- D1 `transcriptions` — registro completo consultável pela API

Extensões reconhecidas: wav, mp3, ogg, opus, flac, aac, mp4, m4a, mkv, pcm, ulaw, alaw.
Objetos em `transcripts/` são ignorados (sem loop); reprocessamento é idempotente por `audio_key`.

Notas de robustez:
- **Sem limites artificiais**: a fila paraleliza quantos áudios chegarem (auto-scale da Cloudflare,
  até 250 consumers); cada mensagem tem sua própria invocação. Limite real: 500 MB/arquivo (xAI).
- **Async via Queue, não waitUntil**: `POST /v1/transcriptions` (sem `sync`) enfileira o job —
  `waitUntil` era cancelado ~30s após a resposta e matava transcrições longas.
- **Fallback de streaming**: M4A/MP4 com `moov` no final (gravadores móveis) falham no modo `url`
  da xAI; o Worker detecta e reenvia o arquivo por multipart em streaming (`FixedLengthStream`),
  sem passar pela RAM.
- Presigned GET com validade de 6 h; nomes de arquivo com espaços/acentos suportados (SigV4 manual).

## Camada clínica (XAIMed): normalização + SOAP/BIRP + CID-10/DCB

Fluxo fixo do pipeline: **STT → normalização da transcrição → estruturação clínica**.

1. **Normalização da transcrição** (Grok 4.3, effort `low`): corrige erros fonéticos do STT,
   fármacos e terminologia, ITN — preservando `[Locutor N]` e paralinguagem. **Só a transcrição
   normalizada é persistida** (`.txt` e `text` no D1); o JSON bruto da xAI fica em `raw`.
2. **Estruturação clínica** (Grok 4.3, effort `high`, structured outputs `strict`): SOAP +
   BIRP + `cid_candidates` + `medication_candidates` (prompt STCO com guardrail anti-alucinação:
   ausente → null, nunca inventa dosagens/diagnósticos). Sem temperature/penalties/stop
   (Grok 4.3 reasoning rejeita com 400); usa `max_completion_tokens`.
3. **Normalização taxonômica** no D1 (FTS5/BM25 + fuzzy wRatio em TS, [src/taxonomy.ts](src/taxonomy.ts)):
   suspeitas → **CID-10 DATASUS** (14.233 códigos) e substâncias → **DCB/Anvisa** (5.805).
   Seed: `python3 scripts/seed_taxonomies.py` + `wrangler d1 execute` (lotes em `scripts/seed/`).

Saídas por áudio em `transcripts/<nome>/`:
- `<nome>.txt` — transcrição **normalizada** (única persistida; a bruta fica em `raw` no D1)
- `<nome>.json` — transcrição normalizada + metadados/tags (idioma, duração, modelos, keyterms) — sem timestamps
- `<nome>.soap.txt` — nota SOAP legível + suspeitas com CID-10 + medicações com DCB
- `<nome>.birp.txt` — nota BIRP legível (arquivo separado)
- D1: `transcriptions` (texto normalizado) e `clinical_notes` (SOAP/BIRP/CID/meds em JSON)

Endpoints adicionais:
- `POST /v1/normalize/:transcriptionId` — reprocessa a etapa clínica
  (body: `{reasoning_effort?, renormalize?}`; `renormalize:true` também re-normaliza a
  transcrição — usado no backfill de transcrições antigas)
- `GET /v1/transcriptions/:id` — inclui a nota clínica (`clinical`)
- `GET /v1/taxonomies/search?type=cid|dcb&q=...` — debug das buscas

## Fluxo

O binário **nunca** passa pela RAM do Worker (limite de 128 MB): o áudio vai direto
ao R2 (presigned PUT ou streaming), e a xAI baixa via presigned GET (`url`) — suporta
áudios de até 500 MB.

## Endpoints

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | status (sem auth) |
| POST | `/v1/uploads` | `{filename}` → presigned PUT URL do R2 |
| PUT | `/v1/audio/:nome` | upload direto em streaming (body → R2) |
| POST | `/v1/transcriptions` | cria transcrição (`key` do R2 **ou** `url` externa) |
| GET | `/v1/transcriptions/:id` | resultado (`?raw=true` inclui JSON bruto da xAI) |
| GET | `/v1/transcriptions?limit=N` | listagem |

### Parâmetros de `POST /v1/transcriptions`

```json
{
  "key": "uploads/2026-07-07/....m4a",   // ou "url": "https://..."
  "language": "pt",                        // padrão
  // diarização é SEMPRE ativa (não configurável) — segmentos por locutor
  "format": true,                          // ITN: "quinhentos miligramas" → "500 mg"
  "filler_words": true,                    // padrão: hesitações preservadas (análise clínica)
  "keyterms": ["cefaleia", "sertralina"],  // viés vocabular médico (máx. 100 termos)
  "multichannel": false, "channels": 2,    // gravações telefônicas estéreo
  "speaker_prefix": "Locutor",
  "sync": false                            // true → espera e retorna o resultado; false → 202 + polling
}
```

## Exemplo (consulta médica)

```bash
WKEY=$(security find-generic-password -s xai-stt-worker-api-key -w)
BASE=https://xai-stt.voither.workers.dev

# upload direto (streaming, áudios grandes)
KEY=$(curl -s -X PUT "$BASE/v1/audio/consulta.m4a" -H "X-Api-Key: $WKEY" \
  --data-binary @consulta.m4a | jq -r .key)

# transcrição diarizada síncrona
curl -s -X POST $BASE/v1/transcriptions -H "X-Api-Key: $WKEY" -H "Content-Type: application/json" \
  -d "{\"key\":\"$KEY\",\"diarize\":true,\"sync\":true,\"keyterms\":[\"anamnese\",\"posologia\"]}"
```

## Deploy / manutenção

```bash
npm run deploy        # requer CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY (global) ou CLOUDFLARE_API_TOKEN
npx wrangler tail     # logs ao vivo (observability habilitada)
```

Secrets no Worker: `XAI_API_KEY`, `AIG_TOKEN`, `WORKER_API_KEY`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
