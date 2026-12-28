// utils/appMobileAuth.js
// ============================================================================
// Autenticação e envio de OTP unificados — EDUCA MOBILE (App Pais & Alunos)
// Centraliza segredo JWT, verificação de token, middlewares (Responsável,
// Estudante e híbrido) e envio de OTP por E-mail (Resend/SMTP) e SMS (Twilio).
// ============================================================================

import jwt from "jsonwebtoken";

export const APP_PAIS_JWT_SECRET =
  process.env.APP_PAIS_JWT_SECRET || "DEV_ONLY__CHANGE_ME_APP_PAIS_JWT_SECRET";

const LEGACY_DEV_FALLBACK_SECRET = "DEV_ONLY__app_pais_jwt_secret_2025";

export const APP_PAIS_JWT_EXPIRES_IN =
  process.env.APP_PAIS_JWT_EXPIRES_IN || "7d";

export const APP_PAIS_JWT_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 7;

if (!process.env.APP_PAIS_JWT_SECRET) {
  console.warn(
    "[APP_MOBILE_AUTH][JWT] APP_PAIS_JWT_SECRET não definido no .env. Usando fallback exclusivo de DEV (NÃO usar em produção)."
  );
}

/**
 * Verifica um JWT do Educa Mobile.
 * Em produção utiliza estritamente `process.env.APP_PAIS_JWT_SECRET` (zero fallback cruzado).
 * Em desenvolvimento local sem variável definida, aceita ambos os segredos históricos de DEV.
 */
export function verificarJwtMobile(token) {
  try {
    return jwt.verify(token, APP_PAIS_JWT_SECRET);
  } catch (err) {
    if (!process.env.APP_PAIS_JWT_SECRET) {
      return jwt.verify(token, LEGACY_DEV_FALLBACK_SECRET);
    }
    throw err;
  }
}

export function gerarTokenSessaoResponsavel(responsavel) {
  return jwt.sign(
    {
      tipo: "RESPONSAVEL",
      responsavel_id: responsavel.id,
      cpf: responsavel.cpf,
    },
    APP_PAIS_JWT_SECRET,
    { expiresIn: APP_PAIS_JWT_EXPIRES_IN }
  );
}

export function gerarTokenSessaoAluno(aluno) {
  return jwt.sign(
    {
      tipo: "ALUNO",
      aluno_id: aluno.id,
      cpf: aluno.cpf,
      escola_id: aluno.escola_id,
    },
    APP_PAIS_JWT_SECRET,
    { expiresIn: "30d" }
  );
}

/**
 * Middleware exclusivo para RESPONSÁVEL (barra tokens de perfil ALUNO com 403).
 */
export function authAppPais(req, res, next) {
  try {
    const auth = req.headers.authorization || "";
    const parts = auth.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") {
      return res.status(401).json({ message: "Token ausente." });
    }
    const decoded = verificarJwtMobile(parts[1]);
    if (decoded.tipo === "ALUNO" || !decoded.responsavel_id) {
      return res
        .status(403)
        .json({ message: "Acesso não permitido para este perfil." });
    }
    req.appPaisAuth = decoded;
    return next();
  } catch {
    return res.status(401).json({ message: "Token inválido ou expirado." });
  }
}

/**
 * Middleware exclusivo para ALUNO.
 */
export function authAluno(req, res, next) {
  try {
    const auth = req.headers.authorization || "";
    const parts = auth.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") {
      return res.status(401).json({ message: "Token ausente." });
    }
    const decoded = verificarJwtMobile(parts[1]);
    if (decoded.tipo !== "ALUNO" || !decoded.aluno_id) {
      return res.status(403).json({ message: "Acesso restrito a estudantes." });
    }
    req.alunoAuth = decoded;
    return next();
  } catch {
    return res.status(401).json({ message: "Token inválido ou expirado." });
  }
}

/**
 * Middleware híbrido: aceita token de RESPONSÁVEL (`req.appPaisAuth`) ou ALUNO (`req.alunoAuth`).
 */
