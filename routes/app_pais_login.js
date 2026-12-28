// routes/app_pais_login.js
// ============================================================================
// EDUCA MOBILE — Router PÚBLICO (Pré-Autenticação & Telemetria)
// Montado em `/api/app-pais` no `server.js` antes de middlewares autenticados.
//
// Responsabilidade estrita (ZERO duplicação com `routes/app_pais.js`):
//   1. POST /solicitar-codigo
//   2. POST /salvar-email
//   3. POST /salvar-telefone
//   4. POST /verificar-codigo
//   5. GET  /credencial/contexto
//   6. POST /credencial/pre-cadastro
//   7. POST /credencial/solicitar
//   8. GET  /consentimento/pre-login
//   9. POST /consentimento/pre-login
//  10. POST /telemetria/evento
//  11. GET  /telemetria/conferencia
// ============================================================================

import express from "express";
import pool from "../db.js";
import {
  APP_PAIS_JWT_EXPIRES_IN_SECONDS,
  verificarJwtMobile,
  gerarTokenSessaoResponsavel,
  normalizarCpf,
  normalizarCodigo,
  gerarCodigoOtp,
  mascaraEmail,
  mascaraTelefone,
  emailValido,
  sugestaoEmail,
  enviarCodigoPorEmail,
  enviarCodigoPorSms,
} from "../utils/appMobileAuth.js";

const router = express.Router();

