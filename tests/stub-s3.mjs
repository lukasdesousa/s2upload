/**
 * Servidor S3 falso, em memória, só para os testes (localhost, offline).
 * Implementa o mínimo do protocolo multipart:
 * - POST /bucket/key?uploads              → CreateMultipartUpload
 * - PUT  /bucket/key?partNumber=N&uploadId=U → UploadPart (devolve ETag)
 * - POST /bucket/key?uploadId=U           → CompleteMultipartUpload
 * - GET  /bucket/key                      → baixa o objeto final
 * - HEAD /bucket/key                      → HeadObject
 */
import http from "node:http";
import crypto from "node:crypto";
import assert from "node:assert/strict";

export function md5Hex(data) {
  return crypto.createHash("md5").update(data).digest("hex");
}

export function createStubS3() {
  const uploads = new Map(); // uploadId -> { bucket, key, parts: Map<number, Buffer> }
  const objects = new Map(); // "bucket/key" -> Buffer
  let counter = 0;
  let partPutCount = 0; // quantas vezes um PUT de parte foi recebido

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
        partPutCount++;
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
    get partPutCount() {
      return partPutCount;
    },
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server.address().port;
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