export function authAppPaisOuAluno(req, res, next) {
  try {
    const auth = req.headers.authorization || "";
    const parts = auth.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") {
      return res.status(401).json({ message: "Token ausente." });
    }
    const decoded = verificarJwtMobile(parts[1]);
    if (decoded.tipo === "ALUNO") {
      req.alunoAuth = decoded;
    } else {
      req.appPaisAuth = decoded;
    }
    return next();
  } catch {
    return res.status(401).json({ message: "Token inválido ou expirado." });
  }
}

// ── Helpers de normalização e máscaras ──────────────────────────────────────
export function normalizarCpf(cpf) {
  return String(cpf ?? "").replace(/\D/g, "").trim();
}

export function normalizarCodigo(codigo) {
  return String(codigo ?? "").trim();
}

export function gerarCodigoOtp() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

export function mascaraEmail(email) {
  if (!email || !email.includes("@")) return null;
  const [local, domain] = email.split("@");
  return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
}

export function mascaraTelefone(tel) {
  if (!tel) return null;
  const d = String(tel).replace(/\D/g, "");
  if (d.length < 10) return null;
  return `(${d.slice(0, 2)}) 9****-${d.slice(-4)}`;
}

const EMAIL_REGEX =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function emailValido(email) {
  const e = String(email || "").trim();
  return e.length > 0 && e.length <= 254 && EMAIL_REGEX.test(e);
}

const DOMINIOS_TYPO = {
  "gmial.com": "gmail.com",
  "gmai.com": "gmail.com",
  "gamil.com": "gmail.com",
  "gmail.con": "gmail.com",
  "gmail.co": "gmail.com",
  "gmail.cm": "gmail.com",
  "gmail.comm": "gmail.com",
  "gmail.com.br": "gmail.com",
  "gmil.com": "gmail.com",
  "gnail.com": "gmail.com",
  "gmaill.com": "gmail.com",
  "hotmial.com": "hotmail.com",
  "hotmail.con": "hotmail.com",
  "hotmai.com": "hotmail.com",
  "hotmal.com": "hotmail.com",
  "outlook.con": "outlook.com",
  "outlok.com": "outlook.com",
  "yahoo.con": "yahoo.com",
  "yaho.com": "yahoo.com",
  "yahoo.com.com": "yahoo.com.br",
  "icloud.con": "icloud.com",
  "iclould.com": "icloud.com",
};

export function sugestaoEmail(email) {
  const [local, dominio] = String(email || "")
    .trim()
    .toLowerCase()
    .split("@");
  const certo = DOMINIOS_TYPO[dominio];
  return certo ? `${local}@${certo}` : null;
}

export class EmailOtpError extends Error {
  constructor(tipo, detalhe) {
    super(`${tipo}${detalhe ? ":" + detalhe : ""}`);
    this.tipo = tipo; // DESTINO_INVALIDO | REMETENTE_NAO_VERIFICADO | LIMITE_PROVEDOR | PROVEDOR_INDISPONIVEL | NAO_CONFIGURADO
  }
}

/**
 * Envio resiliente de OTP por e-mail via Resend HTTP API (timeout + retry 429) com fallback SMTP.
 */
