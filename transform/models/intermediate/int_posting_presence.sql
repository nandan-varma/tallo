{{ config(materialized='table') }}

with closure_runs as (
  select
    source_id,
    run_id,
    date,
    started_at,
    finished_at,
    ran_at,
    row_number() over (
      partition by source_id
      order by ran_at desc, run_id desc
    ) as rn
  from (
    select
      source_id,
      run_id,
      date,
      started_at,
      finished_at,
      coalesce(finished_at, started_at) as ran_at
    from {{ ref('stg_runs') }}
    where is_closure_run
  ) r
),
source_runs as (
  select
    source_id,
    max(case when rn = 1 then run_id end) as latest_run_id,
    max(case when rn = 2 then run_id end) as previous_run_id,
    max(case when rn = 1 then date end) as latest_run_date,
    max(case when rn = 1 then ran_at end) as latest_run_at
  from closure_runs
  where rn <= 2
  group by source_id
),
observed as (
  select
    o.source_id,
    o.posting_id,
    max(case when cr.rn = 1 then 1 else 0 end) as in_latest,
    max(case when cr.rn = 2 then 1 else 0 end) as in_previous,
    max(o.observed_at_ts) as last_observed_at
  from {{ ref('stg_observations') }} o
  join closure_runs cr
    on cr.run_id = o.run_id and cr.source_id = o.source_id and cr.rn <= 2
  group by 1, 2
),
postings as (
  select
    p.source_id,
    p.posting_id,
    p.platform,
    p.company,
    p.first_seen_at,
    sr.latest_run_id,
    sr.previous_run_id,
    sr.latest_run_date,
    sr.latest_run_at,
    coalesce(ob.in_latest, 0) as in_latest,
    coalesce(ob.in_previous, 0) as in_previous,
    ob.last_observed_at
  from {{ ref('int_latest_postings') }} p
  left join source_runs sr on sr.source_id = p.source_id
  left join observed ob on ob.source_id = p.source_id and ob.posting_id = p.posting_id
),
classified as (
  select
    *,
    case
      when latest_run_id is null then 0
      when in_latest = 1 then 0
      when in_previous = 1 then 1
      when previous_run_id is not null then 2
      else 1
    end as absent_runs,
    case
      when latest_run_id is null then 'unknown'
      when in_latest = 1 then 'open'
      when in_previous = 1 then 'open'
      when previous_run_id is not null then 'closed'
      else 'open'
    end as presence_status
  from postings
)
select
  *,
  case when presence_status = 'closed' then to_timestamp(latest_run_at) end as closed_at,
  case when presence_status = 'open' then coalesce(last_observed_at, to_timestamp(first_seen_at)) end as last_seen_at
from classified
