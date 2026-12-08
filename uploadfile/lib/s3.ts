import { S3Client } from "@aws-sdk/client-s3";

/**
 * Configuração do storage S3-compatível (Cloudflare R2, ou qualquer
 * endpoint S3-compatível). Tudo vem de variáveis de ambiente — nenhum
 * segredo é fixado em código.
 *
 * Variáveis:
 * - S3_ENDPOINT (obrigatória): ex. https://<account-id>.r2.cloudflarestorage.com
 * - S3_REGION (opcional, padrão "auto"): região do storage
 * - S3_ACCESS_KEY_ID (obrigatória)
 * - S3_SECRET_ACCESS_KEY (obrigatória)
 * - S3_BUCKET (obrigatória)
 */
export interface S3Config {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

const REQUIRED_VARS = [
  "S3_ENDPOINT",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_BUCKET",
] as const;

/** Lê e valida a configuração a partir do ambiente. Nunca inclui segredos na mensagem de erro. */
export function getS3Config(
  env: NodeJS.ProcessEnv = process.env,
): S3Config {
  const missing = REQUIRED_VARS.filter(
    (name) => !env[name] || env[name]!.trim() === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `Variáveis de ambiente obrigatórias ausentes: ${missing.join(", ")}. ` +
        `Copie .env.example para .env.local e preencha os valores.`,
    );
  }

  return {
    endpoint: env.S3_ENDPOINT!.trim(),
    region: (env.S3_REGION ?? "auto").trim() || "auto",
    accessKeyId: env.S3_ACCESS_KEY_ID!.trim(),
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!.trim(),
    bucket: env.S3_BUCKET!.trim(),
  };
}

/** Cria um S3Client a partir de uma configuração já validada. */
export function createS3Client(config: S3Config): S3Client {
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    // Path-style é obrigatório para endpoints customizados (ex.: R2 com
    // account-id no host, localhost e IPs) e funciona em qualquer
    // storage S3-compatível.
    forcePathStyle: true,
  });
}

/** Atalho: lê a config do ambiente e devolve um cliente pronto. */
export function getS3Client(env: NodeJS.ProcessEnv = process.env): S3Client {
  return createS3Client(getS3Config(env));
}

/** Devolve apenas o nome do bucket (útil para as rotas da API). */
export function getS3Bucket(env: NodeJS.ProcessEnv = process.env): string {
  return getS3Config(env).bucket;
}
