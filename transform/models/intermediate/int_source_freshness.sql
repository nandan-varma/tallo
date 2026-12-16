{{ config(materialized='table') }}

with per_source as (
  select
    source_id,
    platform,
    max(case when listed > 0 then date end) as last_listed_date,
    max(case when listed > 0 then coalesce(finished_at, started_at) end) as last_listed_at,
    max(case when is_complete_listing then date end) as last_complete_date,
    max(case when is_complete_listing then coalesce(finished_at, started_at) end) as last_complete_at,
    max(date) as last_run_date,
    max(coalesce(finished_at, started_at)) as last_run_at,
    count(*) as runs_in_window,
    sum(case when is_complete_listing then 1 else 0 end) as complete_runs_in_window
  from {{ ref('stg_runs') }}
  group by source_id, platform
)
select
  *,
  date_diff('day', cast(last_listed_date as date), cast({{ as_of_date_expr() }} as date)) as days_since_listed,
  date_diff('day', cast(last_complete_date as date), cast({{ as_of_date_expr() }} as date)) as days_since_complete,
  case
    when last_listed_date is null then 'hidden'
    when date_diff('day', cast(last_listed_date as date), cast({{ as_of_date_expr() }} as date)) >= 14 then 'hidden'
    when date_diff('day', cast(last_listed_date as date), cast({{ as_of_date_expr() }} as date)) >= 7 then 'stale'
    else 'fresh'
  end as freshness_status
from per_source
