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

    return res.json({
      ok: true,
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

export default router;
