// routes/plataforma.js
import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { randomInt } from "crypto";
import { ensureContabilidadeSchema, sincronizarUexRegionais } from "../services/contabilidadeSchemaService.js";
import { listarEscolasCatalogoOficialCre } from "../services/catalogoEscolasSeedf.js";
import {
  resolverMacroCreRegional,
  prepararEscolasRegionalParaPareamento,
  parearNomeDodfComEscolasRegional,
} from "../services/pdafDodfExtractor.js";

const router = express.Router();

// ======================================================
// Secrets (separar plataforma do tenant é o ideal)
// - PLATFORM_JWT_SECRET: token do CEO (plataforma)
// - JWT_SECRET: já existe no seu projeto, usado no restante
// ======================================================
const PLATFORM_JWT_SECRET = process.env.PLATFORM_JWT_SECRET || process.env.JWT_SECRET;

// ======================================================
// Helpers
// ======================================================
function sha256(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

function nowPlusHours(hours) {
  const d = new Date();
  d.setHours(d.getHours() + hours);
  return d;
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj?.[k] !== undefined) out[k] = obj[k];
  return out;
}

// Helper: enviar OTP por e-mail
async function enviarCodigoEmail(email, codigo) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
    console.error("[PLATAFORMA] SMTP não configurado — OTP não enviado.");
    throw new Error("SMTP_NAO_CONFIGURADO");
  }
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST, port: Number(SMTP_PORT),
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  await transporter.sendMail({
    from: `"Educa.Melhor" <${SMTP_USER}>`,
    to: email,
    subject: "Código de Verificação — Educa.Melhor",
    text: `Seu código de verificação é: ${codigo}\n\nEste código expira em 5 minutos.`,
    html: `<div style="font-family:sans-serif;max-width:400px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:12px">
      <h2 style="color:#1e40af;margin-bottom:8px">Educa.Melhor</h2>
      <p style="color:#475569">Seu código de verificação é:</p>
      <div style="font-size:32px;font-weight:900;letter-spacing:6px;color:#0f172a;text-align:center;padding:16px;background:#fff;border-radius:8px;border:1px solid #e2e8f0;margin:12px 0">${codigo}</div>
      <p style="color:#94a3b8;font-size:12px">Este código expira em 5 minutos.</p>
    </div>`,
  });
}


// ======================================================
// ⚠️ LEGADO REMOVIDO (autenticação própria /login + token type:"platform")
// A partir de agora, o acesso à plataforma é feito via:
//   POST /api/auth-plataforma/login
//   POST /api/auth-plataforma/confirmar  -> JWT com scope:"plataforma"
// E o guard é aplicado no server.js:
//   autenticarToken + exigirEscopo("plataforma")
// ======================================================
// 1.5) LISTAR ESCOLAS (CEO)
// GET /api/plataforma/escolas
// Retorna lista completa para o painel global
// ======================================================
let _regionaisSchemaReady = false;
async function ensureRegionaisSchema(db) {
  if (_regionaisSchemaReady) return;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS regionais (
        id INT AUTO_INCREMENT PRIMARY KEY,
        nome VARCHAR(255) NOT NULL,
        apelido VARCHAR(120) DEFAULT NULL,
        codigo_cre VARCHAR(40) DEFAULT NULL,
        cnpj VARCHAR(30) DEFAULT NULL,
        endereco VARCHAR(255) DEFAULT NULL,
        cidade VARCHAR(120) DEFAULT NULL,
        estado VARCHAR(2) DEFAULT 'DF',
        tipo JSON DEFAULT NULL,
        origem VARCHAR(30) DEFAULT 'publica',
        status VARCHAR(30) DEFAULT 'ativa',
        telefone VARCHAR(40) DEFAULT NULL,
        email VARCHAR(160) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    try { await db.query("ALTER TABLE escolas ADD COLUMN regional_id INT DEFAULT NULL"); } catch {}
    try { await db.query("ALTER TABLE usuarios ADD COLUMN regional_id INT DEFAULT NULL"); } catch {}
    try { await db.query("ALTER TABLE usuarios ADD COLUMN cargo_regional VARCHAR(60) DEFAULT NULL"); } catch {}
    // Higieniza legado: todas as escolas criadas anteriormente sem origem explícita pertencem à rede pública
    try {
      await db.query("UPDATE escolas SET origem = 'publica' WHERE origem IS NULL OR TRIM(origem) = ''");
    } catch {}
    _regionaisSchemaReady = true;
  } catch (err) {
    console.error("[PLATAFORMA][ensureRegionaisSchema] erro:", err?.message);
  }
}

const PAPEIS_REGIONAIS_LABELS = {
  coordenador_regional: "Coordenador(a) Geral da Regional",
  chefe_unieb: "Chefe de Educação Básica (UNIEB)",
  chefe_uniplat: "Chefe de Planejamento e Tecnologia (UNIPLAT)",
  chefe_unigep: "Chefe de Gestão de Pessoas (UNIGEP)",
  chefe_uniae: "Chefe de Infraestrutura e Apoio (UNIAE)",
  chefe_uniag: "Chefe de Administração Geral (UNIAG)",
};

router.get("/escolas", async (req, res) => {
  const db = req.db;

  try {
    await ensureRegionaisSchema(db);
    await ensureContabilidadeSchema(db);
    const [rows] = await db.query(
      `
      SELECT
        e.id,
        e.nome,
        e.apelido,
        e.cnpj,
        e.endereco,
        e.cidade,
        e.estado,
        e.tipo,
        COALESCE(NULLIF(LOWER(TRIM(e.origem)), ''), 'publica') AS origem,
        e.status,
        e.telefone,
        e.regional_id,
        r.nome AS regional_nome,
        r.apelido AS regional_apelido,
        e.created_at,
        (SELECT dir.nome FROM usuarios dir
         WHERE dir.escola_id = e.id AND dir.perfil = 'diretor'
         ORDER BY (dir.ativo = 1) DESC, dir.id DESC
         LIMIT 1) AS diretor,
        (SELECT cmd.nome FROM usuarios cmd
         WHERE cmd.escola_id = e.id AND cmd.perfil IN ('diretor_disciplinar', 'comandante', 'militar', 'disciplinar')
         ORDER BY (cmd.ativo = 1) DESC, cmd.id DESC
         LIMIT 1) AS comandante,
        (SELECT ec.nome_exibicao FROM contabilidade_vinculos cv
         JOIN escritorios_contabeis ec ON ec.id = cv.escritorio_id
         WHERE cv.escola_id = e.id AND cv.status_vinculo = 'ATIVO'
         ORDER BY cv.id DESC LIMIT 1) AS escritorio_contabil
      FROM escolas e
      LEFT JOIN regionais r ON r.id = e.regional_id
      WHERE COALESCE(e.eh_uex_regional, 0) = 0
      ORDER BY e.id DESC
      LIMIT 1000
      `
    );

    return res.json({ ok: true, escolas: rows || [] });
  } catch (err) {
    console.error("[PLATAFORMA][LISTAR ESCOLAS] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar escolas." });
  }
});

