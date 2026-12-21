// preferencias.js
import express from "express";
import pool from "../db.js";
import { getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";
import { normalizarAnoLetivoParam } from "../services/onda1Fundacao2027Service.js";

const router = express.Router();

const MODOS_DUPLAS_VALIDOS = new Set(["simples", "prioritario", "obrigatorio"]);

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

function parseSafeJsonObj(raw) {
  try {
    if (!raw) return {};
    if (typeof raw === "string") {
      const parsed = JSON.parse(raw || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    }
    if (Buffer.isBuffer(raw)) {
      const parsed = JSON.parse(raw.toString("utf8") || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    }
    if (typeof raw === "object" && !Array.isArray(raw)) {
      return { ...raw };
    }
  } catch {}
  return {};
}

function resolverEscolaIdAutenticada(req) {
  return Number(req.user?.escola_id || req.headers["x-escola-id"] || 0);
}

// Validação Multi-Tenant estrita: garante que o professor pertence à escola autenticada
async function validarProfessorDaEscola(req, professorId) {
  const escolaId = resolverEscolaIdAutenticada(req);
  if (!escolaId) {
    return { ok: false, status: 403, error: "Acesso negado: escola não identificada." };
  }
  const [rows] = await pool.query(
    `SELECT id FROM professores WHERE id = ? AND escola_id = ? LIMIT 1`,
    [Number(professorId), escolaId]
  );
  if (!rows || rows.length === 0) {
    return { ok: false, status: 403, error: "Professor não pertence à escola autenticada." };
  }
  return { ok: true, escolaId };
}

function hidratarPreferenciaRegistro(row, defaults = {}) {
  const regrasObj = parseSafeJsonObj(row?.regras_json);
  const modoJson = norm(regrasObj.modo_aulas_duplas || row?.modo_aulas_duplas || "");

  let modo_aulas_duplas = "prioritario";
  if (MODOS_DUPLAS_VALIDOS.has(modoJson)) {
    modo_aulas_duplas = modoJson;
  } else if (Number(row?.prefere_aula_unica || 0) === 1) {
    modo_aulas_duplas = "simples";
  } else {
    modo_aulas_duplas = "prioritario";
  }

  const autorizar_dupla_recreio =
    modo_aulas_duplas === "obrigatorio" ? Boolean(regrasObj.autorizar_dupla_recreio) : false;

  const folga_pares_obrigatorios =
    modo_aulas_duplas === "obrigatorio" ? Math.max(0, Number(regrasObj.folga_pares_obrigatorios || 0) || 0) : 0;
  const turmas_folga_dupla =
    modo_aulas_duplas === "obrigatorio" && Array.isArray(regrasObj.turmas_folga_dupla)
      ? regrasObj.turmas_folga_dupla.map(Number).filter((x) => x > 0)
      : [];
  const max_duplas_recreio =
    modo_aulas_duplas === "obrigatorio" && autorizar_dupla_recreio
      ? Math.max(0, Number(regrasObj.max_duplas_recreio || 0) || 0)
      : 0;
  const turmas_dupla_recreio =
    modo_aulas_duplas === "obrigatorio" && autorizar_dupla_recreio && Array.isArray(regrasObj.turmas_dupla_recreio)
      ? regrasObj.turmas_dupla_recreio.map(Number).filter((x) => x > 0)
      : [];

  const prefere_aula_unica = modo_aulas_duplas === "simples" ? 1 : 0;
  const prefere_aula_dupla =
    row?.prefere_aula_dupla !== undefined && !MODOS_DUPLAS_VALIDOS.has(modoJson) && !prefere_aula_unica
      ? Number(row.prefere_aula_dupla ? 1 : 0)
      : modo_aulas_duplas !== "simples"
      ? 1
      : 0;

  return {
    professor_id: Number(row?.professor_id ?? defaults.professor_id ?? 0),
    ano_letivo: Number(row?.ano_letivo ?? defaults.ano_letivo ?? getAnoLetivoAtual()),
    turno: norm(row?.turno ?? defaults.turno ?? ""),
    modo_aulas_duplas,
    autorizar_dupla_recreio,
    folga_pares_obrigatorios,
    turmas_folga_dupla,
    max_duplas_recreio,
    turmas_dupla_recreio,
    prefere_aula_dupla,
    prefere_aula_unica,
    evitar_janela_interna: Number(row?.evitar_janela_interna ? 1 : 0),
    janela_no_inicio_ok:
      row?.janela_no_inicio_ok !== undefined ? Number(row.janela_no_inicio_ok ? 1 : 0) : 1,
    janela_no_fim_ok:
      row?.janela_no_fim_ok !== undefined ? Number(row.janela_no_fim_ok ? 1 : 0) : 1,
    max_slots_mesma_turma_dia: Number(row?.max_slots_mesma_turma_dia ?? 2),
    regras_json: {
      ...regrasObj,
      modo_aulas_duplas,
      autorizar_dupla_recreio,
      folga_pares_obrigatorios,
      turmas_folga_dupla,
      max_duplas_recreio,
      turmas_dupla_recreio,
    },
  };
}

function mesclarPreferenciaNaoDestrutiva(existingRow, patchBody = {}) {
  const existingRegras = parseSafeJsonObj(existingRow?.regras_json);
  const incomingRegrasObj =
    patchBody.regras_json && typeof patchBody.regras_json === "object" && !Array.isArray(patchBody.regras_json)
      ? patchBody.regras_json
      : {};
  const incomingRegrasPatch =
    patchBody.regras_json_patch &&
    typeof patchBody.regras_json_patch === "object" &&
    !Array.isArray(patchBody.regras_json_patch)
      ? patchBody.regras_json_patch
      : {};
  const incomingRegras = {
    ...incomingRegrasObj,
    ...incomingRegrasPatch,
  };

  const mergedRegras = {
    ...existingRegras,
    ...incomingRegras,
  };

  const candModoDireto = norm(patchBody.modo_aulas_duplas || incomingRegras.modo_aulas_duplas || "");
  const existingModo = norm(existingRegras.modo_aulas_duplas || "");

  let modo_aulas_duplas = "prioritario";
  if (MODOS_DUPLAS_VALIDOS.has(candModoDireto)) {
    modo_aulas_duplas = candModoDireto;
  } else if (patchBody.prefere_aula_unica !== undefined) {
    if (patchBody.prefere_aula_unica) {
      modo_aulas_duplas = "simples";
    } else if (MODOS_DUPLAS_VALIDOS.has(existingModo) && existingModo !== "simples") {
      modo_aulas_duplas = existingModo;
    } else {
      modo_aulas_duplas = "prioritario";
    }
  } else if (MODOS_DUPLAS_VALIDOS.has(existingModo)) {
    modo_aulas_duplas = existingModo;
  } else if (existingRow?.prefere_aula_unica) {
    modo_aulas_duplas = "simples";
  }

  let autorizar_dupla_recreio = false;
  if (modo_aulas_duplas === "obrigatorio") {
    if (patchBody.autorizar_dupla_recreio !== undefined) {
      autorizar_dupla_recreio = Boolean(patchBody.autorizar_dupla_recreio);
    } else if (incomingRegras.autorizar_dupla_recreio !== undefined) {
      autorizar_dupla_recreio = Boolean(incomingRegras.autorizar_dupla_recreio);
    } else {
      autorizar_dupla_recreio = Boolean(existingRegras.autorizar_dupla_recreio);
    }
  }

  // Micro-cotas cirúrgicas por dupla individual (Plano v3.0):
  // preserva valores existentes exceto quando sobrescritos, limpados em lote ou quando o modo deixa de ser 'obrigatorio'
  if (patchBody.limpar_micro_excecoes || modo_aulas_duplas !== "obrigatorio") {
    mergedRegras.folga_pares_obrigatorios = 0;
    mergedRegras.turmas_folga_dupla = [];
    mergedRegras.max_duplas_recreio = 0;
    mergedRegras.turmas_dupla_recreio = [];
  } else {
    if (patchBody.folga_pares_obrigatorios !== undefined || incomingRegras.folga_pares_obrigatorios !== undefined) {
      mergedRegras.folga_pares_obrigatorios = Math.max(
        0,
        Number(patchBody.folga_pares_obrigatorios ?? incomingRegras.folga_pares_obrigatorios ?? 0) || 0
      );
    } else {
      mergedRegras.folga_pares_obrigatorios = Math.max(0, Number(existingRegras.folga_pares_obrigatorios || 0) || 0);
    }

    if (patchBody.turmas_folga_dupla !== undefined || incomingRegras.turmas_folga_dupla !== undefined) {
      const rawArr = patchBody.turmas_folga_dupla ?? incomingRegras.turmas_folga_dupla;
      mergedRegras.turmas_folga_dupla = Array.isArray(rawArr) ? rawArr.map(Number).filter((x) => x > 0) : [];
    } else {
      mergedRegras.turmas_folga_dupla = Array.isArray(existingRegras.turmas_folga_dupla)
        ? existingRegras.turmas_folga_dupla.map(Number).filter((x) => x > 0)
        : [];
    }

    if (!autorizar_dupla_recreio) {
      mergedRegras.max_duplas_recreio = 0;
      mergedRegras.turmas_dupla_recreio = [];
    } else {
      if (patchBody.max_duplas_recreio !== undefined || incomingRegras.max_duplas_recreio !== undefined) {
        mergedRegras.max_duplas_recreio = Math.max(
          0,
          Number(patchBody.max_duplas_recreio ?? incomingRegras.max_duplas_recreio ?? 0) || 0
        );
      } else {
        mergedRegras.max_duplas_recreio = Math.max(0, Number(existingRegras.max_duplas_recreio || 0) || 0);
      }

      if (patchBody.turmas_dupla_recreio !== undefined || incomingRegras.turmas_dupla_recreio !== undefined) {
        const rawRec = patchBody.turmas_dupla_recreio ?? incomingRegras.turmas_dupla_recreio;
        mergedRegras.turmas_dupla_recreio = Array.isArray(rawRec) ? rawRec.map(Number).filter((x) => x > 0) : [];
      } else {
        mergedRegras.turmas_dupla_recreio = Array.isArray(existingRegras.turmas_dupla_recreio)
          ? existingRegras.turmas_dupla_recreio.map(Number).filter((x) => x > 0)
          : [];
      }
    }
  }

  mergedRegras.modo_aulas_duplas = modo_aulas_duplas;
  mergedRegras.autorizar_dupla_recreio = autorizar_dupla_recreio;

  const prefere_aula_unica = modo_aulas_duplas === "simples" ? 1 : 0;
  const prefere_aula_dupla =
    patchBody.prefere_aula_dupla !== undefined && !MODOS_DUPLAS_VALIDOS.has(candModoDireto) && !prefere_aula_unica
      ? (patchBody.prefere_aula_dupla ? 1 : 0)
      : modo_aulas_duplas !== "simples"
      ? 1
      : 0;

  const evitar_janela_interna =
    patchBody.evitar_janela_interna !== undefined
      ? (patchBody.evitar_janela_interna ? 1 : 0)
      : Number(existingRow?.evitar_janela_interna ? 1 : 0);

  const janela_no_inicio_ok =
    patchBody.janela_no_inicio_ok !== undefined
      ? (patchBody.janela_no_inicio_ok ? 1 : 0)
      : existingRow?.janela_no_inicio_ok !== undefined
      ? Number(existingRow.janela_no_inicio_ok ? 1 : 0)
      : 1;

  const janela_no_fim_ok =
    patchBody.janela_no_fim_ok !== undefined
      ? (patchBody.janela_no_fim_ok ? 1 : 0)
      : existingRow?.janela_no_fim_ok !== undefined
      ? Number(existingRow.janela_no_fim_ok ? 1 : 0)
      : 1;

  const max_slots_mesma_turma_dia = Number(
    patchBody.max_slots_mesma_turma_dia ?? existingRow?.max_slots_mesma_turma_dia ?? 2
  );

  return {
    modo_aulas_duplas,
    autorizar_dupla_recreio,
    prefere_aula_dupla,
    prefere_aula_unica,
    evitar_janela_interna,
    janela_no_inicio_ok,
    janela_no_fim_ok,
    max_slots_mesma_turma_dia,
    regras_json: mergedRegras,
  };
}

// GET /api/preferencias/turno?turno=matutino&ano_letivo=2027
// Retorna em 1 único round-trip o mapa { [professor_id]: preferenciaHidratada } de toda a escola/turno
router.get("/turno", async (req, res) => {
  try {
    const escolaId = resolverEscolaIdAutenticada(req);
    if (!escolaId) {
      return res.status(403).json({ ok: false, error: "Acesso negado: escola não identificada." });
    }
    const turno = norm(req.query.turno || "");
    const ano_letivo = normalizarAnoLetivoParam(req.query.ano_letivo ?? req.query.ano, getAnoLetivoAtual());
    if (!turno) {
      return res.status(400).json({ ok: false, error: "turno é obrigatório" });
    }

    const [rows] = await pool.query(
      `SELECT gpp.professor_id, gpp.ano_letivo, gpp.turno,
              gpp.prefere_aula_dupla, gpp.prefere_aula_unica,
              gpp.evitar_janela_interna, gpp.janela_no_inicio_ok, gpp.janela_no_fim_ok,
              gpp.max_slots_mesma_turma_dia,
              COALESCE(JSON_EXTRACT(gpp.regras_json, '$'), JSON_OBJECT()) AS regras_json
         FROM grade_preferencias_professor gpp
         JOIN professores p ON p.id = gpp.professor_id
        WHERE p.escola_id = ?
          AND gpp.ano_letivo = ?
          AND LOWER(gpp.turno) = ?`,
      [escolaId, ano_letivo, turno]
    );

    const preferencias = {};
    for (const r of rows || []) {
      const pId = Number(r.professor_id);
      if (!pId) continue;
      preferencias[pId] = hidratarPreferenciaRegistro(r, { professor_id: pId, ano_letivo, turno });
    }

    return res.json({ ok: true, ano_letivo, turno, preferencias });
  } catch (e) {
    console.error("GET /api/preferencias/turno erro:", e);
    return res.status(500).json({ ok: false, error: "Falha ao carregar preferências do turno" });
  }
});

// GET /api/preferencias?professor_id=12&turno=Matutino&ano_letivo=2027
router.get("/", async (req, res) => {
  try {
    const professor_id = Number(req.query.professor_id || 0);
    const turno = norm(req.query.turno || "");
    const ano_letivo = normalizarAnoLetivoParam(req.query.ano_letivo ?? req.query.ano, getAnoLetivoAtual());
    if (!professor_id || !turno) {
      return res.status(400).json({ error: "professor_id e turno são obrigatórios" });
    }

    const check = await validarProfessorDaEscola(req, professor_id);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const [rows] = await pool.query(
      `SELECT professor_id, ano_letivo, turno,
              prefere_aula_dupla, prefere_aula_unica,
              evitar_janela_interna, janela_no_inicio_ok, janela_no_fim_ok,
              max_slots_mesma_turma_dia,
              COALESCE(JSON_EXTRACT(regras_json, '$'), JSON_OBJECT()) AS regras_json
         FROM grade_preferencias_professor
        WHERE professor_id = ? AND LOWER(turno) = ? AND ano_letivo = ?
        LIMIT 1`,
      [professor_id, turno, ano_letivo]
    );

    const out = hidratarPreferenciaRegistro(rows?.[0] || null, {
      professor_id,
      ano_letivo,
      turno,
    });

    return res.json(out);
  } catch (e) {
    console.error("GET /api/preferencias erro:", e);
    return res.status(500).json({ error: "Falha ao carregar preferências" });
  }
});

// POST /api/preferencias/upsert (Merge Não-Destrutivo em regras_json e colunas omitidas)
router.post("/upsert", async (req, res) => {
  try {
    const body = req.body || {};
    const professor_id = Number(body.professor_id || 0);
    const turno = norm(body.turno || "");
    const ano_letivo = normalizarAnoLetivoParam(
      body.ano_letivo ?? body.ano ?? req.query?.ano_letivo,
      getAnoLetivoAtual()
    );

    if (!professor_id || !turno) {
      return res.status(400).json({ ok: false, error: "professor_id e turno são obrigatórios" });
    }

    const check = await validarProfessorDaEscola(req, professor_id);
    if (!check.ok) {
      return res.status(check.status).json({ ok: false, error: check.error });
    }

    const [existingRows] = await pool.query(
      `SELECT professor_id, ano_letivo, turno,
              prefere_aula_dupla, prefere_aula_unica,
              evitar_janela_interna, janela_no_inicio_ok, janela_no_fim_ok,
              max_slots_mesma_turma_dia,
              COALESCE(JSON_EXTRACT(regras_json, '$'), JSON_OBJECT()) AS regras_json
         FROM grade_preferencias_professor
        WHERE professor_id = ? AND LOWER(turno) = ? AND ano_letivo = ?
        LIMIT 1`,
      [professor_id, turno, ano_letivo]
    );

    const merged = mesclarPreferenciaNaoDestrutiva(existingRows?.[0] || null, body);
    const regrasStr = JSON.stringify(merged.regras_json);

    await pool.query(
      `
      INSERT INTO grade_preferencias_professor (
        professor_id, ano_letivo, turno,
        prefere_aula_dupla, prefere_aula_unica,
        evitar_janela_interna, janela_no_inicio_ok, janela_no_fim_ok,
        max_slots_mesma_turma_dia, regras_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON))
      ON DUPLICATE KEY UPDATE
        prefere_aula_dupla = VALUES(prefere_aula_dupla),
        prefere_aula_unica = VALUES(prefere_aula_unica),
        evitar_janela_interna = VALUES(evitar_janela_interna),
        janela_no_inicio_ok = VALUES(janela_no_inicio_ok),
        janela_no_fim_ok = VALUES(janela_no_fim_ok),
        max_slots_mesma_turma_dia = VALUES(max_slots_mesma_turma_dia),
        regras_json = CAST(VALUES(regras_json) AS JSON)
      `,
      [
        professor_id,
        ano_letivo,
        turno,
        merged.prefere_aula_dupla,
        merged.prefere_aula_unica,
        merged.evitar_janela_interna,
        merged.janela_no_inicio_ok,
        merged.janela_no_fim_ok,
        merged.max_slots_mesma_turma_dia,
        regrasStr,
      ]
    );

    return res.json({
      ok: true,
      ano_letivo,
      turno,
      preferencia: {
        professor_id,
        ano_letivo,
        turno,
        ...merged,
      },
    });
  } catch (e) {
    console.error("POST /api/preferencias/upsert erro:", e);
    return res.status(500).json({ ok: false, error: "Falha ao salvar preferências" });
  }
});

// POST /api/preferencias/lote
// Suporta tanto aplicação uniforme a `professor_ids: [...]` (aba Disponibilidades)
// quanto patches cirúrgicos individualizados `itens: [{ professor_id, modo_aulas_duplas, autorizar_dupla_recreio }]` (Modal Urânia+)
router.post("/lote", async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const escolaId = resolverEscolaIdAutenticada(req);
    if (!escolaId) {
      return res.status(403).json({ ok: false, error: "Acesso negado: escola não identificada." });
    }

    const body = req.body || {};
    const turno = norm(body.turno || "");
    const ano_letivo = normalizarAnoLetivoParam(
      body.ano_letivo ?? body.ano ?? req.query?.ano_letivo,
      getAnoLetivoAtual()
    );
    if (!turno) {
      return res.status(400).json({ ok: false, error: "turno é obrigatório" });
    }

    const patchPorProf = new Map();
    if (Array.isArray(body.itens) && body.itens.length > 0) {
      for (const it of body.itens) {
        const pId = Number(it?.professor_id || 0);
        if (pId > 0) patchPorProf.set(pId, it);
      }
    } else if (Array.isArray(body.professor_ids) && body.professor_ids.length > 0) {
      for (const rawId of body.professor_ids) {
        const pId = Number(rawId || 0);
        if (pId > 0) {
          patchPorProf.set(pId, {
            modo_aulas_duplas: body.modo_aulas_duplas,
            limpar_micro_excecoes: body.limpar_micro_excecoes !== false,
            ...(body.autorizar_dupla_recreio !== undefined
              ? { autorizar_dupla_recreio: body.autorizar_dupla_recreio }
              : {}),
            ...(body.evitar_janela_interna !== undefined
              ? { evitar_janela_interna: body.evitar_janela_interna }
              : {}),
          });
        }
      }
    }

    const candidateIds = Array.from(patchPorProf.keys());
    if (candidateIds.length === 0) {
      return res.status(400).json({ ok: false, error: "Nenhum professor informado para atualização em lote." });
    }

    // Anti-IDOR Multi-Tenant: valida que todos os IDs pertencem estritamente à escola autenticada
    const ph = candidateIds.map(() => "?").join(",");
    const [validProfs] = await conn.query(
      `SELECT id FROM professores WHERE escola_id = ? AND id IN (${ph})`,
      [escolaId, ...candidateIds]
    );
    const validIdSet = new Set((validProfs || []).map((r) => Number(r.id)));
    if (validIdSet.size === 0) {
      return res.status(403).json({ ok: false, error: "Nenhum professor válido pertence à escola autenticada." });
    }

    const validIds = Array.from(validIdSet);
    const phValid = validIds.map(() => "?").join(",");
    const [existingRows] = await conn.query(
      `SELECT professor_id, ano_letivo, turno,
              prefere_aula_dupla, prefere_aula_unica,
              evitar_janela_interna, janela_no_inicio_ok, janela_no_fim_ok,
              max_slots_mesma_turma_dia,
              COALESCE(JSON_EXTRACT(regras_json, '$'), JSON_OBJECT()) AS regras_json
         FROM grade_preferencias_professor
        WHERE ano_letivo = ? AND LOWER(turno) = ? AND professor_id IN (${phValid})`,
      [ano_letivo, turno, ...validIds]
    );
    const existingByProf = new Map((existingRows || []).map((r) => [Number(r.professor_id), r]));

    await conn.beginTransaction();
    let atualizados = 0;
    for (const pId of validIds) {
      const patchItem = patchPorProf.get(pId) || {};
      const merged = mesclarPreferenciaNaoDestrutiva(existingByProf.get(pId) || null, patchItem);
      const regrasStr = JSON.stringify(merged.regras_json);

      await conn.query(
        `
        INSERT INTO grade_preferencias_professor (
          professor_id, ano_letivo, turno,
          prefere_aula_dupla, prefere_aula_unica,
          evitar_janela_interna, janela_no_inicio_ok, janela_no_fim_ok,
          max_slots_mesma_turma_dia, regras_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON))
        ON DUPLICATE KEY UPDATE
          prefere_aula_dupla = VALUES(prefere_aula_dupla),
          prefere_aula_unica = VALUES(prefere_aula_unica),
          evitar_janela_interna = VALUES(evitar_janela_interna),
          janela_no_inicio_ok = VALUES(janela_no_inicio_ok),
          janela_no_fim_ok = VALUES(janela_no_fim_ok),
          max_slots_mesma_turma_dia = VALUES(max_slots_mesma_turma_dia),
          regras_json = CAST(VALUES(regras_json) AS JSON)
        `,
        [
          pId,
          ano_letivo,
          turno,
          merged.prefere_aula_dupla,
          merged.prefere_aula_unica,
          merged.evitar_janela_interna,
          merged.janela_no_inicio_ok,
          merged.janela_no_fim_ok,
          merged.max_slots_mesma_turma_dia,
          regrasStr,
        ]
      );
      atualizados++;
    }
    await conn.commit();

    return res.json({ ok: true, ano_letivo, turno, atualizados });
  } catch (e) {
    try {
      await conn.rollback();
    } catch {}
    console.error("POST /api/preferencias/lote erro:", e);
    return res.status(500).json({ ok: false, error: "Falha ao atualizar preferências em lote" });
  } finally {
    conn.release();
  }
});

export default router;
