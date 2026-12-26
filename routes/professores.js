// routes/professores.js
// ============================================================================
// Rotas de Professores
// - Lista, busca por ID, cria, atualiza, inativa, exclui e importa.
// - Revisão: campo "turno" agora pertence à tabela "professores".
//   • POST: exige cpf, nome, disciplina_id e turno (turma_id opcional).
//   • PUT : na edição, exige SOMENTE turno, disciplina_id e aulas.
// ============================================================================

import express from "express";
import pool from "../db.js";
import fs from "fs";
import path from "path";
import multer from "multer";
import { dirname as _dirname } from "path";
import { fileURLToPath } from "url";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import XLSX from "xlsx";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

// ✅ auth (garante req.user disponível neste router)
import { autenticarToken } from "../middleware/autenticarToken.js";
import { verificarEscola } from "../middleware/verificarEscola.js";
import { resolverDisciplina, resolverIdsEquivalentes, reconciliarNotasComModulacao } from "../utils/disciplinasHelper.js";
import {
  upsertVinculoConsolidado,
  sincronizarVinculosSubstituicao,
  reconciliarVinculosFragmentadosSubstituicao,
  calcularCargaEfetivaModulacao,
  isTurmaSemestral,
} from "../utils/professorVinculosSubstituicaoHelper.js";
import {
  verificarBloqueioPorTurmaDisciplinaBimestre,
  isPerfilDiretorOuVice,
} from "../utils/diarioBloqueioHelper.js";
import { ensureEtapa4Schema } from "../services/gradeEtapa4Service.js";
import {
  ensureOnda1Schema2027,
  ensureProfessorIsolamentoTables,
  normalizarAnoLetivoParam,
  decidirModoExclusaoProfessorAno,
} from "../services/onda1Fundacao2027Service.js";
import { getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";
import { decrypt } from "../modules/agente/agente.crypt.js";
import { EducaDFBrowser } from "../modules/agente/educadf/educadf.browser.js";
import { exportarFrequenciaEducaDF } from "../modules/agente/educadf/educadf.frequencia.js";
import { resolverIdentidadeCorretorLogado } from "../utils/gabaritoCorretorHelper.js";


const __filename = fileURLToPath(import.meta.url);
const __dirname = _dirname(__filename);

const router = express.Router();

// Auto-migration: garante schema Onda 1 (ano_letivo em professor_vinculos) ANTES do auto-reparo
(async () => {
  await ensureOnda1Schema2027(pool);
  try {
    await pool.query(
      "ALTER TABLE turmas ADD COLUMN IF NOT EXISTS regime VARCHAR(20) DEFAULT 'anual' COMMENT 'anual | semestral'"
    );
  } catch (err) {
    try { await pool.query("ALTER TABLE turmas ADD COLUMN regime VARCHAR(20) DEFAULT 'anual'"); } catch (e) {}
  }
  try {
    await pool.query(
      "ALTER TABLE modulacao ADD COLUMN IF NOT EXISTS semestre TINYINT DEFAULT 0 COMMENT '0=anual, 1=1º sem, 2=2º sem'"
    );
  } catch (err) {
    try { await pool.query("ALTER TABLE modulacao ADD COLUMN semestre TINYINT DEFAULT 0"); } catch (e) {}
  }
  await reconciliarVinculosFragmentadosSubstituicao(pool);
})();

// ────────────────────────────────────────────────
// DigitalOcean Spaces (S3 compatível) — usado em PRODUÇÃO para persistir uploads
// Mantém no banco o caminho relativo: /uploads/<APELIDO>/professores/<id>.<ext>
// ────────────────────────────────────────────────
const SPACES_BUCKET = process.env.SPACES_BUCKET || process.env.DO_SPACES_BUCKET;
const SPACES_REGION = process.env.SPACES_REGION || process.env.DO_SPACES_REGION || "nyc3";
const rawSpacesEndpoint =
  process.env.SPACES_ENDPOINT ||
  process.env.DO_SPACES_ENDPOINT ||
  "https://nyc3.digitaloceanspaces.com";

// Normaliza endpoint: se vier "https://<bucket>.<region>.digitaloceanspaces.com",
// converte para "https://<region>.digitaloceanspaces.com"
function normalizeSpacesEndpoint(endpoint, bucket, region) {
  try {
    const url = new URL(endpoint);
    const host = url.host; // ex: educa-melhor-uploads.nyc3.digitaloceanspaces.com

    // Caso 1: endpoint já é regional
    if (host === `${region}.digitaloceanspaces.com`) return url.toString();

    // Caso 2: endpoint veio com bucket na frente
    if (bucket && host === `${bucket}.${region}.digitaloceanspaces.com`) {
      url.host = `${region}.digitaloceanspaces.com`;
      return url.toString();
    }

    // Caso 3: alguma variação — tenta remover "<bucket>." do começo
    if (bucket && host.startsWith(`${bucket}.`)) {
      url.host = host.replace(`${bucket}.`, "");
      return url.toString();
    }

    return url.toString();
  } catch {
    // fallback seguro
    return `https://${region}.digitaloceanspaces.com`;
  }
}

const SPACES_ENDPOINT = normalizeSpacesEndpoint(rawSpacesEndpoint, SPACES_BUCKET, SPACES_REGION);

const SPACES_KEY = process.env.SPACES_KEY || process.env.DO_SPACES_KEY;
const SPACES_SECRET = process.env.SPACES_SECRET || process.env.DO_SPACES_SECRET;


const s3 =
  SPACES_BUCKET && SPACES_KEY && SPACES_SECRET
    ? new S3Client({
        region: SPACES_REGION,
        endpoint: SPACES_ENDPOINT,
        credentials: { accessKeyId: SPACES_KEY, secretAccessKey: SPACES_SECRET },
        forcePathStyle: false, // importante para DO Spaces (host-style)
      })
    : null;

// ✅ DIAGNÓSTICO PRODUÇÃO (não imprime secrets)
console.log("[SPACES] enabled?", !!s3, {
  bucket: !!SPACES_BUCKET,
  region: SPACES_REGION || null,
  endpoint: SPACES_ENDPOINT || null,
  key: SPACES_KEY ? "OK" : null,
  secret: SPACES_SECRET ? "OK" : null,
});

async function uploadToSpaces({ key, body, contentType }) {
  if (!s3) {
    console.log("[SPACES] skip upload (s3=null). Missing env?", {
      bucket: !!SPACES_BUCKET,
      region: SPACES_REGION || null,
      endpoint: SPACES_ENDPOINT || null,
      key: SPACES_KEY ? "OK" : null,
      secret: SPACES_SECRET ? "OK" : null,
    });
    return;
  }

  console.log("[SPACES] uploading object:", {
    bucket: SPACES_BUCKET,
    endpoint: SPACES_ENDPOINT,
    key,
    contentType,
    bytes: body?.length || null,
  });

  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: SPACES_BUCKET,
        Key: key,
        Body: body,

        // ESSENCIAL: deixa o objeto público para o CDN/HTTP
        ACL: "public-read",

        ContentType: contentType,
        CacheControl: "public, max-age=31536000",
      })
    );


    console.log("[SPACES] upload OK:", { key });
  } catch (err) {
    console.error("[SPACES] upload FAIL:", {
      name: err?.name,
      message: err?.message,
      code: err?.code,
      status: err?.$metadata?.httpStatusCode,
      requestId: err?.$metadata?.requestId,
      cfId: err?.$metadata?.cfId,
      key,
      endpoint: SPACES_ENDPOINT,
      bucket: SPACES_BUCKET,
    });
    throw err; // mantém 500 para você ver claramente que o upload falhou
  }
}



// (REMOVIDO)
// Usaremos o middleware oficial em ./middleware/verificarEscola.js
// que aceita x-escola-id (header), query/body ou token e seta req.escola_id.


// ────────────────────────────────────────────────
// Configuração de upload de foto (multi-escola)
// Salva em: /uploads/<CODIGO_ESCOLA>/professores/<id>.<ext>
// - CODIGO_ESCOLA: vem da tabela escolas (coluna "codigo"), com fallback "escola_<id>"
// ────────────────────────────────────────────────
const getExtFromMime = (mime) => {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg"; // default p/ jpeg
};

const profStorage = multer.diskStorage({

destination: (req, _file, cb) => {
  // Multi-escola: prioriza middleware (req.escola_id), depois token, depois header
  const escolaId =
    req.escola_id ||
    req.user?.escola_id ||
    (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);

  if (!escolaId || Number.isNaN(Number(escolaId)) || Number(escolaId) <= 0) {
    return cb(new Error("Acesso negado: escola não definida."), null);
  }

  // mantém compatibilidade: algumas rotas ainda leem req.user.escola_id
  if (req.user && !req.user.escola_id) req.user.escola_id = Number(escolaId);

  // Busca o "apelido" da escola para criar a pasta (ex: CEF04_PLAN)
  pool
    .query("SELECT apelido FROM escolas WHERE id = ? LIMIT 1", [Number(escolaId)])
      .then(([rows]) => {
        const apelidoRaw = rows?.[0]?.apelido ? String(rows[0].apelido) : `escola_${escolaId}`;

        // slug simples (evita espaços/acentos/caracteres ruins)
        const apelido = apelidoRaw
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-zA-Z0-9_-]+/g, "_")
          .replace(/_+/g, "_")
          .replace(/^_|_$/g, "");

        const dir = path.resolve(__dirname, `../uploads/${apelido}/professores`);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        // guarda para o filename/response
        req.__upload_escola_apelido = apelido;

        cb(null, dir);
      })
      .catch((err) => cb(err, null));
  },

  filename: async (req, file, cb) => {
    try {
const escolaId =
  req.escola_id ||
  req.user?.escola_id ||
  (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);

// 1) tenta cpf no token
let cpf = req.user?.cpf;

// 2) fallback: pega cpf no banco via id do usuário (caso o token não traga cpf)
// (alguns tokens usam "sub" ao invés de "id")
const userId =
  req.user?.id ||
  req.user?.usuario_id ||
  req.user?.userId ||
  req.user?.usuarioId ||
  req.user?.user_id ||
  req.user?.id_usuario ||
  req.user?.uid ||
  req.user?.sub ||
  req.user?.user?.id ||
  req.user?.usuario?.id;


if (!cpf && userId) {
  const [urows] = await pool.query(
    "SELECT cpf FROM usuarios WHERE id = ? LIMIT 1",
    [userId]
  );
  cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
}

if (!escolaId || !cpf) {
  return cb(new Error("Token inválido: cpf/escola ausentes."), null);
}


      if (!cpf && userId) {
        const [urows] = await pool.query(
          "SELECT cpf FROM usuarios WHERE id = ? LIMIT 1",
          [userId]
        );
        cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
      }

      if (!escolaId || !cpf) {
        return cb(new Error("Token inválido: cpf/escola ausentes."), null);
      }

      // Descobre o professor logado nesta escola
      const [rows] = await pool.query(
        "SELECT id FROM professores WHERE cpf = ? AND escola_id = ? LIMIT 1",
        [cpf, escolaId]
      );
      if (!rows?.length) {
        return cb(new Error("Professor não encontrado para esta escola."), null);
      }

      const profId = rows[0].id;
      const ext = getExtFromMime(file.mimetype);

      // guarda para o handler final (atualizar banco/retornar url)
      req.__upload_prof_id = profId;
      req.__upload_ext = ext;

      cb(null, `${profId}.${ext}`);
    } catch (err) {
      cb(err, null);
    }
  },
});

const profFileFilter = (_req, file, cb) => {
  const permitidos = ["image/jpeg", "image/png", "image/webp"];
  cb(null, permitidos.includes(file.mimetype));
};

const profUpload = multer({
  storage: profStorage,
  fileFilter: profFileFilter,
  limits: { fileSize: 3 * 1024 * 1024 }, // 3MB
});


// ────────────────────────────────────────────────
// Introspecção resiliente do schema de `professores`
// Evita HTTP 500 (ER_BAD_FIELD_ERROR) quando colunas opcionais (apelido, eh_vaga_generica)
// ainda não existem no banco de produção ou quando `cpf` ainda é NOT NULL no legado.
// ────────────────────────────────────────────────
let _profSchemaMetaCache = null;
let _profSchemaMetaTs = 0;

async function getProfessoresSchemaMeta(executor = pool, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _profSchemaMetaCache && now - _profSchemaMetaTs < 30_000) {
    return _profSchemaMetaCache;
  }
  try {
    const [cols] = await executor.query(
      `SELECT COLUMN_NAME, IS_NULLABLE
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'professores'`
    );
    if (!Array.isArray(cols) || cols.length === 0) {
      return { hasApelido: false, hasEhVagaGenerica: false, cpfNullable: false };
    }
    const colMap = new Map(
      cols.map((c) => [
        String(c.COLUMN_NAME || "").toLowerCase(),
        String(c.IS_NULLABLE || "").toUpperCase() === "YES",
      ])
    );
    const meta = {
      hasApelido: colMap.has("apelido"),
      hasEhVagaGenerica: colMap.has("eh_vaga_generica"),
      cpfNullable: colMap.get("cpf") === true,
    };
    _profSchemaMetaCache = meta;
    _profSchemaMetaTs = now;
    return meta;
  } catch {
    return { hasApelido: false, hasEhVagaGenerica: false, cpfNullable: false };
  }
}

function isCpfPlaceholderVaga(cpfVal) {
  return /^VG_[A-Z]{8}$/.test(String(cpfVal || "").trim());
}

function gerarTokenCpfVagaSemDigitos(seedExtra = 0) {
  // Exatamente 11 caracteres ("VG_" + 8 letras A-Z, ZERO dígitos 0-9):
  // cabe até em CHAR(11)/VARCHAR(11), não colide em UNIQUE(escola_id, cpf) e não vira CPF numérico.
  let n =
    BigInt(Date.now()) * 1000n +
    BigInt((Math.floor(Math.random() * 997) + (Number(seedExtra) || 0)) % 1000);
  let chars = "";
  for (let i = 0; i < 8; i++) {
    const rem = Number(n % 26n);
    chars = String.fromCharCode(65 + rem) + chars;
    n = n / 26n;
  }
  return `VG_${chars}`;
}

function normalizarProfessorRowSaida(row) {
  if (!row || typeof row !== "object") return row;
  const cpfPlaceholder = isCpfPlaceholderVaga(row.cpf);
  const cpfSaida = cpfPlaceholder ? null : row.cpf;
  const apelidoSaida = row.apelido !== undefined ? row.apelido : null;
  const vagaInferida =
    row.eh_vaga_generica !== undefined && row.eh_vaga_generica !== null
      ? Number(row.eh_vaga_generica) || (cpfPlaceholder ? 1 : 0)
      : !cpfSaida || /^PROF[_\s-]?\d+$/i.test(String(row.nome || "").trim())
      ? 1
      : 0;
  return {
    ...row,
    cpf: cpfSaida,
    apelido: apelidoSaida,
    eh_vaga_generica: vagaInferida,
  };
}

/**
 * Consolida a carga semanal total do professor unindo `professor_vinculos` e `agrupamento_modulacao`:
 * - Evita contagem dupla quando o gestor cadastrou o vínculo da disciplina E também modulou o professor
 *   nos cards de Turmas de Agrupamento da mesma `(turno, disciplina_id)`: usa `max(vinculo, agrupamento)`.
 * - Respeita semestralidade (`semestre = 1` vs `semestre = 2` vs `0 = Anual`), evitando somar 1º + 2º semestre
 *   como se fossem simultâneos na mesma semana.
 */
