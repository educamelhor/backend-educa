// routes/app_pais.js
// ============================================================================
// EDUCA MOBILE — Router Consolidado de Rotas Autenticadas (Responsável & Aluno)
// Montado em `/api/app-pais` no `server.js`.
//
// Rotas registradas (27 rotas de topo — ZERO rotas aninhadas ou duplicadas):
//   1. GET  /ping
//   2. GET  /me
//   3. POST /perfil/alterar-email/solicitar
//   4. POST /perfil/alterar-email/verificar
//   5. POST /perfil/salvar-telefone
//   6. POST /termos/aceitar
//   7. GET  /consentimento
//   8. POST /consentimento/confirmar
//   9. GET  /alunos
//  10. GET  /alunos/:id/foto-url
//  11. GET  /governanca/boletim-config
//  12. GET  /governanca/boletim-app-config
//  13. GET  /boletim-app-config
//  14. GET  /boletim-config
//  15. GET  /boletim
//  16. GET  /boletim-pdf
//  17. GET  /ranking
//  18. GET  /conteudos/disciplinas
//  19. GET  /conteudos
//  20. GET  /credenciais/contextos
//  21. GET  /credenciais/buscar
//  22. POST /credenciais/autorizar
//  23. GET  /registros
//  24. POST /registros/ler
//  25. GET  /noticias
//  26. GET  /biblioteca/acervo
//  27. POST /devices/register
// ============================================================================

import express from "express";
import PDFDocument from "pdfkit";
import pool from "../db.js";
import {
  calcularEUpsertMerito,
  calcularEUpsertBonusMedia,
  pontosEfetivos,
} from "../utils/disciplinarCalculos.js";
import { getSignedGetObjectUrl } from "../storage/spacesUpload.js";
import {
  handleGetConteudosDisciplinas,
  handleGetConteudos,
} from "../utils/conteudosMobileHelper.js";
import {
  obterGovernancaBoletimEscola,
  filtrarRowsBoletimPorGovernanca,
  isValorGovernancaAtivo,
} from "../utils/boletimGovernancaHelper.js";
import {
  authAppPais,
  authAppPaisOuAluno,
  normalizarCpf,
  normalizarCodigo,
  gerarCodigoOtp,
  emailValido,
  enviarCodigoPorEmail,
} from "../utils/appMobileAuth.js";

const APP_PAIS_VERSION = "v5-consolidated-2026-12-28";
console.log("[APP_PAIS] Módulo carregado:", APP_PAIS_VERSION);

const router = express.Router();

function extrairObjectKeyDeFoto(dbFoto) {
  if (!dbFoto) return null;
  const s = String(dbFoto).trim();
  if (!s) return null;

  const idx = s.indexOf("/uploads/");
  if (idx >= 0) return s.slice(idx + 1);
  if (s.startsWith("/uploads/")) return s.slice(1);
  if (s.startsWith("uploads/")) return s;
  return null;
}

// ============================================================================
// STARTUP MIGRATIONS — executadas de forma idempotente no boot do servidor
// ============================================================================
async function runStartupMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS consentimentos_log (
      id                        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      responsavel_id            INT NOT NULL,
      aluno_id                  INT NOT NULL,
      escola_id                 INT NOT NULL,
      responsavel_nome          VARCHAR(255) NOT NULL,
      responsavel_cpf           VARCHAR(11)  NOT NULL,
      aluno_nome                VARCHAR(255) NOT NULL,
      acao                      ENUM('CONCEDER','REVOGAR') NOT NULL DEFAULT 'CONCEDER',
      canal                     ENUM('FISICO','DIGITAL_APP','DIGITAL_WEB') NOT NULL,
      versao_termo              VARCHAR(20) NOT NULL DEFAULT '3.0',
      ip_address                VARCHAR(45)  NULL,
      user_agent                TEXT         NULL,
      device_id                 VARCHAR(255) NULL,
      plataforma                VARCHAR(50)  NULL,
      chk_fotografia_cadastro   TINYINT(1) NOT NULL DEFAULT 0,
      chk_imagem_sistema        TINYINT(1) NOT NULL DEFAULT 0,
      chk_template_biometrico   TINYINT(1) NOT NULL DEFAULT 0,
      chk_sistemas_seguranca    TINYINT(1) NOT NULL DEFAULT 0,
      chk_app_educa_mobile      TINYINT(1) NOT NULL DEFAULT 0,
      chk_captura_educa_capture TINYINT(1) NOT NULL DEFAULT 0,
      confirmado_por_usuario_id INT          NULL,
      confirmado_por_nome       VARCHAR(255) NULL,
      confirmado_por_ip         VARCHAR(45)  NULL,
      criado_em                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_responsavel (responsavel_id),
      INDEX idx_aluno       (aluno_id),
      INDEX idx_escola      (escola_id),
      INDEX idx_criado_em   (criado_em)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Audit log jurídico de consentimentos LGPD — IMUTÁVEL'
  `);

  const alterColumns = [
    `ALTER TABLE responsaveis_alunos ADD COLUMN consentimento_canal
       ENUM('FISICO','DIGITAL_APP','DIGITAL_WEB') NULL DEFAULT NULL
       COMMENT 'Canal pelo qual o consentimento foi obtido'
       AFTER consentimento_imagem_por`,
    `ALTER TABLE responsaveis_alunos ADD COLUMN consentimento_versao_termo
       VARCHAR(20) NULL DEFAULT NULL
       COMMENT 'Versão do termo aceito (ex: 3.0)'
       AFTER consentimento_canal`,
    `ALTER TABLE responsaveis_alunos ADD COLUMN consentimento_log_id
       BIGINT UNSIGNED NULL DEFAULT NULL
       COMMENT 'Referência ao registro mais recente em consentimentos_log'
       AFTER consentimento_versao_termo`,
    `ALTER TABLE consentimentos_log ADD COLUMN termo_lido_em
       DATETIME NULL DEFAULT NULL
       COMMENT 'Timestamp de quando o responsável abriu o termo para leitura (audit LGPD)'
       AFTER plataforma`,
    `ALTER TABLE responsaveis ADD COLUMN termos_aceitos_em
       DATETIME NULL DEFAULT NULL
       COMMENT 'Timestamp do aceite dos Termos de Uso e Política de Privacidade no EDUCA-Mobile'`,
    `ALTER TABLE responsaveis ADD COLUMN termos_versao
       VARCHAR(10) NULL DEFAULT NULL
       COMMENT 'Versão dos Termos de Uso aceita pelo responsável'`,
    `ALTER TABLE responsaveis_alunos ADD COLUMN parentesco
       VARCHAR(30) NULL DEFAULT NULL
       COMMENT 'Grau de parentesco com o aluno (ex: Pai, Mãe, Avó, Tio)'
       AFTER pode_autorizar_terceiros`,
  ];

  for (const sql of alterColumns) {
    try {
      await pool.query(sql);
    } catch (e) {
      if (!e.message?.includes("Duplicate column")) {
        console.warn("[APP_PAIS][MIGRATION] ALTER ignorado:", e.message);
      }
    }
  }

  await pool.query(`
    UPDATE responsaveis_alunos
    SET consentimento_canal = 'FISICO', consentimento_versao_termo = '3.0'
    WHERE consentimento_imagem = 1 AND consentimento_canal IS NULL
  `);

  console.log(
    "[APP_PAIS][MIGRATION] consentimentos_log — responsaveis_alunos atualizado"
  );

  try {
    const [colsTel] = await pool.query(
      "SHOW COLUMNS FROM alunos LIKE 'telefone'"
    );
    if (colsTel.length === 0) {
      await pool.query(
        "ALTER TABLE alunos ADD COLUMN telefone VARCHAR(20) NULL AFTER cpf"
      );
      console.log("[APP_PAIS][MIGRATION] alunos.telefone — coluna adicionada OK");
    }
  } catch (e) {
    console.warn("[APP_PAIS][MIGRATION] alunos.telefone:", e.message);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_aluno_codigos (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      aluno_id BIGINT UNSIGNED NOT NULL,
      codigo CHAR(6) NOT NULL,
      destino VARCHAR(20) NOT NULL,
      expiracao DATETIME NOT NULL,
      usado_em DATETIME NULL,
      token_data_nasc VARCHAR(64) NULL,
      token_data_nasc_exp DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      INDEX idx_aluno_cod (aluno_id, codigo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  try {
    await pool.query(
      `INSERT INTO responsaveis (nome, cpf, email, status_global)
       VALUES ('Demo Apple Review', '00000000019', 'demo@educamelhor.com.br', 'ATIVO')
       ON DUPLICATE KEY UPDATE nome = nome`
    );
  } catch (e) {
    console.warn(
      "[APP_PAIS][MIGRATION] Erro ao garantir responsavel demo:",
      e.message
    );
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_telemetria_eventos (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NULL,
        aluno_id BIGINT NULL,
        turma_id INT NULL,
        serie VARCHAR(50) NULL,
        turma_nome VARCHAR(100) NULL,
        perfil VARCHAR(20) NOT NULL,
        usuario_id BIGINT NULL,
        evento VARCHAR(50) NOT NULL,
        modulo VARCHAR(50) NULL,
        card_id VARCHAR(50) NULL,
        card_label VARCHAR(100) NULL,
        tela VARCHAR(50) NULL,
        plataforma VARCHAR(20) NULL,
        metadados JSON NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_telem_created (created_at),
        INDEX idx_telem_escola (escola_id),
        INDEX idx_telem_serie (serie),
        INDEX idx_telem_turma (turma_id),
        INDEX idx_telem_perfil (perfil),
        INDEX idx_telem_modulo (modulo),
        INDEX idx_telem_evento (evento)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } catch (e) {
    console.warn(
      "[APP_PAIS][MIGRATION] Erro ao criar app_telemetria_eventos:",
      e.message
    );
  }
}

runStartupMigrations().catch((err) =>
  console.warn("[APP_PAIS][MIGRATION] Erro (não crítico):", err.message)
);

// ============================================================================
// 1. GET /ping
// ============================================================================
router.get("/ping", (_req, res) => {
  return res.json({ ok: true, msg: "APP_PAIS router OK", version: APP_PAIS_VERSION });
});

// ============================================================================
// 2. GET /me
// ============================================================================
router.get("/me", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id } = req.appPaisAuth;

    const [rows] = await db.query(
      "SELECT id, nome, cpf, email, telefone_celular, status_global, termos_aceitos_em FROM responsaveis WHERE id = ? LIMIT 1",
      [responsavel_id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "Responsável não encontrado." });
    }

    const [[{ pendente }]] = await db.query(
      `SELECT COUNT(*) AS pendente
       FROM responsaveis_alunos
       WHERE responsavel_id = ? AND ativo = 1 AND consentimento_imagem = 0`,
      [responsavel_id]
    );

    const [[vinculoInfo]] = await db.query(
      `SELECT
         MAX(principal) AS is_master,
         MAX(CASE WHEN principal = 0 THEN parentesco ELSE NULL END) AS parentesco
       FROM responsaveis_alunos
       WHERE responsavel_id = ? AND ativo = 1`,
      [responsavel_id]
    );

    return res.json({
      ok: true,
      responsavel: {
        ...rows[0],
        is_master: !!vinculoInfo?.is_master,
        parentesco: vinculoInfo?.parentesco || null,
      },
      termos_pendentes: !rows[0].termos_aceitos_em,
      consentimento_pendente: pendente > 0,
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em /me:", error);
    return res.status(500).json({ message: "Erro ao carregar sessão." });
  }
});

// ============================================================================
// 3. POST /perfil/alterar-email/solicitar
// ============================================================================
router.post("/perfil/alterar-email/solicitar", authAppPais, async (req, res) => {
  const { responsavel_id } = req.appPaisAuth;
  const novoEmail = String(req.body?.email || "")
    .trim()
    .toLowerCase();

  if (!emailValido(novoEmail)) {
    return res.status(400).json({ message: "E-mail inválido." });
  }

  try {
    const codigo = gerarCodigoOtp();
    const [ins] = await pool.query(
      `INSERT INTO app_pais_codigos (responsavel_id, codigo, canal, destino, expiracao)
       VALUES (?, ?, 'email', ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
      [responsavel_id, codigo, novoEmail]
    );
    try {
      await enviarCodigoPorEmail(novoEmail, codigo);
    } catch (sendErr) {
      await pool
        .query("DELETE FROM app_pais_codigos WHERE id = ?", [ins.insertId])
        .catch(() => {});
      throw sendErr;
    }
    return res.json({ ok: true, message: "Código enviado para o novo e-mail." });
  } catch (err) {
    console.error("[ALTERAR-EMAIL-SOLICITAR]", err);
    return res.status(500).json({ message: "Erro ao enviar código." });
  }
});

