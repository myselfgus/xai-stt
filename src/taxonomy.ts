/**
 * taxonomy.ts — matching de suspeitas diagnósticas → CID-10 e
 * substâncias → DCB usando FTS5 (bm25) com fallback fuzzy (wRatio).
 *
 * Tabelas esperadas no D1:
 *   cid10(code, descricao, descricao_norm) + FTS5 cid10_fts(code UNINDEXED, descricao_norm)
 *   dcb(numero, nome, nome_norm)           + FTS5 dcb_fts(numero UNINDEXED, nome_norm)
 */

import { normalize, wRatio } from "./fuzzy";

export interface TaxonomyMatch {
  code: string;
  name: string;
  score: number;
  method: "fts" | "fuzzy";
}

/** Configuração por taxonomia (nomes de tabela/colunas). */
interface TaxonomyConfig {
  table: string;      // tabela base
  fts: string;        // tabela FTS5
  codeCol: string;    // coluna do código na base
  nameCol: string;    // coluna do nome legível
  normCol: string;    // coluna normalizada (indexada no FTS)
  extraLike: boolean; // busca LIKE adicional p/ nomes curtos (DCB)
}

const MIN_SCORE = 55;       // corte final
const FTS_OK_SCORE = 70;    // abaixo disso, aciona fallback fuzzy

interface Row { code: string; name: string; norm: string }

/** Tokens FTS5: filtra <2 chars, escapa aspas e envolve em aspas duplas. */
function ftsQuery(q: string): string | null {
  const tokens = q
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  return tokens.length ? tokens.join(" AND ") : null;
}

async function ftsCandidates(db: D1Database, cfg: TaxonomyConfig, q: string): Promise<Row[]> {
  const match = ftsQuery(q);
  if (!match) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT f.${cfg.codeCol} AS code, t.${cfg.nameCol} AS name, t.${cfg.normCol} AS norm
         FROM ${cfg.fts} f JOIN ${cfg.table} t ON t.${cfg.codeCol} = f.${cfg.codeCol}
         WHERE ${cfg.fts} MATCH ?
         ORDER BY bm25(${cfg.fts}) LIMIT 10`
      )
      .bind(match)
      .all<Row>();
    return results ?? [];
  } catch {
    // MATCH inválido (sintaxe FTS5) → sem resultados, deixa o fallback agir
    return [];
  }
}

async function fuzzyCandidates(db: D1Database, cfg: TaxonomyConfig, q: string): Promise<Row[]> {
  const first = q.split(" ")[0] ?? "";
  const rows: Row[] = [];
  if (first.length >= 2) {
    try {
      const { results } = await db
        .prepare(
          `SELECT ${cfg.codeCol} AS code, ${cfg.nameCol} AS name, ${cfg.normCol} AS norm
           FROM ${cfg.table} WHERE ${cfg.normCol} LIKE ? LIMIT 400`
        )
        .bind(first.slice(0, 2) + "%")
        .all<Row>();
      rows.push(...(results ?? []));
    } catch { /* ignora */ }
  }
  // DCB (nomes curtos): tolera sufixo E prefixo trocados pelo STT —
  // busca infixo sem os 2 últimos chars ("losartan(a)") e infixo do núcleo
  // sem os 2 primeiros chars ("cetralina" → "%tralina%" → sertralina)
  if (cfg.extraLike && first.length > 4) {
    for (const pattern of ["%" + first.slice(0, -2) + "%", "%" + first.slice(2) + "%"]) {
      try {
        const { results } = await db
          .prepare(
            `SELECT ${cfg.codeCol} AS code, ${cfg.nameCol} AS name, ${cfg.normCol} AS norm
             FROM ${cfg.table} WHERE ${cfg.normCol} LIKE ? LIMIT 200`
          )
          .bind(pattern)
          .all<Row>();
        rows.push(...(results ?? []));
      } catch { /* ignora */ }
    }
  }
  return rows;
}

/** Estratégia FTS → (fallback) fuzzy, score canônico sempre via wRatio. */
async function matchTaxonomy(
  db: D1Database,
  cfg: TaxonomyConfig,
  input: string,
  limit: number
): Promise<TaxonomyMatch[]> {
  const q = normalize(input);
  if (!q) return [];

  const ftsRows = await ftsCandidates(db, cfg, q);
  const matches: TaxonomyMatch[] = ftsRows.map((r) => ({
    code: String(r.code),
    name: r.name,
    score: wRatio(q, r.norm),
    method: "fts" as const,
  }));

  const bestFts = matches.reduce((m, x) => Math.max(m, x.score), 0);
  if (matches.length === 0 || bestFts < FTS_OK_SCORE) {
    const fuzzyRows = await fuzzyCandidates(db, cfg, q);
    for (const r of fuzzyRows) {
      matches.push({
        code: String(r.code),
        name: r.name,
        score: wRatio(q, r.norm),
        method: "fuzzy",
      });
    }
  }

  // dedupe por code+name (DCB pode ter numero vazio), mantém maior score
  const byCode = new Map<string, TaxonomyMatch>();
  for (const m of matches) {
    const k = `${m.code}|${m.name}`;
    const prev = byCode.get(k);
    if (!prev || m.score > prev.score) byCode.set(k, m);
  }
  return [...byCode.values()]
    .filter((m) => m.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((m) => ({ ...m, score: Math.round(m.score * 10) / 10 }));
}

/** Casa uma suspeita diagnóstica com códigos CID-10. */
export async function matchCid(db: D1Database, suspicion: string, limit = 3): Promise<TaxonomyMatch[]> {
  return matchTaxonomy(db, {
    table: "cid10", fts: "cid10_fts",
    codeCol: "code", nameCol: "descricao", normCol: "descricao_norm",
    extraLike: false,
  }, suspicion, limit);
}

/** Casa uma substância com a Denominação Comum Brasileira (DCB). */
export async function matchDcb(db: D1Database, substance: string, limit = 3): Promise<TaxonomyMatch[]>{
  return matchTaxonomy(db, {
    table: "dcb", fts: "dcb_fts",
    codeCol: "numero", nameCol: "nome", normCol: "nome_norm",
    extraLike: true,
  }, substance, limit);
}
