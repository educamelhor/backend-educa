// services/escolaHorariosSchemaService.js
// ============================================================================
// EDUCA.MELHOR — Domínio Dual-Mode (ERP_COMPLETO vs HORARIOS_STANDALONE)
// & Motor de Licenciamento / Assinatura Anual por Faixa de Turmas (Asaas B2B)
// ============================================================================

import crypto from "crypto";
import pool from "../db.js";

let _escolaHorariosSchemaReady = false;

// Cache curto em memória (15s) para validação Zero-Trust de escola em cada request
const _escolaGuardCache = new Map();
const ESCOLA_CACHE_TTL_MS = 15_000;

export function invalidarCacheEscolaHorarios(escolaId = null) {
  if (escolaId == null) {
    _escolaGuardCache.clear();
    return;
  }
  _escolaGuardCache.delete(Number(escolaId));
}

async function safeAddColumn(dbConn, table, column, definition) {
  try {
    const [cols] = await dbConn.query(
      `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND COLUMN_NAME = ?`,
      [table, column]
    );
    if (!cols || cols.length === 0) {
      await dbConn.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  } catch (err) {
    console.warn(`[HORARIOS_SAAS][MIGRATION] Aviso ADD ${table}.${column}:`, err?.message);
  }
}

export const MODULOS_SUITE_HORARIOS_STANDALONE = [
  "secretaria.etapas",
  "secretaria.disciplinas",
  "secretaria.turmas",
  "secretaria.cargas_horarias",
  "secretaria.professores",
  "secretaria.modulacao",
  "secretaria.horarios",
];

export const PLANOS_DEFAULT_HORARIOS_ANUAL = [
  {
    codigo: "FAIXA_P",
    nome_plano: "Plano Porte P (Até 12 Turmas)",
    descricao: "Licença anual completa do Gerador de Horários para escolas de até 12 turmas ativas.",
    min_turmas: 1,
    max_turmas: 12,
    dias_cobertura: 365,
    valor_ancora: 1190.0,
    valor_anual: 590.0,
    destaque: 0,
    ordem: 1,
  },
  {
    codigo: "FAIXA_M",
    nome_plano: "Plano Porte M (13 a 30 Turmas)",
    descricao: "Licença anual completa do Gerador de Horários para escolas de 13 a 30 turmas ativas.",
    min_turmas: 13,
    max_turmas: 30,
    dias_cobertura: 365,
    valor_ancora: 1890.0,
    valor_anual: 990.0,
    destaque: 1,
    ordem: 2,
  },
  {
    codigo: "FAIXA_G",
    nome_plano: "Plano Porte G (31 a 60 Turmas)",
    descricao: "Licença anual completa para escolas de grande porte, multi-turno ou tempo integral (31 a 60 turmas).",
    min_turmas: 31,
    max_turmas: 60,
    dias_cobertura: 365,
    valor_ancora: 2690.0,
    valor_anual: 1590.0,
    destaque: 0,
    ordem: 3,
  },
  {
    codigo: "FAIXA_REDE",
    nome_plano: "Plano Complexo / Rede (61 a 200 Turmas)",
    descricao: "Licença anual corporativa para complexos educacionais acima de 60 turmas ativas.",
    min_turmas: 61,
    max_turmas: 200,
    dias_cobertura: 365,
    valor_ancora: 3890.0,
    valor_anual: 2490.0,
    destaque: 0,
    ordem: 4,
  },
];

export async function ensureEscolaHorariosSchema(dbConn = pool) {
  if (_escolaHorariosSchemaReady) return;

  try {
    // 1) Tabela auxiliar resiliente `escolas_modo_contratacao` (100% imune a falhas de ALTER em `escolas` por datas legadas '0000-00-00' no MySQL 8)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS escolas_modo_contratacao (
        escola_id        INT NOT NULL PRIMARY KEY,
        modo_contratacao ENUM('ERP_COMPLETO', 'HORARIOS_STANDALONE') NOT NULL DEFAULT 'ERP_COMPLETO',
        tipo_rede        VARCHAR(40) DEFAULT NULL COMMENT 'PRIVADA | PUBLICA_SEEDF | PUBLICA_ESTADUAL | PUBLICA_MUNICIPAL',
        updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Best-effort nas colunas diretas de `escolas` (sem depender delas nas queries)
    await safeAddColumn(
      dbConn,
      "escolas",
      "modo_contratacao",
      "ENUM('ERP_COMPLETO', 'HORARIOS_STANDALONE') NOT NULL DEFAULT 'ERP_COMPLETO'"
    );
    await safeAddColumn(
      dbConn,
      "escolas",
      "tipo_rede",
      "VARCHAR(40) DEFAULT NULL COMMENT 'PRIVADA | PUBLICA_SEEDF | PUBLICA_ESTADUAL | PUBLICA_MUNICIPAL'"
    );

    // 2) Professores: CPF opcional (NULL) + apelido + flag de vaga genérica (Prof_1, Prof_5...)
    try {
      const [cpfCol] = await dbConn.query(
        `SELECT IS_NULLABLE, COLUMN_TYPE
           FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'professores'
            AND COLUMN_NAME = 'cpf'`
      );
      if (cpfCol && cpfCol.length > 0 && String(cpfCol[0].IS_NULLABLE).toUpperCase() === "NO") {
        await dbConn.query(`ALTER TABLE professores MODIFY COLUMN cpf VARCHAR(20) DEFAULT NULL`);
      }
    } catch (errCpf) {
      console.warn("[HORARIOS_SAAS][MIGRATION] Aviso MODIFY professores.cpf:", errCpf?.message);
    }

    await safeAddColumn(dbConn, "professores", "apelido", "VARCHAR(40) DEFAULT NULL");
    await safeAddColumn(
      dbConn,
      "professores",
      "eh_vaga_generica",
      "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = Vaga temporária/genérica sem CPF (ex: Prof_1)'"
    );

    // 3) Bugfix P0: coluna `updated_at` em `grade_resultado` (evita HTTP 500 em /api/grade/meu-horario)
    await safeAddColumn(
      dbConn,
      "grade_resultado",
      "updated_at",
      "DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"
    );

    // 4) Proteção anti-força bruta em `otp_codes` (tentativas máximas = 5)
    await safeAddColumn(
      dbConn,
      "otp_codes",
      "tentativas",
      "INT NOT NULL DEFAULT 0"
    );

    // 5) Desacoplamento de Eletivas/IFA/Agrupamentos sem exigir alunos cadastrados
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS agrupamento_turmas (
        id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id       INT NOT NULL,
        agrupamento_id  INT NOT NULL,
        turma_id        INT NOT NULL,
        created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_agrupamento_turma (agrupamento_id, turma_id),
        INDEX idx_agrup_turmas_escola (escola_id, agrupamento_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 6) Tabela de Planos Anuais por Faixa de Turmas (Editável pelo CEO)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS config_planos_horarios (
        codigo                     VARCHAR(30) NOT NULL PRIMARY KEY,
        nome_plano                 VARCHAR(120) NOT NULL,
        descricao                  VARCHAR(255) DEFAULT NULL,
        min_turmas                 INT NOT NULL DEFAULT 1,
        max_turmas                 INT NOT NULL DEFAULT 12,
        dias_cobertura             INT NOT NULL DEFAULT 365,
        valor_ancora               DECIMAL(10,2) NOT NULL DEFAULT 1190.00,
        valor_anual                DECIMAL(10,2) NOT NULL DEFAULT 590.00,
        destaque                   TINYINT(1) NOT NULL DEFAULT 0,
        ordem                      INT NOT NULL DEFAULT 1,
        lote_fundador_ativo        TINYINT(1) NOT NULL DEFAULT 1,
        lote_fundador_badge        VARCHAR(90) NOT NULL DEFAULT 'SAFRA 2027 • CONDIÇÃO DE LANÇAMENTO',
        dias_tolerancia_vencimento INT NOT NULL DEFAULT 7,
        ativo                      TINYINT(1) NOT NULL DEFAULT 1,
        updated_by                 VARCHAR(150) DEFAULT NULL,
        updated_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [[cntPlanos]] = await dbConn.query(
      "SELECT COUNT(*) AS total FROM config_planos_horarios"
    );
    if (!cntPlanos || Number(cntPlanos.total) === 0) {
      for (const p of PLANOS_DEFAULT_HORARIOS_ANUAL) {
        await dbConn.query(
          `INSERT INTO config_planos_horarios
            (codigo, nome_plano, descricao, min_turmas, max_turmas, dias_cobertura, valor_ancora, valor_anual, destaque, ordem, lote_fundador_ativo, lote_fundador_badge, dias_tolerancia_vencimento, ativo)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'SAFRA 2027 • CONDIÇÃO DE LANÇAMENTO', 7, 1)`,
          [
            p.codigo,
            p.nome_plano,
            p.descricao,
            p.min_turmas,
            p.max_turmas,
            p.dias_cobertura,
            p.valor_ancora,
            p.valor_anual,
            p.destaque,
            p.ordem,
          ]
        );
      }
    } else {
      // Migração idempotente única: atualiza o seed inicial (690/1190/1790) para a Tabela Oficial de Lançamento Opção A (590/990/1590/2490)
      const [[seedLegado]] = await dbConn.query(
        `SELECT COUNT(*) AS total
           FROM config_planos_horarios
          WHERE (codigo = 'FAIXA_P' AND valor_anual = 690.00)
             OR (codigo = 'FAIXA_M' AND valor_anual = 1190.00)
             OR (codigo = 'FAIXA_G' AND valor_anual = 1790.00)`
      );
      if (Number(seedLegado?.total || 0) === 3) {
        await dbConn.query(
          `UPDATE config_planos_horarios
              SET valor_ancora = 1190.00, valor_anual = 590.00, updated_by = 'lote_lancamento_2027_opcao_a'
            WHERE codigo = 'FAIXA_P' AND valor_anual = 690.00`
        );
        await dbConn.query(
          `UPDATE config_planos_horarios
              SET valor_ancora = 1890.00, valor_anual = 990.00, updated_by = 'lote_lancamento_2027_opcao_a'
            WHERE codigo = 'FAIXA_M' AND valor_anual = 1190.00`
        );
        await dbConn.query(
          `UPDATE config_planos_horarios
              SET valor_ancora = 2690.00, valor_anual = 1590.00, updated_by = 'lote_lancamento_2027_opcao_a'
            WHERE codigo = 'FAIXA_G' AND valor_anual = 1790.00`
        );
      }
    }

    // 7) Assinatura SaaS da Unidade Escolar (Módulo Horários Standalone)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS assinaturas_escola_saas (
        id                         INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id                  INT NOT NULL,
        plano_codigo               VARCHAR(30) NOT NULL DEFAULT 'FAIXA_P',
        limite_turmas              INT NOT NULL DEFAULT 12,
        valor_contratado           DECIMAL(10,2) NOT NULL DEFAULT 590.00,
        status_assinatura          ENUM('TRIAL', 'AGUARDANDO_PAGAMENTO', 'ATIVA', 'VENCIDA_BLOQUEADA', 'CANCELADA') NOT NULL DEFAULT 'TRIAL',
        origem_ativacao            ENUM('TRIAL_AUTO', 'CHECKOUT_ASAAS', 'CORTESIA_CEO', 'MANUAL_CEO') NOT NULL DEFAULT 'TRIAL_AUTO',
        asaas_customer_id          VARCHAR(80) DEFAULT NULL,
        cortesia_ceo               TINYINT(1) NOT NULL DEFAULT 0,
        cortesia_ate               DATE DEFAULT NULL,
        cortesia_motivo            VARCHAR(255) DEFAULT NULL,
        desconto_percentual_custom DECIMAL(5,2) NOT NULL DEFAULT 0.00,
        trial_expira_em            DATETIME DEFAULT NULL,
        cobertura_inicio           DATE DEFAULT NULL,
        cobertura_fim              DATE DEFAULT NULL,
        ultima_fatura_id           INT UNSIGNED DEFAULT NULL,
        created_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_assinatura_escola (escola_id),
        INDEX idx_assinatura_status (status_assinatura, cobertura_fim)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await safeAddColumn(
      dbConn,
      "assinaturas_escola_saas",
      "trial_expira_em",
      "DATETIME DEFAULT NULL AFTER desconto_percentual_custom"
    );

    // 8) Faturas SaaS emitidas diretamente para a Instituição / Contratante
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS faturas_escola_saas (
        id                     INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id              INT NOT NULL,
        assinatura_id          INT UNSIGNED DEFAULT NULL,
        plano_codigo           VARCHAR(30) NOT NULL DEFAULT 'FAIXA_P',
        nome_plano             VARCHAR(120) NOT NULL,
        qtd_turmas_momento     INT NOT NULL DEFAULT 0,
        limite_turmas          INT NOT NULL DEFAULT 12,
        sacado_nome            VARCHAR(200) NOT NULL,
        sacado_cpf_cnpj        VARCHAR(20) NOT NULL,
        sacado_email           VARCHAR(180) DEFAULT NULL,
        sacado_telefone        VARCHAR(30) DEFAULT NULL,
        valor_ancora           DECIMAL(10,2) NOT NULL DEFAULT 1190.00,
        valor_desconto         DECIMAL(10,2) NOT NULL DEFAULT 0.00,
        valor_total            DECIMAL(10,2) NOT NULL,
        cobertura_inicio       DATE NOT NULL,
        cobertura_fim          DATE NOT NULL,
        data_vencimento        DATE NOT NULL,
        data_pagamento         DATETIME DEFAULT NULL,
        status                 ENUM('PENDENTE', 'PAGO', 'VENCIDA', 'CANCELADA', 'ESTORNADA') NOT NULL DEFAULT 'PENDENTE',
        gateway_provider       VARCHAR(30) NOT NULL DEFAULT 'ASAAS',
        gateway_customer_id    VARCHAR(80) DEFAULT NULL,
        gateway_charge_id      VARCHAR(100) DEFAULT NULL,
        external_reference     VARCHAR(100) DEFAULT NULL,
        invoice_url            VARCHAR(500) DEFAULT NULL,
        boleto_url             VARCHAR(500) DEFAULT NULL,
        boleto_linha_digitavel VARCHAR(120) DEFAULT NULL,
        pix_qrcode_base64      LONGTEXT DEFAULT NULL,
        pix_copia_cola         TEXT DEFAULT NULL,
        baixa_manual_ceo_id    INT DEFAULT NULL,
        baixa_manual_motivo    VARCHAR(255) DEFAULT NULL,
        created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_fatura_escola_charge (gateway_charge_id),
        INDEX idx_fatura_escola_status (escola_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 9) OTP seguro para Auto-Cadastro de Escolas no Educa Horários (destruído após 5 falhas)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_signup_otps (
        id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        email           VARCHAR(180) NOT NULL,
        codigo_hash     VARCHAR(128) NOT NULL,
        payload_json    TEXT NOT NULL,
        tentativas      INT NOT NULL DEFAULT 0,
        expira_em       DATETIME NOT NULL,
        created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_horarios_signup_email (email, expira_em)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 10) Cofre Anti-Abuso de Degustação / Trial (Fingerprint Dispositivo + IP/Sub-rede + Doc + E-mail Canônico + Escola)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_trial_fingerprints (
        id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id         INT NOT NULL,
        usuario_id        INT NOT NULL,
        email_canonico    VARCHAR(180) NOT NULL,
        cpf_cnpj_hash     VARCHAR(128) NOT NULL,
        telefone_hash     VARCHAR(128) DEFAULT NULL,
        nome_escola_norm  VARCHAR(180) NOT NULL,
        cidade_uf_norm    VARCHAR(120) NOT NULL,
        device_fp_hash    VARCHAR(128) DEFAULT NULL,
        ip_origem         VARCHAR(64) DEFAULT NULL,
        ip_subnet         VARCHAR(64) DEFAULT NULL,
        user_agent_hash   VARCHAR(128) DEFAULT NULL,
        created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_htf_cpf_cnpj (cpf_cnpj_hash),
        INDEX idx_htf_email_canon (email_canonico),
        INDEX idx_htf_telefone (telefone_hash),
        INDEX idx_htf_device_fp (device_fp_hash),
        INDEX idx_htf_ip_created (ip_origem, created_at),
        INDEX idx_htf_subnet_created (ip_subnet, created_at),
        INDEX idx_htf_escola_cidade (nome_escola_norm, cidade_uf_norm)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 11) Controle de Sessão Única Concorrente (Anti-Compartilhamento de Login entre Escolas)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_sessoes_ativas (
        usuario_id      INT NOT NULL PRIMARY KEY,
        escola_id       INT NOT NULL,
        session_jti     VARCHAR(80) NOT NULL,
        device_fp_hash  VARCHAR(128) DEFAULT NULL,
        ip_origem       VARCHAR(64) DEFAULT NULL,
        updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_hsa_escola (escola_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    _escolaHorariosSchemaReady = true;
  } catch (err) {
    console.error("[HORARIOS_SAAS][ENSURE_SCHEMA] Erro:", err?.message || err);
  }
}

export async function obterTabelaPlanosHorarios(dbConn = pool) {
  await ensureEscolaHorariosSchema(dbConn);
  const [rows] = await dbConn.query(
    `SELECT codigo, nome_plano, descricao, min_turmas, max_turmas, dias_cobertura,
            valor_ancora, valor_anual, destaque, ordem,
            lote_fundador_ativo, lote_fundador_badge, dias_tolerancia_vencimento, ativo
       FROM config_planos_horarios
      WHERE ativo = 1
      ORDER BY ordem ASC, min_turmas ASC`
  );

  const lista = (rows || []).map((r) => ({
    codigo: r.codigo,
    nome_plano: r.nome_plano,
    descricao: r.descricao,
    min_turmas: Number(r.min_turmas || 1),
    max_turmas: Number(r.max_turmas || 12),
    dias_cobertura: Number(r.dias_cobertura || 365),
    valor_ancora: Number(r.valor_ancora || 0),
    valor_anual: Number(r.valor_anual || 0),
    destaque: Boolean(r.destaque),
    ordem: Number(r.ordem || 1),
  }));

  const first = rows?.[0] || {};
  return {
    lote_fundador_ativo:
      first.lote_fundador_ativo === undefined ? true : Boolean(first.lote_fundador_ativo),
    lote_fundador_badge:
      first.lote_fundador_badge || "SAFRA 2027 • CONDIÇÃO DE LANÇAMENTO",
    dias_tolerancia_vencimento: Number(first.dias_tolerancia_vencimento ?? 7),
    planos: lista,
  };
}

export function enquadrarPlanoPorTurmas(planos = [], qtdTurmas = 0) {
  const n = Math.max(1, Number(qtdTurmas) || 1);
  const ordenados = [...planos].sort((a, b) => a.max_turmas - b.max_turmas);
  for (const p of ordenados) {
    if (n <= p.max_turmas) return p;
  }
  return ordenados[ordenados.length - 1] || PLANOS_DEFAULT_HORARIOS_ANUAL[0];
}

export async function aplicarTemplateModulosHorariosStandalone(dbConn, escolaId) {
  const idNum = Number(escolaId);
  if (!idNum || idNum <= 0) return;

  await dbConn.query(`
    CREATE TABLE IF NOT EXISTS escola_modulos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      modulo VARCHAR(100) NOT NULL,
      ativo TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_escola_modulo (escola_id, modulo),
      INDEX idx_em_escola (escola_id)
    )
  `);
  await dbConn.query(`
    CREATE TABLE IF NOT EXISTS escola_perfil_modulos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      perfil VARCHAR(60) NOT NULL,
      modulo VARCHAR(100) NOT NULL,
      ativo TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_epm (escola_id, perfil, modulo),
      INDEX idx_epm_escola_perfil (escola_id, perfil)
    )
  `);

  // Limpa eventuais módulos fora da suíte para esta escola standalone
  await dbConn.query("UPDATE escola_modulos SET ativo = 0 WHERE escola_id = ?", [idNum]);
  await dbConn.query("UPDATE escola_perfil_modulos SET ativo = 0 WHERE escola_id = ?", [idNum]);

  for (const mod of MODULOS_SUITE_HORARIOS_STANDALONE) {
    await dbConn.query(
      `INSERT INTO escola_modulos (escola_id, modulo, ativo)
       VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE ativo = 1`,
      [idNum, mod]
    );
  }

  const perfisGestao = ["diretor", "vice_diretor", "coordenacao", "secretaria"];
  for (const perf of perfisGestao) {
    for (const mod of MODULOS_SUITE_HORARIOS_STANDALONE) {
      await dbConn.query(
        `INSERT INTO escola_perfil_modulos (escola_id, perfil, modulo, ativo)
         VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE ativo = 1`,
        [idNum, perf, mod]
      );
    }
  }

  invalidarCacheEscolaHorarios(idNum);
}

/**
 * Consulta consolidada (com cache de 15s) do estado operacional e contratual da escola
 * para blindagem Zero-Trust em `verificarEscola.js` e `auth.js`.
 */
export async function obterContextoGovernancaEscola(dbConn = pool, escolaId) {
  const idNum = Number(escolaId);
  if (!idNum || Number.isNaN(idNum) || idNum <= 0) return null;

  const cached = _escolaGuardCache.get(idNum);
  const now = Date.now();
  if (cached && now < cached.expiresAt) {
    return cached.data;
  }

  await ensureEscolaHorariosSchema(dbConn);

  const [[row]] = await dbConn.query(
    `SELECT e.*,
            emc.modo_contratacao AS emc_modo_contratacao,
            emc.tipo_rede AS emc_tipo_rede,
            a.id AS assinatura_id,
            a.plano_codigo,
            a.limite_turmas,
            a.status_assinatura,
            a.cortesia_ceo,
            DATE_FORMAT(a.cortesia_ate, '%Y-%m-%d') AS cortesia_ate,
            DATE_FORMAT(a.trial_expira_em, '%Y-%m-%d %H:%i:%s') AS trial_expira_em,
            CASE WHEN a.trial_expira_em IS NOT NULL AND a.trial_expira_em < NOW() THEN 1 ELSE 0 END AS trial_expirado_db,
            DATE_FORMAT(a.cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio,
            DATE_FORMAT(a.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
            DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS hoje_iso
       FROM escolas e
       LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
       LEFT JOIN assinaturas_escola_saas a ON a.escola_id = e.id
      WHERE e.id = ?
      LIMIT 1`,
    [idNum]
  );

  if (!row) return null;

  row.status = String(row.status || "ativa").trim().toLowerCase();
  row.origem = String(row.origem || "publica").trim().toLowerCase();
  row.modo_contratacao =
    row.emc_modo_contratacao ||
    row.modo_contratacao ||
    (row.assinatura_id ? "HORARIOS_STANDALONE" : "ERP_COMPLETO");
  row.tipo_rede = row.emc_tipo_rede || row.tipo_rede || null;

  let tipoRedeEfetivo = String(row.tipo_rede || "").trim().toUpperCase();
  if (!tipoRedeEfetivo) {
    if (row.origem === "particular") {
      tipoRedeEfetivo = "PRIVADA";
    } else if (
      row.modo_contratacao === "ERP_COMPLETO" &&
      (String(row.estado || "").toUpperCase() === "DF" || Number(row.regional_id || 0) > 0)
    ) {
      tipoRedeEfetivo = "PUBLICA_SEEDF";
    } else {
      tipoRedeEfetivo = "PUBLICA_ESTADUAL";
    }
  }

  const hojeIso = row.hoje_iso || new Date().toISOString().slice(0, 10);
  const temCortesia =
    Number(row.cortesia_ceo) === 1 && (!row.cortesia_ate || row.cortesia_ate >= hojeIso);

  let assinaturaAtiva = row.modo_contratacao === "ERP_COMPLETO" || temCortesia;
  let somenteLeitura = false;
  let statusAssinaturaEfetivo = row.status_assinatura || "TRIAL";

  if (row.modo_contratacao === "HORARIOS_STANDALONE" && !temCortesia) {
    if (statusAssinaturaEfetivo === "ATIVA") {
      if (row.cobertura_fim) {
        const diffDias = Math.round(
          (new Date(`${row.cobertura_fim}T12:00:00Z`).getTime() -
            new Date(`${hojeIso}T12:00:00Z`).getTime()) /
            86_400_000
        );
        if (diffDias < -7) {
          assinaturaAtiva = false;
          somenteLeitura = true;
          statusAssinaturaEfetivo = "VENCIDA_BLOQUEADA";
        } else {
          assinaturaAtiva = true;
        }
      } else {
        assinaturaAtiva = true;
      }
    } else if (
      statusAssinaturaEfetivo === "VENCIDA_BLOQUEADA" ||
      statusAssinaturaEfetivo === "CANCELADA"
    ) {
      assinaturaAtiva = false;
      somenteLeitura = true;
    } else {
      // TRIAL ou AGUARDANDO_PAGAMENTO -> pode cadastrar insumos e rodar solver na tela durante a janela de degustação (7 dias),
      // mas NÃO pode publicar oficialmente nem imprimir/exportar PDFs limpos sem pagar
      assinaturaAtiva = false;
      somenteLeitura = Number(row.trial_expirado_db) === 1;
    }
  }

  const trialExpirado =
    row.modo_contratacao === "HORARIOS_STANDALONE" &&
    !assinaturaAtiva &&
    !temCortesia &&
    Number(row.trial_expirado_db) === 1;

  const contexto = {
    id: Number(row.id),
    nome: row.nome,
    apelido: row.apelido,
    status: row.status,
    escolaAtiva: !["suspensa", "bloqueada", "cancelada", "inativa"].includes(row.status),
    origem: row.origem,
    modo_contratacao: row.modo_contratacao,
    tipo_rede: tipoRedeEfetivo,
    isHorariosStandalone: row.modo_contratacao === "HORARIOS_STANDALONE",
    temCortesia,
    cortesia_ate: row.cortesia_ate,
    plano_codigo: row.plano_codigo || "FAIXA_P",
    limite_turmas: Number(row.limite_turmas || 12),
    status_assinatura: statusAssinaturaEfetivo,
    trial_expira_em: row.trial_expira_em || null,
    trialExpirado,
    cobertura_fim: row.cobertura_fim,
    liberadoPublicarExportar: assinaturaAtiva,
    somenteLeitura,
  };

  _escolaGuardCache.set(idNum, {
    data: contexto,
    expiresAt: now + ESCOLA_CACHE_TTL_MS,
  });

  return contexto;
}

/**
 * Liquidação transacional atômica de fatura do Educa Horários (Webhook Asaas, Polling ou Baixa Manual CEO).
 */
export async function liquidarFaturaHorariosAtomica(
  dbPool = pool,
  { faturaId, gatewayChargeId = null, manualCeoId = null, manualMotivo = null }
) {
  await ensureEscolaHorariosSchema(dbPool);
  const conn = await dbPool.getConnection();
  try {
    await conn.beginTransaction();

    const [[fatura]] = await conn.query(
      `SELECT id, escola_id, assinatura_id, plano_codigo, limite_turmas, valor_total, status,
              gateway_customer_id
         FROM faturas_escola_saas
        WHERE id = ?
        FOR UPDATE`,
      [Number(faturaId)]
    );

    if (!fatura) {
      await conn.rollback();
      return { ok: false, message: "Fatura escolar não localizada." };
    }

    if (fatura.status === "PAGO") {
      await conn.commit();
      return { ok: true, ja_paga: true, fatura_id: fatura.id, escola_id: fatura.escola_id };
    }

    await conn.query(
      `UPDATE faturas_escola_saas
          SET status = 'PAGO',
              data_pagamento = NOW(),
              gateway_charge_id = COALESCE(?, gateway_charge_id),
              baixa_manual_ceo_id = COALESCE(?, baixa_manual_ceo_id),
              baixa_manual_motivo = COALESCE(?, baixa_manual_motivo)
        WHERE id = ?`,
      [gatewayChargeId, manualCeoId, manualMotivo, fatura.id]
    );

    // Estende cobertura por 365 dias a partir do fim vigente (se futuro) ou de hoje
    const [[assRow]] = await conn.query(
      `SELECT id, cobertura_fim
         FROM assinaturas_escola_saas
        WHERE escola_id = ?
        FOR UPDATE`,
      [fatura.escola_id]
    );

    if (assRow) {
      await conn.query(
        `UPDATE assinaturas_escola_saas
            SET plano_codigo = ?,
                limite_turmas = ?,
                valor_contratado = ?,
                status_assinatura = 'ATIVA',
                origem_ativacao = ?,
                asaas_customer_id = COALESCE(?, asaas_customer_id),
                cobertura_inicio = COALESCE(cobertura_inicio, CURDATE()),
                cobertura_fim = CASE
                  WHEN cobertura_fim IS NOT NULL AND cobertura_fim >= CURDATE()
                    THEN DATE_ADD(cobertura_fim, INTERVAL 365 DAY)
                  ELSE DATE_ADD(CURDATE(), INTERVAL 365 DAY)
                END,
                ultima_fatura_id = ?
          WHERE id = ?`,
        [
          fatura.plano_codigo,
          fatura.limite_turmas,
          fatura.valor_total,
          manualCeoId ? "MANUAL_CEO" : "CHECKOUT_ASAAS",
          fatura.gateway_customer_id || null,
          fatura.id,
          assRow.id,
        ]
      );
    } else {
      await conn.query(
        `INSERT INTO assinaturas_escola_saas
          (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao, asaas_customer_id, cobertura_inicio, cobertura_fim, ultima_fatura_id)
         VALUES (?, ?, ?, ?, 'ATIVA', ?, ?, CURDATE(), DATE_ADD(CURDATE(), INTERVAL 365 DAY), ?)`,
        [
          fatura.escola_id,
          fatura.plano_codigo,
          fatura.limite_turmas,
          fatura.valor_total,
          manualCeoId ? "MANUAL_CEO" : "CHECKOUT_ASAAS",
          fatura.gateway_customer_id || null,
          fatura.id,
        ]
      );
    }

    await conn.commit();
    invalidarCacheEscolaHorarios(fatura.escola_id);
    return { ok: true, fatura_id: fatura.id, escola_id: fatura.escola_id };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Reversão automática em caso de estorno/chargeback confirmado na API Asaas.
 */
export async function estornarFaturaHorariosAtomica(
  dbPool = pool,
  { faturaId, novoStatus = "ESTORNADA" }
) {
  await ensureEscolaHorariosSchema(dbPool);
  const conn = await dbPool.getConnection();
  try {
    await conn.beginTransaction();

    const [[fatura]] = await conn.query(
      `SELECT id, escola_id FROM faturas_escola_saas WHERE id = ? FOR UPDATE`,
      [Number(faturaId)]
    );
    if (!fatura) {
      await conn.rollback();
      return { ok: false };
    }

    await conn.query(`UPDATE faturas_escola_saas SET status = ? WHERE id = ?`, [
      novoStatus,
      fatura.id,
    ]);

    await conn.query(
      `UPDATE assinaturas_escola_saas
          SET status_assinatura = 'VENCIDA_BLOQUEADA',
              cobertura_fim = DATE_SUB(CURDATE(), INTERVAL 30 DAY)
        WHERE escola_id = ? AND ultima_fatura_id = ?`,
      [fatura.escola_id, fatura.id]
    );

    await conn.commit();
    invalidarCacheEscolaHorarios(fatura.escola_id);
    return { ok: true, escola_id: fatura.escola_id };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// BLINDAGEM ANTI-ABUSO DE DEGUSTAÇÃO (TRIAL), SESSÃO ÚNICA & LIMITE DE PORTE
// ══════════════════════════════════════════════════════════════════════════════

const DOMINIOS_EMAIL_DESCARTAVEIS = new Set([
  "10minutemail.com", "10minutemail.net", "20minutemail.com", "anonbox.net",
  "binkmail.com", "burnermail.io", "crazymailing.com", "discard.email",
  "discardmail.com", "dispostable.com", "dropmail.me", "emailondeck.com",
  "fakeinbox.com", "fakemail.net", "getairmail.com", "getnada.com",
  "guerrillamail.biz", "guerrillamail.com", "guerrillamail.de", "guerrillamail.info",
  "guerrillamail.net", "guerrillamail.org", "guerrillamailblock.com", "harakirimail.com",
  "inboxkitten.com", "incognitomail.org", "jetable.org", "koszmail.pl",
  "linshi-email.com", "mailcatch.com", "maildrop.cc", "mailexpire.com",
  "mailforspam.com", "mailinator.com", "mailinator.net", "mailnesia.com",
  "mailnull.com", "mailsac.com", "mailtemp.info", "mintemail.com",
  "mohmal.com", "moakt.com", "mt2015.com", "mytemp.email",
  "nada.email", "nowmymail.com", "pokemail.net", "sharklasers.com",
  "spam4.me", "spambog.com", "spamgourmet.com", "temp-mail.io",
  "temp-mail.org", "tempail.com", "tempinbox.com", "tempmail.com",
  "tempmail.dev", "tempmail.net", "tempmail.plus", "tempmailaddress.com",
  "tempmailo.com", "tempomail.fr", "throwawaymail.com", "tmail.ws",
  "tmpmail.net", "tmpmail.org", "trashmail.com", "trashmail.net",
  "tuamaeaquelaursa.com", "wegwerfmail.de", "yopmail.com", "yopmail.fr", "yopmail.net",
]);

function hashAntiAbuso(val) {
  const s = String(val || "").trim();
  if (!s) return null;
  return crypto.createHash("sha256").update(`EDUCA_HORARIOS_GUARD_v1:${s}`, "utf8").digest("hex");
}

export function validarCpfReal(rawCpf) {
  const cpf = String(rawCpf || "").replace(/\D/g, "");
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  let soma = 0;
  for (let i = 0; i < 9; i++) soma += Number(cpf[i]) * (10 - i);
  let resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  if (resto !== Number(cpf[9])) return false;

  soma = 0;
  for (let i = 0; i < 10; i++) soma += Number(cpf[i]) * (11 - i);
  resto = (soma * 10) % 11;
  if (resto === 10 || resto === 11) resto = 0;
  return resto === Number(cpf[10]);
}

export function validarCnpjReal(rawCnpj) {
  const cnpj = String(rawCnpj || "").replace(/\D/g, "");
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const calc = (base, pesos) => {
    let soma = 0;
    for (let i = 0; i < pesos.length; i++) soma += Number(base[i]) * pesos[i];
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const d1 = calc(cnpj, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  if (d1 !== Number(cnpj[12])) return false;
  const d2 = calc(cnpj, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d2 === Number(cnpj[13]);
}

export function validarCpfOuCnpjReal(rawDoc) {
  const doc = String(rawDoc || "").replace(/\D/g, "");
  if (doc.length === 11) return validarCpfReal(doc);
  if (doc.length === 14) return validarCnpjReal(doc);
  return false;
}

export function normalizarEmailCanonico(rawEmail) {
  const clean = String(rawEmail || "").trim().toLowerCase();
  const atIdx = clean.lastIndexOf("@");
  if (atIdx <= 0) return { email: clean, dominio: "", canonico: clean };

  let local = clean.slice(0, atIdx);
  let dominio = clean.slice(atIdx + 1);
  if (dominio === "googlemail.com") dominio = "gmail.com";

  // Remove sufixo +alias (ex.: diretor+teste2@gmail.com -> diretor@gmail.com)
  const plusIdx = local.indexOf("+");
  if (plusIdx > 0) local = local.slice(0, plusIdx);

  // No Gmail, pontos na parte local são ignorados (d.i.r.e.t.o.r@gmail.com === diretor@gmail.com)
  if (dominio === "gmail.com") {
    local = local.replace(/\./g, "");
  }

  return {
    email: clean,
    dominio,
    canonico: `${local}@${dominio}`,
  };
}

export function isDominioEmailDescartavel(rawEmail) {
  const { dominio } = normalizarEmailCanonico(rawEmail);
  if (!dominio) return true;
  if (DOMINIOS_EMAIL_DESCARTAVEIS.has(dominio)) return true;
  for (const d of DOMINIOS_EMAIL_DESCARTAVEIS) {
    if (dominio.endsWith(`.${d}`)) return true;
  }
  return false;
}

export function normalizarTextoAntiAbuso(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\b(COLEGIO|ESCOLA|CENTRO|EDUCACIONAL|INSTITUTO|UNIDADE|DE|ENSINO|DO|DA|DOS|DAS)\b/g, " ")
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 120);
}

export function extrairIpClienteESubnet(req) {
  const rawFwd =
    req?.headers?.["cf-connecting-ip"] ||
    req?.headers?.["x-real-ip"] ||
    String(req?.headers?.["x-forwarded-for"] || "").split(",")[0] ||
    req?.ip ||
    req?.socket?.remoteAddress ||
    "";
  let ip = String(rawFwd || "").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);

  let subnet = ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const parts = ip.split(".");
    subnet = `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  } else if (ip.includes(":")) {
    subnet = ip.split(":").slice(0, 4).join(":") + "::/64";
  }
  return { ip: ip.slice(0, 64), subnet: subnet.slice(0, 64) };
}

/**
 * Audita múltiplos vetores de fraude/abuso de degustação (Trial):
 * 1) CPF ou CNPJ já usado em outro Trial ou conta existente
 * 2) E-mail canônico (anti-alias +1/+2 e pontos Gmail) ou domínio temporário
 * 3) WhatsApp/Telefone já usado em outro Trial
 * 4) Assinatura de hardware/navegador (Device Fingerprint) já usada em outro Trial
 * 5) Mesma escola + cidade/UF já registrada em Trial
 * 6) Velocidade de criação por IP e Sub-rede (/24) para barrar fazenda de contas
 */
export async function auditarAntiAbusoTrialHorarios(
  dbConn = pool,
  { email, cpfCnpj, telefone, nomeEscola, cidade, estado, deviceFp, ipOrigem, ipSubnet }
) {
  await ensureEscolaHorariosSchema(dbConn);

  if (isDominioEmailDescartavel(email)) {
    return {
      permitido: false,
      codigo: "EMAIL_DESCARTAVEL_BLOQUEADO",
      motivo:
        "Provedores de e-mail temporário ou descartável não são permitidos. Utilize o e-mail institucional da escola ou corporativo da direção.",
    };
  }

  const { canonico: emailCanonico } = normalizarEmailCanonico(email);
  const docLimpo = String(cpfCnpj || "").replace(/\D/g, "");
  const telLimpo = String(telefone || "").replace(/\D/g, "");
  const docHash = hashAntiAbuso(docLimpo);
  const telHash = telLimpo.length >= 10 ? hashAntiAbuso(telLimpo) : null;
  const fpClean = String(deviceFp || "").trim();
  const fpHash = fpClean.length >= 12 ? hashAntiAbuso(fpClean) : null;
  const nomeNorm = normalizarTextoAntiAbuso(nomeEscola);
  const cidadeUfNorm = `${normalizarTextoAntiAbuso(cidade)}_${String(estado || "").trim().toUpperCase()}`;

  // 1) Checa CPF em `usuarios` (além do CNPJ já checado em `escolas`)
  if (docLimpo.length === 11) {
    const [[jaCpfUser]] = await dbConn.query(
      "SELECT id, email FROM usuarios WHERE REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), '/', '') = ? AND ativo = 1 LIMIT 1",
      [docLimpo]
    );
    if (jaCpfUser) {
      return {
        permitido: false,
        codigo: "CPF_JA_CADASTRADO",
        motivo:
          "Este CPF já possui ambiente cadastrado no sistema. Acesse a tela de Login para entrar na sua conta.",
      };
    }
  }

  // 2) Checa Documento, E-mail Canônico, Telefone ou Device Fingerprint no cofre de Trials
  const [[matchIdentidade]] = await dbConn.query(
    `SELECT id, email_canonico, cpf_cnpj_hash, telefone_hash, device_fp_hash
       FROM horarios_trial_fingerprints
      WHERE cpf_cnpj_hash = ?
         OR email_canonico = ?
         OR (? IS NOT NULL AND telefone_hash = ?)
         OR (? IS NOT NULL AND device_fp_hash = ?)
      LIMIT 1`,
    [docHash, emailCanonico, telHash, telHash, fpHash, fpHash]
  );

  if (matchIdentidade) {
    if (matchIdentidade.cpf_cnpj_hash === docHash || matchIdentidade.email_canonico === emailCanonico) {
      return {
        permitido: false,
        codigo: "TRIAL_IDENTIDADE_DUPLICADA",
        motivo:
          "Já existe uma conta de avaliação vinculada a este documento ou endereço de e-mail. Faça login na conta existente.",
      };
    }
    if (telHash && matchIdentidade.telefone_hash === telHash) {
      return {
        permitido: false,
        codigo: "TRIAL_TELEFONE_DUPLICADO",
        motivo:
          "Este telefone/WhatsApp já foi utilizado para ativar uma avaliação gratuita. Acesse sua conta existente na tela de Login.",
      };
    }
    if (fpHash && matchIdentidade.device_fp_hash === fpHash) {
      return {
        permitido: false,
        codigo: "TRIAL_DISPOSITIVO_DUPLICADO",
        motivo:
          "Este computador/navegador já possui um ambiente de avaliação gratuita registrado. Acesse sua conta em Entrar no Portal.",
      };
    }
  }

  // 3) Checa duplicidade da mesma Escola + Cidade/UF (evita recriar a mesma escola com outro e-mail)
  if (nomeNorm.length >= 4) {
    const [[matchEscola]] = await dbConn.query(
      `SELECT id
         FROM horarios_trial_fingerprints
        WHERE nome_escola_norm = ?
          AND cidade_uf_norm = ?
        LIMIT 1`,
      [nomeNorm, cidadeUfNorm]
    );
    if (matchEscola) {
      return {
        permitido: false,
        codigo: "TRIAL_ESCOLA_JA_REGISTRADA",
        motivo:
          "Esta instituição de ensino já possui um ambiente de avaliação criado. Solicite o acesso à direção da escola ou faça login.",
      };
    }
  }

  // 4) Controle Inteligente de IP e Sub-rede (/24): tolera até 2 contas na mesma rede em 14 dias
  //    (para não bloquear falsamente redes compartilhadas), barrando a partir da 3ª tentativa.
  if (ipOrigem && ipOrigem !== "unknown" && ipOrigem !== "127.0.0.1" && ipOrigem !== "::1") {
    const [[ipCnt]] = await dbConn.query(
      `SELECT COUNT(*) AS total
         FROM horarios_trial_fingerprints
        WHERE ip_origem = ?
          AND created_at >= DATE_SUB(NOW(), INTERVAL 14 DAY)`,
      [ipOrigem]
    );
    if (Number(ipCnt?.total || 0) >= 2) {
      return {
        permitido: false,
        codigo: "TRIAL_LIMITE_REDE_IP",
        motivo:
          "Limite de contas gratuitas de avaliação atingido para esta conexão de rede. Acesse a conta já criada na sua instituição.",
      };
    }
  }

  if (ipSubnet && !ipSubnet.startsWith("127.") && !ipSubnet.startsWith("::1")) {
    const [[subCnt]] = await dbConn.query(
      `SELECT COUNT(*) AS total
         FROM horarios_trial_fingerprints
        WHERE ip_subnet = ?
          AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)`,
      [ipSubnet]
    );
    if (Number(subCnt?.total || 0) >= 4) {
      return {
        permitido: false,
        codigo: "TRIAL_LIMITE_SUBREDE",
        motivo:
          "Limite de ambientes gratuitos de demonstração atingido nesta faixa de rede. Entre na conta existente ou fale com nossa equipe.",
      };
    }
  }

  return {
    permitido: true,
    emailCanonico,
    docHash,
    telHash,
    fpHash,
    nomeNorm,
    cidadeUfNorm,
  };
}

export async function registrarFingerprintTrialHorarios(
  dbConn = pool,
  { escolaId, usuarioId, email, cpfCnpj, telefone, nomeEscola, cidade, estado, deviceFp, ipOrigem, ipSubnet, userAgent }
) {
  const { canonico: emailCanonico } = normalizarEmailCanonico(email);
  const docHash = hashAntiAbuso(String(cpfCnpj || "").replace(/\D/g, "")) || "SEM_DOC";
  const telLimpo = String(telefone || "").replace(/\D/g, "");
  const telHash = telLimpo.length >= 10 ? hashAntiAbuso(telLimpo) : null;
  const fpClean = String(deviceFp || "").trim();
  const fpHash = fpClean.length >= 12 ? hashAntiAbuso(fpClean) : null;
  const uaHash = userAgent ? hashAntiAbuso(String(userAgent).slice(0, 250)) : null;
  const nomeNorm = normalizarTextoAntiAbuso(nomeEscola) || `ESCOLA_${escolaId}`;
  const cidadeUfNorm = `${normalizarTextoAntiAbuso(cidade)}_${String(estado || "").trim().toUpperCase()}`;

  await dbConn.query(
    `INSERT INTO horarios_trial_fingerprints
      (escola_id, usuario_id, email_canonico, cpf_cnpj_hash, telefone_hash, nome_escola_norm, cidade_uf_norm, device_fp_hash, ip_origem, ip_subnet, user_agent_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(escolaId),
      Number(usuarioId),
      emailCanonico,
      docHash,
      telHash,
      nomeNorm,
      cidadeUfNorm,
      fpHash,
      ipOrigem || null,
      ipSubnet || null,
      uaHash,
    ]
  );
}

// Cache curto de sessão ativa (8s) para não onerar requests paralelos da grade
const _sessaoHorariosCache = new Map();
const SESSAO_CACHE_TTL_MS = 8_000;

export async function registrarSessaoUnicaHorarios(
  dbConn = pool,
  { usuarioId, escolaId, sessionJti, deviceFp = null, ipOrigem = null }
) {
  const uId = Number(usuarioId);
  if (!uId || !sessionJti) return;
  await ensureEscolaHorariosSchema(dbConn);
  const fpClean = String(deviceFp || "").trim();
  const fpHash = fpClean.length >= 12 ? hashAntiAbuso(fpClean) : null;

  await dbConn.query(
    `INSERT INTO horarios_sessoes_ativas (usuario_id, escola_id, session_jti, device_fp_hash, ip_origem)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       escola_id = VALUES(escola_id),
       session_jti = VALUES(session_jti),
       device_fp_hash = VALUES(device_fp_hash),
       ip_origem = VALUES(ip_origem),
       updated_at = CURRENT_TIMESTAMP`,
    [uId, Number(escolaId || 0), String(sessionJti), fpHash, ipOrigem || null]
  );

  _sessaoHorariosCache.set(uId, {
    jti: String(sessionJti),
    expiresAt: Date.now() + SESSAO_CACHE_TTL_MS,
  });
}

export async function validarSessaoUnicaHorarios(dbConn = pool, usuarioId, tokenJti) {
  const uId = Number(usuarioId);
  if (!uId) return true;
  // Se o token foi emitido antes da ativação do controle JTI e não há sessão registrada ainda, permite até o próximo login
  const now = Date.now();
  const cached = _sessaoHorariosCache.get(uId);
  if (cached && now < cached.expiresAt) {
    return tokenJti ? cached.jti === String(tokenJti) : false;
  }

  await ensureEscolaHorariosSchema(dbConn);
  const [[row]] = await dbConn.query(
    "SELECT session_jti FROM horarios_sessoes_ativas WHERE usuario_id = ? LIMIT 1",
    [uId]
  );
  if (!row || !row.session_jti) {
    return true;
  }
  _sessaoHorariosCache.set(uId, {
    jti: String(row.session_jti),
    expiresAt: now + SESSAO_CACHE_TTL_MS,
  });
  if (!tokenJti) return false;
  return String(row.session_jti) === String(tokenJti);
}

/**
 * Impede arbitragem de faixa de turmas (ex.: comprar FAIXA_P até 12 turmas e cadastrar 45 turmas depois).
 */
export async function validarLimiteTurmasStandalone(
  dbConn = pool,
  escolaId,
  qtdAdicional = 1,
  anoLetivo = null
) {
  const ctx = await obterContextoGovernancaEscola(dbConn, escolaId);
  if (!ctx || !ctx.isHorariosStandalone || ctx.temCortesia) {
    return { ok: true };
  }

  const anoFiltro = Number(anoLetivo) >= 2024 ? String(Number(anoLetivo)) : null;
  const [[cntRow]] = anoFiltro
    ? await dbConn.query(
        "SELECT COUNT(*) AS total FROM turmas WHERE escola_id = ? AND CAST(ano AS CHAR) = ?",
        [Number(escolaId), anoFiltro]
      )
    : await dbConn.query(
        "SELECT COUNT(*) AS total FROM turmas WHERE escola_id = ? AND CAST(ano AS UNSIGNED) >= YEAR(CURDATE())",
        [Number(escolaId)]
      );

  const qtdAtual = Number(cntRow?.total || 0);
  const qtdProjetada = qtdAtual + Math.max(0, Number(qtdAdicional) || 0);

  if (ctx.liberadoPublicarExportar) {
    const tetoContratado = Math.max(1, Number(ctx.limite_turmas || 12));
    if (qtdProjetada > tetoContratado) {
      return {
        ok: false,
        status: 402,
        code: "LIMITE_TURMAS_PLANO_ATINGIDO",
        message: `Sua licença atual comporta até ${tetoContratado} turmas ativas (sua escola já possui ${qtdAtual} e tentou atingir ${qtdProjetada}). Acesse Assinatura & Faturas para fazer o upgrade de faixa.`,
      };
    }
    return { ok: true };
  }

  // Em modo TRIAL gratuito, impõe teto anti-abuso de 60 turmas para degustação
  const TETO_TRIAL_TURMAS = 60;
  if (qtdProjetada > TETO_TRIAL_TURMAS) {
    return {
      ok: false,
      status: 402,
      code: "LIMITE_TURMAS_TRIAL_ATINGIDO",
      message: `O modo gratuito de avaliação permite testar até ${TETO_TRIAL_TURMAS} turmas. Ative o Plano Rede/Complexo em Assinatura & Faturas para operar até 200 turmas.`,
    };
  }
  return { ok: true };
}