// ======================================================
// 2) CRIAR ESCOLA (CEO)
// POST /api/plataforma/escolas
// body: { nome, apelido, cidade, estado, tipo, origem, cnpj }
// tipo: JSON array  ex: ["Anos Finais", "CCMDF"]
// origem: "publica" | "particular"
// Retorna: { ok, escola_id }
// Nota: Diretor é vinculado separadamente via
//       POST /api/plataforma/escolas/:escolaId/diretor
// ======================================================
router.post("/escolas", async (req, res) => {
  const db = req.db;
  const body = req.body || {};

  const nome = String(body.nome || "").trim();
  if (!nome) {
    return res.status(400).json({ ok: false, message: "Nome da escola é obrigatório." });
  }

  const apelido  = String(body.apelido || nome).trim();
  const cnpj     = body.cnpj ? String(body.cnpj).trim() : null;
  const cidade   = body.cidade ? String(body.cidade).trim() : null;
  const estado   = body.estado ? String(body.estado).trim().toUpperCase().slice(0, 2) : null;
  const endereco = body.endereco ? String(body.endereco).trim() : null;
  const origem   = body.origem ? String(body.origem).trim().toLowerCase() : "";

  if (!["publica", "particular"].includes(origem)) {
    return res.status(400).json({
      ok: false,
      message: "Selecione obrigatoriamente a natureza da instituição: Pública ou Particular.",
    });
  }

  // Escola particular nunca possui vínculo com Coordenação Regional de Ensino (CRE) nem classificação CCMDF
  const regionalId =
    origem === "particular"
      ? null
      : body.regional_id
      ? Number(body.regional_id) || null
      : null;

  // tipo: array de strings → salva como JSON
  let tipoJson = null;
  if (Array.isArray(body.tipo) && body.tipo.length > 0) {
    const listaTipos = body.tipo
      .map((t) => String(t).trim())
      .filter((t) => Boolean(t) && (origem !== "particular" || t !== "CCMDF"));
    if (listaTipos.length > 0) {
      tipoJson = JSON.stringify(listaTipos);
    }
  }

  try {
    await ensureRegionaisSchema(db);
    const [result] = await db.query(
      `
      INSERT INTO escolas (nome, apelido, cnpj, endereco, cidade, estado, tipo, origem, regional_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [nome, apelido, cnpj, endereco, cidade, estado, tipoJson, origem, regionalId]
    );

    return res.status(201).json({
      ok: true,
      escola_id: result.insertId,
      message: "Escola criada com sucesso.",
    });
  } catch (err) {
    console.error("[PLATAFORMA][CRIAR ESCOLA] erro:", err);

    // Verifica duplicidade de CNPJ
    if (err?.code === "ER_DUP_ENTRY" && String(err?.message || "").includes("cnpj")) {
      return res.status(409).json({ ok: false, message: "Já existe uma escola com este CNPJ." });
    }

    return res.status(500).json({ ok: false, message: "Erro ao criar escola.", detail: err?.message });
  }
});

// ======================================================
// 2.1) EDITAR ESCOLA (CEO)
// PUT /api/plataforma/escolas/:id
// body: { nome, apelido, cidade, estado, tipo, origem, cnpj }
// ======================================================
router.put("/escolas/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const body = req.body || {};

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    await ensureRegionaisSchema(db);
    // Verifica se existe e obtém origem/tipo atuais para blindar regras cruzadas
    const [exists] = await db.query(
      "SELECT id, COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') AS origem, tipo FROM escolas WHERE id = ? LIMIT 1",
      [id]
    );
    if (!exists.length) {
      return res.status(404).json({ ok: false, message: "Escola não encontrada." });
    }

    const sets = [];
    const vals = [];

    let origemEfetiva = exists[0].origem || "publica";
    if (body.origem !== undefined) {
      const origemNorm = String(body.origem || "").trim().toLowerCase();
      if (!["publica", "particular"].includes(origemNorm)) {
        return res.status(400).json({
          ok: false,
          message: "Natureza inválida. Use 'publica' ou 'particular'.",
        });
      }
      origemEfetiva = origemNorm;
      sets.push("origem = ?");
      vals.push(origemNorm);
    }

    if (body.nome !== undefined) {
      const nome = String(body.nome).trim();
      if (!nome) return res.status(400).json({ ok: false, message: "Nome não pode ser vazio." });
      sets.push("nome = ?"); vals.push(nome);
    }
    if (body.apelido !== undefined) { sets.push("apelido = ?"); vals.push(String(body.apelido).trim() || null); }
    if (body.endereco !== undefined) { sets.push("endereco = ?"); vals.push(body.endereco ? String(body.endereco).trim() : null); }
    if (body.cidade !== undefined)  { sets.push("cidade = ?");  vals.push(body.cidade ? String(body.cidade).trim() : null); }
    if (body.estado !== undefined)  { sets.push("estado = ?");  vals.push(body.estado ? String(body.estado).trim().toUpperCase().slice(0,2) : null); }
    if (body.cnpj !== undefined)    { sets.push("cnpj = ?");    vals.push(body.cnpj ? String(body.cnpj).trim() : null); }

    if (origemEfetiva === "particular") {
      sets.push("regional_id = ?");
      vals.push(null);
    } else if (body.regional_id !== undefined) {
      sets.push("regional_id = ?");
      vals.push(body.regional_id ? Number(body.regional_id) || null : null);
    }

    if (body.tipo !== undefined || origemEfetiva === "particular") {
      let baseTipos = [];
      if (body.tipo !== undefined) {
        baseTipos = Array.isArray(body.tipo) ? body.tipo : [];
      } else if (exists[0].tipo) {
        try {
          const parsed = typeof exists[0].tipo === "string" ? JSON.parse(exists[0].tipo) : exists[0].tipo;
          if (Array.isArray(parsed)) baseTipos = parsed;
        } catch {}
      }
      const filtrados = baseTipos
        .map((t) => String(t).trim())
        .filter((t) => Boolean(t) && (origemEfetiva !== "particular" || t !== "CCMDF"));
      const tipoJson = filtrados.length > 0 ? JSON.stringify(filtrados) : null;
      sets.push("tipo = ?");
      vals.push(tipoJson);
    }

    if (!sets.length) {
      return res.status(400).json({ ok: false, message: "Nenhum campo para atualizar." });
    }

    vals.push(id);
    await db.query(`UPDATE escolas SET ${sets.join(", ")} WHERE id = ?`, vals);

    return res.json({ ok: true, message: "Escola atualizada com sucesso." });
  } catch (err) {
    console.error("[PLATAFORMA][EDITAR ESCOLA] erro:", err);
    if (err?.code === "ER_DUP_ENTRY" && String(err?.message || "").includes("cnpj")) {
      return res.status(409).json({ ok: false, message: "Já existe uma escola com este CNPJ." });
    }
    return res.status(500).json({ ok: false, message: "Erro ao editar escola.", detail: err?.message });
  }
});

// ======================================================
// 2.2) ALTERAR STATUS DA ESCOLA (CEO)
// PATCH /api/plataforma/escolas/:id/status
// body: { status: "ativa" | "bloqueada" | "cancelada" }
// ======================================================
router.patch("/escolas/:id/status", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const novoStatus = String(req.body?.status || "").trim().toLowerCase();

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  const statusValidos = ["ativa", "bloqueada", "cancelada"];
  if (!statusValidos.includes(novoStatus)) {
    return res.status(400).json({ ok: false, message: `Status inválido. Use: ${statusValidos.join(", ")}` });
  }

  try {
    const [rows] = await db.query("SELECT id, status FROM escolas WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ ok: false, message: "Escola não encontrada." });
    }

    const atual = rows[0].status;

    if (atual === novoStatus) {
      return res.json({ ok: true, message: `A escola já está com status '${novoStatus}'.` });
    }

    // Cancelada não pode ser reativada
    if (atual === "cancelada") {
      return res.status(400).json({ ok: false, message: "Escola cancelada não pode ser reativada. Crie uma nova escola." });
    }

    // Para cancelar, nenhum diretor pode estar vinculado (ativo)
    if (novoStatus === "cancelada") {
      const [diretores] = await db.query(
        `SELECT id, nome, perfil FROM usuarios
         WHERE escola_id = ? AND perfil IN ('diretor','diretor_disciplinar') AND ativo = 1`,
        [id]
      );
      if (diretores.length > 0) {
        const nomes = diretores.map(d => d.nome).join(", ");
        return res.status(409).json({
          ok: false,
          message: `Não é possível cancelar esta escola. Ainda há ${diretores.length} diretor(es) vinculado(s): ${nomes}. Cancele ou desvincule os diretores primeiro (menu Diretores).`,
        });
      }
    }

    await db.query("UPDATE escolas SET status = ? WHERE id = ?", [novoStatus, id]);

    return res.json({ ok: true, message: `Status alterado para '${novoStatus}'.` });
  } catch (err) {
    console.error("[PLATAFORMA][STATUS ESCOLA] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao alterar status.", detail: err?.message });
  }
});

// ======================================================
// 2.5) CRIAR DIRETOR(ES) + CONVITE (CEO)
// POST /api/plataforma/escolas/:escolaId/diretor
//
// body: { nome, cpf, email, papel }
//   papel: "diretor" (padrão, escola normal)
//          "diretor_pedagogico" (CCMDF)
//          "diretor_disciplinar" (CCMDF — Comandante)
//
// Regras:
//   • Escola normal → aceita 1 diretor com papel "diretor"
//   • Escola CCMDF  → aceita 2 diretores:
//       "diretor_pedagogico" + "diretor_disciplinar"
// ======================================================
router.post("/escolas/:escolaId/diretor", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.params.escolaId);
  const { nome, email, cpf, papel } = req.body || {};

  const cpfLimpo = String(cpf || "").replace(/\D/g, "");
  const emailNorm = email ? String(email).trim().toLowerCase() : null;

  if (!escolaId || Number.isNaN(escolaId)) {
    return res.status(400).json({ ok: false, message: "escolaId inválido." });
  }
  if (!nome || !cpfLimpo || cpfLimpo.length !== 11) {
    return res.status(400).json({ ok: false, message: "Informe nome e CPF válido (11 dígitos)." });
  }

  // papel padrão = "diretor"
  const papelNorm = String(papel || "diretor").trim().toLowerCase();
  const papeisValidos = ["diretor", "diretor_pedagogico", "diretor_disciplinar"];
  if (!papeisValidos.includes(papelNorm)) {
    return res
      .status(400)
      .json({ ok: false, message: `Papel inválido. Use: ${papeisValidos.join(", ")}` });
  }

  try {
    // 1) Busca dados da escola (incluindo tipo)
    const [escolaRows] = await db.query(
      "SELECT id, nome, tipo FROM escolas WHERE id = ? LIMIT 1",
      [escolaId]
    );
    if (!escolaRows.length) {
      return res.status(404).json({ ok: false, message: "Escola não encontrada." });
    }

    const escola = escolaRows[0];

    // Detecta se a escola é CCMDF
    let tiposArr = [];
    if (escola.tipo) {
      try {
        tiposArr = typeof escola.tipo === "string" ? JSON.parse(escola.tipo) : escola.tipo;
      } catch {
        tiposArr = [];
      }
    }
    const isCCMDF = Array.isArray(tiposArr) && tiposArr.includes("CCMDF");

    // 2) Validação do papel vs tipo de escola
    if (!isCCMDF) {
      // Escola normal → só aceita "diretor"
      if (papelNorm !== "diretor") {
        return res.status(400).json({
          ok: false,
          message:
            "Esta escola não é CCMDF. Use papel = 'diretor' para escolas normais.",
        });
      }

      // Verifica se já tem diretor
      const [existentes] = await db.query(
        `SELECT id, nome FROM usuarios
         WHERE escola_id = ? AND perfil = 'diretor' AND ativo = 1
         LIMIT 1`,
        [escolaId]
      );
      if (existentes.length) {
        return res.status(409).json({
          ok: false,
          message: `Esta escola já possui um diretor vinculado: ${existentes[0].nome}.`,
        });
      }
    } else {
      // Escola CCMDF → aceita "diretor_pedagogico" ou "diretor_disciplinar"
      if (papelNorm === "diretor") {
        return res.status(400).json({
          ok: false,
          message:
            "Escola CCMDF exige papel específico: 'diretor_pedagogico' ou 'diretor_disciplinar'.",
        });
      }

      // Perfil no banco: diretor_pedagogico → 'diretor', diretor_disciplinar → 'militar'
      const perfilBanco = papelNorm === "diretor_pedagogico" ? "diretor" : "militar";

      // Verifica se já existe alguém nesse papel
      const [existentes] = await db.query(
        `SELECT id, nome FROM usuarios
         WHERE escola_id = ? AND perfil = ? AND ativo = 1
         LIMIT 1`,
        [escolaId, perfilBanco]
      );
      if (existentes.length) {
        const label = papelNorm === "diretor_pedagogico" ? "Diretor Pedagógico" : "Diretor Disciplinar (Comandante)";
        return res.status(409).json({
          ok: false,
          message: `Já existe ${label} nesta escola: ${existentes[0].nome}.`,
        });
      }
    }

    // 3) Cria o usuário + convite
    const conviteToken = crypto.randomBytes(32).toString("hex");
    const conviteHash = sha256(conviteToken);
    const expiraEm = nowPlusHours(72);
    const senhaProvisoriaHash = await bcrypt.hash(crypto.randomUUID(), 10);

    // Determina o perfil a salvar no banco
    let perfilSalvo = "diretor";
    if (papelNorm === "diretor_disciplinar") {
      // ✅ [GOVERNANÇA v2] Perfil explícito para Diretor Disciplinar
      perfilSalvo = "diretor_disciplinar";
    }

    await db.query("START TRANSACTION");

    const [userIns] = await db.query(
      `
      INSERT INTO usuarios (cpf, nome, email, senha_hash, ativo, perfil, escola_id)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      `,
      [
        cpfLimpo,
        String(nome).trim().toUpperCase(),
        emailNorm,
        senhaProvisoriaHash,
        perfilSalvo,
        escolaId,
      ]
    );

    const usuarioId = userIns.insertId;

    await db.query(
      `
      INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em)
      VALUES (?, ?, ?)
      `,
      [usuarioId, conviteHash, expiraEm]
    );

    await db.query("COMMIT");

    const labelPapel =
      papelNorm === "diretor_pedagogico"
        ? "Diretor Pedagógico"
        : papelNorm === "diretor_disciplinar"
        ? "Diretor Disciplinar (Comandante)"
        : "Diretor";

    return res.status(201).json({
      ok: true,
      usuario_id: usuarioId,
      escola_id: escolaId,
      papel: papelNorm,
      papel_label: labelPapel,
      convite_token: conviteToken,
      expira_em: expiraEm,
    });
  } catch (err) {
    try {
      await db.query("ROLLBACK");
    } catch {}
    console.error("[PLATAFORMA][CRIAR DIRETOR]", err);

    if (err?.code === "ER_DUP_ENTRY") {
      if (String(err.message).includes("cpf")) {
        return res.status(409).json({ ok: false, message: "CPF já cadastrado no sistema." });
      }
      if (String(err.message).includes("email")) {
        return res.status(409).json({ ok: false, message: "E-mail já cadastrado no sistema." });
      }
    }

    return res.status(500).json({
      ok: false,
      message: "Erro ao criar diretor.",
      detail: err.message,
    });
  }
});

// ======================================================
// 2.6) LISTAR DIRETORES (CEO)
// GET /api/plataforma/diretores
// Retorna todos os diretores (perfil in ('diretor','militar'))
// ======================================================
router.get("/diretores", async (req, res) => {
  const db = req.db;
  try {
    const [rows] = await db.query(`
      SELECT
        u.id,
        u.nome,
        u.cpf,
        u.email,
        u.ativo,
        u.perfil,
        u.escola_id,
        e.nome  AS escola_nome,
        e.cidade,
        e.estado,
        e.tipo  AS escola_tipo,
        CASE
          WHEN u.perfil = 'diretor_disciplinar' THEN 'diretor_disciplinar'
          WHEN u.perfil = 'diretor' AND e.tipo LIKE '%CCMDF%' THEN 'diretor_pedagogico'
          ELSE 'diretor'
        END AS papel,
        c.usado_em   AS convite_usado_em,
        c.expira_em  AS convite_expira_em
      FROM usuarios u
      LEFT JOIN escolas e ON e.id = u.escola_id
      LEFT JOIN (
        SELECT uc.usuario_id, uc.usado_em, uc.expira_em
        FROM usuarios_convites uc
        INNER JOIN (
          SELECT usuario_id, MAX(id) AS max_id
          FROM usuarios_convites
          GROUP BY usuario_id
        ) latest ON uc.id = latest.max_id
      ) c ON c.usuario_id = u.id
      WHERE u.perfil IN ('diretor', 'diretor_disciplinar')
      ORDER BY COALESCE(u.escola_id, 999999) DESC, u.perfil ASC
      LIMIT 500
    `);
    return res.json({ ok: true, diretores: rows });
  } catch (err) {
    console.error("[PLATAFORMA][LISTAR DIRETORES] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar diretores." });
  }
});

// ======================================================
// 2.6.1) REGENERAR CÓDIGO DE ACESSO (CEO)
// POST /api/plataforma/diretores/:id/regenerar-codigo
// Gera um novo token de convite (72h), invalida anteriores
// ======================================================
router.post("/diretores/:id/regenerar-codigo", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    // Verifica se é diretor
    const [uRows] = await db.query(
      "SELECT id, nome, perfil, ativo FROM usuarios WHERE id = ? AND perfil IN ('diretor','diretor_disciplinar') LIMIT 1",
      [id]
    );
    if (!uRows.length) {
      return res.status(404).json({ ok: false, message: "Diretor não encontrado." });
    }

    // Verifica se já ativou (existe convite com usado_em preenchido)
    const [convUsado] = await db.query(
      "SELECT id FROM usuarios_convites WHERE usuario_id = ? AND usado_em IS NOT NULL LIMIT 1",
      [id]
    );
    if (convUsado.length) {
      return res.status(409).json({
        ok: false,
        message: "Este diretor já finalizou o cadastro. Não é possível gerar novo código.",
      });
    }

    // Invalida convites antigos não-usados (marca como expirado)
    await db.query(
      "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL AND expira_em > NOW()",
      [id]
    );

    // Gera novo convite
    const conviteToken = crypto.randomBytes(32).toString("hex");
    const conviteHash = sha256(conviteToken);
    const expiraEm = nowPlusHours(72);

    await db.query(
      "INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em) VALUES (?, ?, ?)",
      [id, conviteHash, expiraEm]
    );

    return res.status(201).json({
      ok: true,
      message: "Novo código de acesso gerado com sucesso.",
      convite_token: conviteToken,
      expira_em: expiraEm,
      diretor_nome: uRows[0].nome,
    });
  } catch (err) {
    console.error("[PLATAFORMA][REGENERAR CÓDIGO] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao regenerar código.", detail: err?.message });
  }
});

// ======================================================
// 2.7) EDITAR DIRETOR (CEO)
// PUT /api/plataforma/diretores/:id
// body: { nome, email }
// ======================================================
router.put("/diretores/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const body = req.body || {};

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    const [exists] = await db.query(
      "SELECT id, perfil FROM usuarios WHERE id = ? AND perfil IN ('diretor','diretor_disciplinar') LIMIT 1",
      [id]
    );
    if (!exists.length) {
      return res.status(404).json({ ok: false, message: "Diretor não encontrado." });
    }

    const sets = [];
    const vals = [];

    if (body.nome !== undefined) {
      const nome = String(body.nome).trim();
      if (!nome) return res.status(400).json({ ok: false, message: "Nome não pode ser vazio." });
      sets.push("nome = ?"); vals.push(nome.toUpperCase());
    }
    if (body.email !== undefined) {
      sets.push("email = ?");
      vals.push(body.email ? String(body.email).trim().toLowerCase() : null);
    }

    if (!sets.length) {
      return res.status(400).json({ ok: false, message: "Nenhum campo para atualizar." });
    }

    vals.push(id);
    await db.query(`UPDATE usuarios SET ${sets.join(", ")} WHERE id = ?`, vals);

    return res.json({ ok: true, message: "Diretor atualizado com sucesso." });
  } catch (err) {
    console.error("[PLATAFORMA][EDITAR DIRETOR] erro:", err);
    if (err?.code === "ER_DUP_ENTRY" && String(err.message).includes("email")) {
      return res.status(409).json({ ok: false, message: "E-mail já cadastrado." });
    }
    return res.status(500).json({ ok: false, message: "Erro ao editar diretor.", detail: err?.message });
  }
});

// ======================================================
// 2.8) ALTERAR STATUS DO DIRETOR (CEO)
// PATCH /api/plataforma/diretores/:id/status
// body: { status: "ativo" | "bloqueado" | "cancelado" }
//   ativo     → ativo = 1
//   bloqueado → ativo = 0 (pode reativar)
//   cancelado → ativo = 0 + desvincula (escola_id = NULL)
// ======================================================
router.patch("/diretores/:id/status", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const novoStatus = String(req.body?.status || "").trim().toLowerCase();

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  const statusValidos = ["ativo", "bloqueado", "cancelado"];
  if (!statusValidos.includes(novoStatus)) {
    return res.status(400).json({ ok: false, message: `Status inválido. Use: ${statusValidos.join(", ")}` });
  }

  try {
    const [rows] = await db.query(
      "SELECT id, ativo, perfil, escola_id FROM usuarios WHERE id = ? AND perfil IN ('diretor','diretor_disciplinar') LIMIT 1",
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, message: "Diretor não encontrado." });
    }

    if (novoStatus === "ativo") {
      await db.query("UPDATE usuarios SET ativo = 1 WHERE id = ?", [id]);
      return res.json({ ok: true, message: "Diretor reativado." });
    }

    if (novoStatus === "bloqueado") {
      await db.query("UPDATE usuarios SET ativo = 0 WHERE id = ?", [id]);
      return res.json({ ok: true, message: "Diretor bloqueado." });
    }

    if (novoStatus === "cancelado") {
      // Desativa o diretor (escola_id é NOT NULL, mantém vínculo mas inativo)
      await db.query("UPDATE usuarios SET ativo = 0 WHERE id = ?", [id]);
      return res.json({ ok: true, message: "Diretor cancelado com sucesso." });
    }
  } catch (err) {
    console.error("[PLATAFORMA][STATUS DIRETOR] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao alterar status.", detail: err?.message });
  }
});

// ======================================================
// 2.9) EXCLUIR DIRETOR (CEO)
// DELETE /api/plataforma/diretores/:id
// Só permite excluir diretores inativos (ativo = 0)
// Remove: otp_codes, usuarios_convites, usuarios
// ======================================================
router.delete("/diretores/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    // 1) Verifica se existe e é diretor/diretor_disciplinar
    const [rows] = await db.query(
      "SELECT id, nome, ativo, perfil, escola_id FROM usuarios WHERE id = ? AND perfil IN ('diretor','diretor_disciplinar') LIMIT 1",
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, message: "Diretor não encontrado." });
    }

    const diretor = rows[0];

    // 2) Só permite excluir se inativo
    if (Number(diretor.ativo) === 1) {
      return res.status(409).json({
        ok: false,
        message: "Não é possível excluir um diretor ativo. Desative-o primeiro.",
      });
    }

    // 3) Exclusão em transação
    await db.query("START TRANSACTION");

    // Remove OTPs
    await db.query("DELETE FROM otp_codes WHERE usuario_id = ?", [id]);

    // Remove convites
    await db.query("DELETE FROM usuarios_convites WHERE usuario_id = ?", [id]);

    // Remove o usuário
    await db.query("DELETE FROM usuarios WHERE id = ?", [id]);

    await db.query("COMMIT");

    return res.json({
      ok: true,
      message: `Diretor "${diretor.nome}" excluído permanentemente.`,
    });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][EXCLUIR DIRETOR] erro:", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao excluir diretor.",
      detail: err?.message,
    });
  }
});

// ======================================================
// 3.1) VALIDAR CONVITE (público, sem auth)
// POST /api/plataforma/convites/:token/validar
// Retorna dados do diretor para exibir na tela
// ======================================================
router.post("/convites/:token/validar", async (req, res) => {
  const db = req.db;
  const tokenHash = sha256(req.params.token);
  try {
    const [rows] = await db.query(`
      SELECT c.id AS convite_id, c.usuario_id, c.expira_em, c.usado_em,
             u.nome, u.email, u.perfil, u.escola_id,
             e.nome AS escola_nome,
             CASE
               WHEN u.perfil IN ('militar', 'diretor_disciplinar', 'comandante') THEN 'Comandante (Disciplinar)'
               WHEN u.perfil = 'diretor' AND e.tipo LIKE '%CCMDF%' THEN 'Diretor Pedagógico'
               ELSE 'Diretor'
             END AS papel_label
      FROM usuarios_convites c
      JOIN usuarios u ON u.id = c.usuario_id
      LEFT JOIN escolas e ON e.id = u.escola_id
      WHERE c.token_hash = ? LIMIT 1
    `, [tokenHash]);

    if (!rows.length) return res.status(404).json({ ok: false, message: "Convite inválido." });
    const c = rows[0];
    if (c.usado_em) return res.status(409).json({ ok: false, message: "Este convite já foi utilizado. Faça login normalmente." });
    if (new Date(c.expira_em) < new Date()) return res.status(410).json({ ok: false, message: "Convite expirado. Solicite um novo código ao administrador." });

    return res.json({
      ok: true,
      usuario: {
        nome: c.nome,
        email: c.email,
        perfil: c.perfil,
        papel_label: c.papel_label,
        escola_nome: c.escola_nome,
      },
    });
  } catch (err) {
    console.error("[PLATAFORMA][VALIDAR CONVITE]", err);
    return res.status(500).json({ ok: false, message: "Erro ao validar convite." });
  }
});

// ======================================================
// 3.2) ENVIAR CÓDIGO OTP PARA E-MAIL (público)
// POST /api/plataforma/convites/:token/enviar-codigo
// body: { email } (pode ser diferente do cadastrado pelo CEO)
// ======================================================
router.post("/convites/:token/enviar-codigo", async (req, res) => {
  const db = req.db;
  const tokenHash = sha256(req.params.token);
  const emailInformado = String(req.body?.email || "").trim().toLowerCase();

  if (!emailInformado || !emailInformado.includes("@")) {
    return res.status(400).json({ ok: false, message: "E-mail inválido." });
  }

  try {
    // Valida convite
    const [rows] = await db.query(
      "SELECT id, usuario_id, usado_em, expira_em FROM usuarios_convites WHERE token_hash = ? LIMIT 1",
      [tokenHash]
    );
    if (!rows.length) return res.status(404).json({ ok: false, message: "Convite inválido." });
    const c = rows[0];
    if (c.usado_em) return res.status(409).json({ ok: false, message: "Convite já utilizado." });
    if (new Date(c.expira_em) < new Date()) return res.status(410).json({ ok: false, message: "Convite expirado." });

    // Gera OTP
    const codigo = String(randomInt(100000, 999999));

    // Limpa OTPs anteriores para este usuário
    await db.query("DELETE FROM otp_codes WHERE usuario_id = ?", [c.usuario_id]);

    // Insere novo OTP
    await db.query(
      "INSERT INTO otp_codes (usuario_id, email, codigo, expira_em) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))",
      [c.usuario_id, emailInformado, codigo]
    );

    // Envia e-mail
    try {
      await enviarCodigoEmail(emailInformado, codigo);
    } catch (smtpErr) {
      console.error("[PLATAFORMA][ENVIAR OTP] SMTP falhou:", smtpErr.message);
      // Em dev, retorna o código para facilitar testes
      if (process.env.NODE_ENV === "development") {
        return res.json({ ok: true, message: `Código enviado (dev): ${codigo}`, _dev_codigo: codigo });
      }
      return res.status(500).json({ ok: false, message: "Erro ao enviar e-mail. Verifique o endereço." });
    }

    return res.json({ ok: true, message: "Código de verificação enviado para o e-mail informado." });
  } catch (err) {
    console.error("[PLATAFORMA][ENVIAR CÓDIGO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao enviar código." });
  }
});

// ======================================================
// 3.3) ATIVAR CONVITE COM OTP (público)
// POST /api/plataforma/convites/:token/ativar
// body: { codigo, email, senha }
// ======================================================
router.post("/convites/:token/ativar", async (req, res) => {
  const db = req.db;
  const tokenHash = sha256(req.params.token);
  const { codigo, email, senha } = req.body || {};

  if (!senha || senha.length < 6) return res.status(400).json({ ok: false, message: "Senha inválida (mínimo 6 caracteres)." });
  if (!codigo) return res.status(400).json({ ok: false, message: "Código de verificação é obrigatório." });
  if (!email) return res.status(400).json({ ok: false, message: "E-mail é obrigatório." });

  try {
    // 1) Valida convite
    const [rows] = await db.query(
      "SELECT id AS convite_id, usuario_id, usado_em, expira_em FROM usuarios_convites WHERE token_hash = ? LIMIT 1",
      [tokenHash]
    );
    if (!rows.length) return res.status(404).json({ ok: false, message: "Convite inválido." });
    const convite = rows[0];
    if (convite.usado_em) return res.status(409).json({ ok: false, message: "Convite já utilizado." });
    if (new Date(convite.expira_em) < new Date()) return res.status(410).json({ ok: false, message: "Convite expirado." });

    // 2) Valida OTP
    const [otpRows] = await db.query(
      "SELECT id, codigo, expira_em FROM otp_codes WHERE usuario_id = ? AND email = ? ORDER BY id DESC LIMIT 1",
      [convite.usuario_id, email.trim().toLowerCase()]
    );
    if (!otpRows.length) return res.status(400).json({ ok: false, message: "Código de verificação não encontrado. Envie um novo código." });
    const otp = otpRows[0];
    if (String(otp.codigo) !== String(codigo)) return res.status(400).json({ ok: false, message: "Código incorreto." });
    if (new Date(otp.expira_em) < new Date()) return res.status(410).json({ ok: false, message: "Código expirado. Envie um novo." });

    // 3) Ativa conta
    const senhaHash = await bcrypt.hash(senha, 10);

    await db.query("START TRANSACTION");

    // Atualiza senha, email verificado e ativa
    await db.query(
      "UPDATE usuarios SET senha_hash = ?, email = ?, ativo = 1 WHERE id = ?",
      [senhaHash, email.trim().toLowerCase(), convite.usuario_id]
    );

    // Marca convite como usado
    await db.query("UPDATE usuarios_convites SET usado_em = NOW() WHERE id = ?", [convite.convite_id]);

    // Limpa OTPs
    await db.query("DELETE FROM otp_codes WHERE usuario_id = ?", [convite.usuario_id]);

    await db.query("COMMIT");

    return res.json({ ok: true, message: "Conta ativada com sucesso! Faça login com seu e-mail e senha." });
  } catch (err) {
    try { await db.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][ATIVAR CONVITE]", err);
    return res.status(500).json({ ok: false, message: "Erro ao ativar convite.", detail: err.message });
  }
});

// ======================================================
// DASHBOARD CEO
// GET /api/plataforma/dashboard
// KPIs gerais, escolas recentes, acessos diários, top escolas
// ======================================================
router.get("/dashboard", async (req, res) => {
  const db = req.db;
  try {
    await ensureContabilidadeSchema(db);
    // ── KPIs de Escolas (exclui unidades espelho UExR de Regionais) ──
    const [[{ total_escolas }]] = await db.query("SELECT COUNT(*) AS total_escolas FROM escolas WHERE COALESCE(eh_uex_regional, 0) = 0");
    const [[{ escolas_ativas }]] = await db.query("SELECT COUNT(*) AS escolas_ativas FROM escolas WHERE status = 'ativa' AND COALESCE(eh_uex_regional, 0) = 0");
    const [[{ escolas_bloqueadas }]] = await db.query("SELECT COUNT(*) AS escolas_bloqueadas FROM escolas WHERE status = 'bloqueada' AND COALESCE(eh_uex_regional, 0) = 0");
    const [[{ escolas_canceladas }]] = await db.query("SELECT COUNT(*) AS escolas_canceladas FROM escolas WHERE status = 'cancelada' AND COALESCE(eh_uex_regional, 0) = 0");

    // ── KPIs de Diretores ──
    const [[{ total_diretores }]] = await db.query(
      "SELECT COUNT(*) AS total_diretores FROM usuarios WHERE perfil IN ('diretor','diretor_disciplinar')"
    );
    const [[{ diretores_ativos }]] = await db.query(
      "SELECT COUNT(*) AS diretores_ativos FROM usuarios WHERE perfil IN ('diretor','diretor_disciplinar') AND ativo = 1"
    );

    // ── KPIs de Alunos e Professores ──
    const [[{ total_alunos }]] = await db.query("SELECT COUNT(*) AS total_alunos FROM alunos");
    const [[{ total_professores }]] = await db.query("SELECT COUNT(*) AS total_professores FROM usuarios WHERE perfil = 'professor' AND ativo = 1");

    // ── KPIs de Usuários da Plataforma ──
    const [[{ total_usuarios_plataforma }]] = await db.query("SELECT COUNT(*) AS total_usuarios_plataforma FROM usuarios WHERE ativo = 1");

    // ── Acessos ──
    const [[{ acessos_hoje }]] = await db.query(
      "SELECT COUNT(*) AS acessos_hoje FROM access_log WHERE created_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)"
    );
    const [[{ acessos_7d }]] = await db.query(
      "SELECT COUNT(*) AS acessos_7d FROM access_log WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)"
    );
    const [[{ acessos_30d }]] = await db.query(
      "SELECT COUNT(*) AS acessos_30d FROM access_log WHERE created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)"
    );

    // ── Chamados (tabela pode não existir) ──
    let chamados_abertos = 0;
    let chamados_total = 0;
    try {
      const [[ca]] = await db.query("SELECT COUNT(*) AS n FROM chamados WHERE status = 'aberto'");
      const [[ct]] = await db.query("SELECT COUNT(*) AS n FROM chamados");
      chamados_abertos = ca.n || 0;
      chamados_total = ct.n || 0;
    } catch {
      // tabela chamados ainda não existe — mantém 0
    }

    // ── Escolas sem diretor ativo ──
    const [[{ escolas_sem_diretor }]] = await db.query(`
      SELECT COUNT(*) AS escolas_sem_diretor
      FROM escolas e
      WHERE e.status = 'ativa'
        AND NOT EXISTS (
          SELECT 1 FROM usuarios u
          WHERE u.escola_id = e.id
            AND u.perfil IN ('diretor','diretor_disciplinar')
            AND u.ativo = 1
        )
    `);

    // ── Escolas Recentes (últimas 5) ──
    const [escolas_recentes] = await db.query(`
      SELECT id, nome, apelido, status, cidade, created_at
      FROM escolas
      ORDER BY created_at DESC
      LIMIT 5
    `);

    // ── Acessos Diários (últimos 7 dias) ──
    const [acessos_diarios] = await db.query(`
      SELECT DATE(created_at) AS dia, COUNT(*) AS total
      FROM access_log
      WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
      GROUP BY DATE(created_at)
      ORDER BY dia ASC
    `);

    // ── Top 5 Escolas por acessos nos últimos 30 dias ──
    const [top_escolas] = await db.query(`
      SELECT e.id, e.nome, e.apelido, e.cidade, e.status,
             COUNT(al.id) AS acessos_30d
      FROM escolas e
      LEFT JOIN access_log al
        ON al.escola_id = e.id
        AND al.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
      GROUP BY e.id, e.nome, e.apelido, e.cidade, e.status
      ORDER BY acessos_30d DESC
      LIMIT 5
    `);

    return res.json({
      ok: true,
      kpis: {
        total_escolas: Number(total_escolas),
        escolas_ativas: Number(escolas_ativas),
        escolas_bloqueadas: Number(escolas_bloqueadas),
        escolas_canceladas: Number(escolas_canceladas),
        total_diretores: Number(total_diretores),
        diretores_ativos: Number(diretores_ativos),
        total_alunos: Number(total_alunos),
        total_professores: Number(total_professores),
        total_usuarios_plataforma: Number(total_usuarios_plataforma),
        acessos_hoje: Number(acessos_hoje),
        acessos_7d: Number(acessos_7d),
        acessos_30d: Number(acessos_30d),
        chamados_abertos: Number(chamados_abertos),
        chamados_total: Number(chamados_total),
        escolas_sem_diretor: Number(escolas_sem_diretor),
      },
      escolas_recentes: escolas_recentes || [],
      acessos_diarios: acessos_diarios || [],
      top_escolas: top_escolas || [],
    });
  } catch (err) {
    console.error("[PLATAFORMA][DASHBOARD] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar dashboard.", detail: err?.message });
  }
});

// ======================================================
// 4) REGIONAIS (CREs) & CHEFES DE SETOR — Governança CEO
// ------------------------------------------------------
// Fluxo oficial (12/2026):
//   1. O CEO cadastra cada CRE conforme ela adere ao sistema.
//   2. Para cada CRE o CEO pré-cadastra SOMENTE os Chefes de Setor
//      (UNIEB, UNIPLAT, UNIGEP, UNIAE, UNIAG). O Coordenador(a) Geral NÃO
//      é cadastrado (não utiliza o portal).
//   3. O convite (72h) fica PRESO ao e-mail informado pelo CEO.
//   4. A conta nasce "pendente" (ativo = 0) e só vira "ativa" após a ativação.
//   5. Desligamento é lógico (desligado_em) para preservar a trilha de auditoria.
// ======================================================

const CARGOS_SETOR_CRE = Object.freeze({
  chefe_unieb:   { sigla: "UNIEB",   label: "Chefe de Educação Básica (UNIEB)" },
  chefe_uniplat: { sigla: "UNIPLAT", label: "Chefe de Planejamento e Tecnologia (UNIPLAT)" },
  chefe_unigep:  { sigla: "UNIGEP",  label: "Chefe de Gestão de Pessoas (UNIGEP)" },
  chefe_uniae:   { sigla: "UNIAE",   label: "Chefe de Infraestrutura e Apoio (UNIAE)" },
  chefe_uniag:   { sigla: "UNIAG",   label: "Chefe de Administração Geral (UNIAG)" },
});
const SIGLAS_SETORES_CRE = Object.values(CARGOS_SETOR_CRE).map((c) => c.sigla);

function labelCargoRegional(cargo) {
  return CARGOS_SETOR_CRE[cargo]?.label || PAPEIS_REGIONAIS_LABELS[cargo] || "Gestor(a) Regional";
}

function emailValido(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

function cpfValido(cpf) {
  const n = String(cpf || "").replace(/\D/g, "");
  if (n.length !== 11 || /^(\d)\1{10}$/.test(n)) return false;
  let s = 0;
  for (let i = 0; i < 9; i++) s += Number(n[i]) * (10 - i);
  let r = (s * 10) % 11;
  if (r === 10) r = 0;
  if (r !== Number(n[9])) return false;
  s = 0;
  for (let i = 0; i < 10; i++) s += Number(n[i]) * (11 - i);
  r = (s * 10) % 11;
  if (r === 10) r = 0;
  return r === Number(n[10]);
}

function normalizarSetores(lista) {
  const arr = Array.isArray(lista) ? lista : [];
  const filtrados = arr
    .map((t) => String(t || "").trim().toUpperCase())
    .filter((t) => SIGLAS_SETORES_CRE.includes(t));
  return [...new Set(filtrados)];
}

function parseSetores(tipo) {
  if (!tipo) return [];
  try {
    const parsed = typeof tipo === "string" ? JSON.parse(tipo) : tipo;
    return normalizarSetores(parsed);
  } catch {
    return [];
  }
}

let _creGovernancaReady = false;
async function ensureCreGovernancaSchema(db) {
  if (_creGovernancaReady) return;
  await ensureRegionaisSchema(db);
  try { await db.query("ALTER TABLE usuarios ADD COLUMN desligado_em DATETIME DEFAULT NULL"); } catch {}
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS plataforma_auditoria (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        ator_id     INT DEFAULT NULL,
        ator_nome   VARCHAR(200) DEFAULT NULL,
        acao        VARCHAR(80) NOT NULL,
        entidade    VARCHAR(60) NOT NULL,
        entidade_id INT DEFAULT NULL,
        detalhes    JSON DEFAULT NULL,
        ip          VARCHAR(80) DEFAULT NULL,
        criado_em   DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_pa_entidade (entidade, entidade_id),
        INDEX idx_pa_criado (criado_em)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  } catch (err) {
    console.warn("[PLATAFORMA][AUDITORIA] aviso ao criar tabela:", err?.message);
  }
  // Higieniza legado: convites nunca utilizados não podem constar como contas ativas
  try {
    await db.query(`
      UPDATE usuarios u
         SET u.ativo = 0
       WHERE u.perfil IN ('chefe_regional', 'coordenador_regional')
         AND u.ativo = 1
         AND u.desligado_em IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM usuarios_convites uc
            WHERE uc.usuario_id = u.id AND uc.usado_em IS NOT NULL
         )
    `);
  } catch (err) {
    console.warn("[PLATAFORMA][CRE] aviso na higienização de pendentes:", err?.message);
  }
  _creGovernancaReady = true;
}

async function registrarAuditoriaCeo(req, acao, entidade, entidadeId, detalhes = {}) {
  try {
    const u = req.user || {};
    await req.db.query(
      `INSERT INTO plataforma_auditoria (ator_id, ator_nome, acao, entidade, entidade_id, detalhes, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(u.usuario_id || u.usuarioId || u.id) || null,
        String(u.nome || u.email || u.perfil || "CEO").slice(0, 200),
        acao,
        entidade,
        entidadeId ? Number(entidadeId) : null,
        JSON.stringify(detalhes || {}),
        String(req.ip || req.headers?.["x-forwarded-for"] || "").slice(0, 80),
      ]
    );
  } catch (err) {
    console.warn("[PLATAFORMA][AUDITORIA] falha ao registrar:", err?.message);
  }
}

