// services/onda1Fundacao2027Service.js
// ============================================================================
// ONDA 1 — FUNDAÇÃO ESTRUTURAL 2027 (CORE AGNÓSTICO & MULTI-ANO)
// 1. Catálogo Canônico Nacional (BNCC / INEP + Parte Diversificada / Eletivas)
// 2. Identidade Canônica em `disciplinas` (codigo_canonico), `turmas` (etapa_id, serie_ordem)
//    e chaves relacionais reais em `planos_avaliacao` (turma_id, disciplina_id)
// 3. Versionamento por `ano_letivo` em `professor_vinculos` e Módulo `Horários`
//    (`escola_configuracao_grade`, `grade_resultado`, `grade_disponibilidades`,
//     `grade_preferencias_professor`, `grade_base`) — 100% idempotente e FK-safe
// ============================================================================

import { getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";

export const CATALOGO_CANONICO_BNCC = [
  { codigo: "LGG_LP",         area: "Linguagens",            label: "Língua Portuguesa",                     rotulo: "Língua Portuguesa" },
  { codigo: "LGG_RED",        area: "Linguagens",            label: "Redação / Produção Textual",            rotulo: "Redação / Produção Textual" },
  { codigo: "LGG_LIT",        area: "Linguagens",            label: "Literatura",                            rotulo: "Literatura" },
  { codigo: "LGG_ING",        area: "Linguagens",            label: "Língua Inglesa",                        rotulo: "Língua Inglesa" },
  { codigo: "LGG_ESP",        area: "Linguagens",            label: "Língua Espanhola",                      rotulo: "Língua Espanhola" },
  { codigo: "LGG_ART",        area: "Linguagens",            label: "Arte / Artes",                          rotulo: "Arte / Artes" },
  { codigo: "LGG_EDF",        area: "Linguagens",            label: "Educação Física",                       rotulo: "Educação Física" },
  { codigo: "MAT_MAT",        area: "Matemática",            label: "Matemática",                            rotulo: "Matemática" },
  { codigo: "MAT_GEOM",       area: "Matemática",            label: "Geometria / Desenho Geométrico",        rotulo: "Geometria / Desenho Geométrico" },
  { codigo: "CNT_CIE",        area: "Ciências da Natureza",  label: "Ciências da Natureza",                  rotulo: "Ciências da Natureza" },
  { codigo: "CNT_BIO",        area: "Ciências da Natureza",  label: "Biologia",                              rotulo: "Biologia" },
  { codigo: "CNT_FIS",        area: "Ciências da Natureza",  label: "Física",                                rotulo: "Física" },
  { codigo: "CNT_QUI",        area: "Ciências da Natureza",  label: "Química",                               rotulo: "Química" },
  { codigo: "CHS_HIS",        area: "Ciências Humanas",      label: "História",                              rotulo: "História" },
  { codigo: "CHS_GEO",        area: "Ciências Humanas",      label: "Geografia",                             rotulo: "Geografia" },
  { codigo: "CHS_FIL",        area: "Ciências Humanas",      label: "Filosofia",                                       rotulo: "Filosofia" },
  { codigo: "CHS_SOC",        area: "Ciências Humanas",      label: "Sociologia",                                      rotulo: "Sociologia" },
  { codigo: "CHS_CIDADANIA",  area: "Ciências Humanas",      label: "Educação Política, Cidadania e Direitos Humanos", rotulo: "Educação Política, Cidadania e Direitos Humanos" },
  { codigo: "COMP_DIGITAL",   area: "Computação / BNCC",     label: "Computação / Educação Digital e Midiática",       rotulo: "Computação / Educação Digital e Midiática" },
  { codigo: "ER_REL",         area: "Ensino Religioso",      label: "Ensino Religioso",                                rotulo: "Ensino Religioso" },
  { codigo: "PV_VIDA",        area: "Formação Geral / EM",   label: "Projeto de Vida",                       rotulo: "Projeto de Vida" },
  { codigo: "PD_I",           area: "Parte Diversificada",   label: "Parte Diversificada I",                 rotulo: "Parte Diversificada I" },
  { codigo: "PD_II",          area: "Parte Diversificada",   label: "Parte Diversificada II",                rotulo: "Parte Diversificada II" },
  { codigo: "PD_III",         area: "Parte Diversificada",   label: "Parte Diversificada III",               rotulo: "Parte Diversificada III" },
  { codigo: "PD_LEITURA",     area: "Parte Diversificada",   label: "Práticas de Leitura e Escrita",         rotulo: "Práticas de Leitura e Escrita" },
  { codigo: "PD_MATEMATICA",  area: "Parte Diversificada",   label: "Práticas de Matemática",                rotulo: "Práticas de Matemática" },
  { codigo: "PD_INTEGRADOR",  area: "Parte Diversificada",   label: "Projeto Integrador",                    rotulo: "Projeto Integrador" },
  { codigo: "IFA_ITINERARIO", area: "Itinerário Formativo",  label: "Itinerário Formativo / Aprofundamento", rotulo: "Itinerário Formativo / Aprofundamento" },
  { codigo: "ELETIVA_CUSTOM", area: "Autonomia da Escola",   label: "Eletiva / Projeto / Componente Próprio", rotulo: "Eletiva / Projeto / Componente Próprio" },
];

const CODIGOS_CANONICOS_SET = new Set(CATALOGO_CANONICO_BNCC.map((c) => c.codigo));

function normAscii(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .toUpperCase()
    .trim();
}

/**
 * Infere determinísticamente o `codigo_canonico` nacional (BNCC / Parte Diversificada / Custom)
 * sem qualquer colisão por substring (ex.: Física = CNT_FIS != Educação Física = LGG_EDF).
 */
export function inferirCodigoCanonicoDisciplina({
  nome = "",
  nome_oficial = "",
  tipo = "REGULAR",
  codigo_canonico = "",
} = {}) {
  const codExplicito = String(codigo_canonico || "").trim().toUpperCase();
  if (CODIGOS_CANONICOS_SET.has(codExplicito)) {
    return codExplicito;
  }

  const tipoUpper = String(tipo || "REGULAR").trim().toUpperCase();
  const nLocal = normAscii(nome);

  // 1) Prioriza a categoria explícita da oferta (Itinerários, Eletivas, Projetos e Parte Diversificada)
  //    impedindo que "PCA - CIÊNCIAS HUMANAS" ou "IFA - FÍSICA APLICADA" colidam com a Base Nacional.
  if (/\bPROJETO DE VIDA\b/i.test(nLocal) || /^PV$/i.test(nLocal)) {
    return "PV_VIDA";
  }
  if (tipoUpper === "IFA" || tipoUpper === "PCA" || /^(?:IFA|PCA)\b/i.test(nLocal)) {
    return "IFA_ITINERARIO";
  }

  const candidatos = [nLocal, normAscii(nome_oficial)].filter(Boolean);

  // 1.5) Componentes específicos da Parte Diversificada (Práticas de Leitura e Escrita,
  //      Práticas de Matemática e Projeto Integrador) — avaliados ANTES dos radicais BNCC
  //      e independente de o secretário ter esquecido `tipo = 'REGULAR'` ou marcado `'PROJETO'`.
  for (const n of candidatos) {
    if (
      /\bPRATICAS?\s+DE\s+(?:LEITURA|LINGUA\s+PORTUGUESA|PORTUGUES)\b/i.test(n) ||
      /\bLEITURA\s+E\s+ESCRITA\b/i.test(n) ||
      /\bOFICINA\s+DE\s+(?:LEITURA|(?:LINGUA\s+)?PORTUGU)/i.test(n)
    ) {
      return "PD_LEITURA";
    }
    if (
      /\bPRATICAS?\s+DE\s+MATEM/i.test(n) ||
      /\bOFICINA\s+DE\s+MATEM/i.test(n)
    ) {
      return "PD_MATEMATICA";
    }
    if (/\bPROJETOS?\s+INTEGRADOR(?:ES)?\b/i.test(n)) {
      return "PD_INTEGRADOR";
    }
    // BNCC Computação (Res. CNE/CEB nº 1/2022, VAAR/FUNDEB 2026, Portaria MEC nº 570/2026, Res. nº 1/2026-CEDF)
    if (
      /\bCOMPUTAC(?:AO|OES|IONAL)\b/i.test(n) ||
      /\bPENSAMENTO\s+COMPUTACIONAL\b/i.test(n) ||
      /\b(?:EDUCACAO|CULTURA|LETRAMENTO)\s+DIGITAL\b/i.test(n) ||
      /\bEDUCACAO\s+MIDIATICA\b/i.test(n)
    ) {
      return "COMP_DIGITAL";
    }
    // Lei Federal nº 15.468/2026 (Art. 26 LDB — Educação Política e Direitos da Cidadania) + Eixo Transversal DF
    if (
      /\bEDUCACAO\s+POLITICA\b/i.test(n) ||
      /\bDIREITOS?\s+DA\s+CIDADANIA\b/i.test(n) ||
      /\bDIREITOS?\s+HUMANOS?\b/i.test(n) ||
      (/\bCIDADANIA\b/i.test(n) &&
        !/\b(?:HISTORIA|GEOGRAFIA|SOCIOLOGIA|FILOSOFIA|PORTUGUES|MATEMATICA|CIENCIAS|BIOLOGIA|FISICA|QUIMICA|ARTE)\b/i.test(n))
    ) {
      return "CHS_CIDADANIA";
    }
  }

  if (tipoUpper === "ELETIVA" || tipoUpper === "PROJETO" || /^ELETIVA\b/i.test(nLocal)) {
    return "ELETIVA_CUSTOM";
  }
  if (tipoUpper === "PARTE_DIVERSIFICADA") {
    if (/\b(?:III|3)\b/i.test(nLocal) || /\bPD\s*3\b/i.test(nLocal)) return "PD_III";
    if (/\b(?:II|2)\b/i.test(nLocal) || /\bPD\s*2\b/i.test(nLocal)) return "PD_II";
    return "PD_I";
  }

  // 2) Avalia primeiro nome local (para preservar Geometria antes de eventual mapeamento externo),
  //    e depois nome_oficial como reforço quando o nome local for sigla/abreviação.
  for (const n of candidatos) {
    if (/\bGEOMETR/i.test(n) || /\bDESENHO GEOMETRICO\b/i.test(n)) return "MAT_GEOM";
    if (/\bPROJETO DE VIDA\b/i.test(n) || /^PV$/i.test(n)) return "PV_VIDA";

    if (/(?:DIVERSIFICAD|\bPD\b|\bPD[123]\b|PRATICA ESTUDANTIL)/i.test(n)) {
      if (/\b(?:III|3)\b/i.test(n) || /\bPD\s*3\b/i.test(n)) return "PD_III";
      if (/\b(?:II|2)\b/i.test(n) || /\bPD\s*2\b/i.test(n)) return "PD_II";
      if (/\b(?:I|1)\b/i.test(n) || /\bPD\s*1\b/i.test(n) || /PRATICA ESTUDANTIL/i.test(n)) return "PD_I";
    }

    if (/\bFISIC/i.test(n) && /\b(?:ED|EDUC|EDUCACAO)\b/i.test(n)) return "LGG_EDF";
    if ((/\bFISIC/i.test(n) || /^FIS$/i.test(n)) && !/\b(?:ED|EDUC|EDUCACAO|PRATICAS?)\b/i.test(n) && !/QUIM/i.test(n)) {
      return "CNT_FIS";
    }
    if ((/\bQUIMIC/i.test(n) || /^QUI$/i.test(n)) && !/\bPRATICAS?\b/i.test(n) && !/FISIC/i.test(n) && !/BIOQUIM/i.test(n)) {
      return "CNT_QUI";
    }
    if ((/\bBIOL/i.test(n) || /^BIO$/i.test(n)) && !/\bPRATICAS?\b/i.test(n)) return "CNT_BIO";
    if ((/\bPORTUGU/i.test(n) || /^LP$/i.test(n)) && !/\b(?:OFICINA|PRATICAS?)\b/i.test(n)) return "LGG_LP";
    if ((/\bREDACAO\b/i.test(n) || /\bPRODUCAO TEXTUAL\b/i.test(n)) && tipoUpper === "REGULAR") return "LGG_RED";
    if (/\bLITERATURA\b/i.test(n) && tipoUpper === "REGULAR") return "LGG_LIT";
    if ((/\bINGL/i.test(n) || /^ING$/i.test(n)) && !/\b(?:OFICINA|PRATICAS?)\b/i.test(n)) return "LGG_ING";
    if ((/\bESPAN/i.test(n) || /^ESP$/i.test(n)) && !/\b(?:OFICINA|PRATICAS?)\b/i.test(n)) return "LGG_ESP";
    if ((/\bARTES?\b/i.test(n) || /^ART$/i.test(n)) && !/HIST/i.test(n) && !/\bPRATICAS?\b/i.test(n)) return "LGG_ART";
    if ((/\bMATEM/i.test(n) || /^MAT$/i.test(n)) && !/\b(?:OFICINA|FINANCEIRA|APLICADA|PRATICAS?)\b/i.test(n)) {
      return "MAT_MAT";
    }
    if ((/\bCIENC/i.test(n) || /^CN$/i.test(n)) && !/\b(?:SOCIAIS|COMPUTACAO|HUMANAS|PRATICAS?)\b/i.test(n)) {
      return "CNT_CIE";
    }
    if ((/\bHIST/i.test(n) || /^HIS$/i.test(n)) && !/\bARTE/i.test(n)) return "CHS_HIS";
    if (/\bGEOG/i.test(n) || /^GEO$/i.test(n)) return "CHS_GEO";
    if (/\bFILOS/i.test(n) || /^FIL$/i.test(n)) return "CHS_FIL";
    if ((/\bSOCIO/i.test(n) || /^SOC$/i.test(n)) && !/\bCIENCIAS\b/i.test(n)) return "CHS_SOC";
    if (/\bRELIG/i.test(n) || /^ER$/i.test(n)) return "ER_REL";
  }

  if (tipoUpper === "IFA" || tipoUpper === "PCA") return "IFA_ITINERARIO";
  if (tipoUpper === "PARTE_DIVERSIFICADA") return "PD_I";
  return "ELETIVA_CUSTOM";
}

/**
 * Classifica a ordem canônica da série/ano da turma:
 *  1..2   = Educação Infantil (1º/2º Período)
 *  11..15 = Ensino Fundamental Anos Iniciais (1º..5º Ano)
 *  16..19 = Ensino Fundamental Anos Finais (6º..9º Ano)
 *  21..23 = Ensino Médio (1ª..3ª Série / 1º..3º Ano EM)
 *  31..36 = EJA (Segmentos / Etapas)
 *  99     = Outra / Multisseriada
 */
export function inferirSerieOrdem({ etapa = "", serie = "", nome = "" } = {}) {
  const etp = normAscii(etapa);
  const ser = normAscii(serie);
  const nm = normAscii(nome);
  const ref = ser || nm;

  const isInfantil = etp.includes("INFANTIL") || etp.includes("CRECHE") || ref.includes("PERIODO") || ref.includes("INFANTIL");
  const isEja = etp.includes("EJA") || ref.includes("SEGMENTO") || ref.includes("EJA");
  const isMedio =
    etp.includes("MEDIO") ||
    ser.includes("SERIE") ||
    /\b[123]\s*SERIE\b/.test(nm) ||
    /^EM[I]?\s+[123]\b/.test(nm);

  if (isInfantil && ref.includes("PERIODO")) {
    const m = ref.match(/\b([12])\b/);
    if (m) return Number(m[1]);
  }

  if (isEja) {
    const m = ref.match(/\b([1-6])\b/);
    return m ? 30 + Number(m[1]) : 31;
  }

  if (isMedio) {
    const m = ref.match(/\b([123])\b/) || nm.match(/\b([123])\b/);
    if (m) return 20 + Number(m[1]);
  }

  const mFund = ref.match(/\b([1-9])\s*ANO\b/) || nm.match(/^([1-9])\b/);
  if (mFund) {
    const num = Number(mFund[1]);
    if (num >= 1 && num <= 9) {
      if ((num >= 1 && num <= 3) && isMedio) return 20 + num;
      return 10 + num; // 1º Ano = 11 .. 6º Ano = 16 .. 9º Ano = 19
    }
  }

  return 99;
}

export async function resolverEtapaIdESerieOrdem(
  conn,
  escolaId,
  { etapa = "", etapa_id = null, serie = "", nome = "" } = {}
) {
  const serieOrdem = inferirSerieOrdem({ etapa, serie, nome });
  let etapaIdResolvido = etapa_id ? Number(etapa_id) : null;

  if (etapaIdResolvido && Number.isInteger(etapaIdResolvido) && etapaIdResolvido > 0) {
    const [[chk]] = await conn.query(
      "SELECT id FROM etapas WHERE id = ? AND escola_id = ? LIMIT 1",
      [etapaIdResolvido, Number(escolaId)]
    );
    if (chk?.id) {
      return { etapa_id: Number(chk.id), serie_ordem: serieOrdem };
    }
    etapaIdResolvido = null;
  }

  const etapaNorm = normAscii(etapa);
  if (escolaId && etapaNorm) {
    const [etapasRows] = await conn.query(
      "SELECT id, nome, sigla FROM etapas WHERE escola_id = ? ORDER BY ativa DESC, ordem ASC, id ASC",
      [Number(escolaId)]
    );
    const exata = (etapasRows || []).find(
      (e) => normAscii(e.nome) === etapaNorm || (e.sigla && normAscii(e.sigla) === etapaNorm)
    );
    if (exata) {
      etapaIdResolvido = Number(exata.id);
    } else {
      const aproximada = (etapasRows || []).find((e) => {
        const en = normAscii(e.nome);
        return (
          (etapaNorm.includes("MEDIO") && en.includes("MEDIO")) ||
          (etapaNorm.includes("FUNDAMENTAL") && en.includes("FUNDAMENTAL")) ||
          (etapaNorm.includes("INFANTIL") && en.includes("INFANTIL")) ||
          (etapaNorm.includes("EJA") && en.includes("EJA"))
        );
      });
      if (aproximada) etapaIdResolvido = Number(aproximada.id);
    }
  }

  return { etapa_id: etapaIdResolvido, serie_ordem: serieOrdem };
}

/**
 * Resolve chaves estrangeiras canônicas (turma_id, disciplina_id) para um plano de avaliação,
 * mantendo compatibilidade total com turmas homônimas em turnos distintos e disciplinas mescladas.
 */
export async function resolverIdsRelacionaisPlano(
  conn,
  {
    escolaId,
    ano,
    turmaNome = "",
    turno = "",
    turmaId = null,
    disciplinaNome = "",
    disciplinaId = null,
    usuarioId = null,
  }
) {
  const escId = Number(escolaId);
  const anoNum = Number(ano) || getAnoLetivoAtual();
  let resolvedTurmaId = turmaId ? Number(turmaId) : null;
  let resolvedDiscId = disciplinaId ? Number(disciplinaId) : null;
  let resolvedTurno = String(turno || "").trim();

  if (resolvedTurmaId) {
    const [[tById]] = await conn.query(
      "SELECT id, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [resolvedTurmaId, escId]
    );
    if (tById?.id) {
      resolvedTurmaId = Number(tById.id);
      if (!resolvedTurno && tById.turno) resolvedTurno = String(tById.turno).trim();
    } else {
      resolvedTurmaId = null;
    }
  }

  if (!resolvedTurmaId && turmaNome) {
    const [tCand] = await conn.query(
      `SELECT t.id, t.turno,
              EXISTS(
                SELECT 1
                FROM usuarios u
                JOIN professores pr
                  ON pr.escola_id = u.escola_id
                 AND REPLACE(REPLACE(COALESCE(pr.cpf,''),'.',''),'-','') = REPLACE(REPLACE(COALESCE(u.cpf,''),'.',''),'-','')
                JOIN modulacao mo ON mo.professor_id = pr.id AND mo.turma_id = t.id
                WHERE u.id = ?
              ) AS eh_minha
         FROM turmas t
        WHERE t.escola_id = ?
          AND CAST(t.ano AS UNSIGNED) = ?
          AND CONVERT(TRIM(t.nome) USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(TRIM(?) USING utf8mb4) COLLATE utf8mb4_unicode_ci
        ORDER BY (
                   ? <> '' AND LOWER(TRIM(CONVERT(COALESCE(t.turno,'') USING utf8mb4))) COLLATE utf8mb4_unicode_ci
                   = LOWER(TRIM(CONVERT(? USING utf8mb4))) COLLATE utf8mb4_unicode_ci
                 ) DESC,
                 eh_minha DESC,
                 t.id ASC
        LIMIT 1`,
      [Number(usuarioId) || 0, escId, anoNum, String(turmaNome).trim(), resolvedTurno, resolvedTurno]
    );
    if (tCand?.length > 0) {
      resolvedTurmaId = Number(tCand[0].id);
      if (!resolvedTurno && tCand[0].turno) resolvedTurno = String(tCand[0].turno).trim();
    }
  }

  if (resolvedDiscId) {
    const [[dById]] = await conn.query(
      "SELECT COALESCE(mesclada_em, id) AS id_canon FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1",
      [resolvedDiscId, escId]
    );
    resolvedDiscId = dById?.id_canon ? Number(dById.id_canon) : null;
  }

  if (!resolvedDiscId && disciplinaNome) {
    const [[dCand]] = await conn.query(
      `SELECT COALESCE(d.mesclada_em, d.id) AS id_canon
         FROM disciplinas d
        WHERE d.escola_id = ?
          AND CONVERT(TRIM(d.nome) USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(TRIM(?) USING utf8mb4) COLLATE utf8mb4_unicode_ci
        ORDER BY (d.mesclada_em IS NULL) DESC, d.id DESC
        LIMIT 1`,
      [escId, String(disciplinaNome).trim()]
    );
    if (dCand?.id_canon) resolvedDiscId = Number(dCand.id_canon);
  }

  return {
    turma_id: resolvedTurmaId,
    disciplina_id: resolvedDiscId,
    turno_efetivo: resolvedTurno,
  };
}

export function normalizarAnoLetivoParam(val, fallback = null) {
  const n = Number(val);
  if (Number.isInteger(n) && n >= 2020 && n <= 2100) return n;
  return fallback != null ? Number(fallback) : getAnoLetivoAtual();
}

// ============================================================================
// MIGRAÇÃO AUTOMÁTICA E IDEMPOTENTE NO BOOT (Memoizada por processo)
// ============================================================================
let _onda1Promise = null;

async function tableExists(db, tableName) {
  const [rows] = await db.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
    [tableName]
  );
  return rows.length > 0;
}

