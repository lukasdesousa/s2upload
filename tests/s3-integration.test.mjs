import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { createS3Client, getS3Config } from "../src/s3.mjs";
import { uploadMultipart } from "../src/upload.mjs";
import { MIB } from "../src/multipart.mjs";
import { createStubS3, md5Hex } from "./stub-s3.mjs";

function bufferSource(buffer) {
  return {
    size: buffer.length,
    slice: async (start, end) => buffer.subarray(start, end),
  };
}

function testClient(port) {
  return createS3Client(
    getS3Config({
      S3_ENDPOINT: `http://127.0.0.1:${port}`,
      S3_REGION: "auto",
      S3_ACCESS_KEY_ID: "teste",
      S3_SECRET_ACCESS_KEY: "teste",
      S3_BUCKET: "teste-bucket",
    }),
  );
}

test("upload direto de ~60 MB com partes de 5 MiB remonta os bytes exatos", async () => {
  const stub = createStubS3();
  const port = await stub.start();
  try {
    const client = testClient(port);
    const original = crypto.randomBytes(60 * MIB + 12345);
    const result = await uploadMultipart(
      client,
      "teste-bucket",
      "uploads/teste-60mb.bin",
      bufferSource(original),
      { partSize: 5 * MIB, concurrency: 4 },
    );

    assert.equal(result.size, original.length);
    assert.equal(result.partCount, 13); // 12 partes de 5 MiB + resto de 12345 bytes
    assert.ok(result.etag);

    const stored = stub.objects.get("teste-bucket/uploads/teste-60mb.bin");
    assert.ok(stored, "objeto final não foi guardado no stub");
    assert.equal(stored.length, original.length);
    assert.equal(md5Hex(stored), md5Hex(original));
  } finally {
    await stub.stop();
  }
});

test("retomada: partes já enviadas não são reenviadas", async () => {
  const stub = createStubS3();
  const port = await stub.start();
  try {
    const client = testClient(port);
    const original = crypto.randomBytes(20 * MIB + 7);
    const partSize = 5 * MIB;

    // Simula uma interrupção: cria o upload e envia só as 2 primeiras partes.
    const created = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: "teste-bucket",
        Key: "uploads/retomada.bin",
      }),
    );
    const completed = [];
    for (let n = 1; n <= 2; n++) {
      const start = (n - 1) * partSize;
      const res = await client.send(
        new UploadPartCommand({
          Bucket: "teste-bucket",
          Key: "uploads/retomada.bin",
          UploadId: created.UploadId,
          PartNumber: n,
          Body: original.subarray(start, start + partSize),
        }),
      );
      completed.push({ PartNumber: n, ETag: res.ETag });
    }
    const putsBeforeResume = stub.partPutCount;

    // Retoma com o mesmo uploadId e as partes já feitas.
    const result = await uploadMultipart(
      client,
      "teste-bucket",
      "uploads/retomada.bin",
      bufferSource(original),
      {
        partSize,
        concurrency: 2,
        existingUploadId: created.UploadId,
        completedParts: completed,
      },
    );
    assert.equal(result.partCount, 5);
    assert.equal(result.size, original.length);
    // Só as 3 partes restantes foram enviadas na retomada.
    assert.equal(stub.partPutCount - putsBeforeResume, 3);

    const stored = stub.objects.get("teste-bucket/uploads/retomada.bin");
    assert.equal(md5Hex(stored), md5Hex(original));
  } finally {
    await stub.stop();
  }
});

test("getS3Config rejeita variáveis ausentes nomeando quais faltam", () => {
  assert.throws(
    () =>
      getS3Config({
        S3_ENDPOINT: "http://localhost",
        S3_ACCESS_KEY_ID: "x",
      }),
    /S3_SECRET_ACCESS_KEY, S3_BUCKET/,
  );
  // E nunca inclui o segredo na mensagem.
  assert.throws(
    () =>
      getS3Config({
        S3_ENDPOINT: "http://localhost",
        S3_ACCESS_KEY_ID: "x",
        S3_SECRET_ACCESS_KEY: "segredo-123",
      }),
    (error) => !error.message.includes("segredo-123"),
  );
});