// ============================================================================
// 4. POST /perfil/alterar-email/verificar
// ============================================================================
router.post("/perfil/alterar-email/verificar", authAppPais, async (req, res) => {
  const { responsavel_id } = req.appPaisAuth;
  const codigo = normalizarCodigo(req.body?.codigo);

  if (!codigo) return res.status(400).json({ message: "Código obrigatório." });

  try {
    const [[registro]] = await pool.query(
      `SELECT * FROM app_pais_codigos
       WHERE responsavel_id = ? AND codigo = ? AND canal = 'email'
       ORDER BY id DESC LIMIT 1`,
      [responsavel_id, codigo]
    );

    if (!registro) return res.status(400).json({ message: "Código inválido." });
    if (new Date(registro.expiracao) < new Date()) {
      return res.status(400).json({ message: "Código expirado." });
    }

    await pool.query(
      "UPDATE app_pais_codigos SET usado_em = NOW() WHERE id = ?",
      [registro.id]
    );
    await pool.query("UPDATE responsaveis SET email = ? WHERE id = ?", [
      registro.destino,
      responsavel_id,
    ]);

    return res.json({
      ok: true,
      message: "E-mail alterado com sucesso!",
      email: registro.destino,
    });
  } catch (err) {
    console.error("[ALTERAR-EMAIL-VERIFICAR]", err);
    return res.status(500).json({ message: "Erro ao verificar código." });
  }
});

// ============================================================================
// 5. POST /perfil/salvar-telefone
// ============================================================================
router.post("/perfil/salvar-telefone", authAppPais, async (req, res) => {
  const { responsavel_id } = req.appPaisAuth;
  const telRaw = String(req.body?.telefone || "")
    .replace(/\D/g, "")
    .trim();
  const nomeRaw = String(req.body?.nome || "").trim();

  if (!telRaw || telRaw.length < 10 || telRaw.length > 11) {
    return res.status(400).json({
      message: "Informe um celular válido com DDD (10 ou 11 dígitos).",
    });
  }

  try {
    if (nomeRaw) {
      await pool.query(
        "UPDATE responsaveis SET telefone_celular = ?, nome = ? WHERE id = ?",
        [telRaw, nomeRaw, responsavel_id]
      );
      console.log(
        `[APP_PAIS][PERFIL] Celular + nome atualizados -> responsavel ${responsavel_id}`
      );
    } else {
      await pool.query(
        "UPDATE responsaveis SET telefone_celular = ? WHERE id = ?",
        [telRaw, responsavel_id]
      );
      console.log(
        `[APP_PAIS][PERFIL] Celular atualizado -> responsavel ${responsavel_id}`
      );
    }

    const mascara =
      telRaw.length === 11
        ? `(${telRaw.slice(0, 2)}) ${telRaw.slice(2, 7)}-${telRaw.slice(7)}`
        : `(${telRaw.slice(0, 2)}) ${telRaw.slice(2, 6)}-${telRaw.slice(6)}`;

    return res.json({ ok: true, telefone_mascara: mascara });
  } catch (err) {
    console.error("[PERFIL/SALVAR-TELEFONE]", err);
    return res
      .status(500)
      .json({ message: "Erro ao salvar celular. Tente novamente." });
  }
});

// ============================================================================
// 6. POST /termos/aceitar
// ============================================================================
router.post("/termos/aceitar", authAppPais, async (req, res) => {
  const { responsavel_id } = req.appPaisAuth;
  const VERSAO_TERMOS = "1.0";
  try {
    await pool.query(
      `UPDATE responsaveis
       SET termos_aceitos_em = NOW(), termos_versao = ?
       WHERE id = ?`,
      [VERSAO_TERMOS, responsavel_id]
    );
    console.log(
      `[APP_PAIS] Termos v${VERSAO_TERMOS} aceitos pelo responsavel_id=${responsavel_id}`
    );
    return res.json({ ok: true, versao: VERSAO_TERMOS });
  } catch (error) {
    console.error("[APP_PAIS] Erro em /termos/aceitar:", error);
    return res
      .status(500)
      .json({ message: "Erro ao registrar aceite dos termos." });
  }
});

// ============================================================================
// 7. GET /consentimento
// ============================================================================
router.get("/consentimento", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id } = req.appPaisAuth;

    const [alunos] = await db.query(
      `SELECT
         ra.aluno_id,
         a.estudante                   AS aluno_nome,
         ra.consentimento_imagem       AS consentimento_imagem,
         ra.consentimento_canal        AS canal,
         ra.consentimento_imagem_em    AS em,
         ra.consentimento_versao_termo AS versao_termo
       FROM responsaveis_alunos ra
       INNER JOIN alunos a ON a.id = ra.aluno_id
       WHERE ra.responsavel_id = ? AND ra.ativo = 1
       ORDER BY a.estudante ASC`,
      [responsavel_id]
    );

    const consentimento_pendente = alunos.some((a) => !a.consentimento_imagem);

    return res.json({
      ok: true,
      consentimento_pendente,
      alunos: alunos.map((a) => ({
        aluno_id: a.aluno_id,
        nome: a.aluno_nome,
        consentimento_imagem: !!a.consentimento_imagem,
        canal: a.canal || null,
        em: a.em || null,
        versao_termo: a.versao_termo || null,
      })),
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em /consentimento:", error);
    return res
      .status(500)
      .json({ message: "Erro ao carregar status de consentimento." });
  }
});

// ============================================================================
// 8. POST /consentimento/confirmar
// ============================================================================
router.post("/consentimento/confirmar", authAppPais, async (req, res) => {
  const db = pool;
  let conn = null;
  let inTransaction = false;

  try {
    const { responsavel_id } = req.appPaisAuth;

    const {
      aluno_ids,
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
        message: `Todos os 6 checkboxes são obrigatórios. Faltando: ${faltando.join(
          ", "
        )}`,
      });
    }

    const [[resp]] = await db.query(
      "SELECT nome, cpf FROM responsaveis WHERE id = ? LIMIT 1",
      [responsavel_id]
    );
    if (!resp) {
      return res
        .status(404)
        .json({ ok: false, message: "Responsável não encontrado." });
    }

    const ipAddress =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || null;
    const userAgentStr = req.headers["user-agent"] || null;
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
        message: "Consentimento já registrado para todos os alunos.",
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
          userAgentStr,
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
    console.error("[APP_PAIS] Erro em /consentimento/confirmar:", error);
    return res.status(500).json({
      ok: false,
      message: "Erro ao registrar consentimento digital.",
    });
  } finally {
    if (conn) conn.release();
  }
});