export function calcularResumoCargaProfessor(vinculos = [], agrupamentosVinculos = []) {
  const buckets = new Map();

  const getBucket = (turnoRaw, discIdRaw, discNomeRaw) => {
    const turnoKey = String(turnoRaw || "MATUTINO").trim().toUpperCase();
    const discIdNum = Number(discIdRaw) || 0;
    const discKey =
      discIdNum > 0
        ? `ID_${discIdNum}`
        : `NM_${String(discNomeRaw || "SEM_DISC").trim().toUpperCase()}`;
    const key = `${turnoKey}|${discKey}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        turno: turnoKey,
        disciplina_id: discIdNum || null,
        disciplina_nome: discNomeRaw || "—",
        vincAnual: 0,
        vincSem1: 0,
        vincSem2: 0,
        agrAnual: 0,
        agrSem1: 0,
        agrSem2: 0,
        agrupamentosItens: [],
      });
    }
    return buckets.get(key);
  };

  for (const v of Array.isArray(vinculos) ? vinculos : []) {
    if (!v || String(v.vinculo_status || "ativo").toLowerCase() === "inativo") continue;
    const aulas = Math.max(0, Number(v.aulas) || 0);
    const sem = Number(v.semestre) || 0;
    const b = getBucket(v.turno, v.disciplina_id, v.disciplina_nome);
    if (sem === 1) b.vincSem1 += aulas;
    else if (sem === 2) b.vincSem2 += aulas;
    else b.vincAnual += aulas;
  }

  for (const ag of Array.isArray(agrupamentosVinculos) ? agrupamentosVinculos : []) {
    if (!ag) continue;
    const aulas = Math.max(0, Number(ag.aulas) || 0);
    if (aulas <= 0) continue;
    const sem = Number(ag.semestre) || 0;
    const b = getBucket(ag.turno, ag.disciplina_id, ag.disciplina_nome);
    if (sem === 1) b.agrSem1 += aulas;
    else if (sem === 2) b.agrSem2 += aulas;
    else b.agrAnual += aulas;
    b.agrupamentosItens.push(ag);
  }

  let totalSem1 = 0;
  let totalSem2 = 0;
  let vinculosSem1 = 0;
  let vinculosSem2 = 0;
  let agrupamentosExtrasSem1 = 0;
  let agrupamentosExtrasSem2 = 0;
  let agrupamentosBrutoSem1 = 0;
  let agrupamentosBrutoSem2 = 0;
  const agrupamentosExtrasVisuais = [];

  for (const b of buckets.values()) {
    const v1 = b.vincAnual + b.vincSem1;
    const v2 = b.vincAnual + b.vincSem2;
    const a1 = b.agrAnual + b.agrSem1;
    const a2 = b.agrAnual + b.agrSem2;

    const ef1 = Math.max(v1, a1);
    const ef2 = Math.max(v2, a2);
    const ex1 = Math.max(0, a1 - v1);
    const ex2 = Math.max(0, a2 - v2);

    totalSem1 += ef1;
    totalSem2 += ef2;
    vinculosSem1 += v1;
    vinculosSem2 += v2;
    agrupamentosExtrasSem1 += ex1;
    agrupamentosExtrasSem2 += ex2;
    agrupamentosBrutoSem1 += a1;
    agrupamentosBrutoSem2 += a2;

    const temVinculoRegular = b.vincAnual + b.vincSem1 + b.vincSem2 > 0;
    if (!temVinculoRegular && b.agrupamentosItens.length > 0) {
      for (const item of b.agrupamentosItens) {
        agrupamentosExtrasVisuais.push({
          ...item,
          aulas_exibicao: Number(item.aulas) || 0,
          is_excedente_parcial: false,
        });
      }
    } else if (temVinculoRegular && Math.max(ex1, ex2) > 0) {
      const excedente = Math.max(ex1, ex2);
      const ref = b.agrupamentosItens[0] || {};
      agrupamentosExtrasVisuais.push({
        turno: b.turno,
        semestre: ref.semestre ?? 0,
        disciplina_id: b.disciplina_id,
        disciplina_nome: b.disciplina_nome,
        aulas: excedente,
        aulas_exibicao: excedente,
        qtd_agrupamentos: b.agrupamentosItens.reduce(
          (acc, x) => acc + (Number(x.qtd_agrupamentos) || 1),
          0
        ),
        agrupamentos_nomes: b.agrupamentosItens
          .map((x) => x.agrupamentos_nomes)
          .filter(Boolean)
          .join(", "),
        is_excedente_parcial: true,
      });
    }
  }

  const cargaTotal = Math.max(totalSem1, totalSem2);
  const cargaVinculos = Math.max(vinculosSem1, vinculosSem2);
  const cargaAgrupamentosExtras = Math.max(agrupamentosExtrasSem1, agrupamentosExtrasSem2);
  const cargaAgrupamentosBruta = Math.max(agrupamentosBrutoSem1, agrupamentosBrutoSem2);

  return {
    carga_total: cargaTotal,
    carga_sem1: totalSem1,
    carga_sem2: totalSem2,
    carga_vinculos: cargaVinculos,
    carga_agrupamentos_extras: cargaAgrupamentosExtras,
    carga_agrupamentos_bruta: cargaAgrupamentosBruta,
    semestres_distintos: totalSem1 !== totalSem2 && totalSem1 > 0 && totalSem2 > 0,
    agrupamentos_extras_visuais: agrupamentosExtrasVisuais,
  };
}

/**
 * Avalia se a criação ou edição de um vínculo ultrapassa a carga horária de cadastro do professor.
 * - Respeita semestralidade (1º vs 2º semestre) e modo híbrido (agrupamentos) via `calcularResumoCargaProfessor`.
 * - Se `aulasCadastroBruto === 0` e o professor ainda não tinha carga prévia (`carga_antes === 0`, ex.: Vaga Genérica recém-criada),
 *   sinaliza `is_bootstrap_zero = true` para inicializar automaticamente a carga de cadastro no 1º vínculo.
 */
export function avaliarCoerenciaVinculoComCadastro({
  aulasCadastroBruto = 0,
  vinculosAtuais = [],
  agrupamentosAtuais = [],
  modo = "criar",
  vinculoId = null,
  novoVinculo = {},
} = {}) {
  const vinculosBase = (Array.isArray(vinculosAtuais) ? vinculosAtuais : []).filter(
    (v) => v && String(v.vinculo_status || "ativo").toLowerCase() !== "inativo"
  );
  const agrBase = Array.isArray(agrupamentosAtuais) ? agrupamentosAtuais : [];

  const alvo = {
    id: vinculoId ?? "__novo__",
    turno: String(novoVinculo?.turno || "").trim().toUpperCase(),
    disciplina_id: Number(novoVinculo?.disciplina_id) || 0,
    disciplina_nome: novoVinculo?.disciplina_nome || "—",
    etapa_id:
      novoVinculo?.etapa_id !== undefined && novoVinculo?.etapa_id !== null
        ? Number(novoVinculo.etapa_id) || null
        : null,
    semestre: Number(novoVinculo?.semestre) || 0,
    aulas: Math.max(0, Number(novoVinculo?.aulas) || 0),
    vinculo_status: "ativo",
  };

  const montarListaComAulas = (aulasTeste) => {
    const valAulas = Math.max(0, Number(aulasTeste) || 0);
    const numId = Number(vinculoId);
    if (modo === "editar" && Number.isFinite(numId) && numId > 0) {
      let encontrou = false;
      const lista = vinculosBase.map((v) => {
        if (Number(v.id) === numId) {
          encontrou = true;
          return {
            ...v,
            turno: alvo.turno,
            disciplina_id: alvo.disciplina_id,
            etapa_id: alvo.etapa_id ?? v.etapa_id ?? null,
            semestre: alvo.semestre,
            aulas: valAulas,
            vinculo_status: "ativo",
          };
        }
        return v;
      });
      if (encontrou) return lista;
    }

    // Semântica idêntica a `upsertVinculoConsolidado` (criação ou vínculo legado id=0)
    const turnoLow = alvo.turno.toLowerCase();
    const filtrados = vinculosBase.filter((v) => {
      const mesmoDisc = Number(v.disciplina_id) === alvo.disciplina_id;
      const mesmoTurno = String(v.turno || "").trim().toLowerCase() === turnoLow;
      const mesmoSem = (Number(v.semestre) || 0) === alvo.semestre;
      const vEtapa = v.etapa_id ? Number(v.etapa_id) : null;
      const mesmaEtapa = vEtapa === alvo.etapa_id;
      return !(mesmoDisc && mesmoTurno && mesmoSem && mesmaEtapa);
    });
    filtrados.push({ ...alvo, aulas: valAulas });
    return filtrados;
  };

  const resumoAntes = calcularResumoCargaProfessor(vinculosBase, agrBase);
  const resumoDepois = calcularResumoCargaProfessor(montarListaComAulas(alvo.aulas), agrBase);

  const bruto = Math.max(0, Number(aulasCadastroBruto) || 0);
  const isBootstrapZero = bruto === 0 && resumoAntes.carga_total === 0;
  const cargaCadastroEfetiva = bruto > 0 ? bruto : resumoAntes.carga_total;

  const excede =
    !isBootstrapZero &&
    cargaCadastroEfetiva > 0 &&
    resumoDepois.carga_total > cargaCadastroEfetiva;
  const excedente = excede ? resumoDepois.carga_total - cargaCadastroEfetiva : 0;

  let maxAulasEsteVinculo = 0;
  let outrosVinculosJaExcedem = false;
  if (cargaCadastroEfetiva > 0) {
    let achouValido = false;
    const tetoBusca = Math.min(60, cargaCadastroEfetiva);
    for (let cand = tetoBusca; cand >= 0; cand--) {
      const resCand = calcularResumoCargaProfessor(montarListaComAulas(cand), agrBase);
      if (resCand.carga_total <= cargaCadastroEfetiva) {
        maxAulasEsteVinculo = cand;
        achouValido = true;
        break;
      }
    }
    if (!achouValido) {
      maxAulasEsteVinculo = 0;
      outrosVinculosJaExcedem = true;
    }
  }

  return {
    ok: !excede,
    is_bootstrap_zero: isBootstrapZero,
    carga_cadastro_bruta: bruto,
    carga_cadastro: cargaCadastroEfetiva,
    carga_antes: resumoAntes.carga_total,
    nova_carga_vinculos: resumoDepois.carga_total,
    excedente,
    max_aulas_este_vinculo: maxAulasEsteVinculo,
    outros_vinculos_ja_excedem: outrosVinculosJaExcedem,
    resumo_antes: resumoAntes,
    resumo_depois: resumoDepois,
  };
}

/**
 * Avalia se a nova carga horária de cadastro do professor comporta os vínculos ativos do ano letivo.
 */
export function avaliarCoerenciaCadastroComVinculos({
  novaCargaCadastro = 0,
  vinculosAtuais = [],
  agrupamentosAtuais = [],
} = {}) {
  const novaCarga = Math.max(0, Number(novaCargaCadastro) || 0);
  const vinculosAtivos = (Array.isArray(vinculosAtuais) ? vinculosAtuais : []).filter(
    (v) => v && String(v.vinculo_status || "ativo").toLowerCase() !== "inativo"
  );
  const agrBase = Array.isArray(agrupamentosAtuais) ? agrupamentosAtuais : [];
  const resumoAtual = calcularResumoCargaProfessor(vinculosAtivos, agrBase);
  const cargaVinculosAtual = resumoAtual.carga_total;

  if (cargaVinculosAtual > 0 && novaCarga < cargaVinculosAtual) {
    const podeAjustarVinculoUnico =
      vinculosAtivos.length === 1 &&
      resumoAtual.carga_agrupamentos_bruta <= novaCarga &&
      novaCarga > 0;
    return {
      ok: false,
      carga_cadastro_proposta: novaCarga,
      carga_vinculos_atual: cargaVinculosAtual,
      diferenca: cargaVinculosAtual - novaCarga,
      qtd_vinculos: vinculosAtivos.length,
      pode_ajustar_vinculo_unico: podeAjustarVinculoUnico,
      vinculo_unico: vinculosAtivos.length === 1 ? vinculosAtivos[0] : null,
      resumo_atual: resumoAtual,
    };
  }

  return {
    ok: true,
    carga_cadastro_proposta: novaCarga,
    carga_vinculos_atual: cargaVinculosAtual,
    diferenca: 0,
    qtd_vinculos: vinculosAtivos.length,
    pode_ajustar_vinculo_unico: false,
    vinculo_unico: vinculosAtivos.length === 1 ? vinculosAtivos[0] : null,
    resumo_atual: resumoAtual,
  };
}

async function carregarVinculosEAgrupamentosProfessorAno(
  executor,
  { escolaId, professorId, anoLetivo, profRow = null, lockVinculos = false }
) {
  const anoPadrao = getAnoLetivoAtual();
  const anoFiltro = normalizarAnoLetivoParam(anoLetivo, anoPadrao);
  const forUpdateSql = lockVinculos ? " FOR UPDATE" : "";

  const [vinRows] = await executor
    .query(
      `SELECT pv.id, pv.professor_id, pv.ano_letivo, pv.turno, pv.disciplina_id, pv.etapa_id,
              pv.aulas, pv.semestre, pv.status AS vinculo_status,
              d.nome AS disciplina_nome
         FROM professor_vinculos pv
         LEFT JOIN disciplinas d ON d.id = pv.disciplina_id
        WHERE pv.professor_id = ? AND pv.escola_id = ? AND pv.ano_letivo = ?
        ORDER BY pv.turno, pv.semestre, d.nome, pv.id${forUpdateSql}`,
      [professorId, escolaId, anoFiltro]
    )
    .catch(() => [[]]);

  const [agrRows] = await executor
    .query(
      `SELECT am.professor_id,
              g.turno,
              COALESCE(g.semestre, 0) AS semestre,
              am.disciplina_id,
              d.nome AS disciplina_nome,
              SUM(am.aulas) AS aulas,
              COUNT(DISTINCT g.id) AS qtd_agrupamentos,
              GROUP_CONCAT(CONCAT(g.nome, ' (', am.aulas, 'h)') ORDER BY g.nome SEPARATOR ', ') AS agrupamentos_nomes
         FROM agrupamento_modulacao am
         JOIN agrupamentos g ON g.id = am.agrupamento_id
         LEFT JOIN disciplinas d ON d.id = am.disciplina_id
        WHERE am.professor_id = ?
          AND g.escola_id = ?
          AND g.ano_letivo = ?
          AND g.status <> 'ENCERRADO'
        GROUP BY am.professor_id, g.turno, COALESCE(g.semestre, 0), am.disciplina_id, d.nome
        ORDER BY g.turno, COALESCE(g.semestre, 0), d.nome`,
      [professorId, escolaId, anoFiltro]
    )
    .catch(() => [[]]);

  const vinculos = Array.isArray(vinRows) ? [...vinRows] : [];
  if (vinculos.length === 0 && anoFiltro <= anoPadrao && profRow?.disciplina_id) {
    vinculos.push({
      professor_id: Number(professorId),
      turno: profRow.turno,
      disciplina_id: profRow.disciplina_id,
      aulas: Number(profRow.aulas) || 0,
      semestre: 0,
      vinculo_status: profRow.status || "ativo",
      disciplina_nome: profRow.disciplina_nome || null,
    });
  }

  const agrupamentos = (agrRows || []).map((ag) => ({
    professor_id: Number(ag.professor_id),
    turno: ag.turno,
    semestre: Number(ag.semestre) || 0,
    disciplina_id: Number(ag.disciplina_id) || null,
    disciplina_nome: ag.disciplina_nome || "Agrupamento",
    aulas: Number(ag.aulas) || 0,
    qtd_agrupamentos: Number(ag.qtd_agrupamentos) || 1,
    agrupamentos_nomes: ag.agrupamentos_nomes || "",
  }));

  return { anoFiltro, vinculos, agrupamentos };
}

// ────────────────────────────────────────────────
// GET: Listar professores (com disciplina, turma e escola)
// - Retorna p.turno (campo da própria tabela)
// ────────────────────────────────────────────────
router.get("/", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  try {
    // ✅ NOVO MODELO: retorna 1 linha por professor (não por disciplina)
    // Os vínculos (turno + disciplina + aulas) vêm em professor.vinculos[]
    // Suporta ?turno=X para retornar apenas professores com vínculo no turno
    const turnoFiltro = req.query.turno ? String(req.query.turno).toLowerCase() : null;
    const anoPadrao = getAnoLetivoAtual();
    const anoFiltro = normalizarAnoLetivoParam(req.query.ano_letivo || req.query.ano, anoPadrao);

    await ensureProfessorIsolamentoTables(pool);
    const schemaMeta = await getProfessoresSchemaMeta(pool);
    const apelidoSelect = schemaMeta.hasApelido ? "p.apelido," : "NULL AS apelido,";
    const vagaSelect = schemaMeta.hasEhVagaGenerica
      ? "COALESCE(p.eh_vaga_generica, 0) AS eh_vaga_generica,"
      : "0 AS eh_vaga_generica,";

    let rows;
    if (turnoFiltro) {
      try {
        [rows] = await pool.query(
          `SELECT
            p.id,
            p.cpf,
            p.nome,
            ${apelidoSelect}
            ${vagaSelect}
            p.foto,
            p.data_nascimento,
            p.sexo,
            p.status,
            p.turno,
            p.disciplina_id,
            COALESCE(p.aulas, 0) AS aulas,
            e.nome AS nome_escola
          FROM professores p
          LEFT JOIN escolas e ON p.escola_id = e.id
          WHERE p.escola_id = ?
            AND p.status != 'inativo'
            AND NOT EXISTS (
              SELECT 1 FROM professor_anos_excluidos pae
               WHERE pae.escola_id = p.escola_id
                 AND pae.professor_id = p.id
                 AND pae.ano_letivo = ?
            )
            AND EXISTS (
              SELECT 1 FROM professor_vinculos pv
              WHERE pv.professor_id = p.id
                AND pv.escola_id = p.escola_id
                AND pv.ano_letivo = ?
                AND LOWER(pv.turno) = ?
            )
          GROUP BY p.id
          ORDER BY p.nome`,
          [escola_id, anoFiltro, anoFiltro, turnoFiltro]
        );
      } catch (qErr) {
        _profSchemaMetaCache = null;
        console.warn("[GET /professores] Fallback nativo turno:", qErr.message);
        [rows] = await pool.query(
          `SELECT
            p.id,
            p.cpf,
            p.nome,
            p.foto,
            p.data_nascimento,
            p.sexo,
            p.status,
            p.turno,
            p.disciplina_id,
            COALESCE(p.aulas, 0) AS aulas,
            e.nome AS nome_escola
          FROM professores p
          LEFT JOIN escolas e ON p.escola_id = e.id
          WHERE p.escola_id = ?
            AND p.status != 'inativo'
            AND EXISTS (
              SELECT 1 FROM professor_vinculos pv
              WHERE pv.professor_id = p.id
                AND pv.escola_id = p.escola_id
                AND pv.ano_letivo = ?
                AND LOWER(pv.turno) = ?
            )
          GROUP BY p.id
          ORDER BY p.nome`,
          [escola_id, anoFiltro, turnoFiltro]
        );
      }
    } else {
      try {
        [rows] = await pool.query(
          `SELECT
            p.id,
            p.cpf,
            p.nome,
            ${apelidoSelect}
            ${vagaSelect}
            p.foto,
            p.data_nascimento,
            p.sexo,
            p.status,
            p.turno,
            p.disciplina_id,
            COALESCE(p.aulas, 0) AS aulas,
            e.nome AS nome_escola
          FROM professores p
          LEFT JOIN escolas e ON p.escola_id = e.id
          WHERE p.escola_id = ?
            AND (
              NOT EXISTS (
                SELECT 1 FROM professor_ano_origem pao
                 WHERE pao.escola_id = p.escola_id
                   AND pao.professor_id = p.id
                   AND pao.criado_ano_letivo > ?
              )
              OR EXISTS (
                SELECT 1 FROM professor_vinculos pv2
                 WHERE pv2.professor_id = p.id
                   AND pv2.escola_id = p.escola_id
                   AND pv2.ano_letivo = ?
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM professor_anos_excluidos pae
               WHERE pae.escola_id = p.escola_id
                 AND pae.professor_id = p.id
                 AND pae.ano_letivo = ?
            )
          GROUP BY p.id
          ORDER BY p.nome`,
          [escola_id, anoFiltro, anoFiltro, anoFiltro]
        );
      } catch (qErr) {
        _profSchemaMetaCache = null;
        console.warn("[GET /professores] Fallback nativo listagem:", qErr.message);
        [rows] = await pool.query(
          `SELECT
            p.id,
            p.cpf,
            p.nome,
            p.foto,
            p.data_nascimento,
            p.sexo,
            p.status,
            p.turno,
            p.disciplina_id,
            COALESCE(p.aulas, 0) AS aulas,
            e.nome AS nome_escola
          FROM professores p
          LEFT JOIN escolas e ON p.escola_id = e.id
          WHERE p.escola_id = ?
          GROUP BY p.id
          ORDER BY p.nome`,
          [escola_id]
        );
      }
    }

    // Busca vínculos regulares e modulações em Turmas de Agrupamento do ano_letivo solicitado em lote
    const profIds = rows.map((r) => r.id);
    const vinculosMap = {};
    const agrupamentosMap = {};
    if (profIds.length) {
      const ph = profIds.map(() => "?").join(",");
      const [[vinRows], [agrRows]] = await Promise.all([
        pool
          .query(
            `SELECT pv.id, pv.professor_id, pv.ano_letivo, pv.turno, pv.disciplina_id, pv.aulas, pv.semestre, pv.status AS vinculo_status,
                    d.nome AS disciplina_nome
               FROM professor_vinculos pv
               LEFT JOIN disciplinas d ON d.id = pv.disciplina_id
              WHERE pv.professor_id IN (${ph}) AND pv.escola_id = ? AND pv.ano_letivo = ?
              ORDER BY pv.turno, pv.semestre, d.nome, pv.id`,
            [...profIds, escola_id, anoFiltro]
          )
          .catch(() => [[]]),
        pool
          .query(
            `SELECT am.professor_id,
                    g.turno,
                    COALESCE(g.semestre, 0) AS semestre,
                    am.disciplina_id,
                    d.nome AS disciplina_nome,
                    SUM(am.aulas) AS aulas,
                    COUNT(DISTINCT g.id) AS qtd_agrupamentos,
                    GROUP_CONCAT(CONCAT(g.nome, ' (', am.aulas, 'h)') ORDER BY g.nome SEPARATOR ', ') AS agrupamentos_nomes
               FROM agrupamento_modulacao am
               JOIN agrupamentos g ON g.id = am.agrupamento_id
               LEFT JOIN disciplinas d ON d.id = am.disciplina_id
              WHERE am.professor_id IN (${ph})
                AND g.escola_id = ?
                AND g.ano_letivo = ?
                AND g.status <> 'ENCERRADO'
              GROUP BY am.professor_id, g.turno, COALESCE(g.semestre, 0), am.disciplina_id, d.nome
              ORDER BY g.turno, COALESCE(g.semestre, 0), d.nome`,
            [...profIds, escola_id, anoFiltro]
          )
          .catch(() => [[]]),
      ]);

      for (const v of vinRows || []) {
        if (!vinculosMap[v.professor_id]) vinculosMap[v.professor_id] = [];
        vinculosMap[v.professor_id].push(v);
      }

      for (const ag of agrRows || []) {
        if (!agrupamentosMap[ag.professor_id]) agrupamentosMap[ag.professor_id] = [];
        agrupamentosMap[ag.professor_id].push({
          professor_id: Number(ag.professor_id),
          turno: ag.turno,
          semestre: Number(ag.semestre) || 0,
          disciplina_id: Number(ag.disciplina_id) || null,
          disciplina_nome: ag.disciplina_nome || "Agrupamento",
          aulas: Number(ag.aulas) || 0,
          qtd_agrupamentos: Number(ag.qtd_agrupamentos) || 1,
          agrupamentos_nomes: ag.agrupamentos_nomes || "",
        });
      }

      // Fallback legado somente para o ano letivo vigente/anterior (jamais projeta legado em ano futuro antes da clonagem)
      if (Object.keys(vinculosMap).length === 0 && anoFiltro <= anoPadrao) {
        const [legRows] = await pool.query(
          `SELECT p.id AS professor_id, p.turno, p.disciplina_id, p.aulas, p.status AS vinculo_status,
                  d.nome AS disciplina_nome
             FROM professores p
             LEFT JOIN disciplinas d ON d.id = p.disciplina_id
            WHERE p.escola_id = ? AND p.disciplina_id IS NOT NULL
            ORDER BY p.nome`,
          [escola_id]
        );
        for (const v of legRows) {
          if (!vinculosMap[v.professor_id]) vinculosMap[v.professor_id] = [];
          vinculosMap[v.professor_id].push(v);
        }
      }
    }

    const result = rows.map((p) => {
      const vincList = vinculosMap[p.id] || [];
      const agrList = agrupamentosMap[p.id] || [];
      const resumoCarga = calcularResumoCargaProfessor(vincList, agrList);
      const aulasCadastroBruta = Math.max(0, Number(p.aulas) || 0);
      const cargaCadastroEfetiva =
        aulasCadastroBruta > 0 ? aulasCadastroBruta : resumoCarga.carga_total;
      return {
        ...normalizarProfessorRowSaida(p),
        aulas: cargaCadastroEfetiva,
        carga_cadastro: cargaCadastroEfetiva,
        carga_cadastro_bruta: aulasCadastroBruta,
        inconsistencia_carga:
          aulasCadastroBruta > 0 && resumoCarga.carga_total > aulasCadastroBruta,
        vinculos: vincList,
        agrupamentos_vinculos: agrList,
        carga_total: resumoCarga.carga_total,
        resumo_carga: resumoCarga,
      };
    });

    res.json(result);
  } catch (err) {
    console.error("Erro ao listar professores:", err);
    res.status(500).json({ message: "Erro ao listar professores." });
  }
});

/* ============================================================================
 * GET /api/professores/:id/modulacoes
 * Retorna as turmas e disciplinas moduladas de um professor específico
 * ========================================================================== */
router.get("/:id/modulacoes", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const escolaId = req.user?.escola_id || req.escola_id;
    const anoMod = normalizarAnoLetivoParam(req.query.ano_letivo || req.query.ano, getAnoLetivoAtual());

    const [rows] = await pool.query(
      `SELECT m.id, m.turma_id, m.disciplina_id, m.aulas,
              t.nome AS turma_nome, t.turno, t.ano, t.serie,
              d.nome AS disciplina_nome
         FROM modulacao m
         JOIN turmas t ON t.id = m.turma_id
         LEFT JOIN disciplinas d ON d.id = m.disciplina_id
        WHERE m.professor_id = ? AND m.escola_id = ? AND CAST(t.ano AS UNSIGNED) = ?
        ORDER BY t.nome, d.nome`,
      [Number(id), Number(escolaId), anoMod]
    );

    return res.json({ ok: true, modulacoes: rows });
  } catch (err) {
    console.error("Erro ao buscar modulações do professor:", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar modulações do professor." });
  }
});

/* ============================================================================
 * POST /api/professores/substituir
 * Substituição de Regência (transfere modulacao e vinculos de professor_origem para professor_destino)
 * ========================================================================== */
router.post("/substituir", autenticarToken, verificarEscola, async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const escolaId = req.user?.escola_id || req.escola_id;
    const {
      professor_origem_id,
      professor_destino_id,
      inativar_origem = true,
      remover_alocacoes_origem = true,
      motivo = "",
      ano_letivo = null,
      ano = null,
    } = req.body;
    const anoSubstituicao = normalizarAnoLetivoParam(ano_letivo || ano, getAnoLetivoAtual());

    if (!professor_origem_id || !professor_destino_id) {
      connection.release();
      return res.status(400).json({ ok: false, message: "Professor de origem e professor substituto são obrigatórios." });
    }

    if (Number(professor_origem_id) === Number(professor_destino_id)) {
      connection.release();
      return res.status(400).json({ ok: false, message: "O professor substituto deve ser diferente do professor de origem." });
    }

    await ensureEtapa4Schema(connection);
    await connection.beginTransaction();

    // 1. Validação de Permissão e Escola
    const [origemRows] = await connection.query(
      "SELECT id, nome, cpf, status FROM professores WHERE id = ? AND escola_id = ?",
      [Number(professor_origem_id), Number(escolaId)]
    );
    const [destinoRows] = await connection.query(
      "SELECT id, nome, cpf, status FROM professores WHERE id = ? AND escola_id = ?",
      [Number(professor_destino_id), Number(escolaId)]
    );

    if (!origemRows.length) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ ok: false, message: "Professor de origem não encontrado nesta escola." });
    }

    if (!destinoRows.length) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ ok: false, message: "Professor substituto não encontrado nesta escola." });
    }

    const professorOrigem = origemRows[0];
    const professorDestino = destinoRows[0];

    if (professorDestino.status !== "ativo") {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ ok: false, message: "O professor substituto precisa estar com status 'ativo'." });
    }

    // 2. Buscar Alocações Atuais do Professor de Origem no ano_letivo alvo (preservando semestre e regime da turma)
    const [modulacoesOrigem] = await connection.query(
      `SELECT m.id, m.escola_id, m.professor_id, m.turma_id, m.disciplina_id, m.aulas, COALESCE(m.semestre, 0) AS semestre,
              t.turno, t.ano, t.regime, t.nome AS turma_nome,
              d.nome AS disciplina_nome, d.carga AS carga_disc,
              (
                SELECT MAX(tc.carga)
                  FROM turma_cargas tc
                 WHERE tc.escola_id = m.escola_id
                   AND tc.turma_id = m.turma_id
                   AND tc.disciplina_id = m.disciplina_id
              ) AS carga_turma
         FROM modulacao m
         JOIN turmas t ON t.id = m.turma_id
         LEFT JOIN disciplinas d ON d.id = m.disciplina_id
        WHERE m.professor_id = ? AND m.escola_id = ? AND CAST(t.ano AS UNSIGNED) = ?`,
      [Number(professor_origem_id), Number(escolaId), anoSubstituicao]
    );

    const [agrupamentosOrigem] = await connection
      .query(
        `SELECT am.id, am.agrupamento_id, am.professor_id, am.disciplina_id, am.aulas,
                a.turno, a.ano_letivo, a.nome AS agrupamento_nome, COALESCE(a.semestre, 0) AS semestre,
                d.nome AS disciplina_nome
           FROM agrupamento_modulacao am
           JOIN agrupamentos a ON a.id = am.agrupamento_id
           LEFT JOIN disciplinas d ON d.id = am.disciplina_id
          WHERE am.escola_id = ? AND am.professor_id = ? AND a.ano_letivo = ? AND a.status <> 'ENCERRADO'`,
        [Number(escolaId), Number(professor_origem_id), anoSubstituicao]
      )
      .catch(() => [[]]);

    if (!modulacoesOrigem.length && !agrupamentosOrigem.length) {
      await connection.rollback();
      connection.release();
      return res.status(200).json({
        ok: false,
        message: `O professor ${professorOrigem.nome} não possui regências/turmas moduladas para transferir.`,
        turmas_transferidas: 0,
        detalhes: []
      });
    }

    // 3. Garantir Vínculos Consolidados do Substituto (professor_vinculos)
    //    - Consolida por (turno, disciplina, semestre_efetivo) somando as aulas (ex.: 1x 30h em vez de 10x 3h)
    //    - Respeita anualidade (turmas.regime <> 'semestral' -> semestre = 0 ANUAL)
    await sincronizarVinculosSubstituicao(connection, {
      escolaId: Number(escolaId),
      professorOrigemId: Number(professor_origem_id),
      professorDestinoId: Number(professor_destino_id),
      modulacoesTransferidas: modulacoesOrigem,
      agrupamentosTransferidos: agrupamentosOrigem,
      anoLetivo: anoSubstituicao,
    });

    // 4. Transferir / Clonar Modulação (modulacao) preservando semestre e evitando duplicidade em turmas anuais
    const detalhes = [];
    for (const mod of modulacoesOrigem) {
      const aulasEfetivas = calcularCargaEfetivaModulacao(mod);
      const semMod = mod.semestre || 0;

      if (!isTurmaSemestral(mod.regime)) {
        const [existAnual] = await connection.query(
          `SELECT id FROM modulacao
            WHERE escola_id = ? AND professor_id = ? AND turma_id = ? AND disciplina_id = ?
            ORDER BY id ASC`,
          [Number(escolaId), Number(professor_destino_id), mod.turma_id, mod.disciplina_id]
        );
        if (existAnual.length >= 1) {
          await connection.query(
            `UPDATE modulacao SET aulas = ? WHERE id = ? AND escola_id = ?`,
            [aulasEfetivas, existAnual[0].id, Number(escolaId)]
          );
          if (existAnual.length > 1) {
            const extraIds = existAnual.slice(1).map((r) => Number(r.id));
            const ph = extraIds.map(() => "?").join(",");
            await connection.query(
              `DELETE FROM modulacao WHERE escola_id = ? AND id IN (${ph})`,
              [Number(escolaId), ...extraIds]
            );
          }
        } else {
          await connection.query(
            `INSERT INTO modulacao (escola_id, professor_id, turma_id, disciplina_id, aulas, semestre)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE aulas = VALUES(aulas)`,
            [Number(escolaId), Number(professor_destino_id), mod.turma_id, mod.disciplina_id, aulasEfetivas, semMod]
          );
        }
      } else {
        await connection.query(
          `INSERT INTO modulacao (escola_id, professor_id, turma_id, disciplina_id, aulas, semestre)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE aulas = VALUES(aulas)`,
          [Number(escolaId), Number(professor_destino_id), mod.turma_id, mod.disciplina_id, aulasEfetivas, semMod]
        );
      }

      const label = mod.disciplina_nome ? `${mod.turma_nome} - ${mod.disciplina_nome}` : mod.turma_nome;
      detalhes.push(label);
    }

    // Se remover_alocacoes_origem === true: Remover apenas as alocações do ano_letivo transferido
    if (remover_alocacoes_origem && modulacoesOrigem.length > 0) {
      const modIdsOrig = modulacoesOrigem.map((m) => Number(m.id)).filter(Boolean);
      if (modIdsOrig.length > 0) {
        const phMod = modIdsOrig.map(() => "?").join(",");
        await connection.query(
          `DELETE FROM modulacao WHERE professor_id = ? AND escola_id = ? AND id IN (${phMod})`,
          [Number(professor_origem_id), Number(escolaId), ...modIdsOrig]
        );
      }
    }

    // Transferir também eventuais agrupamentos (Eletivas / Projetos / IFAs)
    const snapshotAgrupamentoMod = [];
    for (const agr of agrupamentosOrigem) {
      snapshotAgrupamentoMod.push({ ...agr });
      if (remover_alocacoes_origem) {
        await connection
          .query(
            `UPDATE agrupamento_modulacao SET professor_id = ? WHERE id = ? AND escola_id = ?`,
            [Number(professor_destino_id), agr.id, Number(escolaId)]
          )
          .catch(() => {});
      }
      const labelAgr = agr.disciplina_nome
        ? `${agr.agrupamento_nome} - ${agr.disciplina_nome}`
        : agr.agrupamento_nome;
      if (labelAgr) detalhes.push(labelAgr);
    }

    // 4.5. ETAPA 4: Sincroniza também grade_slot (rascunho e publicado) onde não houver colisão
    const snapshotSlots = [];
    let slotsTransferidos = 0;
    try {
      const [resRows] = await connection.query(
        `SELECT id FROM grade_resultado WHERE escola_id = ? AND ano_letivo = ? AND status IN ('rascunho', 'publicado')`,
        [Number(escolaId), anoSubstituicao]
      );
      const resIds = (resRows || []).map((r) => Number(r.id));
      if (resIds.length > 0 && remover_alocacoes_origem) {
        const ph = resIds.map(() => "?").join(",");
        const [slotsOrig] = await connection.query(
          `SELECT id, resultado_id, turma_id, dia_semana, periodo_ordem, disciplina_id, professor_id, origem, locked
             FROM grade_slot WHERE resultado_id IN (${ph}) AND professor_id = ? FOR UPDATE`,
          [...resIds, Number(professor_origem_id)]
        );
        for (const s of slotsOrig || []) {
          const [conf] = await connection.query(
            `SELECT id FROM grade_slot WHERE resultado_id = ? AND professor_id = ? AND dia_semana = ? AND periodo_ordem = ? LIMIT 1`,
            [s.resultado_id, Number(professor_destino_id), s.dia_semana, s.periodo_ordem]
          );
          if (!conf?.length) {
            snapshotSlots.push({ ...s });
            await connection.query(`UPDATE grade_slot SET professor_id = ? WHERE id = ?`, [
              Number(professor_destino_id),
              s.id,
            ]);
            slotsTransferidos++;
          }
        }
      }
    } catch (slotSyncErr) {
      console.warn("[SUBSTITUICAO] Aviso ao sincronizar grade_slot:", slotSyncErr?.message);
    }

    // 5. Inativação da Origem (se solicitado)
    if (inativar_origem) {
      await connection.query(
        `UPDATE professores SET status = 'inativo' WHERE id = ? AND escola_id = ?`,
        [Number(professor_origem_id), Number(escolaId)]
      );
    }

    // 6. Grava auditoria unificada em grade_substituicoes_historico (ETAPA 4)
    try {
      const turnoRef = String(
        modulacoesOrigem[0]?.turno || agrupamentosOrigem[0]?.turno || "matutino"
      ).toLowerCase();
      const anoRef =
        Number(modulacoesOrigem[0]?.ano || agrupamentosOrigem[0]?.ano_letivo) ||
        new Date().getFullYear();
      await connection.query(
        `INSERT INTO grade_substituicoes_historico
           (escola_id, turno, ano_letivo, semestre,
            professor_titular_id, professor_titular_nome, professor_titular_cpf,
            professor_substituto_id, professor_substituto_nome, professor_substituto_cpf,
            motivo, observacao, data_inicio, inativou_titular, status,
            escopo_json, snapshot_reversao_json, realizado_por, realizado_por_nome)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), ?, ?, ?, ?, ?, ?)`,
        [
          Number(escolaId),
          turnoRef,
          anoRef,
          Number(professor_origem_id),
          professorOrigem.nome,
          String(professorOrigem.cpf || "").replace(/\D/g, "") || null,
          Number(professor_destino_id),
          professorDestino.nome,
          String(professorDestino.cpf || "").replace(/\D/g, "") || null,
          inativar_origem ? "TROCA_DEFINITIVA" : "SUBSTITUICAO_TEMPORARIA",
          motivo || "Substituição via Cadastro de Professores",
          inativar_origem ? 1 : 0,
          inativar_origem ? "DEFINITIVA" : "ATIVA",
          JSON.stringify({
            turmas_nomes: [
              ...new Set([
                ...modulacoesOrigem.map((m) => m.turma_nome).filter(Boolean),
                ...agrupamentosOrigem.map((a) => a.agrupamento_nome).filter(Boolean),
              ]),
            ],
            disciplinas_nomes: [
              ...new Set([
                ...modulacoesOrigem.map((m) => m.disciplina_nome).filter(Boolean),
                ...agrupamentosOrigem.map((a) => a.disciplina_nome).filter(Boolean),
              ]),
            ],
            slots_transferidos: slotsTransferidos,
            modulacoes_transferidas: modulacoesOrigem.length,
            agrupamentos_transferidos: agrupamentosOrigem.length,
          }),
          JSON.stringify({
            status_anterior_titular: professorOrigem.status || "ativo",
            slots: snapshotSlots,
            modulacao: modulacoesOrigem,
            agrupamento_modulacao: snapshotAgrupamentoMod,
          }),
          req.user?.id || req.user?.usuario_id || null,
          req.user?.nome || req.user?.email || null,
        ]
      );
    } catch (histErr) {
      console.warn("[SUBSTITUICAO] Aviso ao gravar histórico ETAPA 4:", histErr?.message);
    }

    await connection.commit();
    connection.release();

    // 7. Auditoria / Log
    const totalTransferencias = modulacoesOrigem.length + agrupamentosOrigem.length;
    console.log(
      `[SUBSTITUICAO] Professor ${professorOrigem.nome} (ID: ${professorOrigem.id}) substituído por ${professorDestino.nome} (ID: ${professorDestino.id}). ${totalTransferencias} turmas/agrupamentos transferidos, ${slotsTransferidos} slots de horário atualizados.${motivo ? ` Motivo: ${motivo}` : ""}`
    );

    return res.json({
      ok: true,
      message: "Substituição realizada com sucesso! Diários preservados e quadro de horários atualizado.",
      turmas_transferidas: totalTransferencias,
      slots_horario_atualizados: slotsTransferidos,
      detalhes: [...new Set(detalhes)]
    });

  } catch (err) {
    await connection.rollback();
    connection.release();
    console.error("Erro na substituição de regência:", err);
    return res.status(500).json({ ok: false, message: "Erro interno ao realizar a substituição de regência." });
  }
});

// ────────────────────────────────────────────────
// POST: Upload da foto do professor logado (multi-escola)
// URL pública retornada: /uploads/<CODIGO_ESCOLA>/professores/<arquivo>
// ────────────────────────────────────────────────
router.post(
  "/me/foto",
  autenticarToken,
  verificarEscola,
  profUpload.single("foto"),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "Nenhuma foto enviada." });

    try {
      const apelido = req.__upload_escola_apelido || `escola_${req.user.escola_id}`;
      const profId = req.__upload_prof_id;
      const ext = req.__upload_ext || "jpg";

      if (!profId) {
        return res.status(400).json({ message: "Falha ao identificar professor logado." });
      }

      // caminho relativo (permanece no banco, igual alunos)
      const fotoUrl = `/uploads/${apelido}/professores/${profId}.${ext}`;

      // 1) Se Spaces estiver configurado, sobe o arquivo para lá também (persistência em produção)
      // Key no bucket NÃO tem barra inicial
      const key = fotoUrl.replace(/^\/+/, "");
      const buffer = await fs.promises.readFile(req.file.path);
      await uploadToSpaces({ key, body: buffer, contentType: req.file.mimetype });

      // 2) Atualiza banco com o caminho relativo
      await pool.query(
        "UPDATE professores SET foto = ? WHERE id = ? AND escola_id = ?",
        [fotoUrl, profId, req.user.escola_id]
      );

      return res.json({ foto_url: fotoUrl });
    } catch (err) {
      console.error("Erro ao atualizar foto (me/foto):", err);

      // Diagnóstico temporário (remover depois)
      return res.status(500).json({
        message: "Erro ao atualizar foto do professor.",
        debug: {
          name: err?.name,
          message: err?.message,
          code: err?.code,
          status: err?.$metadata?.httpStatusCode,
        },
      });
    }
  }
);



// ────────────────────────────────────────────────
// GET: Turmas da escola do usuário logado (para contexto de Conteúdos)
// Retorna: { ok: true, turmas: [{ id, nome, ano, serie, turno, etapa }, ...] }
// Observação: por governança, aqui retornamos as turmas da escola (multi-escola via token).
// ────────────────────────────────────────────────
router.get("/me/turmas", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId =
      req.escola_id ||
      req.user?.escola_id ||
      (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);
    const disciplinaFiltrada = req.query.disciplina;

    // Obtém o CPF do professor logado
    let cpf = req.user?.cpf;
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario;

    if (!cpf && userId) {
      const [urows] = await pool.query("SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escolaId || Number.isNaN(Number(escolaId)) || Number(escolaId) <= 0 || !cpf) {
      return res.status(400).json({ ok: false, message: "Token inválido: escola ou cpf ausente." });
    }

    const cleanCpf = String(cpf).replace(/\D/g, "");

    // ─── Ano letivo ──────────────────────────────────────────────────────────
    // Usa ?ano= se fornecido; caso contrário calcula via MAX(t.ano) da modulação,
    // idêntico ao que faz /me/disciplinas — garante consistência entre os dois
    // e robustez quando o ano letivo ≠ ano do calendário.
    let anoLetivo = req.query.ano ? Number(req.query.ano) : null;

    if (!anoLetivo) {
      const [[maxRow]] = await pool.query(
        `SELECT MAX(t.ano) AS max_ano
         FROM turmas t
         JOIN modulacao m ON m.turma_id = t.id
         JOIN professores p ON p.id = m.professor_id
         WHERE p.escola_id = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?`,
        [Number(escolaId), cleanCpf]
      );
      anoLetivo = Number(maxRow?.max_ano) || new Date().getFullYear();
    }

    // ─── Regra de Anualidade vs Semestralidade por Disciplina ──────────────
    // Em turmas com t.regime = 'semestral' (ex: Ensino Médio), a modulação salva aulas
    // por aba (m.semestre = 1 e m.semestre = 2) mesmo para disciplinas ANUAIS.
    // Uma disciplina modulada em (p, t, m) é ANUAL se a turma não for semestral OU
    // se o professor tiver vínculo anual (pv.semestre = 0) para a disciplina/turno
    // sem possuir vínculo semestral (pv.semestre IN (1, 2)) para a mesma disciplina/turno.
    const isDiscAnualSql = `(
      LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
      OR (
        EXISTS (
          SELECT 1 FROM professor_vinculos pv0
          WHERE pv0.professor_id = p.id
            AND pv0.disciplina_id = m.disciplina_id
            AND LOWER(pv0.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
            AND pv0.escola_id = p.escola_id
            AND pv0.ano_letivo = CAST(t.ano AS UNSIGNED)
            AND pv0.semestre = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM professor_vinculos pvs
          WHERE pvs.professor_id = p.id
            AND pvs.disciplina_id = m.disciplina_id
            AND LOWER(pvs.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
            AND pvs.escola_id = p.escola_id
            AND pvs.ano_letivo = CAST(t.ano AS UNSIGNED)
            AND pvs.semestre IN (1, 2)
        )
      )
    )`;

    // ─── Query principal ─────────────────────────────────────────────────────
    // Unifica:
    // 1) Turmas Regulares em que o professor está modulado
    // 2) Turmas de Agrupamento (Eletivas / IFAs / Projetos)
    let sqlRegular = `
      SELECT DISTINCT
        t.id,
        t.nome,
        t.ano,
        t.serie,
        t.turno,
        t.etapa,
        CASE
          WHEN ${isDiscAnualSql} THEN 'anual'
          ELSE 'semestral'
        END AS regime,
        CASE
          WHEN ${isDiscAnualSql} THEN 0
          ELSE COALESCE(m.semestre, 0)
        END AS semestre,
        FALSE AS is_agrupamento,
        NULL AS agrupamento_tipo
      FROM turmas t
      JOIN modulacao m ON m.turma_id = t.id
      JOIN professores p ON p.id = m.professor_id
    `;
    const paramsRegular = [];
    if (disciplinaFiltrada) {
      sqlRegular += ` JOIN disciplinas d ON d.id = m.disciplina_id AND d.nome = ? `;
      paramsRegular.push(disciplinaFiltrada);
    }
    sqlRegular += `
      WHERE p.escola_id = ?
        AND t.ano = ?
        AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
    `;
    paramsRegular.push(Number(escolaId), anoLetivo, cleanCpf);

    let sqlAgrupamento = `
      SELECT DISTINCT
        g.id,
        g.nome,
        g.ano_letivo AS ano,
        NULL AS serie,
        g.turno,
        COALESCE(e.nome, 'MÉDIO') AS etapa,
        CASE WHEN COALESCE(g.semestre, 0) IN (1, 2) THEN 'semestral' ELSE 'anual' END AS regime,
        COALESCE(g.semestre, 0) AS semestre,
        TRUE AS is_agrupamento,
        g.tipo AS agrupamento_tipo
      FROM agrupamentos g
      JOIN agrupamento_modulacao am ON am.agrupamento_id = g.id
      JOIN professores p ON p.id = am.professor_id
      LEFT JOIN etapas e ON e.id = g.etapa_id
    `;
    const paramsAgrupamento = [];
    if (disciplinaFiltrada) {
      sqlAgrupamento += ` JOIN disciplinas d ON d.id = am.disciplina_id AND d.nome = ? `;
      paramsAgrupamento.push(disciplinaFiltrada);
    }
    sqlAgrupamento += `
      WHERE g.escola_id = ?
        AND g.ano_letivo = ?
        AND g.status <> 'ENCERRADO'
        AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
    `;
    paramsAgrupamento.push(Number(escolaId), anoLetivo, cleanCpf);

    let rows = [];
    try {
      const fullSql = `(${sqlRegular}) UNION ALL (${sqlAgrupamento})`;
      const fullParams = [...paramsRegular, ...paramsAgrupamento];
      const [allRows] = await pool.query(fullSql, fullParams);
      rows = allRows;
    } catch (uErr) {
      console.warn("[me/turmas] Fallback sem UNION agrupamentos:", uErr.message);
      const [regRows] = await pool.query(sqlRegular, paramsRegular);
      rows = regRows;
    }

    const turmas = Array.isArray(rows)
      ? rows
          .map((r) => ({
            id: Number(r?.id),
            nome: String(r?.nome || "").trim(),
            ano: r?.ano != null ? Number(r.ano) : null,
            serie: String(r?.serie || "").trim() || null,
            turno: String(r?.turno || "").trim() || null,
            etapa: String(r?.etapa || "").trim() || null,
            regime: String(r?.regime || "anual").trim().toLowerCase(),
            semestre: Number(r?.semestre ?? 0),
            is_agrupamento: Boolean(r?.is_agrupamento),
            agrupamento_tipo: r?.agrupamento_tipo || null,
          }))
          .filter((t) => Number.isFinite(t.id) && t.nome)
      : [];

    turmas.sort((a, b) => {
      if (b.ano !== a.ano) return (b.ano || 0) - (a.ano || 0);
      if (a.is_agrupamento !== b.is_agrupamento) return a.is_agrupamento ? 1 : -1;
      const cmp = a.nome.localeCompare(b.nome);
      if (cmp !== 0) return cmp;
      return (a.semestre || 0) - (b.semestre || 0);
    });

    return res.json({ ok: true, turmas });
  } catch (err) {
    console.error("Erro ao buscar turmas (me/turmas):", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar turmas da escola." });
  }
});


// ────────────────────────────────────────────────
// GET: Professor IDs do professor logado (para módulo Gabarito)
// Retorna: { ok: true, professor_ids: [5, 12, …], usuario_id, related_usuario_ids, perfil, is_gestao, nome }
// Resolve via helper unificado (CPF + contas irmãs + cura segura de nome único na escola)
// ────────────────────────────────────────────────
router.get("/me/id", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const ident = await resolverIdentidadeCorretorLogado(pool, req);
    if (!ident.escolaId || (!ident.usuarioId && !ident.cleanCpf)) {
      return res.status(400).json({ ok: false, message: "Token inválido: usuário/escola ausentes." });
    }

    return res.json({
      ok: true,
      professor_ids: ident.professorIds,
      usuario_id: ident.usuarioId,
      related_usuario_ids: ident.relatedUsuarioIds,
      perfil: ident.perfil,
      is_gestao: ident.isGestao,
      nome: ident.nome,
    });
  } catch (err) {
    console.error("Erro ao buscar professor_id (me/id):", err);
    return res.status(500).json({ ok: false, message: "Erro ao resolver professor." });
  }
});


// ────────────────────────────────────────────────
// GET: Disciplinas do professor logado (para contexto de Conteúdos)
// Retorna: { ok: true, disciplinas: [{ id, nome }, ...] }
// ────────────────────────────────────────────────
router.get("/me/disciplinas", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId =
      req.escola_id ||
      req.user?.escola_id ||
      (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);

    // 1) tenta cpf no token
    let cpf = req.user?.cpf;

    // 2) fallback: pega cpf no banco via id do usuário (caso o token não traga cpf)
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario ||
      req.user?.uid ||
      req.user?.sub ||
      req.user?.user?.id ||
      req.user?.usuario?.id ||
      req.user?.usuarioId;

    if (!cpf && userId) {
      const [urows] = await pool.query(
        "SELECT cpf FROM usuarios WHERE id = ? LIMIT 1",
        [userId]
      );
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escolaId || !cpf) {
      return res.status(400).json({ ok: false, message: "Token inválido: cpf/escola ausentes." });
    }

    // ✅ Fonte de verdade ÚNICA: modulacao + turmas.
    // Usa MAX(t.ano) para pegar o ano letivo mais recente com dados reais — robusto
    // mesmo se as turmas estiverem cadastradas como 2025 ou 2026.
    // NÃO usa professores.disciplina_id pois essa tabela tem 1 linha por disciplina
    // histórica do professor (não reflete o vínculo atual).
    const cleanCpf = String(cpf).replace(/\D/g, "");

    // ─── Ano letivo ──────────────────────────────────────────────────────────
    // Considera turmas regulares e agrupamentos
    let anoLetivo = req.query.ano ? Number(req.query.ano) : null;
    if (!anoLetivo) {
      const [[maxRowT]] = await pool.query(
        `SELECT MAX(t.ano) AS max_ano
         FROM turmas t
         JOIN modulacao m ON m.turma_id = t.id
         JOIN professores p ON p.id = m.professor_id
         WHERE p.escola_id = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?`,
        [Number(escolaId), cleanCpf]
      );
      let maxAgr = null;
      try {
        const [[maxRowA]] = await pool.query(
          `SELECT MAX(g.ano_letivo) AS max_ano
           FROM agrupamentos g
           JOIN agrupamento_modulacao am ON am.agrupamento_id = g.id
           JOIN professores p ON p.id = am.professor_id
           WHERE p.escola_id = ?
             AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?`,
          [Number(escolaId), cleanCpf]
        );
        maxAgr = maxRowA?.max_ano;
      } catch (_) {}
      anoLetivo = Math.max(Number(maxRowT?.max_ano) || 0, Number(maxAgr) || 0) || new Date().getFullYear();
    }

    const sqlRegular = `
      SELECT DISTINCT d.id AS id, d.nome AS nome
      FROM professores p
      JOIN modulacao m   ON m.professor_id = p.id
      JOIN turmas t      ON t.id = m.turma_id
      JOIN disciplinas d ON d.id = m.disciplina_id
      WHERE p.escola_id = ?
        AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
        AND t.escola_id = ?
        AND t.ano = ?
    `;

    const sqlAgrupamento = `
      SELECT DISTINCT d.id AS id, d.nome AS nome
      FROM professores p
      JOIN agrupamento_modulacao am ON am.professor_id = p.id
      JOIN agrupamentos g          ON g.id = am.agrupamento_id
      JOIN disciplinas d           ON d.id = am.disciplina_id
      WHERE p.escola_id = ?
        AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
        AND g.escola_id = ?
        AND g.ano_letivo = ?
        AND g.status <> 'ENCERRADO'
    `;

    let rows = [];
    try {
      const fullSql = `(${sqlRegular}) UNION (${sqlAgrupamento}) ORDER BY nome ASC`;
      const [allRows] = await pool.query(fullSql, [
        Number(escolaId), cleanCpf, Number(escolaId), anoLetivo,
        Number(escolaId), cleanCpf, Number(escolaId), anoLetivo
      ]);
      rows = allRows;
    } catch (uErr) {
      console.warn("[me/disciplinas] Fallback sem UNION agrupamentos:", uErr.message);
      const [regRows] = await pool.query(sqlRegular + " ORDER BY nome ASC", [
        Number(escolaId), cleanCpf, Number(escolaId), anoLetivo
      ]);
      rows = regRows;
    }





    const disciplinas = Array.isArray(rows)
      ? rows
          .map((r) => ({
            id: Number(r?.id),
            nome: String(r?.nome || "").trim(),
          }))
          .filter((d) => Number.isFinite(d.id) && d.nome)
      : [];

    return res.json({ ok: true, disciplinas });







  } catch (err) {
    console.error("Erro ao buscar disciplinas do professor (me/disciplinas):", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar disciplinas do professor." });
  }
});

// ────────────────────────────────────────────────
// PROFESSORES + CHAMADA DIGITAL (Multi-Escola + Governança Ano Letivo + Grade Horária)
// Integração direta com:
// - governanca_ano_letivo_periodos (datas de início e término de cada bimestre/semestre)
// - governanca_ano_letivo_excecoes (feriados/recessos status_letivo=0 e sábados letivos status_letivo=1)
// - governanca_ano_letivo_horarios + grade_base (quantidade de aulas e horário início/fim por turno)
// - grade_resultado + grade_slot (horário individual do professor: dias da semana, aulas e turmas)
// - professores_chamada_aulas (persistência das chamadas lançadas pelo professor)
// ────────────────────────────────────────────────
let _chamadaTableReady = false;
async function ensureChamadaTable() {
  if (_chamadaTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS professores_chamada_aulas (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      ano_letivo SMALLINT NOT NULL DEFAULT 2026,
      bimestre VARCHAR(30) NOT NULL,
      turma_id INT NOT NULL,
      is_agrupamento TINYINT(1) NOT NULL DEFAULT 0,
      disciplina VARCHAR(150) NOT NULL,
      data_aula DATE NOT NULL,
      ordem_aula TINYINT NOT NULL DEFAULT 1,
      horario_inicio VARCHAR(10) DEFAULT NULL,
      horario_fim VARCHAR(10) DEFAULT NULL,
      confirmada TINYINT(1) NOT NULL DEFAULT 1,
      faltas_json JSON DEFAULT NULL,
      professor_usuario_id INT DEFAULT NULL,
      professor_nome VARCHAR(200) DEFAULT NULL,
      educadf_exportado_em DATETIME DEFAULT NULL,
      educadf_status VARCHAR(30) DEFAULT NULL,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_chamada_aula_v2 (escola_id, ano_letivo, turma_id, is_agrupamento, disciplina, data_aula, ordem_aula),
      INDEX idx_chamada_contexto (escola_id, ano_letivo, turma_id, is_agrupamento, disciplina, bimestre)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  try {
    await pool.query(
      `ALTER TABLE professores_chamada_aulas ADD COLUMN IF NOT EXISTS is_agrupamento TINYINT(1) NOT NULL DEFAULT 0 AFTER turma_id`
    );
  } catch {
    try {
      await pool.query(
        `ALTER TABLE professores_chamada_aulas ADD COLUMN is_agrupamento TINYINT(1) NOT NULL DEFAULT 0 AFTER turma_id`
      );
    } catch (_) {}
  }
  try {
    await pool.query(
      `ALTER TABLE professores_chamada_aulas ADD COLUMN IF NOT EXISTS educadf_exportado_em DATETIME DEFAULT NULL AFTER professor_nome`
    );
  } catch {
    try {
      await pool.query(
        `ALTER TABLE professores_chamada_aulas ADD COLUMN educadf_exportado_em DATETIME DEFAULT NULL AFTER professor_nome`
      );
    } catch (_) {}
  }
  try {
    await pool.query(
      `ALTER TABLE professores_chamada_aulas ADD COLUMN IF NOT EXISTS educadf_status VARCHAR(30) DEFAULT NULL AFTER educadf_exportado_em`
    );
  } catch {
    try {
      await pool.query(
        `ALTER TABLE professores_chamada_aulas ADD COLUMN educadf_status VARCHAR(30) DEFAULT NULL AFTER educadf_exportado_em`
      );
    } catch (_) {}
  }
  // Migra chave única legada (sem is_agrupamento) para uk_chamada_aula_v2 (isolando Turmas Regulares de Agrupamentos com mesmo ID)
  try {
    await pool.query(
      `ALTER TABLE professores_chamada_aulas ADD UNIQUE KEY uk_chamada_aula_v2 (escola_id, ano_letivo, turma_id, is_agrupamento, disciplina, data_aula, ordem_aula)`
    );
  } catch (_) {}
  try {
    await pool.query(`ALTER TABLE professores_chamada_aulas DROP INDEX uk_chamada_aula`);
  } catch (_) {}
  _chamadaTableReady = true;
}

async function carregarGovernancaAnoLetivoEscola(escolaId, anoLetivo) {
  let periodos = [];
  let excecoes = [];
  let horarios = [];

  try {
    const [pRows] = await pool.query(
      `SELECT id, tipo, numero,
              DATE_FORMAT(data_inicio, '%Y-%m-%d') AS data_inicio,
              DATE_FORMAT(data_fim, '%Y-%m-%d') AS data_fim,
              atualizado_por_nome,
              DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
       FROM governanca_ano_letivo_periodos
       WHERE escola_id = ? AND ano_letivo = ?
       ORDER BY tipo ASC, numero ASC`,
      [escolaId, anoLetivo]
    );
    periodos = pRows || [];
  } catch (_) {}

  try {
    const [eRows] = await pool.query(
      `SELECT id, tipo, numero,
              DATE_FORMAT(data, '%Y-%m-%d') AS data,
              status_letivo, motivo, usuario_nome,
              DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
       FROM governanca_ano_letivo_excecoes
       WHERE escola_id = ? AND ano_letivo = ?
       ORDER BY data ASC`,
      [escolaId, anoLetivo]
    );
    excecoes = eRows || [];
  } catch (_) {}

  const turnosComGov = new Set();
  try {
    const [hRows] = await pool.query(
      `SELECT id, turno, quantidade_aulas, aulas_json, atualizado_por_nome,
              DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
       FROM governanca_ano_letivo_horarios
       WHERE escola_id = ? AND ano_letivo = ?
       ORDER BY turno ASC`,
      [escolaId, anoLetivo]
    );
    horarios = (hRows || []).map((r) => {
      let aulas = [];
      try {
        aulas = typeof r.aulas_json === "string" ? JSON.parse(r.aulas_json) : (r.aulas_json || []);
      } catch {
        aulas = [];
      }
      const tNorm = String(r.turno || "").toLowerCase().trim();
      if (tNorm && Array.isArray(aulas) && aulas.length > 0) {
        turnosComGov.add(tNorm);
      }
      return {
        id: r.id,
        turno: r.turno,
        quantidade_aulas: Number(r.quantidade_aulas) || aulas.length,
        aulas: Array.isArray(aulas) ? aulas : [],
        origem: "governanca",
        atualizado_por_nome: r.atualizado_por_nome,
        atualizado_em_fmt: r.atualizado_em_fmt,
      };
    });
  } catch (_) {}

  // Fallback secundário: grade_base (Secretaria > Horários) para turnos sem registro direto na Governança
  try {
    const [gbRows] = await pool.query(
      `SELECT LOWER(turno) AS turno, periodo_ordem AS numero,
              TIME_FORMAT(hora_inicio, '%H:%i') AS inicio,
              TIME_FORMAT(hora_fim, '%H:%i') AS fim
         FROM grade_base
        WHERE escola_id = ?
        ORDER BY turno ASC, dia_semana ASC, periodo_ordem ASC`,
      [escolaId]
    );
    const porTurnoGb = new Map();
    for (const gb of gbRows || []) {
      const t = String(gb.turno || "").toLowerCase().trim();
      const num = Number(gb.numero);
      if (!t || turnosComGov.has(t) || !num) continue;
      if (!porTurnoGb.has(t)) porTurnoGb.set(t, new Map());
      const m = porTurnoGb.get(t);
      if (!m.has(num) && gb.inicio && gb.fim) {
        m.set(num, { numero: num, inicio: gb.inicio, fim: gb.fim });
      }
    }
    for (const [t, mapaAulas] of porTurnoGb.entries()) {
      const aulasArr = Array.from(mapaAulas.values()).sort((a, b) => a.numero - b.numero);
      if (aulasArr.length > 0) {
        horarios.push({
          id: null,
          turno: t,
          quantidade_aulas: aulasArr.length,
          aulas: aulasArr,
          origem: "grade_base",
          atualizado_por_nome: "Secretaria > Horários",
          atualizado_em_fmt: null,
        });
      }
    }
  } catch (_) {}

  return { periodos, excecoes, horarios };
}

/**
 * Conecta SECRETARIA + HORÁRIOS (`grade_resultado` + `grade_slot`) direto na CHAMADA.
 * Retorna todos os slots da grade horária do professor logado (ou da turma/disciplina consultada
 * pela gestão), incluindo mapeamento automático para Agrupamentos / IFAs / Eletivas.
 */
async function carregarGradeHorariaProfessorChamada(
  escolaId,
  reqUser,
  governancaHorarios = [],
  turmaIdFiltro = 0,
  disciplinaFiltro = "",
  isAgrupamentoFiltro = false
) {
  const normTexto = (s) =>
    String(s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  // Mapa rápido de horários por turno e ordem: mapaHorarios[turno][ordem] = { inicio, fim }
  const mapaHorarios = {};
  for (const hTurno of governancaHorarios || []) {
    const tKey = String(hTurno?.turno || "").toLowerCase().trim();
    if (!tKey) continue;
    if (!mapaHorarios[tKey]) mapaHorarios[tKey] = {};
    for (let i = 0; i < (hTurno.aulas || []).length; i++) {
      const a = hTurno.aulas[i] || {};
      const ord = Number(a.numero || a.ordem || i + 1);
      if (ord > 0 && a.inicio) {
        mapaHorarios[tKey][ord] = {
          inicio: String(a.inicio).trim().slice(0, 5),
          fim: a.fim ? String(a.fim).trim().slice(0, 5) : null,
        };
      }
    }
  }

  // 1) Resolve o(s) ID(s) do professor logado via CPF
  let cpf = reqUser?.cpf || null;
  const userId =
    reqUser?.id ||
    reqUser?.usuario_id ||
    reqUser?.userId ||
    reqUser?.usuarioId ||
    reqUser?.user_id ||
    reqUser?.id_usuario ||
    reqUser?.sub ||
    null;

  if (!cpf && userId) {
    try {
      const [urows] = await pool.query("SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      if (urows?.[0]?.cpf) cpf = String(urows[0].cpf);
    } catch (_) {}
  }

  const cleanCpf = String(cpf || "").replace(/\D/g, "");
  let profRows = [];
  if (cleanCpf) {
    try {
      const [byCpf] = await pool.query(
        `SELECT id, nome, cpf
           FROM professores
          WHERE escola_id = ?
            AND REPLACE(REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?`,
        [escolaId, cleanCpf]
      );
      profRows = byCpf || [];
    } catch (_) {}
  }

  // Se o usuário logado for da Gestão e não tiver registro em `professores`, mas selecionou turma_id + disciplina,
  // descobre o professor titular daquela turma/disciplina na modulação ou na própria grade_slot
  if (profRows.length === 0 && turmaIdFiltro > 0 && disciplinaFiltro) {
    try {
      if (isAgrupamentoFiltro) {
        const [pAgr] = await pool.query(
          `SELECT DISTINCT p.id, p.nome, p.cpf
             FROM agrupamento_modulacao am
             JOIN professores p ON p.id = am.professor_id
             JOIN disciplinas d ON d.id = am.disciplina_id
            WHERE am.agrupamento_id = ? AND p.escola_id = ? AND d.nome = ?
            LIMIT 5`,
          [turmaIdFiltro, escolaId, disciplinaFiltro]
        );
        if (pAgr?.length) profRows = pAgr;
      } else {
        const [pMod] = await pool.query(
          `SELECT DISTINCT p.id, p.nome, p.cpf
             FROM modulacao m
             JOIN professores p ON p.id = m.professor_id
             JOIN disciplinas d ON d.id = m.disciplina_id
            WHERE m.turma_id = ? AND m.escola_id = ? AND d.nome = ?
            LIMIT 5`,
          [turmaIdFiltro, escolaId, disciplinaFiltro]
        );
        if (pMod?.length) profRows = pMod;
      }
    } catch (_) {}
  }

  const profIds = Array.from(new Set(profRows.map((p) => Number(p.id)).filter(Boolean)));
  const professorNome = profRows[0]?.nome || null;

  // 2) Busca os resultados ativos de grade_resultado por turno no ano letivo da turma/chamada (isola 2026 de rascunhos de 2027)
  let resultadosAtivos = [];
  try {
    let anoChamada = getAnoLetivoAtual();
    if (turmaIdFiltro > 0) {
      if (isAgrupamentoFiltro) {
        const [[agRow]] = await pool.query("SELECT ano_letivo FROM agrupamentos WHERE id = ? AND escola_id = ? LIMIT 1", [turmaIdFiltro, escolaId]);
        if (agRow?.ano_letivo) anoChamada = normalizarAnoLetivoParam(agRow.ano_letivo, anoChamada);
      } else {
        const [[tRow]] = await pool.query("SELECT ano FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1", [turmaIdFiltro, escolaId]);
        if (tRow?.ano) anoChamada = normalizarAnoLetivoParam(tRow.ano, anoChamada);
      }
    }
    const [resRows] = await pool.query(
      `SELECT id, LOWER(turno) AS turno, status, version,
              DATE_FORMAT(COALESCE(published_at, updated_at), '%d/%m/%Y %H:%i') AS atualizado_em_fmt
         FROM grade_resultado
        WHERE escola_id = ? AND ano_letivo = ? AND status IN ('publicado', 'rascunho')
        ORDER BY turno ASC, FIELD(status, 'publicado', 'rascunho'), id DESC`,
      [escolaId, anoChamada]
    );
    resultadosAtivos = resRows || [];
  } catch (_) {
    return {
      possui_grade: false,
      professor_nome: professorNome,
      slots: [],
      slots_contexto: [],
      dias_semana_contexto: [],
      ordens_por_dia_contexto: {},
    };
  }

  if (resultadosAtivos.length === 0) {
    return {
      possui_grade: false,
      professor_nome: professorNome,
      slots: [],
      slots_contexto: [],
      dias_semana_contexto: [],
      ordens_por_dia_contexto: {},
    };
  }

  // Escolhe 1 resultado por turno (o 'publicado' se tiver slots do professor/turma, senão o 'rascunho')
  const resIds = resultadosAtivos.map((r) => Number(r.id)).filter(Boolean);
  const phRes = resIds.map(() => "?").join(",");

  let rawSlots = [];
  try {
    if (profIds.length > 0) {
      const phProf = profIds.map(() => "?").join(",");
      const [sRows] = await pool.query(
        `SELECT
           gs.resultado_id,
           LOWER(gr.turno) AS resultado_turno,
           gr.status AS status_grade,
           gs.turma_id,
           t.nome AS turma_nome,
           LOWER(COALESCE(t.turno, gr.turno)) AS turma_turno,
           gs.dia_semana,
           gs.periodo_ordem,
           gs.disciplina_id,
           d.nome AS disciplina_nome,
           d.abreviatura AS disciplina_sigla,
           gs.professor_id
         FROM grade_slot gs
         JOIN grade_resultado gr ON gr.id = gs.resultado_id
         LEFT JOIN turmas t ON t.id = gs.turma_id
         LEFT JOIN disciplinas d ON d.id = gs.disciplina_id
        WHERE gs.resultado_id IN (${phRes})
          AND gs.professor_id IN (${phProf})
        ORDER BY gs.dia_semana ASC, gs.periodo_ordem ASC`,
        [...resIds, ...profIds]
      );
      rawSlots = sRows || [];
    } else if (turmaIdFiltro > 0) {
      // Gestor visualizando turma sem professor identificado: busca slots da própria turma
      const [sRows] = await pool.query(
        `SELECT
           gs.resultado_id,
           LOWER(gr.turno) AS resultado_turno,
           gr.status AS status_grade,
           gs.turma_id,
           t.nome AS turma_nome,
           LOWER(COALESCE(t.turno, gr.turno)) AS turma_turno,
           gs.dia_semana,
           gs.periodo_ordem,
           gs.disciplina_id,
           d.nome AS disciplina_nome,
           d.abreviatura AS disciplina_sigla,
           gs.professor_id
         FROM grade_slot gs
         JOIN grade_resultado gr ON gr.id = gs.resultado_id
         LEFT JOIN turmas t ON t.id = gs.turma_id
         LEFT JOIN disciplinas d ON d.id = gs.disciplina_id
        WHERE gs.resultado_id IN (${phRes})
          AND gs.turma_id = ?
        ORDER BY gs.dia_semana ASC, gs.periodo_ordem ASC`,
        [...resIds, turmaIdFiltro]
      );
      rawSlots = sRows || [];
    }
  } catch (_) {}

  // Filtra para manter apenas o melhor resultado de cada turno (publicado > rascunho)
  const slotsPorResultado = new Map();
  for (const s of rawSlots) {
    const rid = Number(s.resultado_id);
    if (!slotsPorResultado.has(rid)) slotsPorResultado.set(rid, []);
    slotsPorResultado.get(rid).push(s);
  }

  const resultadosPorTurno = new Map();
  for (const r of resultadosAtivos) {
    const t = String(r.turno || "").toLowerCase().trim();
    if (!resultadosPorTurno.has(t)) resultadosPorTurno.set(t, []);
    resultadosPorTurno.get(t).push(r);
  }

  const slotsEscolhidos = [];
  for (const [, cands] of resultadosPorTurno.entries()) {
    const pub = cands.find((c) => c.status === "publicado" && (slotsPorResultado.get(Number(c.id)) || []).length > 0);
    const draft = cands.find((c) => c.status === "rascunho" && (slotsPorResultado.get(Number(c.id)) || []).length > 0);
    const chosen = pub || draft;
    if (chosen) {
      slotsEscolhidos.push(...(slotsPorResultado.get(Number(chosen.id)) || []));
    }
  }

  // 3) Mapeia Agrupamentos do professor (caso o professor lecione em Agrupamento/IFA cujos slots estão nas turmas_origem)
  const mapaTurmaOrigemParaAgrupamentos = new Map();
  if (profIds.length > 0) {
    try {
      const phProf = profIds.map(() => "?").join(",");
      const [agrRows] = await pool.query(
        `SELECT
           g.id AS agrupamento_id,
           g.nome AS agrupamento_nome,
           LOWER(g.turno) AS agrupamento_turno,
           am.disciplina_id,
           d.nome AS disciplina_nome,
           GROUP_CONCAT(DISTINCT aa.turma_origem_id) AS turmas_origem_csv
         FROM agrupamentos g
         JOIN agrupamento_modulacao am ON am.agrupamento_id = g.id
         LEFT JOIN disciplinas d ON d.id = am.disciplina_id
         LEFT JOIN agrupamento_alunos aa ON aa.agrupamento_id = g.id AND aa.status = 'ativo'
        WHERE g.escola_id = ?
          AND COALESCE(g.status, 'ATIVO') <> 'ENCERRADO'
          AND am.professor_id IN (${phProf})
        GROUP BY g.id, am.disciplina_id`,
        [escolaId, ...profIds]
      );
      for (const ar of agrRows || []) {
        const origens = String(ar.turmas_origem_csv || "")
          .split(",")
          .map(Number)
          .filter((n) => n > 0);
        for (const tid of origens) {
          if (!mapaTurmaOrigemParaAgrupamentos.has(tid)) {
            mapaTurmaOrigemParaAgrupamentos.set(tid, []);
          }
          mapaTurmaOrigemParaAgrupamentos.get(tid).push({
            agrupamento_id: Number(ar.agrupamento_id),
            agrupamento_nome: ar.agrupamento_nome,
            agrupamento_turno: ar.agrupamento_turno,
            disciplina_id: Number(ar.disciplina_id),
            disciplina_nome: ar.disciplina_nome || "",
          });
        }
      }
    } catch (_) {}
  }

  // Formata os slots finais (incluindo espelhamento para agrupamento quando aplicável)
  const slotsFormatados = [];
  const seenKeys = new Set();

  for (const s of slotsEscolhidos) {
    const turnoKey = String(s.turma_turno || s.resultado_turno || "matutino").toLowerCase().trim();
    const dia = Number(s.dia_semana);
    const ordem = Number(s.periodo_ordem);
    const hInfo = mapaHorarios[turnoKey]?.[ordem] || null;

    const itemReg = {
      turma_id: Number(s.turma_id),
      turma_nome: s.turma_nome || `Turma ${s.turma_id}`,
      is_agrupamento: false,
      turno: turnoKey,
      dia_semana: dia,
      periodo_ordem: ordem,
      hora_inicio: hInfo?.inicio || null,
      hora_fim: hInfo?.fim || null,
      disciplina_id: Number(s.disciplina_id),
      disciplina_nome: s.disciplina_nome || "",
      disciplina_sigla: s.disciplina_sigla || "",
      status_grade: s.status_grade || "publicado",
    };
    const kReg = `reg_${itemReg.turma_id}_${itemReg.disciplina_id}_${dia}_${ordem}`;
    if (!seenKeys.has(kReg)) {
      seenKeys.add(kReg);
      slotsFormatados.push(itemReg);
    }

    // Se esta turma_id faz parte de um agrupamento do professor na mesma disciplina, espelha para o agrupamento
    const agrs = mapaTurmaOrigemParaAgrupamentos.get(Number(s.turma_id)) || [];
    for (const ag of agrs) {
      if (
        ag.disciplina_id === Number(s.disciplina_id) ||
        normTexto(ag.disciplina_nome) === normTexto(s.disciplina_nome)
      ) {
        const kAgr = `agr_${ag.agrupamento_id}_${ag.disciplina_id}_${dia}_${ordem}`;
        if (!seenKeys.has(kAgr)) {
          seenKeys.add(kAgr);
          slotsFormatados.push({
            turma_id: ag.agrupamento_id,
            turma_nome: ag.agrupamento_nome,
            is_agrupamento: true,
            turno: ag.agrupamento_turno || turnoKey,
            dia_semana: dia,
            periodo_ordem: ordem,
            hora_inicio: hInfo?.inicio || null,
            hora_fim: hInfo?.fim || null,
            disciplina_id: ag.disciplina_id,
            disciplina_nome: ag.disciplina_nome || s.disciplina_nome || "",
            disciplina_sigla: s.disciplina_sigla || "",
            status_grade: s.status_grade || "publicado",
          });
        }
      }
    }
  }

  // 4) Filtra os slots específicos para (turmaIdFiltro + disciplinaFiltro) se fornecidos
  const discAlvoNorm = normTexto(disciplinaFiltro);
  let slotsContexto = [];
  if (turmaIdFiltro > 0) {
    slotsContexto = slotsFormatados.filter((sl) => {
      if (Number(sl.turma_id) !== Number(turmaIdFiltro)) return false;
      if (!discAlvoNorm) return true;
      const slDiscNorm = normTexto(sl.disciplina_nome);
      return (
        slDiscNorm === discAlvoNorm ||
        slDiscNorm.includes(discAlvoNorm) ||
        discAlvoNorm.includes(slDiscNorm)
      );
    });

    // Fallback: se o professor só leciona 1 disciplina nessa turma na grade, usa os slots dessa turma
    if (slotsContexto.length === 0) {
      const daTurma = slotsFormatados.filter((sl) => Number(sl.turma_id) === Number(turmaIdFiltro));
      const discsDistintas = new Set(daTurma.map((sl) => sl.disciplina_id));
      if (discsDistintas.size === 1) {
        slotsContexto = daTurma;
      }
    }
  }

  const diasSemanaContexto = Array.from(
    new Set(slotsContexto.map((s) => Number(s.dia_semana)).filter((d) => d >= 1 && d <= 6))
  ).sort((a, b) => a - b);

  const ordensPorDiaContexto = {};
  for (const s of slotsContexto) {
    const d = Number(s.dia_semana);
    if (!ordensPorDiaContexto[d]) ordensPorDiaContexto[d] = [];
    if (!ordensPorDiaContexto[d].includes(Number(s.periodo_ordem))) {
      ordensPorDiaContexto[d].push(Number(s.periodo_ordem));
    }
  }
  for (const d of Object.keys(ordensPorDiaContexto)) {
    ordensPorDiaContexto[d].sort((a, b) => a - b);
  }

  return {
    possui_grade: slotsFormatados.length > 0,
    professor_nome: professorNome,
    slots: slotsFormatados,
    slots_contexto: slotsContexto,
    dias_semana_contexto: diasSemanaContexto,
    ordens_por_dia_contexto: ordensPorDiaContexto,
  };
}

function validarDataLetivaGovernanca(dataIso, bimestreStr, governanca) {
  if (!dataIso || !/^\d{4}-\d{2}-\d{2}$/.test(dataIso)) {
    return { valido: false, motivo: "Data inválida. Use o formato AAAA-MM-DD." };
  }
  const [y, m, d] = dataIso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay(); // 0=Dom, 1..5=Seg..Sex, 6=Sáb

  if (dow === 0) {
    return { valido: false, motivo: `Domingo (${dataIso}) não é dia letivo.` };
  }

  // Extrai o número do bimestre (1 a 4)
  const matchBim = String(bimestreStr || "").match(/([1-4])/);
  const numBim = matchBim ? Number(matchBim[1]) : null;

  // 1) Verifica se há período configurado para o bimestre na Governança
  if (numBim && Array.isArray(governanca?.periodos)) {
    const per = governanca.periodos.find(
      (p) => p.tipo === "bimestre" && Number(p.numero) === numBim && p.data_inicio && p.data_fim
    );
    if (per && (dataIso < per.data_inicio || dataIso > per.data_fim)) {
      return {
        valido: false,
        motivo: `A data ${dataIso} está fora do período configurado pela Direção para o ${numBim}º Bimestre (${per.data_inicio} a ${per.data_fim}).`,
      };
    }
  }

  // 2) Verifica exceções do calendário escolar (feriados/recessos e sábados letivos)
  const excecoesDaData = (governanca?.excecoes || []).filter((e) => e.data === dataIso);

  if (dow >= 1 && dow <= 5) {
    const excNaoLetivo = excecoesDaData.find((e) => Number(e.status_letivo) === 0);
    if (excNaoLetivo) {
      return {
        valido: false,
        motivo: `Dia Não-Letivo configurado pela Direção (${dataIso}): ${excNaoLetivo.motivo || "Feriado / Recesso"}.`,
      };
    }
    return { valido: true, motivo: null };
  }

  if (dow === 6) {
    const excSabLetivo = excecoesDaData.find((e) => Number(e.status_letivo) === 1);
    if (!excSabLetivo) {
      return {
        valido: false,
        motivo: `O sábado (${dataIso}) não está configurado como Sábado Letivo pela Direção.`,
      };
    }
    return { valido: true, motivo: excSabLetivo.motivo || "Sábado Letivo" };
  }

  return { valido: true, motivo: null };
}

// ── Controle em Memória de Jobs de Migração de Frequência (Chamada → EDUCADF) ──
const CHAMADA_EXPORT_LOCK_TTL_MS = 15 * 60 * 1000; // 15 min
const _chamadaExportJobs = new Map();

function getChamadaUserId(req) {
  return Number(
    req?.user?.id ??
      req?.user?.usuario_id ??
      req?.user?.userId ??
      req?.user?.usuarioId ??
      req?.user?.user_id ??
      req?.user?.id_usuario ??
      req?.user?.sub ??
      0
  );
}

function buildChamadaExportJobKey(escolaId, userId, turmaId, isAgrupamento, disciplina, bimestre) {
  const dKey = String(disciplina || "").trim().toUpperCase();
  const bNum = String(bimestre || "").replace(/\D/g, "") || "1";
  const agrKey = isAgrupamento ? "agr" : "reg";
  return `${Number(escolaId)}:${Number(userId || 0)}:${agrKey}_${Number(turmaId)}:${dKey}:B${bNum}`;
}

function obterJobExportacaoChamada(jobKey) {
  const job = _chamadaExportJobs.get(jobKey);
  if (!job) return null;
  if (job.status === "running" && Date.now() - (job.startedAtMs || 0) >= CHAMADA_EXPORT_LOCK_TTL_MS) {
    job.status = "error";
    job.message = "Tempo limite excedido na migração para o EDUCADF. Tente novamente.";
    job.finishedAt = new Date().toISOString();
  }
  return { ...job };
}

async function buscarCredenciaisAgenteChamada(escolaId, usuarioId) {
  if (!escolaId || !usuarioId) return null;
  try {
    const [rows] = await pool.query(
      `SELECT id, educadf_login, educadf_senha_enc, educadf_senha_iv, educadf_senha_tag, perfil_id, ultimo_teste_em
         FROM agente_credenciais
        WHERE escola_id = ? AND usuario_id = ? AND ativo = 1
        ORDER BY updated_at DESC LIMIT 1`,
      [escolaId, usuarioId]
    );
    return rows?.[0] || null;
  } catch {
    try {
      const [rows] = await pool.query(
        `SELECT id, educadf_login, educadf_senha_enc, educadf_senha_iv, educadf_senha_tag, perfil_id, ultimo_teste_em
           FROM agente_credenciais
          WHERE escola_id = ? AND professor_id = ? AND ativo = 1
          ORDER BY updated_at DESC LIMIT 1`,
        [escolaId, usuarioId]
      );
      return rows?.[0] || null;
    } catch {
      return null;
    }
  }
}

async function carregarAlunosParaExportacaoChamada(escolaId, turmaId, isAgrupamento, anoLetivo) {
  // 1) Agrupamento / IFA / Eletiva (evita colisão de ID com turmas regulares)
  if (isAgrupamento === true || isAgrupamento === 1 || isAgrupamento === "1" || isAgrupamento === "true") {
    try {
      const [rowsAgr] = await pool.query(
        `SELECT a.id, a.codigo, a.estudante AS nome,
                aa.turma_origem_id, t_origem.nome AS turma_origem_nome
           FROM agrupamento_alunos aa
           JOIN alunos a ON a.id = aa.aluno_id
           LEFT JOIN turmas t_origem ON t_origem.id = aa.turma_origem_id
          WHERE aa.agrupamento_id = ?
            AND aa.escola_id = ?
            AND aa.status = 'ativo'
            AND (a.status = 'ativo' OR a.status IS NULL)
          ORDER BY t_origem.nome ASC, a.estudante ASC`,
        [turmaId, escolaId]
      );
      return rowsAgr || [];
    } catch (_) {
      return [];
    }
  }

  // 2) Turma Regular (matriculas -> fallback sem status -> fallback por nome da turma)
  try {
    const [rows] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante AS nome
         FROM matriculas m
         INNER JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id = ?
          AND m.escola_id = ?
          AND m.ano_letivo = ?
          AND m.status IN ('ativo', 'matriculado')
          AND (a.status = 'ativo' OR a.status IS NULL)
        ORDER BY a.estudante ASC`,
      [turmaId, escolaId, anoLetivo]
    );
    if (rows?.length > 0) return rows;

    const [rowsFallback] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante AS nome
         FROM matriculas m
         INNER JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id = ?
          AND m.escola_id = ?
          AND m.ano_letivo = ?
          AND (a.status = 'ativo' OR a.status IS NULL)
        ORDER BY a.estudante ASC`,
      [turmaId, escolaId, anoLetivo]
    );
    if (rowsFallback?.length > 0) return rowsFallback;

    const [[tRow]] = await pool.query(
      "SELECT nome FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [turmaId, escolaId]
    );
    if (tRow?.nome) {
      const [rowsByNome] = await pool.query(
        `SELECT DISTINCT a.id, a.codigo, a.estudante AS nome
           FROM matriculas m
           INNER JOIN alunos a ON a.id = m.aluno_id
           INNER JOIN turmas t ON t.id = m.turma_id
          WHERE t.nome = ?
            AND m.escola_id = ?
            AND m.ano_letivo = ?
            AND (a.status = 'ativo' OR a.status IS NULL)
          ORDER BY a.estudante ASC`,
        [tRow.nome, escolaId, anoLetivo]
      );
      if (rowsByNome?.length > 0) return rowsByNome;
    }

    // Fallback final caso isAgrupamento não tenha sido informado explicitamente e o ID não exista em turmas
    if (isAgrupamento == null && !tRow) {
      const [rowsAgrFallback] = await pool.query(
        `SELECT a.id, a.codigo, a.estudante AS nome
           FROM agrupamento_alunos aa
           JOIN alunos a ON a.id = aa.aluno_id
          WHERE aa.agrupamento_id = ?
            AND aa.escola_id = ?
            AND aa.status = 'ativo'
            AND (a.status = 'ativo' OR a.status IS NULL)
          ORDER BY a.estudante ASC`,
        [turmaId, escolaId]
      );
      if (rowsAgrFallback?.length > 0) return rowsAgrFallback;
    }
  } catch (_) {}

  return [];
}

/**
 * Carrega todos os Atestados / Justificativas (`frequencia_justificativas`) dos estudantes ativos
 * da turma ou agrupamento no ano letivo, garantindo visibilidade imediata na grade da Chamada Digital.
 */
async function carregarJustificativasTurmaChamada(escolaId, turmaId, isAgrupamento, anoLetivo) {
  if (!escolaId || !turmaId) return [];
  try {
    const alunos = await carregarAlunosParaExportacaoChamada(
      escolaId,
      turmaId,
      Boolean(isAgrupamento),
      anoLetivo
    );
    const alunoIds = alunos.map((a) => Number(a.id)).filter((id) => id > 0);
    if (alunoIds.length === 0) return [];

    const ph = alunoIds.map(() => "?").join(",");
    const [rows] = await pool.query(
      `SELECT fj.id,
              fj.aluno_id,
              a.estudante AS aluno_nome,
              fj.tipo,
              DATE_FORMAT(fj.data_inicio, '%Y-%m-%d') AS data_inicio,
              DATE_FORMAT(fj.data_fim, '%Y-%m-%d') AS data_fim,
              COALESCE(fj.dias, 1) AS dias,
              fj.observacao,
              u.nome AS registrado_por_nome
         FROM frequencia_justificativas fj
         LEFT JOIN alunos a ON a.id = fj.aluno_id
         LEFT JOIN usuarios u ON u.id = fj.registrado_por
        WHERE fj.escola_id = ?
          AND fj.aluno_id IN (${ph})
          AND (YEAR(fj.data_inicio) = ? OR YEAR(fj.data_fim) = ?)
        ORDER BY fj.data_inicio DESC, fj.id DESC`,
      [escolaId, ...alunoIds, anoLetivo, anoLetivo]
    );

    return (rows || []).map((r) => ({
      id: Number(r.id),
      aluno_id: Number(r.aluno_id),
      aluno_nome: r.aluno_nome || "",
      tipo: r.tipo || "atestado_medico",
      data_inicio: r.data_inicio || null,
      data_fim: r.data_fim || r.data_inicio || null,
      dias: Math.max(1, Number(r.dias || 1)),
      observacao: r.observacao || null,
      registrado_por_nome: r.registrado_por_nome || null,
    }));
  } catch (err) {
    console.warn("[CHAMADA][JUSTIFICATIVAS] Aviso ao carregar atestados:", err?.message);
    return [];
  }
}

/**
 * Elo C — Sincroniza automaticamente o acumulado de faltas das aulas confirmadas na Chamada Digital
 * (`professores_chamada_aulas`) direto para `notas.faltas` (alimentando em tempo real:
 * `Secretaria > Faltas`, `Frequência > Relatórios / Conselho Tutelar`, `Professores > Boletim`,
 * `Boletim Web` e `App EDUCA Mobile`), sem jamais alterar `notas.nota`.
 */
async function sincronizarChamadaParaNotasBoletim({
  escolaId,
  anoLetivo,
  bimestreStr,
  turmaId,
  isAgrupamento = false,
  disciplina,
  disciplinaIdHint = null,
  zerarSeSemAulas = false,
}) {
  try {
    if (!escolaId || !turmaId || (!disciplina && !disciplinaIdHint)) {
      return { sincronizado: false, total_aulas_confirmadas: 0 };
    }

    const mBim = String(bimestreStr || "").match(/([1-4])/);
    const bimNum = mBim ? Number(mBim[1]) : 0;
    if (![1, 2, 3, 4].includes(bimNum)) {
      return { sincronizado: false, total_aulas_confirmadas: 0 };
    }

    await ensureChamadaTable();

    // 1) Resolve o disciplina_id canônico modulado na turma/agrupamento
    const [todasDiscs] = await pool.query(
      "SELECT id, nome, nome_oficial, abreviatura, mesclada_em FROM disciplinas WHERE escola_id = ?",
      [escolaId]
    );

    let discObj = null;
    if (disciplinaIdHint) {
      discObj = (todasDiscs || []).find((d) => Number(d.id) === Number(disciplinaIdHint)) || null;
    }

    const isAgr = Boolean(isAgrupamento);
    if (!discObj && disciplina) {
      if (isAgr) {
        try {
          const [modAgr] = await pool.query(
            `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura
               FROM agrupamento_modulacao am
               JOIN disciplinas d ON d.id = am.disciplina_id
              WHERE am.agrupamento_id = ?`,
            [turmaId]
          );
          discObj = resolverDisciplina(disciplina, modAgr || []);
          if (!discObj) {
            const [compAgr] = await pool.query(
              `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura
                 FROM agrupamento_componentes ac
                 JOIN disciplinas d ON d.id = ac.disciplina_id
                WHERE ac.agrupamento_id = ?`,
              [turmaId]
            );
            discObj = resolverDisciplina(disciplina, compAgr || []);
          }
        } catch (_) {}
      } else {
        try {
          const [modReg] = await pool.query(
            `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura
               FROM modulacao m
               JOIN disciplinas d ON d.id = m.disciplina_id
              WHERE m.turma_id = ? AND m.escola_id = ?`,
            [turmaId, escolaId]
          );
          discObj = resolverDisciplina(disciplina, modReg || []);
        } catch (_) {}
      }
    }

    if (!discObj && disciplina) {
      const ordenadas = [...(todasDiscs || [])].sort(
        (a, b) => (a.mesclada_em ? 1 : 0) - (b.mesclada_em ? 1 : 0)
      );
      discObj = resolverDisciplina(disciplina, ordenadas);
    }

    if (!discObj?.id) {
      return { sincronizado: false, total_aulas_confirmadas: 0 };
    }

    const disciplinaId = Number(discObj.id);
    const eqIds = resolverIdsEquivalentes(discObj, todasDiscs || []);
    const nomesDisciplinaEquivalentes = [
      ...new Set(
        [
          disciplina ? String(disciplina).trim() : null,
          discObj.nome ? String(discObj.nome).trim() : null,
          ...(todasDiscs || [])
            .filter((d) => eqIds.includes(Number(d.id)) && d.nome)
            .map((d) => String(d.nome).trim()),
        ].filter(Boolean)
      ),
    ];

    if (nomesDisciplinaEquivalentes.length === 0) {
      return { sincronizado: false, disciplina_id: disciplinaId, total_aulas_confirmadas: 0 };
    }

    // 2) Consulta todas as aulas confirmadas do bimestre em professores_chamada_aulas
    const phNomes = nomesDisciplinaEquivalentes.map(() => "?").join(",");
    const [aulasConfirmadas] = await pool.query(
      `SELECT faltas_json
         FROM professores_chamada_aulas
        WHERE escola_id = ?
          AND ano_letivo = ?
          AND turma_id = ?
          AND COALESCE(is_agrupamento, 0) = ?
          AND disciplina IN (${phNomes})
          AND (bimestre = ? OR bimestre LIKE ?)
          AND confirmada = 1`,
      [
        escolaId,
        anoLetivo,
        turmaId,
        isAgr ? 1 : 0,
        ...nomesDisciplinaEquivalentes,
        `${bimNum}º Bimestre`,
        `%${bimNum}%`,
      ]
    );

    const totalAulas = (aulasConfirmadas || []).length;
    if (totalAulas === 0 && !zerarSeSemAulas) {
      return {
        sincronizado: false,
        disciplina_id: disciplinaId,
        total_aulas_confirmadas: 0,
      };
    }

    // 3) Carrega estudantes ativos da turma/agrupamento e contabiliza faltas acumuladas
    const alunos = await carregarAlunosParaExportacaoChamada(
      escolaId,
      turmaId,
      isAgr,
      anoLetivo
    );
    if (!alunos.length) {
      return {
        sincronizado: false,
        disciplina_id: disciplinaId,
        total_aulas_confirmadas: totalAulas,
      };
    }

    const faltasPorAluno = new Map();
    for (const al of alunos) {
      faltasPorAluno.set(String(al.id), 0);
    }

    for (const r of aulasConfirmadas || []) {
      let listaIds = [];
      try {
        listaIds =
          typeof r.faltas_json === "string"
            ? JSON.parse(r.faltas_json)
            : Array.isArray(r.faltas_json)
            ? r.faltas_json
            : [];
      } catch {
        listaIds = [];
      }
      if (!Array.isArray(listaIds)) continue;
      for (const idAl of listaIds) {
        const k = String(idAl);
        faltasPorAluno.set(k, (faltasPorAluno.get(k) || 0) + 1);
      }
    }

    // 4) Upsert em lote na tabela `notas` preservando integralmente `notas.nota`
    const valoresInsert = [];
    const paramsInsert = [];
    for (const al of alunos) {
      const aId = Number(al.id);
      if (!aId) continue;
      const qtdFaltas = faltasPorAluno.get(String(aId)) || 0;
      valoresInsert.push("(?, ?, ?, ?, ?, ?, NOW())");
      paramsInsert.push(escolaId, aId, anoLetivo, bimNum, disciplinaId, qtdFaltas);
    }

    if (valoresInsert.length > 0) {
      await pool.query(
        `INSERT INTO notas
           (escola_id, aluno_id, ano, bimestre, disciplina_id, faltas, data_lancamento)
         VALUES ${valoresInsert.join(", ")}
         ON DUPLICATE KEY UPDATE
           faltas = VALUES(faltas),
           data_lancamento = NOW()`,
        paramsInsert
      );
      reconciliarNotasComModulacao(pool, escolaId).catch(() => {});
    }

    return {
      sincronizado: true,
      disciplina_id: disciplinaId,
      total_aulas_confirmadas: totalAulas,
      total_alunos_sincronizados: valoresInsert.length,
    };
  } catch (err) {
    console.warn("[CHAMADA->NOTAS] Falha ao sincronizar faltas com boletim:", err?.message);
    return { sincronizado: false, total_aulas_confirmadas: 0 };
  }
}

async function carregarMetadadosEducaDFChamada({
  escolaId,
  userId,
  reqUser,
  perfilCredencial,
  turmaId,
  isAgrupamento,
  disciplina,
  anoLetivo,
  bimestre,
  governanca,
}) {
  let turmaNome = `Turma ${turmaId}`;
  let turnoTurma = "";
  let turmasOficiais = [];

  // 1) Turma ou Agrupamento (sempre sem LIMIT 1 na busca de nome_oficial, priorizando turno — Regra Governança EDUCADF)
  let resolveuAgrupamento = false;
  if (isAgrupamento) {
    try {
      const [[agr]] = await pool.query(
        "SELECT id, nome, turno FROM agrupamentos WHERE id = ? AND escola_id = ? LIMIT 1",
        [turmaId, escolaId]
      );
      if (agr) {
        resolveuAgrupamento = true;
        turmaNome = String(agr.nome || turmaNome).trim();
        turnoTurma = String(agr.turno || "").trim();
        const [tHom] = await pool.query(
          `SELECT nome_oficial, turno
             FROM turmas
            WHERE nome = ? AND escola_id = ?
            ORDER BY (LOWER(TRIM(COALESCE(turno, ''))) = LOWER(TRIM(?))) DESC,
                     (TRIM(COALESCE(nome_oficial, '')) <> '') DESC,
                     ano DESC, id DESC`,
          [turmaNome, escolaId, turnoTurma]
        );
        turmasOficiais = [
          ...new Set((tHom || []).map((r) => String(r.nome_oficial || "").trim()).filter(Boolean)),
        ];
      }
    } catch (_) {}
  }

  if (!resolveuAgrupamento) {
    try {
      const [[tAlvo]] = await pool.query(
        "SELECT id, nome, nome_oficial, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
        [turmaId, escolaId]
      );
      if (tAlvo) {
        turmaNome = String(tAlvo.nome || turmaNome).trim();
        turnoTurma = String(tAlvo.turno || "").trim();
        const [turmasRows] = await pool.query(
          `SELECT id, nome_oficial, turno
             FROM turmas
            WHERE nome = ? AND escola_id = ?
            ORDER BY (id = ?) DESC,
                     (LOWER(TRIM(COALESCE(turno, ''))) = LOWER(TRIM(?))) DESC,
                     (TRIM(COALESCE(nome_oficial, '')) <> '') DESC,
                     ano DESC, id DESC`,
          [turmaNome, escolaId, turmaId, turnoTurma]
        );
        turmasOficiais = [
          ...new Set(
            (turmasRows || []).map((r) => String(r.nome_oficial || "").trim()).filter(Boolean)
          ),
        ];
      }
    } catch (_) {}
  }

  // 2) Nome oficial da Disciplina (respeitando disciplinas mescladas)
  let disciplinaOficial = null;
  try {
    const [[discDb]] = await pool.query(
      `SELECT COALESCE(NULLIF(TRIM(d_ativa.nome_oficial), ''), NULLIF(TRIM(d.nome_oficial), '')) AS nome_oficial
         FROM disciplinas d
         LEFT JOIN disciplinas d_ativa ON d_ativa.id = d.mesclada_em
        WHERE d.nome = ? AND d.escola_id = ?
        ORDER BY (d.mesclada_em IS NULL) DESC, (TRIM(COALESCE(d.nome_oficial, '')) <> '') DESC, d.id DESC
        LIMIT 1`,
      [disciplina, escolaId]
    );
    disciplinaOficial = discDb?.nome_oficial || null;
  } catch (_) {}

  // 3) Configuração da Escola no Agente EDUCADF
  let escolaNomeBusca = "";
  let escolaNomeOficial = "";
  try {
    const [cfgRows] = await pool.query(
      `SELECT chave, valor FROM configuracoes_escola
        WHERE escola_id = ? AND chave IN ('agente.educadf.escola_nome_busca', 'agente.educadf.escola_nome_oficial')`,
      [escolaId]
    );
    const cfg = Object.fromEntries((cfgRows || []).map((r) => [r.chave, r.valor]));
    escolaNomeBusca = cfg["agente.educadf.escola_nome_busca"] || "";
    escolaNomeOficial = cfg["agente.educadf.escola_nome_oficial"] || "";
  } catch (_) {}

  // 4) Nome do Professor (se perfil 'professor', usa identidade do logado; se gestor, prioriza titular da turma/disciplina)
  let professorNome = String(reqUser?.nome || "").trim();
  if (perfilCredencial !== "professor") {
    try {
      if (resolveuAgrupamento) {
        const [[pAgr]] = await pool.query(
          `SELECT p.nome
             FROM agrupamento_modulacao am
             JOIN professores p ON p.id = am.professor_id
             JOIN disciplinas d ON d.id = am.disciplina_id
            WHERE am.agrupamento_id = ? AND p.escola_id = ? AND d.nome = ?
            LIMIT 1`,
          [turmaId, escolaId, disciplina]
        );
        if (pAgr?.nome) professorNome = String(pAgr.nome).trim();
      } else {
        const [[pMod]] = await pool.query(
          `SELECT p.nome
             FROM modulacao m
             JOIN professores p ON p.id = m.professor_id
             JOIN disciplinas d ON d.id = m.disciplina_id
            WHERE m.turma_id = ? AND m.escola_id = ? AND d.nome = ?
            LIMIT 1`,
          [turmaId, escolaId, disciplina]
        );
        if (pMod?.nome) professorNome = String(pMod.nome).trim();
      }
    } catch (_) {}
  }
  if (!professorNome && userId) {
    try {
      const [[uRow]] = await pool.query("SELECT nome FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      if (uRow?.nome) professorNome = String(uRow.nome).trim();
    } catch (_) {}
  }

  // 5) Semestre da Governança por interseção de dias do bimestre
  const bimNum = parseInt(String(bimestre || "").replace(/\D/g, ""), 10) || 1;
  let semestreNumero = bimNum >= 3 ? 2 : 1;
  const periodos = Array.isArray(governanca?.periodos) ? governanca.periodos : [];
  const perBim = periodos.find(
    (p) => p.tipo === "bimestre" && Number(p.numero) === bimNum && p.data_inicio && p.data_fim
  );
  const semestres = periodos.filter((p) => p.tipo === "semestre" && p.data_inicio && p.data_fim);
  if (perBim && semestres.length > 0) {
    const bIni = new Date(`${perBim.data_inicio}T00:00:00Z`).getTime();
    const bFim = new Date(`${perBim.data_fim}T00:00:00Z`).getTime();
    let melhorOverlap = -1;
    for (const s of semestres) {
      const sIni = new Date(`${s.data_inicio}T00:00:00Z`).getTime();
      const sFim = new Date(`${s.data_fim}T00:00:00Z`).getTime();
      const overlap = Math.min(bFim, sFim) - Math.max(bIni, sIni);
      if (overlap >= 0 && overlap > melhorOverlap) {
        melhorOverlap = overlap;
        semestreNumero = Number(s.numero) || semestreNumero;
      }
    }
  }

  return {
    turmas: turmaNome,
    turno: turnoTurma,
    turmaOficial: turmasOficiais[0] || turmaNome,
    turmasOficiais,
    disciplina,
    disciplinaOficial,
    bimestre,
    ano: anoLetivo,
    professorNome,
    escola: { nomeBusca: escolaNomeBusca, nomeOficial: escolaNomeOficial },
    governanca: {
      anoLetivo,
      bimestreNumero: bimNum,
      semestreNumero,
      periodoBimestre: perBim
        ? { dataInicio: perBim.data_inicio, dataFim: perBim.data_fim }
        : null,
    },
  };
}

// GET /api/professores/me/chamada
// Retorna a configuração do Ano Letivo da escola (períodos, exceções e horários por turno),
// a Grade Horária do professor (`grade_horaria` de Secretaria > Horários), status do Agente EDUCADF e,
// se turma_id + disciplina forem informados, retorna os registros de chamada salvos no banco.
router.get("/me/chamada", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId = Number(
      req.escola_id ||
        req.user?.escola_id ||
        (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : 0)
    );
    if (!escolaId) {
      return res.status(400).json({ ok: false, message: "escola_id não identificado." });
    }

    const userId = getChamadaUserId(req);
    const anoLetivo = Number(req.query.ano) || new Date().getFullYear();
    await ensureChamadaTable();

    const governanca = await carregarGovernancaAnoLetivoEscola(escolaId, anoLetivo);

    const turmaId = Number(req.query.turma_id || 0);
    const disciplina = String(req.query.disciplina || "").trim();
    const bimestre = String(req.query.bimestre || "").trim();
    const isAgrupamento =
      req.query.is_agrupamento === "1" ||
      req.query.is_agrupamento === "true" ||
      req.query.is_agrupamento === true;

    const [gradeHoraria, cred, justificativas] = await Promise.all([
      carregarGradeHorariaProfessorChamada(
        escolaId,
        req.user,
        governanca.horarios,
        turmaId,
        disciplina,
        isAgrupamento
      ),
      buscarCredenciaisAgenteChamada(escolaId, userId),
      turmaId > 0
        ? carregarJustificativasTurmaChamada(escolaId, turmaId, isAgrupamento, anoLetivo)
        : Promise.resolve([]),
    ]);

    const registros = {};
    if (turmaId > 0 && disciplina) {
      let sql = `
        SELECT id, bimestre, turma_id, is_agrupamento, disciplina,
               DATE_FORMAT(data_aula, '%Y-%m-%d') AS data_aula,
               ordem_aula, horario_inicio, horario_fim,
               confirmada, faltas_json, professor_nome,
               educadf_status,
               DATE_FORMAT(educadf_exportado_em, '%d/%m/%Y %H:%i') AS educadf_exportado_em_fmt,
               DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
        FROM professores_chamada_aulas
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND COALESCE(is_agrupamento, 0) = ? AND disciplina = ?
      `;
      const params = [escolaId, anoLetivo, turmaId, isAgrupamento ? 1 : 0, disciplina];
      if (bimestre) {
        sql += ` AND bimestre = ?`;
        params.push(bimestre);
      }
      sql += ` ORDER BY data_aula ASC, ordem_aula ASC`;

      const [rows] = await pool.query(sql, params);
      for (const r of rows || []) {
        let faltas = [];
        try {
          faltas =
            typeof r.faltas_json === "string"
              ? JSON.parse(r.faltas_json)
              : Array.isArray(r.faltas_json)
              ? r.faltas_json
              : [];
        } catch {
          faltas = [];
        }
        const key = `${r.data_aula}#${Number(r.ordem_aula) || 1}`;
        registros[key] = {
          id: r.id,
          data: r.data_aula,
          ordem: Number(r.ordem_aula) || 1,
          horario: r.horario_inicio || "07:30",
          horario_fim: r.horario_fim || null,
          confirmada: Boolean(Number(r.confirmada)),
          faltas: Array.isArray(faltas) ? faltas : [],
          bimestre: r.bimestre,
          is_agrupamento: Boolean(Number(r.is_agrupamento || 0)),
          professor_nome: r.professor_nome,
          educadf_status: r.educadf_status || null,
          educadf_exportado_em_fmt: r.educadf_exportado_em_fmt || null,
          atualizado_em_fmt: r.atualizado_em_fmt,
        };
      }
    }

    const jobAtivo =
      turmaId > 0 && disciplina && bimestre
        ? obterJobExportacaoChamada(
            buildChamadaExportJobKey(escolaId, userId, turmaId, isAgrupamento, disciplina, bimestre)
          )
        : null;

    return res.json({
      ok: true,
      ano_letivo: anoLetivo,
      governanca,
      grade_horaria: gradeHoraria,
      justificativas,
      registros,
      agente_educadf: {
        credencial_configurada: Boolean(cred),
        login: cred?.educadf_login || null,
        conectado: Boolean(cred?.ultimo_teste_em),
        job: jobAtivo,
      },
    });
  } catch (err) {
    console.error("[PROFESSORES][ME/CHAMADA][GET]", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar dados da chamada." });
  }
});

