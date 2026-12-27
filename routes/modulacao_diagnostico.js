// api/routes/horarios_diagnostico.js
// ============================================================================
// Diagnóstico de Insumos para Geração de Horários (por Turno e Semestre Vigente)
// - Consolida DEMANDA (turmas + turma_cargas) x OFERTA (professores ativos)
// - Filtro obrigatório por req.user.escola_id
// - Resolve automaticamente o semestre vigente da escola quando não informado
// ============================================================================

import express from "express";
import pool from "../db.js";
import { resolverVigenciaLetiva, resolverHorariosReaisPorTurno } from "../utils/vigenciaHorariosHelper.js";
import {
  deduplicarDemandaTurmaCargasRows,
  deduplicarModulacaoTurnoRows,
  reconciliarCargasEModulacaoAnuais,
} from "../utils/reconciliarCargasAnuaisHelper.js";
import {
  buildBlocosSimultaneosConsolidados,
  calcularDescontoAulasUnidasPorProfessor,
  clusterizarPolosDeAgrupamento,
  fetchRestricoesInterTurnosPorCpf,
  normalizarRecursosFisicos,
} from "../services/solverEtapa3Helper.js";
import { fetchAgrupamentos } from "../services/solverPayloadService.js";

const router = express.Router();

// ----------------------------------------------------------------------------
// Middleware: exige escola no usuário logado
// ----------------------------------------------------------------------------
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola não definida." });
  }
  next();
}

