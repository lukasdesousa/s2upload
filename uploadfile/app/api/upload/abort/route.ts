import { AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { getS3Bucket, getS3Client } from "@/lib/s3";
import {
  isValidKey,
  isValidUploadId,
  jsonError,
  readJsonBody,
  toErrorResponse,
} from "@/lib/api-helpers";


/**
 * POST /api/upload/abort
 * Corpo: { key, uploadId }
 * Resposta: { aborted: true }
 *
 * Cancela um upload multipart e descarta as partes já enviadas.
 */
export async function POST(req: Request) {
  try {
    const body = await readJsonBody(req);
    if (!body) {
      return jsonError("Corpo da requisição inválido. Envie um JSON.", 400);
    }

    const { key, uploadId } = body;

    if (!isValidKey(key)) {
      return jsonError("Chave do objeto inválida.", 400);
    }
    if (!isValidUploadId(uploadId)) {
      return jsonError("UploadId inválido.", 400);
    }

    await getS3Client().send(
      new AbortMultipartUploadCommand({
        Bucket: getS3Bucket(),
        Key: key,
        UploadId: uploadId,
      }),
    );

    return Response.json({ aborted: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
