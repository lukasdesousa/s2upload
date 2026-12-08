/**
 * CLI para enviar arquivos grandes ao storage com multipart direto.
 *
 * Uso:
 *   pnpm upload <caminho-do-arquivo> [--key prefixo/nome-do-objeto]
 *
 * - Envia o arquivo em partes, direto ao storage (sem passar pelo Next.js).
 * - Salva o progresso em `<arquivo>.upload-state.json`; se o processo
 *   parar, rode o mesmo comando de novo para retomar de onde parou.
 * - Ao concluir com sucesso, o arquivo de estado é apagado.
 *
 * Configuração pelas mesmas variáveis do `.env.local` (S3_ENDPOINT,
 * S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { createS3Client, getS3Config } from "../lib/s3";
import {
  calculatePartSize,
  formatBytes,
  getPartSizeFromEnv,
  makeObjectKey,
} from "../lib/multipart";
import {
  uploadMultipart,
  type SliceSource,
  type CompletedPart,
} from "../lib/multipart-upload";

interface SavedCliState {
  key: string;
  uploadId: string;
  partSize: number;
  partCount: number;
  fileSize: number;
  fileMtimeMs: number;
  completed: CompletedPart[];
}

function printHelp(): void {
  console.log(`Uso: pnpm upload <caminho-do-arquivo> [--key prefixo/nome]

Opções:
  --key <chave>   Chave do objeto no storage (padrão: uploads/AAAAMMDD-HHMMSS-xxxxxx-nome-do-arquivo)
  --help          Mostra esta ajuda

O progresso é salvo em <arquivo>.upload-state.json; rode o mesmo comando
de novo para retomar um envio interrompido.`);
}

function parseArgs(argv: string[]): { filePath: string; key?: string } {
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
  if (key !== undefined && (key.startsWith("/") || key.split("/").includes(".."))) {
    console.error("Erro: chave inválida (não use barra inicial nem '..').");
    process.exit(1);
  }
  return { filePath: positional[0]!, key };
}

function renderProgress(
  uploaded: number,
  total: number,
  startedAt: number,
): void {
  const percent = total > 0 ? (uploaded / total) * 100 : 0;
  const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.1);
  const speed = uploaded / elapsed;
  const remaining = speed > 0 ? (total - uploaded) / speed : 0;
  const barWidth = 30;
  const filled = Math.round((percent / 100) * barWidth);
  const bar = "#".repeat(filled) + "-".repeat(barWidth - filled);
  process.stdout.write(
    `\r[${bar}] ${percent.toFixed(1)}% ${formatBytes(uploaded)} / ${formatBytes(total)} ` +
      `${formatBytes(speed)}/s ETA ${Math.round(remaining)}s   `,
  );
}

async function main(): Promise<void> {
  const { filePath, key: explicitKey } = parseArgs(process.argv.slice(2));
  const absolutePath = path.resolve(filePath);

  const stat = await fs.stat(absolutePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    console.error(`Erro: arquivo não encontrado: ${filePath}`);
    process.exit(1);
  }

  const config = getS3Config();
  const client = createS3Client(config);
  const statePath = `${absolutePath}.upload-state.json`;

  // Estado anterior: só vale para o mesmo arquivo (tamanho + mtime).
  let saved: SavedCliState | null = null;
  try {
    const raw = await fs.readFile(statePath, "utf-8");
    const parsed = JSON.parse(raw) as SavedCliState;
    if (parsed.fileSize === stat.size && parsed.fileMtimeMs === stat.mtimeMs) {
      saved = parsed;
    } else {
      console.log("O arquivo mudou desde o último envio — começando do zero.");
    }
  } catch {
    saved = null;
  }

  const key = saved?.key ?? explicitKey ?? makeObjectKey(path.basename(absolutePath));
  // Retomada usa o tamanho de parte do upload original; upload novo usa UPLOAD_PART_SIZE_MB.
  const partSize = saved?.partSize ?? getPartSizeFromEnv();
  const { partSize: plannedPartSize, partCount } = calculatePartSize(
    stat.size,
    partSize,
  );

  console.log(`Arquivo: ${absolutePath} (${formatBytes(stat.size)})`);
  console.log(`Destino: s3://${config.bucket}/${key}`);
  console.log(
    saved
      ? `Retomando upload ${saved.uploadId} (${saved.completed.length}/${saved.partCount} partes já enviadas)`
      : `Novo upload: ${partCount} partes de ${formatBytes(plannedPartSize)}`,
  );

  const handle = await fs.open(absolutePath, "r");
  const source: SliceSource = {
    size: stat.size,
    slice: async (start, end) => {
      const length = end - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return buffer;
    },
  };

  const startedAt = Date.now();
  const writeState = async (state: SavedCliState) => {
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
  };

  // Estado vivo, atualizado a cada parte confirmada.
  let liveState: SavedCliState = saved ?? {
    key,
    uploadId: "",
    partSize: plannedPartSize,
    partCount,
    fileSize: stat.size,
    fileMtimeMs: stat.mtimeMs,
    completed: [],
  };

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
          uploadId: liveState.uploadId,
          completed: [...liveState.completed.filter((p) => p.PartNumber !== part.PartNumber), part].sort(
            (a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0),
          ),
        };
        await writeState(liveState);
      },
      onProgress: (p) => renderProgress(p.uploadedBytes, p.totalBytes, startedAt),
    });

    // O uploadId só é conhecido depois de criado; garante o estado salvo
    // também no caso de um upload novo que falhe antes da primeira parte.
    liveState = { ...liveState, uploadId: result.uploadId };
    process.stdout.write("\n");
    await fs.rm(statePath, { force: true });
    console.log(`Concluído: s3://${config.bucket}/${result.key}`);
    console.log(
      `Tamanho: ${formatBytes(result.size)} · ${result.partCount} partes · ETag: ${result.etag ?? "(não informado)"}`,
    );
  } catch (error) {
    process.stdout.write("\n");
    console.error(
      `Erro: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(
      "O progresso foi salvo — rode o mesmo comando de novo para retomar.",
    );
    process.exit(1);
  } finally {
    await handle.close();
  }
}

void main();
