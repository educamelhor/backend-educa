// routes/cre.js
// ============================================================================
// MÓDULO CRE — Coordenações Regionais de Ensino (SEEDF)
// Ambiente isolado (scope: "cre" + verificarRegional)
// Escopo Operacional (Passo 1 + Passo 2B):
//   1. Gabinete Regional (/api/cre/gabinete) — Visão executiva consolidada da Rede CRE
//   2. UNIAG (/api/cre/uniag/*) — Fluxo Trimestral de Pré-Auditoria SEI do PDAF:
//      - Consolidação trimestral por escola (Portarias, Emendas, Rendimentos, Despesas)
//      - Decisão institucional UNIAG (EM_ANALISE, EM_DILIGENCIA com parecer, VALIDADO_SEI)
//      - Exportação idêntica da Planilha Oficial .xlsx de 5 Abas (Padrão SEEDF)
// ============================================================================

import express from "express";
import fs from "fs";
import path, { dirname as _dirname } from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import pool from "../db.js";
import { ensureContabilidadeSchema } from "../services/contabilidadeSchemaService.js";
import {
  ensureFinanceiroTables,
  ANO_MARCO_ZERO_PDAF,
  parseExercicio,
  extrairCompetenciaEstritaDataPagamento,
  toCents,
  centsToDecimal,
  calcularExercicioCompletoPdaf,
  resolverCadeiaMultiAnualPdaf,
  carregarDadosCompletosPdafEscola,
  gerarBufferPlanilhaPdaf,
  responderDossieMescladoPdaf,
} from "./financeiro.js";
import {
  CARGOS_CRE_LABELS,
  exigirCargoRegional,
  exigirChefiaUniag,
  exigirModuloCre,
} from "../middleware/verificarRegional.js";
import {
  ACOES_UNIAG,
  STATUS_PRESTACAO_LABELS,
  ensureCreUniagSchema,
  isChefiaUniag,
  resolverEscopoUniag,
  verificarEscolaNoEscopoUniag,
  carregarSituacaoPagamentoEscolas,
  carregarResponsaveisEscolas,
  registrarHistoricoPrestacao,
  registrarAuditoriaUniag,
  normalizarChavePortariaComparacao,
  conciliarPortariasDodfEscolaTrimestre,
  montarRelatorioConferenciaUniagTrimestre,
  getIpReq,
} from "../services/creUniagService.js";
import creUniagEquipeRouter from "./creUniagEquipe.js";
import {
  gerarAcessoDocumentoPdaf,
  lerBufferDocumentoPdaf,
} from "../services/pdafStorageService.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import { gerarBufferPdfPdaf } from "../services/pdafPdfService.js";
import { extrairPortariasDodfBuffer } from "../services/pdafDodfExtractor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = _dirname(__filename);

const router = express.Router();

// ── Equipe UNIAG & Carteiras (exclusivo da Chefia) ──
router.use(creUniagEquipeRouter);

// ── Escopo Zero-Trust para TODA rota de escola da UNIAG ──
// Chefia: qualquer escola da Regional | Servidor(a): somente carteira ∩ PDAF contratado
router.use("/uniag/escolas/:escolaId", async (req, res, next) => {
  try {
    const modulosCre = Array.isArray(req.modulos_cre) ? req.modulos_cre : [];
    if (!modulosCre.includes("cre.uniag")) {
      return res.status(403).json({ ok: false, message: "Módulo UNIAG não habilitado para o seu cargo nesta Regional." });
    }
    const verif = await verificarEscolaNoEscopoUniag(req.db || pool, req, req.params.escolaId);
    if (!verif.ok) return res.status(verif.status).json({ ok: false, message: verif.message });
    return next();
  } catch (err) {
    console.error("[CRE][ESCOPO UNIAG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao validar o escopo da UNIAG." });
  }
});

function getGestorCreLabel(req) {
  const nome = String(req.cre_usuario?.nome || req.user?.nome || "").trim();
  const cargo = String(req.cargo_label || req.cargo_regional || "UNIAG/CRE").trim();
  if (nome && cargo) return `${nome} (${cargo})`;
  return nome || cargo;
}

// Somente trimestres oficialmente encaminhados pela escola/contabilidade à UNIAG
// (status !== 'EM_ELABORACAO') podem expor saldos, lançamentos, relatórios ou anexos.
export const STATUS_TRIMESTRE_VISIVEL_UNIAG = new Set([
  "ENVIADO_UNIAG",
  "EM_ANALISE",
  "CONFERIDO_UNIAG",
  "EM_DILIGENCIA",
  "VALIDADO_SEI",
]);

export function trimestreEstaEncaminhadoParaUniag(statusRaw) {
  return STATUS_TRIMESTRE_VISIVEL_UNIAG.has(
    String(statusRaw || "EM_ELABORACAO").toUpperCase().trim()
  );
}

/**
 * Governança de Custódia Hierárquica UNIAG (Contador/Escola -> Servidor(a) -> Chefia):
 *  - Nenhum perfil da UNIAG enxerga trimestres não enviados pela escola ('EM_ELABORACAO').
 *  - Servidor(a) da UNIAG enxerga os trimestres enviados das escolas da sua própria carteira.
 *  - Chefia da UNIAG: quando a escola pertence à carteira de um(a) servidor(a) subordinado(a)
 *    (`responsavelId` preenchido e diferente do `meuUsuarioId` da Chefe), a Chefe só visualiza
 *    e atua no trimestre após o(a) servidor(a) encaminhar à Chefia ('CONFERIDO_UNIAG' ou 'VALIDADO_SEI').
 *    Se a escola estiver na carteira pessoal da própria Chefe ou sem responsável atribuído,
 *    a Chefe visualiza desde 'ENVIADO_UNIAG'.
 */
export function trimestreVisivelParaGestorUniag({
  status,
  responsavelId = null,
  ehChefia = false,
  meuUsuarioId = 0,
}) {
  const st = String(status || "EM_ELABORACAO").toUpperCase().trim();
  if (!trimestreEstaEncaminhadoParaUniag(st)) return false;

  if (!ehChefia) {
    return true;
  }

  const respIdNum = responsavelId ? Number(responsavelId) : 0;
  const meuIdNum = meuUsuarioId ? Number(meuUsuarioId) : 0;
  const atribuidaAServidorSubordinado = respIdNum > 0 && respIdNum !== meuIdNum;

  if (atribuidaAServidorSubordinado) {
    return st === "CONFERIDO_UNIAG" || st === "VALIDADO_SEI";
  }

  return true;
}

async function obterResponsavelAtivoEscolaUniag(db, regionalId, escolaId) {
  await ensureCreUniagSchema(db);
  const [[row]] = await db.query(
    `SELECT c.servidor_id, u.nome AS servidor_nome
       FROM cre_uniag_carteira c
       JOIN usuarios u ON u.id = c.servidor_id
      WHERE c.regional_id = ? AND c.escola_id = ? AND c.ativo = 1
      LIMIT 1`,
    [Number(regionalId), Number(escolaId)]
  );
  return row
    ? { servidor_id: Number(row.servidor_id), servidor_nome: row.servidor_nome || null }
    : null;
}

async function validarAcessoTrimestreParaGestorAtual(db, req, escolaId, exercicio, trimestre) {
  const st = await obterStatusTrimestrePrestacaoEscola(db, escolaId, exercicio, trimestre);
  if (!trimestreEstaEncaminhadoParaUniag(st)) {
    return {
      ok: false,
      statusHttp: 403,
      message: `Acesso bloqueado: o ${trimestre}º Trimestre/${exercicio} ainda não foi encaminhado pela escola/contabilidade para análise da UNIAG.`,
    };
  }
  const ehChefia = isChefiaUniag(req);
  const meuUsuarioId = Number(req.cre_usuario?.id || 0);
  const resp = ehChefia
    ? await obterResponsavelAtivoEscolaUniag(db, req.regional_id, escolaId)
    : null;
  const visivel = trimestreVisivelParaGestorUniag({
    status: st,
    responsavelId: resp?.servidor_id || null,
    ehChefia,
    meuUsuarioId,
  });
  if (!visivel) {
    return {
      ok: false,
      statusHttp: 403,
      message: `Acesso aguardando encaminhamento: o ${trimestre}º Trimestre/${exercicio} está em conferência com ${resp?.servidor_nome || "o(a) servidor(a) responsável"} e ainda não foi encaminhado à Chefia da UNIAG.`,
    };
  }
  return { ok: true, statusPrestacao: st, responsavel: resp };
}

async function obterStatusTrimestrePrestacaoEscola(db, escolaId, exercicio, trimestre) {
  const [[row]] = await db.query(
    `SELECT status
       FROM financeiro_pdaf_prestacoes
      WHERE escola_id = ? AND exercicio = ? AND trimestre = ?
      LIMIT 1`,
    [Number(escolaId), Number(exercicio), Number(trimestre)]
  );
  return String(row?.status || "EM_ELABORACAO").toUpperCase().trim();
}

/**
 * Filtro Zero-Trust na origem para visão da Regional / UNIAG:
 * Remove integralmente saldos, portarias, rendimentos, despesas, recursos próprios e relatórios
 * de qualquer trimestre que ainda esteja em elaboração interna ('EM_ELABORACAO', não enviado).
 */
export function sanitizarDadosPdafParaVisaoUniag(
  dadosPdaf,
  { responsavelId = null, ehChefia = false, meuUsuarioId = 0 } = {}
) {
  if (!dadosPdaf || typeof dadosPdaf !== "object") return dadosPdaf;

  const trimestresEncaminhadosSet = new Set();
  let maiorTriEncaminhado = 0;

  for (let t = 1; t <= 4; t++) {
    const triOrig = dadosPdaf?.trimestres?.[t];
    const st = String(triOrig?.status || "EM_ELABORACAO").toUpperCase().trim();
    const encaminhado = trimestreEstaEncaminhadoParaUniag(st);
    const visivel = trimestreVisivelParaGestorUniag({
      status: st,
      responsavelId,
      ehChefia,
      meuUsuarioId,
    });
    if (visivel) {
      trimestresEncaminhadosSet.add(t);
      if (t > maiorTriEncaminhado) maiorTriEncaminhado = t;
      if (triOrig) {
        triOrig.encaminhado_uniag = true;
        triOrig.visivel_uniag = true;
      }
    } else if (dadosPdaf?.trimestres) {
      dadosPdaf.trimestres[t] = {
        trimestre: t,
        titulo: triOrig?.titulo || `${t}º TRIMESTRE / ${dadosPdaf.exercicio || ""}`,
        periodo: triOrig?.periodo || "",
        status: encaminhado ? st : "EM_ELABORACAO",
        encaminhado_uniag: encaminhado,
        visivel_uniag: false,
        motivo_oculto_uniag: encaminhado
          ? "Este trimestre está em conferência com o(a) servidor(a) responsável e ainda não foi encaminhado à Chefia da UNIAG."
          : "Este trimestre ainda não foi encaminhado oficialmente pela escola/contabilidade para análise da UNIAG.",
        prestacao: null,
        saldos_topo: null,
        ordinario: { linhas: [], totais: {} },
        emendas: { linhas: [], totais: {} },
        rendimentos: null,
        despesas: [],
        recursos_proprios: [],
        recursos_proprios_totais: { custeio: 0, capital: 0, total: 0 },
        pendencias: [],
        alertas_ocr_auditoria: [],
        relatorio_conferencia_uniag: null,
      };
    }
  }

  dadosPdaf.trimestres_encaminhados = Array.from(trimestresEncaminhadosSet).sort((a, b) => a - b);

  if (trimestresEncaminhadosSet.size === 0) {
    dadosPdaf.portarias = [];
    dadosPdaf.portarias_nativas = [];
    dadosPdaf.reprogramado_2024 = null;
    dadosPdaf.rendimentos_mensais = {};
    dadosPdaf.rendimentos_natureza = {};
    dadosPdaf.despesas = [];
    dadosPdaf.recursos_proprios = [];
    dadosPdaf.fichas_emendas = [];
    dadosPdaf.resumo = null;
    return dadosPdaf;
  }

  dadosPdaf.despesas = (dadosPdaf.despesas || []).filter((d) =>
    trimestresEncaminhadosSet.has(Number(d?.trimestre))
  );
  dadosPdaf.recursos_proprios = (dadosPdaf.recursos_proprios || []).filter((rp) =>
    trimestresEncaminhadosSet.has(Number(rp?.trimestre))
  );
  dadosPdaf.portarias = (dadosPdaf.portarias || []).filter(
    (p) => Boolean(p?.eh_reprogramado) || Number(p?.trimestre_entrada || 1) <= maiorTriEncaminhado
  );
  dadosPdaf.portarias_nativas = (dadosPdaf.portarias_nativas || []).filter(
    (p) => Boolean(p?.eh_reprogramado) || Number(p?.trimestre_entrada || 1) <= maiorTriEncaminhado
  );

  if (dadosPdaf.rendimentos_mensais && typeof dadosPdaf.rendimentos_mensais === "object") {
    const filtrados = {};
    for (const [mKey, val] of Object.entries(dadosPdaf.rendimentos_mensais)) {
      const mNum = Number(mKey);
      if (mNum === 0) {
        if (trimestresEncaminhadosSet.has(1)) filtrados[mKey] = val;
      } else if (mNum >= 1 && mNum <= 12) {
        const triMes = Math.ceil(mNum / 3);
        if (trimestresEncaminhadosSet.has(triMes)) filtrados[mKey] = val;
      }
    }
    dadosPdaf.rendimentos_mensais = filtrados;
  }

  return dadosPdaf;
}