// POST /api/professores/me/chamada
// Salva/atualiza uma ou mais aulas da chamada (incluindo aulas geminadas) após validar o calendário letivo da escola.
router.post("/me/chamada", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId = Number(
      req.escola_id ||
        req.user?.escola_id ||
        (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : 0)
    );
    if (!escolaId) {
      return res.status(400).json({ ok: false, message: "escola_id não identificado." });
    }

    const {
      ano_letivo,
      bimestre,
      turma_id,
      is_agrupamento,
      disciplina,
      aulas,
      ignorar_validacao_calendario,
    } = req.body || {};

    const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
    const turmaId = Number(turma_id || 0);
    const isAgrup = is_agrupamento ? 1 : 0;
    const discNorm = String(disciplina || "").trim();
    const bimNorm = String(bimestre || "1º Bimestre").trim();

    if (!turmaId || !discNorm || !Array.isArray(aulas) || aulas.length === 0) {
      return res.status(400).json({
        ok: false,
        message: "Informe turma_id, disciplina e ao menos uma aula para registrar a chamada.",
      });
    }

    await ensureChamadaTable();
    const governanca = await carregarGovernancaAnoLetivoEscola(escolaId, anoLetivo);

    // Valida cada aula confirmada contra o calendário letivo da escola (Governança > Ano Letivo)
    if (!ignorar_validacao_calendario) {
      for (const a of aulas) {
        if (a && a.confirmada) {
          const check = validarDataLetivaGovernanca(a.data, bimNorm, governanca);
          if (!check.valido) {
            return res.status(400).json({
              ok: false,
              codigo: "DIA_NAO_LETIVO",
              message: check.motivo,
            });
          }
        }
      }
    }

    const userId = getChamadaUserId(req) || null;
    const profNome = req.user?.nome || req.body?.professor_nome || null;

    for (const a of aulas) {
      if (!a || !a.data) continue;
      const ordem = Number(a.ordem) || 1;
      const horarioIni = String(a.horario || "07:30").trim().slice(0, 10);
      const horarioFim = a.horario_fim ? String(a.horario_fim).trim().slice(0, 10) : null;
      const confirmada = a.confirmada ? 1 : 0;
      const faltasArr = Array.isArray(a.faltas)
        ? [...new Set(a.faltas.map((x) => Number(x) || x).filter(Boolean))].sort((x, y) =>
            String(x).localeCompare(String(y), undefined, { numeric: true })
          )
        : [];

      await pool.query(
        `INSERT INTO professores_chamada_aulas
          (escola_id, ano_letivo, bimestre, turma_id, is_agrupamento, disciplina, data_aula, ordem_aula,
           horario_inicio, horario_fim, confirmada, faltas_json, professor_usuario_id, professor_nome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           bimestre = VALUES(bimestre),
           is_agrupamento = VALUES(is_agrupamento),
           horario_inicio = VALUES(horario_inicio),
           horario_fim = VALUES(horario_fim),
           educadf_status = CASE
             WHEN VALUES(confirmada) = 0 THEN NULL
             WHEN educadf_exportado_em IS NOT NULL AND CAST(faltas_json AS CHAR) <> CAST(VALUES(faltas_json) AS CHAR) THEN 'PENDENTE_ATUALIZACAO'
             ELSE educadf_status
           END,
           educadf_exportado_em = CASE
             WHEN VALUES(confirmada) = 0 THEN NULL
             WHEN educadf_exportado_em IS NOT NULL AND CAST(faltas_json AS CHAR) <> CAST(VALUES(faltas_json) AS CHAR) THEN NULL
             ELSE educadf_exportado_em
           END,
           confirmada = VALUES(confirmada),
           faltas_json = VALUES(faltas_json),
           professor_usuario_id = VALUES(professor_usuario_id),
           professor_nome = VALUES(professor_nome),
           atualizado_em = CURRENT_TIMESTAMP`,
        [
          escolaId,
          anoLetivo,
          bimNorm,
          turmaId,
          isAgrup,
          discNorm,
          a.data,
          ordem,
          horarioIni,
          horarioFim,
          confirmada,
          JSON.stringify(faltasArr),
          userId,
          profNome,
        ]
      );
    }

    // Elo C: reflete imediatamente as faltas acumuladas em `notas.faltas` (Boletim + Secretaria > Faltas + App Mobile)
    const syncBoletim = await sincronizarChamadaParaNotasBoletim({
      escolaId,
      anoLetivo,
      bimestreStr: bimNorm,
      turmaId,
      isAgrupamento: Boolean(isAgrup),
      disciplina: discNorm,
      zerarSeSemAulas: true,
    });

    return res.json({
      ok: true,
      message: "Chamada sincronizada com sucesso.",
      sincronizacao_boletim: syncBoletim,
    });
  } catch (err) {
    console.error("[PROFESSORES][ME/CHAMADA][POST]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar chamada no servidor." });
  }
});

