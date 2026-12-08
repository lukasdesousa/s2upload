import { MAX_OBJECT_SIZE } from "./multipart";

/** Resposta JSON de erro padronizada. Nunca inclui segredos. */
export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

/** Lê o corpo JSON da requisição; devolve null se for inválido. */
export async function readJsonBody(
  req: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return null;
    }
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Chave de objeto válida: sem "..", sem barra inicial, até 1024 caracteres. */
export function isValidKey(value: unknown): value is string {
  return (
    isNonEmptyString(value) &&
    value.length <= 1024 &&
    !value.startsWith("/") &&
    !value.split("/").includes("..")
  );
}

export function isValidUploadId(value: unknown): value is string {
  return isNonEmptyString(value) && value.length <= 256;
}

export function isValidPartNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 10_000
  );
}

export function isValidFileSize(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_OBJECT_SIZE
  );
}

/** Extrai o nome do erro do SDK (ex.: "NotFound", "NoSuchUpload"). */
export function s3ErrorName(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string") return name;
  }
  return undefined;
}

/** Converte um erro em resposta HTTP sem vazar detalhes internos. */
export function toErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  // Erros de prerender do Next.js (ex.: connection() durante o build):
  // não são erros reais — deixa o Next lidar com eles.
  if (message.includes("prerender")) {
    throw error;
  }
  // Erro de configuração (variável de ambiente ausente): mensagem segura.
  if (message.startsWith("Variáveis de ambiente")) {
    return jsonError(message, 500);
  }
  const name = s3ErrorName(error);
  if (name === "NotFound" || name === "NoSuchKey") {
    return jsonError("Objeto não encontrado.", 404);
  }
  if (name === "NoSuchUpload") {
    return jsonError("Upload não encontrado ou já finalizado.", 404);
  }
  if (name === "EntityTooSmall" || name === "InvalidPart") {
    return jsonError("Uma das partes é inválida ou está incompleta.", 400);
  }
  console.error("Erro na API de upload:", message);
  return jsonError("Erro interno ao processar o upload.", 500);
}