async function obterConexao(db) {
  return typeof db.getConnection === "function" ? db.getConnection() : db;
}
function liberarConexao(db, conn) {
  if (conn && conn !== db && typeof conn.release === "function") conn.release();
}

// SQL reutilizável da situação da conta do chefe
const SQL_SITUACAO_CHEFE = `
  CASE
    WHEN u.desligado_em IS NOT NULL THEN 'desligado'
    WHEN NOT EXISTS (
      SELECT 1 FROM usuarios_convites ucx WHERE ucx.usuario_id = u.id AND ucx.usado_em IS NOT NULL
    ) THEN 'pendente'
    WHEN u.ativo = 1 THEN 'ativo'
    ELSE 'bloqueado'
  END
`;

async function gerarConviteChefe(conn, usuarioId) {
  const conviteToken = crypto.randomBytes(32).toString("hex");
  const expiraEm = nowPlusHours(72);
  await conn.query(
    "INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em) VALUES (?, ?, ?)",
    [usuarioId, sha256(conviteToken), expiraEm]
  );
  return { conviteToken, expiraEm };
}

// Valida e cria um Chefe de Setor dentro de uma conexão/transação já aberta
async function criarChefeSetor(conn, { regionalId, nome, cpf, email, papel }) {
  const papelNorm = String(papel || "").trim().toLowerCase();
  const cargo = CARGOS_SETOR_CRE[papelNorm];
  if (!cargo) {
    return { erro: { status: 400, message: "Selecione um setor válido (UNIEB, UNIPLAT, UNIGEP, UNIAE ou UNIAG)." } };
  }
  const nomeNorm = String(nome || "").trim();
  const cpfLimpo = String(cpf || "").replace(/\D/g, "");
  const emailNorm = String(email || "").trim().toLowerCase();

  if (!nomeNorm) return { erro: { status: 400, message: "Informe o nome completo do chefe." } };
  if (!cpfValido(cpfLimpo)) return { erro: { status: 400, message: "CPF inválido. Verifique os dígitos informados." } };
  if (!emailValido(emailNorm)) {
    return { erro: { status: 400, message: "Informe o e-mail do chefe. O convite de ativação fica vinculado a ele." } };
  }

  const [[reg]] = await conn.query(
    "SELECT id, nome, apelido, status, tipo FROM regionais WHERE id = ? LIMIT 1",
    [regionalId]
  );
  if (!reg) return { erro: { status: 404, message: "Regional não encontrada." } };
  if (String(reg.status || "ativa") === "cancelada") {
    return { erro: { status: 400, message: "Esta Regional está cancelada." } };
  }

  const setores = parseSetores(reg.tipo);
  if (setores.length > 0 && !setores.includes(cargo.sigla)) {
    return {
      erro: {
        status: 400,
        message: `O setor ${cargo.sigla} não está habilitado nesta Regional. Habilite-o em "Editar dados da Regional".`,
      },
    };
  }

  const [ocupado] = await conn.query(
    `SELECT id, nome FROM usuarios
      WHERE regional_id = ?
        AND perfil IN ('chefe_regional', 'coordenador_regional')
        AND cargo_regional = ?
        AND desligado_em IS NULL
      LIMIT 1`,
    [regionalId, papelNorm]
  );
  if (ocupado.length) {
    return {
      erro: {
        status: 409,
        message: `O setor ${cargo.sigla} já possui chefe cadastrado: ${ocupado[0].nome}. Use "Substituir" para trocar o titular.`,
      },
    };
  }

  const [emailEmUso] = await conn.query(
    `SELECT u.id, u.nome, r.apelido AS regional
       FROM usuarios u
       LEFT JOIN regionais r ON r.id = u.regional_id
      WHERE LOWER(u.email) = ?
        AND u.perfil IN ('chefe_regional', 'coordenador_regional')
        AND u.desligado_em IS NULL
      LIMIT 1`,
    [emailNorm]
  );
  if (emailEmUso.length) {
    return {
      erro: {
        status: 409,
        message: `Este e-mail já pertence ao chefe ${emailEmUso[0].nome}${emailEmUso[0].regional ? ` (${emailEmUso[0].regional})` : ""}.`,
      },
    };
  }

  const [cpfEmUso] = await conn.query(
    `SELECT u.id, u.nome, r.apelido AS regional
       FROM usuarios u
       LEFT JOIN regionais r ON r.id = u.regional_id
      WHERE REPLACE(REPLACE(u.cpf, '.', ''), '-', '') = ?
        AND u.perfil IN ('chefe_regional', 'coordenador_regional')
        AND u.desligado_em IS NULL
      LIMIT 1`,
    [cpfLimpo]
  );
  if (cpfEmUso.length) {
    return {
      erro: {
        status: 409,
        message: `Este CPF já está cadastrado como chefe${cpfEmUso[0].regional ? ` na ${cpfEmUso[0].regional}` : ""}.`,
      },
    };
  }

  const senhaProvisoriaHash = await bcrypt.hash(crypto.randomUUID(), 10);
  const [ins] = await conn.query(
    `INSERT INTO usuarios (cpf, nome, email, senha_hash, ativo, perfil, escola_id, regional_id, cargo_regional)
     VALUES (?, ?, ?, ?, 0, 'chefe_regional', 0, ?, ?)`,
    [cpfLimpo, nomeNorm.toUpperCase(), emailNorm, senhaProvisoriaHash, regionalId, papelNorm]
  );
  const usuarioId = ins.insertId;
  const { conviteToken, expiraEm } = await gerarConviteChefe(conn, usuarioId);

  return {
    ok: true,
    dados: {
      usuario_id: usuarioId,
      regional_id: regionalId,
      regional_nome: reg.apelido || reg.nome,
      papel: papelNorm,
      papel_label: cargo.label,
      nome: nomeNorm.toUpperCase(),
      email: emailNorm,
      convite_token: conviteToken,
      expira_em: expiraEm,
    },
  };
}

