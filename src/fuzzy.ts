/**
 * fuzzy.ts — matching aproximado estilo RapidFuzz em TypeScript puro (sem deps).
 * Usado para casar suspeitas diagnósticas (CID-10) e substâncias (DCB)
 * com as tabelas de taxonomia no D1.
 */

/**
 * Normaliza texto: minúsculas + trim + remoção de acentos (NFD, remove
 * combining marks U+0300–U+036F) + colapsa espaços múltiplos.
 * Comportamento idêntico ao norm() python (unicodedata NFD sem combining).
 */
export function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

/** Distância de Levenshtein clássica (custo 1), O(n*m) com duas linhas. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * Similaridade normalizada 0-100 (estilo RapidFuzz):
 * score = (len(a)+len(b)-dist) / (len(a)+len(b)) * 100
 */
export function ratio(a: string, b: string): number {
  const total = a.length + b.length;
  if (total === 0) return 100;
  return ((total - levenshtein(a, b)) / total) * 100;
}

/**
 * Melhor ratio entre a menor string e todas as janelas do mesmo
 * tamanho na maior (deslizamento passo 1). OK para strings curtas.
 */
export function partialRatio(a: string, b: string): number {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length === 0) return longer.length === 0 ? 100 : 0;
  if (shorter.length === longer.length) return ratio(shorter, longer);
  let best = 0;
  for (let i = 0; i + shorter.length <= longer.length; i++) {
    const r = ratio(shorter, longer.slice(i, i + shorter.length));
    if (r > best) best = r;
    if (best === 100) break;
  }
  return best;
}

/** Tokeniza por não-alfanumérico, ordena, junta com espaço e aplica ratio. */
export function tokenSortRatio(a: string, b: string): number {
  const sortJoin = (s: string) =>
    s.split(/[^a-z0-9]+/i).filter(Boolean).sort().join(" ");
  return ratio(sortJoin(a), sortJoin(b));
}

/**
 * Composição estilo WRatio:
 * - normaliza ambos e remove tokens de dosagem ("50mg", "10ml", "0,9%"),
 *   preservando alfanuméricos clínicos ("b12", "b6");
 * - max(ratio, tokenSortRatio, partialRatio*0.9 quando comprimentos
 *   diferem por fator > 1.5). Retorna 0-100.
 */
export function wRatio(a: string, b: string): number {
  const clean = (s: string) =>
    normalize(s)
      .split(" ")
      .filter((t) => t && !/^\d+([.,]\d+)?(mg|mcg|g|kg|ml|l|ui|%)?$/i.test(t) && !/^(mg|mcg|g|kg|ml|l|ui)$/i.test(t))
      .join(" ");
  const x = clean(a);
  const y = clean(b);
  if (!x || !y) return 0;
  let best = Math.max(ratio(x, y), tokenSortRatio(x, y));
  const [lo, hi] = x.length <= y.length ? [x.length, y.length] : [y.length, x.length];
  if (lo > 0 && hi / lo > 1.5) {
    best = Math.max(best, partialRatio(x, y) * 0.9);
  }
  return Math.min(100, best);
}