// ============================================================================
// 9. GET /alunos (Home Responsável)
// ============================================================================
router.get("/alunos", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id } = req.appPaisAuth;

    const [rows] = await db.query(
      `
      SELECT
        ra.escola_id AS escola_id,
        e.apelido    AS escola_apelido,

        a.id         AS aluno_id,
        a.estudante  AS aluno_nome,

        t.id         AS turma_id,
        t.nome       AS turma_nome,
        t.serie      AS turma_serie,
        t.turno      AS turma_turno,

        ra.pode_ver_boletim,
        ra.pode_ver_frequencia,
        ra.pode_ver_agenda,
        ra.pode_receber_notificacoes,
        ra.principal,

        pd.horario   AS entrada_hoje
      FROM responsaveis_alunos ra
      INNER JOIN escolas e ON e.id = ra.escola_id
      INNER JOIN alunos a ON a.id = ra.aluno_id
      LEFT JOIN turmas t ON t.id = a.turma_id
      LEFT JOIN presencas_diarias pd
        ON pd.aluno_id = a.id
        AND pd.escola_id = ra.escola_id
        AND pd.data = CURDATE()
      WHERE ra.responsavel_id = ?
        AND ra.ativo = 1
      ORDER BY ra.principal DESC, a.estudante ASC
      `,
      [responsavel_id]
    );

    const alunos = rows.map((r) => ({
      id: r.aluno_id,
      nome: r.aluno_nome,
      escola: {
        id: r.escola_id,
        apelido: r.escola_apelido ?? null,
      },
      turma: {
        id: r.turma_id ?? null,
        nome: r.turma_nome ?? null,
        serie: r.turma_serie ?? null,
        turno: r.turma_turno ?? null,
      },
      permissoes: {
        boletim: !!r.pode_ver_boletim,
        frequencia: !!r.pode_ver_frequencia,
        agenda: !!r.pode_ver_agenda,
        notificacoes: !!r.pode_receber_notificacoes,
      },
      principal: !!r.principal,
      entrada_hoje: r.entrada_hoje ?? null,
    }));

    const escolasUnicas = Array.from(
      new Set(rows.map((r) => String(r.escola_id)))
    );

    const escola =
      escolasUnicas.length === 1
        ? {
            id: rows[0]?.escola_id ?? null,
            apelido: rows[0]?.escola_apelido ?? null,
          }
        : null;

    return res.json({ ok: true, escola, alunos });
  } catch (error) {
    console.error("[APP_PAIS] Erro em /alunos:", error);
    return res.status(500).json({ message: "Erro ao listar alunos." });
  }
});

// ============================================================================
// 10. GET /alunos/:id/foto-url — URL assinada temporária (LGPD / Bucket privado)
// ============================================================================
router.get("/alunos/:id/foto-url", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id } = req.appPaisAuth;
    const aluno_id = Number(req.params?.id);

    if (!Number.isFinite(aluno_id)) {
      return res
        .status(400)
        .json({ ok: false, message: "aluno_id inválido." });
    }

    const [[row]] = await db.query(
      `
      SELECT
        ra.escola_id AS escola_id,
        a.foto       AS aluno_foto
      FROM responsaveis_alunos ra
      INNER JOIN alunos a ON a.id = ra.aluno_id
      WHERE ra.responsavel_id = ?
        AND ra.aluno_id = ?
        AND ra.ativo = 1
      LIMIT 1
      `,
      [responsavel_id, aluno_id]
    );

    if (!row) {
      return res
        .status(403)
        .json({ ok: false, message: "Acesso negado a este estudante." });
    }

    const escola_id = Number(row.escola_id);
    const objectKey = extrairObjectKeyDeFoto(row.aluno_foto);
    const ttl = Number(process.env.APP_PAIS_FOTO_URL_TTL_SECONDS || 3600);
    const signed = await getSignedGetObjectUrl(objectKey, ttl);

    return res.json({
      ok: true,
      escola_id,
      aluno_id,
      objectKey: signed.objectKey,
      url_assinada: signed.url,
      expires_in: signed.expiresIn,
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em /alunos/:id/foto-url:", error);
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao gerar URL assinada." });
  }
});

// ============================================================================
// 11–14. GET /governanca/boletim-config (+ aliases de compatibilidade OTA)
// ============================================================================
async function handleBoletimGovernancaConfig(req, res) {
  const db = pool;
  try {
    let escolaId = Number(req.query.escola_id || req.headers["x-escola-id"]);

    if (!escolaId && req.alunoAuth) {
      escolaId = Number(req.alunoAuth.escola_id);
    }

    if (!escolaId && req.appPaisAuth) {
      const alunoIdParam = Number(req.query.aluno_id);
      if (alunoIdParam) {
        const [[vinculo]] = await db.query(
          "SELECT escola_id FROM responsaveis_alunos WHERE responsavel_id = ? AND aluno_id = ? AND ativo = 1 LIMIT 1",
          [req.appPaisAuth.responsavel_id, alunoIdParam]
        );
        if (vinculo) {
          escolaId = Number(vinculo.escola_id);
        }
      }
    }

    if (!escolaId) {
      return res
        .status(400)
        .json({ ok: false, message: "escola_id é obrigatório." });
    }

    const { config, datas_limite_ceo, anoCorrente } =
      await obterGovernancaBoletimEscola(db, escolaId);

    return res.json({
      ok: true,
      config,
      datas_limite_ceo,
      ano_corrente: anoCorrente,
    });
  } catch (err) {
    console.error("[APP_PAIS][BOLETIM-GOVERNANCA-CONFIG]", err);
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao buscar config do boletim." });
  }
}

router.get(
  "/governanca/boletim-config",
  authAppPaisOuAluno,
  handleBoletimGovernancaConfig
);
router.get(
  "/governanca/boletim-app-config",
  authAppPaisOuAluno,
  handleBoletimGovernancaConfig
);
router.get(
  "/boletim-app-config",
  authAppPaisOuAluno,
  handleBoletimGovernancaConfig
);
router.get(
  "/boletim-config",
  authAppPaisOuAluno,
  handleBoletimGovernancaConfig
);

// ============================================================================
// 15. GET /boletim — Boletim Zero-Trust (Responsável & Estudante)
// ============================================================================
router.get("/boletim", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    if (req.alunoAuth) {
      const { aluno_id, escola_id } = req.alunoAuth;
      const reqAlunoId = parseInt(req.query.aluno_id, 10);
      if (reqAlunoId && reqAlunoId !== aluno_id) {
        return res.status(403).json({ message: "Acesso negado." });
      }
      const ano = req.query.ano ? parseInt(req.query.ano, 10) : null;
      let notasQuery = `SELECT n.ano, n.bimestre, d.nome AS disciplina, n.nota, n.faltas
        FROM notas n INNER JOIN disciplinas d ON d.id = n.disciplina_id
        WHERE n.escola_id = ? AND n.aluno_id = ?`;
      const params = [escola_id, aluno_id];
      if (ano) {
        notasQuery += " AND n.ano = ?";
        params.push(ano);
      }
      notasQuery += " ORDER BY n.ano DESC, n.bimestre ASC, d.nome ASC";
      const [rows] = await db.query(notasQuery, params);
      const gov = await obterGovernancaBoletimEscola(db, escola_id);
      const rowsFiltradas = filtrarRowsBoletimPorGovernanca(rows, gov);

      return res.json({
        ok: true,
        escola_id,
        aluno_id,
        rows: rowsFiltradas,
        config: gov.config,
        datas_limite_ceo: gov.datas_limite_ceo,
        ano_corrente: gov.anoCorrente,
      });
    }

    const { responsavel_id, cpf: cpfAuth } = req.appPaisAuth;
    const aluno_id = Number(req.query?.aluno_id);
    const ano = req.query?.ano != null ? Number(req.query.ano) : null;

    if (!Number.isFinite(aluno_id)) {
      return res.status(400).json({ message: "aluno_id é obrigatório." });
    }

    if (cpfAuth === "00000000019") {
      return res.json({
        ok: true,
        aluno: "Estudante Demo",
        turma: "Turma Demo",
        escola_id: null,
        rows: [],
        anos: [new Date().getFullYear()],
      });
    }

    const [[vinculo]] = await db.query(
      `SELECT escola_id, pode_ver_boletim
       FROM responsaveis_alunos
       WHERE responsavel_id = ? AND aluno_id = ? AND ativo = 1
       LIMIT 1`,
      [responsavel_id, aluno_id]
    );

    if (!vinculo) {
      return res
        .status(403)
        .json({ message: "Acesso negado a este estudante." });
    }
    if (!vinculo.pode_ver_boletim) {
      return res
        .status(403)
        .json({ message: "Sem permissão para ver boletim." });
    }

    const escola_id = Number(vinculo.escola_id);
    const params = [escola_id, aluno_id];
    let sql = `
      SELECT n.ano, n.bimestre, d.nome AS disciplina, n.nota, n.faltas
      FROM notas n
      INNER JOIN disciplinas d ON d.id = n.disciplina_id
      WHERE n.escola_id = ? AND n.aluno_id = ?
    `;
    if (Number.isFinite(ano)) {
      sql += " AND n.ano = ?";
      params.push(ano);
    }
    sql += " ORDER BY n.ano DESC, n.bimestre ASC, d.nome ASC";

    const [rows] = await db.query(sql, params);
    const gov = await obterGovernancaBoletimEscola(db, escola_id);
    const rowsFiltradas = filtrarRowsBoletimPorGovernanca(rows, gov);

    return res.json({
      ok: true,
      escola_id,
      aluno_id,
      rows: rowsFiltradas,
      config: gov.config,
      datas_limite_ceo: gov.datas_limite_ceo,
      ano_corrente: gov.anoCorrente,
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /boletim:", error);
    return res.status(500).json({ message: "Erro ao carregar boletim." });
  }
});

