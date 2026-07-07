/**
 * Camada clínica (XAIMed.pdf): duas chamadas Grok 4.3 com Structured Outputs estritos.
 *  A) normalizeTranscript — corrige a transcrição bruta do STT (terminologia médica,
 *     nomes de fármacos, erros fonéticos, pontuação/ITN) preservando [Locutor N] e
 *     paralinguagem. Apenas a versão normalizada é persistida como transcrição.
 *  B) extractClinical — estrutura SOAP + BIRP e lista candidatos de diagnóstico/fármaco
 *     a partir da transcrição NORMALIZADA.
 *
 * Regras xAI (Grok 4.3 reasoning): usar max_completion_tokens; NUNCA enviar temperature,
 * presence_penalty, frequency_penalty ou stop — retornam 400.
 */

export interface ClinicalEnv {
  XAI_API_KEY: string;
  GROK_MODEL: string;
  REASONING_EFFORT: string;
  MAX_COMPLETION_TOKENS: string;
}

export interface ClinicalDoc {
  doctor_name: string | null;
  patient_name: string | null;
  soap: { subjective: string; objective: string; assessment: string; plan: string };
  birp: { behavior: string; intervention: string; response: string; plan: string };
  cid_candidates: { suspicion: string }[];
  medication_candidates: { substance: string; dosage: string | null; route: string | null }[];
}

const XAI_CHAT_URL = "https://api.x.ai/v1/chat/completions";

async function grokStructured<T>(
  env: ClinicalEnv,
  system: string,
  user: string,
  schemaName: string,
  schema: Record<string, unknown>,
  reasoningEffort?: string
): Promise<T> {
  const res = await fetch(XAI_CHAT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.XAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: env.GROK_MODEL,
      reasoning_effort: reasoningEffort ?? env.REASONING_EFFORT ?? "high",
      max_completion_tokens: Number(env.MAX_COMPLETION_TOKENS ?? 16384),
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: schemaName, strict: true, schema },
      },
    }),
  });
  if (!res.ok) throw new Error(`xAI chat ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json<any>();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("xAI chat: resposta sem content");
  return JSON.parse(content) as T;
}

// ---------------------------------------------------------------------------
// Etapa A — normalização da transcrição (estilo AHDI/Medscribe, declarativa)
// ---------------------------------------------------------------------------

const NORMALIZE_SYSTEM = `Situação: Você é um especialista em transcrição médica (padrão AHDI) que revisa transcrições automáticas de consultas médicas em português brasileiro, diarizadas por locutor.

Tarefa: Corrija a transcrição fornecida de forma estritamente declarativa:
- Corrija erros fonéticos do reconhecimento de fala, especialmente nomes de medicamentos (ex.: "Cetralin" → "sertralina"), termos médicos, exames e anatomia. Para fármacos deturpados, use o contexto clínico e a posologia para inferir a denominação correta (ex.: "metrazol 20 mg em jejum" para azia → "omeprazol 20 mg em jejum") quando a evidência contextual for forte.
- Padronize terminologia médica e grafia; normalize números, dosagens e unidades (ex.: "cinquenta miligramas" → "50 mg").
- Corrija pontuação e capitalização.

Restrições: NUNCA altere o conteúdo clínico, NUNCA adicione ou remova informações, NUNCA resuma. Preserve TODAS as linhas e os marcadores de locutor no formato [Locutor N] exatamente como estão (um turno por linha). Preserve hesitações e preenchimentos ("é...", "uh", "hum") e repetições — são sinal clínico. Se não tiver certeza de uma correção, mantenha o original.

Resultado: Retorne JSON aderente ao schema com o texto integral corrigido em normalized_text, mantendo uma linha por turno de fala.`;

const NORMALIZE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["normalized_text"],
  properties: {
    normalized_text: { type: "string", description: "Transcrição integral corrigida, uma linha por turno [Locutor N]" },
  },
};

export async function normalizeTranscript(
  env: ClinicalEnv,
  rawDiarizedText: string
): Promise<string> {
  const out = await grokStructured<{ normalized_text: string }>(
    env,
    NORMALIZE_SYSTEM,
    `Transcrição bruta:\n\n${rawDiarizedText}`,
    "transcricao_normalizada",
    NORMALIZE_SCHEMA,
    "low" // correção textual é literal; low = latência e custo mínimos
  );
  const text = out.normalized_text?.trim();
  if (!text) throw new Error("normalizeTranscript: normalized_text vazio");
  return text;
}

// ---------------------------------------------------------------------------
// Etapa B — estruturação clínica SOAP + BIRP (paradigma STCO do XAIMed.pdf)
// ---------------------------------------------------------------------------

const CLINICAL_SYSTEM = `Situação: Atue como um especialista em triagem médica, editor clínico e auditor de codificação clínica altamente qualificado, processando consultas em português brasileiro.

Tarefa: Processe a transcrição diarizada anexa. Identifique o médico e o paciente pelos turnos de fala, extraia seus nomes quando declarados, e converta a narrativa nos formatos SOAP (Subjetivo, Objetivo, Avaliação, Plano) e BIRP (Comportamento, Intervenção, Resposta, Plano). Liste as suspeitas diagnósticas em cid_candidates (inclua hipóteses verbalizadas por qualquer participante, marcando-as como suspeitas) e os fármacos declarados em medication_candidates — em substance coloque APENAS o nome do princípio ativo (sem dose, frequência ou instruções); posologia vai em dosage e via de administração em route.

Restrições: NUNCA invente, presuma ou fabrique sinais vitais, dosagens de medicamentos, planos de tratamento ou diagnósticos que não estejam explicitamente declarados na transcrição. Se uma informação estiver ausente, retorne null (campos anuláveis) ou string vazia (seções sem conteúdo). Não infira diagnósticos além do que o médico verbalizou como hipótese.

Resultado: Respeite rigorosamente o JSON Schema fornecido. Mapeie todas as queixas principais no array de diagnósticos e as terapias declaradas no array de medicamentos. Escreva as seções SOAP/BIRP em português clínico conciso.`;

const CLINICAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["doctor_name", "patient_name", "soap", "birp", "cid_candidates", "medication_candidates"],
  properties: {
    doctor_name: { type: ["string", "null"] },
    patient_name: { type: ["string", "null"] },
    soap: {
      type: "object",
      additionalProperties: false,
      required: ["subjective", "objective", "assessment", "plan"],
      properties: {
        subjective: { type: "string" },
        objective: { type: "string" },
        assessment: { type: "string" },
        plan: { type: "string" },
      },
    },
    birp: {
      type: "object",
      additionalProperties: false,
      required: ["behavior", "intervention", "response", "plan"],
      properties: {
        behavior: { type: "string" },
        intervention: { type: "string" },
        response: { type: "string" },
        plan: { type: "string" },
      },
    },
    cid_candidates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["suspicion"],
        properties: { suspicion: { type: "string" } },
      },
    },
    medication_candidates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["substance", "dosage", "route"],
        properties: {
          substance: { type: "string" },
          dosage: { type: ["string", "null"] },
          route: { type: ["string", "null"] },
        },
      },
    },
  },
};

export async function extractClinical(
  env: ClinicalEnv,
  normalizedText: string,
  reasoningEffort?: string
): Promise<ClinicalDoc> {
  return grokStructured<ClinicalDoc>(
    env,
    CLINICAL_SYSTEM,
    `Transcrição normalizada da consulta:\n\n${normalizedText}`,
    "documento_clinico",
    CLINICAL_SCHEMA,
    reasoningEffort
  );
}
