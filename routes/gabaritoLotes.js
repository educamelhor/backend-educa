// ============================================================================
// GABARITO LOTES — Upload em lote por turma + Correção individual
// ============================================================================
// Fluxo:
//   1) Coordenador seleciona avaliação + faz upload de pasta (N arquivos JPG)
//   2) Backend envia arquivos ao DigitalOcean Spaces + registra lote no BD
//   3) Rota /processar-qr baixa arquivo do Spaces, lê QR Code → identifica alunos
//   4) Professor vê lista de alunos, clica CORRIGIR → OMR + salva resultado
// ============================================================================

import { Router } from "express";
import QRCode from "qrcode";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import FormData from "form-data";
import fetch from "node-fetch";
import axios from "axios";
import sharp from "sharp";
import pool from "../db.js";
import { uploadFileBufferToSpaces, downloadBufferFromSpaces } from "../storage/spacesUpload.js";
import { normalizarConfigFormato, calcularCorrecaoGabarito } from "../utils/gabaritoScoring.js";
import {
  ensureGabaritoCorretorSchema,
  resolverIdentidadeCorretorLogado,
  loteVinculadoAoUsuario,
  PERFIS_ELEGIVEIS_CORRETOR,
  limparCpf,
} from "../utils/gabaritoCorretorHelper.js";

const router = Router();
ensureGabaritoCorretorSchema(pool);

/**
 * Executa tarefas assíncronas com limite estrito de concorrência (ex: 4 folhas em paralelo).
 */
async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function normalizarTextoSimples(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizarChaveTurmaLote(nome) {
  return String(nome || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, "")
    .replace(/[^a-zA-Z0-9]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

async function resolverTurmaCanonicaEscola(escolaId, nomeBruto, avaliacao = null) {
  const chave = normalizarChaveTurmaLote(nomeBruto);
  if (!chave) return null;

  const [turmasEscola] = await pool.query(
    "SELECT id, nome, turno, ano, serie FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
    [escolaId]
  );
  const candidatas = turmasEscola.filter((t) => normalizarChaveTurmaLote(t.nome) === chave);
  if (candidatas.length === 0) return null;

  let vinculadas = new Set();
  try {
    const rawIds = avaliacao?.turmas_ids;
    const arr = Array.isArray(rawIds) ? rawIds : rawIds ? JSON.parse(rawIds) : [];
    if (Array.isArray(arr)) vinculadas = new Set(arr.map(Number).filter(Boolean));
  } catch {
    // ignore json parse
  }

  const tituloUpper = String(avaliacao?.titulo || "").toUpperCase();
  const turnoAv =
    avaliacao?.turno ||
    (tituloUpper.includes("MATUTINO") ? "Matutino" :
     tituloUpper.includes("VESPERTINO") ? "Vespertino" :
     tituloUpper.includes("NOTURNO") ? "Noturno" :
     tituloUpper.includes("INTEGRAL") ? "Integral" : null);

  const hoje = new Date();
  const anoAtual = hoje.getMonth() + 1 <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();

  candidatas.sort((a, b) => {
    const vincA = vinculadas.has(Number(a.id)) ? 100 : 0;
    const vincB = vinculadas.has(Number(b.id)) ? 100 : 0;
    const anoA = Number(a.ano) === anoAtual ? 20 : 0;
    const anoB = Number(b.ano) === anoAtual ? 20 : 0;
    const turnoA = turnoAv && String(a.turno || "").toLowerCase() === String(turnoAv).toLowerCase() ? 10 : 0;
    const turnoB = turnoAv && String(b.turno || "").toLowerCase() === String(turnoAv).toLowerCase() ? 10 : 0;
    return (vincB + anoB + turnoB) - (vincA + anoA + turnoA);
  });

  return candidatas[0];
}

/**
 * Carrega hints de formato (nQ, nA, f, ce) de uma avaliação 1 única vez por lote.
 */
async function carregarHintsAvaliacaoOMR(avaliacaoId, escolaId) {
  if (!avaliacaoId) return null;
  try {
    const [[av]] = await pool.query(
      `SELECT num_questoes, num_alternativas, formato_questoes, questoes_ce
       FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [avaliacaoId, escolaId]
    );
    if (!av) return null;
    const fmt = normalizarConfigFormato({
      formato_questoes: av.formato_questoes,
      questoes_ce: av.questoes_ce,
      num_questoes: av.num_questoes,
    });
    const nQ = Number(av.num_questoes) || 25;
    const nA = fmt.formato === "certo_errado" ? 2 : (Number(av.num_alternativas) || 4);
    return {
      nQ: String(nQ),
      nA: String(nA),
      f: fmt.formato === "certo_errado" ? "CE" : (fmt.formato === "mista" ? "M" : null),
      ce: fmt.formato === "mista" ? (fmt.ceCompacto || null) : null,
    };
  } catch {
    return null;
  }
}

function aplicarHintsNoForm(form, hints) {
  if (!hints) return;
  if (hints.nQ) form.append("nQ", hints.nQ);
  if (hints.nA) form.append("nA", hints.nA);
  if (hints.f) form.append("f", hints.f);
  if (hints.ce) form.append("ce", hints.ce);
}

/**
 * Passe Único OMR v4.0 (/analisar-gabarito) com fallback automático para (/crop-gabarito + /corrigir-bolhas)
 * caso o container Python esteja em meio a rolling deploy.
 */
/**
 * Verifica saúde do serviço Python OMR usando AbortSignal.timeout (compatível com node-fetch v3)
 * e 1 retry rápido caso um worker Gunicorn esteja reciclando (--max-requests).
 */
async function verificarSaudeOMR(omrUrl, timeoutMs = 6000) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(`${omrUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.ok) return true;
      lastErr = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt === 1) {
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  throw lastErr || new Error("OMR health check falhou");
}

function pareceNomeArquivoServidor(nome) {
  if (!nome) return true;
  const s = String(nome).trim();
  if (!s) return true;
  return /\.(pdf|jpg|jpeg|png)$/i.test(s)
    || /^\d{8}[_\-]/.test(s)
    || /^ARQ_\d+$/i.test(s)
    || /^SCAN_\d+$/i.test(s)
    || /^Arquivo \d+$/i.test(s)
    || /^Scan Mobile/i.test(s);
}

function temAlunoIdentificadoValido(codigoAluno, nomeAluno) {
  const cod = String(codigoAluno || "").trim();
  if (!cod || /^ARQ_\d+$/i.test(cod) || /^SCAN_\d+$/i.test(cod)) return false;
  if (pareceNomeArquivoServidor(nomeAluno)) return false;
  return true;
}

/**
 * Passe Único OMR v4.3 (/analisar-gabarito) com retry apenas em falhas rápidas de rede/gateway
 * (nunca duplica timeout de AbortError) e suporte a skipQr=true para alunos já vinculados manualmente.
 */
async function executarAnaliseOMRUnificada({
  fileBuffer,
  filename,
  hints = null,
  omrUrl,
  returnAligned = false,
  includeDebug = false,
  skipQr = false,
  timeoutMs = 25000,
}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const form = new FormData();
      form.append("file", fileBuffer, { filename: filename || "gabarito.jpg" });
      aplicarHintsNoForm(form, hints);
      if (returnAligned) form.append("return_aligned", "1");
      if (includeDebug) form.append("include_debug", "1");
      if (skipQr) form.append("skip_qr", "1");

      const resp = await fetch(`${omrUrl}/analisar-gabarito`, {
        method: "POST",
        body: form,
        headers: form.getHeaders(),
        signal: controller.signal,
      });

      if (resp.ok) {
        return await resp.json();
      }

      // Fallback rolling-deploy: se /analisar-gabarito ainda não existir (404), usa rota legada
      if (resp.status === 404) {
        const formCrop = new FormData();
        formCrop.append("file", fileBuffer, { filename: filename || "gabarito.jpg" });
        const respCrop = await fetch(`${omrUrl}/crop-gabarito`, {
          method: "POST",
          body: formCrop,
          headers: formCrop.getHeaders(),
          signal: AbortSignal.timeout(20000),
        });
        if (!respCrop.ok) {
          const errTxt = await respCrop.text().catch(() => "");
          throw new Error(`Falha no alinhamento legado (${respCrop.status}): ${errTxt.slice(0, 120)}`);
        }
        const cropBuffer = Buffer.from(await respCrop.arrayBuffer());
        const formBolhas = new FormData();
        formBolhas.append("file", cropBuffer, { filename: "crop.png" });
        aplicarHintsNoForm(formBolhas, hints);
        const respBolhas = await fetch(`${omrUrl}/corrigir-bolhas`, {
          method: "POST",
          body: formBolhas,
          headers: formBolhas.getHeaders(),
          signal: AbortSignal.timeout(20000),
        });
        if (!respBolhas.ok) {
          throw new Error(`Falha na leitura de bolhas legada (${respBolhas.status})`);
        }
        const bolhasData = await respBolhas.json();
        return {
          ...bolhasData,
          alignedJpgBase64: returnAligned ? cropBuffer.toString("base64") : undefined,
        };
      }

      // Se for erro transitório de gateway/worker (502/503/504) na 1ª tentativa, tenta mais 1 vez
      if ([502, 503, 504].includes(resp.status) && attempt === 1) {
        lastErr = new Error(`OMR HTTP ${resp.status}`);
        await new Promise((r) => setTimeout(r, 750));
        continue;
      }

      const errBody = await resp.text().catch(() => "");
      throw new Error(`OMR retornou HTTP ${resp.status}: ${errBody.slice(0, 160)}`);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || "");
      // NUNCA repetir em AbortError (evita travar workers com folhas pesadas em dobro)
      const transitorioRapido =
        err?.name !== "AbortError" &&
        (err?.code === "ECONNRESET" ||
          err?.code === "ECONNREFUSED" ||
          msg.includes("socket hang up") ||
          msg.includes("OMR HTTP 50"));
      if (attempt === 1 && transitorioRapido) {
        await new Promise((r) => setTimeout(r, 750));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/**
 * Contingência automática (Tier 2): acionada quando o QR Code está fisicamente
 * rasgado, grampeado ou borrado (ex: QR denso v1 em baixa resolução).
 * Recorta os 32% superiores do cabeçalho e usa o Azure Computer Vision
 * para cruzar RE ou Nome contra os alunos da turma e, em fallback sem ambiguidade, da escola.
 */
async function identificarAlunoViaOCRFallback({
  rawBuffer,
  alignedJpgBase64,
  alunosTurma = [],
  escolaId,
}) {
  const endpoint = process.env.AZURE_CV_ENDPOINT?.replace(/\/+$/, "");
  const apiKey = process.env.AZURE_CV_KEY;
  if (!endpoint || !apiKey) return null;

  try {
    let sourceImg = alignedJpgBase64 ? Buffer.from(alignedJpgBase64, "base64") : rawBuffer;
    if (!sourceImg || sourceImg.subarray(0, 5).toString() === "%PDF-") {
      return null;
    }

    const meta = await sharp(sourceImg).metadata();
    if (meta?.width && meta?.height) {
      const cropH = Math.max(90, Math.round(meta.height * 0.32));
      sourceImg = await sharp(sourceImg)
        .extract({ left: 0, top: 0, width: meta.width, height: cropH })
        .jpeg({ quality: 90 })
        .toBuffer();
    }

    const { data } = await axios.post(
      `${endpoint}/vision/v3.2/ocr?language=pt&detectOrientation=true`,
      sourceImg,
      {
        headers: {
          "Ocp-Apim-Subscription-Key": apiKey,
          "Content-Type": "image/jpeg",
        },
        timeout: 12000,
      }
    );

    const linhas = [];
    for (const region of data?.regions || []) {
      for (const line of region.lines || []) {
        linhas.push((line.words || []).map((w) => w.text).join(" "));
      }
    }
    const textoOcr = linhas.join("\n");
    if (!textoOcr) return null;
    const textoLinear = textoOcr.replace(/\s+/g, " ");

    // 1) Tentar match exato por código RE nos candidatos da turma/avaliação
    const reMatches = [...new Set([...textoLinear.matchAll(/\b(\d{4,10})\b/g)].map((m) => m[1]))];
    const mapaTurmaPorCodigo = new Map(alunosTurma.map((a) => [String(a.codigo).trim(), a]));
    for (const candRe of reMatches) {
      if (mapaTurmaPorCodigo.has(candRe)) {
        const hit = mapaTurmaPorCodigo.get(candRe);
        return {
          codigo_aluno: String(hit.codigo),
          nome_aluno: hit.estudante,
          turma_id: hit.turma_id || null,
          metodo: "ocr_cabecalho_re",
        };
      }
    }

    // 2) Rótulo "RE:" explícito (mesmo quando o Azure separa "RE:" e o número em linhas adjacentes)
    const explicitRe = textoLinear.match(/(?:RE|MATR[IÍ]CULA|C[ÓO]DIGO)\s*[:\-–.]?\s*(\d{4,10})/i);
    if (explicitRe?.[1]) {
      const [rowsEsc] = await pool.query(
        "SELECT codigo, estudante, turma_id FROM alunos WHERE codigo = ? AND escola_id = ? ORDER BY (status = 'ativo') DESC LIMIT 1",
        [explicitRe[1], escolaId]
      );
      if (rowsEsc.length > 0) {
        return {
          codigo_aluno: String(rowsEsc[0].codigo),
          nome_aluno: rowsEsc[0].estudante,
          turma_id: rowsEsc[0].turma_id || null,
          metodo: "ocr_cabecalho_re",
        };
      }
    }

    // 2b) Se havia números de 5..10 dígitos no cabeçalho (ignorando anos 2024..2030), checar match único na escola
    const codigosCandEsc = reMatches.filter((n) => n.length >= 5 && !/^202\d$/.test(n));
    if (codigosCandEsc.length > 0) {
      const [rowsCand] = await pool.query(
        `SELECT codigo, estudante, turma_id FROM alunos
         WHERE escola_id = ? AND status = 'ativo' AND codigo IN (?)`,
        [escolaId, codigosCandEsc]
      );
      if (rowsCand.length === 1) {
        return {
          codigo_aluno: String(rowsCand[0].codigo),
          nome_aluno: rowsCand[0].estudante,
          turma_id: rowsCand[0].turma_id || null,
          metodo: "ocr_cabecalho_re",
        };
      }
    }

    // 3) Match pelo nome impresso em "ALUNO: NOME COMPLETO" (primeiro na turma; se vazia, nos ativos da escola)
    const buscarMelhorNome = (listaAlunos, ratioMin, minHits) => {
      const textoNorm = normalizarTextoSimples(textoOcr);
      let melhorAluno = null;
      let melhorScore = 0;
      let empate = false;
      for (const al of listaAlunos) {
        const nomeNorm = normalizarTextoSimples(al.estudante);
        const tokens = nomeNorm.split(" ").filter((t) => t.length >= 3);
        if (tokens.length < 2) continue;
        const hits = tokens.filter((t) => textoNorm.includes(t)).length;
        const ratio = hits / tokens.length;
        if (ratio >= ratioMin && hits >= minHits) {
          if (ratio > melhorScore) {
            melhorScore = ratio;
            melhorAluno = al;
            empate = false;
          } else if (ratio === melhorScore) {
            empate = true;
          }
        }
      }
      return melhorAluno && !empate ? melhorAluno : null;
    };

    if (alunosTurma.length > 0) {
      const hitTurma = buscarMelhorNome(alunosTurma, 0.80, 2);
      if (hitTurma) {
        return {
          codigo_aluno: String(hitTurma.codigo),
          nome_aluno: hitTurma.estudante,
          turma_id: hitTurma.turma_id || null,
          metodo: "ocr_cabecalho_nome",
        };
      }
    }

    // Fallback final: se alunosTurma veio vazio (ex: pasta com nome livre), cruza contra alunos ativos da escola c/ rigor alto
    const [todosEscola] = await pool.query(
      "SELECT id, codigo, estudante, turma_id FROM alunos WHERE escola_id = ? AND status = 'ativo'",
      [escolaId]
    );
    if (todosEscola.length > 0) {
      const hitEscola = buscarMelhorNome(todosEscola, 0.86, 3);
      if (hitEscola) {
        return {
          codigo_aluno: String(hitEscola.codigo),
          nome_aluno: hitEscola.estudante,
          turma_id: hitEscola.turma_id || null,
          metodo: "ocr_cabecalho_nome",
        };
      }
    }
  } catch (ocrErr) {
    console.warn("[OCR-FALLBACK] Aviso na contingência de cabeçalho:", ocrErr?.message || ocrErr);
  }
  return null;
}

/**
 * Sincroniza contadores e status do lote:
 * Um lote com pelo menos 1 arquivo é considerado 'finalizado' quando todos os seus arquivos
 * estão em um estado terminal resolvido ('corrigido', 'anulado' ou 'ausente').
 */
async function sincronizarStatusLote(db, loteId) {
  if (!loteId) return;
  await db.query(
    `UPDATE gabarito_lotes SET
       total_arquivos = (SELECT COUNT(*) FROM gabarito_arquivos WHERE lote_id = ?),
       total_corrigidos = (SELECT COUNT(*) FROM gabarito_arquivos WHERE lote_id = ? AND status = 'corrigido'),
       status = CASE
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos WHERE lote_id = ?) = 0 THEN 'pendente'
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos WHERE lote_id = ? AND status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
         ELSE 'em_correcao'
       END,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [loteId, loteId, loteId, loteId, loteId]
  );
}

/**
 * Envia hints de layout (nQ, nA, f, ce) ao serviço Python OMR como fallback caso o QR Code esteja ilegível.
 */
async function anexarHintsAvaliacaoOMR(formBolhas, avaliacaoId, escolaId) {
  if (!avaliacaoId) return;
  try {
    const [[av]] = await pool.query(
      `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [avaliacaoId, escolaId]
    );
    if (!av) return;
    const fmt = normalizarConfigFormato({
      formato_questoes: av.formato_questoes,
      questoes_ce: av.questoes_ce,
      num_questoes: av.num_questoes,
    });
    const nQ = Number(av.num_questoes) || 25;
    const nA = fmt.formato === "certo_errado" ? 2 : (Number(av.num_alternativas) || 4);
    formBolhas.append("nQ", String(nQ));
    formBolhas.append("nA", String(nA));
    if (fmt.formato === "certo_errado") {
      formBolhas.append("f", "CE");
    } else if (fmt.formato === "mista") {
      formBolhas.append("f", "M");
      if (fmt.ceCompacto) formBolhas.append("ce", fmt.ceCompacto);
    }
  } catch { /* fallback silencioso */ }
}

// ─── Diretório base do backend (relativo a este arquivo) ────────────────────
const __filename_route = fileURLToPath(import.meta.url);
const __dirname_route = path.dirname(__filename_route);
const BACKEND_ROOT = path.resolve(__dirname_route, ".."); // apps/educa-backend

console.log("[gabaritoLotes] BACKEND_ROOT =", BACKEND_ROOT);
console.log("[gabaritoLotes] Armazenamento: DigitalOcean Spaces");

// ─── Helper: resolve objectKey (Spaces) ou arquivo_path (legado disco) ───
// Registros antigos (BD): "uploads/gabaritos/1/xxxx.JPG" → path no disco (legado)
// Registros novos (BD):   "uploads/CEF04_PLAN/gabaritos/1/xxxx.JPG" → objectKey no Spaces
function isSpacesKey(arquivoPath) {
  // Se começa com http, é URL completa do Spaces
  if (arquivoPath && arquivoPath.startsWith("http")) return true;
  return false;
}

function resolveArquivoPath(arquivoPath) {
  if (path.isAbsolute(arquivoPath)) return arquivoPath;
  return path.join(BACKEND_ROOT, arquivoPath);
}

// ─── Helper: obter apelido da escola no BD ─────────────────────────────────
async function getEscolaApelido(escolaId) {
  const [[row]] = await pool.query(
    "SELECT apelido FROM escolas WHERE id = ? LIMIT 1",
    [escolaId]
  );
  return row?.apelido || `escola_${escolaId}`;
}

// ─── Configuração do Multer (memoryStorage → envia para Spaces) ─────────────
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    const allowed = [".jpg", ".jpeg", ".png", ".pdf"];
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.includes(ext));
  },
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB por arquivo
});

// ─── Middleware ────────────────────────────────────────────────────────────────
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ error: "Acesso negado: escola não definida." });
  }
  next();
}

// ─── POST /api/gabarito-lotes/upload ─────────────────────────────────────────
// Recebe N arquivos + avaliacao_id + turma_nome
// Cria o lote + registra cada arquivo
router.post("/upload", verificarEscola, upload.array("files", 100), async (req, res) => {
  const { escola_id } = req.user;
  const userId = req.user.usuario_id || req.user.usuarioId || req.user.id;
  const { avaliacao_id, turma_nome } = req.body;

  if (!avaliacao_id || !turma_nome) {
    return res.status(400).json({ error: "avaliacao_id e turma_nome são obrigatórios." });
  }

  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: "Nenhum arquivo enviado." });
  }

  try {
    // Verificar se avaliação existe e pertence à escola
    const [avRows] = await pool.query(
      "SELECT id, titulo, turno, turmas_ids FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [avaliacao_id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    // Normalizar nome da pasta (ex: '7° ANO H' -> '7º ANO H' oficial da tabela turmas) e resolver turma_id
    const turmaCanonica = await resolverTurmaCanonicaEscola(escola_id, turma_nome, avRows[0]);
    const turmaNomeCanonico = turmaCanonica?.nome || turma_nome.trim().replace(/°/g, "º");
    const turmaIdCanonico = turmaCanonica?.id || null;

    // Criar ou atualizar o lote (UPSERT)
    const [loteResult] = await pool.query(
      `INSERT INTO gabarito_lotes (avaliacao_id, escola_id, turma_nome, turma_id, total_arquivos, criado_por)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         turma_id = COALESCE(VALUES(turma_id), turma_id),
         total_arquivos = total_arquivos + VALUES(total_arquivos),
         updated_at = CURRENT_TIMESTAMP`,
      [avaliacao_id, escola_id, turmaNomeCanonico, turmaIdCanonico, req.files.length, userId]
    );
    const loteId = loteResult.insertId || loteResult.insertId;

    // Se foi UPSERT (update), precisamos pegar o ID existente
    let finalLoteId = loteId;
    if (!finalLoteId || finalLoteId === 0) {
      const [existing] = await pool.query(
        `SELECT id FROM gabarito_lotes WHERE avaliacao_id = ? AND turma_nome = ? AND escola_id = ?`,
        [avaliacao_id, turmaNomeCanonico, escola_id]
      );
      finalLoteId = existing[0]?.id;
    }

    // Registrar cada arquivo — upload para DigitalOcean Spaces
    // Se um arquivo PDF multipágina for enviado (ex: scanner ADF da secretaria gerou 1 PDF com toda a turma),
    // desmembra automaticamente cada página em um registro individual de gabarito_arquivos!
    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
    const escolaApelido = await getEscolaApelido(escola_id);
    const arquivos = [];
    for (const file of req.files) {
      const ext = path.extname(file.originalname);
      const extLower = ext.toLowerCase();
      const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, "_");

      // Verificar se é PDF multipágina para desmembrar
      if (extLower === ".pdf" && file.buffer?.subarray(0, 5).toString() === "%PDF-") {
        try {
          const formSplit = new FormData();
          formSplit.append("file", file.buffer, { filename: file.originalname });
          const splitResp = await fetch(`${OMR_URL}/split-pdf`, {
            method: "POST",
            body: formSplit,
            headers: formSplit.getHeaders(),
            signal: AbortSignal.timeout(45000),
          });
          if (splitResp.ok) {
            const splitJson = await splitResp.json();
            if (splitJson?.pageCount > 1 && Array.isArray(splitJson.pages) && splitJson.pages.length > 1) {
              console.log(`[upload] PDF multipágina "${file.originalname}" desmembrado em ${splitJson.pages.length} folhas individuais`);
              for (let pIdx = 0; pIdx < splitJson.pages.length; pIdx++) {
                const pageBuffer = Buffer.from(splitJson.pages[pIdx], "base64");
                const padNum = String(pIdx + 1).padStart(2, "0");
                const pageOrigName = `${path.basename(file.originalname, ext)}_pag${padNum}.jpg`;
                const pageFilename = `${Date.now()}_${base}_pag${padNum}.jpg`;
                const pageObjectKey = `uploads/${escolaApelido}/gabaritos/${finalLoteId}/${pageFilename}`;

                const uploadedPage = await uploadFileBufferToSpaces({
                  buffer: pageBuffer,
                  contentType: "image/jpeg",
                  objectKey: pageObjectKey,
                });

                const [arqResultPage] = await pool.query(
                  `INSERT INTO gabarito_arquivos (lote_id, escola_id, arquivo_nome, arquivo_path, turma_id)
                   VALUES (?, ?, ?, ?, ?)`,
                  [finalLoteId, escola_id, pageOrigName, pageObjectKey, turmaIdCanonico]
                );
                arquivos.push({
                  id: arqResultPage.insertId,
                  arquivo_nome: pageOrigName,
                  arquivo_path: pageObjectKey,
                  spaces_url: uploadedPage.publicUrl,
                  status: "pendente",
                });
              }
              continue; // já processou todas as páginas deste PDF
            }
          }
        } catch (splitErr) {
          console.warn(`[upload] Aviso ao checar PDF multipágina (${file.originalname}):`, splitErr.message);
        }
      }

      const filename = `${Date.now()}_${base}${ext}`;
      const objectKey = `uploads/${escolaApelido}/gabaritos/${finalLoteId}/${filename}`;

      // Detectar MIME type
      const mimeMap = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".pdf": "application/pdf" };
      const contentType = mimeMap[extLower] || "application/octet-stream";

      // Upload para Spaces
      const uploaded = await uploadFileBufferToSpaces({
        buffer: file.buffer,
        contentType,
        objectKey,
      });

      const [arqResult] = await pool.query(
        `INSERT INTO gabarito_arquivos (lote_id, escola_id, arquivo_nome, arquivo_path, turma_id)
         VALUES (?, ?, ?, ?, ?)`,
        [finalLoteId, escola_id, file.originalname, objectKey, turmaIdCanonico]
      );
      arquivos.push({
        id: arqResult.insertId,
        arquivo_nome: file.originalname,
        arquivo_path: objectKey,
        spaces_url: uploaded.publicUrl,
        status: "pendente",
      });
    }

    await sincronizarStatusLote(pool, finalLoteId);

    res.status(201).json({
      success: true,
      lote_id: finalLoteId,
      turma_nome: turma_nome.trim(),
      total_arquivos: arquivos.length,
      arquivos,
    });
  } catch (err) {
    console.error("Erro ao criar lote:", err);
    res.status(500).json({ error: "Erro ao processar upload." });
  }
});

