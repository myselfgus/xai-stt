// Teste rápido do src/fuzzy.ts em Node puro.
// Rodar: node --experimental-strip-types scripts/test_fuzzy.mjs
// (fallback: esbuild src/fuzzy.ts → mjs e ajustar o import)
import { normalize, ratio, partialRatio, tokenSortRatio, wRatio } from "../src/fuzzy.ts";

let fail = 0;
function check(desc, cond, got) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${desc}  (got ${got})`);
  if (!cond) fail++;
}

check('ratio("abc","abc") = 100', ratio("abc", "abc") === 100, ratio("abc", "abc"));
check('normalize("  Sertralína  ") = "sertralina"', normalize("  Sertralína  ") === "sertralina", JSON.stringify(normalize("  Sertralína  ")));

const w1 = wRatio("cetralina", "sertralina");
check('wRatio("cetralina","sertralina") > 75', w1 > 75, w1.toFixed(1));

const t1 = tokenSortRatio("cloridrato benazepril", "benazepril cloridrato");
check('tokenSortRatio("cloridrato benazepril","benazepril cloridrato") = 100', t1 === 100, t1);

const w2 = wRatio("losartan 50mg", "losartana potassica");
check('wRatio("losartan 50mg","losartana potassica") > 70', w2 > 70, w2.toFixed(1));

const p1 = partialRatio("losartan", "losartana potassica");
check('partialRatio("losartan", "losartana potassica") alto', p1 > 85, p1.toFixed(1));

process.exit(fail ? 1 : 0);
