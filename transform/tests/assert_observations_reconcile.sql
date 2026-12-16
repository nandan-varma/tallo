-- A complete listing must have evidence for every posting it finalized as seen. A posting that
-- disappears during detail collection may have been observed but not counted in the final run.
select r.run_id, r.source_id, r.platform
from {{ ref('stg_runs') }} r
left join {{ ref('stg_observations') }} o
  on o.run_id = r.run_id and o.source_id = r.source_id and o.platform = r.platform
where r.is_closure_run
group by r.run_id, r.source_id, r.platform, r.listed
having count(o.posting_id) < r.listed
