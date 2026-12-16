#!/usr/bin/env python3
"""Write a small deterministic raw-lake fixture (Parquet, hive-partitioned) for local dbt tests."""
import json
import sys
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path

import duckdb


def epoch(s: str) -> int:
    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp())


def h(seed: str) -> str:
    return sha256(seed.encode()).hexdigest()


SOURCES = [
    ("greenhouse", "acme", "Acme Corp"),
    ("lever", "beta", "Beta Labs"),
    ("ashby", "gamma", "Gamma Inc"),
]

RUNS = [
    # platform, date, source_id, company, outcome, listing_complete, details_complete, not_modified, listed_ids, started, duration_s, requests
    ("greenhouse", "2026-11-20", "greenhouse:acme", "Acme Corp", "complete", True, True, False, ["p1", "p2", "p3"], "2026-11-20T08:00:00Z", 4, 1),
    ("greenhouse", "2026-12-12", "greenhouse:acme", "Acme Corp", "complete", True, True, False, ["p1", "p2", "p3"], "2026-12-12T08:00:00Z", 5, 2),
    ("greenhouse", "2026-12-13", "greenhouse:acme", "Acme Corp", "complete", True, True, False, ["p1", "p2", "p4"], "2026-12-13T08:00:00Z", 6, 3),
    ("greenhouse", "2026-12-14", "greenhouse:acme", "Acme Corp", "complete", True, True, False, ["p1", "p4"], "2026-12-14T08:00:00Z", 4, 1),
    ("lever", "2026-12-12", "lever:beta", "Beta Labs", "complete", True, True, False, ["p10", "p11"], "2026-12-12T09:00:00Z", 3, 1),
    ("lever", "2026-12-13", "lever:beta", "Beta Labs", "complete", True, True, False, ["p10", "p11"], "2026-12-13T09:00:00Z", 3, 1),
    ("lever", "2026-12-14", "lever:beta", "Beta Labs", "partial", False, True, False, ["p10"], "2026-12-14T09:00:00Z", 2, 1),
    ("ashby", "2026-12-13", "ashby:gamma", "Gamma Inc", "complete", True, True, False, ["p20"], "2026-12-13T10:00:00Z", 2, 1),
    ("ashby", "2026-12-14", "ashby:gamma", "Gamma Inc", "complete", True, True, True, [], "2026-12-14T10:00:00Z", 1, 1),
]

POSTINGS = [
    # source_id, platform, source_key, company, posting_id, latest_date, latest_run_id, first_seen, title, loc_text, city, region, country, work_mode, posted_at
    ("greenhouse:acme", "greenhouse", "acme", "Acme Corp", "p1", "2026-12-14", "1765708800-acme", "2026-11-20T08:00:00Z", "Senior Backend Engineer", "Austin, TX, United States", "Austin", "TX", "US", "hybrid", "2026-12-01T12:00:00Z"),
    ("greenhouse:acme", "greenhouse", "acme", "Acme Corp", "p2", "2026-12-13", "1765612800-acme", "2026-11-20T08:00:00Z", "Platform Engineer", "Remote - United States", None, None, "US", "remote", "2026-12-10T12:00:00Z"),
    ("greenhouse:acme", "greenhouse", "acme", "Acme Corp", "p3", "2026-12-12", "1765526400-acme", "2026-11-20T08:00:00Z", "Data Engineer", "Berlin, Germany", "Berlin", None, "DE", "hybrid", "2026-11-25T12:00:00Z"),
    ("greenhouse:acme", "greenhouse", "acme", "Acme Corp", "p4", "2026-12-14", "1765708800-acme", "2026-12-13T08:00:00Z", "Site Reliability Engineer", "New York, NY", "New York", "NY", "US", "onsite", "2026-12-05T12:00:00Z"),
    ("lever:beta", "lever", "beta", "Beta Labs", "p10", "2026-12-13", "1765616400-beta", "2026-12-12T09:00:00Z", "Frontend Engineer", "London, UK", "London", None, None, None, "2026-12-03T12:00:00Z"),
    ("lever:beta", "lever", "beta", "Beta Labs", "p11", "2026-12-13", "1765616400-beta", "2026-12-12T09:00:00Z", "ML Engineer", "Dublin, Ireland", "Dublin", None, "IE", "remote", "2026-12-04T12:00:00Z"),
    ("ashby:gamma", "ashby", "gamma", "Gamma Inc", "p20", "2026-12-13", "1765616400-gamma", "2026-12-13T10:00:00Z", "Product Designer", "San Francisco, CA, United States", "San Francisco", "CA", "US", "hybrid", "2026-12-02T12:00:00Z"),
]


