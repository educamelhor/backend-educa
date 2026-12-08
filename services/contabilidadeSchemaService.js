// services/contabilidadeSchemaService.js
// ============================================================================
// EDUCA.MELHOR — Domínio Contabilidade Multi-Unidade (PDAF: UExL + UExR)
// & Motor de Precificação / Licenciamento SaaS B2B (Lote Fundador)
// ============================================================================

import pool from "../db.js";

let _contabilidadeSchemaReady = false;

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
    console.warn(`[CONTABILIDADE][MIGRATION] Aviso em ${table}.${column}:`, err?.message);
  }
}

export const PLANOS_DEFAULT_LOTE_FUNDADOR = [
  {
    ciclo: "MENSAL",
    nome_plano: "Plano Mensal",
    descricao: "Flexibilidade mensal por unidade vinculada (Escola UExL ou Regional UExR).",
    dias_cobertura: 30,
    valor_ancora_tabela: 49.0,
    valor_por_unidade: 15.0,
    destaque: 0,
  },
  {
    ciclo: "SEMESTRAL",
    nome_plano: "Plano Semestral",
    descricao: "Cobertura de 6 meses (2 trimestres PDAF) com economia imediata por unidade.",
    dias_cobertura: 180,
    valor_ancora_tabela: 250.0,
    valor_por_unidade: 70.0,
    destaque: 0,
  },
  {
    ciclo: "ANUAL",
    nome_plano: "Plano Anual",
    descricao: "Exercício completo (4 trimestres + prestação anual) pelo menor custo por unidade.",
    dias_cobertura: 365,
    valor_ancora_tabela: 468.0,
    valor_por_unidade: 120.0,
    destaque: 1,
  },
];