function mensagemErroDuplicidade(err, padrao) {
  if (err?.code === "ER_DUP_ENTRY") {
    const m = String(err.message || "").toLowerCase();
    if (m.includes("cpf")) return "Este CPF já está cadastrado no sistema em outro vínculo. Contate o suporte.";
    if (m.includes("email")) return "Este e-mail já está cadastrado no sistema em outro vínculo.";
    return "Registro duplicado.";
  }
  return padrao;
}

// 4.1) LISTAR REGIONAIS (com resumo dos chefes de setor)
// GET /api/plataforma/regionais
router.get("/regionais", async (req, res) => {
  const db = req.db;
  try {
    await ensureCreGovernancaSchema(db);
    await sincronizarUexRegionais(db);
    const [rows] = await db.query(`
      SELECT
        r.id, r.nome, r.apelido, r.codigo_cre, r.cnpj, r.endereco, r.cidade, r.estado,
        r.tipo, r.origem, r.status, r.telefone, r.email, r.created_at,
        (SELECT COUNT(*) FROM escolas e WHERE e.regional_id = r.id AND COALESCE(e.eh_uex_regional, 0) = 0) AS total_escolas
      FROM regionais r
      ORDER BY (r.status = 'cancelada') ASC, COALESCE(r.apelido, r.nome) ASC
    `);

    const [chefesRows] = await db.query(`
      SELECT u.id, u.nome, u.regional_id, u.cargo_regional, u.ativo,
             ${SQL_SITUACAO_CHEFE} AS situacao
        FROM usuarios u
       WHERE u.regional_id IS NOT NULL
         AND u.perfil IN ('chefe_regional', 'coordenador_regional')
         AND u.desligado_em IS NULL
       ORDER BY u.id DESC
    `);

    const porRegional = {};
    for (const c of chefesRows || []) {
      const rid = Number(c.regional_id);
      if (!porRegional[rid]) porRegional[rid] = [];
      porRegional[rid].push(c);
    }

    const regionais = (rows || []).map((r) => {
      const chefes = porRegional[Number(r.id)] || [];
      const setores = parseSetores(r.tipo);
      return {
        ...r,
        setores: setores.length ? setores : SIGLAS_SETORES_CRE,
        chefes,
        resumo_chefes: {
          ativos: chefes.filter((c) => c.situacao === "ativo").length,
          pendentes: chefes.filter((c) => c.situacao === "pendente").length,
          bloqueados: chefes.filter((c) => c.situacao === "bloqueado").length,
        },
      };
    });

    return res.json({ ok: true, regionais });
  } catch (err) {
    console.error("[PLATAFORMA][LISTAR REGIONAIS] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar regionais." });
  }
});