async function getTableColumns(db, tableName) {
  const [rows] = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName]
  );
  return new Set((rows || []).map((r) => String(r.COLUMN_NAME)));
}

async function getTableIndexes(db, tableName) {
  const [rows] = await db.query(
    `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX
       FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [tableName]
  );
  const map = new Map();
  for (const r of rows || []) {
    const name = String(r.INDEX_NAME);
    if (!map.has(name)) {
      map.set(name, { name, unique: Number(r.NON_UNIQUE) === 0, columns: [] });
    }
    map.get(name).columns.push(String(r.COLUMN_NAME));
  }
  return map;
}

async function safeAddIndex(db, sql) {
  try {
    await db.query(sql);
  } catch (err) {
    if (err?.code !== "ER_DUP_KEYNAME" && err?.code !== "ER_DUP_ENTRY") {
      console.warn(`[ONDA1-2027] Aviso ao criar índice (${sql.slice(0, 80)}):`, err.message);
    }
  }
}

async function dropUniqueIndexesWithoutColumn(db, tableName, requiredCol) {
  const indexes = await getTableIndexes(db, tableName);
  for (const idx of indexes.values()) {
    if (idx.name === "PRIMARY" || !idx.unique) continue;
    if (!idx.columns.includes(requiredCol)) {
      try {
        await db.query(`ALTER TABLE \`${tableName}\` DROP INDEX \`${idx.name}\``);
        console.log(`[ONDA1-2027] Índice único legado '${idx.name}' removido de '${tableName}' ✅`);
      } catch (err) {
        console.warn(`[ONDA1-2027] Aviso ao remover índice '${idx.name}' de '${tableName}':`, err.message);
      }
    }
  }
}

