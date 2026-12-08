/**
 * Upload multipart direto ao storage (S3-compatível, ex.: Cloudflare R2).
 *
 * Cria o upload, envia as partes em paralelo com retentativas, completa
 * o upload e devolve o resultado. Em caso de erro definitivo, aborta o
 * upload no storage para não deixar partes órfãs (salvo quando o upload
 * foi retomado de um uploadId existente — nesse caso o chamador decide
 * o que fazer com ele).
 *
 * O arquivo inteiro nunca é carregado em memória: só uma parte por vez,
 * lida sob demanda pela `source.slice(start, end)`.
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import {
  calculateParts,
  getConcurrencyFromEnv,
  getPartSizeFromEnv,
  MAX_OBJECT_SIZE,
} from "./multipart.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {S3Client} client
 * @param {string} bucket
 * @param {string} key
 * @param {{ size: number, slice: (start: number, end: number) => Promise<Uint8Array> }} source
 * @param {object} [options]
 * @param {string} [options.contentType]
 * @param {number} [options.partSize] — padrão: UPLOAD_PART_SIZE_MB ou 100 MiB
 * @param {number} [options.concurrency] — padrão: UPLOAD_CONCURRENCY ou 4
 * @param {number} [options.maxRetries] — tentativas por parte (padrão 3)
 * @param {string} [options.existingUploadId] — para retomar um upload
 * @param {(uploadId: string) => void} [options.onUploadStarted]
 * @param {Array<{PartNumber: number, ETag: string}>} [options.completedParts] — partes já enviadas (retomada)
 * @param {(part: {PartNumber: number, ETag: string}, progress: object) => void} [options.onPartComplete]
 * @param {(progress: object) => void} [options.onProgress]
 */
export async function uploadMultipart(client, bucket, key, source, options = {}) {
  if (source.size <= 0) {
    throw new Error("O arquivo está vazio — nada para enviar.");
  }
  if (source.size > MAX_OBJECT_SIZE) {
    throw new Error("O arquivo excede o tamanho máximo de objeto do S3 (5 TiB).");
  }

  const partSize = options.partSize ?? getPartSizeFromEnv(process.env);
  const concurrency = options.concurrency ?? getConcurrencyFromEnv(process.env);
  const maxRetries = options.maxRetries ?? 3;

  const parts = calculateParts(source.size, partSize);
  const completed = new Map();
  for (const p of options.completedParts ?? []) {
    if (p.PartNumber !== undefined && p.ETag) {
      completed.set(p.PartNumber, { PartNumber: p.PartNumber, ETag: p.ETag });
    }
  }

  let uploadId = options.existingUploadId;
  const createdHere = !uploadId;
  if (!uploadId) {
    const created = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ContentType: options.contentType,
      }),
    );
    if (!created.UploadId) {
      throw new Error("O storage não devolveu um UploadId ao iniciar o upload.");
    }
    uploadId = created.UploadId;
  }
  options.onUploadStarted?.(uploadId);

  let uploadedBytes = [...completed.values()].reduce(
    (sum, part) => sum + (parts[part.PartNumber - 1]?.size ?? 0),
    0,
  );

  const report = (partNumber) => {
    const progress = {
      partNumber,
      uploadedBytes,
      totalBytes: source.size,
      partCount: parts.length,
      completedParts: completed.size,
    };
    options.onProgress?.(progress);
    return progress;
  };

  try {
    const pending = parts.filter((p) => !completed.has(p.partNumber));

    // Pool de workers: cada um pega a próxima parte pendente.
    let nextIndex = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, pending.length) },
      async () => {
        while (nextIndex < pending.length) {
          const part = pending[nextIndex++];
          let lastError;
          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
              const body = await source.slice(part.start, part.end);
              const res = await client.send(
                new UploadPartCommand({
                  Bucket: bucket,
                  Key: key,
                  UploadId: uploadId,
                  PartNumber: part.partNumber,
                  Body: body,
                }),
              );
              if (!res.ETag) {
                throw new Error(
                  `O storage não devolveu ETag para a parte ${part.partNumber}.`,
                );
              }
              const done = {
                PartNumber: part.partNumber,
                ETag: res.ETag,
              };
              completed.set(part.partNumber, done);
              uploadedBytes += part.size;
              const progress = report(part.partNumber);
              options.onPartComplete?.(done, progress);
              lastError = undefined;
              break;
            } catch (error) {
              lastError = error;
              if (attempt < maxRetries) {
                await sleep(500 * 2 ** (attempt - 1)); // backoff: 0,5s, 1s, 2s…
              }
            }
          }
          if (lastError) {
            throw new Error(
              `Falha ao enviar a parte ${part.partNumber} após ${maxRetries} tentativas: ${errorMessage(lastError)}`,
            );
          }
        }
      },
    );
    await Promise.all(workers);

    const ordered = [...completed.values()].sort(
      (a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0),
    );
    const done = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: ordered },
      }),
    );

    return {
      key,
      uploadId,
      size: source.size,
      etag: done.ETag,
      partCount: parts.length,
    };
  } catch (error) {
    // Só aborta uploads criados nesta chamada; um upload retomado
    // pertence ao estado salvo do chamador.
    if (createdHere) {
      await client
        .send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
          }),
        )
        .catch(() => undefined);
    }
    throw error;
  }
}