/**
 * Blindagem de Custódia (Regra 1 -> Regra 2):
 * Se um trimestre está 'ENVIADO_UNIAG' e qualquer servidora/chefe da UNIAG abre anexo
 * comprobatório ou gera o PDF oficial daquele trimestre, assume oficialmente a custódia
 * ('EM_ANALISE'), travando imediatamente o botão 'Retomar Edição' da escola/contador.
 */
async function assumirCustodiaAnaliseAutomaticaUniag(db, req, escolaId, exercicio, trimestre) {
  const eid = Number(escolaId);
  const ano = Number(exercicio);
  const tri = Number(trimestre);
  if (!eid || !ano || ![1, 2, 3, 4].includes(tri)) return false;

  try {
    const gestorLabel = getGestorCreLabel(req);
    const [upd] = await db.query(
      `UPDATE financeiro_pdaf_prestacoes
          SET status = 'EM_ANALISE',
              analisado_por = ?,
              analisado_em = NOW()
        WHERE escola_id = ?
          AND exercicio = ?
          AND trimestre = ?
          AND status = 'ENVIADO_UNIAG'`,
      [gestorLabel, eid, ano, tri]
    );
    if (upd?.affectedRows > 0) {
      await registrarHistoricoPrestacao(db, {
        escolaId: eid,
        exercicio: ano,
        trimestre: tri,
        origem: "UNIAG",
        acao: "EM_ANALISE",
        statusAnterior: "ENVIADO_UNIAG",
        statusNovo: "EM_ANALISE",
        parecer: "Custódia técnica iniciada oficialmente pela UNIAG.",
        usuarioId: req.cre_usuario?.id,
        usuarioNome: req.cre_usuario?.nome,
        perfil: req.cre_usuario?.perfil,
        cargo: req.cargo_regional,
        ip: getIpReq(req),
      });
      return true;
    }
  } catch (err) {
    console.warn("[CRE][CUSTODIA_AUTO]", err?.message);
  }
  return false;
}

