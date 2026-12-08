import { CreateMultipartUploadCommand } from "@aws-sdk/client-s3";
import { getS3Bucket, getS3Client } from "@/lib/s3";
import {
  calculatePartSize,
  getPartSizeFromEnv,
  makeObjectKey,
  MAX_OBJECT_SIZE,
} from "@/lib/multipart";
import {
  isNonEmptyString,
  isValidFileSize,
  jsonError,
  readJsonBody,
  toErrorResponse,
} from "@/lib/api-helpers";


/**
 * POST /api/upload/initiate
 * Corpo: { filename, size, contentType? }
 * Resposta: { key, uploadId, partSize, partCount, bucket }
 *
 * Inicia um upload multipart no storage e devolve os dados que o
 * navegador precisa para enviar as partes direto ao storage.
 */
export async function POST(req: Request) {
  try {
    const body = await readJsonBody(req);
    if (!body) {
      return jsonError("Corpo da requisição inválido. Envie um JSON.", 400);
    }

    const { filename, size, contentType } = body;

    if (!isNonEmptyString(filename) || filename.length > 255) {
      return jsonError("Informe um nome de arquivo válido (até 255 caracteres).", 400);
    }
    if (!isValidFileSize(size)) {
      return jsonError(
        `Informe um tamanho de arquivo válido (1 byte a ${MAX_OBJECT_SIZE} bytes / 5 TiB).`,
        400,
      );
    }
    if (
      contentType !== undefined &&
      (!isNonEmptyString(contentType) || contentType.length > 255)
    ) {
      return jsonError("contentType inválido.", 400);
    }

    const client = getS3Client();
    const bucket = getS3Bucket();
    const key = makeObjectKey(filename);
    const partSize = getPartSizeFromEnv();
    const { partCount } = calculatePartSize(size, partSize);

    const created = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType || undefined,
      }),
    );
    if (!created.UploadId) {
      return jsonError("O storage não devolveu um UploadId.", 500);
    }

    return Response.json({
      key,
      uploadId: created.UploadId,
      partSize,
      partCount,
      bucket,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