// ----------------------------------------------------------------------------
// GET /api/horarios/diagnostico?turno=Matutino
// ----------------------------------------------------------------------------
router.get("/diagnostico", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const turno = (req.query.turno || "").trim();

    if (!turno) {
      return res.status(400).json({ message: "Parâmetro 'turno' é obrigatório." });
    }

    await reconciliarCargasEModulacaoAnuais(pool, escola_id);
    const vigencia = await resolverVigenciaLetiva(
      escola_id,
      req.query.semestre,
      req.query.ano || req.query.ano_letivo
    );
    const semestre = vigencia.semestre_referencia;
    const anoAtual = vigencia.ano_letivo;

    // 1) DEMANDA: cargas deduplicadas por (turma_id, disciplina_id) em turma_cargas
    //    (impede soma fantasma de semestre = 0 + semestre = 1 em turmas anuais).
    const [rawDetalheTurmas] = await pool.query(
      `
      SELECT
        tc.id,
        t.id       AS turma_id,
        t.nome     AS turma_nome,
        t.turno,
        t.regime,
        tc.semestre,
        d.id       AS disciplina_id,
        d.nome     AS disciplina_nome,
        (tc.carga + 0) AS carga
      FROM turma_cargas tc
      JOIN turmas t       ON t.id = tc.turma_id
      JOIN disciplinas d  ON d.id = tc.disciplina_id
      WHERE tc.escola_id = ?
        AND t.escola_id  = ?
        AND d.escola_id  = ?
        AND LOWER(t.turno) = LOWER(?)
        AND t.ano   = ?
        AND (
          LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          OR tc.semestre IS NULL
          OR tc.semestre = 0
          OR tc.semestre = ?
        )
      ORDER BY t.nome, d.nome, tc.id ASC
      `,
      [escola_id, escola_id, escola_id, turno, anoAtual, semestre]
    );

    const detalheTurmas = deduplicarDemandaTurmaCargasRows(rawDetalheTurmas, semestre).filter(
      (r) => Number(r.carga) > 0
    );

    const demandaPorDiscMap = new Map();
    for (const r of detalheTurmas) {
      const did = Number(r.disciplina_id);
      const prev = demandaPorDiscMap.get(did) || {
        disciplina_id: did,
        disciplina_nome: r.disciplina_nome,
        carga_necessaria: 0,
      };
      prev.carga_necessaria += Number(r.carga) || 0;
      demandaPorDiscMap.set(did, prev);
    }
    const demandaRows = Array.from(demandaPorDiscMap.values()).sort((a, b) =>
      String(a.disciplina_nome || "").localeCompare(String(b.disciplina_nome || ""))
    );

    // 2) OFERTA: professores ATIVOS nesse turno, ano_letivo e semestre (por professor × disciplina),
    //    consolidando `professor_vinculos` + `agrupamento_modulacao` via `max(vinculo, agrupamento)`
    //    para suportar tanto agrupamento puro quanto Modo Híbrido (Regular + Agrupamento na mesma disciplina) sem duplicar.
    const [[ofertaVincRows], [ofertaAgrRows]] = await Promise.all([
      pool.query(
        `
        SELECT
          pv.professor_id,
          pv.disciplina_id,
          SUM(pv.aulas + 0) AS aulas_vinculo
        FROM professor_vinculos pv
        JOIN professores p ON p.id = pv.professor_id
        WHERE pv.escola_id = ?
          AND pv.ano_letivo = ?
          AND p.status != 'inativo'
          AND LOWER(pv.turno) = LOWER(?)
          AND (pv.semestre IS NULL OR pv.semestre = 0 OR pv.semestre = ?)
        GROUP BY pv.professor_id, pv.disciplina_id
        `,
        [escola_id, anoAtual, turno, semestre]
      ),
      pool
        .query(
          `
          SELECT
            am.professor_id,
            am.disciplina_id,
            SUM(am.aulas + 0) AS aulas_agrupamento
          FROM agrupamento_modulacao am
          JOIN agrupamentos g ON g.id = am.agrupamento_id
          JOIN professores p  ON p.id = am.professor_id
          WHERE g.escola_id = ?
            AND g.ano_letivo = ?
            AND g.status <> 'ENCERRADO'
            AND p.status != 'inativo'
            AND (LOWER(g.turno) = LOWER(?) OR LOWER(g.turno) = 'integral')
            AND (g.semestre = 0 OR g.semestre = ?)
          GROUP BY am.professor_id, am.disciplina_id
          `,
          [escola_id, anoAtual, turno, semestre]
        )
        .catch(() => [[]]),
    ]);

    const porProfDiscOferta = new Map();
    for (const r of ofertaVincRows || []) {
      const k = `${Number(r.professor_id)}|${Number(r.disciplina_id)}`;
      porProfDiscOferta.set(k, {
        professor_id: Number(r.professor_id),
        disciplina_id: Number(r.disciplina_id),
        vinc: Number(r.aulas_vinculo) || 0,
        agr: 0,
      });
    }
    for (const r of ofertaAgrRows || []) {
      const k = `${Number(r.professor_id)}|${Number(r.disciplina_id)}`;
      const prev = porProfDiscOferta.get(k) || {
        professor_id: Number(r.professor_id),
        disciplina_id: Number(r.disciplina_id),
        vinc: 0,
        agr: 0,
      };
      prev.agr += Number(r.aulas_agrupamento) || 0;
      porProfDiscOferta.set(k, prev);
    }

    // Indexar oferta consolidada por disciplina_id
    const ofertaMap = new Map();
    for (const item of porProfDiscOferta.values()) {
      const efetiva = Math.max(item.vinc, item.agr);
      if (efetiva <= 0) continue;
      const cur = ofertaMap.get(item.disciplina_id) || {
        profsSet: new Set(),
        aulas_ofertadas: 0,
      };
      cur.profsSet.add(item.professor_id);
      cur.aulas_ofertadas += efetiva;
      ofertaMap.set(item.disciplina_id, cur);
    }
    for (const [did, cur] of ofertaMap.entries()) {
      ofertaMap.set(did, {
        professores_ativos: cur.profsSet.size,
        aulas_ofertadas: cur.aulas_ofertadas,
      });
    }

    // 3) Construir o checklist por disciplina
    const checklist = demandaRows.map((d) => {
      const oferta = ofertaMap.get(Number(d.disciplina_id)) || {
        professores_ativos: 0,
        aulas_ofertadas: 0,
      };
      const carga_necessaria = Number(d.carga_necessaria) || 0;
      const aulas_ofertadas = Number(oferta.aulas_ofertadas) || 0;

      const gap = aulas_ofertadas - carga_necessaria; // >0 sobra, <0 déficit
      const situacao =
        gap === 0 ? "OK"
        : gap > 0 ? `SOBRA ${gap}`
        : `DÉFICIT ${Math.abs(gap)}`;

      return {
        disciplina_id: Number(d.disciplina_id),
        disciplina_nome: d.disciplina_nome,
        carga_necessaria,
        professores_ativos: Number(oferta.professores_ativos) || 0,
        aulas_ofertadas,
        gap,
        situacao,
      };
    });

    return res.json({
      turno,
      semestre,
      vigencia,
      resumo_por_disciplina: checklist,
      detalhe_por_turma: detalheTurmas,
    });
  } catch (err) {
    console.error("Erro no diagnóstico de horários:", err);
    res.status(500).json({ message: "Erro ao gerar diagnóstico." });
  }
});