/**
 * Extrai chave compacta (série + letra) de um nome de turma ou nome de pasta (ex: "3º A BLOCO 1" -> "3A", "2ª SÉRIE B" -> "2B").
 */
function extrairAssinaturaSerieLetra(str) {
  const norm = normalizarTextoSimples(str);
  if (!norm) return null;
  // Ignorar "1 DIA", "2 DIA", "3 DIA", "BLOCO 1", "BLOCO 2", "BIMESTRE"
  const limpo = norm
    .replace(/\b\d+\s*DIA\b/g, " ")
    .replace(/\bBLOCO\s*\d+\b/g, " ")
    .replace(/\b\d+\s*BIMESTRE\b/g, " ")
    .replace(/\b202\d\b/g, " ")
    .trim();
  const m = limpo.match(/\b([1-9])\s*(?:ANO|SERIE|EM|EF)?\s*([A-Z])\b/);
  if (m) return `${m[1]}${m[2]}`;
  const mCompact = limpo.match(/\b([1-9])([A-Z])\b/);
  return mCompact ? `${mCompact[1]}${mCompact[2]}` : null;
}

function detectarTurnoNoTexto(str) {
  const norm = normalizarTextoSimples(str);
  if (norm.includes("MATUTINO")) return "MATUTINO";
  if (norm.includes("VESPERTINO")) return "VESPERTINO";
  if (norm.includes("NOTURNO")) return "NOTURNO";
  if (norm.includes("INTEGRAL")) return "INTEGRAL";
  return null;
}

/**
 * Resolve TODOS os alunos ativos elegíveis para um lote (sem usar LIMIT 1 em turmas!),
 * tratando integralmente:
 *   1) Escolas semestrais / múltiplos turnos como o POMPS (onde existem turmas homônimas no 1º/2º semestre e turnos);
 *   2) Pastas de upload com nome livre (ex: "3A MATUTINO", "SCAN_BLOCO2"), recorrendo às turmas vinculadas da avaliação
 *      ou aos alunos ativos da escola quando necessário.
 */
async function carregarAlunosTurmaDoLote(turmaNome, escolaId, opts = {}) {
  const { turmaIdLote = null, avaliacaoId = null, fallbackEscola = false } = opts;
  try {
    let avMeta = null;
    if (avaliacaoId) {
      const [[avRow]] = await pool.query(
        "SELECT titulo, turno, turmas_ids FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ? LIMIT 1",
        [avaliacaoId, escolaId]
      );
      avMeta = avRow || null;
    }

    const turnoHint =
      detectarTurnoNoTexto(turmaNome) ||
      detectarTurnoNoTexto(avMeta?.turno) ||
      detectarTurnoNoTexto(avMeta?.titulo);

    const [todasTurmas] = await pool.query(
      "SELECT id, nome, turno, ano FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
      [escolaId]
    );

    const idsCandidatos = new Set();
    if (turmaIdLote) idsCandidatos.add(Number(turmaIdLote));

    if (turmaNome && todasTurmas.length > 0) {
      const alvoNorm = normalizarTextoSimples(turmaNome);
      const alvoSig = extrairAssinaturaSerieLetra(turmaNome);

      // 1) Igualdade exata ou substring normalizada (NUNCA LIMIT 1 -> inclui 1º e 2º semestre!)
      let matches = todasTurmas.filter((t) => {
        const tn = normalizarTextoSimples(t.nome);
        return tn === alvoNorm || (alvoNorm.length >= 3 && (tn.includes(alvoNorm) || alvoNorm.includes(tn)));
      });

      // 2) Match por assinatura Série+Letra (ex: pasta "3º A BLOCO 1" <-> turma "3ª SÉRIE A")
      if (matches.length === 0 && alvoSig) {
        matches = todasTurmas.filter((t) => extrairAssinaturaSerieLetra(t.nome) === alvoSig);
      }

      // Se há indicação explícita de turno e mais de 1 turma casou, prioriza o turno correspondente (se houver match)
      if (turnoHint && matches.length > 1) {
        const matchesTurno = matches.filter(
          (t) => detectarTurnoNoTexto(t.turno) === turnoHint || detectarTurnoNoTexto(t.nome) === turnoHint
        );
        if (matchesTurno.length > 0) matches = matchesTurno;
      }

      for (const m of matches) idsCandidatos.add(Number(m.id));
    }

    // Consultar alunos ativos nas turmas candidatas
    if (idsCandidatos.size > 0) {
      const [alunosTurma] = await pool.query(
        `SELECT a.id, a.estudante, a.codigo, a.turma_id, t.nome AS turma_nome
         FROM alunos a
         LEFT JOIN turmas t ON t.id = a.turma_id
         WHERE a.escola_id = ? AND a.status = 'ativo' AND a.turma_id IN (?)
         ORDER BY a.estudante ASC`,
        [escolaId, [...idsCandidatos]]
      );
      if (alunosTurma.length > 0) return alunosTurma;
    }

    // Fallback 1: turmas vinculadas à avaliação (avaliacao.turmas_ids)
    const avTurmasIds = safeJson(avMeta?.turmas_ids);
    if (Array.isArray(avTurmasIds) && avTurmasIds.length > 0) {
      const [alunosAv] = await pool.query(
        `SELECT a.id, a.estudante, a.codigo, a.turma_id, t.nome AS turma_nome
         FROM alunos a
         LEFT JOIN turmas t ON t.id = a.turma_id
         WHERE a.escola_id = ? AND a.status = 'ativo' AND a.turma_id IN (?)
         ORDER BY a.estudante ASC`,
        [escolaId, avTurmasIds.map(Number).filter(Boolean)]
      );
      if (alunosAv.length > 0) return alunosAv;
    }

    // Fallback 2 (usado no modal "Vincular aluno" ou quando nome da pasta era genérico): alunos ativos do turno ou escola
    if (fallbackEscola) {
      if (turnoHint && todasTurmas.length > 0) {
        const idsTurno = todasTurmas
          .filter((t) => detectarTurnoNoTexto(t.turno) === turnoHint)
          .map((t) => Number(t.id));
        if (idsTurno.length > 0) {
          const [alunosTurno] = await pool.query(
            `SELECT a.id, a.estudante, a.codigo, a.turma_id, t.nome AS turma_nome
             FROM alunos a
             LEFT JOIN turmas t ON t.id = a.turma_id
             WHERE a.escola_id = ? AND a.status = 'ativo' AND a.turma_id IN (?)
             ORDER BY a.estudante ASC`,
            [escolaId, idsTurno]
          );
          if (alunosTurno.length > 0) return alunosTurno;
        }
      }
      const [alunosEsc] = await pool.query(
        `SELECT a.id, a.estudante, a.codigo, a.turma_id, t.nome AS turma_nome
         FROM alunos a
         LEFT JOIN turmas t ON t.id = a.turma_id
         WHERE a.escola_id = ? AND a.status = 'ativo'
         ORDER BY a.estudante ASC`,
        [escolaId]
      );
      return alunosEsc || [];
    }

    return [];
  } catch (err) {
    console.warn("[carregarAlunosTurmaDoLote] Aviso:", err?.message);
    return [];
  }
}

/**
 * Processa uma lista de arquivos do lote em paralelo controlado (concorrência = 2, casando com os 2 workers isolados do educa-omr)
 * usando o Passe Único OMR v4.2 e contingência automática via Azure OCR no cabeçalho.
 */
async function processarArquivosLoteOMR({ loteId, escolaId, arquivos, omrUrl }) {
  const [[loteMeta]] = await pool.query(
    `SELECT avaliacao_id, turma_id, turma_nome FROM gabarito_lotes WHERE id = ? AND escola_id = ?`,
    [loteId, escolaId]
  );
  const loteAvaliacaoId = loteMeta?.avaliacao_id || null;
  const hints = await carregarHintsAvaliacaoOMR(loteAvaliacaoId, escolaId);
  const alunosTurma = await carregarAlunosTurmaDoLote(loteMeta?.turma_nome, escolaId, {
    turmaIdLote: loteMeta?.turma_id,
    avaliacaoId: loteAvaliacaoId,
  });
  const temAzureOcr = Boolean(process.env.AZURE_CV_ENDPOINT && process.env.AZURE_CV_KEY);

  const resultados = await runWithConcurrency(arquivos, 2, async (arq) => {
    try {
      if (!arq.arquivo_path || String(arq.arquivo_path).trim() === "") {
        return { id: arq.id, status: arq.status || "pendente", ignorado_placeholder: true };
      }
      let fileBuffer;
      try {
        if (isSpacesKey(arq.arquivo_path) || arq.arquivo_path.match(/^uploads\/[A-Z]/)) {
          const downloaded = await downloadBufferFromSpaces(arq.arquivo_path);
          fileBuffer = downloaded.buffer;
        } else {
          const filePath = resolveArquivoPath(arq.arquivo_path);
          if (!fs.existsSync(filePath)) {
            await pool.query(`UPDATE gabarito_arquivos SET status = 'erro' WHERE id = ?`, [arq.id]);
            return { id: arq.id, status: "erro", error: `Arquivo não encontrado: ${arq.arquivo_path}` };
          }
          fileBuffer = fs.readFileSync(filePath);
        }
      } catch (dlErr) {
        await pool.query(`UPDATE gabarito_arquivos SET status = 'erro' WHERE id = ?`, [arq.id]);
        return { id: arq.id, status: "erro", error: `Erro ao obter arquivo: ${dlErr.message}` };
      }

      const jaVinculadoManualmente = temAlunoIdentificadoValido(arq.codigo_aluno, arq.nome_aluno);
      let bolhasData = null;
      let omrFalhou = null;

      try {
        // Passe Único OMR v4.3 (pula QR se o aluno já foi vinculado manualmente -> lê bolhas em ~0.5s!)
        bolhasData = await executarAnaliseOMRUnificada({
          fileBuffer,
          filename: arq.arquivo_nome,
          hints,
          omrUrl,
          returnAligned: temAzureOcr && !jaVinculadoManualmente,
          includeDebug: false,
          skipQr: jaVinculadoManualmente,
        });
      } catch (omrErr) {
        omrFalhou = omrErr;
        console.warn(`[processar-qr] Aviso OMR arq ${arq.id}:`, omrErr.message);
      }

      const qrData = bolhasData?.qrData || null;
      let codigoAluno = jaVinculadoManualmente
        ? String(arq.codigo_aluno).trim()
        : (qrData?.c ? String(qrData.c).trim() : (arq.codigo_aluno || null));
      let nomeAluno = jaVinculadoManualmente ? arq.nome_aluno : (arq.nome_aluno || null);
      let turmaId = qrData?.t || arq.turma_id || null;
      let metodoIdent = jaVinculadoManualmente
        ? "vinculo_manual"
        : (qrData?.c ? `qr_${bolhasData?.qrSource || "omr_v4"}`.slice(0, 40) : null);

      if (codigoAluno && (!nomeAluno || pareceNomeArquivoServidor(nomeAluno))) {
        const hitMem = alunosTurma.find((a) => String(a.codigo) === codigoAluno);
        if (hitMem) {
          nomeAluno = hitMem.estudante;
          if (!turmaId) turmaId = hitMem.turma_id;
        } else {
          const [alunoRows] = await pool.query(
            "SELECT estudante, turma_id FROM alunos WHERE codigo = ? AND escola_id = ? LIMIT 1",
            [codigoAluno, escolaId]
          );
          if (alunoRows.length > 0) {
            nomeAluno = alunoRows[0].estudante;
            if (!turmaId) turmaId = alunoRows[0].turma_id;
          }
        }
      }

      // Contingência Tier 2: QR rasgado/riscado pela impressora -> OCR do cabeçalho (roda mesmo se OMR falhou!)
      if (!temAlunoIdentificadoValido(codigoAluno, nomeAluno) && temAzureOcr) {
        const ocrHit = await identificarAlunoViaOCRFallback({
          rawBuffer: fileBuffer,
          alignedJpgBase64: bolhasData?.alignedJpgBase64 || null,
          alunosTurma,
          escolaId,
        });
        if (ocrHit) {
          codigoAluno = ocrHit.codigo_aluno;
          nomeAluno = ocrHit.nome_aluno;
          turmaId = ocrHit.turma_id || turmaId;
          metodoIdent = ocrHit.metodo;
          console.log(`[processar-qr] arq ${arq.id}: aluno recuperado via contingência ${ocrHit.metodo} -> ${nomeAluno} (${codigoAluno})`);
        }
      }

      const alunoValidoFinal = temAlunoIdentificadoValido(codigoAluno, nomeAluno);

      // Se OMR falhou completamente E nem vínculo manual nem OCR identificaram o aluno, aí sim registra erro
      if (omrFalhou && !alunoValidoFinal) {
        await pool.query(`UPDATE gabarito_arquivos SET status = 'erro' WHERE id = ?`, [arq.id]);
        return { id: arq.id, status: "erro", error: omrFalhou.message };
      }

      if (!metodoIdent) {
        metodoIdent = "sem_qr_v4";
      }

      const avisosJson = Array.isArray(bolhasData?.avisos) ? JSON.stringify(bolhasData.avisos) : null;
      const confiancaVal = bolhasData?.confianca != null ? Number(bolhasData.confianca) : null;
      const respostasJson = Array.isArray(bolhasData?.respostas) ? JSON.stringify(bolhasData.respostas) : null;
      const novoStatus = arq.status === "corrigido" ? "corrigido" : "identificado";

      // Se havia placeholder nominal pendente (gerado pelo EDUCA-SCAN) para o mesmo aluno neste lote, remove-o para evitar duplicidade
      if (alunoValidoFinal) {
        await pool.query(
          `DELETE FROM gabarito_arquivos
           WHERE lote_id = ? AND codigo_aluno = ? AND id != ?
             AND status = 'pendente' AND (arquivo_path IS NULL OR arquivo_path = '')`,
          [loteId, codigoAluno, arq.id]
        ).catch(() => {});
      }

      try {
        await pool.query(
          `UPDATE gabarito_arquivos SET
            status = ?,
            codigo_aluno = ?,
            nome_aluno = ?,
            turma_id = ?,
            qr_data = COALESCE(?, qr_data),
            respostas_aluno = COALESCE(?, respostas_aluno),
            avisos_omr = COALESCE(?, avisos_omr),
            confianca_omr = COALESCE(?, confianca_omr),
            metodo_identificacao = ?
          WHERE id = ?`,
          [
            novoStatus,
            codigoAluno,
            nomeAluno,
            turmaId,
            qrData ? JSON.stringify(qrData) : null,
            respostasJson,
            avisosJson,
            confiancaVal,
            metodoIdent,
            arq.id,
          ]
        );
      } catch (uErr) {
        if (uErr.code === "ER_BAD_FIELD_ERROR") {
          await pool.query(
            `UPDATE gabarito_arquivos SET
              status = ?, codigo_aluno = ?, nome_aluno = ?, turma_id = ?,
              qr_data = COALESCE(?, qr_data), respostas_aluno = COALESCE(?, respostas_aluno)
            WHERE id = ?`,
            [
              novoStatus,
              codigoAluno,
              nomeAluno,
              turmaId,
              qrData ? JSON.stringify(qrData) : null,
              respostasJson,
              arq.id,
            ]
          );
        } else {
          throw uErr;
        }
      }

      return {
        id: arq.id,
        status: novoStatus,
        identificado_com_aluno: alunoValidoFinal,
        metodo_identificacao: metodoIdent,
        codigo_aluno: codigoAluno,
        nome_aluno: nomeAluno,
        confianca_omr: confiancaVal,
        avisos_omr: bolhasData?.avisos || [],
        respostas: bolhasData?.respostas || null,
      };
    } catch (innerErr) {
      console.error(`Erro processando arquivo ${arq.id}:`, innerErr.message);
      await pool.query(`UPDATE gabarito_arquivos SET status = 'erro' WHERE id = ?`, [arq.id]);
      return { id: arq.id, status: "erro", error: innerErr.message };
    }
  });

  await sincronizarStatusLote(pool, loteId);
  return resultados;
}

// ─── POST /api/gabarito-lotes/:id/processar-qr ──────────────────────────────
// Lê QR Code + Bolhas em Passe Único paralelo (4x) via OMR v4.0 (+ fallback OCR)
router.post("/:id/processar-qr", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    // Inclui também arquivos que ficaram em 'erro' por oscilação/timeout anterior do OMR
    const [arquivos] = await pool.query(
      `SELECT id, arquivo_path, arquivo_nome, codigo_aluno, nome_aluno, turma_id, status
       FROM gabarito_arquivos
       WHERE lote_id = ? AND escola_id = ? AND status IN ('pendente', 'erro')
         AND arquivo_path IS NOT NULL AND arquivo_path != ''`,
      [loteId, escola_id]
    );

    if (arquivos.length === 0) {
      return res.json({ processados: 0, message: "Todos os arquivos já foram processados." });
    }

    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
    try {
      await verificarSaudeOMR(OMR_URL, 6000);
    } catch (omrErr) {
      console.error(`[processar-qr] OMR indisponível em ${OMR_URL}:`, omrErr.code || omrErr.message);
      return res.status(503).json({
        error: "Serviço de correção OMR indisponível. O serviço Python (educa-omr) não está respondendo.",
        detail: `OMR_URL=${OMR_URL}, erro=${omrErr.code || omrErr.message}`,
      });
    }

    const resultados = await processarArquivosLoteOMR({
      loteId,
      escolaId: escola_id,
      arquivos,
      omrUrl: OMR_URL,
    });

    const comAluno = resultados.filter((r) => r.identificado_com_aluno).length;
    const semAluno = resultados.filter((r) => r.status !== "erro" && !r.identificado_com_aluno).length;
    const viaOcr = resultados.filter((r) => String(r.metodo_identificacao || "").startsWith("ocr_")).length;

    res.json({
      processados: resultados.length,
      identificados: comAluno,
      sem_identificacao: semAluno,
      recuperados_ocr: viaOcr,
      erros: resultados.filter((r) => r.status === "erro").length,
      resultados,
    });
  } catch (err) {
    console.error("Erro ao processar QR do lote:", err);
    res.status(500).json({ error: "Erro ao processar arquivos." });
  }
});

// ─── POST /api/gabarito-lotes/:id/reprocessar-omr ───────────────────────────
// Reprocessa leitura óptica (OMR v4.0 + OCR) em arquivos sem aluno identificado,
// com erro anterior ou ainda não corrigidos (ideal para recuperar lotes já enviados!).
router.post("/:id/reprocessar-omr", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;
  const { modo = "nao_identificados" } = req.body || {};

  try {
    const filtroSql = modo === "todos_nao_corrigidos"
      ? `status NOT IN ('corrigido', 'anulado', 'ausente')`
      : `(status IN ('pendente', 'erro') OR (status NOT IN ('anulado', 'ausente') AND (codigo_aluno IS NULL OR codigo_aluno = '')))`;

    const [arquivos] = await pool.query(
      `SELECT id, arquivo_path, arquivo_nome, codigo_aluno, nome_aluno, turma_id, status
       FROM gabarito_arquivos
       WHERE lote_id = ? AND escola_id = ?
         AND arquivo_path IS NOT NULL AND arquivo_path != ''
         AND ${filtroSql}`,
      [loteId, escola_id]
    );

    if (arquivos.length === 0) {
      return res.json({
        processados: 0,
        identificados: 0,
        sem_identificacao: 0,
        erros: 0,
        message: "Nenhum arquivo elegível para reprocessamento neste lote.",
      });
    }

    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
    try {
      await verificarSaudeOMR(OMR_URL, 6000);
    } catch (omrErr) {
      return res.status(503).json({
        error: "Serviço de correção OMR indisponível no momento.",
        detail: omrErr.code || omrErr.message,
      });
    }

    const resultados = await processarArquivosLoteOMR({
      loteId,
      escolaId: escola_id,
      arquivos,
      omrUrl: OMR_URL,
    });

    const comAluno = resultados.filter((r) => r.identificado_com_aluno).length;
    const semAluno = resultados.filter((r) => r.status !== "erro" && !r.identificado_com_aluno).length;
    const viaOcr = resultados.filter((r) => String(r.metodo_identificacao || "").startsWith("ocr_")).length;

    res.json({
      ok: true,
      processados: resultados.length,
      identificados: comAluno,
      sem_identificacao: semAluno,
      recuperados_ocr: viaOcr,
      erros: resultados.filter((r) => r.status === "erro").length,
      resultados,
    });
  } catch (err) {
    console.error("Erro ao reprocessar OMR do lote:", err);
    res.status(500).json({ error: "Erro ao reprocessar arquivos do lote." });
  }
});

