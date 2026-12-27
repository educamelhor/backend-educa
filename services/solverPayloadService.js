// apps/educa-backend/services/solverPayloadService.js
// =====================================================
// Consolida grade_base, turmas, demanda, modulação,
// disponibilidades e preferencias em 1 payload.
// =====================================================
//
// ✅ PASSO 3.1 — (Novo) Incluir Configurações Pedagógicas no payload do solver
// - Busca em grade_config_pedagogica (regras_json)
// - Injeta em payload.config_pedagogica
// - Mantém compatibilidade: se ano_ref não vier, usa defaults
// =====================================================

import pool from "../db.js";
import { resolverVigenciaLetiva, resolverHorariosReaisPorTurno, getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";
import { normalizarAnoLetivoParam } from "./onda1Fundacao2027Service.js";
import {
  deduplicarDemandaTurmaCargasRows,
  deduplicarModulacaoTurnoRows,
  reconciliarCargasEModulacaoAnuais,
} from "../utils/reconciliarCargasAnuaisHelper.js";
import {
  buildBlocosSimultaneosConsolidados,
  clusterizarPolosDeAgrupamento,
  fetchRestricoesInterTurnosPorCpf,
  normalizarRecursosFisicos,
} from "./solverEtapa3Helper.js";

function toInt(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function normTurno(t) {
  return String(t || "").trim().toLowerCase();
}
function normAnoRef(v) {
  // Ano ref pode vir como number/string; mantemos string para query e payload
  const s = String(v ?? "").trim();
  return s;
}

// ---------------------- grade_base -------------------
async function fetchGradeBase(escolaId, turno, anoLetivo = null) {
  const anoVal = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());
  let [rows] = await pool.query(
    `SELECT dia_semana, periodo_ordem,
            TIME_FORMAT(hora_inicio,'%H:%i') AS hora_inicio,
            TIME_FORMAT(hora_fim,'%H:%i')   AS hora_fim
       FROM grade_base
      WHERE escola_id=? AND ano_letivo=? AND turno=?
      ORDER BY dia_semana, periodo_ordem`,
    [escolaId, anoVal, turno]
  );

  if (!rows.length) {
    const [fbRows] = await pool.query(
      `SELECT dia_semana, periodo_ordem,
              TIME_FORMAT(hora_inicio,'%H:%i') AS hora_inicio,
              TIME_FORMAT(hora_fim,'%H:%i')   AS hora_fim
         FROM grade_base
        WHERE escola_id=? AND turno=?
          AND ano_letivo = (
            SELECT MAX(gb2.ano_letivo) FROM grade_base gb2 WHERE gb2.escola_id=? AND gb2.turno=?
          )
        ORDER BY dia_semana, periodo_ordem`,
      [escolaId, turno, escolaId, turno]
    );
    rows = fbRows;
  }

  const base = {};
  for (const r of rows) {
    const d = toInt(r.dia_semana);
    if (!base[d]) base[d] = [];
    base[d].push({
      ordem: toInt(r.periodo_ordem),
      inicio: r.hora_inicio,
      fim: r.hora_fim,
    });
  }
  return base; // {1:[{ordem,inicio,fim},...], ...}
}

// ---------------------- turmas -----------------------
async function fetchTurmas(escolaId, turno, turmaIds) {
  const ids = (turmaIds || [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return [];

  const placeholders = ids.map(() => "?").join(",");
  const [rows] = await pool.query(
    `SELECT id, nome, etapa, serie, turno, regime
       FROM turmas
      WHERE escola_id=? AND LOWER(turno)=LOWER(?) AND id IN (${placeholders})
      ORDER BY serie, nome`,
    [escolaId, turno, ...ids]
  );

  return rows.map((r) => ({
    id: toInt(r.id),
    nome: r.nome,
    etapa: r.etapa,
    serie: r.serie,
    turno: r.turno,
    regime: r.regime || "anual",
  }));
}

// ---------------------- demanda (turma_cargas) -------
async function fetchDemanda(escolaId, turno, turmaIds, semestre = 1) {
  const ids = (turmaIds || [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return [];

  const semNum = toInt(semestre, 1) || 1;
  const placeholders = ids.map(() => "?").join(",");
  const [rawRows] = await pool.query(
    `SELECT tc.id, tc.turma_id, tc.disciplina_id, tc.semestre, d.nome AS disciplina_nome, (tc.carga+0) AS carga, t.nome AS turma_nome
       FROM turma_cargas tc
       JOIN turmas t ON t.id = tc.turma_id
       JOIN disciplinas d ON d.id = tc.disciplina_id
      WHERE tc.escola_id=?
        AND LOWER(t.turno)=LOWER(?)
        AND tc.turma_id IN (${placeholders})
        AND (LOWER(COALESCE(t.regime, 'anual')) <> 'semestral' OR tc.semestre IS NULL OR tc.semestre = 0 OR tc.semestre = ?)
      ORDER BY t.nome, d.nome, tc.id ASC`,
    [escolaId, turno, ...ids, semNum]
  );

  const dedup = deduplicarDemandaTurmaCargasRows(rawRows, semNum);
  return dedup
    .filter((r) => toInt(r.carga) > 0)
    .map((r) => ({
      turma_id: toInt(r.turma_id),
      disciplina_id: toInt(r.disciplina_id),
      disciplina_nome: r.disciplina_nome,
      carga: toInt(r.carga),
    }));
}

// ---------------------- modulação --------------------
async function fetchModulacao(escolaId, turmaIds, semestre = 1) {
  const ids = (turmaIds || [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return [];

  const semNum = toInt(semestre, 1) || 1;
  const placeholders = ids.map(() => "?").join(",");
  const [rawRows] = await pool.query(
    `SELECT m.id, m.professor_id, m.turma_id, m.disciplina_id, m.aulas, m.semestre, p.nome AS professor_nome
       FROM modulacao m
       JOIN professores p ON p.id = m.professor_id
       LEFT JOIN turmas t ON t.id = m.turma_id
      WHERE m.escola_id=?
        AND m.turma_id IN (${placeholders})
        AND (
          LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          OR m.semestre IS NULL
          OR m.semestre = 0
          OR m.semestre = ?
          OR (
            NOT EXISTS (
              SELECT 1 FROM modulacao m2
              WHERE m2.escola_id = m.escola_id
                AND m2.turma_id = m.turma_id
                AND m2.disciplina_id = m.disciplina_id
                AND m2.semestre = ?
            )
            AND EXISTS (
              SELECT 1 FROM professor_vinculos pv0
              WHERE pv0.professor_id = p.id
                AND pv0.disciplina_id = m.disciplina_id
                AND LOWER(pv0.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
                AND pv0.escola_id = p.escola_id
                AND pv0.ano_letivo = CAST(t.ano AS UNSIGNED)
                AND (pv0.semestre = 0 OR pv0.semestre IS NULL)
            )
            AND NOT EXISTS (
              SELECT 1 FROM professor_vinculos pvs
              WHERE pvs.professor_id = p.id
                AND pvs.disciplina_id = m.disciplina_id
                AND LOWER(pvs.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
                AND pvs.escola_id = p.escola_id
                AND pvs.ano_letivo = CAST(t.ano AS UNSIGNED)
                AND pvs.semestre IN (1, 2)
            )
          )
        )
      ORDER BY m.id ASC`,
    [escolaId, ...ids, semNum, semNum]
  );

  const rows = deduplicarModulacaoTurnoRows(rawRows, semNum);
  return rows.map((r) => ({
    professor_id: toInt(r.professor_id),
    turma_id: toInt(r.turma_id),
    disciplina_id: toInt(r.disciplina_id),
    aulas: toInt(r.aulas, 0),
    professor_nome: r.professor_nome,
  }));
}

// ---------------------- disponibilidades -------------
async function fetchDisponibilidades(escolaId, turno, profIdsOpt = [], anoLetivo = null) {
  const anoVal = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());
  let sql = `
    SELECT professor_id,
           dia_semana AS dia,
           COALESCE(status,'livre') AS status_padrao,
           periodos AS periodos_json
      FROM grade_disponibilidades
     WHERE escola_id=? AND ano_letivo=? AND LOWER(turno)=LOWER(?)`;
  const params = [escolaId, anoVal, turno];

  if (Array.isArray(profIdsOpt) && profIdsOpt.length) {
    const placeholders = profIdsOpt.map(() => "?").join(",");
    sql += ` AND professor_id IN (${placeholders})`;
    params.push(...profIdsOpt);
  }

  const [rows] = await pool.query(sql, params);

  const out = [];
  for (const r of rows) {
    let arr = [];
    try {
      if (typeof r.periodos_json === "string") {
        arr = JSON.parse(r.periodos_json || "[]");
      } else if (r.periodos_json && Buffer.isBuffer(r.periodos_json)) {
        arr = JSON.parse(r.periodos_json.toString("utf8") || "[]");
      } else if (Array.isArray(r.periodos_json)) {
        arr = r.periodos_json;
      } else if (r.periodos_json && typeof r.periodos_json === "object") {
        arr = r.periodos_json;
      }
    } catch {
      arr = [];
    }

    for (const it of arr) {
      const ordemNum = toInt(it?.ordem, NaN);
      if (!Number.isFinite(ordemNum)) continue;
      out.push({
        professor_id: toInt(r.professor_id),
        dia: toInt(r.dia),
        ordem: ordemNum,
        periodo: ordemNum,
        status: String(it?.status || r.status_padrao || "livre").toLowerCase(),
      });
    }
  }
  return out; // [{professor_id,dia,ordem,periodo,status}]
}

// ---------------------- preferencias -----------------
async function fetchPreferencias(escolaId, turno, profIdsOpt = [], anoLetivo = null, escolaPrefereDuplas = true) {
  const anoVal = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());
  let sql = `
    SELECT professor_id,
           prefere_aula_dupla,
           prefere_aula_unica,
           evitar_janela_interna,
           janela_no_inicio_ok,
           janela_no_fim_ok,
           max_slots_mesma_turma_dia,
           COALESCE(JSON_EXTRACT(regras_json,'$'), JSON_OBJECT()) AS regras_json
      FROM grade_preferencias_professor
     WHERE ano_letivo=? AND LOWER(turno)=LOWER(?)`;
  const params = [anoVal, turno];

  if (Array.isArray(profIdsOpt) && profIdsOpt.length) {
    const placeholders = profIdsOpt.map(() => "?").join(",");
    sql += ` AND professor_id IN (${placeholders})`;
    params.push(...profIdsOpt);
  }

  sql += ` AND professor_id IN (SELECT id FROM professores WHERE escola_id=?)`;
  params.push(escolaId);

  const [rows] = await pool.query(sql, params);

  const map = new Map();
  for (const r of rows) {
    let obj = {};
    try {
      if (typeof r.regras_json === "string") {
        obj = JSON.parse(r.regras_json || "{}") || {};
      } else if (Buffer.isBuffer(r.regras_json)) {
        obj = JSON.parse(r.regras_json.toString("utf8") || "{}") || {};
      } else if (r.regras_json && typeof r.regras_json === "object") {
        obj = { ...r.regras_json };
      }
    } catch {
      obj = {};
    }

    const modoJson = String(obj.modo_aulas_duplas || "").trim().toLowerCase();
    let modoAulasDuplas = escolaPrefereDuplas ? "prioritario" : "simples";
    if (["simples", "prioritario", "obrigatorio"].includes(modoJson)) {
      modoAulasDuplas = modoJson;
    } else if (r.prefere_aula_unica) {
      modoAulasDuplas = "simples";
    } else if (r.prefere_aula_dupla) {
      modoAulasDuplas = "prioritario";
    }

    const autorizarDuplaRecreio =
      modoAulasDuplas === "obrigatorio" ? Boolean(obj.autorizar_dupla_recreio) : false;

    obj.modo_aulas_duplas = modoAulasDuplas;
    obj.obrigatorio_aula_dupla = modoAulasDuplas === "obrigatorio";
    obj.autorizar_dupla_recreio = autorizarDuplaRecreio;
    obj.prefere_aula_unica = modoAulasDuplas === "simples";
    obj.prefere_aula_dupla = modoAulasDuplas !== "simples";
    obj.evitar_janela_interna = !!r.evitar_janela_interna;
    obj.janela_no_inicio_ok = r.janela_no_inicio_ok !== undefined ? !!r.janela_no_inicio_ok : true;
    obj.janela_no_fim_ok = r.janela_no_fim_ok !== undefined ? !!r.janela_no_fim_ok : true;
    obj.max_slots_mesma_turma_dia = toInt(r.max_slots_mesma_turma_dia, 2) || 2;
    map.set(toInt(r.professor_id), obj);
  }
  return map; // Map<prof_id, regras_json>
}

// ---------------------- config da escola (turnos, dias, periodos, regras_gerais) -----
async function fetchEscolaConfigGrade(escolaId, turnoNorm, anoLetivo = null) {
  try {
    const anoVal = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());
    const [[row]] = await pool.query(
      `SELECT ano_letivo, turnos, dias_semana, periodos
         FROM escola_configuracao_grade
        WHERE escola_id = ?
        ORDER BY (ano_letivo = ?) DESC, ano_letivo DESC
        LIMIT 1`,
      [escolaId, anoVal]
    );
    if (!row) {
      return {
        dias_semana: [1, 2, 3, 4, 5],
        periodos_por_dia: 6,
        regras_gerais: null,
      };
    }

    const parseSafe = (raw, fb) => {
      try {
        if (typeof raw === "string") return JSON.parse(raw);
        if (Buffer.isBuffer(raw)) return JSON.parse(raw.toString("utf8"));
        if (raw && typeof raw === "object") return raw;
      } catch {}
      return fb;
    };

    const diasSemana = parseSafe(row.dias_semana, [1, 2, 3, 4, 5]);
    const periodosObj = parseSafe(row.periodos, {});
    let regrasGerais = null;
    if (periodosObj?._regras_gerais && typeof periodosObj._regras_gerais === "object") {
      regrasGerais = {};
      for (const [k, v] of Object.entries(periodosObj._regras_gerais)) {
        if (k.startsWith("_") && k !== "_intervalos_governanca") continue;
        regrasGerais[k] = v;
      }
    }
    if (regrasGerais && Number(row.ano_letivo) !== anoVal) {
      regrasGerais = { ...regrasGerais, blocos_simultaneos: [] };
    }
    const periodosPorDia = toInt(periodosObj?.[turnoNorm], 0) || 6;

    return {
      dias_semana: Array.isArray(diasSemana) && diasSemana.length ? diasSemana.map(Number) : [1, 2, 3, 4, 5],
      periodos_por_dia: periodosPorDia,
      regras_gerais: regrasGerais,
    };
  } catch {
    return {
      dias_semana: [1, 2, 3, 4, 5],
      periodos_por_dia: 6,
      regras_gerais: null,
    };
  }
}

// ---------------------- slots fixos (Horário Manual / locked=1) -------------
async function fetchSlotsFixos(escolaId, turnoNorm, turmaIds, anoLetivo = null) {
  try {
    const anoVal = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());
    const [resultados] = await pool.query(
      `SELECT id, status
         FROM grade_resultado
        WHERE escola_id = ? AND ano_letivo = ? AND turno = ? AND status IN ('rascunho', 'publicado')
        ORDER BY FIELD(status, 'rascunho', 'publicado')`,
      [escolaId, anoVal, turnoNorm]
    );
    if (!resultados || resultados.length === 0) return [];

    const idsSet = new Set((turmaIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0));

    for (const res of resultados) {
      const [[cntRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM grade_slot WHERE resultado_id = ?`,
        [res.id]
      );
      const totalSlots = Number(cntRow?.total || 0);
      if (totalSlots === 0) continue;

      const [slots] = await pool.query(
        `SELECT
           gs.turma_id,
           gs.dia_semana AS dia,
           gs.periodo_ordem AS ordem,
           gs.disciplina_id,
           gs.professor_id,
           gs.origem,
           gs.locked
         FROM grade_slot gs
        WHERE gs.resultado_id = ?
          AND gs.locked = 1`,
        [res.id]
      );

      // Se a grade ativa possui slots (mesmo que 0 estejam fixados com locked=1),
      // respeita o estado atual dela sem cair para registros anteriores.
      return (slots || []).map(s => {
        const tid = toInt(s.turma_id);
        return {
          turma_id: tid,
          dia: toInt(s.dia),
          ordem: toInt(s.ordem),
          disciplina_id: toInt(s.disciplina_id),
          professor_id: toInt(s.professor_id),
          origem: s.origem || "manual",
          locked: true,
          in_scope: idsSet.size === 0 || idsSet.has(tid),
        };
      });
    }
    return [];
  } catch {
    return [];
  }
}

// ---------------------- config pedagógica (novo) -----
function defaultConfigPedagogica() {
  return {
    nivel: "fundamental_II",
    regras: {
      // RC-01 (já existente no front)
      rc01_distribuicao_disciplina: {
        modo: "soft", // soft | hard
        max_consecutivas: 2,
      },

      // RC-02 (novo)
      rc02_max_aulas_por_dia_disciplina: {
        modo: "soft", // soft | hard
        max_por_dia_padrao: 3,
        por_disciplina: {},
      },
    },
  };
}

async function fetchConfigPedagogica(escolaId, turnoNorm, anoRefNorm, nivel = "fundamental_II") {
  // Se ano não foi informado no fluxo, retornamos defaults para manter compatibilidade.
  if (!anoRefNorm) return defaultConfigPedagogica();

  const [rows] = await pool.query(
    `SELECT nivel, regras_json
       FROM grade_config_pedagogica
      WHERE escola_id=? AND turno=? AND ano_ref=? AND nivel=?
      LIMIT 1`,
    [escolaId, turnoNorm, anoRefNorm, nivel]
  );

  if (!rows?.length) return defaultConfigPedagogica();

  const row = rows[0] || {};
  let regras = {};
  try {
    regras =
      typeof row.regras_json === "string"
        ? JSON.parse(row.regras_json || "{}")
        : row.regras_json || {};
  } catch {
    regras = {};
  }

  // Mescla com defaults para compatibilidade (caso falte RC-01 ou RC-02 no BD)
  const def = defaultConfigPedagogica();
  return {
    nivel: row.nivel || def.nivel,
    regras: {
      ...(def.regras || {}),
      ...(regras || {}),
    },
  };
}

// ---------------------- agrupamentos (IFA / PCA / Eletiva / PD) ------------
export async function fetchAgrupamentos(escolaId, turnoNorm, turmaIds, semestre = 1, anoLetivo = null) {
  try {
    const semNum = toInt(semestre, 1) || 1;
    const anoAtual = normalizarAnoLetivoParam(anoLetivo, getAnoLetivoAtual());

    const [agrRows] = await pool.query(
      `SELECT id, nome, tipo, turno, semestre, etapa_id, origem_disciplina_legada_id, status
         FROM agrupamentos
        WHERE escola_id = ?
          AND ano_letivo = ?
          AND status <> 'ENCERRADO'
          AND (LOWER(turno) = LOWER(?) OR LOWER(turno) = 'integral')
          AND (semestre = 0 OR semestre = ?)`,
      [escolaId, anoAtual, turnoNorm, semNum]
    );

    if (!agrRows || agrRows.length === 0) return [];

    const agrIds = agrRows.map((a) => toInt(a.id)).filter(Boolean);
    const ph = agrIds.map(() => "?").join(",");

    const [modRows, explicitoTurmasRows, alunoTurmasRows] = await Promise.all([
      pool
        .query(
          `SELECT am.agrupamento_id, am.professor_id, am.disciplina_id, am.aulas,
                  p.nome AS professor_nome, d.nome AS disciplina_nome
             FROM agrupamento_modulacao am
             JOIN professores p ON p.id = am.professor_id
             LEFT JOIN disciplinas d ON d.id = am.disciplina_id
            WHERE am.agrupamento_id IN (${ph}) AND am.escola_id = ?`,
          [...agrIds, escolaId]
        )
        .then(([r]) => r)
        .catch(() => []),
      pool
        .query(
          `SELECT DISTINCT agrupamento_id, turma_id AS turma_origem_id
             FROM agrupamento_turmas
            WHERE agrupamento_id IN (${ph}) AND escola_id = ?`,
          [...agrIds, escolaId]
        )
        .then(([r]) => r)
        .catch(() => []),
      pool
        .query(
          `SELECT DISTINCT agrupamento_id, turma_origem_id
             FROM agrupamento_alunos
            WHERE agrupamento_id IN (${ph}) AND escola_id = ? AND status = 'ativo' AND turma_origem_id IS NOT NULL`,
          [...agrIds, escolaId]
        )
        .then(([r]) => r)
        .catch(() => []),
    ]);

    const modByAgr = new Map();
    for (const m of modRows) {
      const aid = toInt(m.agrupamento_id);
      if (!modByAgr.has(aid)) modByAgr.set(aid, []);
      modByAgr.get(aid).push({
        professor_id: toInt(m.professor_id),
        disciplina_id: toInt(m.disciplina_id),
        aulas: toInt(m.aulas, 0),
        professor_nome: m.professor_nome,
        disciplina_nome: m.disciplina_nome,
      });
    }

    const turmasByAgr = new Map();
    for (const at of [...explicitoTurmasRows, ...alunoTurmasRows]) {
      const aid = toInt(at.agrupamento_id);
      const tid = toInt(at.turma_origem_id);
      if (!aid || !tid) continue;
      if (!turmasByAgr.has(aid)) turmasByAgr.set(aid, new Set());
      turmasByAgr.get(aid).add(tid);
    }

    const scopeSet = new Set((turmaIds || []).map(Number).filter(Boolean));

    return agrRows.map((a) => {
      const aid = toInt(a.id);
      const origSet = turmasByAgr.get(aid) || new Set();
      const turmasOrigem = Array.from(origSet).filter((t) => scopeSet.size === 0 || scopeSet.has(t));
      return {
        id: aid,
        nome: a.nome,
        tipo: a.tipo || "IFA",
        turno: a.turno,
        semestre: toInt(a.semestre, 0),
        etapa_id: toInt(a.etapa_id, 0) || null,
        origem_disciplina_legada_id: toInt(a.origem_disciplina_legada_id, 0) || null,
        modulacao: modByAgr.get(aid) || [],
        turmas_origem: turmasOrigem,
      };
    });
  } catch {
    return [];
  }
}

// ---------------------- builder público --------------
export async function buildSolverPayload({
  escolaId,
  turno,
  turmaIds,
  anoRef,
  ano_ref,
  anoLetivo,
  ano_letivo,
  semestre = null,
  respeitarHorarioManual = true,
}) {
  const turnoNorm = normTurno(turno);
  await reconciliarCargasEModulacaoAnuais(pool, escolaId);

  // aceitamos anoRef (camel), ano_ref (snake), anoLetivo e ano_letivo para robustez
  const anoInput = anoRef ?? ano_ref ?? anoLetivo ?? ano_letivo;
  const anoRefNorm = normAnoRef(anoInput);
  const vigencia = await resolverVigenciaLetiva(escolaId, semestre, anoInput);
  const semEfetivo = vigencia.semestre_referencia;
  const anoVal = normalizarAnoLetivoParam(anoInput, vigencia.ano_letivo);

  const [
    grade_base,
    turmas,
    demanda,
    modulacaoRaw,
    escolaCfg,
    config_pedagogica,
    slots_fixos,
    agrupamentos,
    horariosReaisInfo,
  ] = await Promise.all([
    fetchGradeBase(escolaId, turnoNorm, anoVal),
    fetchTurmas(escolaId, turnoNorm, turmaIds),
    fetchDemanda(escolaId, turnoNorm, turmaIds, semEfetivo),
    fetchModulacao(escolaId, turmaIds, semEfetivo),
    fetchEscolaConfigGrade(escolaId, turnoNorm, anoVal),
    fetchConfigPedagogica(escolaId, turnoNorm, anoRefNorm || String(anoVal), "fundamental_II"),
    respeitarHorarioManual ? fetchSlotsFixos(escolaId, turnoNorm, turmaIds, anoVal) : Promise.resolve([]),
    fetchAgrupamentos(escolaId, turnoNorm, turmaIds, semEfetivo, anoVal),
    resolverHorariosReaisPorTurno(escolaId, anoVal),
  ]);

  // Clusterização de Polos Simultâneos & Pareamento Bijetivo 1-para-1 (elimina explosão cartesiana K x M)
  const clusterPolosInfo = clusterizarPolosDeAgrupamento({
    agrupamentos,
    demanda,
    turmas,
    turnoNorm,
  });

  // Preserva modulação regular nos pares não governados por Polos de Agrupamento ativos
  // e injeta exatamente K linhas bijetivas (+ extras do Caso B M > K) por Polo
  const modulacao = [
    ...modulacaoRaw.filter(
      (m) => !clusterPolosInfo.pares_cobertos_set.has(`${Number(m.turma_id)}-${Number(m.disciplina_id)}`)
    ),
    ...clusterPolosInfo.modulacao_sintetica,
  ];

  const profIds = Array.from(
    new Set([
      ...modulacao.map((m) => m.professor_id),
      ...(agrupamentos || []).flatMap((a) => (a.modulacao || []).map((m) => m.professor_id)),
    ])
  ).filter(Boolean);

  const escolaPrefereDuplas = escolaCfg.regras_gerais?.preferencia_aulas_duplas !== false;
  const [disponibilidades, preferenciasMap, restricoes_interturno] = await Promise.all([
    fetchDisponibilidades(escolaId, turnoNorm, profIds, anoVal),
    fetchPreferencias(escolaId, turnoNorm, profIds, anoVal, escolaPrefereDuplas),
    fetchRestricoesInterTurnosPorCpf(pool, {
      escolaId,
      turnoNorm,
      profIds,
      horariosPorTurno: horariosReaisInfo?.horarios_por_turno || {},
      diasSemana: escolaCfg.dias_semana,
      periodosPorDia: escolaCfg.periodos_por_dia,
      regrasGerais: escolaCfg.regras_gerais || {},
      anoLetivo: anoVal,
    }),
  ]);

  // Se escola_configuracao_grade possui regras_gerais, aplica sobre config_pedagogica
  if (escolaCfg.regras_gerais) {
    config_pedagogica.regras_gerais = {
      ...escolaCfg.regras_gerais,
      _intervalos_governanca: horariosReaisInfo?.intervalos_por_turno || {},
    };
    if (!config_pedagogica.regras) config_pedagogica.regras = {};
    if (escolaCfg.regras_gerais.preferencia_aulas_duplas) {
      config_pedagogica.regras.rc01_distribuicao_disciplina = {
        modo: "hard",
        max_consecutivas: 2,
      };
    }
    if (escolaCfg.regras_gerais.max_aulas_mesmo_dia) {
      config_pedagogica.regras.rc02_max_por_dia_disciplina = {
        modo: "hard",
        max_por_dia_padrao: escolaCfg.regras_gerais.max_aulas_mesmo_dia,
        bloqueio_hard: true,
      };
    }
  }

  return {
    escola_id: escolaId,
    turno: turnoNorm,
    ano_ref: anoRefNorm || vigencia.ano_letivo,
    semestre: semEfetivo,
    vigencia,
    dias_semana: escolaCfg.dias_semana,
    periodos_por_dia: escolaCfg.periodos_por_dia,
    horarios_por_turno: horariosReaisInfo?.horarios_por_turno || {},
    intervalos_por_turno: horariosReaisInfo?.intervalos_por_turno || {},

    // ✅ regras pedagógicas consolidadas para o solver
    config_pedagogica, // { nivel, regras, regras_gerais }

    grade_base, // { dia: [{ordem,inicio,fim}, ...], ... }
    turmas, // [{ id,nome,etapa,serie,turno,regime }]
    demanda, // [{ turma_id,disciplina_id,disciplina_nome,carga }]
    modulacao, // [{ professor_id,turma_id,disciplina_id,aulas,professor_nome }]
    agrupamentos, // [{ id,nome,tipo,modulacao,turmas_origem }]
    polos_clusters: clusterPolosInfo.polos,
    conflitos_polos_simultaneos: clusterPolosInfo.conflitos_polos,
    blocos_simultaneos: buildBlocosSimultaneosConsolidados({
      agrupamentos,
      demanda,
      modulacao,
      turmas,
      regrasGerais: config_pedagogica?.regras_gerais || escolaCfg.regras_gerais || {},
      turnoNorm,
    }),
    recursos_fisicos: normalizarRecursosFisicos(
      config_pedagogica?.regras_gerais || escolaCfg.regras_gerais || {}
    ),
    restricoes_interturno,
    disponibilidades, // [{ professor_id,dia,ordem,periodo,status }]
    preferencias: Object.fromEntries(preferenciasMap), // { [profId]: regras_json }
    slots_fixos, // [{ turma_id,dia,ordem,disciplina_id,professor_id,origem,locked }]
  };
}

export default { buildSolverPayload };
