// utils/reconciliarCargasAnuaisHelper.js
// ============================================================================
// Auto-reparo idempotente e deduplicação canônica de `turma_cargas` e `modulacao`
// ----------------------------------------------------------------------------
// Contexto do bug corrigido:
// - `Setup Rápido BNCC` gravava `turma_cargas` e `modulacao` de turmas anuais com `semestre = 0`.
// - `4. Cargas Horárias` (`routes/cargasHorarias.js`) consultava/removia apenas `semestre = 1`
//   em turmas anuais, deixando as linhas antigas `semestre = 0` órfãs no banco.
// - Em seguida, queries com `SUM(tc.carga + 0)` (`solverPayloadService.js` e
//   `modulacao_diagnostico.js`) somavam `semestre = 0` + `semestre = 1`, dobrando
//   artificialmente a demanda de todas as disciplinas e derrubando o Diagnóstico para 35%.
// ============================================================================

const _lastReconcileByScope = new Map();
const RECONCILE_TTL_MS = 15_000;

/**
 * Deduplica linhas de `turma_cargas` garantindo no máximo 1 registro autoritativo
 * por `(turma_id, disciplina_id)` no semestre alvo:
 * - Prioriza linha cujo `semestre === semestreAlvo` (`1` ou `2`) sobre `semestre = 0/NULL`;
 * - Em empate de semestre, prioriza o maior `id` (gravação mais recente).
 */
export function deduplicarDemandaTurmaCargasRows(rows = [], semestreAlvo = 1) {
  const semNum = Number(semestreAlvo) === 2 ? 2 : 1;
  const bestByPair = new Map();

  for (const r of Array.isArray(rows) ? rows : []) {
    const tid = Number(r?.turma_id);
    const did = Number(r?.disciplina_id);
    if (!tid || !did) continue;

    const semRow = r?.semestre === null || r?.semestre === undefined ? 0 : Number(r.semestre) || 0;
    const rankSem = semRow === semNum ? 2 : semRow > 0 ? 1 : 0;
    const rowId = Number(r?.id) || 0;
    const key = `${tid}|${did}`;

    const prev = bestByPair.get(key);
    if (
      !prev ||
      rankSem > prev._rankSem ||
      (rankSem === prev._rankSem && rowId >= prev._rowId)
    ) {
      bestByPair.set(key, {
        ...r,
        turma_id: tid,
        disciplina_id: did,
        carga: Number(r?.carga) || 0,
        _rankSem: rankSem,
        _rowId: rowId,
      });
    }
  }

  return Array.from(bestByPair.values()).map(({ _rankSem, _rowId, ...clean }) => clean);
}

/**
 * Deduplica linhas de `modulacao` por `(turma_id, disciplina_id, professor_id)` (ou por `(turma_id, disciplina_id)`
 * quando uma turma anual ficou com registro antigo `semestre = 0` e novo `semestre = 1`),
 * priorizando o registro explícito do semestre alvo (`semestre = 1/2`) e maior `id`.
 */
export function deduplicarModulacaoTurnoRows(rows = [], semestreAlvo = 1) {
  const semNum = Number(semestreAlvo) === 2 ? 2 : 1;
  const bestByTurmaDisc = new Map();

  for (const r of Array.isArray(rows) ? rows : []) {
    const tid = Number(r?.turma_id);
    const did = Number(r?.disciplina_id);
    const pid = Number(r?.professor_id);
    if (!tid || !did || !pid) continue;

    const semRow = r?.semestre === null || r?.semestre === undefined ? 0 : Number(r.semestre) || 0;
    const rankSem = semRow === semNum ? 2 : semRow > 0 ? 1 : 0;
    const rowId = Number(r?.id ?? r?.modulacao_id) || 0;
    // Em uma mesma turma/disciplina/semestre regular só existe 1 professor titular ativo;
    // se houver resquício `semestre=0` de professor antigo e `semestre=1` do atual, vence `semestre=1` / maior `id`.
    const key = `${tid}|${did}`;

    const prev = bestByTurmaDisc.get(key);
    if (
      !prev ||
      rankSem > prev._rankSem ||
      (rankSem === prev._rankSem && rowId >= prev._rowId)
    ) {
      bestByTurmaDisc.set(key, {
        ...r,
        professor_id: pid,
        turma_id: tid,
        disciplina_id: did,
        aulas: Number(r?.aulas) || 0,
        _rankSem: rankSem,
        _rowId: rowId,
      });
    }
  }

  return Array.from(bestByTurmaDisc.values()).map(({ _rankSem, _rowId, ...clean }) => clean);
}

/**
 * Higieniza idempotentemente no MySQL:
 * 1) Em `turma_cargas` de turmas ANUAIS (`regime <> 'semestral'`):
 *    - Se a turma já possui definição salva em `4. Cargas Horárias` (`semestre = 1`),
 *      remove todos os fantasmas `semestre = 0` ou `NULL` daquela turma.
 *    - Se a turma anual possui apenas registros `semestre = 0` ou `NULL` (ex.: recém-criada pelo
 *      Setup Rápido BNCC), converte-os para `semestre = 1` para aparecerem em `4. Cargas Horárias`.
 *    - Remove eventuais linhas duplicadas `(escola_id, turma_id, disciplina_id, semestre)` mantendo `MAX(id)`.
 * 2) Em `modulacao` de turmas ANUAIS:
 *    - Se a turma/disciplina possui alocação com `semestre = 1`, remove o fantasma `semestre = 0` / `NULL`.
 *    - Normaliza `semestre = 0` -> `1` nas demais turmas anuais.
 *    - Sincroniza `modulacao.aulas = turma_cargas.carga` para que alterações feitas em
 *      `4. Cargas Horárias` reflitam imediatamente em `modulacao` e nos diagnósticos.
 */
