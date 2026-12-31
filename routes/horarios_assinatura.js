// routes/horarios_assinatura.js
// ============================================================================
// EDUCA.MELHOR — Módulo Isolado EDUCA HORÁRIOS (Auto-Cadastro, Setup BNCC & Billing Asaas)
// 1. publicHorariosSignupRouter (/api/horarios-public):
//    - GET  /planos
//    - POST /solicitar-cadastro (OTP 6 dígitos por e-mail, hash SHA-256)
//    - POST /confirmar-cadastro (timingSafeEqual, máx. 5 tentativas, cria Escola + Diretor + Trial)
// 2. horariosAssinaturaRouter (/api/horarios-assinatura — autenticarToken + verificarEscola):
//    - GET  /status
//    - POST /checkout (Anuidade por Faixa de Turmas via Asaas PIX + Boleto FEBRABAN + Cartão)
//    - POST /faturas/:id/verificar-pagamento (Verificação Zero-Trust ao vivo na API Asaas)
//    - POST /setup-rapido-bncc (Criação expressa de Etapas, Disciplinas BNCC, Turmas, Cargas e Professores)
// ============================================================================

import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import pool from "../db.js";
import asaasEducaService from "../services/asaasEducaService.js";
import { enviarEmail, isMailerConfigurado } from "../services/mailer.js";
import { getPermissoesPorPerfil } from "./rbacMatrix.js";
import {
  ensureEscolaHorariosSchema,
  obterTabelaPlanosHorarios,
  enquadrarPlanoPorTurmas,
  aplicarTemplateModulosHorariosStandalone,
  obterContextoGovernancaEscola,
  liquidarFaturaHorariosAtomica,
  invalidarCacheEscolaHorarios,
  validarCpfOuCnpjReal,
  auditarAntiAbusoTrialHorarios,
  registrarFingerprintTrialHorarios,
  registrarSessaoUnicaHorarios,
  validarLimiteTurmasStandalone,
  extrairIpClienteESubnet,
  registrarEventoFunilHorarios,
  notificarNovoTrialHorarios,
  notificarCheckoutEmitidoHorarios,
  MODULOS_SUITE_HORARIOS_STANDALONE,
  validarNomeInstitucionalLicenca,
  validarCodigoInepReal,
  verificarOuAutorizarDispositivoHorarios,
  solicitarOtpDispositivoHorarios,
  confirmarOtpDispositivoHorarios,
  autorizarESelarExportacaoHorarios,
  avaliarMutacaoDnaEstruturalHorarios,
  solicitarReestruturacaoDnaHorarios,
  obterResumoProtecaoLicencaHorarios,
} from "../services/escolaHorariosSchemaService.js";
import { inferirCodigoCanonicoDisciplina, inferirSerieOrdem } from "../services/onda1Fundacao2027Service.js";

export const publicHorariosSignupRouter = express.Router();
export const horariosAssinaturaRouter = express.Router();

function getJwtSecret() {
  return process.env.JWT_SECRET || "segredo_jwt_educamelhor";
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str || ""), "utf8").digest("hex");
}

function compararHexTempoConstante(aHex, bHex) {
  const a = Buffer.from(String(aHex || ""), "utf8");
  const b = Buffer.from(String(bHex || ""), "utf8");
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Rate limiter leve por IP para rotas públicas de cadastro (25 req / 10 min)
const signupBucket = new Map();
function rateLimitPublicSignup(req, res, next) {
  const ip = String(req.ip || req.headers["x-forwarded-for"] || "unknown");
  const now = Date.now();
  const entry = signupBucket.get(ip) || { count: 0, resetAt: now + 600_000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 600_000;
  }
  entry.count += 1;
  signupBucket.set(ip, entry);
  if (entry.count > 25) {
    return res.status(429).json({
      ok: false,
      message: "Muitas tentativas em curto intervalo. Aguarde alguns minutos e tente novamente.",
    });
  }
  return next();
}

// ══════════════════════════════════════════════════════════════════════════════
// ROTAS PÚBLICAS — VITRINE & AUTO-CADASTRO SELF-SERVICE DA ESCOLA
// ══════════════════════════════════════════════════════════════════════════════

publicHorariosSignupRouter.get("/planos", async (_req, res) => {
  try {
    const precificacao = await obterTabelaPlanosHorarios(pool);
    return res.json({ ok: true, precificacao });
  } catch (err) {
    console.error("[HORARIOS_PUBLIC][PLANOS] Erro:", err?.message);
    return res.status(500).json({ ok: false, message: "Erro ao carregar planos do Educa Horários." });
  }
});

const EVENTOS_FUNIL_PERMITIDOS = new Set([
  "VIEW_LANDING",
  "CLICK_CTA_CADASTRO",
  "CLICK_WHATSAPP",
  "CLICK_VIDEO_DEMO",
]);

publicHorariosSignupRouter.post("/evento-funil", rateLimitPublicSignup, async (req, res) => {
  try {
    const eventoRaw = String(req.body?.evento || "").trim().toUpperCase();
    if (!EVENTOS_FUNIL_PERMITIDOS.has(eventoRaw)) {
      return res.status(400).json({ ok: false });
    }
    const { ip } = extrairIpClienteESubnet(req);
    const origemCanal = String(req.body?.origem_canal || "").trim().slice(0, 80) || null;
    const detalhe = String(req.body?.detalhe || "").trim().slice(0, 180) || null;
    const userAgent = String(req.headers?.["user-agent"] || "").slice(0, 250);

    await registrarEventoFunilHorarios(pool, {
      evento: eventoRaw,
      origemCanal,
      userAgent,
      detalhe,
      ip,
    });
    return res.json({ ok: true });
  } catch {
    return res.json({ ok: true });
  }
});

publicHorariosSignupRouter.post("/solicitar-cadastro", rateLimitPublicSignup, async (req, res) => {
  try {
    await ensureEscolaHorariosSchema(pool);

    const body = req.body || {};
    const nomeEscola = String(body.nome_escola || "").trim();
    const apelidoEscola = String(body.apelido_escola || nomeEscola).trim().slice(0, 120);
    const origem = String(body.origem || "particular").toLowerCase().trim() === "publica" ? "publica" : "particular";
    const cpfCnpj = String(body.cpf_cnpj || "").replace(/\D/g, "");
    const cidade = String(body.cidade || "").trim().slice(0, 100);
    const estado = String(body.estado || "").trim().toUpperCase().slice(0, 2);
    const nomeDiretor = String(body.nome_diretor || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const telefone = String(body.telefone || "").replace(/\D/g, "").slice(0, 20);
    const senha = String(body.senha || "");
    const deviceFp = String(body.device_fp || "").trim().slice(0, 160);
    const { ip: ipOrigem, subnet: ipSubnet } = extrairIpClienteESubnet(req);
    const userAgent = String(req.headers?.["user-agent"] || "").slice(0, 250);

    if (!nomeEscola || nomeEscola.length < 3) {
      return res.status(400).json({ ok: false, message: "Informe o nome completo da escola." });
    }
    if (!cpfCnpj || !validarCpfOuCnpjReal(cpfCnpj)) {
      return res.status(400).json({
        ok: false,
        message: "Informe um CNPJ válido da instituição (14 dígitos) ou CPF válido do responsável (11 dígitos).",
      });
    }
    if (!cidade || estado.length !== 2) {
      return res.status(400).json({ ok: false, message: "Informe a cidade e a UF (2 letras) da escola." });
    }
    if (!nomeDiretor || nomeDiretor.length < 3) {
      return res.status(400).json({ ok: false, message: "Informe o nome do Diretor(a) ou Coordenador(a) responsável." });
    }
    if (telefone.length < 10) {
      return res.status(400).json({
        ok: false,
        message: "Informe um telefone ou WhatsApp válido com DDD (mínimo 10 dígitos).",
      });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, message: "Informe um e-mail institucional ou corporativo válido." });
    }
    if (senha.length < 6 || !/[A-Za-z]/.test(senha) || !/\d/.test(senha)) {
      return res.status(400).json({
        ok: false,
        message: "A senha deve ter pelo menos 6 caracteres contendo letras e números.",
      });
    }

    const [[jaExisteEmail]] = await pool.query(
      "SELECT id FROM usuarios WHERE LOWER(TRIM(email)) = ? AND ativo = 1 LIMIT 1",
      [email]
    );
    if (jaExisteEmail) {
      return res.status(409).json({
        ok: false,
        message: "Este e-mail já possui conta ativa no sistema. Acesse a tela de Login para entrar.",
      });
    }

    if (cpfCnpj.length === 14) {
      const [[jaExisteCnpj]] = await pool.query(
        "SELECT id, nome FROM escolas WHERE REPLACE(REPLACE(REPLACE(cnpj, '.', ''), '/', ''), '-', '') = ? LIMIT 1",
        [cpfCnpj]
      );
      if (jaExisteCnpj) {
        return res.status(409).json({
          ok: false,
          message: `Já existe uma instituição cadastrada com este CNPJ (${jaExisteCnpj.nome}). Faça login ou contate o suporte.`,
        });
      }
    }

    // Blindagem Anti-Abuso Multi-Camada (CPF/CNPJ, E-mail Canônico/Descartável, WhatsApp, Device Fingerprint, Escola e Rede/IP)
    const antiAbuso = await auditarAntiAbusoTrialHorarios(pool, {
      email,
      cpfCnpj,
      telefone,
      nomeEscola,
      cidade,
      estado,
      deviceFp,
      ipOrigem,
      ipSubnet,
    });
    if (!antiAbuso.permitido) {
      return res.status(403).json({
        ok: false,
        code: antiAbuso.codigo,
        message: antiAbuso.motivo,
      });
    }

    const codigo = String(crypto.randomInt(100000, 999999));
    const codigoHash = sha256Hex(codigo);
    const senhaHash = await bcrypt.hash(senha, 10);

    const payloadCadastro = JSON.stringify({
      nome_escola: nomeEscola,
      apelido_escola: apelidoEscola,
      origem,
      cpf_cnpj: cpfCnpj,
      cidade,
      estado,
      nome_diretor: nomeDiretor,
      email,
      telefone,
      senha_hash: senhaHash,
      device_fp: deviceFp,
      ip_origem: ipOrigem,
      ip_subnet: ipSubnet,
      user_agent: userAgent,
    });

    await pool.query("DELETE FROM horarios_signup_otps WHERE email = ?", [email]);
    await pool.query(
      `INSERT INTO horarios_signup_otps (email, codigo_hash, payload_json, tentativas, expira_em)
       VALUES (?, ?, ?, 0, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [email, codigoHash, payloadCadastro]
    );

    const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
    if (!isProd) {
      console.log(`[HORARIOS_SIGNUP][DEV] Código para ${email}: ${codigo}`);
    }

    if (isMailerConfigurado()) {
      try {
        await enviarEmail({
          to: email,
          subject: "Código de Verificação — Educa Horários",
          text: `Olá, ${nomeDiretor}!\n\nSeu código para ativar o ambiente de horários da instituição ${nomeEscola} é: ${codigo}\n\nVálido por 10 minutos.`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
              <h2 style="color: #1e3a8a; margin-top: 0;">Educa Horários — Verificação de Conta</h2>
              <p>Olá, <strong>${nomeDiretor}</strong>!</p>
              <p>Utilize o código de 6 dígitos abaixo para liberar o ambiente da instituição <strong>${nomeEscola}</strong>:</p>
              <div style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; padding: 16px; background: #eff6ff; color: #1d4ed8; border-radius: 12px; margin: 20px 0;">
                ${codigo}
              </div>
              <p style="font-size: 12px; color: #64748b;">Este código expira em 10 minutos.</p>
            </div>
          `,
        });
      } catch (mailErr) {
        console.error("[HORARIOS_SIGNUP] Falha ao enviar e-mail OTP:", mailErr?.message);
        if (isProd) {
          return res.status(502).json({
            ok: false,
            message: "Não foi possível enviar o e-mail de verificação no momento. Verifique o endereço digitado.",
          });
        }
      }
    } else if (isProd) {
      console.error("[HORARIOS_SIGNUP] Serviço SMTP ausente em produção (SMTP_HOST/SMTP_USER).");
      return res.status(502).json({
        ok: false,
        message: "Serviço de envio de e-mail temporariamente indisponível. Tente novamente em instantes.",
      });
    }

    registrarEventoFunilHorarios(pool, {
      evento: "SOLICITOU_OTP",
      origemCanal: origem,
      userAgent,
      detalhe: `${nomeEscola} (${cidade}/${estado})`,
      ip: ipOrigem,
    }).catch(() => {});

    return res.json({
      ok: true,
      email,
      message: "Enviamos um código de 6 dígitos para o seu e-mail.",
    });
  } catch (err) {
    console.error("[HORARIOS_PUBLIC][SOLICITAR_CADASTRO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro interno ao iniciar cadastro." });
  }
});

