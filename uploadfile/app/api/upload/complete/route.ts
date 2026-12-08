import {
  CompleteMultipartUploadCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getS3Bucket, getS3Client } from "@/lib/s3";
import {
  isValidKey,
  isValidPartNumber,
  isValidUploadId,
  jsonError,
  readJsonBody,
  toErrorResponse,
} from "@/lib/api-helpers";


/**
 * POST /api/upload/complete
 * Corpo: { key, uploadId, parts: [{ PartNumber, ETag }] }
 * Resposta: { key, etag, size, location }
 *
 * Finaliza o upload multipart: o storage junta as partes no objeto
 * final. Depois confirma o tamanho com HeadObject.
 */
export async function POST(req: Request) {
  try {
    const body = await readJsonBody(req);
    if (!body) {
      return jsonError("Corpo da requisição inválido. Envie um JSON.", 400);
    }

    const { key, uploadId, parts } = body;

    if (!isValidKey(key)) {
      return jsonError("Chave do objeto inválida.", 400);
    }
    if (!isValidUploadId(uploadId)) {
      return jsonError("UploadId inválido.", 400);
    }
    if (!Array.isArray(parts) || parts.length === 0) {
      return jsonError("Informe a lista de partes enviadas.", 400);
    }
    for (const part of parts) {
      if (
        typeof part !== "object" ||
        part === null ||
        !isValidPartNumber((part as { PartNumber?: unknown }).PartNumber) ||
        typeof (part as { ETag?: unknown }).ETag !== "string" ||
        ((part as { ETag: string }).ETag?.trim() ?? "") === ""
      ) {
        return jsonError(
          "Cada parte precisa de PartNumber (1 a 10.000) e ETag.",
          400,
        );
      }
    }

    const sorted = [...parts]
      .map((p) => ({
        PartNumber: (p as { PartNumber: number }).PartNumber,
        ETag: (p as { ETag: string }).ETag,
      }))
      .sort((a, b) => a.PartNumber - b.PartNumber);

    const client = getS3Client();
    const bucket = getS3Bucket();

    const done = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted },
      }),
    );

    const head = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );

    return Response.json({
      key,
      etag: done.ETag,
      size: head.ContentLength,
      location: done.Location,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
