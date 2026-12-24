// utils/curriculoOficialHelper.js
// ============================================================================
// EDUCA.MELHOR — Catálogo Curricular Oficial Congelado v3.0
// Funções puras e helpers de banco de dados (Zero hardcoding SEEDF,
// igualdade canônica exata sem .includes() aberto e normalização segura de série).
// ============================================================================

export const VERSAO_CATALOGO_OFICIAL = "v3.0";

export const ALIASES_OFICIAIS_V3 = {
  matematica: ["MATEMATICA", "MAT", "MTM"],
  "lingua-portuguesa": [
    "LINGUA PORTUGUESA",
    "PORTUGUES",
    "PORTUGUESA",
    "LP",
    "L PORTUGUESA",
    "L. PORTUGUESA",
    "PORT",
  ],
  ciencias: [
    "CIENCIAS",
    "CIENCIAS NATURAIS",
    "CIENCIAS DA NATUREZA",
    "CIENCIA",
    "CN",
    "CIE",
  ],
  historia: ["HISTORIA", "HIST", "HIS"],
  geografia: ["GEOGRAFIA", "GEO"],
  "lingua-inglesa": [
    "LINGUA INGLESA",
    "INGLES",
    "LEM/INGLES",
    "LEM INGLES",
    "LINGUA ESTRANGEIRA INGLES",
    "ING",
    "LI",
  ],
  arte: ["ARTE", "ARTES", "ART"],
  "educacao-fisica": [
    "EDUCACAO FISICA",
    "ED FISICA",
    "ED. FISICA",
    "EDF",
    "ED_FISICA",
  ],
  biologia: ["BIOLOGIA", "BIO"],
  fisica: ["FISICA", "FIS"],
  quimica: ["QUIMICA", "QUI"],
  filosofia: ["FILOSOFIA", "FIL"],
  sociologia: ["SOCIOLOGIA", "SOC"],
};

export const SLUGS_OFICIAIS_V3 = new Set(Object.keys(ALIASES_OFICIAIS_V3));

/**
 * Normaliza texto para comparação canônica exata (UPPERCASE, sem acentos,
 * espaços colapsados). NÃO faz substring matching.
 */