export async function reconciliarCargasEModulacaoAnuais(
  executor,
  escolaId = null,
  { force = false } = {}
) {
  if (!executor || typeof executor.query !== "function") return;
  const scopeKey = escolaId ? `esc_${Number(escolaId)}` : "global";
  const now = Date.now();
  if (!force) {
    const last = _lastReconcileByScope.get(scopeKey) || 0;
    if (now - last < RECONCILE_TTL_MS) return;
  }
  _lastReconcileByScope.set(scopeKey, now);

  const escFilterTc = escolaId ? "AND tc.escola_id = ?" : "";
  const escParams = escolaId ? [Number(escolaId)] : [];

  try {
    // 1.A) Turmas anuais que já receberam gravação em `4. Cargas Horárias` (`semestre = 1`):
    //      expurga todas as linhas `semestre = 0` / `NULL` fantasmas dessa mesma turma!
    await executor.query(
      `DELETE tc
         FROM turma_cargas tc
         JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
        WHERE LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          ${escFilterTc}
          AND (tc.semestre = 0 OR tc.semestre IS NULL)
          AND EXISTS (
            SELECT 1
              FROM (
                SELECT DISTINCT tc1.escola_id, tc1.turma_id
                  FROM turma_cargas tc1
                 WHERE tc1.semestre = 1
                   ${escolaId ? "AND tc1.escola_id = ?" : ""}
              ) AS definidas
             WHERE definidas.escola_id = tc.escola_id
               AND definidas.turma_id = tc.turma_id
          )`,
      escolaId ? [Number(escolaId), Number(escolaId)] : []
    );

    // 1.B) Deduplica eventuais pares repetidos `(escola_id, turma_id, disciplina_id)` em turmas anuais mantendo `MAX(id)`
    await executor.query(
      `DELETE tc
         FROM turma_cargas tc
         JOIN turma_cargas tc_newer
           ON tc_newer.escola_id = tc.escola_id
          AND tc_newer.turma_id = tc.turma_id
          AND tc_newer.disciplina_id = tc.disciplina_id
          AND tc_newer.id > tc.id
         JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
        WHERE LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          ${escFilterTc}`,
      escParams
    );

    // 1.C) Padroniza `semestre = 1` nas turmas anuais que só tinham `semestre = 0` ou `NULL` (Setup Rápido BNCC)
    await executor.query(
      `UPDATE turma_cargas tc
         JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
          SET tc.semestre = 1
        WHERE LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          ${escFilterTc}
          AND (tc.semestre = 0 OR tc.semestre IS NULL)`,
      escParams
    );

    // 2.A) Em `modulacao` de turmas anuais: se já existe linha `semestre = 1` na mesma `(turma_id, disciplina_id)`,
    //      remove a linha fantasma `semestre = 0` ou `NULL`
    const escFilterMod = escolaId ? "AND m.escola_id = ?" : "";
    await executor.query(
      `DELETE m
         FROM modulacao m
         JOIN turmas t ON t.id = m.turma_id AND t.escola_id = m.escola_id
        WHERE LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
          ${escFilterMod}
          AND (m.semestre = 0 OR m.semestre IS NULL)
          AND EXISTS (
            SELECT 1
              FROM (
                SELECT DISTINCT m1.escola_id, m1.turma_id, m1.disciplina_id
                  FROM modulacao m1
                 WHERE m1.semestre = 1
                   ${escolaId ? "AND m1.escola_id = ?" : ""}
              ) AS m_ativas
             WHERE m_ativas.escola_id = m.escola_id
               AND m_ativas.turma_id = m.turma_id
               AND m_ativas.disciplina_id = m.disciplina_id
          )`,
      escolaId ? [Number(escolaId), Number(escolaId)] : []
    );

    // 2.B) Normaliza `modulacao.semestre = 1` nas turmas anuais restantes que estavam com `0` ou `NULL`
    await executor
      .query(
        `UPDATE IGNORE modulacao m
           JOIN turmas t ON t.id = m.turma_id AND t.escola_id = m.escola_id
            SET m.semestre = 1
          WHERE LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
            ${escFilterMod}
            AND (m.semestre = 0 OR m.semestre IS NULL)`,
        escParams
      )
      .catch(() => {});

    // 2.C) Sincroniza `modulacao.aulas` com a carga real vigente de `turma_cargas`
    await executor
      .query(
        `UPDATE modulacao m
           JOIN turmas t ON t.id = m.turma_id AND t.escola_id = m.escola_id
           JOIN turma_cargas tc
             ON tc.escola_id = m.escola_id
            AND tc.turma_id = m.turma_id
            AND tc.disciplina_id = m.disciplina_id
            AND (
              LOWER(COALESCE(t.regime, 'anual')) <> 'semestral'
              OR tc.semestre = m.semestre
            )
            SET m.aulas = (tc.carga + 0)
          WHERE (tc.carga + 0) > 0
            AND m.aulas <> (tc.carga + 0)
            ${escFilterMod}`,
        escParams
      )
      .catch(() => {});
  } catch (err) {
    console.warn("[reconciliarCargasEModulacaoAnuais] Aviso:", err?.message);
  }
}