async function _executarMigracaoOnda1(db) {
  const anoPadrao = getAnoLetivoAtual();

  // ── 1. DISCIPLINAS: codigo_canonico + backfill ────────────────────────────
  try {
    if (await tableExists(db, "disciplinas")) {
      const cols = await getTableColumns(db, "disciplinas");
      if (!cols.has("codigo_canonico")) {
        await db.query(`
          ALTER TABLE disciplinas
            ADD COLUMN codigo_canonico VARCHAR(40) DEFAULT NULL
            COMMENT 'Taxonomia canonica nacional BNCC/INEP (ex: CNT_FIS, LGG_EDF, MAT_MAT)'
            AFTER nome_oficial
        `);
        console.log("[ONDA1-2027] Coluna 'codigo_canonico' adicionada em 'disciplinas' ✅");
      }
      const idxs = await getTableIndexes(db, "disciplinas");
      if (!idxs.has("idx_disc_escola_canon")) {
        await safeAddIndex(db, "ALTER TABLE disciplinas ADD INDEX idx_disc_escola_canon (escola_id, codigo_canonico)");
      }

      const [pendentesDisc] = await db.query(
        `SELECT id, nome, nome_oficial, tipo, codigo_canonico
           FROM disciplinas
          WHERE codigo_canonico IS NULL
             OR TRIM(codigo_canonico) = ''
             OR (
               codigo_canonico IN ('MAT_MAT', 'LGG_LP', 'PD_I', 'ELETIVA_CUSTOM')
               AND (
                 UPPER(nome) LIKE '%PRATICA%'
                 OR UPPER(nome) LIKE '%PRÁTICA%'
                 OR UPPER(nome) LIKE '%INTEGRADOR%'
                 OR UPPER(nome) LIKE '%OFICINA%'
                 OR UPPER(nome) LIKE '%COMPUTA%'
                 OR UPPER(nome) LIKE '%DIGITAL%'
                 OR UPPER(nome) LIKE '%MIDIAT%'
                 OR UPPER(nome) LIKE '%POLITIC%'
                 OR UPPER(nome) LIKE '%POLÍTIC%'
                 OR UPPER(nome) LIKE '%CIDADAN%'
                 OR UPPER(nome) LIKE '%DIREITOS HUMANOS%'
               )
             )`
      );
      if (pendentesDisc.length > 0) {
        const porCodigo = new Map();
        for (const d of pendentesDisc) {
          const cod = inferirCodigoCanonicoDisciplina({
            nome: d.nome,
            nome_oficial: d.nome_oficial,
            tipo: d.tipo,
          });
          if (cod !== d.codigo_canonico) {
            if (!porCodigo.has(cod)) porCodigo.set(cod, []);
            porCodigo.get(cod).push(Number(d.id));
          }
        }
        let corrigidas = 0;
        for (const [cod, ids] of porCodigo.entries()) {
          await db.query("UPDATE disciplinas SET codigo_canonico = ? WHERE id IN (?)", [cod, ids]);
          corrigidas += ids.length;
        }
        if (corrigidas > 0) {
          console.log(`[ONDA1-2027] Backfill codigo_canonico concluído em ${corrigidas} disciplina(s) ✅`);
        }
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de disciplinas:", err.message);
  }

  // ── 2. TURMAS: etapa_id + serie_ordem + backfill ──────────────────────────
  try {
    if (await tableExists(db, "turmas")) {
      const cols = await getTableColumns(db, "turmas");
      const alters = [];
      if (!cols.has("etapa_id")) {
        alters.push("ADD COLUMN etapa_id INT NULL DEFAULT NULL AFTER etapa");
      }
      if (!cols.has("serie_ordem")) {
        alters.push("ADD COLUMN serie_ordem TINYINT UNSIGNED DEFAULT NULL COMMENT 'Ordem canonica da serie (1..2 Inf, 11..19 Fund, 21..23 EM, 31+ EJA)' AFTER serie");
      }
      if (alters.length > 0) {
        await db.query(`ALTER TABLE turmas ${alters.join(", ")}`);
        console.log("[ONDA1-2027] Colunas canônicas adicionadas em 'turmas' ✅");
      }
      const idxs = await getTableIndexes(db, "turmas");
      if (!idxs.has("idx_turmas_escola_ano")) {
        await safeAddIndex(db, "ALTER TABLE turmas ADD INDEX idx_turmas_escola_ano (escola_id, ano)");
      }

      const [turmasSemCanon] = await db.query(
        "SELECT id, escola_id, nome, etapa, etapa_id, serie, serie_ordem FROM turmas WHERE serie_ordem IS NULL OR (etapa_id IS NULL AND etapa IS NOT NULL AND TRIM(etapa) <> '')"
      );
      if (turmasSemCanon.length > 0) {
        const [todasEtapas] = await db.query("SELECT id, escola_id, nome, sigla FROM etapas").catch(() => [[]]);
        const etapasPorEscola = new Map();
        for (const e of todasEtapas || []) {
          const k = Number(e.escola_id);
          if (!etapasPorEscola.has(k)) etapasPorEscola.set(k, []);
          etapasPorEscola.get(k).push(e);
        }

        for (const t of turmasSemCanon) {
          const sOrdem = t.serie_ordem != null ? Number(t.serie_ordem) : inferirSerieOrdem(t);
          let eId = t.etapa_id != null ? Number(t.etapa_id) : null;
          if (!eId && t.etapa) {
            const listaE = etapasPorEscola.get(Number(t.escola_id)) || [];
            const etpN = normAscii(t.etapa);
            const match =
              listaE.find((e) => normAscii(e.nome) === etpN || (e.sigla && normAscii(e.sigla) === etpN)) ||
              listaE.find((e) => {
                const en = normAscii(e.nome);
                return (
                  (etpN.includes("MEDIO") && en.includes("MEDIO")) ||
                  (etpN.includes("FUNDAMENTAL") && en.includes("FUNDAMENTAL")) ||
                  (etpN.includes("INFANTIL") && en.includes("INFANTIL")) ||
                  (etpN.includes("EJA") && en.includes("EJA"))
                );
              });
            if (match) eId = Number(match.id);
          }
          if (sOrdem !== t.serie_ordem || eId !== t.etapa_id) {
            await db.query("UPDATE turmas SET etapa_id = ?, serie_ordem = ? WHERE id = ?", [eId, sOrdem, t.id]);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de turmas:", err.message);
  }

  // ── 3. PLANOS_AVALIACAO: turma_id + disciplina_id + backfill set-based ────
  try {
    if (await tableExists(db, "planos_avaliacao")) {
      const cols = await getTableColumns(db, "planos_avaliacao");
      const alters = [];
      if (!cols.has("turma_id")) {
        alters.push("ADD COLUMN turma_id INT NULL DEFAULT NULL AFTER turmas");
      }
      if (!cols.has("disciplina_id")) {
        alters.push("ADD COLUMN disciplina_id INT NULL DEFAULT NULL AFTER disciplina");
      }
      if (alters.length > 0) {
        await db.query(`ALTER TABLE planos_avaliacao ${alters.join(", ")}`);
        console.log("[ONDA1-2027] Colunas 'turma_id' e 'disciplina_id' adicionadas em 'planos_avaliacao' ✅");
      }
      const idxs = await getTableIndexes(db, "planos_avaliacao");
      if (!idxs.has("idx_planos_relacional")) {
        await safeAddIndex(
          db,
          "ALTER TABLE planos_avaliacao ADD INDEX idx_planos_relacional (escola_id, ano, turma_id, disciplina_id)"
        );
      }

      await db.query(`
        UPDATE planos_avaliacao pa
           SET pa.disciplina_id = (
             SELECT COALESCE(d.mesclada_em, d.id)
               FROM disciplinas d
              WHERE d.escola_id = pa.escola_id
                AND CONVERT(TRIM(d.nome) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                    = CONVERT(TRIM(pa.disciplina) USING utf8mb4) COLLATE utf8mb4_unicode_ci
              ORDER BY (d.mesclada_em IS NULL) DESC, d.id DESC
              LIMIT 1
           )
         WHERE pa.disciplina_id IS NULL
           AND pa.disciplina IS NOT NULL
           AND TRIM(pa.disciplina) <> ''
      `);

      await db.query(`
        UPDATE planos_avaliacao pa
           SET pa.turma_id = (
             SELECT t.id
               FROM turmas t
              WHERE t.escola_id = pa.escola_id
                AND CAST(t.ano AS UNSIGNED) = CAST(pa.ano AS UNSIGNED)
                AND CONVERT(TRIM(t.nome) USING utf8mb4) COLLATE utf8mb4_unicode_ci
                    = CONVERT(TRIM(pa.turmas) USING utf8mb4) COLLATE utf8mb4_unicode_ci
              ORDER BY (
                LOWER(TRIM(CONVERT(COALESCE(t.turno, '') USING utf8mb4))) COLLATE utf8mb4_unicode_ci
                = LOWER(TRIM(CONVERT(COALESCE(pa.turno, '') USING utf8mb4))) COLLATE utf8mb4_unicode_ci
              ) DESC, t.id ASC
              LIMIT 1
           )
         WHERE pa.turma_id IS NULL
           AND pa.turmas IS NOT NULL
           AND TRIM(pa.turmas) <> ''
      `);
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de planos_avaliacao:", err.message);
  }

  // ── 4. PROFESSOR_VINCULOS: ano_letivo + índices multi-ano FK-safe ─────────
  try {
    if (await tableExists(db, "professor_vinculos")) {
      const cols = await getTableColumns(db, "professor_vinculos");
      if (!cols.has("semestre")) {
        await db.query("ALTER TABLE professor_vinculos ADD COLUMN semestre TINYINT NOT NULL DEFAULT 0");
      }
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE professor_vinculos ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER escola_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'professor_vinculos' ✅");
      }
      const idxsBefore = await getTableIndexes(db, "professor_vinculos");
      if (!idxsBefore.has("idx_pv_professor")) {
        await safeAddIndex(db, "ALTER TABLE professor_vinculos ADD INDEX idx_pv_professor (professor_id)");
      }
      if (!idxsBefore.has("idx_pv_escola_ano_turno")) {
        await safeAddIndex(
          db,
          "ALTER TABLE professor_vinculos ADD INDEX idx_pv_escola_ano_turno (escola_id, ano_letivo, turno)"
        );
      }
      await dropUniqueIndexesWithoutColumn(db, "professor_vinculos", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "professor_vinculos");
      if (!idxsAfter.has("uk_pv_ano_sem")) {
        await safeAddIndex(
          db,
          "ALTER TABLE professor_vinculos ADD UNIQUE KEY uk_pv_ano_sem (professor_id, escola_id, ano_letivo, turno, disciplina_id, etapa_id, semestre)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de professor_vinculos:", err.message);
  }

  // ── 5. ESCOLA_CONFIGURACAO_GRADE: ano_letivo + uq (escola_id, ano_letivo) ─
  try {
    if (await tableExists(db, "escola_configuracao_grade")) {
      const cols = await getTableColumns(db, "escola_configuracao_grade");
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE escola_configuracao_grade ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER escola_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'escola_configuracao_grade' ✅");
      }
      const idxsBefore = await getTableIndexes(db, "escola_configuracao_grade");
      if (!idxsBefore.has("idx_ecg_escola")) {
        await safeAddIndex(db, "ALTER TABLE escola_configuracao_grade ADD INDEX idx_ecg_escola (escola_id)");
      }
      await dropUniqueIndexesWithoutColumn(db, "escola_configuracao_grade", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "escola_configuracao_grade");
      if (!idxsAfter.has("uq_escola_cfg_grade_ano")) {
        // Deduplica eventuais linhas legadas repetidas antes de aplicar UNIQUE KEY
        await db.query(`
          DELETE e1 FROM escola_configuracao_grade e1
          INNER JOIN escola_configuracao_grade e2
            ON e1.escola_id = e2.escola_id
           AND e1.ano_letivo = e2.ano_letivo
           AND e1.id < e2.id
        `).catch(() => {});
        await safeAddIndex(
          db,
          "ALTER TABLE escola_configuracao_grade ADD UNIQUE KEY uq_escola_cfg_grade_ano (escola_id, ano_letivo)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de escola_configuracao_grade:", err.message);
  }

  // ── 6. GRADE_RESULTADO: ano_letivo + índice (escola_id, ano_letivo, turno, status)
  try {
    if (await tableExists(db, "grade_resultado")) {
      const cols = await getTableColumns(db, "grade_resultado");
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE grade_resultado ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER escola_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'grade_resultado' ✅");
      }
      await dropUniqueIndexesWithoutColumn(db, "grade_resultado", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "grade_resultado");
      if (!idxsAfter.has("idx_gr_escola_ano_turno_status")) {
        await safeAddIndex(
          db,
          "ALTER TABLE grade_resultado ADD INDEX idx_gr_escola_ano_turno_status (escola_id, ano_letivo, turno, status)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de grade_resultado:", err.message);
  }

  // ── 7. GRADE_DISPONIBILIDADES: ano_letivo + uq_disp_ano FK-safe ───────────
  try {
    if (await tableExists(db, "grade_disponibilidades")) {
      const cols = await getTableColumns(db, "grade_disponibilidades");
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE grade_disponibilidades ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER escola_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'grade_disponibilidades' ✅");
      }
      const idxsBefore = await getTableIndexes(db, "grade_disponibilidades");
      if (!idxsBefore.has("idx_disp_professor")) {
        await safeAddIndex(db, "ALTER TABLE grade_disponibilidades ADD INDEX idx_disp_professor (professor_id)");
      }
      await dropUniqueIndexesWithoutColumn(db, "grade_disponibilidades", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "grade_disponibilidades");
      if (!idxsAfter.has("uq_disp_ano")) {
        await safeAddIndex(
          db,
          "ALTER TABLE grade_disponibilidades ADD UNIQUE KEY uq_disp_ano (escola_id, professor_id, turno, dia_semana, ano_letivo)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de grade_disponibilidades:", err.message);
  }

  // ── 8. GRADE_PREFERENCIAS_PROFESSOR: ano_letivo + uq_prof_turno_ano FK-safe
  try {
    if (await tableExists(db, "grade_preferencias_professor")) {
      const cols = await getTableColumns(db, "grade_preferencias_professor");
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE grade_preferencias_professor ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER professor_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'grade_preferencias_professor' ✅");
      }
      const idxsBefore = await getTableIndexes(db, "grade_preferencias_professor");
      if (!idxsBefore.has("idx_pref_professor")) {
        await safeAddIndex(db, "ALTER TABLE grade_preferencias_professor ADD INDEX idx_pref_professor (professor_id)");
      }
      await dropUniqueIndexesWithoutColumn(db, "grade_preferencias_professor", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "grade_preferencias_professor");
      if (!idxsAfter.has("uq_prof_turno_ano")) {
        await safeAddIndex(
          db,
          "ALTER TABLE grade_preferencias_professor ADD UNIQUE KEY uq_prof_turno_ano (professor_id, turno, ano_letivo)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de grade_preferencias_professor:", err.message);
  }

  // ── 9. GRADE_BASE: ano_letivo + uq_grade_base_ano FK-safe ─────────────────
  try {
    if (await tableExists(db, "grade_base")) {
      const cols = await getTableColumns(db, "grade_base");
      if (!cols.has("ano_letivo")) {
        await db.query(
          `ALTER TABLE grade_base ADD COLUMN ano_letivo SMALLINT UNSIGNED NOT NULL DEFAULT ${Number(anoPadrao)} AFTER escola_id`
        );
        console.log("[ONDA1-2027] Coluna 'ano_letivo' adicionada em 'grade_base' ✅");
      }
      const idxsBefore = await getTableIndexes(db, "grade_base");
      if (!idxsBefore.has("idx_gb_escola")) {
        await safeAddIndex(db, "ALTER TABLE grade_base ADD INDEX idx_gb_escola (escola_id)");
      }
      await dropUniqueIndexesWithoutColumn(db, "grade_base", "ano_letivo");
      const idxsAfter = await getTableIndexes(db, "grade_base");
      if (!idxsAfter.has("uq_grade_base_ano")) {
        await safeAddIndex(
          db,
          "ALTER TABLE grade_base ADD UNIQUE KEY uq_grade_base_ano (escola_id, ano_letivo, turno, dia_semana, periodo_ordem)"
        );
      }
    }
  } catch (err) {
    console.warn("[ONDA1-2027] Aviso na migração de grade_base:", err.message);
  }

  // ── 10. ISOLAMENTO DE EXCLUSÃO DE PROFESSORES POR ANO LETIVO ──────────────
  // Usa exclusivamente tabelas auxiliares independentes (ZERO ALTER na tabela legada `professores`,
  // evitando falhas de DDL por datas '0000-00-00' do legado MySQL 5.7 -> MySQL 8).
  await ensureProfessorIsolamentoTables(db);
}

let _profIsolamentoPromise = null;

export async function ensureProfessorIsolamentoTables(db) {
  if (_profIsolamentoPromise) return _profIsolamentoPromise;

  _profIsolamentoPromise = (async () => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS professor_anos_excluidos (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NOT NULL,
        professor_id INT NOT NULL,
        ano_letivo SMALLINT UNSIGNED NOT NULL,
        excluido_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_prof_ano_excluido (escola_id, professor_id, ano_letivo),
        INDEX idx_pae_escola_ano (escola_id, ano_letivo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db.query(`
      CREATE TABLE IF NOT EXISTS professor_ano_origem (
        escola_id INT NOT NULL,
        professor_id INT NOT NULL,
        criado_ano_letivo SMALLINT UNSIGNED NOT NULL,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (escola_id, professor_id),
        INDEX idx_pao_escola_ano (escola_id, criado_ano_letivo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  })().catch((err) => {
    _profIsolamentoPromise = null;
    console.warn("[ONDA1-2027] Aviso ao garantir tabelas de isolamento de professores:", err?.message || err);
  });

  return _profIsolamentoPromise;
}

/**
 * Decide determinísticamente se a exclusão de um professor em `anoAlvo` deve apenas
 * isolá-lo/ocultá-lo naquele ano (preservando outros anos letivos intactos) ou remover
 * fisicamente o registro quando criado exclusivamente em `anoAlvo` sem vínculos externos.
 */
export function decidirModoExclusaoProfessorAno({
  criadoAnoLetivo = null,
  anoAlvo,
  anoVigente,
  temDadosEmOutroAno = false,
} = {}) {
  if (temDadosEmOutroAno) return "ISOLAR_NO_ANO";
  const anoCriacaoEfetivo = Number(criadoAnoLetivo) || Number(anoVigente);
  if (Number(anoAlvo) !== anoCriacaoEfetivo) return "ISOLAR_NO_ANO";
  return "EXCLUIR_DEFINITIVO";
}

export function ensureOnda1Schema2027(db) {
  if (!_onda1Promise) {
    _onda1Promise = _executarMigracaoOnda1(db).catch((err) => {
      console.warn("[ONDA1-2027] Erro não-crítico no ensureOnda1Schema2027:", err?.message || err);
    });
  }
  return _onda1Promise;
}
