/**
 * Lógica pura do upload multipart S3 — sem dependência do SDK, para poder
 * ser usada no navegador, no servidor e nos testes.
 *
 * Limites do S3 multipart (valem para R2 e qualquer storage S3-compatível):
 * - cada parte: de 5 MiB a 5 GiB (exceto a última, que pode ser menor)
 * - no máximo 10.000 partes por objeto
 * - objeto final: no máximo 5 TiB
 * - todas as partes, exceto a última, têm exatamente o mesmo tamanho
 */

export const MIN_PART_SIZE = 5 * 1024 * 1024; // 5 MiB
export const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024; // 5 GiB
export const MAX_PARTS = 10_000;
export const MAX_OBJECT_SIZE = 5 * 1024 * 1024 * 1024 * 1024; // 5 TiB
export const DEFAULT_PART_SIZE_MB = 100;
export const DEFAULT_CONCURRENCY = 4;
export const MIB = 1024 * 1024;

export interface PartPlan {
  /** Tamanho de cada parte (exceto a última), em bytes. */
  partSize: number;
  /** Quantidade total de partes. */
  partCount: number;
}

export interface PartRange {
  partNumber: number; // 1-based
  /** Byte inicial (inclusivo). */
  start: number;
  /** Byte final (exclusivo). */
  end: number;
  size: number;
}

/**
 * Calcula o tamanho da parte e a quantidade de partes para um arquivo.
 * O tamanho padrão é 100 MiB, mas cresce automaticamente para que o número
 * de partes nunca passe de 10.000 (arredondado para cima, em MiB inteiros).
 */
export function calculatePartSize(
  fileSizeBytes: number,
  desiredPartSizeBytes: number = DEFAULT_PART_SIZE_MB * MIB,
): PartPlan {
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
    throw new Error("O tamanho do arquivo deve ser um número maior que zero.");
  }
  if (fileSizeBytes > MAX_OBJECT_SIZE) {
    throw new Error(
      `Arquivo de ${formatBytes(fileSizeBytes)} excede o tamanho máximo de objeto do S3 (5 TiB).`,
    );
  }
  if (
    !Number.isFinite(desiredPartSizeBytes) ||
    desiredPartSizeBytes < MIN_PART_SIZE
  ) {
    throw new Error(
      `O tamanho da parte deve ser de pelo menos 5 MiB (recebido ${formatBytes(desiredPartSizeBytes)}).`,
    );
  }
  if (desiredPartSizeBytes > MAX_PART_SIZE) {
    throw new Error(
      `O tamanho da parte deve ser de no máximo 5 GiB (recebido ${formatBytes(desiredPartSizeBytes)}).`,
    );
  }

  // Cresce a parte só o suficiente para caber em 10.000 partes.
  const minByCount = Math.ceil(fileSizeBytes / MAX_PARTS);
  let partSize = Math.max(desiredPartSizeBytes, minByCount);
  // Arredonda para cima em MiB inteiros, para o tamanho ficar legível.
  partSize = Math.ceil(partSize / MIB) * MIB;

  const partCount = Math.ceil(fileSizeBytes / partSize);
  return { partSize, partCount };
}

/** Divide o arquivo em intervalos de bytes (partes) numerados a partir de 1. */
export function calculateParts(
  fileSizeBytes: number,
  partSize: number,
): PartRange[] {
  const { partCount } = calculatePartSize(fileSizeBytes, partSize);
  const parts: PartRange[] = [];
  for (let i = 0; i < partCount; i++) {
    const start = i * partSize;
    const end = Math.min(start + partSize, fileSizeBytes);
    parts.push({ partNumber: i + 1, start, end, size: end - start });
  }
  return parts;
}

/**
 * Deixa o nome do arquivo seguro para usar como chave de objeto:
 * remove diretórios, acentos e caracteres fora de [A-Za-z0-9._-].
 * Se não sobrar nada, usa "arquivo".
 */
export function sanitizeFileName(fileName: string): string {
  const base = fileName
    .split(/[\\/]/)
    .pop() // descarta qualquer diretório
    ?.trim();
  if (!base) return "arquivo";

  const normalized = base
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, ""); // remove acentos
  const safe = normalized
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return safe || "arquivo";
}

/**
 * Monta a chave do objeto: `prefixo/AAAAMMDD-HHMMSS-xxxxxx-nome-seguro`.
 * O carimbo de data/hora e o sufixo aleatório evitam colisão entre envios
 * com o mesmo nome.
 */
export function makeObjectKey(
  fileName: string,
  prefix = "uploads",
  now: Date = new Date(),
): string {
  const stamp = now
    .toISOString()
    .slice(0, 19)
    .replace(/[-:T]/g, "");
  const random = Math.random().toString(16).slice(2, 8);
  const safeName = sanitizeFileName(fileName);
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
  return cleanPrefix
    ? `${cleanPrefix}/${stamp}-${random}-${safeName}`
    : `${stamp}-${random}-${safeName}`;
}

/** Formata bytes de forma legível (pt-BR): "12,40 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} ${units[unit]}`;
}

/** Lê UPLOAD_PART_SIZE_MB do ambiente (em MiB), com validação. */
export function getPartSizeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.UPLOAD_PART_SIZE_MB;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PART_SIZE_MB * MIB;
  }
  const mb = Number(raw);
  if (!Number.isFinite(mb) || !Number.isInteger(mb) || mb < 5) {
    throw new Error(
      `UPLOAD_PART_SIZE_MB inválido: "${raw}". Use um número inteiro de MiB (mínimo 5).`,
    );
  }
  return mb * MIB;
}

/** Lê UPLOAD_CONCURRENCY do ambiente, com validação. */
export function getConcurrencyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.UPLOAD_CONCURRENCY;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_CONCURRENCY;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 32) {
    throw new Error(
      `UPLOAD_CONCURRENCY inválido: "${raw}". Use um inteiro entre 1 e 32.`,
    );
  }
  return n;
}
