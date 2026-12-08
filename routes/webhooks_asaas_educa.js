// routes/webhooks_asaas_educa.js
// ============================================================================
// EDUCA.MELHOR — Receptor Zero-Trust de Webhooks Asaas (Faturamento Contábil)
// 1. Comparação em tempo constante (crypto.timingSafeEqual) do token de webhook
// 2. Verificação ao vivo na API oficial do Asaas (GET /v3/payments/:id)
// 3. Idempotência atômica (webhook_events_log_educa)
// 4. Liquidação automática + estorno/chargeback reverso automático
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
  try {
    await ensureContabilidadeSchema(db);

    // 1) Validação de token em tempo constante
    const expectedToken = getAsaasWebhookTokenEduca();
    if (expectedToken) {
      const receivedToken = String(
        req.headers["asaas-access-token"] || req.query?.token || ""
      ).trim();
      if (!receivedToken || !compararTokenTempoConstante(receivedToken, expectedToken)) {
        console.warn("🚨 [Webhook Asaas Educa] Bloqueado: asaas-access-token inválido.");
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
    const extRef = String(cobrancaReal.externalReference || "").trim();
    const match = /^EDUCASAAS_FATURA_(\d+)$/i.exec(extRef);
    const faturaRefId = match ? Number(match[1]) : 0;

    // Localiza fatura correspondente no banco Educa.Melhor
    const [[faturaRow]] = await db.query(
      `SELECT id, escritorio_id, status
         FROM faturas_saas_educa
        WHERE gateway_charge_id = ? OR (? > 0 AND id = ?)
        LIMIT 1`,
      [chargeId, faturaRefId, faturaRefId]
    );

    if (!faturaRow) {
      // Pode ser cobrança de outro produto na mesma conta Asaas Master — responde 200 sem alterar nada
      return res.status(200).json({ received: true, note: "Charge belongs to another namespace" });
    }

    // 3) Idempotência atômica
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

    // 4) Transições de estado baseadas no status REAL verificado na API
    if (eventUpper === "PAYMENT_RECEIVED" || eventUpper === "PAYMENT_CONFIRMED") {
      if (!["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(realStatus)) {
        return res.status(400).json({ received: false, error: "Status mismatch on Asaas API" });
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
    } else if (eventUpper === "PAYMENT_DELETED") {
      await db.query(
        `UPDATE faturas_saas_educa
            SET status = 'CANCELADA'
          WHERE id = ? AND status IN ('PENDENTE', 'VENCIDA')`,
        [faturaRow.id]
      );
    }

    return res.status(200).json({ received: true, fatura_id: faturaRow.id });
  } catch (err) {
    console.error("[Webhook Asaas Educa] Erro:", err);
    return res.status(500).json({ received: false, error: "Internal webhook error" });
  }
});

export default router;
