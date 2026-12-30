// routes/governanca.js
// =========================================================================
// GOVERNANÇA — Configurações da escola gerenciadas pelo Diretor/Vice-Diretor
// Tabela `configuracoes_escola` (chave-valor por escola, com categorias)
// SINCRONIA: só mostra itens que existem no template CEO
// =========================================================================
import express from "express";
import bcrypt from "bcryptjs";
import {
  ETAPAS_POLITICA_CANONICAS,
  REGIMES_TEMPORAIS_VALIDOS,
  FORMULAS_CALCULO_VALIDAS,
  REGIMES_PROGRESSAO_VALIDOS,
  ensurePoliticaAvaliativaSchema,
  listarPoliticasAvaliativasEscola,
  resolverPoliticaAvaliativaTurma,
  obterQuantidadePeriodosPadrao,
} from "../utils/politicaAvaliativaService.js";

const router = express.Router();

// ── Helper: garante que as tabelas de governança existem ──
async function ensureTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS configuracoes_escola (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      escola_id   INT NOT NULL,
      categoria   VARCHAR(80) NOT NULL DEFAULT 'geral',
      chave       VARCHAR(120) NOT NULL,
      valor       VARCHAR(500) NOT NULL DEFAULT '0',
      descricao   VARCHAR(300) DEFAULT NULL,
      tipo        ENUM('boolean','select','text') NOT NULL DEFAULT 'boolean',
      opcoes_json JSON DEFAULT NULL,
      ordem       INT NOT NULL DEFAULT 0,
      ativo       TINYINT(1) NOT NULL DEFAULT 1,
      criado_em   DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_escola_chave (escola_id, chave),
      KEY idx_escola_cat (escola_id, categoria)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function ensurePedagogicoTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS governanca_pedagogico_ciclos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      chave VARCHAR(120) NOT NULL DEFAULT 'pedagogico.liberar_fotos_conselho',
      diretor_usuario_id INT NOT NULL,
      diretor_nome VARCHAR(200) NOT NULL,
      diretor_cpf VARCHAR(20) NOT NULL,
      data_inicio DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      data_fim DATETIME DEFAULT NULL,
      ip_inicio VARCHAR(45) DEFAULT NULL,
      ip_fim VARCHAR(45) DEFAULT NULL,
      status ENUM('ativo', 'encerrado') NOT NULL DEFAULT 'ativo',
      KEY idx_escola_chave (escola_id, chave)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS governanca_auditoria_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      usuario_id INT NOT NULL,
      nome_usuario VARCHAR(200) DEFAULT NULL,
      cpf_usuario VARCHAR(20) DEFAULT NULL,
      acao VARCHAR(100) NOT NULL,
      detalhe TEXT DEFAULT NULL,
      ip_origem VARCHAR(45) DEFAULT NULL,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      KEY idx_escola_auditoria (escola_id, criado_em)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

async function ensureAnoLetivoTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS governanca_ano_letivo_periodos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      ano_letivo INT NOT NULL,
      tipo ENUM('bimestre', 'trimestre', 'semestre', 'anual', 'etapa_customizada') NOT NULL,
      numero TINYINT NOT NULL,
      rotulo VARCHAR(80) DEFAULT NULL,
      peso DECIMAL(5,2) NOT NULL DEFAULT 1.00,
      data_inicio DATE NOT NULL,
      data_fim DATE NOT NULL,
      atualizado_por_id INT DEFAULT NULL,
      atualizado_por_nome VARCHAR(200) DEFAULT NULL,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_escola_ano_tipo_num (escola_id, ano_letivo, tipo, numero),
      KEY idx_escola_ano (escola_id, ano_letivo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS governanca_ano_letivo_excecoes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      ano_letivo INT NOT NULL,
      tipo ENUM('bimestre', 'trimestre', 'semestre', 'anual', 'etapa_customizada') NOT NULL,
      numero TINYINT NOT NULL,
      data DATE NOT NULL,
      status_letivo TINYINT(1) NOT NULL COMMENT '1 = Sábado tornado letivo, 0 = Dia útil tornado não-letivo',
      motivo VARCHAR(500) NOT NULL,
      usuario_id INT DEFAULT NULL,
      usuario_nome VARCHAR(200) DEFAULT NULL,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_periodo_data (escola_id, ano_letivo, tipo, numero, data),
      KEY idx_escola_periodo (escola_id, ano_letivo, tipo, numero)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS governanca_ano_letivo_horarios (
      id INT AUTO_INCREMENT PRIMARY KEY,
      escola_id INT NOT NULL,
      ano_letivo INT NOT NULL,
      turno VARCHAR(30) NOT NULL COMMENT 'matutino, vespertino, noturno, integral',
      quantidade_aulas TINYINT NOT NULL DEFAULT 6,
      aulas_json JSON NOT NULL COMMENT 'Array de { numero, inicio, fim }',
      atualizado_por_id INT DEFAULT NULL,
      atualizado_por_nome VARCHAR(200) DEFAULT NULL,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      atualizado_em DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_escola_ano_turno (escola_id, ano_letivo, turno),
      KEY idx_escola_ano_horario (escola_id, ano_letivo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await ensurePoliticaAvaliativaSchema(db);
}

async function ensureAnoLetivoConfigs(db, escolaId) {
  try {
    await db.query(
      `UPDATE configuracoes_escola SET categoria = 'ano_letivo' WHERE escola_id = ? AND LOWER(categoria) IN ('ano_letivo', 'ano letivo')`,
      [Number(escolaId)]
    );
  } catch {}

  const configs = [
    { chave: "ano_letivo.organizacao_bimestral", valorPadrao: "1", desc: "Gestão de Calendário e Dias Letivos por Bimestres (1º ao 4º Bimestre)", ordem: 10 },
    { chave: "ano_letivo.organizacao_trimestral", valorPadrao: "0", desc: "Gestão de Calendário e Dias Letivos por Trimestres (1º ao 3º Trimestre)", ordem: 11 },
    { chave: "ano_letivo.organizacao_semestral", valorPadrao: "1", desc: "Gestão de Calendário e Dias Letivos por Semestres (1º e 2º Semestre)", ordem: 12 },
    { chave: "ano_letivo.horario_aulas", valorPadrao: "1", desc: "Gestão do Horário das Aulas por Turno (Matutino, Vespertino, Noturno e Integral)", ordem: 13 },
  ];
  for (const c of configs) {
    try {
      await db.query(
        `INSERT IGNORE INTO configuracoes_escola 
         (escola_id, categoria, chave, valor, descricao, tipo, ordem, ativo) 
         VALUES (?, 'ano_letivo', ?, ?, ?, 'boolean', ?, 1)`,
        [Number(escolaId), c.chave, c.valorPadrao, c.desc, c.ordem]
      );
    } catch {}
  }
}

// ── Sync completo: CEO template → configuracoes_escola ──
// 1) Insere novos itens do CEO que ainda não existem na escola
// 2) Remove itens órfãos (que foram excluídos pelo CEO)
// 3) Atualiza descrição/tipo/opcoes dos itens existentes (CEO é master)
// Valores (configurados pelo diretor) NUNCA são sobrescritos.
async function syncFromCeoTemplate(db, escolaId) {
  try {
    // Verifica se tabelas CEO existem
    const [tableCheck] = await db.query("SHOW TABLES LIKE 'governanca_itens'");
    if (!tableCheck.length) return;

    // ── Ler template CEO ──
    const [ceoItens] = await db.query(`
      SELECT i.chave, i.descricao, i.tipo, i.opcoes_json, i.valor_padrao, i.ordem,
             c.nome AS categoria
      FROM governanca_itens i
      JOIN governanca_categorias c ON c.id = i.categoria_id
      WHERE i.ativo = 1 AND c.ativo = 1
      ORDER BY c.ordem ASC, i.ordem ASC
    `);

    const CHAVES_PROTEGIDAS_APP = [
      "boletim.app.liberar_1bimestre",
      "boletim.app.liberar_2bimestre",
      "boletim.app.liberar_3bimestre",
      "boletim.app.liberar_4bimestre",
      "boletim.app.liberar_1trimestre",
      "boletim.app.liberar_2trimestre",
      "boletim.app.liberar_3trimestre",
      "pedagogico.liberar_fotos_conselho",
      "ano_letivo.organizacao_bimestral",
      "ano_letivo.organizacao_trimestral",
      "ano_letivo.organizacao_semestral",
      "ano_letivo.horario_aulas",
    ];

    // Se CEO não tem itens, limpar tudo da escola (exceto chaves protegidas)
    if (!ceoItens.length) {
      const pHolders = CHAVES_PROTEGIDAS_APP.map(() => "?").join(",");
      await db.query(
        `DELETE FROM configuracoes_escola WHERE escola_id = ? AND chave NOT IN (${pHolders})`,
        [Number(escolaId), ...CHAVES_PROTEGIDAS_APP]
      );
      return;
    }

    // ── 1) Inserir novos itens que não existem na escola ──
    for (const item of ceoItens) {
      try {
        await db.query(
          `INSERT IGNORE INTO configuracoes_escola 
           (escola_id, categoria, chave, valor, descricao, tipo, opcoes_json, ordem) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            Number(escolaId),
            item.categoria,
            item.chave,
            item.valor_padrao || "0",
            item.descricao,
            item.tipo,
            item.opcoes_json,
            item.ordem,
          ]
        );
      } catch {
        // ignora duplicatas
      }
    }

    // ── 2) Remover itens órfãos (excluídos pelo CEO) ──
    const chavesValidas = [...new Set([...ceoItens.map(i => i.chave), ...CHAVES_PROTEGIDAS_APP])];
    const placeholders = chavesValidas.map(() => "?").join(",");
    await db.query(
      `DELETE FROM configuracoes_escola 
       WHERE escola_id = ? AND chave NOT IN (${placeholders})`,
      [Number(escolaId), ...chavesValidas]
    );

    // ── 3) Atualizar metadados (descrição, tipo, opções, categoria, ordem) ──
    // O CEO é master dos metadados; o diretor só controla o VALOR
    for (const item of ceoItens) {
      await db.query(
        `UPDATE configuracoes_escola 
         SET descricao = ?, tipo = ?, opcoes_json = ?, categoria = ?, ordem = ?
         WHERE escola_id = ? AND chave = ?`,
        [
          item.descricao,
          item.tipo,
          item.opcoes_json,
          item.categoria,
          item.ordem,
          Number(escolaId),
          item.chave,
        ]
      );
    }
  } catch (err) {
    console.warn("[GOVERNANCA] Sync CEO template:", err?.message || err);
  }
}

// ── Garantir chaves de liberação da categoria PEDAGÓGICO ──
async function ensurePedagogicoConfigs(db, escolaId) {
  try {
    await db.query(
      `UPDATE configuracoes_escola SET categoria = 'pedagogico' WHERE escola_id = ? AND LOWER(categoria) = 'pedagogico'`,
      [Number(escolaId)]
    );
  } catch {}

  const configs = [
    { chave: "pedagogico.liberar_fotos_conselho", desc: "Liberar fotos dos estudantes no Conselho de Classe (Uso Interno)", ordem: 200 },
  ];
  for (const c of configs) {
    try {
      await db.query(
        `INSERT IGNORE INTO configuracoes_escola 
         (escola_id, categoria, chave, valor, descricao, tipo, ordem, ativo) 
         VALUES (?, 'pedagogico', ?, '0', ?, 'boolean', ?, 1)`,
        [Number(escolaId), c.chave, c.desc, c.ordem]
      );
    } catch {}
  }
}

// ── Garantir chaves de liberação do boletim no App por bimestre ──
async function ensureBoletimAppConfigs(db, escolaId) {
  try {
    // Normaliza nome da categoria de boletim para ser sempre minusculo
    await db.query(
      `UPDATE configuracoes_escola SET categoria = 'boletim' WHERE escola_id = ? AND LOWER(categoria) = 'boletim'`,
      [Number(escolaId)]
    );
  } catch {
    // ignora se der erro
  }

  const configs = [
    { chave: "boletim.app.liberar_1bimestre", desc: "Liberar notas do 1º Bimestre no App EDUCA MOBILE", ordem: 100 },
    { chave: "boletim.app.liberar_2bimestre", desc: "Liberar notas do 2º Bimestre no App EDUCA MOBILE", ordem: 101 },
    { chave: "boletim.app.liberar_3bimestre", desc: "Liberar notas do 3º Bimestre no App EDUCA MOBILE", ordem: 102 },
    { chave: "boletim.app.liberar_4bimestre", desc: "Liberar notas do 4º Bimestre no App EDUCA MOBILE", ordem: 103 },
  ];
  for (const c of configs) {
    try {
      await db.query(
        `INSERT IGNORE INTO configuracoes_escola 
         (escola_id, categoria, chave, valor, descricao, tipo, ordem, ativo) 
         VALUES (?, 'boletim', ?, '1', ?, 'boolean', ?, 1)`,
        [Number(escolaId), c.chave, c.desc, c.ordem]
      );
    } catch {
      // ignora duplicatas
    }
  }
}

// ── Guard: perfil deve ser diretor ou vice_diretor ──
function guardDiretor(req, res, next) {
  const perfil = String(req.headers["x-perfil"] || "").toLowerCase().trim();
  if (perfil === "diretor" || perfil === "vice_diretor" || perfil === "coordenador_pedagogico") {
    return next();
  }
  return res.status(403).json({
    ok: false,
    message: "Acesso restrito a Diretor e Vice-Diretor.",
  });
}

// ── OPTIONS: responde preflight explicitamente para todas as rotas deste router ──
router.options("/{*any}", (req, res) => res.status(204).end());
router.options("/", (req, res) => res.status(204).end());

// ═══════════════════════════════════════════════════════════════
// ENDPOINTS
// ═══════════════════════════════════════════════════════════════

// ── GET /api/governanca/boletim-app-config?escola_id=X ────────────
// Retorna governança de liberação de notas por bimestre no App.
// Sobrescreve com '1' caso a data atual >= data_limite_ceo do bimestre.
// ─────────────────────────────────────────────────────────────────
router.get("/boletim-app-config", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id);
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    await ensureTable(db);
    await ensureBoletimAppConfigs(db, escolaId);

    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND chave LIKE 'boletim.app.liberar_%'`,
      [escolaId]
    );

    const configDiretor = {
      "boletim.app.liberar_1bimestre": "1",
      "boletim.app.liberar_2bimestre": "1",
      "boletim.app.liberar_3bimestre": "1",
      "boletim.app.liberar_4bimestre": "1",
    };

    for (const row of rows) {
      configDiretor[row.chave] = row.valor;
    }

    let datas_limite_ceo = { "1": null, "2": null, "3": null, "4": null };
    try {
      const [tableCheck] = await db.query("SHOW TABLES LIKE 'governanca_ceo_boletim_datas'");
      if (tableCheck.length > 0) {
        const [datasRows] = await db.query(
          `SELECT bimestre, DATE_FORMAT(data_limite, '%Y-%m-%d') AS data_limite
           FROM governanca_ceo_boletim_datas`
        );
        for (const dr of datasRows) {
          if (dr.data_limite) datas_limite_ceo[String(dr.bimestre)] = dr.data_limite;
        }
      }
    } catch (e) {
      console.warn("[GOVERNANCA] erro ao buscar datas limite CEO:", e?.message);
    }

    const hojeStr = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const configFinal = { ...configDiretor };

    for (let bim = 1; bim <= 4; bim++) {
      const dLim = datas_limite_ceo[String(bim)];
      if (dLim && hojeStr >= dLim) {
        configFinal[`boletim.app.liberar_${bim}bimestre`] = "1";
      }
    }

    return res.json({
      ok: true,
      config: configFinal,
      config_diretor: configDiretor,
      datas_limite_ceo,
    });
  } catch (err) {
    console.error("[GOVERNANCA][BOLETIM-APP-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar governança do app." });
  }
});

// ── GET /api/governanca/boletim-config?escola_id=X ──────────────
// Leitura RÁPIDA das flags de boletim (sem sync, sem ensure).
// O sync completo roda só quando o diretor acessa Governança.
// Se a escola não tiver configs ainda, retorna defaults seguros.
// ─────────────────────────────────────────────────────────────────
const BOLETIM_DEFAULTS = {
  "boletim.exibir_ano_anterior": "0",
  "boletim.exibir_media_rodape": "1",
  "boletim.exibir_faltas": "1",
  "boletim.exibir_ranking": "1",
  "boletim.exibir_media_turma": "0",
  "boletim.app.liberar_1bimestre": "1",
  "boletim.app.liberar_2bimestre": "1",
  "boletim.app.liberar_3bimestre": "1",
  "boletim.app.liberar_4bimestre": "1",
};

router.get(["/boletim-config", "/boletim-app-config"], async (req, res) => {
  const db = req.db;
  const escolaId = Number(
    req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]
  );
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND (chave LIKE 'boletim.%' OR chave LIKE 'boletim.app.%')`,
      [escolaId]
    );

    // Começa com defaults, sobrescreve com valores do DB
    const config = { ...BOLETIM_DEFAULTS };
    for (const row of rows) {
      config[row.chave] = row.valor;
    }

    // Aplica a regra do CEO se a data limite foi atingida
    try {
      const [datasRows] = await db.query(
        `SELECT bimestre, DATE_FORMAT(data_limite, '%Y-%m-%d') AS data_limite
         FROM governanca_ceo_boletim_datas`
      );
      const hojeStr = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
      for (const dr of datasRows) {
        if (dr.data_limite && hojeStr >= dr.data_limite) {
          config[`boletim.app.liberar_${dr.bimestre}bimestre`] = "1";
        }
      }
    } catch {
      // ignora se a tabela não existir
    }

    return res.json({ ok: true, config });
  } catch (err) {
    // Se tabela não existir, retorna defaults sem erro
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({ ok: true, config: { ...BOLETIM_DEFAULTS } });
    }
    console.error("[GOVERNANCA][BOLETIM-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar config do boletim." });
  }
});

// ── GET /api/governanca/avaliacao-config?escola_id=X ─────────────
// Leitura rápida das flags de avaliação (sem sync).
// ─────────────────────────────────────────────────────────────────
const AVALIACAO_DEFAULTS = {
  "escola.avaliacao_padrao_bimestral": "0",
  "nota.avaliacao_padrao.bimestral": "0",
  "coordenador.acessa_gabarito": "0",
  "supervisor.acessa_gabarito": "0",
  "escola.permitir_boletim_manual": "0",
  "escola.avaliacao_padrao_bimestral.excecoes": "[]",
};

router.get("/avaliacao-config", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id);
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND (
         chave LIKE 'escola.avaliacao%'
         OR chave LIKE 'nota.avaliacao%'
         OR chave LIKE 'coordenador.acessa%'
         OR chave LIKE 'supervisor.acessa%'
         OR chave = 'escola.permitir_boletim_manual'
       )`,
      [escolaId]
    );

    const config = { ...AVALIACAO_DEFAULTS };
    for (const row of rows) {
      config[row.chave] = row.valor;
    }

    // Resolve exception IDs → names para o frontend poder comparar por nome de disciplina
    // sem precisar de chamada extra ou lógica de IDs
    let excecoes_nomes = [];
    const adotaBimestral = config["escola.avaliacao_padrao_bimestral"] === "1";
    if (adotaBimestral) {
      try {
        const excIds = JSON.parse(config["escola.avaliacao_padrao_bimestral.excecoes"] || "[]");
        if (Array.isArray(excIds) && excIds.length > 0) {
          const [disciplinasExc] = await db.query(
            `SELECT nome FROM disciplinas WHERE escola_id = ? AND id IN (?)`,
            [escolaId, excIds]
          );
          excecoes_nomes = disciplinasExc.map(d => String(d.nome).trim().toLowerCase());
        }
      } catch (e) {
        console.warn("[GOVERNANCA][AVALIACAO-CONFIG] Erro ao resolver nomes de exceções:", e.message);
      }
    }

    return res.json({ ok: true, config, excecoes_nomes });
  } catch (err) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({ ok: true, config: { ...AVALIACAO_DEFAULTS }, excecoes_nomes: [] });
    }
    console.error("[GOVERNANCA][AVALIACAO-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar config de avaliação." });
  }
});

