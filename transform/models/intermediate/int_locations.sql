{{ config(materialized='table') }}

select
  source_id,
  posting_id,
  coalesce(country_code, '') as country_code,
  coalesce(region, '') as region,
  coalesce(location_text, '') as location_text,
  country_code = 'US' as is_us,
  case
    when country_code is null then true
    else regexp_matches(country_code, '^[A-Z]{2}$')
  end as country_code_format_ok,
  case
    when country_code = 'US' then length(trim(coalesce(location_text, ''))) > 0
    else true
  end as us_has_location_text,
  case
    when country_code = 'US' and region is not null
      then regexp_matches(region, '^[A-Z]{2}$')
    else true
  end as us_region_format_ok
from {{ ref('int_latest_postings') }}
