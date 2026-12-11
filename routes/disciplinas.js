// api/routes/disciplinas.js
import { Router } from "express";
import pool from "../db.js";
import {
  CATALOGO_CANONICO_BNCC,
  inferirCodigoCanonicoDisciplina,
} from "../services/onda1Fundacao2027Service.js";

const router = Router();


// Middleware para verificar se o usuário tem escola associada
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola não definida." });
  }
  next();
}




/**
 * Modo de oferta: TURMA (turma regular) | AGRUPAMENTO (turma de agrupamento).
 * Padrão derivado do tipo; PCA (Percurso Comum de Aprofundamento) é TURMA por padrão,
 * mas a escola pode optar por AGRUPAMENTO.
 */
const MODOS_OFERTA_VALIDOS = ['TURMA', 'AGRUPAMENTO'];
const modoPadraoDoTipo = (tipo) => (['IFA', 'ELETIVA', 'PROJETO'].includes(String(tipo || '').toUpperCase()) ? 'AGRUPAMENTO' : 'TURMA');
const resolverModoOferta = (modo, tipo) => {
  const m = String(modo || '').toUpperCase();
  return MODOS_OFERTA_VALIDOS.includes(m) ? m : modoPadraoDoTipo(tipo);
};

/**
 * GET /api/disciplinas/catalogo-canonico
 * Retorna a taxonomia canônica nacional (BNCC / Parte Diversificada / Itinerários)
 */
router.get("/catalogo-canonico", verificarEscola, (_req, res) => {
  res.json(CATALOGO_CANONICO_BNCC);
});

/**
 * GET /api/disciplinas
 * Lista todas as disciplinas da escola do usuário
 */
router.get("/", verificarEscola, async (req, res) => {
  try {
    const userEscolaId = req.user.escola_id;
    const targetEscolaId = req.query.escola_id ? Number(req.query.escola_id) : userEscolaId;
    const { tipo, nao_tipo, apenas_regulares } = req.query;

    let sql = `
      SELECT 
        id,
        nome AS nome,
        nome AS disciplina,
        abreviatura,
        nome_oficial,
        codigo_canonico,
        tipo,
        modo_oferta,
        etapa,
        turno,
        carga,
        escola_id
      FROM disciplinas
      WHERE escola_id = ? AND mesclada_em IS NULL
    `;
    const params = [targetEscolaId];

    // O único filtro permitido no catálogo de disciplinas é por TIPO (disciplina não tem turno nem etapa)
    if (tipo) {
      if (tipo.includes(',')) {
        const tipos = tipo.split(',').map((t) => t.trim().toUpperCase());
        sql += ` AND UPPER(TRIM(tipo)) IN (${tipos.map(() => '?').join(',')})`;
        params.push(...tipos);
      } else {
        sql += " AND UPPER(TRIM(tipo)) = ?";
        params.push(String(tipo).trim().toUpperCase());
      }
    }

    if (nao_tipo) {
      if (nao_tipo.includes(',')) {
        const naoTipos = nao_tipo.split(',').map((t) => t.trim().toUpperCase());
        sql += ` AND UPPER(TRIM(tipo)) NOT IN (${naoTipos.map(() => '?').join(',')})`;
        params.push(...naoTipos);
      } else {
        sql += " AND UPPER(TRIM(tipo)) != ?";
        params.push(String(nao_tipo).trim().toUpperCase());
      }
    }

    if (apenas_regulares === 'true' || apenas_regulares === true) {
      sql += " AND UPPER(TRIM(tipo)) = 'REGULAR'";
    }

    sql += " ORDER BY nome";

    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error("Erro ao listar disciplinas:", err);
    res.status(500).json({ error: "Não foi possível carregar as disciplinas." });
  }
});




/**
 * POST /api/disciplinas
 * Cria uma nova disciplina para a escola do usuário
 */