// ─── PUT /api/gabarito-lotes/:id/vincular-professor ──────────────────────────
// Vincula ou TROCA o corretor (professor ou gestor/coordenador) do lote (turma).
// Grava de forma desambiguada `professor_id` + `corretor_usuario_id` na mesma escola,
// preservando todas as correções parciais já realizadas caso o professor anterior tenha se afastado.
router.put("/:id/vincular-professor", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;
  const { professor_id, usuario_id, assumir_eu } = req.body || {};

  if (!assumir_eu && !professor_id && !usuario_id) {
    return res.status(400).json({ error: "Informe professor_id, usuario_id ou assumir_eu." });
  }

  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);

    // Verificar se o lote existe e se a avaliação vinculada já teve notas importadas
    const [[loteRow]] = await pool.query(
      `SELECT l.id, l.turma_nome, l.professor_id, l.corretor_usuario_id, l.liberado_correcao,
              a.status AS avaliacao_status, a.id AS avaliacao_id
       FROM gabarito_lotes l
       JOIN gabarito_avaliacoes a ON a.id = l.avaliacao_id
       WHERE l.id = ? AND l.escola_id = ?`,
      [loteId, escola_id]
    );

    if (!loteRow) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    if (loteRow.avaliacao_status === "notas_importadas" && !loteRow.liberado_correcao) {
      return res.status(409).json({
        error: "Não é possível vincular ou trocar o corretor após a importação das notas sem liberar a turma para re-correção.",
        codigo: "NOTAS_JA_IMPORTADAS",
      });
    }

    // Governança Zero-Trust: no primeiro vínculo, exigir todos os alunos identificados.
    // Em TROCA de professor (substituição por afastamento), permite transferir o lote imediatamente
    // (a rota /corrigir continua bloqueando individualmente qualquer folha sem aluno identificado).
    const jaTinhaCorretor = Boolean(loteRow.professor_id || loteRow.corretor_usuario_id);
    const [arqsLote] = await pool.query(
      `SELECT id, status, codigo_aluno, nome_aluno
       FROM gabarito_arquivos
       WHERE lote_id = ? AND escola_id = ? AND status NOT IN ('ausente', 'anulado')`,
      [loteId, escola_id]
    );
    const pendentesVinculo = arqsLote.filter(
      (a) => a.status === "pendente" || a.status === "erro" || !temAlunoIdentificadoValido(a.codigo_aluno, a.nome_aluno)
    );
    if (pendentesVinculo.length > 0 && !jaTinhaCorretor) {
      return res.status(409).json({
        error: `Existem ${pendentesVinculo.length} gabarito(s) sem estudante identificado nesta turma. Identifique todos os alunos antes de vincular o professor.`,
        codigo: "ALUNOS_NAO_IDENTIFICADOS",
        pendentes: pendentesVinculo.length,
      });
    }

    let finalProfessorId = null;
    let finalCorretorUsuarioId = null;
    let nome = "";
    let perfilCorretor = "professor";

    if (assumir_eu) {
      if (!ident.usuarioId) {
        return res.status(400).json({ error: "Não foi possível identificar sua conta de usuário atual." });
      }
      finalCorretorUsuarioId = Number(ident.usuarioId);
      finalProfessorId = ident.professorIds?.[0] ? Number(ident.professorIds[0]) : Number(ident.usuarioId);
      nome = ident.nome || "Corretor";
      perfilCorretor = ident.perfil || "gestao";
    } else {
      const candProfId = professor_id ? Number(professor_id) : null;
      const candUserId = usuario_id ? Number(usuario_id) : null;

      // 1) Se enviou usuario_id explícito SEM professor_id (ex.: coordenador/diretor/supervisor)
      let userRowExplicit = null;
      if (candUserId) {
        const [uRows] = await pool.query(
          "SELECT id, nome, cpf, perfil FROM usuarios WHERE id = ? AND escola_id = ? LIMIT 1",
          [candUserId, escola_id]
        );
        userRowExplicit = uRows?.[0] || null;
      }

      // 2) Tentar localizar registro em `professores` da MESMA escola
      let profRow = null;
      if (candProfId) {
        const [pRows] = await pool.query(
          "SELECT id, nome, cpf FROM professores WHERE id = ? AND escola_id = ? LIMIT 1",
          [candProfId, escola_id]
        );
        profRow = pRows?.[0] || null;
      }

      if (profRow && (!userRowExplicit || !candUserId || candProfId !== candUserId)) {
        finalProfessorId = Number(profRow.id);
        nome = profRow.nome;
        perfilCorretor = userRowExplicit?.perfil || "professor";

        if (userRowExplicit && limparCpf(userRowExplicit.cpf) === limparCpf(profRow.cpf)) {
          finalCorretorUsuarioId = Number(userRowExplicit.id);
        } else {
          const cpfProf = limparCpf(profRow.cpf);
          if (cpfProf) {
            const [uMatch] = await pool.query(
              `SELECT id FROM usuarios
                WHERE escola_id = ?
                  AND REPLACE(REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
                ORDER BY ativo DESC, (perfil = 'professor') DESC, id ASC
                LIMIT 1`,
              [escola_id, cpfProf]
            );
            finalCorretorUsuarioId = uMatch?.[0]?.id ? Number(uMatch[0].id) : null;
          }
        }
      } else {
        // 3) Tratar como usuário da escola (coordenador, diretor, vice, supervisor, apoio, etc.)
        const targetUserId = candUserId || candProfId;
        const [uRows] = userRowExplicit
          ? [[userRowExplicit]]
          : await pool.query(
              "SELECT id, nome, cpf, perfil FROM usuarios WHERE id = ? AND escola_id = ? LIMIT 1",
              [targetUserId, escola_id]
            );
        const uRow = uRows?.[0];
        if (!uRow) {
          return res.status(404).json({ error: "Corretor selecionado não encontrado nesta escola." });
        }

        finalCorretorUsuarioId = Number(uRow.id);
        nome = uRow.nome;
        perfilCorretor = uRow.perfil || "gestao";

        const cpfUser = limparCpf(uRow.cpf);
        if (cpfUser) {
          const [pMatch] = await pool.query(
            `SELECT id, nome FROM professores
              WHERE escola_id = ?
                AND REPLACE(REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
              ORDER BY (status = 'ativo') DESC, id ASC
              LIMIT 1`,
            [escola_id, cpfUser]
          );
          // Só usa pMatch.id se o registro em professores for da mesma pessoa (evita CPF trocado entre servidores)
          if (pMatch?.[0]?.id && (!pMatch[0].nome || pMatch[0].nome.trim().toUpperCase() === uRow.nome.trim().toUpperCase())) {
            finalProfessorId = Number(pMatch[0].id);
          }
        }
        if (!finalProfessorId) {
          finalProfessorId = Number(uRow.id);
        }
      }
    }

    const [result] = await pool.query(
      `UPDATE gabarito_lotes
          SET professor_id = ?,
              corretor_usuario_id = ?,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND escola_id = ?`,
      [finalProfessorId, finalCorretorUsuarioId, loteId, escola_id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    const vinculadoAMim = loteVinculadoAoUsuario(
      {
        professor_id: finalProfessorId,
        corretor_usuario_id: finalCorretorUsuarioId,
        prof_table_id: finalProfessorId !== finalCorretorUsuarioId ? finalProfessorId : null,
      },
      ident
    );

    res.json({
      ok: true,
      professor_id: finalProfessorId,
      corretor_usuario_id: finalCorretorUsuarioId,
      professor_nome: nome,
      professor_perfil: perfilCorretor,
      vinculado_a_mim: vinculadoAMim,
      avisos_pendentes: pendentesVinculo.length,
    });
  } catch (err) {
    console.error("Erro ao vincular professor:", err);
    res.status(500).json({ error: "Erro ao vincular professor." });
  }
});

// ─── GET /api/gabarito-lotes/meu-lote?avaliacao_id=X ────────────────────────
// Professor consulta o lote da SUA turma para uma avaliação (para saber se está liberado)
router.get("/meu-lote", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { avaliacao_id, turma_nome } = req.query;

  if (!avaliacao_id) {
    return res.status(400).json({ error: "avaliacao_id é obrigatório." });
  }

  try {
    let sql = `
      SELECT l.id, l.turma_nome, l.status, l.liberado_correcao,
             l.total_arquivos, l.total_corrigidos, l.avaliacao_id
      FROM gabarito_lotes l
      WHERE l.avaliacao_id = ? AND l.escola_id = ?
    `;
    const params = [avaliacao_id, escola_id];

    if (turma_nome) {
      sql += " AND l.turma_nome = ?";
      params.push(turma_nome);
    }

    sql += " ORDER BY l.created_at DESC LIMIT 1";
    const [rows] = await pool.query(sql, params);

    if (rows.length === 0) {
      return res.json({ lote: null, liberado_correcao: false });
    }
    res.json({ lote: rows[0], liberado_correcao: !!rows[0].liberado_correcao });
  } catch (err) {
    console.error("Erro ao buscar meu-lote:", err);
    res.status(500).json({ error: "Erro ao buscar lote." });
  }
});

// ─── POST /api/gabarito-lotes/:id/liberar-correcao ───────────────────────────
// Coordenador/diretor libera uma turma específica para re-correção após importação
router.post("/:id/liberar-correcao", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);
    if (!ident.isGestao) {
      return res.status(403).json({ error: "Apenas coordenação ou direção podem liberar turmas para re-correção." });
    }

    const [[lote]] = await pool.query(
      `SELECT l.id, l.turma_nome, l.avaliacao_id, av.status AS avaliacao_status
       FROM gabarito_lotes l
       JOIN gabarito_avaliacoes av ON av.id = l.avaliacao_id
       WHERE l.id = ? AND l.escola_id = ?`,
      [loteId, escola_id]
    );

    if (!lote) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    if (lote.avaliacao_status !== "notas_importadas") {
      return res.status(409).json({
        error: "A turma só pode ser liberada para re-correção após a importação das notas.",
        avaliacao_status: lote.avaliacao_status,
      });
    }

    await pool.query(
      "UPDATE gabarito_lotes SET liberado_correcao = 1 WHERE id = ? AND escola_id = ?",
      [loteId, escola_id]
    );

    console.log(`[liberar-correcao] Lote #${loteId} (${lote.turma_nome}) liberado por ${ident.perfil}`);
    res.json({ ok: true, lote_id: loteId, turma_nome: lote.turma_nome, liberado_correcao: true });
  } catch (err) {
    console.error("Erro ao liberar turma:", err);
    res.status(500).json({ error: "Erro ao liberar turma para re-correção." });
  }
});

// ─── POST /api/gabarito-lotes/:id/bloquear-correcao ──────────────────────────
// Coordenador/diretor re-bloqueia manualmente uma turma
router.post("/:id/bloquear-correcao", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);
    if (!ident.isGestao) {
      return res.status(403).json({ error: "Apenas coordenação ou direção podem bloquear turmas." });
    }

    const [result] = await pool.query(
      "UPDATE gabarito_lotes SET liberado_correcao = 0 WHERE id = ? AND escola_id = ?",
      [loteId, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    res.json({ ok: true, lote_id: loteId, liberado_correcao: false });
  } catch (err) {
    console.error("Erro ao bloquear turma:", err);
    res.status(500).json({ error: "Erro ao bloquear turma." });
  }
});

// ─── GET /api/gabarito-lotes?avaliacao_id=X ──────────────────────────────────
// Lista todos os lotes de uma avaliação (inclui professor vinculado e flag server-side vinculado_a_mim)
router.get("/", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { avaliacao_id } = req.query;

  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);

    let sql = `
      SELECT l.*,
        l.professor_id,
        l.corretor_usuario_id,
        p.id AS prof_table_id,
        p.cpf AS prof_cpf,
        COALESCE(u_corr.nome, p.nome, u_leg.nome) AS professor_nome,
        COALESCE(
          CASE WHEN p.id IS NOT NULL AND u_corr.id IS NULL THEN 'professor' ELSE NULL END,
          u_corr.perfil,
          u_leg.perfil
        ) AS professor_perfil,
        (SELECT COUNT(*) FROM gabarito_arquivos a WHERE a.lote_id = l.id) as total_arquivos_real,
        (SELECT COUNT(*) FROM gabarito_arquivos a WHERE a.lote_id = l.id AND a.status = 'corrigido') as total_corrigidos_real,
        (SELECT COUNT(*) FROM gabarito_arquivos a WHERE a.lote_id = l.id AND a.status = 'anulado') as total_anulados,
        (SELECT COUNT(*) FROM gabarito_arquivos a WHERE a.lote_id = l.id AND a.status = 'ausente') as total_ausentes,
        (SELECT COUNT(*) FROM gabarito_arquivos a
          WHERE a.lote_id = l.id AND a.status = 'identificado'
            AND a.codigo_aluno IS NOT NULL AND a.codigo_aluno != ''
            AND a.codigo_aluno NOT LIKE 'ARQ_%' AND a.codigo_aluno NOT LIKE 'SCAN_%') as total_identificados,
        (SELECT COUNT(*) FROM gabarito_arquivos a
          WHERE a.lote_id = l.id AND a.status NOT IN ('ausente', 'anulado')
            AND (a.codigo_aluno IS NULL OR a.codigo_aluno = ''
                 OR a.codigo_aluno LIKE 'ARQ_%' OR a.codigo_aluno LIKE 'SCAN_%')) as total_sem_aluno,
        (SELECT COUNT(*) FROM gabarito_arquivos a
          WHERE a.lote_id = l.id AND a.status NOT IN ('ausente', 'anulado')
            AND (a.status IN ('pendente', 'erro')
                 OR a.codigo_aluno IS NULL OR a.codigo_aluno = ''
                 OR a.codigo_aluno LIKE 'ARQ_%' OR a.codigo_aluno LIKE 'SCAN_%')) as total_nao_identificados_reais,
        (SELECT COUNT(*) FROM gabarito_arquivos a WHERE a.lote_id = l.id AND a.status = 'erro') as total_erros,
        (SELECT COUNT(*) FROM gabarito_ajustes_manuais m
         JOIN gabarito_arquivos a2 ON a2.id = m.arquivo_id
         WHERE a2.lote_id = l.id AND m.status = 'pendente') as ajustes_pendentes
      FROM gabarito_lotes l
      LEFT JOIN professores p ON p.id = l.professor_id AND p.escola_id = l.escola_id
      LEFT JOIN usuarios u_corr ON u_corr.id = l.corretor_usuario_id AND u_corr.escola_id = l.escola_id
      LEFT JOIN usuarios u_leg ON p.id IS NULL AND l.corretor_usuario_id IS NULL AND u_leg.id = l.professor_id AND u_leg.escola_id = l.escola_id
      WHERE l.escola_id = ?
    `;
    const params = [escola_id];

    if (avaliacao_id) {
      sql += " AND l.avaliacao_id = ?";
      params.push(avaliacao_id);
    }

    sql += " ORDER BY l.created_at DESC";
    const [rows] = await pool.query(sql, params);

    const enriched = rows.map((r) => {
      const { prof_cpf, ...rest } = r;
      return {
        ...rest,
        vinculado_a_mim: loteVinculadoAoUsuario(r, ident),
        pode_gerenciar_lote: ident.isGestao,
      };
    });

    res.json(enriched);
  } catch (err) {
    console.error("Erro ao listar lotes:", err);
    res.status(500).json({ error: "Erro ao listar lotes." });
  }
});

// ─── GET /api/gabarito-lotes/:id/arquivos ────────────────────────────────────
// Lista todos os arquivos (alunos identificados) de um lote
router.get("/:id/arquivos", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    let arquivos;
    try {
      [arquivos] = await pool.query(
        `SELECT a.id, a.arquivo_nome, a.arquivo_path, a.codigo_aluno, a.nome_aluno,
                a.turma_id, a.status, a.qr_data, a.respostas_aluno, a.acertos, a.nota,
                a.avisos_omr, a.confianca_omr, a.metodo_identificacao,
                a.corrigido_em, a.corrigido_por,
                a.motivo_anulacao, a.anulado_em, a.anulado_por, a.anulado_por_nome, a.anulado_observacao,
                (SELECT COUNT(*) FROM gabarito_ajustes_manuais m WHERE m.arquivo_id = a.id AND m.status = 'pendente') as ajustes_pendentes
         FROM gabarito_arquivos a
         WHERE a.lote_id = ? AND a.escola_id = ?
         ORDER BY a.nome_aluno ASC, a.arquivo_nome ASC`,
        [loteId, escola_id]
      );
    } catch (qErr) {
      if (qErr.code === "ER_BAD_FIELD_ERROR") {
        [arquivos] = await pool.query(
          `SELECT a.id, a.arquivo_nome, a.arquivo_path, a.codigo_aluno, a.nome_aluno,
                  a.turma_id, a.status, a.qr_data, a.respostas_aluno, a.acertos, a.nota,
                  a.corrigido_em, a.corrigido_por,
                  a.motivo_anulacao, a.anulado_em, a.anulado_por, a.anulado_por_nome, a.anulado_observacao,
                  (SELECT COUNT(*) FROM gabarito_ajustes_manuais m WHERE m.arquivo_id = a.id AND m.status = 'pendente') as ajustes_pendentes
           FROM gabarito_arquivos a
           WHERE a.lote_id = ? AND a.escola_id = ?
           ORDER BY a.nome_aluno ASC, a.arquivo_nome ASC`,
          [loteId, escola_id]
        );
      } else {
        throw qErr;
      }
    }

    // Parse JSON
    const parsed = arquivos.map(a => ({
      ...a,
      qr_data: safeJson(a.qr_data),
      respostas_aluno: safeJson(a.respostas_aluno),
      avisos_omr: safeJson(a.avisos_omr) || [],
    }));

    res.json(parsed);
  } catch (err) {
    console.error("Erro ao listar arquivos do lote:", err);
    res.status(500).json({ error: "Erro ao listar arquivos." });
  }
});