publicHorariosSignupRouter.post("/confirmar-cadastro", rateLimitPublicSignup, async (req, res) => {
  try {
    await ensureEscolaHorariosSchema(pool);
    const email = String(req.body?.email || "").trim().toLowerCase();
    const codigo = String(req.body?.codigo || "").trim();

    if (!email || codigo.length !== 6) {
      return res.status(400).json({ ok: false, message: "Informe o e-mail e o código de 6 dígitos." });
    }

    const [[otpRow]] = await pool.query(
      `SELECT id, codigo_hash, payload_json, tentativas
         FROM horarios_signup_otps
        WHERE email = ? AND expira_em > NOW()
        ORDER BY id DESC
        LIMIT 1`,
      [email]
    );

    if (!otpRow) {
      return res.status(400).json({ ok: false, message: "Código inválido ou expirado. Solicite um novo código." });
    }

    if (Number(otpRow.tentativas) >= 5) {
      await pool.query("DELETE FROM horarios_signup_otps WHERE email = ?", [email]);
      return res.status(429).json({
        ok: false,
        message: "Código destruído após 5 tentativas incorretas. Reinicie o cadastro.",
      });
    }

    const hashRecebido = sha256Hex(codigo);
    if (!compararHexTempoConstante(hashRecebido, otpRow.codigo_hash)) {
      const prox = Number(otpRow.tentativas) + 1;
      if (prox >= 5) {
        await pool.query("DELETE FROM horarios_signup_otps WHERE email = ?", [email]);
        return res.status(429).json({
          ok: false,
          message: "Código invalidado após 5 falhas consecutivas. Reinicie o cadastro.",
        });
      }
      await pool.query("UPDATE horarios_signup_otps SET tentativas = ? WHERE id = ?", [prox, otpRow.id]);
      return res.status(400).json({ ok: false, message: "Código incorreto." });
    }

    const dados = JSON.parse(otpRow.payload_json);
    const { ip: ipConfirm, subnet: subnetConfirm } = extrairIpClienteESubnet(req);
    const deviceFpFinal = String(req.body?.device_fp || dados.device_fp || "").trim().slice(0, 160);
    const ipFinal = dados.ip_origem || ipConfirm;
    const subnetFinal = dados.ip_subnet || subnetConfirm;

    // Revalidação atômica anti-corrida antes de abrir a transação
    const checkConfirm = await auditarAntiAbusoTrialHorarios(pool, {
      email: dados.email,
      cpfCnpj: dados.cpf_cnpj,
      telefone: dados.telefone,
      nomeEscola: dados.nome_escola,
      cidade: dados.cidade,
      estado: dados.estado,
      deviceFp: deviceFpFinal,
      ipOrigem: ipFinal,
      ipSubnet: subnetFinal,
    });
    if (!checkConfirm.permitido) {
      await pool.query("DELETE FROM horarios_signup_otps WHERE email = ?", [email]);
      return res.status(403).json({
        ok: false,
        code: checkConfirm.codigo,
        message: checkConfirm.motivo,
      });
    }

    const conn = await pool.getConnection();
    let escolaId = 0;
    let usuarioId = 0;

    try {
      await conn.beginTransaction();

      const tipoRede = dados.origem === "particular" ? "PRIVADA" : "PUBLICA_ESTADUAL";
      const [insEscola] = await conn.query(
        `INSERT INTO escolas
          (nome, apelido, cnpj, cidade, estado, origem, status)
         VALUES (?, ?, ?, ?, ?, ?, 'ativa')`,
        [
          dados.nome_escola,
          dados.apelido_escola || dados.nome_escola,
          dados.cpf_cnpj.length === 14 ? dados.cpf_cnpj : null,
          dados.cidade,
          dados.estado,
          dados.origem,
        ]
      );
      escolaId = insEscola.insertId;

      await conn.query(
        `INSERT INTO escolas_modo_contratacao (escola_id, modo_contratacao, tipo_rede)
         VALUES (?, 'HORARIOS_STANDALONE', ?)
         ON DUPLICATE KEY UPDATE modo_contratacao = VALUES(modo_contratacao), tipo_rede = VALUES(tipo_rede)`,
        [escolaId, tipoRede]
      );
      try {
        await conn.query(
          "UPDATE escolas SET modo_contratacao = 'HORARIOS_STANDALONE', tipo_rede = ? WHERE id = ?",
          [tipoRede, escolaId]
        );
      } catch {
        // schema legado `escolas` sem colunas opcionais: tabela `escolas_modo_contratacao` já governa
      }

      const cpfUsuario =
        dados.cpf_cnpj.length === 11
          ? dados.cpf_cnpj
          : `PJ${String(escolaId).padStart(9, "0")}`;

      const [insUser] = await conn.query(
        `INSERT INTO usuarios
          (cpf, nome, email, celular, perfil, escola_id, senha_hash, ativo)
         VALUES (?, ?, ?, ?, 'diretor', ?, ?, 1)`,
        [
          cpfUsuario,
          dados.nome_diretor,
          dados.email,
          dados.telefone || null,
          escolaId,
          dados.senha_hash,
        ]
      );
      usuarioId = insUser.insertId;

      await conn.query(
        `INSERT INTO assinaturas_escola_saas
          (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, trial_expira_em)
         VALUES (?, 'FAIXA_P', 12, 590.00, 'TRIAL', 'TRIAL_AUTO', DATE_ADD(NOW(), INTERVAL 7 DAY))`,
        [escolaId]
      );

      await registrarFingerprintTrialHorarios(conn, {
        escolaId,
        usuarioId,
        email: dados.email,
        cpfCnpj: dados.cpf_cnpj,
        telefone: dados.telefone,
        nomeEscola: dados.nome_escola,
        cidade: dados.cidade,
        estado: dados.estado,
        deviceFp: deviceFpFinal,
        ipOrigem: ipFinal,
        ipSubnet: subnetFinal,
        userAgent: dados.user_agent || req.headers?.["user-agent"] || "",
      });

      await aplicarTemplateModulosHorariosStandalone(conn, escolaId);
      await conn.query("DELETE FROM horarios_signup_otps WHERE email = ?", [email]);

      await conn.commit();
    } catch (txErr) {
      try {
        await conn.rollback();
      } catch {}
      throw txErr;
    } finally {
      conn.release();
    }

    const horariosJti = crypto.randomBytes(16).toString("hex");
    await registrarSessaoUnicaHorarios(pool, {
      usuarioId,
      escolaId,
      sessionJti: horariosJti,
      deviceFp: deviceFpFinal,
      ipOrigem: ipFinal,
    });

    const permissoes = getPermissoesPorPerfil("diretor") || [];
    const modulosAtivos = ["secretaria.horarios_suite", ...MODULOS_SUITE_HORARIOS_STANDALONE];

    const token = jwt.sign(
      {
        scope: "escola",
        usuario_id: usuarioId,
        usuarioId,
        escola_id: escolaId,
        escola_origem: dados.origem,
        nome_escola: dados.apelido_escola || dados.nome_escola,
        perfil: "diretor",
        perfis: ["diretor"],
        permissoes,
        horarios_jti: horariosJti,
      },
      getJwtSecret(),
      { expiresIn: "8h" }
    );

    notificarNovoTrialHorarios(pool, {
      escolaId,
      nomeEscola: dados.nome_escola,
      origem: dados.origem,
      cidade: dados.cidade,
      estado: dados.estado,
      nomeDiretor: dados.nome_diretor,
      emailDiretor: dados.email,
      telefoneDiretor: dados.telefone,
    }).catch(() => {});

    return res.status(201).json({
      ok: true,
      token,
      usuario_id: usuarioId,
      nome: dados.nome_diretor,
      escola_id: escolaId,
      nome_escola: dados.apelido_escola || dados.nome_escola,
      escola_origem: dados.origem,
      modo_contratacao: "HORARIOS_STANDALONE",
      tipo_rede: dados.origem === "particular" ? "PRIVADA" : "PUBLICA_ESTADUAL",
      perfil: "diretor",
      perfis: ["diretor"],
      permissoes,
      modulos_ativos: modulosAtivos,
    });
  } catch (err) {
    console.error("[HORARIOS_PUBLIC][CONFIRMAR_CADASTRO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao concluir criação da conta escolar." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// ROTAS AUTENTICADAS DA ESCOLA — ASSINATURA ASAAS & SETUP RÁPIDO BNCC
// ══════════════════════════════════════════════════════════════════════════════

const PERFIS_GESTAO_ASSINATURA = new Set([
  "diretor",
  "vice_diretor",
  "coordenacao",
  "coordenador",
  "secretaria",
  "secretario",
]);

function exigirGestaoEscolar(req, res, next) {
  const perf = String(req.user?.perfil || "").toLowerCase().trim();
  if (!PERFIS_GESTAO_ASSINATURA.has(perf)) {
    return res.status(403).json({
      ok: false,
      message: "Apenas a Direção, Coordenação ou Secretaria podem gerenciar a assinatura e a estrutura base.",
    });
  }
  return next();
}

horariosAssinaturaRouter.get("/status", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  try {
    await ensureEscolaHorariosSchema(pool);
    const [ctx, precificacao, [[escolaRow]], [[turmasCnt]], [[assRow]], [faturasRows], protecaoLicenca] = await Promise.all([
      obterContextoGovernancaEscola(pool, escolaId),
      obterTabelaPlanosHorarios(pool),
      pool.query(
        `SELECT e.id, e.nome, e.apelido, e.cnpj, e.codigo_inep, e.cidade, e.estado, e.origem,
                COALESCE(emc.modo_contratacao, 'HORARIOS_STANDALONE') AS modo_contratacao,
                emc.tipo_rede
           FROM escolas e
           LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
          WHERE e.id = ?
          LIMIT 1`,
        [escolaId]
      ),
      pool.query(
        "SELECT COUNT(*) AS total FROM turmas WHERE escola_id = ? AND CAST(ano AS UNSIGNED) >= YEAR(CURDATE()) - 1",
        [escolaId]
      ),
      pool.query(
        `SELECT id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao,
                cortesia_ceo, DATE_FORMAT(cortesia_ate, '%Y-%m-%d') AS cortesia_ate, cortesia_motivo,
                identidade_institucional_travada, nome_oficial_licenciado, cnpj_licenciado, codigo_inep_licenciado,
                desconto_percentual_custom,
                DATE_FORMAT(cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
                DATE_FORMAT(cobertura_fim, '%Y-%m-%d') AS cobertura_fim
           FROM assinaturas_escola_saas
          WHERE escola_id = ?
          LIMIT 1`,
        [escolaId]
      ),
      pool.query(
        `SELECT id, plano_codigo, nome_plano, qtd_turmas_momento, limite_turmas,
                sacado_nome, nome_escola_licenciada, sacado_cpf_cnpj, codigo_inep_licenciado,
                valor_ancora, valor_desconto, valor_total,
                DATE_FORMAT(cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
                DATE_FORMAT(cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
                DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
                DATE_FORMAT(data_pagamento, '%d/%m/%Y %H:%i') AS pago_em,
                status, gateway_provider, gateway_charge_id, invoice_url, boleto_url,
                boleto_linha_digitavel, pix_qrcode_base64, pix_copia_cola
           FROM faturas_escola_saas
          WHERE escola_id = ?
          ORDER BY id DESC
          LIMIT 20`,
        [escolaId]
      ),
      obterResumoProtecaoLicencaHorarios(pool, escolaId),
    ]);

    const qtdTurmas = Number(turmasCnt?.total || 0);
    const planoRecomendado = enquadrarPlanoPorTurmas(precificacao.planos, qtdTurmas);

    return res.json({
      ok: true,
      escola: escolaRow || null,
      diretor_email: req.user?.email || null,
      qtd_turmas_ativas: qtdTurmas,
      modo_contratacao: ctx?.modo_contratacao || "ERP_COMPLETO",
      status_assinatura: ctx?.status_assinatura || "TRIAL",
      liberado_publicar_exportar: Boolean(ctx?.liberadoPublicarExportar),
      somente_leitura: Boolean(ctx?.somenteLeitura),
      trial_expirado: Boolean(ctx?.trialExpirado),
      trial_expira_em: ctx?.trial_expira_em || null,
      tem_cortesia: Boolean(ctx?.temCortesia),
      assinatura: assRow || null,
      protecao_licenca: protecaoLicenca,
      plano_recomendado: planoRecomendado,
      precificacao,
      faturas: faturasRows || [],
    });
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][STATUS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao consultar status da assinatura." });
  }
});

horariosAssinaturaRouter.post("/checkout", exigirGestaoEscolar, async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  try {
    await ensureEscolaHorariosSchema(pool);
    const body = req.body || {};

    const [[escolaRow]] = await pool.query(
      "SELECT id, nome, apelido, cnpj, codigo_inep, origem FROM escolas WHERE id = ? LIMIT 1",
      [escolaId]
    );
    if (!escolaRow) {
      return res.status(404).json({ ok: false, message: "Escola não localizada." });
    }

    const [[turmasCnt]] = await pool.query(
      "SELECT COUNT(*) AS total FROM turmas WHERE escola_id = ? AND CAST(ano AS UNSIGNED) >= YEAR(CURDATE())",
      [escolaId]
    );
    const qtdTurmas = Number(turmasCnt?.total || 0);

    const precificacao = await obterTabelaPlanosHorarios(pool);
    const planoMinimo = enquadrarPlanoPorTurmas(precificacao.planos, qtdTurmas);
    const planoSolicitado =
      precificacao.planos.find((p) => p.codigo === String(body.plano_codigo || "").trim()) ||
      planoMinimo;

    if (qtdTurmas > planoSolicitado.max_turmas) {
      return res.status(400).json({
        ok: false,
        message: `Sua escola possui ${qtdTurmas} turmas cadastradas. Selecione no mínimo o ${planoMinimo.nome_plano} (até ${planoMinimo.max_turmas} turmas).`,
      });
    }

    const [[assAtual]] = await pool.query(
      `SELECT id, asaas_customer_id, desconto_percentual_custom,
              identidade_institucional_travada, nome_oficial_licenciado, cnpj_licenciado, codigo_inep_licenciado
         FROM assinaturas_escola_saas
        WHERE escola_id = ?
        LIMIT 1`,
      [escolaId]
    );

    const jaIdentidadeTravada = Boolean(Number(assAtual?.identidade_institucional_travada));

    const nomeEscolaCandidato = jaIdentidadeTravada && assAtual?.nome_oficial_licenciado
      ? assAtual.nome_oficial_licenciado
      : String(body.nome_oficial_escola || escolaRow.nome || body.sacado_nome || "").trim();

    const validNomeInst = validarNomeInstitucionalLicenca(nomeEscolaCandidato);
    if (!validNomeInst.valido) {
      return res.status(400).json({
        ok: false,
        code: "NOME_INSTITUCIONAL_GENERICO",
        message: validNomeInst.motivo,
      });
    }
    const nomeEscolaLicenciada = validNomeInst.nomeLimpo;

    const sacadoNome = String(body.sacado_nome || nomeEscolaLicenciada || "").trim().slice(0, 180);
    const sacadoDoc = String(body.sacado_cpf_cnpj || assAtual?.cnpj_licenciado || escolaRow.cnpj || "").replace(/\D/g, "");
    const sacadoEmail = String(body.sacado_email || req.user?.email || "").trim().toLowerCase();
    const sacadoTelefone = String(body.sacado_telefone || "").replace(/\D/g, "");

    if (!sacadoDoc || !validarCpfOuCnpjReal(sacadoDoc)) {
      return res.status(400).json({
        ok: false,
        message: "Informe um CNPJ (14 dígitos) ou CPF (11 dígitos) válido do contratante para emissão da cobrança e Nota Fiscal.",
      });
    }

    const inepInput = jaIdentidadeTravada && assAtual?.codigo_inep_licenciado
      ? assAtual.codigo_inep_licenciado
      : String(body.codigo_inep ?? escolaRow.codigo_inep ?? "").trim();
    const validInep = validarCodigoInepReal(inepInput);

    if (!validInep.vazio && !validInep.valido) {
      return res.status(400).json({
        ok: false,
        code: "CODIGO_INEP_INVALIDO",
        message: validInep.motivo,
      });
    }
    // Se o pagamento for emitido em CPF de pessoa física (11 dígitos), exige obrigatoriamente o Código INEP de 8 dígitos da escola
    if (sacadoDoc.length === 11 && validInep.vazio) {
      return res.status(400).json({
        ok: false,
        code: "INEP_OBRIGATORIO_PARA_CPF",
        message:
          "Ao emitir a licença via CPF de pessoa física, informe obrigatoriamente o Código INEP de 8 dígitos da unidade escolar (MEC/Censo Escolar) para vincular a licença à sua escola.",
      });
    }

    const codigoInepFinal = validInep.valido ? validInep.digitos : null;

    if (codigoInepFinal) {
      const [[outroInep]] = await pool.query(
        "SELECT id, nome FROM escolas WHERE id <> ? AND codigo_inep = ? LIMIT 1",
        [escolaId, codigoInepFinal]
      );
      if (outroInep) {
        return res.status(409).json({
          ok: false,
          code: "INEP_JA_VINCULADO",
          message: `O Código INEP ${codigoInepFinal} já pertence a outra unidade cadastrada (${outroInep.nome}).`,
        });
      }
    }
    if (sacadoDoc.length === 14) {
      const [[outroCnpj]] = await pool.query(
        "SELECT id, nome FROM escolas WHERE id <> ? AND REPLACE(REPLACE(REPLACE(cnpj, '.', ''), '/', ''), '-', '') = ? LIMIT 1",
        [escolaId, sacadoDoc]
      );
      if (outroCnpj) {
        return res.status(409).json({
          ok: false,
          code: "CNPJ_JA_VINCULADO",
          message: `Este CNPJ já está vinculado a outra unidade escolar (${outroCnpj.nome}).`,
        });
      }
    }

    const descPct = Math.min(Math.max(Number(assAtual?.desconto_percentual_custom || 0), 0), 99.5);
    const valorBase = Number(planoSolicitado.valor_anual || 590);
    const valorDesconto = Number(((valorBase * descPct) / 100).toFixed(2));
    const valorTotal = Math.max(5, Number((valorBase - valorDesconto).toFixed(2)));

    const vencDate = new Date(Date.now() + 5 * 86_400_000);
    const vencIso = vencDate.toISOString().slice(0, 10);

    // 1) Insere fatura preliminar registrando também a identidade institucional licenciada
    const [insFat] = await pool.query(
      `INSERT INTO faturas_escola_saas
        (escola_id, assinatura_id, plano_codigo, nome_plano, qtd_turmas_momento, limite_turmas,
         sacado_nome, nome_escola_licenciada, sacado_cpf_cnpj, codigo_inep_licenciado, sacado_email, sacado_telefone,
         valor_ancora, valor_desconto, valor_total, cobertura_inicio, cobertura_fim, data_vencimento, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), DATE_ADD(CURDATE(), INTERVAL 365 DAY), ?, 'PENDENTE')`,
      [
        escolaId,
        assAtual?.id || null,
        planoSolicitado.codigo,
        planoSolicitado.nome_plano,
        qtdTurmas,
        planoSolicitado.max_turmas,
        sacadoNome,
        nomeEscolaLicenciada,
        sacadoDoc,
        codigoInepFinal,
        sacadoEmail || null,
        sacadoTelefone || null,
        planoSolicitado.valor_ancora,
        valorDesconto,
        valorTotal,
        vencIso,
      ]
    );
    const faturaId = insFat.insertId;

    // 2) Emite cobrança no Asaas (com limpeza automática da linha preliminar se o gateway recusar!)
    let gw = null;
    try {
      const customerId = await asaasEducaService.obterOuCriarCliente({
        nome: sacadoNome,
        email: sacadoEmail,
        cpfCnpj: sacadoDoc,
        telefone: sacadoTelefone,
      });

      const externalReference = `EDUCA_HORARIOS_FAT_${faturaId}`;
      if (!asaasEducaService.isConfigured) {
        gw = {
          configurado: false,
          gateway_provider: "AGUARDANDO_GATEWAY",
          gateway_customer_id: null,
          gateway_charge_id: null,
          external_reference: externalReference,
          invoice_url: null,
          boleto_url: null,
          boleto_linha_digitavel: null,
          pix_qrcode_base64: null,
          pix_copia_cola: null,
        };
      } else {
        const payRes = await fetch(`${asaasEducaService.baseUrl}/payments`, {
          method: "POST",
          headers: asaasEducaService.getHeaders(),
          body: JSON.stringify({
            customer: customerId,
            billingType: "UNDEFINED", // Habilita PIX QR Code + Boleto FEBRABAN + Cartão na Fatura Oficial
            value: valorTotal,
            dueDate: vencIso,
            description: `Licença Anual Educa Horários (${planoSolicitado.nome_plano}) — ${escolaRow.nome} [Fatura #${faturaId}]`.slice(0, 450),
            externalReference,
          }),
        });
        const payData = await payRes.json().catch(() => ({}));
        if (!payRes.ok || !payData?.id) {
          throw new Error(payData?.errors?.[0]?.description || "Gateway Asaas recusou a emissão da cobrança.");
        }

        const chargeId = payData.id;
        let pixQrCodeBase64 = null;
        let pixCopiaCola = null;
        let linhaDigitavelReal = null;

        try {
          const pixRes = await fetch(`${asaasEducaService.baseUrl}/payments/${chargeId}/pixQrCode`, {
            headers: asaasEducaService.getHeaders(),
          });
          if (pixRes.ok) {
            const pixData = await pixRes.json().catch(() => ({}));
            pixQrCodeBase64 = pixData?.encodedImage || null;
            pixCopiaCola = pixData?.payload || null;
          }
        } catch {}

        try {
          const bolRes = await fetch(`${asaasEducaService.baseUrl}/payments/${chargeId}/identificationField`, {
            headers: asaasEducaService.getHeaders(),
          });
          if (bolRes.ok) {
            const bolData = await bolRes.json().catch(() => ({}));
            linhaDigitavelReal = bolData?.identificationField ? String(bolData.identificationField).trim() : null;
          }
        } catch {}

        gw = {
          configurado: true,
          gateway_provider: "ASAAS",
          gateway_customer_id: customerId,
          gateway_charge_id: chargeId,
          external_reference: externalReference,
          invoice_url: payData.invoiceUrl || null,
          boleto_url: payData.bankSlipUrl || payData.invoiceUrl || null,
          boleto_linha_digitavel: linhaDigitavelReal,
          pix_qrcode_base64: pixQrCodeBase64,
          pix_copia_cola: pixCopiaCola,
        };
      }
    } catch (gwErr) {
      // Zero órfão: remove a fatura preliminar se o Asaas falhar
      await pool.query("DELETE FROM faturas_escola_saas WHERE id = ?", [faturaId]).catch(() => {});
      return res.status(502).json({
        ok: false,
        message: gwErr?.message || "Falha ao comunicar com o gateway bancário Asaas.",
      });
    }

    await pool.query(
      `UPDATE faturas_escola_saas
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
        gw.gateway_provider,
        gw.gateway_customer_id,
        gw.gateway_charge_id,
        gw.external_reference,
        gw.invoice_url,
        gw.boleto_url,
        gw.boleto_linha_digitavel,
        gw.pix_qrcode_base64,
        gw.pix_copia_cola,
        faturaId,
      ]
    );

    if (assAtual) {
      await pool.query(
        `UPDATE assinaturas_escola_saas
            SET asaas_customer_id = COALESCE(?, asaas_customer_id),
                status_assinatura = CASE WHEN status_assinatura = 'TRIAL' THEN 'AGUARDANDO_PAGAMENTO' ELSE status_assinatura END
          WHERE id = ?`,
        [gw.gateway_customer_id, assAtual.id]
      );
    } else {
      await pool.query(
        `INSERT INTO assinaturas_escola_saas
          (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, asaas_customer_id)
         VALUES (?, ?, ?, ?, 'AGUARDANDO_PAGAMENTO', 'CHECKOUT_ASAAS', ?)`,
        [escolaId, planoSolicitado.codigo, planoSolicitado.max_turmas, valorTotal, gw.gateway_customer_id]
      );
    }

    // 3) Governança Financeira: cancela automaticamente faturas PENDENTE anteriores substituídas por esta nova emissão
    let faturasSubstituidas = 0;
    try {
      const [antigasPend] = await pool.query(
        "SELECT id, gateway_charge_id FROM faturas_escola_saas WHERE escola_id = ? AND status = 'PENDENTE' AND id <> ?",
        [escolaId, faturaId]
      );
      for (const ant of antigasPend || []) {
        if (ant.gateway_charge_id) {
          await asaasEducaService.cancelarCobranca(ant.gateway_charge_id).catch(() => {});
        }
        await pool
          .query(
            "UPDATE faturas_escola_saas SET status = 'CANCELADA' WHERE id = ? AND status = 'PENDENTE'",
            [ant.id]
          )
          .catch(() => {});
        faturasSubstituidas++;
      }
    } catch (cancelErr) {
      console.warn("[HORARIOS_ASSINATURA][AUTO_CANCEL_OLD] Aviso:", cancelErr?.message);
    }

    invalidarCacheEscolaHorarios(escolaId);

    const [[faturaCompleta]] = await pool.query(
      `SELECT id, plano_codigo, nome_plano, qtd_turmas_momento, limite_turmas,
              sacado_nome, sacado_cpf_cnpj, valor_ancora, valor_desconto, valor_total,
              DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
              status, gateway_provider, gateway_charge_id, invoice_url, boleto_url,
              boleto_linha_digitavel, pix_qrcode_base64, pix_copia_cola
         FROM faturas_escola_saas
        WHERE id = ? LIMIT 1`,
      [faturaId]
    );

    notificarCheckoutEmitidoHorarios(pool, {
      escolaId,
      nomeEscola: escolaRow.nome,
      nomePlano: planoSolicitado.nome_plano,
      valorTotal,
      sacadoNome,
      sacadoEmail,
      sacadoTelefone,
      faturaId,
    }).catch(() => {});

    return res.status(201).json({
      ok: true,
      fatura: faturaCompleta,
      faturas_anteriores_canceladas: faturasSubstituidas,
      message:
        faturasSubstituidas > 0
          ? `Nova cobrança anual emitida com sucesso (${faturasSubstituidas} cobrança(s) pendente(s) anterior(es) cancelada(s) automaticamente)!`
          : "Cobrança anual emitida com sucesso! Pague via PIX para liberação instantânea ou use Boleto/Cartão.",
    });
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][CHECKOUT] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao gerar cobrança da assinatura." });
  }
});

horariosAssinaturaRouter.post("/faturas/:id/cancelar", exigirGestaoEscolar, async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  const faturaId = Number(req.params.id || 0);
  try {
    const [[fatura]] = await pool.query(
      "SELECT id, escola_id, status, gateway_charge_id FROM faturas_escola_saas WHERE id = ? AND escola_id = ? LIMIT 1",
      [faturaId, escolaId]
    );
    if (!fatura) {
      return res.status(404).json({ ok: false, message: "Fatura não localizada." });
    }
    if (fatura.status !== "PENDENTE") {
      return res.status(400).json({
        ok: false,
        message: "Apenas faturas pendentes podem ser canceladas.",
      });
    }
    if (fatura.gateway_charge_id) {
      await asaasEducaService.cancelarCobranca(fatura.gateway_charge_id).catch(() => {});
    }
    await pool.query("UPDATE faturas_escola_saas SET status = 'CANCELADA' WHERE id = ?", [faturaId]);
    invalidarCacheEscolaHorarios(escolaId);
    return res.json({ ok: true, message: `Fatura #${faturaId} cancelada com sucesso.` });
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][CANCELAR_FATURA] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao cancelar fatura." });
  }
});

horariosAssinaturaRouter.post("/faturas/:id/verificar-pagamento", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  const faturaId = Number(req.params.id || 0);
  try {
    const [[fatura]] = await pool.query(
      "SELECT id, escola_id, valor_total, status, gateway_charge_id FROM faturas_escola_saas WHERE id = ? AND escola_id = ? LIMIT 1",
      [faturaId, escolaId]
    );
    if (!fatura) {
      return res.status(404).json({ ok: false, message: "Fatura não encontrada." });
    }
    if (fatura.status === "PAGO") {
      return res.json({ ok: true, pago: true, status: "PAGO", message: "Assinatura anual já está ativa!" });
    }
    if (!fatura.gateway_charge_id || !asaasEducaService.isConfigured) {
      return res.json({
        ok: true,
        pago: false,
        status: fatura.status,
        message: "Aguardando compensação bancária no gateway Asaas.",
      });
    }

    const cobrancaReal = await asaasEducaService.consultarCobranca(fatura.gateway_charge_id);
    const realStatus = String(cobrancaReal?.status || "").toUpperCase();
    const realValue = Number(cobrancaReal?.value || 0);

    if (
      ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(realStatus) &&
      realValue + 0.01 >= Number(fatura.valor_total || 0)
    ) {
      await liquidarFaturaHorariosAtomica(pool, {
        faturaId: fatura.id,
        gatewayChargeId: fatura.gateway_charge_id,
      });
      return res.json({
        ok: true,
        pago: true,
        status: "PAGO",
        message: "Pagamento confirmado! Sua Licença Anual do Educa Horários está liberada.",
      });
    }

    return res.json({
      ok: true,
      pago: false,
      status: realStatus || fatura.status,
      message: "Pagamento ainda não compensado no banco. Se acabou de pagar via PIX, aguarde alguns segundos.",
    });
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][VERIFICAR] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao verificar status do pagamento." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// PORTÃO ANTI-RATEIO DE EXPORTAÇÃO (PDF / IMPRESSÃO HTML / EXCEL) & DISPOSITIVOS
// ══════════════════════════════════════════════════════════════════════════════

horariosAssinaturaRouter.post("/autorizar-exportacao", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  const usuarioId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0) || null;
  try {
    const body = req.body || {};
    const { ip: ipOrigem, subnet: ipSubnet } = extrairIpClienteESubnet(req);
    const deviceFp = String(
      body.device_fp || req.headers?.["x-horarios-device-fp"] || ""
    ).trim();
    const userAgent = String(req.headers?.["user-agent"] || "");

    const resultado = await autorizarESelarExportacaoHorarios(pool, {
      escolaId,
      usuarioId,
      anoLetivo: body.ano_letivo,
      turno: body.turno || "matutino",
      formato: body.formato || "PDF_VETORIAL",
      modoRelatorio: body.modo_relatorio || "quadro_geral",
      qtdTurmasExportadas: body.qtd_turmas || 0,
      deviceFp,
      userAgent,
      ipOrigem,
      ipSubnet,
    });

    if (!resultado.ok) {
      return res.status(resultado.status || 403).json(resultado);
    }
    return res.json(resultado);
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][AUTORIZAR_EXPORTACAO] Erro:", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao validar autorização institucional de exportação.",
    });
  }
});

