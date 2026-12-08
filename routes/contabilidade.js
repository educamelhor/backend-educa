// routes/contabilidade.js
// ============================================================================
// EDUCA.MELHOR — Portal Multi-Unidade do Contador / Escritório Contábil
// Escopo isolado: "contabilidade" (acessa Carteira, Checkout Asaas e PDAF das unidades ativas)
// ============================================================================

import express from "express";
import pool from "../db.js";
import asaasEducaService from "../services/asaasEducaService.js";
import {
  ensureContabilidadeSchema,
  sincronizarUexRegionais,
  obterTabelaPrecificacaoContabil,
  ativarModuloFinanceiroPdafUnidade,
  liquidarFaturaContabilAtomica,
} from "../services/contabilidadeSchemaService.js";
import { ensureFinanceiroTables } from "./financeiro.js";

const router = express.Router();

// Middleware Zero-Trust de validação de sessão contábil ativa
export async function verificarContabilidade(req, res, next) {
  try {
    if (req.method === "OPTIONS") return next();

    const scope = String(req.user?.scope || "").toLowerCase().trim();
    if (scope !== "contabilidade") {
      return res.status(403).json({
        ok: false,
        message: "Acesso restrito a Contadores e Escritórios de Contabilidade.",
      });
    }

    const db = req.db || pool;
    await ensureContabilidadeSchema(db);

    const usuarioId = Number(req.user?.usuario_id || req.user?.usuarioId || 0);
    const escritorioId = Number(req.user?.escritorio_id || 0);

    if (!usuarioId || !escritorioId) {
      return res.status(401).json({ ok: false, message: "Sessão contábil inválida." });
    }

    const [[check]] = await db.query(
      `SELECT u.id, u.ativo, u.desligado_em,
              ec.id AS escritorio_id, ec.status AS escritorio_status
         FROM usuarios u
         JOIN escritorios_contabeis ec ON ec.id = u.escritorio_id
        WHERE u.id = ? AND ec.id = ?
        LIMIT 1`,
      [usuarioId, escritorioId]
    );

    if (
      !check ||
      Number(check.ativo) !== 1 ||
      check.desligado_em ||
      String(check.escritorio_status || "").toLowerCase() !== "ativo"
    ) {
      return res.status(401).json({
        ok: false,
        message: "Sua sessão contábil foi revogada ou o escritório está inativo.",
      });
    }

    req.escritorio_id = escritorioId;
    return next();
  } catch (err) {
    console.error("[CONTABILIDADE][GUARD] Erro:", err?.message || err);
    return res.status(500).json({ ok: false, message: "Erro ao validar sessão contábil." });
  }
}

router.use(verificarContabilidade);

