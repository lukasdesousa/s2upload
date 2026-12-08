import test from "node:test";
import assert from "node:assert/strict";
import {
  MIB,
  MAX_PART_SIZE,
  MAX_PARTS,
  calculatePartSize,
  calculateParts,
  sanitizeFileName,
  makeObjectKey,
  formatBytes,
  getPartSizeFromEnv,
  getConcurrencyFromEnv,
} from "../lib/multipart.ts";

const GiB = 1024 * MIB;
const TiB = 1024 * GiB;

test("arquivo de 12 GB: partes de 100 MiB, 123 partes", () => {
  const { partSize, partCount } = calculatePartSize(12 * GiB);
  assert.equal(partSize, 100 * MIB);
  assert.equal(partCount, 123);
});

test("arquivo de 100 GB: partes de 100 MiB, 1024 partes", () => {
  const { partSize, partCount } = calculatePartSize(100 * GiB);
  assert.equal(partSize, 100 * MIB);
  assert.equal(partCount, 1024);
});

test("arquivo de 1300 GiB: a parte cresce para caber em 10.000 partes", () => {
  const { partSize, partCount } = calculatePartSize(1300 * GiB);
  assert.equal(partSize, 134 * MIB);
  assert.ok(partCount <= MAX_PARTS);
  assert.ok(partCount > 9000);
});

test("arquivo de 5 TiB (máximo): parte de 525 MiB, dentro do limite de partes", () => {
  const { partSize, partCount } = calculatePartSize(5 * TiB);
  assert.equal(partSize, 525 * MIB);
  assert.ok(partCount <= MAX_PARTS);
});

test("arquivo acima de 5 TiB é rejeitado", () => {
  assert.throws(
    () => calculatePartSize(5 * TiB + 1),
    /5 TiB/,
  );
});

test("parte menor que 5 MiB é rejeitada; 5 MiB é aceito", () => {
  assert.throws(() => calculatePartSize(100 * MIB, 4 * MIB), /5 MiB/);
  assert.equal(calculatePartSize(100 * MIB, 5 * MIB).partSize, 5 * MIB);
  assert.throws(() => calculatePartSize(100 * MIB, MAX_PART_SIZE + 1), /5 GiB/);
});

test("tamanho de arquivo inválido é rejeitado", () => {
  assert.throws(() => calculatePartSize(0), /maior que zero/);
  assert.throws(() => calculatePartSize(-1), /maior que zero/);
  assert.throws(() => calculatePartSize(Number.NaN), /maior que zero/);
});

test("calculateParts cobre o arquivo inteiro, sem buracos nem sobreposição", () => {
  const size = 250 * MIB;
  const parts = calculateParts(size, 100 * MIB);
  assert.equal(parts.length, 3);
  assert.deepEqual(
    parts.map((p) => p.partNumber),
    [1, 2, 3],
  );
  assert.equal(parts[0].start, 0);
  assert.equal(parts[0].end, 100 * MIB);
  assert.equal(parts[0].size, 100 * MIB);
  assert.equal(parts[1].start, 100 * MIB);
  assert.equal(parts[1].end, 200 * MIB);
  // Última parte é menor.
  assert.equal(parts[2].start, 200 * MIB);
  assert.equal(parts[2].end, 250 * MIB);
  assert.equal(parts[2].size, 50 * MIB);
  // Cobertura contínua.
  for (let i = 1; i < parts.length; i++) {
    assert.equal(parts[i].start, parts[i - 1].end);
  }
  assert.equal(parts.at(-1).end, size);
});

test("calculateParts com tamanho exato múltiplo da parte não cria parte vazia", () => {
  const parts = calculateParts(200 * MIB, 100 * MIB);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].size, 100 * MIB);
});

test("sanitizeFileName remove diretórios, acentos e caracteres inseguros", () => {
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("C:\\Users\\lukas\\vídeo final (1).mp4"), "video-final-1-.mp4");
  assert.equal(sanitizeFileName("meu arquivo GRANDE.zip"), "meu-arquivo-GRANDE.zip");
  assert.equal(sanitizeFileName("  ...  "), "arquivo");
  assert.equal(sanitizeFileName(""), "arquivo");
  assert.equal(sanitizeFileName("a/b/c.txt"), "c.txt");
  assert.equal(sanitizeFileName("trailer 2026!.mov"), "trailer-2026-.mov");
});

test("makeObjectKey gera chave com prefixo, carimbo e nome seguro", () => {
  const key = makeObjectKey("Meu Vídeo Final (1).mp4", "uploads", new Date("2026-12-08T15:30:00.000Z"));
  assert.match(key, /^uploads\/20261208153000-[0-9a-f]{6}-Meu-Video-Final-1-.mp4$/);
});

test("makeObjectKey sem prefixo não começa com barra", () => {
  const key = makeObjectKey("a.zip", "");
  assert.ok(!key.startsWith("/"));
  assert.match(key, /-a\.zip$/);
});

test("formatBytes formata em pt-BR", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(MIB), "1 MB");
  assert.equal(formatBytes(12 * GiB), "12 GB");
  assert.equal(formatBytes(1536), "1,5 KB");
});

test("getPartSizeFromEnv: padrão, válido e inválido", () => {
  assert.equal(getPartSizeFromEnv({}), 100 * MIB);
  assert.equal(getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "5" }), 5 * MIB);
  assert.equal(getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "250" }), 250 * MIB);
  assert.throws(() => getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "4" }), /mínimo 5/);
  assert.throws(() => getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "abc" }), /inválido/);
  assert.throws(() => getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "2.5" }), /inválido/);
});

test("getConcurrencyFromEnv: padrão, válido e inválido", () => {
  assert.equal(getConcurrencyFromEnv({}), 4);
  assert.equal(getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "8" }), 8);
  assert.throws(() => getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "0" }), /inválido/);
  assert.throws(() => getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "33" }), /inválido/);
  assert.throws(() => getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "x" }), /inválido/);
});
