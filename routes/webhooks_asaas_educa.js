// routes/webhooks_asaas_educa.js
// ============================================================================
// EDUCA.MELHOR — Receptor Zero-Trust de Webhooks Asaas
// Suporta 2 namespaces na mesma conta Asaas:
//   - EDUCASAAS_FATURA_<id>   -> Faturamento Contábil Multi-Unidade (PDAF/CRE)
//   - EDUCA_HORARIOS_FAT_<id> -> Assinatura Anual Educa Horários (Escolas/Diretores)
// 1. Comparação em tempo constante (crypto.timingSafeEqual) do token de webhook (Fail-Closed em Prod)
// 2. Verificação ao vivo na API oficial do Asaas (GET /v3/payments/:id) + conferência de valor
// 3. Idempotência atômica (webhook_events_log_educa) com rollback em caso de falha de banco
// 4. Liquidação automática + estorno/chargeback reverso verificado na API
// ============================================================================

import express from "express";
import pool from "../db.js";
import asaasEducaService, {
  getAsaasWebhookTokenEduca,
  compararTokenTempoConstante,
} from "../services/asaasEducaService.js";
import {
  ensureContabilidadeSchema,
  liquidarFaturaContabilAtomica,
  estornarFaturaContabilAtomica,
} from "../services/contabilidadeSchemaService.js";
import {
  ensureEscolaHorariosSchema,
  liquidarFaturaHorariosAtomica,
  estornarFaturaHorariosAtomica,
} from "../services/escolaHorariosSchemaService.js";

const router = express.Router();

// Rate limiter leve em memória por IP (120 req/min)
const bucketIp = new Map();
function rateLimitWebhook(req, res, next) {
  const ip = String(req.ip || req.headers["x-forwarded-for"] || "unknown");
  const now = Date.now();
  const entry = bucketIp.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60_000;
  }
  entry.count += 1;
  bucketIp.set(ip, entry);
  if (entry.count > 120) {
    return res.status(429).json({ received: false, error: "Rate limit exceeded" });
  }
  return next();
}

async function registrarEventoIdempotente(db, { eventKey, eventType, chargeId, faturaId, statusApi }) {
  try {
    await db.query(
      `INSERT INTO webhook_events_log_educa
        (event_key, event_type, gateway_charge_id, fatura_id, status_verificado_api)
       VALUES (?, ?, ?, ?, ?)`,
      [eventKey, eventType, chargeId || null, faturaId || null, statusApi || null]
    );
    return { novo: true };
  } catch (err) {
    if (err?.code === "ER_DUP_ENTRY") {
      return { novo: false };
    }
    throw err;
  }
}

