"use client";

import { useCallback, useRef, useState } from "react";
import { formatBytes, MAX_OBJECT_SIZE } from "@/lib/multipart";

const CONCURRENCY = 4;
const MAX_RETRIES = 3;

type Phase = "idle" | "ready" | "uploading" | "paused" | "done" | "error";
type PartStatus = "pending" | "uploading" | "done" | "error";

interface CompletedPart {
  PartNumber: number;
  ETag: string;
}

interface SavedState {
  key: string;
  uploadId: string;
  partSize: number;
  partCount: number;
  fileName: string;
  fileSize: number;
  fileLastModified: number;
  contentType: string;
  completed: CompletedPart[];
}

interface Session {
  file: File;
  key: string;
  uploadId: string;
  partSize: number;
  partCount: number;
  completed: Map<number, string>;
  partStatus: PartStatus[];
  partLoaded: number[];
  uploadedBytes: number;
}

function storageKey(file: File): string {
  return `s2upload:${file.name}:${file.size}:${file.lastModified}`;
}

function loadSaved(file: File): SavedState | null {
  try {
    const raw = localStorage.getItem(storageKey(file));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedState;
    if (
      parsed.fileName === file.name &&
      parsed.fileSize === file.size &&
      parsed.fileLastModified === file.lastModified &&
      Array.isArray(parsed.completed)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
  } & T;
  if (!res.ok) {
    throw new Error(data.error ?? `Erro ${res.status} em ${path}`);
  }
  return data as T;
}

/** PUT de uma parte com progresso, via XMLHttpRequest (fetch não expõe progresso de upload). */
function putPart(
  url: string,
  blob: Blob,
  onProgress: (loaded: number) => void,
  signal: { cancelled: boolean },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag");
        if (!etag) {
          reject(
            new Error(
              "O storage não devolveu o cabeçalho ETag. Verifique o CORS do bucket (ExposeHeaders: ETag).",
            ),
          );
          return;
        }
        resolve(etag);
      } else {
        reject(new Error(`PUT da parte falhou com status ${xhr.status}.`));
      }
    };
    xhr.onerror = () => reject(new Error("Erro de rede ao enviar a parte."));
    xhr.onabort = () => reject(new Error("Envio da parte cancelado."));
    // Guarda o XHR para poder abortar no cancelamento.
    (putPart as unknown as { active: Set<XMLHttpRequest> }).active ??=
      new Set();
    (putPart as unknown as { active: Set<XMLHttpRequest> }).active.add(xhr);
    const done = () =>
      (putPart as unknown as { active: Set<XMLHttpRequest> }).active.delete(xhr);
    xhr.onloadend = done;
    if (signal.cancelled) {
      xhr.abort();
      return;
    }
    xhr.send(blob);
  });
}

function abortActiveUploads() {
  const active = (putPart as unknown as { active?: Set<XMLHttpRequest> })
    .active;
  active?.forEach((xhr) => xhr.abort());
}

