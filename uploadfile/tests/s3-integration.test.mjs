import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createS3Client, getS3Config } from "../lib/s3.ts";
import { uploadMultipart } from "../lib/multipart-upload.ts";
import { MIB } from "../lib/multipart.ts";

/**
 * Servidor S3 falso, em memória, só para os testes (localhost, offline).
 * Implementa o mínimo do protocolo multipart:
 * - POST /bucket/key?uploads              → CreateMultipartUpload
 * - PUT  /bucket/key?partNumber=N&uploadId=U → UploadPart (devolve ETag)
 * - POST /bucket/key?uploadId=U           → CompleteMultipartUpload
 * - GET  /bucket/key                      → baixa o objeto final
 * - HEAD /bucket/key                      → HeadObject
 */

function md5Hex(data) {
  return crypto.createHash("md5").update(data).digest("hex");
}

function createStubS3() {
  const uploads = new Map(); // uploadId -> { bucket, key, parts: Map<number, Buffer> }
  const objects = new Map(); // "bucket/key" -> Buffer
  let counter = 0;

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const [, bucket, ...keyParts] = url.pathname.split("/");
    const key = decodeURIComponent(keyParts.join("/"));
    const params = url.searchParams;

    try {
      if (req.method === "POST" && params.has("uploads")) {
        const uploadId = `upload-${++counter}`;
        uploads.set(uploadId, { bucket, key, parts: new Map() });
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }

      if (req.method === "PUT" && params.has("partNumber") && params.has("uploadId")) {
        const upload = uploads.get(params.get("uploadId"));
        if (!upload) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const body = await readBody(req);
        const partNumber = Number(params.get("partNumber"));
        upload.parts.set(partNumber, body);
        res.writeHead(200, { ETag: `"${md5Hex(body)}"` });
        res.end();
        return;
      }

      if (req.method === "POST" && params.has("uploadId")) {
        const upload = uploads.get(params.get("uploadId"));
        if (!upload) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const body = (await readBody(req)).toString("utf-8");
        // O SDK envia <Part><ETag>&quot;...&quot;</ETag><PartNumber>N</PartNumber></Part>
        // (ETag antes do número, aspas escapadas como &quot;).
        const wanted = [...body.matchAll(/<Part>(.*?)<\/Part>/gs)].map((m) => {
          const partNumber = Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(m[1])?.[1]);
          const etag = /<ETag>(?:"|&quot;)?([0-9a-f]+)(?:"|&quot;)?<\/ETag>/.exec(m[1])?.[1];
          return { partNumber, etag };
        });
        const buffers = [];
        const etagParts = [];
        for (const { partNumber, etag } of wanted) {
          const part = upload.parts.get(partNumber);
          assert.ok(part, `parte ${partNumber} não foi enviada`);
          assert.equal(etag, md5Hex(part), `ETag da parte ${partNumber} não bate`);
          buffers.push(part);
          etagParts.push(Buffer.from(md5Hex(part), "hex"));
        }
        const finalBuffer = Buffer.concat(buffers);
        objects.set(`${bucket}/${key}`, finalBuffer);
        uploads.delete(params.get("uploadId"));
        const multipartEtag = `"${md5Hex(Buffer.concat(etagParts))}-${wanted.length}"`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          `<CompleteMultipartUploadResult><Location>http://localhost/${bucket}/${key}</Location><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>${multipartEtag}</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && !params.has("uploadId")) {
        const object = objects.get(`${bucket}/${key}`);
        if (!object) {
          res.writeHead(404, { "Content-Type": "application/xml" });
          res.end("<Error><Code>NoSuchKey</Code></Error>");
          return;
        }
        res.writeHead(200, {
          "Content-Length": object.length,
          ETag: `"${md5Hex(object)}"`,
          "Content-Type": "application/octet-stream",
        });
        res.end(req.method === "GET" ? object : undefined);
        return;
      }

      res.writeHead(400, { "Content-Type": "application/xml" });
      res.end("<Error><Code>NotImplemented</Code></Error>");
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/xml" });
      res.end(`<Error><Code>InternalError</Code><Message>${error.message}</Message></Error>`);
    }
  }

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  // O SDK pode enviar `Expect: 100-continue` em corpos grandes.
  server.on("checkContinue", (req, res) => {
    res.writeContinue();
    void handle(req, res);
  });

  return {
    server,
    objects,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server.address().port;
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function bufferSource(buffer) {
  return {
    size: buffer.length,
    slice: async (start, end) => buffer.subarray(start, end),
  };
}

test("upload direto de ~60 MB com partes de 5 MiB remonta os bytes exatos", async () => {
  const stub = createStubS3();
  const port = await stub.start();
  try {
    const client = createS3Client(
      getS3Config({
        S3_ENDPOINT: `http://127.0.0.1:${port}`,
        S3_REGION: "auto",
        S3_ACCESS_KEY_ID: "teste",
        S3_SECRET_ACCESS_KEY: "teste",
        S3_BUCKET: "teste-bucket",
      }),
    );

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

test("fluxo com URL pré-assinada: PUT direto e complete funcionam", async () => {
  const stub = createStubS3();
  const port = await stub.start();
  try {
    const client = createS3Client(
      getS3Config({
        S3_ENDPOINT: `http://127.0.0.1:${port}`,
        S3_REGION: "auto",
        S3_ACCESS_KEY_ID: "teste",
        S3_SECRET_ACCESS_KEY: "teste",
        S3_BUCKET: "teste-bucket",
      }),
    );

    const original = crypto.randomBytes(5 * MIB);
    const created = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: "teste-bucket",
        Key: "uploads/presigned.bin",
      }),
    );
    assert.ok(created.UploadId);

    const url = await getSignedUrl(
      client,
      new UploadPartCommand({
        Bucket: "teste-bucket",
        Key: "uploads/presigned.bin",
        UploadId: created.UploadId,
        PartNumber: 1,
      }),
      { expiresIn: 3600 },
    );

    const putRes = await fetch(url, { method: "PUT", body: original });
    assert.ok(putRes.ok, `PUT pré-assinado falhou: ${putRes.status}`);
    const etag = putRes.headers.get("ETag");
    assert.ok(etag, "resposta sem ETag");

    const done = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: "teste-bucket",
        Key: "uploads/presigned.bin",
        UploadId: created.UploadId,
        MultipartUpload: { Parts: [{ PartNumber: 1, ETag: etag }] },
      }),
    );
    assert.ok(done.ETag);

    const stored = stub.objects.get("teste-bucket/uploads/presigned.bin");
    assert.equal(md5Hex(stored), md5Hex(original));
  } finally {
    await stub.stop();
  }
});

test("retomada: partes já enviadas não são reenviadas", async () => {
  const stub = createStubS3();
  const port = await stub.start();
  try {
    const client = createS3Client(
      getS3Config({
        S3_ENDPOINT: `http://127.0.0.1:${port}`,
        S3_REGION: "auto",
        S3_ACCESS_KEY_ID: "teste",
        S3_SECRET_ACCESS_KEY: "teste",
        S3_BUCKET: "teste-bucket",
      }),
    );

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
