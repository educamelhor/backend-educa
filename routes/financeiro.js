// routes/financeiro.js
// ============================================================================
// MÓDULO FINANCEIRO — Motor Contábil Trimestral por Portaria (PDAF / SEEDF)
// Baseado 1:1 na Planilha Oficial UEx / UNIAG:
//   - financeiro_uex_config      : Identificação da Caixa Escolar (Nome UEx, CNPJ, Endereço)
//   - financeiro_pdaf_portarias  : Portarias Ordinárias e Emendas Parlamentares (com carry-over trimestral)
//   - financeiro_pdaf_rendimentos: Saldo reprogramado (mês 0) + rendimentos mensais (meses 1..12)
//   - financeiro_pdaf_despesas   : Compras vinculadas por portaria_id ou RENDIMENTO + rateio (split)
//   - financeiro_pdaf_prestacoes : Máquina de estados Pré-SEI por trimestre (Escola <-> UNIAG CRE)
// ============================================================================

import express from "express";
import crypto from "crypto";
import multer from "multer";
import XLSX from "xlsx";
import pool from "../db.js";
import {
  salvarArquivoPdafStorage,
  gerarAcessoDocumentoPdaf,
  lerBufferDocumentoPdaf,
  removerArquivoPdafStorage,
  resolverMimeEExtensaoPdaf,
} from "../services/pdafStorageService.js";
import {
  analisarDossieDespesaPdaf,
  extrairAssinaturaAntiDuplicidadeArquivo,
  normalizarNumeroOsUnico,
  normalizarChaveNotaFiscalUnica,
} from "../services/pdafDocumentoExtractor.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import { gerarBufferPdfPdaf } from "../services/pdafPdfService.js";
import { mesclarArquivosDossiePdaf } from "../services/pdafMergeService.js";
import { extrairRendimentoExtratoPdfBuffer } from "../services/pdafExtratoRendimentoExtractor.js";
import { registrarHistoricoPrestacao } from "../services/creUniagService.js";
import financeiroParticularRouter from "./financeiro_particular.js";
import { ensureFinanceiroParticularSchema } from "../services/financeiroParticularService.js";

const router = express.Router();

const PERFIS_SUPER_FINANCEIRO = new Set([
  "super_admin",
  "admin_global",
  "ceo",
  "plataforma",
]);

function normalizarPerfilEscolarFinanceiro(raw) {
  const p = String(raw || "").toLowerCase().trim();
  if (p === "secretario") return "secretaria";
  if (p === "vigilante") return "vigilancia";
  if (p === "coordenador") return "coordenacao";
  if (p === "supervisor") return "supervisor_pedagogico";
  if (p === "sala_de_recurso") return "sala_recurso";
  return p;
}

// Governança Zero-Trust (CEO + Contabilidade):
// - scope="contabilidade": já validado por verificarEscola -> validarAcessoContabilUnidade
// - PERFIS_SUPER: acesso irrestrito de governança
// - scope="escola": exige liberação explícita do CEO em `escola_perfil_modulos` para o perfil
export async function verificarGovernancaAcessoFinanceiro({ db, user, escolaId }) {
  const scope = String(user?.scope || "escola").toLowerCase().trim();
  if (scope === "contabilidade") return { ok: true };

  const perfilNorm = normalizarPerfilEscolarFinanceiro(user?.perfil);
  if (PERFIS_SUPER_FINANCEIRO.has(perfilNorm)) return { ok: true };

  const eid = Number(escolaId);
  if (!eid || Number.isNaN(eid) || eid <= 0 || !perfilNorm) {
    return {
      ok: false,
      status: 403,
      code: "FINANCEIRO_PERFIL_NAO_AUTORIZADO",
      message: "Sessão escolar sem permissão para o Módulo Financeiro.",
    };
  }

  const [[liberado]] = await (db || pool).query(
    `SELECT 1 AS ok
       FROM escola_perfil_modulos
      WHERE escola_id = ?
        AND perfil = ?
        AND ativo = 1
        AND (modulo = 'financeiro' OR modulo LIKE 'financeiro.%')
      LIMIT 1`,
    [eid, perfilNorm]
  );

  if (!liberado) {
    return {
      ok: false,
      status: 403,
      code: "MODULO_FINANCEIRO_NAO_LIBERADO_CEO",
      message:
        "O Módulo Financeiro (PDAF) desta unidade está restrito ao Escritório de Contabilidade responsável ou depende de liberação expressa da governança central.",
    };
  }
  return { ok: true };
}

// Trilho Rede Particular (/api/financeiro/particular/*) — possui guard próprio anti-ALUNO + RBAC + Governança CEO
router.use("/particular", financeiroParticularRouter);

router.use(async (req, res, next) => {
  try {
    if (req.method === "OPTIONS") return next();
    const check = await verificarGovernancaAcessoFinanceiro({
      db: req.db || pool,
      user: req.user,
      escolaId: getEscolaId(req),
    });
    if (!check.ok) {
      return res.status(check.status || 403).json({
        ok: false,
        code: check.code,
        message: check.message,
      });
    }
    return next();
  } catch (err) {
    console.error("[FINANCEIRO][RBAC_ZERO_TRUST]", err?.message || err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao verificar permissão de governança do Módulo Financeiro.",
    });
  }
});

const pdafDocsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 18 },
  fileFilter: (_req, file, cb) => {
    const info = resolverMimeEExtensaoPdaf(file);
    if (!info.ok) {
      return cb(
        new Error(
          `Formato não suportado (${file.originalname}). Envie PDF, Imagem (JPG/PNG/WEBP) ou XML.`
        )
      );
    }
    cb(null, true);
  },
});

const CAMPOS_UPLOAD_DOSSIE = [
  { name: "os_files", maxCount: 6 },
  { name: "nf_files", maxCount: 6 },
  { name: "cp_files", maxCount: 6 },
];

function maybeMultipartDossie(req, res, next) {
  if (req.is("multipart/form-data")) {
    return pdafDocsUpload.fields(CAMPOS_UPLOAD_DOSSIE)(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          ok: false,
          message: err.message || "Falha ao processar arquivos anexados.",
        });
      }
      if (typeof req.body?.payload_json === "string") {
        try {
          const parsed = JSON.parse(req.body.payload_json);
          req.body = { ...req.body, ...parsed };
        } catch {
          return res.status(400).json({
            ok: false,
            message: "Dados do formulário inválidos (payload_json).",
          });
        }
      }
      next();
    });
  }
  return next();
}

const FONTES_VALIDAS = new Set(["ORDINARIO", "EMENDA", "RENDIMENTO"]);
const TIPOS_PORTARIA_VALIDOS = new Set(["ORDINARIO", "EMENDA"]);
const STATUS_BLOQUEADOS_ESCOLA = new Set(["ENVIADO_UNIAG", "EM_ANALISE", "CONFERIDO_UNIAG", "VALIDADO_SEI"]);
// Escola só (re)envia trimestre que está com ela: em elaboração ou devolvido em diligência
const STATUS_ESCOLA_PODE_ENVIAR = new Set(["EM_ELABORACAO", "EM_DILIGENCIA"]);

/**
 * Avalia (Regra 1 + Regra 2 + Trava Anti-Cascata) se a escola/contabilidade pode retomar
 * unilateralmente a edição de um trimestre enviado:
 *  - REGRA 1: status === 'ENVIADO_UNIAG' (servidora ainda não clicou em receber/iniciar análise)
 *             E nenhum trimestre posterior está enviado/em análise/validado na UNIAG -> PERMITIDO.
 *  - REGRA 2: status === 'EM_ANALISE' | 'CONFERIDO_UNIAG' | 'VALIDADO_SEI' -> BLOQUEADO.
 */
export function avaliarPermissaoRetomadaEdicaoTrimestre({
  exercicio,
  trimestre,
  statusAtual,
  todasPrestacoesEscola = [],
}) {
  const st = String(statusAtual || "EM_ELABORACAO").toUpperCase().trim();
  const anoNum = Number(exercicio);
  const triNum = Number(trimestre);

  if (st === "EM_ANALISE" || st === "CONFERIDO_UNIAG") {
    return {
      podeRetomar: false,
      code: "UNIAG_JA_INICIOU_ANALISE",
      motivo:
        "A UNIAG já recebeu oficialmente este trimestre e iniciou a conferência técnica. A edição permanece bloqueada até a conclusão da análise ou eventual devolução em diligência.",
    };
  }
  if (st === "VALIDADO_SEI") {
    return {
      podeRetomar: false,
      code: "TRIMESTRE_JA_VALIDADO_SEI",
      motivo:
        "Este trimestre já foi validado pela Chefia da UNIAG para o SEI-GDF e não pode ser reaberto pela unidade.",
    };
  }
  if (st !== "ENVIADO_UNIAG") {
    return {
      podeRetomar: false,
      code: "STATUS_NAO_REABRIVEL",
      motivo: "Este trimestre não está aguardando recebimento inicial da UNIAG.",
    };
  }

  const posterioresBloqueados = (todasPrestacoesEscola || [])
    .filter((p) => {
      const pAno = Number(p?.exercicio);
      const pTri = Number(p?.trimestre);
      const pSt = String(p?.status || "").toUpperCase().trim();
      if (!STATUS_BLOQUEADOS_ESCOLA.has(pSt)) return false;
      return pAno > anoNum || (pAno === anoNum && pTri > triNum);
    })
    .sort((a, b) => Number(a.exercicio) - Number(b.exercicio) || Number(a.trimestre) - Number(b.trimestre));

  if (posterioresBloqueados.length > 0) {
    const prox = posterioresBloqueados[0];
    return {
      podeRetomar: false,
      code: "CASCATA_TRIMESTRE_POSTERIOR_BLOQUEADO",
      motivo: `Não é possível retomar a edição do ${triNum}º Trimestre/${anoNum} porque o ${prox.trimestre}º Trimestre/${prox.exercicio} já foi enviado ou está em conferência na UNIAG (proteção do saldo reprogramado).`,
    };
  }

  return {
    podeRetomar: true,
    code: "OK",
    motivo: null,
  };
}

/**
 * Verifica de forma síncrona em memória se um trimestre está bloqueado para escrita
 * (seja pelo próprio status enviado/analisado/validado, seja por cascata reversa de trimestre posterior).
 * Espelha exatamente a regra SQL de `verificarTrimestreBloqueado`.
 */
export function estaTrimestreBloqueadoProprioOuCascata(
  exercicio,
  trimestre,
  todasPrestacoesEscola = []
) {
  const anoNum = Number(exercicio);
  const triNum = Number(trimestre);
  return (todasPrestacoesEscola || []).some((p) => {
    const pAno = Number(p?.exercicio);
    const pTri = Number(p?.trimestre);
    const pSt = String(p?.status || "").toUpperCase().trim();
    if (!STATUS_BLOQUEADOS_ESCOLA.has(pSt)) return false;
    return pAno > anoNum || (pAno === anoNum && pTri >= triNum);
  });
}

/**
 * Avalia:
 *  1) Bloqueio de Edição em Cascata Reversa (`bloqueadoEdicao`, `bloqueadoPorCascata`):
 *     Se qualquer trimestre posterior (mesmo exercício com tri > trimestre OU exercício > anoNum)
 *     estiver em `STATUS_BLOQUEADOS_ESCOLA` ('ENVIADO_UNIAG', 'EM_ANALISE', 'CONFERIDO_UNIAG', 'VALIDADO_SEI'),
 *     a interface e o payload bloqueiam 100% das edições do trimestre anterior para proteger o Saldo Reprogramado.
 *  2) Ordem Cronológica Estrita de Envio (`podeEnviarOrdem`, `motivoBloqueioOrdemEnvio`):
 *     Impede enviar o trimestre `T` (`T > 1`) enquanto qualquer trimestre anterior `1 .. T-1` do mesmo exercício
 *     não tiver sido enviado à UNIAG (ou se houver diligência aberta em exercício anterior).
 */
export function avaliarBloqueioCascataEOrdemEnvioTrimestre({
  exercicio,
  trimestre,
  statusAtual,
  todasPrestacoesEscola = [],
}) {
  const st = String(statusAtual || "EM_ELABORACAO").toUpperCase().trim();
  const anoNum = Number(exercicio);
  const triNum = Number(trimestre);

  const bloqueadoProprio = STATUS_BLOQUEADOS_ESCOLA.has(st);

  const posterioresBloqueados = (todasPrestacoesEscola || [])
    .filter((p) => {
      const pAno = Number(p?.exercicio);
      const pTri = Number(p?.trimestre);
      const pSt = String(p?.status || "").toUpperCase().trim();
      if (!STATUS_BLOQUEADOS_ESCOLA.has(pSt)) return false;
      return pAno > anoNum || (pAno === anoNum && pTri > triNum);
    })
    .sort(
      (a, b) =>
        Number(a.exercicio) - Number(b.exercicio) ||
        Number(a.trimestre) - Number(b.trimestre)
    );

  const prox = posterioresBloqueados[0] || null;
  const temPosteriorBloqueado = Boolean(prox);
  const bloqueadoEdicao = bloqueadoProprio || temPosteriorBloqueado;
  const bloqueadoPorCascata = !bloqueadoProprio && temPosteriorBloqueado;

  let trimestreBloqueadorCascata = null;
  let trimestreBloqueadorCurto = null;
  let statusTrimestreBloqueador = null;
  let motivoBloqueioCascata = null;

  if (prox) {
    const proxAno = Number(prox.exercicio);
    const proxTri = Number(prox.trimestre);
    const proxSt = String(prox.status || "").toUpperCase().trim();
    trimestreBloqueadorCascata = `${proxTri}º Trimestre/${proxAno}`;
    trimestreBloqueadorCurto =
      proxAno === anoNum ? `${proxTri}º Tri` : `${proxTri}º Tri/${proxAno}`;
    statusTrimestreBloqueador = proxSt;

    if (bloqueadoPorCascata) {
      if (st === "EM_DILIGENCIA") {
        motivoBloqueioCascata = `O ${trimestreBloqueadorCascata} permanece enviado ou em conferência na UNIAG. Para preservar a integridade do Saldo Reprogramado subsequente, reabra ou solicite a devolução do ${trimestreBloqueadorCascata} antes de alterar lançamentos do ${triNum}º Trimestre/${anoNum}.`;
      } else if (proxSt === "ENVIADO_UNIAG") {
        motivoBloqueioCascata = `O ${trimestreBloqueadorCascata} já foi enviado à UNIAG. Para proteger o Saldo Reprogramado subsequente, os lançamentos do ${triNum}º Trimestre/${anoNum} estão bloqueados para alteração. Caso precise editar valores, retome primeiro a edição do ${trimestreBloqueadorCascata} (disponível enquanto a UNIAG não iniciar a conferência) — ou, se este trimestre já estiver concluído, formalize seu envio em 4. Espelho & Envio UNIAG.`;
      } else {
        motivoBloqueioCascata = `O ${trimestreBloqueadorCascata} já está sob análise ou validado pela UNIAG. Para preservar a integridade do Saldo Reprogramado subsequente, os lançamentos do ${triNum}º Trimestre/${anoNum} estão bloqueados para alteração.`;
      }
    }
  }

  let podeEnviarOrdem = STATUS_ESCOLA_PODE_ENVIAR.has(st);
  let trimestreAnteriorPendente = null;
  let trimestreAnteriorPendenteCurto = null;
  let motivoBloqueioOrdemEnvio = null;

  if (podeEnviarOrdem) {
    const statusMap = new Map();
    const diligenciasAnoAnterior = [];

    for (const p of todasPrestacoesEscola || []) {
      const pAno = Number(p?.exercicio);
      const pTri = Number(p?.trimestre);
      const pSt = String(p?.status || "EM_ELABORACAO").toUpperCase().trim();
      statusMap.set(`${pAno}_${pTri}`, pSt);
      if (pAno < anoNum && pSt === "EM_DILIGENCIA") {
        diligenciasAnoAnterior.push({ exercicio: pAno, trimestre: pTri });
      }
    }

    diligenciasAnoAnterior.sort(
      (a, b) => a.exercicio - b.exercicio || a.trimestre - b.trimestre
    );

    if (diligenciasAnoAnterior.length > 0) {
      const dAnt = diligenciasAnoAnterior[0];
      podeEnviarOrdem = false;
      trimestreAnteriorPendente = `${dAnt.trimestre}º Trimestre/${dAnt.exercicio}`;
      trimestreAnteriorPendenteCurto = `${dAnt.trimestre}º Tri/${dAnt.exercicio}`;
      motivoBloqueioOrdemEnvio = `Há uma diligência pendente no ${trimestreAnteriorPendente}. Conclua os ajustes e reenvie o trimestre em diligência antes de submeter o ${triNum}º Trimestre/${anoNum}.`;
    } else {
      for (let tAnt = 1; tAnt < triNum; tAnt++) {
        const stAnt = statusMap.get(`${anoNum}_${tAnt}`) || "EM_ELABORACAO";
        if (!STATUS_BLOQUEADOS_ESCOLA.has(stAnt)) {
          podeEnviarOrdem = false;
          trimestreAnteriorPendente = `${tAnt}º Trimestre/${anoNum}`;
          trimestreAnteriorPendenteCurto = `${tAnt}º Tri`;
          motivoBloqueioOrdemEnvio =
            stAnt === "EM_DILIGENCIA"
              ? `O ${trimestreAnteriorPendente} encontra-se devolvido em diligência pela UNIAG. Conclua os ajustes e reenvie o ${trimestreAnteriorPendente} antes de submeter o ${triNum}º Trimestre/${anoNum}.`
              : `Respeite a ordem cronológica da prestação de contas: envie primeiro o ${trimestreAnteriorPendente} à UNIAG antes de submeter o ${triNum}º Trimestre/${anoNum} (garantia de integridade do Saldo Reprogramado).`;
          break;
        }
      }
    }
  }

  return {
    bloqueadoEdicao,
    bloqueadoPorCascata,
    trimestreBloqueadorCascata,
    trimestreBloqueadorCurto,
    statusTrimestreBloqueador,
    motivoBloqueioCascata,
    podeEnviarOrdem,
    trimestreAnteriorPendente,
    trimestreAnteriorPendenteCurto,
    motivoBloqueioOrdemEnvio,
  };
}
export const ANO_MARCO_ZERO_PDAF = 2025;

export const PERIODOS_TRIMESTRE_LABEL = Object.freeze({
  1: "01/01 a 31/03",
  2: "01/04 a 30/06",
  3: "01/07 a 30/09",
  4: "01/10 a 31/12",
});

let tablesEnsured = false;

async function safeAddColumn(dbConn, table, column, definition) {
  try {
    const [cols] = await dbConn.query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, column]
    );
    if (!cols || cols.length === 0) {
      await dbConn.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  } catch (err) {
    console.warn(`[FINANCEIRO][MIGRATION] Aviso ao adicionar ${table}.${column}:`, err?.message);
  }
}

let tablesEnsurePromise = null;

export async function ensureFinanceiroTables(dbConn = pool) {
  if (tablesEnsured) return;
  if (tablesEnsurePromise) return tablesEnsurePromise;

  tablesEnsurePromise = (async () => {
    try {
      const TABELAS_FINANCEIRO = [
        "financeiro_uex_config",
        "financeiro_pdaf_portarias",
        "financeiro_pdaf_rendimentos",
        "financeiro_pdaf_entradas",
        "financeiro_pdaf_despesas",
        "financeiro_pdaf_prestacoes",
        "financeiro_pdaf_documentos",
        "financeiro_pdaf_recursos_proprios",
      ];
      const [[colsMeta], [idxMeta]] = await Promise.all([
        dbConn.query(
          `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE
             FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME IN (${TABELAS_FINANCEIRO.map(() => "?").join(",")})`,
          TABELAS_FINANCEIRO
        ),
        dbConn.query(
          `SELECT DISTINCT INDEX_NAME
             FROM INFORMATION_SCHEMA.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME = 'financeiro_pdaf_documentos'
              AND INDEX_NAME IN ('idx_fin_pdaf_doc_rend_mes', 'idx_fin_pdaf_doc_portaria')`
        ),
      ]);

      const tabelasExistentes = new Set();
      const colunasExistentes = new Set();
      const tiposColuna = new Map();
      for (const r of colsMeta || []) {
        const t = String(r.TABLE_NAME || "");
        const c = String(r.COLUMN_NAME || "");
        tabelasExistentes.add(t);
        colunasExistentes.add(`${t}.${c}`);
        tiposColuna.set(`${t}.${c}`, String(r.COLUMN_TYPE || ""));
      }
      const indicesDocExistentes = new Set(
        (idxMeta || []).map((r) => String(r.INDEX_NAME || ""))
      );

      const COLUNAS_OBRIGATORIAS = [
        "financeiro_pdaf_rendimentos.natureza",
        "financeiro_pdaf_rendimentos.valor_custeio",
        "financeiro_pdaf_rendimentos.valor_capital",
        "financeiro_pdaf_despesas.trimestre",
        "financeiro_pdaf_despesas.portaria_id",
        "financeiro_pdaf_despesas.documento_fiscal",
        "financeiro_pdaf_despesas.grupo_rateio_uid",
        "financeiro_pdaf_documentos.sha256_hash",
        "financeiro_pdaf_documentos.identificador_doc",
        "financeiro_pdaf_documentos.recurso_proprio_id",
        "financeiro_pdaf_documentos.rendimento_mes",
        "financeiro_pdaf_documentos.portaria_id",
      ];
      const enumPrestOk = String(
        tiposColuna.get("financeiro_pdaf_prestacoes.status") || ""
      ).includes("CONFERIDO_UNIAG");
      const tipoDocStr = String(
        tiposColuna.get("financeiro_pdaf_documentos.tipo_doc") || ""
      );
      const enumTipoDocOk =
        tipoDocStr.includes("EXTRATO_RENDIMENTO") &&
        tipoDocStr.includes("ATA_PRIORIDADE");

      if (
        TABELAS_FINANCEIRO.every((t) => tabelasExistentes.has(t)) &&
        COLUNAS_OBRIGATORIAS.every((kc) => colunasExistentes.has(kc)) &&
        enumPrestOk &&
        enumTipoDocOk &&
        indicesDocExistentes.has("idx_fin_pdaf_doc_rend_mes") &&
        indicesDocExistentes.has("idx_fin_pdaf_doc_portaria")
      ) {
        await ensureFinanceiroParticularSchema(dbConn);
        tablesEnsured = true;
        return;
      }
    // 1) Cabeçalho da Unidade Executora (Caixa Escolar)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_uex_config (
        escola_id      INT NOT NULL,
        nome_uex       VARCHAR(255) NOT NULL,
        cnpj           VARCHAR(30) DEFAULT NULL,
        endereco       VARCHAR(255) DEFAULT NULL,
        atualizado_por VARCHAR(200) DEFAULT NULL,
        atualizado_em  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (escola_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 2) Portarias de Liberação de Verba (PDAF Ordinário e Emendas Parlamentares)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_portarias (
        id                      INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id               INT NOT NULL,
        exercicio               INT NOT NULL,
        tipo                    ENUM('ORDINARIO', 'EMENDA') NOT NULL DEFAULT 'ORDINARIO',
        numero_portaria         VARCHAR(40) NOT NULL,
        titulo_portaria         VARCHAR(160) DEFAULT NULL,
        data_portaria           DATE DEFAULT NULL,
        eh_reprogramado         TINYINT(1) NOT NULL DEFAULT 0,
        trimestre_entrada       TINYINT NOT NULL DEFAULT 1,
        credito_custeio         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        credito_capital         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        deputado                VARCHAR(180) DEFAULT NULL,
        processo_sei_liberacao  VARCHAR(140) DEFAULT NULL,
        data_pagamento_credito  DATE DEFAULT NULL,
        destinacao_oficio       TEXT DEFAULT NULL,
        observacoes             TEXT DEFAULT NULL,
        criado_por              VARCHAR(200) DEFAULT NULL,
        criado_em               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_fin_pdaf_portaria (escola_id, exercicio, numero_portaria),
        INDEX idx_fin_pdaf_port_escola_ano (escola_id, exercicio, tipo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 3) Rendimentos de Aplicação Financeira (mês 0 = reprogramado ano anterior; 1..12 = meses do exercício)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_rendimentos (
        id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id      INT NOT NULL,
        exercicio      INT NOT NULL,
        mes            TINYINT NOT NULL COMMENT '0 = Saldo Reprogramado Ano Anterior; 1..12 = Jan..Dez',
        valor          DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        natureza       ENUM('CUSTEIO', 'CAPITAL') NOT NULL DEFAULT 'CUSTEIO',
        valor_custeio  DECIMAL(14,2) DEFAULT NULL,
        valor_capital  DECIMAL(14,2) DEFAULT NULL,
        observacoes    VARCHAR(255) DEFAULT NULL,
        atualizado_por VARCHAR(200) DEFAULT NULL,
        atualizado_em  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_fin_pdaf_rend (escola_id, exercicio, mes),
        INDEX idx_fin_pdaf_rend_escola_ano (escola_id, exercicio)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_rendimentos",
      "natureza",
      "ENUM('CUSTEIO', 'CAPITAL') NOT NULL DEFAULT 'CUSTEIO' AFTER valor"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_rendimentos",
      "valor_custeio",
      "DECIMAL(14,2) DEFAULT NULL AFTER natureza"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_rendimentos",
      "valor_capital",
      "DECIMAL(14,2) DEFAULT NULL AFTER valor_custeio"
    );

    try {
      await dbConn.query(`
        UPDATE financeiro_pdaf_rendimentos
           SET valor_custeio = CASE WHEN natureza = 'CAPITAL' THEN 0.00 ELSE valor END,
               valor_capital = CASE WHEN natureza = 'CAPITAL' THEN valor ELSE 0.00 END
         WHERE mes = 0 AND valor_custeio IS NULL AND valor_capital IS NULL
      `);
    } catch {}

    // 4) Tabela legada de entradas (mantida para integridade retrocompatível)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_entradas (
        id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id       INT NOT NULL,
        exercicio       INT NOT NULL,
        data_entrada    DATE NOT NULL,
        fonte_recurso   ENUM('ORDINARIO', 'EMENDA', 'RENDIMENTO') NOT NULL DEFAULT 'ORDINARIO',
        descricao       VARCHAR(255) NOT NULL,
        referencia_doc  VARCHAR(140) DEFAULT NULL,
        valor_custeio   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        valor_capital   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        observacoes     TEXT DEFAULT NULL,
        criado_por      VARCHAR(200) DEFAULT NULL,
        criado_em       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        INDEX idx_fin_pdaf_ent_escola_ano (escola_id, exercicio)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 5) Despesas e Compras Executadas no PDAF
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_despesas (
        id                       INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id                INT NOT NULL,
        exercicio                INT NOT NULL,
        trimestre                TINYINT NOT NULL DEFAULT 1,
        portaria_id              INT UNSIGNED DEFAULT NULL,
        compra                   VARCHAR(80) NOT NULL,
        data_pagamento           DATE NOT NULL,
        documento_fiscal         VARCHAR(80) DEFAULT NULL,
        ordem_servico_orcamentos VARCHAR(180) DEFAULT NULL,
        fornecedor               VARCHAR(255) NOT NULL,
        cnpj_cpf                 VARCHAR(30) DEFAULT NULL,
        descricao_geral          TEXT NOT NULL,
        fonte_recurso            ENUM('ORDINARIO', 'EMENDA', 'RENDIMENTO') NOT NULL DEFAULT 'ORDINARIO',
        processo_incorporacao    VARCHAR(140) DEFAULT NULL,
        valor_custeio            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        valor_capital            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        grupo_rateio_uid         VARCHAR(64) DEFAULT NULL,
        observacoes              TEXT DEFAULT NULL,
        criado_por               VARCHAR(200) DEFAULT NULL,
        criado_em                DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        INDEX idx_fin_pdaf_desp_escola_ano (escola_id, exercicio, trimestre, data_pagamento),
        INDEX idx_fin_pdaf_desp_portaria (portaria_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await safeAddColumn(dbConn, "financeiro_pdaf_despesas", "trimestre", "TINYINT NOT NULL DEFAULT 1 AFTER exercicio");
    await safeAddColumn(dbConn, "financeiro_pdaf_despesas", "portaria_id", "INT UNSIGNED DEFAULT NULL AFTER trimestre");
    await safeAddColumn(dbConn, "financeiro_pdaf_despesas", "documento_fiscal", "VARCHAR(80) DEFAULT NULL AFTER data_pagamento");
    await safeAddColumn(dbConn, "financeiro_pdaf_despesas", "grupo_rateio_uid", "VARCHAR(64) DEFAULT NULL AFTER valor_capital");

    try {
      await dbConn.query(`
        UPDATE financeiro_pdaf_despesas
           SET trimestre = QUARTER(data_pagamento)
         WHERE data_pagamento IS NOT NULL
           AND (trimestre IS NULL OR trimestre NOT IN (1, 2, 3, 4))
      `);
    } catch {}

    // 6) Controle de Remessas Trimestrais Pré-SEI (Escola <-> CRE UNIAG)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_prestacoes (
        id                     INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id              INT NOT NULL,
        exercicio              INT NOT NULL,
        trimestre              TINYINT NOT NULL,
        status                 ENUM('EM_ELABORACAO', 'ENVIADO_UNIAG', 'EM_ANALISE', 'EM_DILIGENCIA', 'VALIDADO_SEI', 'CONFERIDO_UNIAG') NOT NULL DEFAULT 'EM_ELABORACAO',
        processo_sei_prestacao VARCHAR(140) DEFAULT NULL,
        observacoes_escola     TEXT DEFAULT NULL,
        parecer_uniag          TEXT DEFAULT NULL,
        enviado_por            VARCHAR(200) DEFAULT NULL,
        enviado_em             DATETIME DEFAULT NULL,
        analisado_por          VARCHAR(200) DEFAULT NULL,
        analisado_em           DATETIME DEFAULT NULL,
        atualizado_em          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_fin_pdaf_prest_tri (escola_id, exercicio, trimestre),
        INDEX idx_fin_pdaf_prest_status (exercicio, trimestre, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 6.1) Novo estado CONFERIDO_UNIAG (servidor(a) conferiu; só a Chefe valida p/ SEI).
    // Valor anexado ao FINAL do ENUM => alteração INSTANT no MySQL 8 (sem rebuild da tabela).
    try {
      const [[colStatus]] = await dbConn.query(
        `SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'financeiro_pdaf_prestacoes' AND COLUMN_NAME = 'status'`
      );
      if (colStatus && !String(colStatus.COLUMN_TYPE || "").includes("CONFERIDO_UNIAG")) {
        await dbConn.query(
          `ALTER TABLE financeiro_pdaf_prestacoes
             MODIFY COLUMN status ENUM('EM_ELABORACAO', 'ENVIADO_UNIAG', 'EM_ANALISE', 'EM_DILIGENCIA', 'VALIDADO_SEI', 'CONFERIDO_UNIAG')
             NOT NULL DEFAULT 'EM_ELABORACAO'`
        );
      }
    } catch (err) {
      console.warn("[FINANCEIRO][MIGRATION] Aviso ao incluir CONFERIDO_UNIAG:", err?.message);
    }

    // 7) Dossiê Comprobatório das Despesas PDAF (OS / 3 Orçamentos, NF c/ Carimbo, Comprovantes)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_documentos (
        id                      INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id               INT NOT NULL,
        exercicio               INT NOT NULL,
        trimestre               TINYINT NOT NULL DEFAULT 1,
        portaria_id             INT UNSIGNED DEFAULT NULL,
        despesa_id              INT UNSIGNED DEFAULT NULL,
        grupo_rateio_uid        VARCHAR(64) DEFAULT NULL,
        recurso_proprio_id      INT UNSIGNED DEFAULT NULL,
        rendimento_mes          TINYINT DEFAULT NULL,
        tipo_doc                ENUM('OS_ORCAMENTOS', 'NOTA_FISCAL', 'COMPROVANTE', 'EXTRATO_RENDIMENTO', 'ATA_PRIORIDADE') NOT NULL,
        nome_original           VARCHAR(255) NOT NULL,
        mime_type               VARCHAR(120) NOT NULL,
        tamanho_bytes           INT UNSIGNED NOT NULL DEFAULT 0,
        sha256_hash             VARCHAR(64) DEFAULT NULL,
        identificador_doc       VARCHAR(160) DEFAULT NULL,
        storage_provider        ENUM('S3', 'LOCAL') NOT NULL DEFAULT 'S3',
        storage_key             VARCHAR(500) NOT NULL,
        metadados_extracao_json LONGTEXT DEFAULT NULL,
        criado_por              VARCHAR(200) DEFAULT NULL,
        criado_em               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        INDEX idx_fin_pdaf_doc_escola_ano (escola_id, exercicio, trimestre),
        INDEX idx_fin_pdaf_doc_portaria (escola_id, portaria_id),
        INDEX idx_fin_pdaf_doc_despesa (despesa_id),
        INDEX idx_fin_pdaf_doc_rateio (grupo_rateio_uid),
        INDEX idx_fin_pdaf_doc_hash (escola_id, sha256_hash),
        INDEX idx_fin_pdaf_doc_rend_mes (escola_id, exercicio, rendimento_mes)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_documentos",
      "sha256_hash",
      "VARCHAR(64) DEFAULT NULL AFTER tamanho_bytes"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_documentos",
      "identificador_doc",
      "VARCHAR(160) DEFAULT NULL AFTER sha256_hash"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_documentos",
      "recurso_proprio_id",
      "INT UNSIGNED DEFAULT NULL AFTER grupo_rateio_uid"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_documentos",
      "rendimento_mes",
      "TINYINT DEFAULT NULL AFTER recurso_proprio_id"
    );
    await safeAddColumn(
      dbConn,
      "financeiro_pdaf_documentos",
      "portaria_id",
      "INT UNSIGNED DEFAULT NULL AFTER trimestre"
    );
    try {
      const [colsTipoDoc] = await dbConn.query(
        "SHOW COLUMNS FROM financeiro_pdaf_documentos LIKE 'tipo_doc'"
      );
      const colType = String(colsTipoDoc?.[0]?.Type || "");
      if (
        colType &&
        (!colType.includes("EXTRATO_RENDIMENTO") ||
          !colType.includes("ATA_PRIORIDADE"))
      ) {
        await dbConn.query(`
          ALTER TABLE financeiro_pdaf_documentos
            MODIFY COLUMN tipo_doc ENUM('OS_ORCAMENTOS', 'NOTA_FISCAL', 'COMPROVANTE', 'EXTRATO_RENDIMENTO', 'ATA_PRIORIDADE') NOT NULL
        `);
      }
    } catch {
      // ignore
    }
    if (!indicesDocExistentes.has("idx_fin_pdaf_doc_rend_mes")) {
      try {
        await dbConn.query(
          "CREATE INDEX idx_fin_pdaf_doc_rend_mes ON financeiro_pdaf_documentos (escola_id, exercicio, rendimento_mes)"
        );
      } catch {
        // Índice já existente
      }
    }
    if (!indicesDocExistentes.has("idx_fin_pdaf_doc_portaria")) {
      try {
        await dbConn.query(
          "CREATE INDEX idx_fin_pdaf_doc_portaria ON financeiro_pdaf_documentos (escola_id, portaria_id)"
        );
      } catch {
        // Índice já existente
      }
    }

    // 8) Ressarcimentos / Recomposições à Conta da UEx com Recursos Próprios
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS financeiro_pdaf_recursos_proprios (
        id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id       INT NOT NULL,
        exercicio       INT NOT NULL,
        trimestre       TINYINT NOT NULL DEFAULT 1,
        data_deposito   DATE NOT NULL,
        destino_tipo    ENUM('PORTARIA', 'RENDIMENTO', 'ORDINARIO_PROPRIO') NOT NULL DEFAULT 'PORTARIA',
        portaria_id     INT UNSIGNED DEFAULT NULL,
        natureza        ENUM('CUSTEIO', 'CAPITAL') NOT NULL DEFAULT 'CUSTEIO',
        valor           DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        motivo          TEXT NOT NULL,
        criado_por      VARCHAR(200) DEFAULT NULL,
        criado_em       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        INDEX idx_fin_pdaf_rp_escola_ano (escola_id, exercicio, trimestre, data_deposito),
        INDEX idx_fin_pdaf_rp_portaria (portaria_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await ensureFinanceiroParticularSchema(dbConn);
    tablesEnsured = true;
    } catch (err) {
      console.error("[FINANCEIRO][ENSURE_TABLES] Erro:", err?.message || err);
    } finally {
      tablesEnsurePromise = null;
    }
  })();

  return tablesEnsurePromise;
}

// ── Helpers Utilitários & Monetários ────────────────────────────────────────
function getEscolaId(req) {
  return Number(
    req.escola_id ||
      req.user?.escola_id ||
      req.headers?.["x-escola-id"] ||
      req.query?.escola_id ||
      req.body?.escola_id ||
      0
  );
}

function getUsuarioLabel(req) {
  const nome = String(req.user?.nome || req.body?.criado_por || "").trim();
  const perfil = String(req.user?.perfil || "").trim();
  if (nome && perfil) return `${nome} (${perfil})`;
  return nome || perfil || null;
}

export function parseExercicio(val) {
  const anoAtual = new Date().getFullYear();
  const n = Number(val);
  if (Number.isInteger(n) && n >= 2020 && n <= 2100) return n;
  return anoAtual;
}

function parseTrimestre(val, fallbackDateIso = null) {
  const t = Number(val);
  if ([1, 2, 3, 4].includes(t)) return t;
  if (fallbackDateIso && /^\d{4}-\d{2}-\d{2}$/.test(String(fallbackDateIso).slice(0, 10))) {
    const mes = Number(String(fallbackDateIso).slice(5, 7));
    if (mes >= 1 && mes <= 12) return Math.ceil(mes / 3);
  }
  return 1;
}

function normalizarDataIso(val, allowNull = false) {
  if (!val && allowNull) return null;
  const s = String(val || "").trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return allowNull ? null : new Date().toISOString().slice(0, 10);
}

// Valida se uma string representa uma data real existente no calendário (YYYY-MM-DD)
export function validarDataCalendarioIso(val) {
  const s = String(val || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [anoStr, mesStr, diaStr] = s.split("-");
  const ano = Number(anoStr);
  const mes = Number(mesStr);
  const dia = Number(diaStr);
  const dtCheck = new Date(Date.UTC(ano, mes - 1, dia));
  const ok =
    Number.isInteger(ano) &&
    Number.isInteger(mes) &&
    Number.isInteger(dia) &&
    mes >= 1 &&
    mes <= 12 &&
    dia >= 1 &&
    dia <= 31 &&
    dtCheck.getUTCFullYear() === ano &&
    dtCheck.getUTCMonth() === mes - 1 &&
    dtCheck.getUTCDate() === dia;
  if (!ok) return null;
  return {
    dataIso: s,
    ano,
    mes,
    dia,
    trimestre: Math.ceil(mes / 3),
  };
}

// Extrai (exercicio, trimestre) estritamente da data de pagamento (YYYY-MM-DD),
// impedindo erro humano de registrar despesa em trimestre/exercício divergente da data.
export function extrairCompetenciaEstritaDataPagamento(val) {
  const raw = String(val || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return {
      ok: false,
      message: "Informe uma Data de Pagamento válida.",
    };
  }
  const cal = validarDataCalendarioIso(raw);
  if (!cal) {
    return {
      ok: false,
      message: "A Data de Pagamento informada é inválida no calendário.",
    };
  }
  if (cal.ano < ANO_MARCO_ZERO_PDAF || cal.ano > 2100) {
    return {
      ok: false,
      message: `A Data de Pagamento (${formatarDataCurtaBR(
        cal.dataIso
      )}) deve ser a partir de 01/01/${ANO_MARCO_ZERO_PDAF} (Marco Zero do PDAF).`,
    };
  }
  return {
    ok: true,
    dataIso: cal.dataIso,
    exercicio: cal.ano,
    trimestre: cal.trimestre,
  };
}

// Valida obrigatoriedade e consistência cronológica da Data do Crédito na Conta
// para TODAS as Portarias (PDAF Ordinário e Emenda Parlamentar; 2024 e 2025+).
export function validarDataCreditoPortariaPdaf({
  dataPagamentoCredito,
  dataPortaria,
  ehReprogramado = false,
  exercicio,
}) {
  const anoExercicio = parseExercicio(exercicio);
  const reprog = Boolean(ehReprogramado);

  const calCredito = validarDataCalendarioIso(dataPagamentoCredito);
  if (!calCredito) {
    return {
      ok: false,
      code: "DATA_CREDITO_OBRIGATORIA",
      message:
        "Informe uma Data do Crédito na Conta válida (dia em que o recurso da Portaria/Emenda entrou na conta bancária da escola).",
    };
  }

  let dataPortariaIso = null;
  if (dataPortaria !== null && dataPortaria !== undefined && String(dataPortaria).trim() !== "") {
    const calPort = validarDataCalendarioIso(dataPortaria);
    if (!calPort) {
      return {
        ok: false,
        code: "DATA_PORTARIA_INVALIDA",
        message: "A Data de Publicação da Portaria informada é inválida no calendário.",
      };
    }
    dataPortariaIso = calPort.dataIso;
  }

  if (reprog) {
    if (anoExercicio !== ANO_MARCO_ZERO_PDAF) {
      return {
        ok: false,
        code: "REPROGRAMADO_FORA_MARCO_ZERO",
        message:
          "O cadastro manual de Saldo Reprogramado de 2024 é exclusivo do Exercício 2025 (1º Trimestre). A partir de 2026 o transporte é automático.",
      };
    }
    if (!dataPortariaIso || dataPortariaIso >= `${ANO_MARCO_ZERO_PDAF}-01-01`) {
      return {
        ok: false,
        code: "DATA_PORTARIA_2024_OBRIGATORIA",
        message:
          "Para compor o Saldo Reprogramado de 2024, informe uma Portaria ou Emenda com data de publicação anterior a 01/01/2025.",
      };
    }
    if (calCredito.dataIso >= `${ANO_MARCO_ZERO_PDAF}-01-01`) {
      return {
        ok: false,
        code: "DATA_CREDITO_2024_INVALIDA",
        message:
          "Para Portarias/Emendas do Saldo Reprogramado de 2024, a Data do Crédito na Conta deve ser até 31/12/2024 (recurso já disponível em conta na virada para 2025).",
      };
    }
  } else {
    if (calCredito.dataIso < `${ANO_MARCO_ZERO_PDAF}-01-01`) {
      return {
        ok: false,
        code: "CREDITO_ANTERIOR_MARCO_ZERO",
        message:
          "Recursos creditados em conta antes de 01/01/2025 compõem o Saldo Reprogramado de 2024 — registre-os na aba '0. Saldo Reprogramado 2024' (1º Trimestre/2025).",
      };
    }
    if (calCredito.ano !== anoExercicio) {
      return {
        ok: false,
        code: "CREDITO_EXERCICIO_DIVERGENTE",
        message: `A Data do Crédito na Conta (${formatarDataCurtaBR(
          calCredito.dataIso
        )}) pertence ao Exercício ${calCredito.ano}, diferente do Exercício ${anoExercicio} selecionado.`,
      };
    }
  }

  if (dataPortariaIso && calCredito.dataIso < dataPortariaIso) {
    return {
      ok: false,
      code: "CREDITO_ANTERIOR_PORTARIA",
      message: `A Data do Crédito na Conta (${formatarDataCurtaBR(
        calCredito.dataIso
      )}) não pode ser anterior à Data de Publicação da Portaria (${formatarDataCurtaBR(
        dataPortariaIso
      )}).`,
    };
  }

  return {
    ok: true,
    dataCreditoIso: calCredito.dataIso,
    dataPortariaIso,
    trimestreEntrada: reprog ? 1 : calCredito.trimestre,
  };
}

// Resolve a data efetiva do crédito em conta de uma portaria:
// 1) data_pagamento_credito confirmada; 2) fallback provisório para legado = data_portaria,
// somente se plausível (ano <= exercício de origem — descarta datas "hoje" gravadas por engano).
export function resolverDataCreditoEfetivaPortaria(p) {
  const cred = validarDataCalendarioIso(p?.data_pagamento_credito);
  if (cred) return cred.dataIso;
  const port = validarDataCalendarioIso(p?.data_portaria);
  if (!port) return null;
  const anoOrigem = Number(p?.exercicio_origem || p?.exercicio || 0);
  if (anoOrigem && port.ano > anoOrigem) return null;
  return port.dataIso;
}

// Verifica se a despesa ocorre em data igual ou posterior ao crédito efetivo da portaria em conta.
export function verificarCompatibilidadeCronologicaDespesaPortaria(
  dataPagamentoIso,
  portariaRow
) {
  const dtDesp = String(dataPagamentoIso || "").trim().slice(0, 10);
  const dtCreditoEfetiva = String(
    resolverDataCreditoEfetivaPortaria(portariaRow) || ""
  )
    .trim()
    .slice(0, 10);

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(dtDesp) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(dtCreditoEfetiva)
  ) {
    return { ok: true, dataCreditoEfetiva: dtCreditoEfetiva || null };
  }

  if (dtDesp < dtCreditoEfetiva) {
    const numPort = portariaRow?.numero_portaria || `#${portariaRow?.id || ""}`;
    return {
      ok: false,
      code: "CREDITO_POSTERIOR_A_DESPESA",
      dataCreditoEfetiva: dtCreditoEfetiva,
      violacaoCredito: {
        portaria_id: Number(portariaRow?.id || portariaRow?.portaria_id || 0),
        tipo: portariaRow?.tipo || "ORDINARIO",
        numero_portaria: numPort,
        data_pagamento_despesa: dtDesp,
        data_credito_portaria: dtCreditoEfetiva,
        credito_confirmado: Boolean(portariaRow?.data_pagamento_credito),
      },
      message: `Bloqueio Contábil: a Portaria ${numPort} teve crédito em conta em ${formatarDataCurtaBR(
        dtCreditoEfetiva
      )}, data posterior ao pagamento desta despesa (${formatarDataCurtaBR(
        dtDesp
      )}). Selecione uma Portaria já creditada até ${formatarDataCurtaBR(
        dtDesp
      )} ou corrija a data de pagamento.`,
    };
  }

  return { ok: true, dataCreditoEfetiva: dtCreditoEfetiva };
}

export function toCents(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.round(val * 100) : 0;
  }
  let s = String(val).trim().replace(/[R$\s]/g, "");
  if (!s) return 0;
  if (s.includes(",") && s.includes(".")) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (s.includes(",")) {
    s = s.replace(",", ".");
  }
  const num = Number(s);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
}

export function centsToDecimal(cents) {
  const safe = Math.abs(cents) === 0 ? 0 : cents;
  return Number((safe / 100).toFixed(2));
}

function formatarDataCurtaBR(iso) {
  if (!iso) return "";
  const s = String(iso).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const [y, m, d] = s.split("-");
  return `${d}/${m}/${y}`;
}

function montarTituloPadraoPortaria(numeroPortaria, dataIso) {
  const numLimpo = String(numeroPortaria || "").trim();
  const parteNum = numLimpo.includes("/") ? numLimpo.split("/")[0] : numLimpo;
  const dtBr = formatarDataCurtaBR(dataIso);
  if (dtBr) return `PORT ${parteNum} - ${dtBr}`;
  return `PORT ${numLimpo}`;
}

async function verificarTrimestreBloqueado(db, escolaId, exercicio, trimestreAlvo) {
  const [[row]] = await db.query(
    `SELECT exercicio, trimestre, status
       FROM financeiro_pdaf_prestacoes
      WHERE escola_id = ?
        AND (
          (exercicio = ? AND trimestre >= ?)
          OR (exercicio > ?)
        )
        AND status IN ('ENVIADO_UNIAG', 'EM_ANALISE', 'CONFERIDO_UNIAG', 'VALIDADO_SEI')
      ORDER BY exercicio ASC, trimestre ASC
      LIMIT 1`,
    [escolaId, exercicio, trimestreAlvo, exercicio]
  );
  if (!row) return null;
  const st = String(row.status || "").toUpperCase();
  return STATUS_BLOQUEADOS_ESCOLA.has(st)
    ? `${row.trimestre}º Trimestre/${row.exercicio} (${st})`
    : null;
}

// ══════════════════════════════════════════════════════════════════════════════
// MOTOR CONTÁBIL TRIMESTRAL COM TRANSPORTE DE SALDO (CARRY-OVER 1º -> 4º TRI)
// Exportado para uso idêntico tanto na Escola quanto na Auditoria CRE / UNIAG
// ══════════════════════════════════════════════════════════════════════════════
function extrairItemRendimentoNorm(raw) {
  if (raw && typeof raw === "object") {
    const nat =
      String(raw.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
        ? "CAPITAL"
        : "CUSTEIO";
    if (raw.custeio !== undefined || raw.capital !== undefined) {
      const custCents = toCents(raw.custeio || 0);
      const capCents = toCents(raw.capital || 0);
      return {
        valorCents: custCents + capCents,
        custeioCents: custCents,
        capitalCents: capCents,
        natureza: nat,
      };
    }
    const vCents = toCents(raw.valor || 0);
    return {
      valorCents: vCents,
      custeioCents: nat === "CAPITAL" ? 0 : vCents,
      capitalCents: nat === "CAPITAL" ? vCents : 0,
      natureza: nat,
    };
  }
  const vCents = toCents(raw || 0);
  return {
    valorCents: vCents,
    custeioCents: vCents,
    capitalCents: 0,
    natureza: "CUSTEIO",
  };
}

function extrairNumeroPrincipalPortariaComparacao(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/(\d[\d.]*)/);
  if (!m) return "";
  const n = Number(m[1].replace(/\./g, ""));
  return Number.isFinite(n) && n > 0 ? String(n) : "";
}

function resumirMetadadosExtracaoDocumento(rawJson) {
  if (!rawJson) return null;
  try {
    const obj = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    if (!obj || typeof obj !== "object") return null;
    return {
      carimbo_nf: obj.carimbo_nf || null,
      resumo_por_card: obj.resumo_por_card || null,
      conciliacao: obj.conciliacao || null,
      modelo_ia: obj.modelo_ia || null,
      itens_conciliacao: Array.isArray(obj.conciliacao?.itens)
        ? obj.conciliacao.itens.filter((i) => i && i.nivel !== "OK")
        : [],
    };
  } catch {
    return null;
  }
}

export function extrairAlertasAuditoriaOcrDespesasTrimestre(
  despesasTri = [],
  mapaPortariasPorId = new Map()
) {
  const grupos = new Map();
  for (const d of despesasTri || []) {
    const chave = d.grupo_rateio_uid ? `G_${d.grupo_rateio_uid}` : `D_${d.id}`;
    if (!grupos.has(chave)) {
      grupos.set(chave, {
        principal: d,
        parcelas: [d],
      });
    } else {
      grupos.get(chave).parcelas.push(d);
    }
  }

  const fmtMoeda = (cents) =>
    centsToDecimal(cents).toLocaleString("pt-BR", {
      style: "currency",
      currency: "BRL",
    });

  const alertas = [];

  for (const { principal: d, parcelas } of grupos.values()) {
    const docs = Array.isArray(d.documentos) ? d.documentos : [];
    if (docs.length === 0) continue;

    // Prioriza metadados gravados junto ao anexo de NOTA_FISCAL (ou último anexo analisado)
    const docsComMeta = docs.filter((doc) => doc.extracao_resumo);
    if (docsComMeta.length === 0) continue;
    const docNfMeta = [...docsComMeta].reverse().find((doc) => doc.tipo_doc === "NOTA_FISCAL");
    const meta = (docNfMeta || docsComMeta[docsComMeta.length - 1]).extracao_resumo;
    if (!meta) continue;

    const temAnexoNf = docs.some((doc) => doc.tipo_doc === "NOTA_FISCAL");
    const qtdAnexosCp = docs.filter((doc) => doc.tipo_doc === "COMPROVANTE").length;
    const carimbo = meta.carimbo_nf || {};
    const resumoCards = meta.resumo_por_card || {};
    const nfAnalisada =
      resumoCards?.nf?.arquivos !== undefined
        ? Number(resumoCards.nf.arquivos) > 0
        : true;
    const grupoRateioUid = d.grupo_rateio_uid || null;

    // 1) Nota Fiscal sem Carimbo PDAF identificado
    if (temAnexoNf && nfAnalisada && carimbo.detectado === false) {
      alertas.push({
        nivel: "AVISO",
        origem: "AUDITORIA_OCR",
        codigo: "NF_SEM_CARIMBO_PDAF",
        compra: d.compra,
        despesa_id: d.id,
        grupo_rateio_uid: grupoRateioUid,
        fornecedor: d.fornecedor,
        titulo: `Compra ${d.compra} — Nota Fiscal sem Carimbo PDAF`,
        mensagem: `A Compra ${d.compra} (${d.fornecedor}) possui Nota Fiscal anexada sem carimbo de identificação do PDAF detectado pelo leitor óptico.`,
      });
    } else if (temAnexoNf && carimbo.detectado === true) {
      const portariaLidaRaw = String(carimbo.portaria_lida || "").trim();
      const numCarimbo = extrairNumeroPrincipalPortariaComparacao(portariaLidaRaw);

      // 2) Carimbo detectado, mas campo Portaria em branco/ilegível
      if (!portariaLidaRaw) {
        alertas.push({
          nivel: "AVISO",
          origem: "AUDITORIA_OCR",
          codigo: "CARIMBO_SEM_NUMERO_PORTARIA",
          compra: d.compra,
          despesa_id: d.id,
          grupo_rateio_uid: grupoRateioUid,
          fornecedor: d.fornecedor,
          titulo: `Compra ${d.compra} — Carimbo sem Nº de Portaria`,
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) apresenta carimbo PDAF na Nota Fiscal, mas o nº da Portaria está em branco ou ilegível.`,
        });
      } else if (numCarimbo) {
        // 3) Carimbo indica Portaria X, mas contador lançou na Portaria Y
        const usaPortaria = parcelas.some((p) => p.fonte_recurso !== "RENDIMENTO" && p.portaria_id);
        if (usaPortaria) {
          const portariasLancadas = parcelas
            .map((p) => {
              const pObj = p.portaria_id ? mapaPortariasPorId.get(Number(p.portaria_id)) : null;
              return pObj?.numero_portaria || p.numero_portaria || p.fonte_codigo || "";
            })
            .filter(Boolean);
          const bateAlguma = portariasLancadas.some(
            (cod) => extrairNumeroPrincipalPortariaComparacao(cod) === numCarimbo
          );
          if (!bateAlguma && portariasLancadas.length > 0) {
            alertas.push({
              nivel: "AVISO",
              origem: "AUDITORIA_OCR",
              codigo: "DIVERGENCIA_PORTARIA_CARIMBO",
              compra: d.compra,
              despesa_id: d.id,
              grupo_rateio_uid: grupoRateioUid,
              fornecedor: d.fornecedor,
              titulo: `Compra ${d.compra} — Portaria do Carimbo Difere do Lançamento`,
              mensagem: `Na Compra ${d.compra} (${d.fornecedor}), o carimbo da Nota Fiscal indica Portaria "${portariaLidaRaw}", porém o contador debitou na Portaria ${[
                ...new Set(portariasLancadas),
              ].join(" + ")}.`,
            });
          }
        }
      }

      // 4) Nº da OS no carimbo difere da OS registrada no lançamento
      const osCarimboRaw = String(carimbo.os_lida || "").replace(/\D/g, "");
      const osCampoTexto = String(d.ordem_servico_orcamentos || "");
      const ehCotacao = /or[çc]amento|cota[çc][ãa]o|pesquisa|extrato|tarifa/i.test(osCampoTexto);
      const osCampoDigitos = ehCotacao ? "" : osCampoTexto.replace(/\D/g, "");
      if (
        osCarimboRaw &&
        osCampoDigitos &&
        Number(osCarimboRaw) > 0 &&
        Number(osCampoDigitos) > 0 &&
        Number(osCarimboRaw) !== Number(osCampoDigitos)
      ) {
        alertas.push({
          nivel: "AVISO",
          origem: "AUDITORIA_OCR",
          codigo: "DIVERGENCIA_OS_CARIMBO",
          compra: d.compra,
          despesa_id: d.id,
          grupo_rateio_uid: grupoRateioUid,
          fornecedor: d.fornecedor,
          titulo: `Compra ${d.compra} — Nº de OS Divergente no Carimbo`,
          mensagem: `Na Compra ${d.compra} (${d.fornecedor}), o carimbo da NF registra OS #${osCarimboRaw}, diferente da OS #${osCampoDigitos} informada no lançamento.`,
        });
      }
    }

    // 5) Conciliação de valores: Nota Fiscal x Comprovante (retenção sem guia DAR) x Valor Lançado
    const valorNfCents = toCents(resumoCards?.nf?.valor || 0);
    const valorCpCents = toCents(resumoCards?.cp?.valor || 0);
    const totalLancadoCents = parcelas.reduce(
      (acc, p) => acc + toCents(p.valor_custeio) + toCents(p.valor_capital),
      0
    );

    if (valorNfCents > 0 && valorCpCents > 0 && valorCpCents < valorNfCents && qtdAnexosCp < 2) {
      alertas.push({
        nivel: "AVISO",
        origem: "AUDITORIA_OCR",
        codigo: "COMPROVANTE_MENOR_QUE_NF_SEM_DAR",
        compra: d.compra,
        despesa_id: d.id,
        grupo_rateio_uid: grupoRateioUid,
        fornecedor: d.fornecedor,
        titulo: `Compra ${d.compra} — Retenção Tributária / Guia DAR`,
        mensagem: `Na Compra ${d.compra} (${d.fornecedor}), o comprovante pago (${fmtMoeda(
          valorCpCents
        )}) é menor que a Nota Fiscal (${fmtMoeda(
          valorNfCents
        )}) e há apenas 1 comprovante anexado. Conferir retenção (ISS/IRRF/INSS) e guia DAR.`,
      });
    } else if (
      valorNfCents > 0 &&
      Math.abs(totalLancadoCents - valorNfCents) > 5 &&
      (valorCpCents === 0 || Math.abs(totalLancadoCents - valorCpCents) > 5)
    ) {
      alertas.push({
        nivel: "AVISO",
        origem: "AUDITORIA_OCR",
        codigo: "DIVERGENCIA_VALOR_NF_LANCAMENTO",
        compra: d.compra,
        despesa_id: d.id,
        grupo_rateio_uid: grupoRateioUid,
        fornecedor: d.fornecedor,
        titulo: `Compra ${d.compra} — Valor Lançado Difere da Nota Fiscal`,
        mensagem: `Na Compra ${d.compra} (${d.fornecedor}), o valor lançado (${fmtMoeda(
          totalLancadoCents
        )}) difere do valor extraído da Nota Fiscal (${fmtMoeda(valorNfCents)}).`,
      });
    }
  }

  return alertas;
}

/**
 * Detecta incoerências cronológicas de rateio/esgotamento de portarias:
 * quando uma compra rateada em data D1 (2+ fontes distintas, indicando que o saldo
 * da portaria foi esgotado naquela data) é sucedida por outra compra em data posterior
 * D2 > D1 utilizando a mesma portaria e a mesma natureza (Custeio ou Capital),
 * sem que tenha havido recomposição intermediária via Recursos Próprios.
 */
export function detectarIncoerenciasCronologicasRateioPortaria({
  despesasAno = [],
  recursosPropriosAno = [],
  mapaPortarias = new Map(),
  linhasSaldoTrimestre = [],
  trimestreAlvo = null,
}) {
  if (!Array.isArray(despesasAno) || despesasAno.length < 2) return [];

  const saldoFimTriMap = new Map();
  for (const l of Array.isArray(linhasSaldoTrimestre) ? linhasSaldoTrimestre : []) {
    const pidL = Number(l?.portaria_id || 0);
    if (!pidL) continue;
    saldoFimTriMap.set(`${pidL}|CUSTEIO`, toCents(l.saldo_custeio));
    saldoFimTriMap.set(`${pidL}|CAPITAL`, toCents(l.saldo_capital));
  }

  // Ordena linhas por id ASC antes de agrupar para preservar a ordem exata da cascata do rateio
  // (1ª portaria esgotada -> ... -> última portaria complementar que cobriu o restante)
  const linhasOrdenadas = [...despesasAno].sort(
    (a, b) => Number(a?.id || 0) - Number(b?.id || 0)
  );

  // 1) Agrupa linhas em compras lógicas (grupo_rateio_uid ou linha individual)
  const gruposMap = new Map();
  for (const d of linhasOrdenadas) {
    if (!d) continue;
    const dataIso = String(d.data_pagamento || "").trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataIso)) continue;
    const chave = d.grupo_rateio_uid ? `G_${d.grupo_rateio_uid}` : `D_${d.id}`;
    let g = gruposMap.get(chave);
    if (!g) {
      g = {
        chave,
        grupoRateioUid: d.grupo_rateio_uid || null,
        despesaIdAncora: Number(d.id || 0),
        compra: String(d.compra || "").trim() || "—",
        fornecedor: String(d.fornecedor || "").trim() || "Fornecedor",
        exercicio: Number(d.exercicio || 0),
        trimestre: parseTrimestre(d.trimestre, dataIso),
        dataIso,
        ordemCompra: extrairOrdemNumericaCompra(d.compra),
        fontesDistintas: new Set(),
        ordemFontesPorNatureza: { CUSTEIO: [], CAPITAL: [] },
        portariasEsgotadasRateio: new Set(), // `${pid}|${natureza}`
        usoPortariaNatureza: new Map(), // `${pid}|${natureza}` -> cents
      };
      gruposMap.set(chave, g);
    } else {
      if (Number(d.id || 0) > 0 && (g.despesaIdAncora === 0 || Number(d.id) < g.despesaIdAncora)) {
        g.despesaIdAncora = Number(d.id);
      }
      if (dataIso < g.dataIso) {
        g.dataIso = dataIso;
      }
    }

    const custCents = Math.max(0, toCents(d.valor_custeio));
    const capCents = Math.max(0, toCents(d.valor_capital));
    if (custCents + capCents <= 0) continue;

    const ehRend = String(d.fonte_recurso || "").toUpperCase() === "RENDIMENTO";
    const pid = !ehRend && d.portaria_id ? Number(d.portaria_id) : 0;
    const chaveFonte = ehRend ? "RENDIMENTO" : pid > 0 ? `PORT_${pid}` : `FONTE_${d.fonte_recurso || ""}`;
    g.fontesDistintas.add(chaveFonte);

    if (custCents > 0 && !g.ordemFontesPorNatureza.CUSTEIO.includes(chaveFonte)) {
      g.ordemFontesPorNatureza.CUSTEIO.push(chaveFonte);
    }
    if (capCents > 0 && !g.ordemFontesPorNatureza.CAPITAL.includes(chaveFonte)) {
      g.ordemFontesPorNatureza.CAPITAL.push(chaveFonte);
    }

    if (pid > 0) {
      if (custCents > 0) {
        const kCust = `${pid}|CUSTEIO`;
        g.usoPortariaNatureza.set(kCust, (g.usoPortariaNatureza.get(kCust) || 0) + custCents);
      }
      if (capCents > 0) {
        const kCap = `${pid}|CAPITAL`;
        g.usoPortariaNatureza.set(kCap, (g.usoPortariaNatureza.get(kCap) || 0) + capCents);
      }
    }
  }

  // Identifica, em cada compra rateada, quais portarias foram efetivamente ESGOTADAS no rateio
  // (excluindo a última portaria complementar que apenas cobriu a diferença e manteve saldo)
  for (const g of gruposMap.values()) {
    for (const nat of ["CUSTEIO", "CAPITAL"]) {
      const seq = g.ordemFontesPorNatureza[nat];
      if (seq.length < 2) continue;

      const primeira = seq[0];
      const ultima = seq[seq.length - 1];
      const pidPrim = primeira.startsWith("PORT_") ? Number(primeira.slice(5)) : 0;
      const pidUlt = ultima.startsWith("PORT_") ? Number(ultima.slice(5)) : 0;
      const kPrim = pidPrim > 0 ? `${pidPrim}|${nat}` : null;
      const kUlt = pidUlt > 0 ? `${pidUlt}|${nat}` : null;

      // Caso raro de digitação manual invertida (1ª fonte manteve saldo positivo no fim do tri e última zerou)
      const ordemManualInvertida =
        seq.length === 2 &&
        kPrim &&
        kUlt &&
        saldoFimTriMap.has(kPrim) &&
        saldoFimTriMap.has(kUlt) &&
        saldoFimTriMap.get(kPrim) > 0 &&
        saldoFimTriMap.get(kUlt) <= 0;

      if (ordemManualInvertida) {
        g.portariasEsgotadasRateio.add(kUlt);
      } else {
        for (let idxSeq = 0; idxSeq < seq.length - 1; idxSeq++) {
          const fk = seq[idxSeq];
          if (fk.startsWith("PORT_")) {
            const pidEsg = Number(fk.slice(5));
            if (pidEsg > 0) {
              g.portariasEsgotadasRateio.add(`${pidEsg}|${nat}`);
            }
          }
        }
      }
    }
  }

  const compras = Array.from(gruposMap.values()).sort((a, b) => {
    if (a.dataIso !== b.dataIso) return a.dataIso.localeCompare(b.dataIso);
    if (a.trimestre !== b.trimestre) return a.trimestre - b.trimestre;
    if (a.ordemCompra !== b.ordemCompra) return a.ordemCompra - b.ordemCompra;
    return a.despesaIdAncora - b.despesaIdAncora;
  });

  // 2) Indexa recomposições de Recursos Próprios por (portaria_id, natureza)
  const rpsValidos = (Array.isArray(recursosPropriosAno) ? recursosPropriosAno : [])
    .map((rp) => {
      const destTipo = String(rp?.destino_tipo || "PORTARIA").toUpperCase().trim();
      const pidRp = destTipo !== "RENDIMENTO" && rp?.portaria_id ? Number(rp.portaria_id) : 0;
      const valCents = Math.max(0, toCents(rp?.valor));
      const dataDep = String(rp?.data_deposito || "").trim().slice(0, 10);
      const natRp = String(rp?.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL" ? "CAPITAL" : "CUSTEIO";
      return { pidRp, natRp, valCents, dataDep };
    })
    .filter((rp) => rp.pidRp > 0 && rp.valCents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(rp.dataDep));

  const houveRecomposicaoEntre = (pid, natureza, dataIniIso, dataFimIso) =>
    rpsValidos.some(
      (rp) =>
        rp.pidRp === pid &&
        rp.natRp === natureza &&
        rp.dataDep > dataIniIso &&
        rp.dataDep <= dataFimIso
    );

  const fmtBRL = (cents) =>
    centsToDecimal(cents).toLocaleString("pt-BR", {
      style: "currency",
      currency: "BRL",
    });

  // 3) Verifica toda compra rateada (2+ fontes distintas) seguida por compra posterior na mesma (portaria, natureza)
  const pendenciasCrono = [];
  const chavesJaEmitidas = new Set();

  for (let i = 0; i < compras.length; i++) {
    const gRateada = compras[i];
    if (gRateada.portariasEsgotadasRateio.size === 0) continue;

    for (const chavePortNat of gRateada.portariasEsgotadasRateio) {
      const valorRateadoCents = gRateada.usoPortariaNatureza.get(chavePortNat) || 0;
      if (valorRateadoCents <= 0) continue;
      const [pidStr, natureza] = chavePortNat.split("|");
      const pid = Number(pidStr);
      if (!pid) continue;

      const posterioresConflitantes = [];
      for (let j = i + 1; j < compras.length; j++) {
        const gPost = compras[j];
        if (gPost.chave === gRateada.chave) continue;
        // Exige data estritamente posterior (D2 > D1) para caracterizar conflito cronológico inequívoco
        if (gPost.dataIso <= gRateada.dataIso) continue;
        const valPostCents = gPost.usoPortariaNatureza.get(chavePortNat) || 0;
        if (valPostCents <= 0) continue;
        if (houveRecomposicaoEntre(pid, natureza, gRateada.dataIso, gPost.dataIso)) {
          continue;
        }
        posterioresConflitantes.push({
          ...gPost,
          valorNaPortariaCents: valPostCents,
        });
      }

      if (posterioresConflitantes.length === 0) continue;

      if (trimestreAlvo !== null) {
        const envolveTriAlvo =
          gRateada.trimestre === Number(trimestreAlvo) ||
          posterioresConflitantes.some((p) => p.trimestre === Number(trimestreAlvo));
        if (!envolveTriAlvo) continue;
      }

      const chaveDedup = `${chavePortNat}|${gRateada.chave}`;
      if (chavesJaEmitidas.has(chaveDedup)) continue;
      chavesJaEmitidas.add(chaveDedup);

      const portRef = mapaPortarias.get(pid) || null;
      const ehEmenda = String(portRef?.tipo || "").toUpperCase() === "EMENDA";
      const numPort = portRef?.numero_portaria || `#${pid}`;
      const rotuloPortaria = `${ehEmenda ? "Emenda" : "Portaria"} ${numPort}`;
      const naturezaLabel = natureza === "CAPITAL" ? "Capital" : "Custeio";

      const tagTriRateada =
        trimestreAlvo !== null && gRateada.trimestre !== Number(trimestreAlvo)
          ? ` do ${gRateada.trimestre}º Tri`
          : "";

      const descPosteriores = posterioresConflitantes
        .map((p) => {
          const tagTriPost =
            trimestreAlvo !== null && p.trimestre !== Number(trimestreAlvo)
              ? ` do ${p.trimestre}º Tri`
              : "";
          return `a Compra ${p.compra}${tagTriPost} (${formatarDataCurtaBR(p.dataIso)} — ${p.fornecedor} • ${fmtBRL(
            p.valorNaPortariaCents
          )})`;
        })
        .join("; ");

      const refNoTri =
        trimestreAlvo !== null && gRateada.trimestre !== Number(trimestreAlvo)
          ? posterioresConflitantes.find((p) => p.trimestre === Number(trimestreAlvo)) || gRateada
          : posterioresConflitantes[0] || gRateada;

      pendenciasCrono.push({
        nivel: "AVISO",
        codigo: "RATEIO_PORTARIA_COM_USO_POSTERIOR",
        compra: refNoTri.compra,
        despesa_id: refNoTri.despesaIdAncora,
        compra_rateada: gRateada.compra,
        despesa_rateada_id: gRateada.despesaIdAncora,
        trimestre_rateio: gRateada.trimestre,
        exercicio_rateio: gRateada.exercicio,
        data_rateio: gRateada.dataIso,
        portaria_id: pid,
        numero_portaria: numPort,
        natureza,
        compras_posteriores: posterioresConflitantes.map((p) => ({
          despesa_id: p.despesaIdAncora,
          compra: p.compra,
          trimestre: p.trimestre,
          exercicio: p.exercicio,
          data_pagamento: p.dataIso,
          fornecedor: p.fornecedor,
          valor: centsToDecimal(p.valorNaPortariaCents),
        })),
        mensagem: `Incoerência cronológica na ${rotuloPortaria} (${naturezaLabel}): a Compra ${
          gRateada.compra
        }${tagTriRateada} (${formatarDataCurtaBR(
          gRateada.dataIso
        )} — ${gRateada.fornecedor}) foi rateada com outra fonte (indicando esgotamento do saldo nesta data), mas ${descPosteriores} ${
          posterioresConflitantes.length > 1 ? "voltaram" : "voltou"
        } a utilizar esta mesma portaria em data posterior.`,
      });
    }
  }

  return pendenciasCrono;
}

export function calcularExercicioCompletoPdaf({
  exercicio,
  uex,
  portarias = [],
  rendimentosMap = {},
  extratosRendimentoMap = {},
  despesas = [],
  recursosProprios = [],
  prestacoesMap = {},
}) {
  // Normaliza mapa de rendimentos (0 = reprogramado ano anterior; 1..12 = meses com natureza CUSTEIO | CAPITAL)
  const rendNorm = {};
  for (let m = 0; m <= 12; m++) {
    rendNorm[m] = extrairItemRendimentoNorm(rendimentosMap[m]);
  }

  // Ordena portarias de forma determinística (reprogramadas primeiro, depois data/id)
  const portariasOrd = [...portarias].sort((a, b) => {
    if (Number(b.eh_reprogramado || 0) !== Number(a.eh_reprogramado || 0)) {
      return Number(b.eh_reprogramado || 0) - Number(a.eh_reprogramado || 0);
    }
    const da = String(a.data_portaria || "");
    const db = String(b.data_portaria || "");
    if (da !== db) return da.localeCompare(db);
    return Number(a.id || 0) - Number(b.id || 0);
  });

  // Estado acumulado de carry-over entre trimestres
  const saldoAnteriorPortaria = new Map(); // portaria_id -> { custeio_cents, capital_cents }
  let saldoRendAnteriorCustCents = rendNorm[0].custeioCents;
  let saldoRendAnteriorCapCents = rendNorm[0].capitalCents;

  const trimestres = {};

  for (let tri = 1; tri <= 4; tri++) {
    const despesasTri = despesas.filter((d) => parseTrimestre(d.trimestre, d.data_pagamento) === tri);
    const recursosPropriosTri = (recursosProprios || []).filter(
      (rp) => parseTrimestre(rp.trimestre, rp.data_deposito) === tri
    );

    // Soma recomposições / ressarcimentos com Recursos Próprios no trimestre
    const rpPorPortariaTri = new Map(); // portaria_id -> { custeio, capital }
    let rpRendCustTriCents = 0;
    let rpRendCapTriCents = 0;
    let rpTotalCustTriCents = 0;
    let rpTotalCapTriCents = 0;

    for (const rp of recursosPropriosTri) {
      const valRpCents = Math.max(0, toCents(rp.valor));
      if (valRpCents <= 0) continue;
      const ehCapRp = String(rp.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL";
      const custRp = ehCapRp ? 0 : valRpCents;
      const capRp = ehCapRp ? valRpCents : 0;
      rpTotalCustTriCents += custRp;
      rpTotalCapTriCents += capRp;

      const destTipo = String(rp.destino_tipo || "PORTARIA").toUpperCase().trim();
      const pidRp = rp.portaria_id ? Number(rp.portaria_id) : null;
      if (destTipo === "RENDIMENTO") {
        rpRendCustTriCents += custRp;
        rpRendCapTriCents += capRp;
      } else if (pidRp && pidRp > 0) {
        const curRp = rpPorPortariaTri.get(pidRp) || { custeio: 0, capital: 0 };
        curRp.custeio += custRp;
        curRp.capital += capRp;
        rpPorPortariaTri.set(pidRp, curRp);
      }
    }

    // Soma despesas por portaria_id no trimestre
    const gastosPorPortaria = new Map();
    let gastosRendCusteioCents = 0;
    let gastosRendCapitalCents = 0;
    let gastosSemPortariaOrdinarioCents = { custeio: 0, capital: 0 };
    let gastosSemPortariaEmendaCents = { custeio: 0, capital: 0 };

    for (const d of despesasTri) {
      const cust = toCents(d.valor_custeio);
      const cap = toCents(d.valor_capital);
      const pid = d.portaria_id ? Number(d.portaria_id) : null;

      if (d.fonte_recurso === "RENDIMENTO") {
        gastosRendCusteioCents += cust;
        gastosRendCapitalCents += cap;
      } else if (pid && pid > 0) {
        const cur = gastosPorPortaria.get(pid) || { custeio: 0, capital: 0 };
        cur.custeio += cust;
        cur.capital += cap;
        gastosPorPortaria.set(pid, cur);
      } else if (d.fonte_recurso === "EMENDA") {
        gastosSemPortariaEmendaCents.custeio += cust;
        gastosSemPortariaEmendaCents.capital += cap;
      } else {
        gastosSemPortariaOrdinarioCents.custeio += cust;
        gastosSemPortariaOrdinarioCents.capital += cap;
      }
    }

    const linhasOrdinario = [];
    const linhasEmenda = [];

    const totOrd = {
      credito_custeio: 0,
      credito_capital: 0,
      despesa_custeio: 0,
      despesa_capital: 0,
      saldo_custeio: 0,
      saldo_capital: 0,
      saldo_total: 0,
    };
    const totEme = {
      credito_custeio: 0,
      credito_capital: 0,
      despesa_custeio: 0,
      despesa_capital: 0,
      saldo_custeio: 0,
      saldo_capital: 0,
      saldo_total: 0,
    };

    for (const p of portariasOrd) {
      const pid = Number(p.id);
      const dtCredIso = p.data_pagamento_credito
        ? String(p.data_pagamento_credito).slice(0, 10)
        : null;
      const triPorCredito =
        !p.eh_reprogramado &&
        !p.eh_transporte_anual &&
        dtCredIso &&
        /^\d{4}-\d{2}-\d{2}$/.test(dtCredIso) &&
        Number(dtCredIso.slice(0, 4)) === Number(exercicio)
          ? Math.ceil(Number(dtCredIso.slice(5, 7)) / 3)
          : null;
      const triEntrada =
        Number(p.eh_reprogramado) === 1
          ? 1
          : triPorCredito || parseTrimestre(p.trimestre_entrada, dtCredIso || p.data_portaria);

      // Portarias liberadas em trimestres futuros ainda não compõem o trimestre atual
      if (triEntrada > tri) continue;

      let credCusteioCents = 0;
      let credCapitalCents = 0;
      let origemCredito = "LIBERACAO_TRIMESTRE";

      const rpPort = rpPorPortariaTri.get(pid) || { custeio: 0, capital: 0 };

      if (triEntrada === tri) {
        credCusteioCents = toCents(p.credito_custeio) + rpPort.custeio;
        credCapitalCents = toCents(p.credito_capital) + rpPort.capital;
        if (p.eh_transporte_anual) {
          origemCredito = `SALDO_ANO_${p.ano_transporte_origem || exercicio - 1}`;
        } else if (Number(p.eh_reprogramado) === 1) {
          origemCredito = "REPROGRAMADO_2024";
        } else if (String(p.numero_portaria || "").startsWith("REC-PROPRIOS/")) {
          origemCredito = "RECURSOS_PROPRIOS";
        } else {
          origemCredito = "NOVA_PORTARIA";
        }
      } else {
        const prev = saldoAnteriorPortaria.get(pid) || { custeio: 0, capital: 0 };
        credCusteioCents = prev.custeio + rpPort.custeio;
        credCapitalCents = prev.capital + rpPort.capital;
        origemCredito = `SALDO_TRI_${tri - 1}`;
      }

      const gasto = gastosPorPortaria.get(pid) || { custeio: 0, capital: 0 };

      // Regra de encerramento de portaria zerada:
      // Quando a portaria já teve seu saldo integralmente zerado em trimestre anterior
      // (custeio === 0 e capital === 0 na abertura deste trimestre, sem recomposição neste tri)
      // e não possui despesa nem recomposição vinculada em trimestres posteriores do exercício,
      // ela permanece disponível apenas no trimestre em que foi zerada e deixa de renderizar nos próximos.
      if (
        tri > triEntrada &&
        credCusteioCents === 0 &&
        credCapitalCents === 0 &&
        gasto.custeio === 0 &&
        gasto.capital === 0
      ) {
        const temDespesaPosteriorNoAno = despesas.some(
          (d) =>
            Number(d.portaria_id) === pid &&
            parseTrimestre(d.trimestre, d.data_pagamento) > tri &&
            (toCents(d.valor_custeio) !== 0 || toCents(d.valor_capital) !== 0)
        );
        const temRpPosteriorNoAno = (recursosProprios || []).some(
          (rp) =>
            Number(rp.portaria_id) === pid &&
            parseTrimestre(rp.trimestre, rp.data_deposito) > tri &&
            toCents(rp.valor) > 0
        );
        if (!temDespesaPosteriorNoAno && !temRpPosteriorNoAno) {
          saldoAnteriorPortaria.set(pid, { custeio: 0, capital: 0 });
          continue;
        }
      }

      const saldoCustCents = credCusteioCents - gasto.custeio;
      const saldoCapCents = credCapitalCents - gasto.capital;
      const saldoTotCents = saldoCustCents + saldoCapCents;

      // Salva saldo final para alimentar automaticamente o próximo trimestre (T+1)
      saldoAnteriorPortaria.set(pid, {
        custeio: saldoCustCents,
        capital: saldoCapCents,
      });

      const atasVigentesTri = (
        Array.isArray(p.ata_documentos) ? p.ata_documentos : []
      ).filter((a) => {
        const anoAta = Number(a.exercicio || 0);
        const triAta = Number(a.trimestre || 1);
        if (!anoAta) return true;
        return (
          anoAta < Number(exercicio) ||
          (anoAta === Number(exercicio) && triAta <= tri)
        );
      });

      const mapaEventosAta = new Map();
      for (const arqAta of atasVigentesTri) {
        const chaveLote = String(arqAta.lote_uid || `DOC_${arqAta.id}`);
        if (!mapaEventosAta.has(chaveLote)) {
          const tp = String(arqAta.tipo_ata || "INICIAL").toUpperCase();
          mapaEventosAta.set(chaveLote, {
            lote_uid: chaveLote,
            tipo_ata: tp,
            tipo_label:
              tp === "SALDO_REMANESCENTE"
                ? "Saldo Remanescente / Reprogramação"
                : "Aplicação Inicial",
            descricao_ata: arqAta.descricao_ata || null,
            exercicio: Number(arqAta.exercicio || exercicio),
            trimestre: Number(arqAta.trimestre || triEntrada || 1),
            bloqueado_edicao_doc: Boolean(arqAta.bloqueado_edicao_doc),
            arquivos: [],
          });
        }
        const ev = mapaEventosAta.get(chaveLote);
        if (arqAta.bloqueado_edicao_doc) ev.bloqueado_edicao_doc = true;
        ev.arquivos.push(arqAta);
      }
      const atasEventosTri = Array.from(mapaEventosAta.values()).map(
        (ev, idxEv) => ({
          ...ev,
          ordem: idxEv + 1,
        })
      );

      const linha = {
        portaria_id: pid,
        exercicio_origem: Number(p.exercicio_origem || p.exercicio || exercicio),
        eh_transporte_anual: Boolean(p.eh_transporte_anual),
        ano_transporte_origem: p.ano_transporte_origem || null,
        tipo: p.tipo,
        numero_portaria: p.numero_portaria,
        titulo_portaria: p.titulo_portaria || montarTituloPadraoPortaria(p.numero_portaria, p.data_portaria),
        data_portaria: p.data_portaria,
        data_pagamento_credito: p.data_pagamento_credito || null,
        data_credito_efetiva: resolverDataCreditoEfetivaPortaria(p),
        credito_confirmado: Boolean(p.data_pagamento_credito),
        eh_reprogramado: Boolean(p.eh_reprogramado),
        eh_origem_2024: Boolean(
          p.eh_origem_2024 ||
            (p.eh_reprogramado && !p.eh_transporte_anual) ||
            (p.data_portaria &&
              String(p.data_portaria).slice(0, 10) < `${ANO_MARCO_ZERO_PDAF}-01-01`)
        ),
        eh_recurso_proprio_sistema: String(p.numero_portaria || "").startsWith("REC-PROPRIOS/"),
        trimestre_entrada: triEntrada,
        origem_credito: origemCredito,
        deputado: p.deputado || null,
        processo_sei_liberacao: p.processo_sei_liberacao || null,
        destinacao_oficio: p.destinacao_oficio || null,
        ressarcimento_custeio: centsToDecimal(rpPort.custeio),
        ressarcimento_capital: centsToDecimal(rpPort.capital),
        credito_custeio: centsToDecimal(credCusteioCents),
        credito_capital: centsToDecimal(credCapitalCents),
        despesa_custeio: centsToDecimal(gasto.custeio),
        despesa_capital: centsToDecimal(gasto.capital),
        saldo_custeio: centsToDecimal(saldoCustCents),
        saldo_capital: centsToDecimal(saldoCapCents),
        saldo_total: centsToDecimal(saldoTotCents),
        ata_documentos: atasVigentesTri,
        atas_eventos: atasEventosTri,
        atas_eventos_count: atasEventosTri.length,
        tem_ata_prioridade: atasEventosTri.length > 0,
      };

      if (p.tipo === "EMENDA") {
        linhasEmenda.push(linha);
        totEme.credito_custeio += credCusteioCents;
        totEme.credito_capital += credCapitalCents;
        totEme.despesa_custeio += gasto.custeio;
        totEme.despesa_capital += gasto.capital;
        totEme.saldo_custeio += saldoCustCents;
        totEme.saldo_capital += saldoCapCents;
        totEme.saldo_total += saldoTotCents;
      } else {
        linhasOrdinario.push(linha);
        totOrd.credito_custeio += credCusteioCents;
        totOrd.credito_capital += credCapitalCents;
        totOrd.despesa_custeio += gasto.custeio;
        totOrd.despesa_capital += gasto.capital;
        totOrd.saldo_custeio += saldoCustCents;
        totOrd.saldo_capital += saldoCapCents;
        totOrd.saldo_total += saldoTotCents;
      }
    }

    // Rendimentos do Trimestre (3 meses c/ natureza Custeio/Capital + saldo anterior segregado)
    const m1 = (tri - 1) * 3 + 1;
    const m2 = m1 + 1;
    const m3 = m1 + 2;

    const somaMesesCustCents =
      rendNorm[m1].custeioCents +
      rendNorm[m2].custeioCents +
      rendNorm[m3].custeioCents;
    const somaMesesCapCents =
      rendNorm[m1].capitalCents +
      rendNorm[m2].capitalCents +
      rendNorm[m3].capitalCents;
    const somaMesesTriCents = somaMesesCustCents + somaMesesCapCents;

    const baseAnteriorCustCents =
      tri === 1 ? rendNorm[0].custeioCents : saldoRendAnteriorCustCents;
    const baseAnteriorCapCents =
      tri === 1 ? rendNorm[0].capitalCents : saldoRendAnteriorCapCents;
    const baseAnteriorRendCents = baseAnteriorCustCents + baseAnteriorCapCents;

    const creditoRendCustTriCents =
      baseAnteriorCustCents + somaMesesCustCents + rpRendCustTriCents;
    const creditoRendCapTriCents =
      baseAnteriorCapCents + somaMesesCapCents + rpRendCapTriCents;
    const creditoRendTriCents = creditoRendCustTriCents + creditoRendCapTriCents;

    const saldoRendCustFinalCents =
      creditoRendCustTriCents - gastosRendCusteioCents;
    const saldoRendCapFinalCents =
      creditoRendCapTriCents - gastosRendCapitalCents;
    const saldoRendFinalCents = saldoRendCustFinalCents + saldoRendCapFinalCents;

    saldoRendAnteriorCustCents = saldoRendCustFinalCents;
    saldoRendAnteriorCapCents = saldoRendCapFinalCents;

    const saldoTotalRecursosCents =
      totOrd.saldo_total + totEme.saldo_total + saldoRendFinalCents;

    // ── Auditoria Automática de Conformidade Pré-SEI ──
    const pendencias = [];

    if (!uex?.cnpj || String(uex.cnpj).trim().length < 11) {
      pendencias.push({
        nivel: "ERRO",
        codigo: "UEX_SEM_CNPJ",
        mensagem: "Informe o CNPJ da Unidade Executora (Caixa Escolar) no cabeçalho da UEx.",
      });
    }

    for (const l of [...linhasOrdinario, ...linhasEmenda]) {
      if (l.saldo_custeio < -0.005) {
        pendencias.push({
          nivel: "ERRO",
          codigo: "SALDO_PORTARIA_CUSTEIO_NEGATIVO",
          mensagem: `A Portaria ${l.numero_portaria} está com saldo de Custeio negativo (${l.saldo_custeio.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}).`,
        });
      }
      if (l.saldo_capital < -0.005) {
        pendencias.push({
          nivel: "ERRO",
          codigo: "SALDO_PORTARIA_CAPITAL_NEGATIVO",
          mensagem: `A Portaria ${l.numero_portaria} está com saldo de Capital negativo (${l.saldo_capital.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}).`,
        });
      }
      if (!l.credito_confirmado && !l.eh_transporte_anual) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "PORTARIA_SEM_DATA_CREDITO",
          mensagem: `Informe a Data do Crédito na Conta da Portaria ${l.numero_portaria} (atualmente usando a data da portaria como referência provisória).`,
        });
      }
      if (
        !l.eh_origem_2024 &&
        !l.eh_recurso_proprio_sistema &&
        !l.tem_ata_prioridade
      ) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "PORTARIA_SEM_ATA_PRIORIDADE",
          mensagem: `A ${
            l.tipo === "EMENDA" ? "Emenda Parlamentar" : "Portaria"
          } ${l.numero_portaria} está sem a Ata de Prioridades assinada pelo corpo diretivo anexada.`,
        });
      }
    }

    if (centsToDecimal(saldoRendFinalCents) < -0.005) {
      pendencias.push({
        nivel: "ERRO",
        codigo: "SALDO_RENDIMENTO_NEGATIVO",
        mensagem: "O saldo total de Rendimentos está negativo neste trimestre. Confira os rendimentos mensais lançados.",
      });
    } else {
      if (centsToDecimal(saldoRendCustFinalCents) < -0.005) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "SALDO_RENDIMENTO_CUSTEIO_NEGATIVO",
          mensagem: `O saldo de Rendimentos destinado a Custeio ficou negativo (${centsToDecimal(saldoRendCustFinalCents).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}). Revise a marcação Custeio/Capital nos rendimentos mensais.`,
        });
      }
      if (centsToDecimal(saldoRendCapFinalCents) < -0.005) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "SALDO_RENDIMENTO_CAPITAL_NEGATIVO",
          mensagem: `O saldo de Rendimentos destinado a Capital ficou negativo (${centsToDecimal(saldoRendCapFinalCents).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}). Revise a marcação Custeio/Capital nos rendimentos mensais.`,
        });
      }
    }

    for (const mesRef of [m1, m2, m3]) {
      if (rendNorm[mesRef].valorCents > 0 && !extratosRendimentoMap?.[mesRef]) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "RENDIMENTO_SEM_EXTRATO",
          mensagem: `O rendimento de ${centsToDecimal(
            rendNorm[mesRef].valorCents
          ).toLocaleString("pt-BR", {
            style: "currency",
            currency: "BRL",
          })} em ${String(mesRef).padStart(2, "0")}/${exercicio} está sem o extrato mensal em PDF do BRB anexado.`,
        });
      }
    }

    const mapaCreditoPortarias = new Map(
      portariasOrd.map((p) => [Number(p.id), p])
    );
    for (const d of despesasTri) {
      const refDespPend = {
        compra: d.compra,
        despesa_id: d.id,
        grupo_rateio_uid: d.grupo_rateio_uid || null,
      };
      if (d.portaria_id && d.fonte_recurso !== "RENDIMENTO") {
        const portRef = mapaCreditoPortarias.get(Number(d.portaria_id));
        if (portRef) {
          const chk = verificarCompatibilidadeCronologicaDespesaPortaria(
            d.data_pagamento,
            portRef
          );
          if (!chk.ok) {
            pendencias.push({
              ...refDespPend,
              nivel: "ERRO",
              codigo: "DESPESA_ANTERIOR_CREDITO_PORTARIA",
              mensagem: `A Compra ${d.compra} (${d.fornecedor}) foi paga em ${formatarDataCurtaBR(
                d.data_pagamento
              )}, antes do crédito em conta da Portaria ${portRef.numero_portaria} (${formatarDataCurtaBR(
                chk.dataCreditoEfetiva
              )}). Troque a portaria ou corrija a data.`,
            });
          }
        }
      }
      if (d.fonte_recurso !== "RENDIMENTO" && !d.portaria_id) {
        pendencias.push({
          ...refDespPend,
          nivel: "ERRO",
          codigo: "DESPESA_SEM_PORTARIA",
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) não está vinculada a uma Portaria específica.`,
        });
      }
      if (!String(d.cnpj_cpf || "").trim()) {
        pendencias.push({
          ...refDespPend,
          nivel: "ERRO",
          codigo: "DESPESA_SEM_CNPJ",
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) está sem CNPJ/CPF informado.`,
        });
      }
      if (!String(d.ordem_servico_orcamentos || "").trim()) {
        pendencias.push({
          ...refDespPend,
          nivel: "AVISO",
          codigo: "DESPESA_SEM_OS_ORCAMENTOS",
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) está sem Nº de Ordem de Serviço / 3 Orçamentos.`,
        });
      }
      if (Number(d.valor_capital || 0) > 0 && !String(d.processo_incorporacao || "").trim()) {
        pendencias.push({
          ...refDespPend,
          nivel: "AVISO",
          codigo: "CAPITAL_SEM_PROCESSO_INCORPORACAO",
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) possui gasto de Capital sem Nº de Processo de Incorporação de Bens.`,
        });
      }
    }

    // Checklist documental Pré-UNIAG (evita duplicidade em despesas rateadas)
    const gruposVerificadosDossie = new Set();
    for (const d of despesasTri) {
      const chaveGrupo = d.grupo_rateio_uid ? `G_${d.grupo_rateio_uid}` : `D_${d.id}`;
      if (gruposVerificadosDossie.has(chaveGrupo)) continue;
      gruposVerificadosDossie.add(chaveGrupo);

      const docs = Array.isArray(d.documentos) ? d.documentos : [];
      const faltantes = [];
      if (!docs.some((doc) => doc.tipo_doc === "OS_ORCAMENTOS")) faltantes.push("OS/Orçamentos");
      if (!docs.some((doc) => doc.tipo_doc === "NOTA_FISCAL")) faltantes.push("Nota Fiscal");
      if (!docs.some((doc) => doc.tipo_doc === "COMPROVANTE")) faltantes.push("Comprovante");

      if (faltantes.length > 0) {
        pendencias.push({
          compra: d.compra,
          despesa_id: d.id,
          grupo_rateio_uid: d.grupo_rateio_uid || null,
          nivel: "AVISO",
          codigo: "DOSSIE_DOCUMENTAL_INCOMPLETO",
          mensagem: `A Compra ${d.compra} (${d.fornecedor}) está sem anexo digital de: ${faltantes.join(", ")}.`,
        });
      }
    }

    // Alertas fiscais e de leitura óptica (carimbo da NF, portaria do carimbo, retenção DAR, valores)
    // deixados passar pelo contador durante o lançamento
    const alertasOcrAuditoria = extrairAlertasAuditoriaOcrDespesasTrimestre(
      despesasTri,
      mapaCreditoPortarias
    );
    for (const al of alertasOcrAuditoria) {
      pendencias.push({
        nivel: al.nivel || "AVISO",
        origem: "AUDITORIA_OCR",
        codigo: al.codigo,
        compra: al.compra,
        despesa_id: al.despesa_id,
        grupo_rateio_uid: al.grupo_rateio_uid || null,
        mensagem: al.mensagem,
      });
    }

    // Auditoria cronológica de rateio/esgotamento de portaria com uso em data posterior
    const alertasRateioCrono = detectarIncoerenciasCronologicasRateioPortaria({
      despesasAno: despesas,
      recursosPropriosAno: recursosProprios,
      mapaPortarias: mapaCreditoPortarias,
      linhasSaldoTrimestre: [...linhasOrdinario, ...linhasEmenda],
      trimestreAlvo: tri,
    });
    for (const alCrono of alertasRateioCrono) {
      pendencias.push(alCrono);
    }

    for (const rp of recursosPropriosTri) {
      const docsRp = Array.isArray(rp.documentos) ? rp.documentos : [];
      if (!docsRp.some((doc) => doc.tipo_doc === "COMPROVANTE")) {
        pendencias.push({
          nivel: "AVISO",
          codigo: "RECURSO_PROPRIO_SEM_COMPROVANTE",
          mensagem: `O ressarcimento com Recursos Próprios de ${centsToDecimal(
            toCents(rp.valor)
          ).toLocaleString("pt-BR", {
            style: "currency",
            currency: "BRL",
          })} (${formatarDataCurtaBR(rp.data_deposito)}) está sem comprovante bancário anexado.`,
        });
      }
    }

    const prestInfo = prestacoesMap[tri] || null;
    const statusTri = prestInfo?.status || "EM_ELABORACAO";

    const prestacoesNoMesmoAno = Object.entries(prestacoesMap || {}).map(([tKey, row]) => ({
      exercicio,
      trimestre: Number(tKey),
      status: row?.status || "EM_ELABORACAO",
    }));
    const avalRetomada = avaliarPermissaoRetomadaEdicaoTrimestre({
      exercicio,
      trimestre: tri,
      statusAtual: statusTri,
      todasPrestacoesEscola: prestacoesNoMesmoAno,
    });
    const avalCascata = avaliarBloqueioCascataEOrdemEnvioTrimestre({
      exercicio,
      trimestre: tri,
      statusAtual: statusTri,
      todasPrestacoesEscola: prestacoesNoMesmoAno,
    });

    trimestres[tri] = {
      trimestre: tri,
      titulo: `${tri}º TRIMESTRE / ${exercicio}`,
      periodo: `${PERIODOS_TRIMESTRE_LABEL[tri]} de ${exercicio}`,
      status: statusTri,
      bloqueado_edicao: avalCascata.bloqueadoEdicao,
      bloqueado_por_cascata: avalCascata.bloqueadoPorCascata,
      trimestre_bloqueador_cascata: avalCascata.trimestreBloqueadorCascata,
      trimestre_bloqueador_curto: avalCascata.trimestreBloqueadorCurto,
      motivo_bloqueio_cascata: avalCascata.motivoBloqueioCascata,
      pode_enviar_ordem: avalCascata.podeEnviarOrdem,
      trimestre_anterior_pendente: avalCascata.trimestreAnteriorPendente,
      trimestre_anterior_pendente_curto: avalCascata.trimestreAnteriorPendenteCurto,
      motivo_bloqueio_ordem_envio: avalCascata.motivoBloqueioOrdemEnvio,
      pode_retomar_edicao: avalRetomada.podeRetomar,
      motivo_bloqueio_retomada: avalRetomada.motivo,
      prestacao: prestInfo
        ? {
            status: prestInfo.status,
            processo_sei_prestacao: prestInfo.processo_sei_prestacao || null,
            observacoes_escola: prestInfo.observacoes_escola || null,
            parecer_uniag: prestInfo.parecer_uniag || null,
            enviado_por: prestInfo.enviado_por || null,
            enviado_em: prestInfo.enviado_em || null,
            analisado_por: prestInfo.analisado_por || null,
            analisado_em: prestInfo.analisado_em || null,
          }
        : null,
      saldos_topo: {
        ordinario: centsToDecimal(totOrd.saldo_total),
        emenda: centsToDecimal(totEme.saldo_total),
        rendimento: centsToDecimal(saldoRendFinalCents),
        total_recursos: centsToDecimal(saldoTotalRecursosCents),
      },
      ordinario: {
        linhas: linhasOrdinario,
        totais: {
          credito_custeio: centsToDecimal(totOrd.credito_custeio),
          credito_capital: centsToDecimal(totOrd.credito_capital),
          despesa_custeio: centsToDecimal(totOrd.despesa_custeio),
          despesa_capital: centsToDecimal(totOrd.despesa_capital),
          saldo_custeio: centsToDecimal(totOrd.saldo_custeio),
          saldo_capital: centsToDecimal(totOrd.saldo_capital),
          saldo_total: centsToDecimal(totOrd.saldo_total),
        },
      },
      emendas: {
        linhas: linhasEmenda,
        totais: {
          credito_custeio: centsToDecimal(totEme.credito_custeio),
          credito_capital: centsToDecimal(totEme.credito_capital),
          despesa_custeio: centsToDecimal(totEme.despesa_custeio),
          despesa_capital: centsToDecimal(totEme.despesa_capital),
          saldo_custeio: centsToDecimal(totEme.saldo_custeio),
          saldo_capital: centsToDecimal(totEme.saldo_capital),
          saldo_total: centsToDecimal(totEme.saldo_total),
        },
      },
      rendimentos: {
        saldo_anterior: centsToDecimal(baseAnteriorRendCents),
        saldo_anterior_custeio: centsToDecimal(baseAnteriorCustCents),
        saldo_anterior_capital: centsToDecimal(baseAnteriorCapCents),
        eh_reprogramado_base: tri === 1,
        extratos_anexados_count: [m1, m2, m3].filter((m) =>
          Boolean(extratosRendimentoMap?.[m])
        ).length,
        extratos_completos:
          [m1, m2, m3].filter((m) => Boolean(extratosRendimentoMap?.[m]))
            .length === 3,
        meses: [
          {
            mes: m1,
            label: `${String(m1).padStart(2, "0")}/${exercicio}`,
            valor: centsToDecimal(rendNorm[m1].valorCents),
            natureza: rendNorm[m1].natureza,
            extrato: extratosRendimentoMap?.[m1] || null,
          },
          {
            mes: m2,
            label: `${String(m2).padStart(2, "0")}/${exercicio}`,
            valor: centsToDecimal(rendNorm[m2].valorCents),
            natureza: rendNorm[m2].natureza,
            extrato: extratosRendimentoMap?.[m2] || null,
          },
          {
            mes: m3,
            label: `${String(m3).padStart(2, "0")}/${exercicio}`,
            valor: centsToDecimal(rendNorm[m3].valorCents),
            natureza: rendNorm[m3].natureza,
            extrato: extratosRendimentoMap?.[m3] || null,
          },
        ],
        total_trimestre_custeio: centsToDecimal(somaMesesCustCents),
        total_trimestre_capital: centsToDecimal(somaMesesCapCents),
        total_trimestre: centsToDecimal(somaMesesTriCents),
        ressarcimento_custeio: centsToDecimal(rpRendCustTriCents),
        ressarcimento_capital: centsToDecimal(rpRendCapTriCents),
        ressarcimento_total: centsToDecimal(rpRendCustTriCents + rpRendCapTriCents),
        credito_custeio: centsToDecimal(creditoRendCustTriCents),
        credito_capital: centsToDecimal(creditoRendCapTriCents),
        credito_disponivel: centsToDecimal(creditoRendTriCents),
        despesa_custeio: centsToDecimal(gastosRendCusteioCents),
        despesa_capital: centsToDecimal(gastosRendCapitalCents),
        saldo_custeio: centsToDecimal(saldoRendCustFinalCents),
        saldo_capital: centsToDecimal(saldoRendCapFinalCents),
        saldo_final: centsToDecimal(saldoRendFinalCents),
      },
      recursos_proprios: recursosPropriosTri,
      recursos_proprios_totais: {
        custeio: centsToDecimal(rpTotalCustTriCents),
        capital: centsToDecimal(rpTotalCapTriCents),
        total: centsToDecimal(rpTotalCustTriCents + rpTotalCapTriCents),
      },
      despesas: despesasTri,
      alertas_ocr_auditoria: alertasOcrAuditoria,
      pendencias,
      pronto_envio_uniag: pendencias.filter((p) => p.nivel === "ERRO").length === 0,
    };
  }

  // Resumo consolidado anual (compatibilidade com cards gerais e visão macro)
  const tipoPorPortId = new Map(portariasOrd.map((p) => [Number(p.id), p.tipo]));
  let ordEntCust = portariasOrd
    .filter((p) => p.tipo === "ORDINARIO")
    .reduce((acc, p) => acc + toCents(p.credito_custeio), 0);
  let ordEntCap = portariasOrd
    .filter((p) => p.tipo === "ORDINARIO")
    .reduce((acc, p) => acc + toCents(p.credito_capital), 0);
  let emeEntCust = portariasOrd
    .filter((p) => p.tipo === "EMENDA")
    .reduce((acc, p) => acc + toCents(p.credito_custeio), 0);
  let emeEntCap = portariasOrd
    .filter((p) => p.tipo === "EMENDA")
    .reduce((acc, p) => acc + toCents(p.credito_capital), 0);

  let rendEntCust = 0;
  let rendEntCap = 0;
  for (let m = 0; m <= 12; m++) {
    rendEntCust += rendNorm[m].custeioCents;
    rendEntCap += rendNorm[m].capitalCents;
  }

  for (const rp of recursosProprios || []) {
    const valC = Math.max(0, toCents(rp.valor));
    if (valC <= 0) continue;
    const ehCap = String(rp.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL";
    const cC = ehCap ? 0 : valC;
    const kC = ehCap ? valC : 0;
    const dest = String(rp.destino_tipo || "PORTARIA").toUpperCase().trim();
    if (dest === "RENDIMENTO") {
      rendEntCust += cC;
      rendEntCap += kC;
    } else if (rp.portaria_id && tipoPorPortId.get(Number(rp.portaria_id)) === "EMENDA") {
      emeEntCust += cC;
      emeEntCap += kC;
    } else {
      ordEntCust += cC;
      ordEntCap += kC;
    }
  }
  const rendEntTotal = rendEntCust + rendEntCap;

  let ordSaiCust = 0, ordSaiCap = 0;
  let emeSaiCust = 0, emeSaiCap = 0;
  let renSaiCust = 0, renSaiCap = 0;

  for (const d of despesas) {
    const c = toCents(d.valor_custeio);
    const k = toCents(d.valor_capital);
    if (d.fonte_recurso === "EMENDA") {
      emeSaiCust += c; emeSaiCap += k;
    } else if (d.fonte_recurso === "RENDIMENTO") {
      renSaiCust += c; renSaiCap += k;
    } else {
      ordSaiCust += c; ordSaiCap += k;
    }
  }

  const buildBucket = (ec, ek, sc, sk) => {
    const entTot = ec + ek;
    const saiTot = sc + sk;
    const sCust = ec - sc;
    const sCap = ek - sk;
    return {
      entradas_custeio: centsToDecimal(ec),
      entradas_capital: centsToDecimal(ek),
      entradas_total: centsToDecimal(entTot),
      saidas_custeio: centsToDecimal(sc),
      saidas_capital: centsToDecimal(sk),
      saidas_total: centsToDecimal(saiTot),
      saldo_custeio: centsToDecimal(sCust),
      saldo_capital: centsToDecimal(sCap),
      saldo_total: centsToDecimal(entTot - saiTot),
    };
  };

  const resumo = {
    ordinario: buildBucket(ordEntCust, ordEntCap, ordSaiCust, ordSaiCap),
    emenda: buildBucket(emeEntCust, emeEntCap, emeSaiCust, emeSaiCap),
    rendimento: buildBucket(rendEntCust, rendEntCap, renSaiCust, renSaiCap),
    total: {
      entradas_custeio: centsToDecimal(ordEntCust + emeEntCust + rendEntCust),
      entradas_capital: centsToDecimal(ordEntCap + emeEntCap + rendEntCap),
      entradas_total: centsToDecimal(ordEntCust + ordEntCap + emeEntCust + emeEntCap + rendEntTotal),
      saidas_custeio: centsToDecimal(ordSaiCust + emeSaiCust + renSaiCust),
      saidas_capital: centsToDecimal(ordSaiCap + emeSaiCap + renSaiCap),
      saidas_total: centsToDecimal(ordSaiCust + ordSaiCap + emeSaiCust + emeSaiCap + renSaiCust + renSaiCap),
      saldo_custeio: centsToDecimal((ordEntCust - ordSaiCust) + (emeEntCust - emeSaiCust) + (rendEntCust - renSaiCust)),
      saldo_capital: centsToDecimal((ordEntCap - ordSaiCap) + (emeEntCap - emeSaiCap) + (rendEntCap - renSaiCap)),
      saldo_total: centsToDecimal(
        (ordEntCust + ordEntCap + emeEntCust + emeEntCap + rendEntTotal) -
        (ordSaiCust + ordSaiCap + emeSaiCust + emeSaiCap + renSaiCust + renSaiCap)
      ),
    },
  };

  // Fichas individualizadas das Emendas Parlamentares (para a 5ª aba da planilha SEEDF)
  const fichasEmendas = portariasOrd
    .filter((p) => p.tipo === "EMENDA")
    .map((p) => {
      const pid = Number(p.id);
      const despEmenda = despesas.filter((d) => Number(d.portaria_id) === pid);
      const rpEmenda = (recursosProprios || []).filter(
        (rp) =>
          String(rp.destino_tipo || "PORTARIA").toUpperCase().trim() !== "RENDIMENTO" &&
          Number(rp.portaria_id) === pid
      );
      const rpCust = rpEmenda.reduce(
        (acc, rp) =>
          acc +
          (String(rp.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
            ? 0
            : Math.max(0, toCents(rp.valor))),
        0
      );
      const rpCap = rpEmenda.reduce(
        (acc, rp) =>
          acc +
          (String(rp.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
            ? Math.max(0, toCents(rp.valor))
            : 0),
        0
      );
      const sCust = despEmenda.reduce((acc, d) => acc + toCents(d.valor_custeio), 0);
      const sCap = despEmenda.reduce((acc, d) => acc + toCents(d.valor_capital), 0);
      const cCust = toCents(p.credito_custeio) + rpCust;
      const cCap = toCents(p.credito_capital) + rpCap;
      return {
        portaria_id: pid,
        numero_portaria: p.numero_portaria,
        titulo_portaria: p.titulo_portaria || montarTituloPadraoPortaria(p.numero_portaria, p.data_portaria),
        data_portaria: p.data_portaria,
        deputado: p.deputado || "",
        processo_sei_liberacao: p.processo_sei_liberacao || "",
        data_pagamento_credito: p.data_pagamento_credito || p.data_portaria || null,
        destinacao_oficio: p.destinacao_oficio || "",
        credito_custeio: centsToDecimal(cCust),
        credito_capital: centsToDecimal(cCap),
        despesa_custeio: centsToDecimal(sCust),
        despesa_capital: centsToDecimal(sCap),
        saldo_custeio: centsToDecimal(cCust - sCust),
        saldo_capital: centsToDecimal(cCap - sCap),
        saldo_total: centsToDecimal((cCust + cCap) - (sCust + sCap)),
        ata_documentos: Array.isArray(p.ata_documentos) ? p.ata_documentos : [],
        despesas: despEmenda,
      };
    });

  return {
    trimestres,
    resumo,
    fichas_emendas: fichasEmendas,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// MOTOR MULTI-ANUAL MARCO ZERO (2025 -> 2026 -> 2027...)
// - Exercício 2025 (Marco Zero): recebe o Saldo Reprogramado de 2024 cadastrado
//   exclusivamente no 1º Trimestre/2025 (Portarias/Emendas < 2025 + Rendimento mês 0).
// - Exercício >= 2026: transporta automaticamente os saldos remanescentes do
//   4º Trimestre do exercício anterior (por Portaria/Emenda + Rendimento), sem
//   necessidade de redigitação manual.
// ══════════════════════════════════════════════════════════════════════════════
export function resolverCadeiaMultiAnualPdaf({
  exercicio,
  uex,
  portariasHistoricas = [],
  rendimentosPorAno = {},
  extratosRendimentoPorAno = {},
  despesasHistoricas = [],
  recursosPropriosHistoricos = [],
  prestacoesMapAlvo = {},
}) {
  const anoAlvo = parseExercicio(exercicio);
  const anoInicial = Math.min(ANO_MARCO_ZERO_PDAF, anoAlvo);

  let portariasTransportadas = [];
  let saldoRendTransportadoObj = {
    valor: 0,
    custeio: 0,
    capital: 0,
    natureza: "CUSTEIO",
  };

  for (let ano = anoInicial; ano <= anoAlvo; ano++) {
    const portariasNativas = portariasHistoricas
      .filter((p) => Number(p.exercicio) === ano)
      .map((p) => ({
        ...p,
        exercicio_origem: Number(p.exercicio || ano),
        eh_transporte_anual: false,
        eh_reprogramado: ano === ANO_MARCO_ZERO_PDAF ? Boolean(p.eh_reprogramado) : false,
        eh_origem_2024: ano === ANO_MARCO_ZERO_PDAF ? Boolean(p.eh_reprogramado) : false,
      }));

    const idsTransportados = new Set(portariasTransportadas.map((pt) => Number(pt.id)));
    const portariasEfetivas = [
      ...portariasTransportadas,
      ...portariasNativas.filter((pn) => !idsTransportados.has(Number(pn.id))),
    ];

    const rendBrutoAno = rendimentosPorAno[ano] || {};
    const rendMapEfetivo = {};
    for (let m = 1; m <= 12; m++) {
      const itemNorm = extrairItemRendimentoNorm(rendBrutoAno[m]);
      rendMapEfetivo[m] = {
        valor: centsToDecimal(itemNorm.valorCents),
        natureza: itemNorm.natureza,
      };
    }
    if (ano === ANO_MARCO_ZERO_PDAF) {
      const item0 = extrairItemRendimentoNorm(rendBrutoAno[0]);
      rendMapEfetivo[0] = {
        valor: centsToDecimal(item0.valorCents),
        custeio: centsToDecimal(item0.custeioCents),
        capital: centsToDecimal(item0.capitalCents),
        natureza: item0.natureza,
      };
    } else {
      rendMapEfetivo[0] = { ...saldoRendTransportadoObj };
    }

    const despesasAno = despesasHistoricas.filter((d) => Number(d.exercicio) === ano);
    const recursosPropriosAno = (recursosPropriosHistoricos || []).filter(
      (rp) => Number(rp.exercicio) === ano
    );

    const calcAno = calcularExercicioCompletoPdaf({
      exercicio: ano,
      uex,
      portarias: portariasEfetivas,
      rendimentosMap: rendMapEfetivo,
      extratosRendimentoMap: extratosRendimentoPorAno[ano] || {},
      despesas: despesasAno,
      recursosProprios: recursosPropriosAno,
      prestacoesMap: ano === anoAlvo ? prestacoesMapAlvo : {},
    });

    if (ano === anoAlvo) {
      const rendValoresSimples = {};
      const rendNaturezasMap = {};
      for (let m = 0; m <= 12; m++) {
        const it = extrairItemRendimentoNorm(rendMapEfetivo[m]);
        rendValoresSimples[m] = centsToDecimal(it.valorCents);
        rendNaturezasMap[m] = it.natureza;
      }

      let reprogramado2024 = null;
      if (anoAlvo === ANO_MARCO_ZERO_PDAF) {
        const portarias2024 = portariasNativas.filter((p) => Boolean(p.eh_reprogramado));
        const cust2024Cents = portarias2024.reduce(
          (acc, p) => acc + toCents(p.credito_custeio),
          0
        );
        const cap2024Cents = portarias2024.reduce(
          (acc, p) => acc + toCents(p.credito_capital),
          0
        );
        const r0Norm = extrairItemRendimentoNorm(rendMapEfetivo[0]);
        const rend2024Cents = r0Norm.valorCents;
        reprogramado2024 = {
          custeio: centsToDecimal(cust2024Cents),
          capital: centsToDecimal(cap2024Cents),
          rendimento_custeio: centsToDecimal(r0Norm.custeioCents),
          rendimento_capital: centsToDecimal(r0Norm.capitalCents),
          rendimento: centsToDecimal(rend2024Cents),
          rendimento_natureza: r0Norm.natureza,
          total: centsToDecimal(cust2024Cents + cap2024Cents + rend2024Cents),
          portarias: portarias2024,
        };
      }

      return {
        calculado: calcAno,
        portariasEfetivas,
        portariasNativas,
        rendimentosMapEfetivo: rendValoresSimples,
        rendimentosNaturezaEfetiva: rendNaturezasMap,
        despesasAno,
        recursosPropriosAno,
        reprogramado_2024: reprogramado2024,
      };
    }

    // Prepara transporte automático do 4º Trimestre de `ano` para o 1º Trimestre de `ano + 1`
    const tri4 = calcAno.trimestres?.[4];
    saldoRendTransportadoObj = {
      valor: Number(tri4?.rendimentos?.saldo_final || 0),
      custeio: Number(tri4?.rendimentos?.saldo_custeio || 0),
      capital: Number(tri4?.rendimentos?.saldo_capital || 0),
      natureza:
        Number(tri4?.rendimentos?.saldo_capital || 0) > 0 &&
        Number(tri4?.rendimentos?.saldo_custeio || 0) <= 0
          ? "CAPITAL"
          : "CUSTEIO",
    };

    const linhasFinais = [
      ...(tri4?.ordinario?.linhas || []),
      ...(tri4?.emendas?.linhas || []),
    ];
    const mapaOrig = new Map(portariasEfetivas.map((p) => [Number(p.id), p]));

    portariasTransportadas = [];
    for (const l of linhasFinais) {
      const temSaldo =
        Math.abs(toCents(l.saldo_custeio)) > 0 ||
        Math.abs(toCents(l.saldo_capital)) > 0;
      const usadaNoFuturo =
        despesasHistoricas.some(
          (d) =>
            Number(d.exercicio) > ano &&
            Number(d.portaria_id) === Number(l.portaria_id)
        ) ||
        (recursosPropriosHistoricos || []).some(
          (rp) =>
            Number(rp.exercicio) > ano &&
            Number(rp.portaria_id) === Number(l.portaria_id)
        );
      if (temSaldo || usadaNoFuturo) {
        const base = mapaOrig.get(Number(l.portaria_id)) || {};
        portariasTransportadas.push({
          ...base,
          id: Number(l.portaria_id),
          exercicio_origem: Number(base.exercicio_origem || base.exercicio || ano),
          eh_reprogramado: true,
          eh_transporte_anual: true,
          eh_origem_2024: Boolean(base.eh_origem_2024),
          ano_transporte_origem: ano,
          trimestre_entrada: 1,
          credito_custeio: Number(l.saldo_custeio || 0),
          credito_capital: Number(l.saldo_capital || 0),
        });
      }
    }
  }
}

export async function carregarDadosCompletosPdafEscola(db, escolaId, exercicioRaw) {
  await ensureFinanceiroTables(db);
  const exercicio = parseExercicio(exercicioRaw);
  const anoInicial = Math.min(ANO_MARCO_ZERO_PDAF, exercicio);

  const [
    [escolaRows],
    [uexRows],
    [portariasRows],
    [rendRows],
    [despesasRows],
    [prestRows],
    [anosPort],
    [anosDesp],
    [docsRows],
    [recursosPropriosRows],
    [anosRp],
    [consumoFuturoRows],
  ] = await Promise.all([
    (async () => {
      try {
        return await db.query(
          `SELECT
             e.id, e.nome, e.apelido, e.cnpj, e.endereco, e.cidade, e.estado, e.regional_id,
             r.nome AS regional_nome, r.apelido AS regional_apelido,
             r.codigo_cre AS regional_codigo, r.cidade AS regional_cidade,
             (SELECT dir.nome FROM usuarios dir
              WHERE dir.escola_id = e.id AND dir.perfil = 'diretor' AND dir.ativo = 1
              ORDER BY dir.id DESC LIMIT 1) AS diretor_nome
           FROM escolas e
           LEFT JOIN regionais r ON r.id = e.regional_id
           WHERE e.id = ?
           LIMIT 1`,
          [escolaId]
        );
      } catch {
        return await db.query(
          "SELECT id, nome, apelido, cnpj, endereco, cidade, estado FROM escolas WHERE id = ? LIMIT 1",
          [escolaId]
        );
      }
    })(),
    db.query(
      "SELECT escola_id, nome_uex, cnpj, endereco, atualizado_por, atualizado_em FROM financeiro_uex_config WHERE escola_id = ? LIMIT 1",
      [escolaId]
    ),
    db.query(
      `SELECT
         id, escola_id, exercicio, tipo, numero_portaria, titulo_portaria,
         DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
         eh_reprogramado, trimestre_entrada,
         credito_custeio, credito_capital,
         deputado, processo_sei_liberacao,
         DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito,
         destinacao_oficio, observacoes, criado_por, criado_em, atualizado_em
       FROM financeiro_pdaf_portarias
       WHERE escola_id = ? AND exercicio BETWEEN ? AND ?
       ORDER BY exercicio ASC, eh_reprogramado DESC, data_portaria ASC, id ASC`,
      [escolaId, anoInicial, exercicio]
    ),
    db.query(
      `SELECT exercicio, mes, valor, natureza, valor_custeio, valor_capital, observacoes, atualizado_por, atualizado_em
         FROM financeiro_pdaf_rendimentos
        WHERE escola_id = ? AND exercicio BETWEEN ? AND ?
        ORDER BY exercicio ASC, mes ASC`,
      [escolaId, anoInicial, exercicio]
    ),
    db.query(
      `SELECT
         d.id, d.escola_id, d.exercicio, d.trimestre, d.portaria_id,
         p.numero_portaria, p.titulo_portaria,
         d.compra,
         DATE_FORMAT(d.data_pagamento, '%Y-%m-%d') AS data_pagamento,
         d.documento_fiscal,
         d.ordem_servico_orcamentos, d.fornecedor, d.cnpj_cpf,
         d.descricao_geral, d.fonte_recurso, d.processo_incorporacao,
         d.valor_custeio, d.valor_capital, d.grupo_rateio_uid,
         d.observacoes, d.criado_por, d.criado_em, d.atualizado_em
       FROM financeiro_pdaf_despesas d
       LEFT JOIN financeiro_pdaf_portarias p ON p.id = d.portaria_id
       WHERE d.escola_id = ? AND d.exercicio BETWEEN ? AND ?
       ORDER BY d.exercicio ASC, d.trimestre ASC, CAST(d.compra AS UNSIGNED) ASC, d.data_pagamento ASC, d.id ASC`,
      [escolaId, anoInicial, exercicio]
    ),
    db.query(
      `SELECT
         exercicio, trimestre, status, processo_sei_prestacao,
         observacoes_escola, parecer_uniag,
         enviado_por, enviado_em, analisado_por, analisado_em, atualizado_em
       FROM financeiro_pdaf_prestacoes
       WHERE escola_id = ?`,
      [escolaId]
    ),
    db.query("SELECT DISTINCT exercicio FROM financeiro_pdaf_portarias WHERE escola_id = ?", [escolaId]),
    db.query("SELECT DISTINCT exercicio FROM financeiro_pdaf_despesas WHERE escola_id = ?", [escolaId]),
    db.query(
      `SELECT
         id, escola_id, exercicio, trimestre, portaria_id, despesa_id, grupo_rateio_uid, recurso_proprio_id,
         rendimento_mes, tipo_doc, nome_original, mime_type, tamanho_bytes, metadados_extracao_json,
         DATE_FORMAT(criado_em, '%Y-%m-%d %H:%i:%s') AS criado_em
       FROM financeiro_pdaf_documentos
       WHERE escola_id = ?
         AND (exercicio BETWEEN ? AND ? OR tipo_doc = 'ATA_PRIORIDADE')
       ORDER BY id ASC`,
      [escolaId, anoInicial, exercicio]
    ),
    db.query(
      `SELECT
         rp.id, rp.escola_id, rp.exercicio, rp.trimestre,
         DATE_FORMAT(rp.data_deposito, '%Y-%m-%d') AS data_deposito,
         rp.destino_tipo, rp.portaria_id,
         p.numero_portaria, p.titulo_portaria, p.tipo AS portaria_tipo,
         rp.natureza, rp.valor, rp.motivo,
         rp.criado_por, rp.criado_em, rp.atualizado_em
       FROM financeiro_pdaf_recursos_proprios rp
       LEFT JOIN financeiro_pdaf_portarias p ON p.id = rp.portaria_id
       WHERE rp.escola_id = ? AND rp.exercicio BETWEEN ? AND ?
       ORDER BY rp.exercicio ASC, rp.trimestre ASC, rp.data_deposito ASC, rp.id ASC`,
      [escolaId, anoInicial, exercicio]
    ),
    db.query(
      "SELECT DISTINCT exercicio FROM financeiro_pdaf_recursos_proprios WHERE escola_id = ?",
      [escolaId]
    ),
    db.query(
      `SELECT
         id,
         portaria_id,
         fonte_recurso,
         exercicio,
         trimestre,
         compra,
         DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
         fornecedor,
         valor_custeio,
         valor_capital,
         grupo_rateio_uid
       FROM financeiro_pdaf_despesas
       WHERE escola_id = ? AND exercicio > ?
       ORDER BY exercicio ASC, trimestre ASC, data_pagamento ASC, id ASC`,
      [escolaId, exercicio]
    ),
  ]);

  const esc = escolaRows?.[0] || {};
  const uexRow = uexRows?.[0] || null;
  const enderecoPadrao = [esc.endereco, esc.cidade, esc.estado].filter(Boolean).join(" - ");
  const cidadeRef = esc.regional_cidade || esc.cidade || "";

  const uex = {
    configurada: Boolean(uexRow),
    escola_id: Number(escolaId),
    nome_uex: uexRow?.nome_uex || `CAIXA ESCOLAR — ${esc.apelido || esc.nome || "UNIDADE ESCOLAR"}`,
    cnpj: uexRow?.cnpj || esc.cnpj || "",
    endereco: uexRow?.endereco || enderecoPadrao || "",
    escola_nome: esc.nome || "",
    escola_apelido: esc.apelido || esc.nome || "",
    diretor_nome: esc.diretor_nome || null,
    escola_cidade: esc.cidade || "",
    escola_estado: esc.estado || "DF",
    regional_id: esc.regional_id ? Number(esc.regional_id) : null,
    regional_nome:
      esc.regional_nome ||
      (cidadeRef
        ? `Coordenação Regional de Ensino de ${cidadeRef}`
        : "Coordenação Regional de Ensino"),
    regional_apelido: esc.regional_apelido || null,
    regional_codigo: esc.regional_codigo || null,
  };

  const portariasHistoricas = (portariasRows || []).map((p) => ({
    ...p,
    exercicio: Number(p.exercicio),
    eh_reprogramado: Number(p.eh_reprogramado) === 1,
    trimestre_entrada: Number(p.trimestre_entrada || 1),
    credito_custeio: Number(p.credito_custeio || 0),
    credito_capital: Number(p.credito_capital || 0),
  }));

  const rendimentosPorAno = {};
  for (const r of rendRows || []) {
    const anoR = Number(r.exercicio);
    const mesNum = Number(r.mes);
    if (!rendimentosPorAno[anoR]) {
      rendimentosPorAno[anoR] = {};
      for (let m = 0; m <= 12; m++) {
        rendimentosPorAno[anoR][m] = { valor: 0, natureza: "CUSTEIO" };
      }
    }
    if (mesNum >= 0 && mesNum <= 12) {
      const natRow =
        String(r.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
          ? "CAPITAL"
          : "CUSTEIO";
      if (
        mesNum === 0 &&
        (r.valor_custeio !== null || r.valor_capital !== null)
      ) {
        const vc = Number(r.valor_custeio || 0);
        const vk = Number(r.valor_capital || 0);
        rendimentosPorAno[anoR][0] = {
          valor: Number((vc + vk).toFixed(2)),
          custeio: vc,
          capital: vk,
          natureza: vk > 0 && vc === 0 ? "CAPITAL" : "CUSTEIO",
        };
      } else {
        rendimentosPorAno[anoR][mesNum] = {
          valor: Number(r.valor || 0),
          natureza: natRow,
        };
      }
    }
  }

  const docsPorDespesaId = new Map();
  const docsPorRateioUid = new Map();
  const docsPorRecursoProprioId = new Map();
  const atasPorPortariaId = new Map();
  const extratosRendimentoPorAno = {};
  for (const doc of docsRows || []) {
    if (doc.tipo_doc === "ATA_PRIORIDADE" && Number(doc.portaria_id) > 0) {
      let metaAta = null;
      if (doc.metadados_extracao_json) {
        try {
          metaAta =
            typeof doc.metadados_extracao_json === "string"
              ? JSON.parse(doc.metadados_extracao_json)
              : doc.metadados_extracao_json;
        } catch {
          metaAta = null;
        }
      }
      const pidDoc = Number(doc.portaria_id);
      const anoDocAta = Number(doc.exercicio);
      const triDocAta = Number(doc.trimestre || 1);
      const listaAta = atasPorPortariaId.get(pidDoc) || [];
      listaAta.push({
        id: Number(doc.id),
        portaria_id: pidDoc,
        exercicio: anoDocAta,
        trimestre: triDocAta,
        tipo_doc: "ATA_PRIORIDADE",
        lote_uid: metaAta?.lote_uid || `DOC_${doc.id}`,
        tipo_ata:
          String(metaAta?.tipo_ata || "INICIAL").toUpperCase() ===
          "SALDO_REMANESCENTE"
            ? "SALDO_REMANESCENTE"
            : "INICIAL",
        descricao_ata: metaAta?.descricao_ata || null,
        bloqueado_edicao_doc: estaTrimestreBloqueadoProprioOuCascata(
          anoDocAta,
          triDocAta,
          prestRows
        ),
        nome_original: doc.nome_original,
        mime_type: doc.mime_type,
        tamanho_bytes: Number(doc.tamanho_bytes || 0),
        criado_em: doc.criado_em || null,
      });
      atasPorPortariaId.set(pidDoc, listaAta);
      continue;
    }

    if (
      doc.tipo_doc === "EXTRATO_RENDIMENTO" &&
      Number(doc.rendimento_mes) >= 1 &&
      Number(doc.rendimento_mes) <= 12
    ) {
      let metaExtrato = null;
      if (doc.metadados_extracao_json) {
        try {
          metaExtrato =
            typeof doc.metadados_extracao_json === "string"
              ? JSON.parse(doc.metadados_extracao_json)
              : doc.metadados_extracao_json;
        } catch {
          metaExtrato = null;
        }
      }
      const anoExt = Number(doc.exercicio);
      const mesExt = Number(doc.rendimento_mes);
      if (!extratosRendimentoPorAno[anoExt]) {
        extratosRendimentoPorAno[anoExt] = {};
      }
      extratosRendimentoPorAno[anoExt][mesExt] = {
        id: Number(doc.id),
        mes: mesExt,
        exercicio: anoExt,
        trimestre: Number(doc.trimestre || Math.ceil(mesExt / 3)),
        nome_original: doc.nome_original,
        mime_type: doc.mime_type,
        tamanho_bytes: Number(doc.tamanho_bytes || 0),
        criado_em: doc.criado_em || null,
        valor_extraido:
          metaExtrato?.valor !== undefined && metaExtrato?.valor !== null
            ? Number(metaExtrato.valor || 0)
            : null,
        data_credito_iso: metaExtrato?.data_credito_iso || null,
        qtd_lancamentos: Number(metaExtrato?.qtd_lancamentos || 0),
      };
      continue;
    }

    const itemLimpo = {
      id: Number(doc.id),
      tipo_doc: doc.tipo_doc,
      nome_original: doc.nome_original,
      mime_type: doc.mime_type,
      tamanho_bytes: Number(doc.tamanho_bytes || 0),
      criado_em: doc.criado_em || null,
      extracao_resumo: resumirMetadadosExtracaoDocumento(doc.metadados_extracao_json),
    };
    if (doc.recurso_proprio_id) {
      const rpid = Number(doc.recurso_proprio_id);
      const listaRp = docsPorRecursoProprioId.get(rpid) || [];
      listaRp.push(itemLimpo);
      docsPorRecursoProprioId.set(rpid, listaRp);
    } else if (doc.grupo_rateio_uid) {
      const listaG = docsPorRateioUid.get(doc.grupo_rateio_uid) || [];
      listaG.push(itemLimpo);
      docsPorRateioUid.set(doc.grupo_rateio_uid, listaG);
    } else if (doc.despesa_id) {
      const did = Number(doc.despesa_id);
      const listaD = docsPorDespesaId.get(did) || [];
      listaD.push(itemLimpo);
      docsPorDespesaId.set(did, listaD);
    }
  }

  for (const p of portariasHistoricas) {
    p.ata_documentos = atasPorPortariaId.get(Number(p.id)) || [];
  }

  const recursosPropriosHistoricos = (recursosPropriosRows || []).map((rp) => {
    const compRp = extrairCompetenciaEstritaDataPagamento(rp.data_deposito);
    const docsRp = docsPorRecursoProprioId.get(Number(rp.id)) || [];
    const destTipo = String(rp.destino_tipo || "PORTARIA").toUpperCase().trim();
    let destinoLabel = "Rendimentos de Aplicação";
    if (destTipo === "ORDINARIO_PROPRIO") {
      destinoLabel = "Recursos Próprios (PDAF Ordinário)";
    } else if (destTipo !== "RENDIMENTO") {
      const prefixo =
        String(rp.portaria_tipo || "").toUpperCase() === "EMENDA"
          ? "Emenda"
          : "Portaria";
      destinoLabel = rp.numero_portaria
        ? `${prefixo} ${rp.numero_portaria}`
        : `${prefixo} #${rp.portaria_id || ""}`;
    }
    return {
      ...rp,
      id: Number(rp.id),
      exercicio: compRp.ok ? compRp.exercicio : Number(rp.exercicio),
      trimestre: compRp.ok ? compRp.trimestre : parseTrimestre(rp.trimestre, rp.data_deposito),
      destino_tipo: destTipo,
      destino_label: destinoLabel,
      portaria_id: rp.portaria_id ? Number(rp.portaria_id) : null,
      natureza: String(rp.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL" ? "CAPITAL" : "CUSTEIO",
      valor: Number(rp.valor || 0),
      documentos: docsRp,
      tem_comprovante: docsRp.some((d) => d.tipo_doc === "COMPROVANTE"),
    };
  });

  const despesasHistoricas = (despesasRows || []).map((d) => {
    const docsDiretos = docsPorDespesaId.get(Number(d.id)) || [];
    const docsRateio = d.grupo_rateio_uid
      ? docsPorRateioUid.get(d.grupo_rateio_uid) || []
      : [];
    const mapUnicos = new Map();
    for (const item of [...docsRateio, ...docsDiretos]) {
      mapUnicos.set(item.id, item);
    }
    const documentos = Array.from(mapUnicos.values());
    const temOs = documentos.some((x) => x.tipo_doc === "OS_ORCAMENTOS");
    const temNf = documentos.some((x) => x.tipo_doc === "NOTA_FISCAL");
    const temCp = documentos.some((x) => x.tipo_doc === "COMPROVANTE");

    return {
      ...d,
      exercicio: Number(d.exercicio),
      trimestre: parseTrimestre(d.trimestre, d.data_pagamento),
      portaria_id: d.portaria_id ? Number(d.portaria_id) : null,
      fonte_codigo:
        d.fonte_recurso === "RENDIMENTO"
          ? "Rendimentos"
          : d.numero_portaria || d.fonte_recurso,
      valor_custeio: Number(d.valor_custeio || 0),
      valor_capital: Number(d.valor_capital || 0),
      documentos,
      dossie_status: {
        tem_os: temOs,
        tem_nf: temNf,
        tem_cp: temCp,
        completo: temOs && temNf && temCp,
        total_arquivos: documentos.length,
      },
    };
  });

  const prestacoesMap = {};
  const statusPrestGlobalMap = new Map();
  for (const pr of prestRows || []) {
    const anoPr = Number(pr.exercicio);
    const triPr = Number(pr.trimestre);
    statusPrestGlobalMap.set(
      `${anoPr}_${triPr}`,
      String(pr.status || "EM_ELABORACAO").toUpperCase()
    );
    if (anoPr === Number(exercicio)) {
      prestacoesMap[triPr] = pr;
    }
  }

  // Auto-cura de competência pela Data de Pagamento (corrige lançamentos salvos em
  // trimestre/exercício errado enquanto ambos os trimestres estiverem abertos)
  const portariasPorIdMap = new Map(
    portariasHistoricas.map((p) => [Number(p.id), p])
  );
  const updatesCompetenciaPendentes = [];
  const trimestresAfetadosCura = new Set();

  for (const d of despesasHistoricas) {
    const compReal = extrairCompetenciaEstritaDataPagamento(d.data_pagamento);
    if (!compReal.ok) continue;

    const anoGravado = Number(d.exercicio);
    const triGravado = Number(d.trimestre);
    if (
      anoGravado === compReal.exercicio &&
      triGravado === compReal.trimestre
    ) {
      continue;
    }

    if (
      estaTrimestreBloqueadoProprioOuCascata(anoGravado, triGravado, prestRows) ||
      estaTrimestreBloqueadoProprioOuCascata(
        compReal.exercicio,
        compReal.trimestre,
        prestRows
      )
    ) {
      continue;
    }

    if (d.portaria_id) {
      const portRef = portariasPorIdMap.get(Number(d.portaria_id));
      if (portRef && Number(portRef.exercicio) > compReal.exercicio) {
        continue;
      }
    }

    d.exercicio = compReal.exercicio;
    d.trimestre = compReal.trimestre;
    updatesCompetenciaPendentes.push({
      id: d.id,
      grupoRateioUid: d.grupo_rateio_uid || null,
      novoAno: compReal.exercicio,
      novoTri: compReal.trimestre,
    });
    trimestresAfetadosCura.add(`${anoGravado}_${triGravado}`);
    trimestresAfetadosCura.add(`${compReal.exercicio}_${compReal.trimestre}`);
  }

  if (updatesCompetenciaPendentes.length > 0) {
    for (const u of updatesCompetenciaPendentes) {
      await db.query(
        "UPDATE financeiro_pdaf_despesas SET exercicio = ?, trimestre = ? WHERE id = ? AND escola_id = ?",
        [u.novoAno, u.novoTri, u.id, escolaId]
      );
      if (u.grupoRateioUid) {
        await db.query(
          "UPDATE financeiro_pdaf_documentos SET exercicio = ?, trimestre = ? WHERE escola_id = ? AND (despesa_id = ? OR grupo_rateio_uid = ?)",
          [u.novoAno, u.novoTri, escolaId, u.id, u.grupoRateioUid]
        );
      } else {
        await db.query(
          "UPDATE financeiro_pdaf_documentos SET exercicio = ?, trimestre = ? WHERE escola_id = ? AND despesa_id = ?",
          [u.novoAno, u.novoTri, escolaId, u.id]
        );
      }
    }
    for (const chaveAfetada of trimestresAfetadosCura) {
      const [anoAf, triAf] = chaveAfetada.split("_").map(Number);
      if (anoAf !== Number(exercicio)) {
        await sincronizarSequenciaComprasTrimestre(db, escolaId, anoAf, triAf);
      }
    }
  }

  // Normaliza automaticamente a sequência numérica ("01", "02", "03"...) por trimestre
  // nos trimestres em elaboração/diligência (corrige eventuais lacunas ou números avulsos legados)
  const updatesSequenciaPendentes = [];
  for (let triN = 1; triN <= 4; triN++) {
    if (estaTrimestreBloqueadoProprioOuCascata(exercicio, triN, prestRows)) continue;

    const rowsTri = despesasHistoricas.filter(
      (d) => Number(d.exercicio) === Number(exercicio) && Number(d.trimestre) === triN
    );
    if (rowsTri.length === 0) continue;

    const planoTri = calcularMapaSequenciaComprasTrimestre(rowsTri);
    for (const row of rowsTri) {
      const codEsp = planoTri.idParaCodigo.get(Number(row.id));
      if (codEsp && String(row.compra || "").trim() !== codEsp) {
        row.compra = codEsp;
        updatesSequenciaPendentes.push([codEsp, row.id, escolaId]);
      }
    }
  }
  if (updatesSequenciaPendentes.length > 0) {
    await Promise.all(
      updatesSequenciaPendentes.map((params) =>
        db.query(
          "UPDATE financeiro_pdaf_despesas SET compra = ? WHERE id = ? AND escola_id = ?",
          params
        )
      )
    );
  }
  despesasHistoricas.sort((a, b) => {
    if (a.exercicio !== b.exercicio) return a.exercicio - b.exercicio;
    if (a.trimestre !== b.trimestre) return a.trimestre - b.trimestre;
    const ca = extrairOrdemNumericaCompra(a.compra);
    const cb = extrairOrdemNumericaCompra(b.compra);
    if (ca !== cb) return ca - cb;
    const da = String(a.data_pagamento || "");
    const dbIso = String(b.data_pagamento || "");
    if (da !== dbIso) return da.localeCompare(dbIso);
    return Number(a.id) - Number(b.id);
  });

  const anoAtual = new Date().getFullYear();
  const anosSet = new Set([exercicio]);
  for (let a = ANO_MARCO_ZERO_PDAF; a <= anoAtual + 1; a++) {
    anosSet.add(a);
  }
  for (const r of anosPort || []) {
    if (r?.exercicio && Number(r.exercicio) >= ANO_MARCO_ZERO_PDAF) {
      anosSet.add(Number(r.exercicio));
    }
  }
  for (const r of anosDesp || []) {
    if (r?.exercicio && Number(r.exercicio) >= ANO_MARCO_ZERO_PDAF) {
      anosSet.add(Number(r.exercicio));
    }
  }
  for (const r of anosRp || []) {
    if (r?.exercicio && Number(r.exercicio) >= ANO_MARCO_ZERO_PDAF) {
      anosSet.add(Number(r.exercicio));
    }
  }
  for (const r of rendRows || []) {
    if (r?.exercicio && Number(r.exercicio) >= ANO_MARCO_ZERO_PDAF) {
      anosSet.add(Number(r.exercicio));
    }
  }
  const exerciciosDisponiveis = Array.from(anosSet).sort((a, b) => b - a);

  const resolvido = resolverCadeiaMultiAnualPdaf({
    exercicio,
    uex,
    portariasHistoricas,
    rendimentosPorAno,
    extratosRendimentoPorAno,
    despesasHistoricas,
    recursosPropriosHistoricos,
    prestacoesMapAlvo: prestacoesMap,
  });

  // Recalcula bloqueio em cascata, ordem cronológica de envio e retomada de edição
  // considerando TODOS os exercícios da escola (ex.: 1º Tri/2026 enviado trava 1º..4º Tri/2025; 2º Tri/2026 enviado trava 1º Tri/2026)
  for (let t = 1; t <= 4; t++) {
    const td = resolvido.calculado?.trimestres?.[t];
    if (!td) continue;
    const avalCompleta = avaliarPermissaoRetomadaEdicaoTrimestre({
      exercicio,
      trimestre: t,
      statusAtual: td.status,
      todasPrestacoesEscola: prestRows || [],
    });
    const avalCascataCompleta = avaliarBloqueioCascataEOrdemEnvioTrimestre({
      exercicio,
      trimestre: t,
      statusAtual: td.status,
      todasPrestacoesEscola: prestRows || [],
    });
    td.bloqueado_edicao = avalCascataCompleta.bloqueadoEdicao;
    td.bloqueado_por_cascata = avalCascataCompleta.bloqueadoPorCascata;
    td.trimestre_bloqueador_cascata = avalCascataCompleta.trimestreBloqueadorCascata;
    td.trimestre_bloqueador_curto = avalCascataCompleta.trimestreBloqueadorCurto;
    td.motivo_bloqueio_cascata = avalCascataCompleta.motivoBloqueioCascata;
    td.pode_enviar_ordem = avalCascataCompleta.podeEnviarOrdem;
    td.trimestre_anterior_pendente = avalCascataCompleta.trimestreAnteriorPendente;
    td.trimestre_anterior_pendente_curto =
      avalCascataCompleta.trimestreAnteriorPendenteCurto;
    td.motivo_bloqueio_ordem_envio = avalCascataCompleta.motivoBloqueioOrdemEnvio;
    td.pode_retomar_edicao = avalCompleta.podeRetomar;
    td.motivo_bloqueio_retomada = avalCompleta.motivo;
  }

  const comprometimentoAnosFuturos = {
    portarias: {},
    rendimento: { custeio_cents: 0, capital_cents: 0, referencia: null },
    lancamentos: [],
  };
  for (const cf of consumoFuturoRows || []) {
    const cCents = Math.max(
      0,
      toCents(cf.valor_custeio !== undefined ? cf.valor_custeio : cf.total_custeio)
    );
    const kCents = Math.max(
      0,
      toCents(cf.valor_capital !== undefined ? cf.valor_capital : cf.total_capital)
    );
    if (cCents + kCents <= 0) continue;
    const triCf = parseTrimestre(cf.trimestre, cf.data_pagamento);
    const anoCf = Number(cf.exercicio);
    const refLabel = `${triCf}º Tri/${anoCf}`;
    if (cf.id) {
      comprometimentoAnosFuturos.lancamentos.push({
        id: Number(cf.id),
        exercicio: anoCf,
        trimestre: triCf,
        compra: String(cf.compra || "").trim() || "—",
        data_pagamento: cf.data_pagamento || null,
        fornecedor: cf.fornecedor || "",
        portaria_id: cf.portaria_id ? Number(cf.portaria_id) : null,
        fonte_recurso: cf.fonte_recurso || "ORDINARIO",
        valor_custeio: centsToDecimal(cCents),
        valor_capital: centsToDecimal(kCents),
        grupo_rateio_uid: cf.grupo_rateio_uid || null,
      });
    }
    if (String(cf.fonte_recurso || "").toUpperCase() === "RENDIMENTO") {
      comprometimentoAnosFuturos.rendimento.custeio_cents += cCents;
      comprometimentoAnosFuturos.rendimento.capital_cents += kCents;
      if (!comprometimentoAnosFuturos.rendimento.referencia) {
        comprometimentoAnosFuturos.rendimento.referencia = refLabel;
      }
    } else if (cf.portaria_id) {
      const pidCf = Number(cf.portaria_id);
      if (!comprometimentoAnosFuturos.portarias[pidCf]) {
        comprometimentoAnosFuturos.portarias[pidCf] = {
          custeio_cents: 0,
          capital_cents: 0,
          referencia: refLabel,
        };
      }
      comprometimentoAnosFuturos.portarias[pidCf].custeio_cents += cCents;
      comprometimentoAnosFuturos.portarias[pidCf].capital_cents += kCents;
    }
  }
  const comprometimentoAnosFuturosOut = {
    portarias: Object.fromEntries(
      Object.entries(comprometimentoAnosFuturos.portarias).map(([pidKey, v]) => [
        pidKey,
        {
          custeio: centsToDecimal(v.custeio_cents),
          capital: centsToDecimal(v.capital_cents),
          referencia: v.referencia,
        },
      ])
    ),
    rendimento: {
      custeio: centsToDecimal(comprometimentoAnosFuturos.rendimento.custeio_cents),
      capital: centsToDecimal(comprometimentoAnosFuturos.rendimento.capital_cents),
      referencia: comprometimentoAnosFuturos.rendimento.referencia,
    },
    lancamentos: comprometimentoAnosFuturos.lancamentos,
  };

  return {
    ok: true,
    escola_id: escolaId,
    exercicio,
    ano_marco_zero: ANO_MARCO_ZERO_PDAF,
    exercicios_disponiveis: exerciciosDisponiveis,
    uex,
    portarias: resolvido.portariasEfetivas,
    portarias_nativas: resolvido.portariasNativas,
    reprogramado_2024: resolvido.reprogramado_2024,
    rendimentos_mensais: resolvido.rendimentosMapEfetivo,
    rendimentos_natureza: resolvido.rendimentosNaturezaEfetiva,
    despesas: resolvido.despesasAno,
    recursos_proprios: resolvido.recursosPropriosAno,
    comprometimento_anos_futuros: comprometimentoAnosFuturosOut,
    trimestres: resolvido.calculado.trimestres,
    fichas_emendas: resolvido.calculado.fichas_emendas,
    resumo: resolvido.calculado.resumo,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// GERADOR OFICIAL DO ARQUIVO EXCEL DE 5 ABAS (PADRÃO SEEDF / UNIAG / SEI)
// Exportado para uso idêntico tanto na Escola quanto na Auditoria CRE / UNIAG
// ══════════════════════════════════════════════════════════════════════════════
export function gerarBufferPlanilhaPdaf(dadosPdaf) {
  const exercicio = Number(dadosPdaf?.exercicio || new Date().getFullYear());
  const uex = dadosPdaf?.uex || {};
  const wb = XLSX.utils.book_new();

  const datasPeriodoCompleto = {
    1: `01/01/${exercicio} a 31/03/${exercicio}`,
    2: `01/04/${exercicio} a 30/06/${exercicio}`,
    3: `01/07/${exercicio} a 30/09/${exercicio}`,
    4: `01/10/${exercicio} a 31/12/${exercicio}`,
  };

  // Abas 1 a 4: 1º ao 4º Trimestre
  for (let tri = 1; tri <= 4; tri++) {
    const tData = dadosPdaf?.trimestres?.[tri] || {};
    const rows = [];

    // Cabeçalho Institucional UEx (Linhas 1 a 6)
    rows.push(["", "IDENTIFICAÇÃO"]);
    rows.push([
      "",
      `UNIDADE EXECUTORA: ${uex.nome_uex || ""}`,
      "",
      "",
      "",
      "",
      "",
      `${tri}º TRIMESTRE/ ${exercicio}`,
    ]);
    rows.push([
      "",
      `CNPJ: ${uex.cnpj || ""}`,
      "",
      "",
      "",
      "",
      "",
      datasPeriodoCompleto[tri],
    ]);
    rows.push(["", `ENDEREÇO: ${uex.endereco || ""}`]);
    rows.push([
      "",
      "SALDO PDAF ORDINÁRIO",
      "",
      "SALDO EMENDA PARLAMENTAR",
      "",
      "SALDO RENDIMENTO",
      "",
      "SALDO TOTAL RECURSOS",
    ]);
    rows.push([
      "",
      Number(tData?.saldos_topo?.ordinario || 0),
      "",
      Number(tData?.saldos_topo?.emenda || 0),
      "",
      Number(tData?.saldos_topo?.rendimento || 0),
      "",
      Number(tData?.saldos_topo?.total_recursos || 0),
    ]);

    // Quadro lateral de Rendimentos (Colunas L e M = índices 11 e 12)
    const mesesRend = tData?.rendimentos?.meses || [];
    const lateralRend = [
      ["RENDIMENTOS", ""],
      [
        tri === 1 ? `REND ${exercicio - 1}` : `SALDO ${tri - 1}º TRI`,
        Number(tData?.rendimentos?.saldo_anterior || 0),
      ],
      ["MÊS", "VALOR"],
      [
        mesesRend[0]
          ? `${mesesRend[0].label} (${mesesRend[0].natureza === "CAPITAL" ? "Cap." : "Cust."})`
          : "",
        Number(mesesRend[0]?.valor || 0),
      ],
      [
        mesesRend[1]
          ? `${mesesRend[1].label} (${mesesRend[1].natureza === "CAPITAL" ? "Cap." : "Cust."})`
          : "",
        Number(mesesRend[1]?.valor || 0),
      ],
      [
        mesesRend[2]
          ? `${mesesRend[2].label} (${mesesRend[2].natureza === "CAPITAL" ? "Cap." : "Cust."})`
          : "",
        Number(mesesRend[2]?.valor || 0),
      ],
      ["SUBTOTAL TRIMESTRE", Number(tData?.rendimentos?.total_trimestre || 0)],
      ...(Number(tData?.rendimentos?.ressarcimento_total || 0) > 0
        ? [
            [
              "REC. PRÓPRIOS (REND.)",
              Number(tData?.rendimentos?.ressarcimento_total || 0),
            ],
          ]
        : []),
      ["TOTAL RENDIMENTOS", Number(tData?.rendimentos?.credito_disponivel || 0)],
    ];

    // Seção PDAF ORDINÁRIO
    rows.push(["", "PDAF ORDINÁRIO"]);
    rows.push([
      "CÓDIGO",
      "PORTARIA",
      "CRÉDITO CUSTEIO",
      "CRÉDITO CAPITAL",
      "DESPESA CUSTEIO",
      "DESPESA CAPITAL",
      "SALDO CUSTEIO",
      "SALDO CAPITAL",
      "Total Geral ORDINÁRIO",
      "",
      "",
      lateralRend[0][0],
      lateralRend[0][1],
    ]);

    const ordLinhas = tData?.ordinario?.linhas || [];
    const totalSlotsOrd = Math.max(5, ordLinhas.length);
    for (let i = 0; i < totalSlotsOrd; i++) {
      const l = ordLinhas[i];
      const lat = lateralRend[i + 1] || ["", ""];
      if (l) {
        rows.push([
          l.numero_portaria,
          l.titulo_portaria,
          Number(l.credito_custeio || 0),
          Number(l.credito_capital || 0),
          Number(l.despesa_custeio || 0),
          Number(l.despesa_capital || 0),
          Number(l.saldo_custeio || 0),
          Number(l.saldo_capital || 0),
          Number(l.saldo_total || 0),
          "",
          "",
          lat[0],
          lat[1],
        ]);
      } else {
        rows.push(["", "", 0, 0, 0, 0, 0, 0, 0, "", "", lat[0], lat[1]]);
      }
    }

    const latTotalOrd = lateralRend[totalSlotsOrd + 1] || ["", ""];
    const ordTot = tData?.ordinario?.totais || {};
    rows.push([
      "",
      "TOTAL",
      Number(ordTot.credito_custeio || 0),
      Number(ordTot.credito_capital || 0),
      Number(ordTot.despesa_custeio || 0),
      Number(ordTot.despesa_capital || 0),
      Number(ordTot.saldo_custeio || 0),
      Number(ordTot.saldo_capital || 0),
      Number(ordTot.saldo_total || 0),
      "",
      "",
      latTotalOrd[0],
      latTotalOrd[1],
    ]);

    // Seção EMENDAS PARLAMENTAR
    const latRestante = lateralRend[totalSlotsOrd + 2] || ["", ""];
    rows.push(["", "EMENDAS PARLAMENTAR", "", "", "", "", "", "", "", "", "", latRestante[0], latRestante[1]]);
    rows.push([
      "Comentário",
      "PORTARIA",
      "CRÉDITO CUSTEIO",
      "CRÉDITO CAPITAL",
      "DESPESA CUSTEIO",
      "DESPESA CAPITAL",
      "SALDO CUSTEIO",
      "SALDO CAPITAL",
      "Total Geral PARLAMENTAR",
    ]);

    const emeLinhas = tData?.emendas?.linhas || [];
    const totalSlotsEme = Math.max(3, emeLinhas.length);
    for (let i = 0; i < totalSlotsEme; i++) {
      const l = emeLinhas[i];
      if (l) {
        rows.push([
          l.numero_portaria,
          l.titulo_portaria,
          Number(l.credito_custeio || 0),
          Number(l.credito_capital || 0),
          Number(l.despesa_custeio || 0),
          Number(l.despesa_capital || 0),
          Number(l.saldo_custeio || 0),
          Number(l.saldo_capital || 0),
          Number(l.saldo_total || 0),
        ]);
      } else {
        rows.push(["", "", 0, 0, 0, 0, 0, 0, 0]);
      }
    }

    const emeTot = tData?.emendas?.totais || {};
    rows.push([
      "",
      "TOTAL",
      Number(emeTot.credito_custeio || 0),
      Number(emeTot.credito_capital || 0),
      Number(emeTot.despesa_custeio || 0),
      Number(emeTot.despesa_capital || 0),
      Number(emeTot.saldo_custeio || 0),
      Number(emeTot.saldo_capital || 0),
      Number(emeTot.saldo_total || 0),
    ]);

    // Seção Resumo de RENDIMENTOS (Linha 22-24 do modelo oficial)
    rows.push(["", "RENDIMENTOS"]);
    rows.push([
      "",
      "PORTARIA",
      "CRÉDITO",
      "",
      "DESPESA CUSTEIO",
      "DESPESA CAPITAL",
      "SALDO RENDIMENTO",
    ]);
    rows.push([
      "",
      "Rendimentos",
      Number(tData?.rendimentos?.credito_disponivel || 0),
      "",
      Number(tData?.rendimentos?.despesa_custeio || 0),
      Number(tData?.rendimentos?.despesa_capital || 0),
      Number(tData?.rendimentos?.saldo_final || 0),
    ]);

    // Seção RELAÇÃO DE DESPESAS REALIZADAS NO TRIMESTRE
    rows.push(["", `RELAÇÃO DE DESPESAS REALIZADAS - ${tri}º TRIMESTRE`]);
    rows.push([
      "COMPRA",
      "DATA PAGAMENTO",
      "Nº ORDEM SERVIÇO/ 3 ORÇAMENTOS",
      "FORNECEDOR",
      "CNPJ/CPF",
      "DESCRIÇÃO GERAL DA COMPRA",
      "FONTE/RECURSO",
      "Nº PROCESSO INCORPORAÇÃO DE BENS",
      "Custeio",
      "Capital",
    ]);

    const despTri = tData?.despesas || [];
    let somaDespCust = 0;
    let somaDespCap = 0;
    for (const d of despTri) {
      const vc = Number(d.valor_custeio || 0);
      const vk = Number(d.valor_capital || 0);
      somaDespCust += vc;
      somaDespCap += vk;
      rows.push([
        d.compra || "",
        formatarDataCurtaBR(d.data_pagamento),
        d.ordem_servico_orcamentos || "",
        d.fornecedor || "",
        d.cnpj_cpf || "",
        d.descricao_geral || "",
        d.fonte_codigo || d.fonte_recurso || "",
        d.processo_incorporacao || "",
        vc,
        vk,
      ]);
    }

    rows.push([
      "",
      "TOTAL DESPESAS DO TRIMESTRE",
      "",
      "",
      "",
      "",
      "",
      "",
      Number(somaDespCust.toFixed(2)),
      Number(somaDespCap.toFixed(2)),
    ]);

    const rpListaTri = tData?.recursos_proprios || [];
    if (rpListaTri.length > 0) {
      rows.push([]);
      rows.push([
        "",
        `RESSARCIMENTOS / RECOMPOSIÇÕES COM RECURSOS PRÓPRIOS - ${tri}º TRIMESTRE`,
      ]);
      rows.push([
        "DATA DEPÓSITO",
        "FONTE RECOMPOSTA",
        "MODALIDADE",
        "VALOR RESSARCIDO",
        "MOTIVO / JUSTIFICATIVA DO GESTOR",
      ]);
      for (const rp of rpListaTri) {
        rows.push([
          formatarDataCurtaBR(rp.data_deposito),
          rp.destino_label || rp.destino_tipo || "",
          rp.natureza === "CAPITAL" ? "Capital" : "Custeio",
          Number(rp.valor || 0),
          rp.motivo || "",
        ]);
      }
    }

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws["!cols"] = [
      { wch: 13 },
      { wch: 28 },
      { wch: 22 },
      { wch: 26 },
      { wch: 20 },
      { wch: 30 },
      { wch: 16 },
      { wch: 24 },
      { wch: 18 },
      { wch: 16 },
      { wch: 4 },
      { wch: 18 },
      { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, `${tri}º TRIMESTRE ${exercicio}`);
  }

  // 5ª Aba: EMENDA PARLAMENTAR YYYY
  const rowsEme = [];
  const fichas = dadosPdaf?.fichas_emendas || [];

  if (fichas.length === 0) {
    rowsEme.push(["IDENTIFICAÇÃO"]);
    rowsEme.push([`UNIDADE EXECUTORA: ${uex.nome_uex || ""}`, "", "", "", "", "", "", `PORTARIA`]);
    rowsEme.push([`CNPJ: ${uex.cnpj || ""}`, "", "", "", "", "", "", `SEM EMENDAS EM ${exercicio}`]);
    rowsEme.push([`ENDEREÇO: ${uex.endereco || ""}`]);
    rowsEme.push(["DEPUTADO: —"]);
    rowsEme.push(["PROCESSO DE LIBERAÇÃO DO RECURSO: —"]);
    rowsEme.push(["DATA DO PAGAMENTO: —"]);
    rowsEme.push(["DESTINAÇÃO DO RECURSO (OFÍCIO DO DEPUTADO): —"]);
  } else {
    fichas.forEach((f, idx) => {
      if (idx > 0) rowsEme.push([], []);
      rowsEme.push(["IDENTIFICAÇÃO"]);
      rowsEme.push([
        `UNIDADE EXECUTORA: ${uex.nome_uex || ""}`,
        "",
        "",
        "",
        "",
        "",
        "",
        "PORTARIA",
      ]);
      rowsEme.push([
        `CNPJ: ${uex.cnpj || ""}`,
        "",
        "",
        "",
        "",
        "",
        "",
        f.titulo_portaria || f.numero_portaria,
      ]);
      rowsEme.push([`ENDEREÇO: ${uex.endereco || ""}`]);
      rowsEme.push([`DEPUTADO: ${f.deputado || ""}`]);
      rowsEme.push([`PROCESSO DE LIBERAÇÃO DO RECURSO: ${f.processo_sei_liberacao || ""}`]);
      rowsEme.push([`DATA DO PAGAMENTO: ${formatarDataCurtaBR(f.data_pagamento_credito)}`]);
      rowsEme.push([`DESTINAÇÃO DO RECURSO (OFÍCIO DO DEPUTADO): ${f.destinacao_oficio || ""}`]);
      rowsEme.push(["RESUMO DA EXECUÇÃO"]);
      rowsEme.push([
        "CRÉDITO CUSTEIO",
        "CRÉDITO CAPITAL",
        "DESPESA CUSTEIO",
        "DESPESA CAPITAL",
        "SALDO CUSTEIO",
        "SALDO CAPITAL",
        "SALDO FINAL",
      ]);
      rowsEme.push([
        Number(f.credito_custeio || 0),
        Number(f.credito_capital || 0),
        Number(f.despesa_custeio || 0),
        Number(f.despesa_capital || 0),
        Number(f.saldo_custeio || 0),
        Number(f.saldo_capital || 0),
        Number(f.saldo_total || 0),
      ]);
      rowsEme.push([`RELAÇÃO DE DESPESAS REALIZADAS - ${exercicio}`]);
      rowsEme.push([
        "COMPRA",
        "FORNECEDOR",
        "CNPJ/CPF",
        "DOC. FISCAL",
        "O S",
        "DATA",
        "AQUISIÇÃO/SERVIÇO",
        "VALOR TOTAL",
      ]);

      let somaTotalFicha = 0;
      for (const d of f.despesas || []) {
        const tot = Number(d.valor_custeio || 0) + Number(d.valor_capital || 0);
        somaTotalFicha += tot;
        rowsEme.push([
          d.compra || "",
          d.fornecedor || "",
          d.cnpj_cpf || "",
          d.documento_fiscal || "",
          d.ordem_servico_orcamentos || "",
          formatarDataCurtaBR(d.data_pagamento),
          d.descricao_geral || "",
          Number(tot.toFixed(2)),
        ]);
      }

      rowsEme.push([
        "TOTAL DE DESPESAS REALIZADAS (R$)",
        "",
        "",
        "",
        "",
        "",
        "",
        Number(somaTotalFicha.toFixed(2)),
      ]);
      rowsEme.push([
        "SALDO FINAL DA EMENDA (R$)",
        "",
        "",
        "",
        "",
        "",
        "",
        Number(f.saldo_total || 0),
      ]);
    });
  }

  const wsEme = XLSX.utils.aoa_to_sheet(rowsEme);
  wsEme["!cols"] = [
    { wch: 22 },
    { wch: 28 },
    { wch: 20 },
    { wch: 16 },
    { wch: 18 },
    { wch: 14 },
    { wch: 32 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsEme, `EMENDA PARLAMENTAR ${exercicio}`);

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

// ══════════════════════════════════════════════════════════════════════════════
// ROTAS DA UNIDADE ESCOLAR (/api/financeiro/pdaf/*)
// ══════════════════════════════════════════════════════════════════════════════

// 1) GET /api/financeiro/pdaf?exercicio=YYYY
router.get("/pdaf", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    const payload = await carregarDadosCompletosPdafEscola(db, escolaId, req.query?.exercicio);
    return res.json(payload);
  } catch (err) {
    console.error("[FINANCEIRO][GET /pdaf]", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar dados do PDAF." });
  }
});

// 2) PUT /api/financeiro/pdaf/uex — Salvar Cabeçalho da Caixa Escolar (UEx)
router.put("/pdaf/uex", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const nomeUex = String(req.body?.nome_uex || "").trim();
  const cnpj = String(req.body?.cnpj || "").trim() || null;
  const endereco = String(req.body?.endereco || "").trim() || null;

  if (!nomeUex) {
    return res.status(400).json({ ok: false, message: "Informe o nome da Unidade Executora (Caixa Escolar)." });
  }

  try {
    await ensureFinanceiroTables(db);
    await db.query(
      `INSERT INTO financeiro_uex_config (escola_id, nome_uex, cnpj, endereco, atualizado_por)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         nome_uex = VALUES(nome_uex),
         cnpj = VALUES(cnpj),
         endereco = VALUES(endereco),
         atualizado_por = VALUES(atualizado_por)`,
      [escolaId, nomeUex.toUpperCase(), cnpj, endereco, getUsuarioLabel(req)]
    );

    return res.json({ ok: true, message: "Dados da Unidade Executora atualizados com sucesso." });
  } catch (err) {
    console.error("[FINANCEIRO][PUT /pdaf/uex]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar dados da Unidade Executora." });
  }
});

// ── Helpers de Upload da Ata de Prioridades das Portarias / Emendas ──
const uploadAtaPortaria = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB por arquivo
    files: 10,
  },
});

function parseOptionalMultipartAta(req, res, next) {
  if (!req.is("multipart/form-data")) return next();
  uploadAtaPortaria.array("ata_files", 10)(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "Um dos arquivos da Ata de Prioridades excede o limite de 15 MB."
          : err.code === "LIMIT_FILE_COUNT"
          ? "Envie no máximo 10 arquivos/páginas por Ata de Prioridades."
          : `Falha no envio da Ata de Prioridades: ${err.message}`;
      return res.status(400).json({ ok: false, message: msg });
    }
    return res.status(400).json({
      ok: false,
      message: err?.message || "Erro ao processar o arquivo da Ata de Prioridades.",
    });
  });
}

function parseBoolFlagForm(raw) {
  if (raw === true || raw === 1) return 1;
  const s = String(raw ?? "").trim().toLowerCase();
  return s === "true" || s === "1" ? 1 : 0;
}

const MIMES_ATA_ACEITOS = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function validarArquivosAtaPrioridade(files = []) {
  const validados = [];
  for (const f of files || []) {
    const info = resolverMimeEExtensaoPdaf(f);
    if (!info.ok || !MIMES_ATA_ACEITOS.has(info.mimeType)) {
      return {
        ok: false,
        message: `O arquivo "${
          info.nomeOriginal || f?.originalname || "anexo"
        }" não é suportado para Ata de Prioridades. Envie em formato PDF ou Imagem (JPG, PNG, WEBP).`,
      };
    }
    validados.push({ file: f, info });
  }
  return { ok: true, validados };
}

async function salvarAnexosAtaPortaria({
  db,
  escolaId,
  portariaId,
  exercicio,
  trimestre,
  validados = [],
  tipoAta = "INICIAL",
  descricaoAta = null,
  usuario,
}) {
  if (!validados.length) return [];
  const tipoAtaNorm =
    String(tipoAta || "INICIAL").toUpperCase().trim() === "SALDO_REMANESCENTE"
      ? "SALDO_REMANESCENTE"
      : "INICIAL";
  const descricaoLimpa = descricaoAta
    ? String(descricaoAta).trim().slice(0, 240)
    : null;
  const loteUid = crypto.randomUUID();
  const metadadosAtaJson = JSON.stringify({
    lote_uid: loteUid,
    tipo_ata: tipoAtaNorm,
    descricao_ata: descricaoLimpa || null,
    exercicio_ata: Number(exercicio),
    trimestre_ata: Number(trimestre),
  });

  const salvosStorage = [];
  const inseridos = [];
  try {
    for (const { file, info } of validados) {
      const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
      const salvo = await salvarArquivoPdafStorage({
        buffer: file.buffer,
        mimeType: info.mimeType,
        originalName: info.nomeOriginal,
        escolaId,
        exercicio,
        trimestre,
        tipoDoc: "ATA_PRIORIDADE",
      });
      salvosStorage.push({
        storage_provider: salvo.storageProvider,
        storage_key: salvo.storageKey,
      });

      const [ins] = await db.query(
        `INSERT INTO financeiro_pdaf_documentos (
           escola_id, exercicio, trimestre, portaria_id, tipo_doc,
           nome_original, mime_type, tamanho_bytes, sha256_hash,
           storage_provider, storage_key, metadados_extracao_json, criado_por
         ) VALUES (?, ?, ?, ?, 'ATA_PRIORIDADE', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escolaId,
          exercicio,
          trimestre,
          portariaId,
          salvo.nomeOriginal.slice(0, 255),
          salvo.mimeType,
          salvo.tamanhoBytes,
          sha256,
          salvo.storageProvider,
          salvo.storageKey,
          metadadosAtaJson,
          usuario,
        ]
      );
      inseridos.push({
        id: Number(ins.insertId),
        lote_uid: loteUid,
        tipo_ata: tipoAtaNorm,
        descricao_ata: descricaoLimpa,
        exercicio: Number(exercicio),
        trimestre: Number(trimestre),
        nome_original: salvo.nomeOriginal,
        mime_type: salvo.mimeType,
        tamanho_bytes: salvo.tamanhoBytes,
      });
    }
    return inseridos;
  } catch (err) {
    for (const s of salvosStorage) {
      try {
        await removerArquivoPdafStorage(s);
      } catch {
        // ignore rollback failure
      }
    }
    throw err;
  }
}

// 3) POST /api/financeiro/pdaf/portarias — Cadastrar Portaria Ordinária ou Emenda (com Ata opcional)
router.post("/pdaf/portarias", parseOptionalMultipartAta, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const body = req.body || {};
  const exercicio = parseExercicio(body.exercicio);
  const tipo = String(body.tipo || "ORDINARIO").toUpperCase().trim();
  const numeroPortaria = String(body.numero_portaria || "").trim().toUpperCase();
  const dataPortaria = normalizarDataIso(body.data_portaria, true);
  const ehReprogramado = parseBoolFlagForm(body.eh_reprogramado);
  const custeioCents = toCents(body.credito_custeio);
  const capitalCents = toCents(body.credito_capital);
  const checkAta = validarArquivosAtaPrioridade(req.files || []);
  if (!checkAta.ok) {
    return res.status(422).json({
      ok: false,
      code: "FORMATO_ATA_INVALIDO",
      message: checkAta.message,
    });
  }

  if (!TIPOS_PORTARIA_VALIDOS.has(tipo)) {
    return res.status(400).json({ ok: false, message: "Tipo de portaria inválido (use ORDINARIO ou EMENDA)." });
  }
  if (!numeroPortaria) {
    return res.status(400).json({ ok: false, message: "Informe o número/ano da Portaria (ex.: 122/2026)." });
  }
  if (numeroPortaria.startsWith("REC-PROPRIOS/")) {
    return res.status(400).json({
      ok: false,
      message:
        "A rubrica REC-PROPRIOS é gerenciada automaticamente pelo botão 'Recursos Próprios' na etapa '4. Espelho & Envio UNIAG'.",
    });
  }
  if (custeioCents < 0 || capitalCents < 0 || custeioCents + capitalCents <= 0) {
    return res.status(400).json({ ok: false, message: "Informe um valor maior que zero em Crédito Custeio e/ou Capital." });
  }
  if (!ehReprogramado && dataPortaria && dataPortaria < `${ANO_MARCO_ZERO_PDAF}-01-01` && exercicio === ANO_MARCO_ZERO_PDAF) {
    return res.status(400).json({
      ok: false,
      message: "Portarias com data anterior a 2025 identificam o Saldo Reprogramado de 2024 — registre-as na aba '0. Saldo Reprogramado 2024' do 1º Trimestre de 2025.",
    });
  }

  // Data do Crédito na Conta obrigatória (PDAF Ordinário e Emenda) + trimestre derivado automaticamente
  const valCredito = validarDataCreditoPortariaPdaf({
    dataPagamentoCredito: body.data_pagamento_credito,
    dataPortaria,
    ehReprogramado,
    exercicio,
  });
  if (!valCredito.ok) {
    return res.status(400).json({ ok: false, code: valCredito.code, message: valCredito.message });
  }
  const dataCreditoIso = valCredito.dataCreditoIso;
  const trimestreEntrada = valCredito.trimestreEntrada;

  const tituloPortaria =
    String(body.titulo_portaria || "").trim() ||
    montarTituloPadraoPortaria(numeroPortaria, dataPortaria);

  try {
    await ensureFinanceiroTables(db);

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, exercicio, trimestreEntrada);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: `O ${trimestreEntrada}º Trimestre já está enviado/validado (${statusBloq}) e não permite inclusão retroativa de portarias.`,
      });
    }

    const usuarioLabel = getUsuarioLabel(req);
    const [result] = await db.query(
      `INSERT INTO financeiro_pdaf_portarias (
         escola_id, exercicio, tipo, numero_portaria, titulo_portaria,
         data_portaria, eh_reprogramado, trimestre_entrada,
         credito_custeio, credito_capital,
         deputado, processo_sei_liberacao, data_pagamento_credito, destinacao_oficio,
         observacoes, criado_por
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        escolaId,
        exercicio,
        tipo,
        numeroPortaria,
        tituloPortaria,
        dataPortaria,
        ehReprogramado,
        trimestreEntrada,
        centsToDecimal(custeioCents),
        centsToDecimal(capitalCents),
        body.deputado ? String(body.deputado).trim() : null,
        body.processo_sei_liberacao ? String(body.processo_sei_liberacao).trim() : null,
        dataCreditoIso,
        body.destinacao_oficio ? String(body.destinacao_oficio).trim() : null,
        body.observacoes ? String(body.observacoes).trim() : null,
        usuarioLabel,
      ]
    );

    let atasSalvas = [];
    if (checkAta.validados.length > 0) {
      atasSalvas = await salvarAnexosAtaPortaria({
        db,
        escolaId,
        portariaId: Number(result.insertId),
        exercicio,
        trimestre: trimestreEntrada,
        validados: checkAta.validados,
        usuario: usuarioLabel,
      });
    }

    return res.status(201).json({
      ok: true,
      id: result.insertId,
      ata_documentos: atasSalvas,
      message: `Portaria ${numeroPortaria} registrada com sucesso (crédito em ${formatarDataCurtaBR(dataCreditoIso)} • liberada no ${trimestreEntrada}º Trimestre).`,
    });
  } catch (err) {
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        ok: false,
        message: `A Portaria ${numeroPortaria} já está cadastrada neste exercício.`,
      });
    }
    console.error("[FINANCEIRO][POST /pdaf/portarias]", err);
    return res.status(500).json({ ok: false, message: "Erro ao cadastrar portaria." });
  }
});

// 4) PUT /api/financeiro/pdaf/portarias/:id — Editar Portaria (com Ata opcional)
router.put("/pdaf/portarias/:id", parseOptionalMultipartAta, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  const body = req.body || {};
  const tipo = String(body.tipo || "ORDINARIO").toUpperCase().trim();
  const numeroPortaria = String(body.numero_portaria || "").trim().toUpperCase();
  const dataPortaria = normalizarDataIso(body.data_portaria, true);
  const ehReprogramado = parseBoolFlagForm(body.eh_reprogramado);
  const custeioCents = toCents(body.credito_custeio);
  const capitalCents = toCents(body.credito_capital);
  const checkAta = validarArquivosAtaPrioridade(req.files || []);
  if (!checkAta.ok) {
    return res.status(422).json({
      ok: false,
      code: "FORMATO_ATA_INVALIDO",
      message: checkAta.message,
    });
  }

  if (!TIPOS_PORTARIA_VALIDOS.has(tipo) || !numeroPortaria) {
    return res.status(400).json({ ok: false, message: "Informe número e tipo válidos da Portaria." });
  }
  if (custeioCents < 0 || capitalCents < 0 || custeioCents + capitalCents <= 0) {
    return res.status(400).json({ ok: false, message: "Informe um valor maior que zero em Crédito Custeio e/ou Capital." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      "SELECT id, exercicio, trimestre_entrada, numero_portaria FROM financeiro_pdaf_portarias WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Portaria não encontrada." });
    }
    if (
      String(atual.numero_portaria || "").startsWith("REC-PROPRIOS/") ||
      numeroPortaria.startsWith("REC-PROPRIOS/")
    ) {
      return res.status(400).json({
        ok: false,
        message:
          "A rubrica de Recursos Próprios é gerenciada exclusivamente pelo botão 'Recursos Próprios' na etapa '4. Espelho & Envio UNIAG'.",
      });
    }

    if (ehReprogramado) {
      if (Number(atual.exercicio) !== ANO_MARCO_ZERO_PDAF) {
        return res.status(400).json({
          ok: false,
          message: "O Saldo Reprogramado manual de 2024 pertence exclusivamente ao Marco Zero (Exercício 2025).",
        });
      }
      if (!dataPortaria || dataPortaria >= `${ANO_MARCO_ZERO_PDAF}-01-01`) {
        return res.status(400).json({
          ok: false,
          message: "Informe uma data de publicação anterior a 01/01/2025 para Portarias/Emendas do Saldo Reprogramado de 2024.",
        });
      }
    } else if (dataPortaria && dataPortaria < `${ANO_MARCO_ZERO_PDAF}-01-01` && Number(atual.exercicio) === ANO_MARCO_ZERO_PDAF) {
      return res.status(400).json({
        ok: false,
        message: "Portarias com data anterior a 2025 devem ser registradas em '0. Saldo Reprogramado 2024' (1º Trimestre/2025).",
      });
    }

    // Data do Crédito na Conta obrigatória + trimestre de entrada derivado automaticamente do crédito
    const valCredito = validarDataCreditoPortariaPdaf({
      dataPagamentoCredito: body.data_pagamento_credito,
      dataPortaria,
      ehReprogramado,
      exercicio: atual.exercicio,
    });
    if (!valCredito.ok) {
      return res.status(400).json({ ok: false, code: valCredito.code, message: valCredito.message });
    }
    const dataCreditoIso = valCredito.dataCreditoIso;
    const trimestreEntrada = valCredito.trimestreEntrada;

    // Auditoria retroativa: nenhuma despesa já vinculada pode ter sido paga antes do novo crédito em conta
    const [[conflitoDesp]] = await db.query(
      `SELECT id, compra, exercicio, trimestre, fornecedor,
              DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento
         FROM financeiro_pdaf_despesas
        WHERE escola_id = ? AND portaria_id = ? AND data_pagamento < ?
        ORDER BY data_pagamento ASC, id ASC
        LIMIT 1`,
      [escolaId, id, dataCreditoIso]
    );
    if (conflitoDesp) {
      return res.status(422).json({
        ok: false,
        code: "CREDITO_POSTERIOR_DESPESA_EXISTENTE",
        conflito: conflitoDesp,
        message: `Não é possível definir o crédito em conta em ${formatarDataCurtaBR(
          dataCreditoIso
        )}: a Compra ${conflitoDesp.compra} (${conflitoDesp.trimestre}º Tri/${conflitoDesp.exercicio} • ${
          conflitoDesp.fornecedor || "fornecedor"
        }) já foi paga com esta portaria em ${formatarDataCurtaBR(
          conflitoDesp.data_pagamento
        )}. Revise a data do crédito ou troque a portaria daquela compra.`,
      });
    }

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, atual.exercicio, Math.min(atual.trimestre_entrada, trimestreEntrada));
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível alterar valores de uma Portaria vinculada a trimestre já enviado/validado na UNIAG.",
      });
    }

    const tituloPortaria =
      String(body.titulo_portaria || "").trim() ||
      montarTituloPadraoPortaria(numeroPortaria, dataPortaria);

    await db.query(
      `UPDATE financeiro_pdaf_portarias
          SET tipo = ?, numero_portaria = ?, titulo_portaria = ?,
              data_portaria = ?, eh_reprogramado = ?, trimestre_entrada = ?,
              credito_custeio = ?, credito_capital = ?,
              deputado = ?, processo_sei_liberacao = ?,
              data_pagamento_credito = ?, destinacao_oficio = ?, observacoes = ?
        WHERE id = ? AND escola_id = ?`,
      [
        tipo,
        numeroPortaria,
        tituloPortaria,
        dataPortaria,
        ehReprogramado,
        trimestreEntrada,
        centsToDecimal(custeioCents),
        centsToDecimal(capitalCents),
        body.deputado ? String(body.deputado).trim() : null,
        body.processo_sei_liberacao ? String(body.processo_sei_liberacao).trim() : null,
        dataCreditoIso,
        body.destinacao_oficio ? String(body.destinacao_oficio).trim() : null,
        body.observacoes ? String(body.observacoes).trim() : null,
        id,
        escolaId,
      ]
    );

    // Remoção explícita de arquivos antigos da Ata marcados pelo usuário no modal
    let idsRemoverAta = [];
    if (body.remover_ata_ids) {
      try {
        const parsedIds =
          typeof body.remover_ata_ids === "string" &&
          body.remover_ata_ids.trim().startsWith("[")
            ? JSON.parse(body.remover_ata_ids)
            : Array.isArray(body.remover_ata_ids)
            ? body.remover_ata_ids
            : String(body.remover_ata_ids).split(",");
        idsRemoverAta = parsedIds
          .map((n) => Number(String(n).trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
      } catch {
        idsRemoverAta = [];
      }
    }

    if (idsRemoverAta.length > 0) {
      const ph = idsRemoverAta.map(() => "?").join(", ");
      const [docsRemover] = await db.query(
        `SELECT id, storage_provider, storage_key
           FROM financeiro_pdaf_documentos
          WHERE escola_id = ?
            AND portaria_id = ?
            AND tipo_doc = 'ATA_PRIORIDADE'
            AND id IN (${ph})`,
        [escolaId, id, ...idsRemoverAta]
      );
      if ((docsRemover || []).length > 0) {
        await db.query(
          `DELETE FROM financeiro_pdaf_documentos
            WHERE escola_id = ?
              AND portaria_id = ?
              AND tipo_doc = 'ATA_PRIORIDADE'
              AND id IN (${ph})`,
          [escolaId, id, ...idsRemoverAta]
        );
        for (const dr of docsRemover) {
          try {
            const [[usoRest]] = await db.query(
              "SELECT COUNT(*) AS total FROM financeiro_pdaf_documentos WHERE storage_key = ?",
              [dr.storage_key]
            );
            if (Number(usoRest?.total || 0) === 0) {
              await removerArquivoPdafStorage(dr);
            }
          } catch {
            // best-effort cleanup
          }
        }
      }
    }

    if (checkAta.validados.length > 0) {
      const [[contAtaAtual]] = await db.query(
        `SELECT COUNT(*) AS qtd
           FROM financeiro_pdaf_documentos
          WHERE escola_id = ? AND portaria_id = ? AND tipo_doc = 'ATA_PRIORIDADE'`,
        [escolaId, id]
      );
      const tipoAtaPut =
        body.tipo_ata
          ? String(body.tipo_ata).toUpperCase().trim()
          : Number(contAtaAtual?.qtd || 0) > 0
          ? "SALDO_REMANESCENTE"
          : "INICIAL";

      await salvarAnexosAtaPortaria({
        db,
        escolaId,
        portariaId: id,
        exercicio: Number(atual.exercicio),
        trimestre: trimestreEntrada,
        validados: checkAta.validados,
        tipoAta: tipoAtaPut,
        descricaoAta: body.descricao_ata || null,
        usuario: getUsuarioLabel(req),
      });
    }

    return res.json({ ok: true, message: "Portaria atualizada com sucesso." });
  } catch (err) {
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ ok: false, message: `Já existe outra portaria com o número ${numeroPortaria}.` });
    }
    console.error("[FINANCEIRO][PUT /pdaf/portarias/:id]", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar portaria." });
  }
});

// 5) DELETE /api/financeiro/pdaf/portarias/:id — Excluir Portaria (apenas sem despesas vinculadas)
router.delete("/pdaf/portarias/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[port]] = await db.query(
      "SELECT id, exercicio, trimestre_entrada, numero_portaria FROM financeiro_pdaf_portarias WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!port) {
      return res.status(404).json({ ok: false, message: "Portaria não encontrada." });
    }

    const [[uso]] = await db.query(
      "SELECT COUNT(*) AS qtd FROM financeiro_pdaf_despesas WHERE escola_id = ? AND portaria_id = ?",
      [escolaId, id]
    );
    if (Number(uso?.qtd || 0) > 0) {
      return res.status(409).json({
        ok: false,
        message: `A Portaria ${port.numero_portaria} possui ${uso.qtd} despesa(s) vinculada(s). Remova ou altere as despesas antes de excluí-la.`,
      });
    }

    const [[usoRp]] = await db.query(
      "SELECT COUNT(*) AS qtd FROM financeiro_pdaf_recursos_proprios WHERE escola_id = ? AND portaria_id = ?",
      [escolaId, id]
    );
    if (Number(usoRp?.qtd || 0) > 0) {
      return res.status(409).json({
        ok: false,
        message: `A Portaria ${port.numero_portaria} possui ${usoRp.qtd} ressarcimento(s) de Recursos Próprios vinculado(s). Remova-os na etapa '4. Espelho & Envio UNIAG' antes de excluí-la.`,
      });
    }

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, port.exercicio, port.trimestre_entrada);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível excluir portaria de trimestre enviado ou validado pela UNIAG.",
      });
    }

    const [atasVinculadas] = await db.query(
      `SELECT id, storage_provider, storage_key
         FROM financeiro_pdaf_documentos
        WHERE escola_id = ? AND portaria_id = ? AND tipo_doc = 'ATA_PRIORIDADE'`,
      [escolaId, id]
    );
    if ((atasVinculadas || []).length > 0) {
      await db.query(
        "DELETE FROM financeiro_pdaf_documentos WHERE escola_id = ? AND portaria_id = ? AND tipo_doc = 'ATA_PRIORIDADE'",
        [escolaId, id]
      );
      for (const dr of atasVinculadas) {
        try {
          const [[usoRest]] = await db.query(
            "SELECT COUNT(*) AS total FROM financeiro_pdaf_documentos WHERE storage_key = ?",
            [dr.storage_key]
          );
          if (Number(usoRest?.total || 0) === 0) {
            await removerArquivoPdafStorage(dr);
          }
        } catch {
          // ignore
        }
      }
    }

    await db.query("DELETE FROM financeiro_pdaf_portarias WHERE id = ? AND escola_id = ?", [id, escolaId]);
    return res.json({ ok: true, message: "Portaria removida com sucesso." });
  } catch (err) {
    console.error("[FINANCEIRO][DELETE /pdaf/portarias/:id]", err);
    return res.status(500).json({ ok: false, message: "Erro ao remover portaria." });
  }
});

// 5.1) POST /api/financeiro/pdaf/portarias/:id/ata — Anexar Ata de Prioridades diretamente a uma Portaria existente
router.post("/pdaf/portarias/:id/ata", parseOptionalMultipartAta, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  const arquivos = Array.isArray(req.files) ? req.files : [];
  if (arquivos.length === 0) {
    return res.status(400).json({
      ok: false,
      message: "Selecione ao menos um arquivo (PDF ou Imagem) da Ata de Prioridades.",
    });
  }

  const checkAta = validarArquivosAtaPrioridade(arquivos);
  if (!checkAta.ok) {
    return res.status(422).json({
      ok: false,
      code: "FORMATO_ATA_INVALIDO",
      message: checkAta.message,
    });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[port]] = await db.query(
      "SELECT id, exercicio, trimestre_entrada, numero_portaria FROM financeiro_pdaf_portarias WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!port) {
      return res.status(404).json({ ok: false, message: "Portaria não encontrada." });
    }

    const anoContexto = req.body?.exercicio_contexto
      ? parseExercicio(req.body.exercicio_contexto)
      : Number(port.exercicio);
    const triContexto = [1, 2, 3, 4].includes(Number(req.body?.trimestre_contexto))
      ? Number(req.body.trimestre_contexto)
      : Number(port.trimestre_entrada || 1);

    const statusBloq = await verificarTrimestreBloqueado(
      db,
      escolaId,
      anoContexto,
      triContexto
    );
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: `Não é possível anexar Ata enquanto o ${triContexto}º Trimestre/${anoContexto} estiver bloqueado (${statusBloq}).`,
      });
    }

    const [[contAtasExistentes]] = await db.query(
      `SELECT COUNT(*) AS qtd
         FROM financeiro_pdaf_documentos
        WHERE escola_id = ? AND portaria_id = ? AND tipo_doc = 'ATA_PRIORIDADE'`,
      [escolaId, id]
    );
    const jaPossuiAta = Number(contAtasExistentes?.qtd || 0) > 0;
    const tipoAtaSolicitado = req.body?.tipo_ata
      ? String(req.body.tipo_ata).toUpperCase().trim()
      : jaPossuiAta
      ? "SALDO_REMANESCENTE"
      : "INICIAL";
    const tipoAtaEfetivo =
      tipoAtaSolicitado === "SALDO_REMANESCENTE"
        ? "SALDO_REMANESCENTE"
        : "INICIAL";

    // Se for a 1ª Ata ("INICIAL") e o trimestre de origem da portaria estiver aberto,
    // vincula ao trimestre de entrada da portaria (visível desde o 1º trimestre dela).
    // Se for Ata de Saldo Remanescente (ou se o trimestre de origem já estiver fechado na UNIAG),
    // vincula ao trimestre atual aberto (anoContexto / triContexto), sem violar o bloqueio passado!
    let anoGravacaoAta = anoContexto;
    let triGravacaoAta = triContexto;
    if (!jaPossuiAta && tipoAtaEfetivo === "INICIAL") {
      const bloqOrigem = await verificarTrimestreBloqueado(
        db,
        escolaId,
        Number(port.exercicio),
        Number(port.trimestre_entrada || 1)
      );
      if (!bloqOrigem) {
        anoGravacaoAta = Number(port.exercicio);
        triGravacaoAta = Number(port.trimestre_entrada || 1);
      }
    }

    const inseridos = await salvarAnexosAtaPortaria({
      db,
      escolaId,
      portariaId: id,
      exercicio: anoGravacaoAta,
      trimestre: triGravacaoAta,
      validados: checkAta.validados,
      tipoAta: tipoAtaEfetivo,
      descricaoAta: req.body?.descricao_ata || null,
      usuario: getUsuarioLabel(req),
    });

    return res.status(201).json({
      ok: true,
      portaria_id: id,
      ata_documentos: inseridos,
      message:
        tipoAtaEfetivo === "SALDO_REMANESCENTE"
          ? `Nova Ata (Saldo Remanescente) vinculada à Portaria ${port.numero_portaria} no ${triGravacaoAta}º Trimestre/${anoGravacaoAta}.`
          : `Ata de Prioridades vinculada com sucesso à Portaria ${port.numero_portaria}.`,
    });
  } catch (err) {
    console.error("[FINANCEIRO][POST /pdaf/portarias/:id/ata]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao salvar a Ata de Prioridades da Portaria.",
    });
  }
});

// 6) PUT /api/financeiro/pdaf/rendimentos — Salvar Rendimentos Mensais / Saldo Reprogramado
// body: { exercicio: 2026, itens: [{ mes: 0, valor: 24814.84 }, { mes: 4, valor: 2657.58 }, ...] }
router.put("/pdaf/rendimentos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const exercicio = parseExercicio(req.body?.exercicio);
  const itens = Array.isArray(req.body?.itens) ? req.body.itens : [];
  if (itens.length === 0) {
    return res.status(400).json({ ok: false, message: "Informe os valores de rendimentos a salvar." });
  }

  try {
    await ensureFinanceiroTables(db);
    const usuario = getUsuarioLabel(req);

    for (const item of itens) {
      const mes = Number(item?.mes);
      if (!Number.isInteger(mes) || mes < 0 || mes > 12) continue;
      if (mes === 0 && exercicio !== ANO_MARCO_ZERO_PDAF) {
        return res.status(400).json({
          ok: false,
          message: "O lançamento manual de Saldo de Rendimento Reprogramado (2024) é exclusivo do Exercício 2025 (1º Trimestre). Nos anos seguintes o saldo anterior é transportado automaticamente.",
        });
      }
      const triAlvo = mes === 0 ? 1 : Math.ceil(mes / 3);
      const statusBloq = await verificarTrimestreBloqueado(db, escolaId, exercicio, triAlvo);
      if (statusBloq) {
        return res.status(409).json({
          ok: false,
          message: `Os rendimentos do ${triAlvo}º Trimestre estão bloqueados porque o trimestre está ${statusBloq}.`,
        });
      }
    }

    for (const item of itens) {
      const mes = Number(item?.mes);
      if (!Number.isInteger(mes) || mes < 0 || mes > 12) continue;

      if (mes === 0) {
        const informouSeparado =
          item?.valor_custeio !== undefined || item?.valor_capital !== undefined;
        const natFallback =
          String(item?.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
            ? "CAPITAL"
            : "CUSTEIO";
        const cust0Cents = informouSeparado
          ? Math.max(0, toCents(item?.valor_custeio))
          : natFallback === "CAPITAL"
          ? 0
          : Math.max(0, toCents(item?.valor));
        const cap0Cents = informouSeparado
          ? Math.max(0, toCents(item?.valor_capital))
          : natFallback === "CAPITAL"
          ? Math.max(0, toCents(item?.valor))
          : 0;
        const soma0Cents = cust0Cents + cap0Cents;
        const nat0 = cap0Cents > 0 && cust0Cents === 0 ? "CAPITAL" : "CUSTEIO";

        await db.query(
          `INSERT INTO financeiro_pdaf_rendimentos (
             escola_id, exercicio, mes, valor, natureza, valor_custeio, valor_capital, atualizado_por
           ) VALUES (?, ?, 0, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             valor = VALUES(valor),
             natureza = VALUES(natureza),
             valor_custeio = VALUES(valor_custeio),
             valor_capital = VALUES(valor_capital),
             atualizado_por = VALUES(atualizado_por)`,
          [
            escolaId,
            exercicio,
            centsToDecimal(soma0Cents),
            nat0,
            centsToDecimal(cust0Cents),
            centsToDecimal(cap0Cents),
            usuario,
          ]
        );
        continue;
      }

      const valCents = Math.max(0, toCents(item?.valor));
      const natLimpa =
        String(item?.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
          ? "CAPITAL"
          : "CUSTEIO";
      await db.query(
        `INSERT INTO financeiro_pdaf_rendimentos (escola_id, exercicio, mes, valor, natureza, atualizado_por)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           valor = VALUES(valor),
           natureza = VALUES(natureza),
           atualizado_por = VALUES(atualizado_por)`,
        [escolaId, exercicio, mes, centsToDecimal(valCents), natLimpa, usuario]
      );
    }

    return res.json({ ok: true, message: "Rendimentos registrados com sucesso." });
  } catch (err) {
    console.error("[FINANCEIRO][PUT /pdaf/rendimentos]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar rendimentos." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// UPLOAD E EXTRAÇÃO AUTOMÁTICA DE EXTRATOS MENSAIS DE RENDIMENTOS (PDF BRB PDAF)
// - Aceita 1, 2 ou 3 PDFs do trimestre (ou mais) de uma só vez.
// - Identifica automaticamente Mês, Exercício, Trimestre e CARGA RENTABILIDADE.
// - Persiste cada PDF no storage seguro (S3/Local) vinculado ao respectivo mês
//   e preenche financeiro_pdaf_rendimentos preservando a escolha Custeio/Capital.
// ══════════════════════════════════════════════════════════════════════════════
const uploadExtratosRendimentos = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB por arquivo PDF
    files: 12,
  },
});

router.post(
  "/pdaf/rendimentos/extratos",
  (req, res, next) => {
    uploadExtratosRendimentos.array("extratos", 12)(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        const msg =
          err.code === "LIMIT_FILE_SIZE"
            ? "Um dos arquivos PDF excede o limite máximo de 15 MB."
            : err.code === "LIMIT_FILE_COUNT"
            ? "Selecione no máximo 12 arquivos PDF por envio."
            : `Falha no envio dos extratos: ${err.message}`;
        return res.status(400).json({ ok: false, message: msg });
      }
      return res.status(400).json({
        ok: false,
        message: err?.message || "Erro ao processar o upload dos extratos em PDF.",
      });
    });
  },
  async (req, res) => {
    const db = req.db || pool;
    const escolaId = getEscolaId(req);
    if (!escolaId) {
      return res.status(400).json({ ok: false, message: "Escola não identificada." });
    }

    const arquivos = Array.isArray(req.files) ? req.files : [];
    if (arquivos.length === 0) {
      return res.status(400).json({
        ok: false,
        message: "Selecione ao menos um extrato mensal em PDF para importar.",
      });
    }

    const exercicioCtx = req.body?.exercicio ? parseExercicio(req.body.exercicio) : null;
    const trimestreCtx = [1, 2, 3, 4].includes(Number(req.body?.trimestre))
      ? Number(req.body.trimestre)
      : null;

    const novosArquivosStorage = [];

    try {
      await ensureFinanceiroTables(db);
      const usuario = getUsuarioLabel(req);

      // 1) Validação estrita de formato PDF + extração determinística de cada arquivo
      const lotesExtraidos = [];
      const competenciasNoEnvio = new Map(); // "YYYY_MM" -> nomeArquivo

      for (const file of arquivos) {
        const metaMime = resolverMimeEExtensaoPdaf(file);
        const nomeOriginal = metaMime.nomeOriginal || String(file.originalname || "extrato.pdf").trim();

        if (!metaMime.ok || metaMime.mimeType !== "application/pdf") {
          return res.status(422).json({
            ok: false,
            code: "APENAS_PDF_EXTRATO",
            message: `O arquivo "${nomeOriginal}" não é um PDF válido. Envie exclusivamente o extrato oficial em PDF (.pdf) exportado do portal BRB PDAF.`,
          });
        }

        const extraido = await extrairRendimentoExtratoPdfBuffer(
          file.buffer,
          nomeOriginal
        );
        if (!extraido.ok || !Array.isArray(extraido.meses) || extraido.meses.length === 0) {
          return res.status(422).json({
            ok: false,
            code: extraido.code || "FALHA_LEITURA_EXTRATO",
            message:
              extraido.message ||
              `Não foi possível identificar o mês e os lançamentos do extrato "${nomeOriginal}".`,
          });
        }

        for (const m of extraido.meses) {
          if (Number(m.ano) < ANO_MARCO_ZERO_PDAF) {
            return res.status(422).json({
              ok: false,
              code: "EXTRATO_ANTERIOR_MARCO_ZERO",
              message: `O extrato "${nomeOriginal}" refere-se a ${m.label} (anterior ao Marco Zero de ${ANO_MARCO_ZERO_PDAF}). Saldos oriundos de 2024 devem ser informados na aba "0. Saldo Reprogramado 2024".`,
            });
          }
          const chaveComp = `${m.ano}_${String(m.mes).padStart(2, "0")}`;
          if (competenciasNoEnvio.has(chaveComp)) {
            const arqAnterior = competenciasNoEnvio.get(chaveComp);
            return res.status(422).json({
              ok: false,
              code: "EXTRATO_MES_DUPLICADO_NO_ENVIO",
              message: `Foram selecionados dois arquivos referentes ao mesmo mês (${m.label}): "${arqAnterior}" e "${nomeOriginal}". Envie apenas um extrato em PDF para cada mês.`,
            });
          }
          competenciasNoEnvio.set(chaveComp, nomeOriginal);
        }

        lotesExtraidos.push({
          file,
          nomeOriginal,
          sha256: extraido.sha256,
          paginas: extraido.paginas,
          meses: extraido.meses,
        });
      }

      // 2) Verifica bloqueio de edição (próprio ou em cascata) em todos os trimestres tocados
      const trimestresChecados = new Set();
      for (const lote of lotesExtraidos) {
        for (const m of lote.meses) {
          const chaveTri = `${m.ano}_${m.trimestre}`;
          if (trimestresChecados.has(chaveTri)) continue;
          trimestresChecados.add(chaveTri);

          const statusBloq = await verificarTrimestreBloqueado(
            db,
            escolaId,
            m.ano,
            m.trimestre
          );
          if (statusBloq) {
            return res.status(409).json({
              ok: false,
              code: "TRIMESTRE_BLOQUEADO",
              message: `Não é possível registrar o extrato de ${m.label} porque o ${m.trimestre}º Trimestre/${m.ano} está bloqueado (${statusBloq}).`,
            });
          }
        }
      }

      // 3) Persiste os PDFs no Storage privado (DigitalOcean Spaces S3 / Local)
      for (const lote of lotesExtraidos) {
        const mRef = lote.meses[0];
        const salvo = await salvarArquivoPdafStorage({
          buffer: lote.file.buffer,
          mimeType: "application/pdf",
          originalName: lote.nomeOriginal,
          escolaId,
          exercicio: mRef.ano,
          trimestre: mRef.trimestre,
          tipoDoc: "EXTRATO_RENDIMENTO",
        });
        lote.storageInfo = salvo;
        novosArquivosStorage.push({
          storage_provider: salvo.storageProvider,
          storage_key: salvo.storageKey,
        });
      }

      // 4) Gravação no banco: preserva natureza existente (Custeio/Capital), atualiza valor
      //    e substitui eventual extrato anterior do mesmo mês
      const docsAntigosParaLimpar = [];
      const importados = [];

      for (const lote of lotesExtraidos) {
        for (const m of lote.meses) {
          const [[rendAtual]] = await db.query(
            `SELECT natureza
               FROM financeiro_pdaf_rendimentos
              WHERE escola_id = ? AND exercicio = ? AND mes = ?
              LIMIT 1`,
            [escolaId, m.ano, m.mes]
          );
          const naturezaPreservada =
            String(rendAtual?.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
              ? "CAPITAL"
              : "CUSTEIO";

          await db.query(
            `INSERT INTO financeiro_pdaf_rendimentos (
               escola_id, exercicio, mes, valor, natureza, atualizado_por
             ) VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               valor = VALUES(valor),
               natureza = VALUES(natureza),
               atualizado_por = VALUES(atualizado_por)`,
            [
              escolaId,
              m.ano,
              m.mes,
              centsToDecimal(m.valorCents),
              naturezaPreservada,
              usuario,
            ]
          );

          const [antigosMes] = await db.query(
            `SELECT id, storage_provider, storage_key
               FROM financeiro_pdaf_documentos
              WHERE escola_id = ?
                AND exercicio = ?
                AND tipo_doc = 'EXTRATO_RENDIMENTO'
                AND rendimento_mes = ?`,
            [escolaId, m.ano, m.mes]
          );
          if ((antigosMes || []).length > 0) {
            await db.query(
              `DELETE FROM financeiro_pdaf_documentos
                WHERE escola_id = ?
                  AND exercicio = ?
                  AND tipo_doc = 'EXTRATO_RENDIMENTO'
                  AND rendimento_mes = ?`,
              [escolaId, m.ano, m.mes]
            );
            docsAntigosParaLimpar.push(...antigosMes);
          }

          const metadadosJson = JSON.stringify({
            origem: "EXTRATO_BRB_PDAF",
            ano: m.ano,
            mes: m.mes,
            trimestre: m.trimestre,
            label: m.label,
            valor: m.valor,
            qtd_lancamentos: m.qtdLancamentosRentabilidade,
            data_credito_iso: m.dataCreditoIso,
            lancamentos: m.lancamentosRentabilidade,
            paginas: lote.paginas,
          });

          const [insDoc] = await db.query(
            `INSERT INTO financeiro_pdaf_documentos (
               escola_id, exercicio, trimestre, tipo_doc, rendimento_mes,
               nome_original, mime_type, tamanho_bytes, sha256_hash,
               storage_provider, storage_key, metadados_extracao_json, criado_por
             ) VALUES (?, ?, ?, 'EXTRATO_RENDIMENTO', ?, ?, 'application/pdf', ?, ?, ?, ?, ?, ?)`,
            [
              escolaId,
              m.ano,
              m.trimestre,
              m.mes,
              lote.nomeOriginal.slice(0, 255),
              lote.storageInfo.tamanhoBytes,
              lote.sha256,
              lote.storageInfo.storageProvider,
              lote.storageInfo.storageKey,
              metadadosJson,
              usuario,
            ]
          );

          const foraTrimestreSelecionado =
            (exercicioCtx !== null && Number(m.ano) !== Number(exercicioCtx)) ||
            (trimestreCtx !== null && Number(m.trimestre) !== Number(trimestreCtx));

          importados.push({
            documento_id: Number(insDoc.insertId),
            nome_arquivo: lote.nomeOriginal,
            ano: m.ano,
            mes: m.mes,
            mes_nome: m.mes_nome,
            trimestre: m.trimestre,
            label: m.label,
            valor: m.valor,
            natureza: naturezaPreservada,
            qtd_lancamentos: m.qtdLancamentosRentabilidade,
            data_credito_iso: m.dataCreditoIso,
            fora_trimestre_selecionado: foraTrimestreSelecionado,
          });
        }
      }

      // 5) Limpeza segura de arquivos antigos substituídos (apenas se storage_key não for compartilhada)
      for (const ant of docsAntigosParaLimpar) {
        try {
          const [[usoRestante]] = await db.query(
            "SELECT COUNT(*) AS total FROM financeiro_pdaf_documentos WHERE storage_key = ?",
            [ant.storage_key]
          );
          if (Number(usoRestante?.total || 0) === 0) {
            await removerArquivoPdafStorage(ant);
          }
        } catch {
          // Best-effort cleanup
        }
      }

      importados.sort((a, b) => a.ano - b.ano || a.mes - b.mes);

      return res.json({
        ok: true,
        total_arquivos: arquivos.length,
        total_meses: importados.length,
        importados,
        message:
          importados.length === 1
            ? `Extrato de ${importados[0].label} importado e preenchido automaticamente.`
            : `${importados.length} extratos mensais importados e preenchidos automaticamente.`,
      });
    } catch (err) {
      for (const arqNovo of novosArquivosStorage) {
        try {
          await removerArquivoPdafStorage(arqNovo);
        } catch {
          // ignore rollback error
        }
      }
      console.error("[FINANCEIRO][POST /pdaf/rendimentos/extratos]", err);
      return res.status(500).json({
        ok: false,
        message:
          err?.message ||
          "Erro inesperado ao importar e processar os extratos mensais de rendimentos.",
      });
    }
  }
);

const LABEL_TIPO_DOC = Object.freeze({
  OS_ORCAMENTOS: "Ordem de Serviço / Orçamentos",
  NOTA_FISCAL: "Nota Fiscal",
  COMPROVANTE: "Comprovante de Pagamento",
  EXTRATO_RENDIMENTO: "Extrato Mensal de Rendimentos",
  ATA_PRIORIDADE: "Ata de Prioridades da Portaria",
});

/**
 * Hidrata preguiçosamente sha256_hash e identificador_doc para documentos gravados antes da migração
 */
async function hidratarHashesDocumentosLegados(db, escolaId, cnpjEscola = "") {
  try {
    const [pendentes] = await db.query(
      `SELECT id, tipo_doc, nome_original, mime_type, storage_provider, storage_key
         FROM financeiro_pdaf_documentos
        WHERE escola_id = ?
          AND sha256_hash IS NULL
          AND tipo_doc NOT IN ('EXTRATO_RENDIMENTO', 'ATA_PRIORIDADE')
        ORDER BY id DESC
        LIMIT 30`,
      [escolaId]
    );
    for (const doc of pendentes || []) {
      try {
        const buf = await lerBufferDocumentoPdaf(doc);
        const sig = await extrairAssinaturaAntiDuplicidadeArquivo({
          buffer: buf,
          originalname: doc.nome_original,
          mimetype: doc.mime_type,
          tipoDoc: doc.tipo_doc,
          cnpjEscola,
        });
        if (sig.sha256) {
          await db.query(
            `UPDATE financeiro_pdaf_documentos
                SET sha256_hash = ?, identificador_doc = COALESCE(identificador_doc, ?)
              WHERE id = ? AND escola_id = ?`,
            [sig.sha256, sig.identificador_doc, doc.id, escolaId]
          );
        }
      } catch {
        // Ignora falha pontual de leitura em arquivo legado
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Verifica duplicidade binária (SHA-256) e semântica (Nº OS, CNPJ+NF, Recibo/TID)
 * contra todos os lançamentos da escola, impedindo duplicar qualquer um dos 3 arquivos.
 */
async function verificarDuplicidadesDossieEscola({
  db,
  escolaId,
  filesObj = null,
  camposExtraidos = null,
  ignorarDespesaId = null,
  ignorarGrupoRateioUid = null,
  ignorarRecursoProprioId = null,
}) {
  const [[uexRow]] = await db.query(
    "SELECT cnpj FROM financeiro_uex_config WHERE escola_id = ? LIMIT 1",
    [escolaId]
  );
  const cnpjEscola = uexRow?.cnpj || "";

  await hidratarHashesDocumentosLegados(db, escolaId, cnpjEscola);

  const [
    [despesasExistentes],
    [docsExistentes],
    [prestRows],
    [recursosPropriosExistentes],
  ] = await Promise.all([
    db.query(
      `SELECT id, exercicio, trimestre, compra,
              DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
              documento_fiscal, ordem_servico_orcamentos, fornecedor, cnpj_cpf,
              descricao_geral, valor_custeio, valor_capital, grupo_rateio_uid
         FROM financeiro_pdaf_despesas
        WHERE escola_id = ?
        ORDER BY exercicio DESC, trimestre DESC, id ASC`,
      [escolaId]
    ),
    db.query(
      `SELECT id, exercicio, trimestre, despesa_id, grupo_rateio_uid, recurso_proprio_id,
              tipo_doc, nome_original, sha256_hash, identificador_doc
         FROM financeiro_pdaf_documentos
        WHERE escola_id = ?
          AND tipo_doc NOT IN ('EXTRATO_RENDIMENTO', 'ATA_PRIORIDADE')`,
      [escolaId]
    ),
    db.query(
      `SELECT exercicio, trimestre, status
         FROM financeiro_pdaf_prestacoes
        WHERE escola_id = ?`,
      [escolaId]
    ),
    db.query(
      `SELECT id, exercicio, trimestre,
              DATE_FORMAT(data_deposito, '%Y-%m-%d') AS data_deposito,
              natureza, valor, motivo
         FROM financeiro_pdaf_recursos_proprios
        WHERE escola_id = ?`,
      [escolaId]
    ),
  ]);

  const statusPrestMap = new Map();
  for (const pr of prestRows || []) {
    statusPrestMap.set(`${pr.exercicio}_${pr.trimestre}`, String(pr.status || ""));
  }

  const despesaPorId = new Map();
  const despesaPorGrupoUid = new Map();
  const somaValorPorGrupoUid = new Map();

  for (const d of despesasExistentes || []) {
    const valLinha = Number(d.valor_custeio || 0) + Number(d.valor_capital || 0);
    despesaPorId.set(Number(d.id), d);
    if (d.grupo_rateio_uid) {
      if (!despesaPorGrupoUid.has(d.grupo_rateio_uid)) {
        despesaPorGrupoUid.set(d.grupo_rateio_uid, d);
      }
      somaValorPorGrupoUid.set(
        d.grupo_rateio_uid,
        (somaValorPorGrupoUid.get(d.grupo_rateio_uid) || 0) + valLinha
      );
    }
  }

  const rpPorId = new Map();
  for (const rp of recursosPropriosExistentes || []) {
    rpPorId.set(Number(rp.id), rp);
  }

  const montarVinculoRp = (rp) => {
    if (!rp) return null;
    const tri = parseTrimestre(rp.trimestre, rp.data_deposito);
    const st = statusPrestMap.get(`${rp.exercicio}_${tri}`) || "EM_ELABORACAO";
    return {
      recurso_proprio_id: Number(rp.id),
      despesa_id: null,
      exercicio: Number(rp.exercicio),
      trimestre: tri,
      compra: "Rec. Próprios",
      data_pagamento: rp.data_deposito || null,
      fornecedor: "Recursos Próprios (Ressarcimento)",
      descricao_geral: rp.motivo || "",
      valor_total: Number(rp.valor || 0),
      status_trimestre: st,
      bloqueado_edicao: STATUS_BLOQUEADOS_ESCOLA.has(st),
    };
  };

  let grupoIgnoradoEfetivo = ignorarGrupoRateioUid || null;
  if (!grupoIgnoradoEfetivo && ignorarDespesaId) {
    const despAtual = despesaPorId.get(Number(ignorarDespesaId));
    if (despAtual?.grupo_rateio_uid) {
      grupoIgnoradoEfetivo = despAtual.grupo_rateio_uid;
    }
  }

  const ehMesmoLancamento = (despAlvo) => {
    if (!despAlvo) return false;
    if (ignorarDespesaId && Number(despAlvo.id) === Number(ignorarDespesaId)) {
      return true;
    }
    if (
      grupoIgnoradoEfetivo &&
      despAlvo.grupo_rateio_uid &&
      despAlvo.grupo_rateio_uid === grupoIgnoradoEfetivo
    ) {
      return true;
    }
    return false;
  };

  const montarVinculo = (desp) => {
    if (!desp) return null;
    const tri = parseTrimestre(desp.trimestre, desp.data_pagamento);
    const st = statusPrestMap.get(`${desp.exercicio}_${tri}`) || "EM_ELABORACAO";
    const valorTotal = desp.grupo_rateio_uid
      ? Number((somaValorPorGrupoUid.get(desp.grupo_rateio_uid) || 0).toFixed(2))
      : Number(
          (Number(desp.valor_custeio || 0) + Number(desp.valor_capital || 0)).toFixed(2)
        );
    return {
      despesa_id: Number(desp.id),
      exercicio: Number(desp.exercicio),
      trimestre: tri,
      compra: desp.compra || "",
      data_pagamento: desp.data_pagamento || null,
      fornecedor: desp.fornecedor || "",
      cnpj_cpf: desp.cnpj_cpf || "",
      documento_fiscal: desp.documento_fiscal || "",
      ordem_servico_orcamentos: desp.ordem_servico_orcamentos || "",
      descricao_geral: desp.descricao_geral || "",
      valor_total: valorTotal,
      status_trimestre: st,
      bloqueado_edicao: STATUS_BLOQUEADOS_ESCOLA.has(st),
    };
  };

  const duplicidades = [];
  const chavesConflitoRegistradas = new Set();

  const registrarConflito = (item) => {
    const k = `${item.tipo_doc}|${item.vinculo?.despesa_id || 0}|${item.vinculo?.recurso_proprio_id || 0}|${item.nome_arquivo || ""}`;
    if (chavesConflitoRegistradas.has(k)) return;
    chavesConflitoRegistradas.add(k);
    duplicidades.push(item);
  };

  // 1) Verificação arquivo a arquivo (SHA-256 exato + Identificadores Fiscais/Bancários)
  const lotes = [
    { tipo: "OS_ORCAMENTOS", lista: filesObj?.os_files || [] },
    { tipo: "NOTA_FISCAL", lista: filesObj?.nf_files || [] },
    { tipo: "COMPROVANTE", lista: filesObj?.cp_files || [] },
  ];

  const assinaturasCalculadas = new Map(); // fileRef -> sig

  for (const lote of lotes) {
    for (const f of lote.lista) {
      const sig = await extrairAssinaturaAntiDuplicidadeArquivo({
        buffer: f.buffer,
        originalname: f.originalname,
        mimetype: f.mimetype,
        tipoDoc: lote.tipo,
        cnpjEscola,
      });
      assinaturasCalculadas.set(f, sig);

      // 1A) Compara contra documentos já arquivados na tabela financeiro_pdaf_documentos
      for (const docEx of docsExistentes || []) {
        const rpDono =
          docEx.recurso_proprio_id && rpPorId.get(Number(docEx.recurso_proprio_id))
            ? rpPorId.get(Number(docEx.recurso_proprio_id))
            : null;
        const despDona =
          (docEx.despesa_id && despesaPorId.get(Number(docEx.despesa_id))) ||
          (docEx.grupo_rateio_uid && despesaPorGrupoUid.get(docEx.grupo_rateio_uid)) ||
          null;
        if (!despDona && !rpDono) continue;

        const mesmoLanc = rpDono
          ? Boolean(
              ignorarRecursoProprioId &&
                Number(rpDono.id) === Number(ignorarRecursoProprioId)
            )
          : ehMesmoLancamento(despDona);
        const mesmoHash =
          Boolean(sig.sha256) &&
          Boolean(docEx.sha256_hash) &&
          sig.sha256 === docEx.sha256_hash;
        const mesmoIdSemantico =
          !mesmoLanc &&
          Boolean(docEx.identificador_doc) &&
          sig.chaves_busca.includes(docEx.identificador_doc);

        if (mesmoHash || mesmoIdSemantico) {
          registrarConflito({
            tipo_doc: lote.tipo,
            tipo_label: LABEL_TIPO_DOC[lote.tipo] || "Documento",
            nome_arquivo: sig.nome_original,
            resumo_documento: sig.resumo_legivel,
            mesmo_lancamento: mesmoLanc,
            motivo: mesmoLanc
              ? `Este exato arquivo ("${sig.nome_original}") já está anexado neste mesmo registro.`
              : rpDono
              ? `${LABEL_TIPO_DOC[lote.tipo]} (${sig.resumo_legivel}) já consta vinculado a um ressarcimento de Recursos Próprios (${rpDono.trimestre}º Tri/${rpDono.exercicio}).`
              : `${LABEL_TIPO_DOC[lote.tipo]} (${sig.resumo_legivel}) já consta vinculado a outro lançamento.`,
            vinculo: rpDono ? montarVinculoRp(rpDono) : montarVinculo(despDona),
          });
          break;
        }
      }

      // 1B) Compara chaves extraídas do arquivo (ex.: Nº OS ou CNPJ+NF) contra todas as despesas da escola
      if (sig.chaves_busca.length > 0) {
        for (const despEx of despesasExistentes || []) {
          if (ehMesmoLancamento(despEx)) continue;
          const osEx = normalizarNumeroOsUnico(despEx.ordem_servico_orcamentos);
          const nfEx = normalizarChaveNotaFiscalUnica(
            despEx.cnpj_cpf,
            despEx.documento_fiscal
          );
          if (
            (osEx && sig.chaves_busca.includes(osEx)) ||
            (nfEx && sig.chaves_busca.includes(nfEx))
          ) {
            registrarConflito({
              tipo_doc: lote.tipo,
              tipo_label: LABEL_TIPO_DOC[lote.tipo] || "Documento",
              nome_arquivo: sig.nome_original,
              resumo_documento: sig.resumo_legivel,
              mesmo_lancamento: false,
              motivo: `${LABEL_TIPO_DOC[lote.tipo]} (${sig.resumo_legivel}) já consta registrado em outro lançamento desta unidade escolar.`,
              vinculo: montarVinculo(despEx),
            });
            break;
          }
        }
      }
    }
  }

  // 2) Verificação semântica pós-OCR / formulário (captura scans sem texto lidos pelo Gemini!)
  if (camposExtraidos) {
    const chaveOsForm = normalizarNumeroOsUnico(
      camposExtraidos.ordem_servico_orcamentos
    );
    const chaveNfForm = normalizarChaveNotaFiscalUnica(
      camposExtraidos.cnpj_cpf,
      camposExtraidos.documento_fiscal
    );

    if (chaveOsForm || chaveNfForm) {
      for (const despEx of despesasExistentes || []) {
        if (ehMesmoLancamento(despEx)) continue;

        const osEx = normalizarNumeroOsUnico(despEx.ordem_servico_orcamentos);
        const nfEx = normalizarChaveNotaFiscalUnica(
          despEx.cnpj_cpf,
          despEx.documento_fiscal
        );

        if (chaveNfForm && nfEx && chaveNfForm === nfEx) {
          registrarConflito({
            tipo_doc: "NOTA_FISCAL",
            tipo_label: "Nota Fiscal",
            nome_arquivo:
              filesObj?.nf_files?.[0]?.originalname ||
              camposExtraidos.documento_fiscal ||
              "Nota Fiscal",
            resumo_documento: camposExtraidos.documento_fiscal || "Nota Fiscal",
            mesmo_lancamento: false,
            motivo: `A Nota Fiscal "${camposExtraidos.documento_fiscal}" (CNPJ/CPF ${camposExtraidos.cnpj_cpf}) já está vinculada a outro lançamento.`,
            vinculo: montarVinculo(despEx),
          });
        }

        if (chaveOsForm && osEx && chaveOsForm === osEx) {
          registrarConflito({
            tipo_doc: "OS_ORCAMENTOS",
            tipo_label: "Ordem de Serviço",
            nome_arquivo:
              filesObj?.os_files?.[0]?.originalname ||
              camposExtraidos.ordem_servico_orcamentos ||
              "Ordem de Serviço",
            resumo_documento:
              camposExtraidos.ordem_servico_orcamentos || "Ordem de Serviço",
            mesmo_lancamento: false,
            motivo: `A Ordem de Serviço "${camposExtraidos.ordem_servico_orcamentos}" já está vinculada a outro lançamento.`,
            vinculo: montarVinculo(despEx),
          });
        }
      }
    }
  }

  return { duplicidades, assinaturasCalculadas, cnpjEscola };
}

// Helper interno para gravar os arquivos dos 3 cards (OS, NF, CP) vinculados à despesa/rateio
async function salvarArquivosDoRequestNoBanco({
  db,
  filesObj,
  assinaturasMap = null,
  cnpjEscola = "",
  escolaId,
  exercicio,
  trimestre,
  despesaId = null,
  grupoRateioUid = null,
  recursoProprioId = null,
  metadadosExtracaoJson = null,
  criadoPor = null,
}) {
  if (!filesObj) return [];
  const lotes = [
    { tipo: "OS_ORCAMENTOS", lista: filesObj.os_files || [] },
    { tipo: "NOTA_FISCAL", lista: filesObj.nf_files || [] },
    { tipo: "COMPROVANTE", lista: filesObj.cp_files || [] },
  ];

  const totalArquivos = lotes.reduce((acc, l) => acc + l.lista.length, 0);
  if (totalArquivos === 0) return [];

  const objetosSalvosNoStorage = [];
  try {
    for (const lote of lotes) {
      for (const f of lote.lista) {
        const sig =
          assinaturasMap?.get(f) ||
          (await extrairAssinaturaAntiDuplicidadeArquivo({
            buffer: f.buffer,
            originalname: f.originalname,
            mimetype: f.mimetype,
            tipoDoc: lote.tipo,
            cnpjEscola,
          }));
        const up = await salvarArquivoPdafStorage({
          buffer: f.buffer,
          mimeType: f.mimetype,
          originalName: f.originalname,
          escolaId,
          exercicio,
          trimestre,
          tipoDoc: lote.tipo,
        });
        objetosSalvosNoStorage.push({
          ...up,
          tipoDoc: lote.tipo,
          sha256: sig?.sha256 || null,
          identificadorDoc: sig?.identificador_doc || null,
        });
      }
    }

    const metaStr =
      metadadosExtracaoJson && typeof metadadosExtracaoJson === "object"
        ? JSON.stringify(metadadosExtracaoJson)
        : typeof metadadosExtracaoJson === "string" && metadadosExtracaoJson.trim()
        ? metadadosExtracaoJson.trim()
        : null;

    const docIds = [];
    for (const obj of objetosSalvosNoStorage) {
      const [insDoc] = await db.query(
        `INSERT INTO financeiro_pdaf_documentos (
           escola_id, exercicio, trimestre, despesa_id, grupo_rateio_uid, recurso_proprio_id,
           tipo_doc, nome_original, mime_type, tamanho_bytes,
           sha256_hash, identificador_doc,
           storage_provider, storage_key, metadados_extracao_json, criado_por
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escolaId,
          exercicio,
          trimestre,
          despesaId || null,
          grupoRateioUid || null,
          recursoProprioId || null,
          obj.tipoDoc,
          obj.nomeOriginal,
          obj.mimeType,
          obj.tamanhoBytes,
          obj.sha256,
          obj.identificadorDoc,
          obj.storageProvider,
          obj.storageKey,
          metaStr,
          criadoPor || null,
        ]
      );
      docIds.push(insDoc.insertId);
    }
    return docIds;
  } catch (err) {
    // Rollback compensatório no S3/disco caso o banco falhe
    for (const obj of objetosSalvosNoStorage) {
      await removerArquivoPdafStorage({
        storage_provider: obj.storageProvider,
        storage_key: obj.storageKey,
      });
    }
    throw err;
  }
}

// 6.4) POST /api/financeiro/pdaf/documentos/verificar-duplicidade — Checagem Instantânea ao Importar no Card
router.post(
  "/pdaf/documentos/verificar-duplicidade",
  (req, res, next) => {
    pdafDocsUpload.fields(CAMPOS_UPLOAD_DOSSIE)(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          ok: false,
          message: err.message || "Falha ao verificar arquivos.",
        });
      }
      next();
    });
  },
  async (req, res) => {
    const db = req.db || pool;
    const escolaId = getEscolaId(req);
    if (!escolaId) {
      return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
    }

    try {
      await ensureFinanceiroTables(db);
      const ignorarDespesaId = req.body?.ignorar_despesa_id
        ? Number(req.body.ignorar_despesa_id)
        : null;
      const ignorarRecursoProprioId = req.body?.ignorar_recurso_proprio_id
        ? Number(req.body.ignorar_recurso_proprio_id)
        : null;

      const { duplicidades } = await verificarDuplicidadesDossieEscola({
        db,
        escolaId,
        filesObj: req.files,
        ignorarDespesaId,
        ignorarRecursoProprioId,
      });

      return res.json({
        ok: true,
        tem_duplicidade: duplicidades.length > 0,
        duplicidades,
      });
    } catch (err) {
      console.error("[FINANCEIRO][POST /pdaf/documentos/verificar-duplicidade]", err);
      return res.status(500).json({
        ok: false,
        message: "Erro ao verificar duplicidade documental.",
      });
    }
  }
);

// 6.5) POST /api/financeiro/pdaf/despesas/analisar-arquivos — Extração Automática + Leitura de Carimbo
router.post(
  "/pdaf/despesas/analisar-arquivos",
  (req, res, next) => {
    pdafDocsUpload.fields(CAMPOS_UPLOAD_DOSSIE)(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          ok: false,
          message: err.message || "Falha no upload dos documentos para análise.",
        });
      }
      next();
    });
  },
  async (req, res) => {
    const db = req.db || pool;
    const escolaId = getEscolaId(req);
    if (!escolaId) {
      return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
    }

    const arquivosOs = req.files?.os_files || [];
    const arquivosNf = req.files?.nf_files || [];
    const arquivosCp = req.files?.cp_files || [];

    if (arquivosOs.length + arquivosNf.length + arquivosCp.length === 0) {
      return res.status(400).json({
        ok: false,
        message: "Anexe ao menos um arquivo (OS, Nota Fiscal ou Comprovante) para extrair os dados.",
      });
    }

    try {
      const exercicio = parseExercicio(req.body?.exercicio);
      const trimestre = parseTrimestre(req.body?.trimestre);
      const ignorarDespesaId = req.body?.ignorar_despesa_id
        ? Number(req.body.ignorar_despesa_id)
        : null;

      // 1) Pré-verificação instantânea anti-duplicidade (SHA-256 e chaves determinísticas)
      const preCheck = await verificarDuplicidadesDossieEscola({
        db,
        escolaId,
        filesObj: req.files,
        ignorarDespesaId,
      });
      if (preCheck.duplicidades.length > 0) {
        return res.json({
          ok: true,
          tem_duplicidade: true,
          duplicidades_detectadas: preCheck.duplicidades,
          campos_sugeridos: null,
          conciliacao: { status_geral: "DUPLICIDADE_BLOQUEADA", itens: [] },
        });
      }

      const dadosEscola = await carregarDadosCompletosPdafEscola(db, escolaId, exercicio);
      const triData = dadosEscola?.trimestres?.[trimestre] || {};

      const portariasMap = new Map();
      for (const l of triData?.ordinario?.linhas || []) {
        portariasMap.set(Number(l.portaria_id), {
          id: l.portaria_id,
          numero_portaria: l.numero_portaria,
          titulo_portaria: l.titulo_portaria,
          tipo: "ORDINARIO",
          saldo_custeio: l.saldo_custeio,
          saldo_capital: l.saldo_capital,
          data_pagamento_credito: l.data_pagamento_credito || null,
          data_credito_efetiva: l.data_credito_efetiva || null,
        });
      }
      for (const l of triData?.emendas?.linhas || []) {
        portariasMap.set(Number(l.portaria_id), {
          id: l.portaria_id,
          numero_portaria: l.numero_portaria,
          titulo_portaria: l.titulo_portaria,
          tipo: "EMENDA",
          saldo_custeio: l.saldo_custeio,
          saldo_capital: l.saldo_capital,
          data_pagamento_credito: l.data_pagamento_credito || null,
          data_credito_efetiva: l.data_credito_efetiva || null,
        });
      }
      // Inclui também portarias de outros trimestres do exercício para caso o comprovante
      // pertença a outro trimestre e o usuário confirme a migração no mini-modal
      for (const p of dadosEscola?.portarias || []) {
        if (!portariasMap.has(Number(p.id))) {
          portariasMap.set(Number(p.id), {
            id: p.id,
            numero_portaria: p.numero_portaria,
            titulo_portaria: p.titulo_portaria,
            tipo: p.tipo || "ORDINARIO",
            saldo_custeio: p.credito_custeio,
            saldo_capital: p.credito_capital,
            data_pagamento_credito: p.data_pagamento_credito || null,
            data_credito_efetiva: resolverDataCreditoEfetivaPortaria(p),
          });
        }
      }
      const portariasVigentes = Array.from(portariasMap.values());

      // Calcula próximo número sequencial de compra no trimestre
      const comprasUnicas = new Set(
        (triData?.despesas || []).map((d) =>
          d.grupo_rateio_uid ? `G_${d.grupo_rateio_uid}` : `C_${d.compra || d.id}`
        )
      );
      const proximoNumeroCompra = comprasUnicas.size + 1;

      const resultado = await analisarDossieDespesaPdaf({
        arquivosOs,
        arquivosNf,
        arquivosCp,
        exercicio,
        trimestre,
        uex: dadosEscola?.uex || {},
        portariasVigentes,
        proximoNumeroCompra,
      });

      // 2) Pós-verificação semântica (captura scans puros lidos opticamente pelo Gemini!)
      const posCheck = await verificarDuplicidadesDossieEscola({
        db,
        escolaId,
        filesObj: req.files,
        camposExtraidos: resultado?.campos_sugeridos || null,
        ignorarDespesaId,
      });

      return res.json({
        ...resultado,
        tem_duplicidade: posCheck.duplicidades.length > 0,
        duplicidades_detectadas: posCheck.duplicidades,
      });
    } catch (err) {
      console.error("[FINANCEIRO][POST /pdaf/despesas/analisar-arquivos]", err);
      return res.status(500).json({
        ok: false,
        message: "Erro ao analisar os documentos enviados.",
      });
    }
  }
);

function extrairOrdemNumericaCompra(valor) {
  const m = String(valor || "").trim().match(/^(\d+)/);
  if (!m) return 999999;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 && n < 999999 ? n : 999999;
}

// Calcula o mapa determinístico id -> código sequencial ("01", "02", "03"...) dentro de UM trimestre,
// sempre em ordem cronológica de Data Pagto (lançamento retroativo é encaixado e as seguintes renumeradas).
// Parcelas irmãs de uma mesma Compra Rateada (`grupo_rateio_uid`) recebem o MESMO número de Compra.
export function calcularMapaSequenciaComprasTrimestre(rowsTrimestre = []) {
  const gruposMap = new Map();

  for (const r of rowsTrimestre || []) {
    const idNum = Number(r.id);
    const chaveGrupo = r.grupo_rateio_uid
      ? `G_${r.grupo_rateio_uid}`
      : `I_${idNum}`;
    const numAtual = extrairOrdemNumericaCompra(r.compra);
    const dataIso = String(r.data_pagamento || "9999-12-31").slice(0, 10);

    if (!gruposMap.has(chaveGrupo)) {
      gruposMap.set(chaveGrupo, {
        chaveGrupo,
        rows: [r],
        numAtual,
        minData: dataIso,
        minId: idNum,
      });
    } else {
      const g = gruposMap.get(chaveGrupo);
      g.rows.push(r);
      if (numAtual < g.numAtual) g.numAtual = numAtual;
      if (dataIso < g.minData) g.minData = dataIso;
      if (idNum < g.minId) g.minId = idNum;
    }
  }

  // Ordem CRONOLÓGICA estrita (Data Pagto). Em compras da mesma data, preserva a ordem
  // numérica já existente (novas entram por último naquele dia) e, por fim, a ordem de criação.
  const gruposOrdenados = Array.from(gruposMap.values()).sort((a, b) => {
    if (a.minData !== b.minData) return a.minData.localeCompare(b.minData);
    if (a.numAtual !== b.numAtual) return a.numAtual - b.numAtual;
    return a.minId - b.minId;
  });

  const idParaCodigo = new Map();
  gruposOrdenados.forEach((g, idx) => {
    const codigo = String(idx + 1).padStart(2, "0");
    for (const row of g.rows) {
      idParaCodigo.set(Number(row.id), codigo);
    }
  });

  return {
    idParaCodigo,
    totalComprasLogicas: gruposOrdenados.length,
    proximaCompra: String(gruposOrdenados.length + 1).padStart(2, "0"),
  };
}

async function sincronizarSequenciaComprasTrimestre(
  db,
  escolaId,
  exercicio,
  trimestre,
  { ignorarVerificacaoBloqueio = false } = {}
) {
  if (!ignorarVerificacaoBloqueio) {
    const bloq = await verificarTrimestreBloqueado(
      db,
      escolaId,
      exercicio,
      trimestre
    );
    if (bloq) return null;
  }

  const [rows] = await db.query(
    `SELECT id, compra, grupo_rateio_uid,
            DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento
       FROM financeiro_pdaf_despesas
      WHERE escola_id = ? AND exercicio = ? AND trimestre = ?
      ORDER BY id ASC`,
    [escolaId, exercicio, trimestre]
  );

  const plano = calcularMapaSequenciaComprasTrimestre(rows || []);
  for (const r of rows || []) {
    const esperado = plano.idParaCodigo.get(Number(r.id));
    if (esperado && String(r.compra || "").trim() !== esperado) {
      await db.query(
        "UPDATE financeiro_pdaf_despesas SET compra = ? WHERE id = ? AND escola_id = ?",
        [esperado, r.id, escolaId]
      );
    }
  }
  return plano;
}

function formatarMoedaBRBackend(valor) {
  return Number(valor || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// MOTOR ZERO-TRUST DE VALIDAÇÃO DE SALDO (BLOQUEIO ANTI-SALDO NEGATIVO)
// - Verifica exclusivamente as fontes (Portarias / Rendimentos) e naturezas
//   (Custeio / Capital) tocadas pelo lançamento atual.
// - Em edição, recompõe automaticamente o saldo que as linhas anteriores deste
//   mesmo lançamento (`ignorarDespesaIds`) já ocupavam.
// - Verifica toda a cadeia futura (trimestres seguintes e exercícios seguintes)
//   para impedir que um lançamento retroativo deixe negativa uma portaria já
//   consumida à frente.
// ══════════════════════════════════════════════════════════════════════════════
export function simularEValidarSaldosLancamentoPdaf({
  exercicioLancamento,
  trimestreLancamento,
  parcelasValidadas = [],
  portariasHistoricas = [],
  rendimentosPorAno = {},
  despesasExistentes = [],
  recursosPropriosHistoricos = [],
  prestacoesHistoricas = [],
  ignorarDespesaIds = [],
  uex = { cnpj: "00.000.000/0001-00", nome_uex: "UEx" },
}) {
  const anoLanc = parseExercicio(exercicioLancamento);
  const triLanc = parseTrimestre(trimestreLancamento);
  const ignorarSet = new Set(
    (ignorarDespesaIds || []).map((x) => Number(x)).filter((x) => x > 0)
  );
  const statusPrestMap = new Map();
  for (const pr of prestacoesHistoricas || []) {
    statusPrestMap.set(
      `${Number(pr.exercicio)}_${Number(pr.trimestre)}`,
      String(pr.status || "EM_ELABORACAO").toUpperCase().trim()
    );
  }

  // Agrupa o total solicitado neste lançamento por fonte (PORT_<id> ou RENDIMENTO)
  const fontesTocadas = new Map();
  const portariasCatalogo = new Map(
    (portariasHistoricas || []).map((p) => [Number(p.id), p])
  );

  for (const parc of parcelasValidadas || []) {
    const ehRend = parc.fonte === "RENDIMENTO";
    const pid = ehRend ? null : Number(parc.portariaId);
    const key = ehRend ? "RENDIMENTO" : `PORT_${pid}`;
    const portInfo = pid ? portariasCatalogo.get(pid) : null;
    const atual = fontesTocadas.get(key) || {
      key,
      fonte: parc.fonte,
      portariaId: pid,
      numeroPortaria: portInfo?.numero_portaria || null,
      fonteLabel: ehRend
        ? "Rendimentos de Aplicação"
        : `Portaria ${portInfo?.numero_portaria || pid}`,
      solicitadoCustCents: 0,
      solicitadoCapCents: 0,
    };
    atual.solicitadoCustCents += toCents(parc.custeio);
    atual.solicitadoCapCents += toCents(parc.capital);
    fontesTocadas.set(key, atual);
  }

  if (fontesTocadas.size === 0) {
    return { ok: true, violacao: null };
  }

  const despesasBase = (despesasExistentes || []).filter(
    (d) => !ignorarSet.has(Number(d.id))
  );

  const dataSintetica = `${anoLanc}-${String((triLanc - 1) * 3 + 1).padStart(2, "0")}-10`;
  const despesasVirtuais = (parcelasValidadas || []).map((p, idx) => ({
    id: -1000 - idx,
    exercicio: anoLanc,
    trimestre: triLanc,
    portaria_id: p.fonte === "RENDIMENTO" ? null : Number(p.portariaId),
    fonte_recurso: p.fonte,
    valor_custeio: Number(p.custeio || 0),
    valor_capital: Number(p.capital || 0),
    compra: "SIM",
    fornecedor: "SIMULACAO",
    cnpj_cpf: "00.000.000/0001-00",
    ordem_servico_orcamentos: "SIM",
    data_pagamento: dataSintetica,
  }));

  const despesasSimuladas = [...despesasBase, ...despesasVirtuais];

  let anoMax = anoLanc;
  for (const p of portariasHistoricas || []) {
    if (Number(p.exercicio) > anoMax) anoMax = Number(p.exercicio);
  }
  for (const d of despesasBase) {
    if (Number(d.exercicio) > anoMax) anoMax = Number(d.exercicio);
  }
  for (const k of Object.keys(rendimentosPorAno || {})) {
    if (Number(k) > anoMax) anoMax = Number(k);
  }
  for (const rp of recursosPropriosHistoricos || []) {
    if (Number(rp.exercicio) > anoMax) anoMax = Number(rp.exercicio);
  }

  const calculosPorAno = new Map();
  for (let ano = anoLanc; ano <= anoMax; ano++) {
    const resAno = resolverCadeiaMultiAnualPdaf({
      exercicio: ano,
      uex,
      portariasHistoricas,
      rendimentosPorAno,
      despesasHistoricas: despesasSimuladas,
      recursosPropriosHistoricos,
      prestacoesMapAlvo: {},
    });
    calculosPorAno.set(ano, resAno.calculado);
  }

  const avisosImpactoFuturo = [];

  for (const infoFonte of fontesTocadas.values()) {
    const naturezasChecar = [];
    if (infoFonte.solicitadoCustCents > 0) {
      naturezasChecar.push({
        natureza: "CUSTEIO",
        naturezaLabel: "Custeio",
        solicitadoCents: infoFonte.solicitadoCustCents,
      });
    }
    if (infoFonte.solicitadoCapCents > 0) {
      naturezasChecar.push({
        natureza: "CAPITAL",
        naturezaLabel: "Capital",
        solicitadoCents: infoFonte.solicitadoCapCents,
      });
    }

    for (const natCheck of naturezasChecar) {
      let saldoNoProprioTriCents = 0;
      let minSaldoBloqueadoFuturoCents = Infinity;
      let anoBloqueadoConflito = anoLanc;
      let triBloqueadoConflito = triLanc;

      let minSaldoRascunhoFuturoCents = Infinity;
      let anoRascunhoConflito = anoLanc;
      let triRascunhoConflito = triLanc;

      for (let ano = anoLanc; ano <= anoMax; ano++) {
        const calcAno = calculosPorAno.get(ano);
        const triIni = ano === anoLanc ? triLanc : 1;
        for (let tri = triIni; tri <= 4; tri++) {
          const tObj = calcAno?.trimestres?.[tri];
          if (!tObj) continue;

          let saldoNoTriCents = 0;
          if (infoFonte.key === "RENDIMENTO") {
            saldoNoTriCents =
              natCheck.natureza === "CAPITAL"
                ? toCents(tObj.rendimentos?.saldo_capital || 0)
                : toCents(tObj.rendimentos?.saldo_custeio || 0);
          } else {
            const linhasTri = [
              ...(tObj.ordinario?.linhas || []),
              ...(tObj.emendas?.linhas || []),
            ];
            const linhaPort = linhasTri.find(
              (l) => Number(l.portaria_id) === Number(infoFonte.portariaId)
            );
            if (!linhaPort) {
              if (ano === anoLanc && tri === triLanc) {
                saldoNoTriCents = -natCheck.solicitadoCents;
              } else {
                continue;
              }
            } else {
              saldoNoTriCents =
                natCheck.natureza === "CAPITAL"
                  ? toCents(linhaPort.saldo_capital || 0)
                  : toCents(linhaPort.saldo_custeio || 0);
            }
          }

          if (ano === anoLanc && tri === triLanc) {
            saldoNoProprioTriCents = saldoNoTriCents;
          } else {
            const stFut =
              statusPrestMap.get(`${ano}_${tri}`) || "EM_ELABORACAO";
            const ehFuturoEnviadoUniag = STATUS_BLOQUEADOS_ESCOLA.has(stFut);
            if (ehFuturoEnviadoUniag) {
              if (saldoNoTriCents < minSaldoBloqueadoFuturoCents) {
                minSaldoBloqueadoFuturoCents = saldoNoTriCents;
                anoBloqueadoConflito = ano;
                triBloqueadoConflito = tri;
              }
            } else if (saldoNoTriCents < minSaldoRascunhoFuturoCents) {
              minSaldoRascunhoFuturoCents = saldoNoTriCents;
              anoRascunhoConflito = ano;
              triRascunhoConflito = tri;
            }
          }
        }
      }

      // 1) Bloqueio estrito se faltar saldo NO PRÓPRIO TRIMESTRE da compra
      //    ou se afetar trimestre futuro já enviado/sob custódia da UNIAG.
      const estourouNoProprioTri = saldoNoProprioTriCents < 0;
      const estourouEmFuturoEnviado = minSaldoBloqueadoFuturoCents < 0;

      if (estourouNoProprioTri || estourouEmFuturoEnviado) {
        const minEfetivoCents = estourouNoProprioTri
          ? saldoNoProprioTriCents
          : minSaldoBloqueadoFuturoCents;
        const anoConflito = estourouNoProprioTri
          ? anoLanc
          : anoBloqueadoConflito;
        const triConflito = estourouNoProprioTri
          ? triLanc
          : triBloqueadoConflito;
        const retroativo = !estourouNoProprioTri;

        const excedenteCents = Math.abs(minEfetivoCents);
        const disponivelRealCents = Math.max(
          0,
          natCheck.solicitadoCents + minEfetivoCents
        );

        const valorSolicitado = centsToDecimal(natCheck.solicitadoCents);
        const saldoDisponivel = centsToDecimal(disponivelRealCents);
        const valorExcedente = centsToDecimal(excedenteCents);

        const message = retroativo
          ? `Saldo insuficiente em ${infoFonte.fonteLabel} (${natCheck.naturezaLabel}): parte do recurso já consta comprometida no ${triConflito}º Trimestre/${anoConflito} (enviado à UNIAG), restando ${formatarMoedaBRBackend(
              saldoDisponivel
            )} livres para o lançamento de ${formatarMoedaBRBackend(
              valorSolicitado
            )} (faltam ${formatarMoedaBRBackend(
              valorExcedente
            )}).`
          : `Saldo insuficiente em ${infoFonte.fonteLabel} (${natCheck.naturezaLabel}): disponível ${formatarMoedaBRBackend(
              saldoDisponivel
            )} para lançamento de ${formatarMoedaBRBackend(
              valorSolicitado
            )} (faltam ${formatarMoedaBRBackend(
              valorExcedente
            )}). Selecione outra Portaria/Fonte para ratear a diferença.`;

        return {
          ok: false,
          violacao: {
            fonte_key: infoFonte.key,
            fonte_recurso: infoFonte.fonte,
            portaria_id: infoFonte.portariaId,
            numero_portaria: infoFonte.numeroPortaria,
            fonte_label: infoFonte.fonteLabel,
            natureza: natCheck.natureza,
            exercicio_lancamento: anoLanc,
            trimestre_lancamento: triLanc,
            exercicio_conflito: anoConflito,
            trimestre_conflito: triConflito,
            retroativo,
            valor_solicitado: valorSolicitado,
            saldo_disponivel: saldoDisponivel,
            valor_excedente: valorExcedente,
            message,
          },
        };
      }

      // 2) Prioridade Cronológica: há saldo real na data/trimestre da compra, mas um rascunho
      //    posterior (ainda EM_ELABORACAO / EM_DILIGENCIA) já usou essa portaria.
      //    Não trava o passado real; registra aviso e o trimestre futuro ficará com erro de saldo até ajuste.
      if (minSaldoRascunhoFuturoCents < 0) {
        avisosImpactoFuturo.push({
          fonte_key: infoFonte.key,
          fonte_recurso: infoFonte.fonte,
          portaria_id: infoFonte.portariaId,
          numero_portaria: infoFonte.numeroPortaria,
          fonte_label: infoFonte.fonteLabel,
          natureza: natCheck.natureza,
          exercicio_lancamento: anoLanc,
          trimestre_lancamento: triLanc,
          exercicio_conflito: anoRascunhoConflito,
          trimestre_conflito: triRascunhoConflito,
          saldo_projetado_futuro: centsToDecimal(minSaldoRascunhoFuturoCents),
          message: `O lançamento no ${triLanc}º Trimestre/${anoLanc} foi confirmado com saldo real disponível, deixando ${infoFonte.fonteLabel} (${natCheck.naturezaLabel}) com saldo negativo (${formatarMoedaBRBackend(
            centsToDecimal(minSaldoRascunhoFuturoCents)
          )}) no rascunho do ${triRascunhoConflito}º Trimestre/${anoRascunhoConflito}. Revise a portaria vinculada às despesas daquele trimestre futuro antes de enviá-lo à UNIAG.`,
        });
      }
    }
  }

  return {
    ok: true,
    violacao: null,
    avisos_impacto_futuro: avisosImpactoFuturo,
  };
}

async function validarSaldosPosLancamentoPdaf({
  db,
  escolaId,
  exercicioLancamento,
  trimestreLancamento,
  parcelasValidadas = [],
  ignorarDespesaIds = [],
}) {
  const anoInicial = Math.min(ANO_MARCO_ZERO_PDAF, parseExercicio(exercicioLancamento));
  const [[portariasRows], [rendRows], [despesasRows], [rpRows], [prestRows]] = await Promise.all([
    db.query(
      `SELECT id, escola_id, exercicio, tipo, numero_portaria, titulo_portaria,
              DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
              DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito,
              eh_reprogramado, trimestre_entrada, credito_custeio, credito_capital
         FROM financeiro_pdaf_portarias
        WHERE escola_id = ? AND exercicio >= ?
        ORDER BY exercicio ASC, eh_reprogramado DESC, data_portaria ASC, id ASC`,
      [escolaId, anoInicial]
    ),
    db.query(
      `SELECT exercicio, mes, valor, natureza, valor_custeio, valor_capital
         FROM financeiro_pdaf_rendimentos
        WHERE escola_id = ? AND exercicio >= ?
        ORDER BY exercicio ASC, mes ASC`,
      [escolaId, anoInicial]
    ),
    db.query(
      `SELECT id, escola_id, exercicio, trimestre, portaria_id,
              DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
              fonte_recurso, valor_custeio, valor_capital, grupo_rateio_uid
         FROM financeiro_pdaf_despesas
        WHERE escola_id = ? AND exercicio >= ?
        ORDER BY exercicio ASC, data_pagamento ASC, id ASC`,
      [escolaId, anoInicial]
    ),
    db.query(
      `SELECT id, escola_id, exercicio, trimestre,
              DATE_FORMAT(data_deposito, '%Y-%m-%d') AS data_deposito,
              destino_tipo, portaria_id, natureza, valor
         FROM financeiro_pdaf_recursos_proprios
        WHERE escola_id = ? AND exercicio >= ?
        ORDER BY exercicio ASC, data_deposito ASC, id ASC`,
      [escolaId, anoInicial]
    ),
    db.query(
      `SELECT exercicio, trimestre, status
         FROM financeiro_pdaf_prestacoes
        WHERE escola_id = ? AND exercicio >= ?`,
      [escolaId, anoInicial]
    ),
  ]);

  const portariasHistoricas = (portariasRows || []).map((p) => ({
    ...p,
    exercicio: Number(p.exercicio),
    eh_reprogramado: Number(p.eh_reprogramado) === 1,
    trimestre_entrada: Number(p.trimestre_entrada || 1),
    credito_custeio: Number(p.credito_custeio || 0),
    credito_capital: Number(p.credito_capital || 0),
  }));

  const rendimentosPorAno = {};
  for (const r of rendRows || []) {
    const anoR = Number(r.exercicio);
    const mesNum = Number(r.mes);
    if (!rendimentosPorAno[anoR]) {
      rendimentosPorAno[anoR] = {};
      for (let m = 0; m <= 12; m++) {
        rendimentosPorAno[anoR][m] = { valor: 0, natureza: "CUSTEIO" };
      }
    }
    if (mesNum >= 0 && mesNum <= 12) {
      const natRow =
        String(r.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
          ? "CAPITAL"
          : "CUSTEIO";
      if (
        mesNum === 0 &&
        (r.valor_custeio !== null || r.valor_capital !== null)
      ) {
        const vc = Number(r.valor_custeio || 0);
        const vk = Number(r.valor_capital || 0);
        rendimentosPorAno[anoR][0] = {
          valor: Number((vc + vk).toFixed(2)),
          custeio: vc,
          capital: vk,
          natureza: vk > 0 && vc === 0 ? "CAPITAL" : "CUSTEIO",
        };
      } else {
        rendimentosPorAno[anoR][mesNum] = {
          valor: Number(r.valor || 0),
          natureza: natRow,
        };
      }
    }
  }

  const despesasExistentes = (despesasRows || []).map((d) => ({
    ...d,
    exercicio: Number(d.exercicio),
    trimestre: parseTrimestre(d.trimestre, d.data_pagamento),
    portaria_id: d.portaria_id ? Number(d.portaria_id) : null,
    valor_custeio: Number(d.valor_custeio || 0),
    valor_capital: Number(d.valor_capital || 0),
  }));

  const recursosPropriosHistoricos = (rpRows || []).map((rp) => ({
    ...rp,
    exercicio: Number(rp.exercicio),
    trimestre: parseTrimestre(rp.trimestre, rp.data_deposito),
    portaria_id: rp.portaria_id ? Number(rp.portaria_id) : null,
    valor: Number(rp.valor || 0),
  }));

  return simularEValidarSaldosLancamentoPdaf({
    exercicioLancamento,
    trimestreLancamento,
    parcelasValidadas,
    portariasHistoricas,
    rendimentosPorAno,
    despesasExistentes,
    recursosPropriosHistoricos,
    prestacoesHistoricas: prestRows || [],
    ignorarDespesaIds,
  });
}

async function normalizarEValidarParcelasDespesa(db, escolaId, ano, body, dataIso = null) {
  const parcelasRaw =
    Array.isArray(body?.rateios) && body.rateios.length > 0
      ? body.rateios
      : [
          {
            fonte_recurso: body?.fonte_recurso,
            portaria_id: body?.portaria_id,
            valor_custeio: body?.valor_custeio,
            valor_capital: body?.valor_capital,
          },
        ];

  const parcelasValidadas = [];
  for (const parc of parcelasRaw) {
    let fonte = String(parc?.fonte_recurso || "ORDINARIO").toUpperCase().trim();
    let portariaId = parc?.portaria_id ? Number(parc.portaria_id) : null;
    const custCents = toCents(parc?.valor_custeio);
    const capCents = toCents(parc?.valor_capital);

    if (custCents < 0 || capCents < 0 || custCents + capCents <= 0) {
      return {
        erroStatus: 400,
        erroMessage:
          "Cada parcela da compra deve ter valor maior que zero em Custeio e/ou Capital.",
      };
    }

    if (fonte === "RENDIMENTO") {
      portariaId = null;
    } else {
      if (!portariaId) {
        return {
          erroStatus: 400,
          erroMessage:
            "Selecione a Portaria específica que custeará esta despesa (ou selecione Rendimentos).",
        };
      }
      const [[portRow]] = await db.query(
        `SELECT id, tipo, numero_portaria, exercicio,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito
           FROM financeiro_pdaf_portarias
          WHERE id = ? AND escola_id = ? AND exercicio <= ?
          LIMIT 1`,
        [portariaId, escolaId, ano]
      );
      if (!portRow) {
        return {
          erroStatus: 404,
          erroMessage:
            "Portaria selecionada não pertence a esta escola/exercício.",
        };
      }
      // Trava Zero-Trust cronológica: despesa nunca pode anteceder o crédito da portaria em conta
      if (dataIso) {
        const chkCrono = verificarCompatibilidadeCronologicaDespesaPortaria(
          dataIso,
          portRow
        );
        if (!chkCrono.ok) {
          return {
            erroStatus: 422,
            erroCode: chkCrono.code,
            violacaoCredito: chkCrono.violacaoCredito,
            erroMessage: chkCrono.message,
          };
        }
      }
      fonte = portRow.tipo;
    }

    if (!FONTES_VALIDAS.has(fonte)) {
      return {
        erroStatus: 400,
        erroMessage: "Fonte de recurso inválida.",
      };
    }

    parcelasValidadas.push({
      fonte,
      portariaId,
      custeio: centsToDecimal(custCents),
      capital: centsToDecimal(capCents),
    });
  }

  return { parcelasValidadas };
}

// 7) POST /api/financeiro/pdaf/despesas — Registrar Compra Simples ou Rateada (com ou sem Dossiê Anexado)
router.post("/pdaf/despesas", maybeMultipartDossie, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const body = req.body || {};
  const fornecedorLimpo = String(body.fornecedor || "").trim();
  const descricaoLimpa = String(body.descricao_geral || "").trim();
  const compDataPost = extrairCompetenciaEstritaDataPagamento(body.data_pagamento);

  if (!compDataPost.ok) {
    return res.status(400).json({
      ok: false,
      message: compDataPost.message,
    });
  }
  const dataIso = compDataPost.dataIso;
  const ano = compDataPost.exercicio;
  const trimestre = compDataPost.trimestre;

  if (!fornecedorLimpo || !descricaoLimpa) {
    return res.status(400).json({
      ok: false,
      message: "Preencha os campos obrigatórios: Fornecedor e Descrição Geral.",
    });
  }

  try {
    await ensureFinanceiroTables(db);

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, ano, trimestre);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: `O ${trimestre}º Trimestre já foi enviado/validado (${statusBloq}) e está bloqueado para novos lançamentos.`,
      });
    }

    const normParc = await normalizarEValidarParcelasDespesa(db, escolaId, ano, body, dataIso);
    if (normParc.erroStatus) {
      return res.status(normParc.erroStatus).json({
        ok: false,
        code: normParc.erroCode || undefined,
        violacao_credito: normParc.violacaoCredito || undefined,
        message: normParc.erroMessage,
      });
    }
    const { parcelasValidadas } = normParc;

    // Trava Zero-Trust contra saldo negativo (no trimestre atual e em trimestres/anos seguintes)
    const validacaoSaldo = await validarSaldosPosLancamentoPdaf({
      db,
      escolaId,
      exercicioLancamento: ano,
      trimestreLancamento: trimestre,
      parcelasValidadas,
      ignorarDespesaIds: [],
    });
    if (!validacaoSaldo.ok) {
      return res.status(422).json({
        ok: false,
        code: "SALDO_INSUFICIENTE_FONTE",
        violacao: validacaoSaldo.violacao,
        message: validacaoSaldo.violacao.message,
      });
    }

    // Trava Zero-Trust contra duplicação de OS, Nota Fiscal ou Comprovante
    const checkDupPost = await verificarDuplicidadesDossieEscola({
      db,
      escolaId,
      filesObj: req.files,
      camposExtraidos: {
        documento_fiscal: body.documento_fiscal,
        ordem_servico_orcamentos: body.ordem_servico_orcamentos,
        cnpj_cpf: body.cnpj_cpf,
      },
    });
    if (checkDupPost.duplicidades.length > 0) {
      const primeiro = checkDupPost.duplicidades[0];
      return res.status(409).json({
        ok: false,
        code: "DOCUMENTO_DUPLICADO",
        duplicidades: checkDupPost.duplicidades,
        message: primeiro.motivo,
      });
    }

    const grupoRateioUid = parcelasValidadas.length > 1 ? crypto.randomUUID() : null;
    const criadoPor = getUsuarioLabel(req);

    await db.query("START TRANSACTION");
    const insertedIds = [];

    for (const p of parcelasValidadas) {
      const [ins] = await db.query(
        `INSERT INTO financeiro_pdaf_despesas (
           escola_id, exercicio, trimestre, portaria_id, compra, data_pagamento,
           documento_fiscal, ordem_servico_orcamentos, fornecedor, cnpj_cpf,
           descricao_geral, fonte_recurso, processo_incorporacao,
           valor_custeio, valor_capital, grupo_rateio_uid, observacoes, criado_por
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escolaId,
          ano,
          trimestre,
          p.portariaId,
          "999999",
          dataIso,
          body.documento_fiscal ? String(body.documento_fiscal).trim() : null,
          body.ordem_servico_orcamentos ? String(body.ordem_servico_orcamentos).trim() : null,
          fornecedorLimpo,
          body.cnpj_cpf ? String(body.cnpj_cpf).trim() : null,
          descricaoLimpa,
          p.fonte,
          body.processo_incorporacao ? String(body.processo_incorporacao).trim() : null,
          p.custeio,
          p.capital,
          grupoRateioUid,
          body.observacoes ? String(body.observacoes).trim() : null,
          criadoPor,
        ]
      );
      insertedIds.push(ins.insertId);
    }

    const planoSeqPost = await sincronizarSequenciaComprasTrimestre(
      db,
      escolaId,
      ano,
      trimestre,
      { ignorarVerificacaoBloqueio: true }
    );
    const compraGerada =
      planoSeqPost?.idParaCodigo?.get(Number(insertedIds[0])) || "01";

    const documentosIds = await salvarArquivosDoRequestNoBanco({
      db,
      filesObj: req.files,
      assinaturasMap: checkDupPost.assinaturasCalculadas,
      cnpjEscola: checkDupPost.cnpjEscola,
      escolaId,
      exercicio: ano,
      trimestre,
      despesaId: insertedIds[0],
      grupoRateioUid,
      metadadosExtracaoJson: body.metadados_extracao || null,
      criadoPor,
    });

    await db.query("COMMIT");

    return res.status(201).json({
      ok: true,
      ids: insertedIds,
      exercicio: ano,
      trimestre,
      compra: compraGerada,
      documentos_ids: documentosIds,
      avisos_impacto_futuro: validacaoSaldo.avisos_impacto_futuro || [],
      message:
        parcelasValidadas.length > 1
          ? `Compra ${compraGerada} rateada em ${parcelasValidadas.length} fontes registrada com sucesso no ${trimestre}º Trimestre/${ano}.`
          : `Compra ${compraGerada} registrada com sucesso no ${trimestre}º Trimestre/${ano}.`,
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][POST /pdaf/despesas]", err);
    return res.status(500).json({ ok: false, message: "Erro ao registrar compra/despesa." });
  }
});

// 8) PUT /api/financeiro/pdaf/despesas/:id — Editar Despesa (suporta conversão simples <-> rateada + anexos)
router.put("/pdaf/despesas/:id", maybeMultipartDossie, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  const body = req.body || {};
  const fornecedorLimpo = String(body.fornecedor || "").trim();
  const descricaoLimpa = String(body.descricao_geral || "").trim();
  const compDataPut = extrairCompetenciaEstritaDataPagamento(body.data_pagamento);

  if (!compDataPut.ok) {
    return res.status(400).json({
      ok: false,
      message: compDataPut.message,
    });
  }
  const dataIso = compDataPut.dataIso;

  if (!fornecedorLimpo || !descricaoLimpa) {
    return res.status(400).json({
      ok: false,
      message: "Preencha os campos obrigatórios: Fornecedor e Descrição Geral.",
    });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      "SELECT id, exercicio, trimestre, compra, grupo_rateio_uid FROM financeiro_pdaf_despesas WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Compra/despesa não encontrada." });
    }

    let idsAtuaisDoLancamento = [id];
    if (atual.grupo_rateio_uid) {
      const [irmasRows] = await db.query(
        "SELECT id FROM financeiro_pdaf_despesas WHERE escola_id = ? AND grupo_rateio_uid = ? ORDER BY id ASC",
        [escolaId, atual.grupo_rateio_uid]
      );
      if (Array.isArray(irmasRows) && irmasRows.length > 0) {
        idsAtuaisDoLancamento = irmasRows.map((r) => Number(r.id));
      }
    }

    const ano = compDataPut.exercicio;
    const novoTrimestre = compDataPut.trimestre;

    const bloqAnt = await verificarTrimestreBloqueado(db, escolaId, atual.exercicio, atual.trimestre);
    const bloqNovo = await verificarTrimestreBloqueado(db, escolaId, ano, novoTrimestre);
    if (bloqAnt || bloqNovo) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível editar despesas de trimestre já enviado ou validado pela UNIAG.",
      });
    }

    const normParc = await normalizarEValidarParcelasDespesa(db, escolaId, ano, body, dataIso);
    if (normParc.erroStatus) {
      return res.status(normParc.erroStatus).json({
        ok: false,
        code: normParc.erroCode || undefined,
        violacao_credito: normParc.violacaoCredito || undefined,
        message: normParc.erroMessage,
      });
    }
    const { parcelasValidadas } = normParc;

    // Trava Zero-Trust contra saldo negativo recompondo as linhas anteriores deste mesmo lançamento
    const validacaoSaldo = await validarSaldosPosLancamentoPdaf({
      db,
      escolaId,
      exercicioLancamento: ano,
      trimestreLancamento: novoTrimestre,
      parcelasValidadas,
      ignorarDespesaIds: idsAtuaisDoLancamento,
    });
    if (!validacaoSaldo.ok) {
      return res.status(422).json({
        ok: false,
        code: "SALDO_INSUFICIENTE_FONTE",
        violacao: validacaoSaldo.violacao,
        message: validacaoSaldo.violacao.message,
      });
    }

    // Trava Zero-Trust contra duplicação em outros lançamentos (ou reanexar mesmo binário nesta compra)
    const checkDupPut = await verificarDuplicidadesDossieEscola({
      db,
      escolaId,
      filesObj: req.files,
      camposExtraidos: {
        documento_fiscal: body.documento_fiscal,
        ordem_servico_orcamentos: body.ordem_servico_orcamentos,
        cnpj_cpf: body.cnpj_cpf,
      },
      ignorarDespesaId: id,
      ignorarGrupoRateioUid: atual.grupo_rateio_uid || null,
    });
    if (checkDupPut.duplicidades.length > 0) {
      const primeiro = checkDupPut.duplicidades[0];
      return res.status(409).json({
        ok: false,
        code: "DOCUMENTO_DUPLICADO",
        duplicidades: checkDupPut.duplicidades,
        message: primeiro.motivo,
      });
    }

    const novoGrupoUid =
      parcelasValidadas.length > 1
        ? atual.grupo_rateio_uid || crypto.randomUUID()
        : null;
    const criadoPor = getUsuarioLabel(req);
    const primeiraParc = parcelasValidadas[0];

    const mudouTrimestreOuAno =
      Number(atual.exercicio) !== Number(ano) ||
      Number(atual.trimestre) !== Number(novoTrimestre);
    const compraBaseTransicao = mudouTrimestreOuAno
      ? "999999"
      : String(atual.compra || "999999").trim();

    // Se o usuário enviou nova Nota Fiscal na edição sem aguardar a pré-análise do frontend,
    // executa a leitura óptica do carimbo antes de persistir para manter metadados 100% fiéis
    let metadadosExtracaoEfetivos = body.metadados_extracao || null;
    const temNovaNfUpload = Array.isArray(req.files?.nf_files) && req.files.nf_files.length > 0;
    if (
      temNovaNfUpload &&
      (!metadadosExtracaoEfetivos || metadadosExtracaoEfetivos.hidratado_do_dossie_salvo)
    ) {
      try {
        const analiseAutoPut = await analisarDossieDespesaPdaf({
          arquivosOs: req.files?.os_files || [],
          arquivosNf: req.files?.nf_files || [],
          arquivosCp: req.files?.cp_files || [],
          exercicio: ano,
          trimestre: novoTrimestre,
        });
        if (analiseAutoPut) {
          metadadosExtracaoEfetivos = {
            carimbo_nf: analiseAutoPut.carimbo_nf || null,
            resumo_por_card: analiseAutoPut.resumo_por_card || null,
            conciliacao: analiseAutoPut.conciliacao || null,
            modelo_ia: analiseAutoPut.modelo_ia || null,
          };
        }
      } catch (errAnalisePut) {
        console.warn("[FINANCEIRO][PUT /pdaf/despesas/:id] Falha não bloqueante na análise de NF:", errAnalisePut?.message);
      }
    }

    await db.query("START TRANSACTION");

    // 1) Atualiza a linha âncora (`id`) com a 1ª parcela
    await db.query(
      `UPDATE financeiro_pdaf_despesas
          SET exercicio = ?, trimestre = ?, portaria_id = ?,
              compra = ?, data_pagamento = ?, documento_fiscal = ?,
              ordem_servico_orcamentos = ?, fornecedor = ?, cnpj_cpf = ?,
              descricao_geral = ?, fonte_recurso = ?, processo_incorporacao = ?,
              valor_custeio = ?, valor_capital = ?, grupo_rateio_uid = ?, observacoes = ?
        WHERE id = ? AND escola_id = ?`,
      [
        ano,
        novoTrimestre,
        primeiraParc.portariaId,
        compraBaseTransicao,
        dataIso,
        body.documento_fiscal ? String(body.documento_fiscal).trim() : null,
        body.ordem_servico_orcamentos ? String(body.ordem_servico_orcamentos).trim() : null,
        fornecedorLimpo,
        body.cnpj_cpf ? String(body.cnpj_cpf).trim() : null,
        descricaoLimpa,
        primeiraParc.fonte,
        body.processo_incorporacao ? String(body.processo_incorporacao).trim() : null,
        primeiraParc.custeio,
        primeiraParc.capital,
        novoGrupoUid,
        body.observacoes ? String(body.observacoes).trim() : null,
        id,
        escolaId,
      ]
    );

    // 2) Reancora todos os documentos existentes deste lançamento na linha `id` + `novoGrupoUid`
    const placeholdersAtuais = idsAtuaisDoLancamento.map(() => "?").join(",");
    if (atual.grupo_rateio_uid) {
      await db.query(
        `UPDATE financeiro_pdaf_documentos
            SET despesa_id = ?, grupo_rateio_uid = ?, exercicio = ?, trimestre = ?
          WHERE escola_id = ? AND (despesa_id IN (${placeholdersAtuais}) OR grupo_rateio_uid = ?)`,
        [
          id,
          novoGrupoUid,
          ano,
          novoTrimestre,
          escolaId,
          ...idsAtuaisDoLancamento,
          atual.grupo_rateio_uid,
        ]
      );
    } else {
      await db.query(
        `UPDATE financeiro_pdaf_documentos
            SET despesa_id = ?, grupo_rateio_uid = ?, exercicio = ?, trimestre = ?
          WHERE escola_id = ? AND despesa_id IN (${placeholdersAtuais})`,
        [id, novoGrupoUid, ano, novoTrimestre, escolaId, ...idsAtuaisDoLancamento]
      );
    }

    // 3) Remove eventuais parcelas irmãs antigas e insere as novas parcelas adicionais (2..N)
    const idsIrmasAntigas = idsAtuaisDoLancamento.filter((x) => x !== id);
    if (idsIrmasAntigas.length > 0) {
      await db.query(
        `DELETE FROM financeiro_pdaf_despesas
          WHERE escola_id = ? AND id IN (${idsIrmasAntigas.map(() => "?").join(",")})`,
        [escolaId, ...idsIrmasAntigas]
      );
    }

    const finalIds = [id];
    for (let i = 1; i < parcelasValidadas.length; i++) {
      const p = parcelasValidadas[i];
      const [ins] = await db.query(
        `INSERT INTO financeiro_pdaf_despesas (
           escola_id, exercicio, trimestre, portaria_id, compra, data_pagamento,
           documento_fiscal, ordem_servico_orcamentos, fornecedor, cnpj_cpf,
           descricao_geral, fonte_recurso, processo_incorporacao,
           valor_custeio, valor_capital, grupo_rateio_uid, observacoes, criado_por
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escolaId,
          ano,
          novoTrimestre,
          p.portariaId,
          compraBaseTransicao,
          dataIso,
          body.documento_fiscal ? String(body.documento_fiscal).trim() : null,
          body.ordem_servico_orcamentos ? String(body.ordem_servico_orcamentos).trim() : null,
          fornecedorLimpo,
          body.cnpj_cpf ? String(body.cnpj_cpf).trim() : null,
          descricaoLimpa,
          p.fonte,
          body.processo_incorporacao ? String(body.processo_incorporacao).trim() : null,
          p.custeio,
          p.capital,
          novoGrupoUid,
          body.observacoes ? String(body.observacoes).trim() : null,
          criadoPor,
        ]
      );
      finalIds.push(ins.insertId);
    }

    const planoSeqPut = await sincronizarSequenciaComprasTrimestre(
      db,
      escolaId,
      ano,
      novoTrimestre,
      { ignorarVerificacaoBloqueio: true }
    );
    if (mudouTrimestreOuAno) {
      await sincronizarSequenciaComprasTrimestre(
        db,
        escolaId,
        atual.exercicio,
        atual.trimestre,
        { ignorarVerificacaoBloqueio: true }
      );
    }
    const compraAtualizada =
      planoSeqPut?.idParaCodigo?.get(Number(id)) || compraBaseTransicao;

    // Se uma nova análise de carimbo/OCR foi apurada nesta edição, sincroniza os anexos anteriores
    // deste lançamento para eliminar carimbo antigo desatualizado (ex.: substituição de NF sem carimbo por NF carimbada)
    if (
      metadadosExtracaoEfetivos &&
      typeof metadadosExtracaoEfetivos === "object" &&
      !metadadosExtracaoEfetivos.hidratado_do_dossie_salvo &&
      temNovaNfUpload
    ) {
      await db.query(
        `UPDATE financeiro_pdaf_documentos
            SET metadados_extracao_json = ?
          WHERE escola_id = ? AND despesa_id = ?`,
        [JSON.stringify(metadadosExtracaoEfetivos), escolaId, id]
      );
    }

    const documentosIds = await salvarArquivosDoRequestNoBanco({
      db,
      filesObj: req.files,
      assinaturasMap: checkDupPut.assinaturasCalculadas,
      cnpjEscola: checkDupPut.cnpjEscola,
      escolaId,
      exercicio: ano,
      trimestre: novoTrimestre,
      despesaId: id,
      grupoRateioUid: novoGrupoUid,
      metadadosExtracaoJson: metadadosExtracaoEfetivos,
      criadoPor,
    });

    await db.query("COMMIT");

    return res.json({
      ok: true,
      ids: finalIds,
      exercicio: ano,
      trimestre: novoTrimestre,
      compra: compraAtualizada,
      documentos_ids: documentosIds,
      avisos_impacto_futuro: validacaoSaldo.avisos_impacto_futuro || [],
      message:
        parcelasValidadas.length > 1
          ? `Compra ${compraAtualizada} rateada em ${parcelasValidadas.length} fontes atualizada com sucesso no ${novoTrimestre}º Trimestre/${ano}.`
          : `Compra ${compraAtualizada} atualizada com sucesso no ${novoTrimestre}º Trimestre/${ano}.`,
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][PUT /pdaf/despesas/:id]", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar compra/despesa." });
  }
});

// 8.1) POST /api/financeiro/pdaf/despesas/:id/rever-trimestre — Reexecuta identificação automática de trimestre
router.post("/pdaf/despesas/:id/rever-trimestre", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      `SELECT id, exercicio, trimestre,
              DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
              grupo_rateio_uid
         FROM financeiro_pdaf_despesas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Despesa não localizada." });
    }

    const anoAtual = Number(req.body?.exercicio_atual || atual.exercicio);
    const triAtual = Number(req.body?.trimestre_atual || atual.trimestre);

    const [docs] = await db.query(
      atual.grupo_rateio_uid
        ? `SELECT id, tipo_doc, nome_original, mime_type, storage_provider, storage_key
             FROM financeiro_pdaf_documentos
            WHERE escola_id = ? AND (despesa_id = ? OR grupo_rateio_uid = ?)
            ORDER BY id ASC`
        : `SELECT id, tipo_doc, nome_original, mime_type, storage_provider, storage_key
             FROM financeiro_pdaf_documentos
            WHERE escola_id = ? AND despesa_id = ?
            ORDER BY id ASC`,
      atual.grupo_rateio_uid ? [escolaId, id, atual.grupo_rateio_uid] : [escolaId, id]
    );

    let dataIdentificadaIso = null;
    let origemIdentificacao = "DATA_PAGAMENTO";

    if (Array.isArray(docs) && docs.length > 0) {
      const arquivosOs = [];
      const arquivosNf = [];
      const arquivosCp = [];

      for (const doc of docs) {
        try {
          const buffer = await lerBufferDocumentoPdaf(doc);
          const itemArq = {
            buffer,
            mimetype: doc.mime_type || "application/pdf",
            originalname: doc.nome_original || "documento.pdf",
          };
          if (doc.tipo_doc === "OS_ORCAMENTOS") arquivosOs.push(itemArq);
          else if (doc.tipo_doc === "NOTA_FISCAL") arquivosNf.push(itemArq);
          else if (doc.tipo_doc === "COMPROVANTE") arquivosCp.push(itemArq);
        } catch (readErr) {
          console.warn(
            `[FINANCEIRO][REVER_TRIMESTRE] Aviso ao ler doc ${doc.id}:`,
            readErr?.message
          );
        }
      }

      if (arquivosOs.length + arquivosNf.length + arquivosCp.length > 0) {
        const [[uexRow]] = await db.query(
          "SELECT nome_uex, cnpj FROM financeiro_uex_config WHERE escola_id = ? LIMIT 1",
          [escolaId]
        );
        const analise = await analisarDossieDespesaPdaf({
          arquivosOs,
          arquivosNf,
          arquivosCp,
          exercicio: anoAtual,
          trimestre: triAtual,
          uex: uexRow || {},
          portariasVigentes: [],
          proximoNumeroCompra: 1,
        });
        if (analise?.campos_sugeridos?.data_pagamento) {
          dataIdentificadaIso = normalizarDataIso(
            analise.campos_sugeridos.data_pagamento,
            true
          );
          origemIdentificacao = "DOSSIE_DOCUMENTAL";
        }
      }
    }

    if (!dataIdentificadaIso) {
      dataIdentificadaIso = normalizarDataIso(
        req.body?.data_pagamento_atual || atual.data_pagamento,
        true
      );
    }

    if (!dataIdentificadaIso) {
      return res.status(422).json({
        ok: false,
        message: "Não foi possível identificar uma data válida de pagamento.",
      });
    }

    const anoIdentificado = Number(dataIdentificadaIso.slice(0, 4));
    const mesIdentificado = Number(dataIdentificadaIso.slice(5, 7));
    const triIdentificado = Math.ceil(mesIdentificado / 3);
    const jaCorreto =
      anoIdentificado === anoAtual && triIdentificado === triAtual;

    const statusBloqDestino = !jaCorreto
      ? await verificarTrimestreBloqueado(
          db,
          escolaId,
          anoIdentificado,
          triIdentificado
        )
      : null;

    return res.json({
      ok: true,
      ja_correto: jaCorreto,
      origem_identificacao: origemIdentificacao,
      data_pagamento_identificada: dataIdentificadaIso,
      atual: { exercicio: anoAtual, trimestre: triAtual },
      identificado: { exercicio: anoIdentificado, trimestre: triIdentificado },
      bloqueado_destino: Boolean(statusBloqDestino),
      status_destino: statusBloqDestino || null,
    });
  } catch (err) {
    console.error("[FINANCEIRO][POST /pdaf/despesas/:id/rever-trimestre]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao verificar automaticamente o trimestre da despesa.",
    });
  }
});

// 9) DELETE /api/financeiro/pdaf/despesas/:id — Excluir Despesa (suporta escopo=grupo em compra rateada ou escopo=parcela)
router.delete("/pdaf/despesas/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  const escopo = String(req.query?.escopo || "parcela").toLowerCase().trim();

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      `SELECT id, exercicio, trimestre, grupo_rateio_uid,
              DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento
         FROM financeiro_pdaf_despesas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Registro não encontrado." });
    }

    const compReal = extrairCompetenciaEstritaDataPagamento(atual.data_pagamento);
    const exercicioEfetivo = compReal.ok ? compReal.exercicio : Number(atual.exercicio);
    const trimestreEfetivo = compReal.ok
      ? compReal.trimestre
      : parseTrimestre(atual.trimestre, atual.data_pagamento);

    const statusBloq = await verificarTrimestreBloqueado(
      db,
      escolaId,
      exercicioEfetivo,
      trimestreEfetivo
    );
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: `Não é possível remover despesas do ${trimestreEfetivo}º Trimestre/${exercicioEfetivo} porque há bloqueio ativo da UNIAG (${statusBloq}).`,
      });
    }

    const excluirGrupoInteiro =
      Boolean(atual.grupo_rateio_uid) && escopo === "grupo";

    let irmasSobreviventes = [];
    if (atual.grupo_rateio_uid && !excluirGrupoInteiro) {
      const [irmasRows] = await db.query(
        "SELECT id FROM financeiro_pdaf_despesas WHERE escola_id = ? AND grupo_rateio_uid = ? AND id <> ? ORDER BY id ASC",
        [escolaId, atual.grupo_rateio_uid, id]
      );
      irmasSobreviventes = (irmasRows || []).map((r) => Number(r.id)).filter(Boolean);
    }

    let docsParaApagarStorage = [];

    if (irmasSobreviventes.length > 0) {
      const irmaAncoraId = irmasSobreviventes[0];
      if (irmasSobreviventes.length === 1) {
        // Se restou apenas 1 linha no rateio, normaliza-a como compra simples (sem grupo_rateio_uid órfão)
        await db.query(
          "UPDATE financeiro_pdaf_documentos SET despesa_id = ?, grupo_rateio_uid = NULL WHERE escola_id = ? AND (despesa_id = ? OR grupo_rateio_uid = ?)",
          [irmaAncoraId, escolaId, id, atual.grupo_rateio_uid]
        );
        await db.query(
          "UPDATE financeiro_pdaf_despesas SET grupo_rateio_uid = NULL WHERE escola_id = ? AND id = ?",
          [escolaId, irmaAncoraId]
        );
      } else {
        await db.query(
          "UPDATE financeiro_pdaf_documentos SET despesa_id = ? WHERE escola_id = ? AND despesa_id = ?",
          [irmaAncoraId, escolaId, id]
        );
      }
      await db.query(
        "DELETE FROM financeiro_pdaf_despesas WHERE id = ? AND escola_id = ?",
        [id, escolaId]
      );
    } else {
      // Remove a compra inteira (simples ou todas as parcelas do grupo_rateio_uid) e seus documentos
      let idsDespesasRemover = [id];
      if (atual.grupo_rateio_uid) {
        const [todasGrupo] = await db.query(
          "SELECT id FROM financeiro_pdaf_despesas WHERE escola_id = ? AND grupo_rateio_uid = ?",
          [escolaId, atual.grupo_rateio_uid]
        );
        const idsGrp = (todasGrupo || []).map((r) => Number(r.id)).filter(Boolean);
        if (idsGrp.length > 0) idsDespesasRemover = idsGrp;
      }

      const phDesp = idsDespesasRemover.map(() => "?").join(",");
      const [docs] = await db.query(
        atual.grupo_rateio_uid
          ? `SELECT id, storage_provider, storage_key
               FROM financeiro_pdaf_documentos
              WHERE escola_id = ?
                AND (despesa_id IN (${phDesp}) OR grupo_rateio_uid = ?)`
          : `SELECT id, storage_provider, storage_key
               FROM financeiro_pdaf_documentos
              WHERE escola_id = ? AND despesa_id IN (${phDesp})`,
        atual.grupo_rateio_uid
          ? [escolaId, ...idsDespesasRemover, atual.grupo_rateio_uid]
          : [escolaId, ...idsDespesasRemover]
      );
      docsParaApagarStorage = docs || [];
      if (docsParaApagarStorage.length > 0) {
        const idsDocs = docsParaApagarStorage.map((d) => Number(d.id));
        await db.query(
          `DELETE FROM financeiro_pdaf_documentos WHERE escola_id = ? AND id IN (${idsDocs.map(() => "?").join(",")})`,
          [escolaId, ...idsDocs]
        );
      }

      await db.query(
        `DELETE FROM financeiro_pdaf_despesas WHERE escola_id = ? AND id IN (${phDesp})`,
        [escolaId, ...idsDespesasRemover]
      );
    }

    await sincronizarSequenciaComprasTrimestre(
      db,
      escolaId,
      exercicioEfetivo,
      trimestreEfetivo,
      { ignorarVerificacaoBloqueio: true }
    );
    if (
      Number(atual.exercicio) !== Number(exercicioEfetivo) ||
      Number(atual.trimestre) !== Number(trimestreEfetivo)
    ) {
      await sincronizarSequenciaComprasTrimestre(
        db,
        escolaId,
        atual.exercicio,
        atual.trimestre,
        { ignorarVerificacaoBloqueio: true }
      );
    }

    for (const doc of docsParaApagarStorage) {
      try {
        const [[usoRest]] = await db.query(
          "SELECT COUNT(*) AS total FROM financeiro_pdaf_documentos WHERE storage_key = ?",
          [doc.storage_key]
        );
        if (Number(usoRest?.total || 0) === 0) {
          await removerArquivoPdafStorage(doc);
        }
      } catch {
        // Best-effort cleanup no storage
      }
    }

    return res.json({
      ok: true,
      escopo_aplicado: irmasSobreviventes.length > 0 ? "parcela" : "grupo",
      message:
        irmasSobreviventes.length > 0
          ? "Parcela do rateio removida com sucesso."
          : "Compra/despesa removida com sucesso.",
    });
  } catch (err) {
    console.error("[FINANCEIRO][DELETE /pdaf/despesas/:id]", err);
    return res.status(500).json({ ok: false, message: "Erro ao remover compra/despesa." });
  }
});

// Helper compartilhado (Escola + UNIAG): lê e mescla em 1 PDF os anexos informados por ID,
// restritos estritamente à escola informada (anti-IDOR) e ao mesmo card (tipo_doc).
export async function responderDossieMescladoPdaf(db, res, escolaId, idsRaw) {
  const ids = Array.from(
    new Set(
      String(idsRaw || "")
        .split(",")
        .map((s) => Number(String(s).trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  ).slice(0, 30);
  if (!escolaId || ids.length === 0) {
    return res.status(400).json({ ok: false, message: "Informe os documentos a mesclar." });
  }

  await ensureFinanceiroTables(db);
  const [rows] = await db.query(
    `SELECT id, escola_id, tipo_doc, nome_original, mime_type, storage_provider, storage_key
       FROM financeiro_pdaf_documentos
      WHERE escola_id = ? AND id IN (?)
      ORDER BY id ASC`,
    [escolaId, ids]
  );
  if (!rows || rows.length !== ids.length) {
    return res.status(404).json({ ok: false, message: "Um ou mais documentos não pertencem a esta unidade escolar." });
  }
  const tipos = new Set(rows.map((r) => r.tipo_doc));
  if (tipos.size > 1) {
    return res.status(400).json({ ok: false, message: "Só é possível mesclar arquivos do mesmo card do dossiê." });
  }

  const arquivos = [];
  for (const r of rows) {
    let buffer = null;
    try {
      buffer = await lerBufferDocumentoPdaf(r);
    } catch (e) {
      console.error("[PDAF][mesclar] falha ao ler doc", r.id, e?.message);
    }
    arquivos.push({ nome_original: r.nome_original, mime_type: r.mime_type, buffer });
  }

  const { buffer, paginas, avisos } = await mesclarArquivosDossiePdaf(arquivos);
  const rotulo =
    {
      OS_ORCAMENTOS: "OS_Orcamentos",
      NOTA_FISCAL: "Notas_Fiscais",
      COMPROVANTE: "Comprovantes",
      ATA_PRIORIDADE: "Ata_Prioridades",
    }[rows[0].tipo_doc] || "Dossie";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${rotulo}_mesclado_${rows.length}_arquivos.pdf"`);
  res.setHeader("X-Dossie-Paginas", String(paginas));
  res.setHeader("X-Dossie-Avisos", String(avisos.length));
  return res.send(buffer);
}

// 9.0) GET /api/financeiro/pdaf/documentos-mesclados?ids=1,2,3 — Vários arquivos do mesmo card em 1 PDF
router.get("/pdaf/documentos-mesclados", async (req, res) => {
  const db = req.db || pool;
  try {
    return await responderDossieMescladoPdaf(db, res, getEscolaId(req), req.query.ids);
  } catch (err) {
    console.error("[FINANCEIRO][GET /pdaf/documentos-mesclados]", err);
    return res.status(500).json({ ok: false, message: "Erro ao mesclar os documentos do dossiê." });
  }
});

// 9.1) GET /api/financeiro/pdaf/documentos/:docId/abrir — Gerar acesso seguro (Presigned URL S3 15min ou modo Blob)
router.get("/pdaf/documentos/:docId/abrir", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const docId = Number(req.params.docId);
  if (!escolaId || !docId) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[docRow]] = await db.query(
      `SELECT id, escola_id, nome_original, mime_type, storage_provider, storage_key
         FROM financeiro_pdaf_documentos
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [docId, escolaId]
    );
    if (!docRow) {
      return res.status(404).json({ ok: false, message: "Documento não encontrado nesta unidade escolar." });
    }

    const acesso = await gerarAcessoDocumentoPdaf(docRow, 900);
    return res.json(acesso);
  } catch (err) {
    console.error("[FINANCEIRO][GET /pdaf/documentos/:docId/abrir]", err);
    return res.status(500).json({
      ok: false,
      message: err?.message || "Erro ao gerar link seguro do documento.",
    });
  }
});

// 9.2) GET /api/financeiro/pdaf/documentos/:docId/conteudo — Stream binário autenticado (fallback local / download)
router.get("/pdaf/documentos/:docId/conteudo", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const docId = Number(req.params.docId);
  if (!escolaId || !docId) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[docRow]] = await db.query(
      `SELECT id, escola_id, nome_original, mime_type, storage_provider, storage_key
         FROM financeiro_pdaf_documentos
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [docId, escolaId]
    );
    if (!docRow) {
      return res.status(404).json({ ok: false, message: "Documento não encontrado." });
    }

    const buffer = await lerBufferDocumentoPdaf(docRow);
    const safeName = String(docRow.nome_original || "documento.pdf").replace(/[^\x20-\x7E]/g, "_");
    res.setHeader("Content-Type", docRow.mime_type || "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
    return res.send(buffer);
  } catch (err) {
    console.error("[FINANCEIRO][GET /pdaf/documentos/:docId/conteudo]", err);
    return res.status(500).json({ ok: false, message: "Erro ao ler conteúdo do documento." });
  }
});

// 9.3) DELETE /api/financeiro/pdaf/documentos/:docId — Remover um documento específico do dossiê
router.delete("/pdaf/documentos/:docId", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const docId = Number(req.params.docId);
  if (!escolaId || !docId) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[docRow]] = await db.query(
      `SELECT id, escola_id, exercicio, trimestre, tipo_doc, rendimento_mes, storage_provider, storage_key
         FROM financeiro_pdaf_documentos
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [docId, escolaId]
    );
    if (!docRow) {
      return res.status(404).json({ ok: false, message: "Documento não encontrado." });
    }

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, docRow.exercicio, docRow.trimestre);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível remover comprovantes de trimestre já enviado ou validado pela UNIAG.",
      });
    }

    await db.query("DELETE FROM financeiro_pdaf_documentos WHERE id = ? AND escola_id = ?", [docId, escolaId]);

    if (
      docRow.tipo_doc === "EXTRATO_RENDIMENTO" &&
      String(req.query?.zerar_valor || "") === "1" &&
      Number(docRow.rendimento_mes) >= 1 &&
      Number(docRow.rendimento_mes) <= 12
    ) {
      await db.query(
        `UPDATE financeiro_pdaf_rendimentos
            SET valor = 0, atualizado_por = ?
          WHERE escola_id = ? AND exercicio = ? AND mes = ?`,
        [getUsuarioLabel(req), escolaId, docRow.exercicio, Number(docRow.rendimento_mes)]
      );
    }

    const [[usoRestante]] = await db.query(
      "SELECT COUNT(*) AS total FROM financeiro_pdaf_documentos WHERE storage_key = ?",
      [docRow.storage_key]
    );
    if (Number(usoRestante?.total || 0) === 0) {
      await removerArquivoPdafStorage(docRow);
    }

    return res.json({ ok: true, message: "Documento removido com sucesso." });
  } catch (err) {
    console.error("[FINANCEIRO][DELETE /pdaf/documentos/:docId]", err);
    return res.status(500).json({ ok: false, message: "Erro ao remover documento." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 9.4) RECURSOS PRÓPRIOS (RESSARCIMENTO / RECOMPOSIÇÃO À CONTA DA UEx)
// - Permite ao gestor registrar ressarcimento em Custeio ou Capital com motivo e comprovante.
// - Competência (exercício + trimestre) derivada estritamente da Data do Depósito.
// - Recompõe Portaria/Emenda específica, Rendimentos ou rubrica própria no Ordinário.
// ══════════════════════════════════════════════════════════════════════════════
const DESTINOS_RECURSO_PROPRIO_VALIDOS = new Set([
  "PORTARIA",
  "RENDIMENTO",
  "ORDINARIO_PROPRIO",
]);

async function sincronizarPortariaRecursosProprios(
  db,
  escolaId,
  exercicio,
  criadoPor = null
) {
  const codigoRec = `REC-PROPRIOS/${exercicio}`;
  const [rowsRp] = await db.query(
    `SELECT id, DATE_FORMAT(data_deposito, '%Y-%m-%d') AS data_deposito
       FROM financeiro_pdaf_recursos_proprios
      WHERE escola_id = ? AND exercicio = ? AND destino_tipo = 'ORDINARIO_PROPRIO'
      ORDER BY data_deposito ASC, id ASC`,
    [escolaId, exercicio]
  );

  const [[portExist]] = await db.query(
    `SELECT id FROM financeiro_pdaf_portarias
      WHERE escola_id = ? AND exercicio = ? AND numero_portaria = ?
      LIMIT 1`,
    [escolaId, exercicio, codigoRec]
  );

  if (!rowsRp || rowsRp.length === 0) {
    if (portExist) {
      const [[usoDesp]] = await db.query(
        "SELECT COUNT(*) AS qtd FROM financeiro_pdaf_despesas WHERE escola_id = ? AND portaria_id = ?",
        [escolaId, portExist.id]
      );
      if (Number(usoDesp?.qtd || 0) === 0) {
        await db.query(
          "DELETE FROM financeiro_pdaf_portarias WHERE id = ? AND escola_id = ?",
          [portExist.id, escolaId]
        );
      }
    }
    return null;
  }

  const minData = rowsRp[0].data_deposito;
  const minTri = Math.ceil(Number(String(minData).slice(5, 7)) / 3) || 1;
  let portariaId = portExist ? Number(portExist.id) : null;

  if (!portariaId) {
    const [ins] = await db.query(
      `INSERT INTO financeiro_pdaf_portarias (
         escola_id, exercicio, tipo, numero_portaria, titulo_portaria,
         data_portaria, eh_reprogramado, trimestre_entrada,
         credito_custeio, credito_capital, data_pagamento_credito,
         observacoes, criado_por
       ) VALUES (?, ?, 'ORDINARIO', ?, 'RECURSOS PRÓPRIOS — RESSARCIMENTO UEx', ?, 0, ?, 0.00, 0.00, ?, 'Rubrica automática de Recursos Próprios', ?)`,
      [escolaId, exercicio, codigoRec, minData, minTri, minData, criadoPor]
    );
    portariaId = Number(ins.insertId);
  } else {
    await db.query(
      `UPDATE financeiro_pdaf_portarias
          SET data_portaria = ?, data_pagamento_credito = ?, trimestre_entrada = ?
        WHERE id = ? AND escola_id = ?`,
      [minData, minData, minTri, portariaId, escolaId]
    );
  }

  await db.query(
    `UPDATE financeiro_pdaf_recursos_proprios
        SET portaria_id = ?
      WHERE escola_id = ? AND exercicio = ? AND destino_tipo = 'ORDINARIO_PROPRIO'`,
    [portariaId, escolaId, exercicio]
  );

  return portariaId;
}

async function verificarAusenciaSaldoNegativoEscola(db, escolaId, anoReferencia) {
  const [[maxRow]] = await db.query(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(exercicio) FROM financeiro_pdaf_portarias WHERE escola_id = ?), ?),
       COALESCE((SELECT MAX(exercicio) FROM financeiro_pdaf_despesas WHERE escola_id = ?), ?),
       COALESCE((SELECT MAX(exercicio) FROM financeiro_pdaf_recursos_proprios WHERE escola_id = ?), ?)
     ) AS ano_max`,
    [escolaId, anoReferencia, escolaId, anoReferencia, escolaId, anoReferencia]
  );
  const anoMax = Math.max(Number(anoReferencia), Number(maxRow?.ano_max || anoReferencia));

  for (let ano = Number(anoReferencia); ano <= anoMax; ano++) {
    const dadosAno = await carregarDadosCompletosPdafEscola(db, escolaId, ano);
    for (let tri = 1; tri <= 4; tri++) {
      const tObj = dadosAno?.trimestres?.[tri];
      if (!tObj) continue;
      for (const l of [
        ...(tObj.ordinario?.linhas || []),
        ...(tObj.emendas?.linhas || []),
      ]) {
        if (Number(l.saldo_custeio || 0) < -0.005) {
          return {
            ok: false,
            message: `Operação bloqueada: remover ou reduzir este ressarcimento deixaria a Portaria ${l.numero_portaria} com saldo de Custeio negativo (${formatarMoedaBRBackend(
              l.saldo_custeio
            )}) no ${tri}º Trimestre/${ano}, pois já há despesa consumindo esse valor.`,
          };
        }
        if (Number(l.saldo_capital || 0) < -0.005) {
          return {
            ok: false,
            message: `Operação bloqueada: remover ou reduzir este ressarcimento deixaria a Portaria ${l.numero_portaria} com saldo de Capital negativo (${formatarMoedaBRBackend(
              l.saldo_capital
            )}) no ${tri}º Trimestre/${ano}, pois já há despesa consumindo esse valor.`,
          };
        }
      }
      if (Number(tObj.rendimentos?.saldo_custeio || 0) < -0.005) {
        return {
          ok: false,
          message: `Operação bloqueada: o saldo de Rendimentos (Custeio) ficaria negativo (${formatarMoedaBRBackend(
            tObj.rendimentos.saldo_custeio
          )}) no ${tri}º Trimestre/${ano}.`,
        };
      }
      if (Number(tObj.rendimentos?.saldo_capital || 0) < -0.005) {
        return {
          ok: false,
          message: `Operação bloqueada: o saldo de Rendimentos (Capital) ficaria negativo (${formatarMoedaBRBackend(
            tObj.rendimentos.saldo_capital
          )}) no ${tri}º Trimestre/${ano}.`,
        };
      }
    }
  }
  return { ok: true };
}

router.post("/pdaf/recursos-proprios", maybeMultipartDossie, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const body = req.body || {};
  const compData = extrairCompetenciaEstritaDataPagamento(body.data_deposito);
  if (!compData.ok) {
    return res.status(400).json({
      ok: false,
      message: compData.message.replace("Data de Pagamento", "Data do Depósito"),
    });
  }
  const dataIso = compData.dataIso;
  const ano = compData.exercicio;
  const trimestre = compData.trimestre;

  const valorCents = toCents(body.valor);
  if (valorCents <= 0) {
    return res.status(400).json({
      ok: false,
      message: "Informe um valor ressarcido maior que zero.",
    });
  }

  const natureza =
    String(body.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
      ? "CAPITAL"
      : "CUSTEIO";
  const destinoTipo = String(body.destino_tipo || "PORTARIA").toUpperCase().trim();
  if (!DESTINOS_RECURSO_PROPRIO_VALIDOS.has(destinoTipo)) {
    return res.status(400).json({
      ok: false,
      message: "Selecione a fonte que receberá a recomposição de Recursos Próprios.",
    });
  }

  const motivoLimpo = String(body.motivo || "").trim();
  if (motivoLimpo.length < 5) {
    return res.status(400).json({
      ok: false,
      message: "Relate o motivo do ressarcimento com Recursos Próprios (mínimo de 5 caracteres).",
    });
  }

  try {
    await ensureFinanceiroTables(db);

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, ano, trimestre);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: `O ${trimestre}º Trimestre/${ano} já consta enviado/validado (${statusBloq}) e não permite inclusão de ressarcimento sem reabertura.`,
      });
    }

    let portariaId = null;
    if (destinoTipo === "PORTARIA") {
      portariaId = Number(body.portaria_id || 0);
      if (!portariaId) {
        return res.status(400).json({
          ok: false,
          message: "Selecione a Portaria ou Emenda cujo saldo será recomposto.",
        });
      }
      const [[portRow]] = await db.query(
        `SELECT id, tipo, numero_portaria, exercicio,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito
           FROM financeiro_pdaf_portarias
          WHERE id = ? AND escola_id = ? AND exercicio <= ?
          LIMIT 1`,
        [portariaId, escolaId, ano]
      );
      if (!portRow) {
        return res.status(404).json({
          ok: false,
          message: "A Portaria selecionada não pertence a esta unidade escolar/exercício.",
        });
      }
      const dtCredPort = resolverDataCreditoEfetivaPortaria(portRow);
      if (dtCredPort && dataIso < dtCredPort) {
        return res.status(422).json({
          ok: false,
          code: "DEPOSITO_ANTERIOR_CREDITO_PORTARIA",
          message: `A Data do Depósito (${formatarDataCurtaBR(
            dataIso
          )}) não pode ser anterior ao crédito original em conta da Portaria ${
            portRow.numero_portaria
          } (${formatarDataCurtaBR(dtCredPort)}).`,
        });
      }
    }

    const checkDup = await verificarDuplicidadesDossieEscola({
      db,
      escolaId,
      filesObj: req.files,
    });
    if (checkDup.duplicidades.length > 0) {
      const primeiro = checkDup.duplicidades[0];
      return res.status(409).json({
        ok: false,
        code: "DOCUMENTO_DUPLICADO",
        duplicidades: checkDup.duplicidades,
        message: primeiro.motivo,
      });
    }

    const criadoPor = getUsuarioLabel(req);
    await db.query("START TRANSACTION");

    const [ins] = await db.query(
      `INSERT INTO financeiro_pdaf_recursos_proprios (
         escola_id, exercicio, trimestre, data_deposito,
         destino_tipo, portaria_id, natureza, valor, motivo, criado_por
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        escolaId,
        ano,
        trimestre,
        dataIso,
        destinoTipo,
        portariaId,
        natureza,
        centsToDecimal(valorCents),
        motivoLimpo,
        criadoPor,
      ]
    );
    const rpId = Number(ins.insertId);

    if (destinoTipo === "ORDINARIO_PROPRIO") {
      await sincronizarPortariaRecursosProprios(db, escolaId, ano, criadoPor);
    }

    const documentosIds = await salvarArquivosDoRequestNoBanco({
      db,
      filesObj: req.files,
      assinaturasMap: checkDup.assinaturasCalculadas,
      cnpjEscola: checkDup.cnpjEscola,
      escolaId,
      exercicio: ano,
      trimestre,
      recursoProprioId: rpId,
      criadoPor,
    });

    await db.query("COMMIT");

    return res.status(201).json({
      ok: true,
      id: rpId,
      exercicio: ano,
      trimestre,
      documentos_ids: documentosIds,
      message: `Ressarcimento com Recursos Próprios (${
        natureza === "CAPITAL" ? "Capital" : "Custeio"
      } • ${formatarMoedaBRBackend(
        centsToDecimal(valorCents)
      )}) registrado com sucesso no ${trimestre}º Trimestre/${ano}.`,
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][POST /pdaf/recursos-proprios]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao registrar ressarcimento com Recursos Próprios.",
    });
  }
});

router.put("/pdaf/recursos-proprios/:id", maybeMultipartDossie, async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  const body = req.body || {};
  const compData = extrairCompetenciaEstritaDataPagamento(body.data_deposito);
  if (!compData.ok) {
    return res.status(400).json({
      ok: false,
      message: compData.message.replace("Data de Pagamento", "Data do Depósito"),
    });
  }
  const dataIso = compData.dataIso;
  const ano = compData.exercicio;
  const novoTrimestre = compData.trimestre;

  const valorCents = toCents(body.valor);
  if (valorCents <= 0) {
    return res.status(400).json({
      ok: false,
      message: "Informe um valor ressarcido maior que zero.",
    });
  }

  const natureza =
    String(body.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
      ? "CAPITAL"
      : "CUSTEIO";
  const destinoTipo = String(body.destino_tipo || "PORTARIA").toUpperCase().trim();
  if (!DESTINOS_RECURSO_PROPRIO_VALIDOS.has(destinoTipo)) {
    return res.status(400).json({
      ok: false,
      message: "Selecione a fonte que receberá a recomposição de Recursos Próprios.",
    });
  }

  const motivoLimpo = String(body.motivo || "").trim();
  if (motivoLimpo.length < 5) {
    return res.status(400).json({
      ok: false,
      message: "Relate o motivo do ressarcimento com Recursos Próprios (mínimo de 5 caracteres).",
    });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      "SELECT id, exercicio, trimestre, destino_tipo, portaria_id FROM financeiro_pdaf_recursos_proprios WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Registro de Recursos Próprios não encontrado." });
    }

    const bloqAnt = await verificarTrimestreBloqueado(db, escolaId, atual.exercicio, atual.trimestre);
    const bloqNovo = await verificarTrimestreBloqueado(db, escolaId, ano, novoTrimestre);
    if (bloqAnt || bloqNovo) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível editar ressarcimentos vinculados a trimestre já enviado ou validado pela UNIAG.",
      });
    }

    let portariaId = null;
    if (destinoTipo === "PORTARIA") {
      portariaId = Number(body.portaria_id || 0);
      if (!portariaId) {
        return res.status(400).json({
          ok: false,
          message: "Selecione a Portaria ou Emenda cujo saldo será recomposto.",
        });
      }
      const [[portRow]] = await db.query(
        `SELECT id, tipo, numero_portaria, exercicio,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito
           FROM financeiro_pdaf_portarias
          WHERE id = ? AND escola_id = ? AND exercicio <= ?
          LIMIT 1`,
        [portariaId, escolaId, ano]
      );
      if (!portRow) {
        return res.status(404).json({
          ok: false,
          message: "A Portaria selecionada não pertence a esta unidade escolar/exercício.",
        });
      }
      const dtCredPort = resolverDataCreditoEfetivaPortaria(portRow);
      if (dtCredPort && dataIso < dtCredPort) {
        return res.status(422).json({
          ok: false,
          code: "DEPOSITO_ANTERIOR_CREDITO_PORTARIA",
          message: `A Data do Depósito (${formatarDataCurtaBR(
            dataIso
          )}) não pode ser anterior ao crédito original em conta da Portaria ${
            portRow.numero_portaria
          } (${formatarDataCurtaBR(dtCredPort)}).`,
        });
      }
    }

    const checkDup = await verificarDuplicidadesDossieEscola({
      db,
      escolaId,
      filesObj: req.files,
      ignorarRecursoProprioId: id,
    });
    if (checkDup.duplicidades.length > 0) {
      const primeiro = checkDup.duplicidades[0];
      return res.status(409).json({
        ok: false,
        code: "DOCUMENTO_DUPLICADO",
        duplicidades: checkDup.duplicidades,
        message: primeiro.motivo,
      });
    }

    const criadoPor = getUsuarioLabel(req);
    await db.query("START TRANSACTION");

    await db.query(
      `UPDATE financeiro_pdaf_recursos_proprios
          SET exercicio = ?, trimestre = ?, data_deposito = ?,
              destino_tipo = ?, portaria_id = ?, natureza = ?,
              valor = ?, motivo = ?
        WHERE id = ? AND escola_id = ?`,
      [
        ano,
        novoTrimestre,
        dataIso,
        destinoTipo,
        portariaId,
        natureza,
        centsToDecimal(valorCents),
        motivoLimpo,
        id,
        escolaId,
      ]
    );

    if (
      destinoTipo === "ORDINARIO_PROPRIO" ||
      String(atual.destino_tipo || "").toUpperCase() === "ORDINARIO_PROPRIO"
    ) {
      await sincronizarPortariaRecursosProprios(db, escolaId, Number(atual.exercicio), criadoPor);
      if (Number(atual.exercicio) !== Number(ano)) {
        await sincronizarPortariaRecursosProprios(db, escolaId, ano, criadoPor);
      }
    }

    await db.query(
      `UPDATE financeiro_pdaf_documentos
          SET exercicio = ?, trimestre = ?
        WHERE escola_id = ? AND recurso_proprio_id = ?`,
      [ano, novoTrimestre, escolaId, id]
    );

    const integridade = await verificarAusenciaSaldoNegativoEscola(
      db,
      escolaId,
      Math.min(Number(atual.exercicio), ano)
    );
    if (!integridade.ok) {
      await db.query("ROLLBACK");
      return res.status(422).json({
        ok: false,
        code: "SALDO_NEGATIVO_POS_ALTERACAO_RP",
        message: integridade.message,
      });
    }

    const documentosIds = await salvarArquivosDoRequestNoBanco({
      db,
      filesObj: req.files,
      assinaturasMap: checkDup.assinaturasCalculadas,
      cnpjEscola: checkDup.cnpjEscola,
      escolaId,
      exercicio: ano,
      trimestre: novoTrimestre,
      recursoProprioId: id,
      criadoPor,
    });

    await db.query("COMMIT");

    return res.json({
      ok: true,
      id,
      exercicio: ano,
      trimestre: novoTrimestre,
      documentos_ids: documentosIds,
      message: `Ressarcimento com Recursos Próprios atualizado no ${novoTrimestre}º Trimestre/${ano}.`,
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][PUT /pdaf/recursos-proprios/:id]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao atualizar ressarcimento com Recursos Próprios.",
    });
  }
});

router.delete("/pdaf/recursos-proprios/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const id = Number(req.params.id);
  if (!escolaId || !id) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureFinanceiroTables(db);
    const [[atual]] = await db.query(
      "SELECT id, exercicio, trimestre, destino_tipo FROM financeiro_pdaf_recursos_proprios WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Registro não encontrado." });
    }

    const statusBloq = await verificarTrimestreBloqueado(db, escolaId, atual.exercicio, atual.trimestre);
    if (statusBloq) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível remover ressarcimentos de trimestre já enviado ou validado pela UNIAG.",
      });
    }

    const [docs] = await db.query(
      "SELECT id, storage_provider, storage_key FROM financeiro_pdaf_documentos WHERE escola_id = ? AND recurso_proprio_id = ?",
      [escolaId, id]
    );

    await db.query("START TRANSACTION");

    await db.query(
      "DELETE FROM financeiro_pdaf_recursos_proprios WHERE id = ? AND escola_id = ?",
      [id, escolaId]
    );

    if (String(atual.destino_tipo || "").toUpperCase() === "ORDINARIO_PROPRIO") {
      await sincronizarPortariaRecursosProprios(
        db,
        escolaId,
        Number(atual.exercicio),
        getUsuarioLabel(req)
      );
    }

    const integridade = await verificarAusenciaSaldoNegativoEscola(
      db,
      escolaId,
      Number(atual.exercicio)
    );
    if (!integridade.ok) {
      await db.query("ROLLBACK");
      return res.status(422).json({
        ok: false,
        code: "SALDO_NEGATIVO_POS_EXCLUSAO_RP",
        message: integridade.message,
      });
    }

    if (docs && docs.length > 0) {
      await db.query(
        "DELETE FROM financeiro_pdaf_documentos WHERE escola_id = ? AND recurso_proprio_id = ?",
        [escolaId, id]
      );
    }

    await db.query("COMMIT");

    for (const doc of docs || []) {
      await removerArquivoPdafStorage(doc);
    }

    return res.json({
      ok: true,
      message: "Ressarcimento de Recursos Próprios removido com sucesso.",
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][DELETE /pdaf/recursos-proprios/:id]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao remover ressarcimento de Recursos Próprios.",
    });
  }
});

// 10) POST /api/financeiro/pdaf/trimestres/:trimestre/enviar — Submeter Trimestre à UNIAG (Pré-SEI)
router.post("/pdaf/trimestres/:trimestre/enviar", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const trimestre = Number(req.params.trimestre);
  const exercicio = parseExercicio(req.body?.exercicio);

  if (!escolaId || ![1, 2, 3, 4].includes(trimestre)) {
    return res.status(400).json({ ok: false, message: "Trimestre inválido." });
  }

  try {
    const dados = await carregarDadosCompletosPdafEscola(db, escolaId, exercicio);
    const dadosTri = dados.trimestres?.[trimestre];
    if (!dadosTri) {
      return res.status(404).json({ ok: false, message: "Dados do trimestre não localizados." });
    }

    if (dadosTri.status === "VALIDADO_SEI") {
      return res.status(409).json({
        ok: false,
        message: "Este trimestre já foi validado pela UNIAG para autuação no SEI.",
      });
    }

    const statusAnteriorEnvio = String(dadosTri.status || "EM_ELABORACAO").toUpperCase();
    if (!STATUS_ESCOLA_PODE_ENVIAR.has(statusAnteriorEnvio)) {
      return res.status(409).json({
        ok: false,
        message: "Este trimestre já está com a UNIAG (enviado, em conferência ou conferido). Aguarde a análise.",
      });
    }

    if (dadosTri.pode_enviar_ordem === false) {
      return res.status(409).json({
        ok: false,
        code: "ORDEM_CRONOLOGICA_TRIMESTRE",
        trimestre_pendente: dadosTri.trimestre_anterior_pendente || null,
        message:
          dadosTri.motivo_bloqueio_ordem_envio ||
          "Respeite a ordem cronológica: envie os trimestres anteriores à UNIAG antes de submeter este trimestre.",
      });
    }

    const errosBloqueantes = (dadosTri.pendencias || []).filter((p) => p.nivel === "ERRO");
    if (errosBloqueantes.length > 0) {
      return res.status(422).json({
        ok: false,
        message: `Corrija ${errosBloqueantes.length} pendência(s) obrigatória(s) antes de enviar à UNIAG.`,
        pendencias: errosBloqueantes,
      });
    }

    const procSei = req.body?.processo_sei_prestacao
      ? String(req.body.processo_sei_prestacao).trim()
      : null;
    const obsEscola = req.body?.observacoes_escola
      ? String(req.body.observacoes_escola).trim()
      : null;

    await db.query(
      `INSERT INTO financeiro_pdaf_prestacoes (
         escola_id, exercicio, trimestre, status,
         processo_sei_prestacao, observacoes_escola,
         enviado_por, enviado_em
       ) VALUES (?, ?, ?, 'ENVIADO_UNIAG', ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         status = 'ENVIADO_UNIAG',
         processo_sei_prestacao = COALESCE(VALUES(processo_sei_prestacao), processo_sei_prestacao),
         observacoes_escola = VALUES(observacoes_escola),
         enviado_por = VALUES(enviado_por),
         enviado_em = NOW()`,
      [escolaId, exercicio, trimestre, procSei, obsEscola, getUsuarioLabel(req)]
    );

    await registrarHistoricoPrestacao(db, {
      escolaId,
      exercicio,
      trimestre,
      origem: "ESCOLA",
      acao: statusAnteriorEnvio === "EM_DILIGENCIA" ? "REENVIO_POS_DILIGENCIA" : "ENVIO_UNIAG",
      statusAnterior: statusAnteriorEnvio,
      statusNovo: "ENVIADO_UNIAG",
      parecer: obsEscola,
      processoSei: procSei,
      usuarioId: req.user?.usuario_id || req.user?.usuarioId || req.user?.id || null,
      usuarioNome: req.user?.nome || getUsuarioLabel(req),
      perfil: req.user?.perfil || req.user?.scope || null,
      ip: String(req.headers?.["x-forwarded-for"] || req.ip || "").split(",")[0].trim(),
    });

    return res.json({
      ok: true,
      message: `${trimestre}º Trimestre/${exercicio} enviado para Pré-Análise da UNIAG com sucesso!`,
    });
  } catch (err) {
    console.error("[FINANCEIRO][ENVIAR TRIMESTRE]", err);
    return res.status(500).json({ ok: false, message: "Erro ao enviar trimestre para a UNIAG." });
  }
});

// 11) POST /api/financeiro/pdaf/trimestres/:trimestre/reabrir — Retomar edição antes do recebimento oficial UNIAG
//     Blindagem Transacional (FOR UPDATE):
//       - REGRA 1: permitido somente enquanto status === 'ENVIADO_UNIAG'
//       - REGRA 2: bloqueado imediatamente após a servidora/chefe clicar em Receber/Iniciar Análise ('EM_ANALISE'+)
//       - ANTI-CASCATA: bloqueado se qualquer trimestre posterior já estiver enviado/em análise/validado na UNIAG
router.post("/pdaf/trimestres/:trimestre/reabrir", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const trimestre = Number(req.params.trimestre);
  const exercicio = parseExercicio(req.body?.exercicio);

  if (!escolaId || ![1, 2, 3, 4].includes(trimestre)) {
    return res.status(400).json({ ok: false, message: "Trimestre inválido." });
  }

  let conn = null;
  try {
    await ensureFinanceiroTables(db);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");

    const [prestacoesRows] = await conn.query(
      `SELECT exercicio, trimestre, status
         FROM financeiro_pdaf_prestacoes
        WHERE escola_id = ?
          AND (exercicio > ? OR (exercicio = ? AND trimestre >= ?))
        FOR UPDATE`,
      [escolaId, exercicio, exercicio, trimestre]
    );

    const linhaAlvo = (prestacoesRows || []).find(
      (r) => Number(r.exercicio) === Number(exercicio) && Number(r.trimestre) === Number(trimestre)
    );
    const aval = avaliarPermissaoRetomadaEdicaoTrimestre({
      exercicio,
      trimestre,
      statusAtual: linhaAlvo?.status || "EM_ELABORACAO",
      todasPrestacoesEscola: prestacoesRows || [],
    });

    if (!aval.podeRetomar) {
      await conn.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        code: aval.code,
        message:
          aval.motivo ||
          "Apenas trimestres aguardando recebimento inicial da UNIAG podem ser retomados pela escola.",
      });
    }

    await conn.query(
      "UPDATE financeiro_pdaf_prestacoes SET status = 'EM_ELABORACAO' WHERE escola_id = ? AND exercicio = ? AND trimestre = ?",
      [escolaId, exercicio, trimestre]
    );
    await conn.query("COMMIT");

    await registrarHistoricoPrestacao(db, {
      escolaId,
      exercicio,
      trimestre,
      origem: "ESCOLA",
      acao: "RETOMADA_EDICAO",
      statusAnterior: "ENVIADO_UNIAG",
      statusNovo: "EM_ELABORACAO",
      usuarioId: req.user?.usuario_id || req.user?.usuarioId || req.user?.id || null,
      usuarioNome: req.user?.nome || getUsuarioLabel(req),
      perfil: req.user?.perfil || req.user?.scope || null,
      ip: String(req.headers?.["x-forwarded-for"] || req.ip || "").split(",")[0].trim(),
    });

    return res.json({
      ok: true,
      message: `Edição do ${trimestre}º Trimestre/${exercicio} retomada com sucesso.`,
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[FINANCEIRO][REABRIR TRIMESTRE]", err);
    return res.status(500).json({ ok: false, message: "Erro ao retomar a edição do trimestre." });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

// 12) GET /api/financeiro/pdaf/exportar-xlsx?exercicio=YYYY — Exportar Planilha Oficial de 5 Abas (Padrão SEEDF / SEI)
router.get("/pdaf/exportar-xlsx", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    const dadosPdaf = await carregarDadosCompletosPdafEscola(db, escolaId, req.query?.exercicio);
    const buffer = gerarBufferPlanilhaPdaf(dadosPdaf);
    const apelidoLimpo = String(dadosPdaf?.uex?.escola_apelido || `ESCOLA_${escolaId}`)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .toUpperCase();
    const filename = `UEx_CONTROLE_DE_DESPESAS_${dadosPdaf.exercicio}_${apelidoLimpo}.xlsx`;

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    console.error("[FINANCEIRO][EXPORTAR XLSX]", err);
    return res.status(500).json({ ok: false, message: "Erro ao gerar planilha oficial de prestação de contas." });
  }
});

// 13) GET /api/financeiro/pdaf/exportar-pdf?exercicio=YYYY&trimestre=1..4 — Exportar Demonstrativo Oficial em PDF (Padrão SEI-GDF)
router.get("/pdaf/exportar-pdf", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    const exercicio = parseExercicio(req.query?.exercicio);
    const trimestre = parseTrimestre(req.query?.trimestre);
    const modo =
      String(req.query?.modo || "trimestre").toLowerCase().trim() === "anual"
        ? "anual"
        : "trimestre";
    const disposition =
      String(req.query?.disposition || "").toLowerCase().trim() === "inline"
        ? "inline"
        : "attachment";

    const [dadosPdaf, logos] = await Promise.all([
      carregarDadosCompletosPdafEscola(db, escolaId, exercicio),
      getEscolaLogos(escolaId),
    ]);

    const buffer = await gerarBufferPdfPdaf(dadosPdaf, {
      trimestre,
      modo,
      logos,
    });

    const apelidoLimpo = String(dadosPdaf?.uex?.escola_apelido || `ESCOLA_${escolaId}`)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .toUpperCase();
    const sufixoPeriodo = modo === "anual" ? "ANUAL" : `${trimestre}TRI`;
    const filename = `SEI_PDAF_${dadosPdaf.exercicio}_${sufixoPeriodo}_${apelidoLimpo}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${disposition}; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    console.error("[FINANCEIRO][EXPORTAR PDF]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao gerar demonstrativo oficial em PDF para o SEI-GDF.",
    });
  }
});

export default router;
