// run_migration_sala_recursos.mjs
// Cria e atualiza de forma idempotente as tabelas do módulo Sala de Recursos (AEE)
// Conformidade: Decreto nº 12.686/2025, Portaria MEC nº 421/2026 (c/c 550/2026),
// Lei nº 14.254/2021 (Dislexia/TDAH), Lei nº 15.100/2025 (Tecnologia Assistiva) e LGPD.
import pool from "./db.js";

export async function runSalaRecursosMigrations(dbConn = pool) {
  const db = dbConn || pool;

  // 1. aee_alunos_config
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_alunos_config (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      ano_letivo INT NOT NULL,
      enquadramento_legal ENUM('EDUCACAO_ESPECIAL_LBI', 'TRANSTORNO_FUNCIONAL_LEI_14254', 'ESTUDO_CASO_EM_AVALIACAO') NOT NULL DEFAULT 'ESTUDO_CASO_EM_AVALIACAO',
      subcategoria_transtorno VARCHAR(120) NULL,
      tipo_atendimento VARCHAR(100) DEFAULT 'Sala de Recursos Multifuncionais',
      turno_atendimento VARCHAR(50) DEFAULT 'Contraturno',
      dias_semana VARCHAR(100) NULL,
      horario_atendimento VARCHAR(50) NULL,
      status VARCHAR(50) DEFAULT 'ativo',
      professor_aee VARCHAR(150) NULL,
      necessidades_especificas TEXT NULL,
      tempo_adicional_prova_pct INT UNSIGNED NOT NULL DEFAULT 0,
      tempo_adicional_prova_minutos INT UNSIGNED NULL DEFAULT NULL,
      recursos_prova_json JSON NULL,
      autoriza_dispositivo_assistivo_lei_15100 TINYINT(1) NOT NULL DEFAULT 0,
      finalidade_dispositivo_lei_15100 VARCHAR(255) NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_aee_aluno_ano (aluno_id, escola_id, ano_letivo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  const colunasConfigHandoff06 = [
    {
      nome: "enquadramento_legal",
      ddl: "ENUM('EDUCACAO_ESPECIAL_LBI', 'TRANSTORNO_FUNCIONAL_LEI_14254', 'ESTUDO_CASO_EM_AVALIACAO') NOT NULL DEFAULT 'ESTUDO_CASO_EM_AVALIACAO' AFTER ano_letivo",
    },
    {
      nome: "subcategoria_transtorno",
      ddl: "VARCHAR(120) NULL AFTER enquadramento_legal",
    },
    {
      nome: "tempo_adicional_prova_pct",
      ddl: "INT UNSIGNED NOT NULL DEFAULT 0 AFTER necessidades_especificas",
    },
    {
      nome: "tempo_adicional_prova_minutos",
      ddl: "INT UNSIGNED NULL DEFAULT NULL AFTER tempo_adicional_prova_pct",
    },
    {
      nome: "recursos_prova_json",
      ddl: "JSON NULL AFTER tempo_adicional_prova_minutos",
    },
    {
      nome: "autoriza_dispositivo_assistivo_lei_15100",
      ddl: "TINYINT(1) NOT NULL DEFAULT 0 AFTER recursos_prova_json",
    },
    {
      nome: "finalidade_dispositivo_lei_15100",
      ddl: "VARCHAR(255) NULL AFTER autoriza_dispositivo_assistivo_lei_15100",
    },
  ];

  let acabouDeCriarEnquadramento = false;
  for (const col of colunasConfigHandoff06) {
    try {
      await db.query(`ALTER TABLE aee_alunos_config ADD COLUMN ${col.nome} ${col.ddl};`);
      if (col.nome === "enquadramento_legal") {
        acabouDeCriarEnquadramento = true;
      }
    } catch (e) {
      if (e?.code !== "ER_DUP_FIELDNAME") {
        console.warn(`[sala_recursos.migration] Aviso em aee_alunos_config.${col.nome}:`, e.message);
      }
    }
  }

  // Garante que o ENUM de enquadramento_legal possua exatamente os 3 valores canônicos
  try {
    await db.query(`
      ALTER TABLE aee_alunos_config
      MODIFY COLUMN enquadramento_legal ENUM(
        'EDUCACAO_ESPECIAL_LBI',
        'TRANSTORNO_FUNCIONAL_LEI_14254',
        'ESTUDO_CASO_EM_AVALIACAO'
      ) NOT NULL DEFAULT 'ESTUDO_CASO_EM_AVALIACAO';
    `);
  } catch (e) {
    console.warn("[sala_recursos.migration] Aviso ao ajustar ENUM enquadramento_legal:", e.message);
  }

  // Backfill inteligente apenas na 1ª criação da coluna para não distorcer Censo vs Lei 14.254
  if (acabouDeCriarEnquadramento) {
    try {
      // 1) Estudantes com laudo de TDAH / Dislexia / Discalculia (F90*, F81*, 6A05*, 6A03*) -> Lei 14.254/2021
      await db.query(`
        UPDATE aee_alunos_config cfg
        INNER JOIN aee_laudos al ON al.aluno_id = cfg.aluno_id AND al.escola_id = cfg.escola_id
        SET cfg.enquadramento_legal = 'TRANSTORNO_FUNCIONAL_LEI_14254'
        WHERE UPPER(TRIM(COALESCE(al.cid, ''))) REGEXP '^(F90|F81|6A05|6A03)'
      `);
      // 2) Estudantes com laudo de TEA / Deficiência / Altas Habilidades (F84*, F70-F79, G80*, H54*, H90*, Q90*, 6A02*, 6A00*) -> LBI / Censo
      await db.query(`
        UPDATE aee_alunos_config cfg
        INNER JOIN aee_laudos al ON al.aluno_id = cfg.aluno_id AND al.escola_id = cfg.escola_id
        SET cfg.enquadramento_legal = 'EDUCACAO_ESPECIAL_LBI'
        WHERE UPPER(TRIM(COALESCE(al.cid, ''))) REGEXP '^(F84|F7[0-9]|G8[0-3]|H5[34]|H9[01]|Q90|6A02|6A00)'
      `);
    } catch (e) {
      console.warn("[sala_recursos.migration] Aviso no backfill de enquadramento_legal:", e.message);
    }
  }

  // 2. aee_laudos
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_laudos (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      tipo_documento VARCHAR(100) DEFAULT 'Laudo Médico',
      titulo VARCHAR(255) NULL,
      cid VARCHAR(50) NULL,
      diagnostico TEXT NULL,
      medico_nome VARCHAR(150) NULL,
      medico_crm VARCHAR(50) NULL,
      medico_especialidade VARCHAR(100) NULL,
      data_laudo DATE NULL,
      data_validade DATE NULL,
      medicamentos TEXT NULL,
      acompanhamento_externo TEXT NULL,
      arquivo_url TEXT NULL,
      arquivo_path VARCHAR(500) NULL,
      arquivo_nome_original VARCHAR(255) NULL,
      arquivo_mime VARCHAR(100) NULL,
      arquivo_tamanho INT NULL,
      criptografado TINYINT(1) DEFAULT 1,
      observacoes TEXT NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  const colunasLaudos = [
    { nome: "tipo_documento", tipo: "VARCHAR(100) DEFAULT 'Laudo Médico'" },
    { nome: "titulo", tipo: "VARCHAR(255) NULL" },
    { nome: "arquivo_path", tipo: "VARCHAR(500) NULL" },
    { nome: "arquivo_nome_original", tipo: "VARCHAR(255) NULL" },
    { nome: "arquivo_mime", tipo: "VARCHAR(100) NULL" },
    { nome: "arquivo_tamanho", tipo: "INT NULL" },
    { nome: "criptografado", tipo: "TINYINT(1) DEFAULT 1" },
  ];
  for (const col of colunasLaudos) {
    try {
      await db.query(`ALTER TABLE aee_laudos ADD COLUMN ${col.nome} ${col.tipo};`);
    } catch (e) {
      if (e?.code !== "ER_DUP_FIELDNAME") {
        console.warn(`[sala_recursos.migration] Aviso em aee_laudos.${col.nome}:`, e.message);
      }
    }
  }

  // 2.1 aee_laudos_logs (Auditoria LGPD de Visualização e Download)
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_laudos_logs (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      laudo_id BIGINT UNSIGNED NULL,
      aluno_id BIGINT UNSIGNED NULL,
      usuario_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      acao VARCHAR(50) NOT NULL,
      detalhes TEXT NULL,
      ip VARCHAR(45) NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_laudo_log_escola (escola_id, aluno_id),
      INDEX idx_laudo_log_usuario (usuario_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 3. aee_adequacoes_curriculares
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_adequacoes_curriculares (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      ano_letivo INT NOT NULL,
      bimestre VARCHAR(30) NOT NULL,
      disciplina VARCHAR(100) NOT NULL,
      disciplina_id BIGINT UNSIGNED NULL,
      professor_regente VARCHAR(150) NULL,
      professor_aee VARCHAR(150) NULL,
      habilidades_prioritarias TEXT NULL,
      metodologias_estrategias TEXT NULL,
      recursos_didaticos TEXT NULL,
      avaliacao_adaptada TEXT NULL,
      parecer_conclusivo TEXT NULL,
      status VARCHAR(50) DEFAULT 'concluido',
      criado_por BIGINT UNSIGNED NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 4. aee_pdi (PAEE / PDI — Decreto nº 12.686/2025 e Portaria MEC nº 421/2026)
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_pdi (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      ano_letivo INT NOT NULL,
      estudo_caso_pedagogico TEXT NULL,
      barreiras_identificadas TEXT NULL,
      diagnostico_pedagogico TEXT NULL,
      objetivos_gerais TEXT NULL,
      cronograma_atendimento TEXT NULL,
      acoes_escola TEXT NULL,
      acoes_familia TEXT NULL,
      recursos_acessibilidade TEXT NULL,
      tempo_adicional_prova_pct INT UNSIGNED NOT NULL DEFAULT 0,
      recursos_prova_json JSON NULL,
      autoriza_dispositivo_assistivo_lei_15100 TINYINT(1) NOT NULL DEFAULT 0,
      finalidade_dispositivo_lei_15100 VARCHAR(255) NULL,
      status VARCHAR(50) DEFAULT 'ativo',
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_aee_pdi_aluno_ano (aluno_id, escola_id, ano_letivo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  const colunasPdiHandoff06 = [
    { nome: "estudo_caso_pedagogico", ddl: "TEXT NULL AFTER ano_letivo" },
    { nome: "barreiras_identificadas", ddl: "TEXT NULL AFTER estudo_caso_pedagogico" },
    { nome: "tempo_adicional_prova_pct", ddl: "INT UNSIGNED NOT NULL DEFAULT 0 AFTER recursos_acessibilidade" },
    { nome: "recursos_prova_json", ddl: "JSON NULL AFTER tempo_adicional_prova_pct" },
    { nome: "autoriza_dispositivo_assistivo_lei_15100", ddl: "TINYINT(1) NOT NULL DEFAULT 0 AFTER recursos_prova_json" },
    { nome: "finalidade_dispositivo_lei_15100", ddl: "VARCHAR(255) NULL AFTER autoriza_dispositivo_assistivo_lei_15100" },
  ];
  for (const col of colunasPdiHandoff06) {
    try {
      await db.query(`ALTER TABLE aee_pdi ADD COLUMN ${col.nome} ${col.ddl};`);
    } catch (e) {
      if (e?.code !== "ER_DUP_FIELDNAME") {
        console.warn(`[sala_recursos.migration] Aviso em aee_pdi.${col.nome}:`, e.message);
      }
    }
  }

  // 5. aee_atendimentos (Diário de Sessões)
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_atendimentos (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      data_atendimento DATE NOT NULL,
      horario_inicio VARCHAR(10) NULL,
      horario_fim VARCHAR(10) NULL,
      presenca TINYINT(1) DEFAULT 1,
      tipo_sessao VARCHAR(50) DEFAULT 'Individual',
      atividades_realizadas TEXT NULL,
      evolucao_observacoes TEXT NULL,
      registrado_por VARCHAR(150) NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 6. aee_pareceres
  await db.query(`
    CREATE TABLE IF NOT EXISTS aee_pareceres (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      aluno_id BIGINT UNSIGNED NOT NULL,
      escola_id BIGINT UNSIGNED NOT NULL,
      ano_letivo INT NOT NULL,
      periodo VARCHAR(50) NOT NULL,
      desenvolvimento_cognitivo TEXT NULL,
      desenvolvimento_socioemocional TEXT NULL,
      desenvolvimento_motor_comunicacao TEXT NULL,
      conclusoes_encaminhamentos TEXT NULL,
      responsavel_elaboracao VARCHAR(150) NULL,
      criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Índices para otimização
  try {
    await db.query(`CREATE INDEX idx_aee_adeq_busca ON aee_adequacoes_curriculares (escola_id, aluno_id, ano_letivo, bimestre);`);
  } catch (e) {
    if (e?.code !== "ER_DUP_KEYNAME") {
      console.warn("[sala_recursos.migration] Aviso idx_aee_adeq_busca:", e.message);
    }
  }

  try {
    await db.query(`CREATE INDEX idx_aee_atend_data ON aee_atendimentos (escola_id, aluno_id, data_atendimento DESC);`);
  } catch (e) {
    if (e?.code !== "ER_DUP_KEYNAME") {
      console.warn("[sala_recursos.migration] Aviso idx_aee_atend_data:", e.message);
    }
  }

  try {
    await db.query(`CREATE INDEX idx_aee_cfg_lei15100 ON aee_alunos_config (escola_id, aluno_id, autoriza_dispositivo_assistivo_lei_15100);`);
  } catch (e) {
    if (e?.code !== "ER_DUP_KEYNAME") {
      console.warn("[sala_recursos.migration] Aviso idx_aee_cfg_lei15100:", e.message);
    }
  }
}

// Execução direta via CLI (`node run_migration_sala_recursos.mjs`)
const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].replace(/\\/g, "/").endsWith("run_migration_sala_recursos.mjs");

if (isDirectRun) {
  console.log("[SALA DE RECURSOS] Executando migração idempotente Handoff #06...");
  runSalaRecursosMigrations(pool)
    .then(() => {
      console.log("[SALA DE RECURSOS] Migração concluída com sucesso! ✅");
      process.exit(0);
    })
    .catch((err) => {
      console.error("[SALA DE RECURSOS] Falha na migração:", err);
      process.exit(1);
    });
}
