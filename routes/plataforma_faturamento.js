// routes/plataforma_faturamento.js
// ============================================================================
// EDUCA.MELHOR — Painel de Faturamento SaaS B2B & Precificação Lote Fundador (CEO)
// Escopo exigido: autenticarToken + exigirEscopo("plataforma")
// - Edição em tempo real dos ciclos Mensal (R$ 15), Semestral (R$ 70) e Anual (R$ 120)
// - Edição do Selo Visual de Lote Fundador e Preços-Âncora de Tabela
// - KPIs de MRR, ARR, Receita Caixa e Gestão de Faturas Asaas Zero-Trust
// - Rotina de Renovação protegida com trava distribuída MySQL (GET_LOCK)
// ============================================================================

import express from "express";
import pool from "../db.js";
import asaasEducaService, { getAsaasWebhookTokenEduca } from "../services/asaasEducaService.js";
import {
  ensureContabilidadeSchema,
  obterTabelaPrecificacaoContabil,
  liquidarFaturaContabilAtomica,
} from "../services/contabilidadeSchemaService.js";
import {
  ensureEscolaHorariosSchema,
  obterTabelaPlanosHorarios,
  enquadrarPlanoPorTurmas,
  liquidarFaturaHorariosAtomica,
  invalidarCacheEscolaHorarios,
} from "../services/escolaHorariosSchemaService.js";

const router = express.Router();

