#!/usr/bin/env python3
"""Seed CID-10 (DATASUS) and DCB/substancias (Anvisa) taxonomies as D1 SQL batches.

Sources:
- CID-10: espelho GitHub cleytonferrari/CidDataSus (CSVs oficiais DATASUS, latin-1, ';').
- DCB: nenhuma fonte CSV pública confiável da lista DCB consolidada foi encontrada;
  fallback (previsto): catálogo de substâncias a partir de
  https://dados.anvisa.gov.br/dados/DADOS_ABERTOS_MEDICAMENTOS.csv (coluna PRINCIPIO_ATIVO),
  deduplicado. Campo numero fica vazio ('').
"""
import csv, io, os, ssl, unicodedata, urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
SEED = os.path.join(BASE, "seed")
os.makedirs(SEED, exist_ok=True)

CID_BASE = "https://raw.githubusercontent.com/cleytonferrari/CidDataSus/master/CIDImport/Repositorio/Resources/"
ANVISA_MED = "https://dados.anvisa.gov.br/dados/DADOS_ABERTOS_MEDICAMENTOS.csv"
BATCH = 2000

def norm(s: str) -> str:
    s = unicodedata.normalize("NFD", s.lower())
    return "".join(c for c in s if not unicodedata.combining(c))

def esc(s: str) -> str:
    return s.replace("'", "''")

def fetch(url: str, insecure=False) -> bytes:
    ctx = ssl._create_unverified_context() if insecure else None
    with urllib.request.urlopen(url, context=ctx, timeout=300) as r:
        return r.read()

def write_batches(prefix: str, rows, sql_fn):
    n = 0
    for i in range(0, len(rows), BATCH):
        n += 1
        path = os.path.join(SEED, f"{prefix}_{n:03d}.sql")
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(sql_fn(r) for r in rows[i:i+BATCH]) + "\n")
    print(f"{prefix}: {len(rows)} rows in {n} files")

# ---- CID-10 ----
cid = {}
for name, col in (("CID-10-CATEGORIAS.CSV", "CAT"), ("CID-10-SUBCATEGORIAS.CSV", "SUBCAT")):
    data = fetch(CID_BASE + name).decode("latin-1")
    for row in csv.DictReader(io.StringIO(data), delimiter=";"):
        code = (row.get(col) or "").strip()
        desc = (row.get("DESCRICAO") or "").strip()
        if code and desc:
            cid[code] = desc
cid_rows = sorted(cid.items())

# ---- DCB / substancias ----
raw = fetch(ANVISA_MED, insecure=True).decode("latin-1")
subs = set()
for row in csv.DictReader(io.StringIO(raw), delimiter=";"):
    pa = (row.get("PRINCIPIO_ATIVO") or "").strip()
    if not pa:
        continue
    for part in pa.split("+"):
        part = " ".join(part.split()).strip().lower()
        if len(part) >= 3:
            subs.add(part)
dcb_rows = sorted(subs)

# ---- SQL files ----
with open(os.path.join(SEED, "00_schema.sql"), "w") as f:
    f.write("""CREATE TABLE IF NOT EXISTS cid10(code TEXT PRIMARY KEY, descricao TEXT NOT NULL, descricao_norm TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dcb(numero TEXT, nome TEXT NOT NULL, nome_norm TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS cid10_fts USING fts5(code UNINDEXED, descricao_norm);
CREATE VIRTUAL TABLE IF NOT EXISTS dcb_fts USING fts5(numero UNINDEXED, nome_norm);
DELETE FROM cid10;
DELETE FROM dcb;
DELETE FROM cid10_fts;
DELETE FROM dcb_fts;
""")

write_batches("cid10", cid_rows,
    lambda r: f"INSERT OR REPLACE INTO cid10(code,descricao,descricao_norm) VALUES('{esc(r[0])}','{esc(r[1])}','{esc(norm(r[1]))}');")
write_batches("dcb", dcb_rows,
    lambda s: f"INSERT INTO dcb(numero,nome,nome_norm) VALUES('','{esc(s)}','{esc(norm(s))}');")

with open(os.path.join(SEED, "zz_fts.sql"), "w") as f:
    f.write("INSERT INTO cid10_fts(code,descricao_norm) SELECT code,descricao_norm FROM cid10;\n"
            "INSERT INTO dcb_fts(numero,nome_norm) SELECT numero,nome_norm FROM dcb;\n")
print("done")
