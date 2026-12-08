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
} from "../src/multipart.mjs";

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

test("calculateParts cobre o arquivo inteiro sem buracos nem sobreposição", () => {
  const size = 12 * GiB + 12345;
  const parts = calculateParts(size, 100 * MIB);
  assert.equal(parts.length, 123);
  assert.equal(parts[0].start, 0);
  assert.equal(parts.at(-1).end, size);
  for (let i = 1; i < parts.length; i++) {
    assert.equal(parts[i].start, parts[i - 1].end);
    assert.equal(parts[i].partNumber, i + 1);
  }
  assert.equal(parts.at(-1).size, 88 * MIB + 12345);
});

test("sanitizeFileName remove diretórios, acentos e caracteres estranhos", () => {
  assert.equal(sanitizeFileName("C:\\pasta\\música ção!.zip"), "musica-cao-.zip");
  assert.equal(sanitizeFileName("/tmp/pack 2026.zip"), "pack-2026.zip");
  assert.equal(sanitizeFileName("..."), "arquivo");
  assert.equal(sanitizeFileName(""), "arquivo");
});

test("makeObjectKey usa prefixo, carimbo de data e nome seguro", () => {
  const key = makeObjectKey("Meu Pack.zip", "uploads", new Date("2026-12-08T10:00:00Z"));
  assert.match(key, /^uploads\/20261208100000-[0-9a-f]{6}-Meu-Pack\.zip$/);
  assert.notEqual(makeObjectKey("a.zip"), makeObjectKey("a.zip"));
});

test("formatBytes formata em pt-BR", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1,5 KB");
  assert.equal(formatBytes(12 * GiB), "12 GB");
});

test("getPartSizeFromEnv e getConcurrencyFromEnv validam o ambiente", () => {
  assert.equal(getPartSizeFromEnv({}), 100 * MIB);
  assert.equal(getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "5" }), 5 * MIB);
  assert.throws(() => getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "4" }), /mínimo 5/);
  assert.throws(() => getPartSizeFromEnv({ UPLOAD_PART_SIZE_MB: "abc" }), /inválido/);
  assert.equal(getConcurrencyFromEnv({}), 4);
  assert.equal(getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "8" }), 8);
  assert.throws(() => getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "0" }), /1 e 32/);
  assert.throws(() => getConcurrencyFromEnv({ UPLOAD_CONCURRENCY: "33" }), /1 e 32/);
});
