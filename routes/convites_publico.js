/**
 * routes/convites_publico.js
 *
 * ⚠️  ROTAS PÚBLICAS — sem autenticação
 * Usadas pelo fluxo de ativação de conta de novos Diretores e Chefes de Setor das CREs:
 *   POST /api/convites-ativacao/:token/validar
 *   POST /api/convites-ativacao/:token/enviar-codigo
 *   POST /api/convites-ativacao/:token/ativar
 *
 * Motivo: /api/plataforma/* exige autenticarToken (escopo "plataforma"),
 * mas o convidado ainda não tem conta — ele não pode ter um token.
 *
 * 🔒 Blindagem Zero-Trust (Auditoria CRE 12/2026):
 *   1. Convite PRESO ao e-mail pré-cadastrado pelo CEO: o OTP é enviado SOMENTE para esse e-mail.
 *      Quem apenas recebeu o link (ex.: encaminhado por WhatsApp) não consegue ativar a conta.
 *   2. OTP com no máximo 5 tentativas (código destruído após a 5ª falha) e comparação em tempo constante.
 *   3. Reenvio de código limitado a 1 por minuto.
 *   4. Contas desligadas (desligado_em) jamais podem ser reativadas por convite.
 */
import express from "express";
import bcrypt from "bcryptjs";
import crypto, { randomInt } from "crypto";
import nodemailer from "nodemailer";
import { ensureContabilidadeSchema } from "../services/contabilidadeSchemaService.js";

const router = express.Router();

const MAX_TENTATIVAS_OTP = 5;

// ── Helper: SHA-256 (mesmo algoritmo do plataforma.js) ─────────────────────
function sha256(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

function compararSeguro(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function mascararEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  const [user, dominio] = e.split("@");
  if (!user || !dominio) return "";
  const visivel = user.length <= 2 ? user.slice(0, 1) : user.slice(0, 2);
  return `${visivel}${"*".repeat(Math.max(3, user.length - visivel.length))}@${dominio}`;
}

let _schemaOk = false;
async function garantirSchema(db) {
  if (_schemaOk) return;
  try { await db.query("ALTER TABLE usuarios ADD COLUMN regional_id INT DEFAULT NULL"); } catch {}
  try { await db.query("ALTER TABLE usuarios ADD COLUMN cargo_regional VARCHAR(60) DEFAULT NULL"); } catch {}
  try { await db.query("ALTER TABLE usuarios ADD COLUMN desligado_em DATETIME DEFAULT NULL"); } catch {}
  try { await db.query("ALTER TABLE otp_codes ADD COLUMN tentativas INT NOT NULL DEFAULT 0"); } catch {}
  await ensureContabilidadeSchema(db);
  _schemaOk = true;
}

// ── Helper: envio de e-mail com OTP ─────────────────────────────────────────
async function enviarCodigoEmail(email, codigo) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
    console.error("[CONVITES-PUBLIC] SMTP não configurado.");
    throw new Error("SMTP_NAO_CONFIGURADO");
  }
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  await transporter.sendMail({
    from: `"Educa.Melhor" <${SMTP_USER}>`,
    to: email,
    subject: "Código de Verificação — Educa.Melhor",
    text: `Seu código de verificação é: ${codigo}\n\nEste código expira em 5 minutos.`,
    html: `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:12px">
      <h2 style="color:#1e40af;margin-bottom:8px">Educa.Melhor</h2>
      <p style="color:#475569">Seu código de verificação de ativação de conta é:</p>
      <div style="font-size:32px;font-weight:900;letter-spacing:6px;color:#0f172a;text-align:center;padding:16px;background:#fff;border-radius:8px;border:1px solid #e2e8f0;margin:12px 0">${codigo}</div>
      <p style="color:#94a3b8;font-size:12px">Este código expira em 5 minutos.</p>
    </div>`,
  });
}

// Carrega convite + usuário e aplica todas as travas comuns
async function carregarConviteValido(db, token) {
  const tokenHash = sha256(token);
  const [rows] = await db.query(
    `SELECT c.id AS convite_id, c.usuario_id, c.usado_em, c.expira_em,
            u.email, u.desligado_em
       FROM usuarios_convites c
       JOIN usuarios u ON u.id = c.usuario_id
      WHERE c.token_hash = ? LIMIT 1`,
    [tokenHash]
  );
  if (!rows.length) return { erro: { status: 404, message: "Convite inválido." } };
  const c = rows[0];
  if (c.desligado_em) return { erro: { status: 410, message: "Este cadastro foi encerrado pelo administrador." } };
  if (c.usado_em) return { erro: { status: 409, message: "Convite já utilizado." } };
  if (new Date(c.expira_em) < new Date()) return { erro: { status: 410, message: "Convite expirado." } };
  return { convite: c };
}

