// services/gradePersistenceService.js
// -----------------------------------------------------------------------------
// Regras de persistência da grade (rascunho/publicado).
//  - upsertRascunhoCompleto(pool, { escolaId, turno, turmas, slots })
//  - getRascunhoByTurno(pool, { escolaId, turno })
//  - publicarRascunho(pool, { escolaId, turno, descricao })
//  - getPublicadoByTurno(pool, { escolaId, turno })
//  - ensureRascunho(pool, { escolaId, turno })
//  - ensureTurmaNoEscopo(pool, { resultadoId, turmaId })
//  - upsertDraftSlot(pool, { escolaId, turno, turma_id, dia, ordem, disciplina_id, professor_id, origem, locked })
//  - removeDraftSlot(pool, { escolaId, turno, turma_id, dia, ordem })
// -----------------------------------------------------------------------------

import {
  ensureGradeSlotMultiTurmaSupport,
  carregarParesTurmasUnidasPermitidas,
  saoTurmasUnidasPermitidas,
} from "./solverEtapa3Helper.js";
import {
  ensureEtapa4Schema,
  registrarSnapshotPublicacaoAutomatica,
} from "./gradeEtapa4Service.js";
import { getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";
import { normalizarAnoLetivoParam } from "./onda1Fundacao2027Service.js";

function normTurno(t) {
  return String(t || "").trim().toLowerCase();
}

async function resolverAnoGrade(connOrPool, { escolaId, anoLetivo = null, ano_letivo = null, turmaId = null, turmas = null } = {}) {
  const explicito = anoLetivo ?? ano_letivo;
  if (explicito !== null && explicito !== undefined && String(explicito).trim() !== "") {
    return normalizarAnoLetivoParam(explicito, getAnoLetivoAtual());
  }
  const refTurmaId = Number(turmaId) || (Array.isArray(turmas) ? Number(turmas.find((x) => Number(x) > 0)) : 0);
  if (refTurmaId > 0 && connOrPool && escolaId) {
    try {
      const [[tRow]] = await connOrPool.query(
        `SELECT ano FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
        [refTurmaId, Number(escolaId)]
      );
      if (tRow?.ano) {
        return normalizarAnoLetivoParam(tRow.ano, getAnoLetivoAtual());
      }
    } catch {}
  }
  return getAnoLetivoAtual();
}

// -----------------------------------------------------------------------------
// PASSO 3.2.6 — Garantia de H2 (conflito de professor) no UP SERT de slot
// -----------------------------------------------------------------------------
// Por que aqui?
// - O frontend (LayoutGrade) pode chamar /slot/upsert diretamente (sem /validate-slot).
// - Dependíamos de UNIQUE no banco para "choque de professor" (comentário antigo),
//   mas o TESTE B mostrou que a escrita está passando.
// - Portanto, esta camada precisa bloquear o conflito de professor de forma explícita.
//
// Regra H2 (FASE_1):
// - No mesmo rascunho (resultado_id do turno), um professor NÃO pode estar em
//   duas turmas diferentes no mesmo (dia_semana, periodo_ordem).
//
// Implementação (reforçada):
// - Executa dentro de transação (conn).
// - Faz o SELECT de conflito com FOR UPDATE (quando aplicável) para reduzir race.
// - Exclui o próprio slot de destino (turma_id+dia+ordem), pois pode ser "re-salvar".
// - Se houver registro, lança erro com code/errno de DUP_ENTRY,
//   para o router manter o comportamento atual (409 com mensagem de conflito).
// -----------------------------------------------------------------------------

function makeDupEntryError(message) {
  const err = new Error(message || "Conflito: choque de turma/professor no mesmo dia/período.");
  // Compatibilidade com o tratamento atual no router (gradePublish.js):
  // if (e?.code === "ER_DUP_ENTRY" || e?.errno === 1062) => 409
  err.code = "ER_DUP_ENTRY";
  err.errno = 1062;
  return err;
}

// -----------------------------------------------------------------------------
// Helpers internos para permitir transação compartilhada (conn)
// -----------------------------------------------------------------------------

async function hydrateDraftFromPublishedIfNeeded(conn, { draftId, pubId }) {
  if (!draftId || !pubId) return;
  await conn.query(
    `INSERT IGNORE INTO grade_resultado_turma (resultado_id, turma_id)
     SELECT ?, turma_id FROM grade_resultado_turma WHERE resultado_id = ?`,
    [draftId, pubId]
  );
  await conn.query(
    `INSERT IGNORE INTO grade_slot
       (resultado_id, turma_id, dia_semana, periodo_ordem, disciplina_id, professor_id, origem, locked)
     SELECT ?, turma_id, dia_semana, periodo_ordem, disciplina_id, professor_id, origem, locked
       FROM grade_slot
      WHERE resultado_id = ?`,
    [draftId, pubId]
  );
}

async function ensureRascunhoConn(conn, { escolaId, turno, anoLetivo = null, ano_letivo = null, turmaId = null }) {
  const turnoNorm = normTurno(turno);
  const anoVal = await resolverAnoGrade(conn, { escolaId, anoLetivo, ano_letivo, turmaId });

  const [[draft]] = await conn.query(
    `SELECT id FROM grade_resultado
      WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='rascunho'
      LIMIT 1`,
    [escolaId, anoVal, turnoNorm]
  );

  const [[pub]] = await conn.query(
    `SELECT id, version FROM grade_resultado
      WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='publicado'
      LIMIT 1`,
    [escolaId, anoVal, turnoNorm]
  );

  if (draft?.id) {
    if (pub?.id) {
      const [[cntDraft]] = await conn.query(
        `SELECT COUNT(*) AS total FROM grade_slot WHERE resultado_id = ?`,
        [draft.id]
      );
      if (Number(cntDraft?.total || 0) === 0) {
        await hydrateDraftFromPublishedIfNeeded(conn, { draftId: draft.id, pubId: pub.id });
      }
    }
    return draft.id;
  }

  const baseVersion = pub?.version ? Number(pub.version) : 1;
  const [ins] = await conn.query(
    `INSERT INTO grade_resultado (escola_id, ano_letivo, turno, status, version)
     VALUES (?, ?, ?, 'rascunho', ?)`,
    [escolaId, anoVal, turnoNorm, baseVersion]
  );

  const newDraftId = ins.insertId;
  if (pub?.id) {
    await hydrateDraftFromPublishedIfNeeded(conn, { draftId: newDraftId, pubId: pub.id });
  }

  return newDraftId;
}

async function ensureTurmaNoEscopoConn(conn, { resultadoId, turmaId }) {
  await conn.query(
    `INSERT IGNORE INTO grade_resultado_turma (resultado_id, turma_id) VALUES (?, ?)`,
    [resultadoId, Number(turmaId)]
  );
}

// -----------------------------------------------------------------------------
// PASSO 1 — Persistência completa (rascunho → publicação)
// -----------------------------------------------------------------------------

export async function upsertRascunhoCompleto(pool, { escolaId, turno, turmas, slots, anoLetivo = null, ano_letivo = null }) {
  const conn = await pool.getConnection();
  try {
    await ensureGradeSlotMultiTurmaSupport(conn);
    await conn.beginTransaction();
    const turnoNorm = normTurno(turno);
    const anoVal = await resolverAnoGrade(conn, { escolaId, anoLetivo, ano_letivo, turmas });
    const paresUnidosSet = await carregarParesTurmasUnidasPermitidas(conn, escolaId, turnoNorm, anoVal);

    // Reutiliza cabeçalho de rascunho existente (ou cria se não existir),
    // preservando horários manuais (locked=1) de outras turmas que não estejam no escopo atual
    const [olds] = await conn.query(
      `SELECT id FROM grade_resultado WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='rascunho' LIMIT 1`,
      [escolaId, anoVal, turnoNorm]
    );

    let resultadoId;
    const turmaIdsNum = Array.isArray(turmas) ? turmas.map(Number).filter(n => n > 0) : [];

    if (olds?.[0]?.id) {
      resultadoId = olds[0].id;
      if (turmaIdsNum.length > 0) {
        const ph = turmaIdsNum.map(() => "?").join(",");
        // Limpa slots das turmas que estão sendo salvas agora, e limpa slots não-fixos de outras turmas
        await conn.query(
          `DELETE FROM grade_slot WHERE resultado_id=? AND (turma_id IN (${ph}) OR locked = 0)`,
          [resultadoId, ...turmaIdsNum]
        );
      } else {
        await conn.query(`DELETE FROM grade_slot WHERE resultado_id=?`, [resultadoId]);
      }
    } else {
      const [ins] = await conn.query(
        `INSERT INTO grade_resultado (escola_id, ano_letivo, turno, status, version) VALUES (?, ?, ?, 'rascunho', 1)`,
        [escolaId, anoVal, turnoNorm]
      );
      resultadoId = ins.insertId;
    }

    // Escopo de turmas
    if (turmaIdsNum.length) {
      const values = turmaIdsNum.map((tid) => [resultadoId, tid]);
      await conn.query(
        `INSERT IGNORE INTO grade_resultado_turma (resultado_id, turma_id) VALUES ?`,
        [values]
      );
    }

    // Slots (aceita tanto { dia, ordem } quanto { dia_semana, periodo_ordem })
    for (const s of slots || []) {
      const turma_id = Number(s.turma_id);
      const dia = Number(s.dia ?? s.dia_semana);
      const ordem = Number(s.ordem ?? s.periodo_ordem);
      const disciplina_id = Number(s.disciplina_id);
      const professor_id = Number(s.professor_id);
      const origem = String(s.origem || "solver").toLowerCase();
      const locked = s.locked ? 1 : 0;

      if (!turma_id || !dia || !ordem || !disciplina_id || !professor_id) {
        throw new Error("Slot inválido: campos obrigatórios ausentes.");
      }

      // PASSO 3.2.6 + ETAPA 3 — H2 no rascunho completo (permite turmas unidas autorizadas em blocos simultâneos)
      const [conf] = await conn.query(
        `
        SELECT turma_id
          FROM grade_slot
         WHERE resultado_id = ?
           AND professor_id = ?
           AND dia_semana = ?
           AND periodo_ordem = ?
           AND NOT (turma_id = ? AND dia_semana = ? AND periodo_ordem = ?)
        `,
        [resultadoId, professor_id, dia, ordem, turma_id, dia, ordem]
      );
      const explicitUnidas = Boolean(s.permitir_turmas_unidas || s.bloco_simultaneo_id);
      const hasRealProfConflict = (conf || []).some(
        (c) => !saoTurmasUnidasPermitidas(paresUnidosSet, turma_id, c.turma_id, explicitUnidas)
      );
      if (hasRealProfConflict) {
        throw makeDupEntryError("Conflito: choque de turma/professor no mesmo dia/período.");
      }

      await conn.query(
        `INSERT INTO grade_slot
           (resultado_id, turma_id, dia_semana, periodo_ordem, disciplina_id, professor_id, origem, locked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           disciplina_id = VALUES(disciplina_id),
           professor_id  = VALUES(professor_id),
           origem        = VALUES(origem),
           locked        = VALUES(locked)`,
        [resultadoId, turma_id, dia, ordem, disciplina_id, professor_id, origem, locked]
      );
    }

    await conn.commit();
    return { resultado_id: resultadoId, ano_letivo: anoVal, status: "rascunho" };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

export async function getRascunhoByTurno(pool, { escolaId, turno, anoLetivo = null, ano_letivo = null }) {
  const turnoNorm = normTurno(turno);
  const anoVal = normalizarAnoLetivoParam(anoLetivo ?? ano_letivo, getAnoLetivoAtual());

  const [[res]] = await pool.query(
    `SELECT id, escola_id, ano_letivo, turno, status, version, descricao, published_at, created_at
       FROM grade_resultado
      WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='rascunho'
      LIMIT 1`,
    [escolaId, anoVal, turnoNorm]
  );
  if (!res) return null;

  const [turmas] = await pool.query(
    `SELECT turma_id FROM grade_resultado_turma WHERE resultado_id=?`,
    [res.id]
  );

  const [slots] = await pool.query(
    `SELECT turma_id, dia_semana AS dia, periodo_ordem AS ordem, disciplina_id, professor_id, origem, locked
       FROM grade_slot
      WHERE resultado_id=?`,
    [res.id]
  );

  return {
    resultado: {
      id: res.id,
      ano_letivo: Number(res.ano_letivo) || anoVal,
      turno: res.turno,
      status: res.status,
      turmas: turmas.map((t) => t.turma_id),
      version: res.version,
      descricao: res.descricao,
      published_at: res.published_at,
      created_at: res.created_at,
    },
    slots,
  };
}

export async function publicarRascunho(pool, { escolaId, turno, descricao, usuario = null, anoLetivo = null, ano_letivo = null }) {
  const conn = await pool.getConnection();
  try {
    await ensureEtapa4Schema(conn);
    await ensureGradeSlotMultiTurmaSupport(conn);
    await conn.beginTransaction();
    const turnoNorm = normTurno(turno);
    const anoVal = normalizarAnoLetivoParam(anoLetivo ?? ano_letivo, getAnoLetivoAtual());

    // Existe rascunho?
    const [[ras]] = await conn.query(
      `SELECT id, version FROM grade_resultado WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='rascunho' LIMIT 1`,
      [escolaId, anoVal, turnoNorm]
    );
    if (!ras?.id) throw new Error("Não há rascunho para publicar.");

    // Arquivar publicado atual (se houver) + salvar snapshot automático em grade_cenarios (ETAPA 4)
    const [[pub]] = await conn.query(
      `SELECT id, version, descricao FROM grade_resultado WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='publicado' LIMIT 1`,
      [escolaId, anoVal, turnoNorm]
    );
    let nextVersion = Math.max(1, Number(ras.version) || 1);
    if (pub?.id) {
      nextVersion = Math.max(nextVersion, (Number(pub.version) || 1) + 1);
      const [oldPubSlots] = await conn.query(
        `SELECT turma_id, dia_semana AS dia, periodo_ordem AS ordem, disciplina_id, professor_id, origem, locked
           FROM grade_slot WHERE resultado_id=?`,
        [pub.id]
      );
      await registrarSnapshotPublicacaoAutomatica(conn, {
        escolaId,
        turno: turnoNorm,
        anoLetivo: anoVal,
        pubRow: pub,
        slots: oldPubSlots || [],
        usuario,
      }).catch((errSnap) => {
        console.warn("[publicarRascunho] Aviso ao gravar snapshot de publicação:", errSnap?.message);
      });
      await conn.query(`UPDATE grade_resultado SET status='arquivado' WHERE id=?`, [pub.id]);
    }

    // Promover rascunho → publicado
    await conn.query(
      `UPDATE grade_resultado
          SET status='publicado',
              descricao=?,
              published_at=NOW(),
              version=?
        WHERE id=?`,
      [descricao || null, nextVersion, ras.id]
    );

    await conn.commit();
    return { resultado_id: ras.id, ano_letivo: anoVal, status: "publicado", version: nextVersion };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

export async function getPublicadoByTurno(pool, { escolaId, turno, anoLetivo = null, ano_letivo = null }) {
  const turnoNorm = normTurno(turno);
  const anoVal = normalizarAnoLetivoParam(anoLetivo ?? ano_letivo, getAnoLetivoAtual());

  const [[res]] = await pool.query(
    `SELECT id, escola_id, ano_letivo, turno, status, version, descricao, published_at, created_at
       FROM grade_resultado
      WHERE escola_id=? AND ano_letivo=? AND turno=? AND status='publicado'
      LIMIT 1`,
    [escolaId, anoVal, turnoNorm]
  );
  if (!res) return null;

  const [turmas] = await pool.query(
    `SELECT turma_id FROM grade_resultado_turma WHERE resultado_id=?`,
    [res.id]
  );

  const [slots] = await pool.query(
    `SELECT turma_id, dia_semana AS dia, periodo_ordem AS ordem, disciplina_id, professor_id, origem, locked
       FROM grade_slot
      WHERE resultado_id=?`,
    [res.id]
  );

  return {
    resultado: {
      id: res.id,
      ano_letivo: Number(res.ano_letivo) || anoVal,
      turno: res.turno,
      status: res.status,
      turmas: turmas.map((t) => t.turma_id),
      version: res.version,
      descricao: res.descricao,
      published_at: res.published_at,
      created_at: res.created_at,
    },
    slots,
  };
}

// -----------------------------------------------------------------------------
// PASSO 2.1 — Operações incrementais de rascunho (slot)
// -----------------------------------------------------------------------------

/** Garante que existe um rascunho para (escola, ano, turno). Retorna resultado_id. */
export async function ensureRascunho(pool, { escolaId, turno, anoLetivo = null, ano_letivo = null, turmaId = null }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const resultadoId = await ensureRascunhoConn(conn, { escolaId, turno, anoLetivo, ano_letivo, turmaId });
    await conn.commit();
    return resultadoId;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

/** Garante que a turma está no escopo do rascunho. */
export async function ensureTurmaNoEscopo(pool, { resultadoId, turmaId }) {
  await pool.query(
    `INSERT IGNORE INTO grade_resultado_turma (resultado_id, turma_id) VALUES (?, ?)`,
    [resultadoId, Number(turmaId)]
  );
}

/** Upsert de 1 slot no rascunho (cria ou atualiza). */
export async function upsertDraftSlot(
  pool,
  {
    escolaId,
    turno,
    turma_id,
    dia,
    ordem,
    disciplina_id,
    professor_id,
    origem = "manual",
    locked = false,
    permitir_turmas_unidas = false,
    anoLetivo = null,
    ano_letivo = null,
  }
) {
  // ---------------------------------------------------------------------------
  // PASSO 3.2.6 (reforçado) + ETAPA 3 — Executa H2 respeitando Turmas Unidas.
  // ---------------------------------------------------------------------------
  const conn = await pool.getConnection();
  try {
    await ensureGradeSlotMultiTurmaSupport(conn);
    await conn.beginTransaction();

    const anoVal = await resolverAnoGrade(conn, { escolaId, anoLetivo, ano_letivo, turmaId: turma_id });
    const resultadoId = await ensureRascunhoConn(conn, { escolaId, turno, anoLetivo: anoVal, turmaId: turma_id });
    await ensureTurmaNoEscopoConn(conn, { resultadoId, turmaId: turma_id });
    const paresUnidosSet = await carregarParesTurmasUnidasPermitidas(conn, escolaId, turno, anoVal);

    const profId = Number(professor_id);
    const diaNum = Number(dia);
    const ordemNum = Number(ordem);
    const turmaId = Number(turma_id);

    const [profConflict] = await conn.query(
      `
      SELECT turma_id
        FROM grade_slot
       WHERE resultado_id = ?
         AND professor_id = ?
         AND dia_semana = ?
         AND periodo_ordem = ?
         AND NOT (turma_id = ? AND dia_semana = ? AND periodo_ordem = ?)
       FOR UPDATE
      `,
      [resultadoId, profId, diaNum, ordemNum, turmaId, diaNum, ordemNum]
    );

    const hasRealConflict = (profConflict || []).some(
      (c) => !saoTurmasUnidasPermitidas(paresUnidosSet, turmaId, c.turma_id, Boolean(permitir_turmas_unidas))
    );
    if (hasRealConflict) {
      throw makeDupEntryError("Conflito: choque de turma/professor no mesmo dia/período.");
    }

    // INSERT ... ON DUPLICATE KEY UPDATE para a UNIQUE de turma (resultado, turma, dia, ordem).
    // Choque de professor (resultado, professor, dia, ordem) se houver UNIQUE no banco gera ER_DUP_ENTRY (1062).
    const sql = `
      INSERT INTO grade_slot
        (resultado_id, turma_id, dia_semana, periodo_ordem, disciplina_id, professor_id, origem, locked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        disciplina_id = VALUES(disciplina_id),
        professor_id  = VALUES(professor_id),
        origem        = VALUES(origem),
        locked        = VALUES(locked)
    `;

    const params = [
      resultadoId,
      turmaId,
      diaNum,
      ordemNum,
      Number(disciplina_id),
      profId,
      String(origem).toLowerCase(),
      locked ? 1 : 0,
    ];

    await conn.query(sql, params);

    await conn.commit();

    return {
      resultado_id: resultadoId,
      slot: {
        turma_id: turmaId,
        dia: diaNum,
        ordem: ordemNum,
        disciplina_id: Number(disciplina_id),
        professor_id: profId,
        origem: String(origem).toLowerCase(),
        locked: !!locked,
      },
    };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

/** Remove 1 slot do rascunho. */
export async function removeDraftSlot(pool, { escolaId, turno, turma_id, dia, ordem, anoLetivo = null, ano_letivo = null }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const anoVal = await resolverAnoGrade(conn, { escolaId, anoLetivo, ano_letivo, turmaId: turma_id });
    const resultadoId = await ensureRascunhoConn(conn, { escolaId, turno, anoLetivo: anoVal, turmaId: turma_id });
    const [res] = await conn.query(
      `DELETE FROM grade_slot
        WHERE resultado_id=? AND turma_id=? AND dia_semana=? AND periodo_ordem=?`,
      [resultadoId, Number(turma_id), Number(dia), Number(ordem)]
    );
    await conn.commit();
    return { resultado_id: resultadoId, removed: res.affectedRows || 0 };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