def write_dataset(con, rows, columns, dataset, out_dir: Path):
    con.execute("DROP TABLE IF EXISTS fixture")
    col_defs = ", ".join(f"{name} {typ}" for name, typ in columns.items())
    con.execute(f"CREATE TABLE fixture ({col_defs})")
    if rows:
        placeholders = ", ".join(["?"] * len(columns))
        names = ", ".join(columns.keys())
        con.executemany(f"INSERT INTO fixture ({names}) VALUES ({placeholders})", rows)
    groups = con.execute(
        "SELECT DISTINCT platform, date FROM fixture ORDER BY platform, date"
    ).fetchall() if rows else []
    for platform, date in groups:
        target = out_dir / dataset / f"platform={platform}" / f"date={date}" / "part-00000.parquet"
        target.parent.mkdir(parents=True, exist_ok=True)
        con.execute(
            f"COPY (SELECT * FROM fixture WHERE platform = ? AND date = ?) "
            f"TO '{target}' (FORMAT PARQUET, COMPRESSION ZSTD)",
            [platform, date],
        )


def main(out_root: str):
    out_dir = Path(out_root)
    con = duckdb.connect()

    run_ids = {}
    runs = []
    for (platform, date, source_id, company, outcome, lc, dc, nm, listed_ids, started, duration_s, requests) in RUNS:
        st = epoch(started)
        fin = st + duration_s
        run_id = f"{st}-{source_id.split(':')[1]}"
        run_ids[(source_id, date)] = run_id
        runs.append({
            "platform": platform,
            "date": date,
            "source_id": source_id,
            "company": company,
            "run_id": run_id,
            "started_at": st,
            "finished_at": fin,
            "duration_ms": duration_s * 1000,
            "outcome": outcome,
            "listing_complete": lc,
            "details_complete": dc,
            "not_modified": nm,
            "board_not_found": False,
            "requests": requests,
            "listed": len(listed_ids),
            "changed": 0,
            "closed": 0,
            "reopened": 0,
            "issues_json": "[]",
        })

    # Posting records: one old version at first_seen plus one latest version for postings with old first_seen.
    posting_rows = []
    for (source_id, platform, source_key, company, posting_id, latest_date, latest_run_id, first_seen, title, loc_text, city, region, country, work_mode, posted_at) in POSTINGS:
        fs_epoch = epoch(first_seen)
        latest_run = next(r for r in runs if r["source_id"] == source_id and r["date"] == latest_date)
        versions = [fs_epoch]
        if latest_run["finished_at"] != fs_epoch:
            versions.append(latest_run["finished_at"])
        for i, collected in enumerate(versions):
            collected_date = datetime.fromtimestamp(collected, tz=timezone.utc).strftime("%Y-%m-%d")
            source_hash = h(f"{source_id}:{posting_id}:content")
            row = {
                "platform": platform,
                "date": collected_date,
                "source_id": source_id,
                "source_key": source_key,
                "company": company,
                "posting_id": posting_id,
                "run_id": latest_run["run_id"],
                "collected_at": collected,
                "source_hash": source_hash,
                "dedupe_key": h(f"{company}:{title}:{posting_id}"),
                "jd_hash": h(f"jd:{source_id}:{posting_id}"),
                "title": title,
                "url": f"https://example.test/{source_id}/{posting_id}",
                "apply_url": f"https://example.test/{source_id}/{posting_id}/apply",
                "location_text": loc_text,
                "city": city,
                "region": region,
                "country_code": country,
                "work_mode": work_mode,
                "department": "Engineering",
                "team": "Core",
                "employment_type": "Full-time",
                "requisition_id": f"REQ-{posting_id}",
                "posted_at": epoch(posted_at),
                "source_updated_at": epoch(posted_at),
                "expires_at": None,
                "excerpt": f"{title} at {company}",
                "jd_bytes": 512,
                "facts_json": json.dumps({
                    "platform": platform,
                    "locations": [{"text": loc_text, "city": city, "region": region, "countryCode": country}],
                    "compensation": [],
                    "experience": [],
                    "extras": {},
                }),
                "raw_posting_json": json.dumps({
                    "id": posting_id,
                    "listing": {"id": posting_id, "title": title, "location": loc_text},
                    "detail": {"description": f"{title} at {company}"},
                }),
            }
            posting_rows.append(row)

    observation_rows = []
    for r in runs:
        platform, date, source_id = r["platform"], r["date"], r["source_id"]
        listed = next(x[8] for x in RUNS if x[1] == date and x[2] == source_id)
        for posting_id in listed:
            src = next(p for p in POSTINGS if p[0] == source_id and p[4] == posting_id)
            observation_rows.append({
                "platform": platform,
                "date": date,
                "source_id": source_id,
                "posting_id": posting_id,
                "source_hash": h(f"{source_id}:{posting_id}:content"),
                "run_id": r["run_id"],
                "observed_at": r["finished_at"],
            })

    # A slice may reach the raw lake even if its run has not written a terminal row.
    observation_rows.append({
        **observation_rows[-1],
        "run_id": "unfinished-run",
        "observed_at": epoch("2026-12-14T11:00:00Z"),
    })

    run_cols = {
        "platform": "VARCHAR", "date": "VARCHAR", "source_id": "VARCHAR", "company": "VARCHAR",
        "run_id": "VARCHAR", "started_at": "BIGINT", "finished_at": "BIGINT", "duration_ms": "BIGINT",
        "outcome": "VARCHAR", "listing_complete": "BOOLEAN", "details_complete": "BOOLEAN",
        "not_modified": "BOOLEAN", "board_not_found": "BOOLEAN", "requests": "BIGINT",
        "listed": "BIGINT", "changed": "BIGINT", "closed": "BIGINT", "reopened": "BIGINT",
        "issues_json": "VARCHAR",
    }
    posting_cols = {
        "platform": "VARCHAR", "date": "VARCHAR", "source_id": "VARCHAR", "source_key": "VARCHAR",
        "company": "VARCHAR", "posting_id": "VARCHAR", "run_id": "VARCHAR", "collected_at": "BIGINT",
        "source_hash": "VARCHAR", "dedupe_key": "VARCHAR", "jd_hash": "VARCHAR", "title": "VARCHAR",
        "url": "VARCHAR", "apply_url": "VARCHAR", "location_text": "VARCHAR", "city": "VARCHAR",
        "region": "VARCHAR", "country_code": "VARCHAR", "work_mode": "VARCHAR", "department": "VARCHAR",
        "team": "VARCHAR", "employment_type": "VARCHAR", "requisition_id": "VARCHAR",
        "posted_at": "BIGINT", "source_updated_at": "BIGINT", "expires_at": "BIGINT",
        "excerpt": "VARCHAR", "jd_bytes": "BIGINT", "facts_json": "VARCHAR", "raw_posting_json": "VARCHAR",
    }
    obs_cols = {
        "platform": "VARCHAR", "date": "VARCHAR", "source_id": "VARCHAR", "posting_id": "VARCHAR",
        "source_hash": "VARCHAR", "run_id": "VARCHAR", "observed_at": "BIGINT",
    }

    write_dataset(con, [tuple(r[c] for c in run_cols) for r in runs], run_cols, "runs", out_dir)
    write_dataset(con, [tuple(r[c] for c in posting_cols) for r in posting_rows], posting_cols, "postings", out_dir)
    write_dataset(con, [tuple(r[c] for c in obs_cols) for r in observation_rows], obs_cols, "observations", out_dir)

    print(f"fixture written: {len(runs)} runs, {len(posting_rows)} posting rows, {len(observation_rows)} observation rows -> {out_dir}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "target/fixture/raw")
