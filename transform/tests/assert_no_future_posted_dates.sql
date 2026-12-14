-- No posting in the current mart may claim a posted date after it was collected or after the as-of date.
select
  posting_uid,
  posted_at,
  collected_at
from {{ ref('postings_current') }}
where posted_at > collected_at + interval '1 day'
   or posted_at > (cast({{ as_of_date_expr() }} as timestamp) + interval '1 day')