async function registrarAuditoriaCeo(req, acao, alvoTipo, alvoId, detalhes = {}) {
  const db = req.db || pool;
  try {
    await db.query(
      `INSERT INTO plataforma_auditoria (ator_id, ator_email, acao, alvo_tipo, alvo_id, detalhes, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user?.id || req.user?.usuario_id || null,
        req.user?.email || null,
        acao,
        alvoTipo,
        alvoId || null,
        JSON.stringify(detalhes),
        req.ip || req.headers?.["x-forwarded-for"] || null,
      ]
    );
  } catch {}
}

// ══════════════════════════════════════════════════════════════════════════════
// 1) DASHBOARD DE FATURAMENTO SAAS + PRECIFICAÇÃO LOTE FUNDADOR + EXTRATO FATURAS
// GET /api/plataforma/faturamento/resumo
// ══════════════════════════════════════════════════════════════════════════════
router.get("/resumo", async (req, res) => {
  const db = req.db || pool;
  try {
    await ensureContabilidadeSchema(db);
    const precificacao = await obterTabelaPrecificacaoContabil(db);

    // Vínculos ativos para cálculo de MRR e distribuição UExL / UExR
    const [vinculosAtivos] = await db.query(`
      SELECT
        v.id,
        v.escritorio_id,
        v.tipo_unidade,
        v.ciclo,
        v.valor_contratado,
        ec.cortesia_ceo,
        DATE_FORMAT(ec.cortesia_ate, '%Y-%m-%d') AS cortesia_ate_iso
      FROM contabilidade_vinculos v
      JOIN escritorios_contabeis ec ON ec.id = v.escritorio_id
      WHERE v.status_vinculo = 'ATIVO'
        AND ec.status = 'ativo'
    `);

    const hojeIso = new Date().toISOString().slice(0, 10);
    let mrrAtivo = 0;
    let unidadesPagantes = 0;
    let unidadesCortesia = 0;
    let escolasUexlAtivas = 0;
    let regionaisUexrAtivas = 0;

    for (const v of vinculosAtivos || []) {
      if (v.tipo_unidade === "REGIONAL_UEXR") regionaisUexrAtivas += 1;
      else escolasUexlAtivas += 1;

      const emCortesia =
        Number(v.cortesia_ceo) === 1 &&
        (!v.cortesia_ate_iso || v.cortesia_ate_iso >= hojeIso);

      if (emCortesia) {
        unidadesCortesia += 1;
      } else {
        unidadesPagantes += 1;
        const val = Number(v.valor_contratado || 0);
        if (v.ciclo === "ANUAL") mrrAtivo += val / 12;
        else if (v.ciclo === "SEMESTRAL") mrrAtivo += val / 6;
        else mrrAtivo += val;
      }
    }

    const [[metricasFaturas]] = await db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'PAGO' THEN valor_total ELSE 0 END), 0) AS receita_paga_total,
        COALESCE(SUM(CASE WHEN status = 'PAGO' AND data_pagamento >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN valor_total ELSE 0 END), 0) AS receita_paga_30d,
        COALESCE(SUM(CASE WHEN status IN ('PENDENTE', 'VENCIDA') THEN valor_total ELSE 0 END), 0) AS receita_em_aberto,
        COUNT(CASE WHEN status = 'PENDENTE' THEN 1 END) AS qtd_pendentes,
        COUNT(CASE WHEN status = 'VENCIDA' THEN 1 END) AS qtd_vencidas,
        COUNT(CASE WHEN status = 'PAGO' THEN 1 END) AS qtd_pagas
      FROM faturas_saas_educa
    `);

    const [faturasRows] = await db.query(`
      SELECT
        f.id,
        f.escritorio_id,
        f.ciclo,
        f.tipo_fatura,
        f.competencia_label,
        f.qtd_unidades,
        f.valor_unitario_base,
        f.valor_ancora_unitario,
        f.valor_desconto,
        f.valor_total,
        DATE_FORMAT(f.cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
        DATE_FORMAT(f.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
        DATE_FORMAT(f.data_vencimento, '%Y-%m-%d') AS data_vencimento,
        f.data_pagamento,
        f.status,
        f.gateway_provider,
        f.gateway_charge_id,
        f.invoice_url,
        f.boleto_url,
        f.lote_fundador_aplicado,
        f.baixa_manual_motivo,
        f.created_at,
        ec.nome_exibicao AS escritorio_nome,
        ec.cpf_cnpj AS escritorio_cpf_cnpj,
        ec.email_cobranca AS escritorio_email
      FROM faturas_saas_educa f
      JOIN escritorios_contabeis ec ON ec.id = f.escritorio_id
      ORDER BY f.id DESC
      LIMIT 200
    `);

    const fatIds = (faturasRows || []).map((f) => Number(f.id));
    const itensMap = new Map();
    if (fatIds.length > 0) {
      const ph = fatIds.map(() => "?").join(", ");
      const [itRows] = await db.query(
        `SELECT * FROM faturas_saas_itens WHERE fatura_id IN (${ph}) ORDER BY id ASC`,
        fatIds
      );
      for (const it of itRows || []) {
        const fid = Number(it.fatura_id);
        if (!itensMap.has(fid)) itensMap.set(fid, []);
        itensMap.get(fid).push(it);
      }
    }

    const faturas = (faturasRows || []).map((f) => ({
      ...f,
      lote_fundador_aplicado: Boolean(f.lote_fundador_aplicado),
      itens: itensMap.get(Number(f.id)) || [],
    }));

    // Telemetria em tempo real de acessos ao link /horarios e cliques de funil
    let funilAcessos = {
      acessos_hoje: 0,
      acessos_7d: 0,
      cliques_cta_7d: 0,
      cliques_whatsapp_7d: 0,
      otp_solicitados_7d: 0,
      ultimos_eventos: [],
    };
    try {
      const [[aggFunil]] = await db.query(`
        SELECT
          COALESCE(SUM(CASE WHEN evento = 'VIEW_LANDING' AND DATE(created_at) = CURDATE() THEN 1 ELSE 0 END), 0) AS acessos_hoje,
          COALESCE(SUM(CASE WHEN evento = 'VIEW_LANDING' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS acessos_7d,
          COALESCE(SUM(CASE WHEN evento = 'CLICK_CTA_CADASTRO' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS cliques_cta_7d,
          COALESCE(SUM(CASE WHEN evento = 'CLICK_WHATSAPP' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS cliques_whatsapp_7d,
          COALESCE(SUM(CASE WHEN evento = 'SOLICITOU_OTP' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS otp_solicitados_7d
        FROM horarios_funil_eventos
      `);
      const [ultimosEvs] = await db.query(`
        SELECT id, evento, origem_canal, dispositivo, detalhe, ip_mascarado,
               DATE_FORMAT(created_at, '%d/%m %H:%i:%s') AS horario
          FROM horarios_funil_eventos
         ORDER BY id DESC
         LIMIT 15
      `);
      funilAcessos = {
        acessos_hoje: Number(aggFunil?.acessos_hoje || 0),
        acessos_7d: Number(aggFunil?.acessos_7d || 0),
        cliques_cta_7d: Number(aggFunil?.cliques_cta_7d || 0),
        cliques_whatsapp_7d: Number(aggFunil?.cliques_whatsapp_7d || 0),
        otp_solicitados_7d: Number(aggFunil?.otp_solicitados_7d || 0),
        ultimos_eventos: ultimosEvs || [],
      };
    } catch {}

    return res.json({
      ok: true,
      gateway_asaas: {
        configurado: Boolean(asaasEducaService.isConfigured),
        ambiente: asaasEducaService.env,
        webhook_token_configurado: Boolean(getAsaasWebhookTokenEduca()),
      },
      funil_acessos: funilAcessos,
      kpis: {
        mrr_ativo: Number(mrrAtivo.toFixed(2)),
        arr_projetado: Number((mrrAtivo * 12).toFixed(2)),
        receita_paga_30d: Number(metricasFaturas?.receita_paga_30d || 0),
        receita_paga_total: Number(metricasFaturas?.receita_paga_total || 0),
        receita_em_aberto: Number(metricasFaturas?.receita_em_aberto || 0),
        qtd_faturas_pendentes: Number(metricasFaturas?.qtd_pendentes || 0),
        qtd_faturas_vencidas: Number(metricasFaturas?.qtd_vencidas || 0),
        qtd_faturas_pagas: Number(metricasFaturas?.qtd_pagas || 0),
        unidades_pagantes: unidadesPagantes,
        unidades_cortesia: unidadesCortesia,
        escolas_uexl_ativas: escolasUexlAtivas,
        regionais_uexr_ativas: regionaisUexrAtivas,
      },
      gateway: {
        provider: "ASAAS",
        configurado: asaasEducaService.isConfigured,
        ambiente: asaasEducaService.env,
        webhook_token_configurado: Boolean(getAsaasWebhookTokenEduca()),
        webhook_endpoint: "/api/webhooks/asaas-educa",
      },
      precificacao,
      faturas,
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][RESUMO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar resumo de faturamento SaaS." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2) ATUALIZAR TABELA DE PREÇOS & SELO VISUAL DE LOTE FUNDADOR (CEO)
// PUT /api/plataforma/faturamento/precificacao
// ══════════════════════════════════════════════════════════════════════════════
router.put("/precificacao", async (req, res) => {
  const db = req.db || pool;
  const body = req.body || {};
  const loteAtivo = body.lote_fundador_ativo !== false ? 1 : 0;
  const loteBadge =
    String(body.lote_fundador_badge || "LOTE FUNDADOR • ADESÃO PIONEIRA")
      .trim()
      .slice(0, 90) || "LOTE FUNDADOR • ADESÃO PIONEIRA";
  const diasTolerancia = Math.max(
    0,
    Math.min(60, Number(body.dias_tolerancia_vencimento ?? 7))
  );
  const planosReq = Array.isArray(body.planos) ? body.planos : [];

  try {
    await ensureContabilidadeSchema(db);

    for (const p of planosReq) {
      const ciclo = String(p.ciclo || "").toUpperCase();
      if (!["MENSAL", "SEMESTRAL", "ANUAL"].includes(ciclo)) continue;

      const valorUnid = Math.max(5.0, Number(p.valor_por_unidade || 15));
      const valorAncora = Math.max(valorUnid, Number(p.valor_ancora_tabela || valorUnid));
      const diasCob = Math.max(7, Math.min(730, Number(p.dias_cobertura || 30)));

      await db.query(
        `UPDATE config_precificacao_contabil
            SET valor_por_unidade = ?,
                valor_ancora_tabela = ?,
                dias_cobertura = ?,
                descricao = COALESCE(?, descricao),
                lote_fundador_ativo = ?,
                lote_fundador_badge = ?,
                dias_tolerancia_vencimento = ?,
                updated_by = ?
          WHERE ciclo = ?`,
        [
          valorUnid,
          valorAncora,
          diasCob,
          p.descricao ? String(p.descricao).trim() : null,
          loteAtivo,
          loteBadge,
          diasTolerancia,
          req.user?.email || "CEO",
          ciclo,
        ]
      );
    }

    // Garante sincronia das flags globais em todas as linhas
    await db.query(
      `UPDATE config_precificacao_contabil
          SET lote_fundador_ativo = ?,
              lote_fundador_badge = ?,
              dias_tolerancia_vencimento = ?`,
      [loteAtivo, loteBadge, diasTolerancia]
    );

    await registrarAuditoriaCeo(req, "faturamento.atualizar_precificacao", "config_precificacao_contabil", 1, {
      lote_fundador_ativo: Boolean(loteAtivo),
      lote_fundador_badge: loteBadge,
      dias_tolerancia_vencimento: diasTolerancia,
      planos: planosReq,
    });

    const precificacao = await obterTabelaPrecificacaoContabil(db);
    return res.json({
      ok: true,
      precificacao,
      message: "Tabela comercial e selo Lote Fundador atualizados com sucesso!",
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][PRECIFICACAO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar precificação." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3) CONFIRMAR BAIXA MANUAL AUDITADA PELO CEO (EX: TED / PIX DIRETO / PILOTO)
// POST /api/plataforma/faturamento/faturas/:id/confirmar-baixa
// ══════════════════════════════════════════════════════════════════════════════
router.post("/faturas/:id/confirmar-baixa", async (req, res) => {
  const db = req.db || pool;
  const faturaId = Number(req.params.id);
  const motivo = String(req.body?.motivo || "").trim();

  if (!motivo || motivo.length < 4) {
    return res.status(400).json({
      ok: false,
      message: "Informe o motivo/comprovante da baixa manual para registro na auditoria RBAC.",
    });
  }

  try {
    const resultado = await liquidarFaturaContabilAtomica(db, {
      faturaId,
      ceoId: Number(req.user?.id || req.user?.usuario_id || 0) || null,
      motivoManual: motivo,
    });
    if (!resultado.ok) {
      return res.status(404).json(resultado);
    }

    await registrarAuditoriaCeo(req, "faturamento.baixa_manual_fatura", "fatura_saas_educa", faturaId, {
      motivo,
      unidades_ativadas: resultado.unidades_ativadas,
    });

    return res.json({
      ok: true,
      message: `Fatura #${faturaId} baixada com sucesso e ${resultado.unidades_ativadas} unidade(s) ativada(s)!`,
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][BAIXA_MANUAL] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao realizar baixa manual da fatura." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 4) CANCELAR FATURA EM ABERTO (LOCAL + ASAAS DELETE /payments/:id)
// POST /api/plataforma/faturamento/faturas/:id/cancelar
// ══════════════════════════════════════════════════════════════════════════════
router.post("/faturas/:id/cancelar", async (req, res) => {
  const db = req.db || pool;
  const faturaId = Number(req.params.id);

  try {
    const [[fat]] = await db.query(
      "SELECT id, status, gateway_charge_id FROM faturas_saas_educa WHERE id = ? LIMIT 1",
      [faturaId]
    );
    if (!fat) {
      return res.status(404).json({ ok: false, message: "Fatura não encontrada." });
    }
    if (!["PENDENTE", "VENCIDA"].includes(fat.status)) {
      return res.status(400).json({
        ok: false,
        message: "Apenas faturas pendentes ou vencidas podem ser canceladas.",
      });
    }

    if (fat.gateway_charge_id) {
      await asaasEducaService.cancelarCobranca(fat.gateway_charge_id).catch(() => {});
    }

    await db.query("UPDATE faturas_saas_educa SET status = 'CANCELADA' WHERE id = ?", [faturaId]);
    await registrarAuditoriaCeo(req, "faturamento.cancelar_fatura", "fatura_saas_educa", faturaId, {
      gateway_charge_id: fat.gateway_charge_id,
    });

    return res.json({ ok: true, message: `Fatura #${faturaId} cancelada.` });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][CANCELAR] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao cancelar fatura." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 5) GERAR FATURAS DE RENOVAÇÃO CONSOLIDADA (PROTEGIDO COM MYSQL GET_LOCK)
// POST /api/plataforma/faturamento/gerar-renovacoes
// ══════════════════════════════════════════════════════════════════════════════
router.post("/gerar-renovacoes", async (req, res) => {
  const db = req.db || pool;
  let lockConn = null;
  let obteveLock = false;

  try {
    await ensureContabilidadeSchema(db);
    lockConn = typeof db.getConnection === "function" ? await db.getConnection() : db;

    const [[lockRow]] = await lockConn.query(
      "SELECT GET_LOCK('educa_saas_renovacoes_lock', 0) AS locked"
    );
    obteveLock = Number(lockRow?.locked) === 1;
    if (!obteveLock) {
      return res.status(409).json({
        ok: false,
        message: "Outra rotina de faturamento já está em execução no cluster.",
      });
    }

    const precificacao = await obterTabelaPrecificacaoContabil(lockConn);
    const mapaPlanos = new Map(precificacao.planos.map((p) => [p.ciclo, p]));

    // Busca vínculos ATIVOS de escritórios NÃO-cortesia que vencem nos próximos 7 dias (ou já venceram)
    const [vencendoRows] = await lockConn.query(`
      SELECT
        v.id AS vinculo_id,
        v.escritorio_id,
        v.escola_id,
        v.tipo_unidade,
        v.ciclo,
        COALESCE(e.apelido, e.nome) AS nome_unidade,
        ec.nome_exibicao,
        ec.razao_social,
        ec.cpf_cnpj,
        ec.email_cobranca,
        ec.telefone,
        ec.asaas_customer_id,
        ec.ciclo_preferido
      FROM contabilidade_vinculos v
      JOIN escritorios_contabeis ec ON ec.id = v.escritorio_id
      JOIN escolas e ON e.id = v.escola_id
      WHERE v.status_vinculo = 'ATIVO'
        AND ec.status = 'ativo'
        AND ec.cortesia_ceo = 0
        AND v.cobertura_fim IS NOT NULL
        AND v.cobertura_fim <= DATE_ADD(CURDATE(), INTERVAL 7 DAY)
        AND NOT EXISTS (
          SELECT 1
            FROM faturas_saas_itens fi
            JOIN faturas_saas_educa f ON f.id = fi.fatura_id
           WHERE fi.vinculo_id = v.id
             AND f.status = 'PENDENTE'
        )
    `);

    const porEscritorio = new Map();
    for (const r of vencendoRows || []) {
      const eid = Number(r.escritorio_id);
      if (!porEscritorio.has(eid)) porEscritorio.set(eid, []);
      porEscritorio.get(eid).push(r);
    }

    let faturasGeradas = 0;
    for (const [escId, itens] of porEscritorio.entries()) {
      const cab = itens[0];
      const ciclo = cab.ciclo || cab.ciclo_preferido || "MENSAL";
      const plano = mapaPlanos.get(ciclo) || precificacao.planos[0];
      const valorUnit = Number(plano.valor_por_unidade);
      const valorAncora = Number(plano.valor_ancora_tabela || valorUnit);
      const valorTotal = Math.max(5.0, Number((itens.length * valorUnit).toFixed(2)));

      const dtVenc = new Date();
      dtVenc.setDate(dtVenc.getDate() + 5);
      const vencIso = dtVenc.toISOString().slice(0, 10);

      const dtFim = new Date();
      dtFim.setDate(dtFim.getDate() + Number(plano.dias_cobertura || 30));
      const fimIso = dtFim.toISOString().slice(0, 10);

      const [insF] = await lockConn.query(
        `INSERT INTO faturas_saas_educa
          (escritorio_id, ciclo, tipo_fatura, competencia_label, qtd_unidades,
           valor_unitario_base, valor_ancora_unitario, valor_desconto, valor_total,
           cobertura_inicio, cobertura_fim, data_vencimento, status, lote_fundador_aplicado)
         VALUES (?, ?, 'RENOVACAO_CARTEIRA', ?, ?, ?, ?, 0.00, ?, CURDATE(), ?, ?, 'PENDENTE', ?)`,
        [
          escId,
          ciclo,
          `Renovação ${plano.nome_plano} • ${itens.length} unidade(s)`,
          itens.length,
          valorUnit,
          valorAncora,
          valorTotal,
          fimIso,
          vencIso,
          plano.lote_fundador_ativo ? 1 : 0,
        ]
      );
      const fatId = insF.insertId;

      for (const it of itens) {
        await lockConn.query(
          `INSERT INTO faturas_saas_itens
            (fatura_id, vinculo_id, escola_id, tipo_unidade, nome_unidade, ciclo, valor_ancora, valor_item)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [fatId, it.vinculo_id, it.escola_id, it.tipo_unidade, it.nome_unidade, ciclo, valorAncora, valorUnit]
        );
      }

      if (asaasEducaService.isConfigured) {
        try {
          const gw = await asaasEducaService.criarCobrancaContabil({
            customerId: cab.asaas_customer_id || null,
            nome: cab.razao_social || cab.nome_exibicao,
            email: cab.email_cobranca,
            cpfCnpj: cab.cpf_cnpj,
            telefone: cab.telefone,
            valorTotal,
            vencimentoIso: vencIso,
            faturaId: fatId,
            descricao: `Renovação Educa.Melhor PDAF (${plano.nome_plano}) — ${itens.length} unidade(s)`,
          });
          await lockConn.query(
            `UPDATE faturas_saas_educa
                SET gateway_provider = ?, gateway_customer_id = ?, gateway_charge_id = ?,
                    external_reference = ?, invoice_url = ?, boleto_url = ?,
                    boleto_linha_digitavel = ?, pix_qrcode_base64 = ?, pix_copia_cola = ?
              WHERE id = ?`,
            [
              gw.gateway_provider,
              gw.gateway_customer_id,
              gw.gateway_charge_id,
              gw.external_reference,
              gw.invoice_url,
              gw.boleto_url,
              gw.boleto_linha_digitavel,
              gw.pix_qrcode_base64,
              gw.pix_copia_cola,
              fatId,
            ]
          );
        } catch (e) {
          console.warn(`[RENOVACOES] Falha ao emitir Asaas fatura #${fatId}:`, e?.message);
        }
      }

      faturasGeradas += 1;
    }

    await registrarAuditoriaCeo(req, "faturamento.gerar_renovacoes", "sistema", 1, {
      faturas_geradas: faturasGeradas,
    });

    return res.json({
      ok: true,
      faturas_geradas: faturasGeradas,
      message:
        faturasGeradas > 0
          ? `${faturasGeradas} fatura(s) de renovação gerada(s) com sucesso!`
          : "Nenhuma carteira próxima do vencimento pendente de renovação neste momento.",
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][RENOVACOES] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao processar renovações." });
  } finally {
    if (lockConn) {
      if (obteveLock) {
        try {
          await lockConn.query("SELECT RELEASE_LOCK('educa_saas_renovacoes_lock')");
        } catch {}
      }
      if (lockConn !== db && typeof lockConn.release === "function") lockConn.release();
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 6) PAINEL CEO — RADAR COMERCIAL DE LEADS & ASSINATURAS EDUCA HORÁRIOS
// ══════════════════════════════════════════════════════════════════════════════
router.get("/horarios-resumo", async (req, res) => {
  const db = req.db || pool;
  try {
    await ensureEscolaHorariosSchema(db);
    const precificacao = await obterTabelaPlanosHorarios(db);

    const [escolasRows] = await db.query(`
      SELECT e.id AS escola_id, e.nome, e.apelido, e.cnpj, e.cidade, e.estado, e.origem,
             COALESCE(emc.modo_contratacao, 'HORARIOS_STANDALONE') AS modo_contratacao,
             e.status AS escola_status,
             (SELECT COUNT(*) FROM turmas t WHERE t.escola_id = e.id AND CAST(t.ano AS UNSIGNED) >= YEAR(CURDATE()) - 1) AS qtd_turmas,
             (SELECT COUNT(*) FROM professores p WHERE p.escola_id = e.id) AS qtd_professores,
             (SELECT u.nome FROM usuarios u WHERE u.escola_id = e.id ORDER BY CASE WHEN LOWER(COALESCE(u.perfil, '')) IN ('diretor', 'vice_diretor') THEN 0 ELSE 1 END, u.id ASC LIMIT 1) AS diretor_nome,
             (SELECT u.email FROM usuarios u WHERE u.escola_id = e.id ORDER BY CASE WHEN LOWER(COALESCE(u.perfil, '')) IN ('diretor', 'vice_diretor') THEN 0 ELSE 1 END, u.id ASC LIMIT 1) AS diretor_email,
             COALESCE(
               NULLIF((SELECT u.celular FROM usuarios u WHERE u.escola_id = e.id AND u.celular IS NOT NULL AND TRIM(u.celular) <> '' ORDER BY CASE WHEN LOWER(COALESCE(u.perfil, '')) IN ('diretor', 'vice_diretor') THEN 0 ELSE 1 END, u.id ASC LIMIT 1), ''),
               (SELECT f2.sacado_telefone FROM faturas_escola_saas f2 WHERE f2.escola_id = e.id AND f2.sacado_telefone IS NOT NULL AND TRIM(f2.sacado_telefone) <> '' ORDER BY f2.id DESC LIMIT 1)
             ) AS diretor_telefone,
             a.id AS assinatura_id, a.plano_codigo, a.limite_turmas, a.valor_contratado,
             COALESCE(a.desconto_percentual_custom, 0) AS desconto_percentual_custom,
             COALESCE(a.status_assinatura, 'TRIAL') AS status_assinatura,
             a.cortesia_ceo, DATE_FORMAT(a.cortesia_ate, '%Y-%m-%d') AS cortesia_ate, a.cortesia_motivo,
             DATE_FORMAT(a.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
             DATE_FORMAT(a.created_at, '%d/%m/%Y %H:%i') AS criado_em,
             DATE_FORMAT(a.trial_expira_em, '%Y-%m-%d %H:%i:%s') AS trial_expira_em,
             CASE
               WHEN a.trial_expira_em IS NULL THEN NULL
               ELSE DATEDIFF(DATE(a.trial_expira_em), CURDATE())
             END AS dias_restantes_trial,
             CASE
               WHEN COALESCE(a.status_assinatura, 'TRIAL') IN ('TRIAL', 'AGUARDANDO_PAGAMENTO')
                    AND COALESCE(a.cortesia_ceo, 0) = 0
                    AND a.trial_expira_em IS NOT NULL
                    AND a.trial_expira_em < NOW()
               THEN 1
               ELSE 0
             END AS trial_expirado
        FROM escolas e
        LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
        LEFT JOIN assinaturas_escola_saas a ON a.escola_id = e.id
       WHERE emc.modo_contratacao = 'HORARIOS_STANDALONE' OR a.id IS NOT NULL
       ORDER BY e.id DESC
    `);

    // Telemetria real de slots alocados na grade + Radar Anti-Rateio (DNA Selado, Dispositivos, Alertas e Pedidos de Reestruturação)
    const mapaSlotsPorEscola = new Map();
    const mapaProtecaoPorEscola = new Map();
    const idsEscolas = (escolasRows || []).map((r) => Number(r.escola_id)).filter((n) => n > 0);
    if (idsEscolas.length > 0) {
      try {
        const [slotsAgg] = await db.query(
          `SELECT gr.escola_id, COUNT(gs.id) AS qtd_aulas_alocadas
             FROM grade_resultado gr
             JOIN grade_slot gs ON gs.resultado_id = gr.id
            WHERE gr.escola_id IN (?)
            GROUP BY gr.escola_id`,
          [idsEscolas]
        );
        for (const s of slotsAgg || []) {
          mapaSlotsPorEscola.set(Number(s.escola_id), Number(s.qtd_aulas_alocadas || 0));
        }
      } catch {
        // Ignora silenciosamente se grade_slot ainda não existir no ambiente
      }

      try {
        const [[dnasAgg], [dispAgg], [expAgg]] = await Promise.all([
          db.query(
            `SELECT escola_id,
                    COUNT(*) AS turnos_selados,
                    MAX(solicitacao_reestruturacao_pendente) AS tem_pedido_reestruturacao,
                    MAX(liberado_reestruturacao_ceo) AS reestruturacao_liberada,
                    MAX(solicitacao_motivo) AS ultimo_motivo_reestruturacao
               FROM horarios_dna_turno
              WHERE escola_id IN (?)
              GROUP BY escola_id`,
            [idsEscolas]
          ),
          db.query(
            `SELECT escola_id, COUNT(*) AS dispositivos_ativos
               FROM horarios_dispositivos_autorizados
              WHERE escola_id IN (?) AND status = 'AUTORIZADO'
              GROUP BY escola_id`,
            [idsEscolas]
          ),
          db.query(
            `SELECT escola_id,
                    SUM(CASE WHEN formato NOT LIKE 'BLOQUEIO_%' AND formato <> 'SOLICITOU_REESTRUTURACAO' THEN 1 ELSE 0 END) AS total_exportacoes,
                    SUM(CASE WHEN alerta_rateio = 1 THEN 1 ELSE 0 END) AS alertas_rateio,
                    SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN alerta_rateio = 1 THEN detalhe_alerta ELSE NULL END ORDER BY id DESC SEPARATOR ' || '), ' || ', 1) AS ultimo_alerta_detalhe
               FROM horarios_exportacoes_log
              WHERE escola_id IN (?)
              GROUP BY escola_id`,
            [idsEscolas]
          ),
        ]);

        const ensureObj = (eid) => {
          if (!mapaProtecaoPorEscola.has(eid)) {
            mapaProtecaoPorEscola.set(eid, {
              turnos_selados: 0,
              tem_pedido_reestruturacao: false,
              reestruturacao_liberada: false,
              ultimo_motivo_reestruturacao: null,
              dispositivos_ativos: 0,
              total_exportacoes: 0,
              alertas_rateio: 0,
              ultimo_alerta_detalhe: null,
            });
          }
          return mapaProtecaoPorEscola.get(eid);
        };

        for (const d of dnasAgg || []) {
          const o = ensureObj(Number(d.escola_id));
          o.turnos_selados = Number(d.turnos_selados || 0);
          o.tem_pedido_reestruturacao = Boolean(Number(d.tem_pedido_reestruturacao));
          o.reestruturacao_liberada = Boolean(Number(d.reestruturacao_liberada));
          o.ultimo_motivo_reestruturacao = d.ultimo_motivo_reestruturacao || null;
        }
        for (const dp of dispAgg || []) {
          const o = ensureObj(Number(dp.escola_id));
          o.dispositivos_ativos = Number(dp.dispositivos_ativos || 0);
        }
        for (const ex of expAgg || []) {
          const o = ensureObj(Number(ex.escola_id));
          o.total_exportacoes = Number(ex.total_exportacoes || 0);
          o.alertas_rateio = Number(ex.alertas_rateio || 0);
          o.ultimo_alerta_detalhe = ex.ultimo_alerta_detalhe || null;
        }
      } catch {}
    }

    const [faturasRows] = await db.query(`
      SELECT f.id, f.escola_id, e.nome AS escola_nome, f.plano_codigo, f.nome_plano,
             f.qtd_turmas_momento, f.sacado_nome, f.sacado_cpf_cnpj, f.sacado_telefone, f.valor_total,
             DATE_FORMAT(f.data_vencimento, '%Y-%m-%d') AS data_vencimento,
             DATE_FORMAT(f.data_pagamento, '%d/%m/%Y %H:%i') AS pago_em,
             f.status, f.gateway_charge_id, f.invoice_url
        FROM faturas_escola_saas f
        JOIN escolas e ON e.id = f.escola_id
       ORDER BY f.id DESC
       LIMIT 100
    `);

    const mapaFaturaPendente = new Map();
    for (const f of faturasRows || []) {
      if (f.status === "PENDENTE") {
        mapaFaturaPendente.set(Number(f.escola_id), (mapaFaturaPendente.get(Number(f.escola_id)) || 0) + 1);
      }
    }

    const [[recRow]] = await db.query(`
      SELECT COALESCE(SUM(CASE WHEN status = 'PAGO' THEN valor_total ELSE 0 END), 0) AS receita_total
        FROM faturas_escola_saas
    `);

    let arrAtivo = 0;
    let escolasPagantes = 0;
    let escolasTrial = 0;
    let leadsQuentes = 0;
    let trialsExpirados = 0;

    const listaPlanos = precificacao?.planos || [];
    const escolasEnriquecidas = (escolasRows || []).map((r) => {
      const escolaIdNum = Number(r.escola_id);
      const qtdTurmas = Number(r.qtd_turmas || 0);
      const qtdAulasAlocadas = mapaSlotsPorEscola.get(escolaIdNum) || 0;
      const faturasPendentes = mapaFaturaPendente.get(escolaIdNum) || 0;
      const planoSugerido = enquadrarPlanoPorTurmas(listaPlanos, Math.max(1, qtdTurmas));
      const valorSugerido = Number(planoSugerido?.valor_anual || r.valor_contratado || 590);
      const descPct = Math.min(Math.max(Number(r.desconto_percentual_custom || 0), 0), 99.5);
      const valorComDesconto = Number(Math.max(5, valorSugerido - (valorSugerido * descPct) / 100).toFixed(2));

      const isCortesia = Boolean(Number(r.cortesia_ceo));
      const isPagante = r.status_assinatura === "ATIVA" && !isCortesia;
      const isTrialLike = !isCortesia && (r.status_assinatura === "TRIAL" || r.status_assinatura === "AGUARDANDO_PAGAMENTO");
      const isTrialExpirado = Boolean(Number(r.trial_expirado));

      if (isPagante) {
        arrAtivo += Number(r.valor_contratado || valorSugerido || 0);
        escolasPagantes++;
      } else if (isTrialLike) {
        if (isTrialExpirado) {
          trialsExpirados++;
        } else {
          escolasTrial++;
        }
        if (qtdAulasAlocadas > 0 || faturasPendentes > 0) {
          leadsQuentes++;
        }
      }

      const prot = mapaProtecaoPorEscola.get(escolaIdNum) || {
        turnos_selados: 0,
        tem_pedido_reestruturacao: false,
        reestruturacao_liberada: false,
        ultimo_motivo_reestruturacao: null,
        dispositivos_ativos: 0,
        total_exportacoes: 0,
        alertas_rateio: 0,
        ultimo_alerta_detalhe: null,
      };

      return {
        ...r,
        qtd_turmas: qtdTurmas,
        qtd_professores: Number(r.qtd_professores || 0),
        qtd_aulas_alocadas: qtdAulasAlocadas,
        faturas_pendentes: faturasPendentes,
        plano_sugerido_codigo: planoSugerido?.codigo || r.plano_codigo || "FAIXA_P",
        plano_sugerido_nome: planoSugerido?.nome_plano || "Plano Porte P",
        valor_sugerido_anual: valorSugerido,
        valor_liquido_sugerido: valorComDesconto,
        anti_rateio: prot,
      };
    });

    // Telemetria em tempo real de acessos ao link /horarios e cliques de funil
    let funilAcessos = {
      acessos_hoje: 0,
      acessos_7d: 0,
      cliques_cta_7d: 0,
      cliques_whatsapp_7d: 0,
      otp_solicitados_7d: 0,
      ultimos_eventos: [],
    };
    try {
      const [[aggFunil]] = await db.query(`
        SELECT
          COALESCE(SUM(CASE WHEN evento = 'VIEW_LANDING' AND DATE(created_at) = CURDATE() THEN 1 ELSE 0 END), 0) AS acessos_hoje,
          COALESCE(SUM(CASE WHEN evento = 'VIEW_LANDING' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS acessos_7d,
          COALESCE(SUM(CASE WHEN evento = 'CLICK_CTA_CADASTRO' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS cliques_cta_7d,
          COALESCE(SUM(CASE WHEN evento = 'CLICK_WHATSAPP' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS cliques_whatsapp_7d,
          COALESCE(SUM(CASE WHEN evento = 'SOLICITOU_OTP' AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END), 0) AS otp_solicitados_7d
        FROM horarios_funil_eventos
      `);
      const [ultimosEvs] = await db.query(`
        SELECT id, evento, origem_canal, dispositivo, detalhe, ip_mascarado,
               DATE_FORMAT(created_at, '%d/%m %H:%i:%s') AS horario
          FROM horarios_funil_eventos
         ORDER BY id DESC
         LIMIT 15
      `);
      funilAcessos = {
        acessos_hoje: Number(aggFunil?.acessos_hoje || 0),
        acessos_7d: Number(aggFunil?.acessos_7d || 0),
        cliques_cta_7d: Number(aggFunil?.cliques_cta_7d || 0),
        cliques_whatsapp_7d: Number(aggFunil?.cliques_whatsapp_7d || 0),
        otp_solicitados_7d: Number(aggFunil?.otp_solicitados_7d || 0),
        ultimos_eventos: ultimosEvs || [],
      };
    } catch {}

    return res.json({
      ok: true,
      gateway_asaas: {
        configurado: Boolean(asaasEducaService.isConfigured),
        ambiente: asaasEducaService.env,
        webhook_token_configurado: Boolean(getAsaasWebhookTokenEduca()),
      },
      funil_acessos: funilAcessos,
      kpis: {
        arr_ativo: Number(arrAtivo.toFixed(2)),
        mrr_equivalente: Number((arrAtivo / 12).toFixed(2)),
        receita_liquidada: Number(recRow?.receita_total || 0),
        escolas_pagantes: escolasPagantes,
        escolas_trial: escolasTrial,
        leads_quentes: leadsQuentes,
        trials_expirados: trialsExpirados,
        total_escolas_horarios: escolasEnriquecidas.length,
      },
      precificacao,
      escolas: escolasEnriquecidas,
      faturas: faturasRows || [],
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][HORARIOS_RESUMO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar resumo do Educa Horários." });
  }
});

router.put("/horarios-planos", async (req, res) => {
  const db = req.db || pool;
  try {
    await ensureEscolaHorariosSchema(db);
    const { planos = [], lote_fundador_ativo = true, lote_fundador_badge = "" } = req.body || {};

    for (const p of planos) {
      if (!p?.codigo) continue;
      await db.query(
        `UPDATE config_planos_horarios
            SET nome_plano = COALESCE(?, nome_plano),
                max_turmas = COALESCE(?, max_turmas),
                valor_ancora = ?,
                valor_anual = ?,
                lote_fundador_ativo = ?,
                lote_fundador_badge = ?,
                updated_by = ?
          WHERE codigo = ?`,
        [
          p.nome_plano || null,
          p.max_turmas ? Number(p.max_turmas) : null,
          Math.max(1, Number(p.valor_ancora || 1190)),
          Math.max(5, Number(p.valor_anual || 590)),
          lote_fundador_ativo ? 1 : 0,
          String(lote_fundador_badge || "SAFRA 2027 • CONDIÇÃO DE LANÇAMENTO").slice(0, 90),
          req.user?.email || "ceo",
          String(p.codigo).trim(),
        ]
      );
    }

    await registrarAuditoriaCeo(req, "horarios.atualizar_planos", "config_planos_horarios", 0, { planos });
    return res.json({ ok: true, message: "Tabela de planos anuais do Educa Horários atualizada!" });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][HORARIOS_PLANOS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar planos do Educa Horários." });
  }
});

router.post("/horarios-faturas/:id/confirmar-baixa", async (req, res) => {
  const db = req.db || pool;
  const faturaId = Number(req.params.id || 0);
  const motivo = String(req.body?.motivo || "").trim();
  if (!motivo || motivo.length < 5) {
    return res.status(400).json({ ok: false, message: "Informe o motivo auditável da baixa manual." });
  }
  try {
    const out = await liquidarFaturaHorariosAtomica(db, {
      faturaId,
      manualCeoId: Number(req.user?.id || req.user?.usuario_id || 1),
      manualMotivo: motivo,
    });
    if (!out.ok) return res.status(404).json(out);
    await registrarAuditoriaCeo(req, "horarios.baixa_manual", "faturas_escola_saas", faturaId, { motivo });
    return res.json({ ok: true, message: `Fatura #${faturaId} baixada e licença anual ativada!` });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][BAIXA_HORARIOS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro na baixa manual da fatura escolar." });
  }
});

router.post("/horarios-escolas/:escolaId/cortesia", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  const { ativo = true, cortesia_ate = null, motivo = "Cortesia institucional CEO" } = req.body || {};
  try {
    await ensureEscolaHorariosSchema(db);
    await db.query(
      `INSERT INTO assinaturas_escola_saas
        (escola_id, plano_codigo, limite_turmas, status_assinatura, origem_ativacao, cortesia_ceo, cortesia_ate, cortesia_motivo)
       VALUES (?, 'FAIXA_G', 100, ?, 'CORTESIA_CEO', ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         cortesia_ceo = VALUES(cortesia_ceo),
         cortesia_ate = VALUES(cortesia_ate),
         cortesia_motivo = VALUES(cortesia_motivo),
         status_assinatura = CASE WHEN VALUES(cortesia_ceo) = 1 THEN 'ATIVA' ELSE status_assinatura END`,
      [escolaId, ativo ? "ATIVA" : "TRIAL", ativo ? 1 : 0, cortesia_ate || null, String(motivo || "").slice(0, 255)]
    );
    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.cortesia", "escolas", escolaId, { ativo, cortesia_ate, motivo });
    return res.json({ ok: true, message: ativo ? "Cortesia CEO ativada para a escola!" : "Cortesia CEO removida." });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][CORTESIA_HORARIOS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar cortesia." });
  }
});

router.post("/horarios-escolas/:escolaId/desconto", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  const descPct = Number(req.body?.desconto_percentual ?? 0);
  if (!escolaId || Number.isNaN(descPct) || descPct < 0 || descPct > 99.5) {
    return res.status(400).json({
      ok: false,
      message: "Informe um percentual de desconto válido entre 0% e 99,5% (piso mínimo bancário Asaas: R$ 5,00).",
    });
  }
  try {
    await ensureEscolaHorariosSchema(db);
    await db.query(
      `INSERT INTO assinaturas_escola_saas
        (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, desconto_percentual_custom, trial_expira_em)
       VALUES (?, 'FAIXA_P', 12, 590.00, 'TRIAL', 'MANUAL_CEO', ?, DATE_ADD(NOW(), INTERVAL 7 DAY))
       ON DUPLICATE KEY UPDATE
         desconto_percentual_custom = VALUES(desconto_percentual_custom)`,
      [escolaId, Number(descPct.toFixed(2))]
    );
    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.desconto_custom", "escolas", escolaId, {
      desconto_percentual: Number(descPct.toFixed(2)),
    });
    return res.json({
      ok: true,
      message:
        descPct > 0
          ? `Desconto comercial de ${descPct}% aplicado para fechamento da escola!`
          : "Desconto comercial removido (tabela padrão restaurada).",
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][DESCONTO_HORARIOS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao aplicar desconto comercial." });
  }
});

router.post("/horarios-escolas/:escolaId/estender-trial", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  const dias = Math.min(Math.max(Number(req.body?.dias || 3), 1), 15);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "Escola inválida." });
  }
  try {
    await ensureEscolaHorariosSchema(db);
    await db.query(
      `INSERT INTO assinaturas_escola_saas
        (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, trial_expira_em)
       VALUES (?, 'FAIXA_P', 12, 590.00, 'TRIAL', 'MANUAL_CEO', DATE_ADD(NOW(), INTERVAL ? DAY))
       ON DUPLICATE KEY UPDATE
         trial_expira_em = DATE_ADD(GREATEST(COALESCE(trial_expira_em, NOW()), NOW()), INTERVAL ? DAY)`,
      [escolaId, dias, dias]
    );
    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.estender_trial", "escolas", escolaId, { dias });
    return res.json({
      ok: true,
      message: `Prazo de degustação blindada prorrogado por +${dias} dia(s) sem abrir mão do bloqueio de PDFs!`,
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][ESTENDER_TRIAL] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao prorrogar prazo de degustação." });
  }
});

router.post("/horarios-escolas/:escolaId/zerar-base", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  const modo = String(req.body?.modo || "ZERAR_ESTRUTURA").toUpperCase(); // ZERAR_ESTRUTURA | EXCLUIR_CONTA
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "Escola inválida." });
  }

  try {
    await ensureEscolaHorariosSchema(db);
    const [[esc]] = await db.query(
      `SELECT e.id, e.nome, COALESCE(emc.modo_contratacao, 'ERP_COMPLETO') AS modo_contratacao
         FROM escolas e
         LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
        WHERE e.id = ?
        LIMIT 1`,
      [escolaId]
    );
    if (!esc) {
      return res.status(404).json({ ok: false, message: "Escola não localizada." });
    }
    if (esc.modo_contratacao !== "HORARIOS_STANDALONE") {
      return res.status(403).json({
        ok: false,
        message: "Bloqueado por segurança: apenas ambientes isolados HORARIOS_STANDALONE podem ter a base de teste zerada.",
      });
    }

    // Trava Fail-Closed extra: impede reset caso existam alunos/matrículas do ERP Completo
    let qtdAlunos = 0;
    try {
      const [[alRow]] = await db.query("SELECT COUNT(*) AS total FROM alunos WHERE escola_id = ?", [escolaId]);
      qtdAlunos = Number(alRow?.total || 0);
    } catch {}
    if (qtdAlunos > 0) {
      return res.status(403).json({
        ok: false,
        message: `Operação bloqueada: a unidade possui ${qtdAlunos} aluno(s) cadastrados.`,
      });
    }

    // Cancela no Asaas eventuais cobranças PENDENTES antes de limpar rascunhos
    try {
      const [fatsPend] = await db.query(
        "SELECT id, gateway_charge_id FROM faturas_escola_saas WHERE escola_id = ? AND status IN ('PENDENTE', 'VENCIDA')",
        [escolaId]
      );
      for (const fp of fatsPend || []) {
        if (fp.gateway_charge_id) {
          await asaasEducaService.cancelarCobranca(fp.gateway_charge_id).catch(() => {});
        }
      }
    } catch {}

    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // 1) Resultados, slots, cenários, substituições, disponibilidades, preferências e configurações da grade
      await conn
        .query(
          `DELETE gs FROM grade_slot gs
             JOIN grade_resultado gr ON gr.id = gs.resultado_id
            WHERE gr.escola_id = ?`,
          [escolaId]
        )
        .catch(() => {});
      await conn.query("DELETE FROM grade_slot WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM grade_resultado WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM grade_cenarios WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM grade_substituicoes_historico WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM grade_disponibilidades WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn
        .query(
          "DELETE FROM grade_preferencias_professor WHERE professor_id IN (SELECT id FROM professores WHERE escola_id = ?)",
          [escolaId]
        )
        .catch(() => {});
      await conn.query("DELETE FROM grade_config_pedagogica WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM grade_base WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM escola_configuracao_grade WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM governanca_ano_letivo_horarios WHERE escola_id = ?", [escolaId]).catch(() => {});

      // 2) Polos/agrupamentos, modulação, cargas e turmas
      await conn
        .query(
          "DELETE FROM agrupamento_turmas WHERE turma_id IN (SELECT id FROM turmas WHERE escola_id = ?)",
          [escolaId]
        )
        .catch(() => {});
      await conn.query("DELETE FROM agrupamento_turmas WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM agrupamentos WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM modulacao_historico WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM modulacao WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM turma_cargas WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM turmas WHERE escola_id = ?", [escolaId]).catch(() => {});

      // 3) Vínculos docentes, professores, disciplinas e etapas
      await conn.query("DELETE FROM professor_ano_origem WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM professor_anos_excluidos WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM professor_vinculos WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM professores WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM disciplinas WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM etapas WHERE escola_id = ?", [escolaId]).catch(() => {});

      // 3.5) Limpa selos de DNA, logs de exportação e dispositivos vinculados do ambiente zerado
      await conn.query("DELETE FROM horarios_dna_turno WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM horarios_exportacoes_log WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM horarios_dispositivos_autorizados WHERE escola_id = ?", [escolaId]).catch(() => {});
      await conn.query("DELETE FROM horarios_dispositivos_otps WHERE escola_id = ?", [escolaId]).catch(() => {});

      // 4) Faturas não pagas e restauração do Trial virgem de 7 dias
      await conn
        .query("DELETE FROM faturas_escola_saas WHERE escola_id = ? AND status <> 'PAGO'", [escolaId])
        .catch(() => {});

      if (modo === "EXCLUIR_CONTA") {
        const [[temPago]] = await conn.query(
          "SELECT COUNT(*) AS total FROM faturas_escola_saas WHERE escola_id = ? AND status = 'PAGO'",
          [escolaId]
        );
        if (Number(temPago?.total || 0) > 0) {
          throw new Error("Não é permitido excluir conta que já possui fatura fiscal PAGA.");
        }
        await conn.query("DELETE FROM assinaturas_escola_saas WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM horarios_sessoes_ativas WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM horarios_trial_fingerprints WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM escola_perfil_modulos WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM escola_modulos WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM escolas_modo_contratacao WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM usuarios WHERE escola_id = ?", [escolaId]).catch(() => {});
        await conn.query("DELETE FROM escolas WHERE id = ?", [escolaId]);
      } else {
        await conn.query(
          `INSERT INTO assinaturas_escola_saas
            (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, cortesia_ceo, desconto_percentual_custom, trial_expira_em)
           VALUES (?, 'FAIXA_P', 12, 590.00, 'TRIAL', 'TRIAL_AUTO', 0, 0, DATE_ADD(NOW(), INTERVAL 7 DAY))
           ON DUPLICATE KEY UPDATE
             plano_codigo = 'FAIXA_P',
             limite_turmas = 12,
             valor_contratado = 590.00,
             status_assinatura = CASE WHEN status_assinatura = 'ATIVA' AND COALESCE(cortesia_ceo, 0) = 0 THEN 'ATIVA' ELSE 'TRIAL' END,
             cortesia_ceo = 0,
             cortesia_ate = NULL,
             desconto_percentual_custom = 0,
             trial_expira_em = DATE_ADD(NOW(), INTERVAL 7 DAY)`,
          [escolaId]
        );
      }

      await conn.commit();
    } catch (txErr) {
      try {
        await conn.rollback();
      } catch {}
      throw txErr;
    } finally {
      conn.release();
    }

    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.zerar_base_teste", "escolas", escolaId, {
      escola_nome: esc.nome,
      modo,
    });

    return res.json({
      ok: true,
      message:
        modo === "EXCLUIR_CONTA"
          ? `Conta e fingerprint de "${esc.nome}" excluídos por completo!`
          : `Base de "${esc.nome}" 100% zerada (0 turmas, 0 professores, 0 disciplinas, 0 grades e Trial virgem de 7 dias restaurado)!`,
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][ZERAR_BASE] Erro:", err);
    return res.status(500).json({
      ok: false,
      message: err?.message || "Erro ao zerar base de teste da escola.",
    });
  }
});

router.post("/horarios-escolas/:escolaId/liberar-reestruturacao", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  const resetarDispositivos = Boolean(req.body?.resetar_dispositivos);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "Escola inválida." });
  }
  try {
    await ensureEscolaHorariosSchema(db);
    await db.query(
      `UPDATE horarios_dna_turno
          SET liberado_reestruturacao_ceo = 1,
              solicitacao_reestruturacao_pendente = 0
        WHERE escola_id = ?`,
      [escolaId]
    );
    if (resetarDispositivos) {
      await db.query("DELETE FROM horarios_dispositivos_autorizados WHERE escola_id = ?", [escolaId]);
    }
    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.liberar_reestruturacao", "escolas", escolaId, {
      resetar_dispositivos: resetarDispositivos,
    });
    return res.json({
      ok: true,
      message: resetarDispositivos
        ? "Reestruturação estrutural liberada e cota de dispositivos redefinida! Na próxima exportação o novo DNA será selado automaticamente."
        : "Reestruturação estrutural liberada! A escola já pode alterar suas turmas e o novo DNA será selado automaticamente na próxima exportação.",
    });
  } catch (err) {
    console.error("[PLATAFORMA_FATURAMENTO][LIBERAR_REESTRUTURACAO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao liberar reestruturação da escola." });
  }
});

router.post("/horarios-escolas/:escolaId/upgrade-erp", async (req, res) => {
  const db = req.db || pool;
  const escolaId = Number(req.params.escolaId || 0);
  try {
    await ensureEscolaHorariosSchema(db);
    await db.query(
      `INSERT INTO escolas_modo_contratacao (escola_id, modo_contratacao)
       VALUES (?, 'ERP_COMPLETO')
       ON DUPLICATE KEY UPDATE modo_contratacao = 'ERP_COMPLETO'`,
      [escolaId]
    );
    try {
      await db.query("UPDATE escolas SET modo_contratacao = 'ERP_COMPLETO' WHERE id = ?", [escolaId]);
    } catch {}
    invalidarCacheEscolaHorarios(escolaId);
    await registrarAuditoriaCeo(req, "horarios.upgrade_erp", "escolas", escolaId, {});
    return res.json({
      ok: true,
      message: "Escola promovida para ERP_COMPLETO! Todos os horários, turmas e professores já estão concatenados.",
    });
  } catch (err) {
    return res.status(500).json({ ok: false, message: "Erro ao realizar upgrade para ERP Completo." });
  }
});

export default router;
