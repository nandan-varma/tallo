locals {
  name_prefix = "tallo"

  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region

  ssm_ingest_token_arn = "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_ingest_token_param}"
}

resource "aws_sns_topic" "alerts" {
  name = "${local.name_prefix}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# One daily invocation of at most ten minutes at 512 MB is about 9,300 GB-seconds a month, well inside the
# Lambda free tier (400,000 GB-seconds and one million requests a month).
module "canary_lambda" {
  source = "./modules/lambda"

  name        = "${local.name_prefix}-canary"
  source_dir  = "${path.module}/dist/canary"
  handler     = "index.handler"
  memory_size = 512
  timeout     = 600

  environment = {
    TALLO_API_URL      = var.tallo_api_url
    INGEST_TOKEN_PARAM = var.ssm_ingest_token_param
    BOARDS_PER_RUN     = tostring(var.boards_per_run)
    COLLECTOR_VERSION  = "aws-canary-1"
  }

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = [local.ssm_ingest_token_arn]
    },
  ]
}

# A failed run alarms instead of running again: the next day's run is the retry.
resource "aws_lambda_function_event_invoke_config" "canary" {
  function_name                = module.canary_lambda.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

module "workflow" {
  source = "./modules/workflow"

  name_prefix = local.name_prefix
  account_id  = local.account_id
  region      = local.region
  enabled     = var.schedules_enabled

  schedules = {
    daily-canary = {
      expression = "cron(0 8 * * ? *)"
      lambda_arn = module.canary_lambda.function_arn
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "canary_errors" {
  alarm_name          = "${local.name_prefix}-canary-errors"
  alarm_description   = "The daily collection canary failed: a board could not be collected, or the claim failed."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = module.canary_lambda.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