export default function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [saved, setSaved] = useState<SavedState | null>(null);
  const [result, setResult] = useState<{ key: string; size: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // Espelho em estado da sessão mutável (o worker mexe no ref; a UI lê o estado).
  const [sessionView, setSessionView] = useState<Session | null>(null);

  const sessionRef = useRef<Session | null>(null);
  const pausedRef = useRef(false);
  const cancelledRef = useRef(false);
  const runningRef = useRef(false);
  const lastRenderRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const syncSession = useCallback((force = false) => {
    const now = Date.now();
    if (force || now - lastRenderRef.current > 150) {
      lastRenderRef.current = now;
      const s = sessionRef.current;
      setSessionView(
        s
          ? {
              ...s,
              completed: new Map(s.completed),
              partStatus: [...s.partStatus],
              partLoaded: [...s.partLoaded],
            }
          : null,
      );
    }
  }, []);

  const pickFile = useCallback((f: File | undefined | null) => {
    if (!f) return;
    if (f.size === 0) {
      setError("O arquivo está vazio.");
      setPhase("error");
      return;
    }
    if (f.size > MAX_OBJECT_SIZE) {
      setError(
        `O arquivo tem ${formatBytes(f.size)} e excede o limite de 5 TiB por objeto.`,
      );
      setPhase("error");
      return;
    }
    sessionRef.current = null;
    setSessionView(null);
    setResult(null);
    setError(null);
    setFile(f);
    setSaved(loadSaved(f));
    setPhase("ready");
  }, []);

  const saveSession = useCallback((s: Session) => {
    try {
      const state: SavedState = {
        key: s.key,
        uploadId: s.uploadId,
        partSize: s.partSize,
        partCount: s.partCount,
        fileName: s.file.name,
        fileSize: s.file.size,
        fileLastModified: s.file.lastModified,
        contentType: s.file.type || "application/octet-stream",
        completed: [...s.completed.entries()].map(([PartNumber, ETag]) => ({
          PartNumber,
          ETag,
        })),
      };
      localStorage.setItem(storageKey(s.file), JSON.stringify(state));
    } catch {
      // localStorage cheio ou indisponível: o upload continua, só não retoma.
    }
  }, []);

  const clearSaved = useCallback((f: File) => {
    try {
      localStorage.removeItem(storageKey(f));
    } catch {
      /* ignora */
    }
  }, []);

  const finishUpload = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    setPhase("uploading");
    try {
      const parts: CompletedPart[] = [...s.completed.entries()]
        .map(([PartNumber, ETag]) => ({ PartNumber, ETag }))
        .sort((a, b) => a.PartNumber - b.PartNumber);
      const done = await apiPost<{ key: string; size?: number }>(
        "/api/upload/complete",
        { key: s.key, uploadId: s.uploadId, parts },
      );
      // Confirma o objeto no storage.
      const statusRes = await fetch(
        `/api/upload/status?key=${encodeURIComponent(s.key)}`,
      );
      const status = (await statusRes.json().catch(() => ({}))) as {
        size?: number;
      };
      clearSaved(s.file);
      setResult({ key: done.key, size: status.size ?? done.size ?? s.file.size });
      setPhase("done");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }, [clearSaved]);

  const uploadPartWithRetry = useCallback(
    async (s: Session, partNumber: number) => {
      const start = (partNumber - 1) * s.partSize;
      const end = Math.min(start + s.partSize, s.file.size);
      const blob = s.file.slice(start, end);
      let lastError: unknown;
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        if (cancelledRef.current || pausedRef.current) return;
        try {
          const { url } = await apiPost<{ url: string }>(
            "/api/upload/part-url",
            { key: s.key, uploadId: s.uploadId, partNumber },
          );
          s.partStatus[partNumber - 1] = "uploading";
          syncSession();
          const etag = await putPart(
            url,
            blob,
            (loaded) => {
              s.partLoaded[partNumber - 1] = loaded;
              syncSession();
            },
            { cancelled: cancelledRef.current },
          );
          s.completed.set(partNumber, etag);
          s.partStatus[partNumber - 1] = "done";
          s.partLoaded[partNumber - 1] = end - start;
          s.uploadedBytes += end - start;
          saveSession(s);
          syncSession(true);
          return;
        } catch (err) {
          lastError = err;
          s.partStatus[partNumber - 1] = "error";
          syncSession();
          if (attempt < MAX_RETRIES) {
            await new Promise((r) => setTimeout(r, 500 * attempt));
          }
        }
      }
      throw new Error(
        `Parte ${partNumber} falhou após ${MAX_RETRIES} tentativas: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`,
      );
    },
    [syncSession, saveSession],
  );

  const runWorkers = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || runningRef.current) return;
    runningRef.current = true;
    try {
      const pending: number[] = [];
      for (let n = 1; n <= s.partCount; n++) {
        if (!s.completed.has(n)) pending.push(n);
      }
      let idx = 0;
      let failed: Error | null = null;
      const workers = Array.from(
        { length: Math.min(CONCURRENCY, pending.length) },
        async () => {
          while (!cancelledRef.current && !pausedRef.current && !failed) {
            const partNumber = pending[idx++];
            if (partNumber === undefined) return;
            try {
              await uploadPartWithRetry(s, partNumber);
            } catch (err) {
              failed = err instanceof Error ? err : new Error(String(err));
              return;
            }
          }
        },
      );
      await Promise.all(workers);
      if (cancelledRef.current) return;
      if (pausedRef.current) {
        setPhase("paused");
        return;
      }
      if (failed) throw failed;
      if (s.completed.size === s.partCount) {
        await finishUpload();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    } finally {
      runningRef.current = false;
    }
  }, [finishUpload, uploadPartWithRetry]);

  const startUpload = useCallback(
    async (resume: boolean) => {
      if (!file) return;
      setError(null);
      setResult(null);
      pausedRef.current = false;
      cancelledRef.current = false;

      try {
        let session = sessionRef.current;
        if (!session) {
          if (resume && saved) {
            session = {
              file,
              key: saved.key,
              uploadId: saved.uploadId,
              partSize: saved.partSize,
              partCount: saved.partCount,
              completed: new Map(
                saved.completed.map((p) => [p.PartNumber, p.ETag]),
              ),
              partStatus: Array.from({ length: saved.partCount }, (_, i) =>
                saved.completed.some((p) => p.PartNumber === i + 1)
                  ? "done"
                  : "pending",
              ) as PartStatus[],
              partLoaded: Array.from({ length: saved.partCount }, (_, i) => {
                const done = saved.completed.some((p) => p.PartNumber === i + 1);
                if (!done) return 0;
                const start = i * saved.partSize;
                return Math.min(saved.partSize, file.size - start);
              }),
              uploadedBytes: saved.completed.reduce((sum, p) => {
                const start = (p.PartNumber - 1) * saved.partSize;
                return sum + Math.min(saved.partSize, file.size - start);
              }, 0),
            };
          } else {
            const init = await apiPost<{
              key: string;
              uploadId: string;
              partSize: number;
              partCount: number;
            }>("/api/upload/initiate", {
              filename: file.name,
              size: file.size,
              contentType: file.type || "application/octet-stream",
            });
            session = {
              file,
              key: init.key,
              uploadId: init.uploadId,
              partSize: init.partSize,
              partCount: init.partCount,
              completed: new Map(),
              partStatus: Array.from({ length: init.partCount }, () => "pending"),
              partLoaded: Array.from({ length: init.partCount }, () => 0),
              uploadedBytes: 0,
            };
          }
          sessionRef.current = session;
          saveSession(session);
          syncSession(true);
        }
        setPhase("uploading");
        await runWorkers();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setPhase("error");
      }
    },
    [file, saved, runWorkers, saveSession, syncSession],
  );

  const pauseUpload = useCallback(() => {
    pausedRef.current = true;
  }, []);

  const resumeUpload = useCallback(() => {
    pausedRef.current = false;
    setPhase("uploading");
    void runWorkers();
  }, [runWorkers]);

  const cancelUpload = useCallback(async () => {
    cancelledRef.current = true;
    pausedRef.current = false;
    abortActiveUploads();
    const s = sessionRef.current;
    try {
      if (s) {
        await apiPost("/api/upload/abort", { key: s.key, uploadId: s.uploadId });
        clearSaved(s.file);
      }
    } catch {
      // Mesmo se o abort falhar, limpa o estado local.
      if (s) clearSaved(s.file);
    }
    sessionRef.current = null;
    setSessionView(null);
    setFile(null);
    setSaved(null);
    setResult(null);
    setError(null);
    setPhase("idle");
  }, [clearSaved]);

  const resetAll = useCallback(() => {
    sessionRef.current = null;
    setSessionView(null);
    setFile(null);
    setSaved(null);
    setResult(null);
    setError(null);
    setPhase("idle");
  }, []);

  const session = sessionView;
  const totalPercent =
    file && session
      ? Math.min(100, (session.uploadedBytes / file.size) * 100)
      : 0;
  const doneParts = session
    ? session.partStatus.filter((p) => p === "done").length
    : 0;

  return (
    <div className="flex min-h-screen flex-col items-center bg-zinc-50 px-4 py-10 font-sans dark:bg-black">
      <main className="w-full max-w-3xl">
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
          Enviar arquivo grande
        </h1>
        <p className="mt-2 text-zinc-600 dark:text-zinc-400">
          Upload direto para o storage, em partes, com pausa e retomada.
          Arquivos de mais de 10 GB são enviados fatiados — o arquivo
          inteiro nunca passa pelo servidor nem é carregado na memória.
        </p>

        {/* Área de seleção / drag & drop */}
        {phase !== "done" && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              pickFile(e.dataTransfer.files?.[0]);
            }}
            className={`mt-6 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-12 text-center transition-colors ${
              dragOver
                ? "border-blue-500 bg-blue-50 dark:bg-blue-950"
                : "border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-900"
            }`}
          >
            <p className="text-lg font-medium text-zinc-900 dark:text-zinc-50">
              Arraste o arquivo aqui
            </p>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              ou escolha um arquivo do computador
            </p>
            <input
              ref={inputRef}
              type="file"
              className="hidden"
              onChange={(e) => pickFile(e.target.files?.[0])}
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="mt-4 rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-50 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              Escolher arquivo
            </button>
          </div>
        )}

        {/* Arquivo selecionado */}
        {file && phase !== "done" && (
          <div className="mt-6 rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="font-medium break-all text-zinc-900 dark:text-zinc-50">
                {file.name}
              </p>
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                {formatBytes(file.size)}
                {session ? ` · ${session.partCount} partes de ${formatBytes(session.partSize)}` : ""}
              </p>
            </div>

            {session && (
              <>
                <div className="mt-4 h-3 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                  <div
                    className="h-full rounded-full bg-blue-600 transition-all"
                    style={{ width: `${totalPercent}%` }}
                  />
                </div>
                <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
                  {formatBytes(session.uploadedBytes)} de {formatBytes(file.size)} ·{" "}
                  {totalPercent.toFixed(1)}% · {doneParts} de {session.partCount} partes
                </p>

                {/* Progresso por parte */}
                <div className="mt-3 grid grid-cols-10 gap-1 sm:grid-cols-20">
                  {session.partStatus.map((status, i) => (
                    <div
                      key={i}
                      title={`Parte ${i + 1}: ${status}`}
                      className={`h-2.5 rounded-sm ${
                        status === "done"
                          ? "bg-green-500"
                          : status === "uploading"
                            ? "bg-blue-500"
                            : status === "error"
                              ? "bg-red-500"
                              : "bg-zinc-300 dark:bg-zinc-700"
                      }`}
                    />
                  ))}
                </div>
                <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                  Verde: enviada · azul: enviando · cinza: pendente · vermelho: erro (tenta de novo sozinho)
                </p>
              </>
            )}

            {saved && phase === "ready" && (
              <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                Encontrado um envio interrompido deste arquivo:{" "}
                {saved.completed.length} de {saved.partCount} partes já enviadas.
                Você pode retomar de onde parou.
              </p>
            )}

            <div className="mt-5 flex flex-wrap gap-3">
              {phase === "ready" && (
                <>
                  <button
                    type="button"
                    onClick={() => void startUpload(false)}
                    className="rounded-full bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500"
                  >
                    Iniciar envio
                  </button>
                  {saved && saved.completed.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void startUpload(true)}
                      className="rounded-full border border-blue-600 px-5 py-2.5 text-sm font-medium text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950"
                    >
                      Retomar ({saved.completed.length}/{saved.partCount} partes)
                    </button>
                  )}
                </>
              )}
              {phase === "uploading" && (
                <>
                  <button
                    type="button"
                    onClick={pauseUpload}
                    className="rounded-full bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-50 dark:text-zinc-900"
                  >
                    Pausar
                  </button>
                  <button
                    type="button"
                    onClick={() => void cancelUpload()}
                    className="rounded-full border border-red-600 px-5 py-2.5 text-sm font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
                  >
                    Cancelar envio
                  </button>
                </>
              )}
              {phase === "paused" && (
                <>
                  <button
                    type="button"
                    onClick={resumeUpload}
                    className="rounded-full bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500"
                  >
                    Continuar envio
                  </button>
                  <button
                    type="button"
                    onClick={() => void cancelUpload()}
                    className="rounded-full border border-red-600 px-5 py-2.5 text-sm font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
                  >
                    Cancelar envio
                  </button>
                </>
              )}
              {phase === "error" && (
                <button
                  type="button"
                  onClick={() => void startUpload(true)}
                  className="rounded-full bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500"
                >
                  Tentar novamente
                </button>
              )}
            </div>
          </div>
        )}

        {/* Erro */}
        {phase === "error" && error && (
          <p className="mt-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">
            {error}
          </p>
        )}

        {/* Sucesso */}
        {phase === "done" && result && (
          <div className="mt-6 rounded-2xl border border-green-200 bg-green-50 p-5 dark:border-green-900 dark:bg-green-950">
            <p className="text-lg font-medium text-green-800 dark:text-green-200">
              Envio concluído!
            </p>
            <p className="mt-2 break-all font-mono text-sm text-green-900 dark:text-green-100">
              {result.key}
            </p>
            <p className="mt-1 text-sm text-green-700 dark:text-green-300">
              Tamanho confirmado no storage: {formatBytes(result.size)}
            </p>
            <button
              type="button"
              onClick={resetAll}
              className="mt-4 rounded-full bg-green-700 px-5 py-2.5 text-sm font-medium text-white hover:bg-green-600"
            >
              Enviar outro arquivo
            </button>
          </div>
        )}
      </main>
    </div>
  );
}
