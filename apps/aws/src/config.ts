import { S3Client } from "@aws-sdk/client-s3";
import { GetParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";

export interface R2Credentials {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  bucket: string;
}

const parameterCache = new Map<string, Promise<string>>();

export function readParameter(ssm: SSMClient, name: string): Promise<string> {
  const cached = parameterCache.get(name);
  if (cached) return cached;
  const promise = ssm
    .send(new GetParameterCommand({ Name: name, WithDecryption: true }))
    .then((result) => {
      const value = result.Parameter?.Value;
      if (!value) throw new Error(`SSM parameter ${name} is missing or empty`);
      return value;
    });
  parameterCache.set(name, promise);
  promise.catch(() => parameterCache.delete(name));
  return promise;
}

export function clearParameterCache(): void {
  parameterCache.clear();
}

export async function loadR2Credentials(
  ssm: SSMClient,
  env: {
    R2_ACCOUNT_ID_PARAM: string;
    R2_ACCESS_KEY_PARAM: string;
    R2_SECRET_KEY_PARAM: string;
    R2_BUCKET: string;
  },
): Promise<R2Credentials> {
  const [accountId, accessKeyId, secretAccessKey] = await Promise.all([
    readParameter(ssm, env.R2_ACCOUNT_ID_PARAM),
    readParameter(ssm, env.R2_ACCESS_KEY_PARAM),
    readParameter(ssm, env.R2_SECRET_KEY_PARAM),
  ]);
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    bucket: env.R2_BUCKET,
  };
}

export function r2Client(credentials: R2Credentials): S3Client {
  return new S3Client({
    region: "auto",
    endpoint: credentials.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  });
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}