horariosAssinaturaRouter.post("/dispositivos/verificar", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  try {
    const { ip: ipOrigem, subnet: ipSubnet } = extrairIpClienteESubnet(req);
    const deviceFp = String(
      req.body?.device_fp || req.headers?.["x-horarios-device-fp"] || ""
    ).trim();
    const userAgent = String(req.headers?.["user-agent"] || "");

    const check = await verificarOuAutorizarDispositivoHorarios(pool, {
      escolaId,
      deviceFp,
      userAgent,
      ipOrigem,
      ipSubnet,
      autoRegistrarSlotsIniciais: true,
    });
    if (!check.ok) {
      return res.status(check.status || 403).json(check);
    }
    return res.json(check);
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][DISPOSITIVOS_VERIFICAR] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao verificar dispositivo autorizado." });
  }
});

horariosAssinaturaRouter.post("/dispositivos/solicitar-otp", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  try {
    const deviceFp = String(
      req.body?.device_fp || req.headers?.["x-horarios-device-fp"] || ""
    ).trim();
    const replaceDeviceId = req.body?.replace_device_id ? Number(req.body.replace_device_id) : null;
    const r = await solicitarOtpDispositivoHorarios(pool, {
      escolaId,
      deviceFp,
      replaceDeviceId,
    });
    if (!r.ok) {
      return res.status(r.status || 400).json(r);
    }
    return res.json(r);
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][DISPOSITIVOS_OTP] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao solicitar código de autorização." });
  }
});

