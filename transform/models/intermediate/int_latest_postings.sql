{{ config(materialized='table') }}

with ranked as (
  select
    p.*,
    min(p.collected_at) over (partition by p.source_id, p.posting_id) as first_seen_at,
    row_number() over (
      partition by p.source_id, p.posting_id
      order by p.collected_at desc, p.run_id desc
    ) as _rn
  from {{ ref('stg_postings') }} p
)
select *
exclude (_rn)
from ranked
where _rn = 1