// ─── POST /api/gabarito-lotes/arquivos/:id/corrigir ──────────────────────────
// Corrige um arquivo específico (compara com gabarito oficial) e salva resultado
router.post("/arquivos/:id/corrigir", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const userId = req.user.usuario_id || req.user.usuarioId || req.user.id;
  const arquivoId = req.params.id;

  try {
    // Buscar arquivo + dados do lote/avaliação
    const [arqRows] = await pool.query(
      `SELECT a.*, l.avaliacao_id
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [arquivoId, escola_id]
    );
    if (arqRows.length === 0) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    const arq = arqRows[0];
    let respostasAluno = safeJson(arq.respostas_aluno) || [];
    let avisosOmr = safeJson(arq.avisos_omr) || [];
    let confiancaOmr = arq.confianca_omr != null ? Number(arq.confianca_omr) : null;
    const forcarReleitura = Boolean(req.body?.reler_omr);
    // Se a folha veio de lote legado pré-v4.0 (sem metodo_identificacao) e ainda não foi corrigida,
    // atualiza automaticamente a leitura das bolhas com o motor v4.0 ao clicar em Corrigir!
    const precisaAtualizarPreV4 = arq.status !== "corrigido" && !arq.metodo_identificacao;

    if (respostasAluno.length === 0 || forcarReleitura || precisaAtualizarPreV4) {
      let fileBuffer = null;
      try {
        if (isSpacesKey(arq.arquivo_path) || arq.arquivo_path.match(/^uploads\/[A-Z]/)) {
          console.log(`[corrigir] arq ${arquivoId}: baixando do Spaces key="${arq.arquivo_path}"`);
          const downloaded = await downloadBufferFromSpaces(arq.arquivo_path);
          fileBuffer = downloaded.buffer;
        } else {
          const filePath = resolveArquivoPath(arq.arquivo_path);
          if (fs.existsSync(filePath)) {
            fileBuffer = fs.readFileSync(filePath);
          } else if (respostasAluno.length === 0) {
            return res.status(404).json({
              error: "Arquivo não encontrado. Este gabarito foi salvo antes da migração para armazenamento em nuvem e foi perdido no re-deploy. O coordenador precisa re-enviar os gabaritos.",
              detail: `arquivo_path=${arq.arquivo_path}`,
            });
          }
        }
      } catch (dlErr) {
        if (respostasAluno.length === 0) {
          console.error(`[corrigir] Erro ao obter arquivo arq ${arquivoId}:`, dlErr.message);
          return res.status(404).json({
            error: "Erro ao obter arquivo do armazenamento. O coordenador precisa re-enviar os gabaritos.",
            detail: dlErr.message,
          });
        }
      }

      if (fileBuffer) {
        const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
        const jaTemAluno = temAlunoIdentificadoValido(arq.codigo_aluno, arq.nome_aluno);
        const temAzureOcr = Boolean(process.env.AZURE_CV_ENDPOINT && process.env.AZURE_CV_KEY);
        try {
          const hints = await carregarHintsAvaliacaoOMR(arq.avaliacao_id, escola_id);
          const bolhasData = await executarAnaliseOMRUnificada({
            fileBuffer,
            filename: arq.arquivo_nome,
            hints,
            omrUrl: OMR_URL,
            returnAligned: !jaTemAluno && temAzureOcr,
            includeDebug: false,
            skipQr: jaTemAluno,
          });

          if (Array.isArray(bolhasData.respostas) && bolhasData.respostas.length > 0) {
            respostasAluno = bolhasData.respostas;
          }
          avisosOmr = Array.isArray(bolhasData.avisos) ? bolhasData.avisos : [];
          confiancaOmr = bolhasData.confianca != null ? Number(bolhasData.confianca) : null;

          const qrData = bolhasData.qrData || null;
          let codigoAlunoQR = !jaTemAluno && qrData?.c ? String(qrData.c).trim() : null;
          let nomeAlunoQR = null;
          let metodoUsado = arq.metodo_identificacao || "omr_v4_auto";

          if (codigoAlunoQR) {
            const [alunoRows] = await pool.query(
              "SELECT estudante, turma_id FROM alunos WHERE codigo = ? AND escola_id = ? LIMIT 1",
              [codigoAlunoQR, escola_id]
            );
            if (alunoRows.length > 0) {
              nomeAlunoQR = alunoRows[0].estudante;
              if (!arq.turma_id && alunoRows[0].turma_id) arq.turma_id = alunoRows[0].turma_id;
            }
            metodoUsado = `qr_${bolhasData.qrSource || "omr_v4"}`.slice(0, 40);
          } else if (!jaTemAluno && temAzureOcr) {
            const [[lMeta]] = await pool.query(
              "SELECT turma_id, turma_nome FROM gabarito_lotes WHERE id = ? LIMIT 1",
              [arq.lote_id]
            );
            const alunosTurmaCorr = await carregarAlunosTurmaDoLote(lMeta?.turma_nome, escola_id, {
              turmaIdLote: lMeta?.turma_id,
              avaliacaoId: arq.avaliacao_id,
            });
            const ocrHit = await identificarAlunoViaOCRFallback({
              rawBuffer: fileBuffer,
              alignedJpgBase64: bolhasData.alignedJpgBase64 || null,
              alunosTurma: alunosTurmaCorr,
              escolaId: escola_id,
            });
            if (ocrHit) {
              codigoAlunoQR = ocrHit.codigo_aluno;
              nomeAlunoQR = ocrHit.nome_aluno;
              if (!arq.turma_id && ocrHit.turma_id) arq.turma_id = ocrHit.turma_id;
              metodoUsado = ocrHit.metodo;
            }
          }

          try {
            await pool.query(
              `UPDATE gabarito_arquivos SET
                respostas_aluno = ?,
                avisos_omr = ?,
                confianca_omr = ?,
                metodo_identificacao = ?,
                status = CASE WHEN status IN ('pendente', 'erro') THEN 'identificado' ELSE status END,
                codigo_aluno = COALESCE(?, codigo_aluno),
                nome_aluno = COALESCE(?, nome_aluno),
                turma_id = COALESCE(?, turma_id),
                qr_data = COALESCE(?, qr_data)
              WHERE id = ?`,
              [
                JSON.stringify(respostasAluno),
                JSON.stringify(avisosOmr),
                confiancaOmr,
                metodoUsado,
                codigoAlunoQR,
                nomeAlunoQR,
                arq.turma_id || null,
                qrData ? JSON.stringify(qrData) : null,
                arquivoId,
              ]
            );
          } catch (uErr) {
            if (uErr.code === "ER_BAD_FIELD_ERROR") {
              await pool.query(
                `UPDATE gabarito_arquivos SET
                  respostas_aluno = ?,
                  status = CASE WHEN status IN ('pendente', 'erro') THEN 'identificado' ELSE status END,
                  codigo_aluno = COALESCE(?, codigo_aluno),
                  nome_aluno = COALESCE(?, nome_aluno),
                  qr_data = COALESCE(?, qr_data)
                WHERE id = ?`,
                [
                  JSON.stringify(respostasAluno),
                  codigoAlunoQR,
                  nomeAlunoQR,
                  qrData ? JSON.stringify(qrData) : null,
                  arquivoId,
                ]
              );
            } else {
              throw uErr;
            }
          }

          if (codigoAlunoQR) arq.codigo_aluno = codigoAlunoQR;
          if (nomeAlunoQR) arq.nome_aluno = nomeAlunoQR;
        } catch (omrFetchErr) {
          if (respostasAluno.length === 0) {
            console.error(`[corrigir] Erro de comunicação com OMR (${OMR_URL}):`, omrFetchErr.code || omrFetchErr.message);
            return res.status(503).json({
              error: "Erro de comunicação com o serviço OMR. O serviço pode estar offline ou sobrecarregado.",
              detail: omrFetchErr.code || omrFetchErr.message,
            });
          }
          console.warn(`[corrigir] Refresh OMR v4 falhou, mantendo respostas já salvas:`, omrFetchErr.message);
        }
      }
    }

    // Governança Zero-Trust: NUNCA permitir corrigir um gabarito sem aluno identificado!
    // (Preserva apenas leitura somente-exibição caso um registro legado já estivesse 'corrigido' antes desta trava)
    const alunoIdentificadoValido = temAlunoIdentificadoValido(arq.codigo_aluno, arq.nome_aluno);
    if (!alunoIdentificadoValido && (arq.status !== "corrigido" || forcarReleitura)) {
      return res.status(422).json({
        error: "Este gabarito ainda não possui estudante identificado. Solicite à coordenação o vínculo manual do aluno antes de corrigir.",
        codigo: "ALUNO_NAO_IDENTIFICADO",
      });
    }

    // Buscar gabarito oficial da avaliação (inclui questoes_canceladas e formato mista/CE)
    const [avRows] = await pool.query(
      `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [arq.avaliacao_id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const avaliacao         = avRows[0];
    const gabOficial        = safeJson(avaliacao.gabarito_oficial) || [];
    const numQuestoes       = avaliacao.num_questoes || gabOficial.length;
    const notaTotal         = Number(avaliacao.nota_total) || 10;
    const disciplinasConfig = safeJson(avaliacao.disciplinas_config) || [];
    const canceladas        = safeJson(avaliacao.questoes_canceladas) || [];
    const formatoQuestoes   = avaliacao.formato_questoes || "multipla_escolha";
    const questoesCe        = safeJson(avaliacao.questoes_ce);
    const penalidadeCe      = Number(avaliacao.penalidade_ce) ? 1 : 0;

    // ─── Buscar ajustes manuais existentes para este arquivo ─────────────────
    // aprovados  → aplicados no DB (nota oficial)
    // pendentes  → aplicados na exibição ao professor (nota com ajuste pendente)
    const [ajustesRows] = await pool.query(
      `SELECT questao_numero, tipo_ajuste, status
         FROM gabarito_ajustes_manuais
        WHERE arquivo_id = ? AND status IN ('aprovado', 'pendente')`,
      [arquivoId]
    );

    const ajustesAprovados = {};  // questao_numero → tipo_ajuste (só aprovados)
    const ajustesTodos     = {};  // questao_numero → tipo_ajuste (aprovados + pendentes)
    let temAjustePendente  = false;

    for (const aj of ajustesRows) {
      ajustesTodos[aj.questao_numero] = aj.tipo_ajuste;
      if (aj.status === "aprovado") {
        ajustesAprovados[aj.questao_numero] = aj.tipo_ajuste;
      } else {
        temAjustePendente = true;
      }
    }

    // ─── Cálculo OFICIAL (apenas ajustes aprovados) → salvo no banco ─────────
    const calcOficial = calcularCorrecaoGabarito({
      respostasAluno,
      gabaritoOficial: gabOficial,
      numQuestoes,
      notaTotal,
      disciplinasConfig,
      questoesCanceladas: canceladas,
      ajustesMap: ajustesAprovados,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
    });
    const detalhesOficial     = calcOficial.detalhes;
    const acertosOficial      = calcOficial.acertos;
    const notaOficial         = calcOficial.nota;
    const numQuestoesEfetivas = calcOficial.numQuestoesEfetivas;

    // ─── Cálculo DISPLAY (aprovados + pendentes) → retornado ao frontend ──────
    const calcDisplay = calcularCorrecaoGabarito({
      respostasAluno,
      gabaritoOficial: gabOficial,
      numQuestoes,
      notaTotal,
      disciplinasConfig,
      questoesCanceladas: canceladas,
      ajustesMap: ajustesTodos,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
    });
    const detalhes             = calcDisplay.detalhes;
    const acertos              = calcDisplay.acertos;
    const nota                 = calcDisplay.nota;
    const acertosPorDisciplina = calcDisplay.acertosPorDisciplina;

    // Se for apenas consulta somente-leitura de gabarito legado já corrigido sem aluno, não regrava ARQ_* no banco
    if (alunoIdentificadoValido) {
      // Persistir nota OFICIAL (apenas ajustes aprovados) no banco
      await pool.query(
        `UPDATE gabarito_arquivos SET
          status = 'corrigido', acertos = ?, nota = ?,
          corrigido_em = CURRENT_TIMESTAMP, corrigido_por = ?
        WHERE id = ?`,
        [acertosOficial, notaOficial, userId, arquivoId]
      );

      const codigoAluno = String(arq.codigo_aluno).trim();
      const nomeAluno   = arq.nome_aluno;

      // Buscar turma real do aluno (prioridade em lotes agrupados como "7º ANO") ou turma do lote
      const [loteRows] = await pool.query("SELECT turma_nome, turma_id FROM gabarito_lotes WHERE id = ?", [arq.lote_id]);
      let turmaIdResposta = arq.turma_id || loteRows[0]?.turma_id || null;
      let turmaNome = loteRows[0]?.turma_nome || null;
      const [alRows] = await pool.query(
        `SELECT al.turma_id, t.nome AS turma_nome
         FROM alunos al
         LEFT JOIN turmas t ON t.id = al.turma_id
         WHERE al.codigo = ? AND al.escola_id = ?
         LIMIT 1`,
        [codigoAluno, escola_id]
      );
      if (alRows[0]?.turma_id) {
        turmaIdResposta = alRows[0].turma_id;
        if (alRows[0].turma_nome) turmaNome = alRows[0].turma_nome;
      }

      await pool.query(
        `INSERT INTO gabarito_respostas
          (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome,
           respostas_aluno, acertos, total_questoes, nota, acertos_por_disciplina, detalhes, origem)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'omr')
         ON DUPLICATE KEY UPDATE
           nome_aluno = VALUES(nome_aluno),
           turma_id = COALESCE(VALUES(turma_id), turma_id),
           turma_nome = COALESCE(VALUES(turma_nome), turma_nome),
           respostas_aluno = VALUES(respostas_aluno),
           acertos = VALUES(acertos),
           total_questoes = VALUES(total_questoes),
           nota = VALUES(nota),
           acertos_por_disciplina = VALUES(acertos_por_disciplina),
           detalhes = VALUES(detalhes),
           corrigido_em = CURRENT_TIMESTAMP`,
        [
          arq.avaliacao_id, escola_id,
          codigoAluno, nomeAluno,
          turmaIdResposta, turmaNome,
          JSON.stringify(respostasAluno),
          acertosOficial, numQuestoesEfetivas, notaOficial,
          acertosPorDisciplina ? JSON.stringify(acertosPorDisciplina) : null,
          JSON.stringify(detalhesOficial),
        ]
      );

      // Atualizar contadores e status do lote (considera corrigido, anulado e ausente como resolvidos)
      await sincronizarStatusLote(pool, arq.lote_id);
    }

    res.json({
      success: true,
      acertos,                          // com todos os ajustes (para exibição)
      errosPenalizados: calcDisplay.errosPenalizados,
      pontosLiquidos: calcDisplay.pontosLiquidos,
      penalidadeAtiva: calcDisplay.penalidadeAtiva,
      formatoQuestoes,
      totalQuestoes: numQuestoesEfetivas,
      nota,                             // com todos os ajustes (para exibição)
      notaTotal,
      resultado: detalhes,
      acertosPorDisciplina,
      tem_ajuste_pendente: temAjustePendente,  // sinaliza ao frontend que há ajuste aguardando aprovação
      avisos_omr: avisosOmr,
      confianca_omr: confiancaOmr,
      nome_aluno: arq.nome_aluno || null,
      codigo_aluno: arq.codigo_aluno || null,
    });
  } catch (err) {
    console.error("Erro ao corrigir arquivo:", err);
    // Retornar detalhes do erro para facilitar diagnóstico no frontend
    const detail = err?.code || err?.message || "Erro desconhecido";
    res.status(500).json({ error: `Erro ao corrigir: ${detail}` });
  }
});

// ─── GET /api/gabarito-lotes/arquivos/:id/imagem ─────────────────────────────
// Serve a imagem escaneada do gabarito (Spaces ou disco legado)
router.get("/arquivos/:id/imagem", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const arquivoId = req.params.id;

  try {
    const [rows] = await pool.query(
      `SELECT arquivo_path, arquivo_nome FROM gabarito_arquivos WHERE id = ? AND escola_id = ?`,
      [arquivoId, escola_id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    const arquivoPath = rows[0].arquivo_path;

    // ── Novo formato: objectKey no DigitalOcean Spaces ──
    if (isSpacesKey(arquivoPath) || arquivoPath.match(/^uploads\/[A-Z]/)) {
      try {
        console.log(`[imagem] arq ${arquivoId}: baixando do Spaces key="${arquivoPath}"`);
        const downloaded = await downloadBufferFromSpaces(arquivoPath);

        // Detectar content-type
        const ext = (rows[0].arquivo_nome || arquivoPath).split(".").pop().toLowerCase();
        const mimeMap = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", pdf: "application/pdf" };
        const contentType = downloaded.contentType || mimeMap[ext] || "application/octet-stream";

        res.set("Content-Type", contentType);
        res.set("Content-Disposition", `inline; filename="${rows[0].arquivo_nome || "gabarito"}"`);
        res.set("Cache-Control", "public, max-age=3600");
        return res.send(downloaded.buffer);
      } catch (dlErr) {
        console.error(`[imagem] Erro ao baixar do Spaces arq ${arquivoId}:`, dlErr.message);
        return res.status(404).json({ error: "Arquivo não encontrado no armazenamento em nuvem.", detail: dlErr.message });
      }
    }

    // ── Legado: arquivo no disco local ──
    const filePath = resolveArquivoPath(arquivoPath);
    console.log(`[imagem] arq ${arquivoId}: arquivo_path="${arquivoPath}" → resolved="${filePath}" exists=${fs.existsSync(filePath)}`);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: `Arquivo não encontrado no disco. Path: ${filePath}` });
    }

    res.sendFile(filePath);
  } catch (err) {
    console.error("Erro ao servir imagem:", err);
    res.status(500).json({ error: "Erro ao carregar imagem." });
  }
});

// ─── GET /api/gabarito-lotes/:id/alunos-turma ────────────────────────────────
// Lista alunos da turma para vinculação manual (suporta turmas semestrais/homônimas do POMPS e pastas com nome livre)
router.get("/:id/alunos-turma", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    const [loteRows] = await pool.query(
      "SELECT id, avaliacao_id, turma_id, turma_nome FROM gabarito_lotes WHERE id = ? AND escola_id = ?",
      [loteId, escola_id]
    );
    if (loteRows.length === 0) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    const loteRow = loteRows[0];
    const turmaNome = loteRow.turma_nome;

    const alunos = await carregarAlunosTurmaDoLote(turmaNome, escola_id, {
      turmaIdLote: loteRow.turma_id,
      avaliacaoId: loteRow.avaliacao_id,
      fallbackEscola: true,
    });

    res.json({
      alunos: alunos.map((a) => ({
        id: a.id,
        estudante: a.turma_nome && a.turma_nome !== turmaNome ? `${a.estudante} (${a.turma_nome})` : a.estudante,
        estudante_puro: a.estudante,
        codigo: a.codigo,
        turma_id: a.turma_id,
        turma_nome: a.turma_nome || turmaNome,
      })),
      turma_nome: turmaNome,
      turma_id: alunos[0]?.turma_id || loteRow.turma_id || null,
    });
  } catch (err) {
    console.error("Erro ao listar alunos da turma:", err);
    res.status(500).json({ error: "Erro ao buscar alunos." });
  }
});

// ─── PUT /api/gabarito-lotes/arquivos/:id/vincular-aluno ─────────────────────
// Vincula manualmente um aluno a um gabarito (quando QR Code falha)
router.put("/arquivos/:id/vincular-aluno", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const arquivoId = req.params.id;
  const { codigo_aluno, nome_aluno } = req.body;

  if (!codigo_aluno || !nome_aluno) {
    return res.status(400).json({ error: "codigo_aluno e nome_aluno são obrigatórios." });
  }

  try {
    // Buscar o arquivo + dados do lote
    const [arqRows] = await pool.query(
      `SELECT a.id, a.codigo_aluno AS old_codigo, a.nome_aluno AS old_nome, a.lote_id, a.status, a.turma_id,
              l.avaliacao_id, l.turma_id AS lote_turma_id, l.turma_nome AS lote_turma_nome
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [arquivoId, escola_id]
    );
    if (arqRows.length === 0) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    const arq = arqRows[0];

    // Resolver turma_id e turma_nome reais do aluno (prioridade essencial em pastas agrupadas como "7º ANO")
    const hoje = new Date();
    const anoLetivo = hoje.getMonth() + 1 <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
    const [matRows] = await pool.query(
      `SELECT COALESCE(m.turma_id, al.turma_id) AS turma_id, t.nome AS turma_nome
       FROM alunos al
       LEFT JOIN matriculas m ON m.aluno_id = al.id AND m.ano_letivo = ? AND m.status = 'ativo'
       LEFT JOIN turmas t ON t.id = COALESCE(m.turma_id, al.turma_id)
       WHERE al.codigo = ? AND al.escola_id = ?
       LIMIT 1`,
      [anoLetivo, codigo_aluno, escola_id]
    );
    const turmaIdResolvido = matRows[0]?.turma_id || arq.lote_turma_id || arq.turma_id || null;
    const turmaNomeResolvido = matRows[0]?.turma_nome || arq.lote_turma_nome || null;
    const novoStatus = ["pendente", "erro"].includes(arq.status) ? "identificado" : arq.status;

    // Atualizar gabarito_arquivos (promovendo TANTO 'pendente' QUANTO 'erro' -> 'identificado'!)
    await pool.query(
      `UPDATE gabarito_arquivos
       SET codigo_aluno = ?,
           nome_aluno = ?,
           turma_id = COALESCE(?, turma_id),
           status = CASE WHEN status IN ('pendente', 'erro') THEN 'identificado' ELSE status END
       WHERE id = ?`,
      [codigo_aluno, nome_aluno, turmaIdResolvido, arquivoId]
    );

    // Se já foi corrigido (caso legado de folha corrigida sem aluno), migrar/upsert em gabarito_respostas sem risco de ER_DUP_ENTRY
    if (arq.status === "corrigido") {
      const oldCandidates = [...new Set([arq.old_codigo, `ARQ_${arquivoId}`].filter(Boolean))];
      let migrado = false;
      for (const oldCod of oldCandidates) {
        if (String(oldCod) === String(codigo_aluno)) continue;
        const [oldRows] = await pool.query(
          `SELECT respostas_aluno, acertos, total_questoes, nota, acertos_por_disciplina, detalhes, origem
           FROM gabarito_respostas
           WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ?
           LIMIT 1`,
          [arq.avaliacao_id, escola_id, oldCod]
        );
        if (oldRows.length > 0) {
          const rOld = oldRows[0];
          await pool.query(
            `INSERT INTO gabarito_respostas
              (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome,
               respostas_aluno, acertos, total_questoes, nota, acertos_por_disciplina, detalhes, origem)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               nome_aluno = VALUES(nome_aluno),
               turma_id = COALESCE(VALUES(turma_id), turma_id),
               turma_nome = COALESCE(VALUES(turma_nome), turma_nome),
               respostas_aluno = VALUES(respostas_aluno),
               acertos = VALUES(acertos),
               total_questoes = VALUES(total_questoes),
               nota = VALUES(nota),
               acertos_por_disciplina = VALUES(acertos_por_disciplina),
               detalhes = VALUES(detalhes),
               corrigido_em = CURRENT_TIMESTAMP`,
            [
              arq.avaliacao_id, escola_id,
              codigo_aluno, nome_aluno,
              turmaIdResolvido, turmaNomeResolvido,
              typeof rOld.respostas_aluno === "string" ? rOld.respostas_aluno : JSON.stringify(rOld.respostas_aluno || []),
              rOld.acertos, rOld.total_questoes, rOld.nota,
              rOld.acertos_por_disciplina == null
                ? null
                : (typeof rOld.acertos_por_disciplina === "string" ? rOld.acertos_por_disciplina : JSON.stringify(rOld.acertos_por_disciplina)),
              typeof rOld.detalhes === "string" ? rOld.detalhes : JSON.stringify(rOld.detalhes || []),
              rOld.origem || "omr",
            ]
          );
          await pool.query(
            `DELETE FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ?`,
            [arq.avaliacao_id, escola_id, oldCod]
          );
          migrado = true;
          break;
        }
      }
      if (!migrado) {
        await recalcularNotaArquivo(arquivoId, escola_id).catch(() => {});
      }
    }

    await sincronizarStatusLote(pool, arq.lote_id);

    console.log(`[vincular-aluno] arq ${arquivoId}: ${arq.old_nome || "(sem nome)"} → ${nome_aluno} (RE: ${codigo_aluno}) status=${novoStatus}`);

    res.json({ ok: true, codigo_aluno, nome_aluno, status: novoStatus, turma_id: turmaIdResolvido });
  } catch (err) {
    console.error("Erro ao vincular aluno:", err);
    res.status(500).json({ error: "Erro ao vincular aluno." });
  }
});

// ─── DELETE /api/gabarito-lotes/arquivos/:id ─────────────────────────────────
// Exclui um arquivo/gabarito individual do lote (coordenador)
// Limpa: gabarito_arquivos, gabarito_ajustes_manuais, gabarito_respostas (para este arquivo)
// Decrementa total_arquivos do lote e, se lote ficou vazio, o deleta também
router.delete("/arquivos/:id", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const arquivoId = req.params.id;

  try {
    // 1. Buscar arquivo (verificar ownership e obter path para deletar do Spaces)
    const [[arq]] = await pool.query(
      `SELECT a.id, a.lote_id, a.arquivo_path, a.codigo_aluno, a.status,
              l.avaliacao_id, l.liberado_correcao, av.status AS avaliacao_status
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       JOIN gabarito_avaliacoes av ON av.id = l.avaliacao_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [arquivoId, escola_id]
    );

    if (!arq) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    // 2. Bloquear exclusão se notas já foram importadas E a turma NÃO foi liberada para re-correção
    if (arq.avaliacao_status === "notas_importadas" && !arq.liberado_correcao) {
      return res.status(409).json({
        error: "Não é possível excluir gabaritos após a importação das notas. Solicite ao coordenador que libere a turma para re-correção.",
        codigo: "NOTAS_JA_IMPORTADAS",
      });
    }

    // 3. Deletar resposta de gabarito associada (se corrigido e identificado via QR)
    // gabarito_respostas usa (avaliacao_id, escola_id, codigo_aluno) como chave — sem arquivo_id
    if (arq.codigo_aluno && !arq.codigo_aluno.startsWith("ARQ_")) {
      await pool.query(
        "DELETE FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ?",
        [arq.avaliacao_id, escola_id, arq.codigo_aluno]
      );
    }

    // 4. Deletar ajustes manuais associados
    await pool.query(
      "DELETE FROM gabarito_ajustes_manuais WHERE arquivo_id = ?",
      [arquivoId]
    );

    // 5. Deletar o arquivo do banco
    await pool.query(
      "DELETE FROM gabarito_arquivos WHERE id = ? AND escola_id = ?",
      [arquivoId, escola_id]
    );

    // 6. Recalcular contadores e status do lote
    await sincronizarStatusLote(pool, arq.lote_id);

    // 7. Tentar remover do Spaces (não-bloqueante)
    try {
      const { deleteObjectFromSpaces } = await import("../storage/spacesUpload.js");
      if (arq.arquivo_path && (arq.arquivo_path.startsWith("uploads/") || arq.arquivo_path.includes("/gabaritos/"))) {
        await deleteObjectFromSpaces(arq.arquivo_path);
      }
    } catch (spacesErr) {
      // Não falhar por erro no Spaces — o registro já foi removido do BD
      console.warn(`[excluir-arquivo] Aviso: não foi possível deletar do Spaces: ${spacesErr.message}`);
    }

    res.json({ ok: true, message: "Arquivo excluído com sucesso.", lote_id: arq.lote_id });
  } catch (err) {
    console.error("Erro ao excluir arquivo:", err);
    res.status(500).json({ error: "Erro ao excluir arquivo." });
  }
});

