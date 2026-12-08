# s2upload — envio de arquivos grandes para o Cloudflare R2

Backend simples em Node.js (sem front-end, sem servidor web) para enviar
arquivos de **mais de 10 GB** para o Cloudflare R2 — ou qualquer storage
S3-compatível — com **upload multipart**: o arquivo é dividido em partes
e enviado direto ao storage, com retomada automática.

## Como funciona

1. O arquivo é dividido em partes de 100 MiB (padrão).
2. As partes são enviadas em paralelo (4 por padrão), com retentativa.
3. O progresso é salvo em `<arquivo>.upload-state.json` a cada parte
   confirmada. Se o processo parar (ou você der Ctrl+C), rode o mesmo
   comando de novo e ele **retoma de onde parou**, sem reenviar as partes
   já confirmadas.
4. Ao concluir, as partes são juntadas no storage e o arquivo de estado
   é apagado.

O arquivo inteiro nunca é carregado na memória: só uma parte por vez.

## Configuração

```bash
npm install
cp .env.example .env
```

Preencha o `.env`:

| Variável | O quê |
| --- | --- |
| `S3_ENDPOINT` | Endpoint S3 do R2: `https://<account-id>.r2.cloudflarestorage.com` (o account-id está no painel do Cloudflare, em R2 > visão geral) |
| `S3_REGION` | `auto` (padrão do R2) |
| `S3_ACCESS_KEY_ID` | Access key do token de API do R2 (R2 > Manage R2 API Tokens) |
| `S3_SECRET_ACCESS_KEY` | Secret key do token |
| `S3_BUCKET` | Nome do bucket |
| `UPLOAD_PART_SIZE_MB` | Opcional. Tamanho de cada parte, em MiB. Mínimo 5, padrão 100 |
| `UPLOAD_CONCURRENCY` | Opcional. Partes em paralelo, de 1 a 32, padrão 4 |

O token precisa da permissão **Object Read & Write** no bucket. Nunca
commite o `.env` — ele contém segredos.

> **Não precisa configurar CORS no bucket.** CORS só existe para upload
> pelo navegador; aqui não há front-end — o upload sai direto do terminal.

## Como usar

```bash
# Envia o arquivo (a chave no R2 é gerada sozinha: uploads/DATA-HORA-nome)
node upload.mjs ./meu-arquivo.zip

# Ou com npm:
npm run upload -- ./meu-arquivo.zip

# Escolher a chave do objeto no R2:
node upload.mjs ./meu-arquivo.zip --key packs/pack-2026.zip
```

Saída no console (exemplo):

```
s2upload — envio de arquivo grande para o Cloudflare R2
  Arquivo:  /home/lukas/meu-arquivo.zip (12,40 GB)
  Destino:  r2://meu-bucket/uploads/20261208-173000-a1b2c3-meu-arquivo.zip
  Plano:     127 partes de 100 MiB · 4 em paralelo

[##############----------------]  45,0%  5,58 GB / 12,40 GB  25,10 MB/s  ETA 4m32s  (57/127 partes)

Upload concluído com sucesso!
  Chave:    r2://meu-bucket/uploads/20261208-173000-a1b2c3-meu-arquivo.zip
  Tamanho:  12,40 GB · 127 partes de 100 MiB
  Tempo:    8m12s · média de 25,80 MB/s
  ETag:     "abc123...-127"
```

Se o envio for interrompido, rode o mesmo comando de novo — ele retoma.

## Testes

```bash
npm test
```

Os testes rodam offline, contra um servidor S3 falso em memória
(`tests/stub-s3.mjs`): cálculo de partes, upload de ~60 MB remontado
byte a byte (MD5), retomada sem reenviar partes e validação da config.

## Limites (S3 multipart — valem para o R2)

| | |
| --- | --- |
| Tamanho de cada parte | 5 MiB a 5 GiB (só a última pode ser menor) |
| Máximo de partes por objeto | 10.000 |
| Tamanho máximo do objeto | 5 TiB |
| Padrão aqui | partes de 100 MiB, que crescem sozinhas se o arquivo precisar de mais de 10.000 partes |

## Estrutura

```
upload.mjs            CLI — ponto de entrada (node upload.mjs ./arquivo.zip)
src/
  env.mjs             lê .env / .env.local para o process.env
  s3.mjs              config do R2 e cliente do AWS SDK
  multipart.mjs       cálculo de partes, chaves e formatação (lógica pura)
  upload.mjs          upload multipart com retry, resume e abort
tests/
  multipart.test.mjs  testes da lógica pura
  s3-integration.test.mjs  testes contra um S3 falso em memória
  stub-s3.mjs         o servidor S3 falso usado nos testes
.env.example          modelo de configuração
```

Requisitos: Node.js 20 ou mais recente. Única dependência:
`@aws-sdk/client-s3`.
