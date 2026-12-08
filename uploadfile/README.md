# S2 Upload — envio de arquivos grandes para storage S3-compatível

Sistema de upload de arquivos de **mais de 10 GB** para um storage
S3-compatível (Cloudflare R2, ou qualquer endpoint S3) usando **upload
multipart com URLs pré-assinadas**: o navegador envia cada parte direto
ao storage — o arquivo inteiro nunca passa pelo servidor Next.js nem é
carregado na memória.

## Como funciona

1. O navegador pede ao servidor para iniciar o upload (`POST /api/upload/initiate`)
   e recebe `key`, `uploadId`, `partSize` e `partCount`.
2. Para cada parte, o navegador pede uma URL pré-assinada
   (`POST /api/upload/part-url`) e faz o `PUT` direto no storage.
3. Ao fim, o navegador pede para completar o upload
   (`POST /api/upload/complete`) e o storage junta as partes.
4. Dá para **pausar**, **cancelar** (abort) e **retomar** depois de
   recarregar a página (o progresso fica salvo no `localStorage`).
5. Também existe um **CLI** (`pnpm upload`) que faz o mesmo upload
   direto do terminal, com retomada por arquivo de estado.

## 1. Criar o bucket e o token (Cloudflare R2)

1. No painel do Cloudflare, vá em **R2** e crie um bucket (ex.: `s2upload`).
2. Em **R2 > Manage R2 API Tokens**, crie um token com a permissão
   **Object Read & Write** nesse bucket. Anote o **Access Key ID** e o
   **Secret Access Key** — o segredo só aparece uma vez.
3. Anote também o **Account ID** (aparece na página do R2). O endpoint é:
   `https://<account-id>.r2.cloudflarestorage.com`

## 2. Configurar o CORS do bucket

Sem CORS, o navegador não consegue fazer o `PUT` das partes nem ler o
cabeçalho `ETag` da resposta. No painel do R2, em **Settings > CORS
Policy** do bucket, use:

```json
[
  {
    "AllowedOrigins": ["http://localhost:3000", "https://seu-dominio.com"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

Troque `https://seu-dominio.com` pela URL onde o app vai rodar em
produção (e mantenha `http://localhost:3000` para testar local).

## 3. Configurar as variáveis de ambiente

```bash
cp .env.example .env.local
```

Preencha no `.env.local`:

| Variável | Descrição |
| --- | --- |
| `S3_ENDPOINT` | Endpoint S3. No R2: `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_REGION` | Região. No R2 use `auto` (padrão) |
| `S3_ACCESS_KEY_ID` | Access Key ID do token de API |
| `S3_SECRET_ACCESS_KEY` | Secret Access Key do token de API |
| `S3_BUCKET` | Nome do bucket |
| `UPLOAD_PART_SIZE_MB` | (opcional) Tamanho da parte em MiB — mínimo 5, padrão 100 |
| `UPLOAD_CONCURRENCY` | (opcional) Partes em paralelo — 1 a 32, padrão 4 |

O `.env.local` nunca é commitado (está no `.gitignore`).

## 4. Rodar

```bash
pnpm install
pnpm dev
```

Abra http://localhost:3000, arraste um arquivo (ou escolha um) e
clique em **Iniciar envio**.

## 5. Enviar pelo terminal (CLI)

```bash
# Envio simples (a chave é gerada: uploads/AAAAMMDD-HHMMSS-xxxxxx-nome)
pnpm upload /caminho/do/arquivo-grande.zip

# Com chave personalizada
pnpm upload /caminho/do/arquivo-grande.zip --key backups/2026/arquivo-grande.zip
```

O progresso fica salvo em `<arquivo>.upload-state.json`, ao lado do
arquivo. Se o processo parar (ou a conexão cair), rode o mesmo comando
de novo: ele retoma do ponto onde parou, sem reenviar as partes prontas.
Ao concluir, o arquivo de estado é apagado.

## Limites do upload multipart (S3 / R2)

| Limite | Valor |
| --- | --- |
| Tamanho de cada parte | 5 MiB a 5 GiB (a última parte pode ser menor) |
| Partes por objeto | no máximo 10.000 |
| Tamanho máximo do objeto | 5 TiB |
| Tamanho da parte padrão | 100 MiB (cresce sozinho se o arquivo precisar de mais de 10.000 partes) |
| Validade da URL pré-assinada de cada parte | 1 hora |

Exemplo: um arquivo de 12 GB usa partes de 100 MiB (123 partes). Um
arquivo de 1,2 TB usaria partes de ~130 MiB para caber nas 10.000 partes.

## Retomada

- **Na web:** o navegador salva `key`, `uploadId` e as partes já
  enviadas (com ETag) no `localStorage`. Ao escolher o mesmo arquivo de
  novo, aparece o botão **Retomar**.
- **No CLI:** o estado fica em `<arquivo>.upload-state.json`. O upload
  só é apagado do storage com o botão **Cancelar envio** (web) ou se o
  `CompleteMultipartUpload` falhar de forma definitiva — partes órfãs de
  uploads abandonados podem ser limpas com uma regra de ciclo de vida
  no bucket (abortar uploads multipart incompletos após N dias).

## Rotas da API

| Rota | Método | Descrição |
| --- | --- | --- |
| `/api/upload/initiate` | POST | `{ filename, size, contentType? }` → `{ key, uploadId, partSize, partCount }` |
| `/api/upload/part-url` | POST | `{ key, uploadId, partNumber }` → `{ url, partNumber, expiresIn }` |
| `/api/upload/complete` | POST | `{ key, uploadId, parts: [{ PartNumber, ETag }] }` → `{ key, etag, size }` |
| `/api/upload/abort` | POST | `{ key, uploadId }` → `{ aborted: true }` |
| `/api/upload/status` | GET | `?key=...` → `{ exists, size, contentType, lastModified, etag }` |

## Testes

```bash
pnpm test        # testes unitários + integração (offline, com S3 de mentira)
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint
pnpm build       # build de produção
```

Os testes de integração usam um servidor S3 falso em memória (só
localhost, sem nenhuma chamada real), então rodam offline com
credenciais fictícias.
