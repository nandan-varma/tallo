{{ config(materialized='view') }}

with raw as (
  select evidence.*
  from read_parquet('{{ raw_glob("observations") }}', union_by_name = true) as evidence
  -- A slice may land before its run finishes, or outlive an abandoned run.
  semi join {{ ref('stg_runs') }} r using (run_id, source_id, platform)
),
deduped as (
  select
    *,
    row_number() over (
      partition by run_id, source_id, posting_id
      order by date desc
    ) as _rn
  from raw
)
select
  cast(platform as varchar) as platform,
  cast(date as varchar) as date,
  cast(source_id as varchar) as source_id,
  cast(posting_id as varchar) as posting_id,
  cast(source_hash as varchar) as source_hash,
  cast(run_id as varchar) as run_id,
  try_cast(observed_at as bigint) as observed_at,
  case when try_cast(observed_at as bigint) is not null then to_timestamp(try_cast(observed_at as bigint)) end as observed_at_ts
from deduped
where _rn = 1
  and try_cast(observed_at as bigint) is not null
  and {{ lookback_filter('to_timestamp(try_cast(observed_at as bigint))') }}