router.post("/", verificarEscola, async (req, res) => {
  const { nome, carga, etapa, turno, abreviatura, nome_oficial } = req.body;
  const { escola_id } = req.user;

  if (!nome || carga == null) {
    return res.status(400).json({ message: "Nome e carga são obrigatórios." });
  }

  const etapaFinal = etapa?.trim().toUpperCase() || "GERAL";
  const turnoFinal = turno?.trim().toUpperCase() || "INTEGRAL";
  const abreviaturaFinal = abreviatura && typeof abreviatura === 'string' && abreviatura.trim()
    ? abreviatura.trim().toUpperCase()
    : null;
  const nomeOficialFinal = nome_oficial && typeof nome_oficial === 'string' && nome_oficial.trim()
    ? nome_oficial.trim()
    : null;

  try {
    // ✅ Validação de unicidade: nome normalizado + escola_id (ignora mescladas)
    const nomeNormalizado = nome.trim();
    const tipoNovo = req.body.tipo || 'REGULAR';
    const [[existente]] = await pool.query(
       `SELECT id FROM disciplinas
        WHERE LOWER(TRIM(nome)) = LOWER(?) AND escola_id = ? AND mesclada_em IS NULL LIMIT 1`,
       [nomeNormalizado, escola_id]
    );
    if (existente) {
      return res.status(409).json({
        message: `Já existe a disciplina "${nomeNormalizado}" cadastrada nesta escola.`
      });
    }

    const codigoCanonicoFinal = inferirCodigoCanonicoDisciplina({
      nome: nomeNormalizado,
      nome_oficial: nomeOficialFinal,
      tipo: tipoNovo,
      codigo_canonico: req.body.codigo_canonico,
    });

    const [result] = await pool.query(
      `INSERT INTO disciplinas (nome, abreviatura, nome_oficial, codigo_canonico, tipo, modo_oferta, etapa, turno, carga, escola_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [nomeNormalizado, abreviaturaFinal, nomeOficialFinal, codigoCanonicoFinal, tipoNovo, resolverModoOferta(req.body.modo_oferta, tipoNovo), etapaFinal, turnoFinal, carga, escola_id]
    );

    const [rows] = await pool.query(
      `SELECT id, nome AS nome, nome AS disciplina, abreviatura, nome_oficial, codigo_canonico, tipo, modo_oferta, etapa, turno, carga, escola_id
       FROM disciplinas
       WHERE id = ?`,
      [result.insertId]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    console.error("Erro ao criar disciplina:", err);
    res.status(500).json({ message: "Não foi possível criar a disciplina." });
  }
});




/**
 * DELETE /api/disciplinas/:id
 * Remove disciplina da escola do usuário
 */
router.delete("/:id", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { escola_id } = req.user;

    const [result] = await pool.query(
      "DELETE FROM disciplinas WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "Disciplina não encontrada ou não pertence à sua escola." });
    }

    return res.json({ message: "Disciplina excluída com sucesso." });
  } catch (err) {
    // ✅ FIX ALTO 3: trata FK constraint — disciplina vinculada não pode ser excluída
    if (err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED') {
      return res.status(409).json({
        message: "Não é possível excluir: esta disciplina está vinculada a professores, modulação ou planos de avaliação."
      });
    }
    console.error("Erro ao excluir disciplina:", err);
    return res.status(500).json({ message: "Erro ao excluir disciplina." });
  }
});




/**
 * PUT /api/disciplinas/:id
 * Atualiza disciplina da escola do usuário
 */
router.put("/:id", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { nome, carga, etapa, turno, abreviatura, nome_oficial } = req.body;
    const { escola_id } = req.user;

    if (!nome || carga == null) {
      return res.status(400).json({ message: "Nome e carga são obrigatórios." });
    }

    const etapaFinal = etapa?.trim().toUpperCase() || "GERAL";
    const turnoFinal = turno?.trim().toUpperCase() || "INTEGRAL";
    const abreviaturaFinal = abreviatura && typeof abreviatura === 'string' && abreviatura.trim()
      ? abreviatura.trim().toUpperCase()
      : null;

    // ✅ Validação de unicidade ao editar: exclui o próprio registro e registros mesclados
    const nomeNormalizado = nome.trim();
    const [[duplicada]] = await pool.query(
      `SELECT id FROM disciplinas
       WHERE LOWER(TRIM(nome)) = LOWER(?) AND escola_id = ? AND id != ? AND mesclada_em IS NULL LIMIT 1`,
      [nomeNormalizado, escola_id, id]
    );
    if (duplicada) {
      return res.status(409).json({
        message: `Já existe outra disciplina "${nomeNormalizado}" cadastrada nesta escola.`
      });
    }

    const tipoFinal = req.body.tipo || 'REGULAR';
    const [[atualRow]] = await pool.query(
      "SELECT nome_oficial, codigo_canonico FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escola_id]
    );
    const nomeOficialEfetivo =
      nome_oficial !== undefined
        ? (typeof nome_oficial === 'string' && nome_oficial.trim() ? nome_oficial.trim() : null)
        : (atualRow?.nome_oficial || null);
    const codigoCanonicoFinal = inferirCodigoCanonicoDisciplina({
      nome: nomeNormalizado,
      nome_oficial: nomeOficialEfetivo,
      tipo: tipoFinal,
      codigo_canonico: req.body.codigo_canonico !== undefined ? req.body.codigo_canonico : "",
    });

    let updateSql = `UPDATE disciplinas SET nome = ?, abreviatura = ?, codigo_canonico = ?, tipo = ?, etapa = ?, turno = ?, carga = ?`;
    const updateParams = [nomeNormalizado, abreviaturaFinal, codigoCanonicoFinal, tipoFinal, etapaFinal, turnoFinal, carga];

    if (nome_oficial !== undefined) {
      updateSql += `, nome_oficial = ?`;
      updateParams.push(nomeOficialEfetivo);
    }

    // modo_oferta: respeita o enviado; se só o tipo veio, deriva do tipo; senão não altera
    if (req.body.modo_oferta !== undefined || req.body.tipo !== undefined) {
      updateSql += `, modo_oferta = ?`;
      updateParams.push(resolverModoOferta(req.body.modo_oferta, tipoFinal));
    }

    updateSql += `, updated_at = NOW() WHERE id = ? AND escola_id = ?`;
    updateParams.push(id, escola_id);

    const [result] = await pool.query(updateSql, updateParams);

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "Disciplina não encontrada ou não pertence à sua escola." });
    }

    // Mantém rótulo textual sincronizado em planos_avaliacao vinculados por disciplina_id
    await pool
      .query(
        "UPDATE planos_avaliacao SET disciplina = ? WHERE escola_id = ? AND disciplina_id = ?",
        [nomeNormalizado, escola_id, id]
      )
      .catch(() => {});

    return res.json({ message: "Disciplina atualizada com sucesso.", codigo_canonico: codigoCanonicoFinal });
  } catch (err) {
    console.error("Erro ao atualizar disciplina:", err);
    res.status(500).json({ message: "Erro ao atualizar disciplina." });
  }
});

/**
 * ===============================================
 * ATUALIZAR NOME OFICIAL DA DISCIPLINA (Mapeamento)
 * PATCH /api/disciplinas/:id/nome-oficial
 * ===============================================
 */
router.patch("/:id/nome-oficial", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { nome_oficial } = req.body;
    const { escola_id } = req.user;

    const [[discAtual]] = await pool.query(
      "SELECT nome, tipo, codigo_canonico FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escola_id]
    );
    const novoCodCanon = inferirCodigoCanonicoDisciplina({
      nome: discAtual?.nome || "",
      nome_oficial,
      tipo: discAtual?.tipo || "REGULAR",
      codigo_canonico: discAtual?.codigo_canonico === "ELETIVA_CUSTOM" ? "" : (discAtual?.codigo_canonico || ""),
    });
    await pool.query(
      "UPDATE disciplinas SET nome_oficial = ?, codigo_canonico = ? WHERE id = ? AND escola_id = ?",
      [nome_oficial, novoCodCanon, id, escola_id]
    );

    return res.status(200).json({ success: true, message: "Nome oficial da disciplina atualizado com sucesso." });
  } catch (err) {
    console.error("Erro ao atualizar nome oficial da disciplina:", err);
    return res.status(500).json({ error: "Não foi possível atualizar o nome oficial da disciplina." });
  }
});

export default router;