horariosAssinaturaRouter.post("/dispositivos/confirmar-otp", async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  try {
    const { ip: ipOrigem, subnet: ipSubnet } = extrairIpClienteESubnet(req);
    const deviceFp = String(
      req.body?.device_fp || req.headers?.["x-horarios-device-fp"] || ""
    ).trim();
    const codigo = String(req.body?.codigo || "").trim();
    const userAgent = String(req.headers?.["user-agent"] || "");

    const r = await confirmarOtpDispositivoHorarios(pool, {
      escolaId,
      deviceFp,
      codigo,
      userAgent,
      ipOrigem,
      ipSubnet,
    });
    if (!r.ok) {
      return res.status(r.status || 400).json(r);
    }
    return res.json(r);
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][DISPOSITIVOS_CONFIRMAR] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao confirmar código do dispositivo." });
  }
});

horariosAssinaturaRouter.post("/solicitar-reestruturacao", exigirGestaoEscolar, async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  const usuarioId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0) || null;
  try {
    const { ip: ipOrigem } = extrairIpClienteESubnet(req);
    const r = await solicitarReestruturacaoDnaHorarios(pool, {
      escolaId,
      usuarioId,
      anoLetivo: req.body?.ano_letivo || null,
      turno: req.body?.turno || null,
      motivo: req.body?.motivo || "",
      ipOrigem,
    });
    if (!r.ok) {
      return res.status(r.status || 400).json(r);
    }
    return res.json(r);
  } catch (err) {
    console.error("[HORARIOS_ASSINATURA][SOLICITAR_REESTRUTURACAO] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao registrar solicitação de reestruturação." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SETUP RÁPIDO BNCC EM 1 TRANSAÇÃO (Reduz Onboarding de ~680 cliques p/ < 3 min)
// ══════════════════════════════════════════════════════════════════════════════
horariosAssinaturaRouter.post("/setup-rapido-bncc", exigirGestaoEscolar, async (req, res) => {
  const escolaId = Number(req.escola_id || req.user?.escola_id || 0);
  const usuarioId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0) || null;
  const body = req.body || {};

  const anoLetivo = Number(body.ano_letivo) >= 2024 ? Number(body.ano_letivo) : new Date().getFullYear();
  const turnosAtivos = Array.isArray(body.turnos) && body.turnos.length > 0 ? body.turnos : ["matutino"];
  const periodosPorTurno = body.periodos_por_turno || { matutino: 5, vespertino: 5, noturno: 4, integral: 8 };
  const seriesConfig = Array.isArray(body.series_turmas) ? body.series_turmas : [];
  const disciplinasMatriz = Array.isArray(body.disciplinas) ? body.disciplinas : [];
  const professoresRapidos = Array.isArray(body.professores) ? body.professores : [];
  const autoModular = body.auto_modular !== false;
  const substituirBaseAnoReq = body.substituir_base_ano === true;

  const ctxGovSetup = await obterContextoGovernancaEscola(pool, escolaId);

  // Trava Anti-Rateio: impede usar Setup Rápido para apagar escola já exportada e cadastrar outra no lugar
  if (ctxGovSetup?.isHorariosStandalone && ctxGovSetup?.liberadoPublicarExportar) {
    const checkDnaSetup = await avaliarMutacaoDnaEstruturalHorarios(pool, {
      escolaId,
      usuarioId,
      ctx: ctxGovSetup,
      method: "POST",
      fullPath: "/api/horarios-assinatura/setup-rapido-bncc",
      body,
      req,
    });
    if (!checkDnaSetup.ok) {
      return res.status(checkDnaSetup.status || 403).json(checkDnaSetup);
    }
  }

  const podeLimparBaseAno = Boolean(substituirBaseAnoReq && ctxGovSetup?.isHorariosStandalone);

  const totalTurmasSolicitadas = seriesConfig.reduce(
    (acc, st) => acc + Math.min(Math.max(Number(st?.qtd_turmas) || 0, 0), 20),
    0
  );
  if (totalTurmasSolicitadas > 0) {
    const checkLimiteSetup = await validarLimiteTurmasStandalone(
      pool,
      escolaId,
      totalTurmasSolicitadas,
      anoLetivo,
      { substituirAno: podeLimparBaseAno }
    );
    if (!checkLimiteSetup.ok) {
      return res.status(checkLimiteSetup.status || 402).json({
        ok: false,
        code: checkLimiteSetup.code,
        message: checkLimiteSetup.message,
      });
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 0) Se solicitado em escola HORARIOS_STANDALONE, limpa o rascunho anterior do mesmo ano letivo (permite re-testar outro turno/porte do zero sem misturar turmas antigas)
    if (podeLimparBaseAno) {
      const [oldTurmas] = await conn.query(
        "SELECT id FROM turmas WHERE escola_id = ? AND CAST(ano AS CHAR) = ?",
        [escolaId, String(anoLetivo)]
      );
      const oldTurmaIds = (oldTurmas || []).map((t) => Number(t.id)).filter((n) => n > 0);
      if (oldTurmaIds.length > 0) {
        await conn
          .query("DELETE FROM grade_slot WHERE escola_id = ? AND turma_id IN (?)", [escolaId, oldTurmaIds])
          .catch(() => {});
        await conn
          .query("DELETE FROM modulacao WHERE escola_id = ? AND turma_id IN (?)", [escolaId, oldTurmaIds])
          .catch(() => {});
        await conn
          .query("DELETE FROM turma_cargas WHERE escola_id = ? AND turma_id IN (?)", [escolaId, oldTurmaIds])
          .catch(() => {});
      }
      await conn
        .query(
          `DELETE gs FROM grade_slot gs
             JOIN grade_resultado gr ON gr.id = gs.resultado_id
            WHERE gr.escola_id = ? AND gr.ano_letivo = ?`,
          [escolaId, anoLetivo]
        )
        .catch(() => {});
      await conn
        .query("DELETE FROM grade_resultado WHERE escola_id = ? AND ano_letivo = ?", [escolaId, anoLetivo])
        .catch(() => {});
      await conn
        .query("DELETE FROM turmas WHERE escola_id = ? AND CAST(ano AS CHAR) = ?", [
          escolaId,
          String(anoLetivo),
        ])
        .catch(() => {});
      await conn
        .query(
          `DELETE pv FROM professor_vinculos pv
             JOIN professores p ON p.id = pv.professor_id AND p.escola_id = pv.escola_id
            WHERE pv.escola_id = ? AND pv.ano_letivo = ? AND UPPER(p.nome) LIKE 'PROF\\_%'`,
          [escolaId, anoLetivo]
        )
        .catch(() => {});
      await conn
        .query(
          `DELETE p FROM professores p
            WHERE p.escola_id = ?
              AND UPPER(p.nome) LIKE 'PROF\\_%'
              AND NOT EXISTS (
                SELECT 1 FROM modulacao m WHERE m.escola_id = p.escola_id AND m.professor_id = p.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM professor_vinculos pv WHERE pv.escola_id = p.escola_id AND pv.professor_id = p.id
              )`,
          [escolaId]
        )
        .catch(() => {});
    }

    // Higieniza eventuais vínculos duplicados legados do mesmo (professor, ano_letivo, turno, disciplina, semestre)
    await conn
      .query(
        `DELETE pv1 FROM professor_vinculos pv1
         INNER JOIN professor_vinculos pv2
            ON pv1.escola_id = pv2.escola_id
           AND pv1.professor_id = pv2.professor_id
           AND pv1.ano_letivo = pv2.ano_letivo
           AND LOWER(TRIM(pv1.turno)) = LOWER(TRIM(pv2.turno))
           AND pv1.disciplina_id = pv2.disciplina_id
           AND COALESCE(pv1.semestre, 0) = COALESCE(pv2.semestre, 0)
           AND pv1.id > pv2.id
         WHERE pv1.escola_id = ? AND pv1.ano_letivo = ?`,
        [escolaId, anoLetivo]
      )
      .catch(() => {});

    // 1) Etapas padrão conforme segmentos escolhidos
    const mapaEtapas = {};
    const etapasDesejadas = [
      { key: "FUND_I", nome: "Ensino Fundamental - Anos Iniciais", sigla: "EF1", ordem: 2 },
      { key: "FUND_II", nome: "Ensino Fundamental - Anos Finais", sigla: "EF2", ordem: 3 },
      { key: "MEDIO", nome: "Ensino Médio", sigla: "EM", ordem: 4 },
    ];

    for (const et of etapasDesejadas) {
      const temSerie = seriesConfig.some((s) => s.segmento === et.key && Number(s.qtd_turmas) > 0);
      if (!temSerie) continue;

      const [[exEt]] = await conn.query(
        "SELECT id FROM etapas WHERE escola_id = ? AND (UPPER(nome) = UPPER(?) OR UPPER(sigla) = UPPER(?)) LIMIT 1",
        [escolaId, et.nome, et.sigla]
      );
      if (exEt) {
        mapaEtapas[et.key] = exEt.id;
      } else {
        const [insEt] = await conn.query(
          "INSERT INTO etapas (escola_id, nome, sigla, ordem, ativa) VALUES (?, ?, ?, ?, 1)",
          [escolaId, et.nome, et.sigla, et.ordem]
        );
        mapaEtapas[et.key] = insEt.insertId;
      }
    }

    // 2) Disciplinas BNCC (cria apenas disciplinas com carga efetiva > 0 nos segmentos escolhidos ou citadas em professores manuais)
    const segmentosComTurma = new Set(
      seriesConfig
        .filter((s) => Number(s?.qtd_turmas) > 0)
        .map((s) => String(s?.segmento || "FUND_II"))
    );
    const nomesDiscManual = new Set(
      professoresRapidos
        .map((pr) => String(pr?.disciplina_nome || "").trim().toUpperCase())
        .filter(Boolean)
    );

    const discIdPorCodigo = {};
    const discIdPorNome = {};
    let disciplinasCriadas = 0;

    for (const d of disciplinasMatriz) {
      const nome = String(d.nome || "").trim();
      if (!nome) continue;

      const temCargaNoSegmentoEscolhido =
        (segmentosComTurma.has("FUND_I") && Number(d.carga_fund1 || 0) > 0) ||
        (segmentosComTurma.has("FUND_II") && Number(d.carga_fund2 || 0) > 0) ||
        (segmentosComTurma.has("MEDIO") && Number(d.carga_medio || 0) > 0) ||
        nomesDiscManual.has(nome.toUpperCase());

      if (segmentosComTurma.size > 0 && !temCargaNoSegmentoEscolhido) {
        continue;
      }

      const abrev = String(d.abreviatura || nome.slice(0, 4)).trim().toUpperCase().slice(0, 12);
      const codCanon = inferirCodigoCanonicoDisciplina({
        nome,
        codigo_canonico: d.codigo_canonico || "",
        tipo: d.tipo || "REGULAR",
      });

      const [[exDisc]] = await conn.query(
        "SELECT id FROM disciplinas WHERE escola_id = ? AND (UPPER(TRIM(nome)) = UPPER(?) OR codigo_canonico = ?) LIMIT 1",
        [escolaId, nome, codCanon]
      );

      let discId = exDisc?.id || 0;
      if (!discId) {
        const [insD] = await conn.query(
          "INSERT INTO disciplinas (escola_id, nome, abreviatura, codigo_canonico, tipo, modo_oferta) VALUES (?, ?, ?, ?, ?, 'TURMA')",
          [escolaId, nome, abrev, codCanon, d.tipo || "REGULAR"]
        );
        discId = insD.insertId;
        disciplinasCriadas++;
      }
      discIdPorCodigo[codCanon] = discId;
      discIdPorNome[nome.toUpperCase()] = discId;
    }

    // 3) Turmas em lote (A, B, C...) + Matriz de Cargas Horárias (`turma_cargas`)
    const LETRAS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let turmasCriadas = 0;
    let cargasAplicadas = 0;
    const demandasTurmaDisc = []; // [{ turmaId, turnoLabel, discId, abrev, carga }]

    for (const st of seriesConfig) {
      const qtd = Math.min(Math.max(Number(st.qtd_turmas) || 0, 0), 20);
      if (qtd <= 0) continue;
      const turnoLabel = String(st.turno || "Matutino").trim();
      const serieLabel = String(st.serie || "").trim();
      const segKey = st.segmento || "FUND_II";
      const etapaId = mapaEtapas[segKey] || null;
      const etapaLabel =
        segKey === "MEDIO" ? "Ensino Médio" : "Ensino Fundamental";

      for (let i = 0; i < qtd; i++) {
        const letra = LETRAS[i] || String(i + 1);
        const nomeTurma = `${serieLabel} ${letra}`;
        const serieOrdem = inferirSerieOrdem({ etapa: etapaLabel, serie: serieLabel, nome: nomeTurma });

        const [[exTurma]] = await conn.query(
          "SELECT id FROM turmas WHERE escola_id = ? AND ano = ? AND UPPER(TRIM(nome)) = UPPER(?) AND LOWER(TRIM(turno)) = LOWER(?) LIMIT 1",
          [escolaId, String(anoLetivo), nomeTurma, turnoLabel]
        );

        let turmaId = exTurma?.id || 0;
        if (!turmaId) {
          const [insT] = await conn.query(
            `INSERT INTO turmas (escola_id, ano, nome, etapa, etapa_id, serie, serie_ordem, turno, regime)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'anual')`,
            [escolaId, String(anoLetivo), nomeTurma, etapaLabel, etapaId, serieLabel, serieOrdem, turnoLabel]
          );
          turmaId = insT.insertId;
          turmasCriadas++;
        }

        // Aplica carga semanal de cada disciplina para o segmento da turma
        for (const d of disciplinasMatriz) {
          const carga =
            segKey === "FUND_I"
              ? Number(d.carga_fund1 || 0)
              : segKey === "MEDIO"
              ? Number(d.carga_medio || 0)
              : Number(d.carga_fund2 || 0);
          if (carga <= 0) continue;

          const discId =
            discIdPorCodigo[d.codigo_canonico] || discIdPorNome[String(d.nome || "").trim().toUpperCase()];
          if (!discId) continue;

          await conn.query(
            "DELETE FROM turma_cargas WHERE escola_id = ? AND turma_id = ? AND disciplina_id = ? AND (semestre IN (0, 1) OR semestre IS NULL)",
            [escolaId, turmaId, discId]
          );
          await conn.query(
            "INSERT INTO turma_cargas (escola_id, turma_id, disciplina_id, semestre, carga) VALUES (?, ?, ?, 1, ?)",
            [escolaId, turmaId, discId, carga]
          );
          cargasAplicadas++;
          demandasTurmaDisc.push({
            turmaId,
            turnoLabel,
            discId,
            abrev: String(d.abreviatura || d.nome || "DISC").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 6) || "DISC",
            carga,
          });
        }
      }
    }

    // 4) Configuração Temporal do Wizard (`escola_configuracao_grade` + `grade_base`)
    const ORDEM_TURNOS_CANON = ["matutino", "vespertino", "noturno", "integral"];
    const turnosNorm = turnosAtivos.map((t) => String(t).toLowerCase().trim()).filter(Boolean);
    let turnosFinais = [...turnosNorm];
    let diasSemanaFinais = [1, 2, 3, 4, 5];
    const periodosObj = {};

    if (!podeLimparBaseAno) {
      const [[cfgAnt]] = await conn
        .query(
          "SELECT turnos, dias_semana, periodos FROM escola_configuracao_grade WHERE escola_id = ? AND ano_letivo = ? LIMIT 1",
          [escolaId, anoLetivo]
        )
        .catch(() => [[]]);
      if (cfgAnt) {
        try {
          const tAnt = typeof cfgAnt.turnos === "string" ? JSON.parse(cfgAnt.turnos) : cfgAnt.turnos;
          if (Array.isArray(tAnt)) {
            for (const ta of tAnt) {
              const tl = String(ta || "").toLowerCase().trim();
              if (tl && !turnosFinais.includes(tl)) turnosFinais.push(tl);
            }
          }
          const dAnt = typeof cfgAnt.dias_semana === "string" ? JSON.parse(cfgAnt.dias_semana) : cfgAnt.dias_semana;
          if (Array.isArray(dAnt) && dAnt.length > 0) {
            diasSemanaFinais = dAnt;
          }
          const pAnt = typeof cfgAnt.periodos === "string" ? JSON.parse(cfgAnt.periodos) : cfgAnt.periodos;
          if (pAnt && typeof pAnt === "object") {
            Object.assign(periodosObj, pAnt);
          }
        } catch {}
      }
    }

    turnosFinais.sort((a, b) => {
      const ia = ORDEM_TURNOS_CANON.indexOf(a);
      const ib = ORDEM_TURNOS_CANON.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    for (const t of turnosNorm) {
      periodosObj[t] = Math.min(Math.max(Number(periodosPorTurno[t]) || 6, 3), 12);
    }
    for (const t of turnosFinais) {
      if (!periodosObj[t]) periodosObj[t] = 6;
    }

    await conn.query(
      `INSERT INTO escola_configuracao_grade (escola_id, ano_letivo, turnos, dias_semana, periodos)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE turnos = VALUES(turnos), dias_semana = VALUES(dias_semana), periodos = VALUES(periodos)`,
      [
        escolaId,
        anoLetivo,
        JSON.stringify(turnosFinais),
        JSON.stringify(diasSemanaFinais),
        JSON.stringify(periodosObj),
      ]
    );

    // 5) Professores / Vagas Rápidas (Colados do Excel ou Digitados sem CPF)
    // Introspecção resiliente para tabela legada `professores` (compatível com MySQL 8 mesmo se cpf for NOT NULL ou sem apelido/eh_vaga_generica)
    const [profColsRows] = await conn.query(
      `SELECT COLUMN_NAME, IS_NULLABLE
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'professores'`
    );
    const profColMap = new Map(
      (profColsRows || []).map((c) => [
        String(c.COLUMN_NAME || "").toLowerCase(),
        String(c.IS_NULLABLE || "").toUpperCase() === "YES",
      ])
    );
    const hasApelidoCol = profColMap.has("apelido");
    const hasEhVagaCol = profColMap.has("eh_vaga_generica");
    const cpfNullableCol = profColMap.get("cpf") === true;

    const gerarTokenCpfVaga = (seedExtra = 0) => {
      let n =
        BigInt(Date.now()) * 1000n +
        BigInt((Math.floor(Math.random() * 997) + (Number(seedExtra) || 0)) % 1000);
      let chars = "";
      for (let k = 0; k < 8; k++) {
        const rem = Number(n % 26n);
        chars = String.fromCharCode(65 + rem) + chars;
        n = n / 26n;
      }
      return `VG_${chars}`;
    };

    let professoresCriados = 0;
    const poolProfsPorTurnoDisc = new Map(); // `${turnoLow}|${discId}` -> [{ profId, capacidade, usado }]

    const ensureProfRecord = async ({ nomeP, apelidoP, turnoP, aulasP, discIdP, seedIdx }) => {
      const [[exProf]] = await conn.query(
        "SELECT id, turno FROM professores WHERE escola_id = ? AND UPPER(TRIM(nome)) = UPPER(?) LIMIT 1",
        [escolaId, nomeP]
      );
      let profId = exProf?.id || 0;
      if (!profId) {
        const ehVaga = /^PROF[_\s-]/i.test(nomeP) ? 1 : 0;
        const cpfInsert = cpfNullableCol ? null : gerarTokenCpfVaga(seedIdx);
        const colsIns = ["cpf", "nome", "escola_id", "status", "disciplina_id", "turno", "aulas"];
        const valsIns = [cpfInsert, nomeP.toUpperCase(), escolaId, "ativo", discIdP, turnoP, aulasP];
        if (hasApelidoCol) {
          colsIns.push("apelido");
          valsIns.push(apelidoP);
        }
        if (hasEhVagaCol) {
          colsIns.push("eh_vaga_generica");
          valsIns.push(ehVaga);
        }
        const phIns = colsIns.map(() => "?").join(", ");
        const [insP] = await conn.query(
          `INSERT INTO professores (${colsIns.join(", ")}) VALUES (${phIns})`,
          valsIns
        );
        profId = insP.insertId;
        professoresCriados++;
      } else if (
        /^PROF[_\s-]/i.test(nomeP) &&
        turnoP &&
        (podeLimparBaseAno ||
          !exProf?.turno ||
          String(exProf.turno).trim().toLowerCase() === String(turnoP).trim().toLowerCase())
      ) {
        await conn
          .query(
            "UPDATE professores SET turno = ?, disciplina_id = COALESCE(?, disciplina_id), aulas = ? WHERE id = ? AND escola_id = ?",
            [turnoP, discIdP, aulasP, profId, escolaId]
          )
          .catch(() => {});
      }

      if (discIdP && turnoP) {
        const [[exVinc]] = await conn
          .query(
            `SELECT id FROM professor_vinculos
              WHERE escola_id = ?
                AND professor_id = ?
                AND ano_letivo = ?
                AND LOWER(TRIM(turno)) = LOWER(TRIM(?))
                AND disciplina_id = ?
                AND COALESCE(semestre, 0) = 0
              LIMIT 1`,
            [escolaId, profId, anoLetivo, turnoP, discIdP]
          )
          .catch(() => [[]]);
        if (exVinc?.id) {
          await conn
            .query(
              "UPDATE professor_vinculos SET aulas = GREATEST(aulas, ?), turno = ?, status = 'ativo' WHERE id = ?",
              [aulasP, turnoP, exVinc.id]
            )
            .catch(() => {});
        } else {
          await conn
            .query(
              `INSERT INTO professor_vinculos (professor_id, escola_id, ano_letivo, turno, disciplina_id, aulas, semestre, status)
               VALUES (?, ?, ?, ?, ?, ?, 0, 'ativo')`,
              [profId, escolaId, anoLetivo, turnoP, discIdP, aulasP]
            )
            .catch(() => {});
        }
        const kPool = `${String(turnoP).trim().toLowerCase()}|${discIdP}`;
        if (!poolProfsPorTurnoDisc.has(kPool)) poolProfsPorTurnoDisc.set(kPool, []);
        const arr = poolProfsPorTurnoDisc.get(kPool);
        if (!arr.some((x) => x.profId === profId)) {
          arr.push({ profId, turnoP, capacidade: Math.max(aulasP, 20), usado: 0 });
        }
      }
      return profId;
    };

    for (let idxPr = 0; idxPr < professoresRapidos.length; idxPr++) {
      const pr = professoresRapidos[idxPr];
      const nomeP = String(pr.nome || "").trim();
      if (!nomeP) continue;
      const apelidoP = String(pr.apelido || nomeP.split(" ")[0]).trim().slice(0, 30);
      const turnoP = String(pr.turno || "Matutino").trim();
      const aulasP = Math.min(Math.max(Number(pr.aulas) || 20, 1), 40);
      const discIdP =
        Number(pr.disciplina_id) ||
        discIdPorCodigo[pr.codigo_canonico] ||
        discIdPorNome[String(pr.disciplina_nome || "").trim().toUpperCase()] ||
        null;

      await ensureProfRecord({
        nomeP,
        apelidoP,
        turnoP,
        aulasP,
        discIdP,
        seedIdx: idxPr + 1,
      });
    }

    // 6) Auto-dimensionamento sem colisão de nomes + Pré-Modulação Automática com folga matemática (fecha 100% na 1ª tentativa!)
    let modulacoesAplicadas = 0;
    if (autoModular && demandasTurmaDisc.length > 0) {
      // Limpa modulação anterior das turmas deste Setup Rápido para evitar sobras/sobrecarga ao rodar o assistente novamente
      const turmaIdsAlvo = [...new Set(demandasTurmaDisc.map((d) => Number(d.turmaId)).filter((id) => id > 0))];
      if (turmaIdsAlvo.length > 0) {
        await conn
          .query("DELETE FROM modulacao WHERE escola_id = ? AND turma_id IN (?)", [escolaId, turmaIdsAlvo])
          .catch(() => {});
      }

      // Garante que todo candidato pré-cadastrado respeite o teto saudável por turno (~70% da grade semanal, máx. 20 aulas)
      for (const [kPool, listaCand] of poolProfsPorTurnoDisc.entries()) {
        const turnoKey = kPool.split("|")[0] || "matutino";
        const slotsSemana = (Number(periodosObj[turnoKey]) || 6) * 5;
        const tetoSaudavel = Math.max(10, Math.min(20, Math.floor(slotsSemana * 0.7)));
        for (const c of listaCand) {
          c.usado = 0;
          c.capacidade = Math.min(Number(c.capacidade || tetoSaudavel), tetoSaudavel);
        }
      }

      let autoSeed = 500;
      const seqPorPool = new Map();

      for (const dem of demandasTurmaDisc) {
        const turnoLow = String(dem.turnoLabel || "matutino").trim().toLowerCase();
        const maxSlotsTurno = (Number(periodosObj[turnoLow]) || 6) * 5;
        const capDocenteIdeal = Math.max(Number(dem.carga) || 5, Math.min(20, Math.floor(maxSlotsTurno * 0.7)));
        const kPool = `${turnoLow}|${dem.discId}`;
        if (!poolProfsPorTurnoDisc.has(kPool)) poolProfsPorTurnoDisc.set(kPool, []);
        const candidatos = poolProfsPorTurnoDisc.get(kPool);

        let escolhido = candidatos.find((c) => c.usado + dem.carga <= Math.min(c.capacidade, capDocenteIdeal));

        // Cria ou localiza nova vaga numerada sem colidir com vaga já cheia (ex.: se PROF_MAT_2 já existir e estiver cheia, avança p/ PROF_MAT_3)
        let tentativasVaga = 0;
        const sufixoTurno = turnosFinais.length > 1 ? `_${turnoLow.slice(0, 3).toUpperCase()}` : "";
        const letraTurnoApelido = turnosFinais.length > 1 ? `${turnoLow[0].toUpperCase()}` : "";
        while (!escolhido && tentativasVaga < 50) {
          tentativasVaga++;
          autoSeed++;
          const numVaga = (seqPorPool.get(kPool) || 0) + 1;
          seqPorPool.set(kPool, numVaga);

          const nomeVaga = `PROF_${dem.abrev}${sufixoTurno}_${numVaga}`;
          const apelidoVaga = letraTurnoApelido
            ? `P.${dem.abrev}.${letraTurnoApelido}${numVaga}`
            : `P.${dem.abrev}${numVaga}`;
          const novoProfId = await ensureProfRecord({
            nomeP: nomeVaga,
            apelidoP: apelidoVaga,
            turnoP: dem.turnoLabel,
            aulasP: capDocenteIdeal,
            discIdP: dem.discId,
            seedIdx: autoSeed,
          });

          const candCriado = candidatos.find((c) => c.profId === novoProfId);
          if (candCriado && candCriado.usado + dem.carga <= capDocenteIdeal) {
            candCriado.capacidade = capDocenteIdeal;
            escolhido = candCriado;
          }
        }

        if (escolhido) {
          escolhido.usado += dem.carga;
          await conn
            .query(
              `INSERT INTO modulacao (escola_id, professor_id, turma_id, disciplina_id, aulas, semestre)
               VALUES (?, ?, ?, ?, ?, 1)
               ON DUPLICATE KEY UPDATE aulas = VALUES(aulas), semestre = 1`,
              [escolaId, escolhido.profId, dem.turmaId, dem.discId, dem.carga]
            )
            .then(() => {
              modulacoesAplicadas++;
            })
            .catch(() => {});

          await conn
            .query(
              `UPDATE professores
                  SET aulas = GREATEST(
                    COALESCE((SELECT SUM(m.aulas) FROM modulacao m WHERE m.escola_id = ? AND m.professor_id = ?), 0),
                    ?
                  )
                WHERE id = ? AND escola_id = ?`,
              [escolaId, escolhido.profId, escolhido.usado, escolhido.profId, escolaId]
            )
            .catch(() => {});

          await conn
            .query(
              `UPDATE professor_vinculos
                  SET aulas = ?
                WHERE escola_id = ?
                  AND professor_id = ?
                  AND disciplina_id = ?
                  AND ano_letivo = ?
                  AND LOWER(TRIM(turno)) = LOWER(TRIM(?))`,
              [escolhido.usado, escolaId, escolhido.profId, dem.discId, anoLetivo, dem.turnoLabel]
            )
            .catch(() => {});
        }
      }

      // Higieniza vagas genéricas órfãs sem nenhuma aula modulada (mantém lista docente e Mosaico A4 100% limpos ao reexecutar o Setup)
      await conn
        .query(
          `DELETE pv FROM professor_vinculos pv
             JOIN professores p ON p.id = pv.professor_id AND p.escola_id = pv.escola_id
            WHERE pv.escola_id = ?
              AND UPPER(p.nome) LIKE 'PROF\\_%'
              AND NOT EXISTS (
                SELECT 1 FROM modulacao m WHERE m.escola_id = pv.escola_id AND m.professor_id = p.id
              )`,
          [escolaId]
        )
        .catch(() => {});
      await conn
        .query(
          `DELETE p FROM professores p
            WHERE p.escola_id = ?
              AND UPPER(p.nome) LIKE 'PROF\\_%'
              AND NOT EXISTS (
                SELECT 1 FROM modulacao m WHERE m.escola_id = p.escola_id AND m.professor_id = p.id
              )`,
          [escolaId]
        )
        .catch(() => {});

      if (podeLimparBaseAno) {
        await conn
          .query(
            `DELETE d FROM disciplinas d
              WHERE d.escola_id = ?
                AND NOT EXISTS (SELECT 1 FROM turma_cargas tc WHERE tc.escola_id = d.escola_id AND tc.disciplina_id = d.id)
                AND NOT EXISTS (SELECT 1 FROM modulacao m WHERE m.escola_id = d.escola_id AND m.disciplina_id = d.id)
                AND NOT EXISTS (SELECT 1 FROM professor_vinculos pv WHERE pv.escola_id = d.escola_id AND pv.disciplina_id = d.id)`,
            [escolaId]
          )
          .catch(() => {});
      }
    }

    await conn.commit();
    invalidarCacheEscolaHorarios(escolaId);

    return res.json({
      ok: true,
      resumo: {
        ano_letivo: anoLetivo,
        disciplinas_criadas: disciplinasCriadas,
        turmas_criadas: turmasCriadas,
        cargas_aplicadas: cargasAplicadas,
        professores_criados: professoresCriados,
        modulacoes_aplicadas: modulacoesAplicadas,
      },
      message: "Estrutura escolar gerada e pré-modulada com sucesso! Você já pode gerar o horário imediatamente.",
    });
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    console.error("[HORARIOS_ASSINATURA][SETUP_BNCC] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao gerar estrutura rápida BNCC." });
  } finally {
    conn.release();
  }
});