// ============================================================================
// 1. POST /solicitar-codigo
// Solicita código OTP por e-mail ou SMS (pré-login, sem token).
// ============================================================================
router.post("/solicitar-codigo", async (req, res) => {
  console.log(
    "[APP_PAIS_LOGIN][SOLICITAR-CODIGO] body:",
    JSON.stringify(req.body ?? null)
  );
  const db = pool;
  const cpf = normalizarCpf(req.body?.cpf);
  const canal = String(req.body?.canal || "email").toLowerCase();

  if (!cpf) return res.status(400).json({ message: "CPF é obrigatório." });

  // Demo Apple App Store
  if (cpf === "00000000019") {
    console.log("[APP_PAIS_LOGIN][DEMO] Conta revisão Apple — bypass");
    return res.json({ ok: true });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, email, telefone_celular, status_global, termos_aceitos_em
       FROM responsaveis WHERE cpf = ? LIMIT 1`,
      [cpf]
    );
    if (!rows.length) {
      return res.status(404).json({ message: "Responsável não encontrado." });
    }

    const responsavel = rows[0];
    const email = String(responsavel.email || "").trim();
    const telefone = String(responsavel.telefone_celular || "").trim();
    const status = String(responsavel.status_global || "")
      .trim()
      .toUpperCase();

    if (status === "PENDENTE") {
      return res.status(403).json({
        code: "CREDENCIAL_PENDENTE",
        message:
          "Seu credenciamento ainda não foi liberado. Procure a secretaria da escola do estudante ou solicite ao responsável já credenciado para liberar seu acesso.",
      });
    }

    // Verifica vínculos ativos em dois passos distintos (evita loop TERMO_PENDENTE)
    const [[{ totalVinculos, comConsentimento }]] = await db.query(
      `SELECT
         COUNT(*) AS totalVinculos,
         SUM(consentimento_imagem = 1) AS comConsentimento
       FROM responsaveis_alunos
       WHERE responsavel_id = ? AND ativo = 1`,
      [responsavel.id]
    );

    if (totalVinculos === 0) {
      return res.status(403).json({
        code: "SEM_VINCULO_ATIVO",
        message:
          "Cadastro encontrado, porém sem vínculo ativo com estudante. Procure a secretaria da escola ou solicite ao responsável já credenciado que libere seu acesso.",
      });
    }

    if ((comConsentimento ?? 0) === 0) {
      return res.status(403).json({
        code: "TERMO_PENDENTE",
        message:
          "Para acessar o EDUCA MOBILE, você precisa assinar o Termo de Consentimento Específico. Você pode assinar digitalmente agora, ou comparecer à escola para assinar fisicamente.",
      });
    }

    // Regra anti-sequestro de OTP: e-mail do body só prevalece no 1º acesso ou se cadastro inválido
    const primeiroAcesso = !responsavel.termos_aceitos_em;
    const emailBancoOk = emailValido(email) && !sugestaoEmail(email);
    const podeCorrigirEmail = primeiroAcesso || !emailBancoOk;

    const reqEmail = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    if (reqEmail && !emailValido(reqEmail)) {
      return res.status(422).json({
        code: "EMAIL_INVALIDO",
        message:
          "E-mail inválido. Confira se digitou corretamente (ex: nome@gmail.com).",
        pode_corrigir_email: true,
      });
    }
    if (reqEmail && podeCorrigirEmail) {
      const sugerido = sugestaoEmail(reqEmail);
      if (sugerido) {
        return res.status(422).json({
          code: "EMAIL_INVALIDO",
          message: `Confira o e-mail digitado. Você quis dizer ${sugerido}?`,
          sugestao: sugerido,
          pode_corrigir_email: true,
        });
      }
    }
    const finalEmail =
      podeCorrigirEmail && reqEmail
        ? reqEmail
        : emailBancoOk
        ? email.toLowerCase()
        : "";

    if (canal === "email" && !finalEmail) {
      return res.status(403).json({
        code: "PRECISA_EMAIL",
        message: email
          ? "O e-mail cadastrado na escola parece incorreto. Informe um e-mail válido para receber o código de acesso."
          : "Informe seu e-mail para receber o código de acesso.",
        email_invalido: !!email && !emailBancoOk,
        tem_sms: !!(telefone && process.env.TWILIO_SID),
        telefone_mascara: mascaraTelefone(telefone) || null,
      });
    }

    if (canal === "sms") {
      if (!process.env.TWILIO_SID) {
        return res.status(503).json({
          code: "SMS_NAO_CONFIGURADO",
          message: "Envio por SMS temporariamente indisponível. Use e-mail.",
        });
      }
      return res.status(202).json({
        code: "CONFIRMAR_TELEFONE",
        message: telefone
          ? "Confirme ou atualize o número de celular para receber o código."
          : "Informe seu número de celular para receber o código por SMS.",
        telefone_mascara: mascaraTelefone(telefone) || null,
        tem_telefone: !!telefone,
      });
    }

    // Rate limit: máximo 6 códigos / 10 min por responsável
    const [[recentes]] = await db.query(
      `SELECT COUNT(*) AS n
       FROM app_pais_codigos
       WHERE responsavel_id = ?
         AND criado_em >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)`,
      [responsavel.id]
    );
    if (Number(recentes?.n) >= 6) {
      return res.status(429).json({
        code: "MUITAS_TENTATIVAS",
        message:
          "Muitas solicitações de código. Aguarde alguns minutos e tente novamente.",
      });
    }

    const codigo = gerarCodigoOtp();
    const destino = canal === "sms" ? telefone : finalEmail;

    const [ins] = await db.query(
      `INSERT INTO app_pais_codigos (responsavel_id, codigo, canal, destino, expiracao)
       VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [responsavel.id, codigo, canal, destino]
    );

    try {
      if (canal === "sms") {
        await enviarCodigoPorSms(telefone, codigo);
      } else {
        await enviarCodigoPorEmail(finalEmail, codigo);
      }
    } catch (sendErr) {
      await db
        .query("DELETE FROM app_pais_codigos WHERE id = ?", [ins.insertId])
        .catch(() => {});
      const tipo = sendErr?.tipo || "PROVEDOR_INDISPONIVEL";
      console.error(
        `[ALERTA][APP_PAIS_LOGIN][EMAIL-OTP] resp=${responsavel.id} tipo=${tipo} destino=${mascaraEmail(
          finalEmail
        )} err=${sendErr?.message}`
      );

      if (tipo === "DESTINO_INVALIDO") {
        return res.status(422).json({
          code: "EMAIL_INVALIDO",
          message:
            "Não foi possível enviar o código para este e-mail. Confira se está correto e tente novamente.",
          pode_corrigir_email: podeCorrigirEmail,
        });
      }
      return res.status(503).json({
        code: "EMAIL_INDISPONIVEL",
        message:
          "Não conseguimos enviar o e-mail agora. Tente novamente em alguns minutos. Se o problema persistir, procure a secretaria da escola.",
      });
    }

    return res.json({
      ok: true,
      canal,
      destino_mascara:
        canal === "sms"
          ? mascaraTelefone(telefone)
          : mascaraEmail(finalEmail),
      pode_corrigir_email: canal === "email" ? podeCorrigirEmail : false,
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /solicitar-codigo:", error);
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao enviar código. Tente novamente." });
  }
});