// GET /api/professores/me/chamada/exportar-status
// Retorna o status em tempo real da migração Playwright de frequência para o EDUCADF + mapa atualizado de aulas exportadas.
router.get("/me/chamada/exportar-status", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId = Number(
      req.escola_id ||
        req.user?.escola_id ||
        (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : 0)
    );
    const userId = getChamadaUserId(req);
    const anoLetivo = Number(req.query.ano) || new Date().getFullYear();
    const turmaId = Number(req.query.turma_id || 0);
    const disciplina = String(req.query.disciplina || "").trim();
    const bimestre = String(req.query.bimestre || "1º Bimestre").trim();
    const isAgrupamento =
      req.query.is_agrupamento === "1" ||
      req.query.is_agrupamento === "true" ||
      req.query.is_agrupamento === true;

    if (!escolaId || !turmaId || !disciplina) {
      return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
    }

    await ensureChamadaTable();
    const jobKey = buildChamadaExportJobKey(
      escolaId,
      userId,
      turmaId,
      isAgrupamento,
      disciplina,
      bimestre
    );
    const job = obterJobExportacaoChamada(jobKey);

    const exportadasMap = {};
    const [rows] = await pool.query(
      `SELECT DATE_FORMAT(data_aula, '%Y-%m-%d') AS data_aula,
              ordem_aula,
              educadf_status,
              DATE_FORMAT(educadf_exportado_em, '%d/%m/%Y %H:%i') AS educadf_exportado_em_fmt
         FROM professores_chamada_aulas
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND COALESCE(is_agrupamento, 0) = ? AND disciplina = ? AND bimestre = ?`,
      [escolaId, anoLetivo, turmaId, isAgrupamento ? 1 : 0, disciplina, bimestre]
    );
    for (const r of rows || []) {
      exportadasMap[`${r.data_aula}#${Number(r.ordem_aula) || 1}`] = {
        educadf_status: r.educadf_status || null,
        educadf_exportado_em_fmt: r.educadf_exportado_em_fmt || null,
      };
    }

    return res.json({
      ok: true,
      job,
      exportadas_map: exportadasMap,
    });
  } catch (err) {
    console.error("[PROFESSORES][ME/CHAMADA/EXPORTAR-STATUS][GET]", err);
    return res.status(500).json({ ok: false, message: "Erro ao consultar status da migração." });
  }
});

