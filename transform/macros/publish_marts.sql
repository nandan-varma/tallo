{% macro publish_marts() %}
  {% set marts = ['postings_current', 'employer_activity', 'platform_freshness'] %}
  {% set base = var('marts_base') %}
  {% for mart in marts %}
    {% set relation = ref(mart) %}
    {% set target = base ~ '/' ~ mart ~ '/part-00000.parquet' %}
    {% do run_query("COPY (SELECT * FROM " ~ relation ~ ") TO '" ~ target ~ "' (FORMAT PARQUET, COMPRESSION ZSTD, OVERWRITE_OR_IGNORE true)") %}
    {{ log("published " ~ mart ~ " -> " ~ target, info=True) }}
  {% endfor %}
  {% set manifest_sql %}
    SELECT
      CAST(now() AS VARCHAR) AS built_at,
      CAST({{ as_of_date_expr() }} AS VARCHAR) AS as_of_date,
      (SELECT COUNT(*) FROM {{ ref('postings_current') }}) AS postings_current_rows,
      (SELECT COUNT(*) FROM {{ ref('employer_activity') }}) AS employer_activity_rows,
      (SELECT COUNT(*) FROM {{ ref('platform_freshness') }}) AS platform_freshness_rows
  {% endset %}
  {% do run_query("COPY (" ~ manifest_sql ~ ") TO '" ~ base ~ "/manifest.json' (FORMAT JSON, OVERWRITE_OR_IGNORE true)") %}
  {{ log("published marts manifest -> " ~ base ~ "/manifest.json", info=True) }}
{% endmacro %}