async function validarUnicidadeRegional(db, { id = null, nome, codigoCre }) {
  if (codigoCre) {
    const [dupCod] = await db.query(
      `SELECT id, COALESCE(apelido, nome) AS nome FROM regionais
        WHERE UPPER(codigo_cre) = UPPER(?) AND status <> 'cancelada' AND (? IS NULL OR id <> ?)
        LIMIT 1`,
      [codigoCre, id, id]
    );
    if (dupCod.length) return `Esta CRE já está cadastrada (${dupCod[0].nome}).`;
  }
  const [dupNome] = await db.query(
    `SELECT id FROM regionais
      WHERE LOWER(TRIM(nome)) = LOWER(TRIM(?)) AND status <> 'cancelada' AND (? IS NULL OR id <> ?)
      LIMIT 1`,
    [nome, id, id]
  );
  if (dupNome.length) return "Já existe uma Regional ativa com este nome.";
  return null;
}

// 4.2) CRIAR REGIONAL (CRE)
// POST /api/plataforma/regionais
router.post("/regionais", async (req, res) => {
  const db = req.db;
  const body = req.body || {};

  const nome = String(body.nome || "").trim();
  if (!nome) {
    return res.status(400).json({ ok: false, message: "Nome da regional é obrigatório." });
  }

  const apelido   = String(body.apelido || nome).trim();
  const codigoCre = body.codigo_cre ? String(body.codigo_cre).trim().toUpperCase() : null;
  const cnpj      = body.cnpj ? String(body.cnpj).trim() : null;
  const cidade    = body.cidade ? String(body.cidade).trim() : null;
  const estado    = body.estado ? String(body.estado).trim().toUpperCase().slice(0, 2) : "DF";
  const endereco  = body.endereco ? String(body.endereco).trim() : null;
  const setoresInformados = normalizarSetores(body.tipo);
  const setores = setoresInformados.length ? setoresInformados : SIGLAS_SETORES_CRE;

  try {
    await ensureCreGovernancaSchema(db);
    const dup = await validarUnicidadeRegional(db, { nome, codigoCre });
    if (dup) return res.status(409).json({ ok: false, message: dup });

    const [result] = await db.query(
      `INSERT INTO regionais (nome, apelido, codigo_cre, cnpj, endereco, cidade, estado, tipo, origem)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'publica')`,
      [nome, apelido, codigoCre, cnpj, endereco, cidade, estado, JSON.stringify(setores)]
    );

    await registrarAuditoriaCeo(req, "regional.criar", "regional", result.insertId, {
      nome, apelido, codigo_cre: codigoCre, setores,
    });
    await sincronizarUexRegionais(db);

    return res.status(201).json({
      ok: true,
      regional_id: result.insertId,
      message: "Regional criada com sucesso.",
    });
  } catch (err) {
    console.error("[PLATAFORMA][CRIAR REGIONAL] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao criar regional.", detail: err?.message });
  }
});

