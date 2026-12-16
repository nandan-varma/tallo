locals {
  name_prefix = "tallo"

  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region

  ssm_ingest_token_arn = "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_ingest_token_param}"
  ssm_r2_arns = [
    "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_r2_access_key_param}",
    "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_r2_secret_key_param}",
    "arn:aws:ssm:${local.region}:${local.account_id}:parameter${var.ssm_r2_account_id_param}",
  ]

  common_env = {
    TABLE_NAME = module.dynamodb.table_name
    R2_BUCKET  = var.r2_bucket
  }
}

module "sqs" {
  source = "./modules/sqs"

  name_prefix                = local.name_prefix
  visibility_timeout_seconds = 1080
  max_receive_count          = 3
}

module "dynamodb" {
  source = "./modules/dynamodb"

  table_name     = "${local.name_prefix}-pipeline"
  read_capacity  = var.dynamodb_read_capacity
  write_capacity = var.dynamodb_write_capacity
}

resource "aws_sns_topic" "alerts" {
  name = "${local.name_prefix}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

module "dispatcher_lambda" {
  source = "./modules/lambda"

  name        = "${local.name_prefix}-dispatcher"
  source_dir  = "${path.module}/dist/dispatcher"
  memory_size = 512
  timeout     = 120

  environment = merge(local.common_env, {
    TALLO_API_URL               = var.tallo_api_url
    INGEST_TOKEN_PARAM          = var.ssm_ingest_token_param
    QUEUE_URL                   = module.sqs.queue_url
    MAX_BOARDS_PER_RUN          = tostring(var.max_boards_per_run)
    DAILY_WORKER_SECONDS_BUDGET = tostring(var.daily_worker_seconds_budget)
    COLLECTOR_VERSION           = "aws-0.1.0"
    LOG_LEVEL                   = "INFO"
  })

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = [local.ssm_ingest_token_arn]
    },
    {
      Effect   = "Allow"
      Action   = ["sqs:SendMessage", "sqs:GetQueueAttributes"]
      Resource = [module.sqs.queue_arn]
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:BatchWriteItem", "dynamodb:Query"]
      Resource = [module.dynamodb.table_arn]
    },
  ]
}

module "worker_lambda" {
  source = "./modules/lambda"

  name        = "${local.name_prefix}-collector"
  source_dir  = "${path.module}/dist/worker"
  memory_size = 512
  timeout     = 180

  environment = merge(local.common_env, {
    TALLO_API_URL       = var.tallo_api_url
    INGEST_TOKEN_PARAM  = var.ssm_ingest_token_param
    R2_ACCESS_KEY_PARAM = var.ssm_r2_access_key_param
    R2_SECRET_KEY_PARAM = var.ssm_r2_secret_key_param
    R2_ACCOUNT_ID_PARAM = var.ssm_r2_account_id_param
    QUEUE_URL           = module.sqs.queue_url
    LANDING_PREFIX      = "landing"
    SLICE_POSTINGS      = "100"
    SLICE_SECONDS       = "60"
    MAX_SLICES          = "2"
    COLLECTOR_VERSION   = "aws-0.1.0"
    LOG_LEVEL           = "INFO"
  })

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = concat([local.ssm_ingest_token_arn], local.ssm_r2_arns)
    },
    {
      Effect   = "Allow"
      Action   = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"]
      Resource = [module.sqs.queue_arn]
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:BatchWriteItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
      Resource = [module.dynamodb.table_arn]
    },
  ]
}

module "compactor_lambda" {
  source = "./modules/lambda"

  name        = "${local.name_prefix}-lake-compactor"
  source_dir  = "${path.module}/dist/compactor"
  memory_size = 512
  timeout     = 300

  environment = {
    R2_BUCKET           = var.r2_bucket
    R2_ACCESS_KEY_PARAM = var.ssm_r2_access_key_param
    R2_SECRET_KEY_PARAM = var.ssm_r2_secret_key_param
    R2_ACCOUNT_ID_PARAM = var.ssm_r2_account_id_param
    LANDING_PREFIX      = "landing"
    LAKE_PREFIX         = "raw"
    LOG_LEVEL           = "INFO"
  }

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = local.ssm_r2_arns
    },
  ]
}

# Scheduler delivers asynchronously. A failed dispatch or compaction alarms instead of running
# again with another full work budget. The queue has its own bounded retry policy.
resource "aws_lambda_function_event_invoke_config" "scheduled" {
  for_each = toset(["tallo-dispatcher", "tallo-lake-compactor"])

  function_name                = each.key == "tallo-dispatcher" ? module.dispatcher_lambda.function_name : module.compactor_lambda.function_name
  maximum_retry_attempts       = 0
  maximum_event_age_in_seconds = 60
}

resource "aws_lambda_event_source_mapping" "worker_sqs" {
  event_source_arn = module.sqs.queue_arn
  function_name    = module.worker_lambda.function_name
  batch_size       = 1
  enabled          = true

  # Account Lambda concurrency is limited to 10 (UnreservedConcurrentExecutions=10), so no
  # function reserves concurrency. The ESM scaling cap is the worker's blast-radius control.
  scaling_config {
    maximum_concurrency = 2
  }
}

module "workflow" {
  source = "./modules/workflow"

  name_prefix = local.name_prefix
  account_id  = local.account_id
  region      = local.region
  enabled     = var.schedules_enabled

  schedules = {
    daily-dispatch = {
      expression = "cron(0 8 * * ? *)"
      lambda_arn = module.dispatcher_lambda.function_arn
    }
    daily-compaction = {
      expression = "cron(5 12 * * ? *)"
      lambda_arn = module.compactor_lambda.function_arn
    }
  }
}

module "alarms" {
  source = "./modules/alarms"

  name_prefix              = local.name_prefix
  alerts_topic_arn         = aws_sns_topic.alerts.arn
  dlq_queue_name           = module.sqs.dlq_name
  worker_function_name     = module.worker_lambda.function_name
  dispatcher_function_name = module.dispatcher_lambda.function_name
  compactor_function_name  = module.compactor_lambda.function_name
}
