-- Every observation row must belong to a run row for the same source and platform.
select o.run_id, o.source_id, o.platform
from {{ ref('stg_observations') }} o
left join {{ ref('stg_runs') }} r
  on r.run_id = o.run_id and r.source_id = o.source_id and r.platform = o.platform
where r.run_id is null