// POST /api/professores/me/chamada/exportar-educadf
// Executa a migração automatizada real de frequência para o Portal EDUCADF via Playwright (Agente EDUCA).
router.post("/me/chamada/exportar-educadf", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId = Number(
      req.escola_id ||
        req.user?.escola_id ||
        (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : 0)
    );
    const userId = getChamadaUserId(req);
    if (!escolaId || !userId) {
      return res.status(400).json({ ok: false, message: "Usuário ou escola não identificados." });
    }

    const {
      ano_letivo,
      bimestre,
      turma_id,
      is_agrupamento,
      disciplina,
      apenas_pendentes = true,
      datas = null,
      aulas = null,
    } = req.body || {};

    const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
    const turmaId = Number(turma_id || 0);
    const isAgrup = Boolean(is_agrupamento);
    const discNorm = String(disciplina || "").trim();
    const bimNorm = String(bimestre || "1º Bimestre").trim();

    if (!turmaId || !discNorm) {
      return res.status(400).json({
        ok: false,
        message: "Selecione a turma e a disciplina antes de migrar a frequência para o EDUCADF.",
      });
    }

    await ensureChamadaTable();

    // 1) Verifica lock de concorrência para este contexto
    const jobKey = buildChamadaExportJobKey(escolaId, userId, turmaId, isAgrup, discNorm, bimNorm);
    const jobExistente = obterJobExportacaoChamada(jobKey);
    if (jobExistente?.status === "running") {
      return res.status(423).json({
        ok: false,
        codigo: "EM_EXECUCAO",
        message: "A migração de frequência desta turma já está em andamento. Acompanhe o progresso na tela.",
        job: jobExistente,
      });
    }

    const governanca = await carregarGovernancaAnoLetivoEscola(escolaId, anoLetivo);

    // 2) Se o frontend enviou aulas locais pendentes de sincronização, persiste antes de exportar
    if (Array.isArray(aulas) && aulas.length > 0) {
      const profNome = req.user?.nome || null;
      for (const a of aulas) {
        if (!a || !a.data || !a.confirmada) continue;
        const check = validarDataLetivaGovernanca(a.data, bimNorm, governanca);
        if (!check.valido) continue;
        const ordem = Number(a.ordem) || 1;
        const horarioIni = String(a.horario || "07:30").trim().slice(0, 10);
        const horarioFim = a.horario_fim ? String(a.horario_fim).trim().slice(0, 10) : null;
        const faltasArr = Array.isArray(a.faltas)
          ? [...new Set(a.faltas.map((x) => Number(x) || x).filter(Boolean))].sort((x, y) =>
              String(x).localeCompare(String(y), undefined, { numeric: true })
            )
          : [];

        await pool.query(
          `INSERT INTO professores_chamada_aulas
            (escola_id, ano_letivo, bimestre, turma_id, is_agrupamento, disciplina, data_aula, ordem_aula,
             horario_inicio, horario_fim, confirmada, faltas_json, professor_usuario_id, professor_nome)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             bimestre = VALUES(bimestre),
             is_agrupamento = VALUES(is_agrupamento),
             horario_inicio = VALUES(horario_inicio),
             horario_fim = VALUES(horario_fim),
             educadf_status = CASE
               WHEN educadf_exportado_em IS NOT NULL AND CAST(faltas_json AS CHAR) <> CAST(VALUES(faltas_json) AS CHAR) THEN 'PENDENTE_ATUALIZACAO'
               ELSE educadf_status
             END,
             educadf_exportado_em = CASE
               WHEN educadf_exportado_em IS NOT NULL AND CAST(faltas_json AS CHAR) <> CAST(VALUES(faltas_json) AS CHAR) THEN NULL
               ELSE educadf_exportado_em
             END,
             confirmada = 1,
             faltas_json = VALUES(faltas_json),
             professor_usuario_id = VALUES(professor_usuario_id),
             professor_nome = VALUES(professor_nome),
             atualizado_em = CURRENT_TIMESTAMP`,
          [
            escolaId,
            anoLetivo,
            bimNorm,
            turmaId,
            isAgrup ? 1 : 0,
            discNorm,
            a.data,
            ordem,
            horarioIni,
            horarioFim,
            JSON.stringify(faltasArr),
            userId,
            profNome,
          ]
        );
      }

      await sincronizarChamadaParaNotasBoletim({
        escolaId,
        anoLetivo,
        bimestreStr: bimNorm,
        turmaId,
        isAgrupamento: isAgrup,
        disciplina: discNorm,
      });
    }

    // 3) Valida Credenciais EDUCADF do Usuário Logado (Etapa 0 — Agente EDUCA)
    const cred = await buscarCredenciaisAgenteChamada(escolaId, userId);
    if (!cred) {
      return res.status(422).json({
        ok: false,
        codigo: "SEM_CREDENCIAIS",
        message:
          "Suas credenciais do portal EDUCADF ainda não estão configuradas. Conecte sua matrícula e senha em Agente EDUCA > Credenciais antes de migrar.",
      });
    }

    let senhaPlain = "";
    try {
      senhaPlain = decrypt(cred.educadf_senha_enc, cred.educadf_senha_iv, cred.educadf_senha_tag);
    } catch {
      return res.status(422).json({
        ok: false,
        codigo: "CREDENCIAIS_CORROMPIDAS",
        message:
          "Suas credenciais do EDUCADF precisam ser atualizadas. Salve sua senha novamente em Agente EDUCA > Credenciais.",
      });
    }

    // 4) Consulta aulas confirmadas do bimestre no banco
    const [todasConfirmadas] = await pool.query(
      `SELECT id,
              DATE_FORMAT(data_aula, '%Y-%m-%d') AS data_aula,
              ordem_aula,
              horario_inicio,
              horario_fim,
              faltas_json,
              educadf_exportado_em,
              educadf_status
         FROM professores_chamada_aulas
        WHERE escola_id = ?
          AND ano_letivo = ?
          AND turma_id = ?
          AND COALESCE(is_agrupamento, 0) = ?
          AND disciplina = ?
          AND bimestre = ?
          AND confirmada = 1
        ORDER BY data_aula ASC, ordem_aula ASC`,
      [escolaId, anoLetivo, turmaId, isAgrup ? 1 : 0, discNorm, bimNorm]
    );

    if (!todasConfirmadas || todasConfirmadas.length === 0) {
      return res.status(422).json({
        ok: false,
        codigo: "SEM_AULAS_CONFIRMADAS",
        message:
          "Nenhuma aula confirmada encontrada neste bimestre. Clique em '✓ Dei esta aula' ou 'Salvar Chamada' antes de migrar para o EDUCADF.",
      });
    }

    const datasFiltroSet =
      Array.isArray(datas) && datas.length > 0
        ? new Set(datas.map((d) => String(d || "").slice(0, 10)).filter(Boolean))
        : null;

    const aulasSelecionadasDb = todasConfirmadas.filter((r) => {
      if (datasFiltroSet) return datasFiltroSet.has(r.data_aula);
      if (apenas_pendentes) return !r.educadf_exportado_em;
      return true;
    });

    if (aulasSelecionadasDb.length === 0) {
      return res.status(422).json({
        ok: false,
        codigo: "TUDO_JA_EXPORTADO",
        message:
          "Todas as aulas confirmadas deste bimestre já foram migradas para o EDUCADF! Caso queira reenviar todas as datas, use 'Re-migrar Todo o Bimestre'.",
      });
    }

    // 5) Carrega estudantes da turma para resolver IDs -> { codigo (RE), nome }
    const alunosTurma = await carregarAlunosParaExportacaoChamada(
      escolaId,
      turmaId,
      isAgrup,
      anoLetivo
    );
    const alunoPorId = new Map();
    for (const al of alunosTurma) {
      alunoPorId.set(String(al.id), {
        id: al.id,
        codigo: String(al.codigo || "").trim(),
        nome: String(al.nome || "").trim(),
      });
    }

    const aulasParaPlaywright = aulasSelecionadasDb.map((r) => {
      let idsFaltas = [];
      try {
        idsFaltas =
          typeof r.faltas_json === "string"
            ? JSON.parse(r.faltas_json)
            : Array.isArray(r.faltas_json)
            ? r.faltas_json
            : [];
      } catch {
        idsFaltas = [];
      }
      const faltasAlunos = (Array.isArray(idsFaltas) ? idsFaltas : [])
        .map((idAl) => alunoPorId.get(String(idAl)))
        .filter(Boolean);

      return {
        id: r.id,
        data: r.data_aula,
        ordem: Number(r.ordem_aula) || 1,
        horario: r.horario_inicio || "07:30",
        horario_fim: r.horario_fim || null,
        confirmada: true,
        faltas_alunos: faltasAlunos,
      };
    });

    const datasUnicas = [...new Set(aulasParaPlaywright.map((a) => a.data))].sort();
    const PERFIL_CRED_MAP = { 1: "professor", 2: "secretario", 3: "diretor" };
    const perfilCredencial = PERFIL_CRED_MAP[Number(cred.perfil_id)] || "professor";

    const metadadosEducaDF = await carregarMetadadosEducaDFChamada({
      escolaId,
      userId,
      reqUser: req.user,
      perfilCredencial,
      turmaId,
      isAgrupamento: isAgrup,
      disciplina: discNorm,
      anoLetivo,
      bimestre: bimNorm,
      governanca,
    });

    const dadosChamada = {
      ...metadadosEducaDF,
      aulas: aulasParaPlaywright,
    };

    // 6) Registra job ativo e responde 202 Accepted imediatamente
    const jobState = {
      jobKey,
      status: "running",
      etapa: "Iniciando navegador seguro para conectar ao EDUCADF...",
      turmaNome: metadadosEducaDF.turmas,
      disciplina: discNorm,
      bimestre: bimNorm,
      datasProcessadas: 0,
      totalDatas: datasUnicas.length,
      aulasExportadas: 0,
      totalAulas: aulasParaPlaywright.length,
      avisos: [],
      message: null,
      startedAtMs: Date.now(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    _chamadaExportJobs.set(jobKey, jobState);

    res.status(202).json({
      ok: true,
      status: "running",
      message: `Migração iniciada para ${metadadosEducaDF.turmas} (${datasUnicas.length} dia(s), ${aulasParaPlaywright.length} aula(s)).`,
      job: { ...jobState },
    });

    // 7) Execução Playwright em Background com atualização incremental no MySQL a cada data salva
    (async () => {
      const MAX_TENTATIVAS = 2;
      const RETRY_DELAY_MS = 15_000;
      let resultado = null;

      try {
        for (let tentativa = 1; tentativa <= MAX_TENTATIVAS; tentativa++) {
          resultado = await EducaDFBrowser.withSession(
            async (session) =>
              exportarFrequenciaEducaDF(
                session,
                { login: cred.educadf_login, senha: senhaPlain, perfil: perfilCredencial },
                dadosChamada,
                async (prog) => {
                  const atual = _chamadaExportJobs.get(jobKey);
                  if (atual) {
                    if (prog.etapa) atual.etapa = prog.etapa;
                    if (typeof prog.datasProcessadas === "number") {
                      atual.datasProcessadas = prog.datasProcessadas;
                    }
                    if (typeof prog.totalDatas === "number") {
                      atual.totalDatas = prog.totalDatas;
                    }
                    if (typeof prog.aulasExportadas === "number") {
                      atual.aulasExportadas = prog.aulasExportadas;
                    }
                    atual.updatedAtMs = Date.now();
                  }

                  // Assim que o dia é salvo no EDUCADF, grava imediatamente no banco
                  if (prog.dataConcluida) {
                    const ordensConcl = Array.isArray(prog.ordensConcluidas)
                      ? prog.ordensConcluidas.map(Number).filter(Boolean)
                      : [];
                    if (ordensConcl.length > 0) {
                      const phOrd = ordensConcl.map(() => "?").join(",");
                      await pool
                        .query(
                          `UPDATE professores_chamada_aulas
                              SET educadf_exportado_em = NOW(),
                                  educadf_status = 'EXPORTADO'
                            WHERE escola_id = ?
                              AND ano_letivo = ?
                              AND turma_id = ?
                              AND COALESCE(is_agrupamento, 0) = ?
                              AND disciplina = ?
                              AND data_aula = ?
                              AND ordem_aula IN (${phOrd})
                              AND confirmada = 1`,
                          [
                            escolaId,
                            anoLetivo,
                            turmaId,
                            isAgrup ? 1 : 0,
                            discNorm,
                            prog.dataConcluida,
                            ...ordensConcl,
                          ]
                        )
                        .catch((e) =>
                          console.warn("[chamada->educadf] Falha ao gravar status da data:", e.message)
                        );
                    } else {
                      await pool
                        .query(
                          `UPDATE professores_chamada_aulas
                              SET educadf_exportado_em = NOW(),
                                  educadf_status = 'EXPORTADO'
                            WHERE escola_id = ?
                              AND ano_letivo = ?
                              AND turma_id = ?
                              AND COALESCE(is_agrupamento, 0) = ?
                              AND disciplina = ?
                              AND data_aula = ?
                              AND confirmada = 1`,
                          [escolaId, anoLetivo, turmaId, isAgrup ? 1 : 0, discNorm, prog.dataConcluida]
                        )
                        .catch(() => {});
                    }
                  }
                }
              ),
            { escolaId, professorId: userId, headless: true }
          );

          if (
            resultado?.ok ||
            !["PORTAL_INDISPONIVEL", "PORTAL_TIMEOUT", "TIMEOUT_LOGIN"].includes(resultado?.errorCode)
          ) {
            break;
          }

          if (tentativa < MAX_TENTATIVAS) {
            const atual = _chamadaExportJobs.get(jobKey);
            if (atual) {
              atual.etapa = `Portal EDUCADF oscilou (${resultado?.errorCode}). Retentando automaticamente em 15s...`;
            }
            await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
          }
        }

        const finalJob = _chamadaExportJobs.get(jobKey);
        if (finalJob) {
          finalJob.status = resultado?.ok ? (resultado.parcial ? "partial" : "done") : "error";
          finalJob.etapa = resultado?.ok
            ? "Migração concluída!"
            : "Migração interrompida com alerta.";
          finalJob.message =
            resultado?.message || "Processo finalizado.";
          finalJob.datasProcessadas = resultado?.totalDatasExportadas ?? finalJob.datasProcessadas;
          finalJob.aulasExportadas = resultado?.totalAulasExportadas ?? finalJob.aulasExportadas;
          finalJob.avisos = Array.isArray(resultado?.avisos) ? resultado.avisos : [];
          finalJob.errorCode = resultado?.errorCode || null;
          finalJob.durationMs = resultado?.durationMs || Date.now() - finalJob.startedAtMs;
          finalJob.finishedAt = new Date().toISOString();
        }

        // Registra log de auditoria unificado do Agente EDUCA
        pool
          .query(
            `INSERT INTO agente_audit_log (execucao_id, acao, detalhe, screenshot_path, duracao_ms)
             VALUES (0, 'EXPORTAR_FREQUENCIA', ?, ?, ?)`,
            [
              JSON.stringify({
                escola_id: escolaId,
                usuario_id: userId,
                turma_id: turmaId,
                turma: metadadosEducaDF.turmas,
                disciplina: discNorm,
                bimestre: bimNorm,
                ok: Boolean(resultado?.ok),
                datas_exportadas: resultado?.totalDatasExportadas || 0,
                aulas_exportadas: resultado?.totalAulasExportadas || 0,
              }),
              resultado?.screenshotPath || null,
              resultado?.durationMs || 0,
            ]
          )
          .catch(() => {});
      } catch (bgErr) {
        console.error("[PROFESSORES][CHAMADA->EDUCADF][BG]", bgErr);
        const finalJob = _chamadaExportJobs.get(jobKey);
        if (finalJob) {
          finalJob.status = "error";
          finalJob.etapa = "Erro durante a migração.";
          finalJob.message =
            bgErr?.message || "Falha inesperada ao comunicar com o portal EDUCADF.";
          finalJob.finishedAt = new Date().toISOString();
        }
      }
    })();
  } catch (err) {
    console.error("[PROFESSORES][ME/CHAMADA/EXPORTAR-EDUCADF][POST]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro interno ao iniciar a migração de frequência para o EDUCADF.",
    });
  }
});


// ────────────────────────────────────────────────
// GET: Foto do professor logado (para re-hidratar o header após novo login)
// Retorna: { foto_url: "/uploads/<apelido>/professores/<id>.jpg" } ou { foto_url: "" }
// ────────────────────────────────────────────────
router.get("/me/foto", autenticarToken, verificarEscola, async (req, res) => {

  try {
    const escolaId = req.user?.escola_id;

    // 1) tenta cpf no token
    let cpf = req.user?.cpf;

    // 2) fallback: pega cpf no banco via id do usuário (caso o token não traga cpf)
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario ||
      req.user?.uid ||
      req.user?.sub ||
      req.user?.user?.id ||
      req.user?.usuario?.id;

    if (!cpf && userId) {
      const [urows] = await pool.query(
        "SELECT cpf FROM usuarios WHERE id = ? LIMIT 1",
        [userId]
      );
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escolaId || !cpf) {
      return res.status(400).json({ ok: false, message: "Token inválido: cpf/escola ausentes." });
    }

    const [rows] = await pool.query(
      "SELECT foto FROM professores WHERE cpf = ? AND escola_id = ? LIMIT 1",
      [cpf, escolaId]
    );

    const fotoUrl = rows?.[0]?.foto ? String(rows[0].foto) : "";
    return res.json({ foto_url: fotoUrl });
  } catch (err) {
    console.error("Erro ao buscar foto do professor (me/foto):", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar foto do professor." });
  }
});



// ────────────────────────────────────────────────
// GET: Buscar professor por CPF (novo modelo — retorna com vinculos)
// ✅ FIX ALTO: rota específica ANTES de /:id para não ser capturada como parâmetro
// Frontend usa para verificar se CPF já existe ao cadastrar novo professor.
// ────────────────────────────────────────────────
router.get("/por-cpf/:cpf", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const cpfLimpo = String(req.params.cpf).replace(/\D/g, "");

    const [[prof]] = await pool.query(
      `SELECT id, nome, cpf, foto, data_nascimento, sexo, status
         FROM professores
        WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ?
          AND escola_id = ?
        LIMIT 1`,
      [cpfLimpo, escola_id]
    );

    if (!prof) return res.status(404).json({ message: "Professor não encontrado." });

    // Busca vínculos atuais
    const anoVincCpf = normalizarAnoLetivoParam(req.query.ano_letivo || req.query.ano, getAnoLetivoAtual());
    const [vinculos] = await pool.query(
      `SELECT pv.id, pv.ano_letivo, pv.turno, pv.disciplina_id, pv.aulas, pv.semestre, pv.status AS vinculo_status,
              d.nome AS disciplina_nome
         FROM professor_vinculos pv
         LEFT JOIN disciplinas d ON d.id = pv.disciplina_id
        WHERE pv.professor_id = ? AND pv.escola_id = ? AND pv.ano_letivo = ?
        ORDER BY pv.turno, d.nome`,
      [prof.id, escola_id, anoVincCpf]
    ).catch(() => [[]]);

    return res.json({ ...prof, vinculos });
  } catch (err) {
    console.error("Erro ao verificar CPF:", err);
    return res.status(500).json({ message: "Erro ao verificar CPF." });
  }
});

// ────────────────────────────────────────────────
// Mantém rota legada por compatibilidade (módulos antigos)
// ────────────────────────────────────────────────
router.get("/por-cpf-e-disciplina/:cpf/:disciplina_id", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const cpfLimpo = String(req.params.cpf).replace(/\D/g, "");
    const disciplinaId = Number(req.params.disciplina_id);

    const [[prof]] = await pool.query(
      `SELECT id, nome, cpf, status FROM professores
       WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ?
         AND escola_id = ?
       LIMIT 1`,
      [cpfLimpo, escola_id]
    );

    if (!prof) return res.status(404).json({ message: "Professor não encontrado." });
    return res.json(prof);
  } catch (err) {
    console.error("Erro ao verificar CPF/disciplina:", err);
    return res.status(500).json({ message: "Erro ao verificar duplicidade." });
  }
});

// ────────────────────────────────────────────────
// GET: Disciplinas do professor logado em uma turma específica
// URL: GET /api/professores/me/turmas/:turmaId/disciplinas
// ────────────────────────────────────────────────
router.get("/me/turmas/:turmaId/disciplinas", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId =
      req.escola_id ||
      req.user?.escola_id ||
      (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);
    const turmaId = Number(req.params.turmaId);

    let cpf = req.user?.cpf;
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario;

    if (!cpf && userId) {
      const [urows] = await pool.query("SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escolaId || !cpf || !turmaId) {
      return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
    }

    const cleanCpf = String(cpf).replace(/\D/g, "");
    const regimeParam = req.query.regime ? String(req.query.regime).trim().toLowerCase() : null;
    const semestreParam =
      req.query.semestre !== undefined && req.query.semestre !== ""
        ? Number(req.query.semestre)
        : null;
    const isAgrupamentoParam =
      req.query.is_agrupamento !== undefined
        ? String(req.query.is_agrupamento).trim().toLowerCase()
        : null;

    // 1) Verifica se turmaId pertence a uma turma de agrupamento (se não for explicitamente regular)
    if (isAgrupamentoParam !== "0" && isAgrupamentoParam !== "false") {
      try {
        const [[agr]] = await pool.query(
          "SELECT id, nome FROM agrupamentos WHERE id = ? AND escola_id = ?",
          [turmaId, escolaId]
        );

        if (agr) {
          const [rowsAgr] = await pool.query(
            `SELECT DISTINCT d.id AS id, d.nome AS nome
             FROM agrupamento_modulacao am
             JOIN disciplinas d ON d.id = am.disciplina_id
             JOIN professores p ON p.id = am.professor_id
             WHERE am.agrupamento_id = ? AND p.escola_id = ?
               AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
             ORDER BY d.nome ASC`,
            [turmaId, escolaId, cleanCpf]
          );
          const disciplinasAgr = Array.isArray(rowsAgr)
            ? rowsAgr.map((r) => ({ id: Number(r.id), nome: String(r.nome).trim() }))
            : [];
          return res.json({ ok: true, disciplinas: disciplinasAgr, is_agrupamento: true });
        }
      } catch (agrErr) {
        console.warn("[me/turmas/:turmaId/disciplinas] Fallback agrupamentos:", agrErr.message);
      }
    }

    // 2) Caso regular (modulacao)
    const isDiscAnualSql = `(
      LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
      OR (
        EXISTS (
          SELECT 1 FROM professor_vinculos pv0
          WHERE pv0.professor_id = p.id
            AND pv0.disciplina_id = m.disciplina_id
            AND LOWER(pv0.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
            AND pv0.escola_id = p.escola_id
            AND pv0.ano_letivo = CAST(t.ano AS UNSIGNED)
            AND pv0.semestre = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM professor_vinculos pvs
          WHERE pvs.professor_id = p.id
            AND pvs.disciplina_id = m.disciplina_id
            AND LOWER(pvs.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
            AND pvs.escola_id = p.escola_id
            AND pvs.ano_letivo = CAST(t.ano AS UNSIGNED)
            AND pvs.semestre IN (1, 2)
        )
      )
    )`;

    let filterSql = "";
    const filterParams = [escolaId, cleanCpf, turmaId];

    if (regimeParam === "anual" || semestreParam === 0) {
      filterSql = ` AND ${isDiscAnualSql} `;
    } else if (regimeParam === "semestral" && (semestreParam === 1 || semestreParam === 2)) {
      filterSql = ` AND NOT (${isDiscAnualSql}) AND COALESCE(m.semestre, 0) = ? `;
      filterParams.push(semestreParam);
    }

    let [rows] = await pool.query(
      `SELECT DISTINCT d.id AS id, d.nome AS nome
       FROM professores p
       JOIN modulacao m   ON m.professor_id = p.id
       JOIN turmas t      ON t.id = m.turma_id
       JOIN disciplinas d ON d.id = m.disciplina_id
       WHERE p.escola_id = ?
         AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
         AND m.turma_id = ?
         ${filterSql}
       ORDER BY d.nome ASC`,
      filterParams
    );

    // Fallback seguro caso o filtro opcional não retorne linhas
    if ((!Array.isArray(rows) || rows.length === 0) && filterSql) {
      const [fallbackRows] = await pool.query(
        `SELECT DISTINCT d.id AS id, d.nome AS nome
         FROM professores p
         JOIN modulacao m   ON m.professor_id = p.id
         JOIN disciplinas d ON d.id = m.disciplina_id
         WHERE p.escola_id = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
           AND m.turma_id = ?
         ORDER BY d.nome ASC`,
        [escolaId, cleanCpf, turmaId]
      );
      rows = fallbackRows;
    }

    const disciplinas = Array.isArray(rows)
      ? rows.map((r) => ({
          id: Number(r?.id),
          nome: String(r?.nome || "").trim(),
        }))
      : [];

    return res.json({ ok: true, disciplinas, is_agrupamento: false });
  } catch (err) {
    console.error("Erro ao buscar disciplinas da turma (me/turmas/:turmaId/disciplinas):", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar disciplinas." });
  }
});

