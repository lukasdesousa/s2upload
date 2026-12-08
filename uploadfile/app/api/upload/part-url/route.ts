import { UploadPartCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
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
 * POST /api/upload/part-url
 * Corpo: { key, uploadId, partNumber }
 * Resposta: { url, partNumber, expiresIn }
 *
 * Gera uma URL pré-assinada (PUT, válida por 1 hora) para o navegador
 * enviar uma parte direto ao storage, sem passar pelo servidor.
 */
export async function POST(req: Request) {
  try {
    const body = await readJsonBody(req);
    if (!body) {
      return jsonError("Corpo da requisição inválido. Envie um JSON.", 400);
    }

    const { key, uploadId, partNumber } = body;

    if (!isValidKey(key)) {
      return jsonError("Chave do objeto inválida.", 400);
    }
    if (!isValidUploadId(uploadId)) {
      return jsonError("UploadId inválido.", 400);
    }
    if (!isValidPartNumber(partNumber)) {
      return jsonError("Número da parte inválido (de 1 a 10.000).", 400);
    }

    const client = getS3Client();
    const url = await getSignedUrl(
      client,
      new UploadPartCommand({
        Bucket: getS3Bucket(),
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: 3600 }, // 1 hora
    );

    return Response.json({ url, partNumber, expiresIn: 3600 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
