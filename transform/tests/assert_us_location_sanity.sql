-- US rows must carry location text and well-formed codes; no facts are invented, only format sanity.
select
  posting_uid,
  location_text,
  country_code,
  region
from {{ ref('postings_current') }}
where country_code = 'US'
  and (
    location_text is null
    or length(trim(location_text)) = 0
    or (region is not null and not regexp_matches(region, '^[A-Z]{2}$'))
  )
union all
select
  posting_uid,
  location_text,
  country_code,
  region
from {{ ref('postings_current') }}
where country_code is not null
  and not regexp_matches(country_code, '^[A-Z]{2}$')