// ============================================================================
// GET /api/modulacao/diagnostico/disponibilidade?turno=Matutino
// Cruza carga modulada (aulas que o professor deve dar no semestre vigente)
// com os slots livres cadastrados na grade_disponibilidades pela direção.
// Retorna: professores com conflito (aulas > slots), ok e sem disponibilidade.
// ============================================================================
router.get("/diagnostico/disponibilidade", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const turno = (req.query.turno || "").trim();

    if (!turno) {
      return res.status(400).json({ message: "Parâmetro 'turno' é obrigatório." });
    }

    await reconciliarCargasEModulacaoAnuais(pool, escola_id);
    const vigencia = await resolverVigenciaLetiva(
      escola_id,
      req.query.semestre,
      req.query.ano || req.query.ano_letivo
    );
    const semestre = vigencia.semestre_referencia;
    const anoAtual = vigencia.ano_letivo;

    // 1) Configuração real do turno na escola (dias da semana e períodos por dia; default = 5 dias × 6 períodos = 30 slots)
    const turnoLower = String(turno || "").trim().toLowerCase();
    let regrasGerais = {};
    let diasSemanaCfg = [1, 2, 3, 4, 5];
    let periodosDiaCfg = 6;
    try {
      const [[cfgRow]] = await pool.query(
        `SELECT dias_semana, periodos FROM escola_configuracao_grade
          WHERE escola_id = ?
          ORDER BY (ano_letivo = ?) DESC, ano_letivo DESC
          LIMIT 1`,
        [escola_id, anoAtual]
      );
      if (cfgRow) {
        const ds = typeof cfgRow.dias_semana === "string" ? JSON.parse(cfgRow.dias_semana) : cfgRow.dias_semana;
        if (Array.isArray(ds) && ds.length > 0) diasSemanaCfg = ds.map(Number);
        const per = typeof cfgRow.periodos === "string" ? JSON.parse(cfgRow.periodos) : (cfgRow.periodos || {});
        if (per && typeof per === "object") {
          regrasGerais = per._regras_gerais || {};
          if (Number(per[turnoLower]) > 0) periodosDiaCfg = Number(per[turnoLower]);
        }
      }
    } catch {
      // segue com defaults (5 dias × 6 períodos)
    }

    // 2) Disponibilidades reais sobre a grade completa (diasSemanaCfg × 1..periodosDiaCfg):
    //    Pela regra oficial do sistema (`routes/disponibilidades.js`), ausência de registro = "livre" por padrão!
    const [dispRowsRaw] = await pool.query(
      `SELECT professor_id, dia_semana AS dia, COALESCE(status, 'livre') AS status_padrao, periodos
         FROM grade_disponibilidades
        WHERE escola_id = ?
          AND ano_letivo = ?
          AND LOWER(turno) = LOWER(?)`,
      [escola_id, anoAtual, turno]
    );

    const idsComDisp = new Set();
    const dispGridPorProf = new Map(); // profId -> Map("dia|ordem" -> status)
    for (const r of dispRowsRaw || []) {
      const pid = Number(r.professor_id);
      if (!pid) continue;
      idsComDisp.add(pid);
      if (!dispGridPorProf.has(pid)) dispGridPorProf.set(pid, new Map());
      const pGrid = dispGridPorProf.get(pid);
      let arr = [];
      try {
        if (typeof r.periodos === "string") arr = JSON.parse(r.periodos || "[]");
        else if (Buffer.isBuffer(r.periodos)) arr = JSON.parse(r.periodos.toString("utf8") || "[]");
        else if (Array.isArray(r.periodos)) arr = r.periodos;
      } catch {
        arr = [];
      }
      const stPadrao = String(r.status_padrao || "livre").toLowerCase();
      for (const it of arr) {
        const ord = Number(it?.ordem);
        if (!Number.isFinite(ord) || ord <= 0) continue;
        const st = String(it?.status || stPadrao || "livre").toLowerCase();
        pGrid.set(`${Number(r.dia)}|${ord}`, st);
      }
    }

    const totalSlotsPadraoSemana = diasSemanaCfg.length * periodosDiaCfg;
    const calcularSlotsProfNaGrade = (pid) => {
      const pGrid = dispGridPorProf.get(pid);
      if (!pGrid) {
        return {
          slots_livres: totalSlotsPadraoSemana,
          livres_puros: totalSlotsPadraoSemana,
          evitar: 0,
          usa_padrao_total_livre: true,
        };
      }
      let livresPuros = 0;
      let evitar = 0;
      for (const d of diasSemanaCfg) {
        for (let ord = 1; ord <= periodosDiaCfg; ord++) {
          const st = pGrid.get(`${Number(d)}|${ord}`) || "livre";
          if (st === "livre") livresPuros++;
          else if (st === "evitar") evitar++;
        }
      }
      return {
        slots_livres: livresPuros + evitar,
        livres_puros: livresPuros,
        evitar,
        usa_padrao_total_livre: false,
      };
    };

    // 3) Carrega modulação, turmas, cargas reais deduplicadas e agrupamentos do turno/ano
    const [horariosInfo, [modParesRawRows], [turmasTurnoRows], [tcTurnoRawRows], agrupamentosAtivos] = await Promise.all([
      resolverHorariosReaisPorTurno(escola_id, anoAtual, pool).catch(() => ({ horarios_por_turno: {} })),
      pool.query(
        `SELECT m.id, m.professor_id, m.turma_id, m.disciplina_id, m.aulas, m.semestre,
                p.nome AS professor_nome, d.nome AS disciplina_nome
           FROM modulacao m
           JOIN turmas t ON t.id = m.turma_id AND t.escola_id = m.escola_id
           JOIN professores p ON p.id = m.professor_id
           JOIN disciplinas d ON d.id = m.disciplina_id
          WHERE m.escola_id = ?
            AND LOWER(t.turno) = LOWER(?)
            AND t.ano = ?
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
        [escola_id, turno, anoAtual, semestre, semestre]
      ).catch(() => [[]]),
      pool.query(
        `SELECT id, nome, turno, regime FROM turmas WHERE escola_id = ? AND LOWER(turno) = LOWER(?) AND ano = ?`,
        [escola_id, turno, anoAtual]
      ).catch(() => [[]]),
      pool.query(
        `SELECT tc.id, tc.turma_id, tc.disciplina_id, tc.semestre, (tc.carga + 0) AS carga
           FROM turma_cargas tc
           JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
          WHERE tc.escola_id = ?
            AND LOWER(t.turno) = LOWER(?)
            AND t.ano = ?
            AND (
              LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
              OR tc.semestre IS NULL
              OR tc.semestre = 0
              OR tc.semestre = ?
            )
          ORDER BY tc.id ASC`,
        [escola_id, turno, anoAtual, semestre]
      ).catch(() => [[]]),
      fetchAgrupamentos(escola_id, turnoLower, [], semestre, anoAtual).catch(() => []),
    ]);

    const tcTurnoRows = deduplicarDemandaTurmaCargasRows(tcTurnoRawRows, semestre);
    const modParesRows = deduplicarModulacaoTurnoRows(modParesRawRows, semestre);

    const demandaParesMap = new Map();
    for (const r of tcTurnoRows || []) {
      const tid = Number(r.turma_id);
      const did = Number(r.disciplina_id);
      const carga = Number(r.carga) || 0;
      if (tid > 0 && did > 0 && carga > 0) {
        demandaParesMap.set(`${tid}-${did}`, { turma_id: tid, disciplina_id: did, carga });
      }
    }
    for (const r of modParesRows || []) {
      const tid = Number(r.turma_id);
      const did = Number(r.disciplina_id);
      const carga = Number(r.aulas) || 0;
      if (tid > 0 && did > 0 && carga > 0 && !demandaParesMap.has(`${tid}-${did}`)) {
        demandaParesMap.set(`${tid}-${did}`, { turma_id: tid, disciplina_id: did, carga });
      }
    }
    const demandaPares = Array.from(demandaParesMap.values());

    // Reconstrói `modulados` usando a carga autoritativa de `demandaParesMap` (100% alinhado com solverPayloadService)
    const moduladosPorProfInit = new Map();
    for (const m of modParesRows || []) {
      const pid = Number(m.professor_id);
      const tid = Number(m.turma_id);
      const did = Number(m.disciplina_id);
      if (!pid || !tid || !did) continue;
      const cargaEfetiva = Number(demandaParesMap.get(`${tid}-${did}`)?.carga ?? m.aulas) || 0;
      const prev = moduladosPorProfInit.get(pid) || {
        professor_id: pid,
        professor_nome: m.professor_nome || `Professor ${pid}`,
        discsSet: new Set(),
        turmasSet: new Set(),
        aulas_moduladas: 0,
      };
      if (m.disciplina_nome) prev.discsSet.add(m.disciplina_nome);
      prev.turmasSet.add(tid);
      prev.aulas_moduladas += cargaEfetiva;
      moduladosPorProfInit.set(pid, prev);
    }
    const modulados = Array.from(moduladosPorProfInit.values()).map((x) => ({
      professor_id: x.professor_id,
      professor_nome: x.professor_nome,
      disciplina_nome: Array.from(x.discsSet).sort().join(" / ") || "—",
      turmas_count: x.turmasSet.size,
      aulas_moduladas: x.aulas_moduladas,
    }));

    const clusterPolos = clusterizarPolosDeAgrupamento({
      agrupamentos: agrupamentosAtivos || [],
      demanda: demandaPares,
      turmas: turmasTurnoRows || [],
      turnoNorm: turnoLower,
    });

    // Mescla a carga bijetiva dos Polos em `modulados` para professores modulados via agrupamento_modulacao
    const modRegularPairsByProf = new Set(
      (modParesRows || []).map((r) => `${Number(r.turma_id)}-${Number(r.disciplina_id)}`)
    );
    const moduladosMap = new Map(
      (modulados || []).map((m) => [
        Number(m.professor_id),
        {
          ...m,
          professor_id: Number(m.professor_id),
          turmas_count: Number(m.turmas_count) || 0,
          aulas_moduladas: Number(m.aulas_moduladas) || 0,
        },
      ])
    );
    for (const ms of clusterPolos.modulacao_sintetica) {
      const pid = Number(ms.professor_id);
      if (!pid) continue;
      const pairKey = `${Number(ms.turma_id)}-${Number(ms.disciplina_id)}`;
      if (!ms.polo_extra_sala && modRegularPairsByProf.has(pairKey)) continue;
      const entry = moduladosMap.get(pid) || {
        professor_id: pid,
        professor_nome: ms.professor_nome || `Professor ${pid}`,
        disciplina_nome: ms.agrupamento_nome || "Agrupamento",
        turmas_count: 0,
        aulas_moduladas: 0,
      };
      entry.turmas_count += 1;
      entry.aulas_moduladas += Number(ms.aulas) || 0;
      moduladosMap.set(pid, entry);
    }
    const moduladosConsolidados = Array.from(moduladosMap.values()).sort((a, b) =>
      String(a.professor_nome || "").localeCompare(String(b.professor_nome || ""))
    );

    const modConsolidadaParaBlocos = [
      ...(modParesRows || []).filter(
        (m) => !clusterPolos.pares_cobertos_set.has(`${Number(m.turma_id)}-${Number(m.disciplina_id)}`)
      ),
      ...clusterPolos.modulacao_sintetica,
    ];

    const blocosSimultaneos = buildBlocosSimultaneosConsolidados({
      agrupamentos: agrupamentosAtivos || [],
      demanda: demandaPares,
      modulacao: modConsolidadaParaBlocos,
      turmas: turmasTurnoRows || [],
      regrasGerais,
      turnoNorm: turnoLower,
    });
    const descontosUnidasMap = calcularDescontoAulasUnidasPorProfessor(blocosSimultaneos);
    const recursosFisicos = normalizarRecursosFisicos(regrasGerais);

    const profIdsModulados = moduladosConsolidados.map((m) => Number(m.professor_id)).filter((n) => n > 0);
    const restricoesInterturno = await fetchRestricoesInterTurnosPorCpf(pool, {
      escolaId: escola_id,
      turnoNorm: turnoLower,
      profIds: profIdsModulados,
      horariosPorTurno: horariosInfo?.horarios_por_turno || {},
      diasSemana: diasSemanaCfg,
      periodosPorDia: periodosDiaCfg,
      regrasGerais,
    });

    const resumoMultiturnoMap = new Map(
      (restricoesInterturno.resumo_professores_multiturno || []).map((r) => [Number(r.professor_id), r])
    );

    // Avalia ocupação total semanal dos Recursos Físicos (Salas / Quadras / Laboratórios) no turno
    const totalSlotsSemanaTurno = diasSemanaCfg.length * periodosDiaCfg;
    const recursosFisicosResumo = recursosFisicos.map((rec) => {
      const discSet = new Set(rec.disciplina_ids.map(Number));
      let aulasExigidas = 0;
      for (const m of modConsolidadaParaBlocos || []) {
        if (discSet.has(Number(m.disciplina_id))) {
          aulasExigidas += Number(m.aulas) || 0;
        }
      }
      // Desconta turmas unidas que compartilham o mesmo espaço físico simultaneamente
      for (const b of blocosSimultaneos) {
        if (b.permitir_mesmo_prof_simultaneo === false) continue;
        const porProfDisc = new Map();
        for (const it of b.itens || []) {
          if (!discSet.has(Number(it.disciplina_id))) continue;
          const k = `${it.professor_id}|${it.disciplina_id}`;
          porProfDisc.set(k, (porProfDisc.get(k) || 0) + 1);
        }
        for (const qtdTurmas of porProfDisc.values()) {
          if (qtdTurmas >= 2) {
            aulasExigidas -= (qtdTurmas - 1) * (Number(b.aulas_sincronizadas) || 0);
          }
        }
      }
      aulasExigidas = Math.max(0, aulasExigidas);
      const capacidadeSemanal = rec.capacidade * totalSlotsSemanaTurno;
      return {
        ...rec,
        aulas_exigidas: aulasExigidas,
        capacidade_semanal: capacidadeSemanal,
        ocupacao_pct: capacidadeSemanal > 0 ? Math.round((aulasExigidas / capacidadeSemanal) * 100) : 0,
        gargalo_critico: aulasExigidas > capacidadeSemanal,
      };
    });

    const conflitos = [];
    const ok = [];
    const semDisponibilidade = [];

    for (const prof of moduladosConsolidados) {
      const pid = Number(prof.professor_id);
      const aulasMod = Number(prof.aulas_moduladas) || 0;
      const descontoInfo = descontosUnidasMap.get(pid);
      const descontoUnidas = Number(descontoInfo?.desconto_slots) || 0;
      const aulasFisicas = Math.max(0, aulasMod - descontoUnidas);
      const multiTurnoInfo = resumoMultiturnoMap.get(pid) || null;

      // Ausência de restrições gravadas em `grade_disponibilidades` = 100% da grade semanal livre por padrão!
      const dispCalc = calcularSlotsProfNaGrade(pid);
      const slotsLivres = dispCalc.slots_livres;
      const deficitSlots = slotsLivres - aulasFisicas; // negativo = conflito real de slots físicos

      const entry = {
        professor_id: pid,
        professor_nome: prof.professor_nome,
        disciplina_nome: prof.disciplina_nome,
        turmas_count: Number(prof.turmas_count),
        aulas_moduladas: aulasMod,
        aulas_fisicas: aulasFisicas,
        desconto_turmas_unidas: descontoUnidas,
        multiturno: multiTurnoInfo,
        slots_livres: slotsLivres,
        slots_livres_puros: dispCalc.livres_puros,
        slots_evitar: dispCalc.evitar,
        usa_disponibilidade_padrao_livre: dispCalc.usa_padrao_total_livre,
        deficit_slots: deficitSlots,
        severidade: deficitSlots < 0
          ? (Math.abs(deficitSlots) >= 5 ? "CRITICO" : "ATENCAO")
          : "OK",
      };

      if (deficitSlots < 0) {
        conflitos.push(entry);
      } else {
        ok.push(entry);
      }
    }

    // Ordena conflitos mais graves primeiro
    conflitos.sort((a, b) => a.deficit_slots - b.deficit_slots);

    return res.json({
      turno,
      semestre,
      vigencia,
      total_modulados: moduladosConsolidados.length,
      conflitos,
      ok,
      sem_disponibilidade: semDisponibilidade,
      conflitos_polos_simultaneos: clusterPolos.conflitos_polos,
      tem_bloqueio_polo_simultaneo: clusterPolos.conflitos_polos.length > 0,
      etapa3_resumo: {
        conflitos_polos_simultaneos: clusterPolos.conflitos_polos,
        blocos_simultaneos: blocosSimultaneos.map((b) => ({
          id: b.id,
          nome: b.nome,
          tipo: b.tipo,
          origem: b.origem,
          caso_pareamento: b.caso_pareamento || null,
          salas_simultaneas: b.salas_simultaneas || b.turma_ids.length,
          turmas_count: b.turma_ids.length,
          aulas_sincronizadas: b.aulas_sincronizadas,
          permitir_mesmo_prof_simultaneo: b.permitir_mesmo_prof_simultaneo,
          conflito_fisico_polo: Boolean(b.conflito_fisico_polo),
        })),
        professores_multiturno: restricoesInterturno.resumo_professores_multiturno || [],
        regras_interturno: restricoesInterturno.regras || null,
        recursos_fisicos: recursosFisicosResumo,
      },
    });
  } catch (err) {
    console.error("Erro no diagnóstico de disponibilidade:", err);
    return res.status(500).json({ message: "Erro ao gerar diagnóstico de disponibilidade." });
  }
});

// ============================================================================
// GET /api/modulacao/diagnostico/turmas-descobertas?turno=Matutino
// Retorna turmas que têm disciplinas obrigatórias (turma_cargas) no semestre
// vigente mas nenhum professor modulado (modulacao / agrupamento_modulacao)
// para cobrir aquela disciplina.
// ============================================================================
router.get("/diagnostico/turmas-descobertas", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const turno = (req.query.turno || "").trim();

    if (!turno) {
      return res.status(400).json({ message: "Parâmetro 'turno' é obrigatório." });
    }

    await reconciliarCargasEModulacaoAnuais(pool, escola_id);
    const vigencia = await resolverVigenciaLetiva(
      escola_id,
      req.query.semestre,
      req.query.ano || req.query.ano_letivo
    );
    const semestre = vigencia.semestre_referencia;
    const anoAtual = vigencia.ano_letivo;

    // Turmas × Disciplinas obrigatórias no semestre vigente SEM professor modulado
    const [descobertas] = await pool.query(
      `SELECT
         t.id      AS turma_id,
         t.nome    AS turma_nome,
         t.turno,
         t.regime,
         tc.semestre,
         d.id      AS disciplina_id,
         d.nome    AS disciplina_nome,
         tc.carga
       FROM turma_cargas tc
       JOIN turmas t      ON t.id  = tc.turma_id  AND t.escola_id = tc.escola_id
       JOIN disciplinas d ON d.id  = tc.disciplina_id
       WHERE tc.escola_id  = ?
         AND LOWER(t.turno) = LOWER(?)
         AND t.ano = ?
         AND (
           LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
           OR tc.semestre IS NULL
           OR tc.semestre = 0
           OR tc.semestre = ?
         )
         AND NOT EXISTS (
           SELECT 1
             FROM modulacao m
             JOIN professores p ON p.id = m.professor_id
            WHERE m.escola_id = tc.escola_id
              AND m.turma_id = tc.turma_id
              AND m.disciplina_id = tc.disciplina_id
              AND (
                LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
                OR m.semestre IS NULL
                OR m.semestre = 0
                OR m.semestre = ?
                OR EXISTS (
                  SELECT 1 FROM professor_vinculos pv0
                  WHERE pv0.professor_id = p.id
                    AND pv0.disciplina_id = m.disciplina_id
                    AND LOWER(pv0.turno) COLLATE utf8mb4_unicode_ci = LOWER(t.turno) COLLATE utf8mb4_unicode_ci
                    AND pv0.escola_id = p.escola_id
                    AND pv0.ano_letivo = CAST(t.ano AS UNSIGNED)
                    AND (pv0.semestre = 0 OR pv0.semestre IS NULL)
                )
              )
         )
         AND NOT EXISTS (
           SELECT 1
             FROM agrupamento_modulacao am
             JOIN agrupamentos g ON g.id = am.agrupamento_id
            WHERE g.escola_id = tc.escola_id
              AND g.ano_letivo = ?
              AND COALESCE(g.status, 'ATIVO') <> 'ENCERRADO'
              AND LOWER(g.turno) = LOWER(t.turno)
              AND (g.semestre IS NULL OR g.semestre = 0 OR g.semestre = ?)
              AND (am.disciplina_id = tc.disciplina_id OR g.origem_disciplina_legada_id = tc.disciplina_id)
         )
       ORDER BY t.nome, d.nome`,
      [escola_id, turno, anoAtual, semestre, semestre, anoAtual, semestre]
    );

    // Totais de turmas com carga no semestre vigente para o score
    const [totaisTurmas] = await pool.query(
      `SELECT COUNT(DISTINCT tc.turma_id) AS total_turmas_com_carga
       FROM turma_cargas tc
       JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
       WHERE tc.escola_id = ?
         AND LOWER(t.turno) = LOWER(?)
         AND t.ano = ?
         AND (
           LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
           OR tc.semestre IS NULL
           OR tc.semestre = 0
           OR tc.semestre = ?
         )`,
      [escola_id, turno, anoAtual, semestre]
    );

    const turmasComGapSet = new Set((descobertas || []).map((r) => Number(r.turma_id)));
    const totalTurmas = Number(totaisTurmas[0]?.total_turmas_com_carga) || 0;
    const turmasComGap = turmasComGapSet.size;
    const turmasCompletas = Math.max(0, totalTurmas - turmasComGap);

    return res.json({
      turno,
      semestre,
      vigencia,
      total_turmas: totalTurmas,
      turmas_completas: turmasCompletas,
      turmas_com_gap: turmasComGap,
      lacunas: descobertas,
    });
  } catch (err) {
    console.error("Erro no diagnóstico de turmas descobertas:", err);
    return res.status(500).json({ message: "Erro ao gerar diagnóstico de turmas descobertas." });
  }
});

export default router;
