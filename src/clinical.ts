/**
 * Camada clínica: UMA chamada Grok 4.3 (Structured Outputs estritos) que produz a
 * transcrição normalizada INTEGRAL — com correções fonéticas/terminológicas, papéis
 * identificados ([Médico]/[Paciente]) — e aponta medicações citadas e CIDs possíveis.
 * Não gera SOAP/BIRP.
 *
 * Regras xAI (Grok 4.3 reasoning): usar max_completion_tokens; NUNCA enviar
 * temperature, presence_penalty, frequency_penalty ou stop — retornam 400.
 */

export interface ClinicalEnv {
  XAI_API_KEY: string;
  GROK_MODEL: string;
  REASONING_EFFORT: string;
  MAX_COMPLETION_TOKENS: string;
}

export interface AnnotatedTranscript {
  doctor_name: string | null;
  patient_name: string | null;
  normalized_text: string;
  cid_candidates: { suspicion: string }[];
  medication_candidates: { substance: string; dosage: string | null; route: string | null }[];
}

const XAI_CHAT_URL = "https://api.x.ai/v1/chat/completions";

const SYSTEM = `Situação: Você é um especialista em transcrição médica (padrão AHDI) e auditoria clínica, revisando transcrições automáticas de consultas em português brasileiro, diarizadas por locutor (formato "[Locutor N] fala", um turno por linha).

Tarefa:
1. Produza a transcrição normalizada INTEGRAL: corrija erros fonéticos do reconhecimento de fala (especialmente nomes de medicamentos — ex.: "Cetralin" → "sertralina" —, termos médicos, exames e anatomia; use o contexto clínico e a posologia para inferir a denominação correta quando a evidência for forte), padronize terminologia e grafia, normalize números, dosagens e unidades (ex.: "cinquenta miligramas" → "50 mg") e corrija pontuação.
2. Identifique quem é o profissional de saúde e quem é o paciente pelo conteúdo do diálogo e substitua os rótulos dos turnos por [Médico] e [Paciente] (use [Locutor N] apenas se o papel for indeterminável; outros participantes: [Acompanhante]). Extraia os nomes do profissional (doctor_name) e do paciente (patient_name) quando declarados.
3. Liste em medication_candidates os fármacos citados (substance = APENAS o princípio ativo, sem dose; posologia em dosage; via em route) e em cid_candidates as hipóteses/suspeitas diagnósticas verbalizadas na consulta.

Restrições: NUNCA altere o conteúdo clínico, NUNCA adicione, remova ou resuma informações da transcrição — ela precisa permanecer inteira, um turno por linha. Preserve hesitações e preenchimentos ("é...", "uh", "hum") e repetições — são sinal clínico. NUNCA invente dosagens, diagnósticos ou nomes não declarados: ausente → null. Se não tiver certeza de uma correção, mantenha o original.

Resultado: Respeite rigorosamente o JSON Schema fornecido.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["doctor_name", "patient_name", "normalized_text", "cid_candidates", "medication_candidates"],
  properties: {
    doctor_name: { type: ["string", "null"] },
    patient_name: { type: ["string", "null"] },
    normalized_text: {
      type: "string",
      description: "Transcrição integral corrigida, um turno por linha, rótulos [Médico]/[Paciente]",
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

export async function annotateTranscript(
  env: ClinicalEnv,
  rawDiarizedText: string,
  reasoningEffort?: string
): Promise<AnnotatedTranscript> {
  const res = await fetch(XAI_CHAT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.XAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: env.GROK_MODEL,
      reasoning_effort: reasoningEffort ?? env.REASONING_EFFORT ?? "high",
      max_completion_tokens: Number(env.MAX_COMPLETION_TOKENS ?? 1000000),
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `Transcrição bruta:\n\n${rawDiarizedText}` },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "transcricao_normalizada", strict: true, schema: SCHEMA },
      },
    }),
  });
  if (!res.ok) throw new Error(`xAI chat ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const data = await res.json<any>();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("xAI chat: resposta sem content");
  const out = JSON.parse(content) as AnnotatedTranscript;
  if (!out.normalized_text?.trim()) throw new Error("annotateTranscript: normalized_text vazio");
  return out;
}