export async function ensureContabilidadeSchema(dbConn = pool) {
  if (_contabilidadeSchemaReady) return;

  try {
    // 1) Extensões seguras em tabelas existentes
    await safeAddColumn(
      dbConn,
      "escolas",
      "eh_uex_regional",
      "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = Unidade Executora Regional (UExR da CRE) para PDAF'"
    );
    await safeAddColumn(dbConn, "usuarios", "escritorio_id", "INT DEFAULT NULL");
    await safeAddColumn(dbConn, "usuarios", "cargo_contabil", "VARCHAR(40) DEFAULT NULL");
    await safeAddColumn(dbConn, "usuarios", "desligado_em", "DATETIME DEFAULT NULL");

    // 2) Escritórios Contábeis / Contadores Privados (Pagadores B2B exclusivos)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS escritorios_contabeis (
        id                         INT AUTO_INCREMENT PRIMARY KEY,
        tipo_pessoa                ENUM('PJ', 'PF') NOT NULL DEFAULT 'PJ',
        nome_exibicao              VARCHAR(180) NOT NULL,
        razao_social               VARCHAR(220) DEFAULT NULL,
        cpf_cnpj                   VARCHAR(20) NOT NULL,
        crc_registro               VARCHAR(40) DEFAULT NULL,
        crc_uf                     VARCHAR(2) DEFAULT 'DF',
        email_cobranca             VARCHAR(180) NOT NULL,
        telefone                   VARCHAR(30) DEFAULT NULL,
        cidade                     VARCHAR(120) DEFAULT 'Brasília',
        estado                     VARCHAR(2) DEFAULT 'DF',
        asaas_customer_id          VARCHAR(80) DEFAULT NULL,
        ciclo_preferido            ENUM('MENSAL', 'SEMESTRAL', 'ANUAL') NOT NULL DEFAULT 'MENSAL',
        cortesia_ceo               TINYINT(1) NOT NULL DEFAULT 0,
        cortesia_ate               DATE DEFAULT NULL,
        cortesia_motivo            VARCHAR(255) DEFAULT NULL,
        desconto_percentual_custom DECIMAL(5,2) NOT NULL DEFAULT 0.00,
        status                     ENUM('ativo', 'bloqueado', 'encerrado') NOT NULL DEFAULT 'ativo',
        observacoes                TEXT DEFAULT NULL,
        created_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_escritorio_doc (cpf_cnpj),
        INDEX idx_escritorio_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 3) Tabela de Precificação Dinâmica do CEO (com Selo Visual de Lote Fundador)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS config_precificacao_contabil (
        ciclo                      ENUM('MENSAL', 'SEMESTRAL', 'ANUAL') NOT NULL PRIMARY KEY,
        nome_plano                 VARCHAR(80) NOT NULL,
        descricao                  VARCHAR(255) DEFAULT NULL,
        dias_cobertura             INT NOT NULL DEFAULT 30,
        valor_ancora_tabela        DECIMAL(10,2) NOT NULL DEFAULT 49.00,
        valor_por_unidade          DECIMAL(10,2) NOT NULL DEFAULT 15.00,
        destaque                   TINYINT(1) NOT NULL DEFAULT 0,
        lote_fundador_ativo        TINYINT(1) NOT NULL DEFAULT 1,
        lote_fundador_badge        VARCHAR(90) NOT NULL DEFAULT 'LOTE FUNDADOR • ADESÃO PIONEIRA',
        dias_tolerancia_vencimento INT NOT NULL DEFAULT 7,
        ativo                      TINYINT(1) NOT NULL DEFAULT 1,
        updated_by                 VARCHAR(150) DEFAULT NULL,
        updated_at                 DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [[cntPlanos]] = await dbConn.query(
      "SELECT COUNT(*) AS total FROM config_precificacao_contabil"
    );
    if (!cntPlanos || Number(cntPlanos.total) === 0) {
      for (const p of PLANOS_DEFAULT_LOTE_FUNDADOR) {
        await dbConn.query(
          `INSERT INTO config_precificacao_contabil
            (ciclo, nome_plano, descricao, dias_cobertura, valor_ancora_tabela, valor_por_unidade, destaque, lote_fundador_ativo, lote_fundador_badge, dias_tolerancia_vencimento, ativo)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'LOTE FUNDADOR • ADESÃO PIONEIRA', 7, 1)`,
          [
            p.ciclo,
            p.nome_plano,
            p.descricao,
            p.dias_cobertura,
            p.valor_ancora_tabela,
            p.valor_por_unidade,
            p.destaque,
          ]
        );
      }
    }

    // 4) Vínculos Multi-Unidade (Escolas Públicas UExL + Regionais CRE UExR)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS contabilidade_vinculos (
        id                INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escritorio_id     INT NOT NULL,
        escola_id         INT NOT NULL,
        regional_id       INT DEFAULT NULL,
        tipo_unidade      ENUM('ESCOLA_UEXL', 'REGIONAL_UEXR') NOT NULL DEFAULT 'ESCOLA_UEXL',
        ciclo             ENUM('MENSAL', 'SEMESTRAL', 'ANUAL') NOT NULL DEFAULT 'MENSAL',
        valor_contratado  DECIMAL(10,2) NOT NULL DEFAULT 15.00,
        status_vinculo    ENUM('AGUARDANDO_PAGAMENTO', 'ATIVO', 'VENCIDO_BLOQUEADO', 'ENCERRADO') NOT NULL DEFAULT 'AGUARDANDO_PAGAMENTO',
        origem_ativacao   ENUM('CHECKOUT_ASAAS', 'CORTESIA_CEO', 'MANUAL_CEO') NOT NULL DEFAULT 'CHECKOUT_ASAAS',
        cobertura_inicio  DATE DEFAULT NULL,
        cobertura_fim     DATE DEFAULT NULL,
        ultima_fatura_id  INT UNSIGNED DEFAULT NULL,
        encerrado_em      DATETIME DEFAULT NULL,
        encerrado_motivo  VARCHAR(255) DEFAULT NULL,
        created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cont_vinc_escritorio (escritorio_id, status_vinculo),
        INDEX idx_cont_vinc_escola (escola_id, status_vinculo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 5) Faturas SaaS B2B (Emitidas exclusivamente para os Contadores / Escritórios)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS faturas_saas_educa (
        id                     INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escritorio_id          INT NOT NULL,
        ciclo                  ENUM('MENSAL', 'SEMESTRAL', 'ANUAL') NOT NULL DEFAULT 'MENSAL',
        tipo_fatura            ENUM('ADESAO_UNIDADES', 'RENOVACAO_CARTEIRA', 'ADICAO_UNIDADES') NOT NULL DEFAULT 'ADESAO_UNIDADES',
        competencia_label      VARCHAR(90) DEFAULT NULL,
        qtd_unidades           INT NOT NULL DEFAULT 1,
        valor_unitario_base    DECIMAL(10,2) NOT NULL DEFAULT 15.00,
        valor_ancora_unitario  DECIMAL(10,2) NOT NULL DEFAULT 49.00,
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
        lote_fundador_aplicado TINYINT(1) NOT NULL DEFAULT 1,
        baixa_manual_ceo_id    INT DEFAULT NULL,
        baixa_manual_motivo    VARCHAR(255) DEFAULT NULL,
        created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_fatura_educa_charge (gateway_charge_id),
        INDEX idx_fatura_educa_escritorio (escritorio_id, status),
        INDEX idx_fatura_educa_status_venc (status, data_vencimento)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 6) Itens discriminados da fatura (transparência para o contador repassar a cada escola/CRE)
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS faturas_saas_itens (
        id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        fatura_id     INT UNSIGNED NOT NULL,
        vinculo_id    INT UNSIGNED DEFAULT NULL,
        escola_id     INT NOT NULL,
        tipo_unidade  ENUM('ESCOLA_UEXL', 'REGIONAL_UEXR') NOT NULL DEFAULT 'ESCOLA_UEXL',
        nome_unidade  VARCHAR(255) NOT NULL,
        ciclo         ENUM('MENSAL', 'SEMESTRAL', 'ANUAL') NOT NULL DEFAULT 'MENSAL',
        valor_ancora  DECIMAL(10,2) NOT NULL DEFAULT 49.00,
        valor_item    DECIMAL(10,2) NOT NULL DEFAULT 15.00,
        INDEX idx_fat_itens_fatura (fatura_id),
        INDEX idx_fat_itens_escola (escola_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 7) Log de Idempotência Zero-Trust de Webhooks Asaas
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS webhook_events_log_educa (
        id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        event_key             VARCHAR(190) NOT NULL,
        event_type            VARCHAR(80) NOT NULL,
        gateway_charge_id     VARCHAR(100) DEFAULT NULL,
        fatura_id             INT UNSIGNED DEFAULT NULL,
        status_verificado_api VARCHAR(50) DEFAULT NULL,
        processed_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_webhook_educa_key (event_key),
        INDEX idx_webhook_educa_charge (gateway_charge_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    _contabilidadeSchemaReady = true;
  } catch (err) {
    console.error("[CONTABILIDADE][ENSURE_SCHEMA] Erro:", err?.message || err);
  }
}

/**
 * Garante que cada CRE ativa possua sua Unidade Executora Regional (UExR) espelho
 * na tabela `escolas` (com eh_uex_regional = 1), permitindo que o contador contratado
 * pela CRE utilize 100% do motor PDAF sem poluir a listagem de escolas pedagógicas.
 */
export async function sincronizarUexRegionais(dbConn = pool) {
  await ensureContabilidadeSchema(dbConn);
  try {
    const [regionais] = await dbConn.query(
      `SELECT id, nome, apelido, codigo_cre, cnpj, endereco, cidade, estado, status
         FROM regionais
        WHERE COALESCE(LOWER(status), 'ativa') != 'cancelada'`
    );
    if (!Array.isArray(regionais) || regionais.length === 0) return;

    const [existentes] = await dbConn.query(
      `SELECT id, regional_id, nome, apelido, cnpj
         FROM escolas
        WHERE eh_uex_regional = 1`
    );
    const mapPorRegional = new Map();
    for (const row of existentes || []) {
      if (row.regional_id) mapPorRegional.set(Number(row.regional_id), row);
    }

    for (const reg of regionais) {
      const regId = Number(reg.id);
      const labelCurto = reg.apelido || reg.codigo_cre || reg.nome;
      const nomeUexr = `UExR — Unidade Executora Regional (${labelCurto})`;
      const apelidoUexr = `UExR • ${labelCurto}`;
      const statusEspelho = String(reg.status || "ativa").toLowerCase() === "ativa" ? "ativa" : "suspensa";

      const atual = mapPorRegional.get(regId);
      if (!atual) {
        const [ins] = await dbConn.query(
          `INSERT INTO escolas
            (nome, apelido, cnpj, endereco, cidade, estado, origem, regional_id, eh_uex_regional, status)
           VALUES (?, ?, ?, ?, ?, ?, 'publica', ?, 1, ?)`,
          [
            nomeUexr,
            apelidoUexr,
            reg.cnpj || null,
            reg.endereco || null,
            reg.cidade || "Brasília",
            reg.estado || "DF",
            regId,
            statusEspelho,
          ]
        );
        if (ins?.insertId) {
          await ativarModuloFinanceiroPdafUnidade(dbConn, ins.insertId);
        }
      } else {
        await dbConn.query(
          `UPDATE escolas
              SET nome = ?,
                  apelido = ?,
                  cnpj = COALESCE(NULLIF(?, ''), cnpj),
                  cidade = COALESCE(NULLIF(?, ''), cidade),
                  estado = COALESCE(NULLIF(?, ''), estado),
                  status = ?
            WHERE id = ? AND eh_uex_regional = 1`,
          [
            nomeUexr,
            apelidoUexr,
            reg.cnpj || "",
            reg.cidade || "",
            reg.estado || "",
            statusEspelho,
            atual.id,
          ]
        );
      }
    }
  } catch (err) {
    console.warn("[CONTABILIDADE][SYNC_UEXR] Aviso:", err?.message || err);
  }
}

/**
 * Concatenação automática com a governança de módulos do CEO:
 * Habilita 'financeiro' e 'financeiro.pdaf' no teto da unidade (`escola_modulos`).
 */
export async function ativarModuloFinanceiroPdafUnidade(dbConn, escolaId) {
  const eid = Number(escolaId);
  if (!eid || eid <= 0) return;
  try {
    await dbConn.query(
      `CREATE TABLE IF NOT EXISTS escola_modulos (
         id INT AUTO_INCREMENT PRIMARY KEY,
         escola_id INT NOT NULL,
         modulo VARCHAR(80) NOT NULL,
         ativo TINYINT(1) NOT NULL DEFAULT 1,
         UNIQUE KEY uk_escola_modulo (escola_id, modulo)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    );
    for (const mod of ["financeiro", "financeiro.pdaf"]) {
      await dbConn.query(
        `INSERT INTO escola_modulos (escola_id, modulo, ativo)
         VALUES (?, ?, 1)
         ON DUPLICATE KEY UPDATE ativo = 1`,
        [eid, mod]
      );
    }
  } catch (err) {
    console.warn(`[CONTABILIDADE][ATIVAR_MODULO] escola_id=${eid}:`, err?.message);
  }
}

/**
 * Retorna a tabela oficial de precificação contábil com metadados do Lote Fundador
 */
export async function obterTabelaPrecificacaoContabil(dbConn = pool) {
  await ensureContabilidadeSchema(dbConn);
  const [rows] = await dbConn.query(
    `SELECT *
       FROM config_precificacao_contabil
      ORDER BY FIELD(ciclo, 'MENSAL', 'SEMESTRAL', 'ANUAL')`
  );
  const planos = (rows || []).map((r) => {
    const valorAncora = Number(r.valor_ancora_tabela || 49);
    const valorAtual = Number(r.valor_por_unidade || 15);
    const dias = Number(r.dias_cobertura || 30);
    const mesesEquiv = Math.max(1, Math.round(dias / 30));
    const equivalenteMensal = Number((valorAtual / mesesEquiv).toFixed(2));
    const economiaPct =
      valorAncora > valorAtual
        ? Math.round(((valorAncora - valorAtual) / valorAncora) * 100)
        : 0;

    return {
      ciclo: r.ciclo,
      nome_plano: r.nome_plano,
      descricao: r.descricao,
      dias_cobertura: dias,
      meses_equivalentes: mesesEquiv,
      valor_ancora_tabela: valorAncora,
      valor_por_unidade: valorAtual,
      equivalente_mensal: equivalenteMensal,
      economia_percentual: economiaPct,
      destaque: Boolean(r.destaque),
      lote_fundador_ativo: Boolean(r.lote_fundador_ativo),
      lote_fundador_badge: r.lote_fundador_badge || "LOTE FUNDADOR • ADESÃO PIONEIRA",
      dias_tolerancia_vencimento: Number(r.dias_tolerancia_vencimento ?? 7),
      ativo: Boolean(r.ativo),
    };
  });

  const primeiro = planos[0] || {
    lote_fundador_ativo: true,
    lote_fundador_badge: "LOTE FUNDADOR • ADESÃO PIONEIRA",
    dias_tolerancia_vencimento: 7,
  };

  return {
    lote_fundador_ativo: primeiro.lote_fundador_ativo,
    lote_fundador_badge: primeiro.lote_fundador_badge,
    dias_tolerancia_vencimento: primeiro.dias_tolerancia_vencimento,
    planos,
  };
}

/**
 * Validação Zero-Trust em tempo real para o middleware `verificarEscola`:
 * Confirma se o escritório do contador logado possui vínculo ATIVO com a `escola_id`
 * solicitada e verifica vigência / tolerância de vencimento.
 */
export async function validarAcessoContabilUnidade(dbConn, escritorioId, escolaId) {
  await ensureContabilidadeSchema(dbConn);
  const escId = Number(escritorioId);
  const uniId = Number(escolaId);

  if (!escId || escId <= 0 || !uniId || uniId <= 0) {
    return {
      ok: false,
      status: 403,
      code: "CONTEXTO_CONTABIL_INVALIDO",
      message: "Escritório contábil ou unidade executora inválida.",
    };
  }

  const [[escritorio]] = await dbConn.query(
    `SELECT id, nome_exibicao, status, cortesia_ceo,
            DATE_FORMAT(cortesia_ate, '%Y-%m-%d') AS cortesia_ate_iso
       FROM escritorios_contabeis
      WHERE id = ?
      LIMIT 1`,
    [escId]
  );

  if (!escritorio || escritorio.status !== "ativo") {
    return {
      ok: false,
      status: 403,
      code: "ESCRITORIO_BLOQUEADO",
      message: "Seu escritório contábil encontra-se bloqueado ou inativo na plataforma.",
    };
  }

  const [[vinculo]] = await dbConn.query(
    `SELECT v.*,
            DATE_FORMAT(v.cobertura_inicio, '%Y-%m-%d') AS cobertura_inicio_iso,
            DATE_FORMAT(v.cobertura_fim, '%Y-%m-%d') AS cobertura_fim_iso,
            CURDATE() AS hoje_db,
            DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS hoje_iso
       FROM contabilidade_vinculos v
      WHERE v.escritorio_id = ?
        AND v.escola_id = ?
        AND v.status_vinculo != 'ENCERRADO'
      ORDER BY FIELD(v.status_vinculo, 'ATIVO', 'VENCIDO_BLOQUEADO', 'AGUARDANDO_PAGAMENTO'), v.id DESC
      LIMIT 1`,
    [escId, uniId]
  );

  if (!vinculo) {
    return {
      ok: false,
      status: 403,
      code: "UNIDADE_NAO_VINCULADA",
      message: "Esta unidade não pertence à carteira do seu escritório contábil.",
    };
  }

  const hojeIso = String(vinculo.hoje_iso || new Date().toISOString().slice(0, 10));
  const temCortesiaEscritorio =
    Number(escritorio.cortesia_ceo) === 1 &&
    (!escritorio.cortesia_ate_iso || escritorio.cortesia_ate_iso >= hojeIso);

  if (temCortesiaEscritorio) {
    return {
      ok: true,
      somenteLeitura: false,
      cortesia: true,
      vinculo,
    };
  }

  if (vinculo.status_vinculo === "AGUARDANDO_PAGAMENTO") {
    return {
      ok: false,
      status: 402,
      code: "AGUARDANDO_PAGAMENTO_UNIDADE",
      message:
        "O acesso financeiro desta unidade será liberado automaticamente assim que o pagamento da fatura for confirmado.",
    };
  }

  const [[cfgRow]] = await dbConn.query(
    "SELECT dias_tolerancia_vencimento FROM config_precificacao_contabil LIMIT 1"
  );
  const diasTolerancia = Number(cfgRow?.dias_tolerancia_vencimento ?? 7);

  if (vinculo.cobertura_fim_iso) {
    const dtFim = new Date(`${vinculo.cobertura_fim_iso}T23:59:59Z`);
    dtFim.setUTCDate(dtFim.getUTCDate() + diasTolerancia);
    const limiteIso = dtFim.toISOString().slice(0, 10);

    if (hojeIso > limiteIso || vinculo.status_vinculo === "VENCIDO_BLOQUEADO") {
      return {
        ok: true,
        somenteLeitura: true,
        cortesia: false,
        vinculo,
        motivoSomenteLeitura:
          "A vigência desta unidade na sua carteira está vencida. Renove sua assinatura para realizar novos lançamentos ou exportar o Espelho Oficial SEI.",
      };
    }
  }

  return {
    ok: true,
    somenteLeitura: false,
    cortesia: false,
    vinculo,
  };
}

/**
 * Liquidação transacional idempotente de Fatura SaaS (usada tanto pelo Webhook Zero-Trust
 * quanto pela verificação ao vivo na API do Asaas e baixa auditada do CEO).
 */
export async function liquidarFaturaContabilAtomica(
  dbPool = pool,
  { faturaId, gatewayChargeId = null, ceoId = null, motivoManual = null }
) {
  await ensureContabilidadeSchema(dbPool);
  const conn = typeof dbPool.getConnection === "function" ? await dbPool.getConnection() : dbPool;
  const isDedicated = conn !== dbPool;

  try {
    await conn.query("START TRANSACTION");

    const [[fatura]] = await conn.query(
      `SELECT f.*,
              (SELECT dias_cobertura FROM config_precificacao_contabil c WHERE c.ciclo = f.ciclo LIMIT 1) AS dias_plano
         FROM faturas_saas_educa f
        WHERE f.id = ?
        FOR UPDATE`,
      [Number(faturaId)]
    );

    if (!fatura) {
      await conn.query("ROLLBACK");
      return { ok: false, message: "Fatura não encontrada." };
    }

    const jaEstavaPaga = String(fatura.status || "").toUpperCase() === "PAGO";

    await conn.query(
      `UPDATE faturas_saas_educa
          SET status = 'PAGO',
              gateway_charge_id = COALESCE(gateway_charge_id, ?),
              data_pagamento = COALESCE(data_pagamento, NOW()),
              baixa_manual_ceo_id = COALESCE(baixa_manual_ceo_id, ?),
              baixa_manual_motivo = COALESCE(baixa_manual_motivo, ?)
        WHERE id = ?`,
      [gatewayChargeId || null, ceoId || null, motivoManual || null, fatura.id]
    );

    const diasCobertura =
      Number(fatura.dias_plano) ||
      (fatura.ciclo === "ANUAL" ? 365 : fatura.ciclo === "SEMESTRAL" ? 180 : 30);

    const [itens] = await conn.query(
      `SELECT id, vinculo_id, escola_id, valor_item, ciclo
         FROM faturas_saas_itens
        WHERE fatura_id = ?`,
      [fatura.id]
    );

    if (!jaEstavaPaga) {
      for (const item of itens || []) {
        // Se já havia cobertura futura vigente, estende a partir de cobertura_fim; caso contrário, a partir de hoje
        if (item.vinculo_id) {
          await conn.query(
            `UPDATE contabilidade_vinculos
                SET status_vinculo = 'ATIVO',
                    ciclo = ?,
                    valor_contratado = ?,
                    ultima_fatura_id = ?,
                    cobertura_inicio = COALESCE(cobertura_inicio, CURDATE()),
                    cobertura_fim = CASE
                      WHEN cobertura_fim IS NOT NULL AND cobertura_fim >= CURDATE()
                        THEN DATE_ADD(cobertura_fim, INTERVAL ? DAY)
                      ELSE DATE_ADD(CURDATE(), INTERVAL ? DAY)
                    END
              WHERE id = ? AND escritorio_id = ?`,
            [
              item.ciclo || fatura.ciclo,
              item.valor_item,
              fatura.id,
              diasCobertura,
              diasCobertura,
              item.vinculo_id,
              fatura.escritorio_id,
            ]
          );
        } else {
          await conn.query(
            `UPDATE contabilidade_vinculos
                SET status_vinculo = 'ATIVO',
                    ciclo = ?,
                    valor_contratado = ?,
                    ultima_fatura_id = ?,
                    cobertura_inicio = COALESCE(cobertura_inicio, CURDATE()),
                    cobertura_fim = CASE
                      WHEN cobertura_fim IS NOT NULL AND cobertura_fim >= CURDATE()
                        THEN DATE_ADD(cobertura_fim, INTERVAL ? DAY)
                      ELSE DATE_ADD(CURDATE(), INTERVAL ? DAY)
                    END
              WHERE escritorio_id = ? AND escola_id = ? AND status_vinculo != 'ENCERRADO'`,
            [
              item.ciclo || fatura.ciclo,
              item.valor_item,
              fatura.id,
              diasCobertura,
              diasCobertura,
              fatura.escritorio_id,
              item.escola_id,
            ]
          );
        }

        await ativarModuloFinanceiroPdafUnidade(conn, item.escola_id);
      }
    }

    await conn.query("COMMIT");
    return {
      ok: true,
      jaEstavaPaga,
      fatura_id: fatura.id,
      unidades_ativadas: (itens || []).length,
    };
  } catch (err) {
    try {
      await conn.query("ROLLBACK");
    } catch {}
    console.error("[CONTABILIDADE][LIQUIDAR_FATURA] Erro:", err);
    throw err;
  } finally {
    if (isDedicated && typeof conn.release === "function") conn.release();
  }
}

/**
 * Estorno / Chargeback Zero-Trust: reverte automaticamente a fatura e bloqueia
 * os vínculos cuja última fatura liquidada foi estornada.
 */
export async function estornarFaturaContabilAtomica(
  dbPool = pool,
  { faturaId, novoStatus = "ESTORNADA" }
) {
  await ensureContabilidadeSchema(dbPool);
  const conn = typeof dbPool.getConnection === "function" ? await dbPool.getConnection() : dbPool;
  const isDedicated = conn !== dbPool;

  try {
    await conn.query("START TRANSACTION");
    await conn.query(
      `UPDATE faturas_saas_educa
          SET status = ?
        WHERE id = ?`,
      [novoStatus, Number(faturaId)]
    );

    await conn.query(
      `UPDATE contabilidade_vinculos
          SET status_vinculo = 'VENCIDO_BLOQUEADO',
              cobertura_fim = DATE_SUB(CURDATE(), INTERVAL 30 DAY)
        WHERE ultima_fatura_id = ?
          AND status_vinculo = 'ATIVO'`,
      [Number(faturaId)]
    );

    await conn.query("COMMIT");
    return { ok: true };
  } catch (err) {
    try {
      await conn.query("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    if (isDedicated && typeof conn.release === "function") conn.release();
  }
}