// ============================================================================
// 2. POST /salvar-email — salva e-mail do responsável antes do login (legado)
// ============================================================================
router.post("/salvar-email", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.body?.cpf);
  const emailRaw = String(req.body?.email || "")
    .trim()
    .toLowerCase();

  if (!cpf) return res.status(400).json({ message: "CPF é obrigatório." });
  if (!emailValido(emailRaw)) {
    return res.status(400).json({ message: "Informe um e-mail válido." });
  }

  try {
    const [[resp]] = await db.query(
      "SELECT id, email, termos_aceitos_em FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    if (!resp) {
      return res.status(404).json({ message: "Responsável não encontrado." });
    }

    // Impede sobrescrita não autenticada em conta já ativa com e-mail válido
    const emailAtual = String(resp.email || "").trim();
    const contaJaAtivaComEmailValido =
      Boolean(resp.termos_aceitos_em) &&
      emailValido(emailAtual) &&
      !sugestaoEmail(emailAtual);
    if (contaJaAtivaComEmailValido) {
      return res.status(403).json({
        code: "TROCA_EXIGE_AUTENTICACAO",
        message:
          "Para alterar o e-mail de uma conta já ativa, acesse o menu Perfil após entrar no aplicativo ou procure a secretaria da escola.",
      });
    }

    await db.query("UPDATE responsaveis SET email = ? WHERE id = ?", [
      emailRaw,
      resp.id,
    ]);
    console.log(
      `[APP_PAIS_LOGIN][SALVAR-EMAIL] E-mail atualizado para responsável ${resp.id}`
    );

    return res.json({
      ok: true,
      message: "E-mail salvo com sucesso.",
      email_mascara: mascaraEmail(emailRaw),
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /salvar-email:", error);
    return res
      .status(500)
      .json({ message: "Erro ao salvar e-mail. Tente novamente." });
  }
});

// ============================================================================
// 3. POST /salvar-telefone — salva celular do responsável no 1º acesso
// ============================================================================
router.post("/salvar-telefone", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.body?.cpf);
  const telRaw = String(req.body?.telefone || "")
    .replace(/\D/g, "")
    .trim();

  if (!cpf) return res.status(400).json({ message: "CPF é obrigatório." });
  if (!telRaw || telRaw.length < 10 || telRaw.length > 11) {
    return res
      .status(400)
      .json({ message: "Informe um número de celular válido (com DDD)." });
  }

  try {
    const [[resp]] = await db.query(
      "SELECT id, telefone_celular, termos_aceitos_em FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    if (!resp) {
      return res.status(404).json({ message: "Responsável não encontrado." });
    }

    const telAtual = String(resp.telefone_celular || "").replace(/\D/g, "");
    if (resp.termos_aceitos_em && telAtual.length >= 10) {
      return res.status(403).json({
        code: "TROCA_EXIGE_AUTENTICACAO",
        message:
          "Para alterar o celular de uma conta já ativa, utilize o menu Perfil após entrar no aplicativo.",
      });
    }

    await db.query(
      "UPDATE responsaveis SET telefone_celular = ? WHERE id = ?",
      [telRaw, resp.id]
    );
    console.log(
      `[APP_PAIS_LOGIN][SALVAR-TEL] Telefone atualizado para responsável ${resp.id}`
    );

    return res.json({
      ok: true,
      message: "Telefone salvo com sucesso.",
      telefone_mascara: mascaraTelefone(telRaw),
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /salvar-telefone:", error);
    return res
      .status(500)
      .json({ message: "Erro ao salvar telefone. Tente novamente." });
  }
});

