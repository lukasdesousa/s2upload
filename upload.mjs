#!/usr/bin/env node
/**
 * s2upload — envia arquivos grandes (10 GB+) para o Cloudflare R2
 * com upload multipart S3. Backend puro em Node.js, sem front-end.
 *
 * Uso:
 *   node upload.mjs <caminho-do-arquivo> [--key prefixo/nome-do-objeto]
 *   npm run upload -- <caminho-do-arquivo>
 *
 * - Envia o arquivo em partes, direto ao R2 (nada passa por servidor web).
 * - Salva o progresso em `<arquivo>.upload-state.json`; se o processo
 *   parar (ou você der Ctrl+C), rode o mesmo comando de novo para
 *   retomar de onde parou, sem reenviar as partes já confirmadas.
 * - Ao concluir com sucesso, o arquivo de estado é apagado.
 *
 * Configuração em `.env` (copie de `.env.example`):
 *   S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY,
 *   S3_BUCKET, UPLOAD_PART_SIZE_MB (padrão 100), UPLOAD_CONCURRENCY (padrão 4)
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { loadEnvFiles } from "./src/env.mjs";
import { createS3Client, getS3Config } from "./src/s3.mjs";
import {
  calculatePartSize,
  formatBytes,
  getConcurrencyFromEnv,
  getPartSizeFromEnv,
  makeObjectKey,
} from "./src/multipart.mjs";
import { uploadMultipart, errorMessage } from "./src/upload.mjs";

loadEnvFiles();

function printHelp() {
  console.log(`s2upload — envio de arquivos grandes para o Cloudflare R2

Uso: node upload.mjs <caminho-do-arquivo> [--key prefixo/nome-do-objeto]

Opções:
  --key <chave>   Chave do objeto no R2
                  (padrão: uploads/AAAAMMDD-HHMMSS-xxxxxx-nome-do-arquivo)
  --help          Mostra esta ajuda

Exemplo:
  node upload.mjs ./meu-pack-16gb.zip
  node upload.mjs ./meu-pack-16gb.zip --key packs/pack-2026.zip

O progresso é salvo em <arquivo>.upload-state.json; rode o mesmo comando
de novo para retomar um envio interrompido.`);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    process.exit(0);
  }
  const positional = argv.filter((a) => !a.startsWith("--"));
  const keyIndex = argv.indexOf("--key");
  const key = keyIndex >= 0 ? argv[keyIndex + 1] : undefined;
  if (positional.length === 0) {
    console.error("Erro: informe o caminho do arquivo.\n");
    printHelp();
    process.exit(1);
  }
  if (positional.length > 1) {
    console.error("Erro: informe apenas um arquivo por vez.\n");
    printHelp();
    process.exit(1);
  }
  if (keyIndex >= 0 && !key) {
    console.error("Erro: --key precisa de um valor.\n");
    printHelp();
    process.exit(1);
  }
  if (
    key !== undefined &&
    (key.startsWith("/") || key.split("/").includes(".."))
  ) {
    console.error("Erro: chave inválida (não use barra inicial nem '..').");
    process.exit(1);
  }
  return { filePath: positional[0], key };
}

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m${String(rest).padStart(2, "0")}s`;
}

/** Uma única linha de progresso que se atualiza no lugar (sem encher o terminal). */
function renderProgress(uploaded, total, completedParts, partCount, startedAt) {
  const percent = total > 0 ? (uploaded / total) * 100 : 0;
  const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.1);
  const speed = uploaded / elapsed;
  const remaining = speed > 0 ? (total - uploaded) / speed : 0;
  const barWidth = 30;
  const filled = Math.round((percent / 100) * barWidth);
  const bar = "#".repeat(filled) + "-".repeat(barWidth - filled);
  process.stdout.write(
    `\r[${bar}] ${percent.toFixed(1).padStart(5)}% ` +
      `${formatBytes(uploaded)} / ${formatBytes(total)}  ` +
      `${formatBytes(speed)}/s  ETA ${formatDuration(remaining)}  ` +
      `(${completedParts}/${partCount} partes)   `,
  );
}

