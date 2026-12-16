{{ config(materialized='view') }}

with raw as (
  select evidence.*
  from read_parquet('{{ raw_glob("postings") }}', union_by_name = true) as evidence
  semi join {{ ref('stg_runs') }} r using (run_id, source_id, platform)
),
deduped as (
  select
    *,
    row_number() over (
      partition by source_id, posting_id, collected_at, source_hash
      order by date desc, run_id desc
    ) as _rn
  from raw
),
cleaned as (
  select
    cast(platform as varchar) as platform,
    cast(date as varchar) as date,
    cast(source_id as varchar) as source_id,
    cast(source_key as varchar) as source_key,
    cast(company as varchar) as company,
    cast(posting_id as varchar) as posting_id,
    cast(run_id as varchar) as run_id,
    try_cast(collected_at as bigint) as collected_at,
    cast(source_hash as varchar) as source_hash,
    cast(dedupe_key as varchar) as dedupe_key,
    cast(jd_hash as varchar) as jd_hash,
    nullif(trim(cast(title as varchar)), '') as title,
    nullif(cast(url as varchar), '') as url,
    nullif(cast(apply_url as varchar), '') as apply_url,
    nullif(trim(cast(location_text as varchar)), '') as location_text,
    nullif(trim(cast(city as varchar)), '') as city,
    nullif(trim(cast(region as varchar)), '') as region,
    upper(nullif(trim(cast(country_code as varchar)), '')) as country_code,
    nullif(lower(trim(cast(work_mode as varchar))), '') as work_mode,
    nullif(trim(cast(department as varchar)), '') as department,
    nullif(trim(cast(team as varchar)), '') as team,
    nullif(trim(cast(employment_type as varchar)), '') as employment_type,
    nullif(trim(cast(requisition_id as varchar)), '') as requisition_id,
    try_cast(posted_at as bigint) as posted_at,
    try_cast(source_updated_at as bigint) as source_updated_at,
    try_cast(expires_at as bigint) as expires_at,
    cast(excerpt as varchar) as excerpt,
    try_cast(jd_bytes as bigint) as jd_bytes,
    cast(facts_json as varchar) as facts_json,
    cast(raw_posting_json as varchar) as raw_posting_json
  from deduped
  where _rn = 1
)
select
  *,
  to_timestamp(collected_at) as collected_at_ts,
  case when posted_at is not null then to_timestamp(posted_at) end as posted_at_ts,
  case when source_updated_at is not null then to_timestamp(source_updated_at) end as source_updated_at_ts,
  case when expires_at is not null then to_timestamp(expires_at) end as expires_at_ts
from cleaned
where collected_at is not null
  and {{ lookback_filter('to_timestamp(collected_at)') }}
