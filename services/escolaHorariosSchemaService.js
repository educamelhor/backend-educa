// services/escolaHorariosSchemaService.js
// ============================================================================
// EDUCA.MELHOR — Domínio Dual-Mode (ERP_COMPLETO vs HORARIOS_STANDALONE)
// & Motor de Licenciamento / Assinatura Anual por Faixa de Turmas (Asaas B2B)
// ============================================================================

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
    valor_anual: 690.0,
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
    valor_anual: 1190.0,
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
    valor_anual: 1790.0,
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
        valor_anual                DECIMAL(10,2) NOT NULL DEFAULT 690.00,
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
    }

    // 7) Assinatura SaaS da Unidade Escolar (Módulo Horários Standalone)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS assinaturas_escola_saas (
        id                         INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id                  INT NOT NULL,
        plano_codigo               VARCHAR(30) NOT NULL DEFAULT 'FAIXA_P',
        limite_turmas              INT NOT NULL DEFAULT 12,
        valor_contratado           DECIMAL(10,2) NOT NULL DEFAULT 690.00,
        status_assinatura          ENUM('TRIAL', 'AGUARDANDO_PAGAMENTO', 'ATIVA', 'VENCIDA_BLOQUEADA', 'CANCELADA') NOT NULL DEFAULT 'TRIAL',
        origem_ativacao            ENUM('TRIAL_AUTO', 'CHECKOUT_ASAAS', 'CORTESIA_CEO', 'MANUAL_CEO') NOT NULL DEFAULT 'TRIAL_AUTO',
        asaas_customer_id          VARCHAR(80) DEFAULT NULL,
        cortesia_ceo               TINYINT(1) NOT NULL DEFAULT 0,
        cortesia_ate               DATE DEFAULT NULL,
        cortesia_motivo            VARCHAR(255) DEFAULT NULL,
        desconto_percentual_custom DECIMAL(5,2) NOT NULL DEFAULT 0.00,
        cobertura_inicio           DATE DEFAULT NULL,
        cobertura_fim              DATE DEFAULT NULL,
        ultima_fatura_id           INT UNSIGNED DEFAULT NULL,
        created_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_assinatura_escola (escola_id),
        INDEX idx_assinatura_status (status_assinatura, cobertura_fim)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 8) Faturas SaaS emitidas diretamente para a Escola / Diretor (Mantenedora ou UEx/PDAF)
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
      // TRIAL ou AGUARDANDO_PAGAMENTO -> pode cadastrar insumos e rodar solver na tela,
      // mas NÃO pode publicar oficialmente nem exportar PDF limpo sem pagar
      assinaturaAtiva = false;
      somenteLeitura = false;
    }
  }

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
