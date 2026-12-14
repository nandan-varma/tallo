#!/usr/bin/env python3
"""Assert the expected fixture mart rows and print a small report."""
import json
import sys
from pathlib import Path

import duckdb

marts = Path(sys.argv[1])
con = duckdb.connect()
pc = con.execute(f"SELECT COUNT(*), list_sort(list(DISTINCT posting_uid)) FROM read_parquet('{marts}/postings_current/part-00000.parquet')").fetchone()
print(f"postings_current rows={pc[0]} postings={pc[1]}")
assert pc[0] == 6, pc
assert sorted(x.split(':')[-1] for x in pc[1]) == ['p1', 'p10', 'p11', 'p2', 'p20', 'p4'], pc[1]

ea = con.execute(f"SELECT employer_uid, open_postings, new_postings_7d, closed_postings_7d, boards_listed_7d FROM read_parquet('{marts}/employer_activity/part-00000.parquet') ORDER BY employer_uid").fetchall()
print("employer_activity:", ea)
acme = next(r for r in ea if 'Acme' in r[0])
assert acme[1:] == (3, 1, 1, 1), acme
beta = next(r for r in ea if 'Beta' in r[0])
assert beta[1:] == (2, 2, 0, 1), beta

pf = con.execute(f"SELECT platform, boards_total, boards_listed_24h, boards_listed_7d, open_postings, freshness_status FROM read_parquet('{marts}/platform_freshness/part-00000.parquet') ORDER BY platform").fetchall()
print("platform_freshness:", pf)
assert pf == [('ashby', 1, 1, 1, 1, 'fresh'), ('greenhouse', 1, 1, 1, 3, 'fresh'), ('lever', 1, 1, 1, 2, 'fresh')], pf

manifest = json.loads(Path(f"{marts}/manifest.json").read_text().strip().splitlines()[0])
print("manifest:", manifest)
assert manifest["postings_current_rows"] == 6
assert manifest["employer_activity_rows"] == 3
assert manifest["platform_freshness_rows"] == 3
print("fixture marts OK")
