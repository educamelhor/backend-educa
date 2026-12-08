// routes/plataforma_contadores.js
// ============================================================================
// EDUCA.MELHOR — Gestão CEO de Contadores & Escritórios Contábeis Multi-Unidade
// Escopo exigido: autenticarToken + exigirEscopo("plataforma")
// ============================================================================

import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import pool from "../db.js";
import {
  ensureContabilidadeSchema,
  sincronizarUexRegionais,
  ativarModuloFinanceiroPdafUnidade,
  obterTabelaPrecificacaoContabil,
} from "../services/contabilidadeSchemaService.js";

const router = express.Router();

function sha256(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

function limparDigitos(val) {
  return String(val || "").replace(/\D/g, "");
}

function nowPlusHours(hours) {
  const d = new Date();
  d.setHours(d.getHours() + hours);
  return d;
}

async function enviarEmailConviteContador({ nome, escritorioNome, email, conviteToken }) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) return false;

  const basePortal = String(
    process.env.FRONTEND_URL || "https://sistemaeducamelhor.com.br"
  ).replace(/\/+$/, "");
  const linkAtivacao = `${basePortal}/ativar-diretor?token=${encodeURIComponent(conviteToken)}`;

  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(SMTP_PORT),
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
    await transporter.sendMail({
      from: `"Educa.Melhor" <${SMTP_USER}>`,
      to: email,
      subject: `Convite de Acesso Contábil (PDAF) — ${escritorioNome}`,
      text: `Olá, ${nome}!\n\nSeu escritório (${escritorioNome}) foi pré-cadastrado no portal Educa.Melhor para gestão multi-unidade da Prestação de Contas PDAF.\n\nAtive sua conta em até 72h pelo link abaixo:\n${linkAtivacao}\n\nEquipe Educa.Melhor`,
      html: `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:14px;border:1px solid #e2e8f0">
        <h2 style="color:#0f172a;margin:0 0 8px">Educa.Melhor • Portal Contábil PDAF</h2>
        <p style="color:#334155;font-size:14px;line-height:1.5">Olá, <strong>${nome}</strong>!</p>
        <p style="color:#475569;font-size:14px;line-height:1.5">
          Seu escritório (<strong>${escritorioNome}</strong>) foi pré-cadastrado na plataforma <strong>Educa.Melhor</strong> para gestão multi-unidade da Prestação de Contas PDAF (Escolas Públicas UExL e Regionais UExR).
        </p>
        <div style="margin:20px 0;text-align:center">
          <a href="${linkAtivacao}" style="display:inline-block;padding:12px 24px;background:#059669;color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;font-size:14px">
            Ativar Minha Conta Contábil
          </a>
        </div>
        <p style="color:#64748b;font-size:12px;line-height:1.4">
          Este link é válido por 72 horas. Na ativação, um código de segurança (OTP) será enviado para este mesmo e-mail.
        </p>
      </div>`,
    });
    return true;
  } catch (err) {
    console.warn("[PLATAFORMA_CONTADORES][SMTP_CONVITE] Aviso:", err?.message);
    return false;
  }
}