// ============================================================================
// 4. POST /verificar-codigo — verifica OTP e retorna JWT de sessão
// ============================================================================
router.post("/verificar-codigo", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.body?.cpf);
  const codigo = normalizarCodigo(req.body?.codigo);

  if (!cpf || !codigo) {
    return res.status(400).json({ message: "CPF e código são obrigatórios." });
  }

  // Demo Apple App Store
  if (cpf === "00000000019" && codigo === "000000") {
    try {
      const [[demoResp]] = await db.query(
        "SELECT id, nome, cpf, email FROM responsaveis WHERE cpf = '00000000019' LIMIT 1"
      );
      if (!demoResp) {
        return res.status(500).json({ message: "Conta demo não configurada." });
      }
      return res.json({
        ok: true,
        token: gerarTokenSessaoResponsavel(demoResp),
        expires_in: APP_PAIS_JWT_EXPIRES_IN_SECONDS,
        responsavel: demoResp,
      });
    } catch {
      return res.status(500).json({ message: "Erro na conta demo." });
    }
  }

  try {
    const [[responsavel]] = await db.query(
      "SELECT id, nome, cpf, email FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    if (!responsavel) {
      return res.status(404).json({ message: "Responsável não encontrado." });
    }

    const [[registro]] = await db.query(
      `SELECT * FROM app_pais_codigos
       WHERE responsavel_id = ? AND codigo = ?
       ORDER BY id DESC LIMIT 1`,
      [responsavel.id, codigo]
    );
    if (!registro) return res.status(400).json({ message: "Código inválido." });
    if (new Date(registro.expiracao) < new Date()) {
      return res.status(400).json({ message: "Código expirado." });
    }

    await db.query(
      "UPDATE app_pais_codigos SET usado_em = NOW() WHERE id = ?",
      [registro.id]
    );

    // Persiste o e-mail/telefone somente após confirmação do OTP
    if (
      registro.canal === "email" &&
      registro.destino &&
      responsavel.email !== registro.destino
    ) {
      await db.query("UPDATE responsaveis SET email = ? WHERE id = ?", [
        registro.destino,
        responsavel.id,
      ]);
      console.log(
        `[APP_PAIS_LOGIN] E-mail confirmado e salvo: ${registro.destino} -> responsavel ${responsavel.id}`
      );
    } else if (registro.canal === "sms" && registro.destino) {
      const [[telAtual]] = await db.query(
        "SELECT telefone_celular FROM responsaveis WHERE id = ?",
        [responsavel.id]
      );
      if (telAtual && telAtual.telefone_celular !== registro.destino) {
        await db.query(
          "UPDATE responsaveis SET telefone_celular = ? WHERE id = ?",
          [registro.destino, responsavel.id]
        );
        console.log(
          `[APP_PAIS_LOGIN] Telefone confirmado e salvo: ${registro.destino} -> responsavel ${responsavel.id}`
        );
      }
    }

    const [[vinculoAtivo]] = await db.query(
      `SELECT 1 FROM responsaveis_alunos
       WHERE responsavel_id = ? AND ativo = 1 LIMIT 1`,
      [responsavel.id]
    );
    if (!vinculoAtivo && cpf !== "00000000019") {
      return res.status(403).json({
        message:
          "Cadastro encontrado, porém sem vínculo ativo com aluno. Procure a secretaria da escola para regularizar o credenciamento.",
        code: "SEM_VINCULO_ATIVO",
      });
    }

    const [[respEnriquecido]] = await db.query(
      `SELECT id, nome, cpf, email, telefone_celular, termos_aceitos_em
       FROM responsaveis WHERE id = ? LIMIT 1`,
      [responsavel.id]
    );

    const [[{ totalVinculos, comConsentimento }]] = await db.query(
      `SELECT
         COUNT(*) AS totalVinculos,
         SUM(consentimento_imagem = 1) AS comConsentimento
       FROM responsaveis_alunos
       WHERE responsavel_id = ? AND ativo = 1`,
      [responsavel.id]
    );

    const termos_pendentes = !respEnriquecido.termos_aceitos_em;
    const consentimento_pendente =
      totalVinculos > 0 && (comConsentimento ?? 0) === 0;

    const token = gerarTokenSessaoResponsavel(responsavel);
    return res.json({
      ok: true,
      token,
      expires_in: APP_PAIS_JWT_EXPIRES_IN_SECONDS,
      responsavel: {
        id: respEnriquecido.id,
        nome: respEnriquecido.nome,
        cpf: respEnriquecido.cpf,
        email: respEnriquecido.email,
        telefone_celular: respEnriquecido.telefone_celular,
      },
      termos_pendentes,
      consentimento_pendente,
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /verificar-codigo:", error);
    return res.status(500).json({
      ok: false,
      message: "Erro ao verificar código. Tente novamente.",
    });
  }
});

