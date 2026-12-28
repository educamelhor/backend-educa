// services/pdafStorageService.js
// ============================================================================
// ARMAZENAMENTO ZERO-TRUST DO DOSSIÊ PDAF (OS / 3 Orçamentos, NF, Comprovantes)
// - Produção: DigitalOcean Spaces (S3 Privado, ACL: 'private') + URL Pré-Assinada (15 min)
// - Desenvolvimento sem chaves S3: Fallback isolado fora de pastas públicas (private_uploads)
// ============================================================================

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TIPOS_DOCUMENTO_PDAF = Object.freeze([
  "OS_ORCAMENTOS",
  "NOTA_FISCAL",
  "COMPROVANTE",
  "EXTRATO_RENDIMENTO",
  "ATA_PRIORIDADE",
]);

const EXT_TO_MIME = Object.freeze({
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".xml": "application/xml",
});

const MIME_TO_EXT = Object.freeze({
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "text/xml": "xml",
  "application/xml": "xml",
});

let _s3Cache = { sig: "", client: null, bucket: "" };

function normalizeSpacesEndpoint(endpoint, bucket, region) {
  try {
    const url = new URL(endpoint);
    if (bucket && url.host.startsWith(`${bucket}.`)) {
      url.host = url.host.replace(`${bucket}.`, "");
    }
    return url.toString();
  } catch {
    return `https://${region}.digitaloceanspaces.com`;
  }
}

function getS3Context() {
  const bucket = String(
    process.env.SPACES_BUCKET || process.env.DO_SPACES_BUCKET || ""
  ).trim();
  const region = String(
    process.env.SPACES_REGION || process.env.DO_SPACES_REGION || "nyc3"
  ).trim();
  const rawEndpoint = String(
    process.env.SPACES_ENDPOINT ||
      process.env.DO_SPACES_ENDPOINT ||
      `https://${region}.digitaloceanspaces.com`
  ).trim();
  const key = String(
    process.env.SPACES_KEY || process.env.DO_SPACES_KEY || ""
  ).trim();
  const secret = String(
    process.env.SPACES_SECRET || process.env.DO_SPACES_SECRET || ""
  ).trim();

  if (!bucket || !key || !secret) {
    return { client: null, bucket: "" };
  }

  const sig = `${bucket}|${region}|${rawEndpoint}|${key.slice(0, 6)}`;
  if (_s3Cache.client && _s3Cache.sig === sig) {
    return _s3Cache;
  }

  const client = new S3Client({
    region,
    endpoint: normalizeSpacesEndpoint(rawEndpoint, bucket, region),
    credentials: { accessKeyId: key, secretAccessKey: secret },
    forcePathStyle: false,
  });

  _s3Cache = { sig, client, bucket };
  return _s3Cache;
}

export function normalizarNomeArquivoOriginal(nomeRaw) {
  let nome = String(nomeRaw || "documento.pdf").trim();
  // Corrige eventual mojibake latin1 -> utf8 do multer em nomes com acento
  try {
    if (/Ã[\x80-\xBF]/.test(nome)) {
      const rec = Buffer.from(nome, "latin1").toString("utf8");
      if (!rec.includes("\uFFFD")) nome = rec;
    }
  } catch {
    // ignore
  }
  nome = nome
    .replace(/[\r\n\t"<>|\\/:*?]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return nome.slice(0, 220) || "documento.pdf";
}

export function resolverMimeEExtensaoPdaf(file) {
  const nome = normalizarNomeArquivoOriginal(file?.originalname || "");
  const extLower = path.extname(nome).toLowerCase();
  const mimeRaw = String(file?.mimetype || "").toLowerCase().trim();

  if (MIME_TO_EXT[mimeRaw]) {
    return {
      ok: true,
      mimeType: mimeRaw === "image/jpg" ? "image/jpeg" : mimeRaw,
      ext: MIME_TO_EXT[mimeRaw],
      nomeOriginal: nome,
    };
  }

  if (EXT_TO_MIME[extLower]) {
    const mappedMime = EXT_TO_MIME[extLower];
    return {
      ok: true,
      mimeType: mappedMime,
      ext: MIME_TO_EXT[mappedMime],
      nomeOriginal: nome,
    };
  }

  return {
    ok: false,
    mimeType: mimeRaw || "application/octet-stream",
    ext: "",
    nomeOriginal: nome,
  };
}

function getLocalPrivateFilePath(storageKey) {
  const baseDir = path.resolve(__dirname, "../private_uploads");
  const resolved = path.resolve(baseDir, storageKey);
  if (!resolved.startsWith(baseDir)) {
    throw new Error("Caminho de arquivo inválido (path traversal bloqueado).");
  }
  return resolved;
}

export async function salvarArquivoPdafStorage({
  buffer,
  mimeType,
  originalName,
  escolaId,
  exercicio,
  trimestre,
  tipoDoc,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Arquivo vazio ou inválido para armazenamento.");
  }

  const info = resolverMimeEExtensaoPdaf({
    originalname: originalName,
    mimetype: mimeType,
  });
  if (!info.ok) {
    throw new Error(
      `Formato de arquivo não suportado (${originalName}). Envie PDF, Imagem (JPG/PNG/WEBP) ou XML.`
    );
  }

  const tipoSlug = String(tipoDoc || "DOC")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
  const storageKey = `pdaf/escola_${Number(escolaId)}/${Number(
    exercicio
  )}/tri_${Number(trimestre)}/${tipoSlug}_${crypto.randomUUID()}.${info.ext}`;

  const { client: s3, bucket } = getS3Context();

  if (s3 && bucket) {
    const safeDispName = info.nomeOriginal.replace(/[^\x20-\x7E]/g, "_");
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: storageKey,
        Body: buffer,
        ContentType: info.mimeType,
        ACL: "private",
        ContentDisposition: `inline; filename="${safeDispName}"`,
      })
    );

    return {
      storageProvider: "S3",
      storageKey,
      mimeType: info.mimeType,
      tamanhoBytes: buffer.length,
      nomeOriginal: info.nomeOriginal,
    };
  }

  // Fallback seguro fora da pasta pública /uploads em desenvolvimento local
  const fullPath = getLocalPrivateFilePath(storageKey);
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, buffer);

  return {
    storageProvider: "LOCAL",
    storageKey,
    mimeType: info.mimeType,
    tamanhoBytes: buffer.length,
    nomeOriginal: info.nomeOriginal,
  };
}