// 4.3) EDITAR REGIONAL (CRE)
// PUT /api/plataforma/regionais/:id
router.put("/regionais/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const body = req.body || {};

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    await ensureCreGovernancaSchema(db);
    const [[atual]] = await db.query("SELECT * FROM regionais WHERE id = ? LIMIT 1", [id]);
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Regional não encontrada." });
    }

    const sets = [];
    const vals = [];
    const nomeFinal = body.nome !== undefined ? String(body.nome).trim() : atual.nome;
    if (!nomeFinal) return res.status(400).json({ ok: false, message: "Nome não pode ser vazio." });
    const codigoFinal = body.codigo_cre !== undefined
      ? (body.codigo_cre ? String(body.codigo_cre).trim().toUpperCase() : null)
      : atual.codigo_cre;

    const dup = await validarUnicidadeRegional(db, { id, nome: nomeFinal, codigoCre: codigoFinal });
    if (dup) return res.status(409).json({ ok: false, message: dup });

    if (body.nome !== undefined)       { sets.push("nome = ?");       vals.push(nomeFinal); }
    if (body.apelido !== undefined)    { sets.push("apelido = ?");    vals.push(String(body.apelido).trim() || null); }
    if (body.codigo_cre !== undefined) { sets.push("codigo_cre = ?"); vals.push(codigoFinal); }
    if (body.endereco !== undefined)   { sets.push("endereco = ?");   vals.push(body.endereco ? String(body.endereco).trim() : null); }
    if (body.cidade !== undefined)     { sets.push("cidade = ?");     vals.push(body.cidade ? String(body.cidade).trim() : null); }
    if (body.estado !== undefined)     { sets.push("estado = ?");     vals.push(body.estado ? String(body.estado).trim().toUpperCase().slice(0, 2) : null); }
    if (body.cnpj !== undefined)       { sets.push("cnpj = ?");       vals.push(body.cnpj ? String(body.cnpj).trim() : null); }
    sets.push("origem = 'publica'");

    if (body.tipo !== undefined) {
      const novos = normalizarSetores(body.tipo);
      if (!novos.length) {
        return res.status(400).json({ ok: false, message: "Mantenha ao menos um setor habilitado." });
      }
      // Bloqueia desabilitar setor que ainda possui chefe vinculado
      const [chefes] = await db.query(
        `SELECT nome, cargo_regional FROM usuarios
          WHERE regional_id = ? AND perfil IN ('chefe_regional','coordenador_regional') AND desligado_em IS NULL`,
        [id]
      );
      const conflito = (chefes || []).find((c) => {
        const sigla = CARGOS_SETOR_CRE[c.cargo_regional]?.sigla;
        return sigla && !novos.includes(sigla);
      });
      if (conflito) {
        const sigla = CARGOS_SETOR_CRE[conflito.cargo_regional].sigla;
        return res.status(409).json({
          ok: false,
          message: `O setor ${sigla} possui o chefe ${conflito.nome} vinculado. Desligue-o antes de desabilitar o setor.`,
        });
      }
      sets.push("tipo = ?");
      vals.push(JSON.stringify(novos));
    }

    vals.push(id);
    await db.query(`UPDATE regionais SET ${sets.join(", ")} WHERE id = ?`, vals);
    await sincronizarUexRegionais(db);

    await registrarAuditoriaCeo(req, "regional.editar", "regional", id, { alteracoes: body });
    return res.json({ ok: true, message: "Regional atualizada com sucesso." });
  } catch (err) {
    console.error("[PLATAFORMA][EDITAR REGIONAL] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao editar regional.", detail: err?.message });
  }
});

// 4.4) ALTERAR STATUS DA REGIONAL (CRE)
// PATCH /api/plataforma/regionais/:id/status
router.patch("/regionais/:id/status", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const novoStatus = String(req.body?.status || "").trim().toLowerCase();

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  const statusValidos = ["ativa", "bloqueada", "cancelada"];
  if (!statusValidos.includes(novoStatus)) {
    return res.status(400).json({ ok: false, message: `Status inválido. Use: ${statusValidos.join(", ")}` });
  }

  try {
    await ensureCreGovernancaSchema(db);
    const [rows] = await db.query("SELECT id, status FROM regionais WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ ok: false, message: "Regional não encontrada." });
    }

    const atual = rows[0].status;
    if (atual === novoStatus) {
      return res.json({ ok: true, message: `A regional já está com status '${novoStatus}'.` });
    }
    if (atual === "cancelada") {
      return res.status(400).json({ ok: false, message: "Regional cancelada não pode ser reativada. Crie uma nova regional." });
    }

    if (novoStatus === "cancelada") {
      const [chefes] = await db.query(
        `SELECT nome FROM usuarios
          WHERE regional_id = ? AND perfil IN ('chefe_regional','coordenador_regional') AND desligado_em IS NULL`,
        [id]
      );
      if (chefes.length > 0) {
        return res.status(409).json({
          ok: false,
          message: `Não é possível cancelar esta regional. Ainda há ${chefes.length} chefe(s) vinculado(s): ${chefes.map((c) => c.nome).join(", ")}. Desligue-os primeiro.`,
        });
      }
    }

    await db.query("UPDATE regionais SET status = ? WHERE id = ?", [novoStatus, id]);
    await registrarAuditoriaCeo(req, `regional.status.${novoStatus}`, "regional", id, { de: atual, para: novoStatus });
    return res.json({ ok: true, message: `Status alterado para '${novoStatus}'.` });
  } catch (err) {
    console.error("[PLATAFORMA][STATUS REGIONAL] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao alterar status.", detail: err?.message });
  }
});

// 4.5) PRÉ-CADASTRAR CHEFE DE SETOR + CONVITE (CEO)
// POST /api/plataforma/regionais/:regionalId/chefe
// body: { nome, cpf, email, papel }  — papel: chefe_unieb | chefe_uniplat | chefe_unigep | chefe_uniae | chefe_uniag
router.post("/regionais/:regionalId/chefe", async (req, res) => {
  const db = req.db;
  const regionalId = Number(req.params.regionalId);
  if (!regionalId || Number.isNaN(regionalId)) {
    return res.status(400).json({ ok: false, message: "regionalId inválido." });
  }

  let conn = null;
  try {
    await ensureCreGovernancaSchema(db);
    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");
    const resultado = await criarChefeSetor(conn, { regionalId, ...(req.body || {}) });
    if (resultado.erro) {
      await conn.query("ROLLBACK");
      return res.status(resultado.erro.status).json({ ok: false, message: resultado.erro.message });
    }
    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "chefe.pre_cadastrar", "usuario", resultado.dados.usuario_id, {
      regional_id: regionalId,
      papel: resultado.dados.papel,
      nome: resultado.dados.nome,
      email: resultado.dados.email,
    });

    return res.status(201).json({ ok: true, ...resultado.dados });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][CRIAR CHEFE REGIONAL]", err);
    return res.status(err?.code === "ER_DUP_ENTRY" ? 409 : 500).json({
      ok: false,
      message: mensagemErroDuplicidade(err, "Erro ao pré-cadastrar chefe de setor."),
    });
  } finally {
    liberarConexao(db, conn);
  }
});

// 4.6) LISTAR CHEFES DE SETOR (CEO)
// GET /api/plataforma/chefes?regional_id=
router.get("/chefes", async (req, res) => {
  const db = req.db;
  const regionalFiltro = req.query?.regional_id ? Number(req.query.regional_id) : null;
  try {
    await ensureCreGovernancaSchema(db);
    const [rows] = await db.query(`
      SELECT
        u.id, u.nome, u.cpf, u.email, u.ativo, u.perfil, u.regional_id, u.desligado_em,
        COALESCE(u.cargo_regional, 'coordenador_regional') AS papel,
        ${SQL_SITUACAO_CHEFE} AS situacao,
        r.nome    AS regional_nome,
        r.apelido AS regional_apelido,
        r.cidade, r.estado,
        c.usado_em  AS convite_usado_em,
        c.expira_em AS convite_expira_em
      FROM usuarios u
      LEFT JOIN regionais r ON r.id = u.regional_id
      LEFT JOIN (
        SELECT uc.usuario_id, uc.usado_em, uc.expira_em
          FROM usuarios_convites uc
          INNER JOIN (
            SELECT usuario_id, MAX(id) AS max_id FROM usuarios_convites GROUP BY usuario_id
          ) latest ON uc.id = latest.max_id
      ) c ON c.usuario_id = u.id
      WHERE u.perfil IN ('chefe_regional', 'coordenador_regional')
        AND (? IS NULL OR u.regional_id = ?)
      ORDER BY (u.desligado_em IS NOT NULL) ASC, u.regional_id ASC, u.cargo_regional ASC, u.id DESC
      LIMIT 1000
    `, [regionalFiltro, regionalFiltro]);

    const chefes = (rows || []).map((c) => ({
      ...c,
      papel_label: labelCargoRegional(c.papel),
      setor_sigla: CARGOS_SETOR_CRE[c.papel]?.sigla || "GABINETE",
      convite_expirado: c.situacao === "pendente" && c.convite_expira_em && new Date(c.convite_expira_em) < new Date(),
    }));

    return res.json({ ok: true, chefes });
  } catch (err) {
    console.error("[PLATAFORMA][LISTAR CHEFES] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar chefes." });
  }
});

