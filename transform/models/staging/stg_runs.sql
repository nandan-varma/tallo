{{ config(materialized='view') }}

with raw as (
  select *
  from read_parquet('{{ raw_glob("runs") }}', union_by_name = true)
),
deduped as (
  select
    *,
    row_number() over (
      partition by run_id
      order by try_cast(finished_at as bigint) desc nulls last
    ) as _rn
  from raw
),
cleaned as (
  select
    cast(platform as varchar) as platform,
    cast(date as varchar) as date,
    cast(source_id as varchar) as source_id,
    cast(company as varchar) as company,
    cast(run_id as varchar) as run_id,
    try_cast(started_at as bigint) as started_at,
    try_cast(finished_at as bigint) as finished_at,
    try_cast(duration_ms as bigint) as duration_ms,
    lower(trim(cast(outcome as varchar))) as outcome,
    cast(listing_complete as boolean) as listing_complete,
    cast(details_complete as boolean) as details_complete,
    coalesce(cast(not_modified as boolean), false) as not_modified,
    coalesce(cast(board_not_found as boolean), false) as board_not_found,
    try_cast(requests as bigint) as requests,
    try_cast(listed as bigint) as listed,
    try_cast(changed as bigint) as changed,
    try_cast(closed as bigint) as closed,
    try_cast(reopened as bigint) as reopened,
    cast(issues_json as varchar) as issues_json
  from deduped
  where _rn = 1
)
select
  *,
  case when started_at is not null then to_timestamp(started_at) end as started_at_ts,
  case when finished_at is not null then to_timestamp(finished_at) end as finished_at_ts,
  cast(listing_complete as boolean) and outcome = 'complete' as is_complete_listing,
  cast(listing_complete as boolean) and outcome = 'complete' and not not_modified as is_closure_run
from cleaned
where started_at is not null
  and {{ lookback_filter('to_timestamp(started_at)') }}
