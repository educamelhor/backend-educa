// routes/escola-configuracao-grade.js
// ============================================================
// CRUD para configuracao de grade horaria por escola
// Suporte multi-escola: cada escola tem seus proprios turnos,
// dias letivos e numero de periodos por turno.
// ============================================================
import express from 'express';
import pool from '../db.js';
import {
  getAnoLetivoAtual,
  resolverVigenciaLetiva,
  resolverHorariosReaisPorTurno,
} from '../utils/vigenciaHorariosHelper.js';
import { normalizarAnoLetivoParam } from '../services/onda1Fundacao2027Service.js';

const router = express.Router();

// GET /api/escola/configuracao-grade?ano_letivo=2027
// Retorna a configuracao do ano solicitado + vigencia academica + horarios reais (HH:MM) da Governanca.
// Se o ano futuro ainda nao tiver registro proprio, herda em memoria o template estrutural do ano anterior (limpando blocos_simultaneos).
router.get('/', async (req, res) => {
  try {
    const { escola_id } = req.user;
    const anoSolicitado = normalizarAnoLetivoParam(
      req.query.ano_letivo || req.query.ano,
      getAnoLetivoAtual()
    );
    const [[rowsCfg], vigencia, [[escolaRow]]] = await Promise.all([
      pool.query(
        `SELECT id, ano_letivo, turnos, dias_semana, periodos, criado_em, atualizado_em
         FROM escola_configuracao_grade
         WHERE escola_id = ?
         ORDER BY (ano_letivo = ?) DESC, ano_letivo DESC
         LIMIT 2`,
        [escola_id, anoSolicitado]
      ),
      resolverVigenciaLetiva(escola_id, req.query.semestre, anoSolicitado),
      pool
        .query(`SELECT id, nome, apelido FROM escolas WHERE id = ? LIMIT 1`, [escola_id])
        .catch(() => [[null]]),
    ]);

    const rowExata = (rowsCfg || []).find((r) => Number(r.ano_letivo) === Number(anoSolicitado));
    const rowFallback = !rowExata && (rowsCfg || []).length > 0 ? rowsCfg[0] : null;
    const row = rowExata || rowFallback;
    if (!row) return res.json(null);

    const horariosInfo = await resolverHorariosReaisPorTurno(
      escola_id,
      vigencia?.ano_letivo,
      pool
    );

    const parsedPeriodos = parseJson(row.periodos, {});
    const regras_gerais = limparCachesRuntimeRegras(parsedPeriodos._regras_gerais || {});
    delete parsedPeriodos._regras_gerais;
    if (!rowExata && Array.isArray(regras_gerais.blocos_simultaneos)) {
      // Nao herda turma_ids de outro ano letivo em blocos simultaneos
      regras_gerais.blocos_simultaneos = [];
    }

    return res.json({
      id:           rowExata ? row.id : null,
      herdado_ano_anterior: !rowExata,
      escola: escolaRow
        ? {
            id: escolaRow.id,
            nome: escolaRow.nome || '',
            apelido: escolaRow.apelido || '',
          }
        : null,
      governanca_assinatura: req.escola_contexto
        ? {
            modo_contratacao: req.escola_contexto.modo_contratacao,
            is_horarios_standalone: Boolean(req.escola_contexto.isHorariosStandalone),
            status_assinatura: req.escola_contexto.status_assinatura,
            liberado_publicar_exportar: Boolean(req.escola_contexto.liberadoPublicarExportar),
            somente_leitura: Boolean(req.escola_contexto.somenteLeitura),
            trial_expirado: Boolean(req.escola_contexto.trialExpirado),
            trial_expira_em: req.escola_contexto.trial_expira_em || null,
            limite_turmas: Number(req.escola_contexto.limite_turmas || 12),
          }
        : null,
      turnos:       parseJson(row.turnos,      []),
      dias_semana:  parseJson(row.dias_semana, [1, 2, 3, 4, 5]),
      periodos:     parsedPeriodos,
      regras_gerais,
      horarios_por_turno:   horariosInfo.horarios_por_turno || {},
      intervalos_por_turno: horariosInfo.intervalos_por_turno || {},
      fonte_horarios_por_turno: horariosInfo.fonte_por_turno || {},
      vigencia,
      semestre_atual: vigencia.semestre_atual,
      ano_letivo:     vigencia.ano_letivo,
      criado_em:    row.criado_em,
      atualizado_em: row.atualizado_em,
    });
  } catch (err) {
    console.error('[escola-config] GET erro:', err);
    return res.status(500).json({ message: 'Erro ao carregar configuracao.' });
  }
});

// POST /api/escola/configuracao-grade
// Cria ou atualiza a configuracao da escola escopada por ano_letivo
router.post('/', async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { turnos, dias_semana, periodos, regras_gerais, ano_letivo, ano } = req.body || {};
    const anoAlvo = normalizarAnoLetivoParam(ano_letivo || ano || req.query.ano_letivo, getAnoLetivoAtual());

    if (!Array.isArray(turnos) || turnos.length === 0)
      return res.status(400).json({ message: 'Informe ao menos um turno.' });
    if (!Array.isArray(dias_semana) || dias_semana.length === 0)
      return res.status(400).json({ message: 'Informe os dias letivos.' });
    if (!periodos || typeof periodos !== 'object')
      return res.status(400).json({ message: 'Informe os periodos por turno.' });

    const turnosJson   = JSON.stringify(turnos.map(t => String(t).toLowerCase()));
    const diasJson     = JSON.stringify(dias_semana.map(Number));
    
    const periodosPayload = { ...periodos, _regras_gerais: limparCachesRuntimeRegras(regras_gerais || {}) };
    const periodosJson = JSON.stringify(periodosPayload);

    const [[exists]] = await pool.query(
      'SELECT id FROM escola_configuracao_grade WHERE escola_id = ? AND ano_letivo = ? LIMIT 1',
      [escola_id, anoAlvo]
    );

    if (exists && exists.id) {
      await pool.query(
        `UPDATE escola_configuracao_grade
         SET turnos = ?, dias_semana = ?, periodos = ?, atualizado_em = NOW()
         WHERE id = ? AND escola_id = ?`,
        [turnosJson, diasJson, periodosJson, exists.id, escola_id]
      );
      return res.json({ ok: true, atualizado: true, id: exists.id, ano_letivo: anoAlvo });
    } else {
      const [ins] = await pool.query(
        `INSERT INTO escola_configuracao_grade
           (escola_id, ano_letivo, turnos, dias_semana, periodos, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, NOW(), NOW())`,
        [escola_id, anoAlvo, turnosJson, diasJson, periodosJson]
      );
      return res.json({ ok: true, atualizado: false, id: ins.insertId, ano_letivo: anoAlvo });
    }
  } catch (err) {
    console.error('[escola-config] POST erro:', err);
    return res.status(500).json({ message: 'Erro ao salvar configuracao.' });
  }
});

function limparCachesRuntimeRegras(rg) {
  if (!rg || typeof rg !== 'object') return {};
  const clean = {};
  for (const [k, v] of Object.entries(rg)) {
    if (k.startsWith('_') && k !== '_intervalos_governanca') continue;
    clean[k] = v;
  }
  return clean;
}

// Utilitario: parse seguro de campo JSON do banco
function parseJson(raw, fallback) {
  try {
    if (typeof raw === 'string')  return JSON.parse(raw);
    if (Buffer.isBuffer(raw))     return JSON.parse(raw.toString('utf8'));
    if (raw !== null && typeof raw === 'object') return raw;
  } catch { /* ignora */ }
  return fallback;
}

export default router;