export function normalizarChaveCanonica(raw) {
  return String(raw || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ");
}

/**
 * Variante complementar removendo apenas separadores de pontuação leves
 * (., /, -, _) mantendo igualdade exata da frase completa.
 */
export function normalizarChaveSemPontuacao(raw) {
  return normalizarChaveCanonica(raw)
    .replace(/[./\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Constrói um índice Map<chaveNormalizada, slug> a partir de uma lista
 * de disciplinas com `aliases_canonicos` (ex.: carregada do JSON v3.0 ou constante).
 */
export function construirMapaAliasesOficiais(disciplinasJson = null) {
  const mapa = new Map();

  const registrar = (slug, termos) => {
    for (const termo of termos) {
      const k1 = normalizarChaveCanonica(termo);
      const k2 = normalizarChaveSemPontuacao(termo);
      if (k1) mapa.set(k1, slug);
      if (k2) mapa.set(k2, slug);
    }
  };

  if (Array.isArray(disciplinasJson) && disciplinasJson.length > 0) {
    for (const d of disciplinasJson) {
      const termos = [d.nome, ...(Array.isArray(d.aliases_canonicos) ? d.aliases_canonicos : [])];
      registrar(d.slug, termos);
    }
  } else {
    for (const [slug, aliases] of Object.entries(ALIASES_OFICIAIS_V3)) {
      registrar(slug, aliases);
    }
  }

  return mapa;
}

const MAPA_ALIASES_PADRAO = construirMapaAliasesOficiais();

/**
 * Resolve o slug oficial das 13 disciplinas congeladas EXCLUSIVAMENTE por
 * igualdade canônica exata normalizada (proibido .includes() aberto).
 * Ex.: "FÍSICA" -> "fisica"; "EDUCAÇÃO FÍSICA" -> "educacao-fisica";
 *      "IFA Física" -> null; "Geometria" -> null.
 */
export function resolverCurriculoSlugOficialPorNome(nomeBruto, mapaCustom = null) {
  const mapa = mapaCustom || MAPA_ALIASES_PADRAO;
  const k1 = normalizarChaveCanonica(nomeBruto);
  if (!k1) return null;
  if (mapa.has(k1)) return mapa.get(k1);
  const k2 = normalizarChaveSemPontuacao(nomeBruto);
  if (k2 && mapa.has(k2)) return mapa.get(k2);
  return null;
}

/**
 * Normaliza combinação (etapa + numero da série) para serie_codigo oficial:
 * '6ano', '7ano', '8ano', '9ano', '1em', '2em', '3em'.
 * Nunca confunde 1º Ano EF com 1ª Série EM.
 */
export function normalizarSerieCodigoOficial({
  serie = "",
  etapa = "",
  turmaNome = "",
  turmaNomeOficial = "",
  isEnsinoMedio = null,
} = {}) {
  const sRaw = String(serie || "").trim();
  const sCanon = normalizarChaveCanonica(sRaw);

  // Já veio no formato canônico?
  if (/^(6|7|8|9)ANO$/.test(sCanon)) return sCanon.toLowerCase();
  if (/^(1|2|3)EM$/.test(sCanon)) return sCanon.toLowerCase();

  const etapaCanon = normalizarChaveCanonica(etapa);
  const turmaCanon = normalizarChaveCanonica(turmaNome);
  const oficialUpper = String(turmaNomeOficial || "").trim().toUpperCase();

  // Detecção inequívoca de etapa
  const indicaEF =
    etapaCanon.includes("FUNDAMENTAL") ||
    etapaCanon === "EF" ||
    etapaCanon.includes("ANOS FINAIS") ||
    etapaCanon.includes("ANOS INICIAIS") ||
    /\bEF\b/.test(sCanon) ||
    sCanon.includes("FUND");

  const indicaEM =
    isEnsinoMedio === true ||
    etapaCanon.includes("MEDIO") ||
    etapaCanon === "EM" ||
    /\bEMI?_[123]_/.test(oficialUpper) ||
    /\bEM\b/.test(sCanon) ||
    sCanon.includes("MEDIO") ||
    sCanon.includes("SERIE") ||
    turmaCanon.includes("SERIE") ||
    turmaCanon.includes("ENSINO MEDIO");

  // Extrai o número da série (prioriza `serie`, depois código oficial, depois `turmaNome`)
  let num = null;
  const mSerie = sRaw.match(/\b([1-9])\b|([1-9])\s*[º°ªo]/i);
  if (mSerie) {
    num = Number(mSerie[1] || mSerie[2]);
  } else {
    const mOficial = oficialUpper.match(/\b(?:EMI?|EF)_([1-9])_/);
    if (mOficial) {
      num = Number(mOficial[1]);
    } else {
      const mTurma = String(turmaNome || "").match(/\b([1-9])\s*[º°ªo]|\b([1-9])\b/i);
      if (mTurma) num = Number(mTurma[1] || mTurma[2]);
    }
  }

  if (!num) return null;

  // Ensino Médio: somente 1, 2 ou 3 quando etapa indica EM e NÃO indica EF
  if (indicaEM && !indicaEF) {
    if (num >= 1 && num <= 3) return `${num}em`;
    return null;
  }

  // Ensino Fundamental Anos Finais: somente 6, 7, 8 ou 9
  if (num >= 6 && num <= 9) {
    return `${num}ano`;
  }

  // 1º ao 5º ano EF não pertence ao catálogo 6º EF–3ª EM
  return null;
}

/**
 * Cria (de forma idempotente) as 4 tabelas globais do Catálogo Curricular v3.0
 * e garante a coluna `disciplinas.curriculo_slug_oficial`.
 */
export async function garantirSchemaCurriculoOficial(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS curriculo_oficial_disciplinas (
      slug VARCHAR(40) NOT NULL PRIMARY KEY,
      nome VARCHAR(120) NOT NULL,
      area VARCHAR(40) NOT NULL,
      cor_hex VARCHAR(16) NOT NULL,
      icone_svg VARCHAR(40) NOT NULL,
      series_json JSON NOT NULL,
      aliases_canonicos_json JSON NOT NULL,
      volumes_total INT NOT NULL DEFAULT 0,
      capitulos_total INT NOT NULL DEFAULT 0,
      bncc_total INT NOT NULL DEFAULT 0,
      ordem INT NOT NULL DEFAULT 0,
      versao_catalogo VARCHAR(16) NOT NULL DEFAULT 'v3.0',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS curriculo_oficial_capitulos (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      id_canonico VARCHAR(80) NOT NULL,
      disciplina_slug VARCHAR(40) NOT NULL,
      disciplina_nome VARCHAR(120) NOT NULL,
      etapa VARCHAR(10) NOT NULL,
      serie_codigo VARCHAR(16) NOT NULL,
      serie_label VARCHAR(40) NOT NULL,
      serie_ordem TINYINT UNSIGNED NOT NULL,
      bimestre TINYINT UNSIGNED NOT NULL,
      volume_titulo VARCHAR(255) NOT NULL,
      capitulo_numero SMALLINT UNSIGNED NOT NULL,
      titulo VARCHAR(255) NOT NULL,
      codigos_bncc_json JSON NOT NULL,
      descritores_saeb_enem_json JSON NOT NULL,
      transversalidade_afro TINYINT(1) NOT NULL DEFAULT 0,
      transversalidade_indigena TINYINT(1) NOT NULL DEFAULT 0,
      ordem SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      mobile_item_json JSON NOT NULL,
      versao_catalogo VARCHAR(16) NOT NULL DEFAULT 'v3.0',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_cur_cap_canonico (id_canonico),
      INDEX idx_cur_cap_lookup (disciplina_slug, serie_codigo, bimestre, ordem),
      INDEX idx_cur_cap_etapa_serie (etapa, serie_codigo),
      CONSTRAINT fk_cur_cap_disc FOREIGN KEY (disciplina_slug)
        REFERENCES curriculo_oficial_disciplinas(slug)
        ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS curriculo_oficial_topicos (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      capitulo_id BIGINT UNSIGNED NOT NULL,
      codigo_hierarquico VARCHAR(32) NOT NULL,
      nivel ENUM('TOPICO', 'SUBTOPICO') NOT NULL,
      texto TEXT NOT NULL,
      transversalidade_afro TINYINT(1) NOT NULL DEFAULT 0,
      transversalidade_indigena TINYINT(1) NOT NULL DEFAULT 0,
      ordem INT NOT NULL DEFAULT 0,
      versao_catalogo VARCHAR(16) NOT NULL DEFAULT 'v3.0',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_cur_top_cap_ordem (capitulo_id, ordem),
      INDEX idx_cur_top_cap_nivel (capitulo_id, nivel, ordem),
      CONSTRAINT fk_cur_top_cap FOREIGN KEY (capitulo_id)
        REFERENCES curriculo_oficial_capitulos(id)
        ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS curriculo_oficial_bncc (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      disciplina_slug VARCHAR(40) NOT NULL,
      codigo VARCHAR(32) NOT NULL,
      componente VARCHAR(120) NOT NULL,
      etapa VARCHAR(16) NOT NULL,
      serie VARCHAR(40) NOT NULL,
      unidade_ou_competencia TEXT NOT NULL,
      objeto_conhecimento TEXT NOT NULL,
      descricao TEXT NOT NULL,
      volume VARCHAR(120) NULL,
      capitulo VARCHAR(500) NULL,
      descritores_saeb_enem TEXT NULL,
      prerequisitos_interdisciplinares TEXT NULL,
      status_normativo VARCHAR(64) NOT NULL DEFAULT 'BNCC_OBRIGATORIO',
      versao_catalogo VARCHAR(16) NOT NULL DEFAULT 'v3.0',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_cur_bncc_disc_cod (disciplina_slug, codigo),
      INDEX idx_cur_bncc_etapa_serie (disciplina_slug, etapa, serie),
      INDEX idx_cur_bncc_codigo (codigo),
      CONSTRAINT fk_cur_bncc_disc FOREIGN KEY (disciplina_slug)
        REFERENCES curriculo_oficial_disciplinas(slug)
        ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Migração segura da coluna relacional em `disciplinas`
  try {
    const [cols] = await db.query(
      `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'disciplinas'
          AND COLUMN_NAME = 'curriculo_slug_oficial'
        LIMIT 1`
    );
    if (!cols || cols.length === 0) {
      await db.query(
        `ALTER TABLE disciplinas
           ADD COLUMN curriculo_slug_oficial VARCHAR(40) NULL
           COMMENT 'Slug canônico oficial do catálogo congelado v3.0 (NULL para Eletivas/IFAs)'`
      );
    }
  } catch (err) {
    console.warn("[CURRICULO_V3] Aviso ao garantir coluna curriculo_slug_oficial:", err.message);
  }

  try {
    const [idxs] = await db.query(
      `SELECT INDEX_NAME
         FROM INFORMATION_SCHEMA.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'disciplinas'
          AND INDEX_NAME = 'idx_disciplinas_curriculo_slug_oficial'
        LIMIT 1`
    );
    if (!idxs || idxs.length === 0) {
      await db.query(
        `ALTER TABLE disciplinas
           ADD INDEX idx_disciplinas_curriculo_slug_oficial (escola_id, curriculo_slug_oficial)`
      );
    }
  } catch {
    // índice já existe
  }
}

/**
 * Verifica se uma disciplina da escola pertence às 13 disciplinas oficiais congeladas.
 * Retorna { congelada: boolean, slug: string|null, nome: string|null }.
 */
export async function verificarDisciplinaOficialCongelada(db, escolaId, disciplinaId) {
  if (!disciplinaId || Number.isNaN(Number(disciplinaId))) {
    return { congelada: false, slug: null, nome: null };
  }

  let row = null;
  try {
    const [[r]] = await db.query(
      `SELECT id, nome, curriculo_slug_oficial, tipo, modo_oferta
         FROM disciplinas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [Number(disciplinaId), Number(escolaId)]
    );
    row = r || null;
  } catch {
    const [[rFb]] = await db.query(
      `SELECT id, nome
         FROM disciplinas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [Number(disciplinaId), Number(escolaId)]
    );
    row = rFb || null;
  }

  if (!row) return { congelada: false, slug: null, nome: null };

  // Eletivas / IFAs / Projetos nunca são bloqueados como disciplina oficial congelada
  const tipo = String(row.tipo || "REGULAR").trim().toUpperCase();
  const modo = String(row.modo_oferta || "TURMA").trim().toUpperCase();
  if (modo === "AGRUPAMENTO" || ["IFA", "ELETIVA", "PROJETO"].includes(tipo)) {
    return { congelada: false, slug: null, nome: row.nome || null };
  }

  const slug =
    row.curriculo_slug_oficial ||
    resolverCurriculoSlugOficialPorNome(row.nome);

  const congelada = Boolean(slug && SLUGS_OFICIAIS_V3.has(slug));
  return { congelada, slug: congelada ? slug : null, nome: row.nome || null };
}

/**
 * Verifica bloqueio de congelamento a partir de um item de `conteudos_objetivos_escola`.
 */
export async function verificarItemObjetivoCongelado(db, escolaId, itemId) {
  const [[item]] = await db.query(
    `SELECT disciplina_id
       FROM conteudos_objetivos_escola
      WHERE id = ? AND escola_id = ?
      LIMIT 1`,
    [Number(itemId), Number(escolaId)]
  );
  if (!item?.disciplina_id) return { congelada: false, slug: null, nome: null };
  return verificarDisciplinaOficialCongelada(db, escolaId, item.disciplina_id);
}

/**
 * Busca os capítulos oficiais no formato mobile_item (`[{ texto, subitens: [] }]`)
 * para um trio (disciplina_slug, serie_codigo, bimestre).
 */
export async function buscarObjetivosMobileCurriculoOficial(db, {
  disciplinaSlug,
  serieCodigo,
  bimestre,
}) {
  if (!disciplinaSlug || !serieCodigo || !bimestre) return [];

  const [rows] = await db.query(
    `SELECT id, capitulo_numero, titulo, mobile_item_json
       FROM curriculo_oficial_capitulos
      WHERE versao_catalogo = ?
        AND disciplina_slug = ?
        AND serie_codigo = ?
        AND bimestre = ?
      ORDER BY ordem ASC, capitulo_numero ASC, id ASC`,
    [VERSAO_CATALOGO_OFICIAL, disciplinaSlug, serieCodigo, Number(bimestre)]
  );

  if (!rows || rows.length === 0) return [];

  const objetivos = [];
  for (const r of rows) {
    let parsed = r.mobile_item_json;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }

    if (parsed && typeof parsed === "object" && parsed.texto) {
      objetivos.push({
        texto: String(parsed.texto),
        subitens: Array.isArray(parsed.subitens)
          ? parsed.subitens.map((s) => String(s))
          : [],
      });
    } else {
      const numPad = String(r.capitulo_numero || "").padStart(2, "0");
      objetivos.push({
        texto: `Capítulo ${numPad} — ${r.titulo}`,
        subitens: [],
      });
    }
  }

  return objetivos;
}
