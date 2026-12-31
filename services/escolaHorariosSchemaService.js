// services/escolaHorariosSchemaService.js
// ============================================================================
// EDUCA.MELHOR — Domínio Dual-Mode (ERP_COMPLETO vs HORARIOS_STANDALONE)
// & Motor de Licenciamento / Assinatura Anual por Faixa de Turmas (Asaas B2B)
// ============================================================================

import crypto from "crypto";
import pool from "../db.js";
import { enviarEmail, isMailerConfigurado } from "./mailer.js";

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

    // 12) Telemetria de Funil Comercial (Acessos ao link /horarios, cliques em Criar Conta, OTP, Trial, Checkout e Pagamento)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_funil_eventos (
        id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        evento          VARCHAR(40) NOT NULL,
        origem_canal    VARCHAR(80) DEFAULT NULL,
        dispositivo     VARCHAR(24) DEFAULT NULL,
        detalhe         VARCHAR(180) DEFAULT NULL,
        escola_id       INT DEFAULT NULL,
        ip_mascarado    VARCHAR(48) DEFAULT NULL,
        created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_hfe_evento_created (evento, created_at),
        INDEX idx_hfe_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 13) Colunas de Identidade Institucional Imutável (CNPJ / Código INEP + Nome Oficial Licenciado)
    await safeAddColumn(dbConn, "escolas", "codigo_inep", "VARCHAR(16) DEFAULT NULL");
    await safeAddColumn(
      dbConn,
      "faturas_escola_saas",
      "nome_escola_licenciada",
      "VARCHAR(200) DEFAULT NULL AFTER sacado_nome"
    );
    await safeAddColumn(
      dbConn,
      "faturas_escola_saas",
      "codigo_inep_licenciado",
      "VARCHAR(16) DEFAULT NULL AFTER sacado_cpf_cnpj"
    );
    await safeAddColumn(
      dbConn,
      "assinaturas_escola_saas",
      "identidade_institucional_travada",
      "TINYINT(1) NOT NULL DEFAULT 0 AFTER cortesia_motivo"
    );
    await safeAddColumn(
      dbConn,
      "assinaturas_escola_saas",
      "nome_oficial_licenciado",
      "VARCHAR(200) DEFAULT NULL AFTER identidade_institucional_travada"
    );
    await safeAddColumn(
      dbConn,
      "assinaturas_escola_saas",
      "cnpj_licenciado",
      "VARCHAR(20) DEFAULT NULL AFTER nome_oficial_licenciado"
    );
    await safeAddColumn(
      dbConn,
      "assinaturas_escola_saas",
      "codigo_inep_licenciado",
      "VARCHAR(16) DEFAULT NULL AFTER cnpj_licenciado"
    );

    // 14) DNA Estrutural por Turno (Selado no 1º PDF/Impressão/Excel ou Publicação — Anti-"Apaga e Faz Outra Escola")
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_dna_turno (
        id                                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id                           INT NOT NULL,
        ano_letivo                          INT NOT NULL,
        turno                               VARCHAR(32) NOT NULL,
        qtd_turmas_base                     INT NOT NULL DEFAULT 0,
        turmas_originais_json               TEXT NOT NULL,
        qtd_professores_base                INT NOT NULL DEFAULT 0,
        codigo_autenticidade                VARCHAR(40) NOT NULL,
        liberado_reestruturacao_ceo         TINYINT(1) NOT NULL DEFAULT 0,
        solicitacao_reestruturacao_pendente TINYINT(1) NOT NULL DEFAULT 0,
        solicitacao_motivo                  VARCHAR(255) DEFAULT NULL,
        solicitacao_em                      DATETIME DEFAULT NULL,
        selado_em                           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at                          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_hdt_escola_ano_turno (escola_id, ano_letivo, turno),
        INDEX idx_hdt_solicitacao (solicitacao_reestruturacao_pendente)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 15) Auditoria Forense de Exportações (PDF, Impressão HTML, Excel .xlsx) e Tentativas de Rateio
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_exportacoes_log (
        id                     BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id              INT NOT NULL,
        usuario_id             INT DEFAULT NULL,
        ano_letivo             INT NOT NULL,
        turno                  VARCHAR(32) NOT NULL,
        formato                VARCHAR(40) NOT NULL,
        modo_relatorio         VARCHAR(40) DEFAULT NULL,
        qtd_turmas_exportadas  INT NOT NULL DEFAULT 0,
        codigo_autenticidade   VARCHAR(40) DEFAULT NULL,
        device_fp_hash         VARCHAR(128) DEFAULT NULL,
        ip_origem              VARCHAR(64) DEFAULT NULL,
        ip_subnet              VARCHAR(64) DEFAULT NULL,
        alerta_rateio          TINYINT(1) NOT NULL DEFAULT 0,
        detalhe_alerta         VARCHAR(255) DEFAULT NULL,
        created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_hel_escola_created (escola_id, created_at),
        INDEX idx_hel_alerta (alerta_rateio, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 16) Cota de Computadores Autorizados por Licença (Máx. 3 dispositivos + OTP progressivo no 3º)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_dispositivos_autorizados (
        id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id            INT NOT NULL,
        device_fp_hash       VARCHAR(128) NOT NULL,
        apelido_dispositivo  VARCHAR(120) NOT NULL DEFAULT 'Computador Escolar',
        status               ENUM('AUTORIZADO', 'REVOGADO') NOT NULL DEFAULT 'AUTORIZADO',
        autorizado_via       ENUM('AUTO_SLOT_1_2', 'OTP_DIRETOR', 'LIBERACAO_CEO') NOT NULL DEFAULT 'AUTO_SLOT_1_2',
        ip_origem            VARCHAR(64) DEFAULT NULL,
        ip_subnet            VARCHAR(64) DEFAULT NULL,
        ultimo_acesso_em     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        revogado_em          DATETIME DEFAULT NULL,
        created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_hda_escola_fp (escola_id, device_fp_hash),
        INDEX idx_hda_escola_status (escola_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 17) OTP Seguro (SHA-256 + timingSafeEqual + máx. 5 tentativas) para 3º Dispositivo / Substituição Mensal
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS horarios_dispositivos_otps (
        id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id          INT NOT NULL,
        device_fp_hash     VARCHAR(128) NOT NULL,
        replace_device_id  BIGINT UNSIGNED DEFAULT NULL,
        codigo_hash        VARCHAR(128) NOT NULL,
        tentativas         INT NOT NULL DEFAULT 0,
        expira_em          DATETIME NOT NULL,
        created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_hdo_escola_fp (escola_id, device_fp_hash, expira_em)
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
            a.identidade_institucional_travada,
            a.nome_oficial_licenciado,
            a.cnpj_licenciado,
            a.codigo_inep_licenciado,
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
    nome: row.nome_oficial_licenciado || row.nome,
    apelido: row.apelido,
    cnpj: row.cnpj_licenciado || row.cnpj || null,
    codigo_inep: row.codigo_inep_licenciado || row.codigo_inep || null,
    cidade: row.cidade || null,
    estado: row.estado || null,
    identidade_institucional_travada: Boolean(Number(row.identidade_institucional_travada)),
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
              gateway_customer_id, sacado_nome, sacado_cpf_cnpj, nome_escola_licenciada, codigo_inep_licenciado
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

    const [[escBase]] = await conn.query(
      "SELECT id, nome, cnpj, codigo_inep FROM escolas WHERE id = ? FOR UPDATE",
      [fatura.escola_id]
    );

    const nomeLicenciadoFinal = String(
      fatura.nome_escola_licenciada || escBase?.nome || fatura.sacado_nome || ""
    )
      .trim()
      .slice(0, 200);
    const docLicenciadoFinal = String(fatura.sacado_cpf_cnpj || escBase?.cnpj || "").replace(/\D/g, "") || null;
    const inepLicenciadoFinal =
      String(fatura.codigo_inep_licenciado || escBase?.codigo_inep || "").replace(/\D/g, "") || null;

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

    // Estende cobertura por 365 dias e trava definitivamente a Identidade Institucional da licença paga
    const [[assRow]] = await conn.query(
      `SELECT id, cobertura_fim, identidade_institucional_travada, nome_oficial_licenciado,
              cnpj_licenciado, codigo_inep_licenciado
         FROM assinaturas_escola_saas
        WHERE escola_id = ?
        FOR UPDATE`,
      [fatura.escola_id]
    );

    const jaTravada = Boolean(Number(assRow?.identidade_institucional_travada));
    const nomeTrava = jaTravada && assRow?.nome_oficial_licenciado
      ? assRow.nome_oficial_licenciado
      : nomeLicenciadoFinal || null;
    const cnpjTrava = jaTravada && assRow?.cnpj_licenciado
      ? assRow.cnpj_licenciado
      : docLicenciadoFinal;
    const inepTrava = jaTravada && assRow?.codigo_inep_licenciado
      ? assRow.codigo_inep_licenciado
      : inepLicenciadoFinal;

    if (escBase && !jaTravada) {
      await conn.query(
        `UPDATE escolas
            SET nome = COALESCE(?, nome),
                cnpj = CASE WHEN (cnpj IS NULL OR TRIM(cnpj) = '') AND LENGTH(?) = 14 THEN ? ELSE cnpj END,
                codigo_inep = COALESCE(codigo_inep, ?)
          WHERE id = ?`,
        [nomeTrava, cnpjTrava || "", cnpjTrava, inepTrava, fatura.escola_id]
      );
    }

    if (assRow) {
      await conn.query(
        `UPDATE assinaturas_escola_saas
            SET plano_codigo = ?,
                limite_turmas = ?,
                valor_contratado = ?,
                status_assinatura = 'ATIVA',
                origem_ativacao = ?,
                asaas_customer_id = COALESCE(?, asaas_customer_id),
                identidade_institucional_travada = 1,
                nome_oficial_licenciado = COALESCE(nome_oficial_licenciado, ?),
                cnpj_licenciado = COALESCE(cnpj_licenciado, ?),
                codigo_inep_licenciado = COALESCE(codigo_inep_licenciado, ?),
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
          nomeTrava,
          cnpjTrava,
          inepTrava,
          fatura.id,
          assRow.id,
        ]
      );
    } else {
      await conn.query(
        `INSERT INTO assinaturas_escola_saas
          (escola_id, plano_codigo, limite_turmas, valor_contratado, status_assinatura, origem_ativacao,
           asaas_customer_id, identidade_institucional_travada, nome_oficial_licenciado, cnpj_licenciado,
           codigo_inep_licenciado, cobertura_inicio, cobertura_fim, ultima_fatura_id)
         VALUES (?, ?, ?, ?, 'ATIVA', ?, ?, 1, ?, ?, ?, CURDATE(), DATE_ADD(CURDATE(), INTERVAL 365 DAY), ?)`,
        [
          fatura.escola_id,
          fatura.plano_codigo,
          fatura.limite_turmas,
          fatura.valor_total,
          manualCeoId ? "MANUAL_CEO" : "CHECKOUT_ASAAS",
          fatura.gateway_customer_id || null,
          nomeTrava,
          cnpjTrava,
          inepTrava,
          fatura.id,
        ]
      );
    }

    await conn.commit();
    invalidarCacheEscolaHorarios(fatura.escola_id);

    // Dispara notificações executivas assíncronas (Escola + CEO) sem bloquear a liquidação
    notificarPagamentoConfirmadoHorarios(dbPool, {
      faturaId: fatura.id,
      escolaId: fatura.escola_id,
      planoCodigo: fatura.plano_codigo,
      valorTotal: fatura.valor_total,
      origemBaixa: manualCeoId ? "BAIXA_MANUAL_CEO" : "ASAAS_AUTOMATICO",
    }).catch(() => {});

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
  anoLetivo = null,
  { substituirAno = false } = {}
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

  const qtdAtual = substituirAno ? 0 : Number(cntRow?.total || 0);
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

function mascararIpLgpd(ip = "") {
  const s = String(ip || "").trim();
  if (!s) return null;
  if (s.includes(".")) {
    const p = s.split(".");
    if (p.length >= 4) return `${p[0]}.${p[1]}.${p[2]}.***`;
  }
  return `${s.slice(0, 8)}***`;
}

export async function registrarEventoFunilHorarios(
  dbConn = pool,
  { evento, origemCanal = null, userAgent = "", detalhe = null, escolaId = null, ip = "" }
) {
  try {
    await ensureEscolaHorariosSchema(dbConn);
    const ua = String(userAgent || "");
    const dispositivo = /Mobile|Android|iPhone|iPad/i.test(ua) ? "Mobile" : "Desktop";
    await dbConn.query(
      `INSERT INTO horarios_funil_eventos
        (evento, origem_canal, dispositivo, detalhe, escola_id, ip_mascarado)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        String(evento || "VIEW_LANDING").slice(0, 40),
        origemCanal ? String(origemCanal).slice(0, 80) : null,
        dispositivo,
        detalhe ? String(detalhe).slice(0, 180) : null,
        escolaId ? Number(escolaId) : null,
        mascararIpLgpd(ip),
      ]
    );
  } catch {
    // Telemetria nunca interrompe o fluxo principal
  }
}

export async function obterEmailsAlertaCeo(dbConn = pool) {
  const set = new Set();
  const envCeo = String(process.env.CEO_ALERT_EMAIL || process.env.SMTP_USER || process.env.MAIL_USER || "")
    .trim()
    .toLowerCase();
  if (envCeo && envCeo.includes("@") && !envCeo.startsWith("demo@")) {
    set.add(envCeo);
  }
  try {
    const [rows] = await dbConn.query(
      `SELECT DISTINCT LOWER(TRIM(email)) AS email
         FROM usuarios
        WHERE ativo = 1
          AND email IS NOT NULL
          AND email LIKE '%@%'
          AND COALESCE(escola_id, 0) <= 0
          AND LOWER(COALESCE(perfil, '')) IN ('super_admin', 'admin_global', 'ceo', 'plataforma')
        LIMIT 5`
    );
    for (const r of rows || []) {
      if (r.email && !r.email.startsWith("demo@")) set.add(r.email);
    }
  } catch {}
  return [...set];
}

function linkWhatsAppDiretorE164(telefone, texto) {
  const d = String(telefone || "").replace(/\D/g, "");
  if (d.length < 10) return null;
  const e164 = d.startsWith("55") && d.length >= 12 ? d : `55${d}`;
  return `https://wa.me/${e164}?text=${encodeURIComponent(texto)}`;
}

export async function notificarNovoTrialHorarios(
  dbConn = pool,
  { escolaId, nomeEscola, origem, cidade, estado, nomeDiretor, emailDiretor, telefoneDiretor }
) {
  await registrarEventoFunilHorarios(dbConn, {
    evento: "CONFIRMOU_TRIAL",
    origemCanal: origem,
    detalhe: `${nomeEscola} (${cidade}/${estado})`,
    escolaId,
  });

  if (!isMailerConfigurado()) return;
  const formatarMoeda = (v) =>
    Number(v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

  // 1) Boas-vindas para o Diretor da Escola
  if (emailDiretor && emailDiretor.includes("@")) {
    enviarEmail({
      to: emailDiretor,
      subject: `Bem-vindo ao Educa Horários — Ambiente de ${nomeEscola} Liberado!`,
      text:
        `Olá, ${nomeDiretor}!\n\n` +
        `O ambiente gratuito de 7 dias da instituição ${nomeEscola} já está ativo em https://sistemaeducamelhor.com.br/login\n\n` +
        `Próximo passo: use o Setup Rápido BNCC para criar suas turmas em 2 minutos e rodar o gerador em 100%.\n` +
        `Qualquer dúvida, nosso suporte em Brasília atende no WhatsApp (61) 99935-1166.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
          <h2 style="color: #1e3a8a; margin-top: 0;">Educa Horários — Seu Ambiente Está Liberado!</h2>
          <p>Olá, <strong>${nomeDiretor}</strong>!</p>
          <p>O ambiente de avaliação gratuita (7 dias) da instituição <strong>${nomeEscola}</strong> (${cidade}/${estado}) foi ativado com sucesso.</p>
          <ul style="color: #334155; font-size: 14px; line-height: 1.6;">
            <li><strong>E-mail de acesso:</strong> ${emailDiretor}</li>
            <li><strong>Acesso direto:</strong> <a href="https://sistemaeducamelhor.com.br/login">https://sistemaeducamelhor.com.br/login</a></li>
            <li><strong>Planos Anuais de Lançamento:</strong> a partir de ${formatarMoeda(590)}/ano</li>
          </ul>
          <p style="font-size: 13px; color: #475569;">Precisa de ajuda na montagem ou demonstração rápida? Fale com nossa equipe em Brasília no WhatsApp <strong>(61) 99935-1166</strong>.</p>
        </div>
      `,
    }).catch(() => {});
  }

  // 2) Alerta Comercial Imediato ao CEO
  const emailsCeo = await obterEmailsAlertaCeo(dbConn);
  if (emailsCeo.length === 0) return;

  const primeiroNome = String(nomeDiretor || "").trim().split(/\s+/)[0] || "Gestor(a)";
  const zapUrl = linkWhatsAppDiretorE164(
    telefoneDiretor,
    `Olá, ${primeiroNome}! Tudo bem? Aqui é da direção do Educa Horários em Brasília. Vi que você acabou de criar o ambiente gratuito da ${nomeEscola}. Quer ajuda rápida de 5 minutos para gerar sua grade em 100%?`
  );

  for (const destCeo of emailsCeo) {
    enviarEmail({
      to: destCeo,
      subject: `🚨 [NOVO LEAD TRIAL] ${nomeEscola} (${cidade}/${estado}) iniciou Teste Grátis!`,
      text:
        `NOVO LEAD EDUCA HORÁRIOS\n` +
        `Escola: ${nomeEscola} (${origem} - ${cidade}/${estado})\n` +
        `Gestor: ${nomeDiretor}\n` +
        `WhatsApp: ${telefoneDiretor}\n` +
        `E-mail: ${emailDiretor}\n` +
        (zapUrl ? `Abordar no WhatsApp: ${zapUrl}\n` : "") +
        `Painel CEO: https://sistemaeducamelhor.com.br/plataforma/faturamento`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 2px solid #f59e0b; border-radius: 16px; background: #fffbeb;">
          <div style="font-size: 11px; font-weight: bold; color: #b45309; text-transform: uppercase;">🚨 Radar Comercial CEO • Novo Teste Grátis Iniciado</div>
          <h2 style="color: #0f172a; margin: 8px 0 12px;">${nomeEscola}</h2>
          <p style="margin: 4px 0; font-size: 14px;"><strong>Rede / Local:</strong> ${String(origem).toUpperCase()} • ${cidade}/${estado}</p>
          <p style="margin: 4px 0; font-size: 14px;"><strong>Gestor(a):</strong> ${nomeDiretor}</p>
          <p style="margin: 4px 0; font-size: 14px;"><strong>WhatsApp:</strong> ${telefoneDiretor || "—"}</p>
          <p style="margin: 4px 0 18px; font-size: 14px;"><strong>E-mail:</strong> ${emailDiretor}</p>
          ${
            zapUrl
              ? `<a href="${zapUrl}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;margin-right:10px;">💬 Abordar Diretor no WhatsApp</a>`
              : ""
          }
          <a href="https://sistemaeducamelhor.com.br/plataforma/faturamento" style="display:inline-block;padding:12px 18px;background:#1e3a8a;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;">Abrir Radar CEO</a>
        </div>
      `,
    }).catch(() => {});
  }
}

export async function notificarCheckoutEmitidoHorarios(
  dbConn = pool,
  { escolaId, nomeEscola, nomePlano, valorTotal, sacadoNome, sacadoEmail, sacadoTelefone, faturaId }
) {
  const valorFmt = Number(valorTotal || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
  await registrarEventoFunilHorarios(dbConn, {
    evento: "EMITIU_CHECKOUT",
    detalhe: `${nomeEscola} • ${nomePlano} (${valorFmt})`,
    escolaId,
  });

  if (!isMailerConfigurado()) return;
  const emailsCeo = await obterEmailsAlertaCeo(dbConn);
  if (emailsCeo.length === 0) return;

  const zapUrl = linkWhatsAppDiretorE164(
    sacadoTelefone,
    `Olá! Aqui é da equipe do Educa Horários em Brasília. Vi que a ${nomeEscola} emitiu a cobrança anual (${nomePlano}). Posso ajudar em algo para liberarmos todas as impressões A4 agora mesmo?`
  );

  for (const destCeo of emailsCeo) {
    enviarEmail({
      to: destCeo,
      subject: `💳 [CHECKOUT EMITIDO] ${nomeEscola} gerou PIX/Fatura #${faturaId} (${valorFmt})`,
      text: `Escola ${nomeEscola} emitiu a Fatura #${faturaId} (${nomePlano} - ${valorFmt}). Sacado: ${sacadoNome} (${sacadoEmail}).`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 2px solid #4f46e5; border-radius: 16px; background: #eef2ff;">
          <div style="font-size: 11px; font-weight: bold; color: #4338ca; text-transform: uppercase;">💳 Fundo de Funil • Cobrança Emitida</div>
          <h2 style="color: #0f172a; margin: 8px 0;">${nomeEscola} — ${valorFmt}</h2>
          <p style="margin: 4px 0; font-size: 14px;"><strong>Plano:</strong> ${nomePlano} (Fatura #${faturaId})</p>
          <p style="margin: 4px 0 16px; font-size: 14px;"><strong>Contratante:</strong> ${sacadoNome} (${sacadoEmail || "—"})</p>
          ${
            zapUrl
              ? `<a href="${zapUrl}" style="display:inline-block;padding:11px 18px;background:#059669;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;margin-right:8px;">💬 Acompanhar no WhatsApp</a>`
              : ""
          }
          <a href="https://sistemaeducamelhor.com.br/plataforma/faturamento" style="display:inline-block;padding:11px 18px;background:#312e81;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;">Abrir Painel CEO</a>
        </div>
      `,
    }).catch(() => {});
  }
}

export async function notificarPagamentoConfirmadoHorarios(
  dbConn = pool,
  { faturaId, escolaId, planoCodigo, valorTotal, origemBaixa }
) {
  const valorFmt = Number(valorTotal || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
  let nomeEscola = `Escola #${escolaId}`;
  let emailEscola = "";
  try {
    const [[esc]] = await dbConn.query("SELECT nome FROM escolas WHERE id = ? LIMIT 1", [escolaId]);
    if (esc?.nome) nomeEscola = esc.nome;
    const [[fat]] = await dbConn.query(
      "SELECT sacado_email, nome_plano FROM faturas_escola_saas WHERE id = ? LIMIT 1",
      [faturaId]
    );
    if (fat?.sacado_email) emailEscola = fat.sacado_email;
    if (!emailEscola) {
      const [[u]] = await dbConn.query(
        "SELECT email FROM usuarios WHERE escola_id = ? AND email LIKE '%@%' ORDER BY id ASC LIMIT 1",
        [escolaId]
      );
      if (u?.email) emailEscola = u.email;
    }
  } catch {}

  await registrarEventoFunilHorarios(dbConn, {
    evento: "PAGAMENTO_CONFIRMADO",
    origemCanal: origemBaixa,
    detalhe: `${nomeEscola} • Fatura #${faturaId} (${valorFmt})`,
    escolaId,
  });

  if (!isMailerConfigurado()) return;

  if (emailEscola && emailEscola.includes("@")) {
    enviarEmail({
      to: emailEscola,
      subject: `✅ Licença Anual Ativada — Educa Horários (${nomeEscola})`,
      text: `Pagamento confirmado (${valorFmt} - Fatura #${faturaId})! A Licença Anual (365 dias) da instituição ${nomeEscola} já está 100% liberada para visualizar todas as turmas, publicar e exportar todos os PDFs A4 e Excel.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 2px solid #10b981; border-radius: 16px; background: #ecfdf5;">
          <h2 style="color: #065f46; margin-top: 0;">✅ Pagamento Confirmado — Licença Anual Ativa!</h2>
          <p>A Licença Anual (365 dias) do <strong>Educa Horários</strong> para <strong>${nomeEscola}</strong> foi ativada automaticamente.</p>
          <p style="font-size: 14px;"><strong>Fatura #${faturaId}:</strong> ${valorFmt} (${planoCodigo})</p>
          <p style="font-size: 14px;">100% das turmas, agendas docentes, publicação oficial, PDFs Vetoriais A4 (Mosaico 10/folha, Canhotos, Mural) e planilha Excel já estão desbloqueados na sua conta.</p>
          <a href="https://sistemaeducamelhor.com.br/secretaria/horarios" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;">Acessar Painel de Horários →</a>
        </div>
      `,
    }).catch(() => {});
  }

  const emailsCeo = await obterEmailsAlertaCeo(dbConn);
  for (const destCeo of emailsCeo) {
    enviarEmail({
      to: destCeo,
      subject: `💰 [VENDA CONFIRMADA] ${nomeEscola} pagou ${valorFmt} (Fatura #${faturaId})!`,
      text: `VENDA LIQUIDADA! ${nomeEscola} pagou ${valorFmt} (${planoCodigo}, Fatura #${faturaId}, via ${origemBaixa}). Licença anual ativada por 365 dias.`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 2px solid #059669; border-radius: 16px; background: #ecfdf5;">
          <div style="font-size: 11px; font-weight: bold; color: #047857; text-transform: uppercase;">💰 Caixa Liquidado • Educa Horários</div>
          <h2 style="color: #064e3b; margin: 8px 0;">${nomeEscola} — ${valorFmt}</h2>
          <p style="margin: 4px 0; font-size: 14px;"><strong>Fatura #${faturaId}:</strong> Plano ${planoCodigo} • Origem: ${origemBaixa}</p>
          <p style="margin: 4px 0 16px; font-size: 14px;">A cobertura de 365 dias já foi liberada automaticamente para a escola.</p>
          <a href="https://sistemaeducamelhor.com.br/plataforma/faturamento" style="display:inline-block;padding:11px 18px;background:#065f46;color:#ffffff;font-weight:bold;text-decoration:none;border-radius:10px;">Ver no Painel CEO</a>
        </div>
      `,
    }).catch(() => {});
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// BLINDAGEM ANTI-RATEIO PÓS-PAGAMENTO (4 CAMADAS):
// 1) Identidade Institucional Imutável (Nome Oficial + CNPJ/INEP nos Documentos)
// 2) Selagem do DNA Estrutural por Turno no 1º PDF / Impressão / Excel (mesmo em Rascunho)
// 3) Cota de 3 Computadores Confiáveis (Device Binding + OTP Progressivo no 3º PC)
// 4) Telemetria Forense e Radar Anti-Rateio no Painel CEO
// ══════════════════════════════════════════════════════════════════════════════

const PALAVRAS_ADMIN_NEUTRAS = new Set([
  "ESCOLA", "COLEGIO", "CENTRO", "EDUCACIONAL", "INSTITUTO", "INSTITUICAO",
  "UNIDADE", "ENSINO", "REDE", "GRUPO", "ESCOLAR", "ESCOLARES", "COORDENACAO",
  "PEDAGOGICA", "PEDAGOGICO", "DIRECAO", "SECRETARIA", "GESTAO", "HORARIO",
  "HORARIOS", "GRADE", "GRADES", "QUADRO", "SISTEMA", "PORTAL", "TURNO",
  "MATUTINO", "VESPERTINO", "NOTURNO", "INTEGRAL", "ANUAL", "DE", "DA", "DO",
  "DAS", "DOS", "E", "EM", "PARA", "A", "O", "2025", "2026", "2027", "2028", "2029", "2030",
]);

export function validarNomeInstitucionalLicenca(nomeRaw) {
  const limpo = String(nomeRaw || "").replace(/\s+/g, " ").trim();
  if (limpo.length < 4) {
    return {
      valido: false,
      motivo: "Informe o nome oficial completo da instituição de ensino (mínimo 4 caracteres).",
    };
  }

  const semAcento = limpo
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();

  if (/\b(TESTE|TESTING|DEMONSTRACAO|DEMO|RASCUNHO|FAKE|CONSORCIO|RATEIO)\b/.test(semAcento)) {
    return {
      valido: false,
      motivo:
        "Para ativar a Licença Anual, substitua termos temporários de avaliação (como 'Teste' ou 'Demo') pelo Nome Oficial da sua instituição de ensino, pois ele será impresso em todos os documentos oficiais.",
    };
  }

  const tokens = semAcento
    .replace(/[^A-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const tokensDistintivos = tokens.filter((t) => !PALAVRAS_ADMIN_NEUTRAS.has(t));
  if (tokensDistintivos.length === 0) {
    return {
      valido: false,
      motivo:
        "Nomes genéricos como 'Coordenação Pedagógica', 'Horário Escolar' ou 'Gestão Escolar' não são aceitos na Licença Institucional. Informe o nome real da escola (ex.: Colégio São Lucas ou CEF 04 de Planaltina).",
    };
  }

  return { valido: true, nomeLimpo: limpo.slice(0, 200) };
}

export function validarCodigoInepReal(inepRaw) {
  const digitos = String(inepRaw || "").replace(/\D/g, "");
  if (!digitos) return { valido: false, vazio: true, digitos: "" };
  if (!/^\d{8}$/.test(digitos) || /^(\d)\1{7}$/.test(digitos)) {
    return {
      valido: false,
      vazio: false,
      digitos,
      motivo: "O Código INEP da escola deve conter exatamente 8 dígitos numéricos oficiais do MEC/Censo Escolar.",
    };
  }
  const ufPrefix = Number(digitos.slice(0, 2));
  if (ufPrefix < 11 || ufPrefix > 53) {
    return {
      valido: false,
      vazio: false,
      digitos,
      motivo: "Código INEP inválido (prefixo estadual fora da faixa oficial IBGE/MEC 11 a 53).",
    };
  }
  return { valido: true, vazio: false, digitos };
}

export function formatarDocumentoChancelaInstitucional({ cnpjOuCpf = "", codigoInep = "" } = {}) {
  const doc = String(cnpjOuCpf || "").replace(/\D/g, "");
  const inep = String(codigoInep || "").replace(/\D/g, "");
  const partes = [];

  if (doc.length === 14) {
    const fmt = `${doc.slice(0, 2)}.${doc.slice(2, 5)}.${doc.slice(5, 8)}/${doc.slice(8, 12)}-${doc.slice(12, 14)}`;
    partes.push(`CNPJ ${fmt}`);
  } else if (doc.length === 11) {
    // Conformidade LGPD (AGENTS.md Seção 3.6): mascara CPF de pessoa física nos impressos murais
    partes.push(`CPF ***.${doc.slice(3, 6)}.${doc.slice(6, 9)}-**`);
  }

  if (inep.length === 8) {
    partes.push(`INEP ${inep}`);
  }

  return partes.join(" • ");
}

export function gerarCodigoAutenticidadeGrade(escolaId, anoLetivo, turnoNorm) {
  const secret = String(process.env.JWT_SECRET || "educa_horarios_dna_secret_v1");
  const base = `${Number(escolaId)}:${Number(anoLetivo)}:${String(turnoNorm || "matutino").toLowerCase().trim()}`;
  const hmac = crypto.createHmac("sha256", secret).update(base, "utf8").digest("hex").toUpperCase();
  const codigoAutenticidade = `EH-${Number(anoLetivo)}-${String(Number(escolaId)).padStart(4, "0")}-${hmac.slice(0, 6)}`;
  const excelLockHash = `eh_lock_${hmac.slice(6, 22).toLowerCase()}`;
  return { codigoAutenticidade, excelLockHash };
}

function descreverUserAgentCurto(uaRaw = "") {
  const ua = String(uaRaw || "");
  let os = "Computador";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Macintosh|Mac OS/i.test(ua)) os = "Mac";
  else if (/Linux/i.test(ua) && !/Android/i.test(ua)) os = "Linux";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad/i.test(ua)) os = "iOS";

  let nav = "Navegador";
  if (/Edg\//i.test(ua)) nav = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) nav = "Opera";
  else if (/Chrome\//i.test(ua)) nav = "Chrome";
  else if (/Firefox\//i.test(ua)) nav = "Firefox";
  else if (/Safari\//i.test(ua)) nav = "Safari";

  return `${os} • ${nav}`;
}

function mascararEmailDiretor(emailRaw = "") {
  const clean = String(emailRaw || "").trim().toLowerCase();
  const [local, dom] = clean.split("@");
  if (!local || !dom) return "e-mail oficial da direção";
  const ini = local.slice(0, 2);
  const fim = local.length > 3 ? local.slice(-1) : "";
  return `${ini}${"*".repeat(Math.max(3, Math.min(6, local.length - 2)))}${fim}@${dom}`;
}

async function obterEmailTitularEscola(dbConn, escolaId) {
  const [[fat]] = await dbConn
    .query(
      `SELECT sacado_email FROM faturas_escola_saas
        WHERE escola_id = ? AND status = 'PAGO' AND sacado_email LIKE '%@%'
        ORDER BY id DESC LIMIT 1`,
      [Number(escolaId)]
    )
    .catch(() => [[]]);

  const [[usr]] = await dbConn
    .query(
      `SELECT id, nome, email FROM usuarios
        WHERE escola_id = ? AND ativo = 1 AND email LIKE '%@%'
        ORDER BY FIELD(LOWER(COALESCE(perfil, '')), 'diretor', 'vice_diretor', 'coordenacao', 'secretaria'), id ASC
        LIMIT 1`,
      [Number(escolaId)]
    )
    .catch(() => [[]]);

  return {
    email: String(usr?.email || fat?.sacado_email || "").trim().toLowerCase(),
    nomeDiretor: String(usr?.nome || "Direção Escolar").trim(),
  };
}

/**
 * Valida ou registra máquina na Cota de 3 Computadores Autorizados da Licença Institucional:
 * - Slots 1 e 2: auto-registrados silenciosamente (zero atrito para Diretor + Coordenador).
 * - Slot 3: exige código OTP de 6 dígitos enviado ao e-mail oficial do diretor titular.
 * - Slot 4+: bloqueado (permite no máximo 1 substituição de máquina a cada 30 dias via OTP do diretor).
 */
export async function verificarOuAutorizarDispositivoHorarios(
  dbConn = pool,
  {
    escolaId,
    deviceFp,
    userAgent = "",
    ipOrigem = null,
    ipSubnet = null,
    autoRegistrarSlotsIniciais = true,
  }
) {
  const idEscola = Number(escolaId);
  const ctx = await obterContextoGovernancaEscola(dbConn, idEscola);
  if (!ctx || !ctx.isHorariosStandalone || !ctx.liberadoPublicarExportar || ctx.temCortesia) {
    return { ok: true, isento: true };
  }

  const fpClean = String(deviceFp || "").trim();
  if (fpClean.length < 10) {
    return {
      ok: false,
      status: 400,
      code: "DEVICE_FP_AUSENTE",
      message: "Identificador de segurança do navegador ausente. Atualize a página (F5) e tente novamente.",
    };
  }

  await ensureEscolaHorariosSchema(dbConn);
  const fpHash = hashAntiAbuso(fpClean);
  const apelidoDisp = descreverUserAgentCurto(userAgent);

  const [ativosRows] = await dbConn.query(
    `SELECT id, device_fp_hash, apelido_dispositivo, autorizado_via, ip_origem,
            DATE_FORMAT(ultimo_acesso_em, '%d/%m/%Y %H:%i') AS ultimo_acesso_fmt,
            DATE_FORMAT(created_at, '%d/%m/%Y') AS criado_em_fmt
       FROM horarios_dispositivos_autorizados
      WHERE escola_id = ? AND status = 'AUTORIZADO'
      ORDER BY id ASC`,
    [idEscola]
  );

  const ativos = ativosRows || [];
  const jaAutorizadoIdx = ativos.findIndex((r) => r.device_fp_hash === fpHash);

  if (jaAutorizadoIdx >= 0) {
    const disp = ativos[jaAutorizadoIdx];
    await dbConn
      .query(
        `UPDATE horarios_dispositivos_autorizados
            SET ultimo_acesso_em = NOW(),
                ip_origem = COALESCE(?, ip_origem),
                ip_subnet = COALESCE(?, ip_subnet)
          WHERE id = ?`,
        [ipOrigem || null, ipSubnet || null, disp.id]
      )
      .catch(() => {});

    return {
      ok: true,
      slot: jaAutorizadoIdx + 1,
      total_ativos: ativos.length,
      limite_dispositivos: 3,
    };
  }

  // Slots 1 e 2: autorização transparente sem atrito para os 2 computadores principais da escola
  if (ativos.length < 2 && autoRegistrarSlotsIniciais) {
    await dbConn.query(
      `INSERT INTO horarios_dispositivos_autorizados
        (escola_id, device_fp_hash, apelido_dispositivo, status, autorizado_via, ip_origem, ip_subnet, ultimo_acesso_em)
       VALUES (?, ?, ?, 'AUTORIZADO', 'AUTO_SLOT_1_2', ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         status = 'AUTORIZADO',
         autorizado_via = 'AUTO_SLOT_1_2',
         apelido_dispositivo = VALUES(apelido_dispositivo),
         ip_origem = VALUES(ip_origem),
         ip_subnet = VALUES(ip_subnet),
         ultimo_acesso_em = NOW(),
         revogado_em = NULL`,
      [idEscola, fpHash, apelidoDisp, ipOrigem || null, ipSubnet || null]
    );

    return {
      ok: true,
      slot: ativos.length + 1,
      total_ativos: ativos.length + 1,
      limite_dispositivos: 3,
    };
  }

  const { email: emailTitular } = await obterEmailTitularEscola(dbConn, idEscola);
  const listaPublica = ativos.map((d, idx) => ({
    id: d.id,
    ordem: idx + 1,
    apelido: d.apelido_dispositivo,
    ip_mascarado: mascararIpLgpd(d.ip_origem || ""),
    ultimo_acesso: d.ultimo_acesso_fmt,
    criado_em: d.criado_em_fmt,
  }));

  // 3º computador distinto -> exige confirmação OTP no e-mail oficial do diretor titular
  if (ativos.length < 3) {
    return {
      ok: false,
      status: 403,
      code: "DESAFIO_OTP_DISPOSITIVO_3",
      email_mascarado: mascararEmailDiretor(emailTitular),
      dispositivos_ativos: listaPublica,
      limite_dispositivos: 3,
      pode_autorizar_via_otp: true,
      exige_substituicao: false,
      message:
        "Novo computador detectado (3º de 3 dispositivos permitidos na licença). Por segurança institucional, confirme o código de 6 dígitos enviado ao e-mail oficial da direção.",
    };
  }

  // 4º computador distinto -> verifica se ainda há 1 substituição disponível nos últimos 30 dias
  const [[revRow]] = await dbConn.query(
    `SELECT COUNT(*) AS total
       FROM horarios_dispositivos_autorizados
      WHERE escola_id = ?
        AND status = 'REVOGADO'
        AND revogado_em >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
    [idEscola]
  );
  const trocasUltimos30d = Number(revRow?.total || 0);
  const podeSubstituir = trocasUltimos30d < 1;

  // Registra alerta silencioso no log forense se 4+ máquinas tentarem operar a mesma escola
  await dbConn
    .query(
      `INSERT INTO horarios_exportacoes_log
        (escola_id, ano_letivo, turno, formato, qtd_turmas_exportadas, device_fp_hash, ip_origem, ip_subnet, alerta_rateio, detalhe_alerta)
       VALUES (?, YEAR(CURDATE()), 'geral', 'BLOQUEIO_4_DISPOSITIVO', 0, ?, ?, ?, 1, ?)`,
      [
        idEscola,
        fpHash,
        ipOrigem || null,
        ipSubnet || null,
        `4º computador distinto barrado (${apelidoDisp} • IP ${mascararIpLgpd(ipOrigem || "") || "N/D"})`,
      ]
    )
    .catch(() => {});

  return {
    ok: false,
    status: 403,
    code: "LIMITE_DISPOSITIVOS_LICENCA_ATINGIDO",
    email_mascarado: mascararEmailDiretor(emailTitular),
    dispositivos_ativos: listaPublica,
    limite_dispositivos: 3,
    pode_autorizar_via_otp: podeSubstituir,
    exige_substituicao: true,
    message: podeSubstituir
      ? "Esta Licença Institucional já atingiu o limite máximo de 3 computadores vinculados. Caso tenha trocado ou formatado um computador da escola, selecione abaixo qual máquina antiga deseja substituir mediante código enviado ao e-mail da direção (máximo 1 substituição a cada 30 dias)."
      : "Limite máximo de 3 computadores atingido e a cota mensal de substituição de dispositivo já foi utilizada nos últimos 30 dias. Esta licença é de uso exclusivo da unidade escolar contratante. Se precisar de suporte técnico, contate nossa equipe.",
  };
}

export async function solicitarOtpDispositivoHorarios(
  dbConn = pool,
  { escolaId, deviceFp, replaceDeviceId = null }
) {
  const idEscola = Number(escolaId);
  const fpClean = String(deviceFp || "").trim();
  if (!idEscola || fpClean.length < 10) {
    return { ok: false, status: 400, message: "Identificador do computador inválido." };
  }

  await ensureEscolaHorariosSchema(dbConn);
  const fpHash = hashAntiAbuso(fpClean);

  const [ativos] = await dbConn.query(
    "SELECT id FROM horarios_dispositivos_autorizados WHERE escola_id = ? AND status = 'AUTORIZADO' ORDER BY id ASC",
    [idEscola]
  );

  let idParaSubstituir = null;
  if ((ativos || []).length >= 3) {
    const [[revRow]] = await dbConn.query(
      `SELECT COUNT(*) AS total FROM horarios_dispositivos_autorizados
        WHERE escola_id = ? AND status = 'REVOGADO' AND revogado_em >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
      [idEscola]
    );
    if (Number(revRow?.total || 0) >= 1) {
      return {
        ok: false,
        status: 403,
        code: "COTA_SUBSTITUICAO_DISPOSITIVO_ESGOTADA",
        message:
          "A cota de 1 substituição de computador a cada 30 dias já foi utilizada nesta licença. Entre em contato com o suporte Educa se houve troca de parque de máquinas.",
      };
    }
    const alvo = (ativos || []).find((a) => Number(a.id) === Number(replaceDeviceId));
    if (!alvo) {
      return {
        ok: false,
        status: 400,
        message: "Selecione qual dos 3 computadores anteriores será desvinculado para autorizar este computador.",
      };
    }
    idParaSubstituir = Number(alvo.id);
  }

  const { email: emailTitular, nomeDiretor } = await obterEmailTitularEscola(dbConn, idEscola);
  if (!emailTitular || !emailTitular.includes("@")) {
    return {
      ok: false,
      status: 400,
      message: "E-mail institucional do titular não localizado. Contate o suporte Educa.",
    };
  }

  const [[escRow]] = await dbConn.query("SELECT nome FROM escolas WHERE id = ? LIMIT 1", [idEscola]);
  const nomeEscola = escRow?.nome || `Escola #${idEscola}`;

  const codigo = String(crypto.randomInt(100000, 999999));
  const codigoHash = crypto.createHash("sha256").update(codigo, "utf8").digest("hex");

  await dbConn.query(
    "DELETE FROM horarios_dispositivos_otps WHERE escola_id = ? AND device_fp_hash = ?",
    [idEscola, fpHash]
  );
  await dbConn.query(
    `INSERT INTO horarios_dispositivos_otps
      (escola_id, device_fp_hash, replace_device_id, codigo_hash, tentativas, expira_em)
     VALUES (?, ?, ?, ?, 0, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
    [idEscola, fpHash, idParaSubstituir, codigoHash]
  );

  const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
  if (!isProd) {
    console.log(`[HORARIOS_DEVICE_OTP][DEV] Escola ${idEscola} (${emailTitular}): ${codigo}`);
  }

  if (isMailerConfigurado()) {
    try {
      await enviarEmail({
        to: emailTitular,
        subject: `🔒 Código de Segurança (Novo Computador) — Educa Horários (${nomeEscola})`,
        text:
          `Olá, ${nomeDiretor}!\n\n` +
          `Detectamos uma solicitação para autorizar um novo computador na Licença Institucional do Educa Horários (${nomeEscola}).\n\n` +
          `Código de autorização (válido por 10 minutos): ${codigo}\n\n` +
          `Importante: sua licença é exclusiva da unidade escolar contratante (limite de até 3 computadores). Nunca compartilhe este código com terceiros ou outras instituições.`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #cbd5e1; border-radius: 16px;">
            <div style="font-size: 11px; font-weight: bold; color: #1e40af; text-transform: uppercase;">🔒 Segurança Institucional • Educa Horários</div>
            <h2 style="color: #0f172a; margin: 8px 0 12px;">Autorização de Computador (${nomeEscola})</h2>
            <p style="font-size: 14px; color: #334155;">Olá, <strong>${nomeDiretor}</strong>!</p>
            <p style="font-size: 14px; color: #334155;">Utilize o código de uso único abaixo para vincular este computador à licença da sua escola:</p>
            <div style="font-size: 28px; font-weight: bold; letter-spacing: 6px; text-align: center; padding: 16px; background: #eff6ff; color: #1d4ed8; border-radius: 12px; margin: 18px 0;">
              ${codigo}
            </div>
            <p style="font-size: 12px; color: #b91c1c; font-weight: bold;">Aviso de Conformidade: a licença é intransferível e vinculada ao CNPJ/INEP de ${nomeEscola} (máx. 3 computadores). Não repasse este código para terceiros.</p>
          </div>
        `,
      });
    } catch (errMail) {
      console.error("[HORARIOS_DEVICE_OTP] Falha envio e-mail:", errMail?.message);
      if (isProd) {
        return {
          ok: false,
          status: 502,
          message: "Não foi possível enviar o código para o e-mail da direção no momento. Tente novamente em instantes.",
        };
      }
    }
  } else if (isProd) {
    return {
      ok: false,
      status: 502,
      message: "Serviço de e-mail de segurança temporariamente indisponível.",
    };
  }

  return {
    ok: true,
    email_mascarado: mascararEmailDiretor(emailTitular),
    message: `Código de 6 dígitos enviado para o e-mail titular (${mascararEmailDiretor(emailTitular)}).`,
  };
}

export async function confirmarOtpDispositivoHorarios(
  dbConn = pool,
  { escolaId, deviceFp, codigo, userAgent = "", ipOrigem = null, ipSubnet = null }
) {
  const idEscola = Number(escolaId);
  const fpClean = String(deviceFp || "").trim();
  const codClean = String(codigo || "").replace(/\D/g, "");

  if (!idEscola || fpClean.length < 10 || codClean.length !== 6) {
    return { ok: false, status: 400, message: "Informe o código numérico de 6 dígitos." };
  }

  await ensureEscolaHorariosSchema(dbConn);
  const fpHash = hashAntiAbuso(fpClean);

  const [[otpRow]] = await dbConn.query(
    `SELECT id, codigo_hash, replace_device_id, tentativas
       FROM horarios_dispositivos_otps
      WHERE escola_id = ? AND device_fp_hash = ? AND expira_em > NOW()
      ORDER BY id DESC
      LIMIT 1`,
    [idEscola, fpHash]
  );

  if (!otpRow) {
    return {
      ok: false,
      status: 400,
      message: "Código inválido ou expirado. Clique em Enviar Código para gerar um novo.",
    };
  }

  if (Number(otpRow.tentativas) >= 5) {
    await dbConn.query("DELETE FROM horarios_dispositivos_otps WHERE id = ?", [otpRow.id]);
    return {
      ok: false,
      status: 429,
      message: "Código destruído por segurança após 5 tentativas incorretas. Solicite um novo código.",
    };
  }

  const hashRecebido = crypto.createHash("sha256").update(codClean, "utf8").digest("hex");
  const bufA = Buffer.from(String(otpRow.codigo_hash || ""), "utf8");
  const bufB = Buffer.from(hashRecebido, "utf8");
  const valido = bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);

  if (!valido) {
    const novasTentativas = Number(otpRow.tentativas || 0) + 1;
    if (novasTentativas >= 5) {
      await dbConn.query("DELETE FROM horarios_dispositivos_otps WHERE id = ?", [otpRow.id]);
      return {
        ok: false,
        status: 429,
        message: "Código destruído após 5 tentativas incorretas. Solicite um novo código.",
      };
    }
    await dbConn.query("UPDATE horarios_dispositivos_otps SET tentativas = ? WHERE id = ?", [
      novasTentativas,
      otpRow.id,
    ]);
    return {
      ok: false,
      status: 400,
      message: `Código incorreto (${5 - novasTentativas} tentativa(s) restante(s)).`,
    };
  }

  let conn = null;
  let inTransaction = false;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    if (otpRow.replace_device_id) {
      await conn.query(
        `UPDATE horarios_dispositivos_autorizados
            SET status = 'REVOGADO', revogado_em = NOW()
          WHERE id = ? AND escola_id = ?`,
        [Number(otpRow.replace_device_id), idEscola]
      );
    }

    const apelidoDisp = descreverUserAgentCurto(userAgent);
    await conn.query(
      `INSERT INTO horarios_dispositivos_autorizados
        (escola_id, device_fp_hash, apelido_dispositivo, status, autorizado_via, ip_origem, ip_subnet, ultimo_acesso_em)
       VALUES (?, ?, ?, 'AUTORIZADO', 'OTP_DIRETOR', ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         status = 'AUTORIZADO',
         autorizado_via = 'OTP_DIRETOR',
         apelido_dispositivo = VALUES(apelido_dispositivo),
         ip_origem = VALUES(ip_origem),
         ip_subnet = VALUES(ip_subnet),
         ultimo_acesso_em = NOW(),
         revogado_em = NULL`,
      [idEscola, fpHash, apelidoDisp, ipOrigem || null, ipSubnet || null]
    );

    await conn.query("DELETE FROM horarios_dispositivos_otps WHERE id = ?", [otpRow.id]);

    await conn.commit();
    inTransaction = false;

    return {
      ok: true,
      message: "Computador autorizado com sucesso na Licença Institucional!",
    };
  } catch (err) {
    if (conn && inTransaction) {
      await conn.rollback().catch(() => {});
    }
    throw err;
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Sela o DNA Estrutural de um turno (caso ainda não esteja selado ou caso tenha sido reaberto pelo CEO).
 */
export async function selarDnaEstruturalTurnoHorarios(
  dbConn = pool,
  { escolaId, anoLetivo, turno }
) {
  const idEscola = Number(escolaId);
  const ano = Number(anoLetivo) >= 2024 ? Number(anoLetivo) : new Date().getFullYear();
  const turnoNorm = String(turno || "matutino").trim().toLowerCase();

  await ensureEscolaHorariosSchema(dbConn);

  const [turmasRows] = await dbConn.query(
    `SELECT id FROM turmas
      WHERE escola_id = ?
        AND CAST(ano AS CHAR) = ?
        AND LOWER(TRIM(turno)) = ?
      ORDER BY id ASC`,
    [idEscola, String(ano), turnoNorm]
  );
  const turmaIds = (turmasRows || []).map((r) => Number(r.id)).filter((n) => n > 0);
  if (turmaIds.length === 0) {
    return { selado: false, qtd_turmas_base: 0, codigo_autenticidade: null };
  }

  const [[profsCnt]] = await dbConn.query(
    `SELECT COUNT(*) AS total FROM professores
      WHERE escola_id = ? AND COALESCE(LOWER(status), 'ativo') <> 'inativo'`,
    [idEscola]
  );
  const qtdProfs = Number(profsCnt?.total || 0);
  const { codigoAutenticidade } = gerarCodigoAutenticidadeGrade(idEscola, ano, turnoNorm);

  const [[dnaExistente]] = await dbConn.query(
    `SELECT id, qtd_turmas_base, liberado_reestruturacao_ceo, codigo_autenticidade
       FROM horarios_dna_turno
      WHERE escola_id = ? AND ano_letivo = ? AND turno = ?
      LIMIT 1`,
    [idEscola, ano, turnoNorm]
  );

  if (!dnaExistente) {
    await dbConn.query(
      `INSERT INTO horarios_dna_turno
        (escola_id, ano_letivo, turno, qtd_turmas_base, turmas_originais_json, qtd_professores_base, codigo_autenticidade)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        idEscola,
        ano,
        turnoNorm,
        turmaIds.length,
        JSON.stringify(turmaIds),
        qtdProfs,
        codigoAutenticidade,
      ]
    );
    return {
      selado: true,
      novo_selo: true,
      turno: turnoNorm,
      ano_letivo: ano,
      qtd_turmas_base: turmaIds.length,
      codigo_autenticidade: codigoAutenticidade,
    };
  }

  // Se o CEO havia liberado uma reestruturação excepcional, ressela a nova matriz consolidada automaticamente na exportação seguinte
  if (Number(dnaExistente.liberado_reestruturacao_ceo) === 1) {
    await dbConn.query(
      `UPDATE horarios_dna_turno
          SET qtd_turmas_base = ?,
              turmas_originais_json = ?,
              qtd_professores_base = ?,
              liberado_reestruturacao_ceo = 0,
              solicitacao_reestruturacao_pendente = 0,
              solicitacao_motivo = NULL,
              selado_em = NOW()
        WHERE id = ?`,
      [turmaIds.length, JSON.stringify(turmaIds), qtdProfs, dnaExistente.id]
    );
    return {
      selado: true,
      novo_selo: true,
      turno: turnoNorm,
      ano_letivo: ano,
      qtd_turmas_base: turmaIds.length,
      codigo_autenticidade: dnaExistente.codigo_autenticidade || codigoAutenticidade,
    };
  }

  return {
    selado: true,
    novo_selo: false,
    turno: turnoNorm,
    ano_letivo: ano,
    qtd_turmas_base: Number(dnaExistente.qtd_turmas_base || turmaIds.length),
    codigo_autenticidade: dnaExistente.codigo_autenticidade || codigoAutenticidade,
  };
}

/**
 * Portão Server-Side Obrigatório antes de qualquer PDF, Impressão HTML ou Planilha Excel (.xlsx)
 * — inclusive quando a grade está apenas em RASCUNHO (sem clicar em Publicar Grade).
 */
export async function autorizarESelarExportacaoHorarios(
  dbConn = pool,
  {
    escolaId,
    usuarioId = null,
    anoLetivo = null,
    turno = "matutino",
    formato = "PDF_VETORIAL",
    modoRelatorio = "quadro_geral",
    qtdTurmasExportadas = 0,
    deviceFp = "",
    userAgent = "",
    ipOrigem = null,
    ipSubnet = null,
  }
) {
  const idEscola = Number(escolaId);
  const ctx = await obterContextoGovernancaEscola(dbConn, idEscola);
  if (!ctx) {
    return { ok: false, status: 404, code: "ESCOLA_NAO_ENCONTRADA", message: "Unidade escolar não encontrada." };
  }

  const ano = Number(anoLetivo) >= 2024 ? Number(anoLetivo) : new Date().getFullYear();
  const turnoNorm = String(turno || "matutino").trim().toLowerCase();
  const { codigoAutenticidade, excelLockHash } = gerarCodigoAutenticidadeGrade(idEscola, ano, turnoNorm);

  // 1) Em HORARIOS_STANDALONE exige licença ativa + dispositivo dentro da cota de 3 máquinas + sela DNA do turno
  let infoDispositivo = { ok: true };
  let infoDna = { selado: false, qtd_turmas_base: 0, codigo_autenticidade: codigoAutenticidade };

  if (ctx.isHorariosStandalone) {
    if (!ctx.liberadoPublicarExportar) {
      return {
        ok: false,
        status: 402,
        code: "PAYWALL_ASSINATURA_HORARIOS",
        message:
          "Ative sua Licença Anual do Educa Horários em Assinatura & Faturas para liberar a impressão oficial A4 e a exportação em PDF e Excel.",
      };
    }

    infoDispositivo = await verificarOuAutorizarDispositivoHorarios(dbConn, {
      escolaId: idEscola,
      deviceFp,
      userAgent,
      ipOrigem,
      ipSubnet,
      autoRegistrarSlotsIniciais: true,
    });
    if (!infoDispositivo.ok) {
      return infoDispositivo;
    }

    infoDna = await selarDnaEstruturalTurnoHorarios(dbConn, {
      escolaId: idEscola,
      anoLetivo: ano,
      turno: turnoNorm,
    });
  }

  const fpClean = String(deviceFp || "").trim();
  const fpHash = fpClean.length >= 10 ? hashAntiAbuso(fpClean) : null;

  // 2) Telemetria Anti-Rateio: verifica se esta conta já exportou a partir de >= 3 sub-redes distintas em 30 dias
  let alertaRateio = 0;
  let detalheAlerta = null;
  if (ctx.isHorariosStandalone && ipSubnet) {
    try {
      const [[subRow]] = await dbConn.query(
        `SELECT COUNT(DISTINCT ip_subnet) AS redes_distintas
           FROM horarios_exportacoes_log
          WHERE escola_id = ?
            AND ip_subnet IS NOT NULL
            AND ip_subnet <> ?
            AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
        [idEscola, ipSubnet]
      );
      const outrasRedes = Number(subRow?.redes_distintas || 0);
      if (outrasRedes >= 2) {
        alertaRateio = 1;
        detalheAlerta = `Exportações detectadas em ${outrasRedes + 1} redes/locais distintos nos últimos 30 dias`;
      }
    } catch {}
  }

  const codFinal = infoDna.codigo_autenticidade || codigoAutenticidade;

  await dbConn
    .query(
      `INSERT INTO horarios_exportacoes_log
        (escola_id, usuario_id, ano_letivo, turno, formato, modo_relatorio, qtd_turmas_exportadas,
         codigo_autenticidade, device_fp_hash, ip_origem, ip_subnet, alerta_rateio, detalhe_alerta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        idEscola,
        usuarioId ? Number(usuarioId) : null,
        ano,
        turnoNorm,
        String(formato || "PDF_VETORIAL").slice(0, 40),
        modoRelatorio ? String(modoRelatorio).slice(0, 40) : null,
        Math.max(0, Number(qtdTurmasExportadas) || 0),
        codFinal,
        fpHash,
        ipOrigem || null,
        ipSubnet || null,
        alertaRateio,
        detalheAlerta,
      ]
    )
    .catch(() => {});

  const nomeOficial = String(ctx.nome || "UNIDADE ESCOLAR").trim().toUpperCase();
  const docFmt = formatarDocumentoChancelaInstitucional({
    cnpjOuCpf: ctx.cnpj,
    codigoInep: ctx.codigo_inep,
  });
  const cidadeUf = [ctx.cidade, ctx.estado]
    .map((x) => String(x || "").trim().toUpperCase())
    .filter(Boolean)
    .join("/");

  const partesRodape = [`LICENCIADO EXCLUSIVAMENTE PARA: ${nomeOficial}`];
  if (docFmt) partesRodape.push(docFmt);
  if (cidadeUf) partesRodape.push(cidadeUf);
  partesRodape.push(`AUTENTICIDADE #${codFinal}`);

  const dataHoraBr = new Date().toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return {
    ok: true,
    chancela: {
      escola_id: idEscola,
      nome_oficial: nomeOficial,
      apelido: ctx.isHorariosStandalone ? "" : String(ctx.apelido || "").trim().toUpperCase(),
      documento_label: docFmt,
      cidade_uf: cidadeUf,
      codigo_autenticidade: codFinal,
      emitido_em: dataHoraBr,
      texto_rodape: partesRodape.join(" • "),
      excel_lock_hash: excelLockHash,
      is_horarios_standalone: Boolean(ctx.isHorariosStandalone),
    },
    dna_turno: infoDna,
    dispositivo: infoDispositivo,
  };
}

function calcularToleranciaDnaTurno(nBase) {
  const n = Math.max(1, Number(nBase) || 1);
  const maxExclusoesOriginais = n <= 2 ? 0 : n <= 5 ? 1 : Math.max(2, Math.floor(n * 0.2));
  const maxAdicoesExtras = n <= 3 ? 1 : n <= 6 ? 2 : Math.max(3, Math.ceil(n * 0.25));
  return {
    maxExclusoesOriginais,
    maxAdicoesExtras,
    tetoExpansaoTurno: n + maxAdicoesExtras,
  };
}

async function registrarBloqueioDnaForense(
  dbConn,
  { escolaId, usuarioId, anoLetivo, turno, detalhe, ipOrigem, ipSubnet, deviceFp }
) {
  const fpClean = String(deviceFp || "").trim();
  const fpHash = fpClean.length >= 10 ? hashAntiAbuso(fpClean) : null;
  await dbConn
    .query(
      `INSERT INTO horarios_exportacoes_log
        (escola_id, usuario_id, ano_letivo, turno, formato, qtd_turmas_exportadas, device_fp_hash, ip_origem, ip_subnet, alerta_rateio, detalhe_alerta)
       VALUES (?, ?, ?, ?, 'BLOQUEIO_DNA_ESTRUTURAL', 0, ?, ?, ?, 1, ?)`,
      [
        Number(escolaId),
        usuarioId ? Number(usuarioId) : null,
        Number(anoLetivo) || new Date().getFullYear(),
        String(turno || "geral").slice(0, 32),
        fpHash,
        ipOrigem || null,
        ipSubnet || null,
        String(detalhe || "Tentativa de reset/alteração estrutural pós-exportação").slice(0, 250),
      ]
    )
    .catch(() => {});
}

/**
 * Avalia mutações estruturais em `turmas`, `professores` e `setup-rapido-bncc` para escolas
 * HORARIOS_STANDALONE pagas que JÁ exportaram/publicaram grades oficiais do turno.
 * - Preserva 100% das edições normais do dia a dia (regerar grade, trocar cargas, substituir docentes,
 *   ajustar +-20%/25% de turmas orgânicas e cadastrar outros turnos ainda não selados).
 * - Bloqueia wipe-and-rebuild ("apaga e faz outra escola", mesmo de 1 em 1) e "carona na sobra da faixa".
 */
export async function avaliarMutacaoDnaEstruturalHorarios(
  dbConn = pool,
  { escolaId, usuarioId = null, ctx, method, fullPath, body = {}, req = null }
) {
  if (!ctx || !ctx.isHorariosStandalone || !ctx.liberadoPublicarExportar) {
    return { ok: true };
  }

  const m = String(method || "GET").toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") {
    return { ok: true };
  }

  const p = String(fullPath || "").toLowerCase();
  const { ip: ipOrigem, subnet: ipSubnet } = req ? extrairIpClienteESubnet(req) : { ip: null, subnet: null };
  const deviceFp = req?.query?._eh_fp || body?.device_fp || req?.headers?.["x-horarios-device-fp"] || "";

  // Se a escola clicou em Publicar Grade, aproveita para selar o DNA do turno também
  if (/^\/api\/grade\/(publish|publicar)\b/i.test(p) && m === "POST") {
    const turnoPub = String(body?.turno || req?.query?.turno || "matutino").trim().toLowerCase();
    const anoPub = Number(body?.ano_letivo || req?.query?.ano_letivo) || new Date().getFullYear();
    await selarDnaEstruturalTurnoHorarios(dbConn, {
      escolaId,
      anoLetivo: anoPub,
      turno: turnoPub,
    }).catch(() => {});
    return { ok: true };
  }

  // ── 1) SETUP RÁPIDO BNCC ──
  if (p === "/api/horarios-assinatura/setup-rapido-bncc" && m === "POST") {
    await ensureEscolaHorariosSchema(dbConn);
    const anoSetup = Number(body?.ano_letivo) >= 2024 ? Number(body.ano_letivo) : new Date().getFullYear();
    const [dnasAno] = await dbConn.query(
      `SELECT turno, qtd_turmas_base, liberado_reestruturacao_ceo
         FROM horarios_dna_turno
        WHERE escola_id = ? AND ano_letivo = ? AND liberado_reestruturacao_ceo = 0`,
      [Number(escolaId), anoSetup]
    );

    if ((dnasAno || []).length > 0 && body?.substituir_base_ano === true) {
      const turnosSelados = dnasAno.map((d) => String(d.turno).toUpperCase()).join(", ");
      await registrarBloqueioDnaForense(dbConn, {
        escolaId,
        usuarioId,
        anoLetivo: anoSetup,
        turno: dnasAno[0].turno,
        detalhe: `Tentativa de reset total via Setup Rápido BNCC após exportação (${turnosSelados})`,
        ipOrigem,
        ipSubnet,
        deviceFp,
      });
      return {
        ok: false,
        status: 403,
        code: "PROTECAO_DNA_ESCOLAR",
        ano_letivo: anoSetup,
        turno: dnasAno[0].turno,
        pode_solicitar_reestruturacao: true,
        message: `Proteção de Licença Institucional (${ctx.nome}): o(s) turno(s) ${turnosSelados} já possui(em) documentos oficiais de horário exportados em ${anoSetup}. A substituição integral da base por outra matriz está bloqueada. Caso sua unidade precise de uma reestruturação excepcional, solicite a liberação em 1 clique à equipe Educa.`,
      };
    }

    if ((dnasAno || []).length > 0 && Array.isArray(body?.series_turmas)) {
      const mapaDna = new Map(dnasAno.map((d) => [String(d.turno).toLowerCase(), Number(d.qtd_turmas_base)]));
      const somaPorTurno = new Map();
      for (const st of body.series_turmas) {
        const tKey = String(st?.turno || "matutino").trim().toLowerCase();
        const q = Math.max(0, Number(st?.qtd_turmas) || 0);
        if (q > 0) somaPorTurno.set(tKey, (somaPorTurno.get(tKey) || 0) + q);
      }
      for (const [tKey, qtdSol] of somaPorTurno.entries()) {
        if (!mapaDna.has(tKey)) continue;
        const nBase = mapaDna.get(tKey);
        const { tetoExpansaoTurno } = calcularToleranciaDnaTurno(nBase);
        const [[cntAt]] = await dbConn.query(
          "SELECT COUNT(*) AS total FROM turmas WHERE escola_id = ? AND CAST(ano AS CHAR) = ? AND LOWER(TRIM(turno)) = ?",
          [Number(escolaId), String(anoSetup), tKey]
        );
        const projetado = Math.max(Number(cntAt?.total || 0), qtdSol);
        if (projetado > tetoExpansaoTurno) {
          await registrarBloqueioDnaForense(dbConn, {
            escolaId,
            usuarioId,
            anoLetivo: anoSetup,
            turno: tKey,
            detalhe: `Setup Rápido tentou expandir turno selado ${tKey} de ${nBase} para ${projetado} turmas`,
            ipOrigem,
            ipSubnet,
            deviceFp,
          });
          return {
            ok: false,
            status: 403,
            code: "PROTECAO_DNA_ESCOLAR",
            ano_letivo: anoSetup,
            turno: tKey,
            pode_solicitar_reestruturacao: true,
            message: `Proteção de Licença Institucional: o turno ${tKey.toUpperCase()} foi consolidado e exportado com ${nBase} turma(s) (margem automática até ${tetoExpansaoTurno} turmas). Para grandes reestruturações da matriz escolar, solicite liberação à equipe Educa.`,
          };
        }
      }
    }
    return { ok: true };
  }

  // ── 2) MUTAÇÕES EM TURMAS (DELETE, PUT mudança de turno/ano, POST criação individual ou lote) ──
  if (p === "/api/turmas" || p.startsWith("/api/turmas/")) {
    await ensureEscolaHorariosSchema(dbConn);

    // 2A) DELETE /api/turmas/:id -> trava exclusão acumulada das turmas originais seladas (mesmo de 1 em 1)
    const matchTurmaId = p.match(/^\/api\/turmas\/(\d+)$/);
    if (matchTurmaId && (m === "DELETE" || m === "PUT")) {
      const turmaIdAlvo = Number(matchTurmaId[1]);
      const [[tRow]] = await dbConn.query(
        "SELECT id, nome, ano, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
        [turmaIdAlvo, Number(escolaId)]
      );
      if (!tRow) return { ok: true };

      const anoOrig = Number(tRow.ano) || new Date().getFullYear();
      const turnoOrig = String(tRow.turno || "matutino").trim().toLowerCase();
      const novoAno = m === "PUT" ? Number(body?.ano || anoOrig) : anoOrig;
      const novoTurno = m === "PUT" ? String(body?.turno || turnoOrig).trim().toLowerCase() : turnoOrig;

      const removeuDoTurnoOriginal = m === "DELETE" || novoAno !== anoOrig || novoTurno !== turnoOrig;

      if (removeuDoTurnoOriginal) {
        const [[dnaOrig]] = await dbConn.query(
          `SELECT qtd_turmas_base, turmas_originais_json, liberado_reestruturacao_ceo
             FROM horarios_dna_turno
            WHERE escola_id = ? AND ano_letivo = ? AND turno = ? AND liberado_reestruturacao_ceo = 0
            LIMIT 1`,
          [Number(escolaId), anoOrig, turnoOrig]
        );

        if (dnaOrig) {
          let origIds = [];
          try {
            origIds = JSON.parse(dnaOrig.turmas_originais_json || "[]")
              .map((x) => Number(x))
              .filter((n) => n > 0);
          } catch {}

          if (origIds.includes(turmaIdAlvo)) {
            const nBase = origIds.length || Number(dnaOrig.qtd_turmas_base || 1);
            const { maxExclusoesOriginais } = calcularToleranciaDnaTurno(nBase);

            const [atuaisOrigRows] = await dbConn.query(
              `SELECT id FROM turmas
                WHERE escola_id = ? AND CAST(ano AS CHAR) = ? AND LOWER(TRIM(turno)) = ?`,
              [Number(escolaId), String(anoOrig), turnoOrig]
            );
            const setAtuais = new Set((atuaisOrigRows || []).map((r) => Number(r.id)));
            setAtuais.delete(turmaIdAlvo);

            const originaisRestantesApos = origIds.filter((idOrig) => setAtuais.has(idOrig)).length;
            const excluidasAcumuladas = nBase - originaisRestantesApos;

            if (excluidasAcumuladas > maxExclusoesOriginais) {
              await registrarBloqueioDnaForense(dbConn, {
                escolaId,
                usuarioId,
                anoLetivo: anoOrig,
                turno: turnoOrig,
                detalhe: `Tentativa de remover ${excluidasAcumuladas}/${nBase} turmas originais seladas do turno ${turnoOrig} (turma ${tRow.nome})`,
                ipOrigem,
                ipSubnet,
                deviceFp,
              });
              return {
                ok: false,
                status: 403,
                code: "PROTECAO_DNA_ESCOLAR",
                ano_letivo: anoOrig,
                turno: turnoOrig,
                pode_solicitar_reestruturacao: true,
                message: `Proteção de Licença Institucional (${ctx.nome}): o turno ${turnoOrig.toUpperCase()} já teve horários oficiais exportados com ${nBase} turma(s) e atingiu o limite de segurança para exclusão de turmas consolidadas (${maxExclusoesOriginais} turma(s) de margem anual). Para reestruturação excepcional da unidade escolar, solicite liberação em 1 clique à equipe Educa.`,
              };
            }
          }
        }
      }

      // Se for PUT movendo uma turma PARA DENTRO de outro turno já selado, valida também o teto de expansão do destino
      if (m === "PUT" && (novoAno !== anoOrig || novoTurno !== turnoOrig)) {
        const [[dnaDest]] = await dbConn.query(
          `SELECT qtd_turmas_base FROM horarios_dna_turno
            WHERE escola_id = ? AND ano_letivo = ? AND turno = ? AND liberado_reestruturacao_ceo = 0
            LIMIT 1`,
          [Number(escolaId), novoAno, novoTurno]
        );
        if (dnaDest) {
          const nBaseDest = Number(dnaDest.qtd_turmas_base || 1);
          const { tetoExpansaoTurno } = calcularToleranciaDnaTurno(nBaseDest);
          const [[cntDest]] = await dbConn.query(
            `SELECT COUNT(*) AS total FROM turmas
              WHERE escola_id = ? AND CAST(ano AS CHAR) = ? AND LOWER(TRIM(turno)) = ?`,
            [Number(escolaId), String(novoAno), novoTurno]
          );
          if (Number(cntDest?.total || 0) + 1 > tetoExpansaoTurno) {
            return {
              ok: false,
              status: 403,
              code: "PROTECAO_DNA_ESCOLAR",
              ano_letivo: novoAno,
              turno: novoTurno,
              pode_solicitar_reestruturacao: true,
              message: `Proteção de Licença Institucional: o turno ${novoTurno.toUpperCase()} já foi exportado com ${nBaseDest} turma(s) e comporta até ${tetoExpansaoTurno} turmas por expansão automática. Solicite liberação de reestruturação se sua escola abriu novas turmas.`,
            };
          }
        }
      }
      return { ok: true };
    }

    // 2B) POST /api/turmas ou POST /api/turmas/lote -> bloqueia "carona na sobra da faixa" em turno já selado
    if ((p === "/api/turmas" || p === "/api/turmas/lote") && m === "POST") {
      const anoCriacao = Number(body?.ano) || new Date().getFullYear();
      const turnoCriacao = String(body?.turno || "matutino").trim().toLowerCase();
      const qtdAdicional = p === "/api/turmas/lote" ? Math.max(1, Number(body?.quantidade) || 1) : 1;

      const [[dnaTurno]] = await dbConn.query(
        `SELECT qtd_turmas_base FROM horarios_dna_turno
          WHERE escola_id = ? AND ano_letivo = ? AND turno = ? AND liberado_reestruturacao_ceo = 0
          LIMIT 1`,
        [Number(escolaId), anoCriacao, turnoCriacao]
      );

      if (dnaTurno) {
        const nBase = Number(dnaTurno.qtd_turmas_base || 1);
        const { maxAdicoesExtras, tetoExpansaoTurno } = calcularToleranciaDnaTurno(nBase);
        const [[cntTurno]] = await dbConn.query(
          `SELECT COUNT(*) AS total FROM turmas
            WHERE escola_id = ? AND CAST(ano AS CHAR) = ? AND LOWER(TRIM(turno)) = ?`,
          [Number(escolaId), String(anoCriacao), turnoCriacao]
        );
        const qtdAtual = Number(cntTurno?.total || 0);
        if (qtdAtual + qtdAdicional > tetoExpansaoTurno) {
          await registrarBloqueioDnaForense(dbConn, {
            escolaId,
            usuarioId,
            anoLetivo: anoCriacao,
            turno: turnoCriacao,
            detalhe: `Tentativa de expandir turno selado ${turnoCriacao} de ${qtdAtual} (+${qtdAdicional}) acima do teto ${tetoExpansaoTurno} (base ${nBase})`,
            ipOrigem,
            ipSubnet,
            deviceFp,
          });
          return {
            ok: false,
            status: 403,
            code: "PROTECAO_DNA_ESCOLAR",
            ano_letivo: anoCriacao,
            turno: turnoCriacao,
            pode_solicitar_reestruturacao: true,
            message: `Proteção de Licença Institucional (${ctx.nome}): o turno ${turnoCriacao.toUpperCase()} já teve grade oficial exportada com ${nBase} turma(s) (margem de expansão automática de +${maxAdicoesExtras} turmas, até ${tetoExpansaoTurno}). Para cadastrar uma grande quantidade de novas turmas na sua escola, solicite a liberação rápida em 1 clique à equipe Educa.`,
          };
        }
      }
      return { ok: true };
    }
  }

  // ── 3) PROTEÇÃO CONTRA LIMPEZA EM MASSA DO CORPO DOCENTE PÓS-EXPORTAÇÃO ──
  // (Evita que outra escola mantenha os mesmos nomes "6º A..9º C" e delete todos os professores da Escola A)
  // Nota: POST /api/professores/substituir permanece 100% livre!
  if (
    (m === "DELETE" && /^\/api\/professores\/\d+$/.test(p)) ||
    (m === "PUT" && /^\/api\/professores\/inativar\/\d+$/.test(p)) ||
    (m === "POST" && p === "/api/professores/excluir-lote")
  ) {
    await ensureEscolaHorariosSchema(dbConn);
    const [[dnaProf]] = await dbConn.query(
      `SELECT ano_letivo, turno, MAX(qtd_professores_base) AS max_profs_base
         FROM horarios_dna_turno
        WHERE escola_id = ? AND liberado_reestruturacao_ceo = 0
        GROUP BY ano_letivo, turno
        ORDER BY max_profs_base DESC
        LIMIT 1`,
      [Number(escolaId)]
    );

    const baseProfs = Number(dnaProf?.max_profs_base || 0);
    if (baseProfs >= 4) {
      const qtdRemovendo =
        p === "/api/professores/excluir-lote"
          ? Math.max(
              1,
              Array.isArray(body?.ids)
                ? body.ids.length
                : Array.isArray(body?.professor_ids)
                ? body.professor_ids.length
                : 1
            )
          : 1;

      const [[cntProfsAtivos]] = await dbConn.query(
        `SELECT COUNT(*) AS total FROM professores
          WHERE escola_id = ? AND COALESCE(LOWER(status), 'ativo') <> 'inativo'`,
        [Number(escolaId)]
      );
      const ativosAgora = Number(cntProfsAtivos?.total || 0);
      const pisoMinimoDocentes = Math.max(2, Math.ceil(baseProfs * 0.65));

      if (ativosAgora - qtdRemovendo < pisoMinimoDocentes) {
        await registrarBloqueioDnaForense(dbConn, {
          escolaId,
          usuarioId,
          anoLetivo: dnaProf.ano_letivo,
          turno: dnaProf.turno,
          detalhe: `Tentativa de exclusão em massa de docentes pós-exportação (base ${baseProfs}, restariam ${ativosAgora - qtdRemovendo})`,
          ipOrigem,
          ipSubnet,
          deviceFp,
        });
        return {
          ok: false,
          status: 403,
          code: "PROTECAO_DNA_ESCOLAR",
          ano_letivo: dnaProf.ano_letivo,
          turno: dnaProf.turno,
          pode_solicitar_reestruturacao: true,
          message: `Proteção de Licença Institucional (${ctx.nome}): sua escola já emitiu horários oficiais com ${baseProfs} docentes ativos. Para trocar um professor que saiu mantendo as aulas, utilize o botão "Substituir" no cadastro do docente. A exclusão em massa do quadro docente exige liberação de reestruturação.`,
        };
      }
    }
  }

  return { ok: true };
}

export async function solicitarReestruturacaoDnaHorarios(
  dbConn = pool,
  { escolaId, usuarioId = null, anoLetivo = null, turno = null, motivo = "", ipOrigem = null }
) {
  const idEscola = Number(escolaId);
  const motivoLimpo = String(motivo || "").trim().slice(0, 240);
  if (motivoLimpo.length < 8) {
    return {
      ok: false,
      status: 400,
      message: "Descreva brevemente o motivo pedagógico da reestruturação da sua escola (mínimo 8 caracteres).",
    };
  }

  await ensureEscolaHorariosSchema(dbConn);

  const params = [motivoLimpo, idEscola];
  let filtroExtra = "";
  if (Number(anoLetivo) >= 2024) {
    filtroExtra += " AND ano_letivo = ?";
    params.push(Number(anoLetivo));
  }
  if (turno && String(turno).trim() !== "" && String(turno).trim().toLowerCase() !== "geral") {
    filtroExtra += " AND turno = ?";
    params.push(String(turno).trim().toLowerCase());
  }

  await dbConn.query(
    `UPDATE horarios_dna_turno
        SET solicitacao_reestruturacao_pendente = 1,
            solicitacao_motivo = ?,
            solicitacao_em = NOW()
      WHERE escola_id = ?${filtroExtra}`,
    params
  );

  const [[esc]] = await dbConn.query(
    "SELECT nome, cidade, estado FROM escolas WHERE id = ? LIMIT 1",
    [idEscola]
  );
  const nomeEscola = esc?.nome || `Escola #${idEscola}`;

  await dbConn
    .query(
      `INSERT INTO horarios_exportacoes_log
        (escola_id, usuario_id, ano_letivo, turno, formato, qtd_turmas_exportadas, ip_origem, alerta_rateio, detalhe_alerta)
       VALUES (?, ?, ?, ?, 'SOLICITOU_REESTRUTURACAO', 0, ?, 1, ?)`,
      [
        idEscola,
        usuarioId ? Number(usuarioId) : null,
        Number(anoLetivo) || new Date().getFullYear(),
        String(turno || "todos").slice(0, 32),
        ipOrigem || null,
        `Solicitação de reestruturação: ${motivoLimpo}`.slice(0, 250),
      ]
    )
    .catch(() => {});

  if (isMailerConfigurado()) {
    const emailsCeo = await obterEmailsAlertaCeo(dbConn);
    for (const destCeo of emailsCeo) {
      enviarEmail({
        to: destCeo,
        subject: `🛡️ [SOLICITAÇÃO DE REESTRUTURAÇÃO] ${nomeEscola} pediu desbloqueio de matriz`,
        text:
          `Escola: ${nomeEscola} (${esc?.cidade || "—"}/${esc?.estado || "DF"})\n` +
          `Turno/Ano: ${String(turno || "Geral").toUpperCase()} / ${anoLetivo || "Atual"}\n` +
          `Motivo informado pelo gestor: ${motivoLimpo}\n` +
          `Aprove ou audite em 1 clique no Painel CEO: https://sistemaeducamelhor.com.br/plataforma/faturamento`,
      }).catch(() => {});
    }
  }

  return {
    ok: true,
    message:
      "Solicitação enviada com prioridade à equipe Educa! Assim que validada no painel institucional, a reestruturação do turno será liberada na sua conta.",
  };
}

export async function obterResumoProtecaoLicencaHorarios(dbConn = pool, escolaId) {
  const idEscola = Number(escolaId);
  await ensureEscolaHorariosSchema(dbConn);
  const [dnas, dispositivos, [expCnt]] = await Promise.all([
    dbConn
      .query(
        `SELECT ano_letivo, turno, qtd_turmas_base, codigo_autenticidade,
                liberado_reestruturacao_ceo, solicitacao_reestruturacao_pendente, solicitacao_motivo,
                DATE_FORMAT(selado_em, '%d/%m/%Y %H:%i') AS selado_em_fmt
           FROM horarios_dna_turno
          WHERE escola_id = ?
          ORDER BY ano_letivo DESC, turno ASC`,
        [idEscola]
      )
      .then(([r]) => r || [])
      .catch(() => []),
    dbConn
      .query(
        `SELECT id, apelido_dispositivo, autorizado_via, ip_origem,
                DATE_FORMAT(ultimo_acesso_em, '%d/%m/%Y %H:%i') AS ultimo_acesso_fmt
           FROM horarios_dispositivos_autorizados
          WHERE escola_id = ? AND status = 'AUTORIZADO'
          ORDER BY id ASC`,
        [idEscola]
      )
      .then(([r]) =>
        (r || []).map((d, idx) => ({
          id: d.id,
          ordem: idx + 1,
          apelido: d.apelido_dispositivo,
          autorizado_via: d.autorizado_via,
          ip_mascarado: mascararIpLgpd(d.ip_origem || ""),
          ultimo_acesso: d.ultimo_acesso_fmt,
        }))
      )
      .catch(() => []),
    dbConn
      .query(
        `SELECT COUNT(*) AS total_exportacoes
           FROM horarios_exportacoes_log
          WHERE escola_id = ? AND formato NOT LIKE 'BLOQUEIO_%' AND formato <> 'SOLICITOU_REESTRUTURACAO'`,
        [idEscola]
      )
      .then(([r]) => r || [{ total_exportacoes: 0 }])
      .catch(() => [{ total_exportacoes: 0 }]),
  ]);

  return {
    turnos_selados: dnas,
    dispositivos_autorizados: dispositivos,
    limite_dispositivos: 3,
    total_exportacoes: Number(expCnt?.total_exportacoes || 0),
  };
}
