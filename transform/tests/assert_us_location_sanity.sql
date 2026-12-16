-- US rows must carry stated location text and well-formed, non-empty fields.
-- Region names are source-stated free text (e.g. a source can write "Califonia"), so they are
-- checked for presence/shape, never rewritten into a state code here.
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
    or (region is not null and length(trim(region)) = 0)
    or (city is not null and length(trim(city)) = 0)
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
