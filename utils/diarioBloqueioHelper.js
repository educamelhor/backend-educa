// utils/diarioBloqueioHelper.js
// ============================================================================
// Governança Institucional Zero-Trust de Bloqueio de Diários (Direção)
// - Restringe ações de bloqueio/desbloqueio estritamente a `diretor` e `vice_diretor`
// - Suporta bloqueio coletivo por Turma + Bimestre + Ano (`diario_bloqueio_turma`),
//   cobrindo inclusive planos criados após o acionamento da trava
// - Suporta bloqueio/desbloqueio individual por Professor/Disciplina (`diario_fechamento`
//   com `bloqueado_pela_direcao = 1` + `diario_bloqueio_excecao` quando a turma está travada)
// - Impede que aprovações de reabertura pelo Pedagógico destranquem bloqueios da Direção
// - Preserva livre a importação oficial de notas pelo módulo Gabarito (executado pela Direção)
// ============================================================================

import pool from "../db.js";

const PERFIS_DIRECAO_DIARIO = new Set([
  "diretor",
  "vice_diretor",
  "vice-diretor",
  "vicediretor",
]);

export function extrairBimestreNumero(raw) {
  if (raw === null || raw === undefined) return null;
  const m = String(raw).match(/[1-4]/);
  return m ? Number(m[0]) : null;
}

export function isPerfilDiretorOuVice(reqOrUser) {
  const user = reqOrUser?.user ? reqOrUser.user : reqOrUser;
  const perfil = String(user?.perfil || "")
    .toLowerCase()
    .trim();
  return PERFIS_DIRECAO_DIARIO.has(perfil);
}

export function exigirDiretorOuViceDiario(req, res, next) {
  if (isPerfilDiretorOuVice(req)) {
    return next();
  }
  return res.status(403).json({
    ok: false,
    error: "Apenas Diretor e Vice-Diretor podem bloquear ou desbloquear a edição de diários.",
    message: "Apenas Diretor e Vice-Diretor podem bloquear ou desbloquear a edição de diários.",
  });
}

let _schemaPromise = null;