router.post("/", rateLimitWebhook, async (req, res) => {
  const db = req.db || pool;
  let recordedEventKey = null;
  try {
    await ensureContabilidadeSchema(db);
    await ensureEscolaHorariosSchema(db);

    // 1) Validação Zero-Trust de token em tempo constante (Fail-Closed em Produção; zero token em query string)
    const expectedToken = getAsaasWebhookTokenEduca();
    const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
    if (!expectedToken && isProd) {
      console.error("🚨 [Webhook Asaas Educa] Bloqueado (Fail-Closed): ASAAS_EDUCA_WEBHOOK_TOKEN ausente em produção.");
      return res.status(503).json({ received: false, error: "Webhook token not configured" });
    }
    if (expectedToken) {
      const receivedToken = String(req.headers["asaas-access-token"] || "").trim();
      if (!receivedToken || !compararTokenTempoConstante(receivedToken, expectedToken)) {
        console.warn("🚨 [Webhook Asaas Educa] Bloqueado: header asaas-access-token inválido.");
        return res.status(401).json({ received: false, error: "Unauthorized webhook token" });
      }
    }

    const { event, payment } = req.body || {};
    if (!event || !payment?.id) {
      return res.status(200).json({ received: true, note: "Payload sem evento de cobrança" });
    }

    const eventUpper = String(event).trim().toUpperCase();
    const chargeId = String(payment.id).trim();
    const eventosSuportados = new Set([
      "PAYMENT_RECEIVED",
      "PAYMENT_CONFIRMED",
      "PAYMENT_OVERDUE",
      "PAYMENT_REFUNDED",
      "PAYMENT_CHARGEBACK_REQUESTED",
      "PAYMENT_CHARGEBACK_DISPUTE",
      "PAYMENT_DELETED",
    ]);

    if (!eventosSuportados.has(eventUpper)) {
      return res.status(200).json({ received: true, ignored: true });
    }

    // 2) Verificação Zero-Trust direto na API v3 do Asaas
    const cobrancaReal = await asaasEducaService.consultarCobranca(chargeId);
    if (!cobrancaReal || !cobrancaReal.id) {
      console.warn(`🚨 [Webhook Asaas Educa] Cobrança ${chargeId} não confirmada na API Asaas.`);
      return res.status(403).json({ received: false, error: "Unverified charge on Asaas API" });
    }

    const realStatus = String(cobrancaReal.status || "").toUpperCase();
    const realValue = Number(cobrancaReal.value || 0);
    const extRef = String(cobrancaReal.externalReference || "").trim();

    const matchContabil = /^EDUCASAAS_FATURA_(\d+)$/i.exec(extRef);
    const matchHorarios = /^EDUCA_HORARIOS_FAT_(\d+)$/i.exec(extRef);

    // ── Ramo A: Assinatura Escolar do Módulo Educa Horários ──────────────────
    let faturaHorariosRow = null;
    if (matchHorarios) {
      const fatId = Number(matchHorarios[1]);
      const [[rowH]] = await db.query(
        `SELECT id, escola_id, valor_total, status
           FROM faturas_escola_saas
          WHERE gateway_charge_id = ? OR (? > 0 AND id = ?)
          LIMIT 1`,
        [chargeId, fatId, fatId]
      );
      faturaHorariosRow = rowH || null;
    } else if (!matchContabil) {
      const [[rowHByCharge]] = await db.query(
        `SELECT id, escola_id, valor_total, status
           FROM faturas_escola_saas
          WHERE gateway_charge_id = ?
          LIMIT 1`,
        [chargeId]
      );
      faturaHorariosRow = rowHByCharge || null;
    }

    if (faturaHorariosRow) {
      const eventKey = `HORARIOS:${eventUpper}:${chargeId}:${realStatus}`;
      const idem = await registrarEventoIdempotente(db, {
        eventKey,
        eventType: eventUpper,
        chargeId,
        faturaId: faturaHorariosRow.id,
        statusApi: realStatus,
      });
      if (!idem.novo) {
        return res.status(200).json({ received: true, duplicate: true });
      }
      recordedEventKey = eventKey;

      if (eventUpper === "PAYMENT_RECEIVED" || eventUpper === "PAYMENT_CONFIRMED") {
        if (!["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(realStatus)) {
          return res.status(400).json({ received: false, error: "Status mismatch on Asaas API" });
        }
        if (realValue + 0.01 < Number(faturaHorariosRow.valor_total || 0)) {
          console.error(
            `🚨 [Webhook Asaas Horários] Divergência de valor na fatura #${faturaHorariosRow.id}: API=${realValue} vs Esperado=${faturaHorariosRow.valor_total}`
          );
          return res.status(400).json({ received: false, error: "Amount mismatch on Asaas API" });
        }
        await liquidarFaturaHorariosAtomica(db, {
          faturaId: faturaHorariosRow.id,
          gatewayChargeId: chargeId,
        });
        console.log(`✅ [Webhook Asaas Horários] Fatura #${faturaHorariosRow.id} liquidada e licença anual ativada.`);
      } else if (
        ["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE"].includes(
          eventUpper
        )
      ) {
        if (
          !["REFUNDED", "REFUND_REQUESTED", "CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE", "AWAITING_CHARGEBACK_REVERSAL"].includes(
            realStatus
          )
        ) {
          return res.status(400).json({ received: false, error: "Refund status mismatch on Asaas API" });
        }
        await estornarFaturaHorariosAtomica(db, {
          faturaId: faturaHorariosRow.id,
          novoStatus: "ESTORNADA",
        });
      } else if (eventUpper === "PAYMENT_OVERDUE" && realStatus === "OVERDUE") {
        await db.query(
          `UPDATE faturas_escola_saas SET status = 'VENCIDA' WHERE id = ? AND status = 'PENDENTE'`,
          [faturaHorariosRow.id]
        );
      } else if (eventUpper === "PAYMENT_DELETED" && Boolean(cobrancaReal.deleted)) {
        await db.query(
          `UPDATE faturas_escola_saas SET status = 'CANCELADA' WHERE id = ? AND status IN ('PENDENTE', 'VENCIDA')`,
          [faturaHorariosRow.id]
        );
      }

      return res.status(200).json({
        received: true,
        namespace: "EDUCA_HORARIOS",
        fatura_id: faturaHorariosRow.id,
      });
    }

    // ── Ramo B: Faturamento Contábil Multi-Unidade (PDAF / CRE) ──────────────
    const faturaRefId = matchContabil ? Number(matchContabil[1]) : 0;
    const [[faturaRow]] = await db.query(
      `SELECT id, escritorio_id, valor_total, status
         FROM faturas_saas_educa
        WHERE gateway_charge_id = ? OR (? > 0 AND id = ?)
        LIMIT 1`,
      [chargeId, faturaRefId, faturaRefId]
    );

    if (!faturaRow) {
      return res.status(200).json({ received: true, note: "Charge belongs to another namespace" });
    }

    const eventKey = `EDUCA:${eventUpper}:${chargeId}:${realStatus}`;
    const idem = await registrarEventoIdempotente(db, {
      eventKey,
      eventType: eventUpper,
      chargeId,
      faturaId: faturaRow.id,
      statusApi: realStatus,
    });
    if (!idem.novo) {
      return res.status(200).json({ received: true, duplicate: true });
    }
    recordedEventKey = eventKey;

    if (eventUpper === "PAYMENT_RECEIVED" || eventUpper === "PAYMENT_CONFIRMED") {
      if (!["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(realStatus)) {
        return res.status(400).json({ received: false, error: "Status mismatch on Asaas API" });
      }
      if (realValue + 0.01 < Number(faturaRow.valor_total || 0)) {
        return res.status(400).json({ received: false, error: "Amount mismatch on Asaas API" });
      }
      await liquidarFaturaContabilAtomica(db, {
        faturaId: faturaRow.id,
        gatewayChargeId: chargeId,
      });
      console.log(`✅ [Webhook Asaas Educa] Fatura #${faturaRow.id} liquidada e unidades PDAF ativadas.`);
    } else if (
      ["PAYMENT_REFUNDED", "PAYMENT_CHARGEBACK_REQUESTED", "PAYMENT_CHARGEBACK_DISPUTE"].includes(
        eventUpper
      )
    ) {
      if (
        !["REFUNDED", "REFUND_REQUESTED", "CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE", "AWAITING_CHARGEBACK_REVERSAL"].includes(
          realStatus
        )
      ) {
        return res.status(400).json({ received: false, error: "Refund status mismatch on Asaas API" });
      }
      await estornarFaturaContabilAtomica(db, {
        faturaId: faturaRow.id,
        novoStatus: "ESTORNADA",
      });
      console.warn(`⚠️ [Webhook Asaas Educa] Fatura #${faturaRow.id} revertida por estorno/chargeback.`);
    } else if (eventUpper === "PAYMENT_OVERDUE" && realStatus === "OVERDUE") {
      await db.query(
        `UPDATE faturas_saas_educa
            SET status = 'VENCIDA'
          WHERE id = ? AND status = 'PENDENTE'`,
        [faturaRow.id]
      );
    } else if (eventUpper === "PAYMENT_DELETED" && Boolean(cobrancaReal.deleted)) {
      await db.query(
        `UPDATE faturas_saas_educa
            SET status = 'CANCELADA'
          WHERE id = ? AND status IN ('PENDENTE', 'VENCIDA')`,
        [faturaRow.id]
      );
    }

    return res.status(200).json({ received: true, fatura_id: faturaRow.id });
  } catch (err) {
    if (recordedEventKey) {
      await db
        .query("DELETE FROM webhook_events_log_educa WHERE event_key = ?", [recordedEventKey])
        .catch(() => {});
    }
    console.error("[Webhook Asaas Educa] Erro:", err);
    return res.status(500).json({ received: false, error: "Internal webhook error" });
  }
});

export default router;
