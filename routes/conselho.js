// routes/conselho.js
// ============================================================================
// CONSELHO DE CLASSE — Observações Rastreáveis, Deliberação Soberana & Ata
// ----------------------------------------------------------------------------
// Adequação Normativa (HANDOFF #04):
//   • Resolução nº 2/2023–CEDF (c/c Res. nº 1/2025 e Res. nº 4/2025–CEDF —
//     prazo legal de adequação em 30/12/2026): Conselho de Classe como instância
//     deliberativa soberana sobre aprovação, aprovação pelo conselho, progressão
//     continuada em ciclo, progressão parcial (dependência), classificação/
//     reclassificação e retenção por rendimento ou infrequência.
//   • Portarias SEEDF nº 180/2019 e nº 38/2020: vedação de retenção por
//     rendimento nos anos intermediários dos blocos de Ciclo no EF da rede
//     PUBLICA_SEEDF (1º, 2º, 4º, 6º e 8º Anos).
//   • Art. 31, I da LDB: Educação Infantil avaliada exclusivamente por
//     Relatórios Descritivos, sem nota reprovativa ou retenção.
// ============================================================================

import express from "express";
import pool from "../db.js";
import { consolidarNotasDaTurma } from "../utils/disciplinasHelper.js";
import {
  anoLetivoPadrao,
  DELIBERACOES_CONSELHO_VALIDAS,
  resolverPoliticaAvaliativaTurma,
  validarDeliberacaoConselho,
  sugerirDeliberacaoEstudante,
} from "../utils/politicaAvaliativaService.js";

const router = express.Router();

const PERFIS_DELIBERACAO_CONSELHO = new Set([
  "diretor",
  "vice_diretor",
  "coordenador",
  "coordenador_pedagogico",
  "supervisor",
  "pedagogo",
  "admin",
]);

const PERFIS_DIRECAO_SOBERANA = new Set(["diretor", "vice_diretor", "admin"]);

function extrairPerfilReq(req) {
  return String(req.user?.perfil || req.headers["x-perfil"] || "")
    .toLowerCase()
    .trim();
}

function extrairUsuarioIdReq(req) {
  return (
    Number(
      req.user?.usuario_id ||
        req.user?.usuarioId ||
        req.user?.id ||
        req.user?.user_id ||
        req.headers["x-user-id"] ||
        0
    ) || null
  );
}

function podeDeliberarConselho(req) {
  return PERFIS_DELIBERACAO_CONSELHO.has(extrairPerfilReq(req));
}

function podeReabrirAtaConselho(req) {
  return PERFIS_DIRECAO_SOBERANA.has(extrairPerfilReq(req));
}

// ── Helper: busca nome do usuário no banco (JWT não carrega `nome`) ─────────
async function buscarNomeUsuario(db, usuario_id) {
  if (!usuario_id) return "Usuário";
  try {
    const [[row]] = await db.query(
      "SELECT nome FROM usuarios WHERE id = ? LIMIT 1",
      [Number(usuario_id)]
    );
    return row?.nome || "Usuário";
  } catch {
    return "Usuário";
  }
}

let _conselhoSchemaReady = false;

/**
 * Evolui idempotentemente `registro_conselho` (adicionando `aluno_id`,
 * `ano_letivo`, `periodo_tipo`, `periodo_numero` e `deliberacao_final` + backfill)
 * e cria `conselho_deliberacoes_finais` para ata e escrituração estruturada.
 */
