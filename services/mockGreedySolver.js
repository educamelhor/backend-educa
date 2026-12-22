// src/features/secretaria/horarios/solverEngine.js
// ============================================================================
// MOTOR SOLVER 2.0 (Urânia-Engine) — Web Worker + Multi-Start + Kempe Chains + Tabu Search
// Executa 100% em background thread no navegador do usuário (sem timeout HTTP),
// enviando telemetria em tempo real (iterações, cobertura, estratégia ativa, melhor grade)
// e permitindo parada imediata ("Parar e Usar Melhor Grade") a qualquer momento.
// ============================================================================

function solverWorkerBootstrap(workerScope) {
  function toInt(v, def = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : def;
  }

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function uniq(arr) {
    return Array.from(new Set(arr));
  }

  function ensurePath(obj, k1, k2) {
    if (!obj[k1]) obj[k1] = {};
    if (!obj[k1][k2]) obj[k1][k2] = {};
    return obj[k1][k2];
  }

  // Higieniza `regras_gerais` na entrada do motor: remove qualquer cache runtime `_*` que tenha sido
  // serializado em JSON (onde `Map`/`Set`/funções viram `{}` sem `.get`/`.has`), preservando apenas chaves legítimas!
  const ALLOWED_UNDERSCORE_RG_KEYS = new Set([
    "_intervalos_governanca",
    "_probeMicroRecreio",
    "_probeMicroBreakPairs",
    "_probeMicroSeparadasDia",
  ]);

  function sanitizeRegrasGeraisInput(rawRg) {
    if (!rawRg || typeof rawRg !== "object") return null;
    const clean = {};
    for (const [k, v] of Object.entries(rawRg)) {
      if (k.startsWith("_") && !ALLOWED_UNDERSCORE_RG_KEYS.has(k)) continue;
      clean[k] = v;
    }
    return clean;
  }

  function cloneGradeMap(gradeMap) {
    const out = {};
    for (const [id, diasObj] of Object.entries(gradeMap || {})) {
      out[id] = {};
      if (diasObj && diasObj._turmaId) {
        Object.defineProperty(out[id], "_turmaId", { value: Number(diasObj._turmaId), enumerable: false });
      }
      for (const [d, perObj] of Object.entries(diasObj || {})) {
        out[id][d] = {};
        for (const [p, cell] of Object.entries(perObj || {})) {
          out[id][d][p] = cell ? { ...cell } : null;
        }
      }
    }
    return out;
  }

  function buildDisponibilidadeIndex(disponibilidades, diasList, periodosPorDia, restricoesInterturno = null, regrasGerais = null) {
    const idx = new Map();
    const list = Array.isArray(disponibilidades) ? disponibilidades : [];

    for (const d of list) {
      const profId = toInt(d?.professor_id ?? d?.professorId, 0);
      const dia = toInt(d?.dia ?? d?.dia_semana ?? d?.diaSemana, 0);
      const per = toInt(d?.ordem ?? d?.periodo ?? d?.aula ?? d?.periodo_ordem, 0);
      const status = String(d?.status || "indisponivel").trim().toLowerCase();

      if (!profId || !dia || !per) continue;
      if (!diasList.includes(dia)) continue;
      if (per < 1 || per > periodosPorDia) continue;

      if (status === "indisponivel" || status === "bloqueado" || status === "excluir") {
        idx.set(`${profId}|${dia}|${per}`, "indisponivel");
      } else if (status === "evitar_forte") {
        if (idx.get(`${profId}|${dia}|${per}`) !== "indisponivel") {
          idx.set(`${profId}|${dia}|${per}`, "evitar_forte");
        }
      } else if (status === "evitar") {
        if (!idx.has(`${profId}|${dia}|${per}`)) {
          idx.set(`${profId}|${dia}|${per}`, "evitar");
        }
      }
    }

    idx._interturno = buildInterturnoIndex(restricoesInterturno, regrasGerais, diasList, periodosPorDia);
    return idx;
  }

  function buildInterturnoIndex(restricoesInterturno, regrasGerais, diasList, periodosPorDia) {
    const cfgRaw = regrasGerais?.interturno_regras || restricoesInterturno?.regras || {};
    const ativo = cfgRaw.ativo !== false;
    const interjornadaMinHoras =
      cfgRaw.interjornada_min_horas !== undefined && cfgRaw.interjornada_min_horas !== null
        ? Math.max(0, Number(cfgRaw.interjornada_min_horas) || 0)
        : 11;
    const interjornadaMinMinutos = Math.round(interjornadaMinHoras * 60);
    const interjornadaModo = cfgRaw.interjornada_modo === "soft" ? "soft" : "hard";
    const transicaoMin =
      cfgRaw.transicao_turno_min_minutos !== undefined && cfgRaw.transicao_turno_min_minutos !== null
        ? Math.max(0, Number(cfgRaw.transicao_turno_min_minutos) || 0)
        : 30;
    const transicaoModo = cfgRaw.transicao_turno_modo === "hard" ? "hard" : "soft";
    const maxAulasDiaCpf =
      cfgRaw.max_aulas_dia_cpf !== undefined && cfgRaw.max_aulas_dia_cpf !== null
        ? Math.max(0, toInt(cfgRaw.max_aulas_dia_cpf, 12))
        : 12;
    const maxAulasDiaModo = cfgRaw.max_aulas_dia_modo === "soft" ? "soft" : "hard";

    const hardMap = new Map();
    const softMap = new Map();
    const cargaOutrosPorDia = new Map();

    if (!ativo || !restricoesInterturno) {
      return { ativo: false, hardMap, softMap, cargaOutrosPorDia, maxAulasDiaCpf: 0, maxAulasDiaModo };
    }

    const rawCarga = restricoesInterturno.carga_outros_turnos_por_dia || {};
    for (const [pIdStr, diasObj] of Object.entries(rawCarga)) {
      const pId = toInt(pIdStr, 0);
      if (!pId || !diasObj) continue;
      for (const [dStr, qtd] of Object.entries(diasObj)) {
        const d = toInt(dStr, 0);
        const c = toInt(qtd, 0);
        if (d && c > 0) cargaOutrosPorDia.set(`${pId}|${d}`, c);
      }
    }

    const rawSlots = Array.isArray(restricoesInterturno)
      ? restricoesInterturno
      : Array.isArray(restricoesInterturno.slots)
      ? restricoesInterturno.slots
      : [];
    for (const s of rawSlots) {
      const pId = toInt(s?.professor_id, 0);
      const dia = toInt(s?.dia, 0);
      const per = toInt(s?.ordem ?? s?.periodo, 0);
      if (!pId || !dia || !per) continue;
      if (!diasList.includes(dia) || per < 1 || per > periodosPorDia) continue;

      const motivo = String(s?.motivo || "INTERJORNADA_CLT");
      let effStatus = null;

      if (motivo === "SOBREPOSICAO_INTERTURNO") {
        effStatus = "bloqueado";
      } else if (motivo === "INTERJORNADA_CLT") {
        if (interjornadaMinMinutos <= 0) continue;
        if (s?.descanso_minutos != null && Number(s.descanso_minutos) >= interjornadaMinMinutos) continue;
        effStatus = interjornadaModo === "hard" ? "bloqueado" : "evitar";
      } else if (motivo === "TRANSICAO_TURNO") {
        if (transicaoMin <= 0) continue;
        if (s?.descanso_minutos != null && Number(s.descanso_minutos) >= transicaoMin) continue;
        effStatus = transicaoModo === "hard" ? "bloqueado" : "evitar";
      } else {
        effStatus = s?.status === "bloqueado" ? "bloqueado" : "evitar";
      }

      const key = `${pId}|${dia}|${per}`;
      if (effStatus === "bloqueado") {
        hardMap.set(key, s);
        softMap.delete(key);
      } else if (effStatus === "evitar" && !hardMap.has(key)) {
        softMap.set(key, s);
      }
    }

    return {
      ativo: true,
      hardMap,
      softMap,
      cargaOutrosPorDia,
      maxAulasDiaCpf,
      maxAulasDiaModo,
    };
  }

  function professorBloqueadoPorInterturno(dispoIdx, professorId, dia, periodo) {
    const it = dispoIdx?._interturno;
    if (!it || !it.ativo || it.hardMap.size === 0) return false;
    return it.hardMap.has(`${professorId}|${dia}|${periodo}`);
  }

  function professorEvitaInterturno(dispoIdx, professorId, dia, periodo) {
    const it = dispoIdx?._interturno;
    if (!it || !it.ativo || it.softMap.size === 0) return false;
    return it.softMap.has(`${professorId}|${dia}|${periodo}`);
  }

  function countProfLessonsInDay(profGrade, dia) {
    const row = profGrade?.[dia];
    if (!row) return 0;
    let c = 0;
    for (const k of Object.keys(row)) {
      if (row[k]) c++;
    }
    return c;
  }

  function canProfRespectDailyCpfCap(dispoIdx, profGrade, professorId, dia, additionalLessons = 1) {
    const it = dispoIdx?._interturno;
    if (!it || !it.ativo || !it.maxAulasDiaCpf || it.maxAulasDiaModo !== "hard") return true;
    const outros = it.cargaOutrosPorDia.get(`${professorId}|${dia}`) || 0;
    if (outros === 0 && additionalLessons <= it.maxAulasDiaCpf && countProfLessonsInDay(profGrade, dia) + additionalLessons <= it.maxAulasDiaCpf) {
      return true;
    }
    const inShift = countProfLessonsInDay(profGrade, dia);
    return outros + inShift + additionalLessons <= it.maxAulasDiaCpf;
  }

  function exceedsSoftDailyCpfCap(dispoIdx, profGrade, professorId, dia) {
    const it = dispoIdx?._interturno;
    if (!it || !it.ativo || !it.maxAulasDiaCpf || it.maxAulasDiaModo !== "soft") return false;
    const outros = it.cargaOutrosPorDia.get(`${professorId}|${dia}`) || 0;
    const inShift = countProfLessonsInDay(profGrade, dia);
    return outros + inShift + 1 > it.maxAulasDiaCpf;
  }

  function professorPodeDispoPura(dispoIdx, professorId, dia, periodo) {
    if (!dispoIdx || dispoIdx.size === 0) return true;
    return dispoIdx.get(`${professorId}|${dia}|${periodo}`) !== "indisponivel";
  }

  function professorPode(dispoIdx, professorId, dia, periodo) {
    if (!professorPodeDispoPura(dispoIdx, professorId, dia, periodo)) return false;
    if (professorBloqueadoPorInterturno(dispoIdx, professorId, dia, periodo)) return false;
    return true;
  }

  function professorEvita(dispoIdx, professorId, dia, periodo) {
    if (!dispoIdx) return false;
    return dispoIdx.get(`${professorId}|${dia}|${periodo}`) === "evitar";
  }

  function professorEvitaForte(dispoIdx, professorId, dia, periodo) {
    if (!dispoIdx) return false;
    return dispoIdx.get(`${professorId}|${dia}|${periodo}`) === "evitar_forte";
  }

  function professorPodeSemEvitarForte(dispoIdx, professorId, dia, periodo) {
    return professorPode(dispoIdx, professorId, dia, periodo) && !professorEvitaForte(dispoIdx, professorId, dia, periodo);
  }

  function countProfessorAvailableSlots(dispoIdx, professorId, diasList, periodosPorDia) {
    let available = 0;
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (professorPode(dispoIdx, professorId, d, p)) {
          const softPenalty = professorEvita(dispoIdx, professorId, d, p) || professorEvitaInterturno(dispoIdx, professorId, d, p);
          available += softPenalty ? 0.5 : 1;
        }
      }
    }
    return available;
  }

  function readRc01MaxConsecutivas(configPedagogica) {
    const rgMax = configPedagogica?.regras_gerais?.max_aulas_mesmo_dia;
    const raw =
      configPedagogica?.regras?.rc01_distribuicao_disciplina?.max_consecutivas ??
      configPedagogica?.rc01_distribuicao_disciplina?.max_consecutivas ??
      configPedagogica?.max_consecutivas ??
      rgMax ??
      2;
    return clamp(toInt(raw, 2), 1, 6);
  }

  function readRc02Config(configPedagogica) {
    const r =
      configPedagogica?.regras?.rc02_max_por_dia_disciplina ??
      configPedagogica?.regras?.rc02_max_aulas_por_dia_disciplina ??
      configPedagogica?.rc02_max_por_dia_disciplina ??
      configPedagogica?.rc02_max_aulas_por_dia_disciplina ??
      null;

    const rgMax = configPedagogica?.regras_gerais?.max_aulas_mesmo_dia;
    const modoRaw = String(r?.modo ?? "hard").toLowerCase();
    const modo = modoRaw === "soft" && !rgMax ? "soft" : "hard";
    const maxPadrao = clamp(toInt(rgMax ?? r?.max_por_dia_padrao ?? r?.maxPorDiaPadrao ?? 2, 2), 1, 6);
    const bloqueioHard = Boolean(r?.bloqueio_hard ?? r?.bloqueioHard ?? true);
    const maxHardPadrao = clamp(toInt(r?.max_hard_padrao ?? r?.maxHardPadrao ?? maxPadrao, maxPadrao), maxPadrao, 6);
    const strictCapMock = Boolean(r?.strict_cap_mock ?? r?.strictCapMock ?? true);

    const porDiscRaw = r?.por_disciplina ?? r?.porDisciplina ?? {};
    const porDisciplina = {};
    if (porDiscRaw && typeof porDiscRaw === "object") {
      for (const [k, v] of Object.entries(porDiscRaw)) {
        const discId = toInt(k, 0);
        if (!discId) continue;
        const cap =
          typeof v === "number"
            ? v
            : toInt(v?.max_por_dia ?? v?.maxPorDia ?? v?.max ?? maxPadrao, maxPadrao);
        porDisciplina[discId] = clamp(toInt(cap, maxPadrao), 1, 6);
      }
    }

    return {
      modo,
      maxPadrao,
      bloqueioHard,
      maxHardPadrao,
      porDisciplina,
      strictCapMock,
    };
  }

  function getRc02MaxForDisc(rc02Cfg, disciplinaId) {
    if (!rc02Cfg) return 2;
    const override = rc02Cfg.porDisciplina?.[disciplinaId];
    return clamp(toInt(override ?? rc02Cfg.maxPadrao ?? 2, 2), 1, 6);
  }

  function getPrefProfessor(preferencias, professorId) {
    if (!preferencias || !professorId) return null;
    const pNum = toInt(professorId, 0);
    if (!pNum) return null;
    if (preferencias instanceof Map) {
      return preferencias.get(pNum) || preferencias.get(String(pNum)) || null;
    }
    return preferencias[pNum] || preferencias[String(pNum)] || null;
  }

  function getModoAulasDuplasProfessor(preferencias, professorId, regrasGerais = null) {
    const prefsSrc = preferencias || regrasGerais?._preferenciasRef || null;
    const pref = getPrefProfessor(prefsSrc, professorId);
    const modoRaw = String(pref?.modo_aulas_duplas || pref?.regras_json?.modo_aulas_duplas || "")
      .trim()
      .toLowerCase();
    if (modoRaw === "obrigatorio" || pref?.obrigatorio_aula_dupla) return "obrigatorio";
    if (modoRaw === "simples" || pref?.prefere_aula_unica) return "simples";
    if (modoRaw === "prioritario" || pref?.prefere_aula_dupla) return "prioritario";
    return regrasGerais && regrasGerais.preferencia_aulas_duplas === false ? "simples" : "prioritario";
  }

  function professorAutorizaDuplaRecreio(preferencias, professorId, regrasGerais = null) {
    const prefsSrc = preferencias || regrasGerais?._preferenciasRef || null;
    const pref = getPrefProfessor(prefsSrc, professorId);
    if (!pref) return false;
    const modo = getModoAulasDuplasProfessor(prefsSrc, professorId, regrasGerais);
    if (modo !== "obrigatorio") return false;
    return Boolean(pref.autorizar_dupla_recreio ?? pref?.regras_json?.autorizar_dupla_recreio);
  }

  function getFolgaParesObrigatoriosProf(preferencias, professorId, regrasGerais = null) {
    const prefsSrc = preferencias || regrasGerais?._preferenciasRef || null;
    const pref = getPrefProfessor(prefsSrc, professorId);
    if (!pref) return 0;
    if (getModoAulasDuplasProfessor(prefsSrc, professorId, regrasGerais) !== "obrigatorio") return 0;
    return Math.max(0, toInt(pref.folga_pares_obrigatorios ?? pref?.regras_json?.folga_pares_obrigatorios, 0));
  }

  function getTurmasFolgaDuplaProf(preferencias, professorId, regrasGerais = null) {
    const prefsSrc = preferencias || regrasGerais?._preferenciasRef || null;
    const pref = getPrefProfessor(prefsSrc, professorId);
    const raw = pref?.turmas_folga_dupla ?? pref?.regras_json?.turmas_folga_dupla;
    return new Set(Array.isArray(raw) ? raw.map(x => toInt(x, 0)).filter(x => x > 0) : []);
  }

  function getMaxDuplasRecreioProf(preferencias, professorId, regrasGerais = null) {
    const prefsSrc = preferencias || regrasGerais?._preferenciasRef || null;
    const pref = getPrefProfessor(prefsSrc, professorId);
    if (!pref) return 0;
    return Math.max(0, toInt(pref.max_duplas_recreio ?? pref?.regras_json?.max_duplas_recreio, 0));
  }

  function countProfRecreioPairsInGrade(pairGov, professorId, regrasGerais, ignoreTurmaId = 0, ignoreDia = 0) {
    const intAfter = pairGov?.intAfter || 0;
    if (!intAfter || !professorId || !regrasGerais?._gradePorProfessorRef) return 0;
    const pGrade = regrasGerais._gradePorProfessorRef[professorId];
    if (!pGrade) return 0;
    let count = 0;
    for (const [dKey, row] of Object.entries(pGrade)) {
      const dNum = toInt(dKey, 0);
      if (!dNum || !row) continue;
      const c1 = row[intAfter];
      const c2 = row[intAfter + 1];
      if (!c1 || !c2) continue;
      if (Number(c1.turma_id) !== Number(c2.turma_id)) continue;
      if (Number(c1.disciplina_id) !== Number(c2.disciplina_id)) continue;
      if (ignoreDia > 0 && dNum === Number(ignoreDia) && (!ignoreTurmaId || Number(c1.turma_id) === Number(ignoreTurmaId))) {
        continue;
      }
      count++;
    }
    return count;
  }

  function isPairBlockedForProf(
    pairGov,
    pStart,
    preferencias,
    professorId,
    regrasGerais = null,
    contextTurmaId = 0,
    contextDia = 0
  ) {
    if (!pairGov) return false;
    if (!pairGov.isPairBlocked(pStart)) return false;
    const pInfo = pairGov.getPairInfo(pStart);
    if (pInfo?.cortaRecreio && professorId) {
      if (
        regrasGerais?._probeMicroRecreioActive &&
        getModoAulasDuplasProfessor(preferencias, professorId, regrasGerais) === "obrigatorio"
      ) {
        return false;
      }
      if (professorAutorizaDuplaRecreio(preferencias, professorId, regrasGerais)) {
        const maxRec = getMaxDuplasRecreioProf(preferencias, professorId, regrasGerais);
        if (maxRec <= 0) return false;
        const usedOther = countProfRecreioPairsInGrade(
          pairGov,
          professorId,
          regrasGerais,
          contextTurmaId,
          contextDia
        );
        return usedOther >= maxRec;
      }
    }
    return true;
  }

  function buildTetoAulaSimplesMap(
    demandasNorm,
    validFixos,
    dispoIdx,
    diasList,
    periodosPorDia,
    preferencias,
    regrasGerais,
    poloNonSimplesPairsSet = null
  ) {
    const map = new Map();
    if (!Array.isArray(demandasNorm) || demandasNorm.length === 0) return map;

    const diasLivresPorProf = new Map();
    const countDiasLivres = (pId) => {
      if (diasLivresPorProf.has(pId)) return diasLivresPorProf.get(pId);
      let c = 0;
      for (const d of diasList) {
        let okDia = false;
        for (let p = 1; p <= periodosPorDia; p++) {
          if (professorPode(dispoIdx, pId, d, p)) {
            okDia = true;
            break;
          }
        }
        if (okDia) c++;
      }
      const res = Math.max(1, c);
      diasLivresPorProf.set(pId, res);
      return res;
    };

    const fixosPorTurmaDiscDia = new Map();
    for (const sf of validFixos || []) {
      const k = `${sf.turma_id}|${sf.disciplina_id}|${sf.dia}`;
      fixosPorTurmaDiscDia.set(k, (fixosPorTurmaDiscDia.get(k) || 0) + 1);
    }

    for (const dem of demandasNorm) {
      const pId = toInt(dem.professor_id, 0);
      const tId = toInt(dem.turma_id, 0);
      const dId = toInt(dem.disciplina_id, 0);
      if (!pId || !tId || !dId) continue;
      if (poloNonSimplesPairsSet && poloNonSimplesPairsSet.has(`${tId}|${dId}`)) continue;
      if (getModoAulasDuplasProfessor(preferencias, pId, regrasGerais) !== "simples") continue;

      const diasLivres = countDiasLivres(pId);
      let teto = Math.max(1, Math.ceil((dem.aulas_semanais || 1) / diasLivres));
      for (const dia of diasList) {
        const fxDia = fixosPorTurmaDiscDia.get(`${tId}|${dId}|${dia}`) || 0;
        if (fxDia > teto) teto = fxDia;
      }
      map.set(`${tId}|${dId}`, teto);
    }
    return map;
  }

  function getMaxAulasDiaEfetivo(turmaId, disciplinaId, professorId, rc02Cfg, regrasGerais) {
    const baseMax = getRc02MaxForDisc(rc02Cfg, disciplinaId);
    const tetoSimplesMap = regrasGerais?._tetoAulaSimplesMap;
    if (tetoSimplesMap instanceof Map && turmaId && disciplinaId) {
      const tetoSimples = tetoSimplesMap.get(`${Number(turmaId)}|${Number(disciplinaId)}`);
      if (tetoSimples !== undefined) {
        return Math.min(baseMax, tetoSimples);
      }
    }
    return baseMax;
  }

  function countDiscInDay(turmaGrade, dia, disciplinaId) {
    let count = 0;
    const row = turmaGrade?.[dia] || {};
    for (const p of Object.keys(row)) {
      const cell = row[p];
      if (cell && Number(cell.disciplina_id) === Number(disciplinaId)) count++;
    }
    return count;
  }

  function consecutiveRunIfPut(turmaGrade, dia, periodo, disciplinaId, periodosPorDia) {
    let left = 0;
    for (let p = periodo - 1; p >= 1; p--) {
      const cell = turmaGrade?.[dia]?.[p];
      if (cell && Number(cell.disciplina_id) === Number(disciplinaId)) left++;
      else break;
    }
    let right = 0;
    for (let p = periodo + 1; p <= periodosPorDia; p++) {
      const cell = turmaGrade?.[dia]?.[p];
      if (cell && Number(cell.disciplina_id) === Number(disciplinaId)) right++;
      else break;
    }
    return left + 1 + right;
  }

  function buildExcludentesMap(regrasGerais) {
    if (!regrasGerais) return null;
    if (regrasGerais._excludentesMap instanceof Map) return regrasGerais._excludentesMap;
    const raw = Array.isArray(regrasGerais.disciplinas_excludentes)
      ? regrasGerais.disciplinas_excludentes
      : [];
    const map = new Map();
    for (const pair of raw) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const d1 = toInt(pair[0], 0);
      const d2 = toInt(pair[1], 0);
      if (!d1 || !d2 || d1 === d2) continue;
      if (!map.has(d1)) map.set(d1, new Set());
      if (!map.has(d2)) map.set(d2, new Set());
      map.get(d1).add(d2);
      map.get(d2).add(d1);
    }
    if (regrasGerais && typeof regrasGerais === "object") {
      Object.defineProperty(regrasGerais, "_excludentesMap", {
        value: map,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return map;
  }

  function buildRecursosFisicosIndex(regrasGerais, payloadRecursos = null) {
    if (
      regrasGerais &&
      regrasGerais._recursosFisicosIdx &&
      regrasGerais._recursosFisicosIdx.byDisc instanceof Map
    ) {
      return regrasGerais._recursosFisicosIdx;
    }
    const rawList = Array.isArray(regrasGerais?.recursos_fisicos)
      ? regrasGerais.recursos_fisicos
      : Array.isArray(payloadRecursos)
      ? payloadRecursos
      : [];

    const list = [];
    const hardList = [];
    const byDisc = new Map();

    for (let i = 0; i < rawList.length; i++) {
      const r = rawList[i];
      if (!r || r.ativo === false) continue;
      const discIds = Array.isArray(r.disciplina_ids)
        ? uniq(r.disciplina_ids.map(x => toInt(x, 0)).filter(Boolean))
        : [];
      if (discIds.length === 0) continue;
      const rec = {
        id: String(r.id || `rec_${i + 1}`),
        nome: String(r.nome || `Sala ${i + 1}`),
        capacidade: Math.max(1, toInt(r.capacidade, 1)),
        modo: r.modo === "soft" ? "soft" : "hard",
        discSet: new Set(discIds),
      };
      list.push(rec);
      if (rec.modo === "hard") hardList.push(rec);
      for (const dId of discIds) {
        if (!byDisc.has(dId)) byDisc.set(dId, []);
        byDisc.get(dId).push(rec);
      }
    }

    const idx = { list, hardList, byDisc };
    if (regrasGerais && typeof regrasGerais === "object") {
      Object.defineProperty(regrasGerais, "_recursosFisicosIdx", {
        value: idx,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return idx;
  }

  function countRecursoUsageAt(gradePorTurma, rec, dia, periodo, ignoreTurmaId = 0, candidateUnitedRoomKey = null) {
    if (!gradePorTurma || !rec) return 0;
    let used = 0;
    const seenUnitedKeys = new Set();
    let sharesExistingUnitedRoom = false;

    for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || tId === ignoreTurmaId) continue;
      const cell = tGrade?.[dia]?.[periodo];
      if (!cell || !cell.disciplina_id) continue;
      if (!rec.discSet.has(toInt(cell.disciplina_id, 0))) continue;

      const uKey = cell.united_room_key || null;
      if (uKey) {
        if (candidateUnitedRoomKey && uKey === candidateUnitedRoomKey) {
          sharesExistingUnitedRoom = true;
        }
        if (seenUnitedKeys.has(uKey)) continue;
        seenUnitedKeys.add(uKey);
      }
      used += 1 + toInt(cell.extra_rooms_count, 0);
    }

    return sharesExistingUnitedRoom ? -1 : used;
  }

  function canUseRecursosFisicosAt(
    gradePorTurma,
    regrasGerais,
    dia,
    periodo,
    disciplinaId,
    ignoreTurmaId = 0,
    candidateUnitedRoomKey = null,
    strict = true
  ) {
    if (!strict || !regrasGerais) return true;
    const idx = buildRecursosFisicosIndex(regrasGerais);
    if (!idx || idx.list.length === 0) return true;
    const recs = idx.byDisc.get(toInt(disciplinaId, 0));
    if (!recs || recs.length === 0) return true;

    for (const rec of recs) {
      if (rec.modo !== "hard") continue;
      const used = countRecursoUsageAt(gradePorTurma, rec, dia, periodo, ignoreTurmaId, candidateUnitedRoomKey);
      if (used >= 0 && used >= rec.capacidade) {
        return false;
      }
    }
    return true;
  }

  function areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, diasToCheck, periodosPorDia, strict = true) {
    if (!strict || !regrasGerais) return true;
    const idx = buildRecursosFisicosIndex(regrasGerais);
    if (!idx || idx.hardList.length === 0) return true;

    for (const d of diasToCheck) {
      for (let p = 1; p <= periodosPorDia; p++) {
        for (const rec of idx.hardList) {
          let used = 0;
          let allLocked = true;
          const seenUnitedKeys = new Set();

          for (const [, tGrade] of Object.entries(gradePorTurma)) {
            const cell = tGrade?.[d]?.[p];
            if (!cell || !cell.disciplina_id) continue;
            if (!rec.discSet.has(toInt(cell.disciplina_id, 0))) continue;
            if (!cell.locked) allLocked = false;
            const uKey = cell.united_room_key || null;
            if (uKey) {
              if (seenUnitedKeys.has(uKey)) continue;
              seenUnitedKeys.add(uKey);
            }
            used += 1 + toInt(cell.extra_rooms_count, 0);
          }

          if (used > rec.capacidade && !allLocked) {
            return false;
          }
        }
      }
    }
    return true;
  }

  function resolveBlocosSimultaneosEngine(payload, regrasGerais, demandasAjustadas, turmaIds, turno) {
    const turnoKey = String(turno || "matutino").trim().toLowerCase();
    const turmaSet = new Set((turmaIds || []).map(Number));
    const demByPair = new Map();
    for (const d of demandasAjustadas || []) {
      const k = `${d.turma_id}|${d.disciplina_id}`;
      if (!demByPair.has(k)) demByPair.set(k, d);
    }

    const rawSources = [];
    if (Array.isArray(payload?.blocos_simultaneos) && payload.blocos_simultaneos.length > 0) {
      rawSources.push(...payload.blocos_simultaneos);
    } else if (Array.isArray(regrasGerais?.blocos_simultaneos) && regrasGerais.blocos_simultaneos.length > 0) {
      rawSources.push(...regrasGerais.blocos_simultaneos);
    }
    if (rawSources.length === 0) return [];

    const out = [];
    const seenIds = new Set();

    for (let i = 0; i < rawSources.length; i++) {
      const b = rawSources[i];
      if (!b || b.ativo === false) continue;
      if (b.turno && String(b.turno).trim().toLowerCase() !== turnoKey) continue;
      const bId = String(b.id || `bloco_${i + 1}`);
      if (seenIds.has(bId)) continue;
      seenIds.add(bId);

      const itemPorTurma = new Map();
      if (Array.isArray(b.itens) && b.itens.length > 0) {
        for (const it of b.itens) {
          const tid = toInt(it?.turma_id, 0);
          const did = toInt(it?.disciplina_id, 0);
          if (!tid || !did || (turmaSet.size > 0 && !turmaSet.has(tid))) continue;
          const demRef = demByPair.get(`${tid}|${did}`);
          if (!demRef) continue;
          if (Array.isArray(it?.co_professores) && it.co_professores.length > 0) {
            const extraCo = it.co_professores.map(x => toInt(x, 0)).filter(x => x > 0 && x !== demRef.professor_id);
            demRef.co_professores = uniq([...(demRef.co_professores || []), ...extraCo]);
          }
          if (toInt(it?.extra_rooms_count, 0) > 0) {
            demRef.extra_rooms_count = Math.max(toInt(demRef.extra_rooms_count, 0), toInt(it.extra_rooms_count, 0));
          }
          if (!itemPorTurma.has(tid)) itemPorTurma.set(tid, demRef);
        }
      }

      const tIds = Array.isArray(b.turma_ids) ? b.turma_ids.map(x => toInt(x, 0)).filter(Boolean) : [];
      const dIds = Array.isArray(b.disciplina_ids) ? b.disciplina_ids.map(x => toInt(x, 0)).filter(Boolean) : [];
      for (const tid of tIds) {
        if (turmaSet.size > 0 && !turmaSet.has(tid)) continue;
        if (itemPorTurma.has(tid)) continue;
        for (const did of dIds) {
          const demRef = demByPair.get(`${tid}|${did}`);
          if (demRef) {
            itemPorTurma.set(tid, demRef);
            break;
          }
        }
      }

      const demandasBloco = Array.from(itemPorTurma.values());
      if (demandasBloco.length < 2) continue;

      const extrasBloqueados = Array.isArray(b.professores_extras_bloqueados)
        ? uniq(b.professores_extras_bloqueados.map(x => toInt(x, 0)).filter(Boolean))
        : [];
      if (extrasBloqueados.length > 0 && demandasBloco[0]) {
        const leader = demandasBloco[0];
        const extraCo = extrasBloqueados.filter(x => x !== leader.professor_id);
        leader.co_professores = uniq([...(leader.co_professores || []), ...extraCo]);
        if (!leader.extra_rooms_count && toInt(b.salas_simultaneas, 0) > demandasBloco.length) {
          leader.extra_rooms_count = toInt(b.salas_simultaneas, 0) - demandasBloco.length;
        }
      }

      const minSemanal = Math.min(...demandasBloco.map(d => d.aulas_semanais || 0));
      const metaSinc =
        toInt(b.aulas_sincronizadas, 0) > 0
          ? Math.min(toInt(b.aulas_sincronizadas, 0), minSemanal)
          : minSemanal;
      if (metaSinc <= 0) continue;

      out.push({
        id: bId,
        nome: String(b.nome || `Super-Aula ${i + 1}`),
        permitir_mesmo_prof_simultaneo: b.permitir_mesmo_prof_simultaneo !== false,
        conflito_fisico_polo: Boolean(b.conflito_fisico_polo),
        motivo_conflito_polo: b.motivo_conflito_polo || null,
        salas_simultaneas: toInt(b.salas_simultaneas, 0) || demandasBloco.length,
        professores_extras_bloqueados: extrasBloqueados,
        modo: b.modo === "soft" ? "soft" : "hard",
        aulas_sincronizadas: metaSinc,
        demandas: demandasBloco,
      });
    }

    return out;
  }

  /**
   * Constrói o índice de Governança Multi-Escola de Pares de Aulas Duplas
   * (Ordem de prioridade #1-#2, #4-#5, etc., modos: obrigatorio | prioritario | permitido | bloqueado,
   * e bloqueio de pares que cortam o recreio/intervalo específico do turno ativo).
   */
  function buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia) {
    const turnoKey = String(turno || regrasGerais?._turno || "matutino").toLowerCase();
    if (
      regrasGerais &&
      regrasGerais._pairGov &&
      typeof regrasGerais._pairGov.getPairInfo === "function" &&
      regrasGerais._pairGov.periodosPorDia === periodosPorDia &&
      regrasGerais._pairGov.turnoKey === turnoKey
    ) {
      return regrasGerais._pairGov;
    }

    const isNoturno = turnoKey.includes("noturno");
    const govApos = toInt(regrasGerais?._intervalos_governanca?.[turnoKey]?.apos_periodo, 0);
    const cfgAposRaw = regrasGerais?.recreio_apos_periodo?.[turnoKey];
    const cfgApos = cfgAposRaw !== undefined ? toInt(cfgAposRaw, 0) : null;

    // Prioriza o intervalo real cadastrado em Direção > Governança quando válido para os períodos do turno;
    // caso contrário usa recreio_apos_periodo[turno] (corrigindo legado noturno=2 quando turno tem >=5 aulas)
    let intAfter = 3;
    if (govApos > 0 && govApos < periodosPorDia) {
      intAfter = govApos;
    } else if (cfgApos !== null && cfgApos >= 0 && cfgApos < periodosPorDia) {
      intAfter = isNoturno && cfgApos === 2 && periodosPorDia >= 5 ? 3 : cfgApos;
    } else {
      intAfter = isNoturno ? (periodosPorDia >= 5 ? 3 : 2) : 3;
    }

    const bloquearRecreio =
      regrasGerais?.bloquear_duplas_no_recreio !== undefined
        ? Boolean(regrasGerais.bloquear_duplas_no_recreio)
        : regrasGerais?.aulas_duplas_separar_recreio !== undefined
        ? !regrasGerais.aulas_duplas_separar_recreio
        : true;

    const rawList = Array.isArray(regrasGerais?.pares_duplas_governanca)
      ? regrasGerais.pares_duplas_governanca
      : [];

    // Identifica recreios de outros turnos para não bloquear indevidamente um par válido do turno atual
    const otherShiftRecesses = new Set();
    if (regrasGerais?.recreio_apos_periodo && typeof regrasGerais.recreio_apos_periodo === "object") {
      for (const [tk, val] of Object.entries(regrasGerais.recreio_apos_periodo)) {
        if (String(tk).toLowerCase() !== turnoKey) {
          const rv = toInt(val, 0);
          if (rv > 0 && rv !== intAfter) otherShiftRecesses.add(rv);
        }
      }
    }

    const defaultOrder = [];
    if (periodosPorDia >= 2) defaultOrder.push(1);
    if (intAfter > 0 && intAfter + 1 < periodosPorDia && !defaultOrder.includes(intAfter + 1)) {
      defaultOrder.push(intAfter + 1);
    }
    for (let p = 1; p < periodosPorDia; p++) {
      if (p === intAfter) continue;
      if (!defaultOrder.includes(p)) defaultOrder.push(p);
    }
    if (intAfter > 0 && intAfter < periodosPorDia && !defaultOrder.includes(intAfter)) {
      defaultOrder.push(intAfter);
    }

    const byStart = new Map();
    const orderedStarts = [];

    for (const item of rawList) {
      const ini = Number(item?.inicio ?? item?.p1 ?? 0);
      if (ini >= 1 && ini < periodosPorDia && !byStart.has(ini)) {
        let modo = String(item?.modo || "prioritario").toLowerCase();
        if (!["obrigatorio", "prioritario", "permitido", "bloqueado"].includes(modo)) {
          modo = "prioritario";
        }
        // Se o par veio 'bloqueado' apenas por ser o recreio de OUTRO turno (ex: #3-#4 da manhã num turno de 4 aulas com recreio no #2), libera no turno atual
        if (
          modo === "bloqueado" &&
          ini !== intAfter &&
          (item?.bloqueado_por_recreio || otherShiftRecesses.has(ini))
        ) {
          modo = ini === intAfter + 1 ? "prioritario" : "permitido";
        }
        if (bloquearRecreio && intAfter > 0 && ini === intAfter) {
          modo = "bloqueado";
        }
        byStart.set(ini, { inicio: ini, fim: ini + 1, modo });
        orderedStarts.push(ini);
      }
    }

    for (const ini of defaultOrder) {
      if (!byStart.has(ini)) {
        const isRecreioPair = intAfter > 0 && ini === intAfter;
        const modo =
          isRecreioPair && bloquearRecreio
            ? "bloqueado"
            : orderedStarts.length < 2
            ? "prioritario"
            : "permitido";
        byStart.set(ini, { inicio: ini, fim: ini + 1, modo });
        orderedStarts.push(ini);
      }
    }

    const totalPairs = Math.max(1, orderedStarts.length);
    orderedStarts.forEach((ini, idx) => {
      const info = byStart.get(ini);
      info.rank = idx;
      info.cortaRecreio = intAfter > 0 && ini === intAfter;
      const rankFactor = Math.max(1, totalPairs - idx);

      if (info.modo === "bloqueado") {
        info.pairScoreBonus = 85000;
        info.seedScoreBonus = 750;
        info.qualityWeight = -8000;
      } else if (info.modo === "obrigatorio") {
        info.pairScoreBonus = -(7500 + rankFactor * 500);
        info.seedScoreBonus = -(980 + rankFactor * 95);
        info.qualityWeight = 260 + rankFactor * 50;
      } else if (info.modo === "prioritario") {
        info.pairScoreBonus = -(5200 + rankFactor * 380);
        info.seedScoreBonus = -(680 + rankFactor * 70);
        info.qualityWeight = 120 + rankFactor * 32;
      } else {
        info.pairScoreBonus = -(3500 + rankFactor * 180);
        info.seedScoreBonus = -(400 + rankFactor * 35);
        info.qualityWeight = 50 + rankFactor * 14;
      }
    });

    return {
      turnoKey,
      periodosPorDia,
      intAfter,
      bloquearRecreio,
      orderedStarts,
      getPairInfo(pStart) {
        return byStart.get(Number(pStart)) || null;
      },
      isPairBlocked(pStart) {
        const info = byStart.get(Number(pStart));
        return info ? info.modo === "bloqueado" : false;
      },
      isPairMandatory(pStart) {
        const info = byStart.get(Number(pStart));
        return info ? info.modo === "obrigatorio" : false;
      },
    };
  }

  /**
   * Índice O(1) de Governança de Prioridade de Geminação por Disciplina (`prioridade_geminacao_disciplinas`).
   * - Se vazio (`hasRanking === false`), mantém comportamento neutro 100% retrocompatível.
   * - Se configurado (`[id1, id2, ...]`), atribui rank 1..N e peso monotônico decrescente (1º > 2º > ... > não listadas).
   */
  function buildDiscGeminationPriorityIndex(regrasGerais) {
    if (
      regrasGerais &&
      regrasGerais._discGemPrioIdx &&
      regrasGerais._discGemPrioIdx.byDisc instanceof Map &&
      typeof regrasGerais._discGemPrioIdx.getWeight === "function"
    ) {
      return regrasGerais._discGemPrioIdx;
    }

    const raw = Array.isArray(regrasGerais?.prioridade_geminacao_disciplinas)
      ? regrasGerais.prioridade_geminacao_disciplinas
      : [];

    const orderedIds = [];
    const byDisc = new Map();
    for (const item of raw) {
      const id = toInt(
        typeof item === "object" && item !== null ? item.disciplina_id ?? item.id : item,
        0
      );
      if (id > 0 && !byDisc.has(id)) {
        orderedIds.push(id);
        byDisc.set(id, null);
      }
    }

    const total = orderedIds.length;
    orderedIds.forEach((id, idx) => {
      const rank = idx + 1;
      const baseDecay = Math.max(240, 1000 - idx * 115);
      const strictStep = (total - idx) * 45;
      const weight = baseDecay + strictStep;
      const slotMultiplier = 1 + Math.min(0.65, weight / 2200);
      byDisc.set(id, {
        disciplina_id: id,
        rank,
        weight,
        slotMultiplier,
      });
    });

    const idxObj = {
      hasRanking: total > 0,
      orderedIds,
      byDisc,
      getRank(discId) {
        const info = byDisc.get(toInt(discId, 0));
        return info ? info.rank : 9999;
      },
      getWeight(discId) {
        const info = byDisc.get(toInt(discId, 0));
        return info ? info.weight : 0;
      },
      getSlotMultiplier(discId) {
        const info = byDisc.get(toInt(discId, 0));
        return info ? info.slotMultiplier : 1.0;
      },
      isPrioritized(discId) {
        return byDisc.has(toInt(discId, 0));
      },
    };

    if (regrasGerais && typeof regrasGerais === "object") {
      Object.defineProperty(regrasGerais, "_discGemPrioIdx", {
        value: idxObj,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return idxObj;
  }

  /**
   * Índice O(1) de Governança de Espaçamento Pedagógico — Intervalo 48 Horas (`disciplinas_intervalo_48h`, máx. 4).
   * Prioridade suave (nunca bloqueia fechamento 100%): busca pular ao menos 1 dia útil (`|dia_A - dia_B| >= 2`)
   * antes de repetir a mesma disciplina na mesma turma (ex.: Seg -> Qua -> Sex; Sex <-> Seg válido pelo fim de semana).
   */
  function buildIntervalo48hIndex(regrasGerais) {
    if (
      regrasGerais &&
      regrasGerais._intervalo48hIdx &&
      regrasGerais._intervalo48hIdx.byDisc instanceof Map &&
      typeof regrasGerais._intervalo48hIdx.computeSlotPenalty === "function"
    ) {
      return regrasGerais._intervalo48hIdx;
    }

    const raw = Array.isArray(regrasGerais?.disciplinas_intervalo_48h)
      ? regrasGerais.disciplinas_intervalo_48h
      : [];

    const orderedIds = [];
    const byDisc = new Map();
    for (const item of raw) {
      if (orderedIds.length >= 4) break;
      const id = toInt(
        typeof item === "object" && item !== null ? item.disciplina_id ?? item.id : item,
        0
      );
      if (id > 0 && !byDisc.has(id)) {
        orderedIds.push(id);
        byDisc.set(id, null);
      }
    }

    orderedIds.forEach((id, idx) => {
      byDisc.set(id, {
        disciplina_id: id,
        rank: idx + 1,
        adjPenalty: Math.max(3000, 5200 - idx * 600),
        doubleDoubleExtra: Math.max(1200, 2100 - idx * 250),
        evalWeight: Math.max(300, 520 - idx * 60),
      });
    });

    const idxObj = {
      hasAny: orderedIds.length > 0,
      orderedIds,
      byDisc,
      getInfo(discId) {
        return byDisc.get(toInt(discId, 0)) || null;
      },
      isTracked(discId) {
        return byDisc.has(toInt(discId, 0));
      },
      computeSlotPenalty(turmaGrade, dia, disciplinaId, addingLessons = 1) {
        if (!turmaGrade) return 0;
        const info = byDisc.get(toInt(disciplinaId, 0));
        if (!info) return 0;
        const dNum = toInt(dia, 0);
        const inSameDay = countDiscInDay(turmaGrade, dNum, disciplinaId);
        const prevCount = countDiscInDay(turmaGrade, dNum - 1, disciplinaId);
        const nextCount = countDiscInDay(turmaGrade, dNum + 1, disciplinaId);

        if (inSameDay === 0) {
          if (prevCount === 0 && nextCount === 0) return -260;
          let pen = 0;
          if (prevCount > 0) {
            pen +=
              info.adjPenalty +
              (prevCount >= 2 && addingLessons >= 2
                ? info.doubleDoubleExtra
                : prevCount >= 2 || addingLessons >= 2
                ? Math.round(info.doubleDoubleExtra * 0.45)
                : 0);
          }
          if (nextCount > 0) {
            pen +=
              info.adjPenalty +
              (nextCount >= 2 && addingLessons >= 2
                ? info.doubleDoubleExtra
                : nextCount >= 2 || addingLessons >= 2
                ? Math.round(info.doubleDoubleExtra * 0.45)
                : 0);
          }
          if (prevCount > 0 && nextCount > 0) {
            pen += Math.round(info.adjPenalty * 0.85);
          }
          return pen;
        }

        // Já existe aula no mesmo dia (completando dupla geminada): jamais impede geminar,
        // apenas desempata levemente contra formar 2h+2h colados quando houver outro dia limpo
        if (prevCount >= 2 || nextCount >= 2) {
          return Math.round(info.doubleDoubleExtra * 0.32);
        }
        return 0;
      },
      computeTurma48hAdjacencyCost(turmaGrade, diasList) {
        if (!turmaGrade || orderedIds.length === 0) return 0;
        const sortedDias = [...(diasList || [1, 2, 3, 4, 5])].map(Number).sort((a, b) => a - b);
        let cost = 0;
        for (const id of orderedIds) {
          const info = byDisc.get(id);
          if (!info) continue;
          for (let i = 0; i < sortedDias.length - 1; i++) {
            const dA = sortedDias[i];
            const dB = sortedDias[i + 1];
            if (dB - dA !== 1) continue;
            const cA = countDiscInDay(turmaGrade, dA, id);
            const cB = countDiscInDay(turmaGrade, dB, id);
            if (cA > 0 && cB > 0) {
              cost +=
                info.adjPenalty +
                (cA >= 2 && cB >= 2
                  ? info.doubleDoubleExtra
                  : cA >= 2 || cB >= 2
                  ? Math.round(info.doubleDoubleExtra * 0.45)
                  : 0);
              if (
                i > 0 &&
                sortedDias[i] - sortedDias[i - 1] === 1 &&
                countDiscInDay(turmaGrade, sortedDias[i - 1], id) > 0
              ) {
                cost += Math.round(info.adjPenalty * 0.85);
              }
            }
          }
        }
        return cost;
      },
    };

    if (regrasGerais && typeof regrasGerais === "object") {
      Object.defineProperty(regrasGerais, "_intervalo48hIdx", {
        value: idxObj,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return idxObj;
  }

  function isProibirSeparadasEfetivo(regrasGerais, turmaId = 0, disciplinaId = 0) {
    const globalProibir = regrasGerais ? regrasGerais.proibir_aulas_separadas_mesmo_dia !== false : true;
    if (!globalProibir) return false;
    if (regrasGerais?._probeMicroSeparadasDia) return false;
    const excList = regrasGerais?.excecoes_separadas_mesmo_dia;
    if (Array.isArray(excList) && excList.length > 0 && turmaId && disciplinaId) {
      if (excList.includes(`${Number(turmaId)}|${Number(disciplinaId)}`)) return false;
    }
    return true;
  }

  /**
   * Valida se alocar `disciplinaId` em `(dia, periodo)` da `turmaGrade` respeita:
   * 1. Proibição de aulas separadas da mesma disciplina no mesmo dia (ex.: 1º e 6º horário)
   * 2. Limite máximo de aulas da mesma disciplina no mesmo dia (RC-02 / max_aulas_mesmo_dia)
   * 3. Limite máximo de aulas consecutivas (RC-01)
   * 4. Bloqueio de pares geminados proibidos pela escola ou que cortam o recreio/intervalo (ex.: #3-#4)
   */
  function canPlaceDiscInTurmaSlot({
    turmaGrade,
    dia,
    periodo,
    disciplinaId,
    professorId = 0,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
  }) {
    const row = turmaGrade?.[dia] || {};
    let countExisting = 0;
    let minP = periodo;
    let maxP = periodo;
    let resolvedProfId = toInt(professorId, 0);
    const exclMap = strictPedagogical ? buildExcludentesMap(regrasGerais) : null;
    const exclSet = exclMap ? exclMap.get(Number(disciplinaId)) : null;

    for (let p = 1; p <= periodosPorDia; p++) {
      if (p === periodo) continue;
      const cell = row[p];
      if (!cell || !cell.disciplina_id) continue;
      const cellDiscId = Number(cell.disciplina_id);
      if (exclSet && exclSet.has(cellDiscId)) {
        return false;
      }
      if (cellDiscId === Number(disciplinaId)) {
        countExisting++;
        if (!resolvedProfId && cell.professor_id) resolvedProfId = Number(cell.professor_id);
        if (p < minP) minP = p;
        if (p > maxP) maxP = p;
      }
    }

    if (countExisting === 0) return true;

    const totalAfter = countExisting + 1;
    const maxDia = getMaxAulasDiaEfetivo(
      turmaGrade?._turmaId || 0,
      disciplinaId,
      resolvedProfId,
      rc02Cfg,
      regrasGerais
    );
    const proibirSeparadas = isProibirSeparadasEfetivo(
      regrasGerais,
      turmaGrade?._turmaId || 0,
      disciplinaId
    );

    // Regra 1: Jamais permitir aulas separadas da mesma disciplina no mesmo dia (ex: 1º e 6º horário)
    if (proibirSeparadas && maxP - minP + 1 !== totalAfter) {
      return false;
    }

    // Regra 2: Respeitar máximo de aulas por dia (incluindo Aula Simples = 1/dia), máximo de consecutivas e bloqueio de recreio/pares
    if (strictPedagogical) {
      if (totalAfter > maxDia) return false;
      if (totalAfter > rc01MaxConsecutivas) return false;

      if (minP < maxP) {
        const pairGov =
          typeof regrasGerais?._pairGov?.getPairInfo === "function"
            ? regrasGerais._pairGov
            : buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia);
        const ctxTurmaId = toInt(turmaGrade?._turmaId, 0);
        const hasAt = (q) => q === periodo || Number(row[q]?.disciplina_id) === Number(disciplinaId);
        for (let p = minP; p < maxP; p++) {
          if (hasAt(p) && hasAt(p + 1) && isPairBlockedForProf(pairGov, p, null, resolvedProfId, regrasGerais, ctxTurmaId, dia)) {
            return false;
          }
        }
      }
    }

    return true;
  }

  /**
   * Verifica se o dia inteiro `dia` de uma `turmaGrade` está pedagogicamente válido
   * após uma permutação (Swap / Kempe Chain / Tabu Ejection).
   */
  function isTurmaDayPedagogicallyValid({
    turmaGrade,
    dia,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
  }) {
    const row = turmaGrade?.[dia] || {};
    const byDisc = new Map();

    for (let p = 1; p <= periodosPorDia; p++) {
      const cell = row[p];
      if (!cell || !cell.disciplina_id) continue;
      const dId = Number(cell.disciplina_id);
      let st = byDisc.get(dId);
      if (!st) {
        st = { count: 0, minP: p, maxP: p, allLocked: true, profId: toInt(cell.professor_id, 0) };
        byDisc.set(dId, st);
      }
      st.count++;
      if (!st.profId && cell.professor_id) st.profId = toInt(cell.professor_id, 0);
      if (p < st.minP) st.minP = p;
      if (p > st.maxP) st.maxP = p;
      if (!cell.locked) st.allLocked = false;
    }

    const pairGov =
      typeof regrasGerais?._pairGov?.getPairInfo === "function"
        ? regrasGerais._pairGov
        : buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia);
    const ctxTurmaIdDay = toInt(turmaGrade?._turmaId, 0);

    for (const [dId, st] of byDisc.entries()) {
      if (st.count <= 1 || st.allLocked) continue;

      const proibirSeparadas = isProibirSeparadasEfetivo(regrasGerais, ctxTurmaIdDay, dId);
      if (proibirSeparadas && st.maxP - st.minP + 1 !== st.count) {
        return false;
      }

      if (strictPedagogical) {
        const maxDia = getMaxAulasDiaEfetivo(
          turmaGrade?._turmaId || 0,
          dId,
          st.profId,
          rc02Cfg,
          regrasGerais
        );
        if (st.count > maxDia) return false;
        if (st.count > rc01MaxConsecutivas) return false;

        const ctxTurmaId = toInt(turmaGrade?._turmaId, 0);
        for (let p = st.minP; p < st.maxP; p++) {
          if (
            Number(row[p]?.disciplina_id) === dId &&
            Number(row[p + 1]?.disciplina_id) === dId &&
            isPairBlockedForProf(pairGov, p, null, st.profId, regrasGerais, ctxTurmaId, dia)
          ) {
            return false;
          }
        }
      }
    }

    if (strictPedagogical) {
      const exclMap = regrasGerais?._excludentesMap || buildExcludentesMap(regrasGerais);
      if (exclMap && exclMap.size > 0) {
        const discIds = Array.from(byDisc.keys());
        for (let i = 0; i < discIds.length; i++) {
          const dA = discIds[i];
          const setA = exclMap.get(dA);
          if (!setA) continue;
          for (let j = i + 1; j < discIds.length; j++) {
            const dB = discIds[j];
            if (setA.has(dB)) {
              const stA = byDisc.get(dA);
              const stB = byDisc.get(dB);
              if (!(stA?.allLocked && stB?.allLocked)) {
                return false;
              }
            }
          }
        }
      }

      if (regrasGerais?._gradePorTurmaRef) {
        if (
          !areRecursosFisicosValidInDays(
            regrasGerais._gradePorTurmaRef,
            regrasGerais,
            [dia],
            periodosPorDia,
            strictPedagogical
          )
        ) {
          return false;
        }
      }

      if (regrasGerais?._dispoIdxRef && regrasGerais?._gradePorProfessorRef) {
        const checkedProfs = new Set();
        for (let p = 1; p <= periodosPorDia; p++) {
          const cell = row[p];
          if (!cell || cell.locked || !cell.professor_id) continue;
          const pId = Number(cell.professor_id);
          if (checkedProfs.has(pId)) continue;
          checkedProfs.add(pId);
          if (
            !canProfRespectDailyCpfCap(
              regrasGerais._dispoIdxRef,
              regrasGerais._gradePorProfessorRef[pId],
              pId,
              dia,
              0
            )
          ) {
            return false;
          }
        }
      }
    }

    return true;
  }

  function computeSlotScore({
    turmaGrade,
    profGrade,
    dispoIdx,
    dia,
    periodo,
    periodosPorDia,
    professorId,
    disciplinaId,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferenciasProfessor,
  }) {
    let score = 0;

    if (professorEvitaForte(dispoIdx, professorId, dia, periodo)) {
      score += 135000;
    } else if (professorEvita(dispoIdx, professorId, dia, periodo)) {
      score += 1800;
    }
    if (professorEvitaInterturno(dispoIdx, professorId, dia, periodo)) {
      score += 28000;
    }
    if (exceedsSoftDailyCpfCap(dispoIdx, profGrade, professorId, dia)) {
      score += 25000;
    }
    if (regrasGerais?._gradePorTurmaRef) {
      const recIdx = buildRecursosFisicosIndex(regrasGerais);
      const recs = recIdx?.byDisc?.get(toInt(disciplinaId, 0));
      if (recs && recs.length > 0) {
        for (const rec of recs) {
          const used = countRecursoUsageAt(regrasGerais._gradePorTurmaRef, rec, dia, periodo, 0, null);
          if (rec.modo === "soft" && used >= rec.capacidade) {
            score += 32000 + (used - rec.capacidade + 1) * 8000;
          } else if (used > 0) {
            score += used * 18;
          }
        }
      }
    }

    const turmaDayCount = Object.values(turmaGrade?.[dia] || {}).filter(Boolean).length;
    score += turmaDayCount * 1.0;

    if (periodo === 1 || periodo === periodosPorDia) {
      score += 0.35;
    }

    const consec = consecutiveRunIfPut(turmaGrade, dia, periodo, disciplinaId, periodosPorDia);
    if (consec > rc01MaxConsecutivas) {
      score += 80000 + (consec - rc01MaxConsecutivas) * 20000;
    }

    const leftCell = periodo > 1 ? turmaGrade?.[dia]?.[periodo - 1] : null;
    const rightCell = periodo < periodosPorDia ? turmaGrade?.[dia]?.[periodo + 1] : null;
    const leftSame = leftCell && Number(leftCell.disciplina_id) === Number(disciplinaId);
    const rightSame = rightCell && Number(rightCell.disciplina_id) === Number(disciplinaId);

    const modoDuplasProf = getModoAulasDuplasProfessor(null, professorId, regrasGerais);
    const profPrefereUnica = modoDuplasProf === "simples" || Boolean(preferenciasProfessor?.prefere_aula_unica);
    const prefDuplasEscola = regrasGerais ? Boolean(regrasGerais.preferencia_aulas_duplas) : true;
    const prefDuplas = modoDuplasProf === "obrigatorio" || modoDuplasProf === "prioritario" || (prefDuplasEscola && !profPrefereUnica);
    const proibirSeparadas = isProibirSeparadasEfetivo(regrasGerais, turmaGrade?._turmaId || 0, disciplinaId);
    const maxDia = getMaxAulasDiaEfetivo(turmaGrade?._turmaId || 0, disciplinaId, professorId, rc02Cfg, regrasGerais);
    const inDay = countDiscInDay(turmaGrade, dia, disciplinaId);
    const strictCap = !!rc02Cfg?.strictCapMock;

    const exclMap = buildExcludentesMap(regrasGerais);
    const exclSet = exclMap ? exclMap.get(Number(disciplinaId)) : null;
    if (exclSet && exclSet.size > 0) {
      const rowDia = turmaGrade?.[dia] || {};
      for (const c of Object.values(rowDia)) {
        if (c && exclSet.has(Number(c.disciplina_id))) {
          score += 65000;
          break;
        }
      }
    }

    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const intAfter = pairGov.intAfter;
    const evitaSepararRecreio = pairGov.bloquearRecreio;

    if (inDay >= 1 && !leftSame && !rightSame) {
      // Penalidade severíssima para aulas separadas da mesma disciplina no mesmo dia (ex.: 1º e 6º horário)
      score += proibirSeparadas ? 150000 : 45000;
    }

    if (!prefDuplas) {
      if (leftSame || rightSame) score += profPrefereUnica ? 4500 : 2000;
      else if (profPrefereUnica && inDay > 0) score += 4500;
    } else {
      const discPrio = buildDiscGeminationPriorityIndex(regrasGerais);
      const prioMult = discPrio.hasRanking ? discPrio.getSlotMultiplier(disciplinaId) : 1.0;
      const prioWeight = discPrio.hasRanking ? discPrio.getWeight(disciplinaId) : 0;

      if (leftSame || rightSame) {
        const pStart = leftSame ? periodo - 1 : periodo;
        const pInfo = pairGov.getPairInfo(pStart);
        const blockedForThisProf = isPairBlockedForProf(pairGov, pStart, null, professorId, regrasGerais);
        if (blockedForThisProf) {
          score += 85000;
        } else if (consec <= rc01MaxConsecutivas && inDay < maxDia) {
          // Se o par corta o recreio mas foi autorizado individualmente pelo diretor p/ este professor, usa apenas como última opção (-1800 vs -5200/-7500)
          const rawPairBonus = pInfo?.modo === "bloqueado" ? -1800 : pInfo ? pInfo.pairScoreBonus : -4800;
          score += pInfo?.modo === "bloqueado" ? rawPairBonus : Math.round(rawPairBonus * prioMult);
        }
      } else if (inDay === 0) {
        // Verifica se este slot possui vizinho imediato livre e permitido pela governança da escola/professor para formar aula dupla depois
        const leftInfo = periodo > 1 ? pairGov.getPairInfo(periodo - 1) : null;
        const rightInfo = periodo < periodosPorDia ? pairGov.getPairInfo(periodo) : null;
        const leftBlocked = periodo > 1 ? isPairBlockedForProf(pairGov, periodo - 1, null, professorId, regrasGerais) : true;
        const rightBlocked = periodo < periodosPorDia ? isPairBlockedForProf(pairGov, periodo, null, professorId, regrasGerais) : true;

        const canPairLeft =
          periodo > 1 &&
          leftInfo &&
          !leftBlocked &&
          !turmaGrade?.[dia]?.[periodo - 1] &&
          !profGrade?.[dia]?.[periodo - 1] &&
          professorPode(dispoIdx, professorId, dia, periodo - 1);

        const canPairRight =
          periodo < periodosPorDia &&
          rightInfo &&
          !rightBlocked &&
          !turmaGrade?.[dia]?.[periodo + 1] &&
          !profGrade?.[dia]?.[periodo + 1] &&
          professorPode(dispoIdx, professorId, dia, periodo + 1);

        if (canPairLeft || canPairRight) {
          const prioSeedBoost = prioWeight > 0 ? Math.round(prioWeight * 2.4) : 0;
          const bonusLeft = canPairLeft
            ? leftInfo.modo === "bloqueado"
              ? -120
              : Math.round(leftInfo.seedScoreBonus * prioMult) - prioSeedBoost
            : 0;
          const bonusRight = canPairRight
            ? rightInfo.modo === "bloqueado"
              ? -120
              : Math.round(rightInfo.seedScoreBonus * prioMult) - prioSeedBoost
            : 0;
          score += Math.min(bonusLeft, bonusRight);
        } else {
          score += 650 + Math.round(prioWeight * 2.2);
        }

        // Se este horário faz parte de um bloco OBRIGATÓRIO cujo par vizinho já está ocupado por OUTRA disciplina,
        // penaliza quebrar o bloco obrigatório com duas disciplinas avulsas
        if (leftInfo?.modo === "obrigatorio" && leftCell && !leftSame) {
          score += 1400;
        }
        if (rightInfo?.modo === "obrigatorio" && rightCell && !rightSame) {
          score += 1400;
        }
      }
    }

    if (inDay >= maxDia) {
      if (strictCap || rc02Cfg.modo === "hard" || (rc02Cfg.bloqueioHard && maxDia === rc02Cfg.maxHardPadrao)) {
        score += 150000;
      } else {
        score += 35000 + (inDay - maxDia + 1) * 10000;
      }
    }

    const int48SlotIdx = buildIntervalo48hIndex(regrasGerais);
    if (int48SlotIdx.hasAny) {
      score += int48SlotIdx.computeSlotPenalty(turmaGrade, dia, disciplinaId, 1);
    }

    let profDayCount = 0;
    let hasEarlyClasses = false;
    let hasLateClasses = false;
    const profRow = profGrade?.[dia] || {};
    for (const p of Object.keys(profRow)) {
      if (profRow[p]) {
        profDayCount++;
        if (Number(p) < periodo) hasEarlyClasses = true;
        if (Number(p) > periodo) hasLateClasses = true;
      }
    }
    if (profDayCount > 0) score -= 0.3;

    if (preferenciasProfessor?.evitar_janela_interna !== false) {
      const profLeftOcc = periodo > 1 && !!profGrade?.[dia]?.[periodo - 1];
      const profRightOcc = periodo < periodosPorDia && !!profGrade?.[dia]?.[periodo + 1];

      if (profDayCount > 0 && !profLeftOcc && !profRightOcc) {
        if (hasEarlyClasses && hasLateClasses) score -= 5500;
        else score += 2600;
      } else if (profDayCount > 0 && (profLeftOcc || profRightOcc)) {
        score -= 650;
      }
    }

    // Folga Móvel Automática (Urânia-Engine): se abrir este dia exceder `max_dias_trabalho_semana`, penaliza fortemente
    const maxDiasSemanaProf = toInt(preferenciasProfessor?.max_dias_trabalho_semana, 0);
    if (maxDiasSemanaProf > 0 && profDayCount === 0) {
      let diasAtivosProf = 0;
      for (const kDia of Object.keys(profGrade || {})) {
        const dRow = profGrade[kDia];
        if (!dRow) continue;
        for (const pKey of Object.keys(dRow)) {
          if (dRow[pKey]) {
            diasAtivosProf++;
            break;
          }
        }
      }
      if (diasAtivosProf >= maxDiasSemanaProf) {
        score += 45000;
      }
    }

    const dayRank =
      regrasGerais?._dayRankMap instanceof Map ? (regrasGerais._dayRankMap.get(dia) ?? dia) : dia;
    score += dayRank * (regrasGerais?._randomizeActive ? 2.2 : 0.04);
    if (regrasGerais?._randomizeActive) {
      score += (Math.random() - 0.5) * 32;
    }
    if (regrasGerais?._prevGradeIndex instanceof Map && turmaGrade?._turmaId) {
      const prevEntry = regrasGerais._prevGradeIndex.get(`${turmaGrade._turmaId}|${dia}|${periodo}`);
      if (prevEntry && prevEntry.disciplina_id === Number(disciplinaId)) {
        score += 145;
      }
    }

    if (regrasGerais) {
      if (evitaSepararRecreio && intAfter > 0 && !professorAutorizaDuplaRecreio(null, professorId, regrasGerais)) {
        if (
          (periodo === intAfter && rightSame) ||
          (periodo === intAfter + 1 && leftSame)
        ) {
          score += 85000;
        }
      }
      if (regrasGerais.limite_aulas_seguidas_prof) {
        const maxSeguidasProf = Number(regrasGerais.limite_aulas_seguidas_prof) || 4;
        let pLeft = 0;
        for (let p = periodo - 1; p >= 1; p--) {
          if (profGrade?.[dia]?.[p]) pLeft++;
          else break;
        }
        let pRight = 0;
        for (let p = periodo + 1; p <= periodosPorDia; p++) {
          if (profGrade?.[dia]?.[p]) pRight++;
          else break;
        }
        if (pLeft + 1 + pRight > maxSeguidasProf) score += 8000;
      }
    }

    if (preferenciasProfessor) {
      if (
        Array.isArray(preferenciasProfessor.dias_evitar) &&
        preferenciasProfessor.dias_evitar.includes(dia)
      ) {
        score += 1200;
      }
      if (preferenciasProfessor.evitar_extremos) {
        if (periodo === 1 || periodo === periodosPorDia) score += 800;
      } else {
        if (preferenciasProfessor.evitar_primeira_aula && periodo === 1) score += 800;
        if (preferenciasProfessor.evitar_ultima_aula && periodo === periodosPorDia) score += 800;
      }
      const maxConsecProf = Number(preferenciasProfessor.max_consecutivas_prof) || 0;
      if (maxConsecProf > 0) {
        let pLeft = 0;
        for (let p = periodo - 1; p >= 1; p--) {
          if (profGrade?.[dia]?.[p]) pLeft++;
          else break;
        }
        let pRight = 0;
        for (let p = periodo + 1; p <= periodosPorDia; p++) {
          if (profGrade?.[dia]?.[p]) pRight++;
          else break;
        }
        if (pLeft + 1 + pRight > maxConsecProf) score += 6000;
      }
    }

    return score;
  }

  function normalizeTurmaIds(payload) {
    const raw =
      payload?.turma_ids ??
      payload?.turmaIds ??
      (Array.isArray(payload?.turmas) ? payload.turmas.map(t => t?.id ?? t?.turma_id ?? t) : null) ??
      [];
    return uniq((Array.isArray(raw) ? raw : []).map(x => toInt(x, 0)).filter(Boolean));
  }

  function buildModListMap(payload) {
    const mod = Array.isArray(payload?.modulacao) ? payload.modulacao : [];
    const map = new Map();
    for (const m of mod) {
      const turmaId = toInt(m?.turma_id ?? m?.turmaId, 0);
      const discId = toInt(m?.disciplina_id ?? m?.disciplinaId, 0);
      const profId = toInt(m?.professor_id ?? m?.professorId, 0);
      const aulas = clamp(toInt(m?.aulas_semanais ?? m?.aulas ?? m?.carga ?? 0, 0), 0, 60);
      const poloExtraSala = Boolean(m?.polo_extra_sala);
      const coProfsExplicit = Array.isArray(m?.co_professores)
        ? m.co_professores.map(x => toInt(x, 0)).filter(x => x > 0 && x !== profId)
        : [];
      if (!turmaId || !discId || !profId) continue;
      const key = `${turmaId}|${discId}`;
      if (!map.has(key)) map.set(key, []);
      const list = map.get(key);
      if (!list.some(it => it.professor_id === profId)) {
        list.push({ professor_id: profId, aulas, polo_extra_sala: poloExtraSala, co_professores: coProfsExplicit });
      }
    }
    return map;
  }

  function normalizeDemandas(payload) {
    const raw =
      payload?.demandas ??
      payload?.demanda ??
      payload?.itens_demanda ??
      payload?.grade_demanda ??
      payload?.cargas ??
      [];

    const list = Array.isArray(raw) ? raw : [];
    const modListMap = buildModListMap(payload);
    const out = [];

    for (const it of list) {
      const turmaId = toInt(it?.turma_id ?? it?.turmaId, 0);
      const discId = toInt(it?.disciplina_id ?? it?.disciplinaId, 0);
      const carga = toInt(
        it?.aulas_semanais ?? it?.carga ?? it?.carga_semanal ?? it?.qtd ?? it?.quantidade ?? 0,
        0
      );
      if (!turmaId || !discId || carga <= 0) continue;

      const explicitProf = toInt(it?.professor_id ?? it?.professorId, 0);
      if (explicitProf > 0) {
        out.push({
          turma_id: turmaId,
          disciplina_id: discId,
          professor_id: explicitProf,
          aulas_semanais: carga,
          co_professores: [],
        });
        continue;
      }

      const mods = modListMap.get(`${turmaId}|${discId}`) || [];
      if (mods.length === 0) continue;

      if (mods.length === 1) {
        out.push({
          turma_id: turmaId,
          disciplina_id: discId,
          professor_id: mods[0].professor_id,
          aulas_semanais: carga,
          co_professores: Array.isArray(mods[0].co_professores) ? [...mods[0].co_professores] : [],
        });
      } else {
        const hasPoloExtra = mods.some(m => m.polo_extra_sala || (Array.isArray(m.co_professores) && m.co_professores.length > 0));
        const sumAulas = mods.reduce((acc, m) => acc + (m.aulas || 0), 0);
        if (!hasPoloExtra && sumAulas > 0 && sumAulas <= carga) {
          let allocated = 0;
          mods.forEach((m, idx) => {
            const qtd = idx === mods.length - 1 ? Math.max(0, carga - allocated) : Math.min(m.aulas || 1, carga - allocated);
            if (qtd > 0) {
              out.push({
                turma_id: turmaId,
                disciplina_id: discId,
                professor_id: m.professor_id,
                aulas_semanais: qtd,
                co_professores: [],
              });
              allocated += qtd;
            }
          });
        } else {
          const leaderMod = mods.find(m => !m.polo_extra_sala) || mods[0];
          const coList = uniq([
            ...(leaderMod.co_professores || []),
            ...mods.filter(m => m.professor_id !== leaderMod.professor_id).map(m => m.professor_id),
          ]);
          out.push({
            turma_id: turmaId,
            disciplina_id: discId,
            professor_id: leaderMod.professor_id,
            aulas_semanais: carga,
            co_professores: coList,
          });
        }
      }
    }
    return out;
  }

  function expandDemandasToLessons(
    demandasNorm,
    randomize = false,
    strategy = "default",
    dispoIdx = null,
    diasList = [1, 2, 3, 4, 5],
    periodosPorDia = 6,
    regrasGerais = null,
    preferencias = null
  ) {
    const lessons = [];
    const profTotalLoad = new Map();
    const profTurmasCount = new Map();
    const discPrio = buildDiscGeminationPriorityIndex(regrasGerais);
    const prefDuplasEscola = regrasGerais ? regrasGerais.preferencia_aulas_duplas !== false : true;

    for (const d of demandasNorm) {
      const pId = d.professor_id;
      const load = d.aulas_restantes !== undefined ? d.aulas_restantes : d.aulas_semanais;
      profTotalLoad.set(pId, (profTotalLoad.get(pId) || 0) + load);
      for (const cp of d.co_professores || []) {
        profTotalLoad.set(cp, (profTotalLoad.get(cp) || 0) + load);
      }
      if (!profTurmasCount.has(pId)) profTurmasCount.set(pId, new Set());
      profTurmasCount.get(pId).add(d.turma_id);
    }

    const profSlackMap = new Map();
    for (const [pId, load] of profTotalLoad.entries()) {
      const avail = countProfessorAvailableSlots(dispoIdx, pId, diasList, periodosPorDia);
      profSlackMap.set(pId, avail - load);
    }

    for (const d of demandasNorm) {
      const count = d.aulas_restantes !== undefined ? d.aulas_restantes : d.aulas_semanais;
      if (count <= 0) continue;

      const coProfs = Array.isArray(d.co_professores) ? d.co_professores : [];
      const pLoad = profTotalLoad.get(d.professor_id) || 0;
      const baseSlack = profSlackMap.get(d.professor_id) ?? 30;
      const pSlack =
        coProfs.length > 0
          ? Math.min(baseSlack, ...coProfs.map(cp => profSlackMap.get(cp) ?? 30)) - 8
          : baseSlack;
      const pTurmas = profTurmasCount.get(d.professor_id)?.size || 1;
      const groupJitter = randomize ? Math.random() * 14.0 : 0;

      const modoProf = getModoAulasDuplasProfessor(preferencias, d.professor_id, regrasGerais);
      const wantsPair = prefDuplasEscola && modoProf !== "simples" && count >= 2 && coProfs.length === 0;
      const dPrioWeight = wantsPair && discPrio.hasRanking ? discPrio.getWeight(d.disciplina_id) : 0;
      const dPrioRank = discPrio.hasRanking ? discPrio.getRank(d.disciplina_id) : 9999;

      for (let i = 0; i < count; i++) {
        let weight = 0;
        // Mantém aulas da mesma turma+disciplina contíguas quando elegíveis a dupla para colar a 2ª aula imediatamente após a 1ª
        const lessonJitter = randomize && !wantsPair ? Math.random() * 3.5 : 0;

        if (strategy === "dsatur_slack") {
          weight = (40 - pSlack) * 500 + pTurmas * 80 + count * 15 + dPrioWeight * 0.72 + groupJitter * 42;
        } else if (strategy === "group_turma") {
          weight = pLoad * 250 + (d.turma_id % 50) * 10 + dPrioWeight * 0.65 + groupJitter * 25 + count;
        } else if (strategy === "weight_desc") {
          weight = count * 100 + pLoad * 2 + dPrioWeight * 0.55 + groupJitter * 18 + lessonJitter;
        } else if (strategy === "reverse_weight") {
          weight = (20 - count) * 100 + pLoad * 2 + dPrioWeight * 0.55 + groupJitter * 18 + lessonJitter;
        } else if (strategy === "random") {
          weight = Math.random() * 1000 + dPrioWeight * 0.35;
        } else {
          weight = pLoad * 120 + (35 - pSlack) * 80 + count * 10 + dPrioWeight * 0.65 + groupJitter * 20 + lessonJitter;
        }

        lessons.push({
          turma_id: d.turma_id,
          disciplina_id: d.disciplina_id,
          professor_id: d.professor_id,
          co_professores: coProfs,
          _weight: weight,
          _discPrioRank: dPrioRank,
        });
      }
    }

    lessons.sort((a, b) => {
      if (b._weight !== a._weight) return b._weight - a._weight;
      if (a._discPrioRank !== b._discPrioRank) return a._discPrioRank - b._discPrioRank;
      if (a.turma_id !== b.turma_id) return a.turma_id - b.turma_id;
      return a.disciplina_id - b.disciplina_id;
    });

    return lessons;
  }

  function initEmptyGridForEntity(diasList, periodosPorDia) {
    const g = {};
    for (const d of diasList) {
      g[d] = {};
      for (let p = 1; p <= periodosPorDia; p++) {
        g[d][p] = null;
      }
    }
    return g;
  }

  function initGradePorTurma(turmaIds, diasList, periodosPorDia) {
    const out = {};
    for (const id of turmaIds) {
      const g = initEmptyGridForEntity(diasList, periodosPorDia);
      Object.defineProperty(g, "_turmaId", { value: Number(id), enumerable: false });
      out[id] = g;
    }
    return out;
  }

  function buildPrevGradeIndex(gradeAnterior) {
    const map = new Map();
    if (!gradeAnterior || typeof gradeAnterior !== "object") return map;
    for (const [tIdStr, diasObj] of Object.entries(gradeAnterior)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !diasObj) continue;
      for (const [dStr, perObj] of Object.entries(diasObj)) {
        const d = toInt(dStr, 0);
        if (!d || !perObj) continue;
        for (const [pStr, cell] of Object.entries(perObj)) {
          const p = toInt(pStr, 0);
          if (!p || !cell || !cell.disciplina_id) continue;
          map.set(`${tId}|${d}|${p}`, {
            disciplina_id: Number(cell.disciplina_id),
            professor_id: Number(cell.professor_id || 0),
            locked: Boolean(cell.locked),
          });
        }
      }
    }
    return map;
  }

  function computeGradeDiffRatio(gradePorTurma, prevIdx) {
    if (!prevIdx || prevIdx.size === 0 || !gradePorTurma) return 0;
    let comparable = 0;
    let different = 0;
    for (const [key, prevCell] of prevIdx.entries()) {
      if (prevCell.locked) continue;
      const [tStr, dStr, pStr] = key.split("|");
      const curCell = gradePorTurma?.[tStr]?.[dStr]?.[pStr] || gradePorTurma?.[Number(tStr)]?.[Number(dStr)]?.[Number(pStr)] || null;
      comparable++;
      if (
        !curCell ||
        Number(curCell.disciplina_id) !== prevCell.disciplina_id ||
        Number(curCell.professor_id) !== prevCell.professor_id
      ) {
        different++;
      }
    }
    return comparable > 0 ? different / comparable : 0;
  }

  function initGradePorProfessor(profIds, diasList, periodosPorDia) {
    const out = {};
    for (const id of profIds) out[id] = initEmptyGridForEntity(diasList, periodosPorDia);
    return out;
  }

  let activeSoftUnlockMandatoryProfFn = null;

  function isMandatoryPairCellProtectedNow(cell, profOverride = 0) {
    if (!cell || !cell.locked_dupla_obrigatoria) return false;
    if (typeof activeSoftUnlockMandatoryProfFn === "function") {
      const pid = toInt(cell.professor_id || profOverride, 0);
      if (pid && activeSoftUnlockMandatoryProfFn(pid)) {
        return false;
      }
    }
    return true;
  }

  function isCellProtected(cell) {
    return Boolean(
      cell &&
        (cell.locked ||
          cell.locked_simultaneo ||
          isMandatoryPairCellProtectedNow(cell))
    );
  }

  function isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profId, d, p) {
    const cT = turmaId ? gradePorTurma?.[turmaId]?.[d]?.[p] : null;
    if (cT && (cT.locked || cT.locked_simultaneo || isMandatoryPairCellProtectedNow(cT, profId))) return true;
    const cP = profId ? gradePorProfessor?.[profId]?.[d]?.[p] : null;
    if (cP && (cP.locked || cP.locked_simultaneo || isMandatoryPairCellProtectedNow(cP, profId))) return true;
    return false;
  }

  function clearSlot(gradePorTurma, gradePorProfessor, turmaId, profId, d, p) {
    const cellT = gradePorTurma?.[turmaId]?.[d]?.[p];
    if (Array.isArray(cellT?.co_professores)) {
      for (const cp of cellT.co_professores) {
        if (gradePorProfessor[cp]?.[d]) gradePorProfessor[cp][d][p] = null;
      }
    }
    if (gradePorTurma[turmaId]?.[d]) gradePorTurma[turmaId][d][p] = null;

    const cellP = gradePorProfessor?.[profId]?.[d]?.[p];
    if (cellP) {
      if (Array.isArray(cellP.turmas_unidas) && cellP.turmas_unidas.length > 1) {
        const restantes = cellP.turmas_unidas.filter(x => Number(x) !== Number(turmaId));
        if (restantes.length === 0) {
          gradePorProfessor[profId][d][p] = null;
        } else {
          const leadTurma = restantes[0];
          const leadCell = gradePorTurma?.[leadTurma]?.[d]?.[p];
          gradePorProfessor[profId][d][p] = {
            ...cellP,
            turma_id: leadTurma,
            disciplina_id: leadCell?.disciplina_id ?? cellP.disciplina_id,
            turmas_unidas: restantes,
          };
        }
      } else {
        gradePorProfessor[profId][d][p] = null;
      }
    }
  }

  function setSlot(
    gradePorTurma,
    gradePorProfessor,
    turmaId,
    profId,
    d,
    p,
    discId,
    locked = false,
    coProfessores = [],
    extraMeta = null
  ) {
    ensurePath(gradePorTurma, turmaId, d);
    ensurePath(gradePorProfessor, profId, d);
    const cellT = { disciplina_id: discId, professor_id: profId };
    if (locked) {
      cellT.locked = true;
    }
    if (extraMeta && typeof extraMeta === "object") {
      if (extraMeta.bloco_simultaneo_id) cellT.bloco_simultaneo_id = extraMeta.bloco_simultaneo_id;
      if (extraMeta.bloco_simultaneo_nome) cellT.bloco_simultaneo_nome = extraMeta.bloco_simultaneo_nome;
      if (extraMeta.locked_simultaneo) cellT.locked_simultaneo = true;
      if (extraMeta.locked_dupla_obrigatoria) cellT.locked_dupla_obrigatoria = true;
      if (extraMeta.dupla_obrigatoria_uid) cellT.dupla_obrigatoria_uid = extraMeta.dupla_obrigatoria_uid;
      if (extraMeta.permitir_turmas_unidas) cellT.permitir_turmas_unidas = true;
      if (extraMeta.united_room_key) cellT.united_room_key = extraMeta.united_room_key;
      if (toInt(extraMeta.extra_rooms_count, 0) > 0) cellT.extra_rooms_count = toInt(extraMeta.extra_rooms_count, 0);
    }
    if (Array.isArray(coProfessores) && coProfessores.length > 0) {
      cellT.co_professores = coProfessores;
      for (const cp of coProfessores) {
        ensurePath(gradePorProfessor, cp, d);
        gradePorProfessor[cp][d][p] = {
          turma_id: turmaId,
          disciplina_id: discId,
          co_docencia: true,
          ...(locked ? { locked: true } : {}),
          ...(extraMeta?.locked_simultaneo ? { locked_simultaneo: true } : {}),
          ...(extraMeta?.bloco_simultaneo_id ? { bloco_simultaneo_id: extraMeta.bloco_simultaneo_id } : {}),
        };
      }
    }
    gradePorTurma[turmaId][d][p] = cellT;

    const prevP = gradePorProfessor[profId][d][p];
    if (
      prevP &&
      Number(prevP.turma_id) !== Number(turmaId) &&
      ((locked && prevP.locked) ||
        (extraMeta?.permitir_turmas_unidas &&
          extraMeta?.bloco_simultaneo_id &&
          prevP.bloco_simultaneo_id === extraMeta.bloco_simultaneo_id))
    ) {
      const unidas = uniq([...(prevP.turmas_unidas || [Number(prevP.turma_id)]), Number(turmaId)]);
      gradePorProfessor[profId][d][p] = {
        ...prevP,
        turmas_unidas: unidas,
        permitir_turmas_unidas: true,
        ...(locked ? { locked: true } : {}),
        ...(extraMeta?.locked_simultaneo ? { locked_simultaneo: true } : {}),
        ...(extraMeta?.bloco_simultaneo_id ? { bloco_simultaneo_id: extraMeta.bloco_simultaneo_id } : {}),
      };
      // Sincroniza `turmas_unidas` e `united_room_key` nas células de turma participantes
      const sharedRoomKey = extraMeta?.united_room_key || `united_${profId}_${d}_${p}`;
      for (const utId of unidas) {
        const utCell = gradePorTurma?.[utId]?.[d]?.[p];
        if (utCell && Number(utCell.professor_id) === Number(profId)) {
          utCell.permitir_turmas_unidas = true;
          utCell.turmas_unidas = unidas;
          if (!utCell.united_room_key) utCell.united_room_key = sharedRoomKey;
        }
      }
    } else {
      const cellP = {
        turma_id: turmaId,
        disciplina_id: discId,
        ...(locked ? { locked: true } : {}),
        ...(extraMeta?.locked_simultaneo ? { locked_simultaneo: true } : {}),
        ...(extraMeta?.locked_dupla_obrigatoria ? { locked_dupla_obrigatoria: true } : {}),
        ...(extraMeta?.dupla_obrigatoria_uid ? { dupla_obrigatoria_uid: extraMeta.dupla_obrigatoria_uid } : {}),
        ...(extraMeta?.bloco_simultaneo_id ? { bloco_simultaneo_id: extraMeta.bloco_simultaneo_id } : {}),
        ...(extraMeta?.permitir_turmas_unidas ? { permitir_turmas_unidas: true } : {}),
      };
      gradePorProfessor[profId][d][p] = cellP;
    }
  }

  /**
   * FASE -1 (ETAPA 3 — Super-Aulas Simultâneas de IFA / Eletivas / Turmas Unidas):
   * Aloca de forma 100% sincronizada todas as turmas participantes de cada `bloco_simultaneo`
   * exatamente no mesmo `(dia, período)`, respeitando:
   *  - Aulas fixas manuais pré-existentes (`📌`) em qualquer turma do bloco
   *  - Turmas Unidas (mesmo professor em 2+ turmas simultâneas sem contar choque nem dobrar sala)
   *  - Aulas duplas geminadas prioritárias (#1-#2, #4-#5...)
   *  - Disponibilidade, Interjornada por CPF e Capacidade Física de Salas/Laboratórios/Quadras
   */
  function allocateSimultaneousBlocksPhase({
    blocosSimultaneos,
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias = null,
    randomize = false,
  }) {
    const divergencias = [];
    const forcedUnplaced = [];
    let superAulasAlocadas = 0;

    if (!Array.isArray(blocosSimultaneos) || blocosSimultaneos.length === 0) {
      return { superAulasAlocadas, divergencias, forcedUnplaced };
    }

    const prefDuplas = regrasGerais ? Boolean(regrasGerais.preferencia_aulas_duplas) : true;
    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const recIdx = buildRecursosFisicosIndex(regrasGerais);

    const blocosOrdenados = randomize
      ? [...blocosSimultaneos].sort(() => Math.random() - 0.5)
      : blocosSimultaneos;

    for (const bloco of blocosOrdenados) {
      const items = bloco.demandas || [];
      if (items.length < 2) continue;

      // Verifica se há compartilhamento de professor dentro do bloco (incluindo co_professores do Caso B M > K)
      const profCountsInBlock = new Map();
      for (const it of items) {
        profCountsInBlock.set(it.professor_id, (profCountsInBlock.get(it.professor_id) || 0) + 1);
        for (const cp of it.co_professores || []) {
          profCountsInBlock.set(cp, (profCountsInBlock.get(cp) || 0) + 1);
        }
      }
      const hasSharedProf = Array.from(profCountsInBlock.values()).some(c => c > 1);
      if (bloco.conflito_fisico_polo || (hasSharedProf && !bloco.permitir_mesmo_prof_simultaneo)) {
        const motivoConflito = bloco.conflito_fisico_polo
          ? "CONFLITO_POLO_PROFESSOR_DUPLICADO"
          : "MESMO_PROFESSOR_BLOQUEADO_NO_BLOCO";
        divergencias.push({
          bloco_id: bloco.id,
          bloco_nome: bloco.nome,
          faltantes: bloco.aulas_sincronizadas,
          motivo: motivoConflito,
          detalhe: bloco.motivo_conflito_polo || null,
        });
        // Fail-Closed: se o bloco é hard, retira as aulas do pool avulso para jamais espalhar aulas dessincronizadas
        if (bloco.modo === "hard") {
          for (const it of items) {
            const qtdRemover = Math.min(it.aulas_restantes || 0, bloco.aulas_sincronizadas || 0);
            it.aulas_restantes = Math.max(0, (it.aulas_restantes || 0) - qtdRemover);
            for (let k = 0; k < qtdRemover; k++) {
              forcedUnplaced.push({
                turma_id: it.turma_id,
                disciplina_id: it.disciplina_id,
                professor_id: it.professor_id,
                co_professores: it.co_professores || [],
                _motivoForcado: "CONFLITO_BLOCO_SIMULTANEO",
                _blocoNome: bloco.nome,
              });
            }
          }
        }
        continue;
      }

      const buildItemMeta = (it) => {
        const isUnitedProf = (profCountsInBlock.get(it.professor_id) || 0) > 1;
        return {
          bloco_simultaneo_id: bloco.id,
          bloco_simultaneo_nome: bloco.nome,
          locked_simultaneo: true,
          permitir_turmas_unidas: Boolean(isUnitedProf && bloco.permitir_mesmo_prof_simultaneo),
          united_room_key: isUnitedProf ? `bloco_${bloco.id}_prof_${it.professor_id}` : null,
          extra_rooms_count: toInt(it.extra_rooms_count, 0),
        };
      };

      // Passo A: Inspeciona se alguma turma do bloco já possui aula fixa manual (`locked`) da disciplina do bloco
      // 1) Se TODAS as turmas do bloco já estão alocadas em (d, p), conta como sincronizada!
      // 2) Se ALGUMAS turmas do bloco estão fixadas em (d, p) e as irmãs estão livres e aptas, propaga!
      let sincronizadasCount = 0;
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          let matchCount = 0;
          const missingItems = [];
          for (const it of items) {
            const cell = gradePorTurma[it.turma_id]?.[d]?.[p];
            if (
              cell &&
              Number(cell.disciplina_id) === Number(it.disciplina_id) &&
              Number(cell.professor_id) === Number(it.professor_id)
            ) {
              matchCount++;
              // Anota metadados de super-aula mesmo nos slots fixos já existentes
              const meta = buildItemMeta(it);
              cell.bloco_simultaneo_id = meta.bloco_simultaneo_id;
              cell.bloco_simultaneo_nome = meta.bloco_simultaneo_nome;
              cell.locked_simultaneo = true;
              if (meta.united_room_key) cell.united_room_key = meta.united_room_key;
              if (meta.extra_rooms_count > 0) cell.extra_rooms_count = meta.extra_rooms_count;
              if (Array.isArray(it.co_professores) && it.co_professores.length > 0) {
                cell.co_professores = it.co_professores;
                for (const cp of it.co_professores) {
                  ensurePath(gradePorProfessor, cp, d);
                  if (!gradePorProfessor[cp][d][p]) {
                    gradePorProfessor[cp][d][p] = {
                      turma_id: it.turma_id,
                      disciplina_id: it.disciplina_id,
                      co_docencia: true,
                      locked_simultaneo: true,
                      bloco_simultaneo_id: meta.bloco_simultaneo_id,
                    };
                  }
                }
              }
            } else {
              missingItems.push(it);
            }
          }

          if (matchCount === items.length) {
            sincronizadasCount++;
            superAulasAlocadas += items.length;
          } else if (matchCount > 0 && missingItems.length > 0) {
            // Tenta propagar para as turmas irmãs que ainda têm saldo restante
            const canPropagateAll = missingItems.every(it => {
              if ((it.aulas_restantes || 0) <= 0) return false;
              if (gradePorTurma[it.turma_id]?.[d]?.[p]) return false;
              const pCell = gradePorProfessor[it.professor_id]?.[d]?.[p];
              const isUnitedProf = (profCountsInBlock.get(it.professor_id) || 0) > 1;
              if (pCell && !(isUnitedProf && bloco.permitir_mesmo_prof_simultaneo && items.some(x => x.turma_id === pCell.turma_id && x.professor_id === it.professor_id))) {
                return false;
              }
              if (!professorPode(dispoIdx, it.professor_id, d, p)) return false;
              if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[it.professor_id], it.professor_id, d, 1)) {
                return false;
              }
              for (const cp of it.co_professores || []) {
                if (gradePorProfessor[cp]?.[d]?.[p]) return false;
                if (!professorPode(dispoIdx, cp, d, p)) return false;
                if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[cp], cp, d, 1)) return false;
              }
              return canPlaceDiscInTurmaSlot({
                turmaGrade: gradePorTurma[it.turma_id],
                dia: d,
                periodo: p,
                disciplinaId: it.disciplina_id,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical: true,
              });
            });

            if (canPropagateAll) {
              for (const it of missingItems) {
                setSlot(
                  gradePorTurma,
                  gradePorProfessor,
                  it.turma_id,
                  it.professor_id,
                  d,
                  p,
                  it.disciplina_id,
                  false,
                  it.co_professores,
                  buildItemMeta(it)
                );
                it.aulas_restantes = Math.max(0, (it.aulas_restantes || 0) - 1);
              }
              sincronizadasCount++;
              superAulasAlocadas += items.length;
            }
          }
        }
      }

      const maxRestantesComum = Math.min(...items.map(it => it.aulas_restantes || 0));
      let faltam = Math.min(Math.max(0, bloco.aulas_sincronizadas - sincronizadasCount), maxRestantesComum);

      const canPlaceBlockAtPeriod = (dia, periodo, extraDayLessons = 1) => {
        // 1) Verifica turmas e TODOS os M professores do Polo (incluindo co_professores / salas extras do Caso B M > K)
        const checkedProfs = new Set();
        const checkSingleProf = (pId) => {
          if (!pId || checkedProfs.has(pId)) return true;
          checkedProfs.add(pId);
          if (gradePorProfessor[pId]?.[dia]?.[periodo]) return false;
          if (!professorPode(dispoIdx, pId, dia, periodo)) return false;
          if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pId], pId, dia, extraDayLessons)) {
            return false;
          }
          return true;
        };

        for (const it of items) {
          if (gradePorTurma[it.turma_id]?.[dia]?.[periodo]) return false;
          if (
            !canPlaceDiscInTurmaSlot({
              turmaGrade: gradePorTurma[it.turma_id],
              dia,
              periodo,
              disciplinaId: it.disciplina_id,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              strictPedagogical: true,
            })
          ) {
            return false;
          }
          if (!checkSingleProf(it.professor_id)) return false;
          for (const cp of it.co_professores || []) {
            if (!checkSingleProf(cp)) return false;
          }
        }
        for (const ep of bloco.professores_extras_bloqueados || []) {
          if (!checkSingleProf(ep)) return false;
        }

        // 2) Verifica capacidade de Salas/Laboratórios/Quadras somando todas as M salas simultâneas do Polo (unidas contam 1)
        if (recIdx && recIdx.hardList.length > 0) {
          for (const rec of recIdx.hardList) {
            let blockDemandOnRec = 0;
            const seenBlockUnited = new Set();
            for (const it of items) {
              if (!rec.discSet.has(toInt(it.disciplina_id, 0))) continue;
              const isUnitedProf = (profCountsInBlock.get(it.professor_id) || 0) > 1;
              if (isUnitedProf && bloco.permitir_mesmo_prof_simultaneo) {
                const uk = `bloco_${bloco.id}_prof_${it.professor_id}`;
                if (seenBlockUnited.has(uk)) continue;
                seenBlockUnited.add(uk);
              }
              blockDemandOnRec += 1 + toInt(it.extra_rooms_count, 0);
            }
            if (blockDemandOnRec > 0) {
              const alreadyUsed = countRecursoUsageAt(gradePorTurma, rec, dia, periodo, 0, null);
              if (alreadyUsed + blockDemandOnRec > rec.capacidade) return false;
            }
          }
        }

        return true;
      };

      // Passo B: Prioriza pares duplos geminados (#1-#2, #4-#5...) quando faltam >= 2 aulas sincronizadas
      if (faltam >= 2 && prefDuplas && rc01MaxConsecutivas >= 2) {
        while (faltam >= 2) {
          let bestPair = null;
          const validPairs = [];
          for (const dia of diasList) {
            const canAnyTake2InDay = items.every(
              it =>
                getRc02MaxForDisc(rc02Cfg, it.disciplina_id) >= 2 &&
                countDiscInDay(gradePorTurma[it.turma_id], dia, it.disciplina_id) === 0
            );
            if (!canAnyTake2InDay) continue;

            for (const pStart of pairGov.orderedStarts) {
              const pEnd = pStart + 1;
              if (pEnd > periodosPorDia || pairGov.isPairBlocked(pStart)) continue;
              if (!canPlaceBlockAtPeriod(dia, pStart, 2) || !canPlaceBlockAtPeriod(dia, pEnd, 2)) continue;

              let totalScore = 0;
              for (const it of items) {
                totalScore += computeSlotScore({
                  turmaGrade: gradePorTurma[it.turma_id],
                  profGrade: gradePorProfessor[it.professor_id],
                  dispoIdx,
                  dia,
                  periodo: pStart,
                  periodosPorDia,
                  professorId: it.professor_id,
                  disciplinaId: it.disciplina_id,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  turno,
                  preferenciasProfessor: preferencias?.[it.professor_id] || {},
                });
                for (const cp of it.co_professores || []) {
                  totalScore += computeSlotScore({
                    turmaGrade: gradePorTurma[it.turma_id],
                    profGrade: gradePorProfessor[cp],
                    dispoIdx,
                    dia,
                    periodo: pStart,
                    periodosPorDia,
                    professorId: cp,
                    disciplinaId: it.disciplina_id,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    turno,
                    preferenciasProfessor: preferencias?.[cp] || {},
                  });
                }
              }
              const pInfo = pairGov.getPairInfo(pStart);
              totalScore += (pInfo?.pairScoreBonus || -4000) * items.length;
              if (randomize) {
                // Amplitude proporcional ao tamanho do Polo para explorar diferentes dias e janelas (#1-#2, #4-#5, #2-#3, #5-#6)
                totalScore += (Math.random() - 0.5) * 9500 * Math.max(1, items.length);
              }

              const candObj = { dia, pStart, pEnd, score: totalScore };
              validPairs.push(candObj);
              if (!bestPair || totalScore < bestPair.score) {
                bestPair = candObj;
              }
            }
          }

          if (randomize && validPairs.length > 1 && Math.random() < 0.35) {
            // Evita escolher janelas com evitar_forte quando houver janela limpa
            const cleanPairs = validPairs.filter(vp => vp.score < 50000);
            const pool = cleanPairs.length > 0 ? cleanPairs : validPairs;
            bestPair = pool[Math.floor(Math.random() * pool.length)];
          }

          if (!bestPair) break;

          for (const it of items) {
            const meta = buildItemMeta(it);
            setSlot(gradePorTurma, gradePorProfessor, it.turma_id, it.professor_id, bestPair.dia, bestPair.pStart, it.disciplina_id, false, it.co_professores, meta);
            setSlot(gradePorTurma, gradePorProfessor, it.turma_id, it.professor_id, bestPair.dia, bestPair.pEnd, it.disciplina_id, false, it.co_professores, meta);
            it.aulas_restantes = Math.max(0, (it.aulas_restantes || 0) - 2);
          }
          faltam -= 2;
          superAulasAlocadas += items.length * 2;
        }
      }

      // Passo C: Aloca aulas sincronizadas simples restantes (ex.: 1h de IFA/Eletiva ou ímpar)
      while (faltam > 0) {
        let bestSingle = null;
        for (const dia of diasList) {
          for (let periodo = 1; periodo <= periodosPorDia; periodo++) {
            if (!canPlaceBlockAtPeriod(dia, periodo, 1)) continue;
            let totalScore = 0;
            for (const it of items) {
              totalScore += computeSlotScore({
                turmaGrade: gradePorTurma[it.turma_id],
                profGrade: gradePorProfessor[it.professor_id],
                dispoIdx,
                dia,
                periodo,
                periodosPorDia,
                professorId: it.professor_id,
                disciplinaId: it.disciplina_id,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                turno,
                preferenciasProfessor: preferencias?.[it.professor_id] || {},
              });
              for (const cp of it.co_professores || []) {
                totalScore += computeSlotScore({
                  turmaGrade: gradePorTurma[it.turma_id],
                  profGrade: gradePorProfessor[cp],
                  dispoIdx,
                  dia,
                  periodo,
                  periodosPorDia,
                  professorId: cp,
                  disciplinaId: it.disciplina_id,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  turno,
                  preferenciasProfessor: preferencias?.[cp] || {},
                });
              }
            }
            if (randomize) totalScore += (Math.random() - 0.5) * 350;
            if (!bestSingle || totalScore < bestSingle.score) {
              bestSingle = { dia, periodo, score: totalScore };
            }
          }
        }

        if (!bestSingle) break;

        for (const it of items) {
          setSlot(
            gradePorTurma,
            gradePorProfessor,
            it.turma_id,
            it.professor_id,
            bestSingle.dia,
            bestSingle.periodo,
            it.disciplina_id,
            false,
            it.co_professores,
            buildItemMeta(it)
          );
          it.aulas_restantes = Math.max(0, (it.aulas_restantes || 0) - 1);
        }
        faltam -= 1;
        superAulasAlocadas += items.length;
      }

      if (faltam > 0) {
        divergencias.push({
          bloco_id: bloco.id,
          bloco_nome: bloco.nome,
          faltantes: faltam,
          turmas: items.map(x => x.turma_id),
        });
        // Quando o bloco é 'hard' (ou possui professor compartilhado em turmas unidas),
        // retira do pool avulso para impedir desalinhamento das turmas de IFA ou duplicação física de professor
        if (bloco.modo === "hard" || hasSharedProf) {
          for (const it of items) {
            const qtdRemover = Math.min(it.aulas_restantes || 0, faltam);
            it.aulas_restantes = Math.max(0, (it.aulas_restantes || 0) - qtdRemover);
            for (let k = 0; k < qtdRemover; k++) {
              forcedUnplaced.push({
                turma_id: it.turma_id,
                disciplina_id: it.disciplina_id,
                professor_id: it.professor_id,
                co_professores: it.co_professores || [],
                _motivoForcado: "CONFLITO_BLOCO_SIMULTANEO",
                _blocoNome: bloco.nome,
              });
            }
          }
        }
      }
    }

    return { superAulasAlocadas, divergencias, forcedUnplaced };
  }

  function isMovableIntactMandatoryPair(c1, c2) {
    if (!c1 || !c2) return false;
    if (c1.locked || c2.locked || c1.locked_simultaneo || c2.locked_simultaneo) return false;
    if (c1.co_professores?.length || c2.co_professores?.length) return false;
    if (!c1.locked_dupla_obrigatoria || !c2.locked_dupla_obrigatoria) return false;
    if (!c1.dupla_obrigatoria_uid || c1.dupla_obrigatoria_uid !== c2.dupla_obrigatoria_uid) return false;
    return Number(c1.disciplina_id) === Number(c2.disciplina_id) && Number(c1.professor_id) === Number(c2.professor_id);
  }

  function isPartOfGeminatedMandatoryPair(turmaGrade, dia, periodo, pairGov, shieldMode = "mandatory_slots", regrasGerais = null) {
    if (!pairGov || !shieldMode) return false;
    const row = turmaGrade?.[dia] || {};
    const cell = row[periodo];
    if (!cell || !cell.disciplina_id) return false;
    if (cell.locked_dupla_obrigatoria) return true;
    const shieldPrio =
      shieldMode === "all_pairs" &&
      getModoAulasDuplasProfessor(null, cell.professor_id, regrasGerais) !== "simples";
    if (
      periodo > 1 &&
      (pairGov.isPairMandatory(periodo - 1) ||
        (shieldPrio && !isPairBlockedForProf(pairGov, periodo - 1, null, cell.professor_id, regrasGerais)))
    ) {
      const left = row[periodo - 1];
      if (left && Number(left.disciplina_id) === Number(cell.disciplina_id)) return true;
    }
    if (
      periodo < pairGov.periodosPorDia &&
      (pairGov.isPairMandatory(periodo) ||
        (shieldPrio && !isPairBlockedForProf(pairGov, periodo, null, cell.professor_id, regrasGerais)))
    ) {
      const right = row[periodo + 1];
      if (right && Number(right.disciplina_id) === Number(cell.disciplina_id)) return true;
    }
    return false;
  }

  /**
   * FASE -0.5 (Urânia-Engine): Alocação Atômica de Blocos 2h para Professores com 🔒 Obrigatório Aulas Duplas
   * Respeita estritamente:
   *  - Cada professor configurado com `modo_aulas_duplas === 'obrigatorio'` tem floor(carga/2) pares 2h indivisíveis;
   *  - Exceção individual de intervalo (`autorizar_dupla_recreio`) usada APENAS em último caso (+6500 score penalty vs pares limpos);
   *  - Deslizamento intra-dia (#4-#5 -> #5-#6 / #3-#4), permutações 2h e Cadeias de Kempe de Blocos 2h;
   *  - Modo Fail-Closed: jamais quebra dupla obrigatória em 2 aulas simples (sinaliza impossibilidade exata).
   */
  function allocateTeacherMandatoryPairsPhase({
    demandasAjustadas,
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias = null,
    randomize = false,
  }) {
    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const exclMap = buildExcludentesMap(regrasGerais);
    const recIdx = buildRecursosFisicosIndex(regrasGerais);
    const forcedMandatoryUnplaced = [];
    let pairUidSeq = 1;

    function nextPairMeta(existingUid = null) {
      return {
        locked_dupla_obrigatoria: true,
        dupla_obrigatoria_uid: existingUid || `dupla_ob_${pairUidSeq++}`,
      };
    }

    function canPairFitDirect(tId, dId, pId, dia, pStart, allowRecreioProbe = false) {
      const pEnd = pStart + 1;
      if (pStart < 1 || pEnd > periodosPorDia) return false;
      if (!allowRecreioProbe) {
        if (isPairBlockedForProf(pairGov, pStart, preferencias, pId, regrasGerais, tId, dia)) return false;
      } else {
        const pInfo = pairGov.getPairInfo(pStart);
        if (pairGov.isPairBlocked(pStart) && !pInfo?.cortaRecreio) return false;
      }

      const tGrade = gradePorTurma[tId];
      const pGrade = gradePorProfessor[pId];
      if (tGrade?.[dia]?.[pStart] || tGrade?.[dia]?.[pEnd]) return false;
      if (pGrade?.[dia]?.[pStart] || pGrade?.[dia]?.[pEnd]) return false;
      if (!professorPode(dispoIdx, pId, dia, pStart) || !professorPode(dispoIdx, pId, dia, pEnd)) return false;
      if (!canProfRespectDailyCpfCap(dispoIdx, pGrade, pId, dia, 2)) return false;
      if (
        !canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, pStart, dId, tId, null, true) ||
        !canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, pEnd, dId, tId, null, true)
      ) {
        return false;
      }

      const row = tGrade?.[dia] || {};
      const exclSet = exclMap ? exclMap.get(Number(dId)) : null;
      let existingCount = 0;
      let minP = pStart;
      let maxP = pEnd;

      for (let p = 1; p <= periodosPorDia; p++) {
        const c = row[p];
        if (!c || !c.disciplina_id) continue;
        const cd = Number(c.disciplina_id);
        if (exclSet && exclSet.has(cd)) return false;
        if (cd === Number(dId)) {
          existingCount++;
          if (p < minP) minP = p;
          if (p > maxP) maxP = p;
        }
      }

      const totalAfter = existingCount + 2;
      const maxDia = Math.min(getMaxAulasDiaEfetivo(tId, dId, pId, rc02Cfg, regrasGerais), rc01MaxConsecutivas);
      if (totalAfter > maxDia) return false;

      if (existingCount > 0) {
        const proibirSep = isProibirSeparadasEfetivo(regrasGerais, tId, dId);
        if (proibirSep && maxP - minP + 1 !== totalAfter) return false;
        if (!allowRecreioProbe) {
          for (let q = minP; q < maxP; q++) {
            if (isPairBlockedForProf(pairGov, q, preferencias, pId, regrasGerais, tId, dia)) return false;
          }
        }
      }

      return true;
    }

    function scorePairWindow(tId, dId, pId, dia, pStart) {
      const pEnd = pStart + 1;
      let score = 0;
      for (const per of [pStart, pEnd]) {
        if (professorEvitaForte(dispoIdx, pId, dia, per)) score += 135000;
        else if (professorEvita(dispoIdx, pId, dia, per)) score += 1800;
        if (professorEvitaInterturno(dispoIdx, pId, dia, per)) score += 28000;
      }
      if (exceedsSoftDailyCpfCap(dispoIdx, gradePorProfessor[pId], pId, dia)) {
        score += 25000;
      }
      if (recIdx?.byDisc?.has(toInt(dId, 0))) {
        for (const rec of recIdx.byDisc.get(toInt(dId, 0)) || []) {
          const u1 = countRecursoUsageAt(gradePorTurma, rec, dia, pStart, tId, null);
          const u2 = countRecursoUsageAt(gradePorTurma, rec, dia, pEnd, tId, null);
          const uMax = Math.max(u1, u2);
          if (rec.modo === "soft" && uMax >= rec.capacidade) score += 32000;
          else if (uMax > 0) score += uMax * 20;
        }
      }

      const pInfo = pairGov.getPairInfo(pStart);
      if (pInfo?.modo === "obrigatorio") {
        score -= 8500 + Math.max(0, 8 - (pInfo.rank || 0)) * 280;
      } else if (pInfo?.modo === "prioritario") {
        score -= 6200 + Math.max(0, 8 - (pInfo.rank || 0)) * 220;
      } else if (pInfo?.modo === "permitido") {
        score -= 3700 + Math.max(0, 8 - (pInfo.rank || 0)) * 140;
      } else {
        // Par #3-#4 atravessando o recreio (autorizado p/ este professor ou em micro-probe): usado ESTRITAMENTE em último caso!
        score += regrasGerais?._probeMicroRecreioActive ? 24000 : 14500;
      }

      // Balanceamento de Congestão de Coluna Horária (Teorema de Hall em Pares Sincronizados):
      // Evita que 100% das turmas travem #1-#2 e #4-#5 simultaneamente deixando zero janelas em #1,#2,#4,#5
      // para professores de alta carga (28h-30h) de Aula Simples / Prioridade.
      if (pInfo?.modo !== "bloqueado" && pInfo?.modo !== "obrigatorio") {
        const allTurmaEntries = Object.entries(gradePorTurma || {});
        const nTurmas = allTurmaEntries.length;
        if (nTurmas >= 4) {
          let occCol1 = 0;
          let occCol2 = 0;
          for (const [otherT, tG] of allTurmaEntries) {
            if (Number(otherT) === Number(tId)) continue;
            if (tG?.[dia]?.[pStart]) occCol1++;
            if (tG?.[dia]?.[pEnd]) occCol2++;
          }
          const avgRatio = (occCol1 + occCol2) / (2 * Math.max(1, nTurmas - 1));
          if (avgRatio > 0.45) {
            score += Math.round((avgRatio - 0.45) * 6400);
          }
        }
      }

      const prefP = getPrefProfessor(preferencias, pId) || {};
      const profRow = gradePorProfessor[pId]?.[dia] || {};
      let profDayCount = 0;
      for (let p = 1; p <= periodosPorDia; p++) {
        if (profRow[p]) profDayCount++;
      }
      if (prefP.evitar_janela_interna !== false && profDayCount > 0) {
        const adjLeft = pStart > 1 && Boolean(profRow[pStart - 1]);
        const adjRight = pEnd < periodosPorDia && Boolean(profRow[pEnd + 1]);
        if (adjLeft || adjRight) score -= 750;
        else score += 2200;
      }

      const maxDiasP = toInt(prefP.max_dias_trabalho_semana, 0);
      if (maxDiasP > 0 && profDayCount === 0) {
        let diasAtivos = 0;
        for (const kD of diasList) {
          if (countProfLessonsInDay(gradePorProfessor[pId], kD) > 0) diasAtivos++;
        }
        if (diasAtivos >= maxDiasP) score += 45000;
      }

      if (regrasGerais?._prevGradeIndex) {
        const prev1 = regrasGerais._prevGradeIndex.get(`${tId}|${dia}|${pStart}`);
        const prev2 = regrasGerais._prevGradeIndex.get(`${tId}|${dia}|${pEnd}`);
        if (prev1?.disciplina_id === Number(dId) && prev2?.disciplina_id === Number(dId)) {
          score += 320;
        }
      }

      const int48PairIdx = buildIntervalo48hIndex(regrasGerais);
      if (int48PairIdx.hasAny) {
        score += int48PairIdx.computeSlotPenalty(gradePorTurma[tId], dia, dId, 2);
      }

      const dayRank = regrasGerais?._dayRankMap ? (regrasGerais._dayRankMap.get(dia) ?? dia) : dia;
      score += dayRank * (randomize ? 18 : 0.4);
      if (randomize) {
        score += (Math.random() - 0.5) * 1650;
      }
      return score;
    }

    function placeIntactPair(tId, dId, pId, dia, pStart, existingUid = null) {
      const meta = nextPairMeta(existingUid);
      setSlot(gradePorTurma, gradePorProfessor, tId, pId, dia, pStart, dId, false, [], meta);
      setSlot(gradePorTurma, gradePorProfessor, tId, pId, dia, pStart + 1, dId, false, [], meta);
      return meta.dupla_obrigatoria_uid;
    }

    function clearIntactPair(tId, pId, dia, pStart) {
      clearSlot(gradePorTurma, gradePorProfessor, tId, pId, dia, pStart);
      clearSlot(gradePorTurma, gradePorProfessor, tId, pId, dia, pStart + 1);
    }

    // Etapa 0: Se houver 1 aula isolada fixada manualmente (📌) de um professor 🔒 Obrigatório,
    // tenta completar o vizinho adjacente p±1 para fechar o par sem ferir a Hierarquia Soberana
    for (const d of demandasAjustadas) {
      if (Array.isArray(d.co_professores) && d.co_professores.length > 0) continue;
      if (getModoAulasDuplasProfessor(preferencias, d.professor_id, regrasGerais) !== "obrigatorio") continue;
      const totalPairsExpected = Math.floor((d.aulas_semanais || 0) / 2);
      if (totalPairsExpected <= 0 || (d.aulas_restantes || 0) <= 0) continue;

      const tGrade = gradePorTurma[d.turma_id];
      if (!tGrade) continue;

      let existingPairs = 0;
      const isolatedPins = [];
      for (const dia of diasList) {
        const row = tGrade[dia] || {};
        const slotsDisc = [];
        for (let p = 1; p <= periodosPorDia; p++) {
          if (row[p] && Number(row[p].disciplina_id) === Number(d.disciplina_id)) {
            slotsDisc.push(p);
          }
        }
        if (slotsDisc.length === 1) {
          isolatedPins.push({ dia, pPin: slotsDisc[0] });
        } else if (slotsDisc.length >= 2) {
          let i = 0;
          while (i < slotsDisc.length - 1) {
            if (slotsDisc[i + 1] === slotsDisc[i] + 1) {
              existingPairs++;
              i += 2;
            } else {
              i += 1;
            }
          }
        }
      }

      while (
        existingPairs + Math.floor((d.aulas_restantes || 0) / 2) < totalPairsExpected &&
        (d.aulas_restantes || 0) >= 1 &&
        isolatedPins.length > 0
      ) {
        const { dia, pPin } = isolatedPins.shift();
        const neighbors = [pPin + 1, pPin - 1]
          .filter(pAdj => pAdj >= 1 && pAdj <= periodosPorDia)
          .filter(pAdj => !isPairBlockedForProf(pairGov, Math.min(pPin, pAdj), preferencias, d.professor_id, regrasGerais))
          .sort((a, b) => {
            const wA = pairGov.getPairInfo(Math.min(pPin, a))?.qualityWeight || 0;
            const wB = pairGov.getPairInfo(Math.min(pPin, b))?.qualityWeight || 0;
            return wB - wA;
          });

        for (const pAdj of neighbors) {
          if (
            !tGrade[dia]?.[pAdj] &&
            !gradePorProfessor[d.professor_id]?.[dia]?.[pAdj] &&
            professorPode(dispoIdx, d.professor_id, dia, pAdj) &&
            canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[d.professor_id], d.professor_id, dia, 1) &&
            canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, pAdj, d.disciplina_id, d.turma_id, null, true) &&
            canPlaceDiscInTurmaSlot({
              turmaGrade: tGrade,
              dia,
              periodo: pAdj,
              disciplinaId: d.disciplina_id,
              professorId: d.professor_id,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              strictPedagogical: true,
            })
          ) {
            const meta = nextPairMeta();
            setSlot(gradePorTurma, gradePorProfessor, d.turma_id, d.professor_id, dia, pAdj, d.disciplina_id, false, [], meta);
            if (tGrade[dia]?.[pPin] && !tGrade[dia][pPin].locked_simultaneo) {
              tGrade[dia][pPin].locked_dupla_obrigatoria = true;
              tGrade[dia][pPin].dupla_obrigatoria_uid = meta.dupla_obrigatoria_uid;
            }
            if (gradePorProfessor[d.professor_id]?.[dia]?.[pPin] && !gradePorProfessor[d.professor_id][dia][pPin].locked_simultaneo) {
              gradePorProfessor[d.professor_id][dia][pPin].locked_dupla_obrigatoria = true;
              gradePorProfessor[d.professor_id][dia][pPin].dupla_obrigatoria_uid = meta.dupla_obrigatoria_uid;
            }
            d.aulas_restantes = Math.max(0, (d.aulas_restantes || 0) - 1);
            existingPairs++;
            break;
          }
        }
      }
    }

    // Etapa 1: Extrai e reserva atomicamente floor(aulas_restantes / 2) blocos de 2h
    // (Mantém 100% das duplas na Fase -0.5; eventuais micro-cotas `folga_pares_obrigatorios` atuam apenas se sobrar par impossível ou na fronteira final!)
    const pairTasks = [];
    const pairsCountByProf = new Map();
    const pairsCountByTurma = new Map();
    const preWithheldFolgaByProf = new Map();

    for (const d of demandasAjustadas) {
      if (Array.isArray(d.co_professores) && d.co_professores.length > 0) continue;
      if (getModoAulasDuplasProfessor(preferencias, d.professor_id, regrasGerais) !== "obrigatorio") continue;

      const pairsCount = Math.floor((d.aulas_restantes || 0) / 2);
      if (pairsCount <= 0) continue;

      // Reserva imediatamente para que JAMAIS sejam pulverizadas em aulas simples de 1h
      d.aulas_restantes = Math.max(0, (d.aulas_restantes || 0) - pairsCount * 2);

      const maxDiaAllowed = Math.min(
        getMaxAulasDiaEfetivo(d.turma_id, d.disciplina_id, d.professor_id, rc02Cfg, regrasGerais),
        rc01MaxConsecutivas
      );
      if (maxDiaAllowed < 2) {
        for (let k = 0; k < pairsCount * 2; k++) {
          forcedMandatoryUnplaced.push({
            turma_id: d.turma_id,
            disciplina_id: d.disciplina_id,
            professor_id: d.professor_id,
            co_professores: [],
            _motivoForcado: "IMPOSSIVEL_DUPLA_OBRIGATORIA_PROFESSOR",
          });
        }
        continue;
      }

      pairsCountByProf.set(d.professor_id, (pairsCountByProf.get(d.professor_id) || 0) + pairsCount);
      pairsCountByTurma.set(d.turma_id, (pairsCountByTurma.get(d.turma_id) || 0) + pairsCount);
      for (let k = 0; k < pairsCount; k++) {
        pairTasks.push({
          turma_id: d.turma_id,
          disciplina_id: d.disciplina_id,
          professor_id: d.professor_id,
          pair_index: k,
        });
      }
    }

    if (pairTasks.length === 0) {
      return { forcedMandatoryUnplaced };
    }

    // Etapa 2: Ordenação DSATUR exata por folga de janelas disjuntas de 2h do professor
    const maxDisjointPairsProfMap = new Map();
    for (const pId of pairsCountByProf.keys()) {
      let cap = 0;
      for (const dia of diasList) {
        let p = 1;
        while (p < periodosPorDia) {
          if (
            !gradePorProfessor[pId]?.[dia]?.[p] &&
            !gradePorProfessor[pId]?.[dia]?.[p + 1] &&
            professorPode(dispoIdx, pId, dia, p) &&
            professorPode(dispoIdx, pId, dia, p + 1) &&
            !isPairBlockedForProf(pairGov, p, preferencias, pId, regrasGerais)
          ) {
            cap++;
            p += 2;
          } else {
            p += 1;
          }
        }
      }
      maxDisjointPairsProfMap.set(pId, cap);
    }

    // Marca até `folga_pares_obrigatorios` pares de cada professor (priorizando `turmas_folga_dupla`) para serem
    // alocados DEPOIS dos pares 100% estritos: assim todas as janelas 2h disputadas ficam com quem não tem folga,
    // e se ainda sobrar janela 2h limpa o professor c/ folga também ganha sua dupla geminada!
    const deferredFolgaAssignedByProf = new Map();
    for (const pt of pairTasks) {
      const pId = Number(pt.professor_id);
      const qProf = getFolgaParesObrigatoriosProf(preferencias, pId, regrasGerais);
      if (qProf <= 0) continue;
      const prefTurmas = getTurmasFolgaDuplaProf(preferencias, pId, regrasGerais);
      if (prefTurmas.has(Number(pt.turma_id))) {
        const used = deferredFolgaAssignedByProf.get(pId) || 0;
        if (used < qProf) {
          pt._folgaDeferTier = 2;
          deferredFolgaAssignedByProf.set(pId, used + 1);
        }
      }
    }
    for (const pt of pairTasks) {
      if (pt._folgaDeferTier) continue;
      const pId = Number(pt.professor_id);
      const qProf = getFolgaParesObrigatoriosProf(preferencias, pId, regrasGerais);
      if (qProf <= 0) continue;
      const used = deferredFolgaAssignedByProf.get(pId) || 0;
      if (used < qProf) {
        pt._folgaDeferTier = 1;
        deferredFolgaAssignedByProf.set(pId, used + 1);
      }
    }

    const discPrioMand = buildDiscGeminationPriorityIndex(regrasGerais);
    for (const pt of pairTasks) {
      const cap = maxDisjointPairsProfMap.get(pt.professor_id) || 0;
      const req = pairsCountByProf.get(pt.professor_id) || 1;
      const slack = cap - req;
      const tLoad = pairsCountByTurma.get(pt.turma_id) || 1;
      const jitter = randomize ? (Math.random() - 0.5) * 2.2 : 0;
      const deferBoost = pt._folgaDeferTier === 2 ? 1200 : pt._folgaDeferTier === 1 ? 600 : 0;
      const discBoost = discPrioMand.hasRanking ? (discPrioMand.getWeight(pt.disciplina_id) / 1000) * 0.9 : 0;
      pt._discRank = discPrioMand.getRank(pt.disciplina_id);
      pt._priority = deferBoost + slack - tLoad * 0.08 - discBoost + jitter;
    }
    pairTasks.sort((a, b) => {
      if (a._priority !== b._priority) return a._priority - b._priority;
      if (a._discRank !== b._discRank) return a._discRank - b._discRank;
      if (a.turma_id !== b.turma_id) return a.turma_id - b.turma_id;
      return a.disciplina_id - b.disciplina_id;
    });

    function findBestDirectWindow(tId, dId, pId) {
      let best = null;
      for (const dia of diasList) {
        for (const pStart of pairGov.orderedStarts) {
          if (!canPairFitDirect(tId, dId, pId, dia, pStart, false)) continue;
          const sc = scorePairWindow(tId, dId, pId, dia, pStart);
          if (!best || sc < best.score) {
            best = { dia, pStart, score: sc };
          }
        }
      }
      return best;
    }

    // Desliza um par obrigatório móvel já alocado dentro do mesmo dia (ex.: #4-#5 -> #5-#6 para abrir #3-#4, ou #4-#5 -> #3-#4 para abrir #5-#6)
    function tryIntraDaySlideToPlacePair(tId, dId, pId) {
      const tGrade = gradePorTurma[tId];
      if (!tGrade) return false;

      const diasOrder = randomize && regrasGerais?._dayRankMap
        ? [...diasList].sort((a, b) => (regrasGerais._dayRankMap.get(a) || a) - (regrasGerais._dayRankMap.get(b) || b))
        : diasList;

      for (const dia of diasOrder) {
        const row = tGrade[dia] || {};
        for (let pExist = 1; pExist < periodosPorDia; pExist++) {
          const c1 = row[pExist];
          const c2 = row[pExist + 1];
          if (!isMovableIntactMandatoryPair(c1, c2)) continue;

          const profB = Number(c1.professor_id);
          const discB = Number(c1.disciplina_id);
          const uidB = c1.dupla_obrigatoria_uid;

          clearIntactPair(tId, profB, dia, pExist);

          let placedBoth = false;
          for (const pAlt of pairGov.orderedStarts) {
            if (pAlt === pExist) continue;
            if (!canPairFitDirect(tId, discB, profB, dia, pAlt, false)) continue;
            placeIntactPair(tId, discB, profB, dia, pAlt, uidB);

            const bestTarget = [];
            for (const pNew of pairGov.orderedStarts) {
              if (canPairFitDirect(tId, dId, pId, dia, pNew, false)) {
                bestTarget.push({ pNew, sc: scorePairWindow(tId, dId, pId, dia, pNew) });
              }
            }
            bestTarget.sort((a, b) => a.sc - b.sc);
            if (bestTarget.length > 0) {
              placeIntactPair(tId, dId, pId, dia, bestTarget[0].pNew);
              placedBoth = true;
              break;
            }

            clearIntactPair(tId, profB, dia, pAlt);
          }

          if (placedBoth) return true;
          placeIntactPair(tId, discB, profB, dia, pExist, uidB);
        }
      }
      return false;
    }

    // Cadeia Alternante de Kempe em Blocos Inteiros de 2h (W_A <-> W_B)
    function tryPairKempeChain(T0, D0, P0) {
      const freeWindowsTurma = [];
      const freeWindowsProf = [];

      for (const dia of diasList) {
        for (const pS of pairGov.orderedStarts) {
          if (pS + 1 > periodosPorDia) continue;
          if (!gradePorTurma[T0]?.[dia]?.[pS] && !gradePorTurma[T0]?.[dia]?.[pS + 1]) {
            if (!isPairBlockedForProf(pairGov, pS, preferencias, P0, regrasGerais)) {
              freeWindowsTurma.push({ d: dia, pS, sc: scorePairWindow(T0, D0, P0, dia, pS) });
            }
          }
          if (
            !gradePorProfessor[P0]?.[dia]?.[pS] &&
            !gradePorProfessor[P0]?.[dia]?.[pS + 1] &&
            professorPode(dispoIdx, P0, dia, pS) &&
            professorPode(dispoIdx, P0, dia, pS + 1) &&
            !isPairBlockedForProf(pairGov, pS, preferencias, P0, regrasGerais)
          ) {
            freeWindowsProf.push({ d: dia, pS, sc: scorePairWindow(T0, D0, P0, dia, pS) });
          }
        }
      }

      if (freeWindowsTurma.length === 0 || freeWindowsProf.length === 0) return false;
      freeWindowsTurma.sort((a, b) => a.sc - b.sc);
      freeWindowsProf.sort((a, b) => a.sc - b.sc);

      function getAlignedIntactPairAtTurma(tId, dia, pS) {
        const c1 = gradePorTurma[tId]?.[dia]?.[pS];
        const c2 = gradePorTurma[tId]?.[dia]?.[pS + 1];
        if (!c1 && !c2) return { empty: true };
        if (isMovableIntactMandatoryPair(c1, c2)) {
          return {
            empty: false,
            intact: true,
            tId: Number(tId),
            pId: Number(c1.professor_id),
            discId: Number(c1.disciplina_id),
            uid: c1.dupla_obrigatoria_uid,
          };
        }
        return { empty: false, intact: false };
      }

      function getAlignedIntactPairAtProf(pId, dia, pS) {
        const c1 = gradePorProfessor[pId]?.[dia]?.[pS];
        const c2 = gradePorProfessor[pId]?.[dia]?.[pS + 1];
        if (!c1 && !c2) return { empty: true };
        if (!c1 || !c2 || Number(c1.turma_id) !== Number(c2.turma_id)) return { empty: false, intact: false };
        return getAlignedIntactPairAtTurma(Number(c1.turma_id), dia, pS);
      }

      function tracePairChain(startProf, wA, wB, initAToB, initBToA, visitedT, visitedP) {
        const movesAToB = [...initAToB];
        const movesBToA = [...initBToA];
        let currProf = Number(startProf);
        let steps = 0;

        while (steps < 30) {
          steps++;
          const stP = getAlignedIntactPairAtProf(currProf, wA.d, wA.pS);
          if (stP.empty) return { ok: true, movesAToB, movesBToA };
          if (!stP.intact || visitedT.has(stP.tId)) return { ok: false };

          if (
            !professorPodeSemEvitarForte(dispoIdx, currProf, wB.d, wB.pS) ||
            !professorPodeSemEvitarForte(dispoIdx, currProf, wB.d, wB.pS + 1) ||
            isPairBlockedForProf(pairGov, wB.pS, preferencias, currProf, regrasGerais)
          ) {
            return { ok: false };
          }

          visitedT.add(stP.tId);
          movesAToB.push(stP);

          const stT = getAlignedIntactPairAtTurma(stP.tId, wB.d, wB.pS);
          if (stT.empty) return { ok: true, movesAToB, movesBToA };
          if (!stT.intact || visitedP.has(stT.pId)) return { ok: false };

          if (
            !professorPodeSemEvitarForte(dispoIdx, stT.pId, wA.d, wA.pS) ||
            !professorPodeSemEvitarForte(dispoIdx, stT.pId, wA.d, wA.pS + 1) ||
            isPairBlockedForProf(pairGov, wA.pS, preferencias, stT.pId, regrasGerais)
          ) {
            return { ok: false };
          }

          visitedP.add(stT.pId);
          movesBToA.push(stT);
          currProf = stT.pId;
        }
        return { ok: false };
      }

      function applyAndVerifyPairKempe(wA, wB, placeAt, movesAToB, movesBToA) {
        for (const m of movesAToB) clearIntactPair(m.tId, m.pId, wA.d, wA.pS);
        for (const m of movesBToA) clearIntactPair(m.tId, m.pId, wB.d, wB.pS);

        for (const m of movesAToB) placeIntactPair(m.tId, m.discId, m.pId, wB.d, wB.pS, m.uid);
        for (const m of movesBToA) placeIntactPair(m.tId, m.discId, m.pId, wA.d, wA.pS, m.uid);

        const targetW = placeAt === "A" ? wA : wB;
        const newUid = placeIntactPair(T0, D0, P0, targetW.d, targetW.pS);

        const affectedTurmas = uniq([T0, ...movesAToB.map(m => m.tId), ...movesBToA.map(m => m.tId)]);
        const affectedProfs = uniq([P0, ...movesAToB.map(m => m.pId), ...movesBToA.map(m => m.pId)]);
        const affectedDays = wA.d === wB.d ? [wA.d] : [wA.d, wB.d];

        let valid = areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, affectedDays, periodosPorDia, true);
        if (valid) {
          for (const pCheck of affectedProfs) {
            for (const dCheck of affectedDays) {
              if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pCheck], pCheck, dCheck, 0)) {
                valid = false;
                break;
              }
            }
            if (!valid) break;
          }
        }
        if (valid) {
          for (const tCheck of affectedTurmas) {
            for (const dCheck of affectedDays) {
              if (
                !isTurmaDayPedagogicallyValid({
                  turmaGrade: gradePorTurma[tCheck],
                  dia: dCheck,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical: true,
                })
              ) {
                valid = false;
                break;
              }
            }
            if (!valid) break;
          }
        }

        if (valid) return Boolean(newUid);

        clearIntactPair(T0, P0, targetW.d, targetW.pS);
        for (const m of movesAToB) clearIntactPair(m.tId, m.pId, wB.d, wB.pS);
        for (const m of movesBToA) clearIntactPair(m.tId, m.pId, wA.d, wA.pS);

        for (const m of movesAToB) placeIntactPair(m.tId, m.discId, m.pId, wA.d, wA.pS, m.uid);
        for (const m of movesBToA) placeIntactPair(m.tId, m.discId, m.pId, wB.d, wB.pS, m.uid);
        return false;
      }

      for (const wA of freeWindowsTurma) {
        for (const wB of freeWindowsProf) {
          if (wA.d === wB.d && Math.abs(wA.pS - wB.pS) < 2) continue;

          // Componente 1: aloca (T0, D0, P0) em wA (livre em T0)
          if (
            professorPode(dispoIdx, P0, wA.d, wA.pS) &&
            professorPode(dispoIdx, P0, wA.d, wA.pS + 1)
          ) {
            const res1 = tracePairChain(P0, wA, wB, [], [], new Set([T0]), new Set([P0]));
            if (res1.ok && res1.movesAToB.length > 0) {
              if (applyAndVerifyPairKempe(wA, wB, "A", res1.movesAToB, res1.movesBToA)) return true;
            }
          }

          // Componente 2: aloca (T0, D0, P0) em wB (livre p/ P0), movendo o par ocupante de T0[wB] para T0[wA]
          const occB = getAlignedIntactPairAtTurma(T0, wB.d, wB.pS);
          if (
            occB.intact &&
            occB.pId !== P0 &&
            professorPodeSemEvitarForte(dispoIdx, occB.pId, wA.d, wA.pS) &&
            professorPodeSemEvitarForte(dispoIdx, occB.pId, wA.d, wA.pS + 1) &&
            !isPairBlockedForProf(pairGov, wA.pS, preferencias, occB.pId, regrasGerais)
          ) {
            const res2 = tracePairChain(occB.pId, wA, wB, [], [occB], new Set([T0]), new Set([P0, occB.pId]));
            if (res2.ok) {
              if (applyAndVerifyPairKempe(wA, wB, "B", res2.movesAToB, res2.movesBToA)) return true;
            }
          }
        }
      }
      return false;
    }

    // Realocação de par sobreposto desalinhado (ex.: P0 está em #2-#3 em T2 impedindo #1-#2 em T0, ou T0 tem par em #2-#3 impedindo #1-#2)
    function tryUnalignedPairRelocation(T0, D0, P0) {
      // A) Intra-Turma T0: P0 está livre em (dia, pS..pS+1), mas T0 tem 1 único par móvel sobreposto em (dia, pOcc..pOcc+1)
      for (const dia of diasList) {
        for (const pS of pairGov.orderedStarts) {
          if (pS + 1 > periodosPorDia) continue;
          if (isPairBlockedForProf(pairGov, pS, preferencias, P0, regrasGerais)) continue;
          if (gradePorProfessor[P0]?.[dia]?.[pS] || gradePorProfessor[P0]?.[dia]?.[pS + 1]) continue;
          if (!professorPode(dispoIdx, P0, dia, pS) || !professorPode(dispoIdx, P0, dia, pS + 1)) continue;

          const rowT = gradePorTurma[T0]?.[dia] || {};
          const uids = uniq([rowT[pS]?.dupla_obrigatoria_uid, rowT[pS + 1]?.dupla_obrigatoria_uid].filter(Boolean));
          if (uids.length !== 1) continue;
          if ((rowT[pS] && !rowT[pS].dupla_obrigatoria_uid) || (rowT[pS + 1] && !rowT[pS + 1].dupla_obrigatoria_uid)) continue;

          let pOcc = 0;
          for (let q = 1; q < periodosPorDia; q++) {
            if (rowT[q]?.dupla_obrigatoria_uid === uids[0] && rowT[q + 1]?.dupla_obrigatoria_uid === uids[0]) {
              pOcc = q;
              break;
            }
          }
          if (!pOcc || !isMovableIntactMandatoryPair(rowT[pOcc], rowT[pOcc + 1])) continue;

          const profB = Number(rowT[pOcc].professor_id);
          const discB = Number(rowT[pOcc].disciplina_id);
          const uidB = uids[0];

          clearIntactPair(T0, profB, dia, pOcc);
          if (canPairFitDirect(T0, D0, P0, dia, pS, false)) {
            placeIntactPair(T0, D0, P0, dia, pS);
            const altForB = findBestDirectWindow(T0, discB, profB);
            if (altForB) {
              placeIntactPair(T0, discB, profB, altForB.dia, altForB.pStart, uidB);
              return true;
            }
            clearIntactPair(T0, P0, dia, pS);
          }
          placeIntactPair(T0, discB, profB, dia, pOcc, uidB);
        }
      }

      // B) Intra-Professor P0: T0 está livre em (dia, pS..pS+1), mas P0 tem 1 único par móvel sobreposto em outra turma T2
      for (const dia of diasList) {
        for (const pS of pairGov.orderedStarts) {
          if (pS + 1 > periodosPorDia) continue;
          if (isPairBlockedForProf(pairGov, pS, preferencias, P0, regrasGerais)) continue;
          if (gradePorTurma[T0]?.[dia]?.[pS] || gradePorTurma[T0]?.[dia]?.[pS + 1]) continue;
          if (!professorPode(dispoIdx, P0, dia, pS) || !professorPode(dispoIdx, P0, dia, pS + 1)) continue;

          const rowP = gradePorProfessor[P0]?.[dia] || {};
          const uids = uniq([rowP[pS]?.dupla_obrigatoria_uid, rowP[pS + 1]?.dupla_obrigatoria_uid].filter(Boolean));
          if (uids.length !== 1) continue;
          if ((rowP[pS] && !rowP[pS].dupla_obrigatoria_uid) || (rowP[pS + 1] && !rowP[pS + 1].dupla_obrigatoria_uid)) continue;

          const t2 = Number((rowP[pS] || rowP[pS + 1])?.turma_id || 0);
          if (!t2 || t2 === Number(T0)) continue;
          const rowT2 = gradePorTurma[t2]?.[dia] || {};
          let pOcc = 0;
          for (let q = 1; q < periodosPorDia; q++) {
            if (rowT2[q]?.dupla_obrigatoria_uid === uids[0] && rowT2[q + 1]?.dupla_obrigatoria_uid === uids[0]) {
              pOcc = q;
              break;
            }
          }
          if (!pOcc || !isMovableIntactMandatoryPair(rowT2[pOcc], rowT2[pOcc + 1])) continue;

          const disc2 = Number(rowT2[pOcc].disciplina_id);
          const uid2 = uids[0];

          clearIntactPair(t2, P0, dia, pOcc);
          if (canPairFitDirect(T0, D0, P0, dia, pS, false)) {
            placeIntactPair(T0, D0, P0, dia, pS);
            const altT2 = findBestDirectWindow(t2, disc2, P0);
            if (altT2) {
              placeIntactPair(t2, disc2, P0, altT2.dia, altT2.pStart, uid2);
              return true;
            }
            if (tryIntraDaySlideToPlacePair(t2, disc2, P0)) {
              return true;
            }
            clearIntactPair(T0, P0, dia, pS);
          }
          placeIntactPair(t2, disc2, P0, dia, pOcc, uid2);
        }
      }

      return false;
    }

    function tryPlaceOneMandatoryPair(pt) {
      const { turma_id: tId, disciplina_id: dId, professor_id: pId } = pt;
      const direct = findBestDirectWindow(tId, dId, pId);
      if (direct) {
        placeIntactPair(tId, dId, pId, direct.dia, direct.pStart);
        return true;
      }
      if (tryIntraDaySlideToPlacePair(tId, dId, pId)) return true;
      if (tryUnalignedPairRelocation(tId, dId, pId)) return true;
      if (tryPairKempeChain(tId, dId, pId)) return true;
      return false;
    }

    regrasGerais._folgaUsadaFaseParesMap = new Map(preWithheldFolgaByProf);

    let pendingPairs = [];
    for (const pt of pairTasks) {
      if (!tryPlaceOneMandatoryPair(pt)) {
        pendingPairs.push(pt);
      }
    }

    // Segunda passagem de reparo em blocos 2h caso algum par tenha ficado bloqueado temporariamente
    if (pendingPairs.length > 0) {
      const stillPending = [];
      for (const pt of pendingPairs) {
        if (!tryPlaceOneMandatoryPair(pt)) {
          stillPending.push(pt);
        }
      }
      pendingPairs = stillPending;
    }

    // Degrau 1 (Micro-Probe de Intervalo): habilita `#3-#4` SOMENTE para os `pendingPairs` que não couberam nas janelas limpas,
    // evitando poluir o intervalo com duplas que já tinham janela limpa!
    if (pendingPairs.length > 0 && regrasGerais?._probeMicroRecreio) {
      const prevRecreioProbeFlag = Boolean(regrasGerais._probeMicroRecreioActive);
      regrasGerais._probeMicroRecreioActive = true;
      const afterRecreioPending = [];
      for (const pt of pendingPairs) {
        if (!tryPlaceOneMandatoryPair(pt)) {
          afterRecreioPending.push(pt);
        }
      }
      regrasGerais._probeMicroRecreioActive = prevRecreioProbeFlag;
      pendingPairs = afterRecreioPending;
    }

    // Micro-cota `folga_pares_obrigatorios` residual ou Probe Degrau 2 (`_probeMicroBreakPairs`):
    // devolve pares impossíveis de encaixar em 2h para `demandasAjustadas` como 2 × 1h (sem abortar em `forcedMandatoryUnplaced`)
    if (pendingPairs.length > 0) {
      const folgaUsadaMap = new Map(preWithheldFolgaByProf);
      const demByKey = new Map();
      for (const d of demandasAjustadas) {
        if (Array.isArray(d.co_professores) && d.co_professores.length > 0) continue;
        demByKey.set(`${d.turma_id}|${d.disciplina_id}|${d.professor_id}`, d);
      }

      let totalAuthorizedFolgaShift = 0;
      for (const pKey of pairsCountByProf.keys()) {
        totalAuthorizedFolgaShift += getFolgaParesObrigatoriosProf(preferencias, pKey, regrasGerais);
      }
      const getTotalUsedFolga = () => {
        let sum = 0;
        for (const v of folgaUsadaMap.values()) sum += v;
        return sum;
      };

      const afterPersonalFolga = [];
      for (const pt of pendingPairs) {
        const pId = Number(pt.professor_id);
        const allowByProbe = Boolean(regrasGerais?._probeMicroBreakPairs);
        const folgaQuota = getFolgaParesObrigatoriosProf(preferencias, pId, regrasGerais);
        const jaUsada = folgaUsadaMap.get(pId) || 0;

        if (allowByProbe || jaUsada < folgaQuota) {
          const demRef = demByKey.get(`${pt.turma_id}|${pt.disciplina_id}|${pId}`);
          if (demRef) {
            demRef.aulas_restantes = (demRef.aulas_restantes || 0) + 2;
            folgaUsadaMap.set(pId, jaUsada + 1);
            continue;
          }
        }
        afterPersonalFolga.push(pt);
      }

      // Se sobrou par estrito `pt` numa variação aleatória enquanto outro professor `pFolga` na mesma turma
      // ainda tem cota de folga não utilizada, cede 1 par de `pFolga` (virando 2×1h) para encaixar `pt` em 2h
      // (ou usa saldo ocioso de folga do turno)
      const hardRemaining = [];
      for (const pt of afterPersonalFolga) {
        const tId = Number(pt.turma_id);
        const pId = Number(pt.professor_id);
        let rescued = false;

        if (totalAuthorizedFolgaShift > 0 && getTotalUsedFolga() < totalAuthorizedFolgaShift) {
          const tGrade = gradePorTurma[tId] || {};
          for (const dia of diasList) {
            if (rescued) break;
            const row = tGrade[dia] || {};
            for (let pS = 1; pS < periodosPorDia; pS++) {
              const c1 = row[pS];
              const c2 = row[pS + 1];
              if (!isMovableIntactMandatoryPair(c1, c2)) continue;
              const pFolga = Number(c1.professor_id);
              const dFolga = Number(c1.disciplina_id);
              const uidFolga = c1.dupla_obrigatoria_uid;
              const qFolga = getFolgaParesObrigatoriosProf(preferencias, pFolga, regrasGerais);
              const uFolga = folgaUsadaMap.get(pFolga) || 0;
              if (uFolga >= qFolga) continue;

              const demFolga = demByKey.get(`${tId}|${dFolga}|${pFolga}`);
              if (!demFolga) continue;

              clearIntactPair(tId, pFolga, dia, pS);
              if (tryPlaceOneMandatoryPair(pt)) {
                demFolga.aulas_restantes = (demFolga.aulas_restantes || 0) + 2;
                folgaUsadaMap.set(pFolga, uFolga + 1);
                rescued = true;
                break;
              }
              placeIntactPair(tId, dFolga, pFolga, dia, pS, uidFolga);
            }
          }

          if (!rescued && getTotalUsedFolga() < totalAuthorizedFolgaShift) {
            const demSelf = demByKey.get(`${tId}|${pt.disciplina_id}|${pId}`);
            if (demSelf) {
              demSelf.aulas_restantes = (demSelf.aulas_restantes || 0) + 2;
              folgaUsadaMap.set(pId, (folgaUsadaMap.get(pId) || 0) + 1);
              rescued = true;
            }
          }
        }

        if (!rescued) {
          hardRemaining.push(pt);
        }
      }
      pendingPairs = hardRemaining;
      regrasGerais._folgaUsadaFaseParesMap = folgaUsadaMap;
    }

    // Classificação Fail-Closed exata: identifica se o único impedimento foi o bloqueio do intervalo (#3-#4)
    for (const pt of pendingPairs) {
      const { turma_id: tId, disciplina_id: dId, professor_id: pId } = pt;
      let canFitWithRecreio = false;
      const intAfter = pairGov.intAfter;

      if (
        pairGov.bloquearRecreio &&
        intAfter > 0 &&
        intAfter < periodosPorDia &&
        !professorAutorizaDuplaRecreio(preferencias, pId, regrasGerais)
      ) {
        for (const dia of diasList) {
          if (canPairFitDirect(tId, dId, pId, dia, intAfter, true)) {
            canFitWithRecreio = true;
            break;
          }
          if (countDiscInDay(gradePorTurma[tId], dia, dId) > 0) continue;
          if (!professorPode(dispoIdx, pId, dia, intAfter) || !professorPode(dispoIdx, pId, dia, intAfter + 1)) continue;

          let freeInTurmaDia = 0;
          let freeInProfDia = 0;
          for (let p = 1; p <= periodosPorDia; p++) {
            if (!gradePorTurma[tId]?.[dia]?.[p]) freeInTurmaDia++;
            if (!gradePorProfessor[pId]?.[dia]?.[p] && professorPode(dispoIdx, pId, dia, p)) freeInProfDia++;
          }
          if (freeInTurmaDia >= 2 && freeInProfDia >= 2) {
            canFitWithRecreio = true;
            break;
          }
        }
      }

      const motivo = canFitWithRecreio
        ? "IMPOSSIVEL_DUPLA_OBRIGATORIA_SEM_RECREIO"
        : "IMPOSSIVEL_DUPLA_OBRIGATORIA_PROFESSOR";

      for (let k = 0; k < 2; k++) {
        forcedMandatoryUnplaced.push({
          turma_id: tId,
          disciplina_id: dId,
          professor_id: pId,
          co_professores: [],
          _motivoForcado: motivo,
        });
      }
    }

    return { forcedMandatoryUnplaced };
  }

  /**
   * FASE 0 (Urânia-Engine): Emparelhamento Bipartido Estrutural (Kuhn Augmenting Path)
   * para Pares marcados como 🔒 OBRIGATÓRIO (ex.: #1-#2).
   * Reserva e aloca duplas geminadas nos blocos obrigatórios de todas as turmas e dias
   * ANTES de distribuir as aulas avulsas e os horários restantes (#3..#6).
   */
  function allocateMandatoryPairsPhase({
    demandasAjustadas,
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaIds,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias = null,
    randomize = false,
    strategy = "dsatur_slack",
  }) {
    const prefDuplas = regrasGerais ? Boolean(regrasGerais.preferencia_aulas_duplas) : true;
    if (!prefDuplas || rc01MaxConsecutivas < 2) return;
    const exclMap = buildExcludentesMap(regrasGerais);
    const recIdx = buildRecursosFisicosIndex(regrasGerais);

    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const mandatoryStarts = pairGov.orderedStarts.filter(p => pairGov.isPairMandatory(p));
    if (mandatoryStarts.length === 0) return;

    const totalGridSlots = diasList.length * periodosPorDia;
    const profTotalPairs = new Map();
    const profExcludedSlots = new Map();
    for (const d of demandasAjustadas) {
      const pId = d.professor_id;
      const pCount = Math.floor((d.aulas_restantes || 0) / 2);
      if (pCount > 0) {
        profTotalPairs.set(pId, (profTotalPairs.get(pId) || 0) + pCount);
      }
      if (!profExcludedSlots.has(pId)) {
        const avail = countProfessorAvailableSlots(dispoIdx, pId, diasList, periodosPorDia);
        profExcludedSlots.set(pId, Math.max(0, totalGridSlots - avail));
      }
    }

    const byTurma = new Map();
    for (const tId of turmaIds) byTurma.set(Number(tId), []);
    for (const d of demandasAjustadas) {
      const tId = Number(d.turma_id);
      if (!byTurma.has(tId)) byTurma.set(tId, []);
      byTurma.get(tId).push(d);
    }

    const int48F0 = buildIntervalo48hIndex(regrasGerais);
    let diasOrdered = [...diasList];
    if (randomize) {
      for (let i = diasOrdered.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = diasOrdered[i];
        diasOrdered[i] = diasOrdered[j];
        diasOrdered[j] = tmp;
      }
    } else if (int48F0.hasAny) {
      // Percorre primeiro dias alternados (ex.: Seg, Qua, Sex -> Ter, Qui) para maximizar espaçamento de 48h nos blocos #1-#2
      const evens = [];
      const odds = [];
      diasOrdered.forEach((dVal, idx) => {
        if (idx % 2 === 0) evens.push(dVal);
        else odds.push(dVal);
      });
      diasOrdered = [...evens, ...odds];
    }

    for (const pStart of mandatoryStarts) {
      const pEnd = pStart + 1;
      if (pEnd > periodosPorDia) continue;

      // Evita sobrepor com outro par já preenchido
      for (const dia of diasOrdered) {
        const eligibleTurmas = turmaIds
          .map(Number)
          .filter(tId => {
            const row = gradePorTurma[tId]?.[dia] || {};
            return !row[pStart] && !row[pEnd];
          });

        if (eligibleTurmas.length === 0) continue;

        eligibleTurmas.sort((a, b) => {
          const ca = (byTurma.get(a) || []).filter(d => (d.aulas_restantes || 0) >= 2).length;
          const cb = (byTurma.get(b) || []).filter(d => (d.aulas_restantes || 0) >= 2).length;
          if (ca !== cb) return ca - cb;
          return randomize ? Math.random() - 0.5 : a - b;
        });

        const matchProfToTurma = new Map(); // profId -> { tId, demand }
        const matchTurmaToDemand = new Map(); // tId -> demand

        function canDemandTakeMandatorySlot(tId, d) {
          if ((d.aulas_restantes || 0) < 2) return false;
          if (Array.isArray(d.co_professores) && d.co_professores.length > 0) return false;
          if (getRc02MaxForDisc(rc02Cfg, d.disciplina_id) < 2) return false;
          const pId = d.professor_id;
          if (getModoAulasDuplasProfessor(preferencias, pId, regrasGerais) === "simples") return false;
          const tGrade = gradePorTurma[tId];
          if (countDiscInDay(tGrade, dia, d.disciplina_id) > 0) return false;
          const exclSet = exclMap ? exclMap.get(Number(d.disciplina_id)) : null;
          if (exclSet && exclSet.size > 0) {
            const rowDia = tGrade?.[dia] || {};
            for (const c of Object.values(rowDia)) {
              if (c && exclSet.has(Number(c.disciplina_id))) return false;
            }
          }

          if (gradePorProfessor[pId]?.[dia]?.[pStart] || gradePorProfessor[pId]?.[dia]?.[pEnd]) {
            return false;
          }
          if (!professorPode(dispoIdx, pId, dia, pStart) || !professorPode(dispoIdx, pId, dia, pEnd)) {
            return false;
          }
          if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pId], pId, dia, 2)) {
            return false;
          }
          if (
            !canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, pStart, d.disciplina_id, tId, null, true) ||
            !canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, pEnd, d.disciplina_id, tId, null, true)
          ) {
            return false;
          }
          return true;
        }

        const discPrioF0 = buildDiscGeminationPriorityIndex(regrasGerais);
        function dfsMatch(tId, visitedProfs) {
          const candidates = (byTurma.get(tId) || [])
            .filter(d => canDemandTakeMandatorySlot(tId, d))
            .sort((a, b) => {
              if (strategy === "scarce_first" || strategy === "dsatur_slack") {
                const excA = (profExcludedSlots.get(a.professor_id) || 0) >= 4 ? 1 : 0;
                const excB = (profExcludedSlots.get(b.professor_id) || 0) >= 4 ? 1 : 0;
                if (excA !== excB) return excB - excA;
              }

              if (int48F0.hasAny) {
                const pen48A = Math.max(0, int48F0.computeSlotPenalty(gradePorTurma[tId], dia, a.disciplina_id, 2));
                const pen48B = Math.max(0, int48F0.computeSlotPenalty(gradePorTurma[tId], dia, b.disciplina_id, 2));
                if ((pen48A > 0) !== (pen48B > 0)) return pen48A - pen48B;
              }

              if (discPrioF0.hasRanking) {
                const wDiff = discPrioF0.getWeight(b.disciplina_id) - discPrioF0.getWeight(a.disciplina_id);
                if (wDiff !== 0) return wDiff;
              }

              const pa = Math.floor((a.aulas_restantes || 0) / 2);
              const pb = Math.floor((b.aulas_restantes || 0) / 2);
              if (strategy === "scarce_first" || strategy === "reverse_weight") {
                const totA = profTotalPairs.get(a.professor_id) || 0;
                const totB = profTotalPairs.get(b.professor_id) || 0;
                if (totA !== totB) return totA - totB;
              }
              if (pb !== pa) return pb - pa;
              const totA = profTotalPairs.get(a.professor_id) || 0;
              const totB = profTotalPairs.get(b.professor_id) || 0;
              if (totB !== totA) return totB - totA;
              return randomize ? Math.random() - 0.5 : a.disciplina_id - b.disciplina_id;
            });

          for (const d of candidates) {
            // Se esta disciplina exige Sala/Quadra com limite rígido, verifica se os outros pares já casados neste (dia, pStart) já esgotaram a sala
            if (recIdx && recIdx.hardList.length > 0) {
              const recs = recIdx.byDisc.get(toInt(d.disciplina_id, 0));
              if (recs && recs.some(r => r.modo === "hard")) {
                let roomExhausted = false;
                for (const r of recs) {
                  if (r.modo !== "hard") continue;
                  const baseUsed = Math.max(
                    countRecursoUsageAt(gradePorTurma, r, dia, pStart, tId, null),
                    countRecursoUsageAt(gradePorTurma, r, dia, pEnd, tId, null)
                  );
                  let matchedOnRoom = 0;
                  for (const [otherTid, otherDem] of matchTurmaToDemand.entries()) {
                    if (otherTid !== tId && r.discSet.has(toInt(otherDem.disciplina_id, 0))) {
                      matchedOnRoom++;
                    }
                  }
                  if (Math.max(0, baseUsed) + matchedOnRoom >= r.capacidade) {
                    roomExhausted = true;
                    break;
                  }
                }
                if (roomExhausted) continue;
              }
            }

            const pId = d.professor_id;
            if (visitedProfs.has(pId)) continue;
            visitedProfs.add(pId);

            const holder = matchProfToTurma.get(pId);
            if (!holder || dfsMatch(holder.tId, visitedProfs)) {
              matchProfToTurma.set(pId, { tId, demand: d });
              matchTurmaToDemand.set(tId, d);
              return true;
            }
          }
          return false;
        }

        for (const tId of eligibleTurmas) {
          dfsMatch(tId, new Set());
        }

        for (const [tId, d] of matchTurmaToDemand.entries()) {
          setSlot(gradePorTurma, gradePorProfessor, tId, d.professor_id, dia, pStart, d.disciplina_id, false, d.co_professores);
          setSlot(gradePorTurma, gradePorProfessor, tId, d.professor_id, dia, pEnd, d.disciplina_id, false, d.co_professores);
          d.aulas_restantes = Math.max(0, (d.aulas_restantes || 0) - 2);
          profTotalPairs.set(d.professor_id, Math.max(0, (profTotalPairs.get(d.professor_id) || 1) - 1));
        }
      }
    }
  }

  function findBestFreeSlot({
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    turmaId,
    professorId,
    disciplinaId,
    coProfessores = [],
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    strictPedagogical = true,
  }) {
    const turmaGrade = gradePorTurma[turmaId];
    const profGrade = gradePorProfessor[professorId];
    let best = null;

    for (const dia of diasList) {
      if (!canProfRespectDailyCpfCap(dispoIdx, profGrade, professorId, dia, 1)) continue;
      for (let periodo = 1; periodo <= periodosPorDia; periodo++) {
        if (turmaGrade?.[dia]?.[periodo]) continue;
        if (profGrade?.[dia]?.[periodo]) continue;
        if (!professorPode(dispoIdx, professorId, dia, periodo)) continue;
        if (!canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, periodo, disciplinaId, turmaId, null, strictPedagogical)) {
          continue;
        }

        if (
          !canPlaceDiscInTurmaSlot({
            turmaGrade,
            dia,
            periodo,
            disciplinaId,
            professorId,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          })
        ) {
          continue;
        }

        if (Array.isArray(coProfessores) && coProfessores.length > 0) {
          let coOk = true;
          for (const cp of coProfessores) {
            if (
              gradePorProfessor?.[cp]?.[dia]?.[periodo] ||
              !professorPode(dispoIdx, cp, dia, periodo) ||
              !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[cp], cp, dia, 1)
            ) {
              coOk = false;
              break;
            }
          }
          if (!coOk) continue;
        }

        const score = computeSlotScore({
          turmaGrade,
          profGrade,
          dispoIdx,
          dia,
          periodo,
          periodosPorDia,
          professorId,
          disciplinaId,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferenciasProfessor: preferencias?.[professorId] || {},
        });

        if (best === null || score < best.score) {
          best = { dia, periodo, score };
        }
      }
    }
    return best;
  }

  function trySingleSwap(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
    protectMandatoryPairs = false
  ) {
    const turmaGrade = gradePorTurma[turmaId];
    const profGrade = gradePorProfessor[professorId];
    const pairGov = protectMandatoryPairs
      ? buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia)
      : null;

    const freeInTurma = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInTurma.push({ d, p });
      }
    }
    if (freeInTurma.length === 0) return null;

    const freeForProf = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, professorId, d, p)) {
          freeForProf.push({ d, p });
        }
      }
    }

    for (const cand of freeForProf) {
      const occ = turmaGrade?.[cand.d]?.[cand.p];
      if (!occ || occ.locked || occ.co_professores?.length) continue;
      if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, cand.d, cand.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;
      const otherProf = occ.professor_id;
      const otherDisc = occ.disciplina_id;
      if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, otherProf, cand.d, cand.p)) continue;

      for (const empty of freeInTurma) {
        if (!gradePorProfessor[otherProf]?.[empty.d]?.[empty.p]) {
          if (professorPodeSemEvitarForte(dispoIdx, otherProf, empty.d, empty.p)) {
            clearSlot(gradePorTurma, gradePorProfessor, turmaId, otherProf, cand.d, cand.p);
            setSlot(gradePorTurma, gradePorProfessor, turmaId, otherProf, empty.d, empty.p, otherDisc);
            setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, cand.d, cand.p, disciplinaId);

            const validCand = isTurmaDayPedagogicallyValid({
              turmaGrade,
              dia: cand.d,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              strictPedagogical,
            });
            const validEmpty =
              empty.d === cand.d ||
              isTurmaDayPedagogicallyValid({
                turmaGrade,
                dia: empty.d,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical,
              });

            if (validCand && validEmpty) {
              return { dia: cand.d, periodo: cand.p };
            }

            // Reverte caso viole regra pedagógica (ex.: aulas separadas no mesmo dia ou excesso no dia)
            clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, cand.d, cand.p);
            clearSlot(gradePorTurma, gradePorProfessor, turmaId, otherProf, empty.d, empty.p);
            setSlot(gradePorTurma, gradePorProfessor, turmaId, otherProf, cand.d, cand.p, otherDisc);
          }
        }
      }
    }
    return null;
  }

  function tryDoubleSwap(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
    protectMandatoryPairs = false
  ) {
    const turmaGrade = gradePorTurma[turmaId];
    const profGrade = gradePorProfessor[professorId];
    const pairGov = protectMandatoryPairs
      ? buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia)
      : null;

    const freeInTurma = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInTurma.push({ d, p });
      }
    }
    if (freeInTurma.length === 0) return null;

    const freeForProf = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, professorId, d, p)) {
          freeForProf.push({ d, p });
        }
      }
    }

    for (const s1 of freeForProf) {
      const occB = turmaGrade?.[s1.d]?.[s1.p];
      if (!occB || occB.locked || occB.co_professores?.length) continue;
      if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, s1.d, s1.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;
      const profB = occB.professor_id;
      const discB = occB.disciplina_id;
      if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p)) continue;

      for (const d2 of diasList) {
        for (let p2 = 1; p2 <= periodosPorDia; p2++) {
          if (d2 === s1.d && p2 === s1.p) continue;
          if (gradePorProfessor[profB]?.[d2]?.[p2]) continue;
          if (!professorPode(dispoIdx, profB, d2, p2)) continue;
          if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, d2, p2, pairGov, protectMandatoryPairs, regrasGerais)) continue;

          const occC = turmaGrade?.[d2]?.[p2];
          if (!occC || occC.locked || occC.co_professores?.length) continue;
          const profC = occC.professor_id;
          const discC = occC.disciplina_id;
          if (profC === profB || profC === professorId) continue;
          if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2)) continue;

          for (const s3 of freeInTurma) {
            if (!gradePorProfessor[profC]?.[s3.d]?.[s3.p]) {
              if (professorPode(dispoIdx, profC, s3.d, s3.p)) {
                clearSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2);
                setSlot(gradePorTurma, gradePorProfessor, turmaId, profC, s3.d, s3.p, discC);

                clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p);
                setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, d2, p2, discB);

                setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

                const daysToCheck = uniq([s1.d, d2, s3.d]);
                let allValid = true;
                for (const dCheck of daysToCheck) {
                  if (
                    !isTurmaDayPedagogicallyValid({
                      turmaGrade,
                      dia: dCheck,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      strictPedagogical,
                    })
                  ) {
                    allValid = false;
                    break;
                  }
                }

                if (allValid) {
                  return { dia: s1.d, periodo: s1.p };
                }

                // Reverte
                clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
                clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, d2, p2);
                clearSlot(gradePorTurma, gradePorProfessor, turmaId, profC, s3.d, s3.p);
                setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p, discB);
                setSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2, discC);
              }
            }
          }
        }
      }
    }
    return null;
  }

  function tryTripleSwap(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
    protectMandatoryPairs = false
  ) {
    const turmaGrade = gradePorTurma[turmaId];
    const profGrade = gradePorProfessor[professorId];
    const pairGov = protectMandatoryPairs
      ? buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia)
      : null;

    const freeInTurma = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInTurma.push({ d, p });
      }
    }
    if (freeInTurma.length === 0) return null;

    const freeForProf = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, professorId, d, p)) {
          freeForProf.push({ d, p });
        }
      }
    }

    for (const s1 of freeForProf) {
      const occB = turmaGrade?.[s1.d]?.[s1.p];
      if (!occB || occB.locked || occB.co_professores?.length) continue;
      if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, s1.d, s1.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;
      const profB = occB.professor_id;
      const discB = occB.disciplina_id;
      if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p)) continue;

      for (const d2 of diasList) {
        for (let p2 = 1; p2 <= periodosPorDia; p2++) {
          if (d2 === s1.d && p2 === s1.p) continue;
          if (gradePorProfessor[profB]?.[d2]?.[p2]) continue;
          if (!professorPode(dispoIdx, profB, d2, p2)) continue;
          if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, d2, p2, pairGov, protectMandatoryPairs, regrasGerais)) continue;

          const occC = turmaGrade?.[d2]?.[p2];
          if (!occC || occC.locked || occC.co_professores?.length) continue;
          const profC = occC.professor_id;
          const discC = occC.disciplina_id;
          if (profC === profB || profC === professorId) continue;
          if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2)) continue;

          for (const d3 of diasList) {
            for (let p3 = 1; p3 <= periodosPorDia; p3++) {
              if ((d3 === s1.d && p3 === s1.p) || (d3 === d2 && p3 === p2)) continue;
              if (gradePorProfessor[profC]?.[d3]?.[p3]) continue;
              if (!professorPode(dispoIdx, profC, d3, p3)) continue;
              if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, d3, p3, pairGov, protectMandatoryPairs, regrasGerais)) continue;

              const occD = turmaGrade?.[d3]?.[p3];
              if (!occD || occD.locked || occD.co_professores?.length) continue;
              const profD = occD.professor_id;
              const discD = occD.disciplina_id;
              if (profD === profC || profD === profB || profD === professorId) continue;
              if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profD, d3, p3)) continue;

              for (const s4 of freeInTurma) {
                if (!gradePorProfessor[profD]?.[s4.d]?.[s4.p]) {
                  if (professorPode(dispoIdx, profD, s4.d, s4.p)) {
                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profD, d3, p3);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profD, s4.d, s4.p, discD);

                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d3, p3, discC);

                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, d2, p2, discB);

                    setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

                    const daysToCheck = uniq([s1.d, d2, d3, s4.d]);
                    let allValid = true;
                    for (const dCheck of daysToCheck) {
                      if (
                        !isTurmaDayPedagogicallyValid({
                          turmaGrade,
                          dia: dCheck,
                          periodosPorDia,
                          rc01MaxConsecutivas,
                          rc02Cfg,
                          regrasGerais,
                          strictPedagogical,
                        })
                      ) {
                        allValid = false;
                        break;
                      }
                    }

                    if (allValid) {
                      return { dia: s1.d, periodo: s1.p };
                    }

                    // Reverte
                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, d2, p2);
                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d3, p3);
                    clearSlot(gradePorTurma, gradePorProfessor, turmaId, profD, s4.d, s4.p);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p, discB);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profC, d2, p2, discC);
                    setSlot(gradePorTurma, gradePorProfessor, turmaId, profD, d3, p3, discD);
                  }
                }
              }
            }
          }
        }
      }
    }
    return null;
  }

  function tryCrossTurmaKempeChain(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
    protectMandatoryPairs = false
  ) {
    const turmaGrade = gradePorTurma[turmaId];
    const profGrade = gradePorProfessor[professorId];
    const pairGov = protectMandatoryPairs
      ? buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia)
      : null;

    const freeInTurma = [];
    const freeForProf = [];

    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInTurma.push({ d, p });
        if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, professorId, d, p)) {
          freeForProf.push({ d, p });
        }
      }
    }

    if (freeInTurma.length === 0) return null;

    // Caso 1: Turma T está livre em (d1, p1), mas o Professor P está dando aula em outra turma T2 nesse mesmo horário
    for (const s1 of freeInTurma) {
      if (!professorPode(dispoIdx, professorId, s1.d, s1.p)) continue;
      if (
        !canPlaceDiscInTurmaSlot({
          turmaGrade,
          dia: s1.d,
          periodo: s1.p,
          disciplinaId,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
        })
      ) {
        continue;
      }

      const conflictCell = profGrade?.[s1.d]?.[s1.p];
      if (!conflictCell || conflictCell.locked || conflictCell.co_docencia) continue;

      const t2Id = conflictCell.turma_id;
      const discInT2 = conflictCell.disciplina_id;
      if (Number(t2Id) === Number(turmaId)) continue;
      if (!gradePorTurma[t2Id]) continue;
      if (isCellLocked(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p)) continue;

      const t2Grade = gradePorTurma[t2Id];
      if (t2Grade?.[s1.d]?.[s1.p]?.co_professores?.length) continue;
      if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(t2Grade, s1.d, s1.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;

      for (const s2 of freeForProf) {
        if (!t2Grade?.[s2.d]?.[s2.p]) {
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p, discInT2);
          setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

          const okT1 = isTurmaDayPedagogicallyValid({
            turmaGrade,
            dia: s1.d,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          });
          const okT2a = isTurmaDayPedagogicallyValid({
            turmaGrade: t2Grade,
            dia: s1.d,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          });
          const okT2b =
            s2.d === s1.d ||
            isTurmaDayPedagogicallyValid({
              turmaGrade: t2Grade,
              dia: s2.d,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              strictPedagogical,
            });

          if (okT1 && okT2a && okT2b) {
            return { dia: s1.d, periodo: s1.p };
          }

          clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p, discInT2);
        }
      }

      for (const s2 of freeForProf) {
        const occT2 = t2Grade?.[s2.d]?.[s2.p];
        if (!occT2 || occT2.locked || occT2.co_professores?.length) continue;
        if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(t2Grade, s2.d, s2.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;
        const profQ = occT2.professor_id;
        const discQ = occT2.disciplina_id;
        if (profQ === professorId) continue;
        if (isCellLocked(gradePorTurma, gradePorProfessor, t2Id, profQ, s2.d, s2.p)) continue;

        if (!gradePorProfessor[profQ]?.[s1.d]?.[s1.p] && professorPode(dispoIdx, profQ, s1.d, s1.p)) {
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p);
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s2.d, s2.p);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s1.d, s1.p, discQ);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p, discInT2);
          setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

          const okT1 = isTurmaDayPedagogicallyValid({
            turmaGrade,
            dia: s1.d,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          });
          const okT2a = isTurmaDayPedagogicallyValid({
            turmaGrade: t2Grade,
            dia: s1.d,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          });
          const okT2b =
            s2.d === s1.d ||
            isTurmaDayPedagogicallyValid({
              turmaGrade: t2Grade,
              dia: s2.d,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              strictPedagogical,
            });

          if (okT1 && okT2a && okT2b) {
            return { dia: s1.d, periodo: s1.p };
          }

          clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s1.d, s1.p);
          clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p, discInT2);
          setSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s2.d, s2.p, discQ);
        }

        for (const d3 of diasList) {
          for (let p3 = 1; p3 <= periodosPorDia; p3++) {
            if (!t2Grade?.[d3]?.[p3] && !gradePorProfessor[profQ]?.[d3]?.[p3]) {
              if (professorPode(dispoIdx, profQ, d3, p3)) {
                clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p);
                clearSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s2.d, s2.p);
                setSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, d3, p3, discQ);
                setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p, discInT2);
                setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

                const okT1 = isTurmaDayPedagogicallyValid({
                  turmaGrade,
                  dia: s1.d,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                });
                const daysT2 = uniq([s1.d, s2.d, d3]);
                let okT2 = true;
                for (const dCheck of daysT2) {
                  if (
                    !isTurmaDayPedagogicallyValid({
                      turmaGrade: t2Grade,
                      dia: dCheck,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      strictPedagogical,
                    })
                  ) {
                    okT2 = false;
                    break;
                  }
                }

                if (okT1 && okT2) {
                  return { dia: s1.d, periodo: s1.p };
                }

                clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
                clearSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, d3, p3);
                clearSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s2.d, s2.p);
                setSlot(gradePorTurma, gradePorProfessor, t2Id, professorId, s1.d, s1.p, discInT2);
                setSlot(gradePorTurma, gradePorProfessor, t2Id, profQ, s2.d, s2.p, discQ);
              }
            }
          }
        }
      }
    }

    // Caso 2: Professor P está livre em s1, Turma T tem profB em s1, e profB quer ir para emptyInT onde está em T3
    for (const s1 of freeForProf) {
      const occT = turmaGrade?.[s1.d]?.[s1.p];
      if (!occT || occT.locked || occT.co_professores?.length) continue;
      if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, s1.d, s1.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;
      const profB = occT.professor_id;
      const discB = occT.disciplina_id;
      if (isCellLocked(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p)) continue;

      for (const emptyT of freeInTurma) {
        if (!professorPode(dispoIdx, profB, emptyT.d, emptyT.p)) continue;
        const conflictB = gradePorProfessor[profB]?.[emptyT.d]?.[emptyT.p];
        if (!conflictB || conflictB.locked || conflictB.co_docencia) continue;

        const t3Id = conflictB.turma_id;
        const discBInT3 = conflictB.disciplina_id;
        if (Number(t3Id) === Number(turmaId)) continue;
        if (!gradePorTurma[t3Id]) continue;
        if (isCellLocked(gradePorTurma, gradePorProfessor, t3Id, profB, emptyT.d, emptyT.p)) continue;

        const t3Grade = gradePorTurma[t3Id];
        if (t3Grade?.[emptyT.d]?.[emptyT.p]?.co_professores?.length) continue;
        if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(t3Grade, emptyT.d, emptyT.p, pairGov, protectMandatoryPairs, regrasGerais)) continue;

        if (!t3Grade?.[s1.d]?.[s1.p] && professorPode(dispoIdx, profB, s1.d, s1.p)) {
          clearSlot(gradePorTurma, gradePorProfessor, t3Id, profB, emptyT.d, emptyT.p);
          clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p);
          setSlot(gradePorTurma, gradePorProfessor, t3Id, profB, s1.d, s1.p, discBInT3);
          setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, emptyT.d, emptyT.p, discB);
          setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p, disciplinaId);

          const daysT1 = uniq([s1.d, emptyT.d]);
          const daysT3 = uniq([s1.d, emptyT.d]);
          let okAll = true;
          for (const dCheck of daysT1) {
            if (
              !isTurmaDayPedagogicallyValid({
                turmaGrade,
                dia: dCheck,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical,
              })
            ) {
              okAll = false;
              break;
            }
          }
          if (okAll) {
            for (const dCheck of daysT3) {
              if (
                !isTurmaDayPedagogicallyValid({
                  turmaGrade: t3Grade,
                  dia: dCheck,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                })
              ) {
                okAll = false;
                break;
              }
            }
          }

          if (okAll) {
            return { dia: s1.d, periodo: s1.p };
          }

          clearSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, s1.d, s1.p);
          clearSlot(gradePorTurma, gradePorProfessor, turmaId, profB, emptyT.d, emptyT.p);
          clearSlot(gradePorTurma, gradePorProfessor, t3Id, profB, s1.d, s1.p);
          setSlot(gradePorTurma, gradePorProfessor, turmaId, profB, s1.d, s1.p, discB);
          setSlot(gradePorTurma, gradePorProfessor, t3Id, profB, emptyT.d, emptyT.p, discBInT3);
        }
      }
    }

    return null;
  }

  /**
   * CADEIA ALTERNANTE DE KEMPE COMPLETA (Vizing / König Bipartite Edge Coloring):
   * Resolve impasses de grades 100% lotadas (ex.: 13+ professores 30/30 sem horários vagos)
   * percorrendo toda a componente conexa alternante entre um slot vago A da turma T0 e um slot vago B do professor P0,
   * com profundidade arbitrária (2 a 30+ turmas/professores), preservando células protegidas (📌 e Polos) e validade pedagógica.
   */
  function tryFullKempeChainFlip(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    strictPedagogical = true,
    protectMandatoryPairs = false
  ) {
    const T0 = Number(turmaId);
    const P0 = Number(professorId);
    const D0 = Number(disciplinaId);
    const turmaGrade = gradePorTurma[T0];
    const profGrade = gradePorProfessor[P0];
    if (!turmaGrade || !profGrade) return null;

    const pairGov = protectMandatoryPairs
      ? buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia)
      : null;

    const freeInTurma = [];
    const freeForProf = [];

    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInTurma.push({ d, p });
        if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, P0, d, p) && !professorEvitaForte(dispoIdx, P0, d, p)) {
          freeForProf.push({ d, p });
        }
      }
    }

    // Se o professor só possui slots livres marcados como evitar_forte (modo probe diagnóstico), inclui-os ao final
    if (freeForProf.length === 0) {
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, P0, d, p)) {
            freeForProf.push({ d, p });
          }
        }
      }
    }

    if (freeInTurma.length === 0 || freeForProf.length === 0) return null;

    function isMovableRegularCell(cellT, cellP) {
      if (!cellT) return false;
      if (isCellProtected(cellT) || (cellP && isCellProtected(cellP))) return false;
      if (cellT.co_professores?.length || cellP?.co_docencia) return false;
      if ((Array.isArray(cellT.turmas_unidas) && cellT.turmas_unidas.length > 1) ||
          (Array.isArray(cellP?.turmas_unidas) && cellP.turmas_unidas.length > 1)) {
        return false;
      }
      return true;
    }

    function traceAlternatingFromProfAtA(startProf, dA, pA, dB, pB, initialMovesAToB, initialMovesBToA, visitedT, visitedP) {
      const movesAToB = [...initialMovesAToB];
      const movesBToA = [...initialMovesBToA];
      let currProf = Number(startProf);
      let steps = 0;

      while (steps < 40) {
        steps++;
        const cellP_A = gradePorProfessor[currProf]?.[dA]?.[pA];
        if (!cellP_A) {
          // Professor já está livre em A: cadeia alternante fechou com sucesso!
          return { ok: true, movesAToB, movesBToA };
        }
        const tNext = Number(cellP_A.turma_id);
        if (!tNext || !gradePorTurma[tNext] || visitedT.has(tNext)) return { ok: false };

        const cellT_A = gradePorTurma[tNext]?.[dA]?.[pA];
        if (!isMovableRegularCell(cellT_A, cellP_A) || Number(cellT_A.professor_id) !== currProf) {
          return { ok: false };
        }
        if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(gradePorTurma[tNext], dA, pA, pairGov, protectMandatoryPairs, regrasGerais)) {
          return { ok: false };
        }
        if (!professorPodeSemEvitarForte(dispoIdx, currProf, dB, pB)) return { ok: false };

        visitedT.add(tNext);
        movesAToB.push({ tId: tNext, pId: currProf, discId: Number(cellT_A.disciplina_id) });

        const cellT_B = gradePorTurma[tNext]?.[dB]?.[pB];
        if (!cellT_B) {
          // Turma tNext está vazia em B: cadeia alternante fechou com sucesso!
          return { ok: true, movesAToB, movesBToA };
        }
        const pNext = Number(cellT_B.professor_id);
        const cellP_B = pNext ? gradePorProfessor[pNext]?.[dB]?.[pB] : null;
        if (!pNext || visitedP.has(pNext) || !isMovableRegularCell(cellT_B, cellP_B)) {
          return { ok: false };
        }
        if (protectMandatoryPairs && isPartOfGeminatedMandatoryPair(gradePorTurma[tNext], dB, pB, pairGov, protectMandatoryPairs, regrasGerais)) {
          return { ok: false };
        }
        if (!professorPodeSemEvitarForte(dispoIdx, pNext, dA, pA)) return { ok: false };

        visitedP.add(pNext);
        movesBToA.push({ tId: tNext, pId: pNext, discId: Number(cellT_B.disciplina_id) });
        currProf = pNext;
      }

      return { ok: false };
    }

    function applyAndVerifyKempe(dA, pA, dB, pB, placeAtSlot, movesAToB, movesBToA) {
      for (const m of movesAToB) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA);
      for (const m of movesBToA) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB);

      for (const m of movesAToB) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB, m.discId);
      for (const m of movesBToA) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA, m.discId);

      const targetD = placeAtSlot === "A" ? dA : dB;
      const targetP = placeAtSlot === "A" ? pA : pB;
      setSlot(gradePorTurma, gradePorProfessor, T0, P0, targetD, targetP, D0);

      const affectedTurmas = uniq([T0, ...movesAToB.map(m => m.tId), ...movesBToA.map(m => m.tId)]);
      const affectedProfs = uniq([P0, ...movesAToB.map(m => m.pId), ...movesBToA.map(m => m.pId)]);
      const affectedDays = dA === dB ? [dA] : [dA, dB];

      let allValid = areRecursosFisicosValidInDays(
        gradePorTurma,
        regrasGerais,
        affectedDays,
        periodosPorDia,
        strictPedagogical
      );
      if (allValid) {
        for (const pCheck of affectedProfs) {
          for (const dCheck of affectedDays) {
            if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pCheck], pCheck, dCheck, 0)) {
              allValid = false;
              break;
            }
          }
          if (!allValid) break;
        }
      }
      if (allValid) {
        for (const tCheck of affectedTurmas) {
          for (const dCheck of affectedDays) {
            if (
              !isTurmaDayPedagogicallyValid({
                turmaGrade: gradePorTurma[tCheck],
                dia: dCheck,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical,
              })
            ) {
              allValid = false;
              break;
            }
          }
          if (!allValid) break;
        }
      }

      if (allValid) {
        return { dia: targetD, periodo: targetP };
      }

      // Rollback exato
      clearSlot(gradePorTurma, gradePorProfessor, T0, P0, targetD, targetP);
      for (const m of movesAToB) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB);
      for (const m of movesBToA) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA);

      for (const m of movesAToB) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA, m.discId);
      for (const m of movesBToA) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB, m.discId);
      return null;
    }

    for (const sA of freeInTurma) {
      const dA = sA.d;
      const pA = sA.p;

      for (const sB of freeForProf) {
        const dB = sB.d;
        const pB = sB.p;
        if (dA === dB && pA === pB) continue;

        // Componente 1: Aloca (T0, P0, D0) em A (vago em T0) e propaga a cadeia a partir da turma onde P0 estava em A
        if (professorPode(dispoIdx, P0, dA, pA)) {
          const visitedT1 = new Set([T0]);
          const visitedP1 = new Set([P0]);
          const res1 = traceAlternatingFromProfAtA(P0, dA, pA, dB, pB, [], [], visitedT1, visitedP1);
          if (res1.ok && res1.movesAToB.length > 0) {
            const committed = applyAndVerifyKempe(dA, pA, dB, pB, "A", res1.movesAToB, res1.movesBToA);
            if (committed) return committed;
          }
        }

        // Componente 2: Aloca (T0, P0, D0) em B (onde P0 já está livre), movendo o ocupante atual de T0[B] para T0[A] e propagando
        const cellT0_B = turmaGrade?.[dB]?.[pB];
        if (cellT0_B) {
          const p1 = Number(cellT0_B.professor_id);
          const cellP1_B = p1 ? gradePorProfessor[p1]?.[dB]?.[pB] : null;
          if (
            p1 &&
            p1 !== P0 &&
            isMovableRegularCell(cellT0_B, cellP1_B) &&
            !(protectMandatoryPairs && isPartOfGeminatedMandatoryPair(turmaGrade, dB, pB, pairGov, protectMandatoryPairs, regrasGerais)) &&
            professorPodeSemEvitarForte(dispoIdx, p1, dA, pA)
          ) {
            const visitedT2 = new Set([T0]);
            const visitedP2 = new Set([P0, p1]);
            const initBToA = [{ tId: T0, pId: p1, discId: Number(cellT0_B.disciplina_id) }];
            const res2 = traceAlternatingFromProfAtA(p1, dA, pA, dB, pB, [], initBToA, visitedT2, visitedP2);
            if (res2.ok) {
              const committed = applyAndVerifyKempe(dA, pA, dB, pB, "B", res2.movesAToB, res2.movesBToA);
              if (committed) return committed;
            }
          }
        }
      }
    }

    return null;
  }

  /**
   * Desliza elasticamente uma dupla obrigatória móvel intacta em 1 horário dentro do mesmo dia
   * (ex.: #1-#2 <-> #2-#3 ou #4-#5 <-> #5-#6, sem jamais quebrá-la nem cortar recreio proibido)
   * para abrir o slot exato que um professor de aula avulsa (1h) precisa na turma T0 ou em sua própria grade.
   */
  function trySlideMandatoryPairForSingle(
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    turmaId,
    professorId,
    disciplinaId,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas = 2,
    rc02Cfg = null,
    regrasGerais = null,
    preferencias = null,
    strictPedagogical = true
  ) {
    const T0 = Number(turmaId);
    const P0 = Number(professorId);
    const D0 = Number(disciplinaId);
    const turmaGrade = gradePorTurma[T0];
    const profGrade = gradePorProfessor[P0];
    if (!turmaGrade || !profGrade) return null;

    const pairGov = buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia);

    const freeInT0 = [];
    for (const d of diasList) {
      for (let p = 1; p <= periodosPorDia; p++) {
        if (!turmaGrade?.[d]?.[p]) freeInT0.push({ d, p });
      }
    }

    // Caso 1 (Intra-Turma T0): Em um dia `d`, desliza [Par, Par, Vago/Simples] <-> [Simples/Vago, Par, Par] em T0
    for (const d of diasList) {
      if (!canProfRespectDailyCpfCap(dispoIdx, profGrade, P0, d, 1)) continue;
      const row = turmaGrade[d] || {};

      for (let pA = 1; pA <= periodosPorDia - 2; pA++) {
        const c1 = row[pA];
        const c2 = row[pA + 1];
        const c3 = row[pA + 2];

        // 1A: Par obrigatório está em (pA, pA+1); desliza para (pA+1, pA+2) e aloca (T0, P0, D0) em pA
        if (
          isMovableIntactMandatoryPair(c1, c2) &&
          !profGrade?.[d]?.[pA] &&
          professorPode(dispoIdx, P0, d, pA) &&
          canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, pA, D0, T0, null, strictPedagogical)
        ) {
          const profM = Number(c1.professor_id);
          const discM = Number(c1.disciplina_id);
          const metaM = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: c1.dupla_obrigatoria_uid };

          if (
            profM !== P0 &&
            !isPairBlockedForProf(pairGov, pA + 1, preferencias, profM, regrasGerais) &&
            !gradePorProfessor[profM]?.[d]?.[pA + 2] &&
            professorPodeSemEvitarForte(dispoIdx, profM, d, pA + 2) &&
            canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, pA + 2, discM, T0, null, strictPedagogical)
          ) {
            if (!c3) {
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA, D0);

              if (
                isTurmaDayPedagogicallyValid({
                  turmaGrade,
                  dia: d,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                })
              ) {
                return { dia: d, periodo: pA };
              }

              clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
            } else if (!isCellProtected(c3) && !c3.co_professores?.length) {
              const profS = Number(c3.professor_id);
              const discS = Number(c3.disciplina_id);
              if (profS !== P0 && profS !== profM) {
                for (const emp of freeInT0) {
                  if (
                    !gradePorProfessor[profS]?.[emp.d]?.[emp.p] &&
                    professorPodeSemEvitarForte(dispoIdx, profS, emp.d, emp.p) &&
                    (emp.d === d || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profS], profS, emp.d, 1))
                  ) {
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profS, d, pA + 2);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);

                    setSlot(gradePorTurma, gradePorProfessor, T0, profS, emp.d, emp.p, discS);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA, D0);

                    const okD = isTurmaDayPedagogicallyValid({
                      turmaGrade,
                      dia: d,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      strictPedagogical,
                    });
                    const okEmp =
                      emp.d === d ||
                      isTurmaDayPedagogicallyValid({
                        turmaGrade,
                        dia: emp.d,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais,
                        strictPedagogical,
                      });

                    if (okD && okEmp && areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, uniq([d, emp.d]), periodosPorDia, strictPedagogical)) {
                      return { dia: d, periodo: pA };
                    }

                    clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profS, emp.d, emp.p);

                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profS, d, pA + 2, discS);
                  }
                }
              }
            }
          }
        }

        // 1B: Par obrigatório está em (pA+1, pA+2); desliza para (pA, pA+1) e aloca (T0, P0, D0) em pA+2
        if (
          isMovableIntactMandatoryPair(c2, c3) &&
          !profGrade?.[d]?.[pA + 2] &&
          professorPode(dispoIdx, P0, d, pA + 2) &&
          canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, pA + 2, D0, T0, null, strictPedagogical)
        ) {
          const profM = Number(c2.professor_id);
          const discM = Number(c2.disciplina_id);
          const metaM = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: c2.dupla_obrigatoria_uid };

          if (
            profM !== P0 &&
            !isPairBlockedForProf(pairGov, pA, preferencias, profM, regrasGerais) &&
            !gradePorProfessor[profM]?.[d]?.[pA] &&
            professorPodeSemEvitarForte(dispoIdx, profM, d, pA) &&
            canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, pA, discM, T0, null, strictPedagogical)
          ) {
            if (!c1) {
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA + 2, D0);

              if (
                isTurmaDayPedagogicallyValid({
                  turmaGrade,
                  dia: d,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                })
              ) {
                return { dia: d, periodo: pA + 2 };
              }

              clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA + 2);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA);
              clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
              setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2, discM, false, [], metaM);
            } else if (!isCellProtected(c1) && !c1.co_professores?.length) {
              const profS = Number(c1.professor_id);
              const discS = Number(c1.disciplina_id);
              if (profS !== P0 && profS !== profM) {
                for (const emp of freeInT0) {
                  if (
                    !gradePorProfessor[profS]?.[emp.d]?.[emp.p] &&
                    professorPodeSemEvitarForte(dispoIdx, profS, emp.d, emp.p) &&
                    (emp.d === d || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profS], profS, emp.d, 1))
                  ) {
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profS, d, pA);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2);

                    setSlot(gradePorTurma, gradePorProfessor, T0, profS, emp.d, emp.p, discS);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA + 2, D0);

                    const okD = isTurmaDayPedagogicallyValid({
                      turmaGrade,
                      dia: d,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      strictPedagogical,
                    });
                    const okEmp =
                      emp.d === d ||
                      isTurmaDayPedagogicallyValid({
                        turmaGrade,
                        dia: emp.d,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais,
                        strictPedagogical,
                      });

                    if (okD && okEmp && areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, uniq([d, emp.d]), periodosPorDia, strictPedagogical)) {
                      return { dia: d, periodo: pA + 2 };
                    }

                    clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pA + 2);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, T0, profS, emp.d, emp.p);

                    setSlot(gradePorTurma, gradePorProfessor, T0, profS, d, pA, discS);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 1, discM, false, [], metaM);
                    setSlot(gradePorTurma, gradePorProfessor, T0, profM, d, pA + 2, discM, false, [], metaM);
                  }
                }
              }
            }
          }
        }
      }
    }

    // Caso 2 (Cross-Turma no próprio P0): T0 está vazio em (d, pTarget), mas P0 está regendo uma dupla obrigatória
    // móvel em T2 que pode deslizar 1 período para o lado em T2 liberando P0 em (d, pTarget)
    for (const emp of freeInT0) {
      const { d, p: pTarget } = emp;
      if (!professorPode(dispoIdx, P0, d, pTarget)) continue;
      if (!canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, pTarget, D0, T0, null, strictPedagogical)) continue;
      if (
        !canPlaceDiscInTurmaSlot({
          turmaGrade,
          dia: d,
          periodo: pTarget,
          disciplinaId: D0,
          professorId: P0,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
        })
      ) {
        continue;
      }

      const cp = profGrade?.[d]?.[pTarget];
      if (!cp || !cp.locked_dupla_obrigatoria || Number(cp.turma_id) === T0) continue;
      const t2 = Number(cp.turma_id);
      const t2Grade = gradePorTurma[t2];
      if (!t2Grade) continue;
      const row2 = t2Grade[d] || {};

      // Se a dupla de P0 em t2 está em (pTarget, pTarget+1) e pTarget+2 está vazio em t2 e P0
      if (
        pTarget + 2 <= periodosPorDia &&
        isMovableIntactMandatoryPair(row2[pTarget], row2[pTarget + 1]) &&
        !row2[pTarget + 2] &&
        !profGrade?.[d]?.[pTarget + 2] &&
        professorPodeSemEvitarForte(dispoIdx, P0, d, pTarget + 2) &&
        !isPairBlockedForProf(pairGov, pTarget + 1, preferencias, P0, regrasGerais)
      ) {
        const disc2 = Number(row2[pTarget].disciplina_id);
        const meta2 = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: row2[pTarget].dupla_obrigatoria_uid };
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 1);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 1, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 2, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pTarget, D0);

        if (
          isTurmaDayPedagogicallyValid({ turmaGrade, dia: d, periodosPorDia, rc01MaxConsecutivas, rc02Cfg, regrasGerais, strictPedagogical }) &&
          isTurmaDayPedagogicallyValid({ turmaGrade: t2Grade, dia: d, periodosPorDia, rc01MaxConsecutivas, rc02Cfg, regrasGerais, strictPedagogical }) &&
          areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [d], periodosPorDia, strictPedagogical)
        ) {
          return { dia: d, periodo: pTarget };
        }

        clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pTarget);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 1);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 2);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget + 1, disc2, false, [], meta2);
      }

      // Se a dupla de P0 em t2 está em (pTarget-1, pTarget) e pTarget-2 está vazio em t2 e P0
      if (
        pTarget - 2 >= 1 &&
        isMovableIntactMandatoryPair(row2[pTarget - 1], row2[pTarget]) &&
        !row2[pTarget - 2] &&
        !profGrade?.[d]?.[pTarget - 2] &&
        professorPodeSemEvitarForte(dispoIdx, P0, d, pTarget - 2) &&
        !isPairBlockedForProf(pairGov, pTarget - 2, preferencias, P0, regrasGerais)
      ) {
        const disc2 = Number(row2[pTarget].disciplina_id);
        const meta2 = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: row2[pTarget].dupla_obrigatoria_uid };
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 1);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 2, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 1, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pTarget, D0);

        if (
          isTurmaDayPedagogicallyValid({ turmaGrade, dia: d, periodosPorDia, rc01MaxConsecutivas, rc02Cfg, regrasGerais, strictPedagogical }) &&
          isTurmaDayPedagogicallyValid({ turmaGrade: t2Grade, dia: d, periodosPorDia, rc01MaxConsecutivas, rc02Cfg, regrasGerais, strictPedagogical }) &&
          areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [d], periodosPorDia, strictPedagogical)
        ) {
          return { dia: d, periodo: pTarget };
        }

        clearSlot(gradePorTurma, gradePorProfessor, T0, P0, d, pTarget);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 2);
        clearSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 1);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget - 1, disc2, false, [], meta2);
        setSlot(gradePorTurma, gradePorProfessor, t2, P0, d, pTarget, disc2, false, [], meta2);
      }
    }

    return null;
  }

  function tryPlaceWithAllOperators({
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    turmaId,
    professorId,
    disciplinaId,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    coProfessores = null,
    strictPedagogical = true,
  }) {
    const best = findBestFreeSlot({
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      diasList,
      periodosPorDia,
      turmaId,
      professorId,
      disciplinaId,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      preferencias,
      coProfessores,
      strictPedagogical,
    });

    if (best) {
      setSlot(gradePorTurma, gradePorProfessor, turmaId, professorId, best.dia, best.periodo, disciplinaId, false, coProfessores);
      return true;
    }

    if (Array.isArray(coProfessores) && coProfessores.length > 0) {
      return false;
    }

    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const hasMandatoryPairs = pairGov.orderedStarts.some(p => pairGov.isPairMandatory(p));
    const prefDuplasAtiva = regrasGerais ? Boolean(regrasGerais.preferencia_aulas_duplas) : true;
    const protectionPasses = hasMandatoryPairs
      ? ["all_pairs", "mandatory_slots", false]
      : prefDuplasAtiva
      ? ["all_pairs", false]
      : [false];

    for (const protectMandatoryPairs of protectionPasses) {
      if (
        trySingleSwap(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
          protectMandatoryPairs
        )
      ) {
        return true;
      }
      if (
        tryFullKempeChainFlip(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
          protectMandatoryPairs
        )
      ) {
        return true;
      }
      if (
        tryCrossTurmaKempeChain(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
          protectMandatoryPairs
        )
      ) {
        return true;
      }
      if (protectMandatoryPairs === "all_pairs" && !hasMandatoryPairs) {
        continue;
      }
      if (
        tryDoubleSwap(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
          protectMandatoryPairs
        )
      ) {
        return true;
      }
      if (
        tryTripleSwap(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          strictPedagogical,
          protectMandatoryPairs
        )
      ) {
        return true;
      }
      if (
        trySlideMandatoryPairForSingle(
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          turmaId,
          professorId,
          disciplinaId,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          preferencias,
          strictPedagogical
        )
      ) {
        return true;
      }
    }

    // Passe 3 de Última Instância (ATIVO SOMENTE dentro de `tryMicroBreakMandatoryPairsForUnplaced` após esgotar 100% dos passes sem quebra):
    // permite que Swap / Kempe Chain atravesse uma dupla obrigatória elegível apenas onde estritamente indispensável
    if (typeof regrasGerais?._softUnlockMandatoryProfFn === "function") {
      const prevFn = activeSoftUnlockMandatoryProfFn;
      activeSoftUnlockMandatoryProfFn = regrasGerais._softUnlockMandatoryProfFn;
      try {
        if (
          trySingleSwap(
            gradePorTurma,
            gradePorProfessor,
            dispoIdx,
            turmaId,
            professorId,
            disciplinaId,
            diasList,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
            false
          )
        ) {
          return true;
        }
        if (
          tryFullKempeChainFlip(
            gradePorTurma,
            gradePorProfessor,
            dispoIdx,
            turmaId,
            professorId,
            disciplinaId,
            diasList,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
            false
          )
        ) {
          return true;
        }
        if (
          tryCrossTurmaKempeChain(
            gradePorTurma,
            gradePorProfessor,
            dispoIdx,
            turmaId,
            professorId,
            disciplinaId,
            diasList,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
            false
          )
        ) {
          return true;
        }
      } finally {
        activeSoftUnlockMandatoryProfFn = prevFn;
      }
    }

    return false;
  }

  function runTabuEjectionRepair({
    gradePorTurma,
    gradePorProfessor,
    unplacedLessons,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    maxSteps = 90,
    strictPedagogical = true,
    allowSoftMandatoryPairEjection = false,
    canUnlockProfPairFn = null,
    onPairBrokenFn = null,
  }) {
    if (!unplacedLessons || unplacedLessons.length === 0) return [];

    const isHardProtectedForTabu = (cell) => {
      if (!cell) return false;
      if (cell.locked || cell.locked_simultaneo) return true;
      if (
        (Array.isArray(cell.turmas_unidas) && cell.turmas_unidas.length > 1) ||
        cell.co_professores?.length ||
        cell.co_docencia
      ) {
        return true;
      }
      if (cell.locked_dupla_obrigatoria) {
        if (!allowSoftMandatoryPairEjection) return true;
        if (typeof canUnlockProfPairFn === "function" && !canUnlockProfPairFn(cell.professor_id)) {
          return true;
        }
        return false;
      }
      return false;
    };

    const unpairPartnerIfMandatory = (turmaRef, profRef, diaRef, perRef, uidRef) => {
      if (!uidRef) return;
      for (const adjP of [perRef - 1, perRef + 1]) {
        if (adjP < 1 || adjP > periodosPorDia) continue;
        const cTAdj = gradePorTurma[turmaRef]?.[diaRef]?.[adjP];
        if (cTAdj && cTAdj.dupla_obrigatoria_uid === uidRef) {
          cTAdj.locked_dupla_obrigatoria = false;
          cTAdj.dupla_obrigatoria_uid = undefined;
          const cPAdj = gradePorProfessor[profRef]?.[diaRef]?.[adjP];
          if (cPAdj) {
            cPAdj.locked_dupla_obrigatoria = false;
            cPAdj.dupla_obrigatoria_uid = undefined;
          }
        }
      }
      if (typeof onPairBrokenFn === "function") {
        onPairBrokenFn(profRef, uidRef);
      }
    };

    let bestTurmaSnap = cloneGradeMap(gradePorTurma);
    let bestProfSnap = cloneGradeMap(gradePorProfessor);
    let bestQueue = unplacedLessons.map(x => ({ ...x }));

    const queue = unplacedLessons.map(x => ({ ...x }));
    const tabuMap = new Map();
    const visitMap = new Map();
    const TABU_TENURE = 13;

    for (let step = 0; step < maxSteps && queue.length > 0; step++) {
      const target = queue.shift();
      const { turma_id: tId, disciplina_id: dId, professor_id: pId, co_professores: coProfs } = target;

      const placedDirect = tryPlaceWithAllOperators({
        gradePorTurma,
        gradePorProfessor,
        dispoIdx,
        diasList,
        periodosPorDia,
        turmaId: tId,
        professorId: pId,
        disciplinaId: dId,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias,
        coProfessores: coProfs || null,
        strictPedagogical,
      });

      if (placedDirect) {
        if (queue.length < bestQueue.length) {
          bestQueue = queue.map(x => ({ ...x }));
          bestTurmaSnap = cloneGradeMap(gradePorTurma);
          bestProfSnap = cloneGradeMap(gradePorProfessor);
        }
        continue;
      }

      if (Array.isArray(coProfs) && coProfs.length > 0) {
        queue.push(target);
        continue;
      }

      const candidates = [];
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          if (!professorPode(dispoIdx, pId, d, p)) continue;

          let sameDaySelfEject = null;
          const fitsDirectlyInDay = canPlaceDiscInTurmaSlot({
            turmaGrade: gradePorTurma[tId],
            dia: d,
            periodo: p,
            disciplinaId: dId,
            professorId: pId,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            strictPedagogical,
          });

          if (!fitsDirectlyInDay) {
            // Destrava auto-bloqueio de `proibir_aulas_separadas_mesmo_dia` / `max_aulas_dia` em professores 30/30:
            // se a própria disciplina `dId` já tem 1..2 aula(s) móvel(is) não-adjacente(s) no dia `d` (ex.: em #6 impedindo ocupar #1-#2),
            // permite ejetar a(s) aula(s) antiga(s) de `dId` no dia `d` junto com o candidato!
            const rowDay = gradePorTurma[tId]?.[d] || {};
            const sameCells = [];
            let blockedSelf = false;
            const exclSetSelf = (regrasGerais?._excludentesMap || buildExcludentesMap(regrasGerais))?.get(Number(dId));
            for (let q = 1; q <= periodosPorDia; q++) {
              if (q === p) continue;
              const cq = rowDay[q];
              if (!cq) continue;
              if (exclSetSelf && exclSetSelf.has(Number(cq.disciplina_id))) {
                blockedSelf = true;
                break;
              }
              if (Number(cq.disciplina_id) === Number(dId)) {
                if (isHardProtectedForTabu(cq) || cq.co_professores?.length) {
                  blockedSelf = true;
                  break;
                }
                sameCells.push({ q, cell: cq });
              }
            }
            if (blockedSelf || sameCells.length === 0) continue;
            sameDaySelfEject = sameCells;
          }

          const cellT = gradePorTurma[tId]?.[d]?.[p];
          const cellP = gradePorProfessor[pId]?.[d]?.[p];
          const realCellPInOtherTurma =
            cellP && Number(cellP.turma_id) !== Number(tId)
              ? gradePorTurma[cellP.turma_id]?.[d]?.[p] || cellP
              : null;
          if (isHardProtectedForTabu(cellT) || isHardProtectedForTabu(realCellPInOtherTurma)) continue;
          if (
            allowSoftMandatoryPairEjection &&
            typeof canUnlockProfPairFn === "function" &&
            cellT?.locked_dupla_obrigatoria &&
            realCellPInOtherTurma?.locked_dupla_obrigatoria &&
            Number(cellT.professor_id) === Number(realCellPInOtherTurma.professor_id)
          ) {
            if (!canUnlockProfPairFn(cellT.professor_id, 2)) continue;
          }
          const selfSameProfCount = sameDaySelfEject
            ? sameDaySelfEject.filter(x => Number(x.cell.professor_id) === Number(pId)).length
            : 0;
          const netProfDelta = (cellP ? 0 : 1) - selfSameProfCount;
          if (netProfDelta > 0 && !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pId], pId, d, netProfDelta)) continue;
          if (!canUseRecursosFisicosAt(gradePorTurma, regrasGerais, d, p, dId, tId, null, strictPedagogical)) continue;

          const tabuKey = `${tId}|${pId}|${d}|${p}`;
          const cellVisitKey = `${tId}|${d}|${p}`;
          const isTabu = (tabuMap.get(tabuKey) || 0) > step;
          const visits = visitMap.get(cellVisitKey) || 0;

          let blockersCount = sameDaySelfEject ? sameDaySelfEject.length : 0;
          let softPairPenalty = 0;
          const discPrioTabu = buildDiscGeminationPriorityIndex(regrasGerais);
          const int48Tabu = buildIntervalo48hIndex(regrasGerais);
          if (int48Tabu.hasAny && int48Tabu.isTracked(dId)) {
            const cPrev48 = countDiscInDay(gradePorTurma[tId], d - 1, dId);
            const cNext48 = countDiscInDay(gradePorTurma[tId], d + 1, dId);
            if (cPrev48 > 0 && cNext48 > 0) softPairPenalty += 850;
            else if (cPrev48 > 0 || cNext48 > 0) softPairPenalty += 340;
          }
          if (cellT) {
            blockersCount++;
            if (cellT.locked_dupla_obrigatoria) softPairPenalty += 1800;
            else if (
              discPrioTabu.hasRanking &&
              countDiscInDay(gradePorTurma[tId], d, cellT.disciplina_id) > 1
            ) {
              softPairPenalty += Math.round(discPrioTabu.getWeight(cellT.disciplina_id) * 0.65);
            }
          }
          if (realCellPInOtherTurma) {
            blockersCount++;
            if (realCellPInOtherTurma.locked_dupla_obrigatoria) softPairPenalty += 1800;
            else if (
              discPrioTabu.hasRanking &&
              cellP?.turma_id &&
              countDiscInDay(gradePorTurma[cellP.turma_id], d, realCellPInOtherTurma.disciplina_id) > 1
            ) {
              softPairPenalty += Math.round(discPrioTabu.getWeight(realCellPInOtherTurma.disciplina_id) * 0.65);
            }
          }
          if (sameDaySelfEject) {
            for (const sc of sameDaySelfEject) {
              if (sc.cell.locked_dupla_obrigatoria) softPairPenalty += 1800;
            }
          }
          if (blockersCount === 0) continue;

          const cost = (isTabu ? 550 : 0) + visits * 45 + blockersCount * 100 + softPairPenalty + Math.random() * 28;
          candidates.push({ d, p, cellT, cellP, sameDaySelfEject, cost, cellVisitKey });
        }
      }

      if (candidates.length === 0) {
        queue.push(target);
        continue;
      }

      candidates.sort((a, b) => a.cost - b.cost);
      const { d, p, cellT, cellP, sameDaySelfEject, cellVisitKey } = candidates[0];
      visitMap.set(cellVisitKey, (visitMap.get(cellVisitKey) || 0) + 1);

      const ejected = [];
      if (sameDaySelfEject) {
        for (const sc of sameDaySelfEject) {
          const curSame = gradePorTurma[tId]?.[d]?.[sc.q];
          if (!curSame) continue;
          const sProf = curSame.professor_id;
          const sDisc = curSame.disciplina_id;
          const sCo = curSame.co_professores || null;
          const sUid = curSame.locked_dupla_obrigatoria ? curSame.dupla_obrigatoria_uid : null;
          clearSlot(gradePorTurma, gradePorProfessor, tId, sProf, d, sc.q);
          if (sUid) unpairPartnerIfMandatory(tId, sProf, d, sc.q, sUid);
          tabuMap.set(`${tId}|${sProf}|${d}|${sc.q}`, step + TABU_TENURE);
          ejected.push({ turma_id: tId, disciplina_id: sDisc, professor_id: sProf, co_professores: sCo });
        }
      }
      if (cellT) {
        const oldProf = cellT.professor_id;
        const oldDisc = cellT.disciplina_id;
        const oldCo = cellT.co_professores || null;
        const oldUid = cellT.locked_dupla_obrigatoria ? cellT.dupla_obrigatoria_uid : null;
        clearSlot(gradePorTurma, gradePorProfessor, tId, oldProf, d, p);
        if (oldUid) unpairPartnerIfMandatory(tId, oldProf, d, p, oldUid);
        tabuMap.set(`${tId}|${oldProf}|${d}|${p}`, step + TABU_TENURE);
        ejected.push({ turma_id: tId, disciplina_id: oldDisc, professor_id: oldProf, co_professores: oldCo });
      }
      if (cellP && Number(cellP.turma_id) !== Number(tId)) {
        const oldTurma = cellP.turma_id;
        const oldDisc = cellP.disciplina_id;
        const oldCell = gradePorTurma[oldTurma]?.[d]?.[p];
        if (oldCell) {
          const oldCo = oldCell.co_professores || null;
          const oldUid2 = oldCell.locked_dupla_obrigatoria ? oldCell.dupla_obrigatoria_uid : null;
          clearSlot(gradePorTurma, gradePorProfessor, oldTurma, oldCell.professor_id, d, p);
          if (oldUid2) unpairPartnerIfMandatory(oldTurma, oldCell.professor_id, d, p, oldUid2);
          tabuMap.set(`${oldTurma}|${pId}|${d}|${p}`, step + TABU_TENURE);
          ejected.push({ turma_id: oldTurma, disciplina_id: oldDisc, professor_id: oldCell.professor_id, co_professores: oldCo });
        }
      }

      setSlot(gradePorTurma, gradePorProfessor, tId, pId, d, p, dId, false, coProfs || null);
      tabuMap.set(`${tId}|${pId}|${d}|${p}`, step + TABU_TENURE);

      for (const ej of ejected) {
        const okEj = tryPlaceWithAllOperators({
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          diasList,
          periodosPorDia,
          turmaId: ej.turma_id,
          professorId: ej.professor_id,
          disciplinaId: ej.disciplina_id,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias,
          coProfessores: ej.co_professores || null,
          strictPedagogical,
        });
        if (!okEj) queue.push(ej);
      }

      if (queue.length < bestQueue.length) {
        bestQueue = queue.map(x => ({ ...x }));
        bestTurmaSnap = cloneGradeMap(gradePorTurma);
        bestProfSnap = cloneGradeMap(gradePorProfessor);
        if (bestQueue.length === 0) break;
      }
    }

    for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
    for (const [k, v] of Object.entries(bestTurmaSnap)) gradePorTurma[k] = v;

    for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
    for (const [k, v] of Object.entries(bestProfSnap)) gradePorProfessor[k] = v;

    return bestQueue;
  }

  /**
   * Realoca blocos inteiros 2h de duplas obrigatórias (mantendo 100% sua integridade geminada `locked_dupla_obrigatoria`)
   * quando o deslocamento de uma dupla inteira libera o slot exato que faltava para encaixar uma aula avulsa de 1h.
   */
  function tryRelocateMandatoryPairsForUnplaced({
    gradePorTurma,
    gradePorProfessor,
    unplacedLessons,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    strictPedagogical = true,
  }) {
    if (!Array.isArray(unplacedLessons) || unplacedLessons.length === 0) return [];
    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const remaining = [];

    for (const item of unplacedLessons) {
      if (item._motivoForcado || (Array.isArray(item.co_professores) && item.co_professores.length > 0)) {
        remaining.push(item);
        continue;
      }

      const T0 = Number(item.turma_id);
      const D0 = Number(item.disciplina_id);
      const P0 = Number(item.professor_id);

      // Tenta primeiro operadores normais caso realocação anterior já tenha aberto caminho
      if (
        tryPlaceWithAllOperators({
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          diasList,
          periodosPorDia,
          turmaId: T0,
          professorId: P0,
          disciplinaId: D0,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias,
          coProfessores: null,
          strictPedagogical,
        })
      ) {
        continue;
      }

      // Coleta duplas obrigatórias móveis que envolvem T0 ou P0
      const candidatePairs = [];
      const seenUids = new Set();

      const scanTurmaPairs = (tIdScan) => {
        const tGrade = gradePorTurma[tIdScan];
        if (!tGrade) return;
        for (const d1 of diasList) {
          const row = tGrade[d1] || {};
          for (let pS1 = 1; pS1 < periodosPorDia; pS1++) {
            const c1 = row[pS1];
            const c2 = row[pS1 + 1];
            if (!isMovableIntactMandatoryPair(c1, c2)) continue;
            if (seenUids.has(c1.dupla_obrigatoria_uid)) continue;
            seenUids.add(c1.dupla_obrigatoria_uid);
            candidatePairs.push({
              tPair: Number(tIdScan),
              d1,
              pS1,
              discPair: Number(c1.disciplina_id),
              profPair: Number(c1.professor_id),
              uid: c1.dupla_obrigatoria_uid,
            });
          }
        }
      };

      scanTurmaPairs(T0);
      for (const d1 of diasList) {
        const rowP = gradePorProfessor[P0]?.[d1] || {};
        for (let p = 1; p <= periodosPorDia; p++) {
          const cp = rowP[p];
          if (cp && cp.locked_dupla_obrigatoria && Number(cp.turma_id) !== T0) {
            scanTurmaPairs(Number(cp.turma_id));
          }
        }
      }

      let solvedThisItem = false;
      for (const cand of candidatePairs) {
        const { tPair, d1, pS1, discPair, profPair, uid } = cand;

        // Procura janelas 2h alternativas (d2, pS2..pS2+1) onde profPair está livre e permitido
        for (const d2 of diasList) {
          for (const pS2 of pairGov.orderedStarts) {
            if (pS2 + 1 > periodosPorDia) continue;
            if (d2 === d1 && pS2 === pS1) continue;
            if (isPairBlockedForProf(pairGov, pS2, preferencias, profPair, regrasGerais, tPair, d2)) continue;
            if (
              (d2 !== d1 || (pS2 !== pS1 && pS2 !== pS1 + 1)) &&
              gradePorProfessor[profPair]?.[d2]?.[pS2]
            ) {
              continue;
            }
            if (
              (d2 !== d1 || (pS2 + 1 !== pS1 && pS2 + 1 !== pS1 + 1)) &&
              gradePorProfessor[profPair]?.[d2]?.[pS2 + 1]
            ) {
              continue;
            }
            if (
              !professorPodeSemEvitarForte(dispoIdx, profPair, d2, pS2) ||
              !professorPodeSemEvitarForte(dispoIdx, profPair, d2, pS2 + 1)
            ) {
              continue;
            }
            if (d2 !== d1 && !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profPair], profPair, d2, 2)) {
              continue;
            }
            if (d2 !== d1 && countDiscInDay(gradePorTurma[tPair], d2, discPair) > 0) continue;

            const isSelfOverlap1 = d2 === d1 && (pS2 === pS1 || pS2 === pS1 + 1);
            const isSelfOverlap2 = d2 === d1 && (pS2 + 1 === pS1 || pS2 + 1 === pS1 + 1);
            const occ1 = isSelfOverlap1 ? null : gradePorTurma[tPair]?.[d2]?.[pS2];
            const occ2 = isSelfOverlap2 ? null : gradePorTurma[tPair]?.[d2]?.[pS2 + 1];
            if ((occ1 && (isCellProtected(occ1) || occ1.co_professores?.length)) ||
                (occ2 && (isCellProtected(occ2) || occ2.co_professores?.length))) {
              continue;
            }

            const snapT = cloneGradeMap(gradePorTurma);
            const snapP = cloneGradeMap(gradePorProfessor);

            clearSlot(gradePorTurma, gradePorProfessor, tPair, profPair, d1, pS1);
            clearSlot(gradePorTurma, gradePorProfessor, tPair, profPair, d1, pS1 + 1);

            const displaced = [];
            if (occ1) {
              clearSlot(gradePorTurma, gradePorProfessor, tPair, occ1.professor_id, d2, pS2);
              displaced.push({ turma_id: tPair, disciplina_id: Number(occ1.disciplina_id), professor_id: Number(occ1.professor_id) });
            }
            if (occ2) {
              clearSlot(gradePorTurma, gradePorProfessor, tPair, occ2.professor_id, d2, pS2 + 1);
              displaced.push({ turma_id: tPair, disciplina_id: Number(occ2.disciplina_id), professor_id: Number(occ2.professor_id) });
            }

            const meta = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: uid };
            setSlot(gradePorTurma, gradePorProfessor, tPair, profPair, d2, pS2, discPair, false, [], meta);
            setSlot(gradePorTurma, gradePorProfessor, tPair, profPair, d2, pS2 + 1, discPair, false, [], meta);

            let okAll =
              isTurmaDayPedagogicallyValid({
                turmaGrade: gradePorTurma[tPair],
                dia: d2,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical,
              }) &&
              (d1 === d2 ||
                isTurmaDayPedagogicallyValid({
                  turmaGrade: gradePorTurma[tPair],
                  dia: d1,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                })) &&
              areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, uniq([d1, d2]), periodosPorDia, strictPedagogical);

            if (okAll) {
              for (const ej of displaced) {
                if (
                  !tryPlaceWithAllOperators({
                    gradePorTurma,
                    gradePorProfessor,
                    dispoIdx,
                    diasList,
                    periodosPorDia,
                    turmaId: ej.turma_id,
                    professorId: ej.professor_id,
                    disciplinaId: ej.disciplina_id,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    turno,
                    preferencias,
                    coProfessores: null,
                    strictPedagogical,
                  })
                ) {
                  okAll = false;
                  break;
                }
              }
            }

            if (okAll) {
              okAll = tryPlaceWithAllOperators({
                gradePorTurma,
                gradePorProfessor,
                dispoIdx,
                diasList,
                periodosPorDia,
                turmaId: T0,
                professorId: P0,
                disciplinaId: D0,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                turno,
                preferencias,
                coProfessores: null,
                strictPedagogical,
              });
            }

            if (okAll) {
              solvedThisItem = true;
              break;
            }

            for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
            for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
            for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
            for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
          }
          if (solvedThisItem) break;
        }
        if (solvedThisItem) break;
      }

      if (!solvedThisItem) {
        remaining.push(item);
      }
    }

    return remaining;
  }

  /**
   * REPARO MICRO-CIRÚRGICO POR DUPLA INDIVIDUAL (Plano v3.0 — Degrau 2 / Micro-Cota):
   * Mantém 100% das ~207 duplas obrigatórias travadas durante a alocação principal e,
   * SOMENTE se restarem aulas avulsas sem encaixe, destrava 1 única dupla obrigatória por vez
   * na fronteira exata da Cadeia de Kempe (incluindo duplas de um 3º professor que bloqueiam o corredor!),
   * aceitando a abertura APENAS quando ela comprovadamente reduz `unplaced.length`.
   */
  function tryMicroBreakMandatoryPairsForUnplaced({
    gradePorTurma,
    gradePorProfessor,
    unplacedLessons,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    strictPedagogical = true,
    allowUnlimitedProbe = false,
    maxPairBreaks = 12,
  }) {
    if (!Array.isArray(unplacedLessons) || unplacedLessons.length === 0) return [];

    let currentUnplaced = unplacedLessons.map(u => ({ ...u }));
    const initialFolgaUsed = regrasGerais?._folgaUsadaFaseParesMap instanceof Map
      ? new Map(regrasGerais._folgaUsadaFaseParesMap)
      : new Map();

    const canUnlockForProf = (pId, tId) => {
      if (allowUnlimitedProbe) return true;
      const quota = getFolgaParesObrigatoriosProf(preferencias, pId, regrasGerais);
      const used = initialFolgaUsed.get(Number(pId)) || 0;
      if (used >= quota) return false;
      return true;
    };

    const setPairLockFlag = (cand, lockVal) => {
      const { tPair, d1, pS1, profPair, uid } = cand;
      for (const per of [pS1, pS1 + 1]) {
        const cT = gradePorTurma[tPair]?.[d1]?.[per];
        if (cT) {
          cT.locked_dupla_obrigatoria = lockVal;
          cT.dupla_obrigatoria_uid = lockVal ? uid : undefined;
        }
        const cP = gradePorProfessor[profPair]?.[d1]?.[per];
        if (cP) {
          cP.locked_dupla_obrigatoria = lockVal;
          cP.dupla_obrigatoria_uid = lockVal ? uid : undefined;
        }
      }
    };

    const tryDrainUnplaced = (list, useMicroTabu = false) => {
      let rem = [];
      for (const item of list) {
        if (item._motivoForcado || (Array.isArray(item.co_professores) && item.co_professores.length > 0)) {
          rem.push(item);
          continue;
        }
        const ok = tryPlaceWithAllOperators({
          gradePorTurma,
          gradePorProfessor,
          dispoIdx,
          diasList,
          periodosPorDia,
          turmaId: Number(item.turma_id),
          professorId: Number(item.professor_id),
          disciplinaId: Number(item.disciplina_id),
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias,
          coProfessores: null,
          strictPedagogical,
        });
        if (!ok) rem.push(item);
      }
      if (useMicroTabu && rem.length > 0 && rem.length < list.length + 1) {
        rem = runTabuEjectionRepair({
          gradePorTurma,
          gradePorProfessor,
          unplacedLessons: rem,
          dispoIdx,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias,
          maxSteps: 36,
          strictPedagogical,
        });
      }
      return rem;
    };

    const collectRankedLockedPairs = (activeUnplaced) => {
      const unpTurmas = new Set();
      const unpProfs = new Set();
      const frontierSlots = new Set();
      const hop1Turmas = new Set();
      const hop1Profs = new Set();

      for (const u of activeUnplaced) {
        if (u._motivoForcado) continue;
        const t0 = Number(u.turma_id);
        const p0 = Number(u.professor_id);
        unpTurmas.add(t0);
        unpProfs.add(p0);

        for (const d of diasList) {
          for (let p = 1; p <= periodosPorDia; p++) {
            if (!gradePorTurma[t0]?.[d]?.[p]) {
              frontierSlots.add(`${d}|${p}`);
              const occP = gradePorProfessor[p0]?.[d]?.[p];
              if (occP?.turma_id) hop1Turmas.add(Number(occP.turma_id));
            }
            if (!gradePorProfessor[p0]?.[d]?.[p] && professorPode(dispoIdx, p0, d, p)) {
              frontierSlots.add(`${d}|${p}`);
              const occT = gradePorTurma[t0]?.[d]?.[p];
              if (occT?.professor_id) hop1Profs.add(Number(occT.professor_id));
            }
          }
        }
      }

      const pairsCountByProf = new Map();
      const rawPairs = [];
      const seenUids = new Set();

      for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
        const tId = toInt(tIdStr, 0);
        if (!tId || !tGrade) continue;
        for (const d1 of diasList) {
          const row = tGrade[d1] || {};
          for (let pS1 = 1; pS1 < periodosPorDia; pS1++) {
            const c1 = row[pS1];
            const c2 = row[pS1 + 1];
            if (!isMovableIntactMandatoryPair(c1, c2)) continue;
            const uid = c1.dupla_obrigatoria_uid;
            if (seenUids.has(uid)) continue;
            const profPair = Number(c1.professor_id);
            if (!canUnlockForProf(profPair, tId)) continue;
            seenUids.add(uid);
            pairsCountByProf.set(profPair, (pairsCountByProf.get(profPair) || 0) + 1);
            rawPairs.push({
              tPair: tId,
              d1,
              pS1,
              discPair: Number(c1.disciplina_id),
              profPair,
              uid,
            });
          }
        }
      }

      const discPrioSacrifice = buildDiscGeminationPriorityIndex(regrasGerais);
      for (const cand of rawPairs) {
        let sc = 0;
        const prefTurmas = getTurmasFolgaDuplaProf(preferencias, cand.profPair, regrasGerais);
        if (prefTurmas.has(cand.tPair)) sc += 1200;
        if (unpTurmas.has(cand.tPair)) sc += 260;
        if (unpProfs.has(cand.profPair)) sc += 240;
        if (hop1Turmas.has(cand.tPair)) sc += 150;
        if (hop1Profs.has(cand.profPair)) sc += 150;
        if (frontierSlots.has(`${cand.d1}|${cand.pS1}`) || frontierSlots.has(`${cand.d1}|${cand.pS1 + 1}`)) {
          sc += 95;
        }
        sc += Math.min(8, pairsCountByProf.get(cand.profPair) || 1) * 6;
        // Protege o topo do Ranking de Disciplinas: disciplinas prioritárias ficam por último na fila de sacrifício
        if (discPrioSacrifice.hasRanking) {
          sc -= Math.round(discPrioSacrifice.getWeight(cand.discPair) * 0.45);
        }
        cand._score = sc;
      }

      rawPairs.sort((a, b) => b._score - a._score);
      return rawPairs;
    };

    // Índices rápidos uid -> par para destravar/re-travar em O(1) durante Cadeias de Kempe de Quebra Mínima
    const buildUidPairRegistry = () => {
      const reg = new Map();
      for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
        const tId = toInt(tIdStr, 0);
        if (!tId || !tGrade) continue;
        for (const d1 of diasList) {
          const row = tGrade[d1] || {};
          for (let pS1 = 1; pS1 < periodosPorDia; pS1++) {
            const c1 = row[pS1];
            const c2 = row[pS1 + 1];
            if (!isMovableIntactMandatoryPair(c1, c2)) continue;
            const uid = c1.dupla_obrigatoria_uid;
            if (!reg.has(uid)) {
              reg.set(uid, {
                tPair: tId,
                d1,
                pS1,
                discPair: Number(c1.disciplina_id),
                profPair: Number(c1.professor_id),
                uid,
              });
            }
          }
        }
      }
      return reg;
    };

    /**
     * CADEIA DE KEMPE DE QUEBRA MÍNIMA DE DUPLAS (O(1) por aula pendente):
     * Permite atravessar `locked_dupla_obrigatoria` (JAMAIS `locked` manual ou `locked_simultaneo` Polo!)
     * quando um único caminho alternante entre `T0[vazio]` e `P0[livre]` cruza 1, 2 ou 3 duplas obrigatórias simultaneamente,
     * escolhendo sempre a cadeia válida que desfaz o MENOR número possível de duplas!
     */
    const tryMinimumBreakKempeForItem = (item, uidRegistry) => {
      const T0 = Number(item.turma_id);
      const D0 = Number(item.disciplina_id);
      const P0 = Number(item.professor_id);
      const turmaGrade = gradePorTurma[T0];
      const profGrade = gradePorProfessor[P0];
      if (!turmaGrade || !profGrade) return null;

      const freeInT0 = [];
      const freeForP0 = [];
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          if (!turmaGrade?.[d]?.[p]) freeInT0.push({ d, p });
          if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, P0, d, p) && !professorEvitaForte(dispoIdx, P0, d, p)) {
            freeForP0.push({ d, p });
          }
        }
      }
      if (freeForP0.length === 0) {
        for (const d of diasList) {
          for (let p = 1; p <= periodosPorDia; p++) {
            if (!profGrade?.[d]?.[p] && professorPode(dispoIdx, P0, d, p)) freeForP0.push({ d, p });
          }
        }
      }
      if (freeInT0.length === 0 || freeForP0.length === 0) return null;

      const isSoftMovable = (cT, cP) => {
        if (!cT) return false;
        if (cT.locked || cT.locked_simultaneo || cP?.locked || cP?.locked_simultaneo) return false;
        if (cT.co_professores?.length || cP?.co_docencia) return false;
        if (
          (Array.isArray(cT.turmas_unidas) && cT.turmas_unidas.length > 1) ||
          (Array.isArray(cP?.turmas_unidas) && cP.turmas_unidas.length > 1)
        ) {
          return false;
        }
        return true;
      };

      const checkQuotaForUids = (uidsArr) => {
        if (allowUnlimitedProbe) return uidsArr.length <= maxPairBreaks - breaksUsed;
        const deltaByProf = new Map();
        for (const uid of uidsArr) {
          const info = uidRegistry.get(uid);
          if (!info) continue;
          deltaByProf.set(info.profPair, (deltaByProf.get(info.profPair) || 0) + 1);
        }
        for (const [pId, add] of deltaByProf.entries()) {
          const q = getFolgaParesObrigatoriosProf(preferencias, pId, regrasGerais);
          const u = initialFolgaUsed.get(pId) || 0;
          if (u + add > q) return false;
        }
        return true;
      };

      const traceSoftKempe = (startProf, dA, pA, dB, pB, initA2B, initB2A, visT, visP, initUids) => {
        const movesAToB = [...initA2B];
        const movesBToA = [...initB2A];
        const touchedUids = new Set(initUids);
        let currProf = Number(startProf);
        let steps = 0;

        while (steps < 40) {
          steps++;
          const cellP_A = gradePorProfessor[currProf]?.[dA]?.[pA];
          if (!cellP_A) {
            const uidsArr = Array.from(touchedUids);
            if (!checkQuotaForUids(uidsArr)) return { ok: false };
            return { ok: true, movesAToB, movesBToA, uidsArr };
          }
          const tNext = Number(cellP_A.turma_id);
          if (!tNext || !gradePorTurma[tNext] || visT.has(tNext)) return { ok: false };
          const cellT_A = gradePorTurma[tNext]?.[dA]?.[pA];
          if (!isSoftMovable(cellT_A, cellP_A) || Number(cellT_A.professor_id) !== currProf) return { ok: false };
          if (!professorPodeSemEvitarForte(dispoIdx, currProf, dB, pB)) return { ok: false };
          if (cellT_A.dupla_obrigatoria_uid && uidRegistry.has(cellT_A.dupla_obrigatoria_uid)) {
            touchedUids.add(cellT_A.dupla_obrigatoria_uid);
          }

          visT.add(tNext);
          movesAToB.push({ tId: tNext, pId: currProf, discId: Number(cellT_A.disciplina_id) });

          const cellT_B = gradePorTurma[tNext]?.[dB]?.[pB];
          if (!cellT_B) {
            const uidsArr = Array.from(touchedUids);
            if (!checkQuotaForUids(uidsArr)) return { ok: false };
            return { ok: true, movesAToB, movesBToA, uidsArr };
          }
          const pNext = Number(cellT_B.professor_id);
          const cellP_B = pNext ? gradePorProfessor[pNext]?.[dB]?.[pB] : null;
          if (!pNext || visP.has(pNext) || !isSoftMovable(cellT_B, cellP_B)) return { ok: false };
          if (!professorPodeSemEvitarForte(dispoIdx, pNext, dA, pA)) return { ok: false };
          if (cellT_B.dupla_obrigatoria_uid && uidRegistry.has(cellT_B.dupla_obrigatoria_uid)) {
            touchedUids.add(cellT_B.dupla_obrigatoria_uid);
          }

          visP.add(pNext);
          movesBToA.push({ tId: tNext, pId: pNext, discId: Number(cellT_B.disciplina_id) });
          currProf = pNext;
        }
        return { ok: false };
      };

      const testOrCommitChain = (dA, pA, dB, pB, placeAt, movesAToB, movesBToA, uidsArr, commitNow) => {
        const pairObjs = uidsArr.map(u => uidRegistry.get(u)).filter(Boolean);
        for (const po of pairObjs) setPairLockFlag(po, false);

        for (const m of movesAToB) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA);
        for (const m of movesBToA) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB);
        for (const m of movesAToB) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB, m.discId);
        for (const m of movesBToA) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA, m.discId);

        const tD = placeAt === "A" ? dA : dB;
        const tP = placeAt === "A" ? pA : pB;
        setSlot(gradePorTurma, gradePorProfessor, T0, P0, tD, tP, D0);

        const affTurmas = uniq([T0, ...movesAToB.map(m => m.tId), ...movesBToA.map(m => m.tId)]);
        const affProfs = uniq([P0, ...movesAToB.map(m => m.pId), ...movesBToA.map(m => m.pId)]);
        const affDays = dA === dB ? [dA] : [dA, dB];

        let valid = areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, affDays, periodosPorDia, strictPedagogical);
        if (valid) {
          for (const pChk of affProfs) {
            for (const dChk of affDays) {
              if (!canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pChk], pChk, dChk, 0)) {
                valid = false;
                break;
              }
            }
            if (!valid) break;
          }
        }
        if (valid) {
          for (const tChk of affTurmas) {
            for (const dChk of affDays) {
              if (
                !isTurmaDayPedagogicallyValid({
                  turmaGrade: gradePorTurma[tChk],
                  dia: dChk,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical,
                })
              ) {
                valid = false;
                break;
              }
            }
            if (!valid) break;
          }
        }

        if (valid && commitNow) {
          return true;
        }

        // Rollback exato (seja porque falhou validação ou porque só estávamos medindo custo antes de escolher a menor quebra!)
        clearSlot(gradePorTurma, gradePorProfessor, T0, P0, tD, tP);
        for (const m of movesAToB) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB);
        for (const m of movesBToA) clearSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA);
        for (const m of movesAToB) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dA, pA, m.discId);
        for (const m of movesBToA) setSlot(gradePorTurma, gradePorProfessor, m.tId, m.pId, dB, pB, m.discId);
        for (const po of pairObjs) setPairLockFlag(po, true);
        return valid;
      };

      let bestPlan = null;
      for (const sA of freeInT0) {
        for (const sB of freeForP0) {
          if (sA.d === sB.d && sA.p === sB.p) continue;

          if (professorPode(dispoIdx, P0, sA.d, sA.p)) {
            const r1 = traceSoftKempe(P0, sA.d, sA.p, sB.d, sB.p, [], [], new Set([T0]), new Set([P0]), []);
            if (r1.ok && r1.movesAToB.length > 0 && (!bestPlan || r1.uidsArr.length < bestPlan.uidsArr.length)) {
              if (r1.uidsArr.length <= 1) {
                if (testOrCommitChain(sA.d, sA.p, sB.d, sB.p, "A", r1.movesAToB, r1.movesBToA, r1.uidsArr, true)) {
                  return r1.uidsArr;
                }
              } else if (testOrCommitChain(sA.d, sA.p, sB.d, sB.p, "A", r1.movesAToB, r1.movesBToA, r1.uidsArr, false)) {
                bestPlan = { dA: sA.d, pA: sA.p, dB: sB.d, pB: sB.p, placeAt: "A", ...r1 };
              }
            }
          }

          const occB = turmaGrade?.[sB.d]?.[sB.p];
          const occBP = occB?.professor_id ? gradePorProfessor[occB.professor_id]?.[sB.d]?.[sB.p] : null;
          if (
            occB &&
            isSoftMovable(occB, occBP) &&
            Number(occB.professor_id) !== P0 &&
            professorPodeSemEvitarForte(dispoIdx, occB.professor_id, sA.d, sA.p)
          ) {
            const initUids =
              occB.dupla_obrigatoria_uid && uidRegistry.has(occB.dupla_obrigatoria_uid)
                ? [occB.dupla_obrigatoria_uid]
                : [];
            const initMove = [{ tId: T0, pId: Number(occB.professor_id), discId: Number(occB.disciplina_id) }];
            const r2 = traceSoftKempe(
              occB.professor_id,
              sA.d,
              sA.p,
              sB.d,
              sB.p,
              [],
              initMove,
              new Set([T0]),
              new Set([P0, Number(occB.professor_id)]),
              initUids
            );
            if (r2.ok && (!bestPlan || r2.uidsArr.length < bestPlan.uidsArr.length)) {
              if (r2.uidsArr.length <= 1) {
                if (testOrCommitChain(sA.d, sA.p, sB.d, sB.p, "B", r2.movesAToB, r2.movesBToA, r2.uidsArr, true)) {
                  return r2.uidsArr;
                }
              } else if (testOrCommitChain(sA.d, sA.p, sB.d, sB.p, "B", r2.movesAToB, r2.movesBToA, r2.uidsArr, false)) {
                bestPlan = { dA: sA.d, pA: sA.p, dB: sB.d, pB: sB.p, placeAt: "B", ...r2 };
              }
            }
          }
        }
      }

      if (bestPlan) {
        if (
          testOrCommitChain(
            bestPlan.dA,
            bestPlan.pA,
            bestPlan.dB,
            bestPlan.pB,
            bestPlan.placeAt,
            bestPlan.movesAToB,
            bestPlan.movesBToA,
            bestPlan.uidsArr,
            true
          )
        ) {
          return bestPlan.uidsArr;
        }
      }
      return null;
    };

    let breaksUsed = 0;
    while (
      currentUnplaced.some(u => !u._motivoForcado && !(Array.isArray(u.co_professores) && u.co_professores.length > 0)) &&
      breaksUsed < maxPairBreaks
    ) {
      let progressMade = false;
      const uidReg = buildUidPairRegistry();

      // Passada 0 (Ultra-Rápida < 1ms): Cadeia de Kempe de Quebra Mínima (atravessa 1..K duplas obrigatórias na mesma cadeia!)
      const nextAfterSoftKempe = [];
      for (const item of currentUnplaced) {
        if (item._motivoForcado || (Array.isArray(item.co_professores) && item.co_professores.length > 0)) {
          nextAfterSoftKempe.push(item);
          continue;
        }
        // Tenta primeiro sem quebrar nenhuma nova dupla
        if (
          tryPlaceWithAllOperators({
            gradePorTurma,
            gradePorProfessor,
            dispoIdx,
            diasList,
            periodosPorDia,
            turmaId: Number(item.turma_id),
            professorId: Number(item.professor_id),
            disciplinaId: Number(item.disciplina_id),
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            turno,
            preferencias,
            coProfessores: null,
            strictPedagogical,
          })
        ) {
          progressMade = true;
          continue;
        }

        if (breaksUsed < maxPairBreaks) {
          const brokenUids = tryMinimumBreakKempeForItem(item, uidReg);
          if (brokenUids) {
            for (const uid of brokenUids) {
              const info = uidReg.get(uid);
              if (info) {
                initialFolgaUsed.set(info.profPair, (initialFolgaUsed.get(info.profPair) || 0) + 1);
                uidReg.delete(uid);
                breaksUsed++;
              }
            }
            progressMade = true;
            continue;
          }
        }
        nextAfterSoftKempe.push(item);
      }

      if (progressMade) {
        currentUnplaced = nextAfterSoftKempe;
        if (currentUnplaced.length === 0) break;
        continue;
      }

      const candidates = collectRankedLockedPairs(currentUnplaced);
      if (candidates.length === 0) break;

      const maxScan = Math.min(candidates.length, 28);

      // Passada A (Zero-Clone In-Place): testa destravar 1 única dupla por vez via Cadeias de Kempe diretas!
      // Como `tryPlaceWithAllOperators` é 100% transacional (faz rollback exato quando retorna `false`),
      // não há necessidade de clonar as 600 células da grade a cada tentativa!
      for (let i = 0; i < maxScan; i++) {
        const cand = candidates[i];

        // Prioriza testar as aulas pendentes conectadas diretamente à turma ou ao professor desta dupla
        const priorityIdx = [];
        const fallbackIdx = [];
        for (let uIdx = 0; uIdx < currentUnplaced.length; uIdx++) {
          const u = currentUnplaced[uIdx];
          if (u._motivoForcado || (Array.isArray(u.co_professores) && u.co_professores.length > 0)) continue;
          if (Number(u.turma_id) === cand.tPair || Number(u.professor_id) === cand.profPair) {
            priorityIdx.push(uIdx);
          } else if (fallbackIdx.length < 2) {
            fallbackIdx.push(uIdx);
          }
        }
        const indicesToProbe = priorityIdx.length > 0 ? [...priorityIdx, ...fallbackIdx.slice(0, 1)] : fallbackIdx;
        if (indicesToProbe.length === 0) continue;

        setPairLockFlag(cand, false);

        let placedIdx = -1;
        for (const uIdx of indicesToProbe) {
          const item = currentUnplaced[uIdx];
          const ok = tryPlaceWithAllOperators({
            gradePorTurma,
            gradePorProfessor,
            dispoIdx,
            diasList,
            periodosPorDia,
            turmaId: Number(item.turma_id),
            professorId: Number(item.professor_id),
            disciplinaId: Number(item.disciplina_id),
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            turno,
            preferencias,
            coProfessores: null,
            strictPedagogical,
          });
          if (ok) {
            placedIdx = uIdx;
            break;
          }
        }

        if (placedIdx === -1 && i < 10) {
          for (const uIdx of indicesToProbe) {
            const item = currentUnplaced[uIdx];
            const snapT1 = cloneGradeMap(gradePorTurma);
            const snapP1 = cloneGradeMap(gradePorProfessor);
            const rem1 = runTabuEjectionRepair({
              gradePorTurma,
              gradePorProfessor,
              unplacedLessons: [item],
              dispoIdx,
              diasList,
              periodosPorDia,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              turno,
              preferencias,
              maxSteps: 18,
              strictPedagogical,
              allowSoftMandatoryPairEjection: false,
            });
            if (rem1.length === 0) {
              placedIdx = uIdx;
              break;
            }
            for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
            for (const [k, v] of Object.entries(snapT1)) gradePorTurma[k] = v;
            for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
            for (const [k, v] of Object.entries(snapP1)) gradePorProfessor[k] = v;
          }
        }

        if (placedIdx >= 0) {
          const nextList = currentUnplaced.filter((_, idx) => idx !== placedIdx);
          // Aproveita a abertura da dupla para drenar qualquer outra pendente que já encaixe imediatamente sem quebrar outra dupla
          currentUnplaced = tryDrainUnplaced(nextList, false);
          initialFolgaUsed.set(cand.profPair, (initialFolgaUsed.get(cand.profPair) || 0) + 1);
          breaksUsed++;
          progressMade = true;
          break;
        }

        setPairLockFlag(cand, true);
      }

      // Passada B (Busca Tabu com Penalidade Cirúrgica +1800 por Dupla Obrigatória):
      // Esgota primeiro todas as ejeções de aulas simples (custo 100) em todas as 20 turmas e só ejeta
      // exatamente a(s) dupla(s) obrigatória(s) que trancam o corredor multi-hop (custo 1900)!
      if (!progressMade && candidates.length > 0) {
        const snapT = cloneGradeMap(gradePorTurma);
        const snapP = cloneGradeMap(gradePorProfessor);
        const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);

        const countLiveLockedPairsOfProf = (profRef) => {
          const pG = gradePorProfessor[profRef];
          if (!pG) return 0;
          let intactCount = 0;
          for (const d of diasList) {
            const row = pG[d];
            if (!row) continue;
            let p = 1;
            while (p < periodosPorDia) {
              const c1 = row[p];
              const c2 = row[p + 1];
              if (
                c1 &&
                c2 &&
                Number(c1.turma_id) === Number(c2.turma_id) &&
                Number(c1.disciplina_id) === Number(c2.disciplina_id) &&
                !isPairBlockedForProf(pairGov, p, preferencias, profRef, regrasGerais, c1.turma_id, d)
              ) {
                intactCount++;
                p += 2;
              } else {
                p += 1;
              }
            }
          }
          return intactCount;
        };

        const metaPairsByProf = new Map();
        let totalMetaPairsShift = 0;
        let totalAuthorizedFolgaShift = 0;
        const seenObrigProfs = new Set();
        if (!allowUnlimitedProbe && Array.isArray(regrasGerais?._demandasNormRef)) {
          for (const dem of regrasGerais._demandasNormRef) {
            if (Array.isArray(dem.co_professores) && dem.co_professores.length > 0) continue;
            const pid = Number(dem.professor_id);
            if (getModoAulasDuplasProfessor(preferencias, pid, regrasGerais) !== "obrigatorio") continue;
            const mp = Math.floor((dem.aulas_semanais || 0) / 2);
            metaPairsByProf.set(pid, (metaPairsByProf.get(pid) || 0) + mp);
            totalMetaPairsShift += mp;
            if (!seenObrigProfs.has(pid)) {
              seenObrigProfs.add(pid);
              totalAuthorizedFolgaShift += getFolgaParesObrigatoriosProf(preferencias, pid, regrasGerais);
            }
          }
        }

        const countTotalLiveLockedPairsShift = () => {
          let totalUids = 0;
          for (const pid of seenObrigProfs) {
            totalUids += countLiveLockedPairsOfProf(pid);
          }
          return totalUids;
        };

        const canUnlockFn = (profRef, delta = 1) => {
          if (allowUnlimitedProbe) return true;
          const pid = Number(profRef);
          const quota = getFolgaParesObrigatoriosProf(preferencias, pid, regrasGerais);
          if (quota > 0) {
            const metaTot = metaPairsByProf.get(pid) || 0;
            const liveLocked = countLiveLockedPairsOfProf(pid);
            const minRequiredLocked = Math.max(0, metaTot - quota);
            if (liveLocked - delta >= minRequiredLocked) return true;
          }
          // Se o turno possui cota de folga autorizada e outro professor poupou sua folga nesta nova variação aleatória,
          // permite transferir o saldo ocioso do turno sem jamais ultrapassar o total de duplas flexibilizadas autorizadas!
          if (totalAuthorizedFolgaShift > 0 && seenObrigProfs.has(pid)) {
            const minRequiredShift = Math.max(0, totalMetaPairsShift - totalAuthorizedFolgaShift);
            return countTotalLiveLockedPairsShift() - delta >= minRequiredShift;
          }
          return false;
        };

        const prevSoftFn = regrasGerais._softUnlockMandatoryProfFn;
        regrasGerais._softUnlockMandatoryProfFn = (pid) => canUnlockFn(pid, 1);
        let nextUnp;
        try {
          nextUnp = runTabuEjectionRepair({
            gradePorTurma,
            gradePorProfessor,
            unplacedLessons: currentUnplaced,
            dispoIdx,
            diasList,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais,
            turno,
            preferencias,
            maxSteps: currentUnplaced.length <= 15 ? 260 : 200,
            strictPedagogical,
            allowSoftMandatoryPairEjection: true,
            canUnlockProfPairFn: canUnlockFn,
          });
        } finally {
          regrasGerais._softUnlockMandatoryProfFn = prevSoftFn;
        }

        if (nextUnp.length < currentUnplaced.length) {
          currentUnplaced = nextUnp;
          progressMade = true;
          if (currentUnplaced.length === 0) break;
        } else {
          for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
          for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
          for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
          for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
          break;
        }
      }

      if (!progressMade) break;
    }

    // Limpa flags `locked_dupla_obrigatoria` órfãs (metades de duplas que foram separadas)
    // para que a recomposição pós-fechamento e `polishGradePedagogica` possam re-geminá-las!
    for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !tGrade) continue;
      for (const d of diasList) {
        const row = tGrade[d] || {};
        for (let p = 1; p <= periodosPorDia; p++) {
          const c = row[p];
          if (!c || !c.locked_dupla_obrigatoria) continue;
          const sameLeft = p > 1 && row[p - 1] && Number(row[p - 1].disciplina_id) === Number(c.disciplina_id);
          const sameRight = p < periodosPorDia && row[p + 1] && Number(row[p + 1].disciplina_id) === Number(c.disciplina_id);
          if (!sameLeft && !sameRight) {
            c.locked_dupla_obrigatoria = false;
            c.dupla_obrigatoria_uid = undefined;
            if (gradePorProfessor[c.professor_id]?.[d]?.[p]) {
              gradePorProfessor[c.professor_id][d][p].locked_dupla_obrigatoria = false;
              gradePorProfessor[c.professor_id][d][p].dupla_obrigatoria_uid = undefined;
            }
          }
        }
      }
    }

    // RECOMPOSIÇÃO CIRÚRGICA PÓS-100% (Minimização via Cadeias de Kempe):
    // Quando a grade atingiu 100% (`currentUnplaced.length === 0`), percorre toda dupla obrigatória que ficou dividida
    // em 2 aulas avulsas (d1, p1) + (d2, p2) e tenta re-colá-la em (d1, p1..pAdj) realocando o vizinho via Kempe Chain estrita
    // (0 novas quebras!), reduzindo o número de exceções ao mínimo matemático irreduzível (tipicamente 1 a 3 duplas em 600 aulas)!
    if (currentUnplaced.length === 0 && Array.isArray(regrasGerais?._demandasNormRef)) {
      const pairGovRestore = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
      let restoreSeq = 1;

      for (let passR = 0; passR < 2; passR++) {
        let restoredAny = false;
        for (const dem of regrasGerais._demandasNormRef) {
          if (Array.isArray(dem.co_professores) && dem.co_professores.length > 0) continue;
          const tId = Number(dem.turma_id);
          const dId = Number(dem.disciplina_id);
          const pId = Number(dem.professor_id);
          if (getModoAulasDuplasProfessor(preferencias, pId, regrasGerais) !== "obrigatorio") continue;
          const metaPares = Math.floor((dem.aulas_semanais || 0) / 2);
          if (metaPares <= 0) continue;

          const tGrade = gradePorTurma[tId];
          if (!tGrade) continue;

          let currentPairs = 0;
          const singleDays = [];
          for (const dia of diasList) {
            const row = tGrade[dia] || {};
            const ps = [];
            for (let p = 1; p <= periodosPorDia; p++) {
              if (row[p] && Number(row[p].disciplina_id) === dId) ps.push(p);
            }
            if (ps.length === 1 && !row[ps[0]]?.locked && !row[ps[0]]?.locked_simultaneo) {
              singleDays.push({ dia, p: ps[0] });
            } else if (ps.length >= 2) {
              let k = 0;
              while (k < ps.length - 1) {
                if (ps[k + 1] === ps[k] + 1) {
                  currentPairs++;
                  k += 2;
                } else {
                  k += 1;
                }
              }
            }
          }

          while (currentPairs < metaPares && singleDays.length >= 2) {
            let mergedOne = false;
            for (let i = 0; i < singleDays.length && !mergedOne; i++) {
              for (let j = 0; j < singleDays.length && !mergedOne; j++) {
                if (i === j) continue;
                const sAnchor = singleDays[i]; // mantém (sAnchor.dia, sAnchor.p) e cola em pAdj
                const sMove = singleDays[j];   // retira (sMove.dia, sMove.p)

                const adjList = [sAnchor.p - 1, sAnchor.p + 1].filter(pAdj => {
                  if (pAdj < 1 || pAdj > periodosPorDia) return false;
                  const pStart = Math.min(sAnchor.p, pAdj);
                  return !isPairBlockedForProf(pairGovRestore, pStart, preferencias, pId, regrasGerais, tId, sAnchor.dia);
                });

                for (const pAdj of adjList) {
                  const occNeighbor = tGrade[sAnchor.dia]?.[pAdj];
                  if (!occNeighbor || isCellProtected(occNeighbor) || occNeighbor.co_professores?.length) continue;
                  if (Number(occNeighbor.disciplina_id) === dId) continue;

                  // Suporta tanto pId livre em (sAnchor.dia, pAdj) quanto pId 30/30 com aula avulsa móvel em outra turma `tOther`!
                  const occProfAtAdj = gradePorProfessor[pId]?.[sAnchor.dia]?.[pAdj] || null;
                  let displacedFromProfOtherTurma = null;
                  if (occProfAtAdj) {
                    const tOther = Number(occProfAtAdj.turma_id);
                    if (!tOther || tOther === tId) continue;
                    const cellInTOther = gradePorTurma[tOther]?.[sAnchor.dia]?.[pAdj];
                    if (!cellInTOther || isCellProtected(cellInTOther) || cellInTOther.co_professores?.length) continue;
                    displacedFromProfOtherTurma = {
                      tId: tOther,
                      dId: Number(cellInTOther.disciplina_id),
                      pId,
                    };
                  }
                  if (!professorPodeSemEvitarForte(dispoIdx, pId, sAnchor.dia, pAdj)) continue;
                  if (!displacedFromProfOtherTurma && !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pId], pId, sAnchor.dia, 1)) {
                    continue;
                  }
                  if (!canUseRecursosFisicosAt(gradePorTurma, regrasGerais, sAnchor.dia, pAdj, dId, tId, null, strictPedagogical)) {
                    continue;
                  }

                  const neighProf = Number(occNeighbor.professor_id);
                  const neighDisc = Number(occNeighbor.disciplina_id);
                  const snapT = cloneGradeMap(gradePorTurma);
                  const snapP = cloneGradeMap(gradePorProfessor);

                  clearSlot(gradePorTurma, gradePorProfessor, tId, pId, sMove.dia, sMove.p);
                  clearSlot(gradePorTurma, gradePorProfessor, tId, neighProf, sAnchor.dia, pAdj);
                  if (displacedFromProfOtherTurma) {
                    clearSlot(
                      gradePorTurma,
                      gradePorProfessor,
                      displacedFromProfOtherTurma.tId,
                      pId,
                      sAnchor.dia,
                      pAdj
                    );
                  }

                  const newUid = `dupla_rest_${restoreSeq++}`;
                  const metaLock = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: newUid };
                  setSlot(gradePorTurma, gradePorProfessor, tId, pId, sAnchor.dia, pAdj, dId, false, [], metaLock);
                  if (tGrade[sAnchor.dia]?.[sAnchor.p]) {
                    tGrade[sAnchor.dia][sAnchor.p].locked_dupla_obrigatoria = true;
                    tGrade[sAnchor.dia][sAnchor.p].dupla_obrigatoria_uid = newUid;
                  }
                  if (gradePorProfessor[pId]?.[sAnchor.dia]?.[sAnchor.p]) {
                    gradePorProfessor[pId][sAnchor.dia][sAnchor.p].locked_dupla_obrigatoria = true;
                    gradePorProfessor[pId][sAnchor.dia][sAnchor.p].dupla_obrigatoria_uid = newUid;
                  }

                  let okAnchor = isTurmaDayPedagogicallyValid({
                    turmaGrade: tGrade,
                    dia: sAnchor.dia,
                    periodosPorDia,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    strictPedagogical,
                  });

                  if (okAnchor && displacedFromProfOtherTurma) {
                    okAnchor = tryPlaceWithAllOperators({
                      gradePorTurma,
                      gradePorProfessor,
                      dispoIdx,
                      diasList,
                      periodosPorDia,
                      turmaId: displacedFromProfOtherTurma.tId,
                      professorId: pId,
                      disciplinaId: displacedFromProfOtherTurma.dId,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      turno,
                      preferencias,
                      coProfessores: null,
                      strictPedagogical,
                    });
                  }

                  if (okAnchor) {
                    okAnchor = tryPlaceWithAllOperators({
                      gradePorTurma,
                      gradePorProfessor,
                      dispoIdx,
                      diasList,
                      periodosPorDia,
                      turmaId: tId,
                      professorId: neighProf,
                      disciplinaId: neighDisc,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      turno,
                      preferencias,
                      coProfessores: null,
                      strictPedagogical,
                    });
                  }

                  if (okAnchor) {
                    currentPairs++;
                    restoredAny = true;
                    mergedOne = true;
                    const hi = Math.max(i, j);
                    const lo = Math.min(i, j);
                    singleDays.splice(hi, 1);
                    singleDays.splice(lo, 1);
                    break;
                  }

                  for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
                  for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
                  for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
                  for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
                }
              }
            }
            if (!mergedOne) break;
          }
        }
        if (!restoredAny) break;
      }
    }

    return currentUnplaced;
  }

  function inferirMotivoNaoAlocacao({
    turmaGrade,
    profGrade,
    dispoIdx,
    professorId,
    disciplinaId,
    turmaId,
    gradePorTurma,
    regrasGerais,
    periodosPorDia,
    diasList,
    motivoForcado = null,
  }) {
    if (motivoForcado) return motivoForcado;

    let livresTurma = 0;
    let livresProf = 0;
    let livresDispoPura = 0;
    let livresInterturno = 0;
    let livresSala = 0;

    for (const dia of diasList) {
      const capDiaOk = canProfRespectDailyCpfCap(dispoIdx, profGrade, professorId, dia, 1);
      for (let periodo = 1; periodo <= periodosPorDia; periodo++) {
        if (!turmaGrade?.[dia]?.[periodo]) {
          livresTurma++;
          if (!profGrade?.[dia]?.[periodo]) {
            livresProf++;
            if (professorPodeDispoPura(dispoIdx, professorId, dia, periodo)) {
              livresDispoPura++;
              if (capDiaOk && professorPode(dispoIdx, professorId, dia, periodo)) {
                livresInterturno++;
                if (canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, periodo, disciplinaId, turmaId, null, true)) {
                  livresSala++;
                }
              }
            }
          }
        }
      }
    }

    if (livresTurma === 0) return "SEM_SLOT_LIVRE_TURMA";
    if (livresProf === 0) return "COLISAO_PROFESSOR";
    if (livresDispoPura === 0) return "SEM_DISPONIBILIDADE_PROFESSOR";
    if (livresInterturno === 0) return "RESTRICAO_INTERTURNO_CPF";
    if (livresSala === 0) return "SEM_SALA_DISPONIVEL";

    // Inspeciona exatamente QUAL regra pedagógica bloqueou os slots onde turma e professor estavam livres juntos
    const rc01Max = clamp(toInt(regrasGerais?.max_aulas_mesmo_dia ?? 2, 2), 1, 6);
    const rc02Fallback = readRc02Config({ regras_gerais: regrasGerais });
    const maxDiaDisc = getMaxAulasDiaEfetivo(turmaId, disciplinaId, professorId, rc02Fallback, regrasGerais);
    const proibirSeparadas = isProibirSeparadasEfetivo(regrasGerais, turmaId, disciplinaId);
    const pairGov =
      typeof regrasGerais?._pairGov?.getPairInfo === "function"
        ? regrasGerais._pairGov
        : buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia);
    const exclMap = buildExcludentesMap(regrasGerais);
    const exclSet = exclMap ? exclMap.get(Number(disciplinaId)) : null;

    let viuMaxDia = false;
    let viuSeparadas = false;
    let viuRecreio = false;
    let viuExcludente = false;

    for (const dia of diasList) {
      if (!canProfRespectDailyCpfCap(dispoIdx, profGrade, professorId, dia, 1)) continue;
      const row = turmaGrade?.[dia] || {};
      for (let periodo = 1; periodo <= periodosPorDia; periodo++) {
        if (row[periodo] || profGrade?.[dia]?.[periodo]) continue;
        if (!professorPode(dispoIdx, professorId, dia, periodo)) continue;
        if (!canUseRecursosFisicosAt(gradePorTurma, regrasGerais, dia, periodo, disciplinaId, turmaId, null, true)) continue;

        let countExisting = 0;
        let minP = periodo;
        let maxP = periodo;
        let bateuExcl = false;

        for (let p = 1; p <= periodosPorDia; p++) {
          if (p === periodo) continue;
          const c = row[p];
          if (!c || !c.disciplina_id) continue;
          const cd = Number(c.disciplina_id);
          if (exclSet && exclSet.has(cd)) bateuExcl = true;
          if (cd === Number(disciplinaId)) {
            countExisting++;
            if (p < minP) minP = p;
            if (p > maxP) maxP = p;
          }
        }

        if (bateuExcl) {
          viuExcludente = true;
          continue;
        }
        const totalAfter = countExisting + 1;
        if (totalAfter > maxDiaDisc || totalAfter > rc01Max) {
          viuMaxDia = true;
          continue;
        }
        if (proibirSeparadas && maxP - minP + 1 !== totalAfter) {
          viuSeparadas = true;
          continue;
        }
        const hasAt = (q) => q === periodo || Number(row[q]?.disciplina_id) === Number(disciplinaId);
        for (let p = minP; p < maxP; p++) {
          if (hasAt(p) && hasAt(p + 1) && isPairBlockedForProf(pairGov, p, null, professorId, regrasGerais)) {
            viuRecreio = true;
          }
        }
      }
    }

    if (viuSeparadas) return "BLOQUEIO_AULAS_SEPARADAS_DIA";
    if (viuMaxDia) return "LIMITE_MAX_AULAS_DIA";
    if (viuRecreio) return "BLOQUEIO_DUPLA_RECREIO";
    if (viuExcludente) return "DISCIPLINA_EXCLUDENTE_DIA";
    return "OUTRO";
  }

  function validateAndCleanGrade(gradePorTurma, gradePorProfessor, demandasNorm) {
    const demandLookup = new Map();
    for (const d of demandasNorm) {
      const k = `${d.turma_id}|${d.disciplina_id}|${d.professor_id}`;
      demandLookup.set(k, (demandLookup.get(k) || 0) + d.aulas_semanais);
    }

    const allocatedCount = new Map();
    for (const [turmaIdStr, diasObj] of Object.entries(gradePorTurma)) {
      const turmaId = toInt(turmaIdStr, 0);
      for (const [diaStr, perObj] of Object.entries(diasObj)) {
        const dia = toInt(diaStr, 0);
        for (const [perStr, cell] of Object.entries(perObj)) {
          if (!cell) continue;
          const per = toInt(perStr, 0);
          const discId = toInt(cell.disciplina_id, 0);
          const profId = toInt(cell.professor_id, 0);
          const k = `${turmaId}|${discId}|${profId}`;
          const maxAllowed = demandLookup.get(k) || 0;
          const current = allocatedCount.get(k) || 0;

          if (cell.locked) {
            allocatedCount.set(k, current + 1);
            continue;
          }

          if (maxAllowed === 0 || current >= maxAllowed) {
            clearSlot(gradePorTurma, gradePorProfessor, turmaId, profId, dia, per);
          } else {
            allocatedCount.set(k, current + 1);
          }
        }
      }
    }
  }

  function polishGradePedagogica({
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    preferencias = null,
  }) {
    const prefDuplas = regrasGerais ? Boolean(regrasGerais.preferencia_aulas_duplas) : true;
    const pairGov = buildPairGovernanceIndex(regrasGerais, regrasGerais?._turno, periodosPorDia);
    const profPodePol = (pId, d, p) =>
      professorPode(dispoIdx, pId, d, p) && !professorEvitaForte(dispoIdx, pId, d, p);

    for (const [tIdStr, turmaGrade] of Object.entries(gradePorTurma)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !turmaGrade) continue;

      // 1) Compactação intra-dia: se por qualquer motivo houver 2 aulas da mesma disciplina no mesmo dia separadas,
      // tenta permutar dentro do próprio dia para colá-las como aula dupla (respeitando bloqueio de recreio/pares)
      for (const d of diasList) {
        const row = turmaGrade[d] || {};
        for (let p1 = 1; p1 <= periodosPorDia; p1++) {
          const c1 = row[p1];
          if (!c1 || isCellProtected(c1) || c1.co_professores?.length) continue;
          for (let p2 = p1 + 2; p2 <= periodosPorDia; p2++) {
            const c2 = row[p2];
            if (!c2 || isCellProtected(c2) || c2.co_professores?.length) continue;
            if (Number(c1.disciplina_id) !== Number(c2.disciplina_id)) continue;

            const targets = [
              { moveFrom: p2, swapWith: p1 + 1, pairStart: p1 },
              { moveFrom: p1, swapWith: p2 - 1, pairStart: p2 - 1 },
            ].filter(t => !isPairBlockedForProf(pairGov, t.pairStart, preferencias, c1.professor_id, regrasGerais, tId, d));

            for (const { moveFrom, swapWith } of targets) {
              const cellMove = row[moveFrom];
              const cellNeighbor = row[swapWith];
              if (!cellMove || !cellNeighbor || isCellProtected(cellMove) || isCellProtected(cellNeighbor) || cellNeighbor.co_professores?.length) continue;

              const profM = cellMove.professor_id;
              const discM = cellMove.disciplina_id;
              const profN = cellNeighbor.professor_id;
              const discN = cellNeighbor.disciplina_id;

              if (
                !gradePorProfessor[profM]?.[d]?.[swapWith] &&
                profPodePol(profM, d, swapWith) &&
                !gradePorProfessor[profN]?.[d]?.[moveFrom] &&
                profPodePol(profN, d, moveFrom)
              ) {
                clearSlot(gradePorTurma, gradePorProfessor, tId, profM, d, moveFrom);
                clearSlot(gradePorTurma, gradePorProfessor, tId, profN, d, swapWith);
                setSlot(gradePorTurma, gradePorProfessor, tId, profM, d, swapWith, discM);
                setSlot(gradePorTurma, gradePorProfessor, tId, profN, d, moveFrom, discN);

                const okIntra = isTurmaDayPedagogicallyValid({
                  turmaGrade,
                  dia: d,
                  periodosPorDia,
                  rc01MaxConsecutivas,
                  rc02Cfg,
                  regrasGerais,
                  strictPedagogical: true,
                });
                if (okIntra) {
                  break;
                }
                clearSlot(gradePorTurma, gradePorProfessor, tId, profM, d, swapWith);
                clearSlot(gradePorTurma, gradePorProfessor, tId, profN, d, moveFrom);
                setSlot(gradePorTurma, gradePorProfessor, tId, profM, d, moveFrom, discM);
                setSlot(gradePorTurma, gradePorProfessor, tId, profN, d, swapWith, discN);
              }
            }
          }
        }
      }

      // 2) Polimento de Geminação entre dias: se preferencia_aulas_duplas estiver ativa,
      // obedece estritamente à ORDEM DE PRIORIDADE DE DISCIPLINAS (1º -> 2º -> ... -> Demais) e de JANELAS (#1-#2, #4-#5...)
      if (prefDuplas) {
        const discPrioPol = buildDiscGeminationPriorityIndex(regrasGerais);
        const candidatePeriodsOrder = [];
        const periodRankMap = new Map();
        for (const ini of pairGov.orderedStarts) {
          if (pairGov.isPairBlocked(ini)) continue;
          if (!candidatePeriodsOrder.includes(ini)) candidatePeriodsOrder.push(ini);
          if (!candidatePeriodsOrder.includes(ini + 1)) candidatePeriodsOrder.push(ini + 1);
        }
        for (let p = 1; p <= periodosPorDia; p++) {
          if (!candidatePeriodsOrder.includes(p)) candidatePeriodsOrder.push(p);
        }
        candidatePeriodsOrder.forEach((p, idx) => periodRankMap.set(p, idx));

        const singleSeeds = [];
        for (const d1 of diasList) {
          for (const p1 of candidatePeriodsOrder) {
            const c1 = turmaGrade[d1]?.[p1];
            if (!c1 || isCellProtected(c1) || c1.co_professores?.length) continue;
            if (getModoAulasDuplasProfessor(preferencias, c1.professor_id, regrasGerais) === "simples") continue;
            singleSeeds.push({
              d1,
              p1,
              discWeight: discPrioPol.getWeight(c1.disciplina_id),
              discRank: discPrioPol.getRank(c1.disciplina_id),
              perOrder: periodRankMap.get(p1) ?? 99,
            });
          }
        }

        if (discPrioPol.hasRanking) {
          singleSeeds.sort(
            (a, b) =>
              b.discWeight - a.discWeight ||
              a.discRank - b.discRank ||
              a.perOrder - b.perOrder
          );
        }

        for (const seed of singleSeeds) {
          const { d1, p1 } = seed;
          const c1 = turmaGrade[d1]?.[p1];
          if (!c1 || isCellProtected(c1) || c1.co_professores?.length) continue;
          if (getModoAulasDuplasProfessor(preferencias, c1.professor_id, regrasGerais) === "simples") continue;
          if (countDiscInDay(turmaGrade, d1, c1.disciplina_id) !== 1) continue;

          const w1 = discPrioPol.getWeight(c1.disciplina_id);

          const adjCandidates = [p1 - 1, p1 + 1]
            .filter(pAdj => {
              if (pAdj < 1 || pAdj > periodosPorDia) return false;
              const pStart = Math.min(p1, pAdj);
              return !isPairBlockedForProf(pairGov, pStart, preferencias, c1.professor_id, regrasGerais, tId, d1);
            })
            .sort((a, b) => {
              const infoA = pairGov.getPairInfo(Math.min(p1, a));
              const infoB = pairGov.getPairInfo(Math.min(p1, b));
              return (infoB?.qualityWeight || 0) - (infoA?.qualityWeight || 0);
            });

          for (const pAdj of adjCandidates) {
            const cAdj = turmaGrade[d1]?.[pAdj];
            if (!cAdj || isCellProtected(cAdj) || cAdj.co_professores?.length) continue;
            if (Number(cAdj.disciplina_id) === Number(c1.disciplina_id)) continue;

            const adjInDay = countDiscInDay(turmaGrade, d1, cAdj.disciplina_id);
            if (adjInDay > 1) {
              // Preempção por Ranking de Disciplina: só permite desfazer dupla vizinha se `c1` tiver prioridade
              // estritamente superior no ranking do diretor e o docente vizinho não for `obrigatorio`!
              const wAdj = discPrioPol.getWeight(cAdj.disciplina_id);
              const modoAdj = getModoAulasDuplasProfessor(preferencias, cAdj.professor_id, regrasGerais);
              if (!discPrioPol.hasRanking || w1 <= wAdj || modoAdj === "obrigatorio") {
                continue;
              }
            }

            let paired = false;
            for (const d2 of diasList) {
              if (d2 === d1) continue;
              if (countDiscInDay(turmaGrade, d2, c1.disciplina_id) !== 1) continue;

              for (let p2 = 1; p2 <= periodosPorDia; p2++) {
                const c2 = turmaGrade[d2]?.[p2];
                if (!c2 || isCellProtected(c2) || c2.co_professores?.length) continue;
                if (Number(c2.disciplina_id) !== Number(c1.disciplina_id)) continue;

                const prof1 = c2.professor_id;
                const disc1 = c2.disciplina_id;
                const profAdj = cAdj.professor_id;
                const discAdj = cAdj.disciplina_id;

                if (
                  !gradePorProfessor[prof1]?.[d1]?.[pAdj] &&
                  profPodePol(prof1, d1, pAdj) &&
                  !gradePorProfessor[profAdj]?.[d2]?.[p2] &&
                  profPodePol(profAdj, d2, p2)
                ) {
                  clearSlot(gradePorTurma, gradePorProfessor, tId, profAdj, d1, pAdj);
                  clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, d2, p2);
                  setSlot(gradePorTurma, gradePorProfessor, tId, prof1, d1, pAdj, disc1);
                  setSlot(gradePorTurma, gradePorProfessor, tId, profAdj, d2, p2, discAdj);

                  const okD1 = isTurmaDayPedagogicallyValid({
                    turmaGrade,
                    dia: d1,
                    periodosPorDia,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    strictPedagogical: true,
                  });
                  const okD2 = isTurmaDayPedagogicallyValid({
                    turmaGrade,
                    dia: d2,
                    periodosPorDia,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    strictPedagogical: true,
                  });

                  if (okD1 && okD2) {
                    paired = true;
                    break;
                  }

                  clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, d1, pAdj);
                  clearSlot(gradePorTurma, gradePorProfessor, tId, profAdj, d2, p2);
                  setSlot(gradePorTurma, gradePorProfessor, tId, profAdj, d1, pAdj, discAdj);
                  setSlot(gradePorTurma, gradePorProfessor, tId, prof1, d2, p2, disc1);
                }
              }
              if (paired) break;
            }
            if (paired) break;
          }
        }

        // 2B) Consolidação 2×2 Inter-Dias por Ranking de Disciplinas:
        // Se uma disciplina prioritária (1º, 2º...) ainda tiver 2 aulas avulsas separadas em dias distintos (dA, pA) e (dB, pB),
        // tenta permutá-las para uma janela dupla (dPair, pS..pS+1):
        //   Passo I: ocupada por 2 aulas simples (ganho líquido +1 dupla, zero quebra!);
        //   Passo II: ocupada por 1 dupla móvel não-obrigatória de disciplina com menor prioridade no ranking do diretor!
        if (discPrioPol.hasRanking) {
          for (const prioDiscId of discPrioPol.orderedIds) {
            const wHigh = discPrioPol.getWeight(prioDiscId);
            if (wHigh <= 0) continue;

            let keepConsolidating = true;
            while (keepConsolidating) {
              keepConsolidating = false;
              const singlesHigh = [];
              for (const dCheck of diasList) {
                if (countDiscInDay(turmaGrade, dCheck, prioDiscId) !== 1) continue;
                const rowCheck = turmaGrade[dCheck] || {};
                for (let pCheck = 1; pCheck <= periodosPorDia; pCheck++) {
                  const cCheck = rowCheck[pCheck];
                  if (!cCheck || Number(cCheck.disciplina_id) !== Number(prioDiscId)) continue;
                  if (isCellProtected(cCheck) || cCheck.co_professores?.length) continue;
                  if (getModoAulasDuplasProfessor(preferencias, cCheck.professor_id, regrasGerais) === "simples") continue;
                  singlesHigh.push({ d: dCheck, p: pCheck, profId: Number(cCheck.professor_id) });
                }
              }
              if (singlesHigh.length < 2) break;

              let consolidated = false;
              // modePass 0 = permuta com 2 aulas simples; modePass 1 = preempção sobre dupla de menor prioridade
              for (let modePass = 0; modePass <= 1 && !consolidated; modePass++) {
                for (let i = 0; i < singlesHigh.length && !consolidated; i++) {
                  for (let j = i + 1; j < singlesHigh.length && !consolidated; j++) {
                    const sA = singlesHigh[i];
                    const sB = singlesHigh[j];
                    if (sA.d === sB.d || sA.profId !== sB.profId) continue;
                    const profHigh = sA.profId;

                    for (const dPair of diasList) {
                      if (consolidated) break;
                      if (dPair === sA.d || dPair === sB.d) continue;
                      if (countDiscInDay(turmaGrade, dPair, prioDiscId) > 0) continue;
                      const rowPair = turmaGrade[dPair] || {};

                      for (const pS of pairGov.orderedStarts) {
                        if (isPairBlockedForProf(pairGov, pS, preferencias, profHigh, regrasGerais, tId, dPair)) continue;
                        const c1 = rowPair[pS];
                        const c2 = rowPair[pS + 1];
                        if (!c1 || !c2 || isCellProtected(c1) || isCellProtected(c2)) continue;
                        if (c1.co_professores?.length || c2.co_professores?.length) continue;

                        const isExistingPair = Number(c1.disciplina_id) === Number(c2.disciplina_id);
                        if (modePass === 0 && isExistingPair) continue;
                        if (modePass === 1 && !isExistingPair) continue;

                        if (isExistingPair) {
                          if (Number(c1.professor_id) !== Number(c2.professor_id)) continue;
                          if (getModoAulasDuplasProfessor(preferencias, c1.professor_id, regrasGerais) === "obrigatorio") continue;
                          const wLow = discPrioPol.getWeight(c1.disciplina_id);
                          if (wLow >= wHigh) continue;
                        } else {
                          if (
                            countDiscInDay(turmaGrade, dPair, c1.disciplina_id) > 1 ||
                            countDiscInDay(turmaGrade, dPair, c2.disciplina_id) > 1
                          ) {
                            continue;
                          }
                        }

                        const profHighOk =
                          !gradePorProfessor[profHigh]?.[dPair]?.[pS] &&
                          !gradePorProfessor[profHigh]?.[dPair]?.[pS + 1] &&
                          profPodePol(profHigh, dPair, pS) &&
                          profPodePol(profHigh, dPair, pS + 1);
                        if (!profHighOk) continue;

                        const prof1 = Number(c1.professor_id);
                        const disc1 = Number(c1.disciplina_id);
                        const prof2 = Number(c2.professor_id);
                        const disc2 = Number(c2.disciplina_id);

                        const mappings = isExistingPair
                          ? [{ t1: sA, t2: sB }]
                          : [
                              { t1: sA, t2: sB },
                              { t1: sB, t2: sA },
                            ];

                        for (const { t1, t2 } of mappings) {
                          const p1Can =
                            (prof1 === profHigh || !gradePorProfessor[prof1]?.[t1.d]?.[t1.p]) &&
                            profPodePol(prof1, t1.d, t1.p);
                          const p2Can =
                            (prof2 === profHigh || !gradePorProfessor[prof2]?.[t2.d]?.[t2.p]) &&
                            profPodePol(prof2, t2.d, t2.p);
                          if (!p1Can || !p2Can) continue;

                          clearSlot(gradePorTurma, gradePorProfessor, tId, profHigh, sA.d, sA.p);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, profHigh, sB.d, sB.p);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, dPair, pS);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, prof2, dPair, pS + 1);

                          setSlot(gradePorTurma, gradePorProfessor, tId, profHigh, dPair, pS, prioDiscId);
                          setSlot(gradePorTurma, gradePorProfessor, tId, profHigh, dPair, pS + 1, prioDiscId);
                          setSlot(gradePorTurma, gradePorProfessor, tId, prof1, t1.d, t1.p, disc1);
                          setSlot(gradePorTurma, gradePorProfessor, tId, prof2, t2.d, t2.p, disc2);

                          const okPair = isTurmaDayPedagogicallyValid({
                            turmaGrade,
                            dia: dPair,
                            periodosPorDia,
                            rc01MaxConsecutivas,
                            rc02Cfg,
                            regrasGerais,
                            strictPedagogical: true,
                          });
                          const okA = isTurmaDayPedagogicallyValid({
                            turmaGrade,
                            dia: sA.d,
                            periodosPorDia,
                            rc01MaxConsecutivas,
                            rc02Cfg,
                            regrasGerais,
                            strictPedagogical: true,
                          });
                          const okB = isTurmaDayPedagogicallyValid({
                            turmaGrade,
                            dia: sB.d,
                            periodosPorDia,
                            rc01MaxConsecutivas,
                            rc02Cfg,
                            regrasGerais,
                            strictPedagogical: true,
                          });

                          if (okPair && okA && okB) {
                            consolidated = true;
                            keepConsolidating = true;
                            break;
                          }

                          clearSlot(gradePorTurma, gradePorProfessor, tId, profHigh, dPair, pS);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, profHigh, dPair, pS + 1);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, t1.d, t1.p);
                          clearSlot(gradePorTurma, gradePorProfessor, tId, prof2, t2.d, t2.p);

                          setSlot(gradePorTurma, gradePorProfessor, tId, profHigh, sA.d, sA.p, prioDiscId);
                          setSlot(gradePorTurma, gradePorProfessor, tId, profHigh, sB.d, sB.p, prioDiscId);
                          setSlot(gradePorTurma, gradePorProfessor, tId, prof1, dPair, pS, disc1);
                          setSlot(gradePorTurma, gradePorProfessor, tId, prof2, dPair, pS + 1, disc2);
                        }
                        if (consolidated) break;
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // 2C) Espaçamento Pedagógico Inter-Dias (Intervalo 48 Horas — `disciplinas_intervalo_48h`):
        // Quando uma das até 4 disciplinas prioritárias ocupa dias consecutivos (dFrom e dFrom±1),
        // tenta permutar a aula simples (1×1) ou o bloco geminado inteiro (2×2) de `dFrom` para outro dia `dTo`
        // sem quebrar duplas, sem violar regras da turma/salas e sem criar janelas adicionais nos professores.
        const int48Pol = buildIntervalo48hIndex(regrasGerais);
        if (int48Pol.hasAny) {
          const countProfDayGapsPol = (pIdChk, dChk) => {
            const rP = gradePorProfessor[pIdChk]?.[dChk];
            if (!rP) return 0;
            let minP = 999;
            let maxP = 0;
            let cnt = 0;
            for (let p = 1; p <= periodosPorDia; p++) {
              if (rP[p]) {
                cnt++;
                if (p < minP) minP = p;
                if (p > maxP) maxP = p;
              }
            }
            return cnt >= 2 && maxP > minP ? maxP - minP + 1 - cnt : 0;
          };

          for (let pass48 = 0; pass48 < 2; pass48++) {
            let curCost48 = int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList);
            if (curCost48 <= 0) break;
            let improvedPass48 = false;

            for (const d48Id of int48Pol.orderedIds) {
              for (const dFrom of diasList) {
                const cntFrom = countDiscInDay(turmaGrade, dFrom, d48Id);
                if (cntFrom <= 0 || cntFrom > 2) continue;
                const hasAdjNeighbor =
                  countDiscInDay(turmaGrade, dFrom - 1, d48Id) > 0 ||
                  countDiscInDay(turmaGrade, dFrom + 1, d48Id) > 0;
                if (!hasAdjNeighbor) continue;

                const rowFrom = turmaGrade[dFrom] || {};
                let movedFromDay = false;

                // Subpasso 2C-I: Permuta 1×1 de aula simples móvel
                if (cntFrom === 1) {
                  let p1 = 0;
                  for (let p = 1; p <= periodosPorDia; p++) {
                    if (rowFrom[p] && Number(rowFrom[p].disciplina_id) === Number(d48Id)) {
                      p1 = p;
                      break;
                    }
                  }
                  const cA = p1 ? rowFrom[p1] : null;
                  if (cA && !isCellProtected(cA) && !cA.co_professores?.length) {
                    const profA = Number(cA.professor_id);
                    for (const dTo of diasList) {
                      if (movedFromDay || dTo === dFrom) continue;
                      if (countDiscInDay(turmaGrade, dTo, d48Id) > 0) continue;
                      if (
                        countDiscInDay(turmaGrade, dTo - 1, d48Id) > 0 &&
                        countDiscInDay(turmaGrade, dTo + 1, d48Id) > 0
                      ) {
                        continue;
                      }
                      const rowTo = turmaGrade[dTo] || {};
                      for (let p2 = 1; p2 <= periodosPorDia; p2++) {
                        const cB = rowTo[p2];
                        if (!cB || isCellProtected(cB) || cB.co_professores?.length) continue;
                        const discB = Number(cB.disciplina_id);
                        const profB = Number(cB.professor_id);
                        if (discB === Number(d48Id)) continue;
                        if (countDiscInDay(turmaGrade, dTo, discB) > 1) continue;
                        if (countDiscInDay(turmaGrade, dFrom, discB) > 0) continue;

                        const canA =
                          (profA === profB || !gradePorProfessor[profA]?.[dTo]?.[p2]) &&
                          profPodePol(profA, dTo, p2) &&
                          (profA === profB || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profA], profA, dTo, 1));
                        const canB =
                          (profB === profA || !gradePorProfessor[profB]?.[dFrom]?.[p1]) &&
                          profPodePol(profB, dFrom, p1) &&
                          (profB === profA || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profB], profB, dFrom, 1));
                        if (!canA || !canB) continue;

                        const gapsBefore =
                          countProfDayGapsPol(profA, dFrom) +
                          countProfDayGapsPol(profA, dTo) +
                          (profB !== profA
                            ? countProfDayGapsPol(profB, dFrom) + countProfDayGapsPol(profB, dTo)
                            : 0);

                        clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, p1);
                        clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, p2);
                        setSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, p2, d48Id);
                        setSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, p1, discB);

                        const newCost48 = int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList);
                        const gapsAfter =
                          countProfDayGapsPol(profA, dFrom) +
                          countProfDayGapsPol(profA, dTo) +
                          (profB !== profA
                            ? countProfDayGapsPol(profB, dFrom) + countProfDayGapsPol(profB, dTo)
                            : 0);
                        const validSwap =
                          newCost48 < curCost48 &&
                          gapsAfter <= gapsBefore &&
                          isTurmaDayPedagogicallyValid({
                            turmaGrade,
                            dia: dFrom,
                            periodosPorDia,
                            rc01MaxConsecutivas,
                            rc02Cfg,
                            regrasGerais,
                            strictPedagogical: true,
                          }) &&
                          isTurmaDayPedagogicallyValid({
                            turmaGrade,
                            dia: dTo,
                            periodosPorDia,
                            rc01MaxConsecutivas,
                            rc02Cfg,
                            regrasGerais,
                            strictPedagogical: true,
                          }) &&
                          areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [dFrom, dTo], periodosPorDia, true);

                        if (validSwap) {
                          curCost48 = newCost48;
                          movedFromDay = true;
                          improvedPass48 = true;
                          break;
                        }

                        clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, p2);
                        clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, p1);
                        setSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, p1, d48Id);
                        setSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, p2, discB);
                      }
                    }
                  }
                }

                // Subpasso 2C-II: Permuta 2×2 de bloco geminado intacto (dupla <-> dupla ou dupla <-> 2 simples)
                if (cntFrom === 2 && !movedFromDay) {
                  let pS1 = 0;
                  for (let p = 1; p < periodosPorDia; p++) {
                    if (
                      rowFrom[p] &&
                      rowFrom[p + 1] &&
                      Number(rowFrom[p].disciplina_id) === Number(d48Id) &&
                      Number(rowFrom[p + 1].disciplina_id) === Number(d48Id) &&
                      Number(rowFrom[p].professor_id) === Number(rowFrom[p + 1].professor_id)
                    ) {
                      pS1 = p;
                      break;
                    }
                  }
                  if (pS1 > 0) {
                    const cA1 = rowFrom[pS1];
                    const cA2 = rowFrom[pS1 + 1];
                    const obA = isMovableIntactMandatoryPair(cA1, cA2);
                    const canMovePairA =
                      !cA1.co_professores?.length &&
                      !cA2.co_professores?.length &&
                      (obA || (!isCellProtected(cA1) && !isCellProtected(cA2)));

                    if (canMovePairA) {
                      const profA = Number(cA1.professor_id);
                      const metaA = obA
                        ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cA1.dupla_obrigatoria_uid }
                        : null;

                      for (const dTo of diasList) {
                        if (movedFromDay || dTo === dFrom) continue;
                        if (countDiscInDay(turmaGrade, dTo, d48Id) > 0) continue;
                        const rowTo = turmaGrade[dTo] || {};

                        for (const pS2 of pairGov.orderedStarts) {
                          if (pS2 + 1 > periodosPorDia) continue;
                          if (isPairBlockedForProf(pairGov, pS2, preferencias, profA, regrasGerais, tId, dTo)) continue;
                          const cB1 = rowTo[pS2];
                          const cB2 = rowTo[pS2 + 1];
                          if (!cB1 || !cB2 || cB1.co_professores?.length || cB2.co_professores?.length) continue;

                          const isPairB =
                            Number(cB1.disciplina_id) === Number(cB2.disciplina_id) &&
                            Number(cB1.professor_id) === Number(cB2.professor_id);

                          if (isPairB) {
                            const obB = isMovableIntactMandatoryPair(cB1, cB2);
                            if (!obB && (isCellProtected(cB1) || isCellProtected(cB2))) continue;
                            const discB = Number(cB1.disciplina_id);
                            const profB = Number(cB1.professor_id);
                            if (discB === Number(d48Id)) continue;
                            if (countDiscInDay(turmaGrade, dFrom, discB) > 0) continue;
                            if (isPairBlockedForProf(pairGov, pS1, preferencias, profB, regrasGerais, tId, dFrom)) continue;

                            const canATo =
                              (profA === profB ||
                                (!gradePorProfessor[profA]?.[dTo]?.[pS2] && !gradePorProfessor[profA]?.[dTo]?.[pS2 + 1])) &&
                              profPodePol(profA, dTo, pS2) &&
                              profPodePol(profA, dTo, pS2 + 1) &&
                              (profA === profB || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profA], profA, dTo, 2));
                            const canBFrom =
                              (profB === profA ||
                                (!gradePorProfessor[profB]?.[dFrom]?.[pS1] && !gradePorProfessor[profB]?.[dFrom]?.[pS1 + 1])) &&
                              profPodePol(profB, dFrom, pS1) &&
                              profPodePol(profB, dFrom, pS1 + 1) &&
                              (profB === profA || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profB], profB, dFrom, 2));
                            if (!canATo || !canBFrom) continue;

                            const metaB = obB
                              ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cB1.dupla_obrigatoria_uid }
                              : null;
                            const gapsBefore =
                              countProfDayGapsPol(profA, dFrom) +
                              countProfDayGapsPol(profA, dTo) +
                              (profB !== profA
                                ? countProfDayGapsPol(profB, dFrom) + countProfDayGapsPol(profB, dTo)
                                : 0);

                            clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1 + 1);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, pS2);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, pS2 + 1);

                            setSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2, d48Id, false, [], metaA);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2 + 1, d48Id, false, [], metaA);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, pS1, discB, false, [], metaB);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, pS1 + 1, discB, false, [], metaB);

                            const newCost48 = int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList);
                            const gapsAfter =
                              countProfDayGapsPol(profA, dFrom) +
                              countProfDayGapsPol(profA, dTo) +
                              (profB !== profA
                                ? countProfDayGapsPol(profB, dFrom) + countProfDayGapsPol(profB, dTo)
                                : 0);

                            const okSwap2 =
                              newCost48 < curCost48 &&
                              gapsAfter <= gapsBefore &&
                              isTurmaDayPedagogicallyValid({
                                turmaGrade,
                                dia: dFrom,
                                periodosPorDia,
                                rc01MaxConsecutivas,
                                rc02Cfg,
                                regrasGerais,
                                strictPedagogical: true,
                              }) &&
                              isTurmaDayPedagogicallyValid({
                                turmaGrade,
                                dia: dTo,
                                periodosPorDia,
                                rc01MaxConsecutivas,
                                rc02Cfg,
                                regrasGerais,
                                strictPedagogical: true,
                              }) &&
                              areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [dFrom, dTo], periodosPorDia, true);

                            if (okSwap2) {
                              curCost48 = newCost48;
                              movedFromDay = true;
                              improvedPass48 = true;
                              break;
                            }

                            clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2 + 1);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, pS1);
                            clearSlot(gradePorTurma, gradePorProfessor, tId, profB, dFrom, pS1 + 1);

                            setSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1, d48Id, false, [], metaA);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1 + 1, d48Id, false, [], metaA);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, pS2, discB, false, [], metaB);
                            setSlot(gradePorTurma, gradePorProfessor, tId, profB, dTo, pS2 + 1, discB, false, [], metaB);
                          } else if (!isCellProtected(cB1) && !isCellProtected(cB2)) {
                            const discS1 = Number(cB1.disciplina_id);
                            const profS1 = Number(cB1.professor_id);
                            const discS2 = Number(cB2.disciplina_id);
                            const profS2 = Number(cB2.professor_id);
                            if (profS1 === profS2 || discS1 === Number(d48Id) || discS2 === Number(d48Id)) continue;
                            if (
                              countDiscInDay(turmaGrade, dTo, discS1) > 1 ||
                              countDiscInDay(turmaGrade, dTo, discS2) > 1 ||
                              countDiscInDay(turmaGrade, dFrom, discS1) > 0 ||
                              countDiscInDay(turmaGrade, dFrom, discS2) > 0
                            ) {
                              continue;
                            }
                            if (
                              gradePorProfessor[profA]?.[dTo]?.[pS2] ||
                              gradePorProfessor[profA]?.[dTo]?.[pS2 + 1] ||
                              !profPodePol(profA, dTo, pS2) ||
                              !profPodePol(profA, dTo, pS2 + 1) ||
                              !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profA], profA, dTo, 2)
                            ) {
                              continue;
                            }

                            const uniqProfs = uniq([profA, profS1, profS2]);
                            const gapsBefore = uniqProfs.reduce(
                              (acc, px) => acc + countProfDayGapsPol(px, dFrom) + countProfDayGapsPol(px, dTo),
                              0
                            );

                            const arrs = [
                              { p1To: pS1, p2To: pS1 + 1 },
                              { p1To: pS1 + 1, p2To: pS1 },
                            ];
                            for (const { p1To, p2To } of arrs) {
                              const s1Ok =
                                !gradePorProfessor[profS1]?.[dFrom]?.[p1To] &&
                                profPodePol(profS1, dFrom, p1To) &&
                                canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profS1], profS1, dFrom, 1);
                              const s2Ok =
                                !gradePorProfessor[profS2]?.[dFrom]?.[p2To] &&
                                profPodePol(profS2, dFrom, p2To) &&
                                canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profS2], profS2, dFrom, 1);
                              if (!s1Ok || !s2Ok) continue;

                              clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1 + 1);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, dTo, pS2);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, dTo, pS2 + 1);

                              setSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2, d48Id, false, [], metaA);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2 + 1, d48Id, false, [], metaA);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profS1, dFrom, p1To, discS1);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profS2, dFrom, p2To, discS2);

                              const newCost48 = int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList);
                              const gapsAfter = uniqProfs.reduce(
                                (acc, px) => acc + countProfDayGapsPol(px, dFrom) + countProfDayGapsPol(px, dTo),
                                0
                              );
                              const okMix =
                                newCost48 < curCost48 &&
                                gapsAfter <= gapsBefore &&
                                isTurmaDayPedagogicallyValid({
                                  turmaGrade,
                                  dia: dFrom,
                                  periodosPorDia,
                                  rc01MaxConsecutivas,
                                  rc02Cfg,
                                  regrasGerais,
                                  strictPedagogical: true,
                                }) &&
                                isTurmaDayPedagogicallyValid({
                                  turmaGrade,
                                  dia: dTo,
                                  periodosPorDia,
                                  rc01MaxConsecutivas,
                                  rc02Cfg,
                                  regrasGerais,
                                  strictPedagogical: true,
                                }) &&
                                areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [dFrom, dTo], periodosPorDia, true);

                              if (okMix) {
                                curCost48 = newCost48;
                                movedFromDay = true;
                                improvedPass48 = true;
                                break;
                              }

                              clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profA, dTo, pS2 + 1);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, dFrom, p1To);
                              clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, dFrom, p2To);

                              setSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1, d48Id, false, [], metaA);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profA, dFrom, pS1 + 1, d48Id, false, [], metaA);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profS1, dTo, pS2, discS1);
                              setSlot(gradePorTurma, gradePorProfessor, tId, profS2, dTo, pS2 + 1, discS2);
                            }
                            if (movedFromDay) break;
                          }
                        }
                      }
                    }
                  }
                }
              }
            }

            if (!improvedPass48) break;
          }
        }

        // 3) Alinhamento Intra-Dia de Prioridade e Obrigatoriedade de Blocos (Ex.: deslizar #2-#3 para #1-#2, ou #5-#6 para #4-#5)
        for (let pass = 0; pass < 2; pass++) {
          for (const d of diasList) {
            const row = turmaGrade[d] || {};

            // 3A) Deslizamento em janela de 3 aulas consecutivas (pA, pA+1, pA+2) trocando apenas as pontas (pA <-> pA+2)
            for (let pA = 1; pA <= periodosPorDia - 2; pA++) {
              const infoLeft = pairGov.getPairInfo(pA);
              const infoRight = pairGov.getPairInfo(pA + 1);
              if (!infoLeft || !infoRight) continue;

              const c1 = row[pA];
              const c2 = row[pA + 1];
              const c3 = row[pA + 2];
              if (!c1 || !c2 || !c3) continue;
              if (c1.co_professores?.length || c2.co_professores?.length || c3.co_professores?.length) continue;

              const rightIsMovableOb = isMovableIntactMandatoryPair(c2, c3) && !isCellProtected(c1);
              const leftIsMovableOb = isMovableIntactMandatoryPair(c1, c2) && !isCellProtected(c3);
              const allUnprotected = !isCellProtected(c1) && !isCellProtected(c2) && !isCellProtected(c3);
              if (!allUnprotected && !rightIsMovableOb && !leftIsMovableOb) continue;

              const rightIsPair =
                (allUnprotected || rightIsMovableOb) &&
                Number(c2.disciplina_id) === Number(c3.disciplina_id) &&
                Number(c1.disciplina_id) !== Number(c2.disciplina_id);
              const leftIsPair =
                (allUnprotected || leftIsMovableOb) &&
                Number(c1.disciplina_id) === Number(c2.disciplina_id) &&
                Number(c3.disciplina_id) !== Number(c2.disciplina_id);

              // Se a dupla está em (pA+1, pA+2) mas (pA, pA+1) tem prioridade maior (ex: #1-#2 > #2-#3 ou #3-#4 -> #2-#3),
              // ou se a dupla está em (pA, pA+1) mas (pA+1, pA+2) tem prioridade maior (ex: #3-#4 -> #4-#5):
              // basta permutar pA com pA+2!
              const shouldSlideLeft =
                rightIsPair &&
                infoLeft.qualityWeight > infoRight.qualityWeight &&
                !isPairBlockedForProf(pairGov, pA, preferencias, c3.professor_id, regrasGerais, tId, d);
              const shouldSlideRight =
                leftIsPair &&
                infoRight.qualityWeight > infoLeft.qualityWeight &&
                !isPairBlockedForProf(pairGov, pA + 1, preferencias, c1.professor_id, regrasGerais, tId, d);

              if (shouldSlideLeft || shouldSlideRight) {
                const prof1 = c1.professor_id;
                const disc1 = c1.disciplina_id;
                const prof3 = c3.professor_id;
                const disc3 = c3.disciplina_id;

                if (
                  !gradePorProfessor[prof1]?.[d]?.[pA + 2] &&
                  profPodePol(prof1, d, pA + 2) &&
                  !gradePorProfessor[prof3]?.[d]?.[pA] &&
                  profPodePol(prof3, d, pA)
                ) {
                  const meta1 = leftIsMovableOb
                    ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: c1.dupla_obrigatoria_uid }
                    : null;
                  const meta3 = rightIsMovableOb
                    ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: c3.dupla_obrigatoria_uid }
                    : null;

                  clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, d, pA);
                  clearSlot(gradePorTurma, gradePorProfessor, tId, prof3, d, pA + 2);
                  setSlot(gradePorTurma, gradePorProfessor, tId, prof3, d, pA, disc3, false, [], meta3);
                  setSlot(gradePorTurma, gradePorProfessor, tId, prof1, d, pA + 2, disc1, false, [], meta1);

                  if (
                    !isTurmaDayPedagogicallyValid({
                      turmaGrade,
                      dia: d,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      strictPedagogical: true,
                    })
                  ) {
                    clearSlot(gradePorTurma, gradePorProfessor, tId, prof3, d, pA);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, prof1, d, pA + 2);
                    setSlot(gradePorTurma, gradePorProfessor, tId, prof1, d, pA, disc1, false, [], meta1);
                    setSlot(gradePorTurma, gradePorProfessor, tId, prof3, d, pA + 2, disc3, false, [], meta3);
                  }
                }
              }
            }

            // 3B) Permutação de bloco inteiro de 2 aulas: se um par prioritário/obrigatório (pHigh, pHigh+1)
            // está ocupado por 2 aulas simples diferentes, e outro par de menor prioridade (pLow, pLow+1)
            // no mesmo dia tem uma aula dupla geminada, tenta trocar os dois blocos!
            for (const pHigh of pairGov.orderedStarts) {
              const infoHigh = pairGov.getPairInfo(pHigh);
              if (!infoHigh || infoHigh.modo === "bloqueado") continue;

              const cH1 = row[pHigh];
              const cH2 = row[pHigh + 1];
              if (!cH1 || !cH2 || isCellProtected(cH1) || isCellProtected(cH2)) continue;
              if (cH1.co_professores?.length || cH2.co_professores?.length) continue;
              if (Number(cH1.disciplina_id) === Number(cH2.disciplina_id)) continue; // já é dupla!
              if (
                countDiscInDay(turmaGrade, d, cH1.disciplina_id) > 1 ||
                countDiscInDay(turmaGrade, d, cH2.disciplina_id) > 1
              ) {
                continue;
              }

              for (const pLow of [...pairGov.orderedStarts].reverse()) {
                if (Math.abs(pLow - pHigh) < 2) continue; // precisa ser bloco disjunto
                const infoLow = pairGov.getPairInfo(pLow);
                if (!infoLow) continue;
                if (infoHigh.qualityWeight <= infoLow.qualityWeight) continue;

                const cL1 = row[pLow];
                const cL2 = row[pLow + 1];
                if (!cL1 || !cL2) continue;
                const isMovableObPair = isMovableIntactMandatoryPair(cL1, cL2);
                if (!isMovableObPair && (isCellProtected(cL1) || isCellProtected(cL2))) continue;
                if (cL1.co_professores?.length || cL2.co_professores?.length) continue;
                if (Number(cL1.disciplina_id) !== Number(cL2.disciplina_id)) continue; // precisa ser dupla geminada
                if (Number(cL1.professor_id) !== Number(cL2.professor_id)) continue;

                const profD = cL1.professor_id;
                const discD = cL1.disciplina_id;
                const pairMetaD = isMovableObPair
                  ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cL1.dupla_obrigatoria_uid }
                  : null;
                if (isPairBlockedForProf(pairGov, pHigh, preferencias, profD, regrasGerais)) continue;
                const profS1 = cH1.professor_id;
                const discS1 = cH1.disciplina_id;
                const profS2 = cH2.professor_id;
                const discS2 = cH2.disciplina_id;

                const profDCanHigh =
                  !gradePorProfessor[profD]?.[d]?.[pHigh] &&
                  !gradePorProfessor[profD]?.[d]?.[pHigh + 1] &&
                  profPodePol(profD, d, pHigh) &&
                  profPodePol(profD, d, pHigh + 1);

                if (!profDCanHigh) continue;

                // Ordem direta: S1 -> pLow, S2 -> pLow+1 (ou invertida: S1 -> pLow+1, S2 -> pLow)
                const arrangements = [
                  { pForS1: pLow, pForS2: pLow + 1 },
                  { pForS1: pLow + 1, pForS2: pLow },
                ];

                let swappedBlock = false;
                for (const { pForS1, pForS2 } of arrangements) {
                  if (Number(profS1) === Number(profS2)) continue;
                  const s1Ok =
                    !gradePorProfessor[profS1]?.[d]?.[pForS1] &&
                    profPodePol(profS1, d, pForS1);
                  const s2Ok =
                    !gradePorProfessor[profS2]?.[d]?.[pForS2] &&
                    profPodePol(profS2, d, pForS2);

                  if (s1Ok && s2Ok) {
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, d, pHigh);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, d, pHigh + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pLow);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pLow + 1);

                    setSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pHigh, discD, false, [], pairMetaD);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pHigh + 1, discD, false, [], pairMetaD);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profS1, d, pForS1, discS1);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profS2, d, pForS2, discS2);

                    if (
                      isTurmaDayPedagogicallyValid({
                        turmaGrade,
                        dia: d,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais,
                        strictPedagogical: true,
                      })
                    ) {
                      swappedBlock = true;
                      break;
                    }

                    // Reverte
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pHigh);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pHigh + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, d, pForS1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, d, pForS2);

                    setSlot(gradePorTurma, gradePorProfessor, tId, profS1, d, pHigh, discS1);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profS2, d, pHigh + 1, discS2);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pLow, discD, false, [], pairMetaD);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profD, d, pLow + 1, discD, false, [], pairMetaD);
                  }
                }
                if (swappedBlock) break;
              }
            }
          }

          // 3C) Permutação Inter-Dias de Blocos de 2 Aulas: se em um dia d1 o par obrigatório/prioritário (pHigh, pHigh+1)
          // ficou com 2 aulas simples diferentes (S1, S2), e em outro dia d2 da mesma turma há uma aula dupla (D, D)
          // em um par de menor prioridade (pLow, pLow+1), troca os dois blocos de 2 aulas entre d1 e d2!
          for (const d1 of diasList) {
            const row1 = turmaGrade[d1] || {};
            for (const pHigh of pairGov.orderedStarts) {
              const infoHigh = pairGov.getPairInfo(pHigh);
              if (!infoHigh || infoHigh.modo === "bloqueado") continue;

              const cH1 = row1[pHigh];
              const cH2 = row1[pHigh + 1];
              if (!cH1 || !cH2 || isCellProtected(cH1) || isCellProtected(cH2)) continue;
              if (cH1.co_professores?.length || cH2.co_professores?.length) continue;
              if (Number(cH1.disciplina_id) === Number(cH2.disciplina_id)) continue;
              if (
                countDiscInDay(turmaGrade, d1, cH1.disciplina_id) > 1 ||
                countDiscInDay(turmaGrade, d1, cH2.disciplina_id) > 1
              ) {
                continue;
              }

              let swappedInterDay = false;
              for (const d2 of diasList) {
                if (d2 === d1) continue;
                const row2 = turmaGrade[d2] || {};

                for (const pLow of [...pairGov.orderedStarts].reverse()) {
                  const infoLow = pairGov.getPairInfo(pLow);
                  if (!infoLow) continue;
                  if (infoHigh.qualityWeight <= infoLow.qualityWeight) continue;

                  const cL1 = row2[pLow];
                  const cL2 = row2[pLow + 1];
                  if (!cL1 || !cL2) continue;
                  const isMovableObPair = isMovableIntactMandatoryPair(cL1, cL2);
                  if (!isMovableObPair && (isCellProtected(cL1) || isCellProtected(cL2))) continue;
                  if (cL1.co_professores?.length || cL2.co_professores?.length) continue;
                  if (Number(cL1.disciplina_id) !== Number(cL2.disciplina_id)) continue;
                  if (Number(cL1.professor_id) !== Number(cL2.professor_id)) continue;

                  const profD = cL1.professor_id;
                  const discD = cL1.disciplina_id;
                  const pairMetaD = isMovableObPair
                    ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cL1.dupla_obrigatoria_uid }
                    : null;
                  if (isPairBlockedForProf(pairGov, pHigh, preferencias, profD, regrasGerais)) continue;
                  const profS1 = cH1.professor_id;
                  const discS1 = cH1.disciplina_id;
                  const profS2 = cH2.professor_id;
                  const discS2 = cH2.disciplina_id;
                  if (Number(profS1) === Number(profS2)) continue;

                  if (countDiscInDay(turmaGrade, d1, discD) > 0) continue;
                  if (
                    countDiscInDay(turmaGrade, d2, discS1) > 0 ||
                    countDiscInDay(turmaGrade, d2, discS2) > 0
                  ) {
                    continue;
                  }

                  const profDCanD1 =
                    !gradePorProfessor[profD]?.[d1]?.[pHigh] &&
                    !gradePorProfessor[profD]?.[d1]?.[pHigh + 1] &&
                    profPodePol(profD, d1, pHigh) &&
                    profPodePol(profD, d1, pHigh + 1);
                  if (!profDCanD1) continue;

                  const arrangements = [
                    { pForS1: pLow, pForS2: pLow + 1 },
                    { pForS1: pLow + 1, pForS2: pLow },
                  ];

                  for (const { pForS1, pForS2 } of arrangements) {
                    const s1CanD2 =
                      !gradePorProfessor[profS1]?.[d2]?.[pForS1] &&
                      profPodePol(profS1, d2, pForS1);
                    const s2CanD2 =
                      !gradePorProfessor[profS2]?.[d2]?.[pForS2] &&
                      profPodePol(profS2, d2, pForS2);

                    if (s1CanD2 && s2CanD2) {
                      const cost48Pre3C = int48Pol.hasAny
                        ? int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList)
                        : 0;
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, d1, pHigh);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, d1, pHigh + 1);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d2, pLow);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d2, pLow + 1);

                      setSlot(gradePorTurma, gradePorProfessor, tId, profD, d1, pHigh, discD, false, [], pairMetaD);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profD, d1, pHigh + 1, discD, false, [], pairMetaD);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profS1, d2, pForS1, discS1);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profS2, d2, pForS2, discS2);

                      const cost48Post3C = int48Pol.hasAny
                        ? int48Pol.computeTurma48hAdjacencyCost(turmaGrade, diasList)
                        : 0;
                      const okD1 =
                        cost48Post3C <= cost48Pre3C &&
                        isTurmaDayPedagogicallyValid({
                          turmaGrade,
                          dia: d1,
                          periodosPorDia,
                          rc01MaxConsecutivas,
                          rc02Cfg,
                          regrasGerais,
                          strictPedagogical: true,
                        });
                      const okD2 = isTurmaDayPedagogicallyValid({
                        turmaGrade,
                        dia: d2,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais,
                        strictPedagogical: true,
                      });

                      if (okD1 && okD2) {
                        swappedInterDay = true;
                        break;
                      }

                      // Reverte
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d1, pHigh);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profD, d1, pHigh + 1);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profS1, d2, pForS1);
                      clearSlot(gradePorTurma, gradePorProfessor, tId, profS2, d2, pForS2);

                      setSlot(gradePorTurma, gradePorProfessor, tId, profS1, d1, pHigh, discS1);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profS2, d1, pHigh + 1, discS2);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profD, d2, pLow, discD, false, [], pairMetaD);
                      setSlot(gradePorTurma, gradePorProfessor, tId, profD, d2, pLow + 1, discD, false, [], pairMetaD);
                    }
                  }
                  if (swappedInterDay) break;
                }
                if (swappedInterDay) break;
              }
            }
          }

          // 3D) Promoção de Janela Nobre entre Duas Duplas (Ranking de Disciplinas):
          // Se uma disciplina mais prioritária (ex.: 1º Português) ficou geminada em janela inferior (#5-#6)
          // e uma menos prioritária ficou na janela nobre (#1-#2) do mesmo dia, permuta os dois blocos 2h!
          if (discPrioPol.hasRanking) {
            for (const d of diasList) {
              const row = turmaGrade[d] || {};
              for (const pHigh of pairGov.orderedStarts) {
                const infoHigh = pairGov.getPairInfo(pHigh);
                if (!infoHigh || infoHigh.modo === "bloqueado") continue;
                const cH1 = row[pHigh];
                const cH2 = row[pHigh + 1];
                if (!cH1 || !cH2) continue;
                if (cH1.co_professores?.length || cH2.co_professores?.length) continue;
                if (Number(cH1.disciplina_id) !== Number(cH2.disciplina_id)) continue;
                if (Number(cH1.professor_id) !== Number(cH2.professor_id)) continue;
                const obH = isMovableIntactMandatoryPair(cH1, cH2);
                if (!obH && (isCellProtected(cH1) || isCellProtected(cH2))) continue;

                const wInHighWindow = discPrioPol.getWeight(cH1.disciplina_id);

                for (const pLow of [...pairGov.orderedStarts].reverse()) {
                  if (Math.abs(pLow - pHigh) < 2) continue;
                  const infoLow = pairGov.getPairInfo(pLow);
                  if (!infoLow || infoLow.modo === "bloqueado") continue;
                  if (infoHigh.qualityWeight <= infoLow.qualityWeight) continue;

                  const cL1 = row[pLow];
                  const cL2 = row[pLow + 1];
                  if (!cL1 || !cL2) continue;
                  if (cL1.co_professores?.length || cL2.co_professores?.length) continue;
                  if (Number(cL1.disciplina_id) !== Number(cL2.disciplina_id)) continue;
                  if (Number(cL1.professor_id) !== Number(cL2.professor_id)) continue;
                  const obL = isMovableIntactMandatoryPair(cL1, cL2);
                  if (!obL && (isCellProtected(cL1) || isCellProtected(cL2))) continue;

                  const wInLowWindow = discPrioPol.getWeight(cL1.disciplina_id);
                  if (wInLowWindow <= wInHighWindow) continue;

                  const profA = cH1.professor_id;
                  const discA = cH1.disciplina_id;
                  const metaA = obH ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cH1.dupla_obrigatoria_uid } : null;

                  const profB = cL1.professor_id;
                  const discB = cL1.disciplina_id;
                  const metaB = obL ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cL1.dupla_obrigatoria_uid } : null;
                  if (Number(profA) === Number(profB)) continue;

                  if (
                    isPairBlockedForProf(pairGov, pLow, preferencias, profA, regrasGerais, tId, d) ||
                    isPairBlockedForProf(pairGov, pHigh, preferencias, profB, regrasGerais, tId, d)
                  ) {
                    continue;
                  }

                  const canMoveAToLow =
                    !gradePorProfessor[profA]?.[d]?.[pLow] &&
                    !gradePorProfessor[profA]?.[d]?.[pLow + 1] &&
                    profPodePol(profA, d, pLow) &&
                    profPodePol(profA, d, pLow + 1);
                  const canMoveBToHigh =
                    !gradePorProfessor[profB]?.[d]?.[pHigh] &&
                    !gradePorProfessor[profB]?.[d]?.[pHigh + 1] &&
                    profPodePol(profB, d, pHigh) &&
                    profPodePol(profB, d, pHigh + 1);

                  if (canMoveAToLow && canMoveBToHigh) {
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pHigh);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pHigh + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pLow);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pLow + 1);

                    setSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pHigh, discB, false, [], metaB);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pHigh + 1, discB, false, [], metaB);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pLow, discA, false, [], metaA);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pLow + 1, discA, false, [], metaA);

                    if (
                      isTurmaDayPedagogicallyValid({
                        turmaGrade,
                        dia: d,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais,
                        strictPedagogical: true,
                      })
                    ) {
                      break;
                    }

                    clearSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pHigh);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pHigh + 1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pLow);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pLow + 1);

                    setSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pHigh, discA, false, [], metaA);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profA, d, pHigh + 1, discA, false, [], metaA);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pLow, discB, false, [], metaB);
                    setSlot(gradePorTurma, gradePorProfessor, tId, profB, d, pLow + 1, discB, false, [], metaB);
                  }
                }
              }
            }
          }
        }
      }
    }

    // 4) Cadeias de Kempe Multi-Turmas Inter-Dias (1h e Blocos 2h) para Espaçamento 48 Horas em Docentes de Carga Máxima (30/30):
    // Permuta componentes conexos (d1, per) <-> (d2, per) através de múltiplas turmas sem alterar cargas, sem quebrar duplas
    // e sem criar janelas docentes, destravando o espaçamento de 48h mesmo quando os professores não possuem nenhum horário vago.
    const int48Global = buildIntervalo48hIndex(regrasGerais);
    if (int48Global.hasAny) {
      const countTurmaDayPairsKempe = (tG, day) => {
        const r = tG?.[day];
        if (!r) return 0;
        let pairs = 0;
        let p = 1;
        while (p < periodosPorDia) {
          if (r[p] && r[p + 1] && Number(r[p].disciplina_id) === Number(r[p + 1].disciplina_id)) {
            pairs++;
            p += 2;
          } else {
            p += 1;
          }
        }
        return pairs;
      };

      const countProfDayGapsKempe = (pIdChk, dChk) => {
        const rP = gradePorProfessor[pIdChk]?.[dChk];
        if (!rP) return 0;
        let minP = 999;
        let maxP = 0;
        let cnt = 0;
        for (let p = 1; p <= periodosPorDia; p++) {
          if (rP[p]) {
            cnt++;
            if (p < minP) minP = p;
            if (p > maxP) maxP = p;
          }
        }
        return cnt >= 2 && maxP > minP ? maxP - minP + 1 - cnt : 0;
      };

      const tryKempeComponentSwap48h = (seedTurmaId, d1, d2, periodsArr) => {
        if (d1 === d2 || !periodsArr || periodsArr.length === 0) return false;
        const visitedTurmas = new Set([Number(seedTurmaId)]);
        const queueT = [Number(seedTurmaId)];
        const visitedProfs = new Set();

        while (queueT.length > 0) {
          const tCur = queueT.shift();
          const tG = gradePorTurma[tCur];
          if (!tG) return false;

          for (const day of [d1, d2]) {
            const otherDay = day === d1 ? d2 : d1;
            const row = tG[day] || {};
            for (const per of periodsArr) {
              const c = row[per];
              if (!c) continue;
              if (c.locked || c.locked_simultaneo || c.co_professores?.length || c.permitir_turmas_unidas) {
                return false;
              }
              if (c.locked_dupla_obrigatoria) {
                if (periodsArr.length !== 2) return false;
                const cP0 = row[periodsArr[0]];
                const cP1 = row[periodsArr[1]];
                if (
                  !cP0 ||
                  !cP1 ||
                  cP0.dupla_obrigatoria_uid !== c.dupla_obrigatoria_uid ||
                  cP1.dupla_obrigatoria_uid !== c.dupla_obrigatoria_uid ||
                  isPairBlockedForProf(pairGov, periodsArr[0], preferencias, c.professor_id, regrasGerais, tCur, otherDay)
                ) {
                  return false;
                }
              }
              const pCur = Number(c.professor_id);
              if (!profPodePol(pCur, otherDay, per)) return false;
              visitedProfs.add(pCur);

              const otherProfCell = gradePorProfessor[pCur]?.[otherDay]?.[per];
              if (otherProfCell && otherProfCell.turma_id) {
                const tNext = Number(otherProfCell.turma_id);
                if (!visitedTurmas.has(tNext)) {
                  if (visitedTurmas.size >= 14) return false;
                  visitedTurmas.add(tNext);
                  queueT.push(tNext);
                }
              }
            }
          }
        }

        let cost48Before = 0;
        let pairsBefore = 0;
        let gapsBefore = 0;
        for (const tCur of visitedTurmas) {
          const tG = gradePorTurma[tCur];
          cost48Before += int48Global.computeTurma48hAdjacencyCost(tG, diasList);
          pairsBefore += countTurmaDayPairsKempe(tG, d1) + countTurmaDayPairsKempe(tG, d2);
        }
        for (const pCur of visitedProfs) {
          gapsBefore += countProfDayGapsKempe(pCur, d1) + countProfDayGapsKempe(pCur, d2);
        }

        const backup = [];
        for (const tCur of visitedTurmas) {
          const tG = gradePorTurma[tCur];
          for (const day of [d1, d2]) {
            const row = tG?.[day] || {};
            for (const per of periodsArr) {
              const c = row[per];
              if (!c) continue;
              backup.push({
                tCur,
                day,
                otherDay: day === d1 ? d2 : d1,
                per,
                profId: Number(c.professor_id),
                discId: Number(c.disciplina_id),
                meta: c.locked_dupla_obrigatoria
                  ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: c.dupla_obrigatoria_uid }
                  : null,
              });
            }
          }
        }
        if (backup.length === 0) return false;

        for (const b of backup) {
          clearSlot(gradePorTurma, gradePorProfessor, b.tCur, b.profId, b.day, b.per);
        }
        for (const b of backup) {
          setSlot(gradePorTurma, gradePorProfessor, b.tCur, b.profId, b.otherDay, b.per, b.discId, false, [], b.meta);
        }

        let ok = areRecursosFisicosValidInDays(gradePorTurma, regrasGerais, [d1, d2], periodosPorDia, true);
        if (ok) {
          for (const pCur of visitedProfs) {
            if (
              !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pCur], pCur, d1, 0) ||
              !canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[pCur], pCur, d2, 0)
            ) {
              ok = false;
              break;
            }
          }
        }
        if (ok) {
          for (const tCur of visitedTurmas) {
            const tG = gradePorTurma[tCur];
            if (
              !isTurmaDayPedagogicallyValid({
                turmaGrade: tG,
                dia: d1,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical: true,
              }) ||
              !isTurmaDayPedagogicallyValid({
                turmaGrade: tG,
                dia: d2,
                periodosPorDia,
                rc01MaxConsecutivas,
                rc02Cfg,
                regrasGerais,
                strictPedagogical: true,
              })
            ) {
              ok = false;
              break;
            }
          }
        }

        if (ok) {
          let cost48After = 0;
          let pairsAfter = 0;
          let gapsAfter = 0;
          for (const tCur of visitedTurmas) {
            const tG = gradePorTurma[tCur];
            cost48After += int48Global.computeTurma48hAdjacencyCost(tG, diasList);
            pairsAfter += countTurmaDayPairsKempe(tG, d1) + countTurmaDayPairsKempe(tG, d2);
          }
          for (const pCur of visitedProfs) {
            gapsAfter += countProfDayGapsKempe(pCur, d1) + countProfDayGapsKempe(pCur, d2);
          }
          if (cost48After < cost48Before && pairsAfter >= pairsBefore && gapsAfter <= gapsBefore) {
            return true;
          }
        }

        for (const b of backup) {
          clearSlot(gradePorTurma, gradePorProfessor, b.tCur, b.profId, b.otherDay, b.per);
        }
        for (const b of backup) {
          setSlot(gradePorTurma, gradePorProfessor, b.tCur, b.profId, b.day, b.per, b.discId, false, [], b.meta);
        }
        return false;
      };

      const allTurmaIds48 = Object.keys(gradePorTurma)
        .map((k) => toInt(k, 0))
        .filter((n) => n > 0);

      for (let gPass = 0; gPass < 3; gPass++) {
        let anyGlobal48Improved = false;
        for (const d48Id of int48Global.orderedIds) {
          for (const tSeed of allTurmaIds48) {
            const tG = gradePorTurma[tSeed];
            if (!tG) continue;
            for (const dFrom of diasList) {
              const cntFrom = countDiscInDay(tG, dFrom, d48Id);
              if (cntFrom <= 0 || cntFrom > 2) continue;
              if (
                countDiscInDay(tG, dFrom - 1, d48Id) === 0 &&
                countDiscInDay(tG, dFrom + 1, d48Id) === 0
              ) {
                continue;
              }

              const rowFrom = tG[dFrom] || {};
              let periodsToMove = null;
              if (cntFrom === 1) {
                for (let p = 1; p <= periodosPorDia; p++) {
                  if (rowFrom[p] && Number(rowFrom[p].disciplina_id) === Number(d48Id)) {
                    periodsToMove = [p];
                    break;
                  }
                }
              } else if (cntFrom === 2) {
                for (let p = 1; p < periodosPorDia; p++) {
                  if (
                    rowFrom[p] &&
                    rowFrom[p + 1] &&
                    Number(rowFrom[p].disciplina_id) === Number(d48Id) &&
                    Number(rowFrom[p + 1].disciplina_id) === Number(d48Id)
                  ) {
                    periodsToMove = [p, p + 1];
                    break;
                  }
                }
              }
              if (!periodsToMove) continue;

              for (const dTo of diasList) {
                if (dTo === dFrom) continue;
                if (countDiscInDay(tG, dTo, d48Id) > 0) continue;
                if (tryKempeComponentSwap48h(tSeed, dFrom, dTo, periodsToMove)) {
                  anyGlobal48Improved = true;
                  break;
                }
              }
            }
          }
        }
        if (!anyGlobal48Improved) break;
      }
    }
  }

  function sanitizePedagogicalViolations({
    gradePorTurma,
    gradePorProfessor,
    dispoIdx,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais,
    turno,
    preferencias,
    unplaced,
  }) {
    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const evicted = [];

    for (const [tIdStr, turmaGrade] of Object.entries(gradePorTurma)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !turmaGrade) continue;

      for (const d of diasList) {
        const row = turmaGrade[d] || {};
        const byDisc = new Map();

        for (let p = 1; p <= periodosPorDia; p++) {
          const cell = row[p];
          if (!cell || !cell.disciplina_id) continue;
          // HIERARQUIA SOBERANA & POLOS SIMULTÂNEOS: Aulas fixadas manualmente (cell.locked) ou em Polo (cell.locked_simultaneo)
          // JAMAIS são removidas individualmente; apenas aulas móveis avulsas sofrem realocação
          if (!isCellProtected(cell) && !professorPode(dispoIdx, cell.professor_id, d, p)) {
            clearSlot(gradePorTurma, gradePorProfessor, tId, cell.professor_id, d, p);
            evicted.push({
              turma_id: tId,
              disciplina_id: Number(cell.disciplina_id),
              professor_id: cell.professor_id,
              co_professores: cell.co_professores || null,
            });
            continue;
          }
          const dId = Number(cell.disciplina_id);
          if (!byDisc.has(dId)) byDisc.set(dId, []);
          byDisc.get(dId).push({ p, cell });
        }

        // 0) Se houver par de disciplinas excludentes no mesmo dia (e pelo menos uma não estiver travada/simultânea), realoca a avulsa
        const exclMap = buildExcludentesMap(regrasGerais);
        if (exclMap && exclMap.size > 0) {
          const presentDiscs = Array.from(byDisc.keys());
          for (let i = 0; i < presentDiscs.length; i++) {
            const dA = presentDiscs[i];
            const setA = exclMap.get(dA);
            if (!setA) continue;
            for (let j = i + 1; j < presentDiscs.length; j++) {
              const dB = presentDiscs[j];
              if (!setA.has(dB)) continue;
              const listB = byDisc.get(dB) || [];
              const listA = byDisc.get(dA) || [];
              const targetList = listB.some(x => !isCellProtected(x.cell))
                ? listB
                : listA.some(x => !isCellProtected(x.cell))
                ? listA
                : null;
              const targetDisc = targetList === listB ? dB : dA;
              if (targetList) {
                for (let k = targetList.length - 1; k >= 0; k--) {
                  if (!isCellProtected(targetList[k].cell)) {
                    const [rem] = targetList.splice(k, 1);
                    clearSlot(gradePorTurma, gradePorProfessor, tId, rem.cell.professor_id, d, rem.p);
                    evicted.push({
                      turma_id: tId,
                      disciplina_id: targetDisc,
                      professor_id: rem.cell.professor_id,
                      co_professores: rem.cell.co_professores || null,
                    });
                  }
                }
              }
            }
          }
        }

        for (const [dId, list] of byDisc.entries()) {
          if (list.length <= 1) continue;
          const profIdList = list[0]?.cell?.professor_id || 0;
          const maxDia = Math.min(getMaxAulasDiaEfetivo(tId, dId, profIdList, rc02Cfg, regrasGerais), rc01MaxConsecutivas);

          // 1) Se exceder o máximo diário (ex: 3 aulas no mesmo dia ou >1 para Aula Simples), remove apenas as excedentes não-protegidas
          while (list.length > maxDia) {
            const idx = list.findLastIndex(x => !isCellProtected(x.cell));
            if (idx === -1) break;
            const [rem] = list.splice(idx, 1);
            clearSlot(gradePorTurma, gradePorProfessor, tId, rem.cell.professor_id, d, rem.p);
            evicted.push({
              turma_id: tId,
              disciplina_id: dId,
              professor_id: rem.cell.professor_id,
              co_professores: rem.cell.co_professores || null,
            });
          }

          // 2) Se restarem 2+ aulas separadas no mesmo dia OU em um par bloqueado (ex.: #3-#4 cortando o recreio sem autorização p/ o professor),
          // remove a última não-protegida para realocar (nunca quebrando Polo `locked_simultaneo` ou dupla obrigatória autorizada)
          if (list.length >= 2) {
            const minP = list[0].p;
            const maxP = list[list.length - 1].p;
            const proibirSeparadasDisc = isProibirSeparadasEfetivo(regrasGerais, tId, dId);
            const isSeparated = proibirSeparadasDisc && maxP - minP + 1 !== list.length;
            let crossesBlockedPair = false;
            for (let idxAdj = 0; idxAdj < list.length - 1; idxAdj++) {
              if (
                list[idxAdj + 1].p === list[idxAdj].p + 1 &&
                isPairBlockedForProf(pairGov, list[idxAdj].p, preferencias, profIdList, regrasGerais, tId, d)
              ) {
                crossesBlockedPair = true;
                break;
              }
            }

            if (isSeparated || crossesBlockedPair) {
              const idx = list.findLastIndex(x => !isCellProtected(x.cell));
              if (idx !== -1) {
                const [rem] = list.splice(idx, 1);
                clearSlot(gradePorTurma, gradePorProfessor, tId, rem.cell.professor_id, d, rem.p);
                evicted.push({
                  turma_id: tId,
                  disciplina_id: dId,
                  professor_id: rem.cell.professor_id,
                  co_professores: rem.cell.co_professores || null,
                });
              }
            }
          }
        }
      }
    }

    // 3) Capacidade física estrita de Salas/Quadras/Laboratórios (preservando soberania de cell.locked e integridade de Polos)
    const recIdx = buildRecursosFisicosIndex(regrasGerais);
    if (recIdx?.hardList?.length > 0) {
      for (const rec of recIdx.hardList) {
        for (const d of diasList) {
          for (let p = 1; p <= periodosPorDia; p++) {
            while (countRecursoUsageAt(gradePorTurma, rec, d, p, 0, null) > rec.capacidade) {
              let candidateToEvict = null;
              for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
                const cell = tGrade?.[d]?.[p];
                if (!cell || isCellProtected(cell) || !rec.discSet.has(toInt(cell.disciplina_id, 0))) continue;
                candidateToEvict = { tId: toInt(tIdStr, 0), cell };
                break;
              }
              if (!candidateToEvict) break; // Todas as ocupações são travas manuais ou Polos já validados
              const { tId: evTId, cell: evCell } = candidateToEvict;
              clearSlot(gradePorTurma, gradePorProfessor, evTId, evCell.professor_id, d, p);
              evicted.push({
                turma_id: evTId,
                disciplina_id: Number(evCell.disciplina_id),
                professor_id: evCell.professor_id,
                co_professores: evCell.co_professores || null,
              });
            }
          }
        }
      }
    }

    for (const ev of evicted) {
      const ok = tryPlaceWithAllOperators({
        gradePorTurma,
        gradePorProfessor,
        dispoIdx,
        diasList,
        periodosPorDia,
        turmaId: ev.turma_id,
        professorId: ev.professor_id,
        disciplinaId: ev.disciplina_id,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias,
        coProfessores: ev.co_professores,
        strictPedagogical: true,
      });
      if (!ok) {
        unplaced.push(ev);
      }
    }

    if (evicted.length > 0) {
      polishGradePedagogica({
        gradePorTurma,
        gradePorProfessor,
        dispoIdx,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        preferencias,
      });
    }
  }

  function evaluateGradePedagogicalQuality(
    gradePorTurma,
    diasList,
    periodosPorDia,
    rc01MaxConsecutivas,
    rc02Cfg,
    regrasGerais = null,
    turno = "matutino",
    dispoIdx = null,
    blocosSimultaneos = [],
    gradePorProfessor = null
  ) {
    let violacoesSeparadasMesmoDia = 0;
    let aulasSeparadasMesmoDiaFisicas = 0;
    let violacoesMaxDia = 0;
    let violacoesParesBloqueados = 0;
    let duplasRecreioAutorizadas = 0;
    let duplasFisicasNoRecreio = 0;
    let violacoesIndisponibilidade = 0;
    let violacoesInterturno = 0;
    let violacoesCapacidadeSalas = 0;
    let violacoesBlocosSimultaneos = 0;
    let violacoesDisciplinasExcludentes = 0;
    let superAulasAlocadas = 0;
    let paresGeminados = 0;
    let scorePrioridadePares = 0;
    let scorePrioridadeDisciplinasGeminadas = 0;
    let duplasPrioridadeDisciplinasMeta = 0;
    let duplasPrioridadeDisciplinasAtendidas = 0;
    let intervalo48hParesDiasMeta = 0;
    let intervalo48hParesDiasAtendidos = 0;
    let intervalo48hAdjacencias = 0;
    let scoreIntervalo48h = 0;
    let paresObrigatoriosMeta = 0;
    let paresObrigatoriosAtendidos = 0;
    let paresObrigatoriosIsentosManual = 0;
    let duplasObrigatoriasProfMeta = 0;
    let duplasObrigatoriasProfAtendidas = 0;
    let duplasObrigatoriasProfFaltantes = 0;

    const pairGov = buildPairGovernanceIndex(regrasGerais, turno, periodosPorDia);
    const discPrioEval = buildDiscGeminationPriorityIndex(regrasGerais);
    const int48Eval = buildIntervalo48hIndex(regrasGerais);
    const exclMap = buildExcludentesMap(regrasGerais);
    const recIdx = buildRecursosFisicosIndex(regrasGerais);
    const mandatoryStarts = pairGov.orderedStarts.filter(p => pairGov.isPairMandatory(p));
    const turmaEntries = Object.entries(gradePorTurma || {}).filter(([, g]) => Boolean(g));
    const divergenciasParesObrigatorios = [];
    const divergenciasBlocosSimultaneos = [];

    for (const [tIdStr, turmaGrade] of turmaEntries) {
      const tId = toInt(tIdStr, 0);
      for (const d of diasList) {
        const row = turmaGrade[d] || {};
        const byDisc = new Map();

        for (const pOb of mandatoryStarts) {
          const cOb1 = row[pOb];
          const cOb2 = row[pOb + 1];
          const isGeminatedOb =
            cOb1 &&
            cOb2 &&
            cOb1.disciplina_id &&
            Number(cOb1.disciplina_id) === Number(cOb2.disciplina_id);

          if (isGeminatedOb) {
            paresObrigatoriosMeta++;
            paresObrigatoriosAtendidos++;
          } else if (cOb1?.locked || cOb2?.locked) {
            // Hierarquia Soberana: marcação manual prevalece sobre par obrigatório sem gerar pendência
            paresObrigatoriosIsentosManual++;
          } else {
            paresObrigatoriosMeta++;
            divergenciasParesObrigatorios.push({
              turma_id: tId,
              dia: Number(d),
              inicio: pOb,
              fim: pOb + 1,
              disc_inicio: cOb1?.disciplina_id ? Number(cOb1.disciplina_id) : null,
              prof_inicio: cOb1?.professor_id ? Number(cOb1.professor_id) : null,
              disc_fim: cOb2?.disciplina_id ? Number(cOb2.disciplina_id) : null,
              prof_fim: cOb2?.professor_id ? Number(cOb2.professor_id) : null,
            });
          }
        }

        for (let p = 1; p <= periodosPorDia; p++) {
          const cell = row[p];
          if (!cell || !cell.disciplina_id) continue;
          const dId = Number(cell.disciplina_id);

          if (cell.bloco_simultaneo_id || cell.permitir_turmas_unidas) {
            superAulasAlocadas++;
          }

          if (!cell.locked && dispoIdx) {
            if (!professorPode(dispoIdx, cell.professor_id, d, p)) {
              violacoesIndisponibilidade++;
              if (professorBloqueadoPorInterturno(dispoIdx, cell.professor_id, d, p)) {
                violacoesInterturno++;
              }
            }
          }

          if (p < periodosPorDia) {
            const nextCell = row[p + 1];
            if (nextCell && Number(nextCell.disciplina_id) === dId) {
              paresGeminados++;
              if (discPrioEval.hasRanking) {
                const prevCell = p > 1 ? row[p - 1] : null;
                if (!prevCell || Number(prevCell.disciplina_id) !== dId) {
                  const wDisc = discPrioEval.getWeight(dId);
                  if (wDisc > 0) {
                    duplasPrioridadeDisciplinasAtendidas++;
                    scorePrioridadeDisciplinasGeminadas += wDisc;
                  }
                }
              }
              if (pairGov.intAfter > 0 && p === pairGov.intAfter) {
                duplasFisicasNoRecreio++;
              }
              const pInfo = pairGov.getPairInfo(p);
              if (pInfo) {
                const blockedForProf = isPairBlockedForProf(pairGov, p, null, cell.professor_id, regrasGerais, tId, d);
                if (pInfo.modo === "bloqueado") {
                  if (blockedForProf && (!cell.locked || !nextCell.locked)) {
                    violacoesParesBloqueados++;
                    scorePrioridadePares += pInfo.qualityWeight || -8000;
                  } else if (!blockedForProf) {
                    duplasRecreioAutorizadas++;
                    scorePrioridadePares -= 650;
                  }
                } else {
                  scorePrioridadePares += pInfo.qualityWeight || 0;
                }
              }
            }
          }

          let st = byDisc.get(dId);
          if (!st) {
            st = { count: 0, minP: p, maxP: p, allLocked: true, profId: toInt(cell.professor_id, 0) };
            byDisc.set(dId, st);
          }
          st.count++;
          if (!st.profId && cell.professor_id) st.profId = toInt(cell.professor_id, 0);
          if (p < st.minP) st.minP = p;
          if (p > st.maxP) st.maxP = p;
          if (!cell.locked) st.allLocked = false;
        }

        for (const [dId, st] of byDisc.entries()) {
          if (st.count <= 1 || st.allLocked) continue;
          const isSepFisica = st.maxP - st.minP + 1 !== st.count;
          if (isSepFisica) {
            aulasSeparadasMesmoDiaFisicas++;
          }
          if (isProibirSeparadasEfetivo(regrasGerais, tId, dId) && isSepFisica) {
            violacoesSeparadasMesmoDia++;
          }
          const maxDia = getMaxAulasDiaEfetivo(tId, dId, st.profId, rc02Cfg, regrasGerais);
          if (st.count > maxDia || st.count > rc01MaxConsecutivas) {
            violacoesMaxDia++;
          }
        }

        if (exclMap && exclMap.size > 0) {
          const discIds = Array.from(byDisc.keys());
          for (let i = 0; i < discIds.length; i++) {
            const dA = discIds[i];
            const setA = exclMap.get(dA);
            if (!setA) continue;
            for (let j = i + 1; j < discIds.length; j++) {
              const dB = discIds[j];
              if (setA.has(dB)) {
                const stA = byDisc.get(dA);
                const stB = byDisc.get(dB);
                if (!(stA?.allLocked && stB?.allLocked)) {
                  violacoesDisciplinasExcludentes++;
                }
              }
            }
          }
        }
      }
    }

    if (dispoIdx && gradePorProfessor) {
      for (const [pIdStr, pGrade] of Object.entries(gradePorProfessor)) {
        const pId = toInt(pIdStr, 0);
        for (const d of diasList) {
          if (!canProfRespectDailyCpfCap(dispoIdx, pGrade, pId, d, 0)) {
            let hasUnlocked = false;
            for (let p = 1; p <= periodosPorDia; p++) {
              if (pGrade?.[d]?.[p] && !pGrade[d][p].locked) {
                hasUnlocked = true;
                break;
              }
            }
            if (hasUnlocked) violacoesInterturno++;
          }
        }
      }
    }

    if (recIdx?.hardList?.length > 0) {
      for (const rec of recIdx.hardList) {
        for (const d of diasList) {
          for (let p = 1; p <= periodosPorDia; p++) {
            const used = countRecursoUsageAt(gradePorTurma, rec, d, p, 0, null);
            if (used > rec.capacidade) {
              let hasUnlocked = false;
              for (const [, tGrade] of turmaEntries) {
                const cell = tGrade?.[d]?.[p];
                if (cell && !cell.locked && rec.discSet.has(toInt(cell.disciplina_id, 0))) {
                  hasUnlocked = true;
                  break;
                }
              }
              if (hasUnlocked) {
                violacoesCapacidadeSalas += used - rec.capacidade;
              }
            }
          }
        }
      }
    }

    if (Array.isArray(blocosSimultaneos) && blocosSimultaneos.length > 0) {
      for (const bloco of blocosSimultaneos) {
        const blockItems = bloco?.demandas || bloco?.itens || [];
        if (!Array.isArray(blockItems) || blockItems.length < 2) continue;
        const discSetBloco = new Set(blockItems.map(it => toInt(it.disciplina_id, 0)));
        const slotsPorTurma = blockItems.map(it => {
          const slots = [];
          let hasManualPin = false;
          for (const d of diasList) {
            for (let p = 1; p <= periodosPorDia; p++) {
              const cell = gradePorTurma?.[it.turma_id]?.[d]?.[p];
              if (cell && (cell.bloco_simultaneo_id === bloco.id || discSetBloco.has(toInt(cell.disciplina_id, 0)))) {
                slots.push(`${d}-${p}`);
                if (cell.locked) hasManualPin = true;
              }
            }
          }
          slots.sort();
          return { turma_id: it.turma_id, sig: slots.join("|"), count: slots.length, hasManualPin };
        });

        const refSig = slotsPorTurma[0]?.sig || "";
        for (let i = 1; i < slotsPorTurma.length; i++) {
          if (slotsPorTurma[i].sig !== refSig && !slotsPorTurma[i].hasManualPin && !slotsPorTurma[0].hasManualPin) {
            violacoesBlocosSimultaneos++;
            divergenciasBlocosSimultaneos.push({
              bloco_id: bloco.id,
              bloco_nome: bloco.nome,
              turma_id: slotsPorTurma[i].turma_id,
              esperado: refSig,
              encontrado: slotsPorTurma[i].sig,
            });
          }
        }
      }
    }

    const paresObrigatoriosFaltantes = Math.max(0, paresObrigatoriosMeta - paresObrigatoriosAtendidos);
    const divergenciasDuplasObrigatoriasProf = [];

    if (Array.isArray(regrasGerais?._demandasNormRef)) {
      const folgaRestPorProf = new Map();
      for (const dem of regrasGerais._demandasNormRef) {
        if (Array.isArray(dem.co_professores) && dem.co_professores.length > 0) continue;
        const pIdDem = Number(dem.professor_id);
        if (getModoAulasDuplasProfessor(null, pIdDem, regrasGerais) !== "obrigatorio") continue;
        const metaPares = Math.floor((dem.aulas_semanais || 0) / 2);
        if (metaPares <= 0) continue;

        if (!folgaRestPorProf.has(pIdDem)) {
          folgaRestPorProf.set(
            pIdDem,
            regrasGerais?._probeMicroBreakPairs
              ? 9999
              : getFolgaParesObrigatoriosProf(null, pIdDem, regrasGerais)
          );
        }

        const tGrade = gradePorTurma?.[dem.turma_id];
        let paresAlocados = 0;
        let totalAulasAloc = 0;
        let pinosIsolados = 0;

        if (tGrade) {
          for (const d of diasList) {
            const row = tGrade[d] || {};
            const ps = [];
            for (let p = 1; p <= periodosPorDia; p++) {
              const c = row[p];
              if (c && Number(c.disciplina_id) === Number(dem.disciplina_id)) {
                ps.push({ p, locked: Boolean(c.locked) });
                totalAulasAloc++;
              }
            }
            if (ps.length === 1 && ps[0].locked) {
              pinosIsolados++;
            } else if (ps.length >= 2) {
              let idx = 0;
              while (idx < ps.length - 1) {
                if (
                  ps[idx + 1].p === ps[idx].p + 1 &&
                  (!isPairBlockedForProf(pairGov, ps[idx].p, null, pIdDem, regrasGerais, dem.turma_id, d) ||
                    (ps[idx].locked && ps[idx + 1].locked))
                ) {
                  paresAlocados++;
                  idx += 2;
                } else {
                  idx += 1;
                }
              }
            }
          }
        }

        const isentosPorPinoManual =
          totalAulasAloc >= (dem.aulas_semanais || 0) && pinosIsolados >= 2
            ? Math.floor(pinosIsolados / 2)
            : 0;
        const metaBruta = Math.max(0, metaPares - isentosPorPinoManual);
        const atendidosBruto = Math.min(metaBruta, paresAlocados);
        const faltamBruto = Math.max(0, metaBruta - atendidosBruto);
        const dispFolga = folgaRestPorProf.get(pIdDem) || 0;
        const usoFolga = Math.min(faltamBruto, dispFolga);
        if (usoFolga > 0) {
          folgaRestPorProf.set(pIdDem, dispFolga - usoFolga);
        }

        const metaEfetiva = Math.max(0, metaBruta - usoFolga);
        const atendidos = Math.min(metaEfetiva, paresAlocados);
        const faltam = Math.max(0, metaEfetiva - atendidos);

        duplasObrigatoriasProfMeta += metaEfetiva;
        duplasObrigatoriasProfAtendidas += atendidosBruto;
        duplasObrigatoriasProfFaltantes += faltam;

        if (faltam > 0) {
          divergenciasDuplasObrigatoriasProf.push({
            turma_id: dem.turma_id,
            disciplina_id: dem.disciplina_id,
            professor_id: pIdDem,
            meta_pares: metaEfetiva,
            atendidos_pares: atendidos,
            faltantes_pares: faltam,
          });
        }
      }

      // Se houve transferência de saldo ocioso de micro-cota entre professores na busca de nova variação aleatória,
      // abate até o limite exato do saldo não utilizado de `folgaRestPorProf` do turno
      if (duplasObrigatoriasProfFaltantes > 0 && !regrasGerais?._probeMicroBreakPairs) {
        let saldoFolgaOciosaTurno = 0;
        for (const rem of folgaRestPorProf.values()) {
          saldoFolgaOciosaTurno += Math.max(0, rem);
        }
        if (saldoFolgaOciosaTurno > 0) {
          const abatePool = Math.min(duplasObrigatoriasProfFaltantes, saldoFolgaOciosaTurno);
          duplasObrigatoriasProfFaltantes -= abatePool;
          duplasObrigatoriasProfMeta = Math.max(0, duplasObrigatoriasProfMeta - abatePool);
        }
      }
    }

    // Contabilização Global de Janelas Docentes e Excesso de Folga Móvel na Função Objetivo
    let janelasDocentesTotal = 0;
    let excessoDiasFolgaMovel = 0;
    if (gradePorProfessor && typeof gradePorProfessor === "object") {
      const prefsObj = regrasGerais?._preferenciasRef || null;
      for (const [pIdStr, diasProfObj] of Object.entries(gradePorProfessor)) {
        const pIdNum = toInt(pIdStr, 0);
        let diasComAulaProf = 0;
        for (const d of diasList) {
          const rowProf = diasProfObj?.[d];
          if (!rowProf) continue;
          let minP = 999;
          let maxP = 0;
          let countP = 0;
          for (let p = 1; p <= periodosPorDia; p++) {
            if (rowProf[p]) {
              countP++;
              if (p < minP) minP = p;
              if (p > maxP) maxP = p;
            }
          }
          if (countP > 0) {
            diasComAulaProf++;
            if (countP >= 2 && maxP > minP) {
              janelasDocentesTotal += maxP - minP + 1 - countP;
            }
          }
        }
        const prefP =
          prefsObj instanceof Map
            ? prefsObj.get(pIdNum)
            : prefsObj?.[pIdNum] || prefsObj?.[String(pIdNum)] || null;
        const maxDiasP = toInt(prefP?.max_dias_trabalho_semana, 0);
        if (maxDiasP > 0 && diasComAulaProf > maxDiasP) {
          excessoDiasFolgaMovel += diasComAulaProf - maxDiasP;
        }
      }
    }

    if (discPrioEval.hasRanking && Array.isArray(regrasGerais?._demandasNormRef)) {
      for (const dem of regrasGerais._demandasNormRef) {
        if (!discPrioEval.isPrioritized(dem.disciplina_id)) continue;
        if (getModoAulasDuplasProfessor(null, dem.professor_id, regrasGerais) === "simples") continue;
        const mp = Math.floor((dem.aulas_semanais || 0) / 2);
        if (mp > 0) duplasPrioridadeDisciplinasMeta += mp;
      }
      if (duplasPrioridadeDisciplinasMeta > 0) {
        duplasPrioridadeDisciplinasAtendidas = Math.min(
          duplasPrioridadeDisciplinasMeta,
          duplasPrioridadeDisciplinasAtendidas
        );
      }
    }

    if (int48Eval.hasAny) {
      const sortedDiasEval = [...diasList].map(Number).sort((a, b) => a - b);
      for (const [, turmaGrade] of turmaEntries) {
        for (const d48Id of int48Eval.orderedIds) {
          const info48 = int48Eval.getInfo(d48Id);
          if (!info48) continue;
          const activeDays = [];
          for (const dVal of sortedDiasEval) {
            const cntD = countDiscInDay(turmaGrade, dVal, d48Id);
            if (cntD > 0) activeDays.push({ dia: dVal, count: cntD });
          }
          if (activeDays.length < 2) continue;
          for (let i = 0; i < activeDays.length - 1; i++) {
            intervalo48hParesDiasMeta++;
            const gapDays = activeDays[i + 1].dia - activeDays[i].dia;
            if (gapDays >= 2) {
              intervalo48hParesDiasAtendidos++;
              scoreIntervalo48h += info48.evalWeight;
            } else {
              intervalo48hAdjacencias++;
              const bothDoubles = activeDays[i].count >= 2 && activeDays[i + 1].count >= 2;
              const isTripleRun =
                i > 0 && activeDays[i].dia - activeDays[i - 1].dia === 1;
              scoreIntervalo48h -=
                info48.evalWeight * 2 +
                (bothDoubles ? Math.round(info48.evalWeight * 0.8) : 0) +
                (isTripleRun ? info48.evalWeight : 0);
            }
          }
        }
      }
    }

    return {
      violacoesSeparadasMesmoDia,
      aulasSeparadasMesmoDiaFisicas,
      violacoesMaxDia,
      violacoesParesBloqueados,
      duplasRecreioAutorizadas,
      duplasFisicasNoRecreio,
      violacoesIndisponibilidade,
      violacoesInterturno,
      violacoesCapacidadeSalas,
      violacoesBlocosSimultaneos,
      violacoesDisciplinasExcludentes,
      janelasDocentesTotal,
      excessoDiasFolgaMovel,
      superAulasAlocadas,
      paresGeminados,
      scorePrioridadePares,
      scorePrioridadeDisciplinasGeminadas,
      duplasPrioridadeDisciplinasMeta,
      duplasPrioridadeDisciplinasAtendidas,
      intervalo48hParesDiasMeta,
      intervalo48hParesDiasAtendidos,
      intervalo48hAdjacencias,
      scoreIntervalo48h,
      paresObrigatoriosMeta,
      paresObrigatoriosAtendidos,
      paresObrigatoriosIsentosManual,
      paresObrigatoriosFaltantes,
      duplasObrigatoriasProfMeta,
      duplasObrigatoriasProfAtendidas,
      duplasObrigatoriasProfFaltantes,
      divergenciasParesObrigatorios,
      divergenciasDuplasObrigatoriasProf,
      divergenciasBlocosSimultaneos,
    };
  }

  function runGreedySolver(payload, randomize = false, strategy = "dsatur_slack") {
    const diasList =
      Array.isArray(payload?.dias_semana) && payload.dias_semana.length > 0
        ? payload.dias_semana.map(Number).filter(n => n >= 1 && n <= 6)
        : [1, 2, 3, 4, 5];

    const periodosPorDia = clamp(toInt(payload?.periodos_por_dia, 6), 1, 12);
    const configPedagogica = payload?.config_pedagogica || payload?.configPedagogica || null;

    const rc01MaxConsecutivas = readRc01MaxConsecutivas(configPedagogica);
    const rc02Cfg = readRc02Config(configPedagogica);
    const turno = payload?.turno || "matutino";
    const rawRegrasGerais = sanitizeRegrasGeraisInput(configPedagogica?.regras_gerais);
    const pairGov = buildPairGovernanceIndex(rawRegrasGerais, turno, periodosPorDia);
    const exclMapRoot = buildExcludentesMap(rawRegrasGerais);
    const recIdxRoot = buildRecursosFisicosIndex(rawRegrasGerais, payload?.recursos_fisicos);
    const regrasGerais = rawRegrasGerais
      ? { ...rawRegrasGerais, _turno: turno, _pairGov: pairGov, _excludentesMap: exclMapRoot, _recursosIdx: recIdxRoot, _recursosFisicosIdx: recIdxRoot }
      : { _turno: turno, _pairGov: pairGov, _excludentesMap: exclMapRoot, _recursosIdx: recIdxRoot, _recursosFisicosIdx: recIdxRoot };

    if (randomize) {
      const diasShuffled = [...diasList];
      for (let i = diasShuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = diasShuffled[i];
        diasShuffled[i] = diasShuffled[j];
        diasShuffled[j] = tmp;
      }
      regrasGerais._dayRankMap = new Map(diasShuffled.map((d, idx) => [d, idx + 1]));
      regrasGerais._randomizeActive = true;
    }
    if (payload?._prevGradeIdx instanceof Map && payload._prevGradeIdx.size > 0) {
      regrasGerais._prevGradeIndex = payload._prevGradeIdx;
    } else if (payload?._grade_anterior) {
      regrasGerais._prevGradeIndex = buildPrevGradeIndex(payload._grade_anterior);
    }

    const turmaIds = normalizeTurmaIds(payload);
    const demandasNorm = normalizeDemandas(payload);
    const dispoIdx = buildDisponibilidadeIndex(
      payload?.disponibilidades,
      diasList,
      periodosPorDia,
      payload?.restricoes_interturno,
      regrasGerais
    );

    const slotsFixos = Array.isArray(payload?.slots_fixos) ? payload.slots_fixos : [];
    const turmaIdsSet = new Set(turmaIds.map(Number));

    const fixosCountMap = new Map();
    const validFixos = [];
    const externalProfFixos = [];
    const diasSet = new Set(diasList);

    for (const sf of slotsFixos) {
      const tId = toInt(sf.turma_id, 0);
      const dId = toInt(sf.disciplina_id, 0);
      const pId = toInt(sf.professor_id, 0);
      const dia = toInt(sf.dia ?? sf.dia_semana, 0);
      const ord = toInt(sf.ordem ?? sf.periodo_ordem, 0);
      if (!tId || !dId || !pId || !diasSet.has(dia) || ord < 1 || ord > periodosPorDia) continue;
      // HIERARQUIA SOBERANA: Marcações manuais (slots_fixos) prevalecem sobre Disponibilidade e Reconfigurar!

      if (turmaIdsSet.size === 0 || turmaIdsSet.has(tId)) {
        validFixos.push({ turma_id: tId, disciplina_id: dId, professor_id: pId, dia, ordem: ord });
        const k = `${tId}|${dId}|${pId}`;
        fixosCountMap.set(k, (fixosCountMap.get(k) || 0) + 1);
      } else {
        externalProfFixos.push({ turma_id: tId, disciplina_id: dId, professor_id: pId, dia, ordem: ord });
      }
    }

    const capacidadeFisicaTurma = diasList.length * periodosPorDia;
    const cargaPorTurmaMap = new Map();
    const matchedFixoKeys = new Set();
    const excessosFixados = [];

    const demandasAjustadas = demandasNorm.map(d => {
      const k = `${d.turma_id}|${d.disciplina_id}|${d.professor_id}`;
      matchedFixoKeys.add(k);
      cargaPorTurmaMap.set(d.turma_id, (cargaPorTurmaMap.get(d.turma_id) || 0) + d.aulas_semanais);
      const jaFixadas = fixosCountMap.get(k) || 0;
      if (jaFixadas > d.aulas_semanais) {
        excessosFixados.push({
          turma_id: d.turma_id,
          disciplina_id: d.disciplina_id,
          professor_id: d.professor_id,
          fixadas: jaFixadas,
          previstas: d.aulas_semanais,
          excedente: jaFixadas - d.aulas_semanais,
        });
      }
      return {
        ...d,
        aulas_restantes: Math.max(0, d.aulas_semanais - jaFixadas),
      };
    });

    for (const [k, qtdFixa] of fixosCountMap.entries()) {
      if (matchedFixoKeys.has(k) || qtdFixa <= 0) continue;
      const [tIdStr, dIdStr, pIdStr] = k.split("|");
      excessosFixados.push({
        turma_id: Number(tIdStr),
        disciplina_id: Number(dIdStr),
        professor_id: Number(pIdStr),
        fixadas: qtdFixa,
        previstas: 0,
        excedente: qtdFixa,
      });
    }

    const turmasAcimaCapacidade = [];
    for (const [tId, cargaTot] of cargaPorTurmaMap.entries()) {
      if (cargaTot > capacidadeFisicaTurma) {
        turmasAcimaCapacidade.push({
          turma_id: Number(tId),
          carga_total: cargaTot,
          capacidade_turno: capacidadeFisicaTurma,
          excedente: cargaTot - capacidadeFisicaTurma,
        });
      }
    }

    const allProfIds = uniq([
      ...demandasNorm.map(d => d.professor_id),
      ...demandasNorm.flatMap(d => Array.isArray(d.co_professores) ? d.co_professores : []),
      ...validFixos.map(f => f.professor_id),
      ...externalProfFixos.map(f => f.professor_id),
    ]);

    const gradePorTurma = initGradePorTurma(turmaIds, diasList, periodosPorDia);
    const gradePorProfessor = initGradePorProfessor(allProfIds, diasList, periodosPorDia);
    regrasGerais._gradePorTurmaRef = gradePorTurma;
    regrasGerais._gradePorProfessorRef = gradePorProfessor;
    regrasGerais._dispoIdxRef = dispoIdx;
    regrasGerais._preferenciasRef = payload?.preferencias || null;
    regrasGerais._demandasNormRef = demandasNorm;

    for (const ef of externalProfFixos) {
      if (!gradePorProfessor[ef.professor_id]) {
        gradePorProfessor[ef.professor_id] = initEmptyGridForEntity(diasList, periodosPorDia);
      }
      ensurePath(gradePorProfessor, ef.professor_id, ef.dia);
      gradePorProfessor[ef.professor_id][ef.dia][ef.ordem] = {
        turma_id: ef.turma_id,
        disciplina_id: ef.disciplina_id,
        locked: true,
      };
    }

    let alocadasFixas = 0;
    for (const sf of validFixos) {
      if (!gradePorTurma[sf.turma_id]) {
        const gNew = initEmptyGridForEntity(diasList, periodosPorDia);
        Object.defineProperty(gNew, "_turmaId", { value: Number(sf.turma_id), enumerable: false });
        gradePorTurma[sf.turma_id] = gNew;
      }
      if (!gradePorProfessor[sf.professor_id]) {
        gradePorProfessor[sf.professor_id] = initEmptyGridForEntity(diasList, periodosPorDia);
      }
      const existingProfFixed = gradePorProfessor[sf.professor_id]?.[sf.dia]?.[sf.ordem];
      if (!gradePorTurma[sf.turma_id]?.[sf.dia]?.[sf.ordem] && (!existingProfFixed || existingProfFixed.locked)) {
        setSlot(gradePorTurma, gradePorProfessor, sf.turma_id, sf.professor_id, sf.dia, sf.ordem, sf.disciplina_id, true);
        alocadasFixas++;
      }
    }

    // FASE -1 (ETAPA 3): Super-Aulas Simultâneas de IFA / Eletivas / Turmas Unidas
    const blocosSimultaneos = resolveBlocosSimultaneosEngine(
      payload,
      rawRegrasGerais,
      demandasAjustadas,
      turmaIds,
      turno
    );

    const poloNonSimplesPairsSet = new Set();
    for (const b of blocosSimultaneos) {
      const bItems = b.demandas || [];
      if (bItems.some(it => getModoAulasDuplasProfessor(payload?.preferencias, it.professor_id, regrasGerais) !== "simples")) {
        for (const it of bItems) {
          poloNonSimplesPairsSet.add(`${it.turma_id}|${it.disciplina_id}`);
        }
      }
    }
    regrasGerais._tetoAulaSimplesMap = buildTetoAulaSimplesMap(
      demandasNorm,
      validFixos,
      dispoIdx,
      diasList,
      periodosPorDia,
      payload?.preferencias,
      regrasGerais,
      poloNonSimplesPairsSet
    );

    const simRes = allocateSimultaneousBlocksPhase({
      blocosSimultaneos,
      demandasAjustadas,
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      preferencias: payload?.preferencias,
      randomize,
    });

    // FASE -0.5: Alocação Atômica de Blocos 2h para Professores 🔒 Obrigatório Aulas Duplas (c/ exceção de recreio individual)
    const profMandatoryRes = allocateTeacherMandatoryPairsPhase({
      demandasAjustadas,
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      preferencias: payload?.preferencias,
      randomize,
    });

    // FASE 0: Emparelhamento Bipartido Estrutural para Pares 🔒 Obrigatórios (ex.: #1-#2)
    allocateMandatoryPairsPhase({
      demandasAjustadas,
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      turmaIds,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      preferencias: payload?.preferencias,
      randomize,
      strategy,
    });

    const lessons = expandDemandasToLessons(
      demandasAjustadas,
      randomize,
      strategy,
      dispoIdx,
      diasList,
      periodosPorDia,
      regrasGerais,
      payload?.preferencias
    );

    let unplaced = [];
    for (const lesson of lessons) {
      const { turma_id: turmaId, disciplina_id: disciplinaId, professor_id: professorId, co_professores: coProfessores } = lesson;

      if (!gradePorTurma[turmaId]) {
        const gNew = initEmptyGridForEntity(diasList, periodosPorDia);
        Object.defineProperty(gNew, "_turmaId", { value: Number(turmaId), enumerable: false });
        gradePorTurma[turmaId] = gNew;
      }
      if (!gradePorProfessor[professorId]) {
        gradePorProfessor[professorId] = initEmptyGridForEntity(diasList, periodosPorDia);
      }

      const ok = tryPlaceWithAllOperators({
        gradePorTurma,
        gradePorProfessor,
        dispoIdx,
        diasList,
        periodosPorDia,
        turmaId,
        professorId,
        disciplinaId,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias: payload?.preferencias,
        coProfessores: coProfessores || null,
        strictPedagogical: true,
      });

      if (!ok) unplaced.push(lesson);
    }

    if (unplaced.length > 0 && unplaced.length <= 80) {
      unplaced = runTabuEjectionRepair({
        gradePorTurma,
        gradePorProfessor,
        unplacedLessons: unplaced,
        dispoIdx,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias: payload?.preferencias,
        maxSteps: unplaced.length <= 12 ? 220 : 145,
        strictPedagogical: true,
      });
    }

    if (unplaced.length > 0 && unplaced.length <= 80) {
      const prevLen = unplaced.length;
      unplaced = tryRelocateMandatoryPairsForUnplaced({
        gradePorTurma,
        gradePorProfessor,
        unplacedLessons: unplaced,
        dispoIdx,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias: payload?.preferencias,
        strictPedagogical: true,
      });
      if (unplaced.length > 0 && unplaced.length < prevLen) {
        unplaced = runTabuEjectionRepair({
          gradePorTurma,
          gradePorProfessor,
          unplacedLessons: unplaced,
          dispoIdx,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias: payload?.preferencias,
          maxSteps: 140,
          strictPedagogical: true,
        });
      }
    }

    // FASE DE REPARO MICRO-CIRÚRGICO (Degrau 1 Recreio & Degrau 2 / Micro-Cota de Dupla Individual):
    // Mantém 100% das duplas obrigatórias intactas até aqui e só flexibiliza a(s) dupla(s) estritamente necessária(s) para zerar `unplaced`
    if (unplaced.length > 0 && unplaced.length <= 80 && regrasGerais?._probeMicroRecreio) {
      regrasGerais._probeMicroRecreioActive = true;
      unplaced = tryRelocateMandatoryPairsForUnplaced({
        gradePorTurma,
        gradePorProfessor,
        unplacedLessons: unplaced,
        dispoIdx,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias: payload?.preferencias,
        strictPedagogical: true,
      });
      if (unplaced.length > 0) {
        unplaced = runTabuEjectionRepair({
          gradePorTurma,
          gradePorProfessor,
          unplacedLessons: unplaced,
          dispoIdx,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais,
          turno,
          preferencias: payload?.preferencias,
          maxSteps: 140,
          strictPedagogical: true,
        });
      }
    }

    const totalFolgaCotaTurno = allProfIds.reduce(
      (acc, pid) => acc + getFolgaParesObrigatoriosProf(payload?.preferencias, pid, regrasGerais),
      0
    );
    const temAlgumaFolgaCota =
      regrasGerais?._probeMicroBreakPairs || totalFolgaCotaTurno > 0;

    if (unplaced.length > 0 && unplaced.length <= 80 && temAlgumaFolgaCota) {
      unplaced = tryMicroBreakMandatoryPairsForUnplaced({
        gradePorTurma,
        gradePorProfessor,
        unplacedLessons: unplaced,
        dispoIdx,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais,
        turno,
        preferencias: payload?.preferencias,
        strictPedagogical: true,
        allowUnlimitedProbe: Boolean(regrasGerais?._probeMicroBreakPairs),
        maxPairBreaks: regrasGerais?._probeMicroBreakPairs
          ? Math.max(20, unplaced.length * 2)
          : Math.max(16, totalFolgaCotaTurno + 6),
      });
    }

    if (Array.isArray(profMandatoryRes?.forcedMandatoryUnplaced) && profMandatoryRes.forcedMandatoryUnplaced.length > 0) {
      unplaced = [...profMandatoryRes.forcedMandatoryUnplaced, ...unplaced];
    }

    if (Array.isArray(simRes?.forcedUnplaced) && simRes.forcedUnplaced.length > 0) {
      unplaced = [...simRes.forcedUnplaced, ...unplaced];
    }

    // Polimento pós-alocação para maximizar aulas duplas geminadas na ordem de prioridade da escola
    // (Desativa `_probeMicroRecreioActive` durante o polimento para jamais criar duplas gratuitas no intervalo!)
    const savedProbeRecreioFlag = Boolean(regrasGerais._probeMicroRecreioActive);
    regrasGerais._probeMicroRecreioActive = false;
    polishGradePedagogica({
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      preferencias: payload?.preferencias,
    });

    // MINIMIZAÇÃO CIRÚRGICA DE RECREIO PÓS-100% (Degrau 1):
    // Evacua qualquer dupla colocada no intervalo (#3-#4) durante a sonda que consiga ser realocada para janela limpa,
    // deixando no intervalo EXCLUSIVAMENTE o mínimo matemático irreduzível (ex.: 1 única dupla)!
    if (regrasGerais?._probeMicroRecreio && unplaced.length === 0 && pairGov.bloquearRecreio && pairGov.intAfter > 0 && pairGov.intAfter < periodosPorDia) {
      const pRec = pairGov.intAfter;
      for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
        const tId = toInt(tIdStr, 0);
        if (!tId || !tGrade) continue;
        for (const dia of diasList) {
          const row = tGrade[dia] || {};
          const c1 = row[pRec];
          const c2 = row[pRec + 1];
          if (!c1 || !c2 || c1.locked || c2.locked || c1.locked_simultaneo || c2.locked_simultaneo) continue;
          if (Number(c1.disciplina_id) !== Number(c2.disciplina_id)) continue;
          const profP = Number(c1.professor_id);
          const discP = Number(c1.disciplina_id);
          if (!isPairBlockedForProf(pairGov, pRec, payload?.preferencias, profP, regrasGerais, tId, dia)) continue;

          if (!c1.locked_dupla_obrigatoria && !c2.locked_dupla_obrigatoria) {
            const snapT = cloneGradeMap(gradePorTurma);
            const snapP = cloneGradeMap(gradePorProfessor);
            clearSlot(gradePorTurma, gradePorProfessor, tId, profP, dia, pRec + 1);
            const okMove = tryPlaceWithAllOperators({
              gradePorTurma,
              gradePorProfessor,
              dispoIdx,
              diasList,
              periodosPorDia,
              turmaId: tId,
              professorId: profP,
              disciplinaId: discP,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              turno,
              preferencias: payload?.preferencias,
              coProfessores: null,
              strictPedagogical: true,
            });
            if (!okMove) {
              for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
              for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
              for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
              for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
            }
          } else if (isMovableIntactMandatoryPair(c1, c2)) {
            const uidOrig = c1.dupla_obrigatoria_uid;
            let evacuated = false;
            for (const diaAlt of [dia, ...diasList.filter(x => x !== dia)]) {
              if (evacuated) break;
              for (const pAlt of pairGov.orderedStarts) {
                if (pAlt + 1 > periodosPorDia) continue;
                if (isPairBlockedForProf(pairGov, pAlt, payload?.preferencias, profP, regrasGerais, tId, diaAlt)) continue;
                if (!professorPodeSemEvitarForte(dispoIdx, profP, diaAlt, pAlt) || !professorPodeSemEvitarForte(dispoIdx, profP, diaAlt, pAlt + 1)) continue;

                const snapT = cloneGradeMap(gradePorTurma);
                const snapP = cloneGradeMap(gradePorProfessor);

                clearSlot(gradePorTurma, gradePorProfessor, tId, profP, dia, pRec);
                clearSlot(gradePorTurma, gradePorProfessor, tId, profP, dia, pRec + 1);

                const displaced = [];
                let blockedTarget = false;
                for (const perT of [pAlt, pAlt + 1]) {
                  const occT = gradePorTurma[tId]?.[diaAlt]?.[perT];
                  if (occT) {
                    if (isCellProtected(occT) || occT.co_professores?.length) {
                      blockedTarget = true;
                      break;
                    }
                    displaced.push({ t: tId, d: Number(occT.disciplina_id), p: Number(occT.professor_id) });
                    clearSlot(gradePorTurma, gradePorProfessor, tId, occT.professor_id, diaAlt, perT);
                  }
                  const occP = gradePorProfessor[profP]?.[diaAlt]?.[perT];
                  if (occP) {
                    const tOther = Number(occP.turma_id);
                    const cellOther = gradePorTurma[tOther]?.[diaAlt]?.[perT];
                    if (!tOther || !cellOther || isCellProtected(cellOther) || cellOther.co_professores?.length) {
                      blockedTarget = true;
                      break;
                    }
                    displaced.push({ t: tOther, d: Number(cellOther.disciplina_id), p: profP });
                    clearSlot(gradePorTurma, gradePorProfessor, tOther, profP, diaAlt, perT);
                  }
                }

                let okEvac = !blockedTarget &&
                  (diaAlt === dia || canProfRespectDailyCpfCap(dispoIdx, gradePorProfessor[profP], profP, diaAlt, 2)) &&
                  canUseRecursosFisicosAt(gradePorTurma, regrasGerais, diaAlt, pAlt, discP, tId, null, true) &&
                  canUseRecursosFisicosAt(gradePorTurma, regrasGerais, diaAlt, pAlt + 1, discP, tId, null, true);

                if (okEvac) {
                  const metaLock = { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: uidOrig };
                  setSlot(gradePorTurma, gradePorProfessor, tId, profP, diaAlt, pAlt, discP, false, [], metaLock);
                  setSlot(gradePorTurma, gradePorProfessor, tId, profP, diaAlt, pAlt + 1, discP, false, [], metaLock);
                  okEvac = isTurmaDayPedagogicallyValid({
                    turmaGrade: gradePorTurma[tId],
                    dia: diaAlt,
                    periodosPorDia,
                    rc01MaxConsecutivas,
                    rc02Cfg,
                    regrasGerais,
                    strictPedagogical: true,
                  });
                }

                if (okEvac) {
                  for (const dp of displaced) {
                    const placedDp = tryPlaceWithAllOperators({
                      gradePorTurma,
                      gradePorProfessor,
                      dispoIdx,
                      diasList,
                      periodosPorDia,
                      turmaId: dp.t,
                      professorId: dp.p,
                      disciplinaId: dp.d,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais,
                      turno,
                      preferencias: payload?.preferencias,
                      coProfessores: null,
                      strictPedagogical: true,
                    });
                    if (!placedDp) {
                      okEvac = false;
                      break;
                    }
                  }
                }

                if (okEvac) {
                  evacuated = true;
                  break;
                }

                for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
                for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
                for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
                for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
              }
            }
          }
        }
      }
    }
    regrasGerais._probeMicroRecreioActive = savedProbeRecreioFlag || Boolean(regrasGerais?._probeMicroRecreio);

    // MINIMIZAÇÃO CIRÚRGICA DE AULAS SEPARADAS NO MESMO DIA (quando em sonda `_probeMicroSeparadasDia`):
    // Realoca toda 2ª aula separada no mesmo dia que puder ir para outro dia limpo, mantendo apenas o mínimo irreduzível!
    if (regrasGerais?._probeMicroSeparadasDia && unplaced.length === 0) {
      const savedProbeSep = regrasGerais._probeMicroSeparadasDia;
      regrasGerais._probeMicroSeparadasDia = false;
      for (const [tIdStr, tGrade] of Object.entries(gradePorTurma)) {
        const tId = toInt(tIdStr, 0);
        if (!tId || !tGrade) continue;
        for (const dia of diasList) {
          const row = tGrade[dia] || {};
          const byD = new Map();
          for (let p = 1; p <= periodosPorDia; p++) {
            const c = row[p];
            if (!c || !c.disciplina_id) continue;
            const dId = Number(c.disciplina_id);
            if (!byD.has(dId)) byD.set(dId, []);
            byD.get(dId).push({ p, cell: c });
          }
          for (const [dId, arr] of byD.entries()) {
            if (arr.length < 2) continue;
            const minP = arr[0].p;
            const maxP = arr[arr.length - 1].p;
            if (maxP - minP + 1 === arr.length) continue;
            const candRem = [...arr].reverse().find(x => !isCellProtected(x.cell) && !x.cell.co_professores?.length);
            if (!candRem) continue;
            const snapT = cloneGradeMap(gradePorTurma);
            const snapP = cloneGradeMap(gradePorProfessor);
            const profRem = Number(candRem.cell.professor_id);
            clearSlot(gradePorTurma, gradePorProfessor, tId, profRem, dia, candRem.p);
            const okReloc = tryPlaceWithAllOperators({
              gradePorTurma,
              gradePorProfessor,
              dispoIdx,
              diasList,
              periodosPorDia,
              turmaId: tId,
              professorId: profRem,
              disciplinaId: dId,
              rc01MaxConsecutivas,
              rc02Cfg,
              regrasGerais,
              turno,
              preferencias: payload?.preferencias,
              coProfessores: null,
              strictPedagogical: true,
            });
            if (!okReloc) {
              for (const k of Object.keys(gradePorTurma)) delete gradePorTurma[k];
              for (const [k, v] of Object.entries(snapT)) gradePorTurma[k] = v;
              for (const k of Object.keys(gradePorProfessor)) delete gradePorProfessor[k];
              for (const [k, v] of Object.entries(snapP)) gradePorProfessor[k] = v;
            }
          }
        }
      }
      regrasGerais._probeMicroSeparadasDia = savedProbeSep;
    }

    // Blindagem final inviolável: garante zero aulas separadas no mesmo dia, zero dias acima do limite e zero pares bloqueados (recreio)
    sanitizePedagogicalViolations({
      gradePorTurma,
      gradePorProfessor,
      dispoIdx,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      preferencias: payload?.preferencias,
      unplaced,
    });

    const diagnosticoNaoAlocadas = [];
    const diagnosticoContadores = {
      SEM_SLOT_LIVRE_TURMA: 0,
      COLISAO_PROFESSOR: 0,
      SEM_DISPONIBILIDADE_PROFESSOR: 0,
      RESTRICAO_INTERTURNO_CPF: 0,
      SEM_SALA_DISPONIVEL: 0,
      CONFLITO_BLOCO_SIMULTANEO: 0,
      BLOQUEIO_AULAS_SEPARADAS_DIA: 0,
      LIMITE_MAX_AULAS_DIA: 0,
      BLOQUEIO_DUPLA_RECREIO: 0,
      IMPOSSIVEL_DUPLA_OBRIGATORIA_PROFESSOR: 0,
      IMPOSSIVEL_DUPLA_OBRIGATORIA_SEM_RECREIO: 0,
      DISCIPLINA_EXCLUDENTE_DIA: 0,
      OUTRO: 0,
    };

    for (const na of unplaced) {
      const motivo = inferirMotivoNaoAlocacao({
        turmaGrade: gradePorTurma[na.turma_id],
        profGrade: gradePorProfessor[na.professor_id],
        dispoIdx,
        professorId: na.professor_id,
        disciplinaId: na.disciplina_id,
        turmaId: na.turma_id,
        gradePorTurma,
        regrasGerais,
        periodosPorDia,
        diasList,
        motivoForcado: na._motivoForcado || null,
      });
      diagnosticoNaoAlocadas.push({
        turma_id: na.turma_id,
        disciplina_id: na.disciplina_id,
        professor_id: na.professor_id,
        motivo,
        ...(na._blocoNome ? { bloco_simultaneo_nome: na._blocoNome } : {}),
      });
      const k = diagnosticoContadores[motivo] !== undefined ? motivo : "OUTRO";
      diagnosticoContadores[k] = (diagnosticoContadores[k] || 0) + 1;
    }

    validateAndCleanGrade(gradePorTurma, gradePorProfessor, demandasNorm);

    let totalAlocadasReal = 0;
    for (const diasObj of Object.values(gradePorTurma)) {
      for (const perObj of Object.values(diasObj || {})) {
        for (const cell of Object.values(perObj || {})) {
          if (cell && cell.professor_id) totalAlocadasReal++;
        }
      }
    }

    const demandaTotal = Math.max(
      demandasNorm.reduce((acc, d) => acc + d.aulas_semanais, 0),
      totalAlocadasReal + unplaced.length
    );
    const cobertura = demandaTotal > 0 ? Math.round((totalAlocadasReal / demandaTotal) * 10000) / 100 : 100;

    const qual = evaluateGradePedagogicalQuality(
      gradePorTurma,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      regrasGerais,
      turno,
      dispoIdx,
      blocosSimultaneos,
      gradePorProfessor
    );
    const qualidadeScore =
      totalAlocadasReal * 1000000 -
      qual.violacoesIndisponibilidade * 10000000 -
      (qual.violacoesCapacidadeSalas || 0) * 9000000 -
      (qual.violacoesBlocosSimultaneos || 0) * 8000000 -
      qual.violacoesSeparadasMesmoDia * 5000000 -
      qual.violacoesMaxDia * 5000000 -
      qual.violacoesParesBloqueados * 4000000 -
      (qual.violacoesDisciplinasExcludentes || 0) * 3500000 -
      (qual.duplasObrigatoriasProfFaltantes || 0) * 4500000 -
      (qual.excessoDiasFolgaMovel || 0) * 65000 -
      (qual.janelasDocentesTotal || 0) * 1800 +
      qual.paresObrigatoriosAtendidos * 8500 +
      (qual.duplasObrigatoriasProfAtendidas || 0) * 6500 +
      qual.paresGeminados * 90 +
      (qual.scorePrioridadeDisciplinasGeminadas || 0) * 4 +
      (qual.scoreIntervalo48h || 0) * 3 +
      qual.scorePrioridadePares;

    return {
      status: unplaced.length === 0 ? "MOCK_FEASIBLE" : "MOCK_PARTIAL",
      metrics: {
        aulas_demanda: demandaTotal,
        aulas_alocadas: totalAlocadasReal,
        aulas_fixas_manuais: alocadasFixas,
        super_aulas_alocadas: qual.superAulasAlocadas || 0,
        blocos_simultaneos_ativos: blocosSimultaneos.length,
        recursos_fisicos_ativos: recIdxRoot?.list?.length || 0,
        aulas_nao_alocadas: unplaced.length,
        cobertura_percentual: cobertura,
        rc01_max_consecutivas: rc01MaxConsecutivas,
        rc02_modo: rc02Cfg.modo,
        rc02_max_por_dia_padrao: rc02Cfg.maxPadrao,
        rc02_bloqueio_hard: rc02Cfg.bloqueioHard,
        rc02_max_hard_padrao: rc02Cfg.maxHardPadrao,
        rc02_strict_cap_mock: !!rc02Cfg.strictCapMock,
        violacoes_indisponibilidade: qual.violacoesIndisponibilidade,
        violacoes_interturno: qual.violacoesInterturno || 0,
        violacoes_capacidade_salas: qual.violacoesCapacidadeSalas || 0,
        violacoes_blocos_simultaneos: qual.violacoesBlocosSimultaneos || 0,
        violacoes_separadas_mesmo_dia: qual.violacoesSeparadasMesmoDia,
        aulas_separadas_mesmo_dia_fisicas: qual.aulasSeparadasMesmoDiaFisicas || 0,
        violacoes_max_dia: qual.violacoesMaxDia,
        violacoes_pares_bloqueados: qual.violacoesParesBloqueados,
        duplas_recreio_autorizadas: qual.duplasRecreioAutorizadas || 0,
        duplas_fisicas_no_recreio: qual.duplasFisicasNoRecreio || 0,
        violacoes_disciplinas_excludentes: qual.violacoesDisciplinasExcludentes || 0,
        janelas_docentes: qual.janelasDocentesTotal || 0,
        excesso_dias_folga_movel: qual.excessoDiasFolgaMovel || 0,
        pares_geminados: qual.paresGeminados,
        duplas_prioridade_disciplinas_meta: qual.duplasPrioridadeDisciplinasMeta || 0,
        duplas_prioridade_disciplinas_atendidas: qual.duplasPrioridadeDisciplinasAtendidas || 0,
        score_prioridade_disciplinas_geminadas: qual.scorePrioridadeDisciplinasGeminadas || 0,
        intervalo_48h_pares_dias_meta: qual.intervalo48hParesDiasMeta || 0,
        intervalo_48h_pares_dias_atendidos: qual.intervalo48hParesDiasAtendidos || 0,
        intervalo_48h_adjacencias: qual.intervalo48hAdjacencias || 0,
        score_intervalo_48h: qual.scoreIntervalo48h || 0,
        pares_obrigatorios_meta: qual.paresObrigatoriosMeta,
        pares_obrigatorios_atendidos: qual.paresObrigatoriosAtendidos,
        pares_obrigatorios_isentos_manual: qual.paresObrigatoriosIsentosManual || 0,
        pares_obrigatorios_faltantes: qual.paresObrigatoriosFaltantes,
        duplas_obrigatorias_prof_meta: qual.duplasObrigatoriasProfMeta || 0,
        duplas_obrigatorias_prof_atendidas: qual.duplasObrigatoriasProfAtendidas || 0,
        duplas_obrigatorias_prof_faltantes: qual.duplasObrigatoriasProfFaltantes || 0,
        score_prioridade_pares: qual.scorePrioridadePares,
        qualidade_score: qualidadeScore,
      },
      grade_por_turma: gradePorTurma,
      grade_por_professor: gradePorProfessor,
      nao_alocadas: unplaced.map(x => ({
        turma_id: x.turma_id,
        disciplina_id: x.disciplina_id,
        professor_id: x.professor_id,
      })),
      diagnostico: {
        resumo_motivos: diagnosticoContadores,
        nao_alocadas_detalhado: diagnosticoNaoAlocadas,
        divergencias_pares_obrigatorios: qual.divergenciasParesObrigatorios,
        divergencias_duplas_obrigatorias_prof: qual.divergenciasDuplasObrigatoriasProf || [],
        divergencias_blocos_simultaneos: qual.divergenciasBlocosSimultaneos || [],
        excessos_fixados: excessosFixados,
        turmas_acima_capacidade: turmasAcimaCapacidade,
      },
    };
  }

  /**
   * AUDITOR MATEMÁTICO EXATO DE BLOQUEIOS RÍGIDOS (Teorema de Hall / Kuhn Bipartite Matching):
   * Identifica com 100% de certeza matemática quando é impossível fechar 100% mantendo as cargas,
   * modulações, fixações manuais e indisponibilidades ('Excluir') atuais — apontando exatamente
   * o dia, horário, grupo de turmas e quais professores bloqueados causam o déficit.
   */
  function auditarImpossibilidadeMatematica(payload) {
    const diasList =
      Array.isArray(payload?.dias_semana) && payload.dias_semana.length > 0
        ? payload.dias_semana.map(Number).filter(n => n >= 1 && n <= 6)
        : [1, 2, 3, 4, 5];
    const periodosPorDia = clamp(toInt(payload?.periodos_por_dia, 6), 1, 12);
    const totalSlotsTurno = diasList.length * periodosPorDia;
    const configPedagogica = payload?.config_pedagogica || payload?.configPedagogica || null;
    const rc02Cfg = readRc02Config(configPedagogica);
    const turno = payload?.turno || "matutino";
    const rawRegrasGerais = sanitizeRegrasGeraisInput(configPedagogica?.regras_gerais);
    const turmaIds = normalizeTurmaIds(payload);
    const demandasNorm = normalizeDemandas(payload);
    const dispoIdx = buildDisponibilidadeIndex(
      payload?.disponibilidades,
      diasList,
      periodosPorDia,
      payload?.restricoes_interturno,
      rawRegrasGerais
    );
    const blocosSimultaneos = resolveBlocosSimultaneosEngine(
      payload,
      rawRegrasGerais,
      demandasNorm.map(d => ({ ...d, aulas_restantes: d.aulas_semanais })),
      turmaIds,
      turno
    );

    const impossibilidadesHard = [];
    const bloqueiosPedagogicos = [];

    // Capacidade simultânea máxima de um professor quando possui Turmas Unidas genuínas
    const profUnitedCapacity = new Map();
    const descontoUnidasPorProf = new Map();
    for (const b of blocosSimultaneos) {
      if (!b?.permitir_mesmo_prof_simultaneo) continue;
      const counts = new Map();
      for (const it of b.demandas || []) {
        counts.set(it.professor_id, (counts.get(it.professor_id) || 0) + 1);
      }
      for (const [pId, c] of counts.entries()) {
        if (c > 1) {
          profUnitedCapacity.set(pId, Math.max(profUnitedCapacity.get(pId) || 1, c));
          descontoUnidasPorProf.set(
            pId,
            (descontoUnidasPorProf.get(pId) || 0) + (c - 1) * toInt(b.aulas_sincronizadas, 0)
          );
        }
      }
    }

    // 1) Déficit individual de slots disponíveis do professor na semana
    const cargaBrutaProf = new Map();
    for (const d of demandasNorm) {
      cargaBrutaProf.set(d.professor_id, (cargaBrutaProf.get(d.professor_id) || 0) + d.aulas_semanais);
      for (const cp of d.co_professores || []) {
        cargaBrutaProf.set(cp, (cargaBrutaProf.get(cp) || 0) + d.aulas_semanais);
      }
    }

    const exigidaPorProf = new Map();
    const slotsDispPorProf = new Map();

    for (const [pId, bruta] of cargaBrutaProf.entries()) {
      const exigida = Math.max(0, bruta - (descontoUnidasPorProf.get(pId) || 0));
      let slotsDisp = 0;
      const diasTotalmenteBloqueados = [];
      for (const d of diasList) {
        let livDia = 0;
        for (let p = 1; p <= periodosPorDia; p++) {
          if (professorPode(dispoIdx, pId, d, p)) livDia++;
        }
        const tetoCpf = dispoIdx?._interturno?.ativo && dispoIdx?._interturno?.maxAulasDiaModo === "hard" && dispoIdx?._interturno?.maxAulasDiaCpf > 0
          ? Math.max(0, dispoIdx._interturno.maxAulasDiaCpf - (dispoIdx._interturno.cargaOutrosPorDia.get(`${pId}|${d}`) || 0))
          : periodosPorDia;
        const efetivoDia = Math.min(livDia, tetoCpf);
        if (efetivoDia === 0) diasTotalmenteBloqueados.push(d);
        slotsDisp += efetivoDia;
      }
      exigidaPorProf.set(pId, exigida);
      slotsDispPorProf.set(pId, slotsDisp);
      if (exigida > slotsDisp) {
        impossibilidadesHard.push({
          tipo: "DEFICIT_PROFESSOR_SLOTS",
          professor_id: pId,
          aulas_exigidas: exigida,
          slots_disponiveis: slotsDisp,
          deficit: exigida - slotsDisp,
          dias_bloqueados: diasTotalmenteBloqueados,
        });
      }
    }

    // 2) Saturação por (Turma, Disciplina) e Saturação Diária da Turma
    const demandasPorTurma = new Map();
    const cargaTotalTurma = new Map();
    const turmaProfsMap = new Map();
    for (const tId of turmaIds) {
      demandasPorTurma.set(Number(tId), []);
      cargaTotalTurma.set(Number(tId), 0);
      turmaProfsMap.set(Number(tId), new Set());
    }
    for (const d of demandasNorm) {
      const tId = Number(d.turma_id);
      if (!demandasPorTurma.has(tId)) {
        demandasPorTurma.set(tId, []);
        cargaTotalTurma.set(tId, 0);
        turmaProfsMap.set(tId, new Set());
      }
      demandasPorTurma.get(tId).push(d);
      cargaTotalTurma.set(tId, (cargaTotalTurma.get(tId) || 0) + d.aulas_semanais);
      turmaProfsMap.get(tId).add(Number(d.professor_id));
    }

    const slotsLivresProfNoDia = (pId, d) => {
      let c = 0;
      for (let p = 1; p <= periodosPorDia; p++) {
        if (professorPode(dispoIdx, pId, d, p)) c++;
      }
      return c;
    };

    for (const d of demandasNorm) {
      const maxDiaD = getRc02MaxForDisc(rc02Cfg, d.disciplina_id);
      let capComMax = 0;
      let capSemMax = 0;
      for (const dia of diasList) {
        const liv = slotsLivresProfNoDia(d.professor_id, dia);
        capSemMax += liv;
        capComMax += Math.min(maxDiaD, liv);
      }
      if (capSemMax >= d.aulas_semanais && capComMax < d.aulas_semanais) {
        bloqueiosPedagogicos.push({
          tipo: "MAX_DIA_DISCIPLINA_COM_DIAS_BLOQUEADOS",
          turma_id: d.turma_id,
          disciplina_id: d.disciplina_id,
          professor_id: d.professor_id,
          aulas_semanais: d.aulas_semanais,
          max_possivel: capComMax,
          max_dia_atual: maxDiaD,
        });
      }
    }

    for (const [tId, demsT] of demandasPorTurma.entries()) {
      const totT = cargaTotalTurma.get(tId) || 0;
      if (totT > totalSlotsTurno) {
        impossibilidadesHard.push({
          tipo: "TURMA_ACIMA_CAPACIDADE",
          turma_id: tId,
          carga_total: totT,
          capacidade_turno: totalSlotsTurno,
          deficit: totT - totalSlotsTurno,
        });
        continue;
      }
      const minNoDia = Math.max(0, totT - (diasList.length - 1) * periodosPorDia);
      if (minNoDia <= 0) continue;

      const porProf = new Map();
      for (const item of demsT) {
        if (!porProf.has(item.professor_id)) porProf.set(item.professor_id, []);
        porProf.get(item.professor_id).push(item);
      }

      for (const dia of diasList) {
        let capFisicaDia = 0;
        let capComMaxDiscDia = 0;
        const profsBloqueadosDia = [];

        for (const [pId, listaP] of porProf.entries()) {
          const livDia = slotsLivresProfNoDia(pId, dia);
          if (livDia === 0) profsBloqueadosDia.push(pId);
          const somaAulasP = listaP.reduce((acc, x) => acc + x.aulas_semanais, 0);
          const somaMaxDiscP = listaP.reduce(
            (acc, x) => acc + Math.min(x.aulas_semanais, getRc02MaxForDisc(rc02Cfg, x.disciplina_id)),
            0
          );
          capFisicaDia += Math.min(somaAulasP, livDia, periodosPorDia);
          capComMaxDiscDia += Math.min(somaMaxDiscP, livDia, periodosPorDia);
        }

        if (capFisicaDia < minNoDia) {
          impossibilidadesHard.push({
            tipo: "SATURACAO_TURMA_DIA",
            turma_id: tId,
            dia,
            exigido_no_dia: minNoDia,
            maximo_disponivel: capFisicaDia,
            deficit: minNoDia - capFisicaDia,
            professores_bloqueados: profsBloqueadosDia,
          });
        } else if (capComMaxDiscDia < minNoDia) {
          bloqueiosPedagogicos.push({
            tipo: "SATURACAO_TURMA_DIA_MAX_DISCIPLINA",
            turma_id: tId,
            dia,
            exigido_no_dia: minNoDia,
            maximo_com_limite_atual: capComMaxDiscDia,
          });
        }
      }
    }

    // 3) Teorema do Casamento de Hall por (Dia, Período) via Kuhn Maximum Bipartite Matching
    const activeTurmas = Array.from(cargaTotalTurma.entries())
      .filter(([, tot]) => tot > 0)
      .map(([tId]) => tId);

    const hallByDayMap = new Map();

    for (const dia of diasList) {
      for (let per = 1; per <= periodosPorDia; per++) {
        const adj = new Map(); // turmaId -> virtualProfKeys[]
        const virtualToProf = new Map();

        for (const tId of activeTurmas) {
          const vList = [];
          for (const pId of turmaProfsMap.get(tId) || []) {
            if (professorPode(dispoIdx, pId, dia, per)) {
              const cap = profUnitedCapacity.get(pId) || 1;
              for (let c = 0; c < cap; c++) {
                const vKey = `${pId}#${c}`;
                virtualToProf.set(vKey, pId);
                vList.push(vKey);
              }
            }
          }
          adj.set(tId, vList);
        }

        const matchVProfToTurma = new Map();
        const matchedTurmas = new Set();

        function dfsKuhn(tId, visitedV) {
          for (const vKey of adj.get(tId) || []) {
            if (visitedV.has(vKey)) continue;
            visitedV.add(vKey);
            const holderT = matchVProfToTurma.get(vKey);
            if (holderT === undefined || dfsKuhn(holderT, visitedV)) {
              matchVProfToTurma.set(vKey, tId);
              return true;
            }
          }
          return false;
        }

        for (const tId of activeTurmas) {
          if (dfsKuhn(tId, new Set())) {
            matchedTurmas.add(tId);
          }
        }

        const unmatched = activeTurmas.filter(tId => !matchedTurmas.has(tId));
        if (unmatched.length > 0) {
          // Extrai o subconjunto violado exato de Hall (Z_T de turmas vs Z_P de professores disponíveis)
          const zTurmas = new Set(unmatched);
          const zVProfs = new Set();
          const queue = [...unmatched];
          while (queue.length > 0) {
            const curT = queue.shift();
            for (const vKey of adj.get(curT) || []) {
              if (!zVProfs.has(vKey)) {
                zVProfs.add(vKey);
                const nextT = matchVProfToTurma.get(vKey);
                if (nextT !== undefined && !zTurmas.has(nextT)) {
                  zTurmas.add(nextT);
                  queue.push(nextT);
                }
              }
            }
          }

          const zTurmasArr = Array.from(zTurmas).sort((a, b) => a - b);
          const folgaMaxZT = zTurmasArr.reduce(
            (acc, tId) => acc + Math.max(0, totalSlotsTurno - (cargaTotalTurma.get(tId) || 0)),
            0
          );
          const exigidoMin = zTurmasArr.length - folgaMaxZT;
          const disponivelCap = zVProfs.size;

          if (exigidoMin > disponivelCap) {
            const profsExcluir = new Set();
            const profsInterturno = new Set();
            for (const tId of zTurmasArr) {
              for (const pId of turmaProfsMap.get(tId) || []) {
                if (!professorPodeDispoPura(dispoIdx, pId, dia, per)) {
                  profsExcluir.add(pId);
                } else if (professorBloqueadoPorInterturno(dispoIdx, pId, dia, per)) {
                  profsInterturno.add(pId);
                }
              }
            }

            const sigKey = `${dia}|${zTurmasArr.join(",")}`;
            if (!hallByDayMap.has(sigKey)) {
              hallByDayMap.set(sigKey, {
                tipo: "GARGALO_COLETIVO_HALL",
                dia,
                periodos: [],
                turmas_afetadas: zTurmasArr,
                turmas_exigidas_simultaneas: exigidoMin,
                professores_disponiveis: disponivelCap,
                deficit_por_horario: exigidoMin - disponivelCap,
                professores_bloqueados_excluir: new Set(),
                professores_bloqueados_interturno: new Set(),
              });
            }
            const entry = hallByDayMap.get(sigKey);
            entry.periodos.push(per);
            if (exigidoMin - disponivelCap > entry.deficit_por_horario) {
              entry.deficit_por_horario = exigidoMin - disponivelCap;
            }
            for (const p of profsExcluir) entry.professores_bloqueados_excluir.add(p);
            for (const p of profsInterturno) entry.professores_bloqueados_interturno.add(p);
          }
        }
      }
    }

    for (const h of hallByDayMap.values()) {
      impossibilidadesHard.push({
        ...h,
        professores_bloqueados_excluir: Array.from(h.professores_bloqueados_excluir),
        professores_bloqueados_interturno: Array.from(h.professores_bloqueados_interturno),
      });
    }

    // 4) Janela comum de Polos Simultâneos
    for (const b of blocosSimultaneos) {
      const items = b.demandas || [];
      if (items.length < 2) continue;
      const allProfsPolo = uniq([
        ...items.map(it => Number(it.professor_id)),
        ...items.flatMap(it => (it.co_professores || []).map(Number)),
      ]).filter(Boolean);

      let slotsComuns = 0;
      const profsComBloqueio = new Set();
      for (const dia of diasList) {
        for (let per = 1; per <= periodosPorDia; per++) {
          let okAll = true;
          for (const pId of allProfsPolo) {
            if (!professorPode(dispoIdx, pId, dia, per)) {
              okAll = false;
              profsComBloqueio.add(pId);
            }
          }
          if (okAll) slotsComuns++;
        }
      }
      const exigidoPolo = toInt(b.aulas_sincronizadas, 0);
      if (exigidoPolo > 0 && slotsComuns < exigidoPolo) {
        impossibilidadesHard.push({
          tipo: "POLO_SEM_JANELA_COMUM",
          bloco_nome: b.nome,
          aulas_exigidas: exigidoPolo,
          janelas_comuns_livres: slotsComuns,
          deficit: exigidoPolo - slotsComuns,
          professores_bloqueados: Array.from(profsComBloqueio),
        });
      }
    }

    // 5) Conflito Matemático Modulação × Polo Simultâneo (Ociosidade Forçada de Professor 30/30):
    // Quando 100% (ou quase 100%) das turmas de um professor P (ex.: 30/30h em 9º A..E) pertencem a um Polo Simultâneo B
    // no qual P NÃO leciona, durante as H aulas do Polo B todas as turmas de P ficam ocupadas ao mesmo tempo,
    // forçando P a ficar ocioso por max(0, H_ativo - aulas_fora_do_polo) horários na semana!
    const hardPolosMeta = [];
    for (const b of blocosSimultaneos) {
      if (b.modo === "soft") continue;
      const exigidoPolo = toInt(b.aulas_sincronizadas, 0);
      const items = b.demandas || [];
      if (exigidoPolo <= 0 || items.length < 2) continue;

      const turmasArr = uniq(items.map(it => Number(it.turma_id))).filter(Boolean).sort((x, y) => x - y);
      const profsSet = new Set(
        uniq([
          ...items.map(it => Number(it.professor_id)),
          ...items.flatMap(it => (it.co_professores || []).map(Number)),
          ...(b.professores_extras_bloqueados || []).map(Number),
        ]).filter(Boolean)
      );

      const validSlots = new Set();
      for (const dia of diasList) {
        for (let per = 1; per <= periodosPorDia; per++) {
          let okAll = true;
          for (const q of profsSet) {
            if (!professorPode(dispoIdx, q, dia, per)) {
              okAll = false;
              break;
            }
          }
          if (okAll) validSlots.add(`${dia}|${per}`);
        }
      }

      hardPolosMeta.push({
        nome: b.nome,
        aulas: exigidoPolo,
        turmasArr,
        turmasKey: turmasArr.join(","),
        turmasSet: new Set(turmasArr),
        profsSet,
        validSlots,
      });
    }

    if (hardPolosMeta.length > 0) {
      for (const [pId, exigida] of exigidaPorProf.entries()) {
        const slotsDisp = slotsDispPorProf.get(pId) ?? totalSlotsTurno;
        if (exigida <= 0 || exigida > slotsDisp) continue;

        const gruposPorTurmas = new Map();
        for (const pm of hardPolosMeta) {
          if (pm.profsSet.has(pId)) continue;
          if (!gruposPorTurmas.has(pm.turmasKey)) {
            gruposPorTurmas.set(pm.turmasKey, {
              turmasArr: pm.turmasArr,
              turmasSet: pm.turmasSet,
              nomes: [],
              totalAulasPolo: 0,
              unionValidSlots: new Set(),
            });
          }
          const grp = gruposPorTurmas.get(pm.turmasKey);
          grp.nomes.push(pm.nome);
          grp.totalAulasPolo += pm.aulas;
          for (const sk of pm.validSlots) grp.unionValidSlots.add(sk);
        }

        for (const grp of gruposPorTurmas.values()) {
          if (grp.unionValidSlots.size === 0) continue;
          let absorvidosEmIndisp = 0;
          for (const sk of grp.unionValidSlots) {
            const [dStr, pStr] = sk.split("|");
            if (!professorPode(dispoIdx, pId, Number(dStr), Number(pStr))) {
              absorvidosEmIndisp++;
            }
          }
          const sobreposicaoAtiva = Math.max(0, grp.totalAulasPolo - absorvidosEmIndisp);
          if (sobreposicaoAtiva <= 0) continue;

          let aulasForaDoPolo = 0;
          const turmasProfNoPolo = new Set();
          for (const d of demandasNorm) {
            const ehProf = Number(d.professor_id) === pId || (d.co_professores || []).map(Number).includes(pId);
            if (!ehProf) continue;
            if (grp.turmasSet.has(Number(d.turma_id))) {
              turmasProfNoPolo.add(Number(d.turma_id));
            } else {
              aulasForaDoPolo += d.aulas_semanais;
            }
          }

          if (turmasProfNoPolo.size === 0) continue;
          const ociosidadeForcada = Math.max(0, sobreposicaoAtiva - aulasForaDoPolo);
          const maxPossivelComPolo = Math.max(0, slotsDisp - ociosidadeForcada);

          if (exigida > maxPossivelComPolo) {
            impossibilidadesHard.push({
              tipo: "CONFLITO_MODULACAO_POLO_SIMULTANEO",
              professor_id: pId,
              aulas_exigidas: exigida,
              slots_disponiveis: slotsDisp,
              maximo_possivel_com_polo: maxPossivelComPolo,
              deficit: exigida - maxPossivelComPolo,
              ociosidade_forcada: ociosidadeForcada,
              aulas_fora_do_polo: aulasForaDoPolo,
              aulas_polo: grp.totalAulasPolo,
              bloco_nomes: grp.nomes,
              turmas_polo: grp.turmasArr,
              turmas_professor_no_polo: Array.from(turmasProfNoPolo).sort((a, b) => a - b),
            });
          }
        }
      }
    }

    // 6) Auditoria Matemática Exata de Aulas Duplas Obrigatórias por Professor (🔒 Obrigatório & Teorema 3+3 do Recreio + Pivôs #2/#5)
    const bloqueiosDuplasObrigatorias = [];
    const pairGovAudit = buildPairGovernanceIndex(rawRegrasGerais, turno, periodosPorDia);
    const prefsAudit = payload?.preferencias || null;

    const poloPairsAuditSet = new Set();
    const hardPolo2hPairsByTurma = new Map();
    for (const b of blocosSimultaneos) {
      if (b.modo === "soft") continue;
      const syncPairs = Math.floor(toInt(b.aulas_sincronizadas, 0) / 2);
      for (const it of b.demandas || []) {
        poloPairsAuditSet.add(`${it.turma_id}|${it.disciplina_id}`);
        if (syncPairs > 0) {
          hardPolo2hPairsByTurma.set(
            Number(it.turma_id),
            (hardPolo2hPairsByTurma.get(Number(it.turma_id)) || 0) + syncPairs
          );
        }
      }
    }

    const paresObrigPorProf = new Map();
    const demsObrigPorTurma = new Map();
    for (const d of demandasNorm) {
      if (Array.isArray(d.co_professores) && d.co_professores.length > 0) continue;
      if (poloPairsAuditSet.has(`${d.turma_id}|${d.disciplina_id}`)) continue;
      if (getModoAulasDuplasProfessor(prefsAudit, d.professor_id, rawRegrasGerais) !== "obrigatorio") continue;
      const nPares = Math.floor((d.aulas_semanais || 0) / 2);
      if (nPares <= 0) continue;
      const pId = Number(d.professor_id);
      const tId = Number(d.turma_id);
      paresObrigPorProf.set(pId, (paresObrigPorProf.get(pId) || 0) + nPares);
      if (!demsObrigPorTurma.has(tId)) demsObrigPorTurma.set(tId, []);
      demsObrigPorTurma.get(tId).push({ professor_id: pId, disciplina_id: Number(d.disciplina_id), pares: nPares });
    }

    // 6A) Déficit Individual de Janelas Duplas Disjuntas (2h) do Professor na Semana
    for (const [pId, paresExigidos] of paresObrigPorProf.entries()) {
      let janelasAtuais = 0;
      let janelasComRecreio = 0;

      for (const dia of diasList) {
        const tetoCpf =
          dispoIdx?._interturno?.ativo &&
          dispoIdx?._interturno?.maxAulasDiaModo === "hard" &&
          dispoIdx?._interturno?.maxAulasDiaCpf > 0
            ? Math.max(0, dispoIdx._interturno.maxAulasDiaCpf - (dispoIdx._interturno.cargaOutrosPorDia.get(`${pId}|${dia}`) || 0))
            : periodosPorDia;
        const maxPairsByCpf = Math.floor(tetoCpf / 2);

        let capDiaAtual = 0;
        let p = 1;
        while (p < periodosPorDia) {
          if (
            professorPode(dispoIdx, pId, dia, p) &&
            professorPode(dispoIdx, pId, dia, p + 1) &&
            !isPairBlockedForProf(pairGovAudit, p, prefsAudit, pId, rawRegrasGerais)
          ) {
            capDiaAtual++;
            p += 2;
          } else {
            p += 1;
          }
        }
        janelasAtuais += Math.min(capDiaAtual, maxPairsByCpf);

        let capDiaComRec = 0;
        let q = 1;
        while (q < periodosPorDia) {
          const qInfo = pairGovAudit.getPairInfo(q);
          const blockedEvenWithRecreio = pairGovAudit.isPairBlocked(q) && !qInfo?.cortaRecreio;
          if (
            !blockedEvenWithRecreio &&
            professorPode(dispoIdx, pId, dia, q) &&
            professorPode(dispoIdx, pId, dia, q + 1)
          ) {
            capDiaComRec++;
            q += 2;
          } else {
            q += 1;
          }
        }
        janelasComRecreio += Math.min(capDiaComRec, maxPairsByCpf);
      }

      if (paresExigidos > janelasAtuais) {
        bloqueiosDuplasObrigatorias.push({
          tipo: "DEFICIT_JANELAS_DUPLAS_PROFESSOR",
          professor_id: pId,
          pares_exigidos: paresExigidos,
          janelas_duplas_atuais: janelasAtuais,
          janelas_duplas_com_recreio: janelasComRecreio,
          deficit_pares: paresExigidos - janelasAtuais,
          resolve_com_recreio: janelasComRecreio >= paresExigidos,
          autoriza_recreio_atual: professorAutorizaDuplaRecreio(prefsAudit, pId, rawRegrasGerais),
          recreio_inicio: pairGovAudit.intAfter,
          recreio_fim: pairGovAudit.intAfter > 0 ? pairGovAudit.intAfter + 1 : 0,
        });
      }
    }

    // 6B) Saturação Semanal de Pares 2h Obrigatórios na Mesma Turma (ex.: > 10 pares sem recreio num turno 3+3)
    let capDiaTurmaSemRecreio = 0;
    {
      let p = 1;
      while (p < periodosPorDia) {
        if (!pairGovAudit.isPairBlocked(p)) {
          capDiaTurmaSemRecreio++;
          p += 2;
        } else {
          p += 1;
        }
      }
    }
    let capDiaTurmaComRecreio = 0;
    {
      let p = 1;
      while (p < periodosPorDia) {
        const pInfo = pairGovAudit.getPairInfo(p);
        const blockedNonRec = pairGovAudit.isPairBlocked(p) && !pInfo?.cortaRecreio;
        if (!blockedNonRec) {
          capDiaTurmaComRecreio++;
          p += 2;
        } else {
          p += 1;
        }
      }
    }
    const capSemanaTurmaSemRecreio = capDiaTurmaSemRecreio * diasList.length;
    const capSemanaTurmaComRecreio = capDiaTurmaComRecreio * diasList.length;
    const ganhoMaxRecreioSemanaTurma = Math.max(0, capSemanaTurmaComRecreio - capSemanaTurmaSemRecreio);

    for (const tId of activeTurmas) {
      const listaObrigT = demsObrigPorTurma.get(tId) || [];
      const paresPoloT = hardPolo2hPairsByTurma.get(tId) || 0;
      const paresObrigTurma = listaObrigT.reduce((acc, x) => acc + x.pares, 0) + paresPoloT;
      if (paresObrigTurma <= capSemanaTurmaSemRecreio) continue;

      let paresComRecreioAutT = 0;
      const candidatosRecreioT = [];
      for (const item of listaObrigT) {
        if (professorAutorizaDuplaRecreio(prefsAudit, item.professor_id, rawRegrasGerais)) {
          paresComRecreioAutT += item.pares;
        } else if (!candidatosRecreioT.includes(item.professor_id)) {
          candidatosRecreioT.push(item.professor_id);
        }
      }

      const capEfetivaT = capSemanaTurmaSemRecreio + Math.min(ganhoMaxRecreioSemanaTurma, paresComRecreioAutT);
      if (paresObrigTurma > capEfetivaT) {
        bloqueiosDuplasObrigatorias.push({
          tipo: "SATURACAO_PARES_TURMA_SEMANA",
          turma_id: tId,
          pares_obrigatorios_exigidos: paresObrigTurma,
          capacidade_atual_pares: capEfetivaT,
          capacidade_max_com_recreio: capSemanaTurmaComRecreio,
          deficit_pares: paresObrigTurma - capEfetivaT,
          resolve_com_recreio: paresObrigTurma <= capSemanaTurmaComRecreio && candidatosRecreioT.length > 0,
          professores_candidatos_recreio: candidatosRecreioT,
          professores_obrigatorios_turma: uniq(listaObrigT.map(x => x.professor_id)),
          recreio_inicio: pairGovAudit.intAfter,
          recreio_fim: pairGovAudit.intAfter > 0 ? pairGovAudit.intAfter + 1 : 0,
        });
      }
    }

    // 6C) Teorema da Congestão dos Horários Pivôs (#2 e #5 em turnos 3+3):
    // Em todo segmento contíguo de até 3 aulas sem atravessar o recreio (ex.: [1,2,3] e [4,5,6]),
    // qualquer dupla 2h ocupa obrigatoriamente o horário central do segmento (#2 ou #5).
    if (paresObrigPorProf.size > 0 && activeTurmas.length >= 2) {
      const segments = [];
      let segStart = 1;
      for (let p = 1; p < periodosPorDia; p++) {
        if (pairGovAudit.isPairBlocked(p)) {
          segments.push([segStart, p]);
          segStart = p + 1;
        }
      }
      segments.push([segStart, periodosPorDia]);

      const allSegsAtMost3 = segments.every(([a, b]) => b - a + 1 <= 3);
      if (allSegsAtMost3) {
        const pivotSet = new Set();
        for (const [a, b] of segments) {
          const len = b - a + 1;
          if (len === 2 || len === 3) {
            pivotSet.add(b - 1);
          }
        }

        if (pivotSet.size > 0) {
          const totalPivotCellsShift = activeTurmas.length * diasList.length * pivotSet.size;
          const totalObrigPairsShift =
            Array.from(paresObrigPorProf.values()).reduce((acc, v) => acc + v, 0) +
            Array.from(hardPolo2hPairsByTurma.values()).reduce((acc, v) => acc + v, 0);

          let maxRecreioEscapeShift = 0;
          if (
            pairGovAudit.bloquearRecreio &&
            pairGovAudit.intAfter > 0 &&
            pairGovAudit.intAfter < periodosPorDia
          ) {
            for (const [pId, nP] of paresObrigPorProf.entries()) {
              if (professorAutorizaDuplaRecreio(prefsAudit, pId, rawRegrasGerais)) {
                maxRecreioEscapeShift += nP;
              }
            }
            maxRecreioEscapeShift = Math.min(maxRecreioEscapeShift, activeTurmas.length * diasList.length);
          }

          const minNonRecreioMandatoryPairs = Math.max(0, totalObrigPairsShift - maxRecreioEscapeShift);
          let totalForcedPivotLessons = 0;
          const profsAltaCargaAfetados = [];

          for (const [pId, exigida] of exigidaPorProf.entries()) {
            const paresObProf = paresObrigPorProf.get(pId) || 0;
            const nonPairLessons = Math.max(0, exigida - paresObProf * 2);
            if (nonPairLessons <= 0) continue;

            let availOutsidePivots = 0;
            for (const dia of diasList) {
              for (let per = 1; per <= periodosPorDia; per++) {
                if (pivotSet.has(per)) continue;
                if (professorPode(dispoIdx, pId, dia, per)) availOutsidePivots++;
              }
            }
            const forcedOnPivots = Math.max(0, nonPairLessons - availOutsidePivots);
            if (forcedOnPivots > 0) {
              totalForcedPivotLessons += forcedOnPivots;
              profsAltaCargaAfetados.push(pId);
            }
          }

          if (minNonRecreioMandatoryPairs + totalForcedPivotLessons > totalPivotCellsShift) {
            bloqueiosDuplasObrigatorias.push({
              tipo: "CONGESTAO_PIVOS_DUPLAS_TURNO",
              horarios_pivos: Array.from(pivotSet).sort((a, b) => a - b),
              total_celulas_pivo: totalPivotCellsShift,
              pares_obrigatorios_sem_recreio: minNonRecreioMandatoryPairs,
              aulas_avulsas_forcadas_nos_pivos: totalForcedPivotLessons,
              deficit_pivos: minNonRecreioMandatoryPairs + totalForcedPivotLessons - totalPivotCellsShift,
              professores_obrigatorios: Array.from(paresObrigPorProf.keys()),
              professores_alta_carga_afetados: profsAltaCargaAfetados,
              recreio_inicio: pairGovAudit.intAfter,
              recreio_fim: pairGovAudit.intAfter > 0 ? pairGovAudit.intAfter + 1 : 0,
            });
          }
        }
      }
    }

    return {
      possui_bloqueio_hard: impossibilidadesHard.length > 0,
      impossibilidades_hard: impossibilidadesHard,
      possui_bloqueio_duplas_obrigatorias: bloqueiosDuplasObrigatorias.length > 0,
      bloqueios_duplas_obrigatorias: bloqueiosDuplasObrigatorias,
      bloqueios_pedagogicos: bloqueiosPedagogicos,
    };
  }

  /**
   * MOTOR DE DIAGNÓSTICO E SUGESTÕES 100% CERTEIRAS — PLANO v3.0 (ESCADA LÓGICA DE 5 DEGRAUS):
   *  - Hierarquia estrita de custo institucional (horários 'Excluir' dos professores são blindados e NUNCA tocados nos Degraus 1 a 3);
   *  - Micro-exceção cirúrgica por dupla individual (inclusive detectando dupla de um 3º professor que destrava a Cadeia de Kempe);
   *  - Proibição absoluta de sugestões parciais (< 100%) ou genéricas ("Mudar 20 professores");
   *  - Orçamento multi-start escalado automaticamente para grades grandes (600+ aulas com professores 30/30).
   */
  function buildDiagnosticoCerteiroUrania(payload, baseResult, onDiagProgress = null) {
    const baseNaoAloc = toInt(baseResult?.metrics?.aulas_nao_alocadas, 0);
    const baseObrigFaltantes =
      toInt(baseResult?.metrics?.pares_obrigatorios_faltantes, 0) +
      toInt(baseResult?.metrics?.duplas_obrigatorias_prof_faltantes, 0);
    const demandaTotal = toInt(baseResult?.metrics?.aulas_demanda, 0);

    const auditoria = auditarImpossibilidadeMatematica(payload);
    const solucoesComprovadas = [];

    if (baseNaoAloc === 0 && baseObrigFaltantes === 0) {
      return {
        ...auditoria,
        solucoes_comprovadas: [],
        diagnostico_indisponibilidade: null,
      };
    }

    const cpOrig = payload?.config_pedagogica || payload?.configPedagogica || {};
    const rgOrig = sanitizeRegrasGeraisInput(cpOrig?.regras_gerais) || {};
    const turnoKey = String(payload?.turno || "matutino").toLowerCase();
    const diasList =
      Array.isArray(payload?.dias_semana) && payload.dias_semana.length > 0
        ? payload.dias_semana.map(Number).filter(n => n >= 1 && n <= 6)
        : [1, 2, 3, 4, 5];
    const periodosPorDia = clamp(toInt(payload?.periodos_por_dia, 6), 1, 12);

    const diagGlobalStart = Date.now();
    const isLargeGrid = demandaTotal >= 350;
    const globalDiagBudgetMs = isLargeGrid ? 7500 : 2800;
    const primaryProbeRuns = isLargeGrid ? 10 : 10;
    const primaryProbeBudgetMs = isLargeGrid ? 2400 : 900;
    const secondaryProbeRuns = isLargeGrid ? 6 : 8;
    const secondaryProbeBudgetMs = isLargeGrid ? 1200 : 500;

    const DIAS_PT = { 1: "Segunda", 2: "Terça", 3: "Quarta", 4: "Quinta", 5: "Sexta", 6: "Sábado" };

    // Mapas de nomes (Professores, Turmas e Disciplinas) para mensagens nominais ultra-específicas
    const profNameLookup = new Map();
    if (payload?._nomes_professores && typeof payload._nomes_professores === "object") {
      for (const [k, v] of Object.entries(payload._nomes_professores)) {
        if (v) profNameLookup.set(toInt(k, 0), String(v));
      }
    }
    for (const p of Array.isArray(payload?.professores) ? payload.professores : []) {
      const pid = toInt(p?.id ?? p?.professor_id, 0);
      if (pid && !profNameLookup.has(pid)) {
        profNameLookup.set(pid, String(p.apelido || p.nome || `Prof. ${pid}`));
      }
    }

    const turmaNameLookup = new Map();
    if (payload?._nomes_turmas && typeof payload._nomes_turmas === "object") {
      for (const [k, v] of Object.entries(payload._nomes_turmas)) {
        if (v) turmaNameLookup.set(toInt(k, 0), String(v));
      }
    }
    for (const t of Array.isArray(payload?.turmas) ? payload.turmas : []) {
      const tid = toInt(t?.id ?? t?.turma_id, 0);
      if (tid && !turmaNameLookup.has(tid)) {
        turmaNameLookup.set(tid, String(t.nome || t.turma_nome || `Turma ${tid}`));
      }
    }

    const discNameLookup = new Map();
    if (payload?._nomes_disciplinas && typeof payload._nomes_disciplinas === "object") {
      for (const [k, v] of Object.entries(payload._nomes_disciplinas)) {
        if (v) discNameLookup.set(toInt(k, 0), String(v));
      }
    }
    for (const dc of Array.isArray(payload?.disciplinas) ? payload.disciplinas : []) {
      const did = toInt(dc?.id ?? dc?.disciplina_id, 0);
      if (did && !discNameLookup.has(did)) {
        discNameLookup.set(did, String(dc.nome || dc.disciplina_nome || `Disc. ${did}`));
      }
    }

    for (const m of Array.isArray(payload?.modulacao) ? payload.modulacao : []) {
      const pid = toInt(m?.professor_id, 0);
      const tid = toInt(m?.turma_id, 0);
      const did = toInt(m?.disciplina_id, 0);
      if (pid && m?.professor_nome && !profNameLookup.has(pid)) profNameLookup.set(pid, String(m.professor_nome));
      if (tid && m?.turma_nome && !turmaNameLookup.has(tid)) turmaNameLookup.set(tid, String(m.turma_nome));
      if (did && m?.disciplina_nome && !discNameLookup.has(did)) discNameLookup.set(did, String(m.disciplina_nome));
    }

    const getProfName = (pId) => profNameLookup.get(Number(pId)) || `Prof. ${pId}`;
    const getTurmaName = (tId) => turmaNameLookup.get(Number(tId)) || `Turma ${tId}`;
    const getDiscName = (dId) => discNameLookup.get(Number(dId)) || `Disc. ${dId}`;

    const isClean100Result = (res) =>
      Boolean(
        res &&
          toInt(res.metrics?.aulas_nao_alocadas, 999) === 0 &&
          toInt(res.metrics?.violacoes_indisponibilidade, 999) === 0 &&
          toInt(res.metrics?.violacoes_capacidade_salas, 999) === 0 &&
          toInt(res.metrics?.violacoes_blocos_simultaneos, 999) === 0 &&
          toInt(res.metrics?.violacoes_pares_bloqueados, 999) === 0 &&
          toInt(res.metrics?.pares_obrigatorios_faltantes, 999) === 0 &&
          toInt(res.metrics?.duplas_obrigatorias_prof_faltantes, 999) === 0
      );

    function sanitizeInternalProbeFlagsFromResult(res) {
      if (!res) return res;
      return res;
    }

    function runProbeMultiStart(
      probePayload,
      maxRuns = primaryProbeRuns,
      budgetMs = primaryProbeBudgetMs,
      options = {}
    ) {
      const {
        acceptFn = isClean100Result,
        rank100Fn = null,
        optimalPenaltyStop = 1,
        max100Samples = 3,
        phaseLabel = "diagnostico_certeiro",
      } = options;

      const probeStrategies = [
        "dsatur_slack",
        "dsatur_slack",
        "scarce_first",
        "dsatur_slack",
        "scarce_first",
        "group_turma",
        "random",
      ];
      const t0 = Date.now();
      let bestOverall = null;
      let bestOverallQ = -Infinity;
      let best100 = null;
      let best100Penalty = Infinity;
      let best100Q = -Infinity;
      let found100Count = 0;

      for (let r = 0; r < maxRuns; r++) {
        if (r >= 2 && (Date.now() - t0 >= budgetMs || Date.now() - diagGlobalStart >= globalDiagBudgetMs)) break;
        if (typeof onDiagProgress === "function" && r % 3 === 0) {
          onDiagProgress(phaseLabel);
        }
        const st = probeStrategies[r % probeStrategies.length];
        const res = runGreedySolver(probePayload, r > 0, st);
        const q = res.metrics?.qualidade_score ?? 0;

        if (!bestOverall || q > bestOverallQ) {
          bestOverall = res;
          bestOverallQ = q;
        }

        if (acceptFn(res)) {
          found100Count++;
          const penalty = typeof rank100Fn === "function" ? rank100Fn(res) : 0;
          if (!best100 || penalty < best100Penalty || (penalty === best100Penalty && q > best100Q)) {
            best100 = res;
            best100Penalty = penalty;
            best100Q = q;
          }
          if (penalty <= optimalPenaltyStop || found100Count >= max100Samples) {
            break;
          }
        }
      }

      return best100 || bestOverall;
    }

    function clonePayloadWithRegras(patchRg, extraPayloadPatch = {}) {
      const nextRg = { ...rgOrig, ...patchRg };
      const nextRegras = { ...(cpOrig?.regras || {}) };
      if (patchRg.max_aulas_mesmo_dia) {
        nextRegras.rc01_distribuicao_disciplina = {
          modo: "hard",
          max_consecutivas: patchRg.max_aulas_mesmo_dia,
        };
        nextRegras.rc02_max_por_dia_disciplina = {
          modo: "hard",
          max_por_dia_padrao: patchRg.max_aulas_mesmo_dia,
          bloqueio_hard: true,
        };
      }
      return {
        ...payload,
        ...extraPayloadPatch,
        config_pedagogica: {
          ...cpOrig,
          regras: nextRegras,
          regras_gerais: nextRg,
        },
      };
    }

    const paresAtuais = Array.isArray(rgOrig.pares_duplas_governanca) ? rgOrig.pares_duplas_governanca : [];
    const temParesObrigatorios = paresAtuais.some(p => String(p?.modo || "").toLowerCase() === "obrigatorio");
    const proibirSeparadasAtivo = rgOrig.proibir_aulas_separadas_mesmo_dia !== false;
    const maxDiaAtual = clamp(toInt(rgOrig.max_aulas_mesmo_dia ?? 2, 2), 1, 6);
    const bloquearRecreioAtivo = rgOrig.bloquear_duplas_no_recreio !== false;
    const temFixosAtivos = Array.isArray(payload?.slots_fixos) && payload.slots_fixos.length > 0;
    const rm = baseResult?.diagnostico?.resumo_motivos || {};
    const temInterturnoHard =
      (rm.RESTRICAO_INTERTURNO_CPF || 0) > 0 ||
      rgOrig?.interturno_regras?.interjornada_modo === "hard" ||
      rgOrig?.interturno_regras?.max_aulas_dia_modo === "hard";
    const temSalasHard =
      (rm.SEM_SALA_DISPONIVEL || 0) > 0 ||
      (Array.isArray(rgOrig?.recursos_fisicos) && rgOrig.recursos_fisicos.some(r => r?.ativo !== false && r?.modo !== "soft"));

    const pairGovDiag = buildPairGovernanceIndex(rgOrig, turnoKey, periodosPorDia);
    const demandasDiag = normalizeDemandas(payload);
    const obrigProfsSet = new Set();
    const obrigPairsCountMap = new Map();
    for (const d of demandasDiag) {
      if (Array.isArray(d.co_professores) && d.co_professores.length > 0) continue;
      const pId = Number(d.professor_id);
      if (getModoAulasDuplasProfessor(payload?.preferencias, pId, rgOrig) === "obrigatorio") {
        obrigProfsSet.add(pId);
        obrigPairsCountMap.set(pId, (obrigPairsCountMap.get(pId) || 0) + Math.floor((d.aulas_semanais || 0) / 2));
      }
    }

    /**
     * Inspeciona uma grade 100% fechada e extrai com precisão cirúrgica:
     *  1) Quais duplas individuais de professores 🔒 Obrigatórios precisaram virar 2 × 1h (professor, turma, disciplina);
     *  2) Quais duplas individuais precisaram atravessar o intervalo (#3-#4) (professor, turma, disciplina, dia);
     *  3) O patch mínimo não-destrutivo de micro-cotas (`folga_pares_obrigatorios` / `max_duplas_recreio`) para persistência 1-clique.
     */
    function extractExactMicroDiffFrom100Grid(resGrid) {
      const gpt = resGrid?.grade_por_turma || {};
      const intAfter = pairGovDiag.intAfter;
      const todasDuplasRecreio = [];
      const novasDuplasRecreio = [];
      const recCountByProf = new Map();

      if (bloquearRecreioAtivo && intAfter > 0 && intAfter < periodosPorDia) {
        for (const [tIdStr, tGrade] of Object.entries(gpt)) {
          const tId = toInt(tIdStr, 0);
          if (!tId || !tGrade) continue;
          for (const dia of diasList) {
            const row = tGrade[dia] || {};
            const c1 = row[intAfter];
            const c2 = row[intAfter + 1];
            if (!c1 || !c2 || (c1.locked && c2.locked)) continue;
            if (Number(c1.disciplina_id) !== Number(c2.disciplina_id)) continue;
            const pId = Number(c1.professor_id);
            const itemRec = {
              professor_id: pId,
              turma_id: tId,
              disciplina_id: Number(c1.disciplina_id),
              dia: Number(dia),
              inicio: intAfter,
              fim: intAfter + 1,
            };
            todasDuplasRecreio.push(itemRec);
            const prevCount = recCountByProf.get(pId) || 0;
            recCountByProf.set(pId, prevCount + 1);

            const jaAut = professorAutorizaDuplaRecreio(payload?.preferencias, pId, rgOrig);
            const maxAnt = jaAut ? getMaxDuplasRecreioProf(payload?.preferencias, pId, rgOrig) : -1;
            const jaCoberto = jaAut && (maxAnt === 0 || prevCount + 1 <= maxAnt);
            if (!jaCoberto) {
              novasDuplasRecreio.push(itemRec);
            }
          }
        }
      }

      const quebrasBrutas = [];
      const quebrasPorProf = new Map();

      for (const dem of demandasDiag) {
        if (Array.isArray(dem.co_professores) && dem.co_professores.length > 0) continue;
        const pId = Number(dem.professor_id);
        if (!obrigProfsSet.has(pId)) continue;
        const metaPares = Math.floor((dem.aulas_semanais || 0) / 2);
        if (metaPares <= 0) continue;

        const tGrade = gpt[dem.turma_id];
        let paresAlocados = 0;
        let totalAulasAloc = 0;
        let pinosIsolados = 0;

        if (tGrade) {
          for (const dia of diasList) {
            const row = tGrade[dia] || {};
            const ps = [];
            for (let p = 1; p <= periodosPorDia; p++) {
              const c = row[p];
              if (c && Number(c.disciplina_id) === Number(dem.disciplina_id)) {
                ps.push({ p, locked: Boolean(c.locked) });
                totalAulasAloc++;
              }
            }
            if (ps.length === 1 && ps[0].locked) {
              pinosIsolados++;
            } else if (ps.length >= 2) {
              let idx = 0;
              while (idx < ps.length - 1) {
                // Conta todo par adjacente (pares no recreio já são contabilizados separadamente em `novasDuplasRecreio`)
                if (ps[idx + 1].p === ps[idx].p + 1) {
                  paresAlocados++;
                  idx += 2;
                } else {
                  idx += 1;
                }
              }
            }
          }
        }

        const isentosManual =
          totalAulasAloc >= (dem.aulas_semanais || 0) && pinosIsolados >= 2
            ? Math.floor(pinosIsolados / 2)
            : 0;
        const metaEfetiva = Math.max(0, metaPares - isentosManual);
        const paresMantidos = Math.min(metaEfetiva, paresAlocados);
        const paresAbertos = Math.max(0, metaEfetiva - paresMantidos);

        if (paresAbertos > 0) {
          const itemQ = {
            professor_id: pId,
            turma_id: Number(dem.turma_id),
            disciplina_id: Number(dem.disciplina_id),
            pares_meta: metaEfetiva,
            pares_mantidos: paresMantidos,
            pares_abertos: paresAbertos,
          };
          quebrasBrutas.push(itemQ);
          if (!quebrasPorProf.has(pId)) {
            quebrasPorProf.set(pId, { totalAbertos: 0, turmas: [], itens: [] });
          }
          const entry = quebrasPorProf.get(pId);
          entry.totalAbertos += paresAbertos;
          entry.turmas.push(Number(dem.turma_id));
          entry.itens.push(itemQ);
        }
      }

      const novasQuebrasItens = [];
      let novasQuebrasTotal = 0;
      for (const [pId, entry] of quebrasPorProf.entries()) {
        const folgaAnt = getFolgaParesObrigatoriosProf(payload?.preferencias, pId, rgOrig);
        if (entry.totalAbertos > folgaAnt) {
          let faltaRegistrar = entry.totalAbertos - folgaAnt;
          novasQuebrasTotal += faltaRegistrar;
          for (const it of entry.itens) {
            if (faltaRegistrar <= 0) break;
            const qtdNova = Math.min(it.pares_abertos, faltaRegistrar);
            novasQuebrasItens.push({ ...it, pares_abertos: qtdNova });
            faltaRegistrar -= qtdNova;
          }
        }
      }

      const recreioPorProf = new Map();
      for (const rItem of todasDuplasRecreio) {
        if (!recreioPorProf.has(rItem.professor_id)) {
          recreioPorProf.set(rItem.professor_id, { total: 0, turmas: [] });
        }
        const st = recreioPorProf.get(rItem.professor_id);
        st.total++;
        st.turmas.push(rItem.turma_id);
      }
      const profsComNovoRecreio = new Set(novasDuplasRecreio.map(x => x.professor_id));

      const affectedProfs = uniq([
        ...Array.from(quebrasPorProf.keys()).filter(
          pId => (quebrasPorProf.get(pId)?.totalAbertos || 0) > getFolgaParesObrigatoriosProf(payload?.preferencias, pId, rgOrig)
        ),
        ...Array.from(profsComNovoRecreio),
      ]);

      const patchPrefs = affectedProfs.map(pId => {
        const qInfo = quebrasPorProf.get(pId);
        const rInfo = recreioPorProf.get(pId);
        const precisaFolga = qInfo && qInfo.totalAbertos > getFolgaParesObrigatoriosProf(payload?.preferencias, pId, rgOrig);
        const precisaRec = profsComNovoRecreio.has(pId);
        const jaAutRec = professorAutorizaDuplaRecreio(payload?.preferencias, pId, rgOrig);

        const regrasPatch = {};
        if (precisaFolga) {
          const prevTurmasFolga = Array.from(getTurmasFolgaDuplaProf(payload?.preferencias, pId, rgOrig));
          regrasPatch.folga_pares_obrigatorios = qInfo.totalAbertos;
          regrasPatch.turmas_folga_dupla = uniq([...prevTurmasFolga, ...qInfo.turmas]);
        }
        if (precisaRec && rInfo) {
          regrasPatch.max_duplas_recreio = rInfo.total;
          regrasPatch.turmas_dupla_recreio = uniq(rInfo.turmas);
        }

        return {
          professor_id: pId,
          modo_aulas_duplas: "obrigatorio",
          autorizar_dupla_recreio: Boolean(precisaRec || jaAutRec),
          regras_json_patch: regrasPatch,
        };
      });

      const formatItemQuebra = (it) =>
        `${getProfName(it.professor_id)} (${it.pares_abertos === 1 ? "1 dupla" : `${it.pares_abertos} duplas`} em ${getTurmaName(it.turma_id)})`;
      const formatItemRecreio = (it) =>
        `${getProfName(it.professor_id)} (${getTurmaName(it.turma_id)} • ${DIAS_PT[it.dia] || `Dia ${it.dia}`})`;

      const resumoQuebrasTxt =
        novasQuebrasItens.length <= 3
          ? novasQuebrasItens.map(formatItemQuebra).join(" • ")
          : `${novasQuebrasItens.slice(0, 3).map(formatItemQuebra).join(" • ")} (+${novasQuebrasItens.length - 3})`;

      const resumoRecreioTxt =
        novasDuplasRecreio.length <= 3
          ? novasDuplasRecreio.map(formatItemRecreio).join(" • ")
          : `${novasDuplasRecreio.slice(0, 3).map(formatItemRecreio).join(" • ")} (+${novasDuplasRecreio.length - 3})`;

      return {
        quebrasDuplas: novasQuebrasItens,
        quebrasDuplasTotal: novasQuebrasTotal,
        quebrasPorProf,
        novasDuplasRecreio,
        novasDuplasRecreioTotal: novasDuplasRecreio.length,
        patchPrefs,
        affectedProfs,
        resumoQuebrasTxt,
        resumoRecreioTxt,
      };
    }

    let encontrouEstritoZeroExcecao = false;

    // =========================================================================
    // DEGRAU 1: MICRO-EXCEÇÃO CIRÚRGICA NO INTERVALO (#3-#4)
    // Prioridade máxima da Escada Lógica: 0 duplas quebradas + 0 horários 'Excluir' tocados!
    // =========================================================================
    if (
      !auditoria.possui_bloqueio_hard &&
      obrigProfsSet.size > 0 &&
      bloquearRecreioAtivo &&
      pairGovDiag.intAfter > 0 &&
      pairGovDiag.intAfter < periodosPorDia
    ) {
      const plDegrau1 = clonePayloadWithRegras({ _probeMicroRecreio: true });
      const resDegrau1 = runProbeMultiStart(plDegrau1, primaryProbeRuns, primaryProbeBudgetMs, {
        acceptFn: isClean100Result,
        rank100Fn: (r) => extractExactMicroDiffFrom100Grid(r).novasDuplasRecreioTotal,
        optimalPenaltyStop: 1,
        max100Samples: 3,
        phaseLabel: "degrau1_intervalo_cirurgico",
      });

      if (isClean100Result(resDegrau1)) {
        const diff1 = extractExactMicroDiffFrom100Grid(resDegrau1);
        const recLabel = `${pairGovDiag.intAfter}º–${pairGovDiag.intAfter + 1}º horário`;

        if (diff1.novasDuplasRecreioTotal === 0 && diff1.quebrasDuplasTotal === 0) {
          encontrouEstritoZeroExcecao = true;
          solucoesComprovadas.push({
            id: "combinacao_estrita_100_encontrada",
            degrau: 0,
            acao_professor_tipo: "estrito_sem_excecao",
            professores_ids: [],
            patch_preferencias_professores: [],
            patch_regras_gerais: {},
            ignorar_fixos: false,
            titulo: `✨ Combinação 100% Encontrada Respeitando Todas as Regras Estritas`,
            descricao: `A busca multi-estratégia encontrou um encaixe 100% (${demandaTotal}/${demandaTotal} aulas) mantendo todas as ${resDegrau1.metrics?.pares_geminados || 0} duplas obrigatórias, intervalo blindado e 100% das disponibilidades.`,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: resDegrau1.metrics?.pares_geminados || 0,
            duplas_recreio_autorizadas: resDegrau1.metrics?.duplas_recreio_autorizadas || 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resDegrau1),
          });
        } else if (diff1.novasDuplasRecreioTotal > 0) {
          const unico = diff1.novasDuplasRecreioTotal === 1 ? diff1.novasDuplasRecreio[0] : null;
          const titulo1 = unico
            ? `☕ Permitir apenas 1 aula dupla separada pelo intervalo (${recLabel}) de ${getProfName(unico.professor_id)} na turma ${getTurmaName(unico.turma_id)}`
            : `☕ Permitir apenas ${diff1.novasDuplasRecreioTotal} aulas duplas separadas pelo intervalo (${recLabel}): ${diff1.resumoRecreioTxt}`;
          const desc1 = unico
            ? `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo todas as ${resDegrau1.metrics?.pares_geminados || 0} duplas geminadas e 100% das disponibilidades, usando o intervalo apenas em ${getDiscName(unico.disciplina_id)} (${DIAS_PT[unico.dia] || `Dia ${unico.dia}`}).`
            : `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo todas as ${resDegrau1.metrics?.pares_geminados || 0} duplas geminadas e 100% das disponibilidades, com micro-cota de intervalo somente nessas ${diff1.novasDuplasRecreioTotal} dupla(s).`;

          solucoesComprovadas.push({
            id: "micro_recreio_dupla_individual_100",
            degrau: 1,
            acao_professor_tipo: "micro_recreio_dupla",
            professores_ids: diff1.affectedProfs,
            detalhes_micro_recreio: diff1.novasDuplasRecreio,
            patch_preferencias_professores: diff1.patchPrefs,
            patch_regras_gerais: {},
            ignorar_fixos: false,
            titulo: titulo1,
            descricao: desc1,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: resDegrau1.metrics?.pares_geminados || 0,
            duplas_recreio_autorizadas: resDegrau1.metrics?.duplas_recreio_autorizadas || 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resDegrau1),
          });
        }
      }
    }

    // =========================================================================
    // DEGRAU 2: MICRO-EXCEÇÃO CIRÚRGICA DE DUPLA INDIVIDUAL (2h -> 2 × 1h)
    // Intervalo 100% blindado + 0 horários 'Excluir' tocados + preserva todas as demais ~205 duplas!
    // =========================================================================
    if (!auditoria.possui_bloqueio_hard && obrigProfsSet.size > 0 && !encontrouEstritoZeroExcecao) {
      const plDegrau2 = clonePayloadWithRegras({ _probeMicroBreakPairs: true });
      const resDegrau2 = runProbeMultiStart(plDegrau2, primaryProbeRuns, primaryProbeBudgetMs, {
        acceptFn: isClean100Result,
        rank100Fn: (r) => extractExactMicroDiffFrom100Grid(r).quebrasDuplasTotal,
        optimalPenaltyStop: 1,
        max100Samples: 3,
        phaseLabel: "degrau2_dupla_individual",
      });

      if (isClean100Result(resDegrau2)) {
        const diff2 = extractExactMicroDiffFrom100Grid(resDegrau2);

        if (diff2.quebrasDuplasTotal === 0 && diff2.novasDuplasRecreioTotal === 0) {
          encontrouEstritoZeroExcecao = true;
          solucoesComprovadas.unshift({
            id: "combinacao_estrita_100_encontrada",
            degrau: 0,
            acao_professor_tipo: "estrito_sem_excecao",
            professores_ids: [],
            patch_preferencias_professores: [],
            patch_regras_gerais: {},
            ignorar_fixos: false,
            titulo: `✨ Combinação 100% Encontrada Respeitando Todas as Regras Estritas`,
            descricao: `A busca multi-estratégia encontrou um encaixe 100% (${demandaTotal}/${demandaTotal} aulas) mantendo todas as ${resDegrau2.metrics?.pares_geminados || 0} duplas obrigatórias, intervalo blindado e 100% das disponibilidades.`,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: resDegrau2.metrics?.pares_geminados || 0,
            duplas_recreio_autorizadas: 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resDegrau2),
          });
        } else if (diff2.quebrasDuplasTotal > 0) {
          const unicoQ =
            diff2.quebrasDuplasTotal === 1 && diff2.quebrasDuplas.length === 1
              ? diff2.quebrasDuplas[0]
              : null;
          let mantidasTexto = "";
          if (unicoQ) {
            const totalMetaProf = obrigPairsCountMap.get(unicoQ.professor_id) || unicoQ.pares_meta;
            const abertosTotProf = diff2.quebrasPorProf.get(unicoQ.professor_id)?.totalAbertos || 1;
            const restantesIntactasProf = Math.max(0, totalMetaProf - abertosTotProf);
            if (restantesIntactasProf > 0) {
              mantidasTexto = `preservando as outras ${restantesIntactasProf} dupla(s) de ${getProfName(unicoQ.professor_id)} e `;
            }
          }

          const titulo2 = unicoQ
            ? `⭐ Abrir mão de apenas 1 aula dupla geminada de ${getProfName(unicoQ.professor_id)} na turma ${getTurmaName(unicoQ.turma_id)} (${getDiscName(unicoQ.disciplina_id)})`
            : `⭐ Abrir mão de apenas ${diff2.quebrasDuplasTotal} aula(s) dupla(s) geminada(s): ${diff2.resumoQuebrasTxt}`;
          const desc2 = `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo ${resDegrau2.metrics?.pares_geminados || 0} duplas geminadas (${mantidasTexto}100% dos demais professores 🔒 Obrigatórios), 0 duplas no intervalo e 100% das disponibilidades.`;

          solucoesComprovadas.push({
            id: "micro_folga_dupla_individual_100",
            degrau: 2,
            acao_professor_tipo: "micro_folga_dupla",
            professores_ids: diff2.affectedProfs,
            detalhes_micro_quebras: diff2.quebrasDuplas,
            patch_preferencias_professores: diff2.patchPrefs,
            patch_regras_gerais: {},
            ignorar_fixos: false,
            titulo: titulo2,
            descricao: desc2,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: resDegrau2.metrics?.pares_geminados || 0,
            duplas_recreio_autorizadas: resDegrau2.metrics?.duplas_recreio_autorizadas || 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resDegrau2),
          });
        }
      }
    }

    // =========================================================================
    // DEGRAU 3: COMBINAÇÃO PEDAGÓGICA INTERNA MÍNIMA (ZERO TOQUE EM 'EXCLUIR')
    // Executado SOMENTE se nem o Degrau 1 nem o Degrau 2 fecharam 100% sozinhos!
    // =========================================================================
    if (!auditoria.possui_bloqueio_hard && solucoesComprovadas.length === 0) {
      // 3A) Micro-Recreio + Micro-Quebra de Dupla Combinados (sem permitir 3 aulas/dia nem aulas separadas no mesmo dia)
      if (obrigProfsSet.size > 0 && bloquearRecreioAtivo && pairGovDiag.intAfter > 0 && pairGovDiag.intAfter < periodosPorDia) {
        const plDegrau3A = clonePayloadWithRegras({
          _probeMicroRecreio: true,
          _probeMicroBreakPairs: true,
        });
        const resDegrau3A = runProbeMultiStart(plDegrau3A, primaryProbeRuns, primaryProbeBudgetMs, {
          acceptFn: isClean100Result,
          rank100Fn: (r) => {
            const df = extractExactMicroDiffFrom100Grid(r);
            return df.quebrasDuplasTotal * 3 + df.novasDuplasRecreioTotal * 2;
          },
          optimalPenaltyStop: 4,
          max100Samples: 3,
          phaseLabel: "degrau3_micro_combinado",
        });

        if (isClean100Result(resDegrau3A)) {
          const diff3A = extractExactMicroDiffFrom100Grid(resDegrau3A);
          const partes = [];
          if (diff3A.novasDuplasRecreioTotal > 0) {
            partes.push(`${diff3A.novasDuplasRecreioTotal} dupla(s) no intervalo (${diff3A.resumoRecreioTxt})`);
          }
          if (diff3A.quebrasDuplasTotal > 0) {
            partes.push(`${diff3A.quebrasDuplasTotal} dupla(s) convertida(s) em simples (${diff3A.resumoQuebrasTxt})`);
          }
          solucoesComprovadas.push({
            id: "micro_combo_recreio_e_dupla_100",
            degrau: 3,
            acao_professor_tipo: "micro_combo_interno",
            professores_ids: diff3A.affectedProfs,
            patch_preferencias_professores: diff3A.patchPrefs,
            patch_regras_gerais: {},
            ignorar_fixos: false,
            titulo: `🎯 Ajuste Cirúrgico Combinado para Fechar 100%: ${partes.join(" + ")}`,
            descricao: `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo ${resDegrau3A.metrics?.pares_geminados || 0} duplas geminadas e 100% dos horários Excluir dos professores intactos.`,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: resDegrau3A.metrics?.pares_geminados || 0,
            duplas_recreio_autorizadas: resDegrau3A.metrics?.duplas_recreio_autorizadas || 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resDegrau3A),
          });
        }
      }

      // 3B) Regras pedagógicas internas adicionais — BLINDADAS CONTRA DESLIGAMENTO GLOBAL DE REGRAS!
      // (Jamais desativa `proibir_aulas_separadas_mesmo_dia` ou `bloquear_duplas_no_recreio` globalmente!)
      if (solucoesComprovadas.length === 0) {
        const extractSeparadasMicroDiff = (resGrid) => {
          const gpt = resGrid?.grade_por_turma || {};
          const prevExcSet = new Set(
            Array.isArray(rgOrig.excecoes_separadas_mesmo_dia) ? rgOrig.excecoes_separadas_mesmo_dia.map(String) : []
          );
          const keys = [];
          const itens = [];
          for (const [tIdStr, tGrade] of Object.entries(gpt)) {
            const tId = toInt(tIdStr, 0);
            if (!tId || !tGrade) continue;
            for (const dia of diasList) {
              const row = tGrade[dia] || {};
              const byD = new Map();
              for (let p = 1; p <= periodosPorDia; p++) {
                const c = row[p];
                if (!c || !c.disciplina_id) continue;
                const dId = Number(c.disciplina_id);
                if (!byD.has(dId)) byD.set(dId, []);
                byD.get(dId).push({ p, locked: Boolean(c.locked), profId: toInt(c.professor_id, 0) });
              }
              for (const [dId, arr] of byD.entries()) {
                if (arr.length <= 1 || arr.every(x => x.locked)) continue;
                const minP = arr[0].p;
                const maxP = arr[arr.length - 1].p;
                if (maxP - minP + 1 !== arr.length) {
                  const k = `${tId}|${dId}`;
                  if (!prevExcSet.has(k)) {
                    if (!keys.includes(k)) keys.push(k);
                    itens.push({
                      turma_id: tId,
                      disciplina_id: dId,
                      professor_id: arr[0].profId,
                      dia: Number(dia),
                      periodos: arr.map(x => x.p),
                    });
                  }
                }
              }
            }
          }
          const fmt = (it) =>
            `${getDiscName(it.disciplina_id)} em ${getTurmaName(it.turma_id)} (${DIAS_PT[it.dia] || `Dia ${it.dia}`} #${it.periodos.join("/#")})`;
          const resumoTxt =
            itens.length <= 3
              ? itens.map(fmt).join(" • ")
              : `${itens.slice(0, 3).map(fmt).join(" • ")} (+${itens.length - 3})`;
          return { keys, itens, resumoTxt };
        };

        const paresSemObrig = paresAtuais.map(p =>
          String(p?.modo || "").toLowerCase() === "obrigatorio" ? { ...p, modo: "prioritario" } : { ...p }
        );

        const candidatosInternos = [];

        if (temParesObrigatorios) {
          candidatosInternos.push({
            id: "flexibilizar_obrigatorios",
            titulo: "Converter janelas globais 🔒 Obrigatórias (#1–#2) em ⭐ Prioritárias",
            descricao: "Mantém #1–#2 na 1ª posição da fila, intervalo blindado e zero aulas separadas no mesmo dia, liberando cargas ímpares (5h/3h/1h).",
            patch_regras_gerais: { pares_duplas_governanca: paresSemObrig },
            probe_extras: {},
            ignorar_fixos: false,
          });
        }

        if (maxDiaAtual < 3 && baseNaoAloc > 0) {
          candidatosInternos.push({
            id: "aumentar_max_aulas_dia_3",
            titulo: "Permitir bloco contínuo de até 3 aulas seguidas da mesma disciplina no dia (apenas onde travou)",
            descricao: "Destrava disciplinas de 5h/6h mantendo aulas 100% seguidas (sem aula separada 1º/5º horário), intervalo blindado e 100% dos horários Excluir.",
            patch_regras_gerais: {
              max_aulas_mesmo_dia: 3,
              ...(temParesObrigatorios ? { pares_duplas_governanca: paresSemObrig } : {}),
            },
            probe_extras: { _probeMicroBreakPairs: true },
            ignorar_fixos: false,
          });
        }

        if ((temInterturnoHard || temSalasHard) && baseNaoAloc > 0) {
          const patchExtra = {};
          if (temInterturnoHard) {
            patchExtra.interturno_regras = {
              ...(rgOrig.interturno_regras || {}),
              interjornada_modo: "soft",
              max_aulas_dia_modo: "soft",
              transicao_turno_modo: "soft",
            };
          }
          if (temSalasHard && Array.isArray(rgOrig.recursos_fisicos)) {
            patchExtra.recursos_fisicos = rgOrig.recursos_fisicos.map(rf => ({ ...rf, modo: "soft" }));
          }
          candidatosInternos.push({
            id: "flexibilizar_interturno_salas",
            titulo: "Converter restrição de Interjornada CPF / Capacidade de Sala em Preferencial",
            descricao: "Preserva zero choque humano, zero aulas separadas no mesmo dia e 100% dos horários Excluir.",
            patch_regras_gerais: patchExtra,
            probe_extras: { _probeMicroBreakPairs: true, _probeMicroRecreio: true },
            ignorar_fixos: false,
          });
        }

        if (temFixosAtivos && baseNaoAloc > 0) {
          candidatosInternos.push({
            id: "desafixar_manuais",
            titulo: `Recalcular liberando as ${payload.slots_fixos.length} aula(s) fixada(s) manualmente (📌)`,
            descricao: "Remove travas manuais que ocupavam janelas críticas de professores 30/30, mantendo 100% das disponibilidades e regras de duplas.",
            patch_regras_gerais: {},
            probe_extras: {},
            ignorar_fixos: true,
          });
        }

        if (baseNaoAloc > 0) {
          candidatosInternos.push({
            id: "combo_pedagogico_sem_separar_dia",
            titulo: "Combinação Cirúrgica (Micro-Exceção de Duplas/Intervalo + Bloco Contínuo de até 3 aulas/dia)",
            descricao: "Mantém proibição estrita contra aulas separadas no mesmo dia (0 casos de 1º e 5º horário) e 100% dos horários Excluir intactos.",
            patch_regras_gerais: {
              ...(maxDiaAtual < 3 ? { max_aulas_mesmo_dia: 3 } : {}),
              ...(temParesObrigatorios ? { pares_duplas_governanca: paresSemObrig } : {}),
              ...(temInterturnoHard
                ? {
                    interturno_regras: {
                      ...(rgOrig.interturno_regras || {}),
                      interjornada_modo: "soft",
                      max_aulas_dia_modo: "soft",
                      transicao_turno_modo: "soft",
                    },
                  }
                : {}),
              ...(temSalasHard && Array.isArray(rgOrig.recursos_fisicos)
                ? { recursos_fisicos: rgOrig.recursos_fisicos.map(rf => ({ ...rf, modo: "soft" })) }
                : {}),
            },
            probe_extras: { _probeMicroBreakPairs: true, _probeMicroRecreio: true },
            ignorar_fixos: false,
          });
        }

        // Última opção interna (somente se NENHUMA acima fechou 100%): micro-exceção NOMINAL e explícita de aula separada no mesmo dia
        // apenas no(s) par(es) (turma, disciplina) matematicamente irreduzível(is) — JAMAIS desligando a regra global da escola!
        if (proibirSeparadasAtivo && baseNaoAloc > 0) {
          candidatosInternos.push({
            id: "micro_excecao_separadas_mesmo_dia",
            isMicroSeparadasNominal: true,
            titulo: "",
            descricao: "",
            patch_regras_gerais: {
              ...(temParesObrigatorios ? { pares_duplas_governanca: paresSemObrig } : {}),
            },
            probe_extras: { _probeMicroSeparadasDia: true, _probeMicroBreakPairs: true, _probeMicroRecreio: true },
            ignorar_fixos: false,
          });
        }

        for (const cand of candidatosInternos) {
          const probePl = clonePayloadWithRegras(
            { ...cand.patch_regras_gerais, ...(cand.probe_extras || {}) },
            cand.ignorar_fixos ? { slots_fixos: [] } : {}
          );
          const isPrimaryCand =
            cand.id === "combo_pedagogico_sem_separar_dia" || cand.id === "micro_excecao_separadas_mesmo_dia";
          const resCand = runProbeMultiStart(
            probePl,
            isPrimaryCand ? primaryProbeRuns : secondaryProbeRuns,
            isPrimaryCand ? primaryProbeBudgetMs : secondaryProbeBudgetMs,
            {
              acceptFn: isClean100Result,
              rank100Fn: (r) => {
                const df = extractExactMicroDiffFrom100Grid(r);
                const sp = cand.isMicroSeparadasNominal ? extractSeparadasMicroDiff(r).itens.length * 25 : 0;
                return sp + df.quebrasDuplasTotal * 3 + df.novasDuplasRecreioTotal * 2;
              },
              optimalPenaltyStop: cand.isMicroSeparadasNominal ? 25 : 1,
              max100Samples: 2,
              phaseLabel: `degrau3_${cand.id}`,
            }
          );

          // REGRA INEGOCIÁVEL v3.0: Jamais emitir sugestão parcial (< 100%)!
          if (isClean100Result(resCand)) {
            const diffC = extractExactMicroDiffFrom100Grid(resCand);
            let finalTitulo = cand.titulo;
            let finalDesc = cand.descricao;
            let finalPatchRg = { ...cand.patch_regras_gerais };

            if (cand.isMicroSeparadasNominal) {
              const sepDiff = extractSeparadasMicroDiff(resCand);
              if (sepDiff.keys.length > 0) {
                const prevExc = Array.isArray(rgOrig.excecoes_separadas_mesmo_dia)
                  ? rgOrig.excecoes_separadas_mesmo_dia.map(String)
                  : [];
                finalPatchRg = {
                  ...finalPatchRg,
                  excecoes_separadas_mesmo_dia: uniq([...prevExc, ...sepDiff.keys]),
                };
                finalTitulo =
                  sepDiff.itens.length === 1
                    ? `⚠️ Autorizar 2 aulas separadas no mesmo dia APENAS em ${sepDiff.resumoTxt}`
                    : `⚠️ Autorizar aulas separadas no mesmo dia APENAS em ${sepDiff.itens.length} caso(s) específico(s): ${sepDiff.resumoTxt}`;
                finalDesc = `Mantém a proibição de aulas separadas no mesmo dia ativa para todas as demais turmas e disciplinas da escola, abrindo micro-exceção nominal somente onde não há outro dia livre compatível.`;
              } else {
                finalTitulo = `🎯 Ajuste Cirúrgico Combinado para Fechar 100% (Zero aulas separadas no mesmo dia)`;
                finalDesc = `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo proibição integral contra aulas separadas no mesmo dia e 100% dos horários Excluir.`;
              }
            }

            const partesMicro = [];
            if (diffC.novasDuplasRecreioTotal > 0) {
              partesMicro.push(`${diffC.novasDuplasRecreioTotal} dupla(s) no intervalo (${diffC.resumoRecreioTxt})`);
            }
            if (diffC.quebrasDuplasTotal > 0) {
              partesMicro.push(`${diffC.quebrasDuplasTotal} dupla(s) em dias separados (${diffC.resumoQuebrasTxt})`);
            }
            const extraDesc = partesMicro.length > 0 ? ` Micro-exceção individual: ${partesMicro.join(" + ")}.` : "";

            solucoesComprovadas.push({
              id: cand.id,
              degrau: 3,
              acao_professor_tipo: diffC.patchPrefs.length > 0 ? "micro_combo_interno" : null,
              professores_ids: diffC.affectedProfs,
              patch_preferencias_professores: diffC.patchPrefs,
              patch_regras_gerais: finalPatchRg,
              ignorar_fixos: cand.ignorar_fixos,
              titulo: finalTitulo,
              descricao: `${finalDesc}${extraDesc}`,
              fecha_100: true,
              alocadas: demandaTotal,
              nao_alocadas: 0,
              ganho_aulas: baseNaoAloc,
              demanda: demandaTotal,
              cobertura: 100,
              pares_geminados: resCand.metrics?.pares_geminados || 0,
              duplas_recreio_autorizadas: resCand.metrics?.duplas_recreio_autorizadas || 0,
              resultado_pronto: sanitizeInternalProbeFlagsFromResult(resCand),
            });
            break;
          }
        }
      }
    }

    // =========================================================================
    // DEGRAU 4: ÚLTIMO RECURSO — RECEITA COMBINADA 100% ('EXCLUIR' MÍNIMO + MICRO-PEDAGÓGICO)
    // Executado ESTRITAMENTE quando NENHUMA flexibilização interna (Degraus 1 a 3) fechou 100%!
    // Só emite recomendação se a receita combinada comprovadamente entregar 100% (600/600)!
    // =========================================================================
    let diagnosticoIndisponibilidade = null;
    const rawDispos = Array.isArray(payload?.disponibilidades) ? payload.disponibilidades : [];
    const temAlgumExcluir = rawDispos.some(d =>
      ["indisponivel", "excluir", "bloqueado"].includes(String(d?.status || "").trim().toLowerCase())
    );

    const temBloqueioEstruturalNaoDispo = auditoria.impossibilidades_hard.some(
      x => x.tipo === "CONFLITO_MODULACAO_POLO_SIMULTANEO" || x.tipo === "TURMA_ACIMA_CAPACIDADE"
    );

    if (solucoesComprovadas.length === 0 && baseNaoAloc > 0 && temAlgumExcluir && !temBloqueioEstruturalNaoDispo) {
      const profsGargaloSet = new Set();
      for (const imp of auditoria.impossibilidades_hard || []) {
        if (imp.professor_id) profsGargaloSet.add(Number(imp.professor_id));
        for (const p of imp.professores_bloqueados_excluir || []) profsGargaloSet.add(Number(p));
        for (const p of imp.professores_bloqueados || []) profsGargaloSet.add(Number(p));
      }
      for (const na of baseResult?.nao_alocadas || []) {
        if (na.professor_id) profsGargaloSet.add(Number(na.professor_id));
      }

      const dispoOrigIdx = buildDisponibilidadeIndex(
        rawDispos,
        diasList,
        periodosPorDia,
        payload?.restricoes_interturno,
        rgOrig
      );

      const countExcluirInGrid = (gptObj) => {
        let c = 0;
        for (const diasObj of Object.values(gptObj || {})) {
          for (const d of diasList) {
            const row = diasObj?.[d];
            if (!row) continue;
            for (let p = 1; p <= periodosPorDia; p++) {
              const cell = row[p];
              if (cell && !cell.locked && !professorPodeDispoPura(dispoOrigIdx, cell.professor_id, d, p)) {
                c++;
              }
            }
          }
        }
        return c;
      };

      const is100Allocated = (r) =>
        Boolean(
          r &&
            toInt(r.metrics?.aulas_nao_alocadas, 999) === 0 &&
            toInt(r.metrics?.violacoes_capacidade_salas, 999) === 0 &&
            toInt(r.metrics?.violacoes_blocos_simultaneos, 999) === 0
        );

      const buildDisposFlex = (restrictSet) =>
        rawDispos.map(d => {
          const st = String(d?.status || "").trim().toLowerCase();
          const pId = toInt(d?.professor_id ?? d?.professorId, 0);
          if (st === "indisponivel" || st === "excluir" || st === "bloqueado") {
            if (!restrictSet || restrictSet.has(pId)) {
              return { ...d, status: "evitar_forte" };
            }
          }
          return d;
        });

      const scopesToTest = profsGargaloSet.size > 0 ? [profsGargaloSet, null] : [null];
      let resIndisp100 = null;
      let usedMicroPed = false;
      let usedBroadPed = false;
      let cleanPatchRg4 = {};

      for (const scopeSet of scopesToTest) {
        const disposFlex = buildDisposFlex(scopeSet);

        // 4A) Tenta fechar 100% liberando apenas o mínimo de Excluir (mantendo 100% das duplas obrigatórias e intervalo)
        const res4A = runProbeMultiStart(
          { ...payload, disponibilidades: disposFlex },
          secondaryProbeRuns,
          secondaryProbeBudgetMs,
          {
            acceptFn: (r) =>
              is100Allocated(r) &&
              toInt(r.metrics?.pares_obrigatorios_faltantes, 999) === 0 &&
              toInt(r.metrics?.duplas_obrigatorias_prof_faltantes, 999) === 0,
            rank100Fn: (r) => countExcluirInGrid(r.grade_por_turma),
            optimalPenaltyStop: 1,
            max100Samples: 2,
            phaseLabel: "degrau4_excluir_puro",
          }
        );
        if (
          is100Allocated(res4A) &&
          toInt(res4A.metrics?.pares_obrigatorios_faltantes, 999) === 0 &&
          toInt(res4A.metrics?.duplas_obrigatorias_prof_faltantes, 999) === 0
        ) {
          resIndisp100 = res4A;
          usedMicroPed = false;
          usedBroadPed = false;
          cleanPatchRg4 = {};
          break;
        }

        // 4B) Combina Excluir mínimo + Micro-Exceção de Dupla Individual / Intervalo (resolve o bug dos 20 profs Obrigatórios!)
        const pl4B = clonePayloadWithRegras(
          { _probeMicroRecreio: true, _probeMicroBreakPairs: true },
          { disponibilidades: disposFlex }
        );
        const res4B = runProbeMultiStart(pl4B, primaryProbeRuns, primaryProbeBudgetMs, {
          acceptFn: is100Allocated,
          rank100Fn: (r) => {
            const exc = countExcluirInGrid(r.grade_por_turma);
            const df = extractExactMicroDiffFrom100Grid(r);
            return exc * 10 + df.quebrasDuplasTotal * 2 + df.novasDuplasRecreioTotal;
          },
          optimalPenaltyStop: 10,
          max100Samples: 2,
          phaseLabel: "degrau4_receita_combinada",
        });
        if (is100Allocated(res4B)) {
          resIndisp100 = res4B;
          usedMicroPed = true;
          usedBroadPed = false;
          cleanPatchRg4 = {};
          break;
        }

        // 4C) Combina Excluir mínimo + Micro-Duplas + Bloco Contínuo de até 3/dia (SEM desligar proibição de aulas separadas no mesmo dia nem bloqueio global do recreio!)
        const paresSemObrig4 = paresAtuais.map(p =>
          String(p?.modo || "").toLowerCase() === "obrigatorio" ? { ...p, modo: "prioritario" } : { ...p }
        );
        const patchBroad = {
          ...(maxDiaAtual < 3 ? { max_aulas_mesmo_dia: 3 } : {}),
          ...(temParesObrigatorios && paresSemObrig4.length > 0 ? { pares_duplas_governanca: paresSemObrig4 } : {}),
        };
        const pl4C = clonePayloadWithRegras(
          { ...patchBroad, _probeMicroRecreio: true, _probeMicroBreakPairs: true },
          { disponibilidades: disposFlex }
        );
        const res4C = runProbeMultiStart(pl4C, primaryProbeRuns, primaryProbeBudgetMs, {
          acceptFn: is100Allocated,
          rank100Fn: (r) => countExcluirInGrid(r.grade_por_turma) * 10,
          optimalPenaltyStop: 10,
          max100Samples: 2,
          phaseLabel: "degrau4_receita_ampla",
        });
        if (is100Allocated(res4C)) {
          resIndisp100 = res4C;
          usedMicroPed = true;
          usedBroadPed = true;
          cleanPatchRg4 = patchBroad;
          break;
        }
      }

      // TRAVA INEGOCIÁVEL v3.0: Só apresenta receita de 'Excluir' se fechar 100% comprovado!
      if (is100Allocated(resIndisp100)) {
        const gptProbe = resIndisp100.grade_por_turma || {};
        const gppProbe = resIndisp100.grade_por_professor || {};
        const rgProbe = {
          ...rgOrig,
          ...cleanPatchRg4,
          _turno: turnoKey,
          _gradePorTurmaRef: gptProbe,
          _gradePorProfessorRef: gppProbe,
          _dispoIdxRef: dispoOrigIdx,
          _preferenciasRef: payload?.preferencias || null,
          _demandasNormRef: demandasDiag,
          ...(usedMicroPed ? { _probeMicroRecreioActive: true, _probeMicroBreakPairs: true } : {}),
        };
        const rc02Probe = readRc02Config({ regras_gerais: rgProbe });
        const maxConsecProbe = usedBroadPed
          ? Math.max(3, maxDiaAtual)
          : clamp(toInt(rgOrig.max_aulas_mesmo_dia ?? 2, 2), 1, 6);

        // Minimização Cirúrgica via Cadeias de Kempe: evacua todo slot 'Excluir' que puder ser movido para janela livre!
        for (let pass = 0; pass < 4; pass++) {
          let movedAny = false;
          for (const [tIdStr, diasObj] of Object.entries(gptProbe)) {
            const tId = toInt(tIdStr, 0);
            for (const d of diasList) {
              for (let p = 1; p <= periodosPorDia; p++) {
                const cell = diasObj?.[d]?.[p];
                if (!cell || cell.locked || cell.locked_simultaneo || cell.co_professores?.length) continue;
                if (professorPode(dispoOrigIdx, cell.professor_id, d, p)) continue;

                // Passo 0: Se a célula em 'Excluir' integra uma dupla 2h, tenta primeiro PERMUTAR o bloco 2h inteiro
                // com outra dupla 2h da mesma turma cujo professor seja 100% Livre em `dispoOrigIdx` (evacua o Excluir com 0 quebras de dupla!)
                const partnerAdj =
                  p < periodosPorDia &&
                  diasObj?.[d]?.[p + 1] &&
                  !diasObj[d][p + 1].locked &&
                  !diasObj[d][p + 1].locked_simultaneo &&
                  Number(diasObj[d][p + 1].disciplina_id) === Number(cell.disciplina_id)
                    ? p + 1
                    : p > 1 &&
                      diasObj?.[d]?.[p - 1] &&
                      !diasObj[d][p - 1].locked &&
                      !diasObj[d][p - 1].locked_simultaneo &&
                      Number(diasObj[d][p - 1].disciplina_id) === Number(cell.disciplina_id)
                    ? p - 1
                    : 0;

                if (partnerAdj) {
                  const pS1 = Math.min(p, partnerAdj);
                  const prof1 = Number(cell.professor_id);
                  const disc1 = Number(cell.disciplina_id);
                  const locked1 = Boolean(cell.locked_dupla_obrigatoria);
                  const uid1 = cell.dupla_obrigatoria_uid;
                  let swapped2h = false;

                  for (const d2 of diasList) {
                    if (swapped2h) break;
                    const row2 = diasObj?.[d2] || {};
                    for (let pS2 = 1; pS2 < periodosPorDia; pS2++) {
                      if (d2 === d && Math.abs(pS2 - pS1) < 2) continue;
                      const b1 = row2[pS2];
                      const b2 = row2[pS2 + 1];
                      if (!b1 || !b2 || b1.locked || b2.locked || b1.locked_simultaneo || b2.locked_simultaneo) continue;
                      if (b1.co_professores?.length || b2.co_professores?.length) continue;
                      if (Number(b1.disciplina_id) !== Number(b2.disciplina_id)) continue;

                      const prof2 = Number(b1.professor_id);
                      const disc2 = Number(b1.disciplina_id);
                      if (prof2 === prof1) continue;
                      if (
                        !professorPode(dispoOrigIdx, prof2, d, pS1) ||
                        !professorPode(dispoOrigIdx, prof2, d, pS1 + 1) ||
                        !professorPode(dispoOrigIdx, prof1, d2, pS2) ||
                        !professorPode(dispoOrigIdx, prof1, d2, pS2 + 1)
                      ) {
                        continue;
                      }
                      if (
                        isPairBlockedForProf(pairGovDiag, pS1, payload?.preferencias, prof2, rgProbe, tId, d) ||
                        isPairBlockedForProf(pairGovDiag, pS2, payload?.preferencias, prof1, rgProbe, tId, d2)
                      ) {
                        continue;
                      }
                      if (gppProbe[prof2]?.[d]?.[pS1] || gppProbe[prof2]?.[d]?.[pS1 + 1]) continue;
                      if (gppProbe[prof1]?.[d2]?.[pS2] || gppProbe[prof1]?.[d2]?.[pS2 + 1]) continue;
                      if (d2 !== d) {
                        if (!canProfRespectDailyCpfCap(dispoOrigIdx, gppProbe[prof2], prof2, d, 2)) continue;
                        if (!canProfRespectDailyCpfCap(dispoOrigIdx, gppProbe[prof1], prof1, d2, 2)) continue;
                      }

                      const snapT2 = cloneGradeMap(gptProbe);
                      const snapP2 = cloneGradeMap(gppProbe);
                      const locked2 = Boolean(b1.locked_dupla_obrigatoria);
                      const uid2 = b1.dupla_obrigatoria_uid;

                      clearSlot(gptProbe, gppProbe, tId, prof1, d, pS1);
                      clearSlot(gptProbe, gppProbe, tId, prof1, d, pS1 + 1);
                      clearSlot(gptProbe, gppProbe, tId, prof2, d2, pS2);
                      clearSlot(gptProbe, gppProbe, tId, prof2, d2, pS2 + 1);

                      const meta1 = locked1 ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: uid1 } : null;
                      const meta2 = locked2 ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: uid2 } : null;
                      setSlot(gptProbe, gppProbe, tId, prof2, d, pS1, disc2, false, [], meta2);
                      setSlot(gptProbe, gppProbe, tId, prof2, d, pS1 + 1, disc2, false, [], meta2);
                      setSlot(gptProbe, gppProbe, tId, prof1, d2, pS2, disc1, false, [], meta1);
                      setSlot(gptProbe, gppProbe, tId, prof1, d2, pS2 + 1, disc1, false, [], meta1);

                      const okSwap =
                        isTurmaDayPedagogicallyValid({
                          turmaGrade: gptProbe[tId],
                          dia: d,
                          periodosPorDia,
                          rc01MaxConsecutivas: maxConsecProbe,
                          rc02Cfg: rc02Probe,
                          regrasGerais: rgProbe,
                          strictPedagogical: !usedBroadPed,
                        }) &&
                        (d2 === d ||
                          isTurmaDayPedagogicallyValid({
                            turmaGrade: gptProbe[tId],
                            dia: d2,
                            periodosPorDia,
                            rc01MaxConsecutivas: maxConsecProbe,
                            rc02Cfg: rc02Probe,
                            regrasGerais: rgProbe,
                            strictPedagogical: !usedBroadPed,
                          })) &&
                        areRecursosFisicosValidInDays(gptProbe, rgProbe, uniq([d, d2]), periodosPorDia, !usedBroadPed);

                      if (okSwap) {
                        swapped2h = true;
                        movedAny = true;
                        break;
                      }

                      for (const k of Object.keys(gptProbe)) delete gptProbe[k];
                      for (const [k, v] of Object.entries(snapT2)) gptProbe[k] = v;
                      for (const k of Object.keys(gppProbe)) delete gppProbe[k];
                      for (const [k, v] of Object.entries(snapP2)) gppProbe[k] = v;
                    }
                  }
                  if (swapped2h) continue;
                }

                // Se a célula em 'Excluir' faz parte de dupla obrigatória e estamos em modo micro-pedagógico,
                // destrava apenas este par para tentar tirá-lo do horário 'Excluir' do professor!
                let unlockedUidInfo = null;
                if (cell.locked_dupla_obrigatoria) {
                  if (!usedMicroPed) continue;
                  const uid = cell.dupla_obrigatoria_uid;
                  const partnerP =
                    p < periodosPorDia && diasObj?.[d]?.[p + 1]?.dupla_obrigatoria_uid === uid
                      ? p + 1
                      : p > 1 && diasObj?.[d]?.[p - 1]?.dupla_obrigatoria_uid === uid
                      ? p - 1
                      : 0;
                  unlockedUidInfo = { uid, partnerP };
                  cell.locked_dupla_obrigatoria = false;
                  cell.dupla_obrigatoria_uid = undefined;
                  if (gppProbe[cell.professor_id]?.[d]?.[p]) {
                    gppProbe[cell.professor_id][d][p].locked_dupla_obrigatoria = false;
                  }
                  if (partnerP && diasObj?.[d]?.[partnerP]) {
                    diasObj[d][partnerP].locked_dupla_obrigatoria = false;
                    diasObj[d][partnerP].dupla_obrigatoria_uid = undefined;
                    if (gppProbe[cell.professor_id]?.[d]?.[partnerP]) {
                      gppProbe[cell.professor_id][d][partnerP].locked_dupla_obrigatoria = false;
                    }
                  }
                }

                const savedDisc = cell.disciplina_id;
                const savedProf = cell.professor_id;
                clearSlot(gptProbe, gppProbe, tId, savedProf, d, p);
                const prevSoftProbeFn = rgProbe._softUnlockMandatoryProfFn;
                if (usedMicroPed) rgProbe._softUnlockMandatoryProfFn = () => true;
                let relocated = false;
                try {
                  relocated = tryPlaceWithAllOperators({
                    gradePorTurma: gptProbe,
                    gradePorProfessor: gppProbe,
                    dispoIdx: dispoOrigIdx,
                    diasList,
                    periodosPorDia,
                    turmaId: tId,
                    professorId: savedProf,
                    disciplinaId: savedDisc,
                    rc01MaxConsecutivas: maxConsecProbe,
                    rc02Cfg: rc02Probe,
                    regrasGerais: rgProbe,
                    turno: turnoKey,
                    preferencias: payload?.preferencias,
                    coProfessores: null,
                    strictPedagogical: !usedBroadPed,
                  });
                } finally {
                  rgProbe._softUnlockMandatoryProfFn = prevSoftProbeFn;
                }

                if (!relocated) {
                  const metaRestore = unlockedUidInfo
                    ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: unlockedUidInfo.uid }
                    : null;
                  setSlot(gptProbe, gppProbe, tId, savedProf, d, p, savedDisc, false, [], metaRestore);
                  if (unlockedUidInfo?.partnerP && diasObj?.[d]?.[unlockedUidInfo.partnerP]) {
                    diasObj[d][unlockedUidInfo.partnerP].locked_dupla_obrigatoria = true;
                    diasObj[d][unlockedUidInfo.partnerP].dupla_obrigatoria_uid = unlockedUidInfo.uid;
                    if (gppProbe[savedProf]?.[d]?.[unlockedUidInfo.partnerP]) {
                      gppProbe[savedProf][d][unlockedUidInfo.partnerP].locked_dupla_obrigatoria = true;
                    }
                  }
                } else {
                  movedAny = true;
                }
              }
            }
          }
          if (!movedAny) break;
        }

        // Re-gemina duplas que possam se recompor sem pisar em nenhum slot 'Excluir'
        polishGradePedagogica({
          gradePorTurma: gptProbe,
          gradePorProfessor: gppProbe,
          dispoIdx: dispoOrigIdx,
          diasList,
          periodosPorDia,
          rc01MaxConsecutivas: maxConsecProbe,
          rc02Cfg: rc02Probe,
          regrasGerais: rgProbe,
          preferencias: payload?.preferencias,
        });

        const slotsExcluirUsados = [];
        for (const [tIdStr, diasObj] of Object.entries(gptProbe)) {
          const tId = toInt(tIdStr, 0);
          for (const d of diasList) {
            for (let p = 1; p <= periodosPorDia; p++) {
              const cell = diasObj?.[d]?.[p];
              if (!cell || cell.locked) continue;
              if (!professorPodeDispoPura(dispoOrigIdx, cell.professor_id, d, p)) {
                slotsExcluirUsados.push({
                  professor_id: Number(cell.professor_id),
                  turma_id: tId,
                  disciplina_id: Number(cell.disciplina_id),
                  dia: d,
                  periodo: p,
                });
              }
            }
          }
        }

        const qualMinimizada = evaluateGradePedagogicalQuality(
          gptProbe,
          diasList,
          periodosPorDia,
          maxConsecProbe,
          rc02Probe,
          rgProbe,
          turnoKey,
          dispoOrigIdx,
          [],
          gppProbe
        );

        if (resIndisp100.metrics) {
          resIndisp100.metrics.violacoes_indisponibilidade = slotsExcluirUsados.length;
          resIndisp100.metrics.pares_geminados = qualMinimizada.paresGeminados;
          resIndisp100.metrics.duplas_recreio_autorizadas = qualMinimizada.duplasRecreioAutorizadas || 0;
          resIndisp100.metrics.janelas_docentes = qualMinimizada.janelasDocentesTotal || 0;
        }

        const diff4 = extractExactMicroDiffFrom100Grid(resIndisp100);

        // Se a minimização Kempe conseguiu evacuar TODOS os slots 'Excluir' mantendo 100%,
        // promove automaticamente para Solução Pedagógica Interna (Degrau 3) — zero sacrifício de Excluir!
        if (slotsExcluirUsados.length === 0 && qualMinimizada.violacoesIndisponibilidade === 0) {
          const partesPromo = [];
          if (diff4.novasDuplasRecreioTotal > 0) {
            partesPromo.push(`${diff4.novasDuplasRecreioTotal} dupla(s) no intervalo (${diff4.resumoRecreioTxt})`);
          }
          if (diff4.quebrasDuplasTotal > 0) {
            partesPromo.push(`${diff4.quebrasDuplasTotal} dupla(s) simples (${diff4.resumoQuebrasTxt})`);
          }
          solucoesComprovadas.push({
            id: "micro_combo_evacuado_sem_excluir_100",
            degrau: 3,
            acao_professor_tipo: "micro_combo_interno",
            professores_ids: diff4.affectedProfs,
            patch_preferencias_professores: diff4.patchPrefs,
            patch_regras_gerais: cleanPatchRg4,
            ignorar_fixos: false,
            titulo:
              partesPromo.length > 0
                ? `🎯 Ajuste Cirúrgico para Fechar 100%: ${partesPromo.join(" + ")}`
                : `✨ Combinação 100% Encontrada Respeitando Todas as Disponibilidades`,
            descricao: `Fecha 100% (${demandaTotal}/${demandaTotal} aulas) mantendo ${qualMinimizada.paresGeminados} duplas geminadas e 100% dos horários Excluir intactos.`,
            fecha_100: true,
            alocadas: demandaTotal,
            nao_alocadas: 0,
            ganho_aulas: baseNaoAloc,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: qualMinimizada.paresGeminados,
            duplas_recreio_autorizadas: qualMinimizada.duplasRecreioAutorizadas || 0,
            resultado_pronto: sanitizeInternalProbeFlagsFromResult(resIndisp100),
          });
        } else if (slotsExcluirUsados.length > 0) {
          diagnosticoIndisponibilidade = {
            fecha_100: true,
            alocadas: demandaTotal,
            demanda: demandaTotal,
            cobertura: 100,
            pares_geminados: qualMinimizada.paresGeminados,
            precisa_flex_pedagogica: diff4.patchPrefs.length > 0 || Object.keys(cleanPatchRg4).length > 0,
            slots_excluir_necessarios: slotsExcluirUsados,
            patch_preferencias_professores: diff4.patchPrefs,
            patch_regras_gerais: cleanPatchRg4,
            micro_quebras_duplas: diff4.quebrasDuplas,
            micro_quebras_total: diff4.quebrasDuplasTotal,
            micro_duplas_recreio: diff4.novasDuplasRecreio,
            micro_recreio_total: diff4.novasDuplasRecreioTotal,
            resumo_quebras_txt: diff4.resumoQuebrasTxt,
            resumo_recreio_txt: diff4.resumoRecreioTxt,
            usou_regras_amplas: usedBroadPed,
            resultado_preview: sanitizeInternalProbeFlagsFromResult(resIndisp100),
          };
        }
      }
    }

    return {
      ...auditoria,
      solucoes_comprovadas: solucoesComprovadas,
      diagnostico_indisponibilidade: diagnosticoIndisponibilidade,
    };
  }

  /**
   * OTIMIZADOR PÓS-100% DE QUALIDADE E ERGONOMIA DOCENTE (PADRÃO URÂNIA+ NOS BASTIDORES):
   * Executado automaticamente sobre uma cópia segura da grade recém-fechada sem quebrar NENHUMA regra aprovada:
   *  - Prioridade 1: Evacuação completa de dias esparsos (1 ou 2 aulas no dia -> +1 dia inteiro de folga livre p/ o professor);
   *  - Prioridade 2: Colapso de super-janelas (ex.: 1º e 6º horário com 4 vagos no meio -> aulas coladas em bloco contínuo);
   *  - Prioridade 3: Fechamento de janelas simples (1 horário vago interno) sem prejudicar colegas (Guarda Estrita de Pareto).
   */
  function otimizarQualidadeDocentePos100(payload, baseResult, options = {}) {
    const startOpt = Date.now();
    const maxBudgetMs = clamp(toInt(options?.maxBudgetMs, 650), 80, 4000);
    const allowPartialGrid = Boolean(options?.allowPartialGrid);
    const targetFilterSet =
      Array.isArray(options?.targetProfIds) && options.targetProfIds.length > 0
        ? new Set(options.targetProfIds.map(Number).filter(n => n > 0))
        : null;

    const emptyReturn = {
      aplicavel: false,
      tempo_ms: 0,
      melhorias: [],
      dias_folga_ganhos_total: 0,
      janelas_eliminadas_total: 0,
      janelas_antes: toInt(baseResult?.metrics?.janelas_docentes, 0),
      janelas_depois: toInt(baseResult?.metrics?.janelas_docentes, 0),
      grade_por_turma_otimizada: null,
      grade_por_professor_otimizada: null,
      metrics_otimizadas: null,
    };

    if (!baseResult?.grade_por_turma || typeof baseResult.grade_por_turma !== "object") {
      return emptyReturn;
    }
    if (!allowPartialGrid && toInt(baseResult?.metrics?.aulas_nao_alocadas, 0) > 0) {
      return emptyReturn;
    }

    const diasList =
      Array.isArray(payload?.dias_semana) && payload.dias_semana.length > 0
        ? payload.dias_semana.map(Number).filter(n => n >= 1 && n <= 6)
        : [1, 2, 3, 4, 5];
    const periodosPorDia = clamp(toInt(payload?.periodos_por_dia, 6), 1, 12);
    const DIAS_PT_OPT = {
      1: "Segunda-feira",
      2: "Terça-feira",
      3: "Quarta-feira",
      4: "Quinta-feira",
      5: "Sexta-feira",
      6: "Sábado",
    };

    const configPedagogica = payload?.config_pedagogica || payload?.configPedagogica || null;
    const rc01MaxConsecutivas = readRc01MaxConsecutivas(configPedagogica);
    const rc02Cfg = readRc02Config(configPedagogica);
    const turnoKey = String(payload?.turno || "matutino").toLowerCase();
    const rawRegrasGerais = sanitizeRegrasGeraisInput(configPedagogica?.regras_gerais);
    const pairGov = buildPairGovernanceIndex(rawRegrasGerais, turnoKey, periodosPorDia);
    const exclMapRoot = buildExcludentesMap(rawRegrasGerais);
    const recIdxRoot = buildRecursosFisicosIndex(rawRegrasGerais, payload?.recursos_fisicos);

    const turmaIds = uniq([
      ...normalizeTurmaIds(payload),
      ...Object.keys(baseResult.grade_por_turma || {}).map(k => toInt(k, 0)).filter(n => n > 0),
    ]);
    const demandasNorm = normalizeDemandas(payload);
    const dispoIdx = buildDisponibilidadeIndex(
      payload?.disponibilidades,
      diasList,
      periodosPorDia,
      payload?.restricoes_interturno,
      rawRegrasGerais
    );

    const nomesProfLookup = new Map();
    if (payload?._nomes_professores && typeof payload._nomes_professores === "object") {
      for (const [k, v] of Object.entries(payload._nomes_professores)) {
        if (v) nomesProfLookup.set(toInt(k, 0), String(v).trim());
      }
    }
    for (const m of Array.isArray(payload?.modulacao) ? payload.modulacao : []) {
      const pid = toInt(m?.professor_id, 0);
      const nm = m?.professor_nome || m?.apelido || m?.nome;
      if (pid && nm && !nomesProfLookup.has(pid)) nomesProfLookup.set(pid, String(nm).trim());
    }
    const getProfLabel = (pid) => nomesProfLookup.get(Number(pid)) || `Prof. #${pid}`;

    // 1) Clona `grade_por_turma` e reconstrói `grade_por_professor` 100% consistente + hidrata flags de Polo e Dupla Obrigatória
    const gpt = cloneGradeMap(baseResult.grade_por_turma);
    const allProfIdsSet = new Set([
      ...demandasNorm.map(d => toInt(d.professor_id, 0)),
      ...Object.keys(baseResult.grade_por_professor || {}).map(k => toInt(k, 0)),
    ]);
    for (const [tIdStr, diasObj] of Object.entries(gpt)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !diasObj) continue;
      if (!Object.prototype.hasOwnProperty.call(diasObj, "_turmaId")) {
        Object.defineProperty(diasObj, "_turmaId", { value: tId, enumerable: false, configurable: true });
      }
      for (const d of diasList) {
        const row = diasObj[d] || {};
        for (let p = 1; p <= periodosPorDia; p++) {
          const c = row[p];
          if (c?.professor_id) allProfIdsSet.add(toInt(c.professor_id, 0));
          for (const cp of Array.isArray(c?.co_professores) ? c.co_professores : []) {
            allProfIdsSet.add(toInt(cp, 0));
          }
        }
      }
    }
    allProfIdsSet.delete(0);
    const allProfIds = Array.from(allProfIdsSet).sort((a, b) => a - b);

    const gpp = initGradePorProfessor(allProfIds, diasList, periodosPorDia);
    // Preserva fixos externos de outros turnos que já estivessem em `baseResult.grade_por_professor`
    const turmaSetLocal = new Set(turmaIds.map(Number));
    for (const [pIdStr, diasObjP] of Object.entries(baseResult.grade_por_professor || {})) {
      const pId = toInt(pIdStr, 0);
      if (!pId || !diasObjP) continue;
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          const cpCell = diasObjP?.[d]?.[p];
          if (cpCell && cpCell.turma_id && !turmaSetLocal.has(Number(cpCell.turma_id))) {
            ensurePath(gpp, pId, d);
            gpp[pId][d][p] = { ...cpCell, locked: true };
          }
        }
      }
    }

    for (const [tIdStr, diasObj] of Object.entries(gpt)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !diasObj) continue;
      for (const d of diasList) {
        const row = diasObj[d] || {};
        for (let p = 1; p <= periodosPorDia; p++) {
          const c = row[p];
          if (!c || !c.professor_id) continue;
          const pId = toInt(c.professor_id, 0);
          ensurePath(gpp, pId, d);
          const prevP = gpp[pId][d][p];
          if (prevP && Number(prevP.turma_id) !== tId) {
            const unidas = uniq([
              ...(Array.isArray(prevP.turmas_unidas) ? prevP.turmas_unidas : [Number(prevP.turma_id)]),
              tId,
            ]);
            c.permitir_turmas_unidas = true;
            if (gpt[prevP.turma_id]?.[d]?.[p]) gpt[prevP.turma_id][d][p].permitir_turmas_unidas = true;
            gpp[pId][d][p] = {
              ...prevP,
              locked: Boolean(prevP.locked || c.locked),
              locked_simultaneo: Boolean(prevP.locked_simultaneo || c.locked_simultaneo),
              permitir_turmas_unidas: true,
              turmas_unidas: unidas,
            };
          } else {
            gpp[pId][d][p] = {
              turma_id: tId,
              disciplina_id: Number(c.disciplina_id),
              ...(c.locked ? { locked: true } : {}),
              ...(c.locked_simultaneo ? { locked_simultaneo: true } : {}),
              ...(c.locked_dupla_obrigatoria ? { locked_dupla_obrigatoria: true } : {}),
              ...(c.dupla_obrigatoria_uid ? { dupla_obrigatoria_uid: c.dupla_obrigatoria_uid } : {}),
              ...(c.permitir_turmas_unidas ? { permitir_turmas_unidas: true } : {}),
            };
          }
          if (Array.isArray(c.co_professores) && c.co_professores.length > 0) {
            for (const cp of c.co_professores) {
              ensurePath(gpp, cp, d);
              gpp[cp][d][p] = {
                turma_id: tId,
                disciplina_id: Number(c.disciplina_id),
                co_docencia: true,
                ...(c.locked ? { locked: true } : {}),
                ...(c.locked_simultaneo ? { locked_simultaneo: true } : {}),
              };
            }
          }
        }
      }
    }

    const blocosSimultaneos = resolveBlocosSimultaneosEngine(
      payload,
      rawRegrasGerais,
      demandasNorm.map(d => ({ ...d, aulas_restantes: d.aulas_semanais })),
      turmaIds,
      turnoKey
    );

    // Reidrata blindagem `locked_simultaneo` para grades carregadas do banco (Rascunho Salvo)
    for (const b of blocosSimultaneos) {
      const bItems = Array.isArray(b?.demandas) ? b.demandas : [];
      if (bItems.length < 2) continue;
      for (const d of diasList) {
        for (let p = 1; p <= periodosPorDia; p++) {
          const allMatch = bItems.every(it => {
            const cell = gpt[it.turma_id]?.[d]?.[p];
            return (
              cell &&
              Number(cell.disciplina_id) === Number(it.disciplina_id) &&
              Number(cell.professor_id) === Number(it.professor_id)
            );
          });
          if (allMatch) {
            for (const it of bItems) {
              if (gpt[it.turma_id]?.[d]?.[p]) gpt[it.turma_id][d][p].locked_simultaneo = true;
              if (gpp[it.professor_id]?.[d]?.[p]) gpp[it.professor_id][d][p].locked_simultaneo = true;
              for (const cp of Array.isArray(it.co_professores) ? it.co_professores : []) {
                if (gpp[cp]?.[d]?.[p]) gpp[cp][d][p].locked_simultaneo = true;
              }
            }
          }
        }
      }
    }

    const poloNonSimplesPairsSet = new Set();
    for (const b of blocosSimultaneos) {
      const bItems = b.demandas || [];
      if (bItems.some(it => getModoAulasDuplasProfessor(payload?.preferencias, it.professor_id, rawRegrasGerais) !== "simples")) {
        for (const it of bItems) {
          poloNonSimplesPairsSet.add(`${it.turma_id}|${it.disciplina_id}`);
        }
      }
    }

    const rgWork = {
      ...(rawRegrasGerais || {}),
      _turno: turnoKey,
      _pairGov: pairGov,
      _excludentesMap: exclMapRoot,
      _recursosIdx: recIdxRoot,
      _recursosFisicosIdx: recIdxRoot,
      _gradePorTurmaRef: gpt,
      _gradePorProfessorRef: gpp,
      _dispoIdxRef: dispoIdx,
      _preferenciasRef: payload?.preferencias || null,
      _demandasNormRef: demandasNorm,
    };
    rgWork._tetoAulaSimplesMap = buildTetoAulaSimplesMap(
      demandasNorm,
      [],
      dispoIdx,
      diasList,
      periodosPorDia,
      payload?.preferencias,
      rgWork,
      poloNonSimplesPairsSet
    );

    // Reidrata `locked_dupla_obrigatoria` para todos os pares adjacentes existentes de professores 🔒 Obrigatórios
    let uidHydrateSeq = 1;
    for (const [tIdStr, diasObj] of Object.entries(gpt)) {
      const tId = toInt(tIdStr, 0);
      if (!tId || !diasObj) continue;
      for (const d of diasList) {
        const row = diasObj[d] || {};
        let p = 1;
        while (p < periodosPorDia) {
          const c1 = row[p];
          const c2 = row[p + 1];
          if (
            c1 &&
            c2 &&
            !c1.locked &&
            !c2.locked &&
            !c1.locked_simultaneo &&
            !c2.locked_simultaneo &&
            Number(c1.disciplina_id) === Number(c2.disciplina_id) &&
            Number(c1.professor_id) === Number(c2.professor_id) &&
            getModoAulasDuplasProfessor(payload?.preferencias, c1.professor_id, rgWork) === "obrigatorio"
          ) {
            const uid = c1.dupla_obrigatoria_uid || c2.dupla_obrigatoria_uid || `dupla_pos100_${uidHydrateSeq++}`;
            c1.locked_dupla_obrigatoria = true;
            c2.locked_dupla_obrigatoria = true;
            c1.dupla_obrigatoria_uid = uid;
            c2.dupla_obrigatoria_uid = uid;
            const pid = Number(c1.professor_id);
            if (gpp[pid]?.[d]?.[p]) {
              gpp[pid][d][p].locked_dupla_obrigatoria = true;
              gpp[pid][d][p].dupla_obrigatoria_uid = uid;
            }
            if (gpp[pid]?.[d]?.[p + 1]) {
              gpp[pid][d][p + 1].locked_dupla_obrigatoria = true;
              gpp[pid][d][p + 1].dupla_obrigatoria_uid = uid;
            }
            p += 2;
          } else {
            p += 1;
          }
        }
      }
    }

    const countAllocatedCells = (gptObj) => {
      let tot = 0;
      for (const diasObj of Object.values(gptObj || {})) {
        for (const d of diasList) {
          const row = diasObj?.[d];
          if (!row) continue;
          for (let p = 1; p <= periodosPorDia; p++) {
            if (row[p]?.professor_id) tot++;
          }
        }
      }
      return tot;
    };

    const baseCellCount = countAllocatedCells(gpt);
    if (baseCellCount === 0) return emptyReturn;

    const baseQual = evaluateGradePedagogicalQuality(
      gpt,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      rgWork,
      turnoKey,
      dispoIdx,
      blocosSimultaneos,
      gpp
    );

    const availCapByProfDay = new Map();
    for (const pid of allProfIds) {
      const caps = [];
      for (const d of diasList) {
        let c = 0;
        for (let p = 1; p <= periodosPorDia; p++) {
          if (professorPode(dispoIdx, pid, d, p)) c++;
        }
        const dailyCap = dispoIdx?.dailyMaxByProf?.get(`${pid}|${d}`);
        if (dailyCap !== undefined) c = Math.min(c, dailyCap);
        caps.push(c);
      }
      caps.sort((a, b) => b - a);
      availCapByProfDay.set(pid, caps);
    }

    function computeProfStats(gppObj, pid) {
      const pGrade = gppObj?.[pid] || {};
      const diasAtivos = [];
      const porDia = new Map();
      let totalAulas = 0;
      let janelasTotal = 0;
      let maiorJanelaDia = 0;
      let diasUmaAula = 0;
      let diasDuasAulas = 0;

      for (const d of diasList) {
        const row = pGrade[d] || {};
        const periods = [];
        let hasImmovable = false;
        for (let p = 1; p <= periodosPorDia; p++) {
          const cell = row[p];
          if (cell && (cell.turma_id || cell.disciplina_id)) {
            periods.push(p);
            if (
              cell.locked ||
              cell.locked_simultaneo ||
              cell.co_docencia ||
              (Array.isArray(cell.turmas_unidas) && cell.turmas_unidas.length > 1)
            ) {
              hasImmovable = true;
            }
          }
        }
        const count = periods.length;
        if (count > 0) {
          totalAulas += count;
          diasAtivos.push(d);
          const firstP = periods[0];
          const lastP = periods[count - 1];
          const janelas = count >= 2 ? lastP - firstP + 1 - count : 0;
          janelasTotal += janelas;
          if (janelas > maiorJanelaDia) maiorJanelaDia = janelas;
          if (count === 1) diasUmaAula++;
          else if (count === 2) diasDuasAulas++;
          porDia.set(d, { count, firstP, lastP, janelas, periods, hasImmovable });
        } else {
          porDia.set(d, { count: 0, firstP: 0, lastP: 0, janelas: 0, periods: [], hasImmovable: false });
        }
      }

      const caps = availCapByProfDay.get(pid) || [];
      let accCap = 0;
      let minDiasPossivel = 0;
      for (const c of caps) {
        if (accCap >= totalAulas) break;
        if (c > 0) {
          accCap += c;
          minDiasPossivel++;
        }
      }
      if (accCap < totalAulas) minDiasPossivel = diasAtivos.length;
      const maxDiasPref = toInt(getPrefProfessor(payload?.preferencias, pid)?.max_dias_trabalho_semana, 0);
      if (maxDiasPref > 0) minDiasPossivel = Math.min(minDiasPossivel, maxDiasPref);

      const diasExtrasEvitaveis = Math.max(0, diasAtivos.length - minDiasPossivel);

      let gapPain = 0;
      for (const stD of porDia.values()) {
        if (stD.janelas >= 3) gapPain += stD.janelas * 520 + 950;
        else if (stD.janelas === 2) gapPain += stD.janelas * 460 + 480;
        else if (stD.janelas === 1) gapPain += 390;
      }

      const sparsePain =
        diasExtrasEvitaveis * 3100 +
        (diasExtrasEvitaveis > 0 ? diasUmaAula * 950 + diasDuasAulas * 380 : diasUmaAula * 480);

      return {
        professor_id: pid,
        totalAulas,
        diasAtivos,
        minDiasPossivel,
        diasExtrasEvitaveis,
        janelasTotal,
        maiorJanelaDia,
        diasUmaAula,
        diasDuasAulas,
        porDia,
        painScore: sparsePain + gapPain,
      };
    }

    function computeAllStats(gppObj) {
      const map = new Map();
      let totalPain = 0;
      for (const pid of allProfIds) {
        const st = computeProfStats(gppObj, pid);
        map.set(pid, st);
        totalPain += st.painScore;
      }
      return { map, totalPain };
    }

    const origBundle = computeAllStats(gpp);
    const origStatsMap = origBundle.map;
    let curStatsMap = origBundle.map;
    let curGlobalPain = origBundle.totalPain;
    let curParesGeminados = baseQual.paresGeminados;
    let curDuplasPrioridadeAtendidas = baseQual.duplasPrioridadeDisciplinasAtendidas || 0;
    let curIntervalo48hAtendidos = baseQual.intervalo48hParesDiasAtendidos || 0;
    const discPrioOpt = buildDiscGeminationPriorityIndex(rgWork);
    const int48Opt = buildIntervalo48hIndex(rgWork);
    const protectedImprovedProfs = new Set();

    function syncRgRefs() {
      rgWork._gradePorTurmaRef = gpt;
      rgWork._gradePorProfessorRef = gpp;
    }

    function restoreSnapshots(snapT, snapP) {
      for (const k of Object.keys(gpt)) delete gpt[k];
      for (const [k, v] of Object.entries(snapT)) {
        if (!Object.prototype.hasOwnProperty.call(v, "_turmaId")) {
          Object.defineProperty(v, "_turmaId", { value: toInt(k, 0), enumerable: false, configurable: true });
        }
        gpt[k] = v;
      }
      for (const k of Object.keys(gpp)) delete gpp[k];
      for (const [k, v] of Object.entries(snapP)) gpp[k] = v;
      syncRgRefs();
    }

    // Guarda Estrita de Pareto sobre colegas: proibido estragar a agenda de outro professor para melhorar o alvo!
    function areColleaguesUninjured(targetPid, nextMapOpt = null, allowSingleLessonDayTrade = false) {
      const mapAfter = nextMapOpt || computeAllStats(gpp).map;
      for (const otherPid of allProfIds) {
        if (otherPid === targetPid) continue;
        const stB = curStatsMap.get(otherPid);
        const stA = mapAfter.get(otherPid);
        const stO = origStatsMap.get(otherPid);
        if (!stB || !stA || !stO) continue;

        if (stA.diasAtivos.length > stB.diasAtivos.length) return false;
        if (!allowSingleLessonDayTrade && stA.diasUmaAula > stB.diasUmaAula) return false;
        if (stA.maiorJanelaDia > Math.max(1, stB.maiorJanelaDia)) return false;
        if (stA.janelasTotal > stO.janelasTotal + 1 || stA.janelasTotal > stB.janelasTotal + 1) return false;

        if (protectedImprovedProfs.has(otherPid)) {
          if (stA.janelasTotal > stB.janelasTotal || stA.painScore > stB.painScore + 10) return false;
        }
      }
      return true;
    }

    function acceptValidatedCommit(pid, validated) {
      curStatsMap = validated.map;
      curGlobalPain = validated.totalPain;
      curParesGeminados = validated.paresGeminados;
      curDuplasPrioridadeAtendidas = validated.duplasPrioridadeDisciplinasAtendidas;
      curIntervalo48hAtendidos = validated.intervalo48hParesDiasAtendidos;
      protectedImprovedProfs.add(pid);
    }

    function validateCandidateCommit(targetPid) {
      syncRgRefs();
      if (countAllocatedCells(gpt) !== baseCellCount) return null;

      const q = evaluateGradePedagogicalQuality(
        gpt,
        diasList,
        periodosPorDia,
        rc01MaxConsecutivas,
        rc02Cfg,
        rgWork,
        turnoKey,
        dispoIdx,
        blocosSimultaneos,
        gpp
      );

      if (
        q.violacoesIndisponibilidade > baseQual.violacoesIndisponibilidade ||
        q.violacoesInterturno > baseQual.violacoesInterturno ||
        q.violacoesCapacidadeSalas > baseQual.violacoesCapacidadeSalas ||
        q.violacoesBlocosSimultaneos > baseQual.violacoesBlocosSimultaneos ||
        q.violacoesSeparadasMesmoDia > baseQual.violacoesSeparadasMesmoDia ||
        q.violacoesMaxDia > baseQual.violacoesMaxDia ||
        q.violacoesParesBloqueados > baseQual.violacoesParesBloqueados ||
        q.duplasRecreioAutorizadas > baseQual.duplasRecreioAutorizadas ||
        q.violacoesDisciplinasExcludentes > baseQual.violacoesDisciplinasExcludentes ||
        q.paresObrigatoriosFaltantes > baseQual.paresObrigatoriosFaltantes ||
        q.duplasObrigatoriasProfFaltantes > baseQual.duplasObrigatoriasProfFaltantes
      ) {
        return null;
      }

      const nextBundle = computeAllStats(gpp);
      const stBeforeTarget = curStatsMap.get(targetPid);
      const stAfterTarget = nextBundle.map.get(targetPid);
      if (!stBeforeTarget || !stAfterTarget) return null;

      const ganhouDiaFolga = stAfterTarget.diasAtivos.length < stBeforeTarget.diasAtivos.length;
      const minPairsAllowed = ganhouDiaFolga ? Math.max(0, curParesGeminados - 1) : curParesGeminados;
      if (q.paresGeminados < minPairsAllowed) return null;
      if (
        discPrioOpt.hasRanking &&
        (q.duplasPrioridadeDisciplinasAtendidas || 0) < curDuplasPrioridadeAtendidas
      ) {
        return null;
      }
      if (int48Opt.hasAny) {
        const max48hDrop = ganhouDiaFolga || stBeforeTarget.maiorJanelaDia >= 3 ? 1 : 0;
        if ((q.intervalo48hParesDiasAtendidos || 0) < curIntervalo48hAtendidos - max48hDrop) {
          return null;
        }
      }

      if (stAfterTarget.painScore > stBeforeTarget.painScore - 80) return null;
      if (nextBundle.totalPain > curGlobalPain - 100) return null;
      if (!areColleaguesUninjured(targetPid, nextBundle.map, ganhouDiaFolga)) return null;

      return {
        ...nextBundle,
        paresGeminados: q.paresGeminados,
        duplasPrioridadeDisciplinasAtendidas: q.duplasPrioridadeDisciplinasAtendidas || 0,
        intervalo48hParesDiasAtendidos: q.intervalo48hParesDiasAtendidos || 0,
      };
    }

    function countProfLessonsOnDay(pIdCheck, dCheck) {
      const row = gpp[pIdCheck]?.[dCheck];
      if (!row) return 0;
      let c = 0;
      for (let p = 1; p <= periodosPorDia; p++) if (row[p]) c++;
      return c;
    }

    function projectedDayGap(pIdCheck, dCheck, pAdd) {
      const row = gpp[pIdCheck]?.[dCheck] || {};
      const ps = [];
      for (let p = 1; p <= periodosPorDia; p++) if (row[p]) ps.push(p);
      if (!ps.includes(pAdd)) ps.push(pAdd);
      if (ps.length < 2) return 0;
      ps.sort((a, b) => a - b);
      return ps[ps.length - 1] - ps[0] + 1 - ps.length;
    }

    function canDirectPlaceInTurmaAt(tId, pIdX, discX, dX, pX) {
      return (
        !gpt[tId]?.[dX]?.[pX] &&
        !gpp[pIdX]?.[dX]?.[pX] &&
        professorPodeSemEvitarForte(dispoIdx, pIdX, dX, pX) &&
        canProfRespectDailyCpfCap(dispoIdx, gpp[pIdX], pIdX, dX, 1) &&
        canUseRecursosFisicosAt(gpt, rgWork, dX, pX, discX, tId, null, true) &&
        canPlaceDiscInTurmaSlot({
          turmaGrade: gpt[tId],
          dia: dX,
          periodo: pX,
          disciplinaId: discX,
          professorId: pIdX,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais: rgWork,
          strictPedagogical: true,
        })
      );
    }

    function relocateDisplacedSingle(tId, discOcc, profOcc, preferredDia, preferredPer) {
      const stOccB = curStatsMap.get(profOcc);
      const curActiveWithoutOcc = diasList.filter(d => countProfLessonsOnDay(profOcc, d) > 0);

      if (preferredDia && preferredPer) {
        const directDaysOcc = curActiveWithoutOcc.includes(preferredDia)
          ? curActiveWithoutOcc.length
          : curActiveWithoutOcc.length + 1;
        const curGapOccPref = stOccB?.porDia?.get(preferredDia)?.janelas || 0;
        const projGapOccPref = projectedDayGap(profOcc, preferredDia, preferredPer);

        // Tier 1: Troca direta 100% indolor para o colega (0 dia extra e 0 janela nova)
        const zeroPainDirectForOcc =
          !stOccB || (directDaysOcc <= stOccB.diasAtivos.length && projGapOccPref <= curGapOccPref);

        if (zeroPainDirectForOcc && canDirectPlaceInTurmaAt(tId, profOcc, discOcc, preferredDia, preferredPer)) {
          setSlot(gpt, gpp, tId, profOcc, preferredDia, preferredPer, discOcc);
          return true;
        }

        // Tier 2: Rotação 1-hop intra-turma 100% indolor (0 dia extra e 0 janela nova nos colegas)
        if (!gpt[tId]?.[preferredDia]?.[preferredPer]) {
          for (const dMid of diasList) {
            const midDaysOcc = curActiveWithoutOcc.includes(dMid)
              ? curActiveWithoutOcc.length
              : curActiveWithoutOcc.length + 1;
            if (stOccB && midDaysOcc > stOccB.diasAtivos.length) continue;
            const curGapOccMid = stOccB?.porDia?.get(dMid)?.janelas || 0;

            for (let pMid = 1; pMid <= periodosPorDia; pMid++) {
              if (dMid === preferredDia && pMid === preferredPer) continue;
              if (gpp[profOcc]?.[dMid]?.[pMid]) continue;
              if (!professorPodeSemEvitarForte(dispoIdx, profOcc, dMid, pMid)) continue;
              if (!canProfRespectDailyCpfCap(dispoIdx, gpp[profOcc], profOcc, dMid, 1)) continue;
              if (stOccB && projectedDayGap(profOcc, dMid, pMid) > curGapOccMid) continue;

              const cellMid = gpt[tId]?.[dMid]?.[pMid];
              if (!cellMid || !isCellMovableSingle(cellMid)) continue;
              const profMid = Number(cellMid.professor_id);
              const discMid = Number(cellMid.disciplina_id);
              if (!profMid || profMid === profOcc) continue;

              if (gpp[profMid]?.[preferredDia]?.[preferredPer]) continue;
              if (!professorPodeSemEvitarForte(dispoIdx, profMid, preferredDia, preferredPer)) continue;
              if (dMid !== preferredDia && !canProfRespectDailyCpfCap(dispoIdx, gpp[profMid], profMid, preferredDia, 1)) {
                continue;
              }

              const stMidB = curStatsMap.get(profMid);
              const midStayingOnDMid = countProfLessonsOnDay(profMid, dMid) > 1;
              const midAlreadyOnPref = countProfLessonsOnDay(profMid, preferredDia) > 0;
              if (dMid !== preferredDia && midStayingOnDMid && !midAlreadyOnPref) continue;
              const curGapMidPref = stMidB?.porDia?.get(preferredDia)?.janelas || 0;
              if (stMidB && projectedDayGap(profMid, preferredDia, preferredPer) > curGapMidPref) {
                continue;
              }

              clearSlot(gpt, gpp, tId, profMid, dMid, pMid);
              let okHop = false;
              if (canDirectPlaceInTurmaAt(tId, profOcc, discOcc, dMid, pMid)) {
                setSlot(gpt, gpp, tId, profOcc, dMid, pMid, discOcc);
                if (canDirectPlaceInTurmaAt(tId, profMid, discMid, preferredDia, preferredPer)) {
                  setSlot(gpt, gpp, tId, profMid, preferredDia, preferredPer, discMid);
                  okHop =
                    isTurmaDayPedagogicallyValid({
                      turmaGrade: gpt[tId],
                      dia: dMid,
                      periodosPorDia,
                      rc01MaxConsecutivas,
                      rc02Cfg,
                      regrasGerais: rgWork,
                      strictPedagogical: true,
                    }) &&
                    (dMid === preferredDia ||
                      isTurmaDayPedagogicallyValid({
                        turmaGrade: gpt[tId],
                        dia: preferredDia,
                        periodosPorDia,
                        rc01MaxConsecutivas,
                        rc02Cfg,
                        regrasGerais: rgWork,
                        strictPedagogical: true,
                      }));
                  if (!okHop) clearSlot(gpt, gpp, tId, profMid, preferredDia, preferredPer);
                }
                if (!okHop) clearSlot(gpt, gpp, tId, profOcc, dMid, pMid);
              }
              if (okHop) return true;
              setSlot(gpt, gpp, tId, profMid, dMid, pMid, discMid);
            }
          }
        }

        // Tier 3: Troca direta com tolerância máxima de 1 janela simples (aceita apenas se ganho global Pareto compensar muito, ex.: liberar dia inteiro ou extinguir super-janela de 4 vagos!)
        const boundedDirectForOcc =
          !stOccB ||
          (directDaysOcc <= stOccB.diasAtivos.length && projGapOccPref <= Math.max(1, stOccB.maiorJanelaDia));
        if (boundedDirectForOcc && canDirectPlaceInTurmaAt(tId, profOcc, discOcc, preferredDia, preferredPer)) {
          setSlot(gpt, gpp, tId, profOcc, preferredDia, preferredPer, discOcc);
          return true;
        }
      }

      return tryPlaceWithAllOperators({
        gradePorTurma: gpt,
        gradePorProfessor: gpp,
        dispoIdx,
        diasList,
        periodosPorDia,
        turmaId: tId,
        professorId: profOcc,
        disciplinaId: discOcc,
        rc01MaxConsecutivas,
        rc02Cfg,
        regrasGerais: rgWork,
        turno: turnoKey,
        preferencias: payload?.preferencias,
        coProfessores: null,
        strictPedagogical: true,
      });
    }

    function isCellMovableSingle(c) {
      if (!c) return false;
      if (c.locked || c.locked_simultaneo || c.locked_dupla_obrigatoria) return false;
      if (c.co_professores?.length || c.permitir_turmas_unidas) return false;
      return true;
    }

    // Move 1 aula avulsa de `pid` de `(t0, dFrom, pFrom)` para `(t0, dTo, pTo)` (onde `pid` está livre!)
    function executeSingleMoveInPlace(pid, t0, disc0, dFrom, pFrom, dTo, pTo) {
      if (gpp[pid]?.[dTo]?.[pTo]) return false;
      if (!professorPodeSemEvitarForte(dispoIdx, pid, dTo, pTo)) return false;
      if (dTo !== dFrom && !canProfRespectDailyCpfCap(dispoIdx, gpp[pid], pid, dTo, 1)) return false;

      const occ = gpt[t0]?.[dTo]?.[pTo] || null;
      if (occ && !isCellMovableSingle(occ)) return false;

      clearSlot(gpt, gpp, t0, pid, dFrom, pFrom);
      let occInfo = null;
      if (occ) {
        occInfo = { disc: Number(occ.disciplina_id), prof: Number(occ.professor_id) };
        clearSlot(gpt, gpp, t0, occInfo.prof, dTo, pTo);
      }

      if (
        !canUseRecursosFisicosAt(gpt, rgWork, dTo, pTo, disc0, t0, null, true) ||
        !canPlaceDiscInTurmaSlot({
          turmaGrade: gpt[t0],
          dia: dTo,
          periodo: pTo,
          disciplinaId: disc0,
          professorId: pid,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais: rgWork,
          strictPedagogical: true,
        })
      ) {
        return false;
      }

      setSlot(gpt, gpp, t0, pid, dTo, pTo, disc0);

      if (
        !isTurmaDayPedagogicallyValid({
          turmaGrade: gpt[t0],
          dia: dTo,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais: rgWork,
          strictPedagogical: true,
        }) ||
        (dFrom !== dTo &&
          !isTurmaDayPedagogicallyValid({
            turmaGrade: gpt[t0],
            dia: dFrom,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais: rgWork,
            strictPedagogical: true,
          }))
      ) {
        return false;
      }

      if (occInfo) {
        if (!relocateDisplacedSingle(t0, occInfo.disc, occInfo.prof, dFrom, pFrom)) {
          return false;
        }
      }
      return true;
    }

    // Move 1 bloco geminado 2h intacto de `pid` de `(t0, dFrom, pSFrom..pSFrom+1)` para `(t0, dTo, pSTo..pSTo+1)`
    function executePairBlockMoveInPlace(pid, t0, disc0, meta0, dFrom, pSFrom, dTo, pSTo) {
      if (pSTo < 1 || pSTo + 1 > periodosPorDia) return false;
      if (isPairBlockedForProf(pairGov, pSTo, payload?.preferencias, pid, rgWork, t0, dTo)) return false;

      const overlap1 = dTo === dFrom && (pSTo === pSFrom || pSTo === pSFrom + 1);
      const overlap2 = dTo === dFrom && (pSTo + 1 === pSFrom || pSTo + 1 === pSFrom + 1);
      if (!overlap1 && gpp[pid]?.[dTo]?.[pSTo]) return false;
      if (!overlap2 && gpp[pid]?.[dTo]?.[pSTo + 1]) return false;
      if (
        !professorPodeSemEvitarForte(dispoIdx, pid, dTo, pSTo) ||
        !professorPodeSemEvitarForte(dispoIdx, pid, dTo, pSTo + 1)
      ) {
        return false;
      }
      if (dTo !== dFrom && !canProfRespectDailyCpfCap(dispoIdx, gpp[pid], pid, dTo, 2)) return false;
      if (dTo !== dFrom && countDiscInDay(gpt[t0], dTo, disc0) > 0) return false;

      const occ1 = overlap1 ? null : gpt[t0]?.[dTo]?.[pSTo] || null;
      const occ2 = overlap2 ? null : gpt[t0]?.[dTo]?.[pSTo + 1] || null;

      // Caso A: destino ocupado por outra dupla 2h intacta móvel (mesmo que seja `locked_dupla_obrigatoria`!)
      const destIsIntactMovablePair =
        occ1 &&
        occ2 &&
        !occ1.locked &&
        !occ2.locked &&
        !occ1.locked_simultaneo &&
        !occ2.locked_simultaneo &&
        !occ1.co_professores?.length &&
        !occ2.co_professores?.length &&
        !occ1.permitir_turmas_unidas &&
        !occ2.permitir_turmas_unidas &&
        Number(occ1.disciplina_id) === Number(occ2.disciplina_id) &&
        Number(occ1.professor_id) === Number(occ2.professor_id) &&
        (!occ1.locked_dupla_obrigatoria || occ1.dupla_obrigatoria_uid === occ2.dupla_obrigatoria_uid);

      if (destIsIntactMovablePair && dTo !== dFrom) {
        const profB = Number(occ1.professor_id);
        const discB = Number(occ1.disciplina_id);
        const metaB = occ1.locked_dupla_obrigatoria
          ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: occ1.dupla_obrigatoria_uid }
          : null;

        if (
          isPairBlockedForProf(pairGov, pSFrom, payload?.preferencias, profB, rgWork, t0, dFrom) ||
          gpp[profB]?.[dFrom]?.[pSFrom] ||
          gpp[profB]?.[dFrom]?.[pSFrom + 1] ||
          !professorPodeSemEvitarForte(dispoIdx, profB, dFrom, pSFrom) ||
          !professorPodeSemEvitarForte(dispoIdx, profB, dFrom, pSFrom + 1) ||
          !canProfRespectDailyCpfCap(dispoIdx, gpp[profB], profB, dFrom, 2) ||
          countDiscInDay(gpt[t0], dFrom, discB) > 0
        ) {
          return false;
        }

        clearSlot(gpt, gpp, t0, pid, dFrom, pSFrom);
        clearSlot(gpt, gpp, t0, pid, dFrom, pSFrom + 1);
        clearSlot(gpt, gpp, t0, profB, dTo, pSTo);
        clearSlot(gpt, gpp, t0, profB, dTo, pSTo + 1);

        setSlot(gpt, gpp, t0, pid, dTo, pSTo, disc0, false, [], meta0);
        setSlot(gpt, gpp, t0, pid, dTo, pSTo + 1, disc0, false, [], meta0);
        setSlot(gpt, gpp, t0, profB, dFrom, pSFrom, discB, false, [], metaB);
        setSlot(gpt, gpp, t0, profB, dFrom, pSFrom + 1, discB, false, [], metaB);

        return (
          isTurmaDayPedagogicallyValid({
            turmaGrade: gpt[t0],
            dia: dTo,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais: rgWork,
            strictPedagogical: true,
          }) &&
          isTurmaDayPedagogicallyValid({
            turmaGrade: gpt[t0],
            dia: dFrom,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais: rgWork,
            strictPedagogical: true,
          }) &&
          areRecursosFisicosValidInDays(gpt, rgWork, uniq([dFrom, dTo]), periodosPorDia, true)
        );
      }

      // Caso B: ocupantes são células simples móveis
      if ((occ1 && !isCellMovableSingle(occ1)) || (occ2 && !isCellMovableSingle(occ2))) {
        return false;
      }

      const displaced = [];
      clearSlot(gpt, gpp, t0, pid, dFrom, pSFrom);
      clearSlot(gpt, gpp, t0, pid, dFrom, pSFrom + 1);
      if (occ1) {
        displaced.push({ disc: Number(occ1.disciplina_id), prof: Number(occ1.professor_id), prefP: pSFrom });
        clearSlot(gpt, gpp, t0, occ1.professor_id, dTo, pSTo);
      }
      if (occ2) {
        displaced.push({ disc: Number(occ2.disciplina_id), prof: Number(occ2.professor_id), prefP: pSFrom + 1 });
        clearSlot(gpt, gpp, t0, occ2.professor_id, dTo, pSTo + 1);
      }

      if (
        !canUseRecursosFisicosAt(gpt, rgWork, dTo, pSTo, disc0, t0, null, true) ||
        !canUseRecursosFisicosAt(gpt, rgWork, dTo, pSTo + 1, disc0, t0, null, true)
      ) {
        return false;
      }

      setSlot(gpt, gpp, t0, pid, dTo, pSTo, disc0, false, [], meta0);
      setSlot(gpt, gpp, t0, pid, dTo, pSTo + 1, disc0, false, [], meta0);

      if (
        !isTurmaDayPedagogicallyValid({
          turmaGrade: gpt[t0],
          dia: dTo,
          periodosPorDia,
          rc01MaxConsecutivas,
          rc02Cfg,
          regrasGerais: rgWork,
          strictPedagogical: true,
        }) ||
        (dFrom !== dTo &&
          !isTurmaDayPedagogicallyValid({
            turmaGrade: gpt[t0],
            dia: dFrom,
            periodosPorDia,
            rc01MaxConsecutivas,
            rc02Cfg,
            regrasGerais: rgWork,
            strictPedagogical: true,
          }))
      ) {
        return false;
      }

      for (const dp of displaced) {
        if (!relocateDisplacedSingle(t0, dp.disc, dp.prof, dFrom, dp.prefP)) {
          return false;
        }
      }
      return true;
    }

    // Pontua quão bom é o horário livre `(dDest, pDest)` para receber uma aula de `pid` (menor score = mais contíguo / fecha buraco!)
    function scoreTargetSlotForProf(pid, dDest, pDest) {
      const rowP = gpp[pid]?.[dDest] || {};
      const ps = [];
      for (let p = 1; p <= periodosPorDia; p++) {
        if (rowP[p]) ps.push(p);
      }
      if (ps.length === 0) return 5000;
      const newPs = [...ps, pDest].sort((a, b) => a - b);
      const oldGaps = ps[ps.length - 1] - ps[0] + 1 - ps.length;
      const newGaps = newPs[newPs.length - 1] - newPs[0] + 1 - newPs.length;
      const gapDelta = newGaps - oldGaps; // negativo se FECHOU uma janela existente!
      const isAdj = ps.some(x => Math.abs(x - pDest) === 1);
      return gapDelta * 500 + (isAdj ? -120 : 200) - ps.length * 10;
    }

    // ── OPERADOR 1: Evacuação Completa de Dia Esparso (1 ou 2 aulas no dia -> +1 Dia de Folga!) ──
    function tryEvacuateSparseDaysOfProf(pid) {
      let evacuatedAny = false;
      for (let guard = 0; guard < 3; guard++) {
        if (Date.now() - startOpt >= maxBudgetMs) break;
        const st = curStatsMap.get(pid);
        if (!st || st.diasExtrasEvitaveis <= 0) break;

        // Ordena dias candidatos priorizando: 1 aula isolada OU 2 aulas c/ super-janela (ex.: Quarta do PROF_23 antes de Segunda!)
        const sparseCandidates = st.diasAtivos
          .map(d => ({ d, info: st.porDia.get(d) }))
          .filter(({ info }) => info && !info.hasImmovable && info.count >= 1 && info.count <= 2)
          .sort((a, b) => {
            const painA = a.info.janelas * 520 + (a.info.count === 1 ? 1300 : 400);
            const painB = b.info.janelas * 520 + (b.info.count === 1 ? 1300 : 400);
            return painB - painA;
          });

        if (sparseCandidates.length === 0) break;

        let freedOneDay = false;
        for (const { d: dSparse, info } of sparseCandidates) {
          if (Date.now() - startOpt >= maxBudgetMs) break;
          const otherActiveDays = st.diasAtivos.filter(x => x !== dSparse);
          if (otherActiveDays.length === 0) continue;

          const ps = info.periods;
          const cFirst = gpp[pid]?.[dSparse]?.[ps[0]];
          if (!cFirst) continue;

          // Subcaso 1A: Dia esparso contém 1 dupla geminada intacta (ex.: Segunda #5-#6 em 9º ANO J)
          const isIntact2h =
            ps.length === 2 &&
            ps[1] === ps[0] + 1 &&
            gpp[pid]?.[dSparse]?.[ps[1]] &&
            Number(gpp[pid][dSparse][ps[1]].turma_id) === Number(cFirst.turma_id) &&
            Number(gpp[pid][dSparse][ps[1]].disciplina_id) === Number(cFirst.disciplina_id);

          if (isIntact2h) {
            const t0 = Number(cFirst.turma_id);
            const disc0 = Number(cFirst.disciplina_id);
            const cellTurma0 = gpt[t0]?.[dSparse]?.[ps[0]];
            if (!cellTurma0 || cellTurma0.co_professores?.length || cellTurma0.permitir_turmas_unidas) continue;
            const meta0 = cellTurma0.locked_dupla_obrigatoria
              ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cellTurma0.dupla_obrigatoria_uid }
              : null;

            const targetWindows = [];
            for (const dDest of otherActiveDays) {
              for (let pSTo = 1; pSTo < periodosPorDia; pSTo++) {
                if (gpp[pid]?.[dDest]?.[pSTo] || gpp[pid]?.[dDest]?.[pSTo + 1]) continue;
                if (isPairBlockedForProf(pairGov, pSTo, payload?.preferencias, pid, rgWork, t0, dDest)) continue;
                if (
                  !professorPodeSemEvitarForte(dispoIdx, pid, dDest, pSTo) ||
                  !professorPodeSemEvitarForte(dispoIdx, pid, dDest, pSTo + 1)
                ) {
                  continue;
                }
                const sc =
                  scoreTargetSlotForProf(pid, dDest, pSTo) + scoreTargetSlotForProf(pid, dDest, pSTo + 1);
                targetWindows.push({ dDest, pSTo, sc });
              }
            }
            targetWindows.sort((a, b) => a.sc - b.sc);

            for (const { dDest, pSTo } of targetWindows) {
              const snapT = cloneGradeMap(gpt);
              const snapP = cloneGradeMap(gpp);
              const okMove = executePairBlockMoveInPlace(pid, t0, disc0, meta0, dSparse, ps[0], dDest, pSTo);
              if (okMove) {
                const validated = validateCandidateCommit(pid);
                if (validated) {
                  acceptValidatedCommit(pid, validated);
                  freedOneDay = true;
                  evacuatedAny = true;
                  break;
                }
              }
              restoreSnapshots(snapT, snapP);
            }
            if (freedOneDay) break;
          }

          // Subcaso 1B: 1 aula isolada OU 2 aulas avulsas (ex.: Quarta #1 em 8º ANO H e #6 em 8º ANO I!)
          const lessonsToEvac = [];
          let canBreakAll = true;
          for (const pOrig of ps) {
            const cpInfo = gpp[pid]?.[dSparse]?.[pOrig];
            const tIdL = Number(cpInfo?.turma_id || 0);
            const cellTL = gpt[tIdL]?.[dSparse]?.[pOrig];
            if (!tIdL || !cellTL || !isCellMovableSingle(cellTL)) {
              canBreakAll = false;
              break;
            }
            lessonsToEvac.push({ t0: tIdL, disc0: Number(cellTL.disciplina_id), pOrig });
          }
          if (!canBreakAll) continue;

          const snapTDay = cloneGradeMap(gpt);
          const snapPDay = cloneGradeMap(gpp);
          let allMovedOut = true;

          for (const itemL of lessonsToEvac) {
            const slotCands = [];
            for (const dDest of otherActiveDays) {
              for (let pDest = 1; pDest <= periodosPorDia; pDest++) {
                if (gpp[pid]?.[dDest]?.[pDest]) continue;
                if (!professorPodeSemEvitarForte(dispoIdx, pid, dDest, pDest)) continue;
                slotCands.push({
                  dDest,
                  pDest,
                  sc: scoreTargetSlotForProf(pid, dDest, pDest),
                });
              }
            }
            slotCands.sort((a, b) => a.sc - b.sc);

            let movedThisLesson = false;
            for (const { dDest, pDest } of slotCands) {
              const snapStepT = cloneGradeMap(gpt);
              const snapStepP = cloneGradeMap(gpp);
              if (
                executeSingleMoveInPlace(pid, itemL.t0, itemL.disc0, dSparse, itemL.pOrig, dDest, pDest) &&
                areColleaguesUninjured(pid, null, true)
              ) {
                movedThisLesson = true;
                break;
              }
              restoreSnapshots(snapStepT, snapStepP);
            }

            if (!movedThisLesson) {
              allMovedOut = false;
              break;
            }
          }

          if (allMovedOut) {
            const validated = validateCandidateCommit(pid);
            if (validated) {
              acceptValidatedCommit(pid, validated);
              freedOneDay = true;
              evacuatedAny = true;
              break;
            }
          }
          restoreSnapshots(snapTDay, snapPDay);
        }

        if (!freedOneDay) break;
      }
      return evacuatedAny;
    }

    // ── OPERADOR 2 & 3: Colapso de Super-Janelas e Janelas Simples (Intra-Dia e Inter-Dias) ──
    function tryCollapseGapsOfProf(pid) {
      let improvedAny = false;
      for (let pass = 0; pass < 4; pass++) {
        if (Date.now() - startOpt >= maxBudgetMs) break;
        const st = curStatsMap.get(pid);
        if (!st || st.janelasTotal <= 0) break;

        let stepImproved = false;
        const daysWithGaps = st.diasAtivos
          .map(d => ({ d, info: st.porDia.get(d) }))
          .filter(({ info }) => info && info.janelas > 0)
          .sort((a, b) => b.info.janelas - a.info.janelas);

        for (const { d, info } of daysWithGaps) {
          if (stepImproved || Date.now() - startOpt >= maxBudgetMs) break;
          const ps = info.periods;

          // Prioriza mover as pontas isoladas (firstP e lastP) que causam o buraco!
          const candidateOrigins = uniq([ps[0], ps[ps.length - 1], ...ps]);

          for (const pFrom of candidateOrigins) {
            if (stepImproved) break;
            const cpCell = gpp[pid]?.[d]?.[pFrom];
            const t0 = Number(cpCell?.turma_id || 0);
            const cellT0 = gpt[t0]?.[d]?.[pFrom];
            if (!t0 || !cellT0) continue;

            // A) Se `pFrom` faz parte de uma dupla 2h móvel dentro do dia `d`, tenta deslizar o bloco 2h inteiro p/ fechar a janela
            const partnerP =
              pFrom < periodosPorDia &&
              gpt[t0]?.[d]?.[pFrom + 1] &&
              Number(gpt[t0][d][pFrom + 1].disciplina_id) === Number(cellT0.disciplina_id) &&
              Number(gpt[t0][d][pFrom + 1].professor_id) === pid
                ? pFrom + 1
                : null;

            if (
              partnerP &&
              !cellT0.locked &&
              !cellT0.locked_simultaneo &&
              !cellT0.co_professores?.length &&
              !cellT0.permitir_turmas_unidas
            ) {
              const meta0 = cellT0.locked_dupla_obrigatoria
                ? { locked_dupla_obrigatoria: true, dupla_obrigatoria_uid: cellT0.dupla_obrigatoria_uid }
                : null;
              for (let pSTo = 1; pSTo < periodosPorDia; pSTo++) {
                if (pSTo === pFrom) continue;
                const remPs = ps.filter(x => x !== pFrom && x !== partnerP);
                const newPs = uniq([...remPs, pSTo, pSTo + 1]).sort((a, b) => a - b);
                if (newPs.length !== ps.length) continue;
                const newGaps = newPs[newPs.length - 1] - newPs[0] + 1 - newPs.length;
                if (newGaps >= info.janelas) continue;

                const snapT = cloneGradeMap(gpt);
                const snapP = cloneGradeMap(gpp);
                if (executePairBlockMoveInPlace(pid, t0, Number(cellT0.disciplina_id), meta0, d, pFrom, d, pSTo)) {
                  const validated = validateCandidateCommit(pid);
                  if (validated) {
                    acceptValidatedCommit(pid, validated);
                    stepImproved = true;
                    improvedAny = true;
                    break;
                  }
                }
                restoreSnapshots(snapT, snapP);
              }
              if (stepImproved) break;
            }

            if (!isCellMovableSingle(cellT0)) continue;
            const disc0 = Number(cellT0.disciplina_id);

            // B) Compactação Intra-Dia: move `(d, pFrom)` para um slot vazio `(d, pTo)` no mesmo dia `d` que reduza `janelas`
            const intraTargets = [];
            for (let pTo = 1; pTo <= periodosPorDia; pTo++) {
              if (pTo === pFrom || gpp[pid]?.[d]?.[pTo]) continue;
              if (!professorPodeSemEvitarForte(dispoIdx, pid, d, pTo)) continue;
              const nextPs = [...ps.filter(x => x !== pFrom), pTo].sort((a, b) => a - b);
              const nextGaps = nextPs.length >= 2 ? nextPs[nextPs.length - 1] - nextPs[0] + 1 - nextPs.length : 0;
              if (nextGaps < info.janelas) {
                intraTargets.push({ pTo, nextGaps });
              }
            }
            intraTargets.sort((a, b) => a.nextGaps - b.nextGaps);

            for (const { pTo } of intraTargets) {
              const snapT = cloneGradeMap(gpt);
              const snapP = cloneGradeMap(gpp);
              if (executeSingleMoveInPlace(pid, t0, disc0, d, pFrom, d, pTo)) {
                const validated = validateCandidateCommit(pid);
                if (validated) {
                  acceptValidatedCommit(pid, validated);
                  stepImproved = true;
                  improvedAny = true;
                  break;
                }
              }
              restoreSnapshots(snapT, snapP);
            }
            if (stepImproved) break;

            // C) Resgate Inter-Dias de Ponta Causadora de Janela: transfere `(d, pFrom)` para slot contíguo/buraco em outro dia ativo `dOther`
            const remOnD = ps.filter(x => x !== pFrom);
            const remGapsOnD =
              remOnD.length >= 2 ? remOnD[remOnD.length - 1] - remOnD[0] + 1 - remOnD.length : 0;
            if (remOnD.length >= 2 && remGapsOnD < info.janelas) {
              const interTargets = [];
              for (const dOther of st.diasAtivos) {
                if (dOther === d) continue;
                for (let pTo = 1; pTo <= periodosPorDia; pTo++) {
                  if (gpp[pid]?.[dOther]?.[pTo]) continue;
                  if (!professorPodeSemEvitarForte(dispoIdx, pid, dOther, pTo)) continue;
                  const sc = scoreTargetSlotForProf(pid, dOther, pTo);
                  if (sc <= 0) interTargets.push({ dOther, pTo, sc });
                }
              }
              interTargets.sort((a, b) => a.sc - b.sc);

              for (const { dOther, pTo } of interTargets) {
                const snapT = cloneGradeMap(gpt);
                const snapP = cloneGradeMap(gpp);
                if (executeSingleMoveInPlace(pid, t0, disc0, d, pFrom, dOther, pTo)) {
                  const validated = validateCandidateCommit(pid);
                  if (validated) {
                    acceptValidatedCommit(pid, validated);
                    stepImproved = true;
                    improvedAny = true;
                    break;
                  }
                }
                restoreSnapshots(snapT, snapP);
              }
            }
          }
        }

        if (!stepImproved) break;
      }
      return improvedAny;
    }

    // Seleciona e ordena os professores candidatos por criticidade ergonômica real:
    // Prioridade máxima para professores presos na escola com super-janelas (ex.: #1 e #6 = 4 vagos!) e múltiplas janelas,
    // seguidos por dias esparsos evitáveis sem janelas.
    const candidatePriorityScore = st =>
      (st.maiorJanelaDia >= 3 ? 60000 : st.maiorJanelaDia === 2 ? 35000 : 0) +
      st.janelasTotal * 4500 +
      st.painScore;

    const candidateProfs = allProfIds
      .filter(pid => !targetFilterSet || targetFilterSet.has(pid))
      .map(pid => origStatsMap.get(pid))
      .filter(st => st && st.totalAulas > 0 && (st.diasExtrasEvitaveis > 0 || st.janelasTotal > 0))
      .sort((a, b) => candidatePriorityScore(b) - candidatePriorityScore(a));

    for (const stCand of candidateProfs) {
      if (Date.now() - startOpt >= maxBudgetMs) break;
      const pid = stCand.professor_id;
      tryEvacuateSparseDaysOfProf(pid);
      tryCollapseGapsOfProf(pid);
      // Se o colapso de janelas reduziu algum dia para 1 aula avulsa, tenta novamente evacuar o dia inteiro!
      const stMid = curStatsMap.get(pid);
      if (stMid && stMid.diasExtrasEvitaveis > 0 && stMid.diasUmaAula > 0) {
        tryEvacuateSparseDaysOfProf(pid);
      }
    }

    // Compila o relatório Antes × Depois apenas para os professores que obtiveram melhoria real verificada
    const melhorias = [];
    let diasFolgaGanhosTotal = 0;
    let janelasAntesGlobal = 0;
    let janelasDepoisGlobal = 0;

    for (const pid of allProfIds) {
      const stOrig = origStatsMap.get(pid);
      const stFinal = curStatsMap.get(pid);
      if (!stOrig || !stFinal) continue;
      janelasAntesGlobal += stOrig.janelasTotal;
      janelasDepoisGlobal += stFinal.janelasTotal;

      const diasGanhos = stOrig.diasAtivos.length - stFinal.diasAtivos.length;
      const janelasEliminadas = stOrig.janelasTotal - stFinal.janelasTotal;
      const maiorJanelaReduzida = stOrig.maiorJanelaDia - stFinal.maiorJanelaDia;

      if (diasGanhos > 0 || janelasEliminadas > 0 || (diasGanhos === 0 && janelasEliminadas === 0 && maiorJanelaReduzida > 0)) {
        const finalSet = new Set(stFinal.diasAtivos);
        const diasLiberados = stOrig.diasAtivos.filter(d => !finalSet.has(d));
        const diasLiberadosNomes = diasLiberados.map(d => DIAS_PT_OPT[d] || `Dia ${d}`);

        if (diasGanhos > 0) diasFolgaGanhosTotal += diasGanhos;

        const partesGanho = [];
        if (diasLiberadosNomes.length > 0) {
          partesGanho.push(
            `Liberado(a) de ${diasLiberadosNomes.join(" e ")} (+${diasLiberadosNomes.length} dia${diasLiberadosNomes.length > 1 ? "s" : ""} livre${diasLiberadosNomes.length > 1 ? "s" : ""})`
          );
        }
        if (janelasEliminadas > 0) {
          partesGanho.push(
            stFinal.janelasTotal === 0
              ? `zerou todas as ${janelasEliminadas} janela(s)`
              : `-${janelasEliminadas} janela(s) eliminada(s)`
          );
        } else if (maiorJanelaReduzida > 0) {
          partesGanho.push(`reduziu maior buraco de ${stOrig.maiorJanelaDia} p/ ${stFinal.maiorJanelaDia} aula(s)`);
        }

        const piorDiaOrig = stOrig.diasAtivos
          .map(d => ({ d, info: stOrig.porDia.get(d) }))
          .sort((a, b) => (b.info?.janelas || 0) - (a.info?.janelas || 0))[0];
        const obsPiorAntes =
          piorDiaOrig?.info?.janelas >= 2
            ? ` (${DIAS_PT_OPT[piorDiaOrig.d] || `Dia ${piorDiaOrig.d}`} c/ ${piorDiaOrig.info.janelas} vagos entre aulas)`
            : "";

        melhorias.push({
          professor_id: pid,
          professor_nome: getProfLabel(pid),
          total_aulas: stFinal.totalAulas,
          dias_antes: stOrig.diasAtivos.length,
          dias_depois: stFinal.diasAtivos.length,
          dias_liberados: diasLiberados,
          dias_liberados_nomes: diasLiberadosNomes,
          janelas_antes: stOrig.janelasTotal,
          janelas_depois: stFinal.janelasTotal,
          maior_janela_antes: stOrig.maiorJanelaDia,
          maior_janela_depois: stFinal.maiorJanelaDia,
          resumo_curto: partesGanho.join(" e "),
          detalhe_antes: `${stOrig.diasAtivos.length} dia(s) na escola • ${stOrig.janelasTotal} janela(s)${obsPiorAntes}`,
          detalhe_depois: `${stFinal.diasAtivos.length} dia(s) na escola${
            diasLiberadosNomes.length > 0 ? ` (${diasLiberadosNomes.join(" e ")} 100% livre)` : ""
          } • ${stFinal.janelasTotal === 0 ? "0 janelas (aulas contínuas)" : `${stFinal.janelasTotal} janela(s)`}`,
        });
      }
    }

    melhorias.sort((a, b) => {
      const dA = (a.dias_antes - a.dias_depois) * 100 + (a.janelas_antes - a.janelas_depois);
      const dB = (b.dias_antes - b.dias_depois) * 100 + (b.janelas_antes - b.janelas_depois);
      return dB - dA;
    });

    if (melhorias.length === 0) {
      return {
        ...emptyReturn,
        tempo_ms: Date.now() - startOpt,
        janelas_antes: janelasAntesGlobal,
        janelas_depois: janelasAntesGlobal,
      };
    }

    const finalQual = evaluateGradePedagogicalQuality(
      gpt,
      diasList,
      periodosPorDia,
      rc01MaxConsecutivas,
      rc02Cfg,
      rgWork,
      turnoKey,
      dispoIdx,
      blocosSimultaneos,
      gpp
    );

    const metricsOtimizadas = {
      ...(baseResult.metrics || {}),
      janelas_docentes: finalQual.janelasDocentesTotal,
      pares_geminados: finalQual.paresGeminados,
      duplas_prioridade_disciplinas_meta: finalQual.duplasPrioridadeDisciplinasMeta || 0,
      duplas_prioridade_disciplinas_atendidas: finalQual.duplasPrioridadeDisciplinasAtendidas || 0,
      score_prioridade_disciplinas_geminadas: finalQual.scorePrioridadeDisciplinasGeminadas || 0,
      intervalo_48h_pares_dias_meta: finalQual.intervalo48hParesDiasMeta || 0,
      intervalo_48h_pares_dias_atendidos: finalQual.intervalo48hParesDiasAtendidos || 0,
      intervalo_48h_adjacencias: finalQual.intervalo48hAdjacencias || 0,
      score_intervalo_48h: finalQual.scoreIntervalo48h || 0,
      duplas_recreio_autorizadas: finalQual.duplasRecreioAutorizadas,
    };

    return {
      aplicavel: true,
      tempo_ms: Date.now() - startOpt,
      melhorias,
      dias_folga_ganhos_total: diasFolgaGanhosTotal,
      janelas_eliminadas_total: Math.max(0, janelasAntesGlobal - janelasDepoisGlobal),
      janelas_antes: janelasAntesGlobal,
      janelas_depois: janelasDepoisGlobal,
      grade_por_turma_otimizada: gpt,
      grade_por_professor_otimizada: gpp,
      metrics_otimizadas: metricsOtimizadas,
    };
  }

  // Se estiver executando dentro de um Web Worker
  if (workerScope && typeof workerScope.postMessage === "function") {
    let stopRequested = false;

    workerScope.onmessage = function (ev) {
      const msg = ev.data || {};
      if (msg.type === "stop") {
        stopRequested = true;
        return;
      }

      if (msg.type === "start") {
        stopRequested = false;
        const rawPayload = msg.payload || {};
        const forcarNovaVariacao = Boolean(msg.forcarNovaVariacao || rawPayload._forcar_nova_variacao);
        const prevGradeIdx = buildPrevGradeIndex(msg.gradeAnterior || rawPayload._grade_anterior);
        const payload =
          prevGradeIdx.size > 0 && forcarNovaVariacao
            ? { ...rawPayload, _prevGradeIdx: prevGradeIdx }
            : rawPayload;
        const maxTimeMs = Number(msg.maxTimeMs) || 15000;
        const startTime = Date.now();

        const strategies = [
          "dsatur_slack",
          "group_turma",
          "scarce_first",
          "dsatur_slack",
          "weight_desc",
          "reverse_weight",
          "random",
        ];
        const strategyOffset = forcarNovaVariacao ? Math.floor(Math.random() * strategies.length) : 0;

        let iter = 0;
        let maxQualidade = -Infinity;
        let bestResult = null;
        let lastProgressAt = 0;
        let cleanPerfectFoundCount = 0;

        function finalizeResultWithDiff(resObj) {
          if (resObj && prevGradeIdx.size > 0) {
            const diffRatio = computeGradeDiffRatio(resObj.grade_por_turma, prevGradeIdx);
            resObj.metrics = {
              ...(resObj.metrics || {}),
              variacao_percentual_anterior: Math.round(diffRatio * 1000) / 10,
            };
          }
          return resObj;
        }

        function stepBatch() {
          const batchStart = Date.now();

          // Roda em pequenos slices de 45ms para permitir que mensagens 'stop' sejam processadas imediatamente
          while (Date.now() - batchStart < 45) {
            if (stopRequested || Date.now() - startTime >= maxTimeMs) {
              const finalResult = finalizeResultWithDiff(
                bestResult || runGreedySolver(payload, forcarNovaVariacao, "dsatur_slack")
              );
              const temPendenciaFinal =
                toInt(finalResult?.metrics?.aulas_nao_alocadas, 0) > 0 ||
                toInt(finalResult?.metrics?.pares_obrigatorios_faltantes, 0) > 0 ||
                toInt(finalResult?.metrics?.duplas_obrigatorias_prof_faltantes, 0) > 0;

              if (temPendenciaFinal) {
                const sendDiagHeartbeat = (phaseLabel = "diagnostico_certeiro") => {
                  workerScope.postMessage({
                    type: "progress",
                    iter,
                    elapsedMs: Date.now() - startTime,
                    maxTimeMs,
                    strategy: phaseLabel,
                    alocadas: finalResult?.metrics?.aulas_alocadas || 0,
                    demanda: finalResult?.metrics?.aulas_demanda || 0,
                    fixas: finalResult?.metrics?.aulas_fixas_manuais || 0,
                    cobertura: finalResult?.metrics?.cobertura_percentual || 0,
                  });
                };
                sendDiagHeartbeat("diagnostico_certeiro");
                finalResult.diagnostico_certeiro = buildDiagnosticoCerteiroUrania(
                  rawPayload,
                  finalResult,
                  sendDiagHeartbeat
                );
              } else if (toInt(finalResult?.metrics?.aulas_alocadas, 0) > 0) {
                finalResult.otimizacao_docente_pos100 = otimizarQualidadeDocentePos100(rawPayload, finalResult);
              }

              workerScope.postMessage({
                type: "done",
                iter,
                elapsedMs: Date.now() - startTime,
                stoppedByUser: stopRequested,
                result: finalResult,
              });
              return;
            }

            const strategy = strategies[(iter + strategyOffset) % strategies.length];
            const isRandomized = forcarNovaVariacao ? true : iter > 0;
            const res = runGreedySolver(payload, isRandomized, strategy);

            const alocadas = res.metrics.aulas_alocadas || 0;
            const demanda = res.metrics.aulas_demanda || 1;
            const baseQScore = res.metrics.qualidade_score ?? alocadas * 1000000;
            const diffRatio =
              forcarNovaVariacao && prevGradeIdx.size > 0
                ? computeGradeDiffRatio(res.grade_por_turma, prevGradeIdx)
                : 0;
            const diversityBonus =
              forcarNovaVariacao && prevGradeIdx.size > 0 ? Math.round(diffRatio * 650) : 0;
            const qScore = baseQScore + diversityBonus;

            if (qScore > maxQualidade) {
              maxQualidade = qScore;
              bestResult = res;
            }

            iter++;

            // 100% encontrado sem nenhuma violação pedagógica E atendendo 100% dos pares obrigatórios!
            // Roda até 15 variações rápidas (~80ms) para escolher a grade com mais aulas duplas geminadas
            if (
              alocadas >= demanda &&
              (res.metrics.violacoes_indisponibilidade || 0) === 0 &&
              (res.metrics.violacoes_capacidade_salas || 0) === 0 &&
              (res.metrics.violacoes_blocos_simultaneos || 0) === 0 &&
              (res.metrics.violacoes_separadas_mesmo_dia || 0) === 0 &&
              (res.metrics.violacoes_max_dia || 0) === 0 &&
              (res.metrics.violacoes_pares_bloqueados || 0) === 0 &&
              (res.metrics.violacoes_disciplinas_excludentes || 0) === 0 &&
              (res.metrics.pares_obrigatorios_faltantes || 0) === 0 &&
              (res.metrics.duplas_obrigatorias_prof_faltantes || 0) === 0
            ) {
              cleanPerfectFoundCount++;
              // Para imediatamente se atingir 0 janelas após 8 amostras, ou até 25 amostras p/ minimizar janelas docentes
              if (
                (cleanPerfectFoundCount >= 8 &&
                  (bestResult?.metrics?.janelas_docentes || 0) === 0 &&
                  (bestResult?.metrics?.intervalo_48h_adjacencias || 0) === 0) ||
                cleanPerfectFoundCount >= 25
              ) {
                finalizeResultWithDiff(bestResult);
                if (bestResult && toInt(bestResult?.metrics?.aulas_alocadas, 0) > 0) {
                  bestResult.otimizacao_docente_pos100 = otimizarQualidadeDocentePos100(rawPayload, bestResult);
                }
                workerScope.postMessage({
                  type: "done",
                  iter,
                  elapsedMs: Date.now() - startTime,
                  stoppedByUser: false,
                  perfect: true,
                  strategy,
                  result: bestResult,
                });
                return;
              }
            }

            const now = Date.now();
            if (now - lastProgressAt >= 180) {
              lastProgressAt = now;
              workerScope.postMessage({
                type: "progress",
                iter,
                elapsedMs: now - startTime,
                maxTimeMs,
                strategy,
                alocadas: bestResult?.metrics?.aulas_alocadas || 0,
                demanda: bestResult?.metrics?.aulas_demanda || 0,
                fixas: bestResult?.metrics?.aulas_fixas_manuais || 0,
                cobertura: bestResult?.metrics?.cobertura_percentual || 0,
              });
            }
          }

          setTimeout(stepBatch, 0);
        }

        stepBatch();
      }
    };
  }

  return {
    runGreedySolver,
    auditarImpossibilidadeMatematica,
    buildDiagnosticoCerteiroUrania,
    otimizarQualidadeDocentePos100,
    computeGradeDiffRatio,
    buildPrevGradeIndex,
  };
}

const localInstance = solverWorkerBootstrap(null);
export const runGreedySolverLocal = localInstance.runGreedySolver;
export const auditarImpossibilidadeMatematicaLocal = localInstance.auditarImpossibilidadeMatematica;
export const buildDiagnosticoCerteiroUraniaLocal = localInstance.buildDiagnosticoCerteiroUrania;
export const otimizarQualidadeDocentePos100Local = localInstance.otimizarQualidadeDocentePos100;

/**
 * Executa o Motor Solver 2.0 em um Web Worker real (Blob Worker),
 * retornando { promise, stop } para controle interativo na UI.
 */

export const runGreedySolver = runGreedySolverLocal;
export default {
  runGreedySolver,
  auditarImpossibilidadeMatematica: auditarImpossibilidadeMatematicaLocal,
  buildDiagnosticoCerteiroUrania: buildDiagnosticoCerteiroUraniaLocal,
  otimizarQualidadeDocentePos100: otimizarQualidadeDocentePos100Local,
};