// ============================================================================
// 16. GET /boletim-pdf — Geração de Boletim em PDF (Zero-Trust: Notas + Ranking)
// Suporta Responsável e Estudante. Respeita governança bimestral e exibir_ranking.
// ============================================================================
router.get("/boletim-pdf", authAppPaisOuAluno, async (req, res) => {
  const db = pool;

  try {
    const aluno_id = Number(
      req.query?.aluno_id ?? (req.alunoAuth ? req.alunoAuth.aluno_id : NaN)
    );
    const ano = Number(req.query?.ano);
    const bimestreRaw =
      req.query?.bimestre != null ? Number(req.query.bimestre) : 4;
    const bimestre = Number.isFinite(bimestreRaw) ? bimestreRaw : 4;

    if (!Number.isFinite(aluno_id) || !Number.isFinite(ano)) {
      return res
        .status(400)
        .json({ message: "aluno_id e ano são obrigatórios." });
    }

    if (bimestre < 1 || bimestre > 4) {
      return res.status(400).json({ message: "bimestre inválido (1 a 4)." });
    }

    // DEMO-APPLE bypass
    if (req.appPaisAuth?.cpf === "00000000019") {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        'inline; filename="boletim-demo.pdf"'
      );
      const demoDoc = new PDFDocument();
      demoDoc.pipe(res);
      demoDoc
        .fontSize(18)
        .text("Boletim Demo - Apple Review", { align: "center" });
      demoDoc.moveDown();
      demoDoc.fontSize(12).text("Maria Eduarda Santos - 7º Ano Turma B");
      demoDoc.end();
      return;
    }

    let vinculo = null;

    if (req.alunoAuth) {
      if (Number(req.alunoAuth.aluno_id) !== aluno_id) {
        return res.status(403).json({ message: "Acesso negado." });
      }
      const [[alRow]] = await db.query(
        `
        SELECT
          a.escola_id,
          1                            AS pode_ver_boletim,
          a.estudante                  AS aluno_nome,
          COALESCE(tm.id, t.id)        AS turma_id,
          COALESCE(tm.nome, t.nome)    AS turma_nome,
          COALESCE(tm.serie, t.serie)  AS turma_serie,
          COALESCE(tm.turno, t.turno)  AS turma_turno,
          COALESCE(tm.regime, t.regime) AS turma_regime
        FROM alunos a
        LEFT JOIN turmas t ON t.id = a.turma_id
        LEFT JOIN matriculas m
          ON m.aluno_id = a.id
         AND m.escola_id = a.escola_id
         AND m.status IN ('ativo','matriculado')
         AND m.id = (
           SELECT MAX(m2.id) FROM matriculas m2
           WHERE m2.aluno_id = a.id
             AND m2.escola_id = a.escola_id
             AND m2.status IN ('ativo','matriculado')
         )
        LEFT JOIN turmas tm ON tm.id = m.turma_id
        WHERE a.id = ? AND a.escola_id = ?
        LIMIT 1
        `,
        [aluno_id, req.alunoAuth.escola_id]
      );
      vinculo = alRow || null;
    } else {
      const { responsavel_id } = req.appPaisAuth;
      const [[vRow]] = await db.query(
        `
        SELECT
          ra.escola_id,
          ra.pode_ver_boletim,
          a.estudante AS aluno_nome,
          a.turma_id  AS turma_id,
          t.nome      AS turma_nome,
          t.serie     AS turma_serie,
          t.turno     AS turma_turno,
          t.regime    AS turma_regime
        FROM responsaveis_alunos ra
        INNER JOIN alunos a ON a.id = ra.aluno_id
        LEFT JOIN turmas t ON t.id = a.turma_id
        WHERE ra.responsavel_id = ?
          AND ra.aluno_id = ?
          AND ra.ativo = 1
        LIMIT 1
        `,
        [responsavel_id, aluno_id]
      );
      vinculo = vRow || null;
    }

    if (!vinculo) {
      return res
        .status(403)
        .json({ message: "Acesso negado a este estudante." });
    }
    if (!vinculo.pode_ver_boletim) {
      return res
        .status(403)
        .json({ message: "Sem permissão para ver boletim." });
    }

    const escola_id = Number(vinculo.escola_id);

    // 1) Busca notas e aplica filtro Zero-Trust de governança bimestral
    const [rowsBrutas] = await db.query(
      `
      SELECT
        n.ano,
        n.bimestre,
        d.nome AS disciplina,
        n.nota,
        n.faltas
      FROM notas n
      INNER JOIN disciplinas d ON d.id = n.disciplina_id
      WHERE n.escola_id = ?
        AND n.aluno_id = ?
        AND n.ano = ?
      ORDER BY n.bimestre ASC, d.nome ASC
      `,
      [escola_id, aluno_id, ano]
    );

    const govPdf = await obterGovernancaBoletimEscola(db, escola_id);
    const rows = filtrarRowsBoletimPorGovernanca(rowsBrutas, govPdf);

    // 2) Governança Zero-Trust também no Ranking embutido no PDF
    const exibirRankingPdf = isValorGovernancaAtivo(
      govPdf.config["boletim.exibir_ranking"],
      true
    );
    const filtraBimestresAnoAtual = ano >= govPdf.anoCorrente;
    const bimsPermitidosPdf = filtraBimestresAnoAtual
      ? govPdf.bimestresLiberadosArray.filter((b) => b <= bimestre)
      : [1, 2, 3, 4].filter((b) => b <= bimestre);

    async function calcularRankingPdf(whereExtraSql = "", paramsExtra = []) {
      if (bimsPermitidosPdf.length === 0) {
        return { posicao: null, total: 0, label: "Sem notas liberadas" };
      }
      const placeholders = bimsPermitidosPdf.map(() => "?").join(",");
      const [ranks] = await db.query(
        `
        SELECT
          n.aluno_id,
          SUM(n.nota) AS soma_notas
        FROM notas n
        INNER JOIN alunos a ON a.id = n.aluno_id
        LEFT JOIN turmas t ON t.id = a.turma_id
        WHERE n.escola_id = ?
          AND n.ano = ?
          AND n.bimestre IN (${placeholders})
          AND n.nota IS NOT NULL
          ${whereExtraSql}
        GROUP BY n.aluno_id
        ORDER BY soma_notas DESC
        `,
        [escola_id, ano, ...bimsPermitidosPdf, ...paramsExtra]
      );

      const total = ranks.length;
      const idx = ranks.findIndex((x) => Number(x.aluno_id) === aluno_id);

      return {
        posicao: idx >= 0 ? idx + 1 : null,
        total,
        label: idx >= 0 ? `${idx + 1}º / ${total}` : `— / ${total}`,
      };
    }

    let rankingPdf = null;
    if (exibirRankingPdf) {
      const [rankingSala, rankingSerie, rankingTurno, rankingEscola] =
        await Promise.all([
          vinculo.turma_id
            ? calcularRankingPdf("AND t.id = ?", [vinculo.turma_id])
            : Promise.resolve({ label: "—" }),
          vinculo.turma_serie
            ? calcularRankingPdf("AND t.serie = ?", [vinculo.turma_serie])
            : Promise.resolve({ label: "—" }),
          vinculo.turma_turno
            ? calcularRankingPdf("AND t.turno = ?", [vinculo.turma_turno])
            : Promise.resolve({ label: "—" }),
          calcularRankingPdf(),
        ]);
      rankingPdf = { rankingSala, rankingSerie, rankingTurno, rankingEscola };
    }

    // 3) Geração do PDF em stream
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="boletim_${aluno_id}_${ano}.pdf"`
    );

    const doc = new PDFDocument({ size: "A4", margin: 40 });
    doc.pipe(res);

    doc.fontSize(18).text("EDUCA.MELHOR — Boletim", { align: "left" });
    doc.moveDown(0.5);

    doc.fontSize(11).fillColor("#111111");
    doc.text(`Aluno: ${vinculo.aluno_nome || `ID ${aluno_id}`}`);
    doc.text(
      `Turma: ${vinculo.turma_nome || "—"} | Série: ${
        vinculo.turma_serie || "—"
      } | Turno: ${vinculo.turma_turno || "—"}`
    );
    doc.text(`Ano letivo: ${ano}`);
    doc.moveDown(0.8);

    if (rankingPdf) {
      doc.fontSize(12).text(`Ranking (acumulado até ${bimestre}º bimestre)`, {
        underline: true,
      });
      doc.moveDown(0.4);
      doc.fontSize(11);
      doc.text(`Ranking sala:   ${rankingPdf.rankingSala.label}`);
      doc.text(`Ranking série:  ${rankingPdf.rankingSerie.label}`);
      doc.text(`Ranking turno:  ${rankingPdf.rankingTurno.label}`);
      doc.text(`Ranking escola: ${rankingPdf.rankingEscola.label}`);
      doc.moveDown(1);
    }

    doc.fontSize(12).text("Notas do ano (bimestres liberados)", {
      underline: true,
    });
    doc.moveDown(0.6);

    const porDisciplina = new Map();
    for (const r of rows) {
      const disc = String(r.disciplina || "—").trim() || "—";
      const bim = Number(r.bimestre);
      if (bim < 1 || bim > 4) continue;

      if (!porDisciplina.has(disc)) {
        porDisciplina.set(disc, { 1: null, 2: null, 3: null, 4: null });
      }
      porDisciplina.get(disc)[bim] = {
        nota: r.nota,
        faltas: r.faltas,
      };
    }

    const disciplinasOrdenadas = Array.from(porDisciplina.keys()).sort((a, b) =>
      a.localeCompare(b, "pt-BR", { sensitivity: "base" })
    );

    const X0 = 40;
    const GAP = 6;
    const W_DISC = 220;
    const W_BIM = 34;
    const W_FALTAS = 48;
    const W_RES = 72;

    const xDisc = X0;
    const xB1 = xDisc + W_DISC + GAP;
    const xB2 = xB1 + W_BIM + GAP;
    const xB3 = xB2 + W_BIM + GAP;
    const xB4 = xB3 + W_BIM + GAP;
    const xTF = xB4 + W_BIM + GAP;
    const xRes = xTF + W_FALTAS + GAP;

    const round2App = (v) =>
      Math.round((Number(v) + Number.EPSILON) * 100) / 100;
    const isTurmaSemestral =
      String(vinculo.turma_regime || "").toLowerCase() === "semestral";

    function classificarResultadoDisciplina(data) {
      if (!data) return "—";
      const n1 = data[1]?.nota != null ? Number(data[1].nota) : null;
      const n2 = data[2]?.nota != null ? Number(data[2].nota) : null;
      const n3 = data[3]?.nota != null ? Number(data[3].nota) : null;
      const n4 = data[4]?.nota != null ? Number(data[4].nota) : null;

      if (isTurmaSemestral) {
        if (n3 !== null || n4 !== null) {
          if (
            n3 === null ||
            n4 === null ||
            !Number.isFinite(n3) ||
            !Number.isFinite(n4)
          ) {
            return "Cursando...";
          }
          const mSem2 = round2App((n3 + n4) / 2);
          return mSem2 >= 5.0 ? "Aprovado" : "Recuperação";
        }
        if (
          n1 !== null &&
          n2 !== null &&
          Number.isFinite(n1) &&
          Number.isFinite(n2)
        ) {
          const mSem1 = round2App((n1 + n2) / 2);
          return mSem1 >= 5.0 ? "Aprovado" : "Recuperação";
        }
        return "Cursando...";
      }

      if (n1 === null || n2 === null || n3 === null || n4 === null) {
        return "Cursando...";
      }
      if (![n1, n2, n3, n4].every(Number.isFinite)) return "Cursando...";
      const mediaFinal = round2App((n1 + n2 + n3 + n4) / 4);
      return mediaFinal >= 5.0 ? "Aprovado" : "Recuperação";
    }

    function printTabelaHeader() {
      doc.fontSize(10).fillColor("#444444");
      const y = doc.y;

      doc.text("Disciplina", xDisc, y, { width: W_DISC });
      doc.text("1º", xB1, y, { width: W_BIM, align: "right" });
      doc.text("2º", xB2, y, { width: W_BIM, align: "right" });
      doc.text("3º", xB3, y, { width: W_BIM, align: "right" });
      doc.text("4º", xB4, y, { width: W_BIM, align: "right" });
      doc.text("Faltas", xTF, y, { width: W_FALTAS, align: "right" });
      doc.text("Resultado", xRes, y, { width: W_RES, align: "right" });

      doc.moveDown(0.2);
      doc.moveTo(X0, doc.y).lineTo(555, doc.y).strokeColor("#dddddd").stroke();
      doc.moveDown(0.3);

      doc.fontSize(10).fillColor("#111111");
    }

    if (disciplinasOrdenadas.length === 0) {
      doc.fontSize(11).fillColor("#111111");
      doc.text("Nenhuma nota liberada para este ano.");
      doc.moveDown(0.6);
    } else {
      printTabelaHeader();

      for (const disc of disciplinasOrdenadas) {
        if (doc.y > 760) {
          doc.addPage();
          doc.moveDown(0.2);
          printTabelaHeader();
        }

        const data = porDisciplina.get(disc);
        const formatNota = (cell) => {
          if (!cell || cell.nota == null) return "—";
          const n = Number(cell.nota);
          return Number.isFinite(n)
            ? round2App(n).toFixed(2).replace(".", ",")
            : "—";
        };

        const faltasTotal =
          (data[1]?.faltas != null ? Number(data[1].faltas) : 0) +
          (data[2]?.faltas != null ? Number(data[2].faltas) : 0) +
          (data[3]?.faltas != null ? Number(data[3].faltas) : 0) +
          (data[4]?.faltas != null ? Number(data[4].faltas) : 0);

        const resultado = classificarResultadoDisciplina(data);
        const y = doc.y;

        doc.text(disc, xDisc, y, { width: W_DISC });
        doc.text(formatNota(data[1]), xB1, y, { width: W_BIM, align: "right" });
        doc.text(formatNota(data[2]), xB2, y, { width: W_BIM, align: "right" });
        doc.text(formatNota(data[3]), xB3, y, { width: W_BIM, align: "right" });
        doc.text(formatNota(data[4]), xB4, y, { width: W_BIM, align: "right" });
        doc.text(String(faltasTotal), xTF, y, {
          width: W_FALTAS,
          align: "right",
        });
        doc.text(resultado, xRes, y, { width: W_RES, align: "right" });

        doc.moveDown(0.35);
      }

      doc.moveDown(0.5);
    }

    // Resumo geral do ano
    const notasAno = (rows || [])
      .map((r) => (r?.nota == null ? null : Number(r.nota)))
      .filter((n) => Number.isFinite(n));

    const faltasAno = (rows || []).reduce((acc, r) => {
      const f = r?.faltas == null ? 0 : Number(r.faltas);
      return acc + (Number.isFinite(f) ? f : 0);
    }, 0);

    const mediaAno =
      notasAno.length > 0
        ? round2App(notasAno.reduce((acc, v) => acc + v, 0) / notasAno.length)
        : null;

    const resultadosPorDisc = disciplinasOrdenadas.map((d) =>
      classificarResultadoDisciplina(porDisciplina.get(d))
    );
    const resultadoFinalAno =
      resultadosPorDisc.length === 0
        ? "—"
        : resultadosPorDisc.some((r) => r === "Cursando...")
        ? "Cursando..."
        : resultadosPorDisc.every((r) => r === "Aprovado")
        ? "Aprovado"
        : "Recuperação";

    const BOX_X = 40;
    const BOX_W = 555 - 40;
    const mediaTexto =
      mediaAno == null ? "—" : mediaAno.toFixed(2).replace(".", ",");

    doc.moveDown(0.8);
    doc
      .moveTo(BOX_X, doc.y)
      .lineTo(BOX_X + BOX_W, doc.y)
      .strokeColor("#e5e7eb")
      .stroke();
    doc.moveDown(0.6);

    if (doc.y > 660) doc.addPage();

    const cardTop = doc.y;
    const cardPad = 12;

    doc
      .roundedRect(BOX_X, cardTop, BOX_W, 92, 8)
      .fillColor("#f8fafc")
      .fill();

    doc.fillColor("#111111");
    doc
      .fontSize(12)
      .text("Resumo geral do ano", BOX_X + cardPad, cardTop + cardPad, {
        width: BOX_W - cardPad * 2,
        align: "left",
      });

    doc.fontSize(11).fillColor("#111111");
    const bodyTop = cardTop + cardPad + 22;
    doc.text(`Média geral do ano: ${mediaTexto}`, BOX_X + cardPad, bodyTop, {
      width: BOX_W - cardPad * 2,
      align: "left",
    });
    doc.text(
      `Total de faltas no ano: ${String(faltasAno)}`,
      BOX_X + cardPad,
      bodyTop + 18,
      {
        width: BOX_W - cardPad * 2,
        align: "left",
      }
    );
    doc.text(
      `Resultado final: ${resultadoFinalAno}`,
      BOX_X + cardPad,
      bodyTop + 36,
      {
        width: BOX_W - cardPad * 2,
        align: "left",
      }
    );

    doc.y = cardTop + 92 + 6;
    doc.fontSize(9).fillColor("#6b7280");
    const rodapeTexto = `Gerado em: ${new Date().toLocaleString("pt-BR")}`;
    const rodapeY = doc.page.height - 40;
    doc.text(rodapeTexto, 40, rodapeY, {
      width: doc.page.width - 80,
      align: "right",
      lineBreak: false,
    });

    doc.end();
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /boletim-pdf:", error);
    if (!res.headersSent) {
      return res
        .status(500)
        .json({ message: "Erro ao gerar boletim em PDF." });
    }
  }
});

// ============================================================================
// 17. GET /ranking — Ranking Zero-Trust (Responsável & Estudante)
// ============================================================================
router.get("/ranking", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    const alunoId = parseInt(req.query.aluno_id, 10);
    if (!alunoId) return res.status(400).json({ message: "aluno_id ausente" });

    if (req.appPaisAuth) {
      const { responsavel_id } = req.appPaisAuth;
      const [vinculo] = await db.query(
        "SELECT 1 FROM responsaveis_alunos WHERE responsavel_id = ? AND aluno_id = ? AND ativo = 1",
        [responsavel_id, alunoId]
      );
      if (vinculo.length === 0) {
        return res.status(403).json({ message: "Acesso negado." });
      }
    }

    if (req.alunoAuth) {
      if (req.alunoAuth.aluno_id !== alunoId) {
        return res.status(403).json({ message: "Acesso negado." });
      }
    }

    const anoRef = Number(req.query.ano) || new Date().getFullYear();
    const semNotasObj = { ranking: 0, total_alunos: 0, semNotas: true };
    const emptyRes = {
      escola: semNotasObj,
      turma: semNotasObj,
      serie: semNotasObj,
      turno: semNotasObj,
    };

    const [alRes] = await db.query(
      `SELECT a.escola_id, a.turma_id, t.serie, t.turno
       FROM alunos a
       LEFT JOIN turmas t ON t.id = a.turma_id
       WHERE a.id = ?`,
      [alunoId]
    );
    if (!alRes.length) return res.json(emptyRes);

    const { escola_id, turma_id, serie, turno } = alRes[0];

    const gov = await obterGovernancaBoletimEscola(db, escola_id);
    if (!isValorGovernancaAtivo(gov.config["boletim.exibir_ranking"], true)) {
      return res.status(403).json({
        ok: false,
        message:
          "A exibição do ranking está desativada pela direção da escola.",
      });
    }

    const bimParam = req.query.bimestre ? Number(req.query.bimestre) : null;
    if (
      anoRef >= gov.anoCorrente &&
      bimParam &&
      !gov.bimestresLiberados.has(bimParam)
    ) {
      return res.status(403).json({
        ok: false,
        message:
          "O ranking deste bimestre ainda não foi liberado pela direção.",
      });
    }

    const filtraBimestresAnoAtual = anoRef >= gov.anoCorrente;
    const bimsPermitidos = gov.bimestresLiberadosArray;
    if (filtraBimestresAnoAtual && bimsPermitidos.length === 0) {
      return res.json({
        ok: true,
        ranking: {
          sala: { label: "Sem notas", ...semNotasObj },
          serie: { label: "Sem notas", ...semNotasObj },
          turno: { label: "Sem notas", ...semNotasObj },
          escola: { label: "Sem notas", ...semNotasObj },
        },
      });
    }

    const bimPlaceholders = bimsPermitidos.map(() => "?").join(",");
    const filtroBimN = filtraBimestresAnoAtual
      ? ` AND n.bimestre IN (${bimPlaceholders})`
      : "";
    const filtroBimN2 = filtraBimestresAnoAtual
      ? ` AND n2.bimestre IN (${bimPlaceholders})`
      : "";
    const filtroBimN3 = filtraBimestresAnoAtual
      ? ` AND n3.bimestre IN (${bimPlaceholders})`
      : "";
    const paramsBim = filtraBimestresAnoAtual ? bimsPermitidos : [];

    const [somaRes] = await db.query(
      `SELECT SUM(n.nota) AS soma FROM notas n WHERE n.aluno_id = ? AND n.ano = ?${filtroBimN}`,
      [alunoId, anoRef, ...paramsBim]
    );
    const somaAluno = somaRes[0]?.soma;

    async function calcRanking(whereClause, params) {
      const [[{ total }]] = await db.query(
        `SELECT COUNT(*) AS total FROM (
          SELECT a2.id, SUM(n2.nota) AS soma_notas
          FROM alunos a2
          JOIN notas n2 ON n2.aluno_id = a2.id
          LEFT JOIN turmas t2 ON t2.id = a2.turma_id
          WHERE n2.ano = ?${filtroBimN2} ${whereClause}
          GROUP BY a2.id
          HAVING soma_notas IS NOT NULL
        ) x`,
        [anoRef, ...paramsBim, ...params]
      );

      if (!somaAluno) {
        return {
          ranking: total || 0,
          total_alunos: total || 0,
          semNotas: true,
        };
      }

      const [[{ posicao }]] = await db.query(
        `SELECT COUNT(*) + 1 AS posicao FROM (
          SELECT a2.id, SUM(n2.nota) AS soma_notas
          FROM alunos a2
          JOIN notas n2 ON n2.aluno_id = a2.id
          LEFT JOIN turmas t2 ON t2.id = a2.turma_id
          WHERE n2.ano = ?${filtroBimN2} ${whereClause}
          GROUP BY a2.id
          HAVING soma_notas IS NOT NULL
        ) r
        WHERE r.soma_notas > (
          SELECT SUM(n3.nota) FROM notas n3 WHERE n3.aluno_id = ? AND n3.ano = ?${filtroBimN3}
        )`,
        [anoRef, ...paramsBim, ...params, alunoId, anoRef, ...paramsBim]
      );

      return {
        ranking: posicao || 1,
        total_alunos: total || 0,
        semNotas: false,
      };
    }

    const [rkEscola, rkTurma, rkSerie, rkTurno] = await Promise.all([
      calcRanking("AND a2.escola_id = ?", [escola_id]),
      turma_id
        ? calcRanking("AND a2.turma_id = ?", [turma_id])
        : Promise.resolve(semNotasObj),
      serie
        ? calcRanking("AND a2.escola_id = ? AND t2.serie = ?", [
            escola_id,
            serie,
          ])
        : Promise.resolve(semNotasObj),
      turno
        ? calcRanking("AND a2.escola_id = ? AND t2.turno = ?", [
            escola_id,
            turno,
          ])
        : Promise.resolve(semNotasObj),
    ]);

    function fmtLabel(rk) {
      if (rk.semNotas) return "Sem notas";
      return `${rk.ranking}º / ${rk.total_alunos}`;
    }

    return res.json({
      ok: true,
      ranking: {
        sala: { label: fmtLabel(rkTurma), ...rkTurma },
        serie: { label: fmtLabel(rkSerie), ...rkSerie },
        turno: { label: fmtLabel(rkTurno), ...rkTurno },
        escola: { label: fmtLabel(rkEscola), ...rkEscola },
      },
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /ranking:", error);
    return res.status(500).json({ message: "Erro interno no servidor." });
  }
});

// ============================================================================
// 18 & 19. GET /conteudos/disciplinas & GET /conteudos (Catálogo Oficial v3.0)
// ============================================================================
router.get("/conteudos/disciplinas", authAppPaisOuAluno, async (req, res) => {
  return handleGetConteudosDisciplinas(pool, req, res);
});

router.get("/conteudos", authAppPaisOuAluno, async (req, res) => {
  return handleGetConteudos(pool, req, res);
});

// ============================================================================
// 20. GET /credenciais/contextos — lista estudantes onde o responsável é MASTER
// ============================================================================
router.get("/credenciais/contextos", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id } = req.appPaisAuth;

    const [rows] = await db.query(
      `
      SELECT
        ra.escola_id,
        e.apelido   AS escola_apelido,
        a.id        AS aluno_id,
        a.estudante AS aluno_nome
      FROM responsaveis_alunos ra
      INNER JOIN escolas e ON e.id = ra.escola_id
      INNER JOIN alunos  a ON a.id = ra.aluno_id
      WHERE ra.responsavel_id = ?
        AND ra.ativo = 1
        AND ra.principal = 1
        AND ra.pode_autorizar_terceiros = 1
      ORDER BY ra.escola_id ASC, a.estudante ASC
      `,
      [responsavel_id]
    );

    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.escola_id)) {
        map.set(r.escola_id, {
          escola: { id: r.escola_id, apelido: r.escola_apelido ?? null },
          estudantes: [],
        });
      }
      map.get(r.escola_id).estudantes.push({
        aluno_id: r.aluno_id,
        aluno_nome: r.aluno_nome,
      });
    }

    return res.json({ ok: true, contextos: Array.from(map.values()) });
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /credenciais/contextos:", error);
    return res
      .status(500)
      .json({ message: "Erro ao buscar contextos de credenciais." });
  }
});

// ============================================================================
// 21. GET /credenciais/buscar — busca responsável por CPF para credenciamento
// ============================================================================
router.get("/credenciais/buscar", authAppPais, async (req, res) => {
  const db = pool;
  const cpf = normalizarCpf(req.query?.cpf);

  if (!cpf) {
    return res.status(400).json({ message: "CPF é obrigatório." });
  }

  try {
    const [[resp]] = await db.query(
      "SELECT id, cpf, nome, email, status_global FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpf]
    );

    if (!resp) {
      return res.status(404).json({
        ok: false,
        code: "PRECISA_SOLICITAR_CREDENCIAMENTO",
        message:
          "Esse CPF precisa solicitar o credenciamento no EDUCA.MELHOR.",
      });
    }

    return res.json({ ok: true, responsavel: resp });
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /credenciais/buscar:", error);
    return res.status(500).json({ message: "Erro ao buscar CPF." });
  }
});

// ============================================================================
// 22. POST /credenciais/autorizar — responsável MASTER autoriza terceiro
// ============================================================================
router.post("/credenciais/autorizar", authAppPais, async (req, res) => {
  const db = pool;
  try {
    const { responsavel_id: masterId } = req.appPaisAuth;
    const { cpf, escola_id, aluno_id, permissoes = {}, parentesco } =
      req.body || {};

    const cpfNorm = normalizarCpf(cpf);
    const escolaId = Number(escola_id);
    const alunoId = Number(aluno_id);
    const parentescoVal = parentesco ? String(parentesco).trim() : null;

    if (!cpfNorm || !escolaId || !alunoId) {
      return res
        .status(400)
        .json({ message: "cpf, escola_id e aluno_id são obrigatórios." });
    }

    const [[vinculoMaster]] = await db.query(
      `SELECT id FROM responsaveis_alunos
       WHERE responsavel_id = ? AND escola_id = ? AND aluno_id = ?
         AND ativo = 1 AND principal = 1 AND pode_autorizar_terceiros = 1
       LIMIT 1`,
      [masterId, escolaId, alunoId]
    );

    if (!vinculoMaster) {
      return res.status(403).json({
        message:
          "Você não tem permissão para credenciar nesta escola/estudante.",
      });
    }

    await db.query(
      `INSERT INTO responsaveis (cpf, nome, email, status_global)
       VALUES (?, 'PENDENTE', NULL, 'ATIVO')
       ON DUPLICATE KEY UPDATE status_global = IF(status_global = 'PENDENTE', 'ATIVO', status_global)`,
      [cpfNorm]
    );

    const [[respRow]] = await db.query(
      "SELECT id FROM responsaveis WHERE cpf = ? LIMIT 1",
      [cpfNorm]
    );
    if (!respRow) {
      return res
        .status(500)
        .json({ message: "Falha ao localizar o responsável." });
    }
    const novoRespId = respRow.id;

    const podeVerBoletim = permissoes.boletim ? 1 : 0;
    const podeAutorizarTerceiros = permissoes.credenciais ? 1 : 0;

    await db.query(
      `INSERT INTO responsaveis_alunos
         (responsavel_id, aluno_id, escola_id, ativo, principal, pode_ver_boletim, pode_autorizar_terceiros, parentesco)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         ativo                    = 1,
         pode_ver_boletim         = VALUES(pode_ver_boletim),
         pode_autorizar_terceiros = VALUES(pode_autorizar_terceiros),
         parentesco               = IF(VALUES(parentesco) IS NOT NULL, VALUES(parentesco), parentesco)`,
      [
        novoRespId,
        alunoId,
        escolaId,
        podeVerBoletim,
        podeAutorizarTerceiros,
        parentescoVal,
      ]
    );

    console.log(
      `[APP_PAIS] CPF ${cpfNorm} credenciado pelo master ${masterId} | parentesco: ${
        parentescoVal || "não informado"
      }`
    );

    return res.json({
      ok: true,
      message: "CPF credenciado com sucesso.",
      responsavel_id: novoRespId,
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em POST /credenciais/autorizar:", error);
    return res.status(500).json({ message: "Erro ao autorizar credencial." });
  }
});

// ============================================================================
// 23. GET /registros — Registros Pedagógicos & Disciplinares + Pontuação CCMDF
// Suporta Responsável e Estudante, convocações, seletor de anos e no-store.
// ============================================================================
router.get("/registros", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    const isAppPais = !!req.appPaisAuth;
    const authData = isAppPais ? req.appPaisAuth : req.alunoAuth;

    const aluno_id = Number(req.query?.aluno_id);
    const ano = req.query?.ano ? Number(req.query.ano) : null;
    const tipo = req.query?.tipo || "all";

    if (!Number.isFinite(aluno_id)) {
      return res.status(400).json({ message: "aluno_id é obrigatório." });
    }

    // DEMO-APPLE bypass
    if (isAppPais && authData?.cpf === "00000000019") {
      return res.json({
        ok: true,
        anos: [],
        pontuacao: null,
        pedagogicos: [],
        disciplinares: [],
        registros: [],
      });
    }

    let vinculo;
    if (isAppPais) {
      const [[v]] = await db.query(
        `SELECT escola_id
         FROM responsaveis_alunos
         WHERE responsavel_id = ? AND aluno_id = ? AND ativo = 1
         LIMIT 1`,
        [authData.responsavel_id, aluno_id]
      );
      vinculo = v;
    } else {
      const [[v]] = await db.query(
        "SELECT escola_id FROM alunos WHERE id = ? AND status = 'ativo' LIMIT 1",
        [authData.aluno_id]
      );
      if (v && authData.aluno_id === aluno_id) vinculo = v;
    }

    if (!vinculo) {
      return res
        .status(403)
        .json({ message: "Acesso negado a este estudante." });
    }

    const escola_id = Number(vinculo.escola_id);
    const anoFiltro = Number.isFinite(ano) ? ano : null;

    // Isolamento estrito Portaria Conjunta SEEDF/SSP-DF nº 22/2020 (CCMDF):
    // Pontuação comportamental nunca vaza para escolas públicas regulares nem particulares.
    const [[escolaRow]] = await db.query(
      "SELECT tipo, origem FROM escolas WHERE id = ?",
      [escola_id]
    );
    const origemEscola = String(escolaRow?.origem || "")
      .trim()
      .toLowerCase();
    const escolaTipo =
      typeof escolaRow?.tipo === "string"
        ? escolaRow.tipo
        : JSON.stringify(escolaRow?.tipo || "");
    const isCivicoMilitar =
      origemEscola !== "particular" &&
      (escolaTipo.toUpperCase().includes("CCMDF") ||
        escolaTipo.toLowerCase().includes("militar"));

    let pontuacaoFinal = null;
    if (isCivicoMilitar) {
      try {
        const anoAtualPt = new Date().getFullYear();
        const [regAnoAnterior] = await db.query(
          `SELECT SUM(CASE WHEN o.tipo_ocorrencia='MERITO' THEN 0 ELSE COALESCE(r.pontos,0) END) AS soma_pontos
           FROM ocorrencias_disciplinares o
           LEFT JOIN registros_ocorrencias r ON r.descricao_ocorrencia = o.motivo
           WHERE o.aluno_id=? AND o.escola_id=? AND o.status!='CANCELADA' AND YEAR(o.data_ocorrencia)=?`,
          [aluno_id, escola_id, anoAtualPt - 1]
        );
        const temHistorico = regAnoAnterior[0]?.soma_pontos !== null;
        const saldoInicial = temHistorico
          ? Math.max(
              0,
              Math.min(
                10,
                parseFloat(
                  (8.0 + Number(regAnoAnterior[0].soma_pontos)).toFixed(2)
                )
              )
            )
          : 8.0;

        const merito = await calcularEUpsertMerito(aluno_id, escola_id);
        await calcularEUpsertBonusMedia(aluno_id, escola_id);

        const [ptRows] = await db.query(
          `SELECT o.tipo_ocorrencia, o.motivo,
                  CASE WHEN o.tipo_ocorrencia = 'MERITO' THEN 0
                   ELSE COALESCE(r.pontos,0) END AS pontos,
                  COALESCE(r.medida_disciplinar,'') AS medida_disciplinar,
                  COALESCE(o.dias_suspensao,1) AS dias_suspensao,
                  r.id AS reg_id
           FROM ocorrencias_disciplinares o
           LEFT JOIN registros_ocorrencias r ON r.descricao_ocorrencia = o.motivo
           WHERE o.aluno_id = ? AND o.escola_id = ? AND o.status != 'CANCELADA'`,
          [aluno_id, escola_id]
        );
        const totalBase = ptRows.reduce(
          (s, r) =>
            s +
            pontosEfetivos(
              r.pontos,
              r.medida_disciplinar,
              r.dias_suspensao
            ),
          0
        );
        pontuacaoFinal = Math.max(
          0,
          Math.min(10, saldoInicial + totalBase + merito.bonusTotal)
        ).toFixed(2);
      } catch (e) {
        console.error("[APP_PAIS][PONTUACAO] ERRO:", e.message);
      }
    }

    let disciplinares = [];
    if (tipo === "disciplinar" || tipo === "all") {
      const params = [escola_id, aluno_id];
      let sql = `
        SELECT
          o.id,
          'disciplinar'                               AS tipo,
          COALESCE(o.tipo_ocorrencia, 'Disciplinar')  AS titulo,
          DATE_FORMAT(o.data_ocorrencia, '%d/%m/%Y')  AS data,
          COALESCE(o.motivo, o.descricao, '')         AS resumo,
          COALESCE(o.descricao, o.motivo, '')         AS texto_completo,
          o.status,
          o.data_ocorrencia,
          o.convocar_responsavel,
          DATE_FORMAT(o.data_comparecimento_responsavel, '%d/%m/%Y %H:%i') AS data_comparecimento_responsavel
        FROM ocorrencias_disciplinares o
        WHERE o.escola_id = ? AND o.aluno_id = ?
          AND o.status != 'CANCELADA'
      `;
      if (anoFiltro) {
        sql += " AND YEAR(o.data_ocorrencia) = ?";
        params.push(anoFiltro);
      }
      sql += " ORDER BY o.data_ocorrencia DESC LIMIT 100";
      const [rows] = await db.query(sql, params);
      disciplinares = rows;
    }

    let pedagogicos = [];
    if (tipo === "pedagogico" || tipo === "all") {
      try {
        const params = [escola_id, aluno_id];
        let sql = `
          SELECT
            o.id,
            'pedagogico'                                  AS tipo,
            COALESCE(o.categoria, 'Relatório Pedagógico') AS titulo,
            DATE_FORMAT(o.data_ocorrencia, '%d/%m/%Y')    AS data,
            COALESCE(o.motivo, o.descricao, '')           AS resumo,
            COALESCE(o.descricao, o.motivo, '')           AS texto_completo,
            o.data_ocorrencia                             AS data_registro,
            o.convocar_responsavel,
            DATE_FORMAT(o.data_comparecimento_responsavel, '%d/%m/%Y %H:%i') AS data_comparecimento_responsavel
          FROM ocorrencias_pedagogicas o
          WHERE o.escola_id = ? AND o.aluno_id = ?
            AND o.status != 'CANCELADA'
        `;
        if (anoFiltro) {
          sql += " AND YEAR(o.data_ocorrencia) = ?";
          params.push(anoFiltro);
        }
        sql += " ORDER BY o.data_ocorrencia DESC, o.id DESC LIMIT 100";
        const [rows] = await db.query(sql, params);
        pedagogicos = rows;
      } catch (e) {
        console.warn(
          "[APP_PAIS] Erro ao buscar ocorrencias_pedagogicas:",
          e.code
        );
        pedagogicos = [];
      }
    }

    const [anosRows] = await db.query(
      `SELECT DISTINCT YEAR(data_ocorrencia) AS ano
       FROM ocorrencias_disciplinares
       WHERE escola_id = ? AND aluno_id = ? AND status != 'CANCELADA'
       ORDER BY ano DESC`,
      [escola_id, aluno_id]
    );
    const anos = anosRows.map((r) => Number(r.ano));

    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate"
    );
    return res.json({
      ok: true,
      aluno_id,
      escola_id,
      anos,
      pontuacao: pontuacaoFinal,
      disciplinares,
      pedagogicos,
    });
  } catch (error) {
    console.error("[APP_PAIS] Erro em GET /registros:", error);
    return res.status(500).json({ message: "Erro ao buscar registros." });
  }
});

// ============================================================================
// 24. POST /registros/ler — Confirmação de leitura com blindagem Anti-IDOR
// ============================================================================
router.post("/registros/ler", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    // Perfil estudante: confirmação de leitura no banco é exclusiva de responsáveis
    if (req.alunoAuth) {
      return res.json({ ok: true, skipped: "aluno" });
    }

    const { responsavel_id } = req.appPaisAuth;
    const ocorrenciaId = Number(req.body?.id);
    const tipo = String(req.body?.tipo || "").trim();

    if (
      !Number.isFinite(ocorrenciaId) ||
      (tipo !== "disciplinar" && tipo !== "pedagogico")
    ) {
      return res
        .status(400)
        .json({ message: "ID e tipo válido são obrigatórios." });
    }

    if (tipo === "disciplinar") {
      const [[permitido]] = await db.query(
        `SELECT 1
         FROM ocorrencias_disciplinares o
         INNER JOIN responsaveis_alunos ra
           ON ra.aluno_id = o.aluno_id
          AND ra.escola_id = o.escola_id
          AND ra.responsavel_id = ?
          AND ra.ativo = 1
         WHERE o.id = ?
         LIMIT 1`,
        [responsavel_id, ocorrenciaId]
      );
      if (!permitido) {
        return res
          .status(403)
          .json({ message: "Acesso negado a este registro." });
      }
      await db.query(
        "INSERT IGNORE INTO ocorrencias_visualizacoes (ocorrencia_id, responsavel_id, visualizado_em) VALUES (?, ?, NOW())",
        [ocorrenciaId, responsavel_id]
      );
    } else {
      const [[permitido]] = await db.query(
        `SELECT 1
         FROM ocorrencias_pedagogicas o
         INNER JOIN responsaveis_alunos ra
           ON ra.aluno_id = o.aluno_id
          AND ra.escola_id = o.escola_id
          AND ra.responsavel_id = ?
          AND ra.ativo = 1
         WHERE o.id = ?
         LIMIT 1`,
        [responsavel_id, ocorrenciaId]
      );
      if (!permitido) {
        return res
          .status(403)
          .json({ message: "Acesso negado a este registro." });
      }
      await db.query(
        "INSERT IGNORE INTO ocorrencias_pedagogicas_visualizacoes (ocorrencia_id, responsavel_id, visualizado_em) VALUES (?, ?, NOW())",
        [ocorrenciaId, responsavel_id]
      );
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error("[APP_PAIS] Erro em POST /registros/ler:", error);
    return res
      .status(500)
      .json({ message: "Erro ao marcar registro como lido." });
  }
});

// ============================================================================
// 25. GET /noticias — Notícias ativas da escola (Responsável & Estudante)
// ============================================================================
router.get("/noticias", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    let escola_id = null;

    if (req.alunoAuth) {
      escola_id = req.alunoAuth.escola_id;
    } else if (req.appPaisAuth) {
      const responsavel_id = req.appPaisAuth.responsavel_id;
      const [[vinculo]] = await db.query(
        `SELECT escola_id FROM responsaveis_alunos
         WHERE responsavel_id = ? AND ativo = 1
         ORDER BY id ASC LIMIT 1`,
        [responsavel_id]
      );
      escola_id = vinculo?.escola_id ?? null;
    }

    if (!escola_id) {
      return res.json({ ok: true, noticias: [] });
    }

    const [rows] = await db.query(
      `SELECT id, titulo, descricao, imagem_url, criado_em
       FROM noticias
       WHERE escola_id = ? AND ativo = 1
       ORDER BY criado_em DESC
       LIMIT 50`,
      [escola_id]
    );

    return res.json({ ok: true, noticias: rows });
  } catch (err) {
    console.error("[APP_PAIS][NOTICIAS] Erro:", err);
    return res.status(500).json({ message: "Erro ao carregar notícias." });
  }
});

// ============================================================================
// 26. GET /biblioteca/acervo — Catálogo de livros da escola
// ============================================================================
router.get("/biblioteca/acervo", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    let escola_id = null;

    if (req.alunoAuth) {
      escola_id = req.alunoAuth.escola_id;
    } else if (req.appPaisAuth) {
      const responsavel_id = req.appPaisAuth.responsavel_id;
      const [[vinculo]] = await db.query(
        `SELECT escola_id FROM responsaveis_alunos
         WHERE responsavel_id = ? AND ativo = 1
         ORDER BY id ASC LIMIT 1`,
        [responsavel_id]
      );
      escola_id = vinculo?.escola_id ?? null;
    }

    if (!escola_id) {
      return res.json({ ok: true, livros: [], total: 0, page: 1, limit: 24 });
    }

    const q = String(req.query.q || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(48, Math.max(1, parseInt(req.query.limit, 10) || 24));
    const offset = (page - 1) * limit;

    const params = [escola_id];
    let whereClause = "WHERE bae.escola_id = ? AND bae.ativo = 1";

    if (q) {
      whereClause +=
        " AND (ba.titulo LIKE ? OR ba.autor LIKE ? OR ba.isbn LIKE ?)";
      const like = `%${q}%`;
      params.push(like, like, like);
    }

    const [countRows] = await db.query(
      `SELECT COUNT(*) AS total
       FROM biblioteca_acervo_escola bae
       JOIN biblioteca_acervo ba ON ba.id = bae.acervo_id
       ${whereClause}`,
      params
    );
    const total = countRows[0]?.total ?? 0;

    const [livros] = await db.query(
      `SELECT
         ba.id,
         ba.isbn,
         ba.titulo,
         ba.autor,
         ba.editora,
         ba.ano_publicacao,
         ba.genero,
         ba.categoria,
         ba.sinopse,
         ba.num_paginas,
         ba.capa_url,
         bae.id AS estoque_id,
         bae.exemplares,
         bae.exemplares_disponiveis
       FROM biblioteca_acervo_escola bae
       JOIN biblioteca_acervo ba ON ba.id = bae.acervo_id
       ${whereClause}
       ORDER BY ba.titulo ASC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return res.json({ ok: true, livros, total, page, limit });
  } catch (err) {
    console.error("[APP_PAIS][BIBLIOTECA] Erro:", err);
    return res.status(500).json({ message: "Erro ao carregar o acervo." });
  }
});