export async function ensureConselhoSchema(dbConn = pool) {
  if (_conselhoSchemaReady) return;
  const db = dbConn || pool;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS registro_conselho (
        id INT AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NOT NULL,
        aluno_id INT DEFAULT NULL,
        aluno_codigo VARCHAR(50) NOT NULL,
        turma_id INT DEFAULT NULL,
        ano_letivo INT DEFAULT NULL,
        periodo_tipo VARCHAR(30) DEFAULT NULL,
        periodo_numero TINYINT UNSIGNED DEFAULT NULL,
        deliberacao_final VARCHAR(50) DEFAULT NULL,
        texto TEXT NOT NULL,
        usuario_id INT DEFAULT NULL,
        usuario_nome VARCHAR(200) DEFAULT NULL,
        usuario_perfil VARCHAR(60) DEFAULT NULL,
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
        editado_em DATETIME DEFAULT NULL,
        editado_por_nome VARCHAR(200) DEFAULT NULL,
        excluido TINYINT(1) DEFAULT 0,
        excluido_em DATETIME DEFAULT NULL,
        excluido_por_nome VARCHAR(200) DEFAULT NULL,
        KEY idx_rc_escola_aluno (escola_id, aluno_codigo),
        KEY idx_rc_turma_ano (escola_id, turma_id, ano_letivo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [colsRc] = await db.query(
      `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'registro_conselho'`
    );
    const rcSet = new Set((colsRc || []).map((c) => String(c.COLUMN_NAME).toLowerCase()));

    if (!rcSet.has("aluno_id")) {
      await db.query(`ALTER TABLE registro_conselho ADD COLUMN aluno_id INT DEFAULT NULL AFTER escola_id`);
    }
    if (!rcSet.has("ano_letivo")) {
      await db.query(`ALTER TABLE registro_conselho ADD COLUMN ano_letivo INT DEFAULT NULL AFTER turma_id`);
    }
    if (!rcSet.has("periodo_tipo")) {
      await db.query(`ALTER TABLE registro_conselho ADD COLUMN periodo_tipo VARCHAR(30) DEFAULT NULL AFTER ano_letivo`);
    }
    if (!rcSet.has("periodo_numero")) {
      await db.query(`ALTER TABLE registro_conselho ADD COLUMN periodo_numero TINYINT UNSIGNED DEFAULT NULL AFTER periodo_tipo`);
    }
    if (!rcSet.has("deliberacao_final")) {
      await db.query(`ALTER TABLE registro_conselho ADD COLUMN deliberacao_final VARCHAR(50) DEFAULT NULL AFTER periodo_numero`);
    }

    // Backfill idempotente de registros legados sem ano_letivo ou aluno_id
    await db
      .query(
        `UPDATE registro_conselho rc
           LEFT JOIN turmas t ON t.id = rc.turma_id
            SET rc.ano_letivo = COALESCE(CAST(NULLIF(t.ano, '') AS UNSIGNED), YEAR(rc.criado_em))
          WHERE rc.ano_letivo IS NULL`
      )
      .catch(() => {});

    await db
      .query(
        `UPDATE registro_conselho rc
           JOIN alunos a
             ON a.escola_id = rc.escola_id
            AND CONVERT(a.codigo USING utf8mb4) COLLATE utf8mb4_unicode_ci
                = CONVERT(rc.aluno_codigo USING utf8mb4) COLLATE utf8mb4_unicode_ci
            SET rc.aluno_id = a.id
          WHERE rc.aluno_id IS NULL`
      )
      .catch(() => {});

    await db.query(`
      CREATE TABLE IF NOT EXISTS conselho_deliberacoes_finais (
        id INT AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NOT NULL,
        ano_letivo INT NOT NULL,
        turma_id INT NOT NULL,
        aluno_id INT NOT NULL,
        aluno_codigo VARCHAR(50) DEFAULT NULL,
        periodo VARCHAR(30) NOT NULL DEFAULT 'FINAL',
        deliberacao_status ENUM(
          'APROVADO',
          'APROVADO_CONSELHO',
          'PROGRESSAO_CONTINUADA_CICLO',
          'APROVADO_COM_DEPENDENCIA',
          'RETIDO_RENDIMENTO',
          'RETIDO_INFREQUENCIA',
          'PROMOVIDO_RELATORIO_DESCRITIVO',
          'RECLASSIFICADO'
        ) NOT NULL,
        disciplinas_dependencia_json JSON DEFAULT NULL,
        fundamentacao_pedagogica TEXT DEFAULT NULL,
        frequencia_anual_pct DECIMAL(5,2) DEFAULT NULL,
        ata_fechada_em DATETIME DEFAULT NULL,
        presidente_usuario_id INT DEFAULT NULL,
        presidente_nome VARCHAR(200) DEFAULT NULL,
        registrado_por_id INT DEFAULT NULL,
        registrado_por_nome VARCHAR(200) DEFAULT NULL,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_conselho_delib (escola_id, ano_letivo, turma_id, aluno_id, periodo),
        KEY idx_cd_turma_ano (escola_id, turma_id, ano_letivo)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    _conselhoSchemaReady = true;
  } catch (err) {
    console.warn("[CONSELHO][SCHEMA] Aviso na migração idempotente:", err?.message);
  }
}

function parseJsonSafe(val, fallback = []) {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizarPeriodoConselho(periodoRaw) {
  if (periodoRaw === undefined || periodoRaw === null || String(periodoRaw).trim() === "") {
    return "FINAL";
  }
  const s = String(periodoRaw).trim().toUpperCase();
  if (s === "FINAL" || s === "ANUAL" || s === "RESULTADO_FINAL") return "FINAL";
  const m = s.match(/^(\d{1,2})/);
  if (m) return String(Number(m[1]));
  return s.slice(0, 30);
}

async function obterEstadoAtaTurma(db, { escolaId, anoLetivo, turmaId, periodo = "FINAL" }) {
  const [[row]] = await db.query(
    `SELECT MAX(ata_fechada_em) AS ata_fechada_em,
            MAX(presidente_usuario_id) AS presidente_usuario_id,
            MAX(presidente_nome) AS presidente_nome,
            COUNT(*) AS total_deliberados
       FROM conselho_deliberacoes_finais
      WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?`,
    [Number(escolaId), Number(anoLetivo), Number(turmaId), normalizarPeriodoConselho(periodo)]
  );
  return {
    fechada: Boolean(row?.ata_fechada_em),
    ata_fechada_em: row?.ata_fechada_em || null,
    presidente_usuario_id: row?.presidente_usuario_id ? Number(row.presidente_usuario_id) : null,
    presidente_nome: row?.presidente_nome || null,
    total_deliberados: Number(row?.total_deliberados || 0),
  };
}

// ============================================================================
// GET /api/conselho/registros
// Lista registros de conselho de classe de um aluno
// Query: aluno_codigo (obrigatório), turma_id (opcional), ano_letivo (opcional), periodo_numero (opcional)
// ============================================================================
router.get("/registros", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const { aluno_codigo, turma_id, ano_letivo, periodo_numero } = req.query;
    if (!aluno_codigo) return res.status(400).json({ ok: false, error: "aluno_codigo é obrigatório." });

    const db = req.db || pool;
    await ensureConselhoSchema(db);

    let where = "WHERE escola_id = ? AND aluno_codigo = ?";
    const params = [escola_id, aluno_codigo];

    if (turma_id) {
      where += " AND turma_id = ?";
      params.push(turma_id);
    }
    if (ano_letivo) {
      where += " AND (ano_letivo = ? OR ano_letivo IS NULL)";
      params.push(Number(ano_letivo));
    }
    if (periodo_numero !== undefined && periodo_numero !== null && String(periodo_numero).trim() !== "") {
      where += " AND periodo_numero = ?";
      params.push(Number(periodo_numero));
    }

    const [rows] = await db.query(
      `SELECT id, aluno_id, aluno_codigo, turma_id, ano_letivo,
              periodo_tipo, periodo_numero, deliberacao_final, texto,
              usuario_id, usuario_nome, usuario_perfil,
              criado_em, editado_em, editado_por_nome,
              excluido, excluido_em, excluido_por_nome
       FROM registro_conselho
       ${where}
       ORDER BY criado_em DESC
       LIMIT 200`,
      params
    );

    return res.json({ ok: true, registros: rows });
  } catch (err) {
    console.error("[CONSELHO] Erro ao listar registros:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ============================================================================
// POST /api/conselho/registros
// Cria um novo registro de conselho de classe (observação pedagógica por aluno)
// Body: { aluno_codigo, aluno_id?, turma_id, ano_letivo?, periodo_tipo?, periodo_numero?, deliberacao_final?, texto }
// ============================================================================
router.post("/registros", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const usuario_id = extrairUsuarioIdReq(req);
    const usuario_perfil = extrairPerfilReq(req) || "professor";

    const db = req.db || pool;
    await ensureConselhoSchema(db);

    const usuario_nome = await buscarNomeUsuario(db, usuario_id);

    const {
      aluno_codigo,
      aluno_id = null,
      turma_id,
      ano_letivo = null,
      periodo_tipo = null,
      periodo_numero = null,
      deliberacao_final = null,
      texto,
    } = req.body || {};

    if (!aluno_codigo) return res.status(400).json({ ok: false, error: "aluno_codigo é obrigatório." });
    if (!texto || !String(texto).trim()) return res.status(400).json({ ok: false, error: "texto é obrigatório." });

    let anoEfetivo = Number(ano_letivo) || null;
    if (!anoEfetivo && turma_id) {
      const [[tRow]] = await db.query(
        "SELECT ano FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
        [Number(turma_id), Number(escola_id)]
      );
      anoEfetivo = Number(tRow?.ano) || null;
    }
    if (!anoEfetivo) anoEfetivo = anoLetivoPadrao();

    let alunoIdResolvido = aluno_id ? Number(aluno_id) : null;
    if (!alunoIdResolvido) {
      const [[aRow]] = await db.query(
        "SELECT id FROM alunos WHERE escola_id = ? AND codigo = ? LIMIT 1",
        [Number(escola_id), String(aluno_codigo).trim()]
      );
      alunoIdResolvido = aRow?.id ? Number(aRow.id) : null;
    }

    let delibFinalNorm = null;
    if (deliberacao_final && String(deliberacao_final).trim()) {
      const dUp = String(deliberacao_final).trim().toUpperCase();
      if (!DELIBERACOES_CONSELHO_VALIDAS.has(dUp)) {
        return res.status(400).json({ ok: false, error: `deliberacao_final inválida: "${deliberacao_final}".` });
      }
      if (turma_id) {
        const pol = await resolverPoliticaAvaliativaTurma(db, {
          escolaId: escola_id,
          anoLetivo: anoEfetivo,
          turmaId: Number(turma_id),
        });
        const check = validarDeliberacaoConselho({
          deliberacaoStatus: dUp,
          disciplinasDependencia: req.body?.disciplinas_dependencia || [],
          fundamentacao: String(texto).trim(),
          politicaResolvida: pol,
        });
        if (!check.ok) {
          return res.status(422).json({ ok: false, codigo: check.codigo, error: check.error });
        }
      }
      delibFinalNorm = dUp;
    }

    const perNum =
      periodo_numero !== undefined && periodo_numero !== null && String(periodo_numero).trim() !== ""
        ? Math.max(0, Math.min(12, Number(periodo_numero)))
        : null;
    const perTipo = periodo_tipo ? String(periodo_tipo).toLowerCase().trim().slice(0, 30) : null;

    const [result] = await db.query(
      `INSERT INTO registro_conselho
         (escola_id, aluno_id, aluno_codigo, turma_id, ano_letivo, periodo_tipo, periodo_numero,
          deliberacao_final, texto, usuario_id, usuario_nome, usuario_perfil)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        escola_id,
        alunoIdResolvido,
        aluno_codigo,
        turma_id || null,
        anoEfetivo,
        perTipo,
        perNum,
        delibFinalNorm,
        String(texto).trim(),
        usuario_id,
        usuario_nome,
        usuario_perfil,
      ]
    );

    return res.status(201).json({
      ok: true,
      id: result.insertId,
      aluno_id: alunoIdResolvido,
      ano_letivo: anoEfetivo,
      periodo_tipo: perTipo,
      periodo_numero: perNum,
      deliberacao_final: delibFinalNorm,
      usuario_id,
      usuario_nome,
      usuario_perfil,
      criado_em: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[CONSELHO] Erro ao criar registro:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ============================================================================
// PUT /api/conselho/registros/:id
// Edita um registro existente — somente pelo autor original
// ============================================================================
router.put("/registros/:id", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const { id } = req.params;
    const { texto } = req.body || {};

    if (!texto || !String(texto).trim()) {
      return res.status(400).json({ ok: false, error: "texto é obrigatório." });
    }

    const usuario_id = extrairUsuarioIdReq(req);
    const db = req.db || pool;
    await ensureConselhoSchema(db);

    const usuario_nome = await buscarNomeUsuario(db, usuario_id);

    const [[registro]] = await db.query(
      `SELECT id, usuario_id, turma_id, ano_letivo FROM registro_conselho
       WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (!registro) {
      return res.status(404).json({ ok: false, error: "Registro não encontrado." });
    }

    if (Number(registro.usuario_id) !== Number(usuario_id)) {
      return res.status(403).json({ ok: false, error: "Sem permissão para editar este registro." });
    }

    if (registro.turma_id && registro.ano_letivo && !podeReabrirAtaConselho(req)) {
      const ataState = await obterEstadoAtaTurma(db, {
        escolaId: escola_id,
        anoLetivo: registro.ano_letivo,
        turmaId: registro.turma_id,
      });
      if (ataState.fechada) {
        return res.status(423).json({
          ok: false,
          codigo: "ATA_CONSELHO_FECHADA",
          error: "A Ata do Conselho de Classe desta turma já foi encerrada e assinada.",
        });
      }
    }

    const editado_em = new Date();

    await db.query(
      `UPDATE registro_conselho
       SET texto = ?, editado_em = ?, editado_por_nome = ?
       WHERE id = ?`,
      [String(texto).trim(), editado_em, usuario_nome, id]
    );

    return res.json({
      ok: true,
      editado_em: editado_em.toISOString(),
      editado_por_nome: usuario_nome,
    });
  } catch (err) {
    console.error("[CONSELHO] Erro ao editar registro:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ============================================================================
// DELETE /api/conselho/registros/:id
// Soft delete de um registro (oculta o conteúdo preservando trilha de auditoria)
// ============================================================================
router.delete("/registros/:id", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const { id } = req.params;
    const usuario_id = extrairUsuarioIdReq(req);
    const db = req.db || pool;
    await ensureConselhoSchema(db);

    const usuario_nome = await buscarNomeUsuario(db, usuario_id);

    const [[registro]] = await db.query(
      `SELECT id, usuario_id, turma_id, ano_letivo FROM registro_conselho WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (!registro) {
      return res.status(404).json({ ok: false, error: "Registro não encontrado." });
    }

    if (Number(registro.usuario_id) !== Number(usuario_id)) {
      return res.status(403).json({ ok: false, error: "Sem permissão para excluir este registro." });
    }

    if (registro.turma_id && registro.ano_letivo && !podeReabrirAtaConselho(req)) {
      const ataState = await obterEstadoAtaTurma(db, {
        escolaId: escola_id,
        anoLetivo: registro.ano_letivo,
        turmaId: registro.turma_id,
      });
      if (ataState.fechada) {
        return res.status(423).json({
          ok: false,
          codigo: "ATA_CONSELHO_FECHADA",
          error: "A Ata do Conselho de Classe desta turma já foi encerrada e assinada.",
        });
      }
    }

    const excluido_em = new Date();

    await db.query(
      `UPDATE registro_conselho
       SET excluido = 1, excluido_em = ?, excluido_por_nome = ?
       WHERE id = ?`,
      [excluido_em, usuario_nome, id]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error("[CONSELHO] Erro ao excluir registro:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ============================================================================
// GET /api/conselho/resumo-turma
// Retorna todos os alunos de uma turma com seus registros e deliberação final
// Query: turma_id (obrigatório), ano_letivo (opcional), periodo (opcional)
// ============================================================================
router.get("/resumo-turma", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const { turma_id, ano_letivo, periodo = "FINAL" } = req.query;
    if (!turma_id) return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });

    const db = req.db || pool;
    await ensureConselhoSchema(db);
    const ano = ano_letivo ? Number(ano_letivo) : anoLetivoPadrao();
    const periodoNorm = normalizarPeriodoConselho(periodo);

    // 1) Busca dados da turma + política avaliativa
    const [[turmaInfo]] = await db.query(
      `SELECT t.id, t.nome, t.turno, t.serie FROM turmas t WHERE t.id = ? AND t.escola_id = ? LIMIT 1`,
      [turma_id, escola_id]
    );
    if (!turmaInfo) return res.status(404).json({ ok: false, error: "Turma não encontrada." });

    const politica = await resolverPoliticaAvaliativaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: Number(turma_id),
    });

    const ataState = await obterEstadoAtaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: Number(turma_id),
      periodo: periodoNorm,
    });

    const SPACES_BASE =
      String(
        process.env.SPACES_PUBLIC_BASE || "https://nyc3.digitaloceanspaces.com/educa-melhor-uploads/"
      ).replace(/\/+$/, "") + "/";

    // 2) Busca alunos ativos na turma (com foto e LGPD)
    const [alunosRaw] = await db.query(
      `SELECT a.id AS aluno_id,
              a.codigo,
              a.estudante AS nome,
              a.foto,
              CASE
                WHEN a.foto LIKE 'http%' THEN a.foto
                ELSE CONCAT(?, 'uploads/', COALESCE(e.apelido, CONCAT('escola_', a.escola_id)), '/alunos/', a.codigo, '.jpg')
              END AS foto_url,
              COALESCE(
                (SELECT MAX(CASE WHEN ra.consentimento_imagem = 1 AND ra.ativo = 1 THEN 1 ELSE 0 END)
                   FROM responsaveis_alunos ra
                  WHERE ra.aluno_id = a.id AND ra.escola_id = a.escola_id),
                0
              ) AS consentimento_imagem
       FROM alunos a
       INNER JOIN matriculas m ON m.aluno_id = a.id AND m.turma_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
       LEFT JOIN escolas e ON e.id = a.escola_id
       WHERE a.escola_id = ?
       ORDER BY a.estudante ASC`,
      [SPACES_BASE, turma_id, ano, escola_id]
    );

    const alunos = alunosRaw.map((a) => ({
      ...a,
      foto: Number(a.consentimento_imagem) === 1 ? a.foto : null,
      foto_url: Number(a.consentimento_imagem) === 1 ? a.foto_url : null,
    }));

    if (alunos.length === 0) {
      return res.json({
        ok: true,
        turma: turmaInfo,
        ano_letivo: ano,
        ata: ataState,
        politica_avaliativa: {
          tipo_rede: politica.tipo_rede,
          etapa_chave: politica.etapa_chave,
          regime_temporal: politica.regime_temporal,
          regime_progressao: politica.regime_progressao,
          media_aprovacao: politica.media_aprovacao,
          bloco_ciclo_rotulo: politica.bloco_ciclo_rotulo,
        },
        alunos: [],
      });
    }

    // 3) Busca registros de conselho da turma no ano letivo
    const codigos = alunos.map((a) => a.codigo);
    const placeholders = codigos.map(() => "?").join(",");
    const [registros] = await db.query(
      `SELECT id, aluno_codigo, ano_letivo, periodo_tipo, periodo_numero, deliberacao_final,
              texto, usuario_id, usuario_nome, usuario_perfil, criado_em, editado_em
       FROM registro_conselho
       WHERE escola_id = ?
         AND turma_id = ?
         AND (ano_letivo = ? OR ano_letivo IS NULL)
         AND aluno_codigo IN (${placeholders})
         AND (excluido IS NULL OR excluido = 0)
       ORDER BY aluno_codigo ASC, criado_em ASC`,
      [escola_id, turma_id, ano, ...codigos]
    );

    // 4) Busca deliberações finais estruturadas da turma
    const alunoIds = alunos.map((a) => Number(a.aluno_id));
    const phIds = alunoIds.map(() => "?").join(",");
    const [delibsRows] = await db.query(
      `SELECT *
         FROM conselho_deliberacoes_finais
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?
          AND aluno_id IN (${phIds})`,
      [escola_id, ano, turma_id, periodoNorm, ...alunoIds]
    );

    const delibPorAlunoId = new Map();
    for (const d of delibsRows) {
      delibPorAlunoId.set(Number(d.aluno_id), {
        id: d.id,
        periodo: d.periodo,
        deliberacao_status: d.deliberacao_status,
        disciplinas_dependencia: parseJsonSafe(d.disciplinas_dependencia_json, []),
        fundamentacao_pedagogica: d.fundamentacao_pedagogica || null,
        frequencia_anual_pct: d.frequencia_anual_pct !== null ? Number(d.frequencia_anual_pct) : null,
        ata_fechada_em: d.ata_fechada_em || null,
        presidente_usuario_id: d.presidente_usuario_id || null,
        presidente_nome: d.presidente_nome || null,
        atualizado_em: d.atualizado_em || null,
      });
    }

    const registrosPorAluno = {};
    for (const r of registros) {
      if (!registrosPorAluno[r.aluno_codigo]) registrosPorAluno[r.aluno_codigo] = [];
      registrosPorAluno[r.aluno_codigo].push(r);
    }

    const alunosComRegistros = alunos.map((a) => ({
      ...a,
      registros: registrosPorAluno[a.codigo] || [],
      deliberacao: delibPorAlunoId.get(Number(a.aluno_id)) || null,
    }));

    return res.json({
      ok: true,
      turma: turmaInfo,
      ano_letivo: ano,
      ata: ataState,
      politica_avaliativa: {
        tipo_rede: politica.tipo_rede,
        etapa_chave: politica.etapa_chave,
        regime_temporal: politica.regime_temporal,
        regime_progressao: politica.regime_progressao,
        media_aprovacao: politica.media_aprovacao,
        max_dependencias: politica.max_dependencias,
        bloco_ciclo_rotulo: politica.bloco_ciclo_rotulo,
        opcoes_deliberacao: politica.opcoes_deliberacao,
      },
      alunos: alunosComRegistros,
    });
  } catch (err) {
    console.error("[CONSELHO] Erro em resumo-turma:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ============================================================================
// GET /api/conselho/deliberacoes?turma_id=X&ano_letivo=Y&periodo=FINAL
// Retorna painel completo de Deliberação Soberana do Conselho de Classe:
//   • Política avaliativa e travas legais ativas da turma (Res. nº 2/2023–CEDF);
//   • Médias consolidadas por estudante/disciplina + sugestão automática;
//   • Deliberações já gravadas e status de fechamento da Ata.
// ============================================================================
router.get("/deliberacoes", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

    const { turma_id, ano_letivo, periodo = "FINAL" } = req.query;
    if (!turma_id) return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });

    const db = req.db || pool;
    await ensureConselhoSchema(db);

    const ano = Number(ano_letivo) || anoLetivoPadrao();
    const turmaIdNum = Number(turma_id);
    const periodoNorm = normalizarPeriodoConselho(periodo);

    const [[turmaInfo]] = await db.query(
      `SELECT id, nome, turno, serie FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
      [turmaIdNum, escola_id]
    );
    if (!turmaInfo) return res.status(404).json({ ok: false, error: "Turma não encontrada." });

    const politica = await resolverPoliticaAvaliativaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: turmaIdNum,
    });

    const ataState = await obterEstadoAtaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: turmaIdNum,
      periodo: periodoNorm,
    });

    const [alunos] = await db.query(
      `SELECT DISTINCT a.id AS aluno_id, a.codigo AS aluno_codigo, a.estudante AS nome
         FROM matriculas m
         JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
        ORDER BY a.estudante ASC`,
      [turmaIdNum, escola_id, ano]
    );

    if (alunos.length === 0) {
      return res.json({
        ok: true,
        turma: turmaInfo,
        ano_letivo: ano,
        periodo: periodoNorm,
        ata: ataState,
        pode_deliberar: podeDeliberarConselho(req),
        pode_reabrir_ata: podeReabrirAtaConselho(req),
        politica_avaliativa: {
          tipo_rede: politica.tipo_rede,
          eh_publica_seedf: politica.eh_publica_seedf,
          eh_privada: politica.eh_privada,
          etapa_chave: politica.etapa_chave,
          rotulo_etapa: politica.rotulo_etapa,
          regime_temporal: politica.regime_temporal,
          quantidade_periodos: politica.quantidade_periodos,
          media_aprovacao: politica.media_aprovacao,
          formula_calculo: politica.formula_calculo,
          regime_progressao: politica.regime_progressao,
          permite_progressao_parcial: politica.permite_progressao_parcial,
          max_dependencias: politica.max_dependencias,
          limite_infrequencia_pct: politica.limite_infrequencia_pct,
          ano_intermediario_ciclo: politica.ano_intermediario_ciclo,
          bloco_ciclo_rotulo: politica.bloco_ciclo_rotulo,
          permite_retencao_rendimento: politica.permite_retencao_rendimento,
          opcoes_deliberacao: politica.opcoes_deliberacao,
        },
        disciplinas: [],
        alunos: [],
      });
    }

    const alunoIds = alunos.map((a) => Number(a.aluno_id));
    const { disciplinas, mediasMap } = await consolidarNotasDaTurma(db, {
      escola_id,
      turma_id: turmaIdNum,
      alunoIds,
      ano,
      incluirModulacaoSemNota: true,
      politicaAvaliativa: politica,
    });

    const phIds = alunoIds.map(() => "?").join(",");
    const [delibsSalvas] = await db.query(
      `SELECT *
         FROM conselho_deliberacoes_finais
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?
          AND aluno_id IN (${phIds})`,
      [escola_id, ano, turmaIdNum, periodoNorm, ...alunoIds]
    );
    const mapaSalvas = new Map();
    for (const d of delibsSalvas) {
      mapaSalvas.set(Number(d.aluno_id), d);
    }

    const alunosEnriquecidos = alunos.map((al) => {
      const mediasPorDisc = {};
      for (const disc of disciplinas) {
        const val = mediasMap[`${al.aluno_id}_${disc.id}`];
        mediasPorDisc[disc.id] = val !== undefined && val !== null ? Number(val) : null;
      }

      const sugestao = sugerirDeliberacaoEstudante({
        disciplinas,
        mediasAlunoPorDiscId: mediasPorDisc,
        politicaResolvida: politica,
      });

      const salva = mapaSalvas.get(Number(al.aluno_id)) || null;
      return {
        aluno_id: Number(al.aluno_id),
        aluno_codigo: al.aluno_codigo,
        nome: al.nome,
        medias_por_disciplina: mediasPorDisc,
        sugestao_automatica: sugestao,
        deliberacao: salva
          ? {
              id: salva.id,
              periodo: salva.periodo,
              deliberacao_status: salva.deliberacao_status,
              disciplinas_dependencia: parseJsonSafe(salva.disciplinas_dependencia_json, []),
              fundamentacao_pedagogica: salva.fundamentacao_pedagogica || "",
              frequencia_anual_pct:
                salva.frequencia_anual_pct !== null ? Number(salva.frequencia_anual_pct) : null,
              ata_fechada_em: salva.ata_fechada_em || null,
              presidente_usuario_id: salva.presidente_usuario_id || null,
              presidente_nome: salva.presidente_nome || null,
              registrado_por_nome: salva.registrado_por_nome || null,
              atualizado_em: salva.atualizado_em || null,
            }
          : null,
      };
    });

    return res.json({
      ok: true,
      turma: turmaInfo,
      ano_letivo: ano,
      periodo: periodoNorm,
      ata: ataState,
      pode_deliberar: podeDeliberarConselho(req),
      pode_reabrir_ata: podeReabrirAtaConselho(req),
      politica_avaliativa: {
        tipo_rede: politica.tipo_rede,
        eh_publica_seedf: politica.eh_publica_seedf,
        eh_privada: politica.eh_privada,
        etapa_chave: politica.etapa_chave,
        rotulo_etapa: politica.rotulo_etapa,
        regime_temporal: politica.regime_temporal,
        quantidade_periodos: politica.quantidade_periodos,
        media_aprovacao: politica.media_aprovacao,
        formula_calculo: politica.formula_calculo,
        regime_progressao: politica.regime_progressao,
        permite_progressao_parcial: politica.permite_progressao_parcial,
        max_dependencias: politica.max_dependencias,
        limite_infrequencia_pct: politica.limite_infrequencia_pct,
        ano_intermediario_ciclo: politica.ano_intermediario_ciclo,
        bloco_ciclo_rotulo: politica.bloco_ciclo_rotulo,
        permite_retencao_rendimento: politica.permite_retencao_rendimento,
        opcoes_deliberacao: politica.opcoes_deliberacao,
      },
      disciplinas,
      alunos: alunosEnriquecidos,
    });
  } catch (err) {
    console.error("[CONSELHO] Erro em GET /deliberacoes:", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao carregar deliberações do Conselho." });
  }
});

// ============================================================================
// POST /api/conselho/deliberacoes (individual) & PUT /api/conselho/deliberacoes/lote
// Grava deliberação(ões) soberana(s) do Conselho de Classe validando travas legais
// ============================================================================
async function processarGravacaoDeliberacoes(req, res, listaItensRaw) {
  const escola_id = Number(req.escola_id ?? req.user?.escola_id);
  if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

  if (!podeDeliberarConselho(req)) {
    return res.status(403).json({
      ok: false,
      error: "Apenas Direção, Coordenação Pedagógica, Supervisão ou Pedagogia podem registrar deliberações oficiais do Conselho de Classe.",
    });
  }

  const { turma_id, ano_letivo, periodo = "FINAL" } = req.body || {};
  const turmaIdNum = Number(turma_id);
  const anoNum = Number(ano_letivo) || anoLetivoPadrao();
  const periodoNorm = normalizarPeriodoConselho(periodo);

  if (!turmaIdNum) {
    return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });
  }
  if (!Array.isArray(listaItensRaw) || listaItensRaw.length === 0) {
    return res.status(400).json({ ok: false, error: "Nenhuma deliberação informada." });
  }

  await ensureConselhoSchema(pool);

  let conn = null;
  let inTransaction = false;
  try {
    conn = await pool.getConnection();

    // Anti-IDOR: confirma que a turma pertence à escola autenticada
    const [[turmaRow]] = await conn.query(
      "SELECT id, nome, serie, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [turmaIdNum, escola_id]
    );
    if (!turmaRow) {
      return res.status(404).json({ ok: false, error: "Turma não encontrada nesta escola." });
    }

    const ataState = await obterEstadoAtaTurma(conn, {
      escolaId: escola_id,
      anoLetivo: anoNum,
      turmaId: turmaIdNum,
      periodo: periodoNorm,
    });
    if (ataState.fechada) {
      return res.status(423).json({
        ok: false,
        codigo: "ATA_CONSELHO_FECHADA",
        error: "A Ata do Conselho de Classe desta turma já está fechada. Solicite a reabertura formal à Direção caso seja necessária retificação.",
      });
    }

    const politica = await resolverPoliticaAvaliativaTurma(conn, {
      escolaId: escola_id,
      anoLetivo: anoNum,
      turmaId: turmaIdNum,
    });

    const usuario_id = extrairUsuarioIdReq(req);
    const usuario_nome = await buscarNomeUsuario(conn, usuario_id);

    // Valida vínculo real dos estudantes na escola/turma e regras legais antes de abrir escrita
    const itensValidados = [];
    for (const item of listaItensRaw) {
      const alunoId = Number(item?.aluno_id || 0);
      const alunoCodigoInput = item?.aluno_codigo ? String(item.aluno_codigo).trim() : null;

      let alunoBanco = null;
      if (alunoId > 0) {
        const [[aRow]] = await conn.query(
          `SELECT a.id, a.codigo, a.estudante
             FROM alunos a
             JOIN matriculas m ON m.aluno_id = a.id
            WHERE a.id = ? AND a.escola_id = ? AND m.turma_id = ? AND m.ano_letivo = ?
            LIMIT 1`,
          [alunoId, escola_id, turmaIdNum, anoNum]
        );
        alunoBanco = aRow || null;
      } else if (alunoCodigoInput) {
        const [[aRow]] = await conn.query(
          `SELECT a.id, a.codigo, a.estudante
             FROM alunos a
             JOIN matriculas m ON m.aluno_id = a.id
            WHERE a.codigo = ? AND a.escola_id = ? AND m.turma_id = ? AND m.ano_letivo = ?
            LIMIT 1`,
          [alunoCodigoInput, escola_id, turmaIdNum, anoNum]
        );
        alunoBanco = aRow || null;
      }

      if (!alunoBanco) {
        return res.status(404).json({
          ok: false,
          error: `Estudante (${alunoId || alunoCodigoInput || "?"}) não possui matrícula vinculada a esta turma/ano nesta escola.`,
        });
      }

      const validacao = validarDeliberacaoConselho({
        deliberacaoStatus: item?.deliberacao_status,
        disciplinasDependencia: item?.disciplinas_dependencia || item?.disciplinas_dependencia_json || [],
        fundamentacao: item?.fundamentacao_pedagogica || "",
        politicaResolvida: politica,
      });

      if (!validacao.ok) {
        return res.status(422).json({
          ok: false,
          codigo: validacao.codigo,
          aluno_id: alunoBanco.id,
          aluno_nome: alunoBanco.estudante,
          error: `${alunoBanco.estudante}: ${validacao.error}`,
        });
      }

      const freqPct =
        item?.frequencia_anual_pct !== undefined &&
        item?.frequencia_anual_pct !== null &&
        item?.frequencia_anual_pct !== ""
          ? Math.max(0, Math.min(100, Number(item.frequencia_anual_pct)))
          : null;

      itensValidados.push({
        aluno_id: Number(alunoBanco.id),
        aluno_codigo: alunoBanco.codigo,
        deliberacao_status: validacao.status_normalizado,
        disciplinas_dependencia_json:
          validacao.disciplinas_dependencia_normalizadas.length > 0
            ? JSON.stringify(validacao.disciplinas_dependencia_normalizadas)
            : null,
        fundamentacao_pedagogica: item?.fundamentacao_pedagogica
          ? String(item.fundamentacao_pedagogica).trim()
          : null,
        frequencia_anual_pct: freqPct,
      });
    }

    await conn.beginTransaction();
    inTransaction = true;

    for (const iv of itensValidados) {
      await conn.query(
        `INSERT INTO conselho_deliberacoes_finais
          (escola_id, ano_letivo, turma_id, aluno_id, aluno_codigo, periodo,
           deliberacao_status, disciplinas_dependencia_json, fundamentacao_pedagogica,
           frequencia_anual_pct, registrado_por_id, registrado_por_nome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           aluno_codigo = VALUES(aluno_codigo),
           deliberacao_status = VALUES(deliberacao_status),
           disciplinas_dependencia_json = VALUES(disciplinas_dependencia_json),
           fundamentacao_pedagogica = VALUES(fundamentacao_pedagogica),
           frequencia_anual_pct = COALESCE(VALUES(frequencia_anual_pct), frequencia_anual_pct),
           registrado_por_id = VALUES(registrado_por_id),
           registrado_por_nome = VALUES(registrado_por_nome)`,
        [
          escola_id,
          anoNum,
          turmaIdNum,
          iv.aluno_id,
          iv.aluno_codigo,
          periodoNorm,
          iv.deliberacao_status,
          iv.disciplinas_dependencia_json,
          iv.fundamentacao_pedagogica,
          iv.frequencia_anual_pct,
          usuario_id,
          usuario_nome,
        ]
      );
    }

    await conn.commit();
    inTransaction = false;

    return res.json({
      ok: true,
      total_gravados: itensValidados.length,
      message: `✅ ${itensValidados.length} deliberação(ões) do Conselho de Classe registrada(s) com sucesso.`,
    });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error("[CONSELHO] Erro ao gravar deliberações:", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao gravar deliberações do Conselho." });
  } finally {
    if (conn) conn.release();
  }
}

router.post("/deliberacoes", async (req, res) => {
  const itemUnico = {
    aluno_id: req.body?.aluno_id,
    aluno_codigo: req.body?.aluno_codigo,
    deliberacao_status: req.body?.deliberacao_status,
    disciplinas_dependencia: req.body?.disciplinas_dependencia || req.body?.disciplinas_dependencia_json,
    fundamentacao_pedagogica: req.body?.fundamentacao_pedagogica,
    frequencia_anual_pct: req.body?.frequencia_anual_pct,
  };
  return processarGravacaoDeliberacoes(req, res, [itemUnico]);
});

router.put("/deliberacoes/lote", async (req, res) => {
  return processarGravacaoDeliberacoes(req, res, req.body?.deliberacoes || []);
});

// ============================================================================
// POST /api/conselho/ata/fechar
// Encerra formalmente a Ata do Conselho de Classe da turma no período/ano,
// carimbando `ata_fechada_em` e `presidente_usuario_id` em todas as deliberações.
// ============================================================================
router.post("/ata/fechar", async (req, res) => {
  const escola_id = Number(req.escola_id ?? req.user?.escola_id);
  if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

  if (!podeDeliberarConselho(req)) {
    return res.status(403).json({
      ok: false,
      error: "Sem permissão para encerrar a Ata oficial do Conselho de Classe.",
    });
  }

  const { turma_id, ano_letivo, periodo = "FINAL" } = req.body || {};
  const turmaIdNum = Number(turma_id);
  const anoNum = Number(ano_letivo) || anoLetivoPadrao();
  const periodoNorm = normalizarPeriodoConselho(periodo);

  if (!turmaIdNum) {
    return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });
  }

  await ensureConselhoSchema(pool);

  let conn = null;
  let inTransaction = false;
  try {
    conn = await pool.getConnection();

    const [[turmaRow]] = await conn.query(
      "SELECT id, nome FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [turmaIdNum, escola_id]
    );
    if (!turmaRow) {
      return res.status(404).json({ ok: false, error: "Turma não encontrada nesta escola." });
    }

    const [alunosAtivos] = await conn.query(
      `SELECT DISTINCT a.id, a.estudante
         FROM matriculas m
         JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'`,
      [turmaIdNum, escola_id, anoNum]
    );

    if (alunosAtivos.length === 0) {
      return res.status(400).json({ ok: false, error: "Não há estudantes ativos matriculados nesta turma/ano." });
    }

    const [delibsAtuais] = await conn.query(
      `SELECT aluno_id, ata_fechada_em
         FROM conselho_deliberacoes_finais
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?`,
      [escola_id, anoNum, turmaIdNum, periodoNorm]
    );

    if (delibsAtuais.some((d) => d.ata_fechada_em)) {
      return res.status(409).json({
        ok: false,
        codigo: "ATA_JA_FECHADA",
        error: "A Ata do Conselho de Classe desta turma já foi fechada anteriormente.",
      });
    }

    const deliberadosSet = new Set(delibsAtuais.map((d) => Number(d.aluno_id)));
    const pendentes = alunosAtivos.filter((a) => !deliberadosSet.has(Number(a.id)));
    if (pendentes.length > 0) {
      return res.status(422).json({
        ok: false,
        codigo: "ESTUDANTES_SEM_DELIBERACAO",
        total_pendentes: pendentes.length,
        pendentes: pendentes.slice(0, 10).map((p) => p.estudante),
        error: `Existem ${pendentes.length} estudante(s) ativo(s) sem deliberação registrada. Salve todas as deliberações da turma antes de encerrar a Ata.`,
      });
    }

    const presidenteId = extrairUsuarioIdReq(req);
    const presidenteNome = await buscarNomeUsuario(conn, presidenteId);

    await conn.beginTransaction();
    inTransaction = true;

    await conn.query(
      `UPDATE conselho_deliberacoes_finais
          SET ata_fechada_em = NOW(),
              presidente_usuario_id = ?,
              presidente_nome = ?
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?`,
      [presidenteId, presidenteNome, escola_id, anoNum, turmaIdNum, periodoNorm]
    );

    await conn.commit();
    inTransaction = false;

    const ataAtualizada = await obterEstadoAtaTurma(conn, {
      escolaId: escola_id,
      anoLetivo: anoNum,
      turmaId: turmaIdNum,
      periodo: periodoNorm,
    });

    return res.json({
      ok: true,
      ata: ataAtualizada,
      message: `✅ Ata do Conselho de Classe da turma ${turmaRow.nome} encerrada e assinada por ${presidenteNome}.`,
    });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error("[CONSELHO] Erro ao fechar ata:", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao encerrar Ata do Conselho." });
  } finally {
    if (conn) conn.release();
  }
});

// ============================================================================
// POST /api/conselho/ata/reabrir
// Reabre excepcionalmente uma Ata encerrada (exclusivo Diretor / Vice-Diretor)
// ============================================================================
router.post("/ata/reabrir", async (req, res) => {
  const escola_id = Number(req.escola_id ?? req.user?.escola_id);
  if (!escola_id) return res.status(400).json({ ok: false, error: "Escola não identificada." });

  if (!podeReabrirAtaConselho(req)) {
    return res.status(403).json({
      ok: false,
      error: "Somente o Diretor ou Vice-Diretor pode reabrir uma Ata de Conselho de Classe encerrada.",
    });
  }

  const { turma_id, ano_letivo, periodo = "FINAL", motivo } = req.body || {};
  const turmaIdNum = Number(turma_id);
  const anoNum = Number(ano_letivo) || anoLetivoPadrao();
  const periodoNorm = normalizarPeriodoConselho(periodo);

  if (!turmaIdNum) {
    return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });
  }
  if (!motivo || !String(motivo).trim()) {
    return res.status(400).json({ ok: false, error: "Informe o motivo institucional para reabertura da Ata." });
  }

  await ensureConselhoSchema(pool);

  let conn = null;
  let inTransaction = false;
  try {
    conn = await pool.getConnection();

    await conn.beginTransaction();
    inTransaction = true;

    await conn.query(
      `UPDATE conselho_deliberacoes_finais
          SET ata_fechada_em = NULL
        WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?`,
      [escola_id, anoNum, turmaIdNum, periodoNorm]
    );

    await conn.commit();
    inTransaction = false;

    return res.json({
      ok: true,
      message: "🔓 Ata do Conselho de Classe reaberta para retificação.",
    });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error("[CONSELHO] Erro ao reabrir ata:", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao reabrir Ata do Conselho." });
  } finally {
    if (conn) conn.release();
  }
});

export default router;
