{{ config(materialized='table') }}

with presence as (
  select * from {{ ref('int_posting_presence') }}
),
latest as (
  select
    p.source_id,
    p.posting_id,
    p.platform,
    p.company,
    p.first_seen_at
  from {{ ref('int_latest_postings') }} p
),
joined as (
  select
    l.platform,
    l.company,
    l.source_id,
    l.posting_id,
    l.first_seen_at,
    pr.presence_status,
    pr.closed_at
  from latest l
  join presence pr
    on pr.source_id = l.source_id and pr.posting_id = l.posting_id
),
freshness as (
  select * from {{ ref('int_source_freshness') }}
),
as_of as (
  select {{ as_of_date_expr() }} as as_of_date
)
select
  j.platform || ':' || j.company as employer_uid,
  j.platform,
  j.company,
  count(distinct case when j.presence_status = 'open' then j.posting_id end) as open_postings,
  count(distinct case
    when j.presence_status = 'open'
      and to_timestamp(j.first_seen_at) >= (cast(a.as_of_date as timestamp) - interval '7 days')
      then j.posting_id end) as new_postings_7d,
  count(distinct case
    when j.presence_status = 'closed'
      and cast(j.closed_at as date) >= cast(a.as_of_date as date) - 7
      then j.posting_id end) as closed_postings_7d,
  count(distinct j.source_id) as boards_tracked,
  count(distinct case
    when f.freshness_status = 'fresh' then j.source_id end) as boards_listed_7d,
  max(f.last_listed_at) as last_listed_at
from joined j
cross join as_of a
left join freshness f
  on f.source_id = j.source_id
group by 1, 2, 3