async function carregarChefe(db, id) {
  const [[row]] = await db.query(
    `SELECT u.id, u.nome, u.email, u.cpf, u.ativo, u.regional_id, u.cargo_regional, u.desligado_em,
            ${SQL_SITUACAO_CHEFE} AS situacao
       FROM usuarios u
      WHERE u.id = ? AND u.perfil IN ('chefe_regional','coordenador_regional')
      LIMIT 1`,
    [id]
  );
  return row || null;
}

// 4.6.1) REGENERAR LINK DE ATIVAÇÃO (CEO)
// POST /api/plataforma/chefes/:id/regenerar-codigo
router.post("/chefes/:id/regenerar-codigo", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    await ensureCreGovernancaSchema(db);
    const chefe = await carregarChefe(db, id);
    if (!chefe) return res.status(404).json({ ok: false, message: "Chefe não encontrado." });
    if (chefe.situacao !== "pendente") {
      return res.status(409).json({
        ok: false,
        message: chefe.situacao === "desligado"
          ? "Este chefe foi desligado. Pré-cadastre um novo titular."
          : "Este chefe já ativou a conta. Não é possível gerar novo link.",
      });
    }
    if (!emailValido(chefe.email)) {
      return res.status(400).json({ ok: false, message: "Cadastre o e-mail do chefe (Editar) antes de gerar o link." });
    }

    await db.query(
      "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL AND expira_em > NOW()",
      [id]
    );
    const { conviteToken, expiraEm } = await gerarConviteChefe(db, id);

    await registrarAuditoriaCeo(req, "chefe.regenerar_link", "usuario", id, { regional_id: chefe.regional_id });

    return res.status(201).json({
      ok: true,
      message: "Novo link de ativação gerado com sucesso.",
      convite_token: conviteToken,
      expira_em: expiraEm,
      chefe_nome: chefe.nome,
      email: chefe.email,
    });
  } catch (err) {
    console.error("[PLATAFORMA][REGENERAR CÓDIGO CHEFE] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao regenerar link.", detail: err?.message });
  }
});

// 4.7) EDITAR CHEFE (CEO)
// PUT /api/plataforma/chefes/:id   body: { nome, email }
router.put("/chefes/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const body = req.body || {};
  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  try {
    await ensureCreGovernancaSchema(db);
    const chefe = await carregarChefe(db, id);
    if (!chefe) return res.status(404).json({ ok: false, message: "Chefe não encontrado." });
    if (chefe.situacao === "desligado") {
      return res.status(409).json({ ok: false, message: "Chefe desligado não pode ser editado." });
    }

    const sets = [];
    const vals = [];

    if (body.nome !== undefined) {
      const nome = String(body.nome).trim();
      if (!nome) return res.status(400).json({ ok: false, message: "Nome não pode ser vazio." });
      sets.push("nome = ?"); vals.push(nome.toUpperCase());
    }

    if (body.email !== undefined) {
      const emailNorm = String(body.email || "").trim().toLowerCase();
      if (emailNorm !== String(chefe.email || "").toLowerCase()) {
        if (chefe.situacao !== "pendente") {
          return res.status(409).json({
            ok: false,
            message: "O e-mail é o login de uma conta já ativada e não pode ser alterado pelo CEO.",
          });
        }
        if (!emailValido(emailNorm)) {
          return res.status(400).json({ ok: false, message: "E-mail inválido." });
        }
        const [emailEmUso] = await db.query(
          `SELECT id FROM usuarios
            WHERE LOWER(email) = ? AND id <> ?
              AND perfil IN ('chefe_regional','coordenador_regional') AND desligado_em IS NULL
            LIMIT 1`,
          [emailNorm, id]
        );
        if (emailEmUso.length) {
          return res.status(409).json({ ok: false, message: "Este e-mail já pertence a outro chefe." });
        }
        sets.push("email = ?"); vals.push(emailNorm);
        // O link anterior foi emitido para o e-mail antigo: invalida-o
        await db.query(
          "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL AND expira_em > NOW()",
          [id]
        );
      }
    }

    if (!sets.length) {
      return res.status(400).json({ ok: false, message: "Nenhum campo para atualizar." });
    }

    vals.push(id);
    await db.query(`UPDATE usuarios SET ${sets.join(", ")} WHERE id = ?`, vals);
    await registrarAuditoriaCeo(req, "chefe.editar", "usuario", id, { alteracoes: body });

    return res.json({
      ok: true,
      message: body.email !== undefined && chefe.situacao === "pendente"
        ? "Chefe atualizado. Gere um novo link de ativação para o e-mail informado."
        : "Chefe atualizado com sucesso.",
    });
  } catch (err) {
    console.error("[PLATAFORMA][EDITAR CHEFE] erro:", err);
    return res.status(err?.code === "ER_DUP_ENTRY" ? 409 : 500).json({
      ok: false,
      message: mensagemErroDuplicidade(err, "Erro ao editar chefe."),
    });
  }
});

async function desligarChefeNaConexao(conn, id) {
  await conn.query("UPDATE usuarios SET ativo = 0, desligado_em = NOW() WHERE id = ?", [id]);
  await conn.query(
    "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL AND expira_em > NOW()",
    [id]
  );
  try { await conn.query("DELETE FROM dispositivos_confiados WHERE usuario_id = ?", [id]); } catch {}
  try { await conn.query("DELETE FROM otp_codes WHERE usuario_id = ?", [id]); } catch {}
}

// 4.8) ALTERAR SITUAÇÃO DO CHEFE (CEO)
// PATCH /api/plataforma/chefes/:id/status
// body: { status: "ativo" (reativar) | "bloqueado" | "desligado" }  — "cancelado" aceito como sinônimo de desligado
router.patch("/chefes/:id/status", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  let novoStatus = String(req.body?.status || "").trim().toLowerCase();
  if (novoStatus === "cancelado") novoStatus = "desligado";

  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }
  if (!["ativo", "bloqueado", "desligado"].includes(novoStatus)) {
    return res.status(400).json({ ok: false, message: "Status inválido. Use: ativo, bloqueado ou desligado." });
  }

  let conn = null;
  try {
    await ensureCreGovernancaSchema(db);
    const chefe = await carregarChefe(db, id);
    if (!chefe) return res.status(404).json({ ok: false, message: "Chefe não encontrado." });
    if (chefe.situacao === "desligado") {
      return res.status(409).json({ ok: false, message: "Chefe desligado não pode ter a situação alterada." });
    }

    if (novoStatus === "ativo") {
      if (chefe.situacao !== "bloqueado") {
        return res.status(409).json({
          ok: false,
          message: chefe.situacao === "pendente"
            ? "Este chefe ainda não ativou a conta pelo link de convite."
            : "Este chefe já está ativo.",
        });
      }
      await db.query("UPDATE usuarios SET ativo = 1 WHERE id = ?", [id]);
      await registrarAuditoriaCeo(req, "chefe.reativar", "usuario", id, { regional_id: chefe.regional_id });
      return res.json({ ok: true, message: "Chefe reativado." });
    }

    if (novoStatus === "bloqueado") {
      if (chefe.situacao !== "ativo") {
        return res.status(409).json({ ok: false, message: "Apenas chefes com conta ativa podem ser bloqueados." });
      }
      await db.query("UPDATE usuarios SET ativo = 0 WHERE id = ?", [id]);
      try { await db.query("DELETE FROM dispositivos_confiados WHERE usuario_id = ?", [id]); } catch {}
      await registrarAuditoriaCeo(req, "chefe.bloquear", "usuario", id, { regional_id: chefe.regional_id });
      return res.json({ ok: true, message: "Chefe bloqueado temporariamente." });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");
    await desligarChefeNaConexao(conn, id);
    await conn.query("COMMIT");
    await registrarAuditoriaCeo(req, "chefe.desligar", "usuario", id, {
      regional_id: chefe.regional_id, cargo: chefe.cargo_regional, situacao_anterior: chefe.situacao,
    });
    return res.json({ ok: true, message: "Chefe desligado. O setor está livre para um novo titular." });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][STATUS CHEFE] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao alterar situação.", detail: err?.message });
  } finally {
    liberarConexao(db, conn);
  }
});

// 4.8.1) SUBSTITUIR CHEFE (ATÔMICO) — desliga o titular e pré-cadastra o substituto na mesma transação
// POST /api/plataforma/chefes/:id/substituir   body: { nome, cpf, email }
router.post("/chefes/:id/substituir", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  let conn = null;
  try {
    await ensureCreGovernancaSchema(db);
    const chefe = await carregarChefe(db, id);
    if (!chefe) return res.status(404).json({ ok: false, message: "Chefe não encontrado." });
    if (chefe.situacao === "desligado") {
      return res.status(409).json({ ok: false, message: "Este chefe já foi desligado." });
    }
    if (!CARGOS_SETOR_CRE[chefe.cargo_regional]) {
      return res.status(400).json({
        ok: false,
        message: "Cargo legado (Coordenação Geral) não é mais cadastrado. Desligue este registro.",
      });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");
    await desligarChefeNaConexao(conn, id);
    const resultado = await criarChefeSetor(conn, {
      regionalId: chefe.regional_id,
      nome: req.body?.nome,
      cpf: req.body?.cpf,
      email: req.body?.email,
      papel: chefe.cargo_regional,
    });
    if (resultado.erro) {
      await conn.query("ROLLBACK");
      return res.status(resultado.erro.status).json({ ok: false, message: resultado.erro.message });
    }
    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "chefe.substituir", "usuario", resultado.dados.usuario_id, {
      substituido_id: id,
      regional_id: chefe.regional_id,
      papel: chefe.cargo_regional,
      novo_nome: resultado.dados.nome,
      novo_email: resultado.dados.email,
    });

    return res.status(201).json({ ok: true, substituido_id: id, ...resultado.dados });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][SUBSTITUIR CHEFE] erro:", err);
    return res.status(err?.code === "ER_DUP_ENTRY" ? 409 : 500).json({
      ok: false,
      message: mensagemErroDuplicidade(err, "Erro ao substituir chefe."),
    });
  } finally {
    liberarConexao(db, conn);
  }
});

// 4.9) EXCLUIR PRÉ-CADASTRO (somente convites nunca ativados)
// DELETE /api/plataforma/chefes/:id
router.delete("/chefes/:id", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }

  let conn = null;
  try {
    await ensureCreGovernancaSchema(db);
    const chefe = await carregarChefe(db, id);
    if (!chefe) return res.status(404).json({ ok: false, message: "Chefe não encontrado." });
    if (chefe.situacao !== "pendente") {
      return res.status(409).json({
        ok: false,
        message: "Somente pré-cadastros que nunca foram ativados podem ser excluídos. Para os demais, use \"Desligar\" (preserva o histórico).",
      });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");
    await conn.query("DELETE FROM otp_codes WHERE usuario_id = ?", [id]);
    await conn.query("DELETE FROM usuarios_convites WHERE usuario_id = ?", [id]);
    await conn.query("DELETE FROM usuarios WHERE id = ?", [id]);
    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "chefe.excluir_pre_cadastro", "usuario", id, {
      regional_id: chefe.regional_id, nome: chefe.nome, email: chefe.email, cargo: chefe.cargo_regional,
    });

    return res.json({ ok: true, message: `Pré-cadastro de "${chefe.nome}" excluído.` });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][EXCLUIR CHEFE] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao excluir pré-cadastro.", detail: err?.message });
  } finally {
    liberarConexao(db, conn);
  }
});

