// services/mailer.js
import nodemailer from "nodemailer";

export function resolveSmtpConfig() {
  const host = String(process.env.SMTP_HOST || process.env.MAIL_HOST || "").trim();
  const port = Number(process.env.SMTP_PORT || process.env.MAIL_PORT || 587);
  const user = String(process.env.SMTP_USER || process.env.MAIL_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || process.env.MAIL_PASS || "");
  const fromAddr = String(process.env.SMTP_FROM || process.env.MAIL_FROM || user).trim();

  return {
    host,
    port,
    user,
    pass,
    fromAddr,
    configured: Boolean(host && port && user && pass),
  };
}

export function isMailerConfigurado() {
  return resolveSmtpConfig().configured;
}

export async function enviarEmail({ to, subject, text, html }) {
  const cfg = resolveSmtpConfig();
  if (!cfg.configured) {
    console.error("[MAILER] SMTP não configurado:", {
      host: Boolean(cfg.host),
      port: Boolean(cfg.port),
      user: Boolean(cfg.user),
      pass: Boolean(cfg.pass),
    });
    throw new Error("SMTP_NAO_CONFIGURADO");
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 465,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
  });

  const info = await transporter.sendMail({
    from: `"EDUCA.MELHOR — Educa Horários" <${cfg.fromAddr}>`,
    to,
    subject,
    text,
    html,
  });

  console.log("[MAILER] E-mail enviado:", info.messageId);
  return info;
}