async function registrarAuditoriaCeo(req, acao, alvoTipo, alvoId, detalhes = {}) {
  const db = req.db || pool;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS plataforma_auditoria (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        ator_id INT DEFAULT NULL,
        ator_email VARCHAR(180) DEFAULT NULL,
        acao VARCHAR(100) NOT NULL,
        alvo_tipo VARCHAR(60) NOT NULL,
        alvo_id INT DEFAULT NULL,
        detalhes JSON DEFAULT NULL,
        ip VARCHAR(80) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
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
  } catch (err) {
    console.warn("[AUDITORIA_CONTADORES] Aviso:", err?.message);
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// 1) LISTAR ESCRITÓRIOS CONTÁBEIS + CARTEIRA + CATÁLOGO DE UNIDADES (UExL / UExR)
// GET /api/plataforma/contadores
// ══════════════════════════════════════════════════════════════════════════════
router.get("/", async (req, res) => {
  const db = req.db || pool;
  try {
    await ensureContabilidadeSchema(db);
    await sincronizarUexRegionais(db);

    const [escritoriosRows] = await db.query(`
      SELECT
        ec.*,
        DATE_FORMAT(ec.cortesia_ate, '%Y-%m-%d') AS cortesia_ate_iso,
        u.id AS usuario_id,
        u.nome AS contador_nome,
        u.cpf AS contador_cpf,
        u.email AS contador_email,
        u.ativo AS contador_ativo,
        u.desligado_em AS contador_desligado_em,
        c.usado_em AS convite_usado_em,
        c.expira_em AS convite_expira_em
      FROM escritorios_contabeis ec
      LEFT JOIN usuarios u ON u.id = (
        SELECT u2.id
          FROM usuarios u2
         WHERE u2.escritorio_id = ec.id
           AND u2.perfil = 'contador'
           AND u2.desligado_em IS NULL
         ORDER BY (u2.cargo_contabil = 'titular') DESC, u2.id ASC
         LIMIT 1
      )
      LEFT JOIN (
        SELECT uc.usuario_id, uc.usado_em, uc.expira_em
          FROM usuarios_convites uc
          INNER JOIN (
            SELECT usuario_id, MAX(id) AS max_id
              FROM usuarios_convites
             GROUP BY usuario_id
          ) latest ON uc.id = latest.max_id
      ) c ON c.usuario_id = u.id
      ORDER BY (ec.status = 'encerrado') ASC, ec.id DESC
    `);

    const [vinculosRows] = await db.query(`
      SELECT
        v.id,
        v.escritorio_id,
        v.escola_id,
        v.regional_id,
        v.tipo_unidade,
        v.ciclo,
        v.valor_contratado,
        v.status_vinculo,
        v.origem_ativacao,
        DATE_FORMAT(v.cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
        DATE_FORMAT(v.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
        e.nome AS nome_unidade,
        e.apelido AS apelido_unidade,
        e.cnpj AS cnpj_unidade,
        COALESCE(e.eh_uex_regional, 0) AS eh_uex_regional,
        COALESCE(r.apelido, r.codigo_cre, r.nome) AS regional_label
      FROM contabilidade_vinculos v
      JOIN escolas e ON e.id = v.escola_id
      LEFT JOIN regionais r ON r.id = COALESCE(v.regional_id, e.regional_id)
      WHERE v.status_vinculo != 'ENCERRADO'
      ORDER BY e.eh_uex_regional DESC, COALESCE(e.apelido, e.nome) ASC
    `);

    const vinculosPorEscritorio = new Map();
    const vinculoAtivoPorUnidade = new Map();

    for (const v of vinculosRows || []) {
      const escId = Number(v.escritorio_id);
      if (!vinculosPorEscritorio.has(escId)) vinculosPorEscritorio.set(escId, []);
      vinculosPorEscritorio.get(escId).push(v);

      if (v.status_vinculo === "ATIVO") {
        vinculoAtivoPorUnidade.set(Number(v.escola_id), v);
      }
    }

    const mapaNomeEscritorio = new Map();
    for (const ec of escritoriosRows || []) {
      mapaNomeEscritorio.set(Number(ec.id), ec.nome_exibicao);
    }

    const escritorios = (escritoriosRows || []).map((ec) => {
      const lista = vinculosPorEscritorio.get(Number(ec.id)) || [];
      const ativos = lista.filter((v) => v.status_vinculo === "ATIVO");
      const aguardando = lista.filter((v) => v.status_vinculo === "AGUARDANDO_PAGAMENTO");
      const vencidos = lista.filter((v) => v.status_vinculo === "VENCIDO_BLOQUEADO");

      let mrrNormalizado = 0;
      if (!ec.cortesia_ceo) {
        for (const v of ativos) {
          const val = Number(v.valor_contratado || 0);
          if (v.ciclo === "ANUAL") mrrNormalizado += val / 12;
          else if (v.ciclo === "SEMESTRAL") mrrNormalizado += val / 6;
          else mrrNormalizado += val;
        }
      }

      let situacaoConta = "pendente";
      if (ec.status === "bloqueado") situacaoConta = "bloqueado";
      else if (ec.status === "encerrado") situacaoConta = "encerrado";
      else if (Number(ec.contador_ativo) === 1) situacaoConta = "ativo";

      const conviteExpirado =
        situacaoConta === "pendente" &&
        ec.convite_expira_em &&
        new Date(ec.convite_expira_em) < new Date();

      return {
        ...ec,
        cortesia_ceo: Boolean(ec.cortesia_ceo),
        situacao_conta: situacaoConta,
        convite_expirado: Boolean(conviteExpirado),
        vinculos: lista,
        resumo_carteira: {
          total_ativas: ativos.length,
          escolas_ativas: ativos.filter((v) => Number(v.eh_uex_regional) === 0).length,
          regionais_ativas: ativos.filter((v) => Number(v.eh_uex_regional) === 1).length,
          aguardando_pagamento: aguardando.length,
          vencidas: vencidos.length,
          mrr_normalizado: Number(mrrNormalizado.toFixed(2)),
        },
      };
    });

    // Catálogo completo de unidades elegíveis ao PDAF (Escolas Públicas UExL + Regionais CRE UExR)
    const [unidadesRows] = await db.query(`
      SELECT
        e.id,
        e.nome,
        e.apelido,
        e.cnpj,
        e.cidade,
        e.estado,
        e.regional_id,
        COALESCE(e.eh_uex_regional, 0) AS eh_uex_regional,
        COALESCE(r.apelido, r.codigo_cre, r.nome) AS regional_label
      FROM escolas e
      LEFT JOIN regionais r ON r.id = e.regional_id
      WHERE COALESCE(NULLIF(LOWER(TRIM(e.origem)), ''), 'publica') <> 'particular'
        AND COALESCE(LOWER(e.status), 'ativa') <> 'cancelada'
      ORDER BY COALESCE(e.eh_uex_regional, 0) DESC, COALESCE(r.apelido, '') ASC, COALESCE(e.apelido, e.nome) ASC
    `);

    const unidades_catalogo = (unidadesRows || []).map((u) => {
      const vincAtivo = vinculoAtivoPorUnidade.get(Number(u.id));
      return {
        ...u,
        eh_uex_regional: Boolean(u.eh_uex_regional),
        tipo_unidade: u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
        escritorio_ativo_id: vincAtivo ? Number(vincAtivo.escritorio_id) : null,
        escritorio_ativo_nome: vincAtivo
          ? mapaNomeEscritorio.get(Number(vincAtivo.escritorio_id)) || null
          : null,
      };
    });

    const precificacao = await obterTabelaPrecificacaoContabil(db);

    return res.json({
      ok: true,
      escritorios,
      unidades_catalogo,
      precificacao,
    });
  } catch (err) {
    console.error("[PLATAFORMA_CONTADORES][GET] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar escritórios contábeis." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2) CADASTRAR ESCRITÓRIO CONTÁBIL + PRÉ-CADASTRAR CONTADOR TITULAR (CONVITE 72H)
// POST /api/plataforma/contadores
// ══════════════════════════════════════════════════════════════════════════════
router.post("/", async (req, res) => {
  const db = req.db || pool;
  const body = req.body || {};

  const tipoPessoa = String(body.tipo_pessoa || "PJ").toUpperCase() === "PF" ? "PF" : "PJ";
  const nomeExibicao = String(body.nome_exibicao || "").trim();
  const razaoSocial = String(body.razao_social || nomeExibicao).trim() || null;
  const cpfCnpj = limparDigitos(body.cpf_cnpj);
  const crcRegistro = String(body.crc_registro || "").trim() || null;
  const crcUf = String(body.crc_uf || "DF").trim().toUpperCase().slice(0, 2) || "DF";
  const telefone = String(body.telefone || "").trim() || null;
  const cidade = String(body.cidade || "Brasília").trim() || "Brasília";
  const estado = String(body.estado || "DF").trim().toUpperCase().slice(0, 2) || "DF";
  const cicloPreferido = ["MENSAL", "SEMESTRAL", "ANUAL"].includes(
    String(body.ciclo_preferido || "").toUpperCase()
  )
    ? String(body.ciclo_preferido).toUpperCase()
    : "MENSAL";

  const contadorNome = String(body.contador_nome || nomeExibicao).trim();
  const contadorCpf = limparDigitos(body.contador_cpf || (tipoPessoa === "PF" ? cpfCnpj : ""));
  const contadorEmail = String(body.contador_email || body.email_cobranca || "")
    .trim()
    .toLowerCase();
  const emailCobranca = String(body.email_cobranca || contadorEmail)
    .trim()
    .toLowerCase();

  const cortesiaCeo = body.cortesia_ceo ? 1 : 0;
  const cortesiaAte =
    cortesiaCeo && body.cortesia_ate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.cortesia_ate).slice(0, 10))
      ? String(body.cortesia_ate).slice(0, 10)
      : null;
  const cortesiaMotivo = cortesiaCeo ? String(body.cortesia_motivo || "Parceiro Piloto CEO").trim() : null;

  if (!nomeExibicao) {
    return res.status(400).json({ ok: false, message: "Informe o nome do escritório ou contador." });
  }
  if (!cpfCnpj || (cpfCnpj.length !== 11 && cpfCnpj.length !== 14)) {
    return res.status(400).json({ ok: false, message: "Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido para faturamento." });
  }
  if (!contadorNome) {
    return res.status(400).json({ ok: false, message: "Informe o nome do contador responsável." });
  }
  if (!contadorCpf || contadorCpf.length !== 11) {
    return res.status(400).json({ ok: false, message: "Informe um CPF válido (11 dígitos) para o contador responsável." });
  }
  if (!contadorEmail || !contadorEmail.includes("@")) {
    return res.status(400).json({ ok: false, message: "Informe um e-mail válido para envio do convite e verificação OTP." });
  }

  let conn = null;
  try {
    await ensureContabilidadeSchema(db);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");

    const [[dupDoc]] = await conn.query(
      "SELECT id, nome_exibicao FROM escritorios_contabeis WHERE cpf_cnpj = ? LIMIT 1",
      [cpfCnpj]
    );
    if (dupDoc) {
      await conn.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        message: `Já existe um escritório/contador cadastrado com este CPF/CNPJ (${dupDoc.nome_exibicao}).`,
      });
    }

    const [[dupEmail]] = await conn.query(
      "SELECT id, nome, perfil FROM usuarios WHERE LOWER(email) = ? AND desligado_em IS NULL LIMIT 1",
      [contadorEmail]
    );
    if (dupEmail) {
      await conn.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        message: `O e-mail ${contadorEmail} já está vinculado a outro usuário ativo (${dupEmail.nome}). Use um e-mail exclusivo para o escritório contábil.`,
      });
    }

    const [insEsc] = await conn.query(
      `INSERT INTO escritorios_contabeis
        (tipo_pessoa, nome_exibicao, razao_social, cpf_cnpj, crc_registro, crc_uf,
         email_cobranca, telefone, cidade, estado, ciclo_preferido,
         cortesia_ceo, cortesia_ate, cortesia_motivo, observacoes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ativo')`,
      [
        tipoPessoa,
        nomeExibicao,
        razaoSocial,
        cpfCnpj,
        crcRegistro,
        crcUf,
        emailCobranca,
        telefone,
        cidade,
        estado,
        cicloPreferido,
        cortesiaCeo,
        cortesiaAte,
        cortesiaMotivo,
        body.observacoes ? String(body.observacoes).trim() : null,
      ]
    );
    const escritorioId = insEsc.insertId;

    // Pré-cadastra usuário com ativo = 0 até ativar convite com OTP no e-mail
    const placeholderHash = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10);
    const [insUser] = await conn.query(
      `INSERT INTO usuarios
        (nome, cpf, email, celular, senha_hash, perfil, escola_id, escritorio_id, cargo_contabil, ativo)
       VALUES (?, ?, ?, ?, ?, 'contador', 0, ?, 'titular', 0)`,
      [contadorNome, contadorCpf, contadorEmail, telefone, placeholderHash, escritorioId]
    );
    const usuarioId = insUser.insertId;

    const conviteToken = crypto.randomBytes(24).toString("hex");
    const tokenHash = sha256(conviteToken);
    const expiraEm = nowPlusHours(72);

    await conn.query(
      `INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em)
       VALUES (?, ?, ?)`,
      [usuarioId, tokenHash, expiraEm]
    );

    // Se o CEO já selecionou unidades iniciais para vincular na criação
    const unidadesIniciais = Array.isArray(body.unidades_iniciais_ids)
      ? [...new Set(body.unidades_iniciais_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
      : [];

    if (unidadesIniciais.length > 0) {
      const ph = unidadesIniciais.map(() => "?").join(", ");
      const [uRows] = await conn.query(
        `SELECT id, regional_id, COALESCE(eh_uex_regional, 0) AS eh_uex_regional
           FROM escolas
          WHERE id IN (${ph})
            AND COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') <> 'particular'`,
        unidadesIniciais
      );

      const ativarDireto = Boolean(cortesiaCeo || body.ativar_vinculos_ceo);
      for (const u of uRows || []) {
        await conn.query(
          `INSERT INTO contabilidade_vinculos
            (escritorio_id, escola_id, regional_id, tipo_unidade, ciclo, valor_contratado,
             status_vinculo, origem_ativacao, cobertura_inicio, cobertura_fim)
           VALUES (?, ?, ?, ?, ?, 0.00, ?, ?,
             ${ativarDireto ? "CURDATE()" : "NULL"},
             ${ativarDireto ? "COALESCE(?, DATE_ADD(CURDATE(), INTERVAL 365 DAY))" : "NULL"}
           )`,
          ativarDireto
            ? [
                escritorioId,
                u.id,
                u.regional_id || null,
                u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
                cicloPreferido,
                "ATIVO",
                cortesiaCeo ? "CORTESIA_CEO" : "MANUAL_CEO",
                cortesiaAte,
              ]
            : [
                escritorioId,
                u.id,
                u.regional_id || null,
                u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
                cicloPreferido,
                "AGUARDANDO_PAGAMENTO",
                "CHECKOUT_ASAAS",
              ]
        );
        if (ativarDireto) {
          await ativarModuloFinanceiroPdafUnidade(conn, u.id);
        }
      }
    }

    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "contador.pre_cadastrar", "escritorio_contabil", escritorioId, {
      nome_exibicao: nomeExibicao,
      cpf_cnpj: cpfCnpj,
      contador_nome: contadorNome,
      contador_email: contadorEmail,
      cortesia_ceo: Boolean(cortesiaCeo),
      unidades_iniciais: unidadesIniciais.length,
    });

    const emailEnviado = await enviarEmailConviteContador({
      nome: contadorNome,
      escritorioNome: nomeExibicao,
      email: contadorEmail,
      conviteToken,
    });

    return res.status(201).json({
      ok: true,
      escritorio_id: escritorioId,
      usuario_id: usuarioId,
      nome: contadorNome,
      escritorio_nome: nomeExibicao,
      email: contadorEmail,
      papel_label: `Contador(a) Responsável (${nomeExibicao})`,
      convite_token: conviteToken,
      expira_em: expiraEm,
      email_convite_enviado: emailEnviado,
      message: emailEnviado
        ? "Escritório contábil pré-cadastrado e convite enviado por e-mail!"
        : "Escritório contábil pré-cadastrado com sucesso!",
    });
  } catch (err) {
    try {
      if (conn) await conn.query("ROLLBACK");
    } catch {}
    console.error("[PLATAFORMA_CONTADORES][POST] Erro:", err);
    if (err?.code === "ER_DUP_ENTRY") {
      const m = String(err.message || "").toLowerCase();
      return res.status(409).json({
        ok: false,
        message: m.includes("cpf")
          ? "Este CPF já possui vínculo global cadastrado. Utilize outro CPF para o contador de teste."
          : "Este documento ou e-mail já está cadastrado em outro escritório.",
      });
    }
    return res.status(500).json({
      ok: false,
      message: "Erro interno ao pré-cadastrar escritório contábil.",
    });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3) EDITAR ESCRITÓRIO CONTÁBIL / CORTESIA CEO
// PUT /api/plataforma/contadores/:id
// ══════════════════════════════════════════════════════════════════════════════
router.put("/:id", async (req, res) => {
  const db = req.db || pool;
  const id = Number(req.params.id);
  const body = req.body || {};

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID do escritório inválido." });
  }

  try {
    await ensureContabilidadeSchema(db);
    const [[atual]] = await db.query(
      "SELECT * FROM escritorios_contabeis WHERE id = ? LIMIT 1",
      [id]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Escritório contábil não encontrado." });
    }

    const nomeExibicao =
      body.nome_exibicao !== undefined ? String(body.nome_exibicao).trim() : atual.nome_exibicao;
    if (!nomeExibicao) {
      return res.status(400).json({ ok: false, message: "Nome do escritório não pode ficar vazio." });
    }

    const cpfCnpj =
      body.cpf_cnpj !== undefined ? limparDigitos(body.cpf_cnpj) : atual.cpf_cnpj;
    if (!cpfCnpj || (cpfCnpj.length !== 11 && cpfCnpj.length !== 14)) {
      return res.status(400).json({ ok: false, message: "CPF/CNPJ inválido." });
    }

    const cortesiaCeo =
      body.cortesia_ceo !== undefined ? (body.cortesia_ceo ? 1 : 0) : atual.cortesia_ceo;
    const cortesiaAte =
      body.cortesia_ate !== undefined
        ? body.cortesia_ate && /^\d{4}-\d{2}-\d{2}$/.test(String(body.cortesia_ate).slice(0, 10))
          ? String(body.cortesia_ate).slice(0, 10)
          : null
        : atual.cortesia_ate;

    await db.query(
      `UPDATE escritorios_contabeis
          SET tipo_pessoa = ?,
              nome_exibicao = ?,
              razao_social = ?,
              cpf_cnpj = ?,
              crc_registro = ?,
              crc_uf = ?,
              email_cobranca = ?,
              telefone = ?,
              cidade = ?,
              estado = ?,
              ciclo_preferido = ?,
              cortesia_ceo = ?,
              cortesia_ate = ?,
              cortesia_motivo = ?,
              observacoes = ?
        WHERE id = ?`,
      [
        body.tipo_pessoa === "PF" || body.tipo_pessoa === "PJ" ? body.tipo_pessoa : atual.tipo_pessoa,
        nomeExibicao,
        body.razao_social !== undefined ? String(body.razao_social).trim() || null : atual.razao_social,
        cpfCnpj,
        body.crc_registro !== undefined ? String(body.crc_registro).trim() || null : atual.crc_registro,
        body.crc_uf !== undefined ? String(body.crc_uf).trim().toUpperCase().slice(0, 2) || "DF" : atual.crc_uf,
        body.email_cobranca !== undefined
          ? String(body.email_cobranca).trim().toLowerCase()
          : atual.email_cobranca,
        body.telefone !== undefined ? String(body.telefone).trim() || null : atual.telefone,
        body.cidade !== undefined ? String(body.cidade).trim() || "Brasília" : atual.cidade,
        body.estado !== undefined ? String(body.estado).trim().toUpperCase().slice(0, 2) || "DF" : atual.estado,
        ["MENSAL", "SEMESTRAL", "ANUAL"].includes(String(body.ciclo_preferido || "").toUpperCase())
          ? String(body.ciclo_preferido).toUpperCase()
          : atual.ciclo_preferido,
        cortesiaCeo,
        cortesiaCeo ? cortesiaAte : null,
        cortesiaCeo
          ? String(body.cortesia_motivo ?? atual.cortesia_motivo ?? "Parceiro Piloto CEO").trim()
          : null,
        body.observacoes !== undefined ? String(body.observacoes || "").trim() || null : atual.observacoes,
        id,
      ]
    );

    // Atualiza dados do contador titular vinculado (se enviado)
    if (body.contador_nome || body.contador_email || body.contador_cpf) {
      const [[titular]] = await db.query(
        `SELECT id, nome, email, cpf
           FROM usuarios
          WHERE escritorio_id = ? AND perfil = 'contador' AND desligado_em IS NULL
          ORDER BY (cargo_contabil = 'titular') DESC, id ASC
          LIMIT 1`,
        [id]
      );
      if (titular) {
        await db.query(
          `UPDATE usuarios
              SET nome = ?,
                  email = ?,
                  cpf = ?
            WHERE id = ?`,
          [
            body.contador_nome ? String(body.contador_nome).trim() : titular.nome,
            body.contador_email ? String(body.contador_email).trim().toLowerCase() : titular.email,
            body.contador_cpf ? limparDigitos(body.contador_cpf) : titular.cpf,
            titular.id,
          ]
        );
      }
    }

    await registrarAuditoriaCeo(req, "contador.editar", "escritorio_contabil", id, {
      nome_exibicao: nomeExibicao,
      cortesia_ceo: Boolean(cortesiaCeo),
    });

    return res.json({ ok: true, message: "Escritório contábil atualizado com sucesso." });
  } catch (err) {
    console.error("[PLATAFORMA_CONTADORES][PUT] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar escritório contábil." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 4) REGENERAR LINK DE CONVITE (72H) PARA CONTADOR PENDENTE
// POST /api/plataforma/contadores/:id/regenerar-convite
// ══════════════════════════════════════════════════════════════════════════════
router.post("/:id/regenerar-convite", async (req, res) => {
  const db = req.db || pool;
  const id = Number(req.params.id);

  try {
    await ensureContabilidadeSchema(db);
    const [[row]] = await db.query(
      `SELECT ec.id AS escritorio_id, ec.nome_exibicao,
              u.id AS usuario_id, u.nome, u.email, u.ativo
         FROM escritorios_contabeis ec
         JOIN usuarios u ON u.escritorio_id = ec.id AND u.perfil = 'contador' AND u.desligado_em IS NULL
        WHERE ec.id = ?
        ORDER BY (u.cargo_contabil = 'titular') DESC, u.id ASC
        LIMIT 1`,
      [id]
    );

    if (!row) {
      return res.status(404).json({ ok: false, message: "Contador vinculado não encontrado." });
    }
    if (Number(row.ativo) === 1) {
      return res.status(409).json({
        ok: false,
        message: "Este contador já ativou a conta e acessa normalmente por e-mail e senha.",
      });
    }

    await db.query(
      "UPDATE usuarios_convites SET expira_em = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE usuario_id = ? AND usado_em IS NULL",
      [row.usuario_id]
    );

    const conviteToken = crypto.randomBytes(24).toString("hex");
    const tokenHash = sha256(conviteToken);
    const expiraEm = nowPlusHours(72);

    await db.query(
      `INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em)
       VALUES (?, ?, ?)`,
      [row.usuario_id, tokenHash, expiraEm]
    );

    const emailEnviado = await enviarEmailConviteContador({
      nome: row.nome,
      escritorioNome: row.nome_exibicao,
      email: row.email,
      conviteToken,
    });

    await registrarAuditoriaCeo(req, "contador.regenerar_convite", "escritorio_contabil", id, {
      usuario_id: row.usuario_id,
      email: row.email,
      email_enviado: emailEnviado,
    });

    return res.json({
      ok: true,
      nome: row.nome,
      email: row.email,
      escritorio_nome: row.nome_exibicao,
      papel_label: `Contador(a) Responsável (${row.nome_exibicao})`,
      convite_token: conviteToken,
      expira_em: expiraEm,
      email_convite_enviado: emailEnviado,
    });
  } catch (err) {
    console.error("[PLATAFORMA_CONTADORES][REGENERAR_CONVITE] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao regenerar convite." });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 5) BLOQUEAR / REATIVAR / ENCERRAR ESCRITÓRIO CONTÁBIL
// PATCH /api/plataforma/contadores/:id/status
// ══════════════════════════════════════════════════════════════════════════════
router.patch("/:id/status", async (req, res) => {
  const db = req.db || pool;
  const id = Number(req.params.id);
  const novoStatus = String(req.body?.status || "").trim().toLowerCase();

  if (!["ativo", "bloqueado", "encerrado"].includes(novoStatus)) {
    return res.status(400).json({ ok: false, message: "Status inválido." });
  }

  let conn = null;
  try {
    await ensureContabilidadeSchema(db);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");

    await conn.query("UPDATE escritorios_contabeis SET status = ? WHERE id = ?", [novoStatus, id]);

    if (novoStatus === "bloqueado") {
      await conn.query(
        "UPDATE usuarios SET ativo = 0 WHERE escritorio_id = ? AND perfil = 'contador' AND desligado_em IS NULL",
        [id]
      );
    } else if (novoStatus === "ativo") {
      // Reativa apenas quem já havia concluído convite
      await conn.query(
        `UPDATE usuarios u
            SET u.ativo = 1
          WHERE u.escritorio_id = ?
            AND u.perfil = 'contador'
            AND u.desligado_em IS NULL
            AND EXISTS (
              SELECT 1 FROM usuarios_convites uc
               WHERE uc.usuario_id = u.id AND uc.usado_em IS NOT NULL
            )`,
        [id]
      );
    } else if (novoStatus === "encerrado") {
      await conn.query(
        "UPDATE usuarios SET ativo = 0, desligado_em = NOW() WHERE escritorio_id = ? AND perfil = 'contador' AND desligado_em IS NULL",
        [id]
      );
      await conn.query(
        `UPDATE contabilidade_vinculos
            SET status_vinculo = 'ENCERRADO',
                encerrado_em = NOW(),
                encerrado_motivo = 'Escritório encerrado pelo CEO'
          WHERE escritorio_id = ? AND status_vinculo != 'ENCERRADO'`,
        [id]
      );
    }

    await conn.query("COMMIT");
    await registrarAuditoriaCeo(req, `contador.status.${novoStatus}`, "escritorio_contabil", id, {
      status: novoStatus,
    });

    return res.json({ ok: true, message: `Status atualizado para '${novoStatus}'.` });
  } catch (err) {
    try {
      if (conn) await conn.query("ROLLBACK");
    } catch {}
    console.error("[PLATAFORMA_CONTADORES][STATUS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao alterar status do escritório." });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 6) GERENCIAR VÍNCULOS DE UNIDADES (ESCOLAS UExL / REGIONAIS UExR) PELO CEO
// PUT /api/plataforma/contadores/:id/vinculos
// Permite ao CEO vincular, transferir (substituir contador) ou desvincular unidades
// ══════════════════════════════════════════════════════════════════════════════
router.put("/:id/vinculos", async (req, res) => {
  const db = req.db || pool;
  const escritorioId = Number(req.params.id);
  const body = req.body || {};

  const vincularIds = Array.isArray(body.vincular_ids)
    ? [...new Set(body.vincular_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];
  const desvincularIds = Array.isArray(body.desvincular_ids)
    ? [...new Set(body.desvincular_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];
  const ativarImediatoCeo = body.ativar_imediato_ceo !== false; // padrão true quando operado pelo CEO
  const permitirTransferencia = Boolean(body.permitir_transferencia);
  const diasCobertura = Math.max(1, Math.min(730, Number(body.dias_cobertura || 30)));

  if (!escritorioId || Number.isNaN(escritorioId)) {
    return res.status(400).json({ ok: false, message: "Escritório inválido." });
  }
  if (vincularIds.length === 0 && desvincularIds.length === 0) {
    return res.status(400).json({ ok: false, message: "Nenhuma alteração de vínculo selecionada." });
  }

  let conn = null;
  try {
    await ensureContabilidadeSchema(db);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");

    const [[esc]] = await conn.query(
      "SELECT id, nome_exibicao, ciclo_preferido, cortesia_ceo FROM escritorios_contabeis WHERE id = ? LIMIT 1",
      [escritorioId]
    );
    if (!esc) {
      await conn.query("ROLLBACK");
      return res.status(404).json({ ok: false, message: "Escritório contábil não encontrado." });
    }

    if (desvincularIds.length > 0) {
      const ph = desvincularIds.map(() => "?").join(", ");
      await conn.query(
        `UPDATE contabilidade_vinculos
            SET status_vinculo = 'ENCERRADO',
                encerrado_em = NOW(),
                encerrado_motivo = 'Desvinculado pelo CEO'
          WHERE escritorio_id = ?
            AND escola_id IN (${ph})
            AND status_vinculo != 'ENCERRADO'`,
        [escritorioId, ...desvincularIds]
      );
    }

    if (vincularIds.length > 0) {
      const ph = vincularIds.map(() => "?").join(", ");
      const [unidades] = await conn.query(
        `SELECT id, nome, apelido, regional_id, COALESCE(eh_uex_regional, 0) AS eh_uex_regional
           FROM escolas
          WHERE id IN (${ph})
            AND COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') <> 'particular'`,
        vincularIds
      );

      for (const u of unidades || []) {
        // Verifica se outro escritório já está ATIVO nesta unidade
        const [[conflito]] = await conn.query(
          `SELECT v.id, ec.nome_exibicao
             FROM contabilidade_vinculos v
             JOIN escritorios_contabeis ec ON ec.id = v.escritorio_id
            WHERE v.escola_id = ?
              AND v.escritorio_id <> ?
              AND v.status_vinculo = 'ATIVO'
            LIMIT 1`,
          [u.id, escritorioId]
        );

        if (conflito) {
          if (!permitirTransferencia) {
            await conn.query("ROLLBACK");
            return res.status(409).json({
              ok: false,
              code: "UNIDADE_EM_OUTRO_ESCRITORIO",
              message: `A unidade "${u.apelido || u.nome}" já está vinculada ao escritório "${conflito.nome_exibicao}". Marque a opção "Autorizar transferência de escritório" para substituí-lo.`,
            });
          }
          await conn.query(
            `UPDATE contabilidade_vinculos
                SET status_vinculo = 'ENCERRADO',
                    encerrado_em = NOW(),
                    encerrado_motivo = ?
              WHERE id = ?`,
            [`Transferido pelo CEO para ${esc.nome_exibicao}`, conflito.id]
          );
        }

        // Evita duplicar vínculo aberto no mesmo escritório
        const [[jaExiste]] = await conn.query(
          `SELECT id
             FROM contabilidade_vinculos
            WHERE escritorio_id = ?
              AND escola_id = ?
              AND status_vinculo != 'ENCERRADO'
            LIMIT 1`,
          [escritorioId, u.id]
        );

        const statusNovo = ativarImediatoCeo ? "ATIVO" : "AGUARDANDO_PAGAMENTO";
        const origemAtiv = esc.cortesia_ceo
          ? "CORTESIA_CEO"
          : ativarImediatoCeo
          ? "MANUAL_CEO"
          : "CHECKOUT_ASAAS";

        if (jaExiste) {
          await conn.query(
            `UPDATE contabilidade_vinculos
                SET status_vinculo = ?,
                    origem_ativacao = ?,
                    cobertura_inicio = CASE WHEN ? = 'ATIVO' THEN COALESCE(cobertura_inicio, CURDATE()) ELSE cobertura_inicio END,
                    cobertura_fim = CASE WHEN ? = 'ATIVO' THEN DATE_ADD(CURDATE(), INTERVAL ? DAY) ELSE cobertura_fim END
              WHERE id = ?`,
            [statusNovo, origemAtiv, statusNovo, statusNovo, diasCobertura, jaExiste.id]
          );
        } else {
          await conn.query(
            `INSERT INTO contabilidade_vinculos
              (escritorio_id, escola_id, regional_id, tipo_unidade, ciclo, valor_contratado,
               status_vinculo, origem_ativacao, cobertura_inicio, cobertura_fim)
             VALUES (?, ?, ?, ?, ?, 0.00, ?, ?,
               ${ativarImediatoCeo ? "CURDATE()" : "NULL"},
               ${ativarImediatoCeo ? "DATE_ADD(CURDATE(), INTERVAL ? DAY)" : "NULL"}
             )`,
            ativarImediatoCeo
              ? [
                  escritorioId,
                  u.id,
                  u.regional_id || null,
                  u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
                  esc.ciclo_preferido || "MENSAL",
                  statusNovo,
                  origemAtiv,
                  diasCobertura,
                ]
              : [
                  escritorioId,
                  u.id,
                  u.regional_id || null,
                  u.eh_uex_regional ? "REGIONAL_UEXR" : "ESCOLA_UEXL",
                  esc.ciclo_preferido || "MENSAL",
                  statusNovo,
                  origemAtiv,
                ]
          );
        }

        if (ativarImediatoCeo) {
          await ativarModuloFinanceiroPdafUnidade(conn, u.id);
        }
      }
    }

    await conn.query("COMMIT");
    await registrarAuditoriaCeo(req, "contador.gerenciar_vinculos", "escritorio_contabil", escritorioId, {
      vincular_ids: vincularIds,
      desvincular_ids: desvincularIds,
      ativar_imediato_ceo: ativarImediatoCeo,
      permitir_transferencia: permitirTransferencia,
    });

    return res.json({
      ok: true,
      message: "Carteira de unidades do escritório atualizada com sucesso!",
    });
  } catch (err) {
    try {
      if (conn) await conn.query("ROLLBACK");
    } catch {}
    console.error("[PLATAFORMA_CONTADORES][VINCULOS] Erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar vínculos do escritório." });
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") conn.release();
  }
});

export default router;