// ── GET /api/governanca/secretaria-config?escola_id=X ────────────
// Leitura rápida das flags da categoria Secretaria (sem sync).
// Acessível por qualquer perfil autenticado da escola (ex.: Secretaria).
// ─────────────────────────────────────────────────────────────────
const SECRETARIA_DEFAULTS = {
  "secretaria.importa_alunos": "1",
  "secretaria.edita_notas": "0",
};

router.get("/secretaria-config", async (req, res) => {
  const db = req.db;
  const escolaId = Number(
    req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]
  );
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND chave LIKE 'secretaria.%'`,
      [escolaId]
    );

    const config = { ...SECRETARIA_DEFAULTS };
    for (const row of rows) {
      config[row.chave] = String(row.valor);
    }

    const editaNotas =
      config["secretaria.edita_notas"] === "1" ||
      config["secretaria.edita_notas"] === "true";
    const importaAlunos =
      config["secretaria.importa_alunos"] !== "0" &&
      config["secretaria.importa_alunos"] !== "false";

    return res.json({
      ok: true,
      config,
      edita_notas: editaNotas,
      importa_alunos: importaAlunos,
    });
  } catch (err) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({
        ok: true,
        config: { ...SECRETARIA_DEFAULTS },
        edita_notas: false,
        importa_alunos: true,
      });
    }
    console.error("[GOVERNANCA][SECRETARIA-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar config da secretaria." });
  }
});

// ── GET /api/governanca/conteudo-modo?escola_id=X ─────────────────
// Retorna o modo ativo de governança de conteúdos programáticos.
// Modos:
//   "coordenacao_decide"    → Só direção/coordenação cria (padrão)
//   "professor_aprovacao"   → Professor cria e envia para aprovação
//   "professor_autonomo"    → Professor cria com publicação direta
// ──────────────────────────────────────────────────────────────────
router.get("/conteudo-modo", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id);
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  const CHAVES = [
    "coordenacao_decide_conteudo",
    "professor_decide_conteudo",
    "coordenacao_aprova_conteudo",
  ];

  const DEFAULTS = {
    coordenacao_decide_conteudo: "1",
    professor_decide_conteudo:   "0",
    coordenacao_aprova_conteudo: "0",
  };

  try {
    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND chave IN (?, ?, ?)`,
      [escolaId, ...CHAVES]
    );

    const cfg = { ...DEFAULTS };
    for (const row of rows) cfg[row.chave] = row.valor;

    const isOn = (k) => cfg[k] === "1" || cfg[k] === "true";

    // Determina modo ativo (prioridade: professor_autonomo > professor_aprovacao > coordenacao_decide)
    let modo = "coordenacao_decide";
    if (isOn("professor_decide_conteudo"))   modo = "professor_aprovacao";
    if (isOn("coordenacao_aprova_conteudo")) modo = "professor_autonomo";

    return res.json({ ok: true, modo, config: cfg });
  } catch (err) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({ ok: true, modo: "coordenacao_decide", config: { ...DEFAULTS } });
    }
    console.error("[GOVERNANCA][CONTEUDO-MODO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar modo de conteúdo." });
  }
});