// ─── DELETE /api/gabarito-lotes/:id ──────────────────────────────────────────
router.delete("/:id", verificarEscola, async (req, res) => {

  const { escola_id } = req.user;
  const loteId = req.params.id;

  try {
    // Buscar arquivos para deletar do disco
    const [arquivos] = await pool.query(
      "SELECT arquivo_path FROM gabarito_arquivos WHERE lote_id = ? AND escola_id = ?",
      [loteId, escola_id]
    );

    // Deletar do banco (cascade deleta arquivos)
    const [result] = await pool.query(
      "DELETE FROM gabarito_lotes WHERE id = ? AND escola_id = ?",
      [loteId, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Lote não encontrado." });
    }

    // Deletar arquivos do disco
    for (const arq of arquivos) {
      try {
        const filePath = resolveArquivoPath(arq.arquivo_path);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch { /* ignore */ }
    }

    res.json({ ok: true, message: "Lote excluído com sucesso." });
  } catch (err) {
    console.error("Erro ao excluir lote:", err);
    res.status(500).json({ error: "Erro ao excluir lote." });
  }
});


// ─── HELPER: Recalcular Nota do Arquivo ──────────────────────────────────────
async function recalcularNotaArquivo(arquivo_id, escola_id) {
  // 1. Buscar arquivo + avaliação_id
  const [arqRows] = await pool.query(
    `SELECT a.*, l.avaliacao_id
     FROM gabarito_arquivos a
     JOIN gabarito_lotes l ON l.id = a.lote_id
     WHERE a.id = ? AND a.escola_id = ?`,
    [arquivo_id, escola_id]
  );
  if (arqRows.length === 0) return null;
  const arq = arqRows[0];
  const respostasAluno = safeJson(arq.respostas_aluno) || [];

  // 2. Buscar gabarito oficial + configurações
  const [avRows] = await pool.query(
    `SELECT gabarito_oficial, num_questoes, nota_total, disciplinas_config, questoes_canceladas
     FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
    [arq.avaliacao_id, escola_id]
  );
  if (avRows.length === 0) return null;
  const avaliacao = avRows[0];

  const gabOficial  = safeJson(avaliacao.gabarito_oficial) || [];
  const numQuestoes = avaliacao.num_questoes || gabOficial.length;
  const notaTotal   = Number(avaliacao.nota_total) || 10;
  const canceladas  = safeJson(avaliacao.questoes_canceladas) || [];

  const cancelMap = {};
  for (const c of canceladas) cancelMap[c.numero] = c.modo;

  const numDesconsideradas  = canceladas.filter(c => c.modo === "desconsiderar").length;
  const numQuestoesEfetivas = Math.max(1, numQuestoes - numDesconsideradas);

  // 3. Buscar TODOS os ajustes manuais aprovados para este arquivo
  const [todosAjustes] = await pool.query(
    `SELECT questao_numero, tipo_ajuste FROM gabarito_ajustes_manuais
     WHERE arquivo_id = ? AND status = 'aprovado'`,
    [arquivo_id]
  );
  const ajustesMap = {};
  for (const a of todosAjustes) ajustesMap[a.questao_numero] = a.tipo_ajuste;

  // 4. Recalcular detalhes por questão
  const detalhes = [];
  for (let i = 0; i < numQuestoes; i++) {
    const questaoNum     = i + 1;
    const modoCancelada  = cancelMap[questaoNum];
    if (modoCancelada === "desconsiderar") continue;

    const resp    = respostasAluno[i] || null;
    const correto = gabOficial[i] || "";
    const isNulo  = resp === "N";
    let acertou   = !isNulo && resp !== null && resp === correto;

    if (ajustesMap[questaoNum] !== undefined) {
      acertou = ajustesMap[questaoNum] === "acerto";
    } else if (modoCancelada === "bonificar") {
      acertou = true;
    }

    detalhes.push({
      numero: questaoNum, resposta: resp, correto, acertou,
      ...(modoCancelada === "bonificar"         ? { cancelada: "bonificada" }         : {}),
      ...(ajustesMap[questaoNum] !== undefined  ? { ajuste_manual: ajustesMap[questaoNum] } : {}),
    });
  }

  const acertos      = detalhes.filter(d => d.acertou).length;
  const valorQuestao = numQuestoesEfetivas > 0 ? notaTotal / numQuestoesEfetivas : 0;
  const nota         = parseFloat((acertos * valorQuestao).toFixed(2));

  // 5. Recalcular por disciplina
  const disciplinasConfig = safeJson(avaliacao.disciplinas_config) || [];
  let acertosPorDisciplina = null;
  if (disciplinasConfig.length > 0) {
    acertosPorDisciplina = disciplinasConfig.map(dc => {
      const questoesDisciplina = detalhes.filter(d => d.numero >= dc.de && d.numero <= dc.ate);
      return {
        nome: dc.nome, disciplina_id: dc.disciplina_id, de: dc.de, ate: dc.ate,
        total: questoesDisciplina.length,
        acertos: questoesDisciplina.filter(d => d.acertou).length,
      };
    });
  }

  // 6. Atualizar gabarito_arquivos
  await pool.query(
    `UPDATE gabarito_arquivos SET acertos = ?, nota = ? WHERE id = ?`,
    [acertos, nota, arquivo_id]
  );

  // 7. Atualizar gabarito_respostas
  const codigoAluno = arq.codigo_aluno || `ARQ_${arquivo_id}`;
  await pool.query(
    `UPDATE gabarito_respostas SET
       acertos = ?, total_questoes = ?, nota = ?,
       detalhes = ?, acertos_por_disciplina = ?
     WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ?`,
    [
      acertos, numQuestoesEfetivas, nota,
      JSON.stringify(detalhes),
      acertosPorDisciplina ? JSON.stringify(acertosPorDisciplina) : null,
      arq.avaliacao_id, escola_id, codigoAluno,
    ]
  );

  console.log(`[recalcularNota] arquivo ${arquivo_id} aluno ${codigoAluno} → ${acertos}/${numQuestoesEfetivas} acertos, nota ${nota}`);
  return { acertos, numQuestoesEfetivas, nota, notaTotal };
}

// ─── POST /api/gabarito-lotes/arquivos/:id/ajuste-manual ─────────────────────
// Professor solicita ajuste manual em uma questão
router.post("/arquivos/:id/ajuste-manual", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const userId = req.user.usuario_id || req.user.usuarioId;
  const arquivoId = req.params.id;
  const { questao_numero, tipo_ajuste, justificativa } = req.body;

  if (!questao_numero || !tipo_ajuste) {
    return res.status(400).json({ error: "questao_numero e tipo_ajuste são obrigatórios." });
  }
  if (!["acerto", "erro"].includes(tipo_ajuste)) {
    return res.status(400).json({ error: "tipo_ajuste deve ser 'acerto' ou 'erro'." });
  }

  try {
    // Verificar se o arquivo existe e pertence à escola
    const [arqRows] = await pool.query(
      "SELECT id FROM gabarito_arquivos WHERE id = ? AND escola_id = ?",
      [arquivoId, escola_id]
    );
    if (arqRows.length === 0) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    // Upsert: professor agora salva o ajuste que já é aprovado imediatamente
    await pool.query(
      `INSERT INTO gabarito_ajustes_manuais
        (arquivo_id, escola_id, questao_numero, tipo_ajuste, justificativa, professor_id, status, decidido_em)
       VALUES (?, ?, ?, ?, ?, ?, 'aprovado', CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE
        tipo_ajuste = VALUES(tipo_ajuste),
        justificativa = VALUES(justificativa),
        professor_id = VALUES(professor_id),
        status = 'aprovado',
        decidido_em = CURRENT_TIMESTAMP,
        created_at = CURRENT_TIMESTAMP`,
      [arquivoId, escola_id, questao_numero, tipo_ajuste, justificativa || null, userId]
    );

    // Recalcular a nota imediatamente, já que o ajuste tem status aprovado
    const recalc = await recalcularNotaArquivo(arquivoId, escola_id);

    // Buscar o ajuste inserido/atualizado
    const [ajuste] = await pool.query(
      "SELECT * FROM gabarito_ajustes_manuais WHERE arquivo_id = ? AND questao_numero = ?",
      [arquivoId, questao_numero]
    );

    res.json({ ok: true, ajuste: ajuste[0], recalculado: true, notasAtualizadas: recalc });
  } catch (err) {
    console.error("Erro ao criar ajuste manual:", err);
    res.status(500).json({ error: "Erro ao salvar ajuste manual." });
  }
});

// ─── GET /api/gabarito-lotes/arquivos/:id/ajustes-manuais ────────────────────
// Lista todos os ajustes manuais de um arquivo
router.get("/arquivos/:id/ajustes-manuais", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const arquivoId = req.params.id;

  try {
    const [ajustes] = await pool.query(
      `SELECT a.*, u.nome AS professor_nome
       FROM gabarito_ajustes_manuais a
       LEFT JOIN usuarios u ON u.id = a.professor_id
       WHERE a.arquivo_id = ? AND a.escola_id = ?
       ORDER BY a.questao_numero`,
      [arquivoId, escola_id]
    );

    res.json(ajustes);
  } catch (err) {
    console.error("Erro ao listar ajustes:", err);
    res.status(500).json({ error: "Erro ao listar ajustes manuais." });
  }
});

// ─── PUT /api/gabarito-lotes/ajustes/:id/decidir ─────────────────────────────
// Coordenador aprova ou rejeita um ajuste manual e recalcula a nota
router.put("/ajustes/:id/decidir", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const userId = req.user.usuario_id || req.user.usuarioId;
  const ajusteId = req.params.id;
  const { decisao, observacao } = req.body;

  if (!["aprovado", "rejeitado"].includes(decisao)) {
    return res.status(400).json({ error: "decisao deve ser 'aprovado' ou 'rejeitado'." });
  }

  try {
    // Buscar ajuste
    const [ajRows] = await pool.query(
      "SELECT * FROM gabarito_ajustes_manuais WHERE id = ? AND escola_id = ?",
      [ajusteId, escola_id]
    );
    if (ajRows.length === 0) {
      return res.status(404).json({ error: "Ajuste não encontrado." });
    }

    const ajuste = ajRows[0];

    // Atualizar status
    await pool.query(
      `UPDATE gabarito_ajustes_manuais SET
        status = ?, coordenador_id = ?, coordenador_obs = ?, decidido_em = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [decisao, userId, observacao || null, ajusteId]
    );

    // Se aprovado (ou rejeitado com ajuste anterior aprovado), recalcular a nota do arquivo
    if (decisao === "aprovado" || decisao === "rejeitado") {
      // Buscar arquivo + avaliação
      const [arqRows] = await pool.query(
        `SELECT a.*, l.avaliacao_id
         FROM gabarito_arquivos a
         JOIN gabarito_lotes l ON l.id = a.lote_id
         WHERE a.id = ? AND a.escola_id = ?`,
        [ajuste.arquivo_id, escola_id]
      );
      if (arqRows.length > 0) {
        const arq = arqRows[0];
        const respostasAluno = safeJson(arq.respostas_aluno) || [];

        // Buscar gabarito oficial + questões canceladas
        const [avRows] = await pool.query(
          `SELECT gabarito_oficial, num_questoes, nota_total, disciplinas_config, questoes_canceladas
           FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
          [arq.avaliacao_id, escola_id]
        );
        if (avRows.length > 0) {
          const avaliacao = avRows[0];
          const gabOficial   = safeJson(avaliacao.gabarito_oficial) || [];
          const numQuestoes  = avaliacao.num_questoes || gabOficial.length;
          const notaTotal    = Number(avaliacao.nota_total) || 10;
          const canceladas   = safeJson(avaliacao.questoes_canceladas) || [];

          // Mapear questões canceladas por número
          const cancelMap = {};
          for (const c of canceladas) {
            cancelMap[c.numero] = c.modo; // "bonificar" | "desconsiderar"
          }

          // Calcular total efetivo (excluindo desconsideradas)
          const numDesconsideradas  = canceladas.filter(c => c.modo === "desconsiderar").length;
          const numQuestoesEfetivas = Math.max(1, numQuestoes - numDesconsideradas);

          // Buscar TODOS os ajustes aprovados para este arquivo
          const [todosAjustes] = await pool.query(
            `SELECT questao_numero, tipo_ajuste FROM gabarito_ajustes_manuais
             WHERE arquivo_id = ? AND status = 'aprovado'`,
            [ajuste.arquivo_id]
          );

          const ajustesMap = {};
          for (const a of todosAjustes) {
            ajustesMap[a.questao_numero] = a.tipo_ajuste;
          }

          // Recalcular detalhes considerando cancelamentos E ajustes manuais
          const detalhes = [];
          for (let i = 0; i < numQuestoes; i++) {
            const questaoNum = i + 1;
            const modoCancelada = cancelMap[questaoNum];

            // Questão desconsiderada → excluir do cálculo
            if (modoCancelada === "desconsiderar") continue;

            const resp    = respostasAluno[i] || null;
            const correto = gabOficial[i] || "";
            const isNulo  = resp === "N";
            let acertou   = !isNulo && resp !== null && resp === correto;

            // 1º prioridade: ajuste manual aprovado (professor + coordenador)
            if (ajustesMap[questaoNum] !== undefined) {
              acertou = ajustesMap[questaoNum] === "acerto";
            }
            // 2º prioridade: questão bonificada (só se não sobreescrito pelo ajuste manual)
            else if (modoCancelada === "bonificar") {
              acertou = true;
            }

            detalhes.push({
              numero: questaoNum,
              resposta: resp,
              correto,
              acertou,
              ...(modoCancelada === "bonificar" ? { cancelada: "bonificada" } : {}),
              ...(ajustesMap[questaoNum] !== undefined ? { ajuste_manual: ajustesMap[questaoNum] } : {}),
            });
          }

          const acertos      = detalhes.filter(d => d.acertou).length;
          const valorQuestao = numQuestoesEfetivas > 0 ? notaTotal / numQuestoesEfetivas : 0;
          const nota         = parseFloat((acertos * valorQuestao).toFixed(2));

          // Recalcular por disciplina (excluindo desconsideradas)
          const disciplinasConfig = safeJson(avaliacao.disciplinas_config) || [];
          let acertosPorDisciplina = null;
          if (disciplinasConfig.length > 0) {
            acertosPorDisciplina = disciplinasConfig.map(dc => {
              // Filtrar questões efetivas desta disciplina (excluir desconsideradas)
              const questoesDisciplina = detalhes.filter(d => d.numero >= dc.de && d.numero <= dc.ate);
              const acertosDisciplina  = questoesDisciplina.filter(d => d.acertou).length;
              return {
                nome: dc.nome,
                disciplina_id: dc.disciplina_id,
                de: dc.de, ate: dc.ate,
                total: questoesDisciplina.length,
                acertos: acertosDisciplina,
              };
            });
          }

          // Atualizar gabarito_arquivos
          await pool.query(
            `UPDATE gabarito_arquivos SET acertos = ?, nota = ? WHERE id = ?`,
            [acertos, nota, ajuste.arquivo_id]
          );

          // Atualizar gabarito_respostas (inclui total_questoes que reflete questões efetivas)
          const codigoAluno = arq.codigo_aluno || `ARQ_${ajuste.arquivo_id}`;
          const [upd] = await pool.query(
            `UPDATE gabarito_respostas SET
              acertos = ?, total_questoes = ?, nota = ?,
              detalhes = ?, acertos_por_disciplina = ?
             WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ?`,
            [
              acertos, numQuestoesEfetivas, nota,
              JSON.stringify(detalhes),
              acertosPorDisciplina ? JSON.stringify(acertosPorDisciplina) : null,
              arq.avaliacao_id, escola_id, codigoAluno,
            ]
          );

          const linhasAfetadas = upd.affectedRows || 0;
          console.log(
            `[ajuste/decidir] Ajuste #${ajusteId} ${decisao}: arquivo ${ajuste.arquivo_id} ` +
            `aluno ${codigoAluno} → ${acertos}/${numQuestoesEfetivas} acertos, nota ${nota}. ` +
            `gabarito_respostas: ${linhasAfetadas} linha(s) atualizada(s).`
          );

          return res.json({
            ok: true, decisao, ajuste_id: ajusteId,
            recalculado: true,
            acertos,
            total_questoes: numQuestoesEfetivas,
            nota,
            notaTotal,
            gabarito_respostas_atualizadas: linhasAfetadas,
          });
        }
      }
    }

    res.json({ ok: true, decisao, ajuste_id: ajusteId, recalculado: false });
  } catch (err) {
    console.error("Erro ao decidir ajuste:", err);
    res.status(500).json({ error: "Erro ao processar decisão." });
  }
});


// ─── Helpers ─────────────────────────────────────────────────────────────────
function safeJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  try { return JSON.parse(val); } catch { return null; }
}