// ── Carregador em lote dos dados PDAF de todas as escolas de uma Regional ──
async function carregarMapaPdafEscolasRegional(db, escolasRows = [], exercicioRaw) {
  const exercicio = parseExercicio(exercicioRaw);
  const anoInicial = Math.min(ANO_MARCO_ZERO_PDAF, exercicio);
  const escolaIds = (escolasRows || [])
    .map((e) => Number(e.id))
    .filter((id) => id > 0);

  const anoAtual = new Date().getFullYear();
  const anosSet = new Set([exercicio]);
  for (let a = ANO_MARCO_ZERO_PDAF; a <= anoAtual + 1; a++) {
    anosSet.add(a);
  }

  const uexMap = new Map();
  const portariasMap = new Map();
  const rendMapPorEscola = new Map();
  const despesasMap = new Map();
  const recursosPropriosMap = new Map();
  const prestacoesMapPorEscola = new Map();
  // Declarado fora do bloco condicional: é lido no laço final de cálculo por escola
  const extratosRendPorEscola = new Map();

  if (escolaIds.length > 0) {
    await ensureFinanceiroTables(db);
    const placeholders = escolaIds.map(() => "?").join(", ");
    const [
      [uexRows],
      [portRows],
      [rendRows],
      [despRows],
      [prestRows],
      [anosPort],
      [anosDesp],
      [rpRows],
      [anosRp],
      [docsRows],
    ] = await Promise.all([
      db.query(
        `SELECT escola_id, nome_uex, cnpj, endereco
           FROM financeiro_uex_config
          WHERE escola_id IN (${placeholders})`,
        escolaIds
      ),
      db.query(
        `SELECT
           id, escola_id, exercicio, tipo, numero_portaria, titulo_portaria,
           DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
           eh_reprogramado, trimestre_entrada,
           credito_custeio, credito_capital,
           deputado, processo_sei_liberacao,
           DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito,
           destinacao_oficio, atualizado_em
         FROM financeiro_pdaf_portarias
         WHERE exercicio BETWEEN ? AND ? AND escola_id IN (${placeholders})
         ORDER BY exercicio ASC, eh_reprogramado DESC, data_portaria ASC, id ASC`,
        [anoInicial, exercicio, ...escolaIds]
      ),
      db.query(
        `SELECT escola_id, exercicio, mes, valor, natureza, valor_custeio, valor_capital, atualizado_em
           FROM financeiro_pdaf_rendimentos
          WHERE exercicio BETWEEN ? AND ? AND escola_id IN (${placeholders})`,
        [anoInicial, exercicio, ...escolaIds]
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
           d.atualizado_em
         FROM financeiro_pdaf_despesas d
         LEFT JOIN financeiro_pdaf_portarias p ON p.id = d.portaria_id
         WHERE d.exercicio BETWEEN ? AND ? AND d.escola_id IN (${placeholders})
         ORDER BY d.exercicio ASC, d.trimestre ASC, CAST(d.compra AS UNSIGNED) ASC, d.data_pagamento ASC, d.id ASC`,
        [anoInicial, exercicio, ...escolaIds]
      ),
      db.query(
        `SELECT
           escola_id, trimestre, status, processo_sei_prestacao,
           observacoes_escola, parecer_uniag,
           enviado_por, enviado_em, analisado_por, analisado_em, atualizado_em
         FROM financeiro_pdaf_prestacoes
         WHERE exercicio = ? AND escola_id IN (${placeholders})`,
        [exercicio, ...escolaIds]
      ),
      db.query(
        `SELECT DISTINCT exercicio FROM financeiro_pdaf_portarias WHERE escola_id IN (${placeholders})`,
        escolaIds
      ),
      db.query(
        `SELECT DISTINCT exercicio FROM financeiro_pdaf_despesas WHERE escola_id IN (${placeholders})`,
        escolaIds
      ),
      db.query(
        `SELECT id, escola_id, exercicio, trimestre,
                DATE_FORMAT(data_deposito, '%Y-%m-%d') AS data_deposito,
                destino_tipo, portaria_id, natureza, valor, motivo
           FROM financeiro_pdaf_recursos_proprios
          WHERE exercicio BETWEEN ? AND ? AND escola_id IN (${placeholders})
          ORDER BY exercicio ASC, trimestre ASC, data_deposito ASC, id ASC`,
        [anoInicial, exercicio, ...escolaIds]
      ),
      db.query(
        `SELECT DISTINCT exercicio FROM financeiro_pdaf_recursos_proprios WHERE escola_id IN (${placeholders})`,
        escolaIds
      ),
      db.query(
        `SELECT id, escola_id, exercicio, trimestre, portaria_id, despesa_id, grupo_rateio_uid, recurso_proprio_id,
                rendimento_mes, tipo_doc, nome_original, mime_type, tamanho_bytes, metadados_extracao_json
           FROM financeiro_pdaf_documentos
          WHERE (exercicio BETWEEN ? AND ? OR tipo_doc = 'ATA_PRIORIDADE')
            AND escola_id IN (${placeholders})
          ORDER BY id ASC`,
        [anoInicial, exercicio, ...escolaIds]
      ),
    ]);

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

    for (const u of uexRows || []) {
      uexMap.set(Number(u.escola_id), u);
    }

    for (const p of portRows || []) {
      const eid = Number(p.escola_id);
      if (!portariasMap.has(eid)) portariasMap.set(eid, []);
      portariasMap.get(eid).push({
        ...p,
        exercicio: Number(p.exercicio),
        eh_reprogramado: Number(p.eh_reprogramado) === 1,
        trimestre_entrada: Number(p.trimestre_entrada || 1),
        credito_custeio: Number(p.credito_custeio || 0),
        credito_capital: Number(p.credito_capital || 0),
      });
    }

    for (const r of rendRows || []) {
      const eid = Number(r.escola_id);
      const anoR = Number(r.exercicio);
      if (!rendMapPorEscola.has(eid)) rendMapPorEscola.set(eid, {});
      const porAno = rendMapPorEscola.get(eid);
      if (!porAno[anoR]) {
        porAno[anoR] = {};
        for (let m = 0; m <= 12; m++) {
          porAno[anoR][m] = { valor: 0, natureza: "CUSTEIO" };
        }
      }
      const m = Number(r.mes);
      if (m >= 0 && m <= 12) {
        const natRow =
          String(r.natureza || "CUSTEIO").toUpperCase().trim() === "CAPITAL"
            ? "CAPITAL"
            : "CUSTEIO";
        if (m === 0 && (r.valor_custeio !== null || r.valor_capital !== null)) {
          const vc = Number(r.valor_custeio || 0);
          const vk = Number(r.valor_capital || 0);
          porAno[anoR][0] = {
            valor: Number((vc + vk).toFixed(2)),
            custeio: vc,
            capital: vk,
            natureza: vk > 0 && vc === 0 ? "CAPITAL" : "CUSTEIO",
          };
        } else {
          porAno[anoR][m] = {
            valor: Number(r.valor || 0),
            natureza: natRow,
          };
        }
      }
    }

    const docsPorDesp = new Map();
    const docsPorGrupo = new Map();
    const docsPorRp = new Map();
    const atasPorPortaria = new Map();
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
        if (!atasPorPortaria.has(pidDoc)) atasPorPortaria.set(pidDoc, []);
        atasPorPortaria.get(pidDoc).push({
          id: Number(doc.id),
          portaria_id: pidDoc,
          exercicio: Number(doc.exercicio),
          trimestre: Number(doc.trimestre || 1),
          tipo_doc: "ATA_PRIORIDADE",
          lote_uid: metaAta?.lote_uid || `DOC_${doc.id}`,
          tipo_ata:
            String(metaAta?.tipo_ata || "INICIAL").toUpperCase() ===
            "SALDO_REMANESCENTE"
              ? "SALDO_REMANESCENTE"
              : "INICIAL",
          descricao_ata: metaAta?.descricao_ata || null,
          nome_original: doc.nome_original,
          mime_type: doc.mime_type,
          tamanho_bytes: Number(doc.tamanho_bytes || 0),
        });
        continue;
      }

      if (
        doc.tipo_doc === "EXTRATO_RENDIMENTO" &&
        Number(doc.rendimento_mes) >= 1 &&
        Number(doc.rendimento_mes) <= 12
      ) {
        const eidDoc = Number(doc.escola_id);
        const anoDoc = Number(doc.exercicio);
        const mesDoc = Number(doc.rendimento_mes);
        if (!extratosRendPorEscola.has(eidDoc)) {
          extratosRendPorEscola.set(eidDoc, {});
        }
        const porAno = extratosRendPorEscola.get(eidDoc);
        if (!porAno[anoDoc]) porAno[anoDoc] = {};
        porAno[anoDoc][mesDoc] = {
          id: Number(doc.id),
          mes: mesDoc,
          exercicio: anoDoc,
          trimestre: Number(doc.trimestre || Math.ceil(mesDoc / 3)),
          nome_original: doc.nome_original,
          mime_type: doc.mime_type,
          tamanho_bytes: Number(doc.tamanho_bytes || 0),
        };
        continue;
      }

      let extracaoResumo = null;
      if (doc.metadados_extracao_json) {
        try {
          const obj =
            typeof doc.metadados_extracao_json === "string"
              ? JSON.parse(doc.metadados_extracao_json)
              : doc.metadados_extracao_json;
          if (obj && typeof obj === "object") {
            extracaoResumo = {
              carimbo_nf: obj.carimbo_nf || null,
              resumo_por_card: obj.resumo_por_card || null,
            };
          }
        } catch {}
      }
      const itemDoc = {
        id: Number(doc.id),
        tipo_doc: doc.tipo_doc,
        nome_original: doc.nome_original,
        mime_type: doc.mime_type,
        tamanho_bytes: Number(doc.tamanho_bytes || 0),
        extracao_resumo: extracaoResumo,
      };
      if (doc.recurso_proprio_id) {
        const k = Number(doc.recurso_proprio_id);
        if (!docsPorRp.has(k)) docsPorRp.set(k, []);
        docsPorRp.get(k).push(itemDoc);
      } else if (doc.grupo_rateio_uid) {
        const k = `${doc.escola_id}_${doc.grupo_rateio_uid}`;
        if (!docsPorGrupo.has(k)) docsPorGrupo.set(k, []);
        docsPorGrupo.get(k).push(itemDoc);
      } else if (doc.despesa_id) {
        const k = Number(doc.despesa_id);
        if (!docsPorDesp.has(k)) docsPorDesp.set(k, []);
        docsPorDesp.get(k).push(itemDoc);
      }
    }

    for (const listaPort of portariasMap.values()) {
      for (const p of listaPort) {
        p.ata_documentos = atasPorPortaria.get(Number(p.id)) || [];
      }
    }

    for (const d of despRows || []) {
      const eid = Number(d.escola_id);
      if (!despesasMap.has(eid)) despesasMap.set(eid, []);
      const compD = extrairCompetenciaEstritaDataPagamento(d.data_pagamento);
      const docsDir = docsPorDesp.get(Number(d.id)) || [];
      const docsGrp = d.grupo_rateio_uid ? docsPorGrupo.get(`${eid}_${d.grupo_rateio_uid}`) || [] : [];
      const seenIds = new Set();
      const docsUnidos = [];
      for (const item of [...docsDir, ...docsGrp]) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          docsUnidos.push(item);
        }
      }
      despesasMap.get(eid).push({
        ...d,
        exercicio: compD.ok ? compD.exercicio : Number(d.exercicio),
        trimestre: compD.ok ? compD.trimestre : Number(d.trimestre || 1),
        portaria_id: d.portaria_id ? Number(d.portaria_id) : null,
        fonte_codigo:
          d.fonte_recurso === "RENDIMENTO"
            ? "Rendimentos"
            : d.numero_portaria || d.fonte_recurso,
        valor_custeio: Number(d.valor_custeio || 0),
        valor_capital: Number(d.valor_capital || 0),
        documentos: docsUnidos,
      });
    }

    for (const pr of prestRows || []) {
      const eid = Number(pr.escola_id);
      if (!prestacoesMapPorEscola.has(eid)) prestacoesMapPorEscola.set(eid, {});
      prestacoesMapPorEscola.get(eid)[Number(pr.trimestre)] = pr;
    }

    for (const rp of rpRows || []) {
      const eid = Number(rp.escola_id);
      if (!recursosPropriosMap.has(eid)) recursosPropriosMap.set(eid, []);
      const compRp = extrairCompetenciaEstritaDataPagamento(rp.data_deposito);
      recursosPropriosMap.get(eid).push({
        ...rp,
        exercicio: compRp.ok ? compRp.exercicio : Number(rp.exercicio),
        trimestre: compRp.ok ? compRp.trimestre : Number(rp.trimestre || 1),
        portaria_id: rp.portaria_id ? Number(rp.portaria_id) : null,
        valor: Number(rp.valor || 0),
        documentos: docsPorRp.get(Number(rp.id)) || [],
      });
    }
  }

  const calculosPorEscola = new Map();

  for (const esc of escolasRows || []) {
    const eid = Number(esc.id);
    const uexRow = uexMap.get(eid) || null;
    const uex = {
      configurada: Boolean(uexRow),
      nome_uex:
        uexRow?.nome_uex ||
        `CAIXA ESCOLAR — ${esc.apelido || esc.nome || "UNIDADE ESCOLAR"}`,
      cnpj: uexRow?.cnpj || esc.cnpj || "",
      endereco: uexRow?.endereco || "",
    };

    const portariasHistoricas = portariasMap.get(eid) || [];
    const rendimentosPorAno = rendMapPorEscola.get(eid) || {};
    const extratosRendimentoPorAno = extratosRendPorEscola.get(eid) || {};
    const despesasHistoricas = despesasMap.get(eid) || [];
    const recursosPropriosHistoricos = recursosPropriosMap.get(eid) || [];
    const prestacoesMap = prestacoesMapPorEscola.get(eid) || {};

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

    calculosPorEscola.set(eid, {
      uex,
      portarias: resolvido.portariasEfetivas,
      rendimentosMap: resolvido.rendimentosMapEfetivo,
      despesas: resolvido.despesasAno,
      prestacoesMap,
      calculado: resolvido.calculado,
    });
  }

  return {
    exercicio,
    exerciciosDisponiveis: Array.from(anosSet).sort((a, b) => b - a),
    calculosPorEscola,
  };
}

// ── Upload de Foto de Perfil para Gestores CRE (/api/cre/me/foto) ────────────
const SPACES_BUCKET = process.env.SPACES_BUCKET || process.env.DO_SPACES_BUCKET;
const SPACES_REGION = process.env.SPACES_REGION || process.env.DO_SPACES_REGION || "nyc3";
const rawSpacesEndpoint =
  process.env.SPACES_ENDPOINT ||
  process.env.DO_SPACES_ENDPOINT ||
  `https://${SPACES_REGION}.digitaloceanspaces.com`;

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

const SPACES_KEY = process.env.SPACES_KEY || process.env.DO_SPACES_KEY;
const SPACES_SECRET = process.env.SPACES_SECRET || process.env.DO_SPACES_SECRET;
const s3Cre =
  SPACES_BUCKET && SPACES_KEY && SPACES_SECRET
    ? new S3Client({
        region: SPACES_REGION,
        endpoint: normalizeSpacesEndpoint(rawSpacesEndpoint, SPACES_BUCKET, SPACES_REGION),
        credentials: { accessKeyId: SPACES_KEY, secretAccessKey: SPACES_SECRET },
        forcePathStyle: false,
      })
    : null;

const getExtFromMime = (mime) => {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
};

const crePhotoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const rid = Number(req.regional_id || req.user?.regional_id || 0);
      const dir = path.resolve(__dirname, `../uploads/cre_${rid}/usuarios`);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const uid = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0);
      const ext = getExtFromMime(file.mimetype);
      req.__cre_photo_ext = ext;
      cb(null, `${uid}.${ext}`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    cb(null, ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype));
  },
  limits: { fileSize: 3 * 1024 * 1024 },
});

// ══════════════════════════════════════════════════════════════════════════════
// 1) GABINETE REGIONAL — Visão Consolidada da Coordenação Regional e Escolas
// GET /api/cre/gabinete?exercicio=YYYY
// ══════════════════════════════════════════════════════════════════════════════
router.get("/gabinete", exigirModuloCre("cre.gabinete"), async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  const exercicio = parseExercicio(req.query?.exercicio);

  try {
    await ensureFinanceiroTables(db);

    const [[regional]] = await db.query(
      `SELECT id, nome, apelido, codigo_cre, cnpj, endereco, cidade, estado, tipo, origem, status, telefone, email
       FROM regionais
       WHERE id = ?
       LIMIT 1`,
      [regionalId]
    );

    if (!regional) {
      return res.status(404).json({ ok: false, message: "Coordenação Regional não encontrada." });
    }

    if (String(regional.status || "ativa").toLowerCase() !== "ativa") {
      return res.status(403).json({ ok: false, message: "Esta Coordenação Regional está inativa ou bloqueada." });
    }

    let unidadesAtivas = [];
    if (regional.tipo) {
      try {
        const parsed = typeof regional.tipo === "string" ? JSON.parse(regional.tipo) : regional.tipo;
        if (Array.isArray(parsed)) unidadesAtivas = parsed;
      } catch {}
    }

    const [chefesRows] = await db.query(
      `SELECT
         id,
         nome,
         email,
         ativo,
         COALESCE(cargo_regional, 'coordenador_regional') AS cargo_regional
       FROM usuarios
       WHERE regional_id = ?
         AND perfil IN ('chefe_regional', 'coordenador_regional')
         AND ativo = 1
       ORDER BY
         CASE COALESCE(cargo_regional, 'coordenador_regional')
           WHEN 'coordenador_regional' THEN 0
           WHEN 'chefe_uniag' THEN 1
           ELSE 2
         END ASC,
         nome ASC`,
      [regionalId]
    );

    const chefes = (chefesRows || []).map((c) => ({
      ...c,
      cargo_label: CARGOS_CRE_LABELS[c.cargo_regional] || "Gestor(a) Regional",
    }));

    await ensureContabilidadeSchema(db);
    const [escolasRows] = await db.query(
      `SELECT
         e.id,
         e.nome,
         e.apelido,
         e.cidade,
         e.estado,
         e.cnpj,
         e.tipo,
         e.status,
         (SELECT dir.nome FROM usuarios dir
          WHERE dir.escola_id = e.id AND dir.perfil = 'diretor' AND dir.ativo = 1
          ORDER BY dir.id DESC LIMIT 1) AS diretor,
         (SELECT cmd.nome FROM usuarios cmd
          WHERE cmd.escola_id = e.id AND cmd.perfil IN ('diretor_disciplinar', 'comandante') AND cmd.ativo = 1
          ORDER BY cmd.id DESC LIMIT 1) AS comandante,
         (SELECT COUNT(*) FROM alunos a WHERE a.escola_id = e.id) AS total_alunos,
         (SELECT COUNT(*) FROM turmas t WHERE t.escola_id = e.id AND t.ano = ?) AS total_turmas,
         (
           EXISTS(
             SELECT 1 FROM escola_perfil_modulos epm
             WHERE epm.escola_id = e.id AND epm.modulo LIKE 'financeiro%' AND epm.ativo = 1
           )
           OR EXISTS(
             SELECT 1 FROM escola_modulos em
             WHERE em.escola_id = e.id AND em.modulo LIKE 'financeiro%' AND em.ativo = 1
           )
           OR EXISTS(
             SELECT 1 FROM contabilidade_vinculos cv
             WHERE cv.escola_id = e.id AND cv.status_vinculo = 'ATIVO'
           )
         ) AS modulo_financeiro_ativo
       FROM escolas e
       WHERE e.regional_id = ?
         AND COALESCE(e.eh_uex_regional, 0) = 0
       ORDER BY e.apelido ASC, e.nome ASC`,
      [exercicio, regionalId]
    );

    const { exerciciosDisponiveis, calculosPorEscola } =
      await carregarMapaPdafEscolasRegional(db, escolasRows, exercicio);

    let totalAlunosRede = 0;
    let totalTurmasRede = 0;
    let pdafRecebidoCents = 0;
    let pdafExecutadoCents = 0;
    let escolasComPdaf = 0;
    let remessasAguardandoUniag = 0;
    let remessasValidadasSei = 0;

    const escolas = (escolasRows || []).map((esc) => {
      const eid = Number(esc.id);
      const pack = calculosPorEscola.get(eid);
      const resumoEsc = pack?.calculado?.resumo?.total || {
        entradas_total: 0,
        saidas_total: 0,
        saldo_total: 0,
      };

      const alunosNum = Number(esc.total_alunos || 0);
      const turmasNum = Number(esc.total_turmas || 0);
      totalAlunosRede += alunosNum;
      totalTurmasRede += turmasNum;

      const statusTrimestres = {};
      const trisEncaminhadosGab = [];
      let despEncaminhadasCount = 0;
      let exeEncaminhadoCents = 0;

      for (let t = 1; t <= 4; t++) {
        const triObj = pack?.calculado?.trimestres?.[t];
        const st = triObj?.status || "EM_ELABORACAO";
        statusTrimestres[t] = st;
        if (st === "ENVIADO_UNIAG" || st === "EM_ANALISE" || st === "CONFERIDO_UNIAG") {
          remessasAguardandoUniag += 1;
        }
        if (st === "VALIDADO_SEI") {
          remessasValidadasSei += 1;
        }
        if (trimestreEstaEncaminhadoParaUniag(st)) {
          trisEncaminhadosGab.push(t);
          const despsTri = Array.isArray(triObj?.despesas) ? triObj.despesas : [];
          despEncaminhadasCount += despsTri.length;
          for (const dItem of despsTri) {
            exeEncaminhadoCents +=
              toCents(dItem?.valor_custeio || 0) + toCents(dItem?.valor_capital || 0);
          }
        }
      }

      const temTrimestreEncaminhado = trisEncaminhadosGab.length > 0;
      const ultimoTriEnc = temTrimestreEncaminhado
        ? trisEncaminhadosGab[trisEncaminhadosGab.length - 1]
        : null;
      const saldoEncaminhadoCents = ultimoTriEnc
        ? toCents(pack?.calculado?.trimestres?.[ultimoTriEnc]?.saldos_topo?.total_recursos || 0)
        : 0;
      const recEncaminhadoCents = temTrimestreEncaminhado
        ? saldoEncaminhadoCents + exeEncaminhadoCents
        : 0;

      if (temTrimestreEncaminhado) {
        escolasComPdaf += 1;
        pdafRecebidoCents += recEncaminhadoCents;
        pdafExecutadoCents += exeEncaminhadoCents;
      }

      const portCount = temTrimestreEncaminhado
        ? (pack?.portarias || []).filter(
            (p) => Boolean(p?.eh_reprogramado) || Number(p?.trimestre_entrada || 1) <= ultimoTriEnc
          ).length
        : 0;
      const despCount = despEncaminhadasCount;

      let tiposArr = [];
      if (esc.tipo) {
        try {
          const p = typeof esc.tipo === "string" ? JSON.parse(esc.tipo) : esc.tipo;
          if (Array.isArray(p)) tiposArr = p;
        } catch {}
      }

      return {
        id: eid,
        nome: esc.nome,
        apelido: esc.apelido || esc.nome,
        cidade: esc.cidade,
        estado: esc.estado,
        cnpj: pack?.uex?.cnpj || esc.cnpj,
        uex_nome: pack?.uex?.nome_uex || null,
        tipos: tiposArr,
        status: esc.status || "ativa",
        diretor: esc.diretor || null,
        comandante: esc.comandante || null,
        total_alunos: alunosNum,
        total_turmas: turmasNum,
        modulo_financeiro_ativo: Boolean(esc.modulo_financeiro_ativo) || temTrimestreEncaminhado,
        pdaf: {
          entradas_count: portCount,
          despesas_count: despCount,
          recebido: centsToDecimal(recEncaminhadoCents),
          executado: centsToDecimal(exeEncaminhadoCents),
          saldo: centsToDecimal(saldoEncaminhadoCents),
          trimestres_status: statusTrimestres,
        },
      };
    });

    const escolasAtivas = escolas.filter(
      (e) => String(e.status).toLowerCase() === "ativa"
    ).length;

    return res.json({
      ok: true,
      exercicio,
      exercicios_disponiveis: exerciciosDisponiveis,
      regional: {
        id: regional.id,
        nome: regional.nome,
        apelido: regional.apelido || regional.nome,
        codigo_cre: regional.codigo_cre || null,
        cidade: regional.cidade || null,
        estado: regional.estado || "DF",
        status: regional.status || "ativa",
        unidades_ativas: unidadesAtivas,
      },
      usuario: {
        id: Number(req.user?.usuario_id || req.user?.usuarioId || 0),
        cargo_regional: req.cargo_regional,
        cargo_label: req.cargo_label,
      },
      kpis: {
        total_escolas: escolas.length,
        escolas_ativas: escolasAtivas,
        total_alunos: totalAlunosRede,
        total_turmas: totalTurmasRede,
        escolas_com_pdaf: escolasComPdaf,
        remessas_aguardando_uniag: remessasAguardandoUniag,
        remessas_validadas_sei: remessasValidadasSei,
        pdaf_recebido: centsToDecimal(pdafRecebidoCents),
        pdaf_executado: centsToDecimal(pdafExecutadoCents),
        pdaf_saldo: centsToDecimal(pdafRecebidoCents - pdafExecutadoCents),
      },
      chefes,
      escolas,
    });
  } catch (err) {
    console.error("[CRE][GET /gabinete] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar painel do Gabinete Regional." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2) UNIAG — Resumo Modular Trimestral de Todas as Escolas da Regional
// GET /api/cre/uniag/resumo?exercicio=YYYY
// ══════════════════════════════════════════════════════════════════════════════
router.get("/uniag/resumo", exigirCargoRegional("chefe_uniag"), async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  const exercicio = parseExercicio(req.query?.exercicio);

  try {
    await ensureFinanceiroTables(db);

    const [[regional]] = await db.query(
      `SELECT id, nome, apelido, codigo_cre, cidade, estado, status
       FROM regionais
       WHERE id = ?
       LIMIT 1`,
      [regionalId]
    );

    if (!regional) {
      return res.status(404).json({ ok: false, message: "Coordenação Regional não encontrada." });
    }

    const [escolasRegionalRows] = await db.query(
      `SELECT
         e.id,
         e.nome,
         e.apelido,
         e.cidade,
         e.estado,
         e.cnpj,
         e.status,
         (SELECT dir.nome FROM usuarios dir
          WHERE dir.escola_id = e.id AND dir.perfil = 'diretor' AND dir.ativo = 1
          ORDER BY dir.id DESC LIMIT 1) AS diretor,
         (
           EXISTS(
             SELECT 1 FROM escola_perfil_modulos epm
             WHERE epm.escola_id = e.id AND epm.modulo LIKE 'financeiro%' AND epm.ativo = 1
           )
           OR EXISTS(
             SELECT 1 FROM escola_modulos em
             WHERE em.escola_id = e.id AND em.modulo LIKE 'financeiro%' AND em.ativo = 1
           )
           OR EXISTS(
             SELECT 1 FROM contabilidade_vinculos cv
             WHERE cv.escola_id = e.id AND cv.status_vinculo = 'ATIVO'
           )
         ) AS modulo_financeiro_ativo
       FROM escolas e
       WHERE e.regional_id = ?
         AND COALESCE(e.eh_uex_regional, 0) = 0
       ORDER BY e.apelido ASC, e.nome ASC`,
      [regionalId]
    );

    // ── Escopo Zero-Trust: servidor(a) recebe somente a carteira com PDAF contratado ──
    const escopo = await resolverEscopoUniag(db, req);
    const escolasRows = escopo.modo === "CHEFE"
      ? escolasRegionalRows || []
      : (escolasRegionalRows || []).filter((e) => escopo.escolaIds.has(Number(e.id)));

    const idsVisiveis = escolasRows.map((e) => Number(e.id));
    await ensureCreUniagSchema(db);
    const [pagamentosMap, responsaveisMap, [portariasDodfRows], [cotasDodfRows]] = await Promise.all([
      carregarSituacaoPagamentoEscolas(db, idsVisiveis),
      carregarResponsaveisEscolas(db, regionalId),
      db.query(
        `SELECT id, numero_portaria, tipo,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                total_unidades_regional, valor_total_regional
           FROM cre_uniag_portarias_dodf
          WHERE regional_id = ? AND exercicio = ?
          ORDER BY data_portaria ASC, id ASC`,
        [regionalId, exercicio]
      ),
      db.query(
        `SELECT escola_id, numero_portaria, tipo,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                valor_custeio, valor_capital, valor_total
           FROM cre_uniag_portarias_cotas
          WHERE regional_id = ? AND exercicio = ? AND escola_id IS NOT NULL`,
        [regionalId, exercicio]
      ),
    ]);

    const regionalTemDodfNoExercicio = (portariasDodfRows || []).length > 0;
    const cotasDodfPorEscola = new Map();
    for (const c of cotasDodfRows || []) {
      const eid = Number(c.escola_id);
      if (!cotasDodfPorEscola.has(eid)) cotasDodfPorEscola.set(eid, []);
      cotasDodfPorEscola.get(eid).push(c);
    }

    const { exerciciosDisponiveis, calculosPorEscola } =
      await carregarMapaPdafEscolasRegional(db, escolasRows, exercicio);

    const ehChefiaReq = escopo.modo === "CHEFE";
    const meuUsuarioIdReq = Number(req.cre_usuario?.id || 0);

    // Consolidação por trimestre (1..4) para alimentar os 4 botões modulares da UNIAG
    const trimestresRede = {};
    for (let t = 1; t <= 4; t++) {
      trimestresRede[t] = {
        trimestre: t,
        total_escolas: escolasRows.length,
        aguardando_analise: 0,
        em_analise_equipe: 0,
        pendentes_acao_gestor: 0,
        conferidos_aguardando_chefe: 0,
        em_diligencia: 0,
        validados_sei: 0,
        em_elaboracao: 0,
        saldos_rede: {
          ordinario_cents: 0,
          emenda_cents: 0,
          rendimento_cents: 0,
          total_cents: 0,
        },
      };
    }

    const escolas = (escolasRows || []).map((esc) => {
      const eid = Number(esc.id);
      const pack = calculosPorEscola.get(eid);
      const trisCalc = pack?.calculado?.trimestres || {};
      const respInfo = responsaveisMap.get(eid) || null;
      const respId = respInfo?.servidor_id ? Number(respInfo.servidor_id) : null;
      const atribuidaAServidorSubordinado =
        ehChefiaReq && Boolean(respId) && respId !== meuUsuarioIdReq;

      const trimestresResumoEscola = {};
      let escolaTemAlgumTrimestreVisivel = false;

      for (let t = 1; t <= 4; t++) {
        const td = trisCalc[t] || {};
        const st = td.status || "EM_ELABORACAO";
        const encaminhado = trimestreEstaEncaminhadoParaUniag(st);
        const visivelGestor = trimestreVisivelParaGestorUniag({
          status: st,
          responsavelId: respId,
          ehChefia: ehChefiaReq,
          meuUsuarioId: meuUsuarioIdReq,
        });

        if (st === "ENVIADO_UNIAG" || st === "EM_ANALISE") {
          trimestresRede[t].aguardando_analise += 1;
          if (atribuidaAServidorSubordinado) {
            trimestresRede[t].em_analise_equipe += 1;
          } else {
            trimestresRede[t].pendentes_acao_gestor += 1;
          }
        } else if (st === "CONFERIDO_UNIAG") {
          trimestresRede[t].conferidos_aguardando_chefe += 1;
          if (ehChefiaReq) {
            trimestresRede[t].pendentes_acao_gestor += 1;
          }
        } else if (st === "EM_DILIGENCIA") {
          trimestresRede[t].em_diligencia += 1;
        } else if (st === "VALIDADO_SEI") {
          trimestresRede[t].validados_sei += 1;
        } else {
          trimestresRede[t].em_elaboracao += 1;
        }

        if (!visivelGestor) {
          // Zero-Trust: não expõe saldos nem apontamentos de trimestre não enviado
          // (ou ainda em conferência com servidor(a) antes do encaminhamento à Chefia)
          trimestresResumoEscola[t] = {
            status: encaminhado ? st : "EM_ELABORACAO",
            encaminhado_uniag: encaminhado,
            visivel_gestor_atual: false,
            saldos_topo: null,
            portarias_count: 0,
            despesas_count: 0,
            pendencias_erro_count: 0,
            pendencias_aviso_count: 0,
            alertas_ocr_count: 0,
            dodf_divergencias_count: 0,
            dodf_aguardando_sei_count: 0,
            total_apontamentos_conferencia: 0,
            enviado_em: null,
            analisado_em: null,
            processo_sei_prestacao: null,
          };
          continue;
        }

        escolaTemAlgumTrimestreVisivel = true;

        const sOrd = toCents(td?.saldos_topo?.ordinario || 0);
        const sEme = toCents(td?.saldos_topo?.emenda || 0);
        const sRen = toCents(td?.saldos_topo?.rendimento || 0);
        const sTot = toCents(td?.saldos_topo?.total_recursos || 0);

        trimestresRede[t].saldos_rede.ordinario_cents += sOrd;
        trimestresRede[t].saldos_rede.emenda_cents += sEme;
        trimestresRede[t].saldos_rede.rendimento_cents += sRen;
        trimestresRede[t].saldos_rede.total_cents += sTot;

        const pendsTri = Array.isArray(td?.pendencias) ? td.pendencias : [];
        const errosCount = pendsTri.filter((p) => p.nivel === "ERRO").length;
        const avisosCount = pendsTri.filter((p) => p.nivel !== "ERRO").length;
        const alertasOcrCount = Array.isArray(td?.alertas_ocr_auditoria)
          ? td.alertas_ocr_auditoria.length
          : 0;
        const portariasVigentes =
          (td?.ordinario?.linhas?.length || 0) + (td?.emendas?.linhas?.length || 0);

        const concDodfTri = conciliarPortariasDodfEscolaTrimestre({
          cotasDodfEscola: cotasDodfPorEscola.get(eid) || [],
          portariasEscolaExercicio: pack?.portarias || [],
          exercicio,
          trimestre: t,
          regionalTemDodfNoExercicio,
        });

        trimestresResumoEscola[t] = {
          status: st,
          encaminhado_uniag: true,
          visivel_gestor_atual: true,
          saldos_topo: td?.saldos_topo || {
            ordinario: 0,
            emenda: 0,
            rendimento: 0,
            total_recursos: 0,
          },
          portarias_count: portariasVigentes,
          despesas_count: td?.despesas?.length || 0,
          pendencias_erro_count: errosCount,
          pendencias_aviso_count: avisosCount,
          alertas_ocr_count: alertasOcrCount,
          dodf_divergencias_count: concDodfTri.divergencias_count,
          dodf_aguardando_sei_count: concDodfTri.aguardando_liberacao_count,
          total_apontamentos_conferencia:
            errosCount + avisosCount + concDodfTri.divergencias_count,
          enviado_em: td?.prestacao?.enviado_em || null,
          analisado_em: td?.prestacao?.analisado_em || null,
          processo_sei_prestacao: td?.prestacao?.processo_sei_prestacao || null,
        };
      }

      return {
        id: eid,
        nome: esc.nome,
        apelido: esc.apelido || esc.nome,
        cidade: esc.cidade || null,
        estado: esc.estado || "DF",
        cnpj: pack?.uex?.cnpj || esc.cnpj || null,
        uex_nome: pack?.uex?.nome_uex || null,
        status: esc.status || "ativa",
        diretor: esc.diretor || null,
        modulo_financeiro_ativo:
          Boolean(esc.modulo_financeiro_ativo) || escolaTemAlgumTrimestreVisivel,
        resumo_anual: escolaTemAlgumTrimestreVisivel
          ? pack?.calculado?.resumo || null
          : null,
        trimestres: trimestresResumoEscola,
        situacao_pagamento: pagamentosMap.get(eid)?.situacao || "SEM_CONTRATO",
        liberado_uniag: Boolean(pagamentosMap.get(eid)?.liberado_uniag),
        responsavel_id: respId,
        responsavel_nome: respInfo?.servidor_nome || null,
      };
    });

    const trimestresRedeFormatados = {};
    for (let t = 1; t <= 4; t++) {
      const tr = trimestresRede[t];
      trimestresRedeFormatados[t] = {
        trimestre: t,
        total_escolas: tr.total_escolas,
        aguardando_analise: tr.aguardando_analise,
        em_analise_equipe: tr.em_analise_equipe,
        pendentes_acao_gestor: tr.pendentes_acao_gestor,
        conferidos_aguardando_chefe: tr.conferidos_aguardando_chefe,
        em_diligencia: tr.em_diligencia,
        validados_sei: tr.validados_sei,
        em_elaboracao: tr.em_elaboracao,
        saldos_topo: {
          ordinario: centsToDecimal(tr.saldos_rede.ordinario_cents),
          emenda: centsToDecimal(tr.saldos_rede.emenda_cents),
          rendimento: centsToDecimal(tr.saldos_rede.rendimento_cents),
          total_recursos: centsToDecimal(tr.saldos_rede.total_cents),
        },
      };
    }

    return res.json({
      ok: true,
      exercicio,
      exercicios_disponiveis: exerciciosDisponiveis,
      regional: {
        id: regional.id,
        nome: regional.nome,
        apelido: regional.apelido || regional.nome,
        codigo_cre: regional.codigo_cre || null,
        cidade: regional.cidade || null,
        estado: regional.estado || "DF",
      },
      trimestres_rede: trimestresRedeFormatados,
      escopo: {
        modo: escopo.modo,
        usuario_id: Number(req.cre_usuario?.id || 0),
        pode_validar_sei: isChefiaUniag(req),
        total_carteira: escopo.totalCarteira,
        ocultas_nao_pagas: escopo.ocultasNaoPagas,
      },
      portarias_dodf_resumo: {
        total_portarias: (portariasDodfRows || []).length,
        valor_total_regional: Number(
          (portariasDodfRows || [])
            .reduce((acc, p) => acc + Number(p.valor_total_regional || 0), 0)
            .toFixed(2)
        ),
      },
      escolas,
    });
  } catch (err) {
    console.error("[CRE][GET /uniag/resumo] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar painel financeiro da UNIAG." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3) UNIAG — Espelho Completo da Prestação de Contas PDAF de uma Escola da CRE
// GET /api/cre/uniag/escolas/:escolaId/pdaf?exercicio=YYYY
// ══════════════════════════════════════════════════════════════════════════════
router.get("/uniag/escolas/:escolaId/pdaf", exigirCargoRegional("chefe_uniag"), async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  const escolaId = Number(req.params.escolaId);
  const exercicio = parseExercicio(req.query?.exercicio);

  if (!escolaId || Number.isNaN(escolaId) || escolaId <= 0) {
    return res.status(400).json({ ok: false, message: "ID de unidade escolar inválido." });
  }

  try {
    await ensureFinanceiroTables(db);

    // Trava territorial estrita: a escola DEVE pertencer à regional do gestor logado
    const [[escola]] = await db.query(
      `SELECT
         e.id,
         e.nome,
         e.apelido,
         e.cidade,
         e.estado,
         e.cnpj,
         e.status,
         (SELECT dir.nome FROM usuarios dir
          WHERE dir.escola_id = e.id AND dir.perfil = 'diretor' AND dir.ativo = 1
          ORDER BY dir.id DESC LIMIT 1) AS diretor
       FROM escolas e
       WHERE e.id = ? AND e.regional_id = ?
       LIMIT 1`,
      [escolaId, regionalId]
    );

    if (!escola) {
      return res.status(404).json({
        ok: false,
        message: "Unidade escolar não encontrada ou não vinculada a esta Coordenação Regional.",
      });
    }

    await ensureCreUniagSchema(db);
    const [dadosPdaf, [[cntDodfReg]], [cotasDodfEsc], respEscola] = await Promise.all([
      carregarDadosCompletosPdafEscola(db, escolaId, exercicio),
      db.query(
        "SELECT COUNT(*) AS total FROM cre_uniag_portarias_dodf WHERE regional_id = ? AND exercicio = ?",
        [regionalId, exercicio]
      ),
      db.query(
        `SELECT numero_portaria, tipo,
                DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                valor_custeio, valor_capital, valor_total, nome_dodf
           FROM cre_uniag_portarias_cotas
          WHERE regional_id = ? AND exercicio = ? AND escola_id = ?
          ORDER BY data_portaria ASC, id ASC`,
        [regionalId, exercicio, escolaId]
      ),
      obterResponsavelAtivoEscolaUniag(db, regionalId, escolaId),
    ]);

    const ehChefiaPdaf = isChefiaUniag(req);
    const meuIdPdaf = Number(req.cre_usuario?.id || 0);
    const respIdPdaf = respEscola?.servidor_id || null;

    const temBaseDodf = Number(cntDodfReg?.total || 0) > 0;
    const escolaLabel = escola.apelido || escola.nome;
    for (let t = 1; t <= 4; t++) {
      const triData = dadosPdaf?.trimestres?.[t];
      if (!triData) continue;
      if (
        !trimestreVisivelParaGestorUniag({
          status: triData.status,
          responsavelId: respIdPdaf,
          ehChefia: ehChefiaPdaf,
          meuUsuarioId: meuIdPdaf,
        })
      ) {
        continue;
      }
      const concDodf = conciliarPortariasDodfEscolaTrimestre({
        cotasDodfEscola: cotasDodfEsc || [],
        portariasEscolaExercicio: dadosPdaf?.portarias || [],
        exercicio,
        trimestre: t,
        regionalTemDodfNoExercicio: temBaseDodf,
      });
      triData.relatorio_conferencia_uniag = montarRelatorioConferenciaUniagTrimestre({
        escolaNome: escolaLabel,
        uexNome: dadosPdaf?.uex?.nome_uex || null,
        uexCnpj: dadosPdaf?.uex?.cnpj || escola.cnpj || null,
        regionalNome: dadosPdaf?.uex?.regional_nome || null,
        exercicio,
        trimestre: t,
        triData,
        conciliacaoDodf: concDodf,
      });
    }

    // Zero-Trust: remove integralmente saldos e lançamentos de trimestres não enviados
    // ou ainda em conferência com servidor(a) antes do encaminhamento à Chefia
    sanitizarDadosPdafParaVisaoUniag(dadosPdaf, {
      responsavelId: respIdPdaf,
      ehChefia: ehChefiaPdaf,
      meuUsuarioId: meuIdPdaf,
    });

    return res.json({
      ...dadosPdaf,
      somente_leitura: true,
      escola: {
        id: escola.id,
        nome: escola.nome,
        apelido: escola.apelido || escola.nome,
        cidade: escola.cidade || null,
        estado: escola.estado || "DF",
        cnpj: dadosPdaf?.uex?.cnpj || escola.cnpj || null,
        status: escola.status || "ativa",
        diretor: escola.diretor || null,
      },
    });
    } catch (err) {
      console.error("[CRE][GET /uniag/escolas/:escolaId/pdaf] Erro:", err);
      return res.status(500).json({ ok: false, message: "Erro ao inspecionar execução financeira da escola." });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 3.1) UNIAG — Abrir / Baixar Documento do Dossiê Comprobatório da Escola (OS, NF, CP, Extrato, Ata)
// Valida estritamente se a escola pertence à jurisdição da Regional logada (Zero-Trust)
// ══════════════════════════════════════════════════════════════════════════════
// Helper: permite à UNIAG abrir Ata de Prioridades de portaria cujo saldo foi transportado
// para um trimestre/exercício posterior que já foi regularmente encaminhado à UNIAG.
async function validarECustodiarDocumentoUniag(db, req, escolaId, docRow) {
  const permDireta = await validarAcessoTrimestreParaGestorAtual(
    db,
    req,
    escolaId,
    docRow.exercicio,
    docRow.trimestre
  );
  if (permDireta.ok) {
    await assumirCustodiaAnaliseAutomaticaUniag(
      db,
      req,
      escolaId,
      docRow.exercicio,
      docRow.trimestre
    );
    return { ok: true };
  }

  if (docRow.tipo_doc === "ATA_PRIORIDADE") {
    const [prestPosteriores] = await db.query(
      `SELECT exercicio, trimestre
         FROM financeiro_pdaf_prestacoes
        WHERE escola_id = ?
          AND (exercicio > ? OR (exercicio = ? AND trimestre >= ?))
        ORDER BY exercicio ASC, trimestre ASC`,
      [escolaId, docRow.exercicio, docRow.exercicio, docRow.trimestre]
    );
    for (const pr of prestPosteriores || []) {
      const permPost = await validarAcessoTrimestreParaGestorAtual(
        db,
        req,
        escolaId,
        pr.exercicio,
        pr.trimestre
      );
      if (permPost.ok) {
        await assumirCustodiaAnaliseAutomaticaUniag(
          db,
          req,
          escolaId,
          pr.exercicio,
          pr.trimestre
        );
        return { ok: true };
      }
    }
  }

  return permDireta;
}

router.get(
  "/uniag/escolas/:escolaId/documentos/:docId/abrir",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    const docId = Number(req.params.docId);

    if (!escolaId || !docId) {
      return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
    }

    try {
      await ensureFinanceiroTables(db);
      const [[escola]] = await db.query(
        "SELECT id FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar fora da jurisdição desta Coordenação Regional.",
        });
      }

      const [[docRow]] = await db.query(
        `SELECT id, escola_id, exercicio, trimestre, tipo_doc, nome_original, mime_type, storage_provider, storage_key
           FROM financeiro_pdaf_documentos
          WHERE id = ? AND escola_id = ?
          LIMIT 1`,
        [docId, escolaId]
      );
      if (!docRow) {
        return res.status(404).json({ ok: false, message: "Documento não localizado." });
      }

      const permAbrir = await validarECustodiarDocumentoUniag(
        db,
        req,
        escolaId,
        docRow
      );
      if (!permAbrir.ok) {
        return res.status(permAbrir.statusHttp).json({
          ok: false,
          message: permAbrir.message,
        });
      }

      const acesso = await gerarAcessoDocumentoPdaf(docRow, 900);
      return res.json(acesso);
    } catch (err) {
      console.error("[CRE][GET /uniag/escolas/:escolaId/documentos/:docId/abrir]", err);
      return res.status(500).json({
        ok: false,
        message: err?.message || "Erro ao gerar acesso ao documento comprobatório.",
      });
    }
  }
);

router.get(
  "/uniag/escolas/:escolaId/documentos-mesclados",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    try {
      const [[escola]] = await db.query(
        "SELECT id FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar fora da jurisdição desta Coordenação Regional.",
        });
      }
      const idsNum = String(req.query.ids || "")
        .split(",")
        .map((s) => Number(String(s).trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (idsNum.length > 0) {
        const phDocs = idsNum.map(() => "?").join(", ");
        const [docsMeta] = await db.query(
          `SELECT DISTINCT exercicio, trimestre, tipo_doc
             FROM financeiro_pdaf_documentos
            WHERE escola_id = ? AND id IN (${phDocs})`,
          [escolaId, ...idsNum]
        );
        for (const dm of docsMeta || []) {
          const permDm = await validarECustodiarDocumentoUniag(
            db,
            req,
            escolaId,
            dm
          );
          if (!permDm.ok) {
            return res.status(permDm.statusHttp).json({
              ok: false,
              message: permDm.message,
            });
          }
        }
      }
      return await responderDossieMescladoPdaf(db, res, escolaId, req.query.ids);
    } catch (err) {
      console.error("[CRE][GET /uniag/escolas/:escolaId/documentos-mesclados]", err);
      return res.status(500).json({ ok: false, message: "Erro ao mesclar documentos do dossiê." });
    }
  }
);

router.get(
  "/uniag/escolas/:escolaId/documentos/:docId/conteudo",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    const docId = Number(req.params.docId);

    if (!escolaId || !docId) {
      return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
    }

    try {
      await ensureFinanceiroTables(db);
      const [[escola]] = await db.query(
        "SELECT id FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar fora da jurisdição desta Coordenação Regional.",
        });
      }

      const [[docRow]] = await db.query(
        `SELECT id, escola_id, exercicio, trimestre, tipo_doc, nome_original, mime_type, storage_provider, storage_key
           FROM financeiro_pdaf_documentos
          WHERE id = ? AND escola_id = ?
          LIMIT 1`,
        [docId, escolaId]
      );
      if (!docRow) {
        return res.status(404).json({ ok: false, message: "Documento não localizado." });
      }

      const permConteudo = await validarECustodiarDocumentoUniag(
        db,
        req,
        escolaId,
        docRow
      );
      if (!permConteudo.ok) {
        return res.status(permConteudo.statusHttp).json({
          ok: false,
          message: permConteudo.message,
        });
      }

      const buffer = await lerBufferDocumentoPdaf(docRow);
      const safeName = String(docRow.nome_original || "documento.pdf").replace(/[^\x20-\x7E]/g, "_");
      res.setHeader("Content-Type", docRow.mime_type || "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
      return res.send(buffer);
    } catch (err) {
      console.error("[CRE][GET /uniag/escolas/:escolaId/documentos/:docId/conteudo]", err);
      return res.status(500).json({ ok: false, message: "Erro ao abrir documento comprobatório." });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 4) UNIAG — Decisão de Pré-Auditoria SEI sobre o Trimestre da Escola
// POST /api/cre/uniag/escolas/:escolaId/trimestres/:trimestre/avaliar
// body: { exercicio, acao: 'EM_ANALISE' | 'EM_DILIGENCIA' | 'VALIDADO_SEI', parecer_uniag, processo_sei_prestacao }
// ══════════════════════════════════════════════════════════════════════════════
router.post(
  "/uniag/escolas/:escolaId/trimestres/:trimestre/avaliar",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    const trimestre = Number(req.params.trimestre);
    const exercicio = parseExercicio(req.body?.exercicio);
    const acao = String(req.body?.acao || "").toUpperCase().trim();
    const parecerUniag = String(req.body?.parecer_uniag || "").trim();
    const processoSei = req.body?.processo_sei_prestacao
      ? String(req.body.processo_sei_prestacao).trim()
      : null;

    if (!escolaId || ![1, 2, 3, 4].includes(trimestre)) {
      return res.status(400).json({ ok: false, message: "Escola ou trimestre inválido." });
    }

    // Máquina de estados oficial (services/creUniagService.js → ACOES_UNIAG)
    const regra = ACOES_UNIAG[acao];
    if (!regra) {
      return res.status(400).json({
        ok: false,
        message: "Ação inválida. Use EM_ANALISE, CONFERIDO_UNIAG, EM_DILIGENCIA, VALIDADO_SEI ou REABRIR_ANALISE.",
      });
    }

    // D2 — Somente a Chefia da UNIAG assina o despacho no SEI (e reabre o que já foi validado)
    if (regra.somenteChefe && !isChefiaUniag(req)) {
      return res.status(403).json({
        ok: false,
        message: "Somente a Chefe da UNIAG pode validar para o SEI ou reabrir uma análise concluída.",
      });
    }

    if (regra.exigeParecer && !parecerUniag) {
      return res.status(400).json({
        ok: false,
        message:
          acao === "REABRIR_ANALISE"
            ? "Informe a justificativa da reabertura (fica registrada no histórico da prestação)."
            : "Informe no parecer técnico os ajustes que a direção da escola precisa realizar na diligência.",
      });
    }

    let conn = null;
    try {
      await ensureFinanceiroTables(db);
      await ensureCreUniagSchema(db);

      const [[escola]] = await db.query(
        "SELECT id, nome, apelido FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar não encontrada ou fora da jurisdição desta CRE.",
        });
      }

      if (acao === "VALIDADO_SEI") {
        const dadosPdaf = await carregarDadosCompletosPdafEscola(db, escolaId, exercicio);
        const triData = dadosPdaf?.trimestres?.[trimestre];
        const erros = (triData?.pendencias || []).filter((p) => p.nivel === "ERRO");
        if (erros.length > 0) {
          return res.status(422).json({
            ok: false,
            message: `Não é possível validar para o SEI enquanto houver ${erros.length} inconsistência(s) contábil(is) bloqueante(s). Devolva em diligência para correção.`,
            pendencias: erros,
          });
        }
      }

      conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
      await conn.query("START TRANSACTION");

      // Trava a linha do trimestre: duas pessoas da UNIAG não decidem ao mesmo tempo
      const [[atual]] = await conn.query(
        `SELECT status FROM financeiro_pdaf_prestacoes
          WHERE escola_id = ? AND exercicio = ? AND trimestre = ?
          LIMIT 1 FOR UPDATE`,
        [escolaId, exercicio, trimestre]
      );
      const statusAnterior = String(atual?.status || "EM_ELABORACAO").toUpperCase();

      if (!regra.origens.includes(statusAnterior)) {
        await conn.query("ROLLBACK");
        return res.status(409).json({
          ok: false,
          code: "TRANSICAO_INVALIDA",
          message: `Ação não permitida: o trimestre está "${STATUS_PRESTACAO_LABELS[statusAnterior] || statusAnterior}".`,
        });
      }

      const ehChefiaAval = isChefiaUniag(req);
      const meuIdAval = Number(req.cre_usuario?.id || 0);
      if (!ehChefiaAval && statusAnterior === "CONFERIDO_UNIAG") {
        await conn.query("ROLLBACK");
        return res.status(403).json({
          ok: false,
          code: "AGUARDANDO_CHEFIA",
          message:
            "Este trimestre já foi encaminhado à Chefia da UNIAG. Aguarde a validação final ou eventual reabertura pela Chefe.",
        });
      }
      if (ehChefiaAval) {
        const respAval = await obterResponsavelAtivoEscolaUniag(db, regionalId, escolaId);
        const visivelAval = trimestreVisivelParaGestorUniag({
          status: statusAnterior,
          responsavelId: respAval?.servidor_id || null,
          ehChefia: true,
          meuUsuarioId: meuIdAval,
        });
        if (!visivelAval) {
          await conn.query("ROLLBACK");
          return res.status(409).json({
            ok: false,
            code: "AGUARDANDO_SERVIDOR_RESPONSAVEL",
            message: `Este trimestre está sob conferência de ${respAval?.servidor_nome || "servidor(a) responsável"} e ainda não foi encaminhado à Chefia.`,
          });
        }
      }

      const gestorLabel = getGestorCreLabel(req);
      await conn.query(
        `UPDATE financeiro_pdaf_prestacoes
            SET status = ?,
                processo_sei_prestacao = COALESCE(?, processo_sei_prestacao),
                parecer_uniag = CASE WHEN ? IS NULL THEN parecer_uniag ELSE ? END,
                analisado_por = ?,
                analisado_em = NOW()
          WHERE escola_id = ? AND exercicio = ? AND trimestre = ?`,
        [
          regra.statusNovo,
          processoSei,
          parecerUniag || null,
          parecerUniag || null,
          gestorLabel,
          escolaId,
          exercicio,
          trimestre,
        ]
      );
      await conn.query("COMMIT");

      await registrarHistoricoPrestacao(db, {
        escolaId,
        exercicio,
        trimestre,
        origem: "UNIAG",
        acao,
        statusAnterior,
        statusNovo: regra.statusNovo,
        parecer: parecerUniag || null,
        processoSei,
        usuarioId: req.cre_usuario?.id,
        usuarioNome: req.cre_usuario?.nome,
        perfil: req.cre_usuario?.perfil,
        cargo: req.cargo_regional,
        ip: getIpReq(req),
      });

      const mensagens = {
        EM_ANALISE: `${trimestre}º Trimestre colocado em conferência técnica pela UNIAG.`,
        CONFERIDO_UNIAG: `${trimestre}º Trimestre conferido. Encaminhado à Chefe da UNIAG para validação no SEI.`,
        EM_DILIGENCIA: `${trimestre}º Trimestre devolvido em diligência para ajustes da escola.`,
        VALIDADO_SEI: `${trimestre}º Trimestre validado pela UNIAG! Liberado para autuação no SEI.`,
        REABRIR_ANALISE: `${trimestre}º Trimestre reaberto para nova conferência. Justificativa registrada.`,
      };

      return res.json({
        ok: true,
        status: regra.statusNovo,
        message: mensagens[acao],
      });
    } catch (err) {
      try { if (conn) await conn.query("ROLLBACK"); } catch {}
      console.error("[CRE][POST /uniag/avaliar] Erro:", err);
      return res.status(500).json({
        ok: false,
        message: "Erro ao registrar parecer da UNIAG sobre o trimestre.",
      });
    } finally {
      if (conn && conn !== db && typeof conn.release === "function") conn.release();
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 4.1) UNIAG — Histórico imutável da prestação trimestral (quem fez o quê e quando)
// GET /api/cre/uniag/escolas/:escolaId/trimestres/:trimestre/historico?exercicio=YYYY
// ══════════════════════════════════════════════════════════════════════════════
router.get(
  "/uniag/escolas/:escolaId/trimestres/:trimestre/historico",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const escolaId = Number(req.params.escolaId);
    const trimestre = Number(req.params.trimestre);
    const exercicio = parseExercicio(req.query?.exercicio);
    if (![1, 2, 3, 4].includes(trimestre)) {
      return res.status(400).json({ ok: false, message: "Trimestre inválido." });
    }
    try {
      await ensureCreUniagSchema(db);
      const [rows] = await db.query(
        `SELECT id, origem, acao, status_anterior, status_novo, parecer, processo_sei,
                usuario_nome, cargo, criado_em
           FROM financeiro_pdaf_prestacoes_historico
          WHERE escola_id = ? AND exercicio = ? AND trimestre = ?
          ORDER BY criado_em DESC, id DESC
          LIMIT 200`,
        [escolaId, exercicio, trimestre]
      );
      return res.json({
        ok: true,
        historico: (rows || []).map((r) => ({
          ...r,
          status_novo_label: STATUS_PRESTACAO_LABELS[r.status_novo] || r.status_novo,
          cargo_label: CARGOS_CRE_LABELS[r.cargo] || null,
        })),
      });
    } catch (err) {
      console.error("[CRE][GET historico prestacao]", err);
      return res.status(500).json({ ok: false, message: "Erro ao carregar o histórico da prestação." });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 5) UNIAG — Exportar Planilha Oficial .xlsx de 5 Abas de uma Escola da CRE
// GET /api/cre/uniag/escolas/:escolaId/exportar-xlsx?exercicio=YYYY
// ══════════════════════════════════════════════════════════════════════════════
router.get(
  "/uniag/escolas/:escolaId/exportar-xlsx",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    const exercicio = parseExercicio(req.query?.exercicio);

    if (!escolaId || Number.isNaN(escolaId) || escolaId <= 0) {
      return res.status(400).json({ ok: false, message: "ID de unidade escolar inválido." });
    }

    try {
      await ensureFinanceiroTables(db);

      const [[escola]] = await db.query(
        "SELECT id, nome, apelido FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar não encontrada ou não vinculada a esta Coordenação Regional.",
        });
      }

      const [dadosPdaf, respXlsx] = await Promise.all([
        carregarDadosCompletosPdafEscola(db, escolaId, exercicio),
        obterResponsavelAtivoEscolaUniag(db, regionalId, escolaId),
      ]);
      sanitizarDadosPdafParaVisaoUniag(dadosPdaf, {
        responsavelId: respXlsx?.servidor_id || null,
        ehChefia: isChefiaUniag(req),
        meuUsuarioId: Number(req.cre_usuario?.id || 0),
      });
      if (!dadosPdaf?.trimestres_encaminhados?.length) {
        return res.status(403).json({
          ok: false,
          message:
            "Acesso bloqueado: nenhum trimestre deste exercício está disponível para o seu nível de conferência na UNIAG.",
        });
      }
      const buffer = gerarBufferPlanilhaPdaf(dadosPdaf);

      const apelidoLimpo = String(escola.apelido || escola.nome || `ESCOLA_${escolaId}`)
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
      console.error("[CRE][EXPORTAR XLSX ESCOLA] Erro:", err);
      return res.status(500).json({
        ok: false,
        message: "Erro ao gerar planilha oficial .xlsx da unidade escolar.",
      });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 5.1) UNIAG — Exportar Demonstrativo Oficial PDAF em PDF (Padrão SEI-GDF)
// GET /api/cre/uniag/escolas/:escolaId/exportar-pdf?exercicio=YYYY&trimestre=1..4
// ══════════════════════════════════════════════════════════════════════════════
router.get(
  "/uniag/escolas/:escolaId/exportar-pdf",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const escolaId = Number(req.params.escolaId);
    const exercicio = parseExercicio(req.query?.exercicio);
    const triRaw = Number(req.query?.trimestre);
    const trimestre = [1, 2, 3, 4].includes(triRaw) ? triRaw : 1;
    const modo =
      String(req.query?.modo || "trimestre").toLowerCase().trim() === "anual"
        ? "anual"
        : "trimestre";
    const disposition =
      String(req.query?.disposition || "").toLowerCase().trim() === "inline"
        ? "inline"
        : "attachment";

    if (!escolaId || Number.isNaN(escolaId) || escolaId <= 0) {
      return res.status(400).json({ ok: false, message: "ID de unidade escolar inválido." });
    }

    try {
      await ensureFinanceiroTables(db);

      const [[escola]] = await db.query(
        "SELECT id, nome, apelido FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
        [escolaId, regionalId]
      );
      if (!escola) {
        return res.status(404).json({
          ok: false,
          message: "Unidade escolar não encontrada ou não vinculada a esta Coordenação Regional.",
        });
      }

      if (modo === "trimestre") {
        const permPdf = await validarAcessoTrimestreParaGestorAtual(
          db,
          req,
          escolaId,
          exercicio,
          trimestre
        );
        if (!permPdf.ok) {
          return res.status(permPdf.statusHttp).json({
            ok: false,
            message: permPdf.message,
          });
        }
        await assumirCustodiaAnaliseAutomaticaUniag(db, req, escolaId, exercicio, trimestre);
      }

      const [dadosPdaf, logos, respPdfAnual] = await Promise.all([
        carregarDadosCompletosPdafEscola(db, escolaId, exercicio),
        getEscolaLogos(escolaId),
        modo === "anual" ? obterResponsavelAtivoEscolaUniag(db, regionalId, escolaId) : Promise.resolve(null),
      ]);

      if (modo === "anual") {
        sanitizarDadosPdafParaVisaoUniag(dadosPdaf, {
          responsavelId: respPdfAnual?.servidor_id || null,
          ehChefia: isChefiaUniag(req),
          meuUsuarioId: Number(req.cre_usuario?.id || 0),
        });
        if (!dadosPdaf?.trimestres_encaminhados?.length) {
          return res.status(403).json({
            ok: false,
            message:
              "Acesso bloqueado: nenhum trimestre deste exercício está disponível para o seu nível de conferência na UNIAG.",
          });
        }
      }

      const buffer = await gerarBufferPdfPdaf(dadosPdaf, {
        trimestre,
        modo,
        logos,
      });

      const apelidoLimpo = String(escola.apelido || escola.nome || `ESCOLA_${escolaId}`)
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
      console.error("[CRE][EXPORTAR PDF ESCOLA] Erro:", err);
      return res.status(500).json({
        ok: false,
        message: "Erro ao gerar demonstrativo oficial em PDF da unidade escolar.",
      });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 5.2) UNIAG — Portarias Oficiais Publicadas no DODF (Base da Regional x Contas UEx)
//   GET    /api/cre/uniag/portarias-dodf?exercicio=YYYY      (Chefia + Servidoras)
//   POST   /api/cre/uniag/portarias-dodf/analisar-pdf        (Exclusivo Chefia UNIAG)
//   POST   /api/cre/uniag/portarias-dodf/confirmar           (Exclusivo Chefia UNIAG)
//   DELETE /api/cre/uniag/portarias-dodf/:id                 (Exclusivo Chefia UNIAG)
// ══════════════════════════════════════════════════════════════════════════════
const creDodfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

router.get(
  "/uniag/portarias-dodf",
  exigirCargoRegional("chefe_uniag"),
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const exercicio = parseExercicio(req.query?.exercicio);

    try {
      await ensureFinanceiroTables(db);
      await ensureCreUniagSchema(db);

      const [[portariasRows], [cotasRows], [escolasRows]] = await Promise.all([
        db.query(
          `SELECT id, regional_id, exercicio, numero_portaria, tipo,
                  DATE_FORMAT(data_portaria, '%Y-%m-%d') AS data_portaria,
                  arquivo_nome, total_unidades_regional, valor_total_regional,
                  importado_por, importado_em
             FROM cre_uniag_portarias_dodf
            WHERE regional_id = ? AND exercicio = ?
            ORDER BY data_portaria DESC, id DESC`,
          [regionalId, exercicio]
        ),
        db.query(
          `SELECT c.id, c.portaria_dodf_id, c.numero_portaria, c.tipo,
                  DATE_FORMAT(c.data_portaria, '%Y-%m-%d') AS data_portaria,
                  c.escola_id, c.eh_cota_propria_cre, c.nome_dodf,
                  c.valor_custeio, c.valor_capital, c.valor_total,
                  COALESCE(e.apelido, e.nome) AS escola_apelido
             FROM cre_uniag_portarias_cotas c
             LEFT JOIN escolas e ON e.id = c.escola_id
            WHERE c.regional_id = ? AND c.exercicio = ?
            ORDER BY c.eh_cota_propria_cre DESC, c.nome_dodf ASC`,
          [regionalId, exercicio]
        ),
        db.query(
          "SELECT id FROM escolas WHERE regional_id = ?",
          [regionalId]
        ),
      ]);

      const escolaIds = (escolasRows || []).map((e) => Number(e.id)).filter((n) => n > 0);
      const lancadasPorEscolaChave = new Map();
      if (escolaIds.length > 0) {
        const ph = escolaIds.map(() => "?").join(", ");
        const [lancRows] = await db.query(
          `SELECT escola_id, numero_portaria, credito_custeio, credito_capital,
                  DATE_FORMAT(data_pagamento_credito, '%Y-%m-%d') AS data_pagamento_credito,
                  processo_sei_liberacao
             FROM financeiro_pdaf_portarias
            WHERE exercicio = ? AND eh_reprogramado = 0 AND escola_id IN (${ph})`,
          [exercicio, ...escolaIds]
        );
        for (const l of lancRows || []) {
          const ch = normalizarChavePortariaComparacao(l.numero_portaria, exercicio);
          if (ch) {
            lancadasPorEscolaChave.set(`${l.escola_id}::${ch}`, l);
          }
        }
      }

      const cotasPorPortariaId = new Map();
      for (const c of cotasRows || []) {
        const pid = Number(c.portaria_dodf_id);
        if (!cotasPorPortariaId.has(pid)) cotasPorPortariaId.set(pid, []);

        let situacaoEscola = "SEM_VINCULO_PORTAL";
        let dataCreditoUex = null;
        if (c.escola_id) {
          const ch = normalizarChavePortariaComparacao(c.numero_portaria, exercicio);
          const lanc = lancadasPorEscolaChave.get(`${c.escola_id}::${ch}`);
          if (!lanc) {
            situacaoEscola = "AGUARDANDO_LIBERACAO_SEI";
          } else {
            dataCreditoUex = lanc.data_pagamento_credito || null;
            const okCust =
              Math.round(Number(c.valor_custeio || 0) * 100) ===
              Math.round(Number(lanc.credito_custeio || 0) * 100);
            const okCap =
              Math.round(Number(c.valor_capital || 0) * 100) ===
              Math.round(Number(lanc.credito_capital || 0) * 100);
            situacaoEscola = okCust && okCap ? "CREDITADA_CONFORME" : "DIVERGENCIA_VALOR";
          }
        }

        cotasPorPortariaId.get(pid).push({
          ...c,
          valor_custeio: Number(c.valor_custeio || 0),
          valor_capital: Number(c.valor_capital || 0),
          valor_total: Number(c.valor_total || 0),
          situacao_uex: situacaoEscola,
          data_credito_uex: dataCreditoUex,
        });
      }

      const portarias = (portariasRows || []).map((p) => {
        const cotas = cotasPorPortariaId.get(Number(p.id)) || [];
        return {
          ...p,
          valor_total_regional: Number(p.valor_total_regional || 0),
          creditadas_conforme: cotas.filter((c) => c.situacao_uex === "CREDITADA_CONFORME").length,
          aguardando_sei: cotas.filter((c) => c.situacao_uex === "AGUARDANDO_LIBERACAO_SEI").length,
          com_divergencia: cotas.filter((c) => c.situacao_uex === "DIVERGENCIA_VALOR").length,
          cotas,
        };
      });

      return res.json({ ok: true, exercicio, portarias });
    } catch (err) {
      console.error("[CRE][GET /uniag/portarias-dodf]", err);
      return res.status(500).json({ ok: false, message: "Erro ao listar portarias oficiais do DODF." });
    }
  }
);

router.post(
  "/uniag/portarias-dodf/analisar-pdf",
  exigirChefiaUniag,
  (req, res, next) => {
    creDodfUpload.single("arquivo")(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          ok: false,
          message: err.message || "Falha ao receber o arquivo PDF do DODF.",
        });
      }
      next();
    });
  },
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ ok: false, message: "Selecione um arquivo PDF do Diário Oficial (DODF)." });
    }

    try {
      const [[[regional]], [escolasRegional]] = await Promise.all([
        db.query("SELECT id, nome, apelido, codigo_cre, cidade FROM regionais WHERE id = ? LIMIT 1", [regionalId]),
        db.query(
          `SELECT id, nome, apelido, cidade, cnpj, COALESCE(eh_uex_regional, 0) AS eh_uex_regional
             FROM escolas
            WHERE regional_id = ?
              AND COALESCE(LOWER(status), 'ativa') <> 'cancelada'
            ORDER BY eh_uex_regional DESC, apelido ASC, nome ASC`,
          [regionalId]
        ),
      ]);

      const resultado = await extrairPortariasDodfBuffer(req.file.buffer, {
        regional,
        escolasRegional,
      });

      if (resultado.portarias_com_cotas_na_regional.length === 0) {
        return res.status(422).json({
          ok: false,
          message:
            resultado.total_portarias_pdaf_no_pdf > 0
              ? `Foram lidas ${resultado.total_portarias_pdaf_no_pdf} Portaria(s) PDAF no PDF, mas nenhuma contempla unidades desta Coordenação Regional (${regional?.apelido || regional?.cidade || "CRE"}).`
              : "Nenhuma Portaria de descentralização do PDAF/SEEDF com Anexo Único foi identificada neste PDF.",
          detalhes: resultado,
        });
      }

      return res.json({
        ...resultado,
        arquivo_nome: req.file.originalname || "portaria_dodf.pdf",
        escolas_disponiveis: (escolasRegional || []).map((e) => ({
          id: Number(e.id),
          label: e.apelido || e.nome,
          eh_uex_regional: Boolean(e.eh_uex_regional),
        })),
      });
    } catch (err) {
      console.error("[CRE][POST /uniag/portarias-dodf/analisar-pdf]", err);
      return res.status(422).json({
        ok: false,
        message: err?.message || "Não foi possível extrair as portarias deste PDF do DODF.",
      });
    }
  }
);