export function ensureDiarioBloqueioSchema() {
  if (!_schemaPromise) {
    _schemaPromise = (async () => {
      try {
        // 1. Garante coluna `bloqueado_pela_direcao` e índice único em `diario_fechamento`
        await pool.query(`
          CREATE TABLE IF NOT EXISTS diario_fechamento (
            id INT AUTO_INCREMENT PRIMARY KEY,
            escola_id INT NOT NULL,
            plano_id INT NOT NULL,
            turma_id INT NOT NULL,
            fechado_por INT DEFAULT NULL,
            total_alunos INT NOT NULL DEFAULT 0,
            total_notas_exportadas INT NOT NULL DEFAULT 0,
            bloqueado_pela_direcao TINYINT(1) NOT NULL DEFAULT 0,
            fechado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);

        const [colsDf] = await pool.query(`
          SELECT COLUMN_NAME
            FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'diario_fechamento'
             AND COLUMN_NAME = 'bloqueado_pela_direcao'
        `);
        if (colsDf.length === 0) {
          await pool
            .query(
              `ALTER TABLE diario_fechamento
                 ADD COLUMN bloqueado_pela_direcao TINYINT(1) NOT NULL DEFAULT 0
                 COMMENT '1 = Bloqueado por Diretor/Vice-Diretor; 0 = Fechado pelo professor'`
            )
            .catch(() => {});
        }

        // Remove eventuais duplicatas antigas antes de garantir UNIQUE KEY (escola_id, plano_id, turma_id)
        try {
          const [idxDf] = await pool.query(`
            SHOW INDEX FROM diario_fechamento WHERE Key_name = 'uk_diario_fechamento_escola_plano_turma'
          `);
          if (idxDf.length === 0) {
            await pool
              .query(`
                DELETE df1
                  FROM diario_fechamento df1
                  JOIN diario_fechamento df2
                    ON df1.escola_id = df2.escola_id
                   AND df1.plano_id = df2.plano_id
                   AND df1.turma_id = df2.turma_id
                   AND df1.id < df2.id
              `)
              .catch(() => {});
            await pool
              .query(`
                ALTER TABLE diario_fechamento
                  ADD UNIQUE KEY uk_diario_fechamento_escola_plano_turma (escola_id, plano_id, turma_id)
              `)
              .catch(() => {});
          }
        } catch {
          // não crítico caso outro índice único equivalente já exista
        }

        // 2. Tabela institucional de bloqueio coletivo por Turma + Bimestre + Ano
        await pool.query(`
          CREATE TABLE IF NOT EXISTS diario_bloqueio_turma (
            id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            escola_id INT NOT NULL,
            ano_letivo INT NOT NULL,
            bimestre TINYINT NOT NULL COMMENT '1..4',
            turma_id INT NOT NULL,
            bloqueado TINYINT(1) NOT NULL DEFAULT 1,
            bloqueado_por INT DEFAULT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uk_bloqueio_turma_bim (escola_id, ano_letivo, bimestre, turma_id),
            INDEX idx_bloqueio_escola_ano (escola_id, ano_letivo, bimestre)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);

        // 3. Tabela de exceções pontuais (quando a turma inteira está bloqueada, mas o Diretor
        //    clicou no cadeado individual para liberar temporariamente 1 disciplina específica)
        await pool.query(`
          CREATE TABLE IF NOT EXISTS diario_bloqueio_excecao (
            id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            escola_id INT NOT NULL,
            plano_id INT NOT NULL,
            turma_id INT NOT NULL,
            liberado_por INT DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uk_excecao_plano_turma (escola_id, plano_id, turma_id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);
      } catch (err) {
        console.warn("[diarioBloqueioHelper] Aviso ao garantir schema:", err?.message);
      }
    })();
  }
  return _schemaPromise;
}

/**
 * Verifica com semântica Zero-Trust se um diário `(escolaId, planoId, turmaId)` está fechado/bloqueado,
 * combinando `diario_fechamento` individual + `diario_bloqueio_turma` coletivo (respeitando exceções).
 */
export async function verificarEstadoBloqueioDiario(
  dbConnOrPool,
  { escolaId, planoId, turmaId, anoPlano = null, bimestrePlano = null }
) {
  await ensureDiarioBloqueioSchema();
  const dbRef = dbConnOrPool || pool;
  const escId = Number(escolaId);
  const plId = Number(planoId);
  const trId = Number(turmaId);

  if (!escId || !plId || !trId) {
    return { fechado: false, bloqueado_pela_direcao: false, turma_bloqueada: false, fechamento: null };
  }

  let ano = anoPlano ? Number(anoPlano) : null;
  let bimNum = extrairBimestreNumero(bimestrePlano);

  if (!ano || !bimNum) {
    const [[plRow]] = await dbRef.query(
      `SELECT ano, bimestre FROM planos_avaliacao WHERE id = ? AND escola_id = ? LIMIT 1`,
      [plId, escId]
    );
    if (plRow) {
      ano = Number(plRow.ano) || new Date().getFullYear();
      bimNum = extrairBimestreNumero(plRow.bimestre);
    }
  }

  const [[fechamento]] = await dbRef.query(
    `SELECT id, fechado_por, fechado_em, total_alunos, total_notas_exportadas,
            COALESCE(bloqueado_pela_direcao, 0) AS bloqueado_pela_direcao
       FROM diario_fechamento
      WHERE plano_id = ? AND turma_id = ? AND escola_id = ?
      ORDER BY COALESCE(bloqueado_pela_direcao, 0) DESC, id DESC
      LIMIT 1`,
    [plId, trId, escId]
  );

  let turmaBloqueada = false;
  let possuiExcecaoDirecao = false;

  if (ano && bimNum) {
    const [[btRow]] = await dbRef.query(
      `SELECT bloqueado, bloqueado_por, updated_at
         FROM diario_bloqueio_turma
        WHERE escola_id = ? AND ano_letivo = ? AND bimestre = ? AND turma_id = ?
        LIMIT 1`,
      [escId, ano, bimNum, trId]
    );
    turmaBloqueada = Number(btRow?.bloqueado || 0) === 1;

    if (turmaBloqueada) {
      const [[excRow]] = await dbRef.query(
        `SELECT id FROM diario_bloqueio_excecao
          WHERE escola_id = ? AND plano_id = ? AND turma_id = ?
          LIMIT 1`,
        [escId, plId, trId]
      );
      possuiExcecaoDirecao = Boolean(excRow);
    }
  }

  if (fechamento) {
    const bloqDir = Number(fechamento.bloqueado_pela_direcao) === 1 || (turmaBloqueada && !possuiExcecaoDirecao);
    return {
      fechado: true,
      bloqueado_pela_direcao: bloqDir,
      turma_bloqueada: turmaBloqueada,
      fechamento,
    };
  }

  if (turmaBloqueada && !possuiExcecaoDirecao) {
    return {
      fechado: true,
      bloqueado_pela_direcao: true,
      turma_bloqueada: true,
      fechamento: {
        id: null,
        fechado_em: null,
        bloqueado_pela_direcao: 1,
        origem: "TURMA",
      },
    };
  }

  return {
    fechado: false,
    bloqueado_pela_direcao: false,
    turma_bloqueada: turmaBloqueada,
    fechamento: null,
  };
}

/**
 * Verifica se há bloqueio de edição para `(escolaId, turmaId, disciplinaId, ano, bimestre)`
 * usado em rotas onde não há `plano_id` direto no payload (ex.: `POST /api/professores/boletim/salvar`).
 */
export async function verificarBloqueioPorTurmaDisciplinaBimestre(
  dbConnOrPool,
  { escolaId, turmaId, disciplinaId, ano, bimestre }
) {
  await ensureDiarioBloqueioSchema();
  const dbRef = dbConnOrPool || pool;
  const escId = Number(escolaId);
  const trId = Number(turmaId);
  const discId = Number(disciplinaId);
  const anoNum = Number(ano) || new Date().getFullYear();
  const bimNum = extrairBimestreNumero(bimestre);

  if (!escId || !trId || !bimNum) {
    return { bloqueado: false, bloqueado_pela_direcao: false };
  }

  const [[turmaRow]] = await dbRef.query(
    `SELECT id, nome, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
    [trId, escId]
  );
  if (!turmaRow) {
    return { bloqueado: false, bloqueado_pela_direcao: false };
  }

  let discNome = null;
  if (discId) {
    const [[dRow]] = await dbRef.query(
      `SELECT nome FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1`,
      [discId, escId]
    );
    discNome = dRow?.nome || null;
  }

  // Tenta localizar plano correspondente (se existir) para checar fechamento/exceção individual
  if (discNome) {
    const [planos] = await dbRef.query(
      `SELECT id, ano, bimestre
         FROM planos_avaliacao
        WHERE escola_id = ?
          AND ano = ?
          AND (bimestre = ? OR bimestre LIKE ?)
          AND CONVERT(disciplina USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
          AND (
            CONVERT(turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
            OR FIND_IN_SET(
              CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci,
              REPLACE(CONVERT(turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci, ', ', ',')
            ) > 0
          )
        ORDER BY id DESC
        LIMIT 1`,
      [escId, anoNum, String(bimNum), `${bimNum}%`, discNome, turmaRow.nome, turmaRow.nome]
    );

    if (planos.length > 0) {
      const est = await verificarEstadoBloqueioDiario(dbRef, {
        escolaId: escId,
        planoId: planos[0].id,
        turmaId: trId,
        anoPlano: planos[0].ano,
        bimestrePlano: planos[0].bimestre,
      });
      return {
        bloqueado: est.fechado,
        bloqueado_pela_direcao: est.bloqueado_pela_direcao,
      };
    }
  }

  // Sem plano cadastrado ainda: respeita eventual bloqueio coletivo da turma no bimestre
  const [[btRow]] = await dbRef.query(
    `SELECT bloqueado
       FROM diario_bloqueio_turma
      WHERE escola_id = ? AND ano_letivo = ? AND bimestre = ? AND turma_id = ?
      LIMIT 1`,
    [escId, anoNum, bimNum, trId]
  );
  const bloqTurma = Number(btRow?.bloqueado || 0) === 1;
  return {
    bloqueado: bloqTurma,
    bloqueado_pela_direcao: bloqTurma,
  };
}