// ─── GET /api/gabarito-lotes/corretores-disponiveis ──────────────────────────
// Lista TODOS os usuários da escola elegíveis para corrigir gabaritos.
// Inclui: qualquer usuário do contexto pedagógico:
//   professores, coordenadores, vice-diretores, diretores, supervisores, apoio
// Exclui perfis não-pedagógicos: secretaria, militar, comandante
// Retorna lista unificada com id, nome, perfil, foto
router.get("/corretores-disponiveis", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;

  // Helper: converte path relativo (/uploads/...) em URL pública do Spaces
  // Em produção, o disco local é efêmero (redeploy limpa tudo)
  const spacesUrl = (fotoPath) => {
    if (!fotoPath) return "";
    if (fotoPath.startsWith("http")) return fotoPath; // já é URL completa
    const bucket = process.env.DO_SPACES_BUCKET || "educa-melhor-uploads";
    const region = process.env.DO_SPACES_REGION || "nyc3";
    const key = fotoPath.replace(/^\/+/, ""); // remove "/" inicial
    return `https://${bucket}.${region}.digitaloceanspaces.com/${key}`;
  };

  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);

    // 1) Professores ativos (tabela professores), deduplicados por CPF limpo
    const [profs] = await pool.query(
      `SELECT
         MIN(p.id) AS id,
         p.nome,
         REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') AS clean_cpf,
         MIN(u.id) AS usuario_id,
         COALESCE(MIN(p.foto), MIN(u.foto)) AS foto,
         'professor' AS perfil,
         'ativo' AS status,
         GROUP_CONCAT(DISTINCT COALESCE(d_pv.nome, d.nome) ORDER BY COALESCE(d_pv.nome, d.nome) SEPARATOR ', ') AS disciplina_nome,
         COALESCE(MIN(pv.turno), MIN(p.turno)) AS turno
       FROM professores p
       LEFT JOIN usuarios u
         ON REPLACE(REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), ' ', ''), '/', '') =
            REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '')
         AND u.escola_id = p.escola_id
         AND u.ativo = 1
       LEFT JOIN disciplinas d ON d.id = p.disciplina_id
       LEFT JOIN professor_vinculos pv ON pv.professor_id = p.id AND pv.escola_id = p.escola_id
       LEFT JOIN disciplinas d_pv ON d_pv.id = pv.disciplina_id
       WHERE p.escola_id = ? AND p.status = 'ativo'
       GROUP BY REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', ''), p.nome
       ORDER BY p.nome`,
      [escola_id]
    );

    // 2) Outros usuários pedagógicos elegíveis (coordenacao, coordenador, diretor, vice_diretor, supervisor_pedagogico, orientador, apoio...)
    const perfisElegiveis = PERFIS_ELEGIVEIS_CORRETOR;
    const [usuarios] = await pool.query(
      `SELECT u.id AS usuario_id, u.nome, u.perfil, u.foto,
              REPLACE(REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), ' ', ''), '/', '') AS clean_cpf
       FROM usuarios u
       WHERE u.escola_id = ?
         AND u.ativo = 1
         AND LOWER(TRIM(u.perfil)) IN (${perfisElegiveis.map(() => '?').join(',')})
       ORDER BY u.nome`,
      [escola_id, ...perfisElegiveis]
    );

    // 3) Combinar deduplicando APENAS por mesmo CPF limpo ou mesmo usuario_id
    //    (NUNCA descartar uma conta de Diretor/Coordenador apenas porque o nome coincide com um registro de CPF distinto!)
    const resultado = [];
    const cpfsAdicionados = new Set();
    const userIdsAdicionados = new Set();

    for (const p of profs) {
      const uid = p.usuario_id ? Number(p.usuario_id) : null;
      const isCurrent = Boolean(
        (uid && ident.usuarioId && uid === Number(ident.usuarioId)) ||
        (p.clean_cpf && ident.cleanCpf && p.clean_cpf === ident.cleanCpf)
      );
      resultado.push({
        id: Number(p.id),
        usuario_id: uid,
        nome: p.nome,
        foto: spacesUrl(p.foto),
        perfil: "professor",
        status: p.status,
        disciplina_nome: p.disciplina_nome || null,
        turno: p.turno || null,
        is_current_user: isCurrent,
      });
      if (p.clean_cpf) cpfsAdicionados.add(p.clean_cpf);
      if (uid) userIdsAdicionados.add(uid);
    }

    for (const u of usuarios) {
      const uid = Number(u.usuario_id);
      if (userIdsAdicionados.has(uid)) continue;
      if (u.clean_cpf && cpfsAdicionados.has(u.clean_cpf)) continue;

      let profMatchId = null;
      if (u.clean_cpf) {
        const [profMatch] = await pool.query(
          `SELECT p.id, p.nome FROM professores p
            WHERE p.escola_id = ? AND p.status = 'ativo'
              AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
            LIMIT 1`,
          [escola_id, u.clean_cpf]
        );
        if (profMatch?.[0]?.id && (!profMatch[0].nome || profMatch[0].nome.trim().toUpperCase() === (u.nome || "").trim().toUpperCase())) {
          profMatchId = Number(profMatch[0].id);
        }
      }

      const isCurrent = Boolean(ident.usuarioId && uid === Number(ident.usuarioId));
      resultado.push({
        id: profMatchId,
        usuario_id: uid,
        nome: u.nome,
        foto: spacesUrl(u.foto),
        perfil: u.perfil,
        status: "ativo",
        disciplina_nome: null,
        turno: null,
        is_current_user: isCurrent,
      });
      if (u.clean_cpf) cpfsAdicionados.add(u.clean_cpf);
      userIdsAdicionados.add(uid);
    }

    // Ordenar: conta atual primeiro (para facilitar assumir correção), depois ordem alfabética
    resultado.sort((a, b) => {
      if (a.is_current_user && !b.is_current_user) return -1;
      if (!a.is_current_user && b.is_current_user) return 1;
      return (a.nome || "").localeCompare(b.nome || "");
    });

    res.json(resultado);
  } catch (err) {
    console.error("Erro ao listar corretores disponíveis:", err);
    res.status(500).json({ error: "Erro ao listar corretores disponíveis." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// EDUCA-SCAN — Endpoints para o app mobile do professor
// ═══════════════════════════════════════════════════════════════════════════════

// ─── POST /api/gabarito-lotes/scan-mobile/preview ────────────────────────────
// Etapa 1 do fluxo de 2 etapas:
// Recebe foto bruta do app, alinha via OMR (/crop-gabarito) e devolve
// a imagem alinhada como base64 para o professor confirmar antes de ler bolhas.
// NÃO faz leitura de bolhas. NÃO persiste nada.
router.post("/scan-mobile/preview", verificarEscola, upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Nenhuma imagem enviada (campo 'file')." });
  }

  try {
    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";

    // Health check rápido
    try {
      const hResp = await fetch(`${OMR_URL}/health`, { signal: AbortSignal.timeout(5000) });
      if (!hResp.ok) throw new Error("OMR health check falhou");
    } catch (omrErr) {
      console.error(`[scan-preview] OMR indisponível em ${OMR_URL}:`, omrErr.code || omrErr.message);
      return res.status(503).json({ error: "Serviço OMR indisponível. Tente novamente em alguns minutos." });
    }

    // Enviar para /crop-gabarito (só alinhamento)
    const formCrop = new FormData();
    formCrop.append("file", req.file.buffer, { filename: "gabarito_preview.jpg" });

    const respCrop = await fetch(`${OMR_URL}/crop-gabarito`, {
      method: "POST",
      body: formCrop,
      headers: formCrop.getHeaders(),
      signal: AbortSignal.timeout(30000),
    });

    if (!respCrop.ok) {
      const errText = await respCrop.text().catch(() => "");
      console.error(`[scan-preview] crop falhou: ${respCrop.status} ${errText}`);
      return res.status(422).json({
        error: "Não foi possível alinhar o gabarito. Certifique-se de que os 4 cantos estejam visíveis na foto.",
        detail: errText,
      });
    }

    // Converte a imagem PNG alinhada em base64
    const cropBuffer = Buffer.from(await respCrop.arrayBuffer());
    const base64 = cropBuffer.toString("base64");

    console.log(`[scan-preview] OK — imagem alinhada ${cropBuffer.length} bytes → base64 ${base64.length} chars`);

    return res.json({
      ok: true,
      alignedImage: `data:image/png;base64,${base64}`,
    });
  } catch (err) {
    console.error("[scan-preview] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro interno ao processar preview." });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile/detect-corners ─────────────────────
// Proxy rápido para feedback em tempo real: envia foto de probe para o OMR
// e retorna quais cantos têm marcadores detectados.
// Chamado ~1x/segundo pelo app mobile enquanto professor posiciona o gabarito.
router.post("/scan-mobile/detect-corners", verificarEscola, upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.json({ TL: false, TR: false, BL: false, BR: false, detected: 0 });
  }

  try {
    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";

    const formCorners = new FormData();
    formCorners.append("file", req.file.buffer, { filename: "probe.jpg" });

    const respCorners = await fetch(`${OMR_URL}/detect-corners`, {
      method: "POST",
      body: formCorners,
      headers: formCorners.getHeaders(),
      signal: AbortSignal.timeout(8000),
    });

    if (!respCorners.ok) {
      return res.json({ TL: false, TR: false, BL: false, BR: false, detected: 0 });
    }

    const data = await respCorners.json();
    return res.json(data);
  } catch (err) {
    // Erros silenciosos — o app ignora e tenta novamente no próximo ciclo
    return res.json({ TL: false, TR: false, BL: false, BR: false, detected: 0 });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile ────────────────────────────────────
// Proxy OMR para o app mobile: recebe foto, crop, lê bolhas, compara gabarito
// Retorna resultado completo (respostas, acertos, nota, confiança)
router.post("/scan-mobile", verificarEscola, upload.single("file"), async (req, res) => {
  const { escola_id } = req.user;
  const { avaliacao_id, lote_id, arquivo_id } = req.body;

  if (!avaliacao_id) {
    return res.status(400).json({ error: "avaliacao_id é obrigatório." });
  }
  if (!req.file) {
    return res.status(400).json({ error: "Nenhuma imagem enviada (campo 'file')." });
  }

  try {
    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";

    // 1. Health check
    try {
      const hResp = await fetch(`${OMR_URL}/health`, { timeout: 5000 });
      if (!hResp.ok) throw new Error("OMR health check falhou");
    } catch (omrErr) {
      console.error(`[scan-mobile] OMR indisponível em ${OMR_URL}:`, omrErr.code || omrErr.message);
      return res.status(503).json({ error: "Serviço OMR indisponível. Tente novamente em alguns minutos." });
    }

    // 2. Passe Único OMR v4.1 (QR-First + auto-rotação + Timing Marks + bolhas)
    const hints = await carregarHintsAvaliacaoOMR(avaliacao_id, escola_id);
    let bolhasData;
    try {
      bolhasData = await executarAnaliseOMRUnificada({
        fileBuffer: req.file.buffer,
        filename: req.file.originalname || "gabarito_scan.jpg",
        hints,
        omrUrl: OMR_URL,
        returnAligned: false,
        includeDebug: false,
        timeoutMs: 35000,
      });
    } catch (omrExecErr) {
      console.error(`[scan-mobile] OMR v4.1 falhou:`, omrExecErr.message);
      return res.status(422).json({
        error: "Não foi possível alinhar ou ler o gabarito. Certifique-se de enquadrar a folha inteira com boa iluminação.",
        detail: omrExecErr.message,
      });
    }

    const respostasAluno = normalizarRespostasScanMobile(bolhasData.respostas || []);
    const qrData = bolhasData.qrData || null;
    const avisos = bolhasData.avisos || [];

    // Log de diagnóstico OMR para depuração remota
    if (bolhasData._debug) {
      console.log(`[scan-mobile] OMR _debug:`, JSON.stringify(bolhasData._debug));
    }

    // 4. Identificar aluno via QR Code
    let codigoAluno = qrData?.c || null;
    let nomeAluno = null;
    let turmaId = qrData?.t || null;
    if (codigoAluno) {
      const [alunoRows] = await pool.query(
        "SELECT estudante FROM alunos WHERE codigo = ? AND escola_id = ?",
        [codigoAluno, escola_id]
      );
      if (alunoRows.length > 0) nomeAluno = alunoRows[0].estudante;
    }

    // 5. Buscar gabarito oficial + config mista/CE
    const [avRows] = await pool.query(
      `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [avaliacao_id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const av = avRows[0];
    const gabOficial = safeJson(av.gabarito_oficial) || [];
    const numQuestoes = av.num_questoes || gabOficial.length;
    const notaTotal = Number(av.nota_total) || 10;

    // 6. Comparar respostas usando o motor central (suporta ME, C/E, Mista e fator Cebraspe)
    const calcScan = calcularCorrecaoGabarito({
      respostasAluno,
      gabaritoOficial: gabOficial,
      numQuestoes,
      notaTotal,
      disciplinasConfig: safeJson(av.disciplinas_config) || [],
      questoesCanceladas: safeJson(av.questoes_canceladas) || [],
      formatoQuestoes: av.formato_questoes || "multipla_escolha",
      questoesCe: safeJson(av.questoes_ce),
      penalidadeCe: Number(av.penalidade_ce) ? 1 : 0,
    });
    const acertos = calcScan.acertos;
    const nota = calcScan.nota;

    // 7. Confiança: usar o valor calculado pelo OMR (n_det/nQ) — mais preciso
    // que recalcular com base em avisos
    const confianca = typeof bolhasData.confianca === 'number'
      ? bolhasData.confianca
      : Math.min(100, Math.max(0, 100 - (avisos.length / Math.max(1, numQuestoes)) * 100));

    console.log(`[scan-mobile] avaliacao=${avaliacao_id} aluno=${codigoAluno || '?'} acertos=${acertos}/${numQuestoes} nota=${nota} confianca=${confianca.toFixed(1)}%`);

    const respPayload = {
      respostas: respostasAluno,
      gabaritoOficial: gabOficial,
      formatoQuestoes: av.formato_questoes || "multipla_escolha",
      questoesCe: safeJson(av.questoes_ce) || [],
      penalidadeCe: Number(av.penalidade_ce) ? 1 : 0,
      qrData,
      nomeAluno: nomeAluno || null,
      codigoAluno: codigoAluno || null,
      turmaId,
      nota,
      notaTotal,
      acertos,
      errosPenalizados: calcScan.errosPenalizados,
      pontosLiquidos: calcScan.pontosLiquidos,
      totalQuestoes: calcScan.numQuestoesEfetivas,
      avisos,
      confianca: parseFloat(confianca.toFixed(1)),
      arquivoId: arquivo_id ? Number(arquivo_id) : null,
      loteId: lote_id ? Number(lote_id) : null,
    };

    // Passar imagem de debug do OMR (mostra onde cada bolha foi amostrada)
    // Útil para diagnóstico de alinhamento durante desenvolvimento
    if (bolhasData.debugImage) {
      respPayload.debugImage = bolhasData.debugImage;
    }

    res.json(respPayload);
  } catch (err) {
    console.error("[scan-mobile] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro interno ao processar scan." });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile/confirmar ──────────────────────────
// Professor confirma o resultado do scan — persiste no BD
router.post("/scan-mobile/confirmar", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const userId = req.user.id || req.user.userId || req.user.usuario_id;
  const { avaliacao_id, arquivo_id, lote_id, respostas, codigo_aluno, nome_aluno } = req.body;

  if (!avaliacao_id || !respostas || !Array.isArray(respostas)) {
    return res.status(400).json({ error: "avaliacao_id e respostas[] são obrigatórios." });
  }

  try {
    // Buscar avaliação completa
    const [avRows] = await pool.query(
      `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [avaliacao_id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const av = avRows[0];
    const gabOficial = safeJson(av.gabarito_oficial) || [];
    const numQuestoes = av.num_questoes || gabOficial.length;
    const notaTotal = Number(av.nota_total) || 10;
    const discConfig = safeJson(av.disciplinas_config) || [];

    const calcConfirm = calcularCorrecaoGabarito({
      respostasAluno: respostas,
      gabaritoOficial: gabOficial,
      numQuestoes,
      notaTotal,
      disciplinasConfig: discConfig,
      questoesCanceladas: safeJson(av.questoes_canceladas) || [],
      formatoQuestoes: av.formato_questoes || "multipla_escolha",
      questoesCe: safeJson(av.questoes_ce),
      penalidadeCe: Number(av.penalidade_ce) ? 1 : 0,
    });

    const detalhes = calcConfirm.detalhes;
    const acertos = calcConfirm.acertos;
    const nota = calcConfirm.nota;
    const acertosPorDisciplina = calcConfirm.acertosPorDisciplina;
    const totalQuestoesEfetivas = calcConfirm.numQuestoesEfetivas;

    const codigoFinal = codigo_aluno || `SCAN_${Date.now()}`;
    const nomeFinal = nome_aluno || `Scan Mobile ${new Date().toLocaleString("pt-BR")}`;

    let scanTurmaId = null;
    let scanTurmaNome = null;
    if (lote_id) {
      const [[lRow]] = await pool.query("SELECT turma_id, turma_nome FROM gabarito_lotes WHERE id = ? AND escola_id = ?", [lote_id, escola_id]);
      scanTurmaId = lRow?.turma_id || null;
      scanTurmaNome = lRow?.turma_nome || null;
    }
    if ((!scanTurmaId || !scanTurmaNome) && codigo_aluno) {
      const hoje = new Date();
      const anoLetivo = hoje.getMonth() + 1 <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
      const [mRows] = await pool.query(
        `SELECT t.id AS turma_id, t.nome AS turma_nome
         FROM alunos al
         JOIN matriculas m ON m.aluno_id = al.id AND m.ano_letivo = ? AND m.status = 'ativo'
         JOIN turmas t ON t.id = m.turma_id
         WHERE al.codigo = ? AND al.escola_id = ?
         LIMIT 1`,
        [anoLetivo, codigo_aluno, escola_id]
      );
      if (!scanTurmaId) scanTurmaId = mRows[0]?.turma_id || null;
      if (!scanTurmaNome) scanTurmaNome = mRows[0]?.turma_nome || null;
    }

    // Salvar em gabarito_respostas (UPSERT)
    await pool.query(
      `INSERT INTO gabarito_respostas
        (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome, respostas_aluno,
         acertos, total_questoes, nota, acertos_por_disciplina, detalhes, origem)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scan_mobile')
       ON DUPLICATE KEY UPDATE
         nome_aluno = VALUES(nome_aluno),
         turma_id = COALESCE(VALUES(turma_id), turma_id),
         turma_nome = COALESCE(VALUES(turma_nome), turma_nome),
         respostas_aluno = VALUES(respostas_aluno),
         acertos = VALUES(acertos),
         total_questoes = VALUES(total_questoes),
         nota = VALUES(nota),
         acertos_por_disciplina = VALUES(acertos_por_disciplina),
         detalhes = VALUES(detalhes),
         corrigido_em = CURRENT_TIMESTAMP`,
      [
        avaliacao_id, escola_id, codigoFinal, nomeFinal,
        scanTurmaId, scanTurmaNome,
        JSON.stringify(respostas), acertos, totalQuestoesEfetivas, nota,
        acertosPorDisciplina ? JSON.stringify(acertosPorDisciplina) : null,
        JSON.stringify(detalhes),
      ]
    );

    // Se temos arquivo_id, atualizar o status dele também
    if (arquivo_id) {
      await pool.query(
        `UPDATE gabarito_arquivos SET
          status = 'corrigido', acertos = ?, nota = ?,
          respostas_aluno = ?,
          corrigido_em = CURRENT_TIMESTAMP, corrigido_por = ?
        WHERE id = ? AND escola_id = ?`,
        [acertos, nota, JSON.stringify(respostas), userId, arquivo_id, escola_id]
      );
    }

    // Se temos lote_id, atualizar contadores
    if (lote_id) {
      await sincronizarStatusLote(pool, lote_id);
    }

    console.log(`[scan-mobile/confirmar] avaliacao=${avaliacao_id} aluno=${codigoFinal} nota=${nota} by user=${userId}`);

    res.json({ ok: true, nota, acertos, totalQuestoes: numQuestoes, notaTotal });
  } catch (err) {
    console.error("[scan-mobile/confirmar] Erro:", err);
    res.status(500).json({ error: "Erro ao salvar resultado do scan." });
  }
});


// ═════════════════════════════════════════════════════════════════════════════
// EDUCA SCAN — FLUXO DE SESSÃO DE CAPTURA + CORREÇÃO INSTANTÂNEA (OMR v4.1)
// ═════════════════════════════════════════════════════════════════════════════

function resolverFotoAlunoPublicUrl(fotoRaw) {
  if (!fotoRaw) return null;
  const s = String(fotoRaw).trim();
  if (!s) return null;
  if (s.startsWith("http")) return s;
  const SPACES_BASE = (process.env.SPACES_PUBLIC_BASE || "https://educa-melhor-uploads.nyc3.cdn.digitaloceanspaces.com/").replace(/\/?$/, "/");
  let objectKey = null;
  const idx = s.indexOf("/uploads/");
  if (idx >= 0) objectKey = s.slice(idx + 1);
  else if (s.startsWith("/uploads/")) objectKey = s.slice(1);
  else if (s.startsWith("uploads/")) objectKey = s;
  return objectKey ? `${SPACES_BASE}${objectKey}` : null;
}

/**
 * Normaliza respostas vindas do OMR ou do modal manual do EDUCA-SCAN:
 * - Múltiplas marcações separadas por vírgula ("A,B") são convertidas em "N" (anulada por dupla marcação),
 *   mantendo 100% de compatibilidade com calcularCorrecaoGabarito em gabaritoScoring.js.
 */
function normalizarRespostasScanMobile(respostas) {
  if (!Array.isArray(respostas)) return [];
  return respostas.map((item) => {
    if (item == null) return "";
    const s = String(item).trim().toUpperCase();
    if (!s) return "";
    if (s.includes(",")) {
      const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) return "";
      if (parts.length === 1) return parts[0];
      return "N";
    }
    return s;
  });
}

async function consultarProgressoLoteScan(loteId) {
  if (!loteId) {
    return { total: 0, capturados: 0, corrigidos: 0, ausentes: 0, anulados: 0, pendentes: 0 };
  }
  const [[prog]] = await pool.query(
    `SELECT
       COUNT(*) as total,
       SUM(status IN ('identificado','corrigido')) as capturados,
       SUM(status = 'corrigido') as corrigidos,
       SUM(status = 'ausente') as ausentes,
       SUM(status = 'anulado') as anulados,
       SUM(status = 'pendente') as pendentes
     FROM gabarito_arquivos WHERE lote_id = ?`,
    [loteId]
  );
  return {
    total:      Number(prog?.total      || 0),
    capturados: Number(prog?.capturados || 0),
    corrigidos: Number(prog?.corrigidos || 0),
    ausentes:   Number(prog?.ausentes   || 0),
    anulados:   Number(prog?.anulados   || 0),
    pendentes:  Number(prog?.pendentes  || 0),
  };
}

/**
 * Calcula e grava imediatamente a correção oficial (gabarito_arquivos + gabarito_respostas + sincronizarStatusLote)
 * para o EDUCA-SCAN. Se o gabarito_oficial ainda não tiver sido preenchido pela coordenação, preserva as respostas
 * lidas com status='identificado' (sem gravar nota 0.0 falsa). Respeita gabaritos anulados por cola/fraude.
 */
async function persistirCorrecaoScanMobile({
  avaliacaoId,
  escolaId,
  loteId,
  arquivoId,
  codigoAluno,
  nomeAluno,
  turmaId,
  turmaNome,
  respostasAluno,
  userId = null,
  origem = "omr",
}) {
  const respostasNorm = normalizarRespostasScanMobile(respostasAluno);
  const [[avaliacao]] = await pool.query(
    `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
    [avaliacaoId, escolaId]
  );
  if (!avaliacao) {
    throw new Error("Avaliação não encontrada para esta escola.");
  }

  const gabOficial        = safeJson(avaliacao.gabarito_oficial) || [];
  const numQuestoes       = Number(avaliacao.num_questoes) || gabOficial.length || respostasNorm.length || 10;
  const notaTotal         = Number(avaliacao.nota_total) || 10;
  const disciplinasConfig = safeJson(avaliacao.disciplinas_config) || [];
  const canceladas        = safeJson(avaliacao.questoes_canceladas) || [];
  const fmtNorm           = normalizarConfigFormato({
    formato_questoes: avaliacao.formato_questoes,
    questoes_ce: avaliacao.questoes_ce,
    penalidade_ce: avaliacao.penalidade_ce,
    num_questoes: numQuestoes,
  });
  const formatoQuestoes = fmtNorm.formato;
  const questoesCe      = Array.from(fmtNorm.ceSet).sort((a, b) => a - b);
  const penalidadeCe    = fmtNorm.penalidadeAtiva ? 1 : 0;
  const numAlternativas = formatoQuestoes === "certo_errado" ? 2 : (Number(avaliacao.num_alternativas) || 4);

  const temGabaritoOficial = Array.isArray(gabOficial) && gabOficial.some((g) => g && String(g).trim() !== "");

  // Verificar se o arquivo está anulado por cola/fraude (não pode sobrescrever nota 0.00 anulada)
  let arqAtual = null;
  if (arquivoId) {
    const [[rowArq]] = await pool.query(
      `SELECT id, status, lote_id, codigo_aluno, nome_aluno, turma_id FROM gabarito_arquivos WHERE id = ? AND escola_id = ?`,
      [arquivoId, escolaId]
    );
    arqAtual = rowArq || null;
  }

  const loteIdEfetivo   = loteId || arqAtual?.lote_id || null;
  const codigoEfetivo   = codigoAluno || arqAtual?.codigo_aluno || (arquivoId ? `ARQ_${arquivoId}` : `SCAN_${Date.now()}`);
  const nomeEfetivo     = nomeAluno || arqAtual?.nome_aluno || codigoEfetivo;
  let turmaIdEfetivo    = turmaId || arqAtual?.turma_id || null;
  let turmaNomeEfetivo  = turmaNome || null;
  if ((!turmaNomeEfetivo || !turmaIdEfetivo) && loteIdEfetivo) {
    const [[lRow]] = await pool.query(`SELECT turma_nome, turma_id FROM gabarito_lotes WHERE id = ?`, [loteIdEfetivo]);
    if (!turmaNomeEfetivo) turmaNomeEfetivo = lRow?.turma_nome || null;
    if (!turmaIdEfetivo) turmaIdEfetivo = lRow?.turma_id || null;
  }

  if (arqAtual?.status === "anulado") {
    if (arquivoId && respostasNorm.length > 0) {
      await pool.query(
        `UPDATE gabarito_arquivos SET respostas_aluno = ? WHERE id = ? AND escola_id = ?`,
        [JSON.stringify(respostasNorm), arquivoId, escolaId]
      );
    }
    if (loteIdEfetivo) await sincronizarStatusLote(pool, loteIdEfetivo);
    return {
      gabaritoOficialDefinido: temGabaritoOficial,
      statusFinal: "anulado",
      nota: 0,
      acertos: 0,
      notaTotal,
      totalQuestoes: numQuestoes,
      errosPenalizados: 0,
      pontosLiquidos: 0,
      penalidadeAtiva: Boolean(penalidadeCe),
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
      numAlternativas,
      respostasNormalizadas: respostasNorm,
    };
  }

  // Caso 1: Gabarito oficial ainda não cadastrado pela coordenação -> salva leitura sem nota 0.0 falsa
  if (!temGabaritoOficial || respostasNorm.length === 0) {
    if (arquivoId) {
      await pool.query(
        `UPDATE gabarito_arquivos SET
           respostas_aluno = ?,
           status = CASE WHEN status = 'pendente' THEN 'identificado' ELSE status END
         WHERE id = ? AND escola_id = ?`,
        [JSON.stringify(respostasNorm), arquivoId, escolaId]
      );
    }
    if (loteIdEfetivo) await sincronizarStatusLote(pool, loteIdEfetivo);
    return {
      gabaritoOficialDefinido: false,
      statusFinal: "identificado",
      nota: null,
      acertos: null,
      notaTotal,
      totalQuestoes: numQuestoes,
      errosPenalizados: 0,
      pontosLiquidos: 0,
      penalidadeAtiva: Boolean(penalidadeCe),
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
      numAlternativas,
      respostasNormalizadas: respostasNorm,
    };
  }

  // Caso 2: Gabarito oficial definido -> cálculo oficial imediato + persistência completa
  const ajustesAprovados = {};
  const ajustesTodos     = {};
  let temAjustePendente  = false;

  if (arquivoId) {
    const [ajustesRows] = await pool.query(
      `SELECT questao_numero, tipo_ajuste, status
         FROM gabarito_ajustes_manuais
        WHERE arquivo_id = ? AND status IN ('aprovado', 'pendente')`,
      [arquivoId]
    ).catch(() => [[]]);
    for (const aj of ajustesRows) {
      ajustesTodos[aj.questao_numero] = aj.tipo_ajuste;
      if (aj.status === "aprovado") {
        ajustesAprovados[aj.questao_numero] = aj.tipo_ajuste;
      } else {
        temAjustePendente = true;
      }
    }
  }

  const calcOficial = calcularCorrecaoGabarito({
    respostasAluno: respostasNorm,
    gabaritoOficial: gabOficial,
    numQuestoes,
    notaTotal,
    disciplinasConfig,
    questoesCanceladas: canceladas,
    ajustesMap: ajustesAprovados,
    formatoQuestoes,
    questoesCe,
    penalidadeCe,
  });

  const calcDisplay = temAjustePendente
    ? calcularCorrecaoGabarito({
        respostasAluno: respostasNorm,
        gabaritoOficial: gabOficial,
        numQuestoes,
        notaTotal,
        disciplinasConfig,
        questoesCanceladas: canceladas,
        ajustesMap: ajustesTodos,
        formatoQuestoes,
        questoesCe,
        penalidadeCe,
      })
    : calcOficial;

  if (arquivoId) {
    await pool.query(
      `UPDATE gabarito_arquivos SET
         respostas_aluno = ?,
         status = 'corrigido',
         acertos = ?,
         nota = ?,
         corrigido_em = CURRENT_TIMESTAMP,
         corrigido_por = ?
       WHERE id = ? AND escola_id = ?`,
      [JSON.stringify(respostasNorm), calcOficial.acertos, calcOficial.nota, userId, arquivoId, escolaId]
    );
  }

  const origemDb = origem === "mobile_manual" ? "manual" : "omr";
  await pool.query(
    `INSERT INTO gabarito_respostas
       (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome,
        respostas_aluno, acertos, total_questoes, nota, acertos_por_disciplina, detalhes, origem)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       nome_aluno = VALUES(nome_aluno),
       turma_id = COALESCE(VALUES(turma_id), turma_id),
       turma_nome = COALESCE(VALUES(turma_nome), turma_nome),
       respostas_aluno = CASE WHEN status = 'anulado' THEN respostas_aluno ELSE VALUES(respostas_aluno) END,
       acertos = CASE WHEN status = 'anulado' THEN 0 ELSE VALUES(acertos) END,
       total_questoes = VALUES(total_questoes),
       nota = CASE WHEN status = 'anulado' THEN 0.00 ELSE VALUES(nota) END,
       acertos_por_disciplina = VALUES(acertos_por_disciplina),
       detalhes = VALUES(detalhes),
       origem = VALUES(origem),
       corrigido_em = CURRENT_TIMESTAMP`,
    [
      avaliacaoId,
      escolaId,
      codigoEfetivo,
      nomeEfetivo,
      turmaIdEfetivo,
      turmaNomeEfetivo,
      JSON.stringify(respostasNorm),
      calcOficial.acertos,
      calcOficial.numQuestoesEfetivas,
      calcOficial.nota,
      calcOficial.acertosPorDisciplina ? JSON.stringify(calcOficial.acertosPorDisciplina) : null,
      JSON.stringify(calcOficial.detalhes),
      origemDb,
    ]
  );

  if (loteIdEfetivo) {
    await sincronizarStatusLote(pool, loteIdEfetivo);
  }

  return {
    gabaritoOficialDefinido: true,
    statusFinal: "corrigido",
    nota: calcDisplay.nota,
    acertos: calcDisplay.acertos,
    notaTotal,
    totalQuestoes: calcDisplay.numQuestoesEfetivas,
    errosPenalizados: calcDisplay.errosPenalizados,
    pontosLiquidos: calcDisplay.pontosLiquidos,
    penalidadeAtiva: calcDisplay.penalidadeAtiva,
    formatoQuestoes,
    questoesCe,
    penalidadeCe,
    numAlternativas,
    temAjustePendente,
    resultado: calcDisplay.detalhes,
    acertosPorDisciplina: calcDisplay.acertosPorDisciplina,
    respostasNormalizadas: respostasNorm,
  };
}

// ─── GET /api/gabarito-lotes/scan-mobile/sessao-info ─────────────────────────
// Chamado ao escanear o QR da CAPA DA PROVA ou abrir sessão direta por turma.
// Retorna metadados completos da prova (incluindo C/E e Mista), cria/sincroniza lote,
// pré-popula alunos ativos da turma (pendentes) e entrega o mapa nominal p/ cache 0ms.
router.get("/scan-mobile/sessao-info", verificarEscola, async (req, res) => {
  const { avaliacao_id, turma_id } = req.query;
  const { escola_id } = req.user;

  if (!avaliacao_id || !turma_id) {
    return res.status(400).json({ error: "avaliacao_id e turma_id são obrigatórios." });
  }

  try {
    // 1. Buscar avaliação completa (incluindo formato C/E, Mista e se gabarito oficial já existe)
    const [avRows] = await pool.query(
      `SELECT id, titulo, num_questoes, num_alternativas, nota_total,
              gabarito_oficial, formato_questoes, questoes_ce, penalidade_ce
       FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [avaliacao_id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    // 2. Buscar turma
    const [turmaRows] = await pool.query(
      `SELECT id, nome FROM turmas WHERE id = ? AND escola_id = ?`,
      [turma_id, escola_id]
    );
    if (turmaRows.length === 0) {
      return res.status(404).json({ error: "Turma não encontrada." });
    }

    const av = avRows[0];
    const turma = turmaRows[0];
    const gabOficial = safeJson(av.gabarito_oficial) || [];
    const gabaritoOficialDefinido = Array.isArray(gabOficial) && gabOficial.some((g) => g && String(g).trim() !== "");
    const fmtNorm = normalizarConfigFormato({
      formato_questoes: av.formato_questoes,
      questoes_ce: av.questoes_ce,
      penalidade_ce: av.penalidade_ce,
      num_questoes: av.num_questoes,
    });
    const formatoQuestoes = fmtNorm.formato;
    const questoesCe      = Array.from(fmtNorm.ceSet).sort((a, b) => a - b);
    const penalidadeCe    = fmtNorm.penalidadeAtiva ? 1 : 0;
    const numAlternativas = formatoQuestoes === "certo_errado" ? 2 : (Number(av.num_alternativas) || 4);

    // 3. Buscar ou criar lote para essa avaliação+turma (compatível com lotes criados na Web apenas por turma_nome)
    let [loteRows] = await pool.query(
      `SELECT l.id, l.status, l.professor_id, l.corretor_usuario_id, l.turma_id,
              p.id AS prof_table_id, p.cpf AS prof_cpf
       FROM gabarito_lotes l
       LEFT JOIN professores p ON p.id = l.professor_id AND p.escola_id = l.escola_id
       WHERE l.avaliacao_id = ? AND l.escola_id = ? AND (l.turma_id = ? OR l.turma_nome = ?)
       ORDER BY (l.turma_id = ?) DESC, l.id ASC
       LIMIT 1`,
      [avaliacao_id, escola_id, turma.id, turma.nome, turma.id]
    );

    let loteId;
    if (loteRows.length === 0) {
      const [ins] = await pool.query(
        `INSERT INTO gabarito_lotes
           (avaliacao_id, escola_id, turma_nome, turma_id, status)
         VALUES (?, ?, ?, ?, 'pendente')
         ON DUPLICATE KEY UPDATE turma_id = VALUES(turma_id), updated_at = NOW()`,
        [avaliacao_id, escola_id, turma.nome, turma.id]
      );
      loteId = ins.insertId;
      if (!loteId) {
        const [relook] = await pool.query(
          `SELECT id FROM gabarito_lotes
           WHERE avaliacao_id = ? AND escola_id = ? AND (turma_id = ? OR turma_nome = ?) LIMIT 1`,
          [avaliacao_id, escola_id, turma.id, turma.nome]
        );
        loteId = relook[0]?.id;
      }
    } else {
      // Regra de Blindagem (Professor Aplicador / Substituto / Gestão)
      const identMobile = await resolverIdentidadeCorretorLogado(pool, req);
      const temCorretorDefinido = Boolean(loteRows[0].professor_id || loteRows[0].corretor_usuario_id);
      if (temCorretorDefinido && !identMobile.isGestao && !loteVinculadoAoUsuario(loteRows[0], identMobile)) {
        return res.status(403).json({
          error: "Acesso Negado: A correção desta turma foi atribuída a outro professor aplicador.",
        });
      }
      loteId = loteRows[0].id;
      if (!loteRows[0].turma_id) {
        await pool.query(`UPDATE gabarito_lotes SET turma_id = ? WHERE id = ?`, [turma.id, loteId]).catch(() => {});
      }
    }

    // 4. Carregar lista nominal de alunos ativos da turma + arquivos já existentes no lote
    const [alunosTurmaRows] = await pool.query(
      `SELECT id, estudante AS nome, codigo, foto, turma_id
       FROM alunos
       WHERE turma_id = ? AND escola_id = ? AND status = 'ativo'
       ORDER BY estudante ASC`,
      [turma.id, escola_id]
    ).catch(() =>
      pool.query(
        `SELECT id, estudante AS nome, codigo, foto, turma_id
         FROM alunos
         WHERE turma_id = ? AND escola_id = ?
         ORDER BY estudante ASC`,
        [turma.id, escola_id]
      )
    );

    let [arqRows] = await pool.query(
      `SELECT id, codigo_aluno, nome_aluno, status, nota, acertos, arquivo_path, respostas_aluno
       FROM gabarito_arquivos
       WHERE lote_id = ? AND escola_id = ?`,
      [loteId, escola_id]
    );

    // Se o lote não possui folhas brutas órfãs (sem codigo_aluno), pré-popula alunos faltantes da turma como 'pendente'
    // para que o progresso nominal (N alunos) e o botão "Marcar Ausente" funcionem desde o início da sessão!
    const temArquivosSemAluno = arqRows.some((r) => !r.codigo_aluno && r.arquivo_path);
    if (!temArquivosSemAluno && alunosTurmaRows.length > 0) {
      const codigosExistentes = new Set(arqRows.map((r) => String(r.codigo_aluno || "").trim()).filter(Boolean));
      const faltantes = alunosTurmaRows.filter(
        (al) => al.codigo && !codigosExistentes.has(String(al.codigo).trim())
      );
      if (faltantes.length > 0) {
        const values = faltantes.map((al) => [
          loteId,
          escola_id,
          `${String(al.codigo).trim()}.jpg`,
          "",
          String(al.codigo).trim(),
          al.nome,
          turma.id,
          "pendente",
        ]);
        await pool.query(
          `INSERT INTO gabarito_arquivos
             (lote_id, escola_id, arquivo_nome, arquivo_path, codigo_aluno, nome_aluno, turma_id, status)
           VALUES ?`,
          [values]
        );
        await sincronizarStatusLote(pool, loteId);
        [arqRows] = await pool.query(
          `SELECT id, codigo_aluno, nome_aluno, status, nota, acertos, arquivo_path, respostas_aluno
           FROM gabarito_arquivos
           WHERE lote_id = ? AND escola_id = ?`,
          [loteId, escola_id]
        );
      }
    }

    const arqPorCodigo = new Map();
    for (const r of arqRows) {
      if (r.codigo_aluno) {
        arqPorCodigo.set(String(r.codigo_aluno).trim(), r);
      }
    }

    const alunosSessao = alunosTurmaRows.map((al) => {
      const cod = String(al.codigo || "").trim();
      const arq = arqPorCodigo.get(cod) || null;
      return {
        alunoId:      al.id,
        codigo:       cod,
        re:           cod,
        nome:         al.nome,
        turmaId:      turma.id,
        turmaNome:    turma.nome,
        fotoUrl:      resolverFotoAlunoPublicUrl(al.foto),
        arquivoId:    arq ? arq.id : null,
        status:       arq ? arq.status : "pendente",
        nota:         arq?.nota != null ? Number(arq.nota) : null,
        acertos:      arq?.acertos != null ? Number(arq.acertos) : null,
        temImagem:    Boolean(arq?.arquivo_path && String(arq.arquivo_path).trim() !== ""),
        temRespostas: Boolean(arq?.respostas_aluno),
      };
    });

    // Incluir eventuais alunos capturados no lote que sejam de outra turma (ex.: transferência/segunda chamada)
    const codigosListados = new Set(alunosSessao.map((a) => a.codigo));
    for (const r of arqRows) {
      const cod = String(r.codigo_aluno || "").trim();
      if (cod && !codigosListados.has(cod)) {
        alunosSessao.push({
          alunoId:      null,
          codigo:       cod,
          re:           cod,
          nome:         r.nome_aluno || cod,
          turmaId:      turma.id,
          turmaNome:    turma.nome,
          fotoUrl:      null,
          arquivoId:    r.id,
          status:       r.status,
          nota:         r.nota != null ? Number(r.nota) : null,
          acertos:      r.acertos != null ? Number(r.acertos) : null,
          temImagem:    Boolean(r.arquivo_path && String(r.arquivo_path).trim() !== ""),
          temRespostas: Boolean(r.respostas_aluno),
        });
      }
    }

    const progresso = await consultarProgressoLoteScan(loteId);
    console.log(`[sessao-info] av=${avaliacao_id} turma=${turma_id} lote=${loteId} alunos=${alunosSessao.length} fmt=${formatoQuestoes}`);

    res.json({
      avaliacaoId: Number(av.id),
      titulo: av.titulo,
      numQuestoes: Number(av.num_questoes) || 10,
      numAlternativas,
      notaTotal: Number(av.nota_total) || 10,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
      gabaritoOficialDefinido,
      turmaId: Number(turma.id),
      turmaNome: turma.nome,
      loteId: Number(loteId),
      progresso,
      alunos: alunosSessao,
    });
  } catch (err) {
    console.error("[sessao-info] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao buscar informações da sessão." });
  }
});

// ─── GET /api/gabarito-lotes/scan-mobile/aluno-by-codigo ───────────────────────────
// Chamado ao escanear o QR do GABARITO DO ALUNO (fallback online quando fora do cache da turma).
router.get("/scan-mobile/aluno-by-codigo", verificarEscola, async (req, res) => {
  const { codigo, lote_id, turma_id_lote } = req.query;
  const { escola_id } = req.user;

  if (!codigo) {
    return res.status(400).json({ error: "codigo é obrigatório." });
  }

  try {
    const [alunoRows] = await pool.query(
      `SELECT a.id, a.estudante AS nome, a.codigo, a.foto, a.escola_id,
              t.nome AS turma, a.turma_id AS turma_id
       FROM alunos a
       LEFT JOIN turmas t ON a.turma_id = t.id
       WHERE a.codigo = ? AND a.escola_id = ?
       LIMIT 1`,
      [codigo, escola_id]
    );

    if (alunoRows.length === 0) {
      return res.status(404).json({ error: "Aluno não encontrado com esse código." });
    }
    const aluno = alunoRows[0];

    let arquivoId = null;
    let jaCapturado = false;
    let statusAtual = null;
    let notaAtual = null;

    if (lote_id) {
      const [arqRows] = await pool.query(
        `SELECT id, status, nota FROM gabarito_arquivos
         WHERE lote_id = ? AND codigo_aluno = ?
         LIMIT 1`,
        [lote_id, codigo]
      );
      if (arqRows.length > 0) {
        arquivoId   = arqRows[0].id;
        statusAtual = arqRows[0].status;
        notaAtual   = arqRows[0].nota != null ? Number(arqRows[0].nota) : null;
        jaCapturado = !["pendente"].includes(arqRows[0].status);
      }
    }

    const sessionProgress = lote_id
      ? await consultarProgressoLoteScan(lote_id)
      : { total: 0, capturados: 0, corrigidos: 0, ausentes: 0, anulados: 0, pendentes: 0 };

    const fotoUrl = resolverFotoAlunoPublicUrl(aluno.foto);
    let turmaCorreta = true;
    if (turma_id_lote && aluno.turma_id) {
      turmaCorreta = Number(turma_id_lote) === Number(aluno.turma_id);
    }

    console.log(`[aluno-by-codigo] codigo=${codigo} aluno=${aluno.nome} arquivo=${arquivoId} turmaCorreta=${turmaCorreta}`);

    res.json({
      alunoId:   aluno.id,
      nome:      aluno.nome,
      re:        aluno.codigo,
      codigo:    aluno.codigo,
      turma:     aluno.turma,
      turma_id:  aluno.turma_id,
      turmaCorreta,
      fotoUrl,
      arquivoId,
      jaCapturado,
      statusAtual,
      nota: notaAtual,
      sessionProgress,
    });
  } catch (err) {
    console.error("[aluno-by-codigo] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao buscar aluno." });
  }
});

// ─── GET /api/gabarito-lotes/scan-mobile/lote-imagens ───────────────────────────────
// Carrega o mapa de alunos que já têm imagem/respostas/nota no BD.
router.get("/scan-mobile/lote-imagens", verificarEscola, async (req, res) => {
  const { lote_id } = req.query;
  const { escola_id } = req.user;
  if (!lote_id) return res.status(400).json({ error: "lote_id é obrigatório" });
  try {
    const [rows] = await pool.query(
      `SELECT codigo_aluno, id AS arquivoId, status, nota, acertos,
              (arquivo_path IS NOT NULL AND arquivo_path != '') AS temImagem,
              (respostas_aluno IS NOT NULL) AS temRespostas
       FROM gabarito_arquivos WHERE lote_id = ? AND escola_id = ?`,
      [lote_id, escola_id]
    );
    const imagens = {};
    for (const r of rows) {
      if (!r.codigo_aluno) continue;
      imagens[r.codigo_aluno] = {
        arquivoId:    r.arquivoId,
        status:       r.status,
        nota:         r.nota != null ? Number(r.nota) : null,
        acertos:      r.acertos != null ? Number(r.acertos) : null,
        temImagem:    !!r.temImagem,
        temRespostas: !!r.temRespostas,
      };
    }
    res.json({ imagens });
  } catch (err) {
    console.error("[lote-imagens]", err);
    res.status(500).json({ error: err?.message || "Erro ao carregar imagens" });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile/ler-imagem-existente ──────────────────
// Retorna bolhas já lidas (DB) ou executa Passe Único OMR v4.1 na imagem salva no Spaces.
router.post("/scan-mobile/ler-imagem-existente", verificarEscola, async (req, res) => {
  const arquivo_id = req.body?.arquivo_id ?? req.body?.arquivoId;
  const { escola_id } = req.user;
  if (!arquivo_id) return res.status(400).json({ error: "arquivo_id é obrigatório" });
  try {
    const [[arq]] = await pool.query(
      `SELECT a.id, a.lote_id, a.arquivo_nome, a.arquivo_path, a.respostas_aluno,
              a.avisos_omr, a.confianca_omr, a.nota, a.acertos,
              l.avaliacao_id, av.num_questoes, av.num_alternativas, av.nota_total,
              av.formato_questoes, av.questoes_ce, av.penalidade_ce
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       JOIN gabarito_avaliacoes av ON av.id = l.avaliacao_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [arquivo_id, escola_id]
    );
    if (!arq) return res.status(404).json({ error: "Arquivo não encontrado" });

    const fmtNorm = normalizarConfigFormato({
      formato_questoes: arq.formato_questoes,
      questoes_ce: arq.questoes_ce,
      penalidade_ce: arq.penalidade_ce,
      num_questoes: arq.num_questoes,
    });
    const formatoQuestoes = fmtNorm.formato;
    const questoesCe      = Array.from(fmtNorm.ceSet).sort((a, b) => a - b);
    const penalidadeCe    = fmtNorm.penalidadeAtiva ? 1 : 0;
    const numAlternativas = formatoQuestoes === "certo_errado" ? 2 : (Number(arq.num_alternativas) || 4);

    // Caminho rápido: já tem respostas persistidas
    const respSalvas = safeJson(arq.respostas_aluno);
    if (Array.isArray(respSalvas) && respSalvas.length > 0) {
      const respostas = normalizarRespostasScanMobile(respSalvas);
      const nDet = respostas.filter((r) => r && r !== "N").length;
      const conf = arq.confianca_omr != null
        ? Number(arq.confianca_omr)
        : Math.round((nDet / Math.max(1, respostas.length)) * 100);
      return res.json({
        arquivoId: arq.id,
        arquivo_id: arq.id,
        source: "db_respostas",
        nota: arq.nota != null ? Number(arq.nota) : null,
        acertos: arq.acertos != null ? Number(arq.acertos) : null,
        formatoQuestoes,
        questoesCe,
        penalidadeCe,
        omrResult: {
          respostas,
          totalQuestoes: respostas.length,
          totalAlternativas: numAlternativas,
          formatoQuestoes,
          questoesCe,
          penalidadeCe,
          confianca: conf,
          avisos: safeJson(arq.avisos_omr) || [],
        },
      });
    }

    if (!arq.arquivo_path || String(arq.arquivo_path).trim() === "") {
      return res.status(400).json({ error: "Sem imagem associada a este aluno." });
    }

    // Baixar imagem do Spaces (URL completa ou objectKey) ou disco legado
    let imgBuf;
    if (isSpacesKey(arq.arquivo_path) || arq.arquivo_path.match(/^uploads\/[A-Z]/)) {
      const downloaded = await downloadBufferFromSpaces(arq.arquivo_path);
      imgBuf = downloaded.buffer;
    } else {
      const filePath = resolveArquivoPath(arq.arquivo_path);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "Imagem não encontrada no armazenamento." });
      }
      imgBuf = fs.readFileSync(filePath);
    }

    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
    const hints = await carregarHintsAvaliacaoOMR(arq.avaliacao_id, escola_id);
    const bd = await executarAnaliseOMRUnificada({
      fileBuffer: imgBuf,
      filename: arq.arquivo_nome || "gabarito.jpg",
      hints,
      omrUrl: OMR_URL,
      returnAligned: false,
      includeDebug: false,
      timeoutMs: 35000,
    });

    const respostas = normalizarRespostasScanMobile(bd.respostas || []);
    const omrResult = {
      respostas,
      totalQuestoes: bd.totalQuestoes || respostas.length || Number(arq.num_questoes) || 10,
      totalAlternativas: numAlternativas,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
      confianca: bd.confianca || 0,
      avisos: bd.avisos || [],
    };

    let correcao = null;
    if (respostas.length > 0) {
      correcao = await persistirCorrecaoScanMobile({
        avaliacaoId: arq.avaliacao_id,
        escolaId: escola_id,
        loteId: arq.lote_id,
        arquivoId: arq.id,
        respostasAluno: respostas,
        userId: req.user?.id || req.user?.userId || null,
        origem: "omr",
      });
    }

    console.log(`[ler-imagem-existente] arqId=${arquivo_id} conf=${omrResult.confianca}% nota=${correcao?.nota ?? "—"}`);
    res.json({
      arquivoId: arq.id,
      arquivo_id: arq.id,
      source: "omr",
      nota: correcao?.nota ?? null,
      acertos: correcao?.acertos ?? null,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
      omrResult,
    });
  } catch (err) {
    console.error("[ler-imagem-existente]", err);
    res.status(500).json({ error: err?.message || "Erro ao ler imagem" });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile/save-image ─────────────────────────
// Passe Único OMR v4.1 + Auto-Identificação de Aluno (Modo Rajada) + Cálculo Oficial Imediato:
// 1) Executa /analisar-gabarito (return_aligned=1) em 1 única viagem ao serviço Python;
// 2) Identifica o aluno via QR da folha (ou OCR de cabeçalho em contingência) caso codigo_aluno não venha pré-informado;
// 3) Envia o JPEG alinhado real ao DigitalOcean Spaces;
// 4) Calcula e persiste imediatamente nota/acertos oficiais em gabarito_arquivos + gabarito_respostas.
router.post("/scan-mobile/save-image", verificarEscola, upload.single("file"), async (req, res) => {
  const { escola_id, escola_apelido } = req.user;
  const userId = req.user.id || req.user.userId || req.user.usuario_id || null;
  const { avaliacao_id, lote_id, codigo_aluno: rawCodigoBody, arquivo_id: rawArquivoBody } = req.body;

  if (!req.file)     return res.status(400).json({ error: "Imagem não enviada (campo 'file')." });
  if (!avaliacao_id) return res.status(400).json({ error: "avaliacao_id é obrigatório." });

  try {
    const OMR_URL = process.env.OMR_URL || "http://localhost:8500";
    const hints   = await carregarHintsAvaliacaoOMR(avaliacao_id, escola_id);

    // Carregar metadados do lote (se informado) para validar turma e contingência OCR
    let loteMeta = null;
    if (lote_id) {
      const [[lRow]] = await pool.query(
        `SELECT id, turma_id, turma_nome FROM gabarito_lotes WHERE id = ? AND escola_id = ?`,
        [lote_id, escola_id]
      );
      loteMeta = lRow || null;
    }

    // 1. Passe Único OMR v4.1 (alinhamento + QR-First + Timing Marks + leitura de bolhas)
    let alignedBuffer   = req.file.buffer;
    let alignmentMethod = "client_crop";
    let bolhasData      = null;

    try {
      bolhasData = await executarAnaliseOMRUnificada({
        fileBuffer: req.file.buffer,
        filename: req.file.originalname || "gabarito.jpg",
        hints,
        omrUrl: OMR_URL,
        returnAligned: true,
        includeDebug: false,
        timeoutMs: 35000,
      });

      if (bolhasData?.alignedJpgBase64) {
        alignedBuffer   = Buffer.from(bolhasData.alignedJpgBase64, "base64");
        alignmentMethod = `omr_v4_${bolhasData.layoutVersion || "perspective"}`;
      }
    } catch (omrErr) {
      console.warn(`[save-image] OMR v4.1 falhou → mantendo recorte do cliente: ${omrErr.message}`);
    }

    const qrData = bolhasData?.qrData || null;

    // Validar se o gabarito impresso pertence a OUTRA avaliação (campo v no QR v2)
    if (qrData?.v && Number(qrData.v) !== Number(avaliacao_id)) {
      return res.status(422).json({
        error: `Esta folha pertence a outra avaliação (ID #${qrData.v}). Verifique se o gabarito impresso corresponde à prova selecionada.`,
        codigo: "AVALIACAO_DIVERGENTE",
      });
    }

    // 2. Resolver identificação do estudante (QR da própria foto tem precedência física sobre pré-scan)
    const codigoBody = rawCodigoBody ? String(rawCodigoBody).trim() : "";
    const codigoQr   = qrData?.c ? String(qrData.c).trim() : "";
    let codigoFinal  = codigoQr || codigoBody;
    let alunoDivergentePreScan = Boolean(codigoQr && codigoBody && codigoQr !== codigoBody);
    let metodoIdent  = codigoQr
      ? `mobile_qr_${bolhasData?.qrSource || "omr_v4"}`.slice(0, 40)
      : (codigoBody ? "mobile_prescan_qr" : null);
    let nomeFinal    = null;
    let turmaAlunoId = qrData?.t ? Number(qrData.t) : null;

    // Contingência Tier 2: Modo Rajada sem pré-scan e QR rasgado/ilegível -> OCR no cabeçalho da turma
    if (!codigoFinal && Boolean(process.env.AZURE_CV_ENDPOINT && process.env.AZURE_CV_KEY)) {
      const alunosTurma = loteMeta?.turma_nome
        ? await carregarAlunosTurmaDoLote(loteMeta.turma_nome, escola_id)
        : [];
      const ocrHit = await identificarAlunoViaOCRFallback({
        rawBuffer: req.file.buffer,
        alignedJpgBase64: bolhasData?.alignedJpgBase64,
        alunosTurma,
        escolaId: escola_id,
      });
      if (ocrHit?.codigo_aluno) {
        codigoFinal  = String(ocrHit.codigo_aluno).trim();
        nomeFinal    = ocrHit.nome_aluno || null;
        turmaAlunoId = ocrHit.turma_id || turmaAlunoId;
        metodoIdent  = `mobile_${ocrHit.metodo}`.slice(0, 40);
      }
    }

    if (!codigoFinal) {
      return res.status(422).json({
        error: "Não foi possível identificar o QR Code do aluno na foto. Enquadre a folha inteira dentro da moldura (incluindo o cabeçalho) e tente novamente.",
        codigo: "ALUNO_NAO_IDENTIFICADO",
      });
    }

    // Consultar dados oficiais do aluno na escola
    const [alunoRows] = await pool.query(
      `SELECT id, estudante, turma_id FROM alunos WHERE codigo = ? AND escola_id = ? LIMIT 1`,
      [codigoFinal, escola_id]
    );
    if (alunoRows.length > 0) {
      nomeFinal    = alunoRows[0].estudante || nomeFinal;
      turmaAlunoId = alunoRows[0].turma_id || turmaAlunoId;
    }

    const turmaCorreta = loteMeta?.turma_id && turmaAlunoId
      ? Number(loteMeta.turma_id) === Number(turmaAlunoId)
      : true;

    // 3. Upload do JPEG alinhado para o DigitalOcean Spaces
    const apelido    = escola_apelido || (await getEscolaApelido(escola_id));
    const loteFolder = lote_id || avaliacao_id;
    const objectKey  = `uploads/${apelido}/gabaritos/${loteFolder}/${codigoFinal}_${Date.now()}.jpg`;

    await uploadFileBufferToSpaces({
      buffer: alignedBuffer,
      contentType: "image/jpeg",
      objectKey,
    });

    const DO_BUCKET = process.env.DO_SPACES_BUCKET;
    const DO_REGION = process.env.DO_SPACES_REGION || "nyc3";
    const imagemUrl = `https://${DO_BUCKET}.${DO_REGION}.digitaloceanspaces.com/${objectKey}`;

    // 4. Localizar ou criar registro em gabarito_arquivos
    // Nota: se o QR da foto divergiu do pré-scan, ignora arquivo_id antigo para não sobrescrever outro aluno!
    let arqId = (!alunoDivergentePreScan && rawArquivoBody) ? Number(rawArquivoBody) : null;

    if (!arqId && lote_id) {
      const [existente] = await pool.query(
        `SELECT id FROM gabarito_arquivos
         WHERE lote_id = ? AND codigo_aluno = ?
         LIMIT 1`,
        [lote_id, codigoFinal]
      );
      if (existente.length > 0) {
        arqId = existente[0].id;
      }
    }

    const respostasLidas = normalizarRespostasScanMobile(bolhasData?.respostas || []);
    const avisosOmr      = Array.isArray(bolhasData?.avisos) ? bolhasData.avisos : [];
    const confiancaOmr   = bolhasData?.confianca != null ? Number(bolhasData.confianca) : 0;

    if (arqId) {
      try {
        await pool.query(
          `UPDATE gabarito_arquivos SET
             arquivo_path = ?,
             codigo_aluno = ?,
             nome_aluno = COALESCE(?, nome_aluno),
             turma_id = COALESCE(?, turma_id),
             qr_data = COALESCE(?, qr_data),
             respostas_aluno = COALESCE(?, respostas_aluno),
             avisos_omr = ?,
             confianca_omr = ?,
             metodo_identificacao = ?,
             status = CASE WHEN status = 'anulado' THEN 'anulado' ELSE 'identificado' END,
             capturado_em = NOW()
           WHERE id = ? AND escola_id = ?`,
          [
            imagemUrl,
            codigoFinal,
            nomeFinal,
            turmaAlunoId,
            qrData ? JSON.stringify(qrData) : null,
            respostasLidas.length > 0 ? JSON.stringify(respostasLidas) : null,
            JSON.stringify(avisosOmr),
            confiancaOmr,
            metodoIdent,
            arqId,
            escola_id,
          ]
        );
      } catch (uErr) {
        if (uErr.code === "ER_BAD_FIELD_ERROR") {
          await pool.query(
            `UPDATE gabarito_arquivos SET
               arquivo_path = ?, codigo_aluno = ?, nome_aluno = COALESCE(?, nome_aluno),
               status = CASE WHEN status = 'anulado' THEN 'anulado' ELSE 'identificado' END,
               capturado_em = NOW()
             WHERE id = ? AND escola_id = ?`,
            [imagemUrl, codigoFinal, nomeFinal, arqId, escola_id]
          );
        } else {
          throw uErr;
        }
      }
    } else if (lote_id) {
      const [ins] = await pool.query(
        `INSERT INTO gabarito_arquivos
           (lote_id, escola_id, arquivo_nome, arquivo_path, codigo_aluno, nome_aluno, turma_id,
            qr_data, respostas_aluno, avisos_omr, confianca_omr, metodo_identificacao, status, capturado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'identificado', NOW())`,
        [
          lote_id,
          escola_id,
          `${codigoFinal}.jpg`,
          imagemUrl,
          codigoFinal,
          nomeFinal,
          turmaAlunoId,
          qrData ? JSON.stringify(qrData) : null,
          respostasLidas.length > 0 ? JSON.stringify(respostasLidas) : null,
          JSON.stringify(avisosOmr),
          confiancaOmr,
          metodoIdent,
        ]
      ).catch(async (insErr) => {
        if (insErr.code === "ER_BAD_FIELD_ERROR") {
          return pool.query(
            `INSERT INTO gabarito_arquivos
               (lote_id, escola_id, arquivo_nome, arquivo_path, codigo_aluno, nome_aluno, turma_id, status, capturado_em)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'identificado', NOW())`,
            [lote_id, escola_id, `${codigoFinal}.jpg`, imagemUrl, codigoFinal, nomeFinal, turmaAlunoId]
          );
        }
        throw insErr;
      });
      arqId = ins.insertId;
    }

    // 5. Cálculo e persistência imediata da nota oficial (quando OMR leu bolhas)
    let correcao = null;
    if (respostasLidas.length > 0) {
      correcao = await persistirCorrecaoScanMobile({
        avaliacaoId: avaliacao_id,
        escolaId: escola_id,
        loteId: lote_id,
        arquivoId: arqId,
        codigoAluno: codigoFinal,
        nomeAluno: nomeFinal,
        turmaId: turmaAlunoId,
        turmaNome: loteMeta?.turma_nome || null,
        respostasAluno: respostasLidas,
        userId,
        origem: "omr",
      });
    } else if (lote_id) {
      await sincronizarStatusLote(pool, lote_id);
    }

    const sessionProgress = await consultarProgressoLoteScan(lote_id);

    const omrResult = respostasLidas.length > 0
      ? {
          respostas:         correcao?.respostasNormalizadas || respostasLidas,
          totalQuestoes:     bolhasData?.totalQuestoes || respostasLidas.length,
          totalAlternativas: correcao?.numAlternativas || bolhasData?.totalAlternativas || 4,
          formatoQuestoes:   correcao?.formatoQuestoes || "multipla_escolha",
          questoesCe:        correcao?.questoesCe || [],
          penalidadeCe:      correcao?.penalidadeCe || 0,
          confianca:         confiancaOmr,
          avisos:            avisosOmr,
          layoutVersion:     bolhasData?.layoutVersion || "v1",
        }
      : null;

    // Flag cirúrgica para o Modo Rajada: indica se a folha exige revisão humana (rasura, dupla marcação, marcação leve ou excesso de brancos)
    const avisosCriticos = avisosOmr.filter((av) => {
      const t = String(av?.tipo || av || "").toLowerCase();
      return (
        t.includes("rasura") ||
        t.includes("multipla") ||
        t.includes("dupla") ||
        t.includes("leve") ||
        t.includes("baixa_confianca")
      );
    });
    const qtdBrancosOuNulos = respostasLidas.filter((r) => !r || r === "N").length;
    const requerRevisaoHumana =
      !omrResult ||
      avisosCriticos.length > 0 ||
      qtdBrancosOuNulos > 0 ||
      alunoDivergentePreScan ||
      !turmaCorreta;

    console.log(
      `[save-image] codigo=${codigoFinal} arqId=${arqId} nota=${correcao?.nota ?? "—"} conf=${confiancaOmr}% align=${alignmentMethod} revisar=${requerRevisaoHumana}`
    );

    res.json({
      success:                 true,
      arquivoId:               arqId,
      arquivo_id:              arqId,
      codigoAluno:             codigoFinal,
      nomeAluno:               nomeFinal || codigoFinal,
      turmaCorreta,
      alunoDivergentePreScan,
      imagemUrl,
      status:                  correcao?.statusFinal || "identificado",
      gabaritoOficialDefinido: correcao?.gabaritoOficialDefinido ?? false,
      nota:                    correcao?.nota ?? null,
      acertos:                 correcao?.acertos ?? null,
      notaTotal:               correcao?.notaTotal ?? null,
      totalQuestoes:           correcao?.totalQuestoes ?? respostasLidas.length,
      errosPenalizados:        correcao?.errosPenalizados ?? 0,
      formatoQuestoes:         correcao?.formatoQuestoes || "multipla_escolha",
      questoesCe:              correcao?.questoesCe || [],
      penalidadeCe:            correcao?.penalidadeCe || 0,
      requerRevisaoHumana,
      sessionProgress,
      omrResult,
      alignmentMethod,
    });
  } catch (err) {
    console.error("[save-image] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao salvar e corrigir imagem do gabarito." });
  }
});

// ─── POST /api/gabarito-lotes/scan-mobile/confirmar-leitura ───────────────────────────
// Salva as respostas finais (OMR + correções manuais do professor), recalcula a nota oficial
// na hora e sincroniza gabarito_arquivos + gabarito_respostas + status do lote.
router.post("/scan-mobile/confirmar-leitura", verificarEscola, async (req, res) => {
  const arquivo_id = req.body?.arquivo_id ?? req.body?.arquivoId;
  const { respostas, origem } = req.body || {};
  const { escola_id } = req.user;
  const userId = req.user.id || req.user.userId || req.user.usuario_id || null;

  if (!arquivo_id || !Array.isArray(respostas)) {
    return res.status(400).json({ error: "arquivo_id e respostas são obrigatórios" });
  }

  try {
    const [[arq]] = await pool.query(
      `SELECT a.id, a.lote_id, a.codigo_aluno, a.nome_aluno, a.turma_id,
              l.avaliacao_id, l.turma_nome
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [arquivo_id, escola_id]
    );

    if (!arq) {
      return res.status(404).json({ error: "Arquivo não encontrado neste lote/escola." });
    }

    const correcao = await persistirCorrecaoScanMobile({
      avaliacaoId: arq.avaliacao_id,
      escolaId: escola_id,
      loteId: arq.lote_id,
      arquivoId: arq.id,
      codigoAluno: arq.codigo_aluno,
      nomeAluno: arq.nome_aluno,
      turmaId: arq.turma_id,
      turmaNome: arq.turma_nome,
      respostasAluno: respostas,
      userId,
      origem: origem || "mobile_manual",
    });

    const sessionProgress = await consultarProgressoLoteScan(arq.lote_id);

    console.log(
      `[confirmar-leitura] arqId=${arq.id} origem=${origem || "mobile_manual"} nota=${correcao.nota ?? "—"} acertos=${correcao.acertos ?? "—"}`
    );
    res.json({
      success: true,
      arquivoId: arq.id,
      arquivo_id: arq.id,
      status: correcao.statusFinal,
      gabaritoOficialDefinido: correcao.gabaritoOficialDefinido,
      nota: correcao.nota,
      acertos: correcao.acertos,
      notaTotal: correcao.notaTotal,
      totalQuestoes: correcao.totalQuestoes,
      errosPenalizados: correcao.errosPenalizados,
      sessionProgress,
    });
  } catch (err) {
    console.error("[confirmar-leitura] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao confirmar leitura" });
  }
});

// ─── PATCH /api/gabarito-lotes/arquivos/:id/ausente ─────────────────────────────
// Marca aluno como ausente (ou desfaz voltando para 'pendente')
router.patch("/arquivos/:id/ausente", async (req, res) => {
  const { id } = req.params;
  const { desfazer } = req.body;   // true = restaurar para 'pendente'
  const { escola_id } = req.user;

  try {
    const novoStatus = desfazer ? "pendente" : "ausente";

    const [result] = await pool.query(
      `UPDATE gabarito_arquivos SET status = ?
       WHERE id = ? AND escola_id = ?`,
      [novoStatus, id, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    // Buscar lote_id para retornar progresso
    const [[arq]] = await pool.query(
      `SELECT lote_id FROM gabarito_arquivos WHERE id = ?`, [id]
    );

    let sessionProgress = null;
    if (arq?.lote_id) {
      await sincronizarStatusLote(pool, arq.lote_id);
      const [[prog]] = await pool.query(
        `SELECT
           COUNT(*) as total,
           SUM(status IN ('identificado','corrigido')) as capturados,
           SUM(status = 'ausente') as ausentes,
           SUM(status = 'pendente') as pendentes
         FROM gabarito_arquivos WHERE lote_id = ?`,
        [arq.lote_id]
      );
      sessionProgress = {
        total:      Number(prog?.total      || 0),
        capturados: Number(prog?.capturados || 0),
        ausentes:   Number(prog?.ausentes   || 0),
        pendentes:  Number(prog?.pendentes  || 0),
      };
    }

    console.log(`[ausente] arqId=${id} status=${novoStatus}`);
    res.json({ ok: true, status: novoStatus, sessionProgress });
  } catch (err) {
    console.error("[ausente] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao atualizar status." });
  }
});

// ─── PATCH /api/gabarito-lotes/arquivos/:id/anular ─────────────────────────────
// Anula gabarito por cola/fraude (ou desfaz voltando para 'corrigido'/'identificado')
// Atualiza gabarito_arquivos e sincroniza gabarito_respostas se existir
router.patch("/arquivos/:id/anular", async (req, res) => {
  const { id } = req.params;
  const {
    desfazer = false,
    motivo = "Cola / Fraude durante a prova",
    observacao = "",
    criar_ocorrencia = false,
    tipo_ocorrencia = "Fraude / Desonestidade Acadêmica",
    convocar_responsavel = false,
  } = req.body;
  const { escola_id } = req.user;
  const usuarioId = req.user?.id || null;
  const usuarioNome = req.user?.nome || req.user?.name || req.user?.email || "Coordenação/Professor";

  try {
    const [[arq]] = await pool.query(
      `SELECT a.*, l.avaliacao_id, l.turma_nome
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       WHERE a.id = ? AND a.escola_id = ?`,
      [id, escola_id]
    );

    if (!arq) {
      return res.status(404).json({ error: "Arquivo não encontrado." });
    }

    let sessionProgress = null;

    if (desfazer) {
      // Reverter anulação: só volta para 'corrigido' se já tiver sido efetivamente corrigido antes
      const jaFoiCorrigido = Boolean(arq.corrigido_em);
      const novoStatus = jaFoiCorrigido ? "corrigido" : (arq.codigo_aluno ? "identificado" : "pendente");

      // Reverter também em gabarito_respostas se existir
      let notaRestauradaArq = jaFoiCorrigido ? arq.nota : null;
      let acertosRestauradosArq = jaFoiCorrigido ? arq.acertos : null;

      if (arq.avaliacao_id && arq.codigo_aluno) {
        try {
          const [[resp]] = await pool.query(
            `SELECT id, nota_original, acertos_original FROM gabarito_respostas
             WHERE avaliacao_id = ? AND codigo_aluno = ? AND escola_id = ?`,
            [arq.avaliacao_id, arq.codigo_aluno, escola_id]
          );
          if (resp) {
            if (!jaFoiCorrigido && resp.nota_original == null) {
              // Foi criado apenas como placeholder 0.00 na anulação pré-correção -> remove para permitir correção limpa
              await pool.query(`DELETE FROM gabarito_respostas WHERE id = ?`, [resp.id]);
            } else {
              const notaRestaurada = resp.nota_original != null ? Number(resp.nota_original) : (arq.nota != null ? Number(arq.nota) : 0);
              const acertosRestaurados = resp.acertos_original != null ? Number(resp.acertos_original) : (arq.acertos != null ? Number(arq.acertos) : 0);
              notaRestauradaArq = notaRestaurada;
              acertosRestauradosArq = acertosRestaurados;
              await pool.query(
                `UPDATE gabarito_respostas
                 SET status = 'regular',
                     nota = ?,
                     acertos = ?,
                     motivo_anulacao = NULL,
                     anulado_em = NULL,
                     anulado_por = NULL,
                     anulado_por_nome = NULL,
                     anulado_observacao = NULL,
                     nota_original = NULL,
                     acertos_original = NULL
                 WHERE id = ?`,
                [notaRestaurada, acertosRestaurados, resp.id]
              );
            }
          }
        } catch (respErr) {
          console.warn("[ANULAR-ARQUIVO] Erro ao sincronizar gabarito_respostas no desfazer:", respErr.message);
        }
      }

      try {
        await pool.query(
          `UPDATE gabarito_arquivos
           SET status = ?, nota = ?, acertos = ?,
               motivo_anulacao = NULL, anulado_em = NULL, anulado_por = NULL, anulado_por_nome = NULL, anulado_observacao = NULL
           WHERE id = ?`,
          [novoStatus, notaRestauradaArq, acertosRestauradosArq, id]
        );
      } catch (uErr) {
        if (uErr.code === 'ER_BAD_FIELD_ERROR') {
          await pool.query(`UPDATE gabarito_arquivos SET status = ?, nota = ?, acertos = ? WHERE id = ?`, [novoStatus, notaRestauradaArq, acertosRestauradosArq, id]);
        } else {
          throw uErr;
        }
      }
    } else {
      // Anular gabarito (zera nota/acertos no arquivo e garante registro 0.00 em gabarito_respostas)
      try {
        await pool.query(
          `UPDATE gabarito_arquivos
           SET status = 'anulado',
               nota = 0,
               acertos = 0,
               motivo_anulacao = ?,
               anulado_em = NOW(),
               anulado_por = ?,
               anulado_por_nome = ?,
               anulado_observacao = ?
           WHERE id = ?`,
          [motivo, usuarioId, usuarioNome, observacao || null, id]
        );
      } catch (uErr) {
        if (uErr.code === 'ER_BAD_FIELD_ERROR') {
          await pool.query(`UPDATE gabarito_arquivos SET status = 'anulado', nota = 0, acertos = 0 WHERE id = ?`, [id]);
        } else {
          throw uErr;
        }
      }

      // Sincronizar OU criar registro anulado (nota = 0.00) em gabarito_respostas para exportação ao Diário
      if (arq.avaliacao_id && arq.codigo_aluno) {
        try {
          const [[resp]] = await pool.query(
            `SELECT id, nota, acertos, nota_original, acertos_original
             FROM gabarito_respostas
             WHERE avaliacao_id = ? AND codigo_aluno = ? AND escola_id = ?`,
            [arq.avaliacao_id, arq.codigo_aluno, escola_id]
          );

          if (resp) {
            const notaOrig = resp.nota_original != null ? resp.nota_original : resp.nota;
            const acertosOrig = resp.acertos_original != null ? resp.acertos_original : resp.acertos;
            await pool.query(
              `UPDATE gabarito_respostas
               SET status = 'anulado',
                   nota = 0.00,
                   acertos = 0,
                   motivo_anulacao = ?,
                   anulado_em = NOW(),
                   anulado_por = ?,
                   anulado_por_nome = ?,
                   anulado_observacao = ?,
                   nota_original = ?,
                   acertos_original = ?
               WHERE id = ?`,
              [motivo, usuarioId, usuarioNome, observacao || null, notaOrig, acertosOrig, resp.id]
            );
          } else {
            // Aluno anulado antes de ter sido corrigido: insere linha 0.00 p/ constar nos resultados e na importação do Diário
            const [[avMeta]] = await pool.query(
              `SELECT num_questoes FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
              [arq.avaliacao_id, escola_id]
            );
            const totalQ = Number(avMeta?.num_questoes) || 10;
            const notaOrigArq = arq.corrigido_em && arq.nota != null ? arq.nota : null;
            const acertosOrigArq = arq.corrigido_em && arq.acertos != null ? arq.acertos : null;

            await pool.query(
              `INSERT INTO gabarito_respostas
                 (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome,
                  respostas_aluno, acertos, total_questoes, nota, status,
                  motivo_anulacao, anulado_em, anulado_por, anulado_por_nome, anulado_observacao,
                  nota_original, acertos_original, origem)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0.00, 'anulado', ?, NOW(), ?, ?, ?, ?, ?, 'omr')`,
              [
                arq.avaliacao_id,
                escola_id,
                arq.codigo_aluno,
                arq.nome_aluno || arq.codigo_aluno,
                arq.turma_id || null,
                arq.turma_nome || null,
                arq.respostas_aluno || JSON.stringify([]),
                totalQ,
                motivo,
                usuarioId,
                usuarioNome,
                observacao || null,
                notaOrigArq,
                acertosOrigArq,
              ]
            );
          }
        } catch (respErr) {
          console.warn("[ANULAR-ARQUIVO] Erro ao sincronizar gabarito_respostas no anular:", respErr.message);
        }
      }

      // Criar ocorrência disciplinar se solicitado
      if (criar_ocorrencia) {
        try {
          let alunoId = null;
          if (arq.codigo_aluno) {
            const [[alunoRow]] = await pool.query(
              `SELECT id FROM alunos WHERE escola_id = ? AND (codigo = ? OR id = ?) LIMIT 1`,
              [escola_id, arq.codigo_aluno, Number(arq.codigo_aluno) || 0]
            );
            if (alunoRow) alunoId = alunoRow.id;
          }
          if (alunoId) {
            const descFinal = observacao
              ? `Anulação de gabarito por cola/fraude na turma: "${arq.turma_nome || ''}". Motivo: ${motivo}. Obs: ${observacao}`
              : `Anulação de gabarito por cola/fraude na turma: "${arq.turma_nome || ''}". Motivo: ${motivo}.`;

            try {
              await pool.query(
                `INSERT INTO ocorrencias_disciplinares
                   (aluno_id, escola_id, data_ocorrencia, motivo, tipo_ocorrencia, descricao, registro_interno, convocar_responsavel, usuario_registro_id)
                 VALUES (?, ?, CURDATE(), ?, ?, ?, 1, ?, ?)`,
                [
                  alunoId,
                  escola_id,
                  motivo,
                  tipo_ocorrencia || "Fraude / Desonestidade Acadêmica",
                  descFinal,
                  convocar_responsavel ? 1 : 0,
                  usuarioId,
                ]
              );
            } catch (insErr) {
              if (insErr.code === 'ER_BAD_FIELD_ERROR') {
                await pool.query(
                  `INSERT INTO ocorrencias_disciplinares
                     (aluno_id, escola_id, data_ocorrencia, motivo, tipo_ocorrencia, descricao, convocar_responsavel)
                   VALUES (?, ?, CURDATE(), ?, ?, ?, ?)`,
                  [
                    alunoId,
                    escola_id,
                    motivo,
                    tipo_ocorrencia || "Fraude / Desonestidade Acadêmica",
                    descFinal,
                    convocar_responsavel ? 1 : 0,
                  ]
                );
              } else {
                throw insErr;
              }
            }
          }
        } catch (ocErr) {
          console.warn("[ANULAR-ARQUIVO] Erro ao criar ocorrência:", ocErr.message);
        }
      }
    }

    // Progresso da sessão + sincronização do status do lote ('finalizado' se restarem apenas corrigidos/anulados/ausentes)
    if (arq?.lote_id) {
      await sincronizarStatusLote(pool, arq.lote_id);
      const [[prog]] = await pool.query(
        `SELECT
           COUNT(*) as total,
           SUM(status IN ('identificado','corrigido')) as capturados,
           SUM(status = 'ausente') as ausentes,
           SUM(status = 'anulado') as anulados,
           SUM(status = 'pendente') as pendentes
         FROM gabarito_arquivos WHERE lote_id = ?`,
        [arq.lote_id]
      );
      sessionProgress = {
        total:      Number(prog?.total      || 0),
        capturados: Number(prog?.capturados || 0),
        ausentes:   Number(prog?.ausentes   || 0),
        anulados:   Number(prog?.anulados   || 0),
        pendentes:  Number(prog?.pendentes  || 0),
      };
    }

    res.json({
      ok: true,
      desfazer,
      status: desfazer ? (arq.corrigido_em ? "corrigido" : (arq.codigo_aluno ? "identificado" : "pendente")) : "anulado",
      motivo_anulacao: desfazer ? null : motivo,
      sessionProgress,
    });
  } catch (err) {
    console.error("[anular-arquivo] Erro:", err);
    res.status(500).json({ error: err?.message || "Erro ao processar anulação do arquivo." });
  }
});