router.post(
  "/uniag/portarias-dodf/confirmar",
  exigirChefiaUniag,
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const portariasInput = Array.isArray(req.body?.portarias) ? req.body.portarias : [];
    const arquivoNome = String(req.body?.arquivo_nome || "portaria_dodf.pdf").slice(0, 250);
    const sha256Pdf = req.body?.sha256_pdf ? String(req.body.sha256_pdf).slice(0, 64) : null;

    if (portariasInput.length === 0) {
      return res.status(400).json({ ok: false, message: "Nenhuma portaria selecionada para importação." });
    }

    let conn = null;
    try {
      await ensureCreUniagSchema(db);
      const [escValidasRows] = await db.query(
        "SELECT id FROM escolas WHERE regional_id = ?",
        [regionalId]
      );
      const idsEscolasValidas = new Set((escValidasRows || []).map((r) => Number(r.id)));

      conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
      await conn.query("START TRANSACTION");

      const gestorLabel = getGestorCreLabel(req);
      const importadas = [];

      for (const p of portariasInput) {
        const numeroPortaria = String(p.numero_portaria || "").trim().slice(0, 40);
        if (!numeroPortaria) continue;
        const exercicio = parseExercicio(p.exercicio);
        const tipo = String(p.tipo || "ORDINARIO").toUpperCase() === "EMENDA" ? "EMENDA" : "ORDINARIO";
        const dataPortaria = /^\d{4}-\d{2}-\d{2}$/.test(String(p.data_portaria || ""))
          ? String(p.data_portaria)
          : null;
        const cotas = Array.isArray(p.cotas_regional) ? p.cotas_regional : [];
        if (cotas.length === 0) continue;

        const valorTotalReg = Number(
          cotas
            .reduce((acc, c) => acc + Number(c.valor_custeio || 0) + Number(c.valor_capital || 0), 0)
            .toFixed(2)
        );

        await conn.query(
          `INSERT INTO cre_uniag_portarias_dodf
             (regional_id, exercicio, numero_portaria, data_portaria, tipo, arquivo_nome, sha256_pdf,
              total_unidades_regional, valor_total_regional, importado_por)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             exercicio = VALUES(exercicio),
             data_portaria = COALESCE(VALUES(data_portaria), data_portaria),
             tipo = VALUES(tipo),
             arquivo_nome = VALUES(arquivo_nome),
             sha256_pdf = COALESCE(VALUES(sha256_pdf), sha256_pdf),
             total_unidades_regional = VALUES(total_unidades_regional),
             valor_total_regional = VALUES(valor_total_regional),
             importado_por = VALUES(importado_por),
             importado_em = NOW()`,
          [
            regionalId,
            exercicio,
            numeroPortaria,
            dataPortaria,
            tipo,
            arquivoNome,
            sha256Pdf,
            cotas.length,
            valorTotalReg,
            gestorLabel,
          ]
        );

        const [[portRow]] = await conn.query(
          "SELECT id FROM cre_uniag_portarias_dodf WHERE regional_id = ? AND numero_portaria = ? LIMIT 1",
          [regionalId, numeroPortaria]
        );
        const portariaDodfId = Number(portRow.id);

        await conn.query(
          "DELETE FROM cre_uniag_portarias_cotas WHERE portaria_dodf_id = ? AND regional_id = ?",
          [portariaDodfId, regionalId]
        );

        for (const c of cotas) {
          const nomeDodf = String(c.nome_dodf || "").trim().slice(0, 250);
          if (!nomeDodf) continue;
          const escIdCand = c.escola_id ? Number(c.escola_id) : null;
          const escolaIdSeguro = escIdCand && idsEscolasValidas.has(escIdCand) ? escIdCand : null;
          const vc = Number(Number(c.valor_custeio || 0).toFixed(2));
          const vk = Number(Number(c.valor_capital || 0).toFixed(2));
          const vt = Number((vc + vk).toFixed(2));

          await conn.query(
            `INSERT INTO cre_uniag_portarias_cotas
               (portaria_dodf_id, regional_id, exercicio, numero_portaria, data_portaria, tipo,
                escola_id, eh_cota_propria_cre, nome_dodf, valor_custeio, valor_capital, valor_total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              portariaDodfId,
              regionalId,
              exercicio,
              numeroPortaria,
              dataPortaria,
              tipo,
              escolaIdSeguro,
              c.eh_cota_propria_cre ? 1 : 0,
              nomeDodf,
              vc,
              vk,
              vt,
            ]
          );
        }

        importadas.push({
          id: portariaDodfId,
          numero_portaria: numeroPortaria,
          exercicio,
          tipo,
          cotas_salvas: cotas.length,
        });
      }

      await conn.query("COMMIT");

      await registrarAuditoriaUniag(db, req, "dodf.importar_portarias", null, {
        arquivo_nome: arquivoNome,
        portarias: importadas,
      });

      return res.status(201).json({
        ok: true,
        importadas,
        message: `${importadas.length} Portaria(s) oficial(is) do DODF registrada(s) na base de conferência da UNIAG!`,
      });
    } catch (err) {
      try { if (conn) await conn.query("ROLLBACK"); } catch {}
      console.error("[CRE][POST /uniag/portarias-dodf/confirmar]", err);
      return res.status(500).json({ ok: false, message: "Erro ao salvar as cotas da Portaria do DODF." });
    } finally {
      if (conn && conn !== db && typeof conn.release === "function") conn.release();
    }
  }
);

router.delete(
  "/uniag/portarias-dodf/:id",
  exigirChefiaUniag,
  async (req, res) => {
    const db = req.db || pool;
    const regionalId = Number(req.regional_id);
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ ok: false, message: "ID inválido." });

    try {
      await ensureCreUniagSchema(db);
      const [[alvo]] = await db.query(
        "SELECT id, numero_portaria FROM cre_uniag_portarias_dodf WHERE id = ? AND regional_id = ? LIMIT 1",
        [id, regionalId]
      );
      if (!alvo) {
        return res.status(404).json({ ok: false, message: "Portaria não encontrada nesta Regional." });
      }
      await db.query("DELETE FROM cre_uniag_portarias_cotas WHERE portaria_dodf_id = ? AND regional_id = ?", [id, regionalId]);
      await db.query("DELETE FROM cre_uniag_portarias_dodf WHERE id = ? AND regional_id = ?", [id, regionalId]);
      await registrarAuditoriaUniag(db, req, "dodf.remover_portaria", id, { numero_portaria: alvo.numero_portaria });
      return res.json({ ok: true, message: `Portaria ${alvo.numero_portaria} removida da base oficial da Regional.` });
    } catch (err) {
      console.error("[CRE][DELETE /uniag/portarias-dodf/:id]", err);
      return res.status(500).json({ ok: false, message: "Erro ao remover portaria oficial." });
    }
  }
);

// ══════════════════════════════════════════════════════════════════════════════
// 6) FOTO DO PERFIL DO GESTOR REGIONAL (compatível com HeaderGlobal)
// GET & POST /api/cre/me/foto
// ══════════════════════════════════════════════════════════════════════════════
router.get("/me/foto", async (req, res) => {
  try {
    const userId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0);
    if (!userId) return res.status(400).json({ ok: false, message: "Usuário não identificado." });

    const [[row]] = await pool.query(
      "SELECT COALESCE(foto, '') AS foto_url FROM usuarios WHERE id = ? LIMIT 1",
      [userId]
    );

    let fotoUrl = row?.foto_url ? String(row.foto_url) : "";
    if (fotoUrl && !fotoUrl.startsWith("http")) {
      const bucket = process.env.DO_SPACES_BUCKET || process.env.SPACES_BUCKET || "educa-melhor-uploads";
      const region = process.env.DO_SPACES_REGION || process.env.SPACES_REGION || "nyc3";
      const key = fotoUrl.replace(/^\/+/, "");
      fotoUrl = `https://${bucket}.${region}.digitaloceanspaces.com/${key}`;
    }

    return res.json({ foto_url: fotoUrl });
  } catch (err) {
    console.error("[CRE][GET /me/foto] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar foto do perfil." });
  }
});

router.post("/me/foto", crePhotoUpload.single("foto"), async (req, res) => {
  try {
    const userId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0);
    const regionalId = Number(req.regional_id || 0);
    if (!userId || !regionalId || !req.file) {
      return res.status(400).json({ ok: false, message: "Arquivo ou contexto regional inválido." });
    }

    const ext = req.__cre_photo_ext || "jpg";
    const fotoUrl = `/uploads/cre_${regionalId}/usuarios/${userId}.${ext}`;

    if (s3Cre) {
      const key = fotoUrl.replace(/^\/+/, "");
      const buffer = await fs.promises.readFile(req.file.path);
      await s3Cre.send(
        new PutObjectCommand({
          Bucket: SPACES_BUCKET,
          Key: key,
          Body: buffer,
          ACL: "public-read",
          ContentType: req.file.mimetype,
          CacheControl: "public, max-age=31536000",
        })
      );
    }

    await pool.query("UPDATE usuarios SET foto = ? WHERE id = ?", [fotoUrl, userId]);
    return res.json({ foto_url: fotoUrl });
  } catch (err) {
    console.error("[CRE][POST /me/foto] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar foto do perfil." });
  }
});

export default router;