// ────────────────────────────────────────────────
// GET: Alunos de uma turma com notas/faltas manuais no boletim
// URL: GET /api/professores/boletim/alunos
// Query params: turma_id, is_agrupamento (opcional), disciplina_id, bimestre, ano (opcional)
// ────────────────────────────────────────────────
router.get("/boletim/alunos", autenticarToken, verificarEscola, async (req, res) => {
  try {
    const escolaId = req.user?.escola_id;
    const turmaId = Number(req.query.turma_id);
    const disciplinaId = Number(req.query.disciplina_id);
    const bimestre = Number(req.query.bimestre);
    const ano = Number(req.query.ano) || new Date().getFullYear();

    let cpf = req.user?.cpf;
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario;

    if (!cpf && userId) {
      const [urows] = await pool.query("SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escolaId || !cpf || !turmaId || !disciplinaId || !bimestre) {
      return res.status(400).json({ ok: false, message: "Parâmetros de consulta inválidos." });
    }

    const cleanCpf = String(cpf).replace(/\D/g, "");
    const rawIsAgr = req.query.is_agrupamento;
    const forceAgr = rawIsAgr === "1" || rawIsAgr === "true" || rawIsAgr === true;
    const forceReg = rawIsAgr === "0" || rawIsAgr === "false" || rawIsAgr === false;

    // 1. Determina se é turma regular ou agrupamento sem colisão de IDs
    let isAgrupamento = false;
    if (forceAgr) {
      isAgrupamento = true;
    } else if (!forceReg) {
      try {
        const [[regRow]] = await pool.query(
          "SELECT id FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
          [turmaId, escolaId]
        );
        if (!regRow) {
          const [[agr]] = await pool.query(
            "SELECT id FROM agrupamentos WHERE id = ? AND escola_id = ? LIMIT 1",
            [turmaId, escolaId]
          );
          if (agr) isAgrupamento = true;
        }
      } catch (_) {}
    }

    const perfil = String(req.user?.perfil || "").toLowerCase().trim();
    const perfisGestao = [
      "diretor",
      "direcao",
      "vice_diretor",
      "secretaria",
      "secretario",
      "coordenacao",
      "coordenador",
      "admin",
      "administrador",
    ];
    const isGestor = perfisGestao.includes(perfil);

    if (!isGestor) {
      if (isAgrupamento) {
        const [[modAgrValidation]] = await pool.query(
          `SELECT 1
           FROM professores p
           JOIN agrupamento_modulacao am ON am.professor_id = p.id
           WHERE p.escola_id = ?
             AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
             AND am.agrupamento_id = ?
             AND am.disciplina_id = ?
           LIMIT 1`,
          [escolaId, cleanCpf, turmaId, disciplinaId]
        );
        if (!modAgrValidation) {
          return res.status(403).json({
            ok: false,
            message: "Acesso negado: você não está modulado para este agrupamento e disciplina.",
          });
        }
      } else {
        const [[modValidation]] = await pool.query(
          `SELECT 1
           FROM professores p
           JOIN modulacao m ON m.professor_id = p.id
           WHERE p.escola_id = ?
             AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
             AND m.turma_id = ?
             AND m.disciplina_id = ?
           LIMIT 1`,
          [escolaId, cleanCpf, turmaId, disciplinaId]
        );

        if (!modValidation) {
          return res.status(403).json({
            ok: false,
            message: "Acesso negado: você não está modulado para esta turma e disciplina.",
          });
        }
      }
    }

    // 2. Buscar disciplina e seus IDs equivalentes na escola para máxima tolerância
    const [[targetDisc]] = await pool.query(
      "SELECT id, nome, nome_oficial, abreviatura FROM disciplinas WHERE id = ? AND escola_id = ?",
      [disciplinaId, escolaId]
    );

    let equivalentDiscIds = [disciplinaId];
    if (targetDisc) {
      const [allDiscs] = await pool.query(
        "SELECT id, nome, nome_oficial, abreviatura FROM disciplinas WHERE escola_id = ?",
        [escolaId]
      );
      equivalentDiscIds = resolverIdsEquivalentes(targetDisc, allDiscs);
    }

    // 2.5. Elo C: Sincroniza automaticamente as faltas confirmadas na Chamada Digital para `notas` (se houver aulas confirmadas)
    const resumoChamada = await sincronizarChamadaParaNotasBoletim({
      escolaId,
      anoLetivo: ano,
      bimestreStr: `${bimestre}º Bimestre`,
      turmaId,
      isAgrupamento,
      disciplina: targetDisc?.nome || "",
      disciplinaIdHint: disciplinaId,
      zerarSeSemAulas: false,
    });

    // 3. Buscar alunos ativos com suas respectivas notas e faltas se existirem
    let rows = [];
    if (isAgrupamento) {
      const [rowsAgr] = await pool.query(
        `SELECT
          a.id AS aluno_id,
          a.estudante AS nome,
          a.codigo AS matricula,
          a.foto,
          aa.turma_origem_id,
          t_origem.nome AS turma_origem_nome,
          MAX(n.nota) AS nota,
          MAX(n.faltas) AS faltas
        FROM agrupamento_alunos aa
        INNER JOIN alunos a ON a.id = aa.aluno_id
        LEFT JOIN turmas t_origem ON t_origem.id = aa.turma_origem_id
        LEFT JOIN notas n ON n.aluno_id = a.id
          AND n.disciplina_id IN (?)
          AND n.bimestre = ?
          AND n.ano = ?
          AND n.escola_id = ?
        WHERE aa.agrupamento_id = ?
          AND aa.escola_id = ?
          AND aa.status = 'ativo'
          AND (a.status = 'ativo' OR a.status IS NULL)
        GROUP BY a.id, a.estudante, a.codigo, a.foto, aa.turma_origem_id, t_origem.nome
        ORDER BY t_origem.nome ASC, a.estudante ASC`,
        [equivalentDiscIds, bimestre, ano, escolaId, turmaId, escolaId]
      );
      rows = rowsAgr;
    } else {
      const [rowsReg] = await pool.query(
        `SELECT
          a.id AS aluno_id,
          a.estudante AS nome,
          a.codigo AS matricula,
          a.foto,
          NULL AS turma_origem_id,
          NULL AS turma_origem_nome,
          MAX(n.nota) AS nota,
          MAX(n.faltas) AS faltas
        FROM matriculas m
        INNER JOIN alunos a ON a.id = m.aluno_id
        LEFT JOIN notas n ON n.aluno_id = a.id
          AND n.disciplina_id IN (?)
          AND n.bimestre = ?
          AND n.ano = ?
          AND n.escola_id = ?
        WHERE m.turma_id = ?
          AND m.escola_id = ?
          AND m.ano_letivo = ?
          AND m.status IN ('ativo', 'matriculado')
          AND (a.status = 'ativo' OR a.status IS NULL)
        GROUP BY a.id, a.estudante, a.codigo, a.foto
        ORDER BY a.estudante ASC`,
        [equivalentDiscIds, bimestre, ano, escolaId, turmaId, escolaId, ano]
      );
      rows = rowsReg;
    }

    // 4. Anexa contagem de atestados / justificativas do bimestre por aluno (Elo C)
    const alunoIds = (rows || []).map((r) => Number(r.aluno_id)).filter(Boolean);
    const justPorAluno = new Map();
    if (alunoIds.length > 0) {
      try {
        const governanca = await carregarGovernancaAnoLetivoEscola(escolaId, ano);
        const perBim = (governanca?.periodos || []).find(
          (p) => p.tipo === "bimestre" && Number(p.numero) === bimestre && p.data_inicio && p.data_fim
        );
        const phAl = alunoIds.map(() => "?").join(",");
        const [jRows] = await pool.query(
          `SELECT aluno_id,
                  tipo,
                  DATE_FORMAT(data_inicio, '%Y-%m-%d') AS data_inicio,
                  DATE_FORMAT(data_fim, '%Y-%m-%d') AS data_fim,
                  COALESCE(dias, 1) AS dias
             FROM frequencia_justificativas
            WHERE escola_id = ?
              AND aluno_id IN (${phAl})
              AND (YEAR(data_inicio) = ? OR YEAR(data_fim) = ?)`,
          [escolaId, ...alunoIds, ano, ano]
        );
        for (const j of jRows || []) {
          const dIni = j.data_inicio;
          const dFim = j.data_fim || j.data_inicio;
          if (!dIni) continue;
          let pertenceAoBimestre = false;
          if (perBim) {
            pertenceAoBimestre = dIni <= perBim.data_fim && dFim >= perBim.data_inicio;
          } else {
            const mes = Number(dIni.split("-")[1] || 1);
            const bimMes = mes <= 4 ? 1 : mes <= 7 ? 2 : mes <= 9 ? 3 : 4;
            pertenceAoBimestre = bimMes === bimestre;
          }
          if (pertenceAoBimestre) {
            const prev = justPorAluno.get(Number(j.aluno_id)) || { qtd: 0, dias: 0 };
            prev.qtd += 1;
            prev.dias += Math.max(1, Number(j.dias || 1));
            justPorAluno.set(Number(j.aluno_id), prev);
          }
        }
      } catch (_) {}
    }

    const alunosEnriquecidos = (rows || []).map((r) => {
      const jInfo = justPorAluno.get(Number(r.aluno_id)) || { qtd: 0, dias: 0 };
      return {
        ...r,
        atestados_bimestre_qtd: jInfo.qtd,
        dias_justificados_bimestre: jInfo.dias,
      };
    });

    return res.json({
      ok: true,
      is_agrupamento: isAgrupamento,
      resumo_chamada: resumoChamada,
      alunos: alunosEnriquecidos,
    });
  } catch (err) {
    console.error("Erro ao buscar alunos com notas do boletim:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar lista de alunos." });
  }
});

// ────────────────────────────────────────────────
// POST: Salvar/atualizar notas e faltas do boletim em lote
// URL: POST /api/professores/boletim/salvar
// Body: turma_id, is_agrupamento (opcional), disciplina_id, bimestre, ano, lancamentos: [{ aluno_id, nota, faltas }]
// ────────────────────────────────────────────────
router.post("/boletim/salvar", autenticarToken, verificarEscola, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const escolaId = req.user?.escola_id;
    const {
      turma_id,
      is_agrupamento,
      disciplina_id,
      bimestre,
      ano = new Date().getFullYear(),
      lancamentos,
    } = req.body;

    let cpf = req.user?.cpf;
    let nomeUsuario = req.user?.nome || null;
    const userId =
      req.user?.id ||
      req.user?.usuario_id ||
      req.user?.userId ||
      req.user?.usuarioId ||
      req.user?.user_id ||
      req.user?.id_usuario;

    if ((!cpf || !nomeUsuario) && userId) {
      const [urows] = await pool.query("SELECT cpf, nome FROM usuarios WHERE id = ? LIMIT 1", [userId]);
      if (!cpf && urows?.[0]?.cpf) cpf = String(urows[0].cpf);
      if (!nomeUsuario && urows?.[0]?.nome) nomeUsuario = String(urows[0].nome);
    }

    if (!escolaId || !turma_id || !disciplina_id || !bimestre || !Array.isArray(lancamentos)) {
      return res.status(400).json({ ok: false, message: "Dados de requisição inválidos ou incompletos." });
    }

    const cleanCpf = String(cpf || "").replace(/\D/g, "");
    const perfil = String(req.user?.perfil || "").toLowerCase().trim();
    const perfisDirecao = [
      "diretor",
      "direcao",
      "vice_diretor",
      "admin",
      "administrador",
    ];
    const isDirecao = perfisDirecao.includes(perfil);
    const isSecretaria = perfil === "secretaria" || perfil === "secretario";

    let secretariaAutorizada = false;
    if (isSecretaria) {
      try {
        const [[cfgSec]] = await pool.query(
          `SELECT valor FROM configuracoes_escola
           WHERE escola_id = ? AND chave = 'secretaria.edita_notas'
           LIMIT 1`,
          [escolaId]
        );
        const val = String(cfgSec?.valor ?? "0").toLowerCase().trim();
        secretariaAutorizada = val === "1" || val === "true";
      } catch (cfgErr) {
        console.warn("[boletim/salvar] Erro ao consultar secretaria.edita_notas:", cfgErr.message);
        secretariaAutorizada = false;
      }

      if (!secretariaAutorizada) {
        return res.status(403).json({
          ok: false,
          message: "Acesso negado: a edição direta de notas pela Secretaria está desativada na Governança da escola.",
        });
      }
    }

    const isGestor = isDirecao || secretariaAutorizada;

    if (!isGestor && !cleanCpf) {
      return res.status(400).json({ ok: false, message: "CPF do docente não identificado para validar modulação." });
    }

    let isAgr = is_agrupamento === 1 || is_agrupamento === true || is_agrupamento === "1" || is_agrupamento === "true";
    if (!isAgr && is_agrupamento == null) {
      const [[regRow]] = await pool.query(
        "SELECT id FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
        [turma_id, escolaId]
      );
      if (!regRow) {
        const [[agrRow]] = await pool.query(
          "SELECT id FROM agrupamentos WHERE id = ? AND escola_id = ? LIMIT 1",
          [turma_id, escolaId]
        );
        if (agrRow) isAgr = true;
      }
    }

    if (!isGestor) {
      if (isAgr) {
        const [[modAgrValidation]] = await pool.query(
          `SELECT 1
           FROM professores p
           JOIN agrupamento_modulacao am ON am.professor_id = p.id
           WHERE p.escola_id = ?
             AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
             AND am.agrupamento_id = ?
             AND am.disciplina_id = ?
           LIMIT 1`,
          [escolaId, cleanCpf, turma_id, disciplina_id]
        );
        if (!modAgrValidation) {
          return res.status(403).json({
            ok: false,
            message: "Acesso negado: você não está modulado para este agrupamento e disciplina.",
          });
        }
      } else {
        // 1. Validar se o professor está modulado para esta turma regular e disciplina
        const [[modValidation]] = await pool.query(
          `SELECT 1
           FROM professores p
           JOIN modulacao m ON m.professor_id = p.id
           WHERE p.escola_id = ?
             AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
             AND m.turma_id = ?
             AND m.disciplina_id = ?
           LIMIT 1`,
          [escolaId, cleanCpf, turma_id, disciplina_id]
        );

        if (!modValidation) {
          return res.status(403).json({
            ok: false,
            message: "Acesso negado: você não está modulado para esta turma e disciplina.",
          });
        }
      }
    }

    // Zero-Trust: quando o diário desta turma/disciplina/bimestre está fechado/bloqueado,
    // nenhuma edição avulsa de nota pelo Boletim Manual é permitida; o único canal autorizado
    // pós-fechamento é a Direção (Diretor/Vice-Diretor) via Conselho de Classe -> Mapa de Nota.
    if (!isAgr) {
      const tentaSalvarNota = lancamentos.some(
        (l) => l && Object.prototype.hasOwnProperty.call(l, "nota") && l.nota !== undefined
      );
      if (tentaSalvarNota) {
        const bloq = await verificarBloqueioPorTurmaDisciplinaBimestre(pool, {
          escolaId,
          turmaId: turma_id,
          disciplinaId: disciplina_id,
          ano,
          bimestre,
        });
        if (bloq.bloqueado) {
          return res.status(403).json({
            ok: false,
            message: isPerfilDiretorOuVice(req)
              ? "Diário bloqueado. Para manter Diário e Boletim sincronizados, realize o ajuste de nota em Conselho de Classe → Mapa de Nota."
              : bloq.bloqueado_pela_direcao
              ? "Edição de notas bloqueada pela Direção para esta turma/disciplina."
              : "O diário desta turma/disciplina já está fechado e não permite alterar notas.",
          });
        }
      }
    }

    // 3. Iniciar transação para garantir integridade dos dados
    await conn.beginTransaction();

    for (const l of lancamentos) {
      const { aluno_id, nota, faltas } = l;

      // Validação básica por aluno
      let notaValue = nota === "" || nota === null || nota === undefined ? null : parseFloat(String(nota).replace(",", "."));
      let faltasValue = faltas === "" || faltas === null || faltas === undefined ? null : parseInt(faltas, 10);

      if (notaValue !== null && (Number.isNaN(notaValue) || notaValue < 0 || notaValue > 10)) {
        throw new Error(`Nota inválida para o aluno ID ${aluno_id}. Deve ser entre 0.0 e 10.0.`);
      }
      if (faltasValue !== null && (Number.isNaN(faltasValue) || faltasValue < 0)) {
        throw new Error(`Faltas inválidas para o aluno ID ${aluno_id}. Deve ser um número inteiro maior ou igual a 0.`);
      }

      await conn.query(
        `INSERT INTO notas
          (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, faltas, data_lancamento)
        VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          nota = VALUES(nota),
          faltas = VALUES(faltas),
          data_lancamento = NOW()`,
        [escolaId, aluno_id, ano, bimestre, disciplina_id, notaValue, faltasValue]
      );
    }

    await conn.commit();

    if (isGestor) {
      const ipOrigem =
        String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "")
          .split(",")[0]
          .trim() || null;
      const detalheAuditoria = JSON.stringify({
        perfil,
        turma_id,
        is_agrupamento: Boolean(isAgr),
        disciplina_id,
        bimestre,
        ano,
        total_lancamentos: lancamentos.length,
      });
      pool
        .query(
          `INSERT INTO governanca_auditoria_logs
             (escola_id, usuario_id, nome_usuario, cpf_usuario, acao, detalhe, ip_origem)
           VALUES (?, ?, ?, ?, 'BOLETIM_EDICAO_ADMINISTRATIVA', ?, ?)`,
          [escolaId, userId || 0, nomeUsuario, cleanCpf || null, detalheAuditoria, ipOrigem]
        )
        .catch(() => {});
    }

    reconciliarNotasComModulacao(pool, escolaId).catch(() => {});
    return res.json({ ok: true, message: "Notas e faltas do boletim salvas com sucesso." });
  } catch (err) {
    await conn.rollback();
    console.error("Erro ao salvar notas do boletim:", err);
    return res.status(500).json({ ok: false, message: err.message || "Erro interno ao salvar notas." });
  } finally {
    conn.release();
  }
});

// ────────────────────────────────────────────────
// GET: Buscar professor por ID
// - Retorna p.turno (campo da própria tabela)
// ────────────────────────────────────────────────
router.get("/:id", verificarEscola, async (req, res) => {
  const { id } = req.params;
  const { escola_id } = req.user;
  try {
    const [rows] = await pool.query(
      `
      SELECT
        p.*,
        d.nome AS disciplina_nome,
        t.nome AS turma_nome,
        e.nome AS nome_escola
      FROM professores p
      LEFT JOIN disciplinas d ON p.disciplina_id = d.id
      LEFT JOIN turmas t      ON p.turma_id     = t.id
      LEFT JOIN escolas e     ON p.escola_id    = e.id
      WHERE p.id = ? AND p.escola_id = ?
      `,
      [id, escola_id]
    );
    if (!rows.length) return res.status(404).json({ message: "Professor não encontrado." });

    const profBase = normalizarProfessorRowSaida(rows[0]);
    const { anoFiltro, vinculos, agrupamentos } = await carregarVinculosEAgrupamentosProfessorAno(
      pool,
      {
        escolaId: escola_id,
        professorId: Number(id),
        anoLetivo: req.query.ano_letivo || req.query.ano,
        profRow: rows[0],
      }
    );
    const resumoCarga = calcularResumoCargaProfessor(vinculos, agrupamentos);
    const aulasCadastroBruta = Math.max(0, Number(rows[0].aulas) || 0);
    const cargaCadastroEfetiva =
      aulasCadastroBruta > 0 ? aulasCadastroBruta : resumoCarga.carga_total;

    res.json({
      ...profBase,
      aulas: cargaCadastroEfetiva,
      carga_cadastro: cargaCadastroEfetiva,
      carga_cadastro_bruta: aulasCadastroBruta,
      inconsistencia_carga:
        aulasCadastroBruta > 0 && resumoCarga.carga_total > aulasCadastroBruta,
      ano_letivo_contexto: anoFiltro,
      vinculos,
      agrupamentos_vinculos: agrupamentos,
      carga_total: resumoCarga.carga_total,
      resumo_carga: resumoCarga,
    });
  } catch (err) {
    console.error("Erro ao buscar professor:", err);
    res.status(500).json({ message: "Erro ao buscar professor." });
  }
});