// ══════════════════════════════════════════════════════════════════════════════
// 1) VALIDAR CONVITE
// POST /api/convites-ativacao/:token/validar
// Retorna dados do convidado (e-mail mascarado quando pré-cadastrado)
// ══════════════════════════════════════════════════════════════════════════════
router.post("/:token/validar", async (req, res) => {
  const db = req.db;
  const tokenHash = sha256(req.params.token);
  try {
    await garantirSchema(db);
    const [rows] = await db.query(`
      SELECT c.id AS convite_id, c.usuario_id, c.expira_em, c.usado_em,
             u.nome, u.email, u.perfil, u.escola_id, u.regional_id, u.cargo_regional, u.escritorio_id, u.desligado_em,
             COALESCE(ec.nome_exibicao, r.apelido, r.nome, e.nome) AS escola_nome,
             CASE
               WHEN u.perfil = 'contador' THEN 'Contador(a) Responsável • Prestação de Contas (PDAF)'
               WHEN u.perfil = 'servidor_regional' THEN 'Servidor(a) UNIAG • Prestação de Contas'
               WHEN u.perfil IN ('chefe_regional', 'coordenador_regional') THEN
                 CASE COALESCE(u.cargo_regional, 'coordenador_regional')
                   WHEN 'chefe_unieb'   THEN 'Chefe de Educação Básica (UNIEB)'
                   WHEN 'chefe_uniplat' THEN 'Chefe de Planejamento e Tecnologia (UNIPLAT)'
                   WHEN 'chefe_unigep'  THEN 'Chefe de Gestão de Pessoas (UNIGEP)'
                   WHEN 'chefe_uniae'   THEN 'Chefe de Infraestrutura e Apoio (UNIAE)'
                   WHEN 'chefe_uniag'   THEN 'Chefe de Administração Geral (UNIAG)'
                   ELSE 'Gestor(a) Regional'
                 END
               WHEN u.perfil IN ('militar', 'diretor_disciplinar', 'comandante') THEN 'Comandante (Disciplinar)'
               WHEN u.perfil = 'diretor' AND e.tipo LIKE '%CCMDF%' THEN 'Diretor Pedagógico'
               ELSE 'Diretor'
             END AS papel_label
      FROM usuarios_convites c
      JOIN usuarios u ON u.id = c.usuario_id
      LEFT JOIN escolas e ON e.id = u.escola_id
      LEFT JOIN regionais r ON r.id = u.regional_id
      LEFT JOIN escritorios_contabeis ec ON ec.id = u.escritorio_id
      WHERE c.token_hash = ? LIMIT 1
    `, [tokenHash]);

    if (!rows.length) return res.status(404).json({ ok: false, message: "Convite inválido ou não encontrado." });
    const c = rows[0];
    if (c.desligado_em) return res.status(410).json({ ok: false, message: "Este cadastro foi encerrado pelo administrador." });
    if (c.usado_em) return res.status(409).json({ ok: false, message: "Este convite já foi utilizado. Faça login normalmente." });
    if (new Date(c.expira_em) < new Date()) return res.status(410).json({ ok: false, message: "Convite expirado. Solicite um novo código ao administrador." });

    const emailVinculado = Boolean(c.email && String(c.email).includes("@"));

    return res.json({
      ok: true,
      usuario: {
        nome: c.nome,
        email: emailVinculado ? "" : (c.email || ""),
        email_vinculado: emailVinculado,
        email_mascarado: emailVinculado ? mascararEmail(c.email) : "",
        perfil: c.perfil,
        papel_label: c.papel_label,
        escola_nome: c.escola_nome,
      },
    });
  } catch (err) {
    console.error("[CONVITES-PUBLIC][VALIDAR]", err);
    return res.status(500).json({ ok: false, message: "Erro ao validar convite." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2) ENVIAR CÓDIGO OTP
// POST /api/convites-ativacao/:token/enviar-codigo
// body: { email }  → ignorado quando o e-mail já foi pré-cadastrado pelo CEO
// ══════════════════════════════════════════════════════════════════════════════
router.post("/:token/enviar-codigo", async (req, res) => {
  const db = req.db;
  try {
    await garantirSchema(db);
    const { convite, erro } = await carregarConviteValido(db, req.params.token);
    if (erro) return res.status(erro.status).json({ ok: false, message: erro.message });

    const emailCadastrado = String(convite.email || "").trim().toLowerCase();
    const emailDestino = emailCadastrado.includes("@")
      ? emailCadastrado
      : String(req.body?.email || "").trim().toLowerCase();

    if (!emailDestino || !emailDestino.includes("@")) {
      return res.status(400).json({ ok: false, message: "E-mail inválido." });
    }

    // Anti-abuso: no máximo 1 código por minuto
    const [[recente]] = await db.query(
      "SELECT id FROM otp_codes WHERE usuario_id = ? AND expira_em > DATE_ADD(NOW(), INTERVAL 4 MINUTE) LIMIT 1",
      [convite.usuario_id]
    );
    if (recente) {
      return res.status(429).json({ ok: false, message: "Aguarde 1 minuto antes de solicitar um novo código." });
    }

    const codigo = String(randomInt(100000, 999999));

    await db.query("DELETE FROM otp_codes WHERE usuario_id = ?", [convite.usuario_id]);
    await db.query(
      "INSERT INTO otp_codes (usuario_id, email, codigo, expira_em, tentativas) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), 0)",
      [convite.usuario_id, emailDestino, codigo]
    );

    try {
      await enviarCodigoEmail(emailDestino, codigo);
    } catch (smtpErr) {
      console.error("[CONVITES-PUBLIC][ENVIAR OTP] SMTP falhou:", smtpErr.message);
      if (process.env.NODE_ENV === "development") {
        return res.json({ ok: true, message: `Código enviado (dev): ${codigo}`, _dev_codigo: codigo });
      }
      return res.status(500).json({ ok: false, message: "Erro ao enviar e-mail. Contate o administrador." });
    }

    return res.json({
      ok: true,
      email_mascarado: mascararEmail(emailDestino),
      message: `Código de verificação enviado para ${mascararEmail(emailDestino)}.`,
    });
  } catch (err) {
    console.error("[CONVITES-PUBLIC][ENVIAR CÓDIGO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao enviar código." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2.5) PRÉ-VALIDAR CÓDIGO OTP (ANTES DE AVANÇAR PARA CRIAÇÃO DE SENHA)
// POST /api/convites-ativacao/:token/verificar-codigo
// body: { codigo, email? }
// Confirma o código imediatamente na Etapa 3 e renova janela de 10 min p/ criar senha
// ══════════════════════════════════════════════════════════════════════════════
router.post("/:token/verificar-codigo", async (req, res) => {
  const db = req.db;
  const codigoLimpo = String(req.body?.codigo || "").replace(/\D/g, "").trim();
  if (codigoLimpo.length !== 6) {
    return res.status(400).json({ ok: false, message: "Digite os 6 dígitos do código de verificação." });
  }

  try {
    await garantirSchema(db);
    const { convite, erro } = await carregarConviteValido(db, req.params.token);
    if (erro) return res.status(erro.status).json({ ok: false, message: erro.message });

    const emailCadastrado = String(convite.email || "").trim().toLowerCase();
    const emailFinal = emailCadastrado.includes("@")
      ? emailCadastrado
      : String(req.body?.email || "").trim().toLowerCase();

    if (!emailFinal || !emailFinal.includes("@")) {
      return res.status(400).json({ ok: false, message: "E-mail inválido." });
    }

    const [otpRows] = await db.query(
      `SELECT id, codigo, tentativas, (expira_em < NOW()) AS expirado_db
         FROM otp_codes
        WHERE usuario_id = ? AND email = ?
        ORDER BY id DESC LIMIT 1`,
      [convite.usuario_id, emailFinal]
    );
    if (!otpRows.length) {
      return res.status(400).json({
        ok: false,
        message: "Código de verificação não encontrado. Clique em Reenviar código.",
      });
    }
    const otp = otpRows[0];

    if (Number(otp.expirado_db) === 1) {
      await db.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);
      return res.status(410).json({ ok: false, message: "Código expirado. Clique em Reenviar código." });
    }

    if (!compararSeguro(String(otp.codigo).trim(), codigoLimpo)) {
      const tentativas = Number(otp.tentativas || 0) + 1;
      if (tentativas >= MAX_TENTATIVAS_OTP) {
        await db.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);
        return res.status(429).json({
          ok: false,
          codigo_destruido: true,
          message: "Número máximo de tentativas atingido. Solicite um novo código.",
        });
      }
      await db.query("UPDATE otp_codes SET tentativas = ? WHERE id = ?", [tentativas, otp.id]);
      return res.status(400).json({
        ok: false,
        message: `Código incorreto. Confira o último e-mail recebido (restam ${MAX_TENTATIVAS_OTP - tentativas} tentativa(s)).`,
      });
    }

    // Código válido: estende validade por 10 minutos para o usuário definir a senha com tranquilidade
    await db.query(
      "UPDATE otp_codes SET expira_em = DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE id = ?",
      [otp.id]
    );

    return res.json({
      ok: true,
      email_mascarado: mascararEmail(emailFinal),
      message: "Código verificado com sucesso!",
    });
  } catch (err) {
    console.error("[CONVITES-PUBLIC][VERIFICAR CÓDIGO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao verificar código." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3) ATIVAR CONTA COM OTP
// POST /api/convites-ativacao/:token/ativar
// body: { codigo, email?, senha }
// ══════════════════════════════════════════════════════════════════════════════
router.post("/:token/ativar", async (req, res) => {
  const db = req.db;
  const { codigo, email, senha } = req.body || {};

  if (!senha || senha.length < 6) return res.status(400).json({ ok: false, message: "Senha inválida (mínimo 6 caracteres)." });
  if (!codigo) return res.status(400).json({ ok: false, message: "Código de verificação é obrigatório." });

  let conn = null;
  try {
    await garantirSchema(db);
    const { convite, erro } = await carregarConviteValido(db, req.params.token);
    if (erro) return res.status(erro.status).json({ ok: false, message: erro.message });

    const emailCadastrado = String(convite.email || "").trim().toLowerCase();
    const emailFinal = emailCadastrado.includes("@")
      ? emailCadastrado
      : String(email || "").trim().toLowerCase();
    if (!emailFinal || !emailFinal.includes("@")) {
      return res.status(400).json({ ok: false, message: "E-mail é obrigatório." });
    }

    // Valida OTP com limite de tentativas (comparando expiração no relógio oficial do MySQL)
    const codigoAtivarLimpo = String(codigo || "").replace(/\D/g, "").trim();
    const [otpRows] = await db.query(
      `SELECT id, codigo, tentativas, (expira_em < NOW()) AS expirado_db
         FROM otp_codes
        WHERE usuario_id = ? AND email = ?
        ORDER BY id DESC LIMIT 1`,
      [convite.usuario_id, emailFinal]
    );
    if (!otpRows.length) return res.status(400).json({ ok: false, message: "Código de verificação não encontrado. Envie um novo código." });
    const otp = otpRows[0];

    if (Number(otp.expirado_db) === 1) {
      await db.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);
      return res.status(410).json({ ok: false, message: "Código expirado. Envie um novo." });
    }

    if (!compararSeguro(String(otp.codigo).trim(), codigoAtivarLimpo)) {
      const tentativas = Number(otp.tentativas || 0) + 1;
      if (tentativas >= MAX_TENTATIVAS_OTP) {
        await db.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);
        return res.status(429).json({
          ok: false,
          message: "Número máximo de tentativas atingido. Solicite um novo código.",
        });
      }
      await db.query("UPDATE otp_codes SET tentativas = ? WHERE id = ?", [tentativas, otp.id]);
      return res.status(400).json({
        ok: false,
        message: `Código incorreto. Restam ${MAX_TENTATIVAS_OTP - tentativas} tentativa(s).`,
      });
    }

    // Ativa conta em transação real (mesma conexão)
    const senhaHash = await bcrypt.hash(senha, 10);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;

    await conn.query("START TRANSACTION");
    await conn.query(
      "UPDATE usuarios SET senha_hash = ?, email = ?, ativo = 1 WHERE id = ? AND desligado_em IS NULL",
      [senhaHash, emailFinal, convite.usuario_id]
    );
    await conn.query("UPDATE usuarios_convites SET usado_em = NOW() WHERE id = ?", [convite.convite_id]);
    await conn.query("DELETE FROM otp_codes WHERE usuario_id = ?", [convite.usuario_id]);
    await conn.query("COMMIT");

    return res.json({ ok: true, message: "Conta ativada com sucesso! Faça login com seu e-mail e senha." });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[CONVITES-PUBLIC][ATIVAR]", err);
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ ok: false, message: "Este e-mail já está em uso por outra conta." });
    }
    return res.status(500).json({ ok: false, message: "Erro ao ativar convite." });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

export default router;
