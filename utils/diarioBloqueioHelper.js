// utils/diarioBloqueioHelper.js
// ============================================================================
// Governança Institucional Zero-Trust de Bloqueio de Diários (Direção)
// - Restringe ações de bloqueio/desbloqueio e ajustes pós-fechamento no Conselho
//   de Classe estritamente a `diretor` e `vice_diretor`
// - Suporta bloqueio coletivo por Turma + Bimestre + Ano (`diario_bloqueio_turma`),
//   cobrindo inclusive planos criados após o acionamento da trava
// - Suporta bloqueio/desbloqueio individual por Professor/Disciplina (`diario_fechamento`
//   com `bloqueado_pela_direcao = 1` + `diario_bloqueio_excecao` quando a turma está travada)
// - Impede que aprovações de reabertura pelo Pedagógico destranquem bloqueios da Direção
// - Preserva livre a importação oficial de notas pelo módulo Gabarito (executado pela Direção)
// ============================================================================

import pool from "../db.js";
import { saoDisciplinasEquivalentes } from "./disciplinasHelper.js";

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
    error: "Apenas Diretor e Vice-Diretor possuem permissão para esta operação.",
    message: "Apenas Diretor e Vice-Diretor possuem permissão para esta operação.",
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

        // 4. Coluna `editado_conselho` na tabela `notas` para blindar ajustes deliberados em Conselho de Classe
        try {
          const [colsNotas] = await pool.query(`
            SELECT COLUMN_NAME
              FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'notas'
               AND COLUMN_NAME = 'editado_conselho'
          `);
          if (colsNotas.length === 0) {
            await pool
              .query(
                `ALTER TABLE notas
                   ADD COLUMN editado_conselho TINYINT(1) NOT NULL DEFAULT 0
                   COMMENT '1 = Ajustado pela Direção em Conselho de Classe'`
              )
              .catch(() => {});
          }
        } catch {
          // não crítico
        }

        // 5. Tabela imutável de auditoria de edições de notas realizadas em Conselho de Classe pela Direção
        await pool.query(`
          CREATE TABLE IF NOT EXISTS conselho_notas_audit_log (
            id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            escola_id INT NOT NULL,
            ano_letivo INT NOT NULL,
            bimestre TINYINT NOT NULL,
            turma_id INT NOT NULL,
            aluno_id INT NOT NULL,
            disciplina_id INT NOT NULL,
            plano_id INT DEFAULT NULL,
            modo VARCHAR(32) NOT NULL COMMENT 'DIARIO_SINCRONIZADO | DIRETO_BOLETIM',
            nota_anterior DECIMAL(5,2) DEFAULT NULL,
            nota_nova DECIMAL(5,2) DEFAULT NULL,
            detalhe_json JSON DEFAULT NULL,
            observacao VARCHAR(255) DEFAULT NULL,
            usuario_id INT DEFAULT NULL,
            usuario_nome VARCHAR(150) DEFAULT NULL,
            usuario_perfil VARCHAR(40) DEFAULT NULL,
            ip_origem VARCHAR(64) DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_conselho_audit_celula (escola_id, turma_id, aluno_id, disciplina_id, ano_letivo, bimestre),
            INDEX idx_conselho_audit_data (escola_id, created_at)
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
 * Localiza o plano de avaliação (suportando aliases SEEDF via `saoDisciplinasEquivalentes`)
 * e retorna o estado Zero-Trust de bloqueio para `(escolaId, turmaId, disciplinaId, ano, bimestre)`.
 */
export async function resolverPlanoEBloqueioDisciplinaTurma(
  dbConnOrPool,
  { escolaId, turmaId, disciplinaId, discObj = null, ano, bimestre }
) {
  await ensureDiarioBloqueioSchema();
  const dbRef = dbConnOrPool || pool;
  const escId = Number(escolaId);
  const trId = Number(turmaId);
  const discId = Number(disciplinaId);
  const anoNum = Number(ano) || new Date().getFullYear();
  const bimNum = extrairBimestreNumero(bimestre);

  if (!escId || !trId || !bimNum) {
    return { bloqueado: false, bloqueado_pela_direcao: false, turma_bloqueada: false, plano: null };
  }

  const [[turmaRow]] = await dbRef.query(
    `SELECT id, nome, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
    [trId, escId]
  );
  if (!turmaRow) {
    return { bloqueado: false, bloqueado_pela_direcao: false, turma_bloqueada: false, plano: null };
  }

  let discAlvo = discObj;
  if (!discAlvo && discId) {
    const [[dRow]] = await dbRef.query(
      `SELECT id, nome, nome_oficial, abreviatura, escola_id
         FROM disciplinas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [discId, escId]
    );
    discAlvo = dRow || null;
  }

  if (discAlvo) {
    const [planosCandidatos] = await dbRef.query(
      `SELECT id, ano, bimestre, disciplina, turmas, turno, status, usuario_id
         FROM planos_avaliacao
        WHERE escola_id = ?
          AND ano = ?
          AND (bimestre = ? OR bimestre LIKE ?)
          AND (
            CONVERT(turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
            OR FIND_IN_SET(
              CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci,
              REPLACE(CONVERT(turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci, ', ', ',')
            ) > 0
          )
          AND (
            turno IS NULL
            OR TRIM(turno) = ''
            OR CONVERT(turno USING utf8mb4) COLLATE utf8mb4_unicode_ci
               = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
          )
        ORDER BY
          CASE WHEN status = 'APROVADO' THEN 0 WHEN status = 'ENVIADO' THEN 1 ELSE 2 END,
          id DESC`,
      [escId, anoNum, String(bimNum), `${bimNum}%`, turmaRow.nome, turmaRow.nome, turmaRow.turno]
    );

    const nomeAlvoNorm = String(discAlvo.nome || "").trim().toLowerCase();
    let planoMatch = planosCandidatos.find(
      (p) => String(p.disciplina || "").trim().toLowerCase() === nomeAlvoNorm
    );
    if (!planoMatch) {
      planoMatch = planosCandidatos.find((p) =>
        saoDisciplinasEquivalentes({ nome: p.disciplina, escola_id: escId }, discAlvo)
      );
    }

    if (planoMatch) {
      const est = await verificarEstadoBloqueioDiario(dbRef, {
        escolaId: escId,
        planoId: planoMatch.id,
        turmaId: trId,
        anoPlano: planoMatch.ano,
        bimestrePlano: planoMatch.bimestre,
      });
      return {
        bloqueado: est.fechado,
        bloqueado_pela_direcao: est.bloqueado_pela_direcao,
        turma_bloqueada: est.turma_bloqueada,
        plano: planoMatch,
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
    turma_bloqueada: bloqTurma,
    plano: null,
  };
}

/**
 * Mapeia em lote (1 consulta SQL) o status de bloqueio de todas as disciplinas de uma turma/bimestre,
 * alimentar o Mapa de Nota sem N+1 queries.
 */
export async function mapearBloqueiosDisciplinasTurma(
  dbConnOrPool,
  { escolaId, turmaId, ano, bimestre, disciplinas = [] }
) {
  await ensureDiarioBloqueioSchema();
  const dbRef = dbConnOrPool || pool;
  const escId = Number(escolaId);
  const trId = Number(turmaId);
  const anoNum = Number(ano) || new Date().getFullYear();
  const bimNum = extrairBimestreNumero(bimestre);
  const resultado = {};

  if (!escId || !trId || !bimNum || !Array.isArray(disciplinas) || disciplinas.length === 0) {
    return resultado;
  }

  const [[turmaRow]] = await dbRef.query(
    `SELECT id, nome, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
    [trId, escId]
  );
  if (!turmaRow) return resultado;

  const [[[btRow]], [planosRows]] = await Promise.all([
    dbRef.query(
      `SELECT bloqueado
         FROM diario_bloqueio_turma
        WHERE escola_id = ? AND ano_letivo = ? AND bimestre = ? AND turma_id = ?
        LIMIT 1`,
      [escId, anoNum, bimNum, trId]
    ),
    dbRef.query(
      `SELECT
         pa.id AS plano_id,
         pa.disciplina,
         pa.status,
         df.id AS df_id,
         COALESCE(df.bloqueado_pela_direcao, 0) AS df_bloq_dir,
         dbe.id AS dbe_id
       FROM planos_avaliacao pa
       LEFT JOIN (
         SELECT escola_id, plano_id, turma_id,
                MAX(id) AS id,
                MAX(COALESCE(bloqueado_pela_direcao, 0)) AS bloqueado_pela_direcao
           FROM diario_fechamento
          GROUP BY escola_id, plano_id, turma_id
       ) df
         ON df.escola_id = pa.escola_id
        AND df.plano_id = pa.id
        AND df.turma_id = ?
       LEFT JOIN diario_bloqueio_excecao dbe
         ON dbe.escola_id = pa.escola_id
        AND dbe.plano_id = pa.id
        AND dbe.turma_id = ?
       WHERE pa.escola_id = ?
         AND pa.ano = ?
         AND (pa.bimestre = ? OR pa.bimestre LIKE ?)
         AND (
           CONVERT(pa.turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci
             = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
           OR FIND_IN_SET(
             CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci,
             REPLACE(CONVERT(pa.turmas USING utf8mb4) COLLATE utf8mb4_unicode_ci, ', ', ',')
           ) > 0
         )
         AND (
           pa.turno IS NULL
           OR TRIM(pa.turno) = ''
           OR CONVERT(pa.turno USING utf8mb4) COLLATE utf8mb4_unicode_ci
              = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
         )
       ORDER BY
         CASE WHEN pa.status = 'APROVADO' THEN 0 WHEN pa.status = 'ENVIADO' THEN 1 ELSE 2 END,
         pa.id DESC`,
      [
        trId,
        trId,
        escId,
        anoNum,
        String(bimNum),
        `${bimNum}%`,
        turmaRow.nome,
        turmaRow.nome,
        turmaRow.turno,
      ]
    ),
  ]);

  const turmaBloqueada = Number(btRow?.bloqueado || 0) === 1;

  for (const disc of disciplinas) {
    const discId = Number(disc.id);
    if (!discId) continue;

    const nomeAlvoNorm = String(disc.nome || "").trim().toLowerCase();
    let planoMatch = planosRows.find(
      (p) => String(p.disciplina || "").trim().toLowerCase() === nomeAlvoNorm
    );
    if (!planoMatch) {
      planoMatch = planosRows.find((p) =>
        saoDisciplinasEquivalentes({ nome: p.disciplina, escola_id: escId }, disc)
      );
    }

    if (planoMatch) {
      const temDf = Boolean(planoMatch.df_id);
      const temExcecao = Boolean(planoMatch.dbe_id);
      const bloqueado = temDf || (turmaBloqueada && !temExcecao);
      const bloqueadoPelaDirecao =
        Number(planoMatch.df_bloq_dir) === 1 || (turmaBloqueada && !temExcecao);

      resultado[discId] = {
        bloqueado,
        bloqueado_pela_direcao: bloqueadoPelaDirecao,
        plano_id: Number(planoMatch.plano_id),
      };
    } else {
      resultado[discId] = {
        bloqueado: turmaBloqueada,
        bloqueado_pela_direcao: turmaBloqueada,
        plano_id: null,
      };
    }
  }

  return resultado;
}

/**
 * Verifica se há bloqueio de edição para `(escolaId, turmaId, disciplinaId, ano, bimestre)`
 * usado em rotas onde não há `plano_id` direto no payload (ex.: `POST /api/professores/boletim/salvar`).
 */
export async function verificarBloqueioPorTurmaDisciplinaBimestre(
  dbConnOrPool,
  { escolaId, turmaId, disciplinaId, ano, bimestre }
) {
  const res = await resolverPlanoEBloqueioDisciplinaTurma(dbConnOrPool, {
    escolaId,
    turmaId,
    disciplinaId,
    ano,
    bimestre,
  });
  return {
    bloqueado: res.bloqueado,
    bloqueado_pela_direcao: res.bloqueado_pela_direcao,
    plano_id: res.plano?.id || null,
  };
}