// ─── GET /api/gabarito-lotes/scan-mobile/sessao-qr ───────────────────────────
// Gera um QR Code PNG para a capa da prova — identificação de sessão.
// O professor escaneia este QR com o app para iniciar a sessão.
// Query: avaliacao_id, turma_id
router.get("/scan-mobile/sessao-qr", async (req, res) => {
  const { avaliacao_id, turma_id } = req.query;
  const { escola_id } = req.user;

  if (!avaliacao_id || !turma_id) {
    return res.status(400).json({ error: "avaliacao_id e turma_id são obrigatórios." });
  }

  try {
    const payload = JSON.stringify({
      tipo: "prova",
      avaliacao_id: Number(avaliacao_id),
      turma_id:     Number(turma_id),
      escola_id:    Number(escola_id),
    });

    const qrPng = await QRCode.toBuffer(payload, {
      type:           "png",
      width:          300,
      margin:         2,
      color:          { dark: "#000000", light: "#FFFFFF" },
      errorCorrectionLevel: "M",
    });

    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=86400");  // 24h cache
    res.send(qrPng);

    console.log(`[sessao-qr] gerado para av=${avaliacao_id} turma=${turma_id}`);
  } catch (err) {
    console.error("[sessao-qr] Erro:", err);
    res.status(500).json({ error: "Erro ao gerar QR da sessão." });
  }
});

export default router;