// 4.10) TRILHA DE AUDITORIA DA REGIONAL (CEO)
// GET /api/plataforma/regionais/:id/auditoria
router.get("/regionais/:id/auditoria", async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) {
    return res.status(400).json({ ok: false, message: "ID inválido." });
  }
  try {
    await ensureCreGovernancaSchema(db);
    const [rows] = await db.query(
      `SELECT id, ator_nome, acao, entidade, entidade_id, detalhes, criado_em
         FROM plataforma_auditoria
        WHERE (entidade = 'regional' AND entidade_id = ?)
           OR (entidade = 'usuario' AND JSON_EXTRACT(detalhes, '$.regional_id') = ?)
        ORDER BY id DESC
        LIMIT 100`,
      [id, id]
    );
    return res.json({ ok: true, eventos: rows || [] });
  } catch (err) {
    console.error("[PLATAFORMA][AUDITORIA REGIONAL] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar auditoria." });
  }
});


// 4.11) VINCULAR / DESVINCULAR ESCOLAS PÚBLICAS EM LOTE A UMA REGIONAL (CEO)
// PUT /api/plataforma/regionais/:id/escolas
// body: { vincular_ids: number[], desvincular_ids: number[] }
router.put("/regionais/:id/escolas", async (req, res) => {
  const db = req.db;
  const regionalId = Number(req.params.id);
  if (!regionalId || Number.isNaN(regionalId)) {
    return res.status(400).json({ ok: false, message: "ID da Regional inválido." });
  }

  const vincularIds = Array.isArray(req.body?.vincular_ids)
    ? [...new Set(req.body.vincular_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];
  const desvincularIds = Array.isArray(req.body?.desvincular_ids)
    ? [...new Set(req.body.desvincular_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];

  if (vincularIds.length === 0 && desvincularIds.length === 0) {
    return res.status(400).json({ ok: false, message: "Nenhuma alteração de vínculo informada." });
  }

  let conn = null;
  try {
    await ensureCreGovernancaSchema(db);
    const [[reg]] = await db.query(
      "SELECT id, nome, apelido, status FROM regionais WHERE id = ? LIMIT 1",
      [regionalId]
    );
    if (!reg) {
      return res.status(404).json({ ok: false, message: "Regional não encontrada." });
    }
    if (String(reg.status || "ativa") === "cancelada") {
      return res.status(400).json({ ok: false, message: "Não é possível vincular escolas a uma Regional cancelada." });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");

    let vinculadas = 0;
    let desvinculadas = 0;

    if (vincularIds.length > 0) {
      const ph = vincularIds.map(() => "?").join(", ");
      const [updVinc] = await conn.query(
        `UPDATE escolas
            SET regional_id = ?
          WHERE id IN (${ph})
            AND COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') <> 'particular'`,
        [regionalId, ...vincularIds]
      );
      vinculadas = Number(updVinc?.affectedRows || 0);
    }

    if (desvincularIds.length > 0) {
      const ph = desvincularIds.map(() => "?").join(", ");
      const [updDesv] = await conn.query(
        `UPDATE escolas
            SET regional_id = NULL
          WHERE id IN (${ph})
            AND regional_id = ?`,
        [...desvincularIds, regionalId]
      );
      desvinculadas = Number(updDesv?.affectedRows || 0);
    }

    const [[cntRow]] = await conn.query(
      "SELECT COUNT(*) AS total FROM escolas WHERE regional_id = ? AND COALESCE(eh_uex_regional, 0) = 0",
      [regionalId]
    );
    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "regional.vincular_escolas", "regional", regionalId, {
      vincular_ids: vincularIds,
      desvincular_ids: desvincularIds,
      vinculadas,
      desvinculadas,
    });

    return res.json({
      ok: true,
      regional_id: regionalId,
      vinculadas,
      desvinculadas,
      total_escolas: Number(cntRow?.total || 0),
      message: `Vínculos atualizados com sucesso na ${reg.apelido || reg.nome}.`,
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][VINCULAR ESCOLAS REGIONAL] erro:", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar vínculos de escolas.", detail: err?.message });
  } finally {
    liberarConexao(db, conn);
  }
});

// 4.12) SINCRONIZAR CATÁLOGO OFICIAL SEEDF (DODF) DAS ESCOLAS PÚBLICAS DE UMA REGIONAL (CEO)
// POST /api/plataforma/regionais/:id/sincronizar-catalogo-seedf
// Idempotente: preserva intactas escolas já cadastradas (ex.: CEF04-CCMDF, POMPILIO, STELLA, CEF-DOMBOSCO),
// vincula eventuais escolas públicas homônimas ainda sem CRE e cadastra apenas as unidades faltantes.
router.post("/regionais/:id/sincronizar-catalogo-seedf", async (req, res) => {
  const db = req.db;
  const regionalId = Number(req.params.id);
  if (!regionalId || Number.isNaN(regionalId)) {
    return res.status(400).json({ ok: false, message: "ID da Regional inválido." });
  }

  let conn = null;
  try {
    await ensureRegionaisSchema(db);
    await ensureCreGovernancaSchema(db);

    const [[reg]] = await db.query(
      "SELECT id, nome, apelido, codigo_cre, cidade, estado, status FROM regionais WHERE id = ? LIMIT 1",
      [regionalId]
    );
    if (!reg) {
      return res.status(404).json({ ok: false, message: "Regional não encontrada." });
    }
    if (String(reg.status || "ativa") === "cancelada") {
      return res.status(400).json({ ok: false, message: "Não é possível sincronizar escolas em uma Regional cancelada." });
    }

    const macroCre = resolverMacroCreRegional(reg);
    const catalogoCre = macroCre ? listarEscolasCatalogoOficialCre(macroCre) : [];
    if (!macroCre || catalogoCre.length === 0) {
      return res.status(422).json({
        ok: false,
        message: `Não foi possível identificar o catálogo oficial SEEDF para "${reg.apelido || reg.nome}". Verifique o nome ou código da CRE.`,
      });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");

    const [todasPublicasRows] = await conn.query(
      `SELECT id, nome, apelido, cidade, regional_id, COALESCE(eh_uex_regional, 0) AS eh_uex_regional
         FROM escolas
        WHERE COALESCE(NULLIF(LOWER(TRIM(origem)), ''), 'publica') <> 'particular'
          AND COALESCE(LOWER(status), 'ativa') <> 'cancelada'`
    );

    const escolasJaNestaCre = (todasPublicasRows || []).filter(
      (e) => Number(e.regional_id) === regionalId
    );
    const escolasSemCre = (todasPublicasRows || []).filter((e) => !e.regional_id);

    let prepNestaCre = prepararEscolasRegionalParaPareamento(escolasJaNestaCre, macroCre);
    let prepSemCre = prepararEscolasRegionalParaPareamento(escolasSemCre, macroCre);
    const idsSemCreJaConsumidos = new Set();

    let jaExistiam = 0;
    let vinculadasExistentes = 0;
    let criadasNovas = 0;

    for (const itemCat of catalogoCre) {
      // 1) Já existe cadastrada nesta CRE (ex.: CEF04-CCMDF <-> CEF 04 DE PLANALTINA)? Preserva 100% intacta!
      const matchAtual = parearNomeDodfComEscolasRegional(
        itemCat.nome,
        prepNestaCre,
        macroCre,
        true
      );
      if (matchAtual?.escola) {
        jaExistiam += 1;
        continue;
      }

      // 2) Existe como escola pública solta (sem regional_id)? Apenas vincula à CRE!
      const matchSolta = parearNomeDodfComEscolasRegional(
        itemCat.nome,
        prepSemCre,
        macroCre,
        true
      );
      if (matchSolta?.escola && !idsSemCreJaConsumidos.has(Number(matchSolta.escola.id))) {
        const escSoltaId = Number(matchSolta.escola.id);
        idsSemCreJaConsumidos.add(escSoltaId);
        await conn.query(
          "UPDATE escolas SET regional_id = ? WHERE id = ? AND regional_id IS NULL",
          [regionalId, escSoltaId]
        );
        vinculadasExistentes += 1;
        escolasJaNestaCre.push({ ...matchSolta.escola, regional_id: regionalId });
        prepNestaCre = prepararEscolasRegionalParaPareamento(escolasJaNestaCre, macroCre);
        prepSemCre = prepSemCre.filter((p) => Number(p.raw.id) !== escSoltaId);
        continue;
      }

      // 3) Não existe ainda no banco: cadastra unidade oficial pública já vinculada à CRE
      const tipoJson =
        Array.isArray(itemCat.etapas) && itemCat.etapas.length > 0
          ? JSON.stringify(itemCat.etapas)
          : null;
      const [ins] = await conn.query(
        `INSERT INTO escolas (nome, apelido, cidade, estado, tipo, origem, status, regional_id)
         VALUES (?, ?, ?, ?, ?, 'publica', 'ativa', ?)`,
        [
          itemCat.nome,
          itemCat.apelido,
          itemCat.cidade,
          itemCat.estado || "DF",
          tipoJson,
          regionalId,
        ]
      );
      criadasNovas += 1;
      escolasJaNestaCre.push({
        id: ins.insertId,
        nome: itemCat.nome,
        apelido: itemCat.apelido,
        cidade: itemCat.cidade,
        regional_id: regionalId,
        eh_uex_regional: 0,
      });
      prepNestaCre = prepararEscolasRegionalParaPareamento(escolasJaNestaCre, macroCre);
    }

    const [[cntRow]] = await conn.query(
      "SELECT COUNT(*) AS total FROM escolas WHERE regional_id = ? AND COALESCE(eh_uex_regional, 0) = 0",
      [regionalId]
    );
    await conn.query("COMMIT");

    await registrarAuditoriaCeo(req, "regional.sincronizar_catalogo_seedf", "regional", regionalId, {
      macro_cre: macroCre,
      total_catalogo: catalogoCre.length,
      ja_existiam: jaExistiam,
      vinculadas_existentes: vinculadasExistentes,
      criadas_novas: criadasNovas,
    });

    return res.json({
      ok: true,
      regional_id: regionalId,
      macro_cre: macroCre,
      total_catalogo: catalogoCre.length,
      ja_existiam: jaExistiam,
      vinculadas_existentes: vinculadasExistentes,
      criadas_novas: criadasNovas,
      total_escolas_cre: Number(cntRow?.total || 0),
      message:
        criadasNovas === 0 && vinculadasExistentes === 0
          ? `Catálogo oficial SEEDF já completo na ${reg.apelido || reg.nome} (${jaExistiam} unidades preservadas).`
          : `Catálogo SEEDF sincronizado na ${reg.apelido || reg.nome}: ${criadasNovas} nova(s) cadastrada(s), ${vinculadasExistentes} vinculada(s) e ${jaExistiam} já existente(s) preservada(s).`,
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[PLATAFORMA][SINCRONIZAR CATALOGO SEEDF] erro:", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao sincronizar catálogo oficial SEEDF da Regional.",
      detail: err?.message,
    });
  } finally {
    liberarConexao(db, conn);
  }
});


export default router;
