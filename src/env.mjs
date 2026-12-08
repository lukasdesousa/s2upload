/**
 * Lê variáveis de um arquivo `.env` simples (KEY=VALUE, uma por linha).
 *
 * Carrega `.env` e depois `.env.local` do diretório atual; o `.env.local`
 * tem prioridade sobre o `.env`. Variáveis que já existem no ambiente
 * (exportadas no shell, por exemplo) nunca são sobrescritas.
 * Não há dependência externa — é só leitura de arquivo texto.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

function parseEnvText(text) {
  const vars = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Remove aspas e comentários no fim da linha (só fora de aspas).
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) vars[key] = value;
  }
  return vars;
}

/** Carrega `.env` e `.env.local` do diretório de trabalho para process.env. */
export function loadEnvFiles(cwd = process.cwd()) {
  for (const name of [".env", ".env.local"]) {
    try {
      const parsed = parseEnvText(readFileSync(join(cwd, name), "utf-8"));
      for (const [key, value] of Object.entries(parsed)) {
        if (process.env[key] === undefined) process.env[key] = value;
      }
    } catch {
      // Arquivo ausente: tudo bem, segue com o que já existe no ambiente.
    }
  }
}
