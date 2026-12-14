{{ config(materialized='table') }}

with p as (
  select * from {{ ref('int_latest_postings') }}
),
pr as (
  select * from {{ ref('int_posting_presence') }}
),
loc as (
  select * from {{ ref('int_locations') }}
)
select
  p.source_id || ':' || p.posting_id as posting_uid,
  p.source_id,
  p.posting_id,
  p.platform,
  p.source_key,
  p.company,
  p.title,
  p.url,
  p.apply_url,
  p.location_text,
  p.city,
  p.region,
  p.country_code,
  p.work_mode,
  p.department,
  p.team,
  p.employment_type,
  p.requisition_id,
  p.posted_at_ts as posted_at,
  p.source_updated_at_ts as source_updated_at,
  p.expires_at_ts as expires_at,
  p.collected_at_ts as collected_at,
  to_timestamp(p.first_seen_at) as first_seen_at,
  pr.last_seen_at,
  pr.absent_runs,
  p.dedupe_key,
  p.jd_hash,
  p.excerpt,
  p.facts_json,
  loc.is_us,
  pr.presence_status
from p
join pr
  on pr.source_id = p.source_id and pr.posting_id = p.posting_id
join loc
  on loc.source_id = p.source_id and loc.posting_id = p.posting_id
where pr.presence_status = 'open'