export async function enviarCodigoPorEmail(email, codigo) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  const RESEND_FROM = process.env.RESEND_FROM || "onboarding@resend.dev";

  const subject = "Código de acesso - APP Pais EDUCA.MELHOR";
  const html = `
    <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="color:#1a56db">EDUCA.MELHOR – APP Pais</h2>
      <p>Seu código de acesso é:</p>
      <div style="font-size:2.5rem;font-weight:bold;letter-spacing:8px;color:#111;margin:16px 0">${codigo}</div>
      <p style="color:#555">Este código expira em <strong>10 minutos</strong>. Não compartilhe com ninguém.</p>
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="font-size:0.75rem;color:#aaa">EDUCA.MELHOR Sistema Educacional</p>
    </div>
  `;
  const text = `Seu código de acesso é: ${codigo}\n\nEste código expira em 10 minutos.`;

  if (RESEND_API_KEY) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      let resp;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
          resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${RESEND_API_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from: RESEND_FROM,
              to: [email],
              subject,
              html,
              text,
            }),
            signal: ctrl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (netErr) {
        console.error(
          `[APP_MOBILE_AUTH][RESEND] Falha de rede/timeout (tentativa ${tentativa}):`,
          netErr?.message
        );
        if (tentativa === 2) {
          throw new EmailOtpError("PROVEDOR_INDISPONIVEL", netErr?.message);
        }
        await sleep(800);
        continue;
      }

      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        console.log("[APP_MOBILE_AUTH][RESEND] E-mail enviado:", data?.id);
        return;
      }

      const body = await resp.text().catch(() => "");
      const low = body.toLowerCase();
      console.error(
        `[APP_MOBILE_AUTH][RESEND] Erro ${resp.status} (from=${RESEND_FROM}) body=${body}`
      );

      if (resp.status === 429 && !low.includes("quota") && tentativa === 1) {
        await sleep(1200);
        continue;
      }
      if (resp.status === 429) throw new EmailOtpError("LIMITE_PROVEDOR", body);
      if (resp.status === 401) throw new EmailOtpError("NAO_CONFIGURADO", body);
      if (
        resp.status === 403 ||
        low.includes("verify a domain") ||
        low.includes("not verified") ||
        low.includes("testing emails") ||
        low.includes("`from`")
      ) {
        throw new EmailOtpError("REMETENTE_NAO_VERIFICADO", body);
      }
      if (resp.status === 400 || resp.status === 422) {
        throw new EmailOtpError("DESTINO_INVALIDO", body);
      }
      throw new EmailOtpError(
        "PROVEDOR_INDISPONIVEL",
        `${resp.status}:${body}`
      );
    }
  }

  // Fallback SMTP
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.error(
      "[APP_MOBILE_AUTH][EMAIL] Nenhum provedor de e-mail configurado."
    );
    throw new Error(
      "EMAIL_NAO_CONFIGURADO: defina RESEND_API_KEY no painel do DigitalOcean."
    );
  }
  const { default: nodemailer } = await import("nodemailer");
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: Number(SMTP_PORT) === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  const info = await transporter.sendMail({
    from: `"EDUCA.MELHOR" <${SMTP_USER}>`,
    to: email,
    subject,
    html,
    text,
  });
  console.log("[APP_MOBILE_AUTH][SMTP] E-mail enviado:", info.messageId);
}

/**
 * Envio de OTP por SMS via Twilio (compatível com Google SMS Retriever API).
 */
export async function enviarCodigoPorSms(telefone, codigo) {
  const SID = process.env.TWILIO_SID;
  const TOKEN = process.env.TWILIO_TOKEN;
  const FROM = process.env.TWILIO_PHONE;
  if (!SID || !TOKEN || !FROM) throw new Error("SMS_NAO_CONFIGURADO");

  const digitos = String(telefone || "").replace(/\D/g, "");
  const e164 = digitos.startsWith("55") ? `+${digitos}` : `+55${digitos}`;
  const appHash = process.env.SMS_APP_HASH || "";
  const body = `<#> EDUCA.MELHOR\nSeu código de acesso: ${codigo}\nVálido por 10 min.${
    appHash ? `\n${appHash}` : ""
  }`;

  const resp = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization:
          "Basic " + Buffer.from(`${SID}:${TOKEN}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        From: FROM,
        To: e164,
        Body: body,
      }).toString(),
    }
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(`TWILIO_ERROR:${resp.status}:${data?.message || ""}`);
  }
  console.log(
    "[APP_MOBILE_AUTH][SMS] Enviado para",
    e164,
    "SID:",
    data?.sid
  );
}
