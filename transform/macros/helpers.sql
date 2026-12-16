{% macro as_of_date_expr() -%}
  {%- if var('as_of_date', '') != '' -%}
    CAST('{{ var("as_of_date") }}' AS DATE)
  {%- else -%}
    current_date
  {%- endif -%}
{%- endmacro %}

{% macro raw_glob(dataset) -%}
{{ var('raw_base') | trim }}/{{ dataset }}/platform=*/date=*/part-*.parquet
{%- endmacro %}

{% macro lookback_filter(column) -%}
CAST({{ column }} AS TIMESTAMP) >= (CAST({{ as_of_date_expr() }} AS TIMESTAMP) - INTERVAL '{{ var("lookback_days") }} days')
{%- endmacro %}
