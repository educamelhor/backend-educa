// services/asaasEducaService.js
// ============================================================================
// EDUCA.MELHOR — Integração Asaas Gateway v3 (Protocolo Bancário Zero-Trust)
// - Suporte nativo a ASAAS_API_KEY_BASE64 (imune a truncamento de '$' em containers)
// - Zero código de barras simulado: exibe linha digitável exclusivamente real (FEBRABAN)
// - Emissão PIX QR Code + Boleto Registrado (billingType: UNDEFINED)
// ============================================================================

import crypto from "crypto";

function resolverAsaasApiKey() {
  const b64 = String(process.env.ASAAS_API_KEY_BASE64 || "").trim();
  if (b64) {
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8").trim();
      if (decoded.startsWith("$aact_") || decoded.length >= 20) {
        return decoded;
      }
    } catch (err) {
      console.warn("[AsaasEducaService] Falha ao decodificar ASAAS_API_KEY_BASE64:", err?.message);
    }
  }
  return String(process.env.ASAAS_API_KEY || "").trim();
}

export function getAsaasWebhookTokenEduca() {
  return String(
    process.env.ASAAS_EDUCA_WEBHOOK_TOKEN || process.env.ASAAS_WEBHOOK_TOKEN || ""
  ).trim();
}

export function compararTokenTempoConstante(recebido, esperado) {
  const a = Buffer.from(String(recebido || ""), "utf8");
  const b = Buffer.from(String(esperado || ""), "utf8");
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

class AsaasEducaService {
  get apiKey() {
    return resolverAsaasApiKey();
  }

  get isConfigured() {
    return Boolean(this.apiKey && this.apiKey.length >= 16);
  }

  get env() {
    const k = this.apiKey;
    if (k && k.startsWith("$aact_prod_")) return "PRODUCTION";
    if (k && k.startsWith("$aact_hmlg_")) return "SANDBOX";
    return String(process.env.ASAAS_ENV || "PRODUCTION").toUpperCase();
  }

  get baseUrl() {
    return this.env === "PRODUCTION"
      ? "https://api.asaas.com/v3"
      : "https://api-sandbox.asaas.com/v3";
  }

  getHeaders() {
    return {
      "Content-Type": "application/json",
      "User-Agent": "EducaMelhor-SaaS/1.0",
      access_token: this.apiKey,
    };
  }

  async obterOuCriarCliente({ nome, email, cpfCnpj, telefone }) {
    if (!this.isConfigured) return null;

    const cleanDoc = String(cpfCnpj || "").replace(/\D/g, "");
    const cleanPhone = String(telefone || "").replace(/\D/g, "");

    if (!cleanDoc || (cleanDoc.length !== 11 && cleanDoc.length !== 14)) {
      throw new Error("CPF/CNPJ do escritório contábil inválido para emissão de cobrança.");
    }

    // 1) Busca cliente existente por CPF/CNPJ (e sincroniza e-mail/nome informados no checkout para evitar envio a caixa antiga cheia)
    const searchRes = await fetch(
      `${this.baseUrl}/customers?cpfCnpj=${encodeURIComponent(cleanDoc)}`,
      { headers: this.getHeaders() }
    );
    const searchData = await searchRes.json().catch(() => ({}));
    if (Array.isArray(searchData?.data) && searchData.data.length > 0) {
      const cliExistente = searchData.data[0];
      const emailLimpo = String(email || "").trim().toLowerCase();
      if (
        emailLimpo &&
        emailLimpo.includes("@") &&
        String(cliExistente.email || "").trim().toLowerCase() !== emailLimpo
      ) {
        await fetch(`${this.baseUrl}/customers/${cliExistente.id}`, {
          method: "PUT",
          headers: this.getHeaders(),
          body: JSON.stringify({
            name: String(nome || cliExistente.name || "Instituição de Ensino").slice(0, 120),
            email: emailLimpo,
            cpfCnpj: cleanDoc,
            ...(cleanPhone.length >= 10 ? { mobilePhone: cleanPhone } : {}),
          }),
        }).catch(() => {});
      }
      return cliExistente.id;
    }

    // 2) Cria novo cliente sacado (Escritório Contábil / Contador Privado)
    const createRes = await fetch(`${this.baseUrl}/customers`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({
        name: String(nome || "Escritório Contábil").slice(0, 120),
        email: email || undefined,
        cpfCnpj: cleanDoc,
        mobilePhone: cleanPhone.length >= 10 ? cleanPhone : undefined,
        notificationDisabled: false,
      }),
    });

    const createData = await createRes.json().catch(() => ({}));
    if (!createRes.ok || !createData?.id) {
      const msg =
        createData?.errors?.[0]?.description ||
        "Não foi possível registrar o cliente sacado no gateway Asaas.";
      throw new Error(msg);
    }

    return createData.id;
  }

  async criarCobrancaContabil({
    customerId = null,
    nome,
    email,
    cpfCnpj,
    telefone,
    valorTotal,
    vencimentoIso,
    faturaId,
    descricao,
  }) {
    if (!this.isConfigured) {
      return {
        configurado: false,
        gateway_provider: "AGUARDANDO_GATEWAY",
        gateway_customer_id: null,
        gateway_charge_id: null,
        external_reference: `EDUCASAAS_FATURA_${faturaId}`,
        invoice_url: null,
        boleto_url: null,
        boleto_linha_digitavel: null,
        pix_qrcode_base64: null,
        pix_copia_cola: null,
      };
    }

    const finalCustomerId =
      customerId ||
      (await this.obterOuCriarCliente({
        nome,
        email,
        cpfCnpj,
        telefone,
      }));

    const externalReference = `EDUCASAAS_FATURA_${faturaId}`;
    const valorNum = Number(Number(valorTotal || 0).toFixed(2));

    const payRes = await fetch(`${this.baseUrl}/payments`, {
      method: "POST",
      headers: this.getHeaders(),
      body: JSON.stringify({
        customer: finalCustomerId,
        billingType: "UNDEFINED", // Habilita PIX Instantâneo + Boleto Registrado FEBRABAN
        value: valorNum,
        dueDate: vencimentoIso,
        description: String(descricao || `Assinatura Educa.Melhor PDAF — Fatura #${faturaId}`).slice(
          0,
          450
        ),
        externalReference,
      }),
    });

    const payData = await payRes.json().catch(() => ({}));
    if (!payRes.ok || !payData?.id) {
      const msg =
        payData?.errors?.[0]?.description ||
        "Falha ao emitir cobrança no gateway Asaas.";
      throw new Error(msg);
    }

    const chargeId = payData.id;
    let pixQrCodeBase64 = null;
    let pixCopiaCola = null;
    let linhaDigitavelReal = null;

    // Busca QR Code PIX oficial (EMVCo BACEN)
    try {
      const pixRes = await fetch(`${this.baseUrl}/payments/${chargeId}/pixQrCode`, {
        headers: this.getHeaders(),
      });
      if (pixRes.ok) {
        const pixData = await pixRes.json().catch(() => ({}));
        pixQrCodeBase64 = pixData?.encodedImage || null;
        pixCopiaCola = pixData?.payload || null;
      }
    } catch (err) {
      console.warn("[AsaasEducaService] Aviso ao obter QR Code PIX:", err?.message);
    }

    // Busca linha digitável FEBRABAN real (jamais simula código de barras)
    try {
      const bolRes = await fetch(`${this.baseUrl}/payments/${chargeId}/identificationField`, {
        headers: this.getHeaders(),
      });
      if (bolRes.ok) {
        const bolData = await bolRes.json().catch(() => ({}));
        if (bolData?.identificationField) {
          linhaDigitavelReal = String(bolData.identificationField).trim();
        }
      }
    } catch {}

    return {
      configurado: true,
      gateway_provider: "ASAAS",
      gateway_customer_id: finalCustomerId,
      gateway_charge_id: chargeId,
      external_reference: externalReference,
      invoice_url: payData.invoiceUrl || null,
      boleto_url: payData.bankSlipUrl || payData.invoiceUrl || null,
      boleto_linha_digitavel: linhaDigitavelReal,
      pix_qrcode_base64: pixQrCodeBase64,
      pix_copia_cola: pixCopiaCola,
    };
  }

  async consultarCobranca(chargeId) {
    if (!this.isConfigured || !chargeId) return null;
    const res = await fetch(`${this.baseUrl}/payments/${encodeURIComponent(chargeId)}`, {
      headers: this.getHeaders(),
    });
    if (!res.ok) return null;
    return res.json().catch(() => null);
  }

  async cancelarCobranca(chargeId) {
    if (!this.isConfigured || !chargeId) return false;
    const res = await fetch(`${this.baseUrl}/payments/${encodeURIComponent(chargeId)}`, {
      method: "DELETE",
      headers: this.getHeaders(),
    });
    return res.ok;
  }
}

const asaasEducaService = new AsaasEducaService();
export default asaasEducaService;