export async function gerarAcessoDocumentoPdaf(docRow, expiresInSec = 900) {
  if (!docRow || !docRow.storage_key) {
    throw new Error("Documento não localizado.");
  }

  const nomeOriginal = normalizarNomeArquivoOriginal(docRow.nome_original);
  const safeDispName = nomeOriginal.replace(/[^\x20-\x7E]/g, "_");
  const mimeType = docRow.mime_type || "application/pdf";

  if (docRow.storage_provider === "S3") {
    const { client: s3, bucket } = getS3Context();
    if (!s3 || !bucket) {
      throw new Error(
        "Credenciais do DigitalOcean Spaces (S3) ausentes para abrir este documento."
      );
    }

    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: docRow.storage_key,
      ResponseContentType: mimeType,
      ResponseContentDisposition: `inline; filename="${safeDispName}"`,
    });

    const url = await getSignedUrl(s3, command, { expiresIn: expiresInSec });
    return {
      ok: true,
      modo: "PRESIGNED_URL",
      url,
      expira_em_segundos: expiresInSec,
      nome_original: nomeOriginal,
      mime_type: mimeType,
    };
  }

  const fullPath = getLocalPrivateFilePath(docRow.storage_key);
  if (!fs.existsSync(fullPath)) {
    throw new Error("Arquivo local não encontrado no servidor.");
  }

  return {
    ok: true,
    modo: "BLOB_AUTH",
    url: null,
    expira_em_segundos: expiresInSec,
    nome_original: nomeOriginal,
    mime_type: mimeType,
  };
}

export async function lerBufferDocumentoPdaf(docRow) {
  if (!docRow || !docRow.storage_key) {
    throw new Error("Documento inválido.");
  }

  if (docRow.storage_provider === "S3") {
    const { client: s3, bucket } = getS3Context();
    if (!s3 || !bucket) {
      throw new Error(" Armazenamento S3 indisponível no momento.");
    }
    const out = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: docRow.storage_key,
      })
    );
    const chunks = [];
    for await (const chunk of out.Body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  const fullPath = getLocalPrivateFilePath(docRow.storage_key);
  return fs.promises.readFile(fullPath);
}

export async function removerArquivoPdafStorage(docRow) {
  if (!docRow || !docRow.storage_key) return;
  try {
    if (docRow.storage_provider === "S3") {
      const { client: s3, bucket } = getS3Context();
      if (s3 && bucket) {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: docRow.storage_key,
          })
        );
      }
      return;
    }

    const fullPath = getLocalPrivateFilePath(docRow.storage_key);
    if (fs.existsSync(fullPath)) {
      await fs.promises.unlink(fullPath);
    }
  } catch (err) {
    console.warn(
      "[PDAF_STORAGE] Aviso ao remover objeto do storage:",
      err?.message || err
    );
  }
}
