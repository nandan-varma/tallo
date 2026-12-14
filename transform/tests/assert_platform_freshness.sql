-- Freshness guard: every platform present in the lake must have a board listed within the last 7 days.
select platform, boards_total, boards_listed_7d, last_listed_at
from {{ ref('platform_freshness') }}
where boards_total > 0
  and coalesce(boards_listed_7d, 0) = 0
