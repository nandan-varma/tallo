locals {
  benchmark_topic = var.alerts_topic_arn
}

resource "aws_iam_role" "states" {
  name = "${var.name_prefix}-states-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "states.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
    ]
  })
}

resource "aws_iam_role_policy" "states" {
  name = "${var.name_prefix}-states-policy"
  role = aws_iam_role.states.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [var.dispatcher_lambda_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["sns:Publish"]
        Resource = [var.alerts_topic_arn]
      },
    ]
  })
}

resource "aws_sfn_state_machine" "daily" {
  name     = var.state_machine_name
  role_arn = aws_iam_role.states.arn
  type     = "STANDARD"

  definition = jsonencode({
    Comment = "Tallo daily collection dispatch: one Lambda task, failure notified over SNS; ~3 transitions/day."
    StartAt = "Dispatch"
    States = {
      Dispatch = {
        Type     = "Task"
        Resource = "arn:aws:states:::lambda:invoke"
        Parameters = {
          FunctionName = var.dispatcher_lambda_arn
          "Payload.$"  = "$"
        }
        OutputPath = "$.Payload"
        Retry = [
          {
            ErrorEquals = [
              "Lambda.ServiceException",
              "Lambda.AWSLambdaException",
              "Lambda.SdkClientException",
              "Lambda.TooManyRequestsException",
            ]
            IntervalSeconds = 10
            MaxAttempts     = 2
            BackoffRate     = 2
          },
        ]
        Catch = [
          {
            ErrorEquals = ["States.ALL"]
            ResultPath  = "$.error"
            Next        = "NotifyFailure"
          },
        ]
        Next = "Succeeded"
      }
      NotifyFailure = {
        Type     = "Task"
        Resource = "arn:aws:states:::sns:publish"
        Parameters = {
          TopicArn    = var.alerts_topic_arn
          Subject     = "Tallo daily collection dispatch failed"
          "Message.$" = "States.JsonToString($.error)"
        }
        Next = "Failed"
      }
      Succeeded = {
        Type = "Succeed"
      }
      Failed = {
        Type  = "Fail"
        Error = "DispatchFailed"
        Cause = "Dispatcher Lambda failed after retries; see the execution history and worker alarms."
      }
    }
  })
}

resource "aws_iam_role" "scheduler_states" {
  name = "${var.name_prefix}-scheduler-states-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "scheduler.amazonaws.com" }
        Action    = "sts:AssumeRole"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = var.account_id
          }
        }
      },
    ]
  })
}

resource "aws_iam_role_policy" "scheduler_states" {
  name = "${var.name_prefix}-scheduler-states-policy"
  role = aws_iam_role.scheduler_states.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["states:StartExecution"]
        Resource = [aws_sfn_state_machine.daily.arn]
      },
    ]
  })
}

resource "aws_scheduler_schedule" "daily" {
  name       = var.schedule_name
  group_name = "default"

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression          = var.schedule_expression
  schedule_expression_timezone = "UTC"

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:sfn:startExecution"
    role_arn = aws_iam_role.scheduler_states.arn
    input = jsonencode({
      StateMachineArn = aws_sfn_state_machine.daily.arn
      Input           = "{}"
    })
  }
}

resource "aws_iam_role" "scheduler_compactor" {
  name = "${var.name_prefix}-scheduler-compactor-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "scheduler.amazonaws.com" }
        Action    = "sts:AssumeRole"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = var.account_id
          }
        }
      },
    ]
  })
}

resource "aws_iam_role_policy" "scheduler_compactor" {
  name = "${var.name_prefix}-scheduler-compactor-policy"
  role = aws_iam_role.scheduler_compactor.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = [var.compactor_lambda_arn]
      },
    ]
  })
}

resource "aws_scheduler_schedule" "compaction" {
  name       = var.compaction_schedule_name
  group_name = "default"

  flexible_time_window {
    mode = "OFF"
  }

  schedule_expression          = var.compaction_schedule_expression
  schedule_expression_timezone = "UTC"

  target {
    arn      = var.compactor_lambda_arn
    role_arn = aws_iam_role.scheduler_compactor.arn
    input    = jsonencode({ trigger = "hourly-compaction" })
  }
}
