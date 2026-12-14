locals {
  name_prefix = "tallo"

  built_lambdas = fileexists("${path.module}/dist/dispatcher/index.mjs") && fileexists("${path.module}/dist/worker/index.mjs") && fileexists("${path.module}/dist/compactor/index.mjs")
  lambda_dir    = var.lambda_dist_dir != null ? var.lambda_dist_dir : (local.built_lambdas ? "${path.module}/dist" : "${path.module}/placeholder")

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
  visibility_timeout_seconds = 960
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
  source_dir  = "${local.lambda_dir}/dispatcher"
  memory_size = var.dispatcher_memory_mb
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
  source_dir  = "${local.lambda_dir}/worker"
  memory_size = var.worker_memory_mb
  timeout     = var.worker_timeout_seconds

  environment = merge(local.common_env, {
    TALLO_API_URL       = var.tallo_api_url
    INGEST_TOKEN_PARAM  = var.ssm_ingest_token_param
    R2_ACCESS_KEY_PARAM = var.ssm_r2_access_key_param
    R2_SECRET_KEY_PARAM = var.ssm_r2_secret_key_param
    R2_ACCOUNT_ID_PARAM = var.ssm_r2_account_id_param
    QUEUE_URL           = module.sqs.queue_url
    LAKE_PREFIX         = "raw"
    LANDING_PREFIX      = "landing"
    WORK_PREFIX         = "work"
    SLICE_POSTINGS      = "100"
    SLICE_SECONDS       = "480"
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
  source_dir  = "${local.lambda_dir}/compactor"
  memory_size = var.compactor_memory_mb
  timeout     = 300

  environment = merge(local.common_env, {
    R2_ACCESS_KEY_PARAM   = var.ssm_r2_access_key_param
    R2_SECRET_KEY_PARAM   = var.ssm_r2_secret_key_param
    R2_ACCOUNT_ID_PARAM   = var.ssm_r2_account_id_param
    LANDING_PREFIX        = "landing"
    LAKE_PREFIX           = "raw"
    COMPACT_LOOKBACK_DAYS = "2"
    LOG_LEVEL             = "INFO"
  })

  policy_statements = [
    {
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = local.ssm_r2_arns
    },
    {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
      Resource = [module.dynamodb.table_arn]
    },
  ]
}

resource "aws_lambda_event_source_mapping" "worker_sqs" {
  event_source_arn = module.sqs.queue_arn
  function_name    = module.worker_lambda.function_name
  batch_size       = 1
  enabled          = true

  # Account Lambda concurrency is limited to 10 (UnreservedConcurrentExecutions=10), so no
  # function reserves concurrency. The ESM scaling cap is the worker's blast-radius control.
  scaling_config {
    maximum_concurrency = var.worker_max_concurrency
  }
}

module "workflow" {
  source = "./modules/workflow"

  name_prefix                    = local.name_prefix
  account_id                     = local.account_id
  state_machine_name             = "${local.name_prefix}-daily-pipeline"
  schedule_name                  = "${local.name_prefix}-daily-dispatch"
  compaction_schedule_name       = "${local.name_prefix}-hourly-compaction"
  schedule_expression            = var.schedule_expression
  compaction_schedule_expression = var.compaction_schedule_expression
  dispatcher_lambda_arn          = module.dispatcher_lambda.function_arn
  compactor_lambda_arn           = module.compactor_lambda.function_arn
  alerts_topic_arn               = aws_sns_topic.alerts.arn
}

module "alarms" {
  source = "./modules/alarms"

  name_prefix              = local.name_prefix
  alerts_topic_arn         = aws_sns_topic.alerts.arn
  dlq_queue_name           = module.sqs.dlq_name
  worker_function_name     = module.worker_lambda.function_name
  dispatcher_function_name = module.dispatcher_lambda.function_name
  compactor_function_name  = module.compactor_lambda.function_name
  state_machine_arn        = module.workflow.state_machine_arn
}

module "github_oidc" {
  source = "./modules/github-oidc"

  count = var.create_github_oidc ? 1 : 0

  name = "${local.name_prefix}-terraform-plan"
  repo = var.github_repo
}