// Foto do perfil contábil para o HeaderGlobal
router.get("/me/foto", async (req, res) => {
  const db = req.db || pool;
  try {
    const uid = Number(req.user?.usuario_id || req.user?.usuarioId || 0);
    const [[row]] = await db.query("SELECT COALESCE(foto, '') AS foto_url FROM usuarios WHERE id = ? LIMIT 1", [uid]);
    return res.json({ ok: true, foto_url: row?.foto_url || "" });
  } catch {
    return res.json({ ok: true, foto_url: "" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 1) CARTEIRA CONSOLIDADA DO ESCRITÓRIO + SEMÁFORO PDAF + FATURAS
// GET /api/contabilidade/carteira?exercicio=2026
// ══════════════════════════════════════════════════════════════════════════════
router.get("/carteira", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = req.escritorio_id;
  const anoAtual = new Date().getFullYear();
  const exercicioReq = Number(req.query?.exercicio);
  const exercicio =
    Number.isInteger(exercicioReq) && exercicioReq >= 2025 && exercicioReq <= 2100
      ? exercicioReq
      : Math.max(2025, anoAtual);

  try {
    await ensureContabilidadeSchema(db);
    await ensureFinanceiroTables(db);
    await sincronizarUexRegionais(db);

    const [[escritorio]] = await db.query(
      `SELECT id, tipo_pessoa, nome_exibicao, razao_social, cpf_cnpj, crc_registro, crc_uf,
              email_cobranca, telefone, cidade, estado, ciclo_preferido,
              cortesia_ceo, DATE_FORMAT(cortesia_ate, '%Y-%m-%d') AS cortesia_ate, cortesia_motivo, status
         FROM escritorios_contabeis
        WHERE id = ?
        LIMIT 1`,
      [escritorioId]
    );

    const precificacao = await obterTabelaPrecificacaoContabil(db);
    const diasTolerancia = Number(precificacao.dias_tolerancia_vencimento ?? 7);

    const [vinculosRows] = await db.query(
      `SELECT
         v.id AS vinculo_id,
         v.escola_id,
         v.regional_id,
         v.tipo_unidade,
         v.ciclo,
         v.valor_contratado,
         v.status_vinculo,
         v.origem_ativacao,
         v.ultima_fatura_id,
         DATE_FORMAT(v.cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
         DATE_FORMAT(v.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
         DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS hoje_iso,
         e.nome,
         e.apelido,
         e.cnpj,
         e.cidade,
         e.estado,
         COALESCE(e.eh_uex_regional, 0) AS eh_uex_regional,
         COALESCE(r.apelido, r.codigo_cre, r.nome) AS regional_label
       FROM contabilidade_vinculos v
       JOIN escolas e ON e.id = v.escola_id
       LEFT JOIN regionais r ON r.id = COALESCE(v.regional_id, e.regional_id)
       WHERE v.escritorio_id = ?
         AND v.status_vinculo != 'ENCERRADO'
       ORDER BY FIELD(v.status_vinculo, 'ATIVO', 'AGUARDANDO_PAGAMENTO', 'VENCIDO_BLOQUEADO'),
                COALESCE(e.eh_uex_regional, 0) DESC,
                COALESCE(e.apelido, e.nome) ASC`,
      [escritorioId]
    );

    // Busca estatísticas rápidas do PDAF apenas das unidades ATIVAS desta carteira
    const idsAtivos = (vinculosRows || [])
      .filter((v) => v.status_vinculo === "ATIVO" || Boolean(escritorio?.cortesia_ceo))
      .map((v) => Number(v.escola_id));

    const pdafStatsMap = new Map();
    if (idsAtivos.length > 0) {
      const ph = idsAtivos.map(() => "?").join(", ");
      const [portRows] = await db
        .query(
          `SELECT escola_id,
                  COUNT(*) AS qtd_portarias,
                  COALESCE(SUM(credito_custeio + credito_capital), 0) AS total_creditos
             FROM financeiro_pdaf_portarias
            WHERE escola_id IN (${ph}) AND exercicio = ?
            GROUP BY escola_id`,
          [...idsAtivos, exercicio]
        )
        .catch(() => [[]]);

      const [despRows] = await db
        .query(
          `SELECT escola_id,
                  COUNT(*) AS qtd_despesas,
                  COALESCE(SUM(valor_total), 0) AS total_despesas
             FROM financeiro_pdaf_despesas
            WHERE escola_id IN (${ph}) AND exercicio = ?
            GROUP BY escola_id`,
          [...idsAtivos, exercicio]
        )
        .catch(() => [[]]);

      const [prestRows] = await db
        .query(
          `SELECT escola_id, trimestre, status
             FROM financeiro_pdaf_prestacoes
            WHERE escola_id IN (${ph}) AND exercicio = ?`,
          [...idsAtivos, exercicio]
        )
        .catch(() => [[]]);

      for (const idU of idsAtivos) {
        pdafStatsMap.set(idU, {
          qtd_portarias: 0,
          total_creditos: 0,
          qtd_despesas: 0,
          total_despesas: 0,
          trimestres: { 1: "EM_ELABORACAO", 2: "EM_ELABORACAO", 3: "EM_ELABORACAO", 4: "EM_ELABORACAO" },
        });
      }
      for (const p of portRows || []) {
        const st = pdafStatsMap.get(Number(p.escola_id));
        if (st) {
          st.qtd_portarias = Number(p.qtd_portarias || 0);
          st.total_creditos = Number(p.total_creditos || 0);
        }
      }
      for (const d of despRows || []) {
        const st = pdafStatsMap.get(Number(d.escola_id));
        if (st) {
          st.qtd_despesas = Number(d.qtd_despesas || 0);
          st.total_despesas = Number(d.total_despesas || 0);
        }
      }
      for (const pr of prestRows || []) {
        const st = pdafStatsMap.get(Number(pr.escola_id));
        if (st && [1, 2, 3, 4].includes(Number(pr.trimestre))) {
          st.trimestres[Number(pr.trimestre)] = pr.status || "EM_ELABORACAO";
        }
      }
    }

    const hojeIso = new Date().toISOString().slice(0, 10);
    const temCortesia =
      Number(escritorio?.cortesia_ceo) === 1 &&
      (!escritorio?.cortesia_ate || escritorio.cortesia_ate >= hojeIso);

    const unidades = (vinculosRows || []).map((v) => {
      let liberadaOperacao = temCortesia || v.status_vinculo === "ATIVO";
      let somenteLeitura = false;
      let diasParaVencer = null;

      if (!temCortesia && v.cobertura_fim) {
        const diffMs =
          new Date(`${v.cobertura_fim}T12:00:00Z`).getTime() -
          new Date(`${v.hoje_iso || hojeIso}T12:00:00Z`).getTime();
        diasParaVencer = Math.round(diffMs / 86_400_000);
        if (diasParaVencer < -diasTolerancia || v.status_vinculo === "VENCIDO_BLOQUEADO") {
          somenteLeitura = true;
        }
      }

      return {
        ...v,
        eh_uex_regional: Boolean(v.eh_uex_regional),
        liberada_operacao: liberadaOperacao,
        somente_leitura: somenteLeitura,
        dias_para_vencer: diasParaVencer,
        pdaf_resumo: liberadaOperacao ? pdafStatsMap.get(Number(v.escola_id)) || null : null,
      };
    });

    // Faturas do escritório + itens
    const [faturasRows] = await db.query(
      `SELECT
         id, ciclo, tipo_fatura, competencia_label, qtd_unidades,
         valor_unitario_base, valor_ancora_unitario, valor_desconto, valor_total,
         DATE_FORMAT(cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
         DATE_FORMAT(cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
         DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
         data_pagamento, status, gateway_provider, gateway_charge_id,
         invoice_url, boleto_url, boleto_linha_digitavel,
         pix_qrcode_base64, pix_copia_cola, lote_fundador_aplicado, created_at
       FROM faturas_saas_educa
       WHERE escritorio_id = ?
       ORDER BY id DESC
       LIMIT 50`,
      [escritorioId]
    );

    const faturaIds = (faturasRows || []).map((f) => Number(f.id));
    const itensPorFatura = new Map();
    if (faturaIds.length > 0) {
      const ph = faturaIds.map(() => "?").join(", ");
      const [itensRows] = await db.query(
        `SELECT * FROM faturas_saas_itens WHERE fatura_id IN (${ph}) ORDER BY id ASC`,
        faturaIds
      );
      for (const it of itensRows || []) {
        const fid = Number(it.fatura_id);
        if (!itensPorFatura.has(fid)) itensPorFatura.set(fid, []);
        itensPorFatura.get(fid).push(it);
      }
    }

    const faturas = (faturasRows || []).map((f) => ({
      ...f,
      lote_fundador_aplicado: Boolean(f.lote_fundador_aplicado),
      itens: itensPorFatura.get(Number(f.id)) || [],
    }));

    return res.json({
      ok: true,
      exercicio,
      escritorio: {
        ...escritorio,
        cortesia_ceo: Boolean(escritorio?.cortesia_ceo),
        cortesia_vigente: temCortesia,
      },
      precificacao,
      asaas_configurado: asaasEducaService.isConfigured,
      unidades,
      faturas,
    });
  } catch (err) {
    console.error("[CONTABILIDADE][CARTEIRA] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar sua carteira contábil." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2) CATÁLOGO OFICIAL DE UNIDADES CADASTRADAS PELO CEO (PARA SELEÇÃO DO CONTADOR)
// GET /api/contabilidade/catalogo-unidades
// Contador NÃO cadastra escolas: apenas seleciona unidades públicas livres.
// ══════════════════════════════════════════════════════════════════════════════
router.get("/catalogo-unidades", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = req.escritorio_id;

  try {
    await ensureContabilidadeSchema(db);
    await sincronizarUexRegionais(db);

    const [unidadesRows] = await db.query(`
      SELECT
        e.id,
        e.nome,
        e.apelido,
        e.cnpj,
        e.cidade,
        e.estado,
        e.regional_id,
        COALESCE(e.eh_uex_regional, 0) AS eh_uex_regional,
        COALESCE(r.apelido, r.codigo_cre, r.nome) AS regional_label
      FROM escolas e
      LEFT JOIN regionais r ON r.id = e.regional_id
      WHERE COALESCE(NULLIF(LOWER(TRIM(e.origem)), ''), 'publica') <> 'particular'
        AND COALESCE(LOWER(e.status), 'ativa') <> 'cancelada'
      ORDER BY COALESCE(e.eh_uex_regional, 0) DESC, COALESCE(r.apelido, '') ASC, COALESCE(e.apelido, e.nome) ASC
    `);

    const [vinculosAtivos] = await db.query(`
      SELECT escola_id, escritorio_id, status_vinculo
        FROM contabilidade_vinculos
       WHERE status_vinculo != 'ENCERRADO'
    `);

    const meuMapa = new Map();
    const ocupadasOutro = new Set();

    for (const v of vinculosAtivos || []) {
      const eid = Number(v.escola_id);
      if (Number(v.escritorio_id) === Number(escritorioId)) {
        meuMapa.set(eid, v.status_vinculo);
      } else if (v.status_vinculo === "ATIVO") {
        ocupadasOutro.add(eid);
      }
    }

    const catalogo = (unidadesRows || []).map((u) => {
      const eid = Number(u.id);
      const meuStatus = meuMapa.get(eid) || null;
      const emOutro = ocupadasOutro.has(eid);
      return {
        id: eid,
        nome: u.nome,
        apelido: u.apelido,
        cnpj: u.cnpj,
        cidade: u.cidade,
        estado: u.estado,
        regional_id: u.regional_id,
        regional_label: u.regional_label || "Rede Pública DF",
        eh_uex_regional: Boolean(u.eh_uex_regional),
        tipo_unidade: u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
        meu_status_vinculo: meuStatus,
        ocupada_outro_escritorio: emOutro,
        disponivel_para_selecao: !emOutro && meuStatus !== "ATIVO",
      };
    });

    return res.json({ ok: true, catalogo });
  } catch (err) {
    console.error("[CONTABILIDADE][CATALOGO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar unidades disponíveis." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3) CHECKOUT MULTI-UNIDADE (SELEÇÃO / RENOVAÇÃO + EMISSÃO PIX / BOLETO ASAAS)
// POST /api/contabilidade/checkout-vinculos
// body: { unidades_ids: number[], ciclo: 'MENSAL' | 'SEMESTRAL' | 'ANUAL' }
// ══════════════════════════════════════════════════════════════════════════════
router.post("/checkout-vinculos", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = req.escritorio_id;
  const cicloReq = String(req.body?.ciclo || "MENSAL").trim().toUpperCase();
  const ciclo = ["MENSAL", "SEMESTRAL", "ANUAL"].includes(cicloReq) ? cicloReq : "MENSAL";

  const unidadesIds = Array.isArray(req.body?.unidades_ids)
    ? [...new Set(req.body.unidades_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];

  if (unidadesIds.length === 0) {
    return res.status(400).json({
      ok: false,
      message: "Selecione ao menos 1 Escola Pública ou Regional (CRE) para vincular/renovar.",
    });
  }

  let conn = null;
  try {
    await ensureContabilidadeSchema(db);
    const precificacao = await obterTabelaPrecificacaoContabil(db);
    const plano =
      precificacao.planos.find((p) => p.ciclo === ciclo) || precificacao.planos[0];

    if (!plano) {
      return res.status(500).json({ ok: false, message: "Tabela de planos indisponível." });
    }

    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");

    const [[escritorio]] = await conn.query(
      `SELECT *, DATE_FORMAT(cortesia_ate, '%Y-%m-%d') AS cortesia_ate_iso
         FROM escritorios_contabeis
        WHERE id = ?
        FOR UPDATE`,
      [escritorioId]
    );

    if (!escritorio || escritorio.status !== "ativo") {
      await conn.query("ROLLBACK");
      return res.status(403).json({ ok: false, message: "Escritório contábil inativo." });
    }

    const ph = unidadesIds.map(() => "?").join(", ");
    const [unidadesRows] = await conn.query(
      `SELECT id, nome, apelido, regional_id, COALESCE(eh_uex_regional, 0) AS eh_uex_regional
         FROM escolas
        WHERE id IN (${ph})
          AND COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') <> 'particular'
          AND COALESCE(LOWER(status), 'ativa') <> 'cancelada'`,
      unidadesIds
    );

    if (!unidadesRows || unidadesRows.length === 0) {
      await conn.query("ROLLBACK");
      return res.status(400).json({ ok: false, message: "Nenhuma unidade pública válida selecionada." });
    }

    // Trava anti-sequestro: verifica se alguma das unidades já está ATIVA em outro escritório
    const [conflitos] = await conn.query(
      `SELECT v.escola_id, COALESCE(e.apelido, e.nome) AS nome_unidade
         FROM contabilidade_vinculos v
         JOIN escolas e ON e.id = v.escola_id
        WHERE v.escola_id IN (${ph})
          AND v.escritorio_id <> ?
          AND v.status_vinculo = 'ATIVO'`,
      [...unidadesIds, escritorioId]
    );

    if (conflitos && conflitos.length > 0) {
      await conn.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        code: "UNIDADE_OCUPADA",
        message: `A unidade "${conflitos[0].nome_unidade}" já possui outro contador ativo vinculado. Em caso de substituição contratual, solicite a transferência ao administrador.`,
      });
    }

    const hojeIso = new Date().toISOString().slice(0, 10);
    const temCortesia =
      Number(escritorio.cortesia_ceo) === 1 &&
      (!escritorio.cortesia_ate_iso || escritorio.cortesia_ate_iso >= hojeIso);

    // ── Fluxo A: Escritório em período de Cortesia Piloto CEO ──
    if (temCortesia) {
      for (const u of unidadesRows) {
        const [[existente]] = await conn.query(
          `SELECT id FROM contabilidade_vinculos
            WHERE escritorio_id = ? AND escola_id = ? AND status_vinculo != 'ENCERRADO'
            LIMIT 1`,
          [escritorioId, u.id]
        );
        if (existente) {
          await conn.query(
            `UPDATE contabilidade_vinculos
                SET status_vinculo = 'ATIVO',
                    origem_ativacao = 'CORTESIA_CEO',
                    ciclo = ?,
                    cobertura_inicio = COALESCE(cobertura_inicio, CURDATE()),
                    cobertura_fim = COALESCE(?, DATE_ADD(CURDATE(), INTERVAL ? DAY))
              WHERE id = ?`,
            [ciclo, escritorio.cortesia_ate_iso || null, plano.dias_cobertura, existente.id]
          );
        } else {
          await conn.query(
            `INSERT INTO contabilidade_vinculos
              (escritorio_id, escola_id, regional_id, tipo_unidade, ciclo, valor_contratado,
               status_vinculo, origem_ativacao, cobertura_inicio, cobertura_fim)
             VALUES (?, ?, ?, ?, ?, 0.00, 'ATIVO', 'CORTESIA_CEO', CURDATE(), COALESCE(?, DATE_ADD(CURDATE(), INTERVAL ? DAY)))`,
            [
              escritorioId,
              u.id,
              u.regional_id || null,
              u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
              ciclo,
              escritorio.cortesia_ate_iso || null,
              plano.dias_cobertura,
            ]
          );
        }
        await ativarModuloFinanceiroPdafUnidade(conn, u.id);
      }

      await conn.query("COMMIT");
      return res.status(201).json({
        ok: true,
        cortesia_aplicada: true,
        unidades_ativadas: unidadesRows.length,
        message: `✅ ${unidadesRows.length} unidade(s) ativada(s) imediatamente pela sua Cortesia Piloto!`,
      });
    }

    // ── Fluxo B: Faturamento Consolidado B2B (N unidades × Valor do Ciclo) ──
    const valorUnit = Number(plano.valor_por_unidade);
    const valorAncoraUnit = Number(plano.valor_ancora_tabela || valorUnit);
    const qtd = unidadesRows.length;
    const subtotal = Number((qtd * valorUnit).toFixed(2));
    const descPct = Math.max(0, Math.min(90, Number(escritorio.desconto_percentual_custom || 0)));
    const valorDesconto = Number(((subtotal * descPct) / 100).toFixed(2));
    const valorTotal = Math.max(5.0, Number((subtotal - valorDesconto).toFixed(2)));

    // Prepara vínculos (novas unidades nascem AGUARDANDO_PAGAMENTO; renovações preservam ATIVO até o vencimento)
    const vinculosCriados = [];
    let temRenovacao = false;
    let temNova = false;

    for (const u of unidadesRows) {
      const [[existente]] = await conn.query(
        `SELECT id, status_vinculo
           FROM contabilidade_vinculos
          WHERE escritorio_id = ? AND escola_id = ? AND status_vinculo != 'ENCERRADO'
          LIMIT 1`,
        [escritorioId, u.id]
      );

      let vinculoId = null;
      if (existente) {
        vinculoId = existente.id;
        if (existente.status_vinculo === "ATIVO") temRenovacao = true;
        else temNova = true;

        await conn.query(
          `UPDATE contabilidade_vinculos
              SET ciclo = ?,
                  valor_contratado = ?
            WHERE id = ?`,
          [ciclo, valorUnit, vinculoId]
        );
      } else {
        temNova = true;
        const [insV] = await conn.query(
          `INSERT INTO contabilidade_vinculos
            (escritorio_id, escola_id, regional_id, tipo_unidade, ciclo, valor_contratado,
             status_vinculo, origem_ativacao)
           VALUES (?, ?, ?, ?, ?, ?, 'AGUARDANDO_PAGAMENTO', 'CHECKOUT_ASAAS')`,
          [
            escritorioId,
            u.id,
            u.regional_id || null,
            u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
            ciclo,
            valorUnit,
          ]
        );
        vinculoId = insV.insertId;
      }

      vinculosCriados.push({
        vinculo_id: vinculoId,
        escola_id: u.id,
        tipo_unidade: u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
        nome_unidade: u.apelido || u.nome,
      });
    }

    const tipoFatura =
      temRenovacao && !temNova
        ? "RENOVACAO_CARTEIRA"
        : temRenovacao && temNova
        ? "ADICAO_UNIDADES"
        : "ADESAO_UNIDADES";

    const dtVenc = new Date();
    dtVenc.setDate(dtVenc.getDate() + 3);
    const vencimentoIso = dtVenc.toISOString().slice(0, 10);

    const dtFimCob = new Date();
    dtFimCob.setDate(dtFimCob.getDate() + Number(plano.dias_cobertura || 30));
    const coberturaFimIso = dtFimCob.toISOString().slice(0, 10);

    const competenciaLabel = `${plano.nome_plano} • ${qtd} unidade(s) PDAF`;

    const [insFat] = await conn.query(
      `INSERT INTO faturas_saas_educa
        (escritorio_id, ciclo, tipo_fatura, competencia_label, qtd_unidades,
         valor_unitario_base, valor_ancora_unitario, valor_desconto, valor_total,
         cobertura_inicio, cobertura_fim, data_vencimento, status, lote_fundador_aplicado)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), ?, ?, 'PENDENTE', ?)`,
      [
        escritorioId,
        ciclo,
        tipoFatura,
        competenciaLabel,
        qtd,
        valorUnit,
        valorAncoraUnit,
        valorDesconto,
        valorTotal,
        coberturaFimIso,
        vencimentoIso,
        plano.lote_fundador_ativo ? 1 : 0,
      ]
    );
    const faturaId = insFat.insertId;

    for (const vc of vinculosCriados) {
      await conn.query(
        `INSERT INTO faturas_saas_itens
          (fatura_id, vinculo_id, escola_id, tipo_unidade, nome_unidade, ciclo, valor_ancora, valor_item)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          faturaId,
          vc.vinculo_id,
          vc.escola_id,
          vc.tipo_unidade,
          vc.nome_unidade,
          ciclo,
          valorAncoraUnit,
          valorUnit,
        ]
      );
    }

    await conn.query("COMMIT");

    // Emite cobrança real no Asaas fora da transação de banco para não segurar lock de linha em I/O externo
    const nomesResumo = vinculosCriados
      .slice(0, 5)
      .map((v) => v.nome_unidade)
      .join(", ");
    const sufixoMais =
      vinculosCriados.length > 5 ? ` e +${vinculosCriados.length - 5} unidade(s)` : "";
    const descricaoAsaas = `Educa.Melhor PDAF (${plano.nome_plano}${
      plano.lote_fundador_ativo ? " - Lote Fundador" : ""
    }) — ${qtd} unidade(s): ${nomesResumo}${sufixoMais}`;

    let dadosGateway = null;
    try {
      dadosGateway = await asaasEducaService.criarCobrancaContabil({
        customerId: escritorio.asaas_customer_id || null,
        nome: escritorio.razao_social || escritorio.nome_exibicao,
        email: escritorio.email_cobranca,
        cpfCnpj: escritorio.cpf_cnpj,
        telefone: escritorio.telefone,
        valorTotal,
        vencimentoIso,
        faturaId,
        descricao: descricaoAsaas,
      });

      await db.query(
        `UPDATE faturas_saas_educa
            SET gateway_provider = ?,
                gateway_customer_id = ?,
                gateway_charge_id = ?,
                external_reference = ?,
                invoice_url = ?,
                boleto_url = ?,
                boleto_linha_digitavel = ?,
                pix_qrcode_base64 = ?,
                pix_copia_cola = ?
          WHERE id = ?`,
        [
          dadosGateway.gateway_provider,
          dadosGateway.gateway_customer_id,
          dadosGateway.gateway_charge_id,
          dadosGateway.external_reference,
          dadosGateway.invoice_url,
          dadosGateway.boleto_url,
          dadosGateway.boleto_linha_digitavel,
          dadosGateway.pix_qrcode_base64,
          dadosGateway.pix_copia_cola,
          faturaId,
        ]
      );

      if (dadosGateway.gateway_customer_id && !escritorio.asaas_customer_id) {
        await db.query(
          "UPDATE escritorios_contabeis SET asaas_customer_id = ? WHERE id = ?",
          [dadosGateway.gateway_customer_id, escritorioId]
        );
      }
    } catch (gwErr) {
      console.error("[CONTABILIDADE][CHECKOUT_ASAAS] Erro gateway:", gwErr?.message);
      return res.status(502).json({
        ok: false,
        fatura_id: faturaId,
        message: `Não foi possível emitir o PIX/Boleto no gateway bancário: ${gwErr?.message}`,
      });
    }

    const [[faturaFinal]] = await db.query(
      `SELECT *,
              DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento_iso,
              DATE_FORMAT(cobertura_fim, '%Y-%m-%d') AS cobertura_fim_iso
         FROM faturas_saas_educa
        WHERE id = ?`,
      [faturaId]
    );

    return res.status(201).json({
      ok: true,
      cortesia_aplicada: false,
      gateway_configurado: Boolean(dadosGateway?.configurado),
      fatura: {
        ...faturaFinal,
        data_vencimento: faturaFinal.data_vencimento_iso,
        cobertura_fim: faturaFinal.cobertura_fim_iso,
        itens: vinculosCriados,
      },
      message: dadosGateway?.configurado
        ? "Cobrança gerada! Pague via PIX para liberação imediata das unidades selecionadas."
        : "Pedido registrado! O gateway bancário está aguardando ativação pelo administrador.",
    });
  } catch (err) {
    try {
      if (conn) await conn.query("ROLLBACK");
    } catch {}
    console.error("[CONTABILIDADE][CHECKOUT] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao processar seleção de unidades." });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 4) VERIFICAÇÃO AO VIVO ZERO-TRUST ("JÁ PAGUEI VIA PIX — VERIFICAR AGORA")
// POST /api/contabilidade/faturas/:id/verificar-pagamento
// Consulta diretamente GET /v3/payments/:id no Asaas (jamais confia no cliente)
// ══════════════════════════════════════════════════════════════════════════════
router.post("/faturas/:id/verificar-pagamento", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = req.escritorio_id;
  const faturaId = Number(req.params.id);

  try {
    const [[fatura]] = await db.query(
      `SELECT id, escritorio_id, status, gateway_charge_id
         FROM faturas_saas_educa
        WHERE id = ? AND escritorio_id = ?
        LIMIT 1`,
      [faturaId, escritorioId]
    );

    if (!fatura) {
      return res.status(404).json({ ok: false, message: "Fatura não encontrada." });
    }

    if (fatura.status === "PAGO") {
      return res.json({
        ok: true,
        pago: true,
        message: "✅ Pagamento já confirmado e unidades liberadas!",
      });
    }

    if (!fatura.gateway_charge_id || !asaasEducaService.isConfigured) {
      return res.json({
        ok: true,
        pago: false,
        message: "Cobrança ainda aguardando compensação bancária.",
      });
    }

    const cobrancaReal = await asaasEducaService.consultarCobranca(fatura.gateway_charge_id);
    const realStatus = String(cobrancaReal?.status || "").toUpperCase();

    if (["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(realStatus)) {
      const liq = await liquidarFaturaContabilAtomica(db, {
        faturaId: fatura.id,
        gatewayChargeId: fatura.gateway_charge_id,
      });
      return res.json({
        ok: true,
        pago: true,
        unidades_ativadas: liq.unidades_ativadas,
        message: "✅ Pagamento confirmado na instituição financeira! Suas unidades já estão liberadas.",
      });
    }

    return res.json({
      ok: true,
      pago: false,
      status_gateway: realStatus || "PENDING",
      message:
        "Ainda não identificamos a compensação no banco. Se você acabou de pagar via PIX, aguarde alguns segundos e tente novamente.",
    });
  } catch (err) {
    console.error("[CONTABILIDADE][VERIFICAR_PAGAMENTO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao consultar confirmação bancária." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 5) REMOVER SELEÇÃO PENDENTE (ANTES DO PAGAMENTO)
// DELETE /api/contabilidade/vinculos/:id
// ══════════════════════════════════════════════════════════════════════════════
router.delete("/vinculos/:id", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = req.escritorio_id;
  const vinculoId = Number(req.params.id);

  try {
    const [[vinc]] = await db.query(
      `SELECT id, status_vinculo
         FROM contabilidade_vinculos
        WHERE id = ? AND escritorio_id = ?
        LIMIT 1`,
      [vinculoId, escritorioId]
    );

    if (!vinc) {
      return res.status(404).json({ ok: false, message: "Vínculo não encontrado." });
    }
    if (vinc.status_vinculo !== "AGUARDANDO_PAGAMENTO") {
      return res.status(400).json({
        ok: false,
        message: "Apenas unidades pendentes de pagamento podem ser removidas diretamente.",
      });
    }

    await db.query(
      `UPDATE contabilidade_vinculos
          SET status_vinculo = 'ENCERRADO',
              encerrado_em = NOW(),
              encerrado_motivo = 'Removido pelo contador antes do pagamento'
        WHERE id = ?`,
      [vinculoId]
    );

    return res.json({ ok: true, message: "Seleção pendente removida." });
  } catch (err) {
    console.error("[CONTABILIDADE][DELETE_VINCULO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao remover vínculo pendente." });
  }
});

export default router;
