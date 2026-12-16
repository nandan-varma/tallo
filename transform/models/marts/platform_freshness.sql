{{ config(materialized='table') }}

with sources as (
  select * from {{ ref('int_source_freshness') }}
),
runs as (
  select * from {{ ref('stg_runs') }}
),
open_postings as (
  select platform, count(*) as open_postings
  from {{ ref('postings_current') }}
  group by platform
),
as_of as (
  select {{ as_of_date_expr() }} as as_of_date
),
source_agg as (
  select
    platform,
    count(*) as boards_total,
    count(case when days_since_listed is not null and days_since_listed <= 1 then 1 end) as boards_listed_24h,
    count(case when days_since_listed is not null and days_since_listed <= 7 then 1 end) as boards_listed_7d,
    count(case when days_since_complete is null or days_since_complete >= 7 then 1 end) as boards_stale_7d,
    count(case when freshness_status = 'hidden' then 1 end) as boards_hidden_14d,
    max(last_listed_at) as last_listed_at,
    max(last_complete_at) as last_complete_at
  from sources
  group by platform
),
run_agg as (
  select
    r.platform,
    count(case when cast(r.date as date) >= cast(a.as_of_date as date) - 7 then 1 end) as runs_7d,
    count(case when cast(r.date as date) >= cast(a.as_of_date as date) - 7 and r.is_complete_listing then 1 end) as complete_runs_7d,
    count(case when cast(r.date as date) >= cast(a.as_of_date as date) - 7 and not r.is_complete_listing then 1 end) as partial_runs_7d,
    median(r.duration_ms) / 1000.0 as median_run_seconds,
    quantile_cont(r.duration_ms, 0.9) / 1000.0 as p90_run_seconds
  from runs r
  cross join as_of a
  group by r.platform
)
select
  s.platform,
  s.boards_total,
  s.boards_listed_24h,
  s.boards_listed_7d,
  s.boards_stale_7d,
  s.boards_hidden_14d,
  coalesce(o.open_postings, 0) as open_postings,
  coalesce(r.runs_7d, 0) as runs_7d,
  coalesce(r.complete_runs_7d, 0) as complete_runs_7d,
  coalesce(r.partial_runs_7d, 0) as partial_runs_7d,
  case when coalesce(r.runs_7d, 0) > 0
    then coalesce(r.complete_runs_7d, 0) * 1.0 / r.runs_7d else null end as complete_rate_7d,
  s.last_listed_at,
  s.last_complete_at,
  r.median_run_seconds,
  r.p90_run_seconds,
  case
    when s.boards_listed_7d = s.boards_total and s.boards_total > 0 then 'fresh'
    when s.boards_listed_7d > 0 then 'partial'
    else 'stale'
  end as freshness_status
from source_agg s
left join run_agg r on r.platform = s.platform
left join open_postings o on o.platform = s.platform