// ============================================================================
// 5. GET /credencial/contexto — checa se CPF existe e se há master disponível
// ============================================================================
router.get("/credencial/contexto", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.query?.cpf);
  if (!cpf) return res.status(400).json({ message: "CPF é obrigatório." });

  try {
    const [[resp]] = await db.query(
      "SELECT id FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    const [masters] = await db.query(
      `SELECT DISTINCT escola_id
       FROM responsaveis_alunos
       WHERE ativo = 1 AND principal = 1 AND pode_autorizar_terceiros = 1
       ORDER BY escola_id ASC`
    );

    return res.json({
      ok: true,
      cpf_existe: !!resp,
      tem_master: masters.length > 0,
      escolas_master: masters.map((m) => m.escola_id),
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /credencial/contexto:", error);
    return res
      .status(500)
      .json({ message: "Erro ao consultar contexto de credenciamento." });
  }
});

// ============================================================================
// 6. POST /credencial/pre-cadastro — registra CPF para finalização posterior
// ============================================================================
router.post("/credencial/pre-cadastro", async (req, res) => {
  const db = pool;
  const cpfNorm = normalizarCpf(req.body?.cpf);
  if (!cpfNorm) return res.status(400).json({ message: "CPF é obrigatório." });

  try {
    const [[existente]] = await db.query(
      "SELECT id FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpfNorm]
    );
    if (existente?.id) {
      return res.json({
        ok: true,
        cpf: cpfNorm,
        responsavel_id: existente.id,
        ja_existia: true,
      });
    }

    await db.query(
      `INSERT INTO responsaveis (cpf, nome, email, status_global)
       VALUES (?, 'PENDENTE', NULL, 'ATIVO')`,
      [cpfNorm]
    );
    const [[novo]] = await db.query(
      "SELECT id FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpfNorm]
    );
    return res.json({
      ok: true,
      cpf: cpfNorm,
      responsavel_id: novo?.id || null,
      ja_existia: false,
    });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /credencial/pre-cadastro:", error);
    return res
      .status(500)
      .json({ message: "Erro ao registrar pré-cadastro." });
  }
});

// ============================================================================
// 7. POST /credencial/solicitar — abre solicitação de credenciamento
// ============================================================================
router.post("/credencial/solicitar", async (req, res) => {
  const db = pool;
  const { cpf, nome, email } = req.body || {};
  if (!cpf || !nome) {
    return res.status(400).json({ message: "CPF e nome são obrigatórios." });
  }

  try {
    const cpfNorm = normalizarCpf(cpf);
    const [masters] = await db.query(
      `SELECT DISTINCT escola_id
       FROM responsaveis_alunos
       WHERE ativo = 1 AND principal = 1 AND pode_autorizar_terceiros = 1
       ORDER BY escola_id ASC`
    );
    if (!masters.length) {
      return res.status(403).json({
        status: "SEM_MASTER",
        message:
          "Procure a secretaria da escola para realizar o credenciamento.",
      });
    }

    await db.query(
      `INSERT INTO responsaveis (cpf, nome, email, status_global)
       VALUES (?, ?, ?, 'ATIVO')
       ON DUPLICATE KEY UPDATE nome = VALUES(nome), email = VALUES(email)`,
      [cpfNorm, String(nome).toUpperCase(), email || null]
    );
    const [[respRow]] = await db.query(
      "SELECT id FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpfNorm]
    );
    return res.json({ ok: true, responsavel_id: respRow?.id });
  } catch (error) {
    console.error("[APP_PAIS_LOGIN] Erro em /credencial/solicitar:", error);
    return res
      .status(500)
      .json({ message: "Erro ao abrir solicitação de credenciamento." });
  }
});

// ============================================================================
// 8. GET /consentimento/pre-login?cpf=...
// Carrega os alunos vinculados ao CPF antes do primeiro login (sem token).
// ============================================================================
router.get("/consentimento/pre-login", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.query?.cpf);
  if (!cpf) {
    return res.status(400).json({ ok: false, message: "CPF obrigatório." });
  }

  try {
    const [[resp]] = await db.query(
      "SELECT id, nome, cpf FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    if (!resp) {
      return res
        .status(404)
        .json({ ok: false, message: "Responsável não encontrado." });
    }

    const [alunos] = await db.query(
      `SELECT ra.aluno_id, a.estudante AS nome, ra.consentimento_imagem
       FROM responsaveis_alunos ra
       INNER JOIN alunos a ON a.id = ra.aluno_id
       WHERE ra.responsavel_id = ? AND ra.ativo = 1
       ORDER BY a.estudante ASC`,
      [resp.id]
    );

    return res.json({
      ok: true,
      responsavel: { id: resp.id, nome: resp.nome, cpf: resp.cpf },
      alunos: alunos.map((a) => ({
        aluno_id: a.aluno_id,
        nome: a.nome,
        consentimento_imagem: !!a.consentimento_imagem,
      })),
    });
  } catch (error) {
    console.error(
      "[APP_PAIS_LOGIN] Erro em GET /consentimento/pre-login:",
      error
    );
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao carregar dados." });
  }
});