// ────────────────────────────────────────────────
/*
POST: Criar professor — NOVO MODELO UNIFICADO
- Unicidade: 1 CPF = 1 professor por escola (sem duplicata por disciplina)
- Se CPF já existe → retorna 409 com dados do professor existente
  (frontend usa isso para perguntar "Este é o professor? Adicionar vínculo?")
- Vínculo de disciplina/turno é adicionado SEPARADAMENTE via POST /:id/vinculos
*/
// ────────────────────────────────────────────────
router.post("/", verificarEscola, async (req, res) => {
  try {
    const {
      cpf,
      nome,
      data_nascimento,
      sexo,
      apelido = null,
      eh_vaga_generica = null,
      // Campos de vínculo (opcionais — para compatibilidade com fluxo legado e cadastro rápido)
      disciplina_id = null,
      turno = null,
      aulas = 0,
      semestre = null,
    } = req.body;
    const { escola_id } = req.user;

    const semVal = semestre != null ? Number(semestre) : null;
    const cpfLimpo = String(cpf || "").replace(/\D/g, "");
    const nomeLimpo = String(nome || apelido || "").trim();
    const apelidoLimpo = apelido ? String(apelido).trim().slice(0, 40) : null;

    if (!nomeLimpo) {
      return res.status(400).json({ message: "Informe o nome ou apelido do professor (ex.: Maria ou Prof_1)." });
    }
    if (cpfLimpo && cpfLimpo.length !== 11) {
      return res.status(400).json({ message: "Quando informado, o CPF deve conter 11 dígitos numéricos (ou deixe em branco para vaga/cadastro rápido)." });
    }

    const anoPadraoCadastro = getAnoLetivoAtual();
    const anoNovoVinc = normalizarAnoLetivoParam(req.body.ano_letivo || req.body.ano, anoPadraoCadastro);

    // ✅ Verifica duplicata por CPF puro somente quando o CPF foi informado
    if (cpfLimpo.length === 11) {
      await ensureProfessorIsolamentoTables(pool);
      const [[existente]] = await pool.query(
        `SELECT id, nome, cpf, status FROM professores
          WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND escola_id = ? LIMIT 1`,
        [cpfLimpo, escola_id]
      );

      if (existente) {
        // Se o professor havia sido excluído APENAS deste ano letivo (ex.: 2027), re-inclui neste ano sem duplicar registro!
        const [[estavaExcluidoNoAno]] = await pool.query(
          `SELECT id FROM professor_anos_excluidos
            WHERE escola_id = ? AND professor_id = ? AND ano_letivo = ? LIMIT 1`,
          [escola_id, existente.id, anoNovoVinc]
        ).catch(() => [[null]]);

        if (estavaExcluidoNoAno) {
          await pool.query(
            `DELETE FROM professor_anos_excluidos
              WHERE escola_id = ? AND professor_id = ? AND ano_letivo = ?`,
            [escola_id, existente.id, anoNovoVinc]
          );
          if (existente.status === "inativo") {
            await pool.query(
              `UPDATE professores SET status = 'ativo', nome = UPPER(?) WHERE id = ? AND escola_id = ?`,
              [nomeLimpo, existente.id, escola_id]
            );
          }
          if (disciplina_id && turno) {
            const connReinc = await pool.getConnection();
            try {
              await connReinc.beginTransaction();
              await upsertVinculoConsolidado(connReinc, {
                escolaId: escola_id,
                professorId: existente.id,
                turno,
                disciplinaId: disciplina_id,
                etapaId: null,
                aulas: Number(aulas) || 0,
                semestre: semVal ?? 0,
                anoLetivo: anoNovoVinc,
              });
              await connReinc.commit();
            } catch {
              try { await connReinc.rollback(); } catch {}
            } finally {
              connReinc.release();
            }
          }
          await pool.query(
            `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo)
               VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
            [cpfLimpo, nomeLimpo, escola_id]
          );
          return res.status(201).json({
            message: `Professor reincluído no Ano Letivo ${anoNovoVinc} com sucesso.`,
            id: existente.id,
            nome: nomeLimpo.toUpperCase(),
            apelido: apelidoLimpo,
            eh_vaga_generica: 0,
            reincluido_ano_letivo: anoNovoVinc,
          });
        }

        return res.status(409).json({
          message: "Professor já cadastrado com este CPF.",
          professor_existente: existente,
        });
      }
    }

    const vagaFlag =
      eh_vaga_generica !== null && eh_vaga_generica !== undefined
        ? Number(Boolean(eh_vaga_generica))
        : cpfLimpo.length === 11
        ? 0
        : 1;

    await ensureProfessorIsolamentoTables(pool);
    const schemaMeta = await getProfessoresSchemaMeta(pool);
    const cpfParaBanco =
      cpfLimpo.length === 11
        ? cpfLimpo
        : schemaMeta.cpfNullable
        ? null
        : gerarTokenCpfVagaSemDigitos();

    const colsInsert = ["cpf", "nome"];
    const placeholdersInsert = ["?", "UPPER(?)"];
    const paramsInsert = [cpfParaBanco, nomeLimpo];

    if (schemaMeta.hasApelido) {
      colsInsert.push("apelido");
      placeholdersInsert.push("?");
      paramsInsert.push(apelidoLimpo);
    }
    if (schemaMeta.hasEhVagaGenerica) {
      colsInsert.push("eh_vaga_generica");
      placeholdersInsert.push("?");
      paramsInsert.push(vagaFlag);
    }

    colsInsert.push("data_nascimento", "sexo", "escola_id", "status", "disciplina_id", "turno", "aulas");
    placeholdersInsert.push("?", "?", "?", "'ativo'", "?", "?", "?");
    paramsInsert.push(
      data_nascimento || null,
      sexo || null,
      escola_id,
      disciplina_id || null,
      turno || null,
      Number(aulas) || 0
    );

    const [insertResult] = await pool.query(
      `INSERT INTO professores (${colsInsert.join(", ")}) VALUES (${placeholdersInsert.join(", ")})`,
      paramsInsert
    );

    const novoProfId = insertResult.insertId;

    await pool
      .query(
        `INSERT INTO professor_ano_origem (escola_id, professor_id, criado_ano_letivo)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE criado_ano_letivo = LEAST(criado_ano_letivo, VALUES(criado_ano_letivo))`,
        [escola_id, novoProfId, anoNovoVinc]
      )
      .catch(() => {});

    // Se vieram dados de vínculo no body, cria o primeiro vínculo automaticamente
    if (disciplina_id && turno) {
      const connVinc = await pool.getConnection();
      try {
        await connVinc.beginTransaction();
        await upsertVinculoConsolidado(connVinc, {
          escolaId: escola_id,
          professorId: novoProfId,
          turno,
          disciplinaId: disciplina_id,
          etapaId: null,
          aulas: Number(aulas) || 0,
          semestre: semVal ?? 0,
          anoLetivo: anoNovoVinc,
        });
        await connVinc.commit();
      } catch {
        try { await connVinc.rollback(); } catch {}
      } finally {
        connVinc.release();
      }
    }

    // Cria pré-cadastro em `usuarios` APENAS se CPF real foi informado,
    // usando INSERT IGNORE para JAMAIS sobrescrever perfil de Diretor/Coordenador ou senha existente!
    if (cpfLimpo.length === 11) {
      await pool.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo)
           VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [cpfLimpo, nomeLimpo, escola_id]
      );
    }

    res.status(201).json({
      message: "Professor cadastrado com sucesso.",
      id: novoProfId,
      nome: nomeLimpo.toUpperCase(),
      apelido: apelidoLimpo,
      eh_vaga_generica: vagaFlag,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Conflito: professor já cadastrado com esta configuração." });
    }
    console.error("Erro ao cadastrar professor:", err);
    res.status(500).json({ message: "Erro ao cadastrar professor." });
  }
});

// ────────────────────────────────────────────────
// POST: Gerador 1-Clique de Vagas / Professores Genéricos (Prof_1, Prof_5...)
// Ideal para carências e elaboração de horários estilo Urânia sem exigir CPF
// ────────────────────────────────────────────────
router.post("/gerar-vaga-rapida", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const {
      prefixo = "Prof",
      quantidade = 1,
      disciplina_id = null,
      turno = null,
      aulas = 0,
      semestre = 0,
      ano_letivo = null,
    } = req.body || {};

    const qtd = Math.min(Math.max(Number(quantidade) || 1, 1), 30);
    const prefLimpo = String(prefixo || "Prof").trim().replace(/\s+/g, "_").slice(0, 24) || "Prof";
    const anoVal = normalizarAnoLetivoParam(ano_letivo, getAnoLetivoAtual());

    const [existentes] = await pool.query(
      "SELECT nome FROM professores WHERE escola_id = ?",
      [escola_id]
    );
    const nomesSet = new Set((existentes || []).map((r) => String(r.nome || "").toUpperCase().trim()));

    let seq = 1;
    const criados = [];

    for (let i = 0; i < qtd; i++) {
      let candidato = "";
      while (seq < 5000) {
        candidato = `${prefLimpo}_${seq}`;
        seq++;
        if (!nomesSet.has(candidato.toUpperCase())) {
          nomesSet.add(candidato.toUpperCase());
          break;
        }
      }

      await ensureProfessorIsolamentoTables(pool);
      const schemaMetaVaga = await getProfessoresSchemaMeta(pool);
      const cpfVaga = schemaMetaVaga.cpfNullable ? null : gerarTokenCpfVagaSemDigitos(i + 1);

      const colsVaga = ["cpf", "nome"];
      const phVaga = ["?", "UPPER(?)"];
      const paramsVaga = [cpfVaga, candidato];

      if (schemaMetaVaga.hasApelido) {
        colsVaga.push("apelido");
        phVaga.push("?");
        paramsVaga.push(candidato);
      }
      if (schemaMetaVaga.hasEhVagaGenerica) {
        colsVaga.push("eh_vaga_generica");
        phVaga.push("1");
      }

      colsVaga.push("escola_id", "status", "disciplina_id", "turno", "aulas");
      phVaga.push("?", "'ativo'", "?", "?", "?");
      paramsVaga.push(escola_id, disciplina_id || null, turno || null, Number(aulas) || 0);

      const [ins] = await pool.query(
        `INSERT INTO professores (${colsVaga.join(", ")}) VALUES (${phVaga.join(", ")})`,
        paramsVaga
      );
      const pid = ins.insertId;
      await pool
        .query(
          `INSERT INTO professor_ano_origem (escola_id, professor_id, criado_ano_letivo)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE criado_ano_letivo = LEAST(criado_ano_letivo, VALUES(criado_ano_letivo))`,
          [escola_id, pid, anoVal]
        )
        .catch(() => {});

      if (disciplina_id && turno) {
        const connVinc = await pool.getConnection();
        try {
          await connVinc.beginTransaction();
          await upsertVinculoConsolidado(connVinc, {
            escolaId: escola_id,
            professorId: pid,
            turno,
            disciplinaId: Number(disciplina_id),
            etapaId: null,
            aulas: Number(aulas) || 0,
            semestre: Number(semestre) || 0,
            anoLetivo: anoVal,
          });
          await connVinc.commit();
        } catch {
          try { await connVinc.rollback(); } catch {}
        } finally {
          connVinc.release();
        }
      }

      criados.push({
        id: pid,
        nome: candidato.toUpperCase(),
        apelido: candidato,
        cpf: null,
        eh_vaga_generica: 1,
      });
    }

    return res.status(201).json({
      ok: true,
      message: criados.length === 1 ? `Vaga ${criados[0].nome} criada.` : `${criados.length} vagas criadas.`,
      criados,
    });
  } catch (err) {
    console.error("Erro ao gerar vaga rápida:", err);
    return res.status(500).json({ message: "Erro ao gerar vaga rápida de professor." });
  }
});

// ────────────────────────────────────────────────
// PATCH: Atualizar Nome / Apelido / CPF / Carga de Cadastro de professor ou efetivar Vaga (Prof_1 -> Titular Real)
// Mantém o mesmo `professor_id`, preservando 100% da Modulação e da Grade Horária e garantindo coerência com os vínculos!
// ────────────────────────────────────────────────
router.patch("/:id/dados-basicos", verificarEscola, async (req, res) => {
  const connPatch = await pool.getConnection();
  try {
    const profId = Number(req.params.id);
    const { escola_id } = req.user;
    const {
      nome,
      apelido,
      cpf,
      aulas,
      turno,
      disciplina_id,
      ano_letivo = null,
      ano = null,
      ajustar_vinculo_unico = false,
    } = req.body || {};

    if (aulas !== undefined && aulas !== null && aulas !== "") {
      const aulasNum = Number(aulas);
      if (Number.isNaN(aulasNum) || aulasNum < 0 || aulasNum > 60) {
        return res
          .status(400)
          .json({ message: "A carga horária de cadastro deve estar entre 0 e 60 aulas semanais." });
      }
    }

    const schemaMetaPatch = await getProfessoresSchemaMeta(connPatch);
    await connPatch.beginTransaction();

    const selectColsPatch = [
      "id",
      "nome",
      "cpf",
      "turno",
      "disciplina_id",
      "COALESCE(aulas, 0) AS aulas",
      "status",
      schemaMetaPatch.hasApelido ? "apelido" : "NULL AS apelido",
      schemaMetaPatch.hasEhVagaGenerica ? "eh_vaga_generica" : "0 AS eh_vaga_generica",
    ];
    const [[atual]] = await connPatch.query(
      `SELECT ${selectColsPatch.join(", ")} FROM professores WHERE id = ? AND escola_id = ? LIMIT 1 FOR UPDATE`,
      [profId, escola_id]
    );
    if (!atual) {
      await connPatch.rollback();
      return res.status(404).json({ message: "Professor não encontrado." });
    }

    const novoNome = nome !== undefined ? String(nome || "").trim() : atual.nome;
    if (!novoNome) {
      await connPatch.rollback();
      return res.status(400).json({ message: "O nome do professor não pode ficar vazio." });
    }

    const novoApelido =
      apelido !== undefined
        ? String(apelido || "").trim().slice(0, 40) || null
        : atual.apelido;

    let novoCpf = isCpfPlaceholderVaga(atual.cpf) ? null : atual.cpf;
    if (cpf !== undefined) {
      const digits = String(cpf || "").replace(/\D/g, "");
      if (digits.length === 0) {
        novoCpf = null;
      } else if (digits.length === 11) {
        const [[dup]] = await connPatch.query(
          `SELECT id, nome FROM professores
            WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND escola_id = ? AND id != ? LIMIT 1`,
          [digits, escola_id, profId]
        );
        if (dup) {
          await connPatch.rollback();
          return res.status(409).json({
            message: `Este CPF já pertence a outro cadastro (${dup.nome}). Use Substituição Docente se desejar unificar.`,
          });
        }
        novoCpf = digits;
      } else {
        await connPatch.rollback();
        return res.status(400).json({ message: "CPF inválido: informe 11 dígitos ou deixe em branco." });
      }
    }

    let novaCargaCadastro =
      aulas !== undefined && aulas !== null && aulas !== ""
        ? Math.max(0, Number(aulas) || 0)
        : Math.max(0, Number(atual.aulas) || 0);

    const anoEfetivo = normalizarAnoLetivoParam(ano_letivo || ano, getAnoLetivoAtual());

    if (aulas !== undefined && aulas !== null && aulas !== "") {
      const { vinculos: vincAno, agrupamentos: agrAno } =
        await carregarVinculosEAgrupamentosProfessorAno(connPatch, {
          escolaId: escola_id,
          professorId: profId,
          anoLetivo: anoEfetivo,
          profRow: atual,
          lockVinculos: true,
        });

      const coerencia = avaliarCoerenciaCadastroComVinculos({
        novaCargaCadastro,
        vinculosAtuais: vincAno,
        agrupamentosAtuais: agrAno,
      });

      if (!coerencia.ok) {
        if (
          Boolean(ajustar_vinculo_unico) &&
          coerencia.pode_ajustar_vinculo_unico &&
          coerencia.vinculo_unico?.id
        ) {
          await connPatch.query(
            `UPDATE professor_vinculos
                SET aulas = ?
              WHERE id = ? AND professor_id = ? AND escola_id = ?`,
            [novaCargaCadastro, coerencia.vinculo_unico.id, profId, escola_id]
          );
        } else {
          await connPatch.rollback();
          return res.status(409).json({
            code: "CADASTRO_MENOR_QUE_VINCULOS",
            message: `A carga de cadastro informada (${novaCargaCadastro}h) é menor que a soma atual dos vínculos do professor em ${anoEfetivo} (${coerencia.carga_vinculos_atual}h).`,
            carga_cadastro_proposta: novaCargaCadastro,
            carga_vinculos_atual: coerencia.carga_vinculos_atual,
            diferenca: coerencia.diferenca,
            qtd_vinculos: coerencia.qtd_vinculos,
            pode_ajustar_vinculo_unico: coerencia.pode_ajustar_vinculo_unico,
            vinculo_unico: coerencia.vinculo_unico
              ? {
                  id: coerencia.vinculo_unico.id,
                  turno: coerencia.vinculo_unico.turno,
                  disciplina_id: coerencia.vinculo_unico.disciplina_id,
                  disciplina_nome: coerencia.vinculo_unico.disciplina_nome,
                  aulas: Number(coerencia.vinculo_unico.aulas) || 0,
                  semestre: Number(coerencia.vinculo_unico.semestre) || 0,
                }
              : null,
            ano_letivo: anoEfetivo,
          });
        }
      } else if (coerencia.qtd_vinculos === 0 && turno && disciplina_id) {
        // Caso o docente ainda não possuísse nenhum vínculo no ano letivo e tenha preenchido Turno + Disciplina na edição:
        await upsertVinculoConsolidado(connPatch, {
          escolaId: escola_id,
          professorId: profId,
          turno: String(turno).trim().toUpperCase(),
          disciplinaId: Number(disciplina_id),
          etapaId: null,
          aulas: novaCargaCadastro,
          semestre: 0,
          anoLetivo: anoEfetivo,
        });
      }
    }

    const novaFlagVaga = novoCpf ? 0 : /^PROF[_\s-]?\d+$/i.test(novoNome) ? 1 : 0;
    const cpfParaUpdate =
      novoCpf ||
      (schemaMetaPatch.cpfNullable
        ? null
        : isCpfPlaceholderVaga(atual.cpf)
        ? atual.cpf
        : gerarTokenCpfVagaSemDigitos(profId));

    const setClauses = ["nome = UPPER(?)", "cpf = ?"];
    const setParams = [novoNome, cpfParaUpdate];
    if (schemaMetaPatch.hasApelido) {
      setClauses.push("apelido = ?");
      setParams.push(novoApelido);
    }
    if (schemaMetaPatch.hasEhVagaGenerica) {
      setClauses.push("eh_vaga_generica = ?");
      setParams.push(novaFlagVaga);
    }
    if (aulas !== undefined && aulas !== null && aulas !== "") {
      setClauses.push("aulas = ?");
      setParams.push(novaCargaCadastro);
    }
    if (turno && disciplina_id && (!atual.disciplina_id || !atual.turno)) {
      setClauses.push("turno = ?", "disciplina_id = ?");
      setParams.push(String(turno).trim().toUpperCase(), Number(disciplina_id));
    }
    setParams.push(profId, escola_id);

    await connPatch.query(
      `UPDATE professores SET ${setClauses.join(", ")} WHERE id = ? AND escola_id = ?`,
      setParams
    );

    if (novoCpf) {
      await connPatch.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo)
           VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [novoCpf, novoNome, escola_id]
      );
    }

    await connPatch.commit();

    return res.json({
      ok: true,
      message: "Cadastro do professor atualizado mantendo 100% da coerência de carga e grade horária.",
      professor: {
        id: profId,
        nome: novoNome.toUpperCase(),
        apelido: novoApelido,
        cpf: novoCpf,
        aulas: novaCargaCadastro,
        carga_cadastro: novaCargaCadastro,
        eh_vaga_generica: novaFlagVaga,
      },
    });
  } catch (err) {
    try {
      await connPatch.rollback();
    } catch {}
    console.error("Erro ao atualizar dados básicos do professor:", err);
    return res.status(500).json({ message: "Erro ao atualizar professor." });
  } finally {
    connPatch.release();
  }
});

// ────────────────────────────────────────────────
// POST: Adicionar vínculo a professor existente
// Body: { turno, disciplina_id, etapa_id, aulas, semestre, ano_letivo, atualizar_carga_cadastro, nova_carga_cadastro }
// ────────────────────────────────────────────────
router.post("/:id/vinculos", verificarEscola, async (req, res) => {
  const connVinc = await pool.getConnection();
  try {
    const profId = Number(req.params.id);
    const { escola_id } = req.user;
    const {
      turno,
      disciplina_id,
      etapa_id = null,
      aulas = 0,
      semestre = 0,
      ano_letivo = null,
      ano = null,
      atualizar_carga_cadastro = false,
      nova_carga_cadastro = null,
    } = req.body || {};
    const anoPadraoVinc = getAnoLetivoAtual();
    const anoVinc = normalizarAnoLetivoParam(ano_letivo || ano, anoPadraoVinc);
    const aulasNum = Number(aulas);

    if (!turno || !disciplina_id) {
      return res.status(400).json({ message: "turno e disciplina_id são obrigatórios." });
    }
    if (Number.isNaN(aulasNum) || aulasNum < 0 || aulasNum > 45) {
      return res.status(400).json({ message: "aulas deve ser entre 0 e 45." });
    }

    await connVinc.beginTransaction();

    // Verifica pertencimento multi-tenant e bloqueia linha do professor para coerência atômica de carga
    const [[prof]] = await connVinc.query(
      `SELECT id, nome, turno, disciplina_id, COALESCE(aulas, 0) AS aulas, status
         FROM professores
        WHERE id = ? AND escola_id = ?
        LIMIT 1
        FOR UPDATE`,
      [profId, escola_id]
    );
    if (!prof) {
      await connVinc.rollback();
      return res.status(404).json({ message: "Professor não encontrado." });
    }

    const semVal = Number(semestre) || 0;
    const etapaVal = etapa_id ? Number(etapa_id) : null;
    const turnoUpper = String(turno).trim().toUpperCase();

    const { vinculos: vincAtuais, agrupamentos: agrAtuais } =
      await carregarVinculosEAgrupamentosProfessorAno(connVinc, {
        escolaId: escola_id,
        professorId: profId,
        anoLetivo: anoVinc,
        profRow: prof,
        lockVinculos: true,
      });

    const coerencia = avaliarCoerenciaVinculoComCadastro({
      aulasCadastroBruto: prof.aulas,
      vinculosAtuais: vincAtuais,
      agrupamentosAtuais: agrAtuais,
      modo: "criar",
      vinculoId: null,
      novoVinculo: {
        turno: turnoUpper,
        disciplina_id: Number(disciplina_id),
        etapa_id: etapaVal,
        semestre: semVal,
        aulas: aulasNum,
      },
    });

    if (!coerencia.ok && !Boolean(atualizar_carga_cadastro)) {
      await connVinc.rollback();
      return res.status(409).json({
        code: "CARGA_VINCULOS_EXCEDE_CADASTRO",
        message: `A soma das cargas dos vínculos (${coerencia.nova_carga_vinculos}h) ultrapassa a carga de cadastro do professor (${coerencia.carga_cadastro}h).`,
        carga_cadastro: coerencia.carga_cadastro,
        carga_antes: coerencia.carga_antes,
        nova_carga_vinculos: coerencia.nova_carga_vinculos,
        excedente: coerencia.excedente,
        max_aulas_este_vinculo: coerencia.max_aulas_este_vinculo,
        outros_vinculos_ja_excedem: coerencia.outros_vinculos_ja_excedem,
        ano_letivo: anoVinc,
      });
    }

    await upsertVinculoConsolidado(connVinc, {
      escolaId: escola_id,
      professorId: profId,
      turno: turnoUpper,
      disciplinaId: Number(disciplina_id),
      etapaId: etapaVal,
      aulas: aulasNum,
      semestre: semVal,
      anoLetivo: anoVinc,
    });

    let cargaCadastroAtualizada = coerencia.carga_cadastro;
    if (coerencia.is_bootstrap_zero) {
      cargaCadastroAtualizada = coerencia.nova_carga_vinculos;
      await connVinc.query(
        `UPDATE professores
            SET aulas = ?,
                turno = COALESCE(turno, ?),
                disciplina_id = COALESCE(disciplina_id, ?)
          WHERE id = ? AND escola_id = ?`,
        [cargaCadastroAtualizada, turnoUpper, Number(disciplina_id), profId, escola_id]
      );
    } else if (Boolean(atualizar_carga_cadastro)) {
      const solicitado = Number(nova_carga_cadastro);
      cargaCadastroAtualizada = Math.min(
        60,
        Math.max(
          coerencia.nova_carga_vinculos,
          Number.isFinite(solicitado) && solicitado > 0 ? solicitado : coerencia.nova_carga_vinculos
        )
      );
      await connVinc.query(
        `UPDATE professores
            SET aulas = ?,
                turno = COALESCE(turno, ?),
                disciplina_id = COALESCE(disciplina_id, ?)
          WHERE id = ? AND escola_id = ?`,
        [cargaCadastroAtualizada, turnoUpper, Number(disciplina_id), profId, escola_id]
      );
    } else if (!prof.disciplina_id || !prof.turno) {
      await connVinc.query(
        `UPDATE professores
            SET turno = COALESCE(turno, ?),
                disciplina_id = COALESCE(disciplina_id, ?)
          WHERE id = ? AND escola_id = ?`,
        [turnoUpper, Number(disciplina_id), profId, escola_id]
      );
    }

    await connVinc.commit();

    res.status(201).json({
      ok: true,
      message: Boolean(atualizar_carga_cadastro)
        ? `Vínculo adicionado e carga de cadastro atualizada para ${cargaCadastroAtualizada}h.`
        : "Vínculo adicionado com sucesso.",
      carga_cadastro: cargaCadastroAtualizada,
      carga_vinculos: coerencia.nova_carga_vinculos,
    });
  } catch (err) {
    try {
      await connVinc.rollback();
    } catch {}
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Professor já tem este vínculo (turno + disciplina + semestre)." });
    }
    console.error("Erro ao adicionar vínculo:", err);
    res.status(500).json({ message: "Erro ao adicionar vínculo." });
  } finally {
    connVinc.release();
  }
});

// ────────────────────────────────────────────────
// PUT: Editar vínculo específico de professor existente
// Body: { turno, disciplina_id, etapa_id, aulas, semestre, ano_letivo, atualizar_carga_cadastro, nova_carga_cadastro }
// Funciona tanto para escolas completas (Educa.Melhor) quanto para HORARIOS_STANDALONE
// ────────────────────────────────────────────────
router.put("/:id/vinculos/:vinculo_id", verificarEscola, async (req, res) => {
  const connVinc = await pool.getConnection();
  try {
    const profId = Number(req.params.id);
    const rawVinculoId = String(req.params.vinculo_id || "").trim();
    const vinculoId = rawVinculoId === "legado" ? 0 : Number(rawVinculoId);
    const { escola_id } = req.user;
    const {
      turno,
      disciplina_id,
      etapa_id = null,
      aulas = 0,
      semestre = 0,
      ano_letivo = null,
      ano = null,
      atualizar_carga_cadastro = false,
      nova_carga_cadastro = null,
    } = req.body || {};

    const anoPadraoVinc = getAnoLetivoAtual();
    const anoVincReq = normalizarAnoLetivoParam(ano_letivo || ano, anoPadraoVinc);
    const turnoUpper = String(turno || "").trim().toUpperCase();
    const turnoKey = turnoUpper.toLowerCase();
    const discIdNum = Number(disciplina_id);
    const aulasNum = Number(aulas);
    const semVal = Number(semestre) || 0;

    if (!profId || Number.isNaN(vinculoId) || vinculoId < 0) {
      return res.status(400).json({ message: "Identificador de vínculo inválido." });
    }
    if (!turnoUpper || !discIdNum) {
      return res.status(400).json({ message: "turno e disciplina_id são obrigatórios." });
    }
    if (Number.isNaN(aulasNum) || aulasNum < 0 || aulasNum > 45) {
      return res.status(400).json({ message: "aulas deve ser entre 0 e 45." });
    }
    if (![0, 1, 2].includes(semVal)) {
      return res.status(400).json({ message: "semestre inválido (use 0=Anual, 1=1º Sem ou 2=2º Sem)." });
    }

    await connVinc.beginTransaction();

    // Verifica pertencimento multi-tenant do professor e da disciplina à escola autenticada (com lock no professor)
    const [[[prof]], [[disc]]] = await Promise.all([
      connVinc.query(
        `SELECT id, nome, turno, disciplina_id, COALESCE(aulas, 0) AS aulas, status
           FROM professores
          WHERE id = ? AND escola_id = ?
          LIMIT 1
          FOR UPDATE`,
        [profId, escola_id]
      ),
      connVinc.query(`SELECT id FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1`, [
        discIdNum,
        escola_id,
      ]),
    ]);
    if (!prof) {
      await connVinc.rollback();
      return res.status(404).json({ message: "Professor não encontrado nesta escola." });
    }
    if (!disc) {
      await connVinc.rollback();
      return res.status(404).json({ message: "Disciplina não encontrada nesta escola." });
    }

    // Caso especial de registro legado sem linha prévia em professor_vinculos (vinculo_id === 0)
    if (vinculoId === 0) {
      const { vinculos: vincAtuaisLeg, agrupamentos: agrAtuaisLeg } =
        await carregarVinculosEAgrupamentosProfessorAno(connVinc, {
          escolaId: escola_id,
          professorId: profId,
          anoLetivo: anoVincReq,
          profRow: prof,
          lockVinculos: true,
        });

      const coerenciaLeg = avaliarCoerenciaVinculoComCadastro({
        aulasCadastroBruto: prof.aulas,
        vinculosAtuais: vincAtuaisLeg,
        agrupamentosAtuais: agrAtuaisLeg,
        modo: "editar",
        vinculoId: 0,
        novoVinculo: {
          turno: turnoUpper,
          disciplina_id: discIdNum,
          etapa_id: etapa_id ? Number(etapa_id) : null,
          semestre: semVal,
          aulas: aulasNum,
        },
      });

      if (!coerenciaLeg.ok && !Boolean(atualizar_carga_cadastro)) {
        await connVinc.rollback();
        return res.status(409).json({
          code: "CARGA_VINCULOS_EXCEDE_CADASTRO",
          message: `A soma das cargas dos vínculos (${coerenciaLeg.nova_carga_vinculos}h) ultrapassa a carga de cadastro do professor (${coerenciaLeg.carga_cadastro}h).`,
          carga_cadastro: coerenciaLeg.carga_cadastro,
          carga_antes: coerenciaLeg.carga_antes,
          nova_carga_vinculos: coerenciaLeg.nova_carga_vinculos,
          excedente: coerenciaLeg.excedente,
          max_aulas_este_vinculo: coerenciaLeg.max_aulas_este_vinculo,
          outros_vinculos_ja_excedem: coerenciaLeg.outros_vinculos_ja_excedem,
          ano_letivo: anoVincReq,
        });
      }

      const up = await upsertVinculoConsolidado(connVinc, {
        escolaId: escola_id,
        professorId: profId,
        turno: turnoUpper,
        disciplinaId: discIdNum,
        etapaId: etapa_id ? Number(etapa_id) : null,
        aulas: aulasNum,
        semestre: semVal,
        anoLetivo: anoVincReq,
      });

      let cargaCadastroFinalLeg = coerenciaLeg.carga_cadastro;
      if (coerenciaLeg.is_bootstrap_zero || Boolean(atualizar_carga_cadastro)) {
        const solicitado = Number(nova_carga_cadastro);
        cargaCadastroFinalLeg = coerenciaLeg.is_bootstrap_zero
          ? coerenciaLeg.nova_carga_vinculos
          : Math.min(
              60,
              Math.max(
                coerenciaLeg.nova_carga_vinculos,
                Number.isFinite(solicitado) && solicitado > 0
                  ? solicitado
                  : coerenciaLeg.nova_carga_vinculos
              )
            );
        await connVinc.query(
          `UPDATE professores SET disciplina_id = ?, turno = ?, aulas = ? WHERE id = ? AND escola_id = ?`,
          [discIdNum, turnoUpper, cargaCadastroFinalLeg, profId, escola_id]
        );
      }

      await connVinc.commit();
      return res.json({
        ok: true,
        id: up.id,
        carga_cadastro: cargaCadastroFinalLeg,
        carga_vinculos: coerenciaLeg.nova_carga_vinculos,
        message: Boolean(atualizar_carga_cadastro)
          ? `Vínculo atualizado e carga de cadastro ajustada para ${cargaCadastroFinalLeg}h.`
          : "Vínculo atualizado com sucesso.",
      });
    }

    const [[vincAtual]] = await connVinc.query(
      `SELECT id, ano_letivo, turno, disciplina_id, etapa_id, aulas, COALESCE(semestre, 0) AS semestre
         FROM professor_vinculos
        WHERE id = ? AND professor_id = ? AND escola_id = ?
        LIMIT 1
        FOR UPDATE`,
      [vinculoId, profId, escola_id]
    );

    if (!vincAtual) {
      await connVinc.rollback();
      return res.status(404).json({ message: "Vínculo não encontrado." });
    }

    const anoEfetivo = Number(vincAtual.ano_letivo) || anoVincReq;
    const etapaVal =
      etapa_id !== undefined && etapa_id !== null
        ? Number(etapa_id) || null
        : vincAtual.etapa_id ?? null;

    // Impede colisão com outro vínculo já existente do mesmo professor no mesmo ano letivo
    const [[conflito]] = await connVinc.query(
      `SELECT id
         FROM professor_vinculos
        WHERE professor_id = ?
          AND escola_id = ?
          AND ano_letivo = ?
          AND disciplina_id = ?
          AND LOWER(TRIM(turno)) = ?
          AND COALESCE(semestre, 0) = ?
          AND (etapa_id <=> ?)
          AND id <> ?
        LIMIT 1`,
      [profId, escola_id, anoEfetivo, discIdNum, turnoKey, semVal, etapaVal, vinculoId]
    );

    if (conflito) {
      await connVinc.rollback();
      return res.status(409).json({
        message:
          "Este professor já possui outro vínculo cadastrado com este mesmo Turno, Disciplina e Regime/Semestre.",
      });
    }

    const { vinculos: vincAtuais, agrupamentos: agrAtuais } =
      await carregarVinculosEAgrupamentosProfessorAno(connVinc, {
        escolaId: escola_id,
        professorId: profId,
        anoLetivo: anoEfetivo,
        profRow: prof,
        lockVinculos: true,
      });

    const coerencia = avaliarCoerenciaVinculoComCadastro({
      aulasCadastroBruto: prof.aulas,
      vinculosAtuais: vincAtuais,
      agrupamentosAtuais: agrAtuais,
      modo: "editar",
      vinculoId,
      novoVinculo: {
        turno: turnoUpper,
        disciplina_id: discIdNum,
        etapa_id: etapaVal,
        semestre: semVal,
        aulas: aulasNum,
      },
    });

    if (!coerencia.ok && !Boolean(atualizar_carga_cadastro)) {
      await connVinc.rollback();
      return res.status(409).json({
        code: "CARGA_VINCULOS_EXCEDE_CADASTRO",
        message: `A soma das cargas dos vínculos (${coerencia.nova_carga_vinculos}h) ultrapassa a carga de cadastro do professor (${coerencia.carga_cadastro}h).`,
        carga_cadastro: coerencia.carga_cadastro,
        carga_antes: coerencia.carga_antes,
        nova_carga_vinculos: coerencia.nova_carga_vinculos,
        excedente: coerencia.excedente,
        max_aulas_este_vinculo: coerencia.max_aulas_este_vinculo,
        outros_vinculos_ja_excedem: coerencia.outros_vinculos_ja_excedem,
        ano_letivo: anoEfetivo,
      });
    }

    await connVinc.query(
      `UPDATE professor_vinculos
          SET turno = ?,
              disciplina_id = ?,
              etapa_id = ?,
              aulas = ?,
              semestre = ?,
              status = 'ativo'
        WHERE id = ? AND professor_id = ? AND escola_id = ?`,
      [turnoUpper, discIdNum, etapaVal, aulasNum, semVal, vinculoId, profId, escola_id]
    );

    let cargaCadastroFinal = coerencia.carga_cadastro;
    if (coerencia.is_bootstrap_zero) {
      cargaCadastroFinal = coerencia.nova_carga_vinculos;
      await connVinc.query(
        `UPDATE professores
            SET aulas = ?,
                turno = COALESCE(turno, ?),
                disciplina_id = COALESCE(disciplina_id, ?)
          WHERE id = ? AND escola_id = ?`,
        [cargaCadastroFinal, turnoUpper, discIdNum, profId, escola_id]
      );
    } else if (Boolean(atualizar_carga_cadastro)) {
      const solicitado = Number(nova_carga_cadastro);
      cargaCadastroFinal = Math.min(
        60,
        Math.max(
          coerencia.nova_carga_vinculos,
          Number.isFinite(solicitado) && solicitado > 0 ? solicitado : coerencia.nova_carga_vinculos
        )
      );
      await connVinc.query(
        `UPDATE professores
            SET aulas = ?,
                turno = COALESCE(turno, ?),
                disciplina_id = COALESCE(disciplina_id, ?)
          WHERE id = ? AND escola_id = ?`,
        [cargaCadastroFinal, turnoUpper, discIdNum, profId, escola_id]
      );
    } else if (anoEfetivo <= anoPadraoVinc && vincAtuais.length <= 1) {
      // Preserva turno/disciplina legada sem jamais encolher `professores.aulas` abaixo da carga cadastrada
      await connVinc.query(
        `UPDATE professores SET disciplina_id = ?, turno = ? WHERE id = ? AND escola_id = ?`,
        [discIdNum, turnoUpper, profId, escola_id]
      );
    }

    await connVinc.commit();

    return res.json({
      ok: true,
      id: vinculoId,
      carga_cadastro: cargaCadastroFinal,
      carga_vinculos: coerencia.nova_carga_vinculos,
      message: Boolean(atualizar_carga_cadastro)
        ? `Vínculo atualizado e carga de cadastro ajustada para ${cargaCadastroFinal}h.`
        : "Vínculo atualizado com sucesso.",
    });
  } catch (err) {
    try {
      await connVinc.rollback();
    } catch {}
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        message: "Este professor já possui outro vínculo com este mesmo Turno, Disciplina e Regime/Semestre.",
      });
    }
    console.error("Erro ao atualizar vínculo:", err);
    return res.status(500).json({ message: "Erro ao atualizar vínculo." });
  } finally {
    connVinc.release();
  }
});

// ────────────────────────────────────────────────
// DELETE: Remover vínculo específico de professor
// ────────────────────────────────────────────────
router.delete("/:id/vinculos/:vinculo_id", verificarEscola, async (req, res) => {
  try {
    const profId = Number(req.params.id);
    const vinculoId = Number(req.params.vinculo_id);
    const { escola_id } = req.user;

    const [result] = await pool.query(
      `DELETE FROM professor_vinculos WHERE id = ? AND professor_id = ? AND escola_id = ?`,
      [vinculoId, profId, escola_id]
    );

    if (!result.affectedRows) {
      return res.status(404).json({ message: "Vínculo não encontrado." });
    }

    res.json({ message: "Vínculo removido com sucesso." });
  } catch (err) {
    console.error("Erro ao remover vínculo:", err);
    res.status(500).json({ message: "Erro ao remover vínculo." });
  }
});

// ────────────────────────────────────────────────
/*
PUT: Atualizar professor
- Na edição (fluxo da tabela), EXIGE e atualiza APENAS:
  • turno, disciplina_id e aulas
- CPF, nome, data_nascimento e sexo NÃO são exigidos nem atualizados aqui.
*/
// ────────────────────────────────────────────────
router.put("/:id", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { disciplina_id, aulas, turno, ano_letivo = null, ano = null } = req.body;
    const { escola_id } = req.user;

    if (!turno || !disciplina_id || aulas == null) {
      return res
        .status(400)
        .json({ message: "Turno, disciplina e aulas são obrigatórios na edição." });
    }
    if (aulas < 0 || aulas > 60) {
      return res.status(400).json({ message: "Número de aulas deve estar entre 0 e 60." });
    }

    const [[profAtual]] = await pool.query(
      "SELECT id, cpf, turno, disciplina_id, COALESCE(aulas, 0) AS aulas, status FROM professores WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );

    if (!profAtual) {
      return res.status(404).json({ message: "Professor não encontrado." });
    }

    const anoEfetivo = normalizarAnoLetivoParam(ano_letivo || ano, getAnoLetivoAtual());
    const { vinculos: vincAno, agrupamentos: agrAno } =
      await carregarVinculosEAgrupamentosProfessorAno(pool, {
        escolaId: escola_id,
        professorId: Number(id),
        anoLetivo: anoEfetivo,
        profRow: profAtual,
      });

    const coerencia = avaliarCoerenciaCadastroComVinculos({
      novaCargaCadastro: Number(aulas) || 0,
      vinculosAtuais: vincAno,
      agrupamentosAtuais: agrAno,
    });

    if (!coerencia.ok) {
      return res.status(409).json({
        code: "CADASTRO_MENOR_QUE_VINCULOS",
        message: `A carga de cadastro informada (${coerencia.carga_cadastro_proposta}h) é menor que a soma atual dos vínculos do professor em ${anoEfetivo} (${coerencia.carga_vinculos_atual}h).`,
        carga_cadastro_proposta: coerencia.carga_cadastro_proposta,
        carga_vinculos_atual: coerencia.carga_vinculos_atual,
        diferenca: coerencia.diferenca,
        qtd_vinculos: coerencia.qtd_vinculos,
        pode_ajustar_vinculo_unico: coerencia.pode_ajustar_vinculo_unico,
        ano_letivo: anoEfetivo,
      });
    }

    if (profAtual.cpf && !isCpfPlaceholderVaga(profAtual.cpf)) {
      const [[existente]] = await pool.query(
        "SELECT id FROM professores WHERE cpf = ? AND escola_id = ? AND disciplina_id = ? AND turno = ? AND id != ? LIMIT 1",
        [profAtual.cpf, escola_id, disciplina_id, turno, id]
      );

      if (existente) {
        return res.status(409).json({ message: "Já existe um pré-cadastro para este professor com esta mesma disciplina no mesmo turno." });
      }
    }

    const [result] = await pool.query(
      `
      UPDATE professores
         SET disciplina_id = ?, aulas = ?, turno = ?
       WHERE id = ? AND escola_id = ?
      `,
      [disciplina_id, aulas, turno, id, escola_id]
    );

    if (!result.affectedRows) {
      return res.status(404).json({ message: "Professor não encontrado." });
    }

    // Nenhuma atualização em "usuarios" necessária na edição (nome/CPF não mudam)
    res.json({ message: "Professor atualizado com sucesso." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res
        .status(409)
        .json({ message: "Conflito de restrição no banco. Já existe este professor cadastrado com esta configuração exclusiva." });
    }
    console.error("Erro ao atualizar professor:", err);
    res.status(500).json({ message: "Erro ao atualizar professor." });
  }
});

// ────────────────────────────────────────────────
// PUT: Inativar professor
// ✅ FIX multi-escola: exige escola_id do token — impede escola A de inativar professor da escola B
// ────────────────────────────────────────────────
router.put("/inativar/:id", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const [result] = await pool.query(
      "UPDATE professores SET status = 'inativo' WHERE id = ? AND escola_id = ?",
      [req.params.id, escola_id]
    );
    if (!result.affectedRows) {
      return res.status(404).json({ message: "Professor não encontrado ou não pertence à sua escola." });
    }
    res.json({ message: "Professor inativado com sucesso." });
  } catch (err) {
    console.error("Erro ao inativar professor:", err);
    res.status(500).json({ message: "Erro ao inativar professor." });
  }
});

// ────────────────────────────────────────────────
// PUT: Ativar professor (manual)
// ✅ FIX multi-escola: exige escola_id do token — impede escola A de ativar professor da escola B
// ────────────────────────────────────────────────
router.put("/ativar/:id", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const [result] = await pool.query(
      "UPDATE professores SET status = 'ativo' WHERE id = ? AND escola_id = ?",
      [req.params.id, escola_id]
    );
    if (!result.affectedRows) {
      return res.status(404).json({ message: "Professor não encontrado ou não pertence à sua escola." });
    }
    res.json({ message: "Professor ativado com sucesso." });
  } catch (err) {
    console.error("Erro ao ativar professor:", err);
    res.status(500).json({ message: "Erro ao ativar professor." });
  }
});

// ────────────────────────────────────────────────
// Helper Transacional: Excluir / Isolar Professor no Ano Letivo Selecionado
// Garante que excluir em 2027 JAMAIS apague vínculos, modulação, login ou histórico de 2026 (e vice-versa).
// ────────────────────────────────────────────────
async function excluirProfessorNoAnoLetivo(executor, { escolaId, professorId, anoAlvo, anoVigente }) {
  const id = Number(professorId);
  const escId = Number(escolaId);
  const ano = Number(anoAlvo);

  const [[prof]] = await executor.query(
    "SELECT id, cpf, nome FROM professores WHERE id = ? AND escola_id = ? LIMIT 1",
    [id, escId]
  );
  if (!prof) return { encontrado: false };

  const [[origRow]] = await executor
    .query(
      "SELECT criado_ano_letivo FROM professor_ano_origem WHERE escola_id = ? AND professor_id = ? LIMIT 1",
      [escId, id]
    )
    .catch(() => [[null]]);
  const criadoAnoLetivo = origRow?.criado_ano_letivo ?? null;

  // 1) Remove APENAS vínculos, modulações, preferências, disponibilidades e slots do ANO ALVO
  await executor
    .query("DELETE FROM professor_vinculos WHERE professor_id = ? AND escola_id = ? AND ano_letivo = ?", [
      id,
      escId,
      ano,
    ])
    .catch(() => {});

  await executor.query(
    `DELETE m FROM modulacao m
      INNER JOIN turmas t ON t.id = m.turma_id
      WHERE m.professor_id = ? AND m.escola_id = ? AND CAST(t.ano AS UNSIGNED) = ?`,
    [id, escId, ano]
  );

  await executor
    .query(
      `DELETE am FROM agrupamento_modulacao am
        INNER JOIN agrupamentos g ON g.id = am.agrupamento_id
        WHERE am.professor_id = ? AND am.escola_id = ? AND g.ano_letivo = ?`,
      [id, escId, ano]
    )
    .catch(() => {});

  await executor
    .query("DELETE FROM grade_preferencias_professor WHERE professor_id = ? AND ano_letivo = ?", [id, ano])
    .catch(() => {});

  await executor
    .query("DELETE FROM grade_disponibilidades WHERE professor_id = ? AND escola_id = ? AND ano_letivo = ?", [
      id,
      escId,
      ano,
    ])
    .catch(() => {});

  await executor
    .query(
      `DELETE gs FROM grade_slot gs
        INNER JOIN grade_resultado gr ON gr.id = gs.resultado_id
        WHERE gs.professor_id = ? AND gr.escola_id = ? AND gr.ano_letivo = ?`,
      [id, escId, ano]
    )
    .catch(() => {});

  // 2) Verifica se o docente possui registros/histórico em QUALQUER OUTRO ano letivo (!= anoAlvo)
  let temDadosEmOutroAno = false;

  const [[vOutro]] = await executor
    .query(
      "SELECT 1 AS ok FROM professor_vinculos WHERE professor_id = ? AND escola_id = ? AND ano_letivo <> ? LIMIT 1",
      [id, escId, ano]
    )
    .catch(() => [[null]]);
  if (vOutro?.ok) temDadosEmOutroAno = true;

  if (!temDadosEmOutroAno) {
    const [[mOutro]] = await executor
      .query(
        `SELECT 1 AS ok FROM modulacao m
          INNER JOIN turmas t ON t.id = m.turma_id
          WHERE m.professor_id = ? AND m.escola_id = ? AND CAST(t.ano AS UNSIGNED) <> ? LIMIT 1`,
        [id, escId, ano]
      )
      .catch(() => [[null]]);
    if (mOutro?.ok) temDadosEmOutroAno = true;
  }

  if (!temDadosEmOutroAno) {
    const [[amOutro]] = await executor
      .query(
        `SELECT 1 AS ok FROM agrupamento_modulacao am
          INNER JOIN agrupamentos g ON g.id = am.agrupamento_id
          WHERE am.professor_id = ? AND am.escola_id = ? AND g.ano_letivo <> ? LIMIT 1`,
        [id, escId, ano]
      )
      .catch(() => [[null]]);
    if (amOutro?.ok) temDadosEmOutroAno = true;
  }

  if (!temDadosEmOutroAno) {
    const [[gsOutro]] = await executor
      .query(
        `SELECT 1 AS ok FROM grade_slot gs
          INNER JOIN grade_resultado gr ON gr.id = gs.resultado_id
          WHERE gs.professor_id = ? AND gr.escola_id = ? AND gr.ano_letivo <> ? LIMIT 1`,
        [id, escId, ano]
      )
      .catch(() => [[null]]);
    if (gsOutro?.ok) temDadosEmOutroAno = true;
  }

  if (!temDadosEmOutroAno) {
    const [[chOutro]] = await executor
      .query(
        "SELECT 1 AS ok FROM professores_chamada_aulas WHERE professor_id = ? AND escola_id = ? AND ano_letivo <> ? LIMIT 1",
        [id, escId, ano]
      )
      .catch(() => [[null]]);
    if (chOutro?.ok) temDadosEmOutroAno = true;
  }

  const modo = decidirModoExclusaoProfessorAno({
    criadoAnoLetivo,
    anoAlvo: ano,
    anoVigente,
    temDadosEmOutroAno,
  });

  if (modo === "ISOLAR_NO_ANO") {
    await executor.query(
      `INSERT INTO professor_anos_excluidos (escola_id, professor_id, ano_letivo, excluido_em)
       VALUES (?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE excluido_em = NOW()`,
      [escId, id, ano]
    );
    return { encontrado: true, modo: "ISOLAR_NO_ANO", nome: prof.nome };
  }

  // Modo EXCLUIR_DEFINITIVO: professor foi criado exclusivamente em `anoAlvo` e não tem histórico em nenhum outro ano
  await executor.query("DELETE FROM professor_anos_excluidos WHERE professor_id = ? AND escola_id = ?", [id, escId]).catch(() => {});
  await executor.query("DELETE FROM professor_ano_origem WHERE professor_id = ? AND escola_id = ?", [id, escId]).catch(() => {});
  await executor.query("DELETE FROM modulacao WHERE professor_id = ? AND escola_id = ?", [id, escId]).catch(() => {});
  await executor.query("DELETE FROM prof_preferencias WHERE professor_id = ? AND escola_id = ?", [id, escId]).catch(() => {});
  await executor.query("DELETE FROM grade_preferencias_professor WHERE professor_id = ?", [id]).catch(() => {});
  await executor.query("DELETE FROM grade_alocacoes WHERE professor_id = ?", [id]).catch(() => {});
  await executor.query("DELETE FROM grade_atribuicoes WHERE professor_id = ?", [id]).catch(() => {});
  await executor.query("DELETE FROM grade_disponibilidades WHERE professor_id = ?", [id]).catch(() => {});
  await executor.query("UPDATE grade_locks SET professor_id = NULL WHERE professor_id = ?", [id]).catch(() => {});

  await executor.query("DELETE FROM professores WHERE id = ? AND escola_id = ?", [id, escId]);

  if (prof.cpf && ano <= Number(anoVigente)) {
    await executor.query(
      "DELETE FROM usuarios WHERE cpf = ? AND perfil = 'professor' AND escola_id = ?",
      [prof.cpf, escId]
    );
  }

  return { encontrado: true, modo: "EXCLUIR_DEFINITIVO", nome: prof.nome };
}

// ────────────────────────────────────────────────
// DELETE: Excluir professor (escopado ao ano_letivo selecionado)
// ────────────────────────────────────────────────
router.delete("/:id", verificarEscola, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const { escola_id } = req.user;
    const anoVigente = getAnoLetivoAtual();
    const anoAlvo = normalizarAnoLetivoParam(
      req.query.ano_letivo || req.query.ano || req.body?.ano_letivo || req.body?.ano,
      anoVigente
    );

    await ensureProfessorIsolamentoTables(pool);
    await conn.beginTransaction();

    const resultado = await excluirProfessorNoAnoLetivo(conn, {
      escolaId: escola_id,
      professorId: id,
      anoAlvo,
      anoVigente,
    });

    if (!resultado.encontrado) {
      await conn.rollback();
      return res.status(404).json({ message: "Professor não encontrado." });
    }

    await conn.commit();

    res.json({
      ok: true,
      ano_letivo: anoAlvo,
      modo: resultado.modo,
      message:
        resultado.modo === "ISOLAR_NO_ANO"
          ? `Professor ${resultado.nome} removido do Ano Letivo ${anoAlvo} (histórico de outros anos preservado).`
          : `Professor ${resultado.nome} excluído do Ano Letivo ${anoAlvo} com sucesso.`,
    });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("Erro ao excluir professor:", err);
    res.status(500).json({ message: "Erro ao excluir professor." });
  } finally {
    conn.release();
  }
});

// ────────────────────────────────────────────────
// POST: Exclusão em lote de professores (escopado ao ano_letivo selecionado)
// Body: { ids: [1, 2, 3, ...], ano_letivo?: 2027 }
// ────────────────────────────────────────────────
router.post("/excluir-lote", verificarEscola, async (req, res) => {
  try {
    const { ids } = req.body || {};
    const { escola_id } = req.user;
    const anoVigente = getAnoLetivoAtual();
    const anoAlvo = normalizarAnoLetivoParam(
      req.body?.ano_letivo || req.body?.ano || req.query?.ano_letivo || req.query?.ano,
      anoVigente
    );

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ message: "Nenhum professor selecionado." });
    }

    await ensureProfessorIsolamentoTables(pool);

    let excluidos = 0;
    let isoladosNoAno = 0;
    let removidosDefinitivos = 0;
    const erros = [];

    for (const id of ids) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const r = await excluirProfessorNoAnoLetivo(conn, {
          escolaId: escola_id,
          professorId: id,
          anoAlvo,
          anoVigente,
        });
        await conn.commit();
        if (r.encontrado) {
          excluidos++;
          if (r.modo === "ISOLAR_NO_ANO") isoladosNoAno++;
          else removidosDefinitivos++;
        }
      } catch (innerErr) {
        await conn.rollback().catch(() => {});
        erros.push({ id, erro: innerErr.message });
      } finally {
        conn.release();
      }
    }

    res.json({
      ok: true,
      ano_letivo: anoAlvo,
      message: `${excluidos} professor(es) removido(s) do Ano Letivo ${anoAlvo} com sucesso (dados de outros anos preservados).`,
      excluidos,
      isolados_no_ano: isoladosNoAno,
      removidos_definitivos: removidosDefinitivos,
      erros: erros.length > 0 ? erros : undefined,
    });
  } catch (err) {
    console.error("Erro na exclusão em lote:", err);
    res.status(500).json({ message: "Erro na exclusão em lote." });
  }
});

// ────────────────────────────────────────────────
// POST: Upload de foto do professor
// ────────────────────────────────────────────────
router.post("/:id/foto", profUpload.single("foto"), async (req, res) => {
  if (!req.file) return res.status(400).json({ message: "Nenhuma foto enviada." });
  try {
    const fotoPath = `/uploads/professores/${req.file.filename}`;
    await pool.query("UPDATE professores SET foto = ? WHERE id = ?", [
      fotoPath,
      req.params.id,
    ]);
    res.json({ foto: fotoPath });
  } catch (err) {
    console.error("Erro ao atualizar foto:", err);
    res.status(500).json({ message: "Erro ao atualizar foto do professor." });
  }
});

// ────────────────────────────────────────────────
// POST: Importar professores via PDF (com sincronização)
// ────────────────────────────────────────────────
// PDF padrão do SIGeP (Secretaria de Educação) — layout ROTACIONADO 90°:
//   Eixo X = linha (cada pessoa tem X distinto)
//   Eixo Y = coluna:
//     y≈85 Nome do Servidor | y≈335 Cargo | y≈505 CPF
// Somente linhas com Cargo iniciando em "Professor" são importadas.
// CPFs com menos de 11 dígitos recebem zeros à esquerda.
// ────────────────────────────────────────────────
const uploadPdf = multer();
router.post("/importar-pdf", uploadPdf.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ message: "PDF não enviado." });

  // ── Multi-escola: escola_id obrigatório ──
  const escolaId = req.escola_id || req.user?.escola_id || (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);
  if (!escolaId || Number.isNaN(Number(escolaId)) || Number(escolaId) <= 0) {
    return res.status(400).json({ message: "Escola não identificada. Faça login novamente." });
  }

  try {
    // ── PARSER POSICIONAL (layout rotacionado do SIGeP) ──
    const allItems = [];
    const parseOptions = {
      pagerender: async (pageData) => {
        const tc = await pageData.getTextContent();
        for (const item of tc.items) {
          const txt = (item.str || "").trim();
          if (!txt) continue;
          allItems.push({
            text: txt,
            x: Math.round(item.transform[4]),
            y: Math.round(item.transform[5]),
            page: pageData.pageNumber,
          });
        }
        return "";
      },
    };
    await pdfParse(req.file.buffer, parseOptions);

    // Colunas por faixa de Y (layout rotacionado)
    // Posições reais: Nome≈85, Cargo≈335, CPF≈505
    const COL_Y = {
      nome:  { min: 50,  max: 300 },
      cargo: { min: 300, max: 480 },
      cpf:   { min: 480, max: 560 },
    };

    function getCol(y) {
      for (const [col, range] of Object.entries(COL_Y)) {
        if (y >= range.min && y < range.max) return col;
      }
      return null;
    }

    // Agrupa items por linha (X + página) — cada pessoa tem X±1
    const rowsMap = {};
    for (const it of allItems) {
      if (it.x < 110) continue; // ignora headers (x≈99) e títulos
      const xKey = it.page * 10000 + Math.round(it.x / 3) * 3;
      if (!rowsMap[xKey]) rowsMap[xKey] = [];
      rowsMap[xKey].push(it);
    }

    const profs = [];
    const xKeys = Object.keys(rowsMap).map(Number).sort((a, b) => a - b);

    for (const xKey of xKeys) {
      const items = rowsMap[xKey];
      const rowData = {};
      for (const it of items) {
        const col = getCol(it.y);
        if (col) {
          rowData[col] = rowData[col] ? rowData[col] + " " + it.text : it.text;
        }
      }

      const nome  = (rowData.nome  || "").trim();
      const cargo = (rowData.cargo || "").trim();
      let cpf     = (rowData.cpf   || "").replace(/\D/g, "");

      if (!nome || !cargo) continue;

      // Filtra: somente cargos que iniciam com "Professor"
      if (!/^professor/i.test(cargo)) continue;

      // CPF com menos de 11 dígitos → zeros à esquerda
      if (cpf.length > 0 && cpf.length < 11) {
        cpf = cpf.padStart(11, "0");
      }

      if (cpf.length !== 11) continue; // sem CPF válido, pula

      profs.push({ cpf, nome, cargo });
    }

    // ── Fallback: se parser posicional não encontrou nada, tenta layout padrão ──
    if (profs.length === 0) {
      const { text } = await pdfParse(req.file.buffer);
      const linhas = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const ln of linhas) {
        const m = ln.match(
          /^(\d[\d.]+[-\dxX])\s+([A-ZÁÉÍÓÚÂÊÔÃÕÇ\s.'-]+?)\s+(PROFESSOR[A-Z\s.]+?)\s+(\d{3,11})\s+/i
        );
        if (!m) continue;
        let cpf = m[4].replace(/\D/g, "");
        if (cpf.length < 11) cpf = cpf.padStart(11, "0");
        if (cpf.length !== 11) continue;
        profs.push({ cpf, nome: m[2].trim(), cargo: m[3].trim() });
      }
    }

    console.log(`[importar-pdf professores] Parser extraiu ${profs.length} professores`);

    // ── Sincronização com banco (respeitando isolamento de ano_letivo) ──
    await ensureProfessorIsolamentoTables(pool);
    const anoVigentePdf = getAnoLetivoAtual();
    const anoImportPdf = normalizarAnoLetivoParam(
      req.body?.ano_letivo || req.body?.ano || req.query?.ano_letivo || req.query?.ano,
      anoVigentePdf
    );

    const normCpf = (c) => String(c || '').replace(/\D/g, '');
    const setCpfs = new Set(profs.map((p) => normCpf(p.cpf)));
    const [dbRowsAll] = await pool.query("SELECT id, cpf, status FROM professores WHERE escola_id = ?", [escolaId]);

    const dbActive = dbRowsAll.filter((r) => r.status === "ativo");
    const dbInactive = dbRowsAll.filter((r) => r.status !== "ativo");
    const setAllCpfs = new Set(dbRowsAll.map((r) => normCpf(r.cpf)));
    const setActiveCpfs = new Set(dbActive.map((r) => normCpf(r.cpf)));
    const cpfToIdMap = new Map(dbRowsAll.map((r) => [normCpf(r.cpf), r.id]));

    const jaExistiam = profs.filter((e) => setActiveCpfs.has(normCpf(e.cpf))).length;
    const toInsert = profs.filter((e) => !setAllCpfs.has(normCpf(e.cpf)));
    const toReactivate = profs.filter((e) =>
      dbInactive.some((r) => normCpf(r.cpf) === normCpf(e.cpf))
    );
    const toInactivate = dbActive.filter((r) => !setCpfs.has(normCpf(r.cpf)));

    // Garante que todo CPF presente no arquivo importado seja re-incluído em `anoImportPdf` caso estivesse excluído naquele ano
    const idsPresentesNoArquivo = profs
      .map((e) => cpfToIdMap.get(normCpf(e.cpf)))
      .filter(Boolean);
    if (idsPresentesNoArquivo.length > 0) {
      await pool
        .query(
          "DELETE FROM professor_anos_excluidos WHERE escola_id = ? AND ano_letivo = ? AND professor_id IN (?)",
          [escolaId, anoImportPdf, idsPresentesNoArquivo]
        )
        .catch(() => {});
    }

    // Insere novos
    let inseridos = 0;
    for (const e of toInsert) {
      const [insPdf] = await pool.query(
        "INSERT INTO professores (escola_id, cpf, nome, aulas, status) VALUES (?, ?, UPPER(?), 0, 'ativo')",
        [escolaId, e.cpf, e.nome]
      );
      if (insPdf?.insertId) {
        await pool
          .query(
            `INSERT INTO professor_ano_origem (escola_id, professor_id, criado_ano_letivo)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE criado_ano_letivo = LEAST(criado_ano_letivo, VALUES(criado_ano_letivo))`,
            [escolaId, insPdf.insertId, anoImportPdf]
          )
          .catch(() => {});
      }
      await pool.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo) VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [e.cpf, e.nome, escolaId]
      );
      inseridos++;
    }

    // Reativa inativos
    let reativados = 0;
    for (const e of toReactivate) {
      await pool.query(
        "UPDATE professores SET status='ativo', nome=UPPER(?) WHERE cpf=? AND escola_id=?",
        [e.nome, e.cpf, escolaId]
      );
      await pool.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo) VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [e.cpf, e.nome, escolaId]
      );
      reativados++;
    }

    // Inativa ausentes (em ano futuro > anoVigente, oculta apenas no ano futuro sem inativar o docente em 2026!)
    let inativados = 0;
    for (const r of toInactivate) {
      if (anoImportPdf > anoVigentePdf) {
        await pool.query(
          `INSERT INTO professor_anos_excluidos (escola_id, professor_id, ano_letivo, excluido_em)
           VALUES (?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE excluido_em = NOW()`,
          [escolaId, r.id, anoImportPdf]
        );
      } else {
        await pool.query("UPDATE professores SET status='inativo' WHERE id=?", [r.id]);
      }
      inativados++;
    }

    console.log(
      `[importar-pdf professores] → localizados: ${profs.length}, inseridos: ${inseridos}, reativados: ${reativados}, jáExistiam: ${jaExistiam}, inativados: ${inativados}`
    );

    res.json({
      localizados: profs.length,
      inseridos,
      jaExistiam,
      reativados,
      inativados,
      listaProfessores: profs,
    });
  } catch (err) {
    console.error("Erro ao importar PDF de professores:", err);
    res.status(500).json({ message: "Erro ao processar PDF.", error: err.message });
  }
});

// ────────────────────────────────────────────────
// POST: Importar professores via XLSX (com sincronização)
// (mantido — não altera TURNO)
// ────────────────────────────────────────────────
const uploadXlsx = multer();
router.post("/importar-xlsx", uploadXlsx.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ message: "XLSX não enviado." });

  // ── Multi-escola: escola_id obrigatório ──
  const escolaId = req.escola_id || req.user?.escola_id || (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null);
  if (!escolaId || Number.isNaN(Number(escolaId)) || Number(escolaId) <= 0) {
    return res.status(400).json({ message: "Escola não identificada. Faça login novamente." });
  }

  try {
    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const primeiraAbaNome = workbook.SheetNames[0];
    const sheet = workbook.Sheets[primeiraAbaNome];
    const dados = XLSX.utils.sheet_to_json(sheet, { defval: "" });

    const profs = [];
    const semCpfList = [];
    for (const linha of dados) {
      let cargo = (linha.cargo || linha.Cargo || "").toString().trim().toUpperCase();
      if (cargo && !cargo.startsWith("PROFESSOR") && !cargo.startsWith("DOCENTE")) continue;

      let cpf = (linha.cpf || linha.CPF || "").toString().replace(/\D/g, "");
      let nome = (linha.nome || linha.Nome || linha.professor || linha.Professor || "").toString().trim();
      let apelido = (linha.apelido || linha.Apelido || linha.sigla || linha.Sigla || "").toString().trim().slice(0, 40) || null;
      if (!nome) continue;

      if (cpf && cpf.length === 11) {
        profs.push({ cpf, nome, apelido });
      } else {
        semCpfList.push({ nome, apelido });
      }
    }

    // Normaliza CPFs para comparação (respeitando isolamento de ano_letivo)
    await ensureProfessorIsolamentoTables(pool);
    const anoVigenteXlsx = getAnoLetivoAtual();
    const anoImportXlsx = normalizarAnoLetivoParam(
      req.body?.ano_letivo || req.body?.ano || req.query?.ano_letivo || req.query?.ano,
      anoVigenteXlsx
    );

    const normCpf = (c) => String(c || '').replace(/\D/g, '');
    const setCpfs = new Set(profs.map((p) => normCpf(p.cpf)));
    const [dbRowsAll] = await pool.query("SELECT id, cpf, status FROM professores WHERE escola_id = ?", [escolaId]);

    const dbActive = dbRowsAll.filter((r) => r.status === "ativo");
    const dbInactive = dbRowsAll.filter((r) => r.status !== "ativo");
    const setAllCpfs = new Set(dbRowsAll.map((r) => normCpf(r.cpf)));
    const setActiveCpfs = new Set(dbActive.map((r) => normCpf(r.cpf)));
    const cpfToIdXlsx = new Map(dbRowsAll.map((r) => [normCpf(r.cpf), r.id]));

    const jaExistiam = profs.filter((e) => setActiveCpfs.has(normCpf(e.cpf))).length;
    const toInsert = profs.filter((e) => !setAllCpfs.has(normCpf(e.cpf)));
    const toReactivate = profs.filter((e) =>
      dbInactive.some((r) => normCpf(r.cpf) === normCpf(e.cpf))
    );
    const toInactivate = dbActive.filter((r) => !setCpfs.has(normCpf(r.cpf)));

    const idsPresentesXlsx = profs
      .map((e) => cpfToIdXlsx.get(normCpf(e.cpf)))
      .filter(Boolean);
    if (idsPresentesXlsx.length > 0) {
      await pool
        .query(
          "DELETE FROM professor_anos_excluidos WHERE escola_id = ? AND ano_letivo = ? AND professor_id IN (?)",
          [escolaId, anoImportXlsx, idsPresentesXlsx]
        )
        .catch(() => {});
    }

    // Inserir novos
    let inseridos = 0;
    for (const e of toInsert) {
      const [insXlsx] = await pool.query(
        "INSERT INTO professores (escola_id, cpf, nome, aulas, status) VALUES (?, ?, UPPER(?), 0, 'ativo')",
        [escolaId, e.cpf, e.nome]
      );
      if (insXlsx?.insertId) {
        await pool
          .query(
            `INSERT INTO professor_ano_origem (escola_id, professor_id, criado_ano_letivo)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE criado_ano_letivo = LEAST(criado_ano_letivo, VALUES(criado_ano_letivo))`,
            [escolaId, insXlsx.insertId, anoImportXlsx]
          )
          .catch(() => {});
      }
      await pool.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo) VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [e.cpf, e.nome, escolaId]
      );
      inseridos++;
    }

    // Reativar inativos
    let reativados = 0;
    for (const e of toReactivate) {
      await pool.query(
        "UPDATE professores SET status='ativo', nome=UPPER(?) WHERE cpf=? AND escola_id=?",
        [e.nome, e.cpf, escolaId]
      );
      await pool.query(
        `INSERT IGNORE INTO usuarios (cpf, nome, perfil, escola_id, senha_hash, ativo) VALUES (?, UPPER(?), 'professor', ?, '', 1)`,
        [e.cpf, e.nome, escolaId]
      );
      reativados++;
    }

    const schemaMetaXlsx = await getProfessoresSchemaMeta(pool);
    for (const s of semCpfList) {
      const [[jaTemNome]] = await pool.query(
        "SELECT id FROM professores WHERE escola_id = ? AND UPPER(TRIM(nome)) = UPPER(TRIM(?)) LIMIT 1",
        [escolaId, s.nome]
      );
      if (!jaTemNome) {
        const cpfSemDoc = schemaMetaXlsx.cpfNullable
          ? null
          : gerarTokenCpfVagaSemDigitos(inseridos + 1);
        const colsSemCpf = ["escola_id", "cpf", "nome"];
        const phSemCpf = ["?", "?", "UPPER(?)"];
        const paramsSemCpf = [escolaId, cpfSemDoc, s.nome];
        if (schemaMetaXlsx.hasApelido) {
          colsSemCpf.push("apelido");
          phSemCpf.push("?");
          paramsSemCpf.push(s.apelido);
        }
        if (schemaMetaXlsx.hasEhVagaGenerica) {
          colsSemCpf.push("eh_vaga_generica");
          phSemCpf.push("0");
        }
        colsSemCpf.push("aulas", "status");
        phSemCpf.push("0", "'ativo'");

        const [insSemCpf] = await pool.query(
          `INSERT INTO professores (${colsSemCpf.join(", ")}) VALUES (${phSemCpf.join(", ")})`,
          paramsSemCpf
        );
        if (insSemCpf?.insertId) {
          await pool
            .query(
              `INSERT INTO professor_ano_origem (escola_id, professor_id, criado_ano_letivo)
               VALUES (?, ?, ?)
               ON DUPLICATE KEY UPDATE criado_ano_letivo = LEAST(criado_ano_letivo, VALUES(criado_ano_letivo))`,
              [escolaId, insSemCpf.insertId, anoImportXlsx]
            )
            .catch(() => {});
        }
        inseridos++;
      } else {
        await pool
          .query(
            "DELETE FROM professor_anos_excluidos WHERE escola_id = ? AND professor_id = ? AND ano_letivo = ?",
            [escolaId, jaTemNome.id, anoImportXlsx]
          )
          .catch(() => {});
      }
    }

    let inativados = 0;
    if (profs.length > 0 && semCpfList.length === 0) {
      for (const r of toInactivate) {
        if (!r.cpf || isCpfPlaceholderVaga(r.cpf)) continue;
        if (anoImportXlsx > anoVigenteXlsx) {
          await pool.query(
            `INSERT INTO professor_anos_excluidos (escola_id, professor_id, ano_letivo, excluido_em)
             VALUES (?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE excluido_em = NOW()`,
            [escolaId, r.id, anoImportXlsx]
          );
        } else {
          await pool.query("UPDATE professores SET status='inativo' WHERE id=?", [r.id]);
        }
        inativados++;
      }
    }

    res.json({
      localizados: profs.length + semCpfList.length,
      inseridos,
      jaExistiam,
      reativados,
      inativados,
      listaProfessores: profs,
    });
  } catch (err) {
    console.error("Erro ao importar XLSX de professores:", err);
    res.status(500).json({ message: "Erro ao processar XLSX.", error: err.message });
  }
});

export default router;
