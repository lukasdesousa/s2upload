import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { connection } from "next/server";
import { getS3Bucket, getS3Client } from "@/lib/s3";
import {
  isValidKey,
  jsonError,
  toErrorResponse,
} from "@/lib/api-helpers";


/**
 * GET /api/upload/status?key=...
 * Resposta: { exists: true, key, size, contentType, lastModified, etag }
 *          ou 404 { exists: false, key }
 *
 * Verifica se um objeto já existe no storage (confirmação pós-upload).
 */
export async function GET(req: Request) {
  try {
    // Esta rota depende da requisição: não pode ser pré-renderizada.
    await connection();
    const key = new URL(req.url).searchParams.get("key");
    if (!isValidKey(key)) {
      return jsonError("Informe uma chave de objeto válida (?key=...).", 400);
    }

    const head = await getS3Client().send(
      new HeadObjectCommand({ Bucket: getS3Bucket(), Key: key }),
    );

    return Response.json({
      exists: true,
      key,
      size: head.ContentLength,
      contentType: head.ContentType,
      lastModified: head.LastModified?.toISOString(),
      etag: head.ETag,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