// ============================================================================
// 9. POST /consentimento/pre-login
// Registra consentimento LGPD antes do primeiro login usando CPF.
// ============================================================================
router.post("/consentimento/pre-login", async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.body?.cpf);
  if (!cpf) {
    return res.status(400).json({ ok: false, message: "CPF obrigatório." });
  }

  const {
    aluno_ids = [],
    checkboxes = {},
    versao_termo = "3.0",
    device_id = null,
    plataforma = null,
    termo_lido_em = null,
  } = req.body || {};

  if (!Array.isArray(aluno_ids) || aluno_ids.length === 0) {
    return res
      .status(400)
      .json({ ok: false, message: "aluno_ids é obrigatório." });
  }

  const requiredBoxes = [
    "fotografia_cadastro",
    "imagem_sistema",
    "template_biometrico",
    "sistemas_seguranca",
    "app_educa_mobile",
    "captura_educa_capture",
  ];
  const faltando = requiredBoxes.filter((k) => !checkboxes[k]);
  if (faltando.length > 0) {
    return res.status(400).json({
      ok: false,
      message: "Todos os 6 checkboxes são obrigatórios.",
    });
  }

  let conn = null;
  let inTransaction = false;

  try {
    const [[resp]] = await db.query(
      "SELECT id, nome, cpf FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );
    if (!resp) {
      return res
        .status(404)
        .json({ ok: false, message: "Responsável não encontrado." });
    }

    const responsavel_id = resp.id;
    const ipAddress =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || null;
    const userAgent = req.headers["user-agent"] || null;
    const alunoIdsNum = aluno_ids.map(Number);

    const [vinculos] = await db.query(
      `SELECT ra.aluno_id, ra.escola_id, ra.consentimento_imagem, a.estudante AS aluno_nome
       FROM responsaveis_alunos ra
       INNER JOIN alunos a ON a.id = ra.aluno_id
       WHERE ra.responsavel_id = ?
         AND ra.aluno_id IN (${alunoIdsNum.map(() => "?").join(",")})
         AND ra.ativo = 1`,
      [responsavel_id, ...alunoIdsNum]
    );

    if (vinculos.length === 0) {
      return res
        .status(403)
        .json({ ok: false, message: "Nenhum vínculo ativo encontrado." });
    }

    const pendentes = vinculos.filter((v) => !v.consentimento_imagem);
    if (pendentes.length === 0) {
      return res.json({
        ok: true,
        message: "Consentimento já registrado.",
        registrados: 0,
      });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    const registrados = [];

    for (const vinculo of pendentes) {
      const {
        aluno_id: alunoId,
        escola_id: escolaId,
        aluno_nome: alunoNome,
      } = vinculo;

      const [logResult] = await conn.query(
        `INSERT INTO consentimentos_log (
          responsavel_id, aluno_id, escola_id,
          responsavel_nome, responsavel_cpf, aluno_nome,
          acao, canal, versao_termo,
          ip_address, user_agent, device_id, plataforma, termo_lido_em,
          chk_fotografia_cadastro, chk_imagem_sistema, chk_template_biometrico,
          chk_sistemas_seguranca, chk_app_educa_mobile, chk_captura_educa_capture
        ) VALUES (?, ?, ?, ?, ?, ?, 'CONCEDER', 'DIGITAL_APP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          responsavel_id,
          alunoId,
          escolaId,
          resp.nome,
          resp.cpf || "",
          alunoNome,
          versao_termo,
          ipAddress,
          userAgent,
          device_id,
          plataforma,
          termo_lido_em ? new Date(termo_lido_em) : null,
          checkboxes.fotografia_cadastro ? 1 : 0,
          checkboxes.imagem_sistema ? 1 : 0,
          checkboxes.template_biometrico ? 1 : 0,
          checkboxes.sistemas_seguranca ? 1 : 0,
          checkboxes.app_educa_mobile ? 1 : 0,
          checkboxes.captura_educa_capture ? 1 : 0,
        ]
      );

      await conn.query(
        `UPDATE responsaveis_alunos
         SET consentimento_imagem       = 1,
             consentimento_imagem_em    = NOW(),
             consentimento_imagem_por   = NULL,
             consentimento_canal        = 'DIGITAL_APP',
             consentimento_versao_termo = ?,
             consentimento_log_id       = ?
         WHERE responsavel_id = ? AND escola_id = ? AND aluno_id = ? AND ativo = 1`,
        [versao_termo, logResult.insertId, responsavel_id, escolaId, alunoId]
      );

      registrados.push(alunoId);
    }

    await conn.commit();
    inTransaction = false;

    console.log(
      `[APP_PAIS_LOGIN][PRE-LOGIN-CONSENT] CPF=${cpf} registrou consentimento para ${registrados.length} aluno(s)`
    );

    return res.json({
      ok: true,
      message: "Consentimento digital registrado com sucesso.",
      registrados: registrados.length,
      aluno_ids: registrados,
    });
  } catch (error) {
    if (inTransaction && conn) {
      await conn.rollback().catch(() => {});
    }
    console.error(
      "[APP_PAIS_LOGIN] Erro em POST /consentimento/pre-login:",
      error
    );
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao registrar consentimento." });
  } finally {
    if (conn) conn.release();
  }
});

// ============================================================================
// 10. POST /telemetria/evento — Ingestão de métricas de uso e cliques em cards
// ============================================================================
router.post("/telemetria/evento", async (req, res) => {
  const db = pool;
  try {
    const {
      evento,
      perfil,
      modulo,
      card_id,
      card_label,
      tela,
      escola_id,
      aluno_id,
      turma_id,
      serie,
      turma_nome,
      plataforma,
      metadados,
    } = req.body || {};

    if (!evento) {
      return res
        .status(400)
        .json({ ok: false, message: "Evento é obrigatório." });
    }

    let usuario_id = req.body?.usuario_id || null;
    let perfilFinal = perfil || "DESCONHECIDO";
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      try {
        const decoded = verificarJwtMobile(authHeader.split(" ")[1]);
        if (decoded?.tipo === "ALUNO") {
          usuario_id = decoded.aluno_id;
          perfilFinal = "ALUNO";
        } else if (decoded?.responsavel_id) {
          usuario_id = decoded.responsavel_id;
          perfilFinal = "RESPONSAVEL";
        }
      } catch {
        // Telemetria aceita evento anônimo caso token tenha expirado
      }
    }

    await db.query(
      `INSERT INTO app_telemetria_eventos (
        escola_id, aluno_id, turma_id, serie, turma_nome,
        perfil, usuario_id, evento, modulo, card_id,
        card_label, tela, plataforma, metadados
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        escola_id || null,
        aluno_id || null,
        turma_id || null,
        serie || null,
        turma_nome || null,
        perfilFinal,
        usuario_id || null,
        String(evento).slice(0, 50),
        modulo ? String(modulo).slice(0, 50) : null,
        card_id ? String(card_id).slice(0, 50) : null,
        card_label ? String(card_label).slice(0, 100) : null,
        tela ? String(tela).slice(0, 50) : null,
        plataforma ? String(plataforma).slice(0, 20) : null,
        metadados ? JSON.stringify(metadados) : null,
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error("[APP_PAIS_LOGIN] Erro em /telemetria/evento:", err?.message);
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao gravar telemetria." });
  }
});

// ============================================================================
// 11. GET /telemetria/conferencia — Consulta eventos gravados para verificação
// ============================================================================
router.get("/telemetria/conferencia", async (_req, res) => {
  const db = pool;
  try {
    const [eventos] = await db.query(
      `SELECT id, escola_id, aluno_id, usuario_id, perfil, evento, modulo, card_label, tela, plataforma, serie, turma_nome, created_at
       FROM app_telemetria_eventos
       ORDER BY id DESC
       LIMIT 25`
    );
    const [[totalRow]] = await db.query(
      "SELECT COUNT(*) AS total FROM app_telemetria_eventos"
    );
    return res.json({ ok: true, total: totalRow?.total || 0, eventos });
  } catch (err) {
    console.error(
      "[APP_PAIS_LOGIN] Erro em /telemetria/conferencia:",
      err?.message
    );
    return res.status(500).json({ ok: false, message: err?.message });
  }
});

export default router;