// ── GET /api/governanca/plano-modo?escola_id=X ─────────────────
// Retorna o modo ativo de governança de Planos de Avaliação (PAP).
// Modos:
//   "coordenacao_decide"    → Só direção/coordenação cria
//   "professor_aprovacao"   → Professor cria e envia para aprovação
//   "professor_autonomo"    → Professor cria com aprovação/publicação automática
// ──────────────────────────────────────────────────────────────────
router.get("/plano-modo", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id);
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  const CHAVES = [
    "direcao_decide",
    "coordenador_decide",
    "professor_decide",
  ];

  const DEFAULTS = {
    direcao_decide:     "0",
    coordenador_decide: "1", // Padrão: Professor cria e coordenação aprova
    professor_decide:   "0",
  };

  try {
    const [rows] = await db.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND chave IN (?, ?, ?)`,
      [escolaId, ...CHAVES]
    );

    const cfg = { ...DEFAULTS };
    for (const row of rows) cfg[row.chave] = row.valor;

    const isOn = (k) => cfg[k] === "1" || cfg[k] === "true";

    // Determina modo ativo (prioridade: professor_autonomo > professor_aprovacao > coordenacao_decide)
    let modo = "coordenacao_decide"; // se nada for true ou se direcao_decide for true
    if (isOn("coordenador_decide")) modo = "professor_aprovacao";
    if (isOn("professor_decide"))   modo = "professor_autonomo";

    return res.json({ ok: true, modo, config: cfg });
  } catch (err) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({ ok: true, modo: "professor_aprovacao", config: { ...DEFAULTS } });
    }
    console.error("[GOVERNANCA][PLANO-MODO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar modo de plano de avaliação." });
  }
});

// ── GET /api/governanca/pedagogico-config?escola_id=X ─────────────────────
// Retorna a flag 'pedagogico.liberar_fotos_conselho' e o histórico de ciclos
// ──────────────────────────────────────────────────────────────────────────
router.get("/pedagogico-config", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    await ensureTable(db);
    await ensurePedagogicoTables(db);
    await ensurePedagogicoConfigs(db, escolaId);

    const [[row]] = await db.query(
      `SELECT valor FROM configuracoes_escola
       WHERE escola_id = ? AND chave = 'pedagogico.liberar_fotos_conselho' LIMIT 1`,
      [escolaId]
    );

    const [historicoCiclos] = await db.query(
      `SELECT id, diretor_nome, diretor_cpf,
              DATE_FORMAT(data_inicio, '%d/%m/%Y %H:%i:%s') AS data_inicio_fmt,
              DATE_FORMAT(data_fim, '%d/%m/%Y %H:%i:%s') AS data_fim_fmt,
              status
       FROM governanca_pedagogico_ciclos
       WHERE escola_id = ? AND chave = 'pedagogico.liberar_fotos_conselho'
       ORDER BY id DESC LIMIT 10`,
      [escolaId]
    );

    const valor = row?.valor || "0";
    return res.json({
      ok: true,
      liberar_fotos_conselho: valor === "1",
      valor,
      historicoCiclos,
    });
  } catch (err) {
    console.error("[GOVERNANCA][PEDAGOGICO-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar config pedagógica." });
  }
});

// ── POST /api/governanca/autenticar-liberacao-fotos ─────────────────────
// Autentica CPF + Senha do Diretor logado para alternar liberação de fotos
// no Conselho de Classe (Uso Interno). Registra ciclo + log de auditoria.
// ──────────────────────────────────────────────────────────────────────────
router.post("/autenticar-liberacao-fotos", guardDiretor, async (req, res) => {
  const db = req.db;
  const { escola_id, cpf, senha, acao } = req.body;
  const escolaId = Number(escola_id || req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }
  if (!cpf || !senha) {
    return res.status(400).json({ ok: false, message: "CPF e Senha são obrigatórios." });
  }

  try {
    await ensureTable(db);
    await ensurePedagogicoTables(db);
    await ensurePedagogicoConfigs(db, escolaId);

    // Identifica o diretor pelo token/sessão ou busca no BD
    const userId = Number(req.user?.id || req.user?.usuario_id || req.headers["x-user-id"]);
    const userEmail = req.user?.email || req.headers["x-user-email"];

    let userRow = null;

    if (userId) {
      const [[u]] = await db.query(
        "SELECT id, nome, cpf, senha FROM usuarios WHERE id = ? LIMIT 1",
        [userId]
      );
      userRow = u;
    }

    if (!userRow && userEmail) {
      const [[u]] = await db.query(
        "SELECT id, nome, cpf, senha FROM usuarios WHERE email = ? LIMIT 1",
        [userEmail]
      );
      userRow = u;
    }

    if (!userRow) {
      // Busca pelo CPF informado
      const cleanCpfInput = String(cpf).replace(/\D/g, "");
      const [uRows] = await db.query(
        "SELECT id, nome, cpf, senha FROM usuarios WHERE REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', '') = ? LIMIT 1",
        [cleanCpfInput]
      );
      if (uRows.length > 0) userRow = uRows[0];
    }

    if (!userRow) {
      return res.status(404).json({ ok: false, message: "Usuário do Diretor não encontrado." });
    }

    // Valida se o CPF digitado confere com o cadastrado
    const cpfDigitadoClean = String(cpf).replace(/\D/g, "");
    const cpfCadastradoClean = String(userRow.cpf || "").replace(/\D/g, "");

    if (cpfCadastradoClean && cpfDigitadoClean !== cpfCadastradoClean) {
      return res.status(400).json({ ok: false, message: "O CPF digitado não confere com o CPF do Diretor autenticado." });
    }

    // Valida a senha usando bcrypt
    const senhaValida = await bcrypt.compare(senha, userRow.senha);
    if (!senhaValida) {
      return res.status(400).json({ ok: false, message: "Senha incorreta. Confirmação não autorizada." });
    }

    const rawIp = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "127.0.0.1";
    const ipOrigem = String(rawIp).split(",")[0].trim().slice(0, 45);
    const novoValor = acao === "ativar" ? "1" : "0";

    // 1) Atualiza a flag na governança
    await db.query(
      `INSERT INTO configuracoes_escola (escola_id, categoria, chave, valor, descricao, tipo, ordem, ativo)
       VALUES (?, 'pedagogico', 'pedagogico.liberar_fotos_conselho', ?, 'Liberar fotos dos estudantes no Conselho de Classe (Uso Interno)', 'boolean', 200, 1)
       ON DUPLICATE KEY UPDATE valor = VALUES(valor)`,
      [escolaId, novoValor]
    );

    // 2) Gerencia o ciclo de rastreabilidade
    if (novoValor === "1") {
      // Encerra ciclo ativo anterior se houver (para sanidade)
      await db.query(
        `UPDATE governanca_pedagogico_ciclos
         SET data_fim = NOW(), status = 'encerrado', ip_fim = ?
         WHERE escola_id = ? AND chave = 'pedagogico.liberar_fotos_conselho' AND status = 'ativo'`,
        [ipOrigem, escolaId]
      );

      // Inicia novo ciclo de liberação
      await db.query(
        `INSERT INTO governanca_pedagogico_ciclos
         (escola_id, chave, diretor_usuario_id, diretor_nome, diretor_cpf, data_inicio, ip_inicio, status)
         VALUES (?, 'pedagogico.liberar_fotos_conselho', ?, ?, ?, NOW(), ?, 'ativo')`,
        [escolaId, userRow.id, userRow.nome, userRow.cpf || cpf, ipOrigem]
      );

      // Log de auditoria
      await db.query(
        `INSERT INTO governanca_auditoria_logs
         (escola_id, usuario_id, nome_usuario, cpf_usuario, acao, detalhe, ip_origem)
         VALUES (?, ?, ?, ?, 'PEDAGOGICO_LIBERAR_FOTOS', 'Diretor autorizou o uso de imagens dos estudantes no Conselho de Classe', ?)`,
        [escolaId, userRow.id, userRow.nome, userRow.cpf || cpf, ipOrigem]
      );
    } else {
      // Desativação: encerra ciclo ativo
      await db.query(
        `UPDATE governanca_pedagogico_ciclos
         SET data_fim = NOW(), status = 'encerrado', ip_fim = ?
         WHERE escola_id = ? AND chave = 'pedagogico.liberar_fotos_conselho' AND status = 'ativo'`,
        [ipOrigem, escolaId]
      );

      // Log de auditoria
      await db.query(
        `INSERT INTO governanca_auditoria_logs
         (escola_id, usuario_id, nome_usuario, cpf_usuario, acao, detalhe, ip_origem)
         VALUES (?, ?, ?, ?, 'PEDAGOGICO_BLOQUEAR_FOTOS', 'Diretor revogou a autorização de imagens no Conselho de Classe', ?)`,
        [escolaId, userRow.id, userRow.nome, userRow.cpf || cpf, ipOrigem]
      );
    }

    // Busca o histórico de ciclos atualizado
    const [historicoCiclos] = await db.query(
      `SELECT id, diretor_nome, diretor_cpf,
              DATE_FORMAT(data_inicio, '%d/%m/%Y %H:%i:%s') AS data_inicio_fmt,
              DATE_FORMAT(data_fim, '%d/%m/%Y %H:%i:%s') AS data_fim_fmt,
              status
       FROM governanca_pedagogico_ciclos
       WHERE escola_id = ? AND chave = 'pedagogico.liberar_fotos_conselho'
       ORDER BY id DESC LIMIT 10`,
      [escolaId]
    );

    return res.json({
      ok: true,
      valor: novoValor,
      message: novoValor === "1"
        ? "✅ Fotos liberadas com sucesso para o Conselho de Classe!"
        : "🔒 Fotos bloqueadas no Conselho de Classe.",
      historicoCiclos,
    });
  } catch (err) {
    console.error("[GOVERNANCA][AUTENTICAR-PEDAGOGICO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao autenticar e salvar governança." });
  }
});

// ── Helper para retornar o estado completo do Ano Letivo ──
async function getAnoLetivoState(db, escolaId, anoLetivo) {
  const [periodos] = await db.query(
    `SELECT id, tipo, numero, rotulo, peso,
            DATE_FORMAT(data_inicio, '%Y-%m-%d') AS data_inicio,
            DATE_FORMAT(data_fim, '%Y-%m-%d') AS data_fim,
            atualizado_por_nome,
            DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
     FROM governanca_ano_letivo_periodos
     WHERE escola_id = ? AND ano_letivo = ?
     ORDER BY tipo ASC, numero ASC`,
    [escolaId, anoLetivo]
  );

  const [excecoes] = await db.query(
    `SELECT id, tipo, numero,
            DATE_FORMAT(data, '%Y-%m-%d') AS data,
            status_letivo, motivo, usuario_nome,
            DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
     FROM governanca_ano_letivo_excecoes
     WHERE escola_id = ? AND ano_letivo = ?
     ORDER BY data ASC`,
    [escolaId, anoLetivo]
  );

  const [horariosRows] = await db.query(
    `SELECT id, turno, quantidade_aulas, aulas_json, atualizado_por_nome,
            DATE_FORMAT(atualizado_em, '%d/%m/%Y %H:%i') AS atualizado_em_fmt
     FROM governanca_ano_letivo_horarios
     WHERE escola_id = ? AND ano_letivo = ?
     ORDER BY turno ASC`,
    [escolaId, anoLetivo]
  );

  const horarios = horariosRows.map((r) => {
    let aulas = [];
    try {
      aulas = typeof r.aulas_json === "string" ? JSON.parse(r.aulas_json) : (r.aulas_json || []);
    } catch {
      aulas = [];
    }
    return {
      id: r.id,
      turno: r.turno,
      quantidade_aulas: Number(r.quantidade_aulas) || aulas.length,
      aulas: Array.isArray(aulas) ? aulas : [],
      atualizado_por_nome: r.atualizado_por_nome,
      atualizado_em_fmt: r.atualizado_em_fmt,
    };
  });

  return { periodos, excecoes, horarios };
}

// ── GET /api/governanca/ano-letivo-config?escola_id=X&ano=2026 ──────────────
router.get("/ano-letivo-config", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(req.query.ano) || new Date().getFullYear();

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);
    await ensureAnoLetivoConfigs(db, escolaId);

    const state = await getAnoLetivoState(db, escolaId, anoLetivo);
    const visaoPolitica = await listarPoliticasAvaliativasEscola(db, escolaId, anoLetivo);
    return res.json({
      ok: true,
      ano_letivo: anoLetivo,
      tipo_rede: visaoPolitica.tipo_rede,
      eh_publica_seedf: visaoPolitica.eh_publica_seedf,
      eh_privada: visaoPolitica.eh_privada,
      politicas_avaliativas: visaoPolitica.politicas_por_etapa,
      ...state,
    });
  } catch (err) {
    console.error("[GOVERNANCA][ANO-LETIVO-CONFIG]", err);
    return res.status(500).json({ ok: false, message: "Erro ao buscar configurações do Ano Letivo." });
  }
});

// ── POST /api/governanca/ano-letivo-horario ─────────────────────────────────
// Configura ou edita os horários das aulas de um turno (matutino, vespertino, noturno, integral)
router.post("/ano-letivo-horario", guardDiretor, async (req, res) => {
  const db = req.db;
  const { escola_id, ano_letivo, turno, quantidade_aulas, aulas, acao, usuario_nome } = req.body;
  const escolaId = Number(escola_id || req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
  const turnoNorm = String(turno || "").toLowerCase().trim();

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }
  if (!["matutino", "vespertino", "noturno", "integral"].includes(turnoNorm)) {
    return res.status(400).json({ ok: false, message: "Turno inválido. Use matutino, vespertino, noturno ou integral." });
  }

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);
    await ensureAnoLetivoConfigs(db, escolaId);

    if (acao === "limpar") {
      await db.query(
        `DELETE FROM governanca_ano_letivo_horarios WHERE escola_id = ? AND ano_letivo = ? AND turno = ?`,
        [escolaId, anoLetivo, turnoNorm]
      );
      const state = await getAnoLetivoState(db, escolaId, anoLetivo);
      return res.json({
        ok: true,
        message: `🗑️ Horários do turno ${turnoNorm} removidos.`,
        ...state,
      });
    }

    const qtd = Number(quantidade_aulas);
    if (!qtd || qtd < 1 || qtd > 15 || !Array.isArray(aulas) || aulas.length !== qtd) {
      return res.status(400).json({
        ok: false,
        message: "Informe a quantidade de aulas (1 a 15) e o horário de início e término de cada aula.",
      });
    }

    const aulasSanitizadas = [];
    for (let i = 0; i < aulas.length; i++) {
      const item = aulas[i] || {};
      const ini = String(item.inicio || "").trim();
      const fim = String(item.fim || "").trim();
      if (!/^\d{2}:\d{2}$/.test(ini) || !/^\d{2}:\d{2}$/.test(fim)) {
        return res.status(400).json({
          ok: false,
          message: `Preencha o horário de início e término da ${i + 1}ª aula no formato HH:MM.`,
        });
      }
      if (ini >= fim) {
        return res.status(400).json({
          ok: false,
          message: `Na ${i + 1}ª aula, o horário de início (${ini}) deve ser anterior ao término (${fim}).`,
        });
      }
      aulasSanitizadas.push({
        numero: i + 1,
        inicio: ini,
        fim: fim,
      });
    }

    const userId = Number(req.user?.id || req.user?.usuario_id || req.headers["x-user-id"]) || 0;
    const userNome = String(usuario_nome || req.user?.nome || "Direção").slice(0, 190);

    await db.query(
      `INSERT INTO governanca_ano_letivo_horarios
       (escola_id, ano_letivo, turno, quantidade_aulas, aulas_json, atualizado_por_id, atualizado_por_nome)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         quantidade_aulas = VALUES(quantidade_aulas),
         aulas_json = VALUES(aulas_json),
         atualizado_por_id = VALUES(atualizado_por_id),
         atualizado_por_nome = VALUES(atualizado_por_nome)`,
      [escolaId, anoLetivo, turnoNorm, qtd, JSON.stringify(aulasSanitizadas), userId, userNome]
    );

    const labelTurno = turnoNorm.charAt(0).toUpperCase() + turnoNorm.slice(1);
    const state = await getAnoLetivoState(db, escolaId, anoLetivo);
    return res.json({
      ok: true,
      message: `✅ Horário das aulas do turno ${labelTurno} salvo com sucesso!`,
      ...state,
    });
  } catch (err) {
    console.error("[GOVERNANCA][ANO-LETIVO-HORARIO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar horário das aulas do turno." });
  }
});

// ── POST /api/governanca/ano-letivo-periodo ─────────────────────────────────
// Configura ou edita data_inicio e data_fim de um Bimestre (1..4), Trimestre (1..3), Semestre (1..2), Anual (1) ou Etapa Customizada (1..12)
router.post("/ano-letivo-periodo", guardDiretor, async (req, res) => {
  const db = req.db;
  const { escola_id, ano_letivo, tipo, numero, rotulo, peso, data_inicio, data_fim, usuario_nome } = req.body;
  const escolaId = Number(escola_id || req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
  const num = Number(numero);
  const tipoNorm = String(tipo || "").toLowerCase().trim();

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }
  if (!["bimestre", "trimestre", "semestre", "anual", "etapa_customizada"].includes(tipoNorm)) {
    return res.status(400).json({
      ok: false,
      message: "Tipo inválido. Use 'bimestre', 'trimestre', 'semestre', 'anual' ou 'etapa_customizada'.",
    });
  }
  if (tipoNorm === "bimestre" && (num < 1 || num > 4)) {
    return res.status(400).json({ ok: false, message: "Bimestre deve ser entre 1 e 4." });
  }
  if (tipoNorm === "trimestre" && (num < 1 || num > 3)) {
    return res.status(400).json({ ok: false, message: "Trimestre deve ser entre 1 e 3." });
  }
  if (tipoNorm === "semestre" && (num < 1 || num > 2)) {
    return res.status(400).json({ ok: false, message: "Semestre deve ser 1 ou 2." });
  }
  if (tipoNorm === "anual" && num !== 1) {
    return res.status(400).json({ ok: false, message: "Período anual deve ter número 1." });
  }
  if (tipoNorm === "etapa_customizada" && (num < 1 || num > 12)) {
    return res.status(400).json({ ok: false, message: "Etapa customizada deve ser entre 1 e 12." });
  }
  if (!data_inicio || !data_fim || !/^\d{4}-\d{2}-\d{2}$/.test(data_inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(data_fim)) {
    return res.status(400).json({ ok: false, message: "Datas de início e término são obrigatórias no formato AAAA-MM-DD." });
  }
  if (data_inicio > data_fim) {
    return res.status(400).json({ ok: false, message: "A data de início não pode ser posterior à data de término." });
  }

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);
    await ensureAnoLetivoConfigs(db, escolaId);

    const userId = Number(req.user?.id || req.user?.usuario_id || req.headers["x-user-id"]) || 0;
    const userNome = usuario_nome || req.user?.nome || "Direção";
    const rotuloLimpo = rotulo ? String(rotulo).trim().slice(0, 80) : null;
    const pesoNum = peso !== undefined && peso !== null && Number(peso) > 0 ? Number(peso) : 1.0;

    await db.query(
      `INSERT INTO governanca_ano_letivo_periodos
       (escola_id, ano_letivo, tipo, numero, rotulo, peso, data_inicio, data_fim, atualizado_por_id, atualizado_por_nome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         rotulo = COALESCE(VALUES(rotulo), rotulo),
         peso = VALUES(peso),
         data_inicio = VALUES(data_inicio),
         data_fim = VALUES(data_fim),
         atualizado_por_id = VALUES(atualizado_por_id),
         atualizado_por_nome = VALUES(atualizado_por_nome)`,
      [escolaId, anoLetivo, tipoNorm, num, rotuloLimpo, pesoNum, data_inicio, data_fim, userId, userNome]
    );

    // Remove eventuais exceções que ficaram fora do novo intervalo de datas deste período
    await db.query(
      `DELETE FROM governanca_ano_letivo_excecoes
       WHERE escola_id = ? AND ano_letivo = ? AND tipo = ? AND numero = ?
         AND (data < ? OR data > ?)`,
      [escolaId, anoLetivo, tipoNorm, num, data_inicio, data_fim]
    );

    const labelTipoMap = {
      bimestre: "Bimestre",
      trimestre: "Trimestre",
      semestre: "Semestre",
      anual: "Ano Letivo",
      etapa_customizada: rotuloLimpo || "Etapa",
    };
    const state = await getAnoLetivoState(db, escolaId, anoLetivo);
    return res.json({
      ok: true,
      message: `✅ Período do ${num}º ${labelTipoMap[tipoNorm] || tipoNorm} salvo com sucesso!`,
      ...state,
    });
  } catch (err) {
    console.error("[GOVERNANCA][ANO-LETIVO-PERIODO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar período do Ano Letivo." });
  }
});

// ── POST /api/governanca/ano-letivo-excecao ─────────────────────────────────
// Marca Sábado como letivo ou desmarca dia letivo (com justificativa obrigatória)
router.post("/ano-letivo-excecao", guardDiretor, async (req, res) => {
  const db = req.db;
  const { escola_id, ano_letivo, tipo, numero, data, acao, motivo, usuario_nome } = req.body;
  const escolaId = Number(escola_id || req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
  const num = Number(numero);
  const tipoNorm = String(tipo || "").toLowerCase().trim();

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }
  if (!["bimestre", "trimestre", "semestre", "anual", "etapa_customizada"].includes(tipoNorm)) {
    return res.status(400).json({ ok: false, message: "Tipo inválido." });
  }
  if (!data || !/^\d{4}-\d{2}-\d{2}$/.test(String(data))) {
    return res.status(400).json({ ok: false, message: "Data inválida." });
  }

  const [yy, mm, dd] = String(data).split("-").map(Number);
  const dtObj = new Date(yy, mm - 1, dd, 12, 0, 0);
  const dow = dtObj.getDay(); // 0 = Domingo, 1..5 = Seg..Sex, 6 = Sábado

  if (dow === 0) {
    return res.status(400).json({
      ok: false,
      message: "Domingos nunca podem ser marcados como dias letivos.",
    });
  }

  const motivoClean = String(motivo || "").trim();
  if (acao !== "restaurar_dia_util" && !motivoClean) {
    return res.status(400).json({
      ok: false,
      message: "A justificativa (motivo) é obrigatória para alterar este dia no calendário.",
    });
  }

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);
    await ensurePedagogicoTables(db);

    const userId = Number(req.user?.id || req.user?.usuario_id || req.headers["x-user-id"]) || 0;
    const userNome = String(usuario_nome || req.user?.nome || "Direção").slice(0, 190);
    const rawIp = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "127.0.0.1";
    const ipOrigem = String(rawIp).split(",")[0].trim().slice(0, 45);

    const registrarAuditoriaSafe = async (acaoLog, detalheLog) => {
      try {
        await db.query(
          `INSERT INTO governanca_auditoria_logs
           (escola_id, usuario_id, nome_usuario, cpf_usuario, acao, detalhe, ip_origem)
           VALUES (?, ?, ?, '', ?, ?, ?)`,
          [escolaId, userId, userNome, acaoLog, detalheLog, ipOrigem]
        );
      } catch (auditErr) {
        console.warn("[GOVERNANCA][AUDITORIA-WARN]", auditErr?.message);
      }
    };

    if (acao === "marcar_sabado_letivo") {
      if (dow !== 6) {
        return res.status(400).json({ ok: false, message: "Apenas sábados podem receber marcação extra de sábado letivo." });
      }
      await db.query(
        `INSERT INTO governanca_ano_letivo_excecoes
         (escola_id, ano_letivo, tipo, numero, data, status_letivo, motivo, usuario_id, usuario_nome)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           status_letivo = 1,
           motivo = VALUES(motivo),
           usuario_id = VALUES(usuario_id),
           usuario_nome = VALUES(usuario_nome)`,
        [escolaId, anoLetivo, tipoNorm, num, data, motivoClean, userId, userNome]
      );

      await registrarAuditoriaSafe(
        "ANO_LETIVO_SABADO_INCLUIDO",
        `${num}º ${tipoNorm} (${data}): Sábado marcado como letivo. Motivo: ${motivoClean}`
      );
    } else if (acao === "desmarcar_dia_letivo") {
      if (dow === 6) {
        // Era um sábado que tinha sido marcado como letivo; ao desmarcar, remove a exceção de sábado letivo
        await db.query(
          `DELETE FROM governanca_ano_letivo_excecoes
           WHERE escola_id = ? AND ano_letivo = ? AND tipo = ? AND numero = ? AND data = ?`,
          [escolaId, anoLetivo, tipoNorm, num, data]
        );
      } else {
        // Dia útil (Seg-Sex) desmarcado como não-letivo
        await db.query(
          `INSERT INTO governanca_ano_letivo_excecoes
           (escola_id, ano_letivo, tipo, numero, data, status_letivo, motivo, usuario_id, usuario_nome)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             status_letivo = 0,
             motivo = VALUES(motivo),
             usuario_id = VALUES(usuario_id),
             usuario_nome = VALUES(usuario_nome)`,
          [escolaId, anoLetivo, tipoNorm, num, data, motivoClean, userId, userNome]
        );
      }

      await registrarAuditoriaSafe(
        "ANO_LETIVO_DIA_DESMARCADO",
        `${num}º ${tipoNorm} (${data}): Dia desmarcado como letivo. Motivo: ${motivoClean}`
      );
    } else if (acao === "restaurar_dia_util") {
      // Restaura um dia útil (Seg-Sex) que havia sido desmarcado para voltar a ser letivo (verde)
      await db.query(
        `DELETE FROM governanca_ano_letivo_excecoes
         WHERE escola_id = ? AND ano_letivo = ? AND tipo = ? AND numero = ? AND data = ?`,
        [escolaId, anoLetivo, tipoNorm, num, data]
      );

      await registrarAuditoriaSafe(
        "ANO_LETIVO_DIA_RESTAURADO",
        `${num}º ${tipoNorm} (${data}): Dia útil restaurado como letivo.${motivoClean ? ` Motivo: ${motivoClean}` : ""}`
      );
    } else {
      return res.status(400).json({ ok: false, message: "Ação inválida." });
    }

    const state = await getAnoLetivoState(db, escolaId, anoLetivo);
    return res.json({
      ok: true,
      message: "✅ Calendário letivo atualizado com sucesso!",
      ...state,
    });
  } catch (err) {
    console.error("[GOVERNANCA][ANO-LETIVO-EXCECAO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao registrar alteração no calendário letivo." });
  }
});

router.get("/", guardDiretor, async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id);
  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    await ensureTable(db);
    await ensurePedagogicoTables(db);
    await ensureAnoLetivoTables(db);
    await ensurePedagogicoConfigs(db, escolaId);
    await ensureBoletimAppConfigs(db, escolaId);
    await ensureAnoLetivoConfigs(db, escolaId);
    await syncFromCeoTemplate(db, escolaId);
    await ensureAnoLetivoConfigs(db, escolaId);

    const [rows] = await db.query(
      `SELECT id, categoria, chave, valor, descricao, tipo, opcoes_json, ordem, ativo
       FROM configuracoes_escola
       WHERE escola_id = ?
       ORDER BY categoria ASC, ordem ASC, chave ASC`,
      [escolaId]
    );

    // Agrupa por categoria para o frontend (normalizando em minúsculo)
    const agrupado = {};
    for (const row of rows) {
      const catNorm = String(row.categoria || "geral").toLowerCase().trim();
      if (!agrupado[catNorm]) agrupado[catNorm] = [];
      let opcoes = null;
      try {
        opcoes = row.opcoes_json ? JSON.parse(row.opcoes_json) : null;
      } catch {
        opcoes = null;
      }
      agrupado[catNorm].push({ ...row, categoria: catNorm, opcoes_json: opcoes });
    }

    return res.json({ ok: true, configuracoes: agrupado });
  } catch (err) {
    console.error("[GOVERNANCA][LISTAR]", err);
    return res.status(500).json({ ok: false, message: "Erro ao listar configurações." });
  }
});

// ── PUT /api/governanca/:id — Atualizar valor de uma configuração ──
router.put("/:id", guardDiretor, async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const { valor } = req.body;

  if (!id) return res.status(400).json({ ok: false, message: "ID inválido." });
  if (valor === undefined || valor === null)
    return res.status(400).json({ ok: false, message: "Valor é obrigatório." });

  try {
    const [result] = await db.query(
      "UPDATE configuracoes_escola SET valor = ? WHERE id = ?",
      [String(valor), id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ ok: false, message: "Configuração não encontrada." });
    }

    return res.json({ ok: true, message: "Configuração atualizada." });
  } catch (err) {
    console.error("[GOVERNANCA][ATUALIZAR]", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar." });
  }
});

// ── Sincroniza todos os PAPs da escola com a regra bimestral e exceções ──
export async function syncPlanosAvaliacao(db, escolaId) {
  try {
    const anoAtual = new Date().getFullYear();

    // 1) Busca configurações
    const [[configBimestral]] = await db.query(
      `SELECT valor FROM configuracoes_escola WHERE escola_id = ? AND chave = 'escola.avaliacao_padrao_bimestral' LIMIT 1`,
      [escolaId]
    );

    const [[configExcecoes]] = await db.query(
      `SELECT valor FROM configuracoes_escola WHERE escola_id = ? AND chave = 'escola.avaliacao_padrao_bimestral.excecoes' LIMIT 1`,
      [escolaId]
    );

    const adotaBimestral = configBimestral?.valor === "1";
    let exceptionNames = [];

    if (adotaBimestral && configExcecoes?.valor) {
      try {
        const excIds = JSON.parse(configExcecoes.valor);
        if (Array.isArray(excIds) && excIds.length > 0) {
          const [disciplinasExc] = await db.query(
            `SELECT nome FROM disciplinas WHERE escola_id = ? AND id IN (?)`,
            [escolaId, excIds]
          );
          exceptionNames = disciplinasExc.map(d => String(d.nome).trim().toLowerCase());
        }
      } catch (e) {
        console.warn("[GOVERNANCA][SYNC-PAPs] Erro ao parsear exceções:", e.message);
      }
    }

    // 2) Busca todos os planos do ano corrente
    const [planos] = await db.query(
      `SELECT id, disciplina FROM planos_avaliacao WHERE escola_id = ? AND ano = ?`,
      [escolaId, anoAtual]
    );

    console.log(`[GOVERNANCA][SYNC-PAPs] Sincronizando ${planos.length} planos para a escola ${escolaId} (${anoAtual})`);

    for (const plano of planos) {
      const planoId = plano.id;
      const isException = exceptionNames.includes(String(plano.disciplina).trim().toLowerCase());

      if (adotaBimestral && !isException) {
        // --- DEVE ter Prova Bimestral ---
        // Busca item fixo_direcao=1 OU item que era fixo e foi zerado (fixo_direcao=0, atividade='Prova Bimestral')
        // Isso cobre o caso onde a disciplina foi exceção temporariamente e agora voltou ao padrão
        const [[jaExiste]] = await db.query(
          `SELECT id, fixo_direcao FROM itens_avaliacao
           WHERE plano_id = ? AND (fixo_direcao = 1 OR atividade = 'Prova Bimestral')
           LIMIT 1`,
          [planoId]
        );

        if (!jaExiste) {
          // Não existe nenhuma "Prova Bimestral" → criar do zero
          await db.query(
            `INSERT INTO itens_avaliacao
              (plano_id, atividade, tipo_avaliacao, data_inicio, data_final,
               nota_total, oportunidades, nota_invertida, descricao, fixo_direcao)
             VALUES (?, 'Prova Bimestral', 'PROVA', NULL, NULL, 5, 1, 0, NULL, 1)`,
            [planoId]
          );
          console.log(`[GOVERNANCA][SYNC-PAPs] Inserido auto-item Prova Bimestral no plano ${planoId}`);
        } else if (jaExiste.fixo_direcao !== 1) {
          // Existe mas estava com fixo_direcao=0 (era exceção antes) → restaurar o lock
          await db.query(
            `UPDATE itens_avaliacao
             SET atividade = 'Prova Bimestral', tipo_avaliacao = 'PROVA', fixo_direcao = 1
             WHERE id = ?`,
            [jaExiste.id]
          );
          console.log(`[GOVERNANCA][SYNC-PAPs] Restaurado fixo_direcao=1 na Prova Bimestral do plano ${planoId} (disciplina saiu das exceções)`);
        } else {
          // Já existe e está correto — apenas garante nome e tipo
          await db.query(
            `UPDATE itens_avaliacao
             SET atividade = 'Prova Bimestral', tipo_avaliacao = 'PROVA'
             WHERE plano_id = ? AND fixo_direcao = 1`,
            [planoId]
          );
        }
      } else {
        // --- NÃO deve ter Prova Bimestral (escola inativa ou disciplina é exceção) ---
        const [[jaExiste]] = await db.query(
          `SELECT id FROM itens_avaliacao WHERE plano_id = ? AND fixo_direcao = 1 LIMIT 1`,
          [planoId]
        );

        if (jaExiste) {
          // Verifica se existem notas cadastradas para este item no plano
          const [itensAtuais] = await db.query(
            `SELECT id FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC`,
            [planoId]
          );
          const idx = itensAtuais.findIndex(i => i.id === jaExiste.id);

          if (idx !== -1) {
            const [[{ count_notas }]] = await db.query(
              `SELECT COUNT(*) AS count_notas FROM notas_diario WHERE plano_id = ? AND item_idx = ?`,
              [planoId, idx]
            );

            if (count_notas === 0) {
              // Sem notas: pode deletar com segurança
              await db.query(
                `DELETE FROM itens_avaliacao WHERE id = ?`,
                [jaExiste.id]
              );
              console.log(`[GOVERNANCA][SYNC-PAPs] Removida Prova Bimestral do plano ${planoId} (exceção — sem notas)`);
            } else {
              // COM notas lançadas: NÃO é seguro deletar.
              // Remove apenas o flag fixo_direcao → coluna fica editável para o professor,
              // mas o item e todas as notas históricas são preservados.
              await db.query(
                `UPDATE itens_avaliacao SET fixo_direcao = 0 WHERE id = ?`,
                [jaExiste.id]
              );
              console.log(`[GOVERNANCA][SYNC-PAPs] Plano ${planoId}: disciplina agora é exceção mas já possui ${count_notas} nota(s). fixo_direcao=0 aplicado — dados preservados, coluna desbloqueada para o professor.`);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("[GOVERNANCA][SYNC-PAPs] Erro geral ao sincronizar:", err);
  }
}

// ── PUT /api/governanca/batch/update — Atualizar múltiplas de uma vez ──
router.put("/batch/update", guardDiretor, async (req, res) => {
  const db = req.db;
  const { items } = req.body;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);

  if (!Array.isArray(items) || items.length === 0)
    return res.status(400).json({ ok: false, message: "items é obrigatório (array)." });

  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  try {
    let updated = 0;
    let hasBimestralOrExcChange = false;

    for (const item of items) {
      if (!item.id || item.valor === undefined) continue;

      // Busca a chave correspondente ao ID para saber se é bimestral ou exceções
      const [[cfg]] = await db.query(
        "SELECT chave, valor FROM configuracoes_escola WHERE id = ?",
        [Number(item.id)]
      );
      if (cfg && (cfg.chave === "escola.avaliacao_padrao_bimestral" || cfg.chave === "escola.avaliacao_padrao_bimestral.excecoes")) {
        if (String(cfg.valor) !== String(item.valor)) {
          hasBimestralOrExcChange = true;
        }
      }

      const [result] = await db.query(
        "UPDATE configuracoes_escola SET valor = ? WHERE id = ?",
        [String(item.valor), Number(item.id)]
      );
      updated += result.affectedRows;
    }

    if (hasBimestralOrExcChange) {
      // Dispara a sincronização de planos existentes em segundo plano para não travar a resposta
      syncPlanosAvaliacao(db, escolaId).catch(err => {
        console.error("[GOVERNANCA] Erro na sync de planos:", err);
      });
    }

    return res.json({ ok: true, message: `${updated} configurações atualizadas.` });
  } catch (err) {
    console.error("[GOVERNANCA][BATCH]", err);
    return res.status(500).json({ ok: false, message: "Erro ao atualizar em lote." });
  }
});

// ── POST /api/governanca/sync-paps — Força sincronização manual dos planos ──
// Permite à direção disparar o sync a qualquer momento sem alterar configurações
router.post("/sync-paps", guardDiretor, async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);

  if (!escolaId)
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });

  // Dispara sync em segundo plano
  syncPlanosAvaliacao(db, escolaId).catch(err => {
    console.error("[GOVERNANCA][SYNC-MANUAL] Erro:", err);
  });

  return res.json({
    ok: true,
    message: "Sincronização de planos iniciada em segundo plano. Aguarde alguns segundos e recarregue.",
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// POLÍTICA AVALIATIVA & DE PROGRESSÃO MULTI-REDE (Res. nº 2/2023–CEDF)
// GET /api/governanca/politica-avaliativa?escola_id=X&ano_letivo=Y&turma_id=Z
// PUT /api/governanca/politica-avaliativa
// ═════════════════════════════════════════════════════════════════════════════
router.get("/politica-avaliativa", async (req, res) => {
  const db = req.db;
  const escolaId = Number(req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(req.query.ano_letivo || req.query.ano) || new Date().getFullYear();
  const turmaId = req.query.turma_id ? Number(req.query.turma_id) : null;
  const etapaChave = req.query.etapa_chave ? String(req.query.etapa_chave).toUpperCase().trim() : null;

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);

    const visaoEscola = await listarPoliticasAvaliativasEscola(db, escolaId, anoLetivo);
    let politica_turma = null;
    if (turmaId || etapaChave) {
      politica_turma = await resolverPoliticaAvaliativaTurma(db, {
        escolaId,
        anoLetivo,
        turmaId,
        etapaChave,
      });
    }

    return res.json({
      ok: true,
      escola_id: escolaId,
      ano_letivo: anoLetivo,
      tipo_rede: visaoEscola.tipo_rede,
      eh_publica_seedf: visaoEscola.eh_publica_seedf,
      eh_privada: visaoEscola.eh_privada,
      etapas_canonicas: ETAPAS_POLITICA_CANONICAS,
      etapas_cadastro: visaoEscola.etapas_cadastro,
      politicas_por_etapa: visaoEscola.politicas_por_etapa,
      politica_turma,
    });
  } catch (err) {
    console.error("[GOVERNANCA][POLITICA-AVALIATIVA][GET]", err);
    return res.status(500).json({ ok: false, message: "Erro ao consultar política avaliativa." });
  }
});

router.put("/politica-avaliativa", guardDiretor, async (req, res) => {
  const db = req.db;
  const {
    escola_id,
    ano_letivo,
    etapa_chave,
    etapa_id = null,
    regime_temporal,
    quantidade_periodos,
    escala_maxima = 10.0,
    media_aprovacao,
    media_destaque = 7.0,
    formula_calculo = "MEDIA_ARITMETICA",
    pesos_periodos = null,
    arredondamento_casas = 2,
    regime_progressao,
    regras_ciclos = null,
    permite_progressao_parcial = false,
    max_dependencias = 0,
    limite_infrequencia_pct = 25.0,
    recuperacao_final_ativa = false,
    usuario_nome,
  } = req.body || {};

  const escolaId = Number(escola_id || req.query.escola_id || req.user?.escola_id || req.headers["x-escola-id"]);
  const anoLetivo = Number(ano_letivo) || new Date().getFullYear();
  const chaveNorm = String(etapa_chave || "GERAL").toUpperCase().trim();
  const chValidas = new Set(["GERAL", ...ETAPAS_POLITICA_CANONICAS.map((e) => e.chave)]);

  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }
  if (!chValidas.has(chaveNorm) && !/^ETAPA_\d+$/.test(chaveNorm)) {
    return res.status(400).json({ ok: false, message: "etapa_chave inválida." });
  }

  const regTemp = String(regime_temporal || "BIMESTRAL").toUpperCase().trim();
  if (!REGIMES_TEMPORAIS_VALIDOS.has(regTemp)) {
    return res.status(400).json({ ok: false, message: "regime_temporal inválido." });
  }

  const isInfantil = chaveNorm === "EDUCACAO_INFANTIL";
  const formCalc = isInfantil
    ? "DESCRITIVA"
    : String(formula_calculo || "MEDIA_ARITMETICA").toUpperCase().trim();
  if (!FORMULAS_CALCULO_VALIDAS.has(formCalc)) {
    return res.status(400).json({ ok: false, message: "formula_calculo inválida." });
  }

  const regProg = isInfantil
    ? "RELATORIO_DESCRITIVO"
    : String(regime_progressao || "SERIADO").toUpperCase().trim();
  if (!REGIMES_PROGRESSAO_VALIDOS.has(regProg)) {
    return res.status(400).json({ ok: false, message: "regime_progressao inválido." });
  }

  const qtdPer = Math.max(
    1,
    Math.min(12, Number(quantidade_periodos) || obterQuantidadePeriodosPadrao(regTemp))
  );
  const escalaMax = Math.max(1, Math.min(100, Number(escala_maxima) || 10));
  const mediaApr = isInfantil ? 0 : Math.max(0, Math.min(escalaMax, Number(media_aprovacao ?? 5)));
  const mediaDest = isInfantil ? 0 : Math.max(mediaApr, Math.min(escalaMax, Number(media_destaque ?? 7)));
  const permiteDep = !isInfantil && Boolean(permite_progressao_parcial);
  const maxDeps = permiteDep ? Math.max(1, Math.min(10, Number(max_dependencias) || 2)) : 0;
  const limInfreq = isInfantil ? 40.0 : Math.max(5, Math.min(50, Number(limite_infrequencia_pct) || 25));
  const casasArr = Math.max(0, Math.min(2, Number(arredondamento_casas ?? 2)));

  try {
    await ensureTable(db);
    await ensureAnoLetivoTables(db);
    await ensurePedagogicoTables(db);

    const userId = Number(req.user?.id || req.user?.usuario_id || req.headers["x-user-id"]) || 0;
    const userNome = String(usuario_nome || req.user?.nome || "Direção").slice(0, 190);

    await db.query(
      `INSERT INTO governanca_politicas_avaliativas
        (escola_id, ano_letivo, etapa_id, etapa_chave, regime_temporal, quantidade_periodos,
         escala_maxima, media_aprovacao, media_destaque, formula_calculo, pesos_periodos_json,
         arredondamento_casas, regime_progressao, regras_ciclos_json, permite_progressao_parcial,
         max_dependencias, limite_infrequencia_pct, recuperacao_final_ativa,
         atualizado_por_id, atualizado_por_nome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         etapa_id = VALUES(etapa_id),
         regime_temporal = VALUES(regime_temporal),
         quantidade_periodos = VALUES(quantidade_periodos),
         escala_maxima = VALUES(escala_maxima),
         media_aprovacao = VALUES(media_aprovacao),
         media_destaque = VALUES(media_destaque),
         formula_calculo = VALUES(formula_calculo),
         pesos_periodos_json = VALUES(pesos_periodos_json),
         arredondamento_casas = VALUES(arredondamento_casas),
         regime_progressao = VALUES(regime_progressao),
         regras_ciclos_json = VALUES(regras_ciclos_json),
         permite_progressao_parcial = VALUES(permite_progressao_parcial),
         max_dependencias = VALUES(max_dependencias),
         limite_infrequencia_pct = VALUES(limite_infrequencia_pct),
         recuperacao_final_ativa = VALUES(recuperacao_final_ativa),
         atualizado_por_id = VALUES(atualizado_por_id),
         atualizado_por_nome = VALUES(atualizado_por_nome)`,
      [
        escolaId,
        anoLetivo,
        etapa_id ? Number(etapa_id) : null,
        chaveNorm,
        regTemp,
        qtdPer,
        escalaMax,
        mediaApr,
        mediaDest,
        formCalc,
        pesos_periodos ? JSON.stringify(pesos_periodos) : null,
        casasArr,
        regProg,
        regras_ciclos ? JSON.stringify(regras_ciclos) : null,
        permiteDep ? 1 : 0,
        maxDeps,
        limInfreq,
        recuperacao_final_ativa ? 1 : 0,
        userId,
        userNome,
      ]
    );

    // Se a escola ativou TRIMESTRAL em qualquer etapa, habilita automaticamente a seção trimestral do calendário
    if (regTemp === "TRIMESTRAL") {
      await db.query(
        `INSERT INTO configuracoes_escola (escola_id, categoria, chave, valor, descricao, tipo, ordem, ativo)
         VALUES (?, 'ano_letivo', 'ano_letivo.organizacao_trimestral', '1',
                 'Gestão de Calendário e Dias Letivos por Trimestres (1º ao 3º Trimestre)', 'boolean', 11, 1)
         ON DUPLICATE KEY UPDATE valor = '1'`,
        [escolaId]
      ).catch(() => {});
    }

    const rawIp = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "127.0.0.1";
    const ipOrigem = String(rawIp).split(",")[0].trim().slice(0, 45);
    await db.query(
      `INSERT INTO governanca_auditoria_logs
        (escola_id, usuario_id, nome_usuario, cpf_usuario, acao, detalhe, ip_origem)
       VALUES (?, ?, ?, '', 'POLITICA_AVALIATIVA_ATUALIZADA', ?, ?)`,
      [
        escolaId,
        userId,
        userNome,
        `Ano ${anoLetivo} | Etapa ${chaveNorm}: regime=${regTemp} (${qtdPer}), média=${mediaApr}, fórmula=${formCalc}, progressão=${regProg}, máx.dep=${maxDeps}`,
        ipOrigem,
      ]
    ).catch(() => {});

    const visaoAtualizada = await listarPoliticasAvaliativasEscola(db, escolaId, anoLetivo);
    return res.json({
      ok: true,
      message: "✅ Política avaliativa salva com sucesso!",
      politicas_por_etapa: visaoAtualizada.politicas_por_etapa,
    });
  } catch (err) {
    console.error("[GOVERNANCA][POLITICA-AVALIATIVA][PUT]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar política avaliativa." });
  }
});

export default router;
