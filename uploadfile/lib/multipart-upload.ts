import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from "@aws-sdk/client-s3";
import {
  calculateParts,
  getConcurrencyFromEnv,
  getPartSizeFromEnv,
  MAX_OBJECT_SIZE,
} from "./multipart";

export type { CompletedPart } from "@aws-sdk/client-s3";

/**
 * Fonte de dados do upload: qualquer coisa que consiga ler um intervalo
 * de bytes sob demanda — um arquivo no disco, um Buffer em memória, etc.
 * O arquivo inteiro nunca é carregado em memória: só uma parte por vez.
 */
export interface SliceSource {
  /** Tamanho total, em bytes. */
  size: number;
  /** Lê os bytes [start, end) e devolve o conteúdo. */
  slice(start: number, end: number): Promise<Uint8Array>;
}

export interface UploadProgress {
  partNumber: number;
  uploadedBytes: number;
  totalBytes: number;
  partCount: number;
}

export interface MultipartUploadOptions {
  contentType?: string;
  /** Tamanho desejado da parte (padrão: UPLOAD_PART_SIZE_MB ou 100 MiB). */
  partSize?: number;
  /** Partes em paralelo (padrão: UPLOAD_CONCURRENCY ou 4). */
  concurrency?: number;
  /** Tentativas por parte (padrão: 3). */
  maxRetries?: number;
  /** Para retomar um upload: o uploadId já criado no storage. */
  existingUploadId?: string;
  /** Chamado assim que o upload é criado (ou ao retomar), com o uploadId. */
  onUploadStarted?: (uploadId: string) => void;
  /** Partes já enviadas (para retomar): [{ PartNumber, ETag }]. */
  completedParts?: CompletedPart[];
  /** Chamado após cada parte confirmada (útil para persistir o estado). */
  onPartComplete?: (part: CompletedPart, progress: UploadProgress) => void;
  /** Chamado após cada parte confirmada, com o progresso total. */
  onProgress?: (progress: UploadProgress) => void;
}

export interface MultipartUploadResult {
  key: string;
  uploadId: string;
  size: number;
  etag?: string;
  partCount: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Envia um arquivo (ou qualquer SliceSource) ao storage com multipart
 * direto do servidor. Cria o upload, envia as partes em paralelo com
 * retentativas, completa o upload e devolve o resultado. Em caso de
 * erro definitivo, aborta o upload no storage para não deixar partes
 * órfãs (salvo quando o upload foi retomado de um uploadId existente —
 * nesse caso o chamador decide o que fazer com ele).
 */
export async function uploadMultipart(
  client: S3Client,
  bucket: string,
  key: string,
  source: SliceSource,
  options: MultipartUploadOptions = {},
): Promise<MultipartUploadResult> {
  if (source.size <= 0) {
    throw new Error("O arquivo está vazio — nada para enviar.");
  }
  if (source.size > MAX_OBJECT_SIZE) {
    throw new Error("O arquivo excede o tamanho máximo de objeto do S3 (5 TiB).");
  }

  const partSize =
    options.partSize ?? getPartSizeFromEnv(process.env);
  const concurrency =
    options.concurrency ?? getConcurrencyFromEnv(process.env);
  const maxRetries = options.maxRetries ?? 3;

  const parts = calculateParts(source.size, partSize);
  const completed = new Map<number, CompletedPart>();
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
    (sum, part) =>
      sum + (parts[part.PartNumber! - 1]?.size ?? 0),
    0,
  );

  const report = (partNumber: number) => {
    const progress: UploadProgress = {
      partNumber,
      uploadedBytes,
      totalBytes: source.size,
      partCount: parts.length,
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
          let lastError: unknown;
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
              const done: CompletedPart = {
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