async function main() {
  const { filePath, key: explicitKey } = parseArgs(process.argv.slice(2));
  const absolutePath = path.resolve(filePath);

  const stat = await fs.stat(absolutePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    console.error(`Erro: arquivo não encontrado: ${filePath}`);
    process.exit(1);
  }
  if (stat.size === 0) {
    console.error("Erro: o arquivo está vazio — nada para enviar.");
    process.exit(1);
  }

  let config;
  try {
    config = getS3Config();
  } catch (error) {
    console.error(`Erro: ${errorMessage(error)}`);
    process.exit(1);
  }
  const client = createS3Client(config);
  const statePath = `${absolutePath}.upload-state.json`;

  // Estado anterior: só vale para o mesmo arquivo (tamanho + mtime).
  let saved = null;
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, "utf-8"));
    if (parsed.fileSize === stat.size && parsed.fileMtimeMs === stat.mtimeMs) {
      saved = parsed;
    } else {
      console.log("O arquivo mudou desde o último envio — começando do zero.");
    }
  } catch {
    saved = null;
  }

  const key =
    saved?.key ?? explicitKey ?? makeObjectKey(path.basename(absolutePath));
  // Retomada usa o tamanho de parte do upload original; upload novo usa UPLOAD_PART_SIZE_MB.
  const partSize = saved?.partSize ?? getPartSizeFromEnv();
  const { partSize: plannedPartSize, partCount } = calculatePartSize(
    stat.size,
    partSize,
  );

  console.log("s2upload — envio de arquivo grande para o Cloudflare R2");
  console.log(`  Arquivo:  ${absolutePath} (${formatBytes(stat.size)})`);
  console.log(`  Destino:  r2://${config.bucket}/${key}`);
  console.log(
    saved
      ? `  Retomando upload ${saved.uploadId} — ${saved.completed.length}/${saved.partCount} partes já enviadas, continuando de onde parou.`
      : `  Plano:     ${partCount} partes de ${formatBytes(plannedPartSize)} · ${getConcurrencyFromEnv()} em paralelo`,
  );
  console.log("");

  const handle = await fs.open(absolutePath, "r");
  const source = {
    size: stat.size,
    slice: async (start, end) => {
      const length = end - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return buffer;
    },
  };

  const startedAt = Date.now();
  const writeState = async (state) => {
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
  };

  // Estado vivo, atualizado a cada parte confirmada.
  let liveState = saved ?? {
    key,
    uploadId: "",
    partSize: plannedPartSize,
    partCount,
    fileSize: stat.size,
    fileMtimeMs: stat.mtimeMs,
    completed: [],
  };

  // Ctrl+C: o progresso já está salvo parte a parte; só avisa e sai.
  process.on("SIGINT", () => {
    process.stdout.write("\n");
    console.log(
      "Upload interrompido. Rode o mesmo comando de novo para retomar de onde parou.",
    );
    process.exit(130);
  });

  try {
    const result = await uploadMultipart(client, config.bucket, key, source, {
      partSize: plannedPartSize,
      existingUploadId: saved?.uploadId,
      completedParts: saved?.completed,
      onUploadStarted: async (uploadId) => {
        liveState = { ...liveState, uploadId };
        await writeState(liveState);
      },
      onPartComplete: async (part) => {
        liveState = {
          ...liveState,
          completed: [
            ...liveState.completed.filter(
              (p) => p.PartNumber !== part.PartNumber,
            ),
            part,
          ].sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0)),
        };
        await writeState(liveState);
      },
      onProgress: (p) =>
        renderProgress(
          p.uploadedBytes,
          p.totalBytes,
          p.completedParts,
          p.partCount,
          startedAt,
        ),
    });

    const elapsedSec = (Date.now() - startedAt) / 1000;
    const avgSpeed = result.size / Math.max(elapsedSec, 0.1);
    process.stdout.write("\n\n");
    await fs.rm(statePath, { force: true });
    console.log("Upload concluído com sucesso!");
    console.log(`  Chave:    r2://${config.bucket}/${result.key}`);
    console.log(
      `  Tamanho:  ${formatBytes(result.size)} · ${result.partCount} partes de ${formatBytes(plannedPartSize)}`,
    );
    console.log(
      `  Tempo:    ${formatDuration(elapsedSec)} · média de ${formatBytes(avgSpeed)}/s`,
    );
    if (result.etag) console.log(`  ETag:     ${result.etag}`);
  } catch (error) {
    process.stdout.write("\n");
    console.error(`Erro: ${errorMessage(error)}`);
    console.error(
      "O progresso foi salvo — rode o mesmo comando de novo para retomar.",
    );
    process.exit(1);
  } finally {
    await handle.close();
  }
}

main();