// ============================================================================
// 27. POST /devices/register — Registro de Push Token (Responsável & Estudante)
// ============================================================================
router.post("/devices/register", authAppPaisOuAluno, async (req, res) => {
  const db = pool;
  try {
    const isAppPais = !!req.appPaisAuth;
    const responsavel_id = isAppPais ? req.appPaisAuth.responsavel_id : null;
    const aluno_id = !isAppPais ? req.alunoAuth.aluno_id : null;
    const escola_id =
      req.body?.escola_id ||
      (isAppPais ? req.appPaisAuth.escola_id : req.alunoAuth.escola_id) ||
      null;

    const device_token = req.body?.device_token || req.body?.token;
    const plataforma = req.body?.plataforma;

    if (!device_token || (!responsavel_id && !aluno_id)) {
      return res.status(400).json({
        message:
          "device_token e identificação (responsável ou aluno) são obrigatórios.",
      });
    }

    await db.query(
      `INSERT INTO mobile_devices
         (responsavel_id, aluno_id, escola_id, device_token, plataforma, ativo, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         ativo = 1,
         plataforma = VALUES(plataforma),
         updated_at = NOW()`,
      [
        responsavel_id,
        aluno_id,
        escola_id,
        device_token,
        plataforma || "unknown",
      ]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error("[APP_PAIS] Erro em POST /devices/register:", err);
    return res.status(500).json({ message: "Erro ao registrar device." });
  }
});

export default router;
