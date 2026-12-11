// routes/agente-planos.js
// ============================================================================
// POST /api/agente-planos/:id/exportar-estrutura
// POST /api/agente-planos/:id/exportar-notas
// ============================================================================
// Mudanças v2 (robustez):
//  - Lock de concorrência: agente_executando_desde (auto-cleared on finish)
//  - 202 Accepted imediato + execução Playwright em background (fire-and-forget)
//  - Re-exportação permitida (sem bloqueio permanente)
//  - Tentativa 3 (sem filtro de bimestre) removida do educadf.pap.js
//  - Lock stale (>15min) é ignorado automaticamente
// ============================================================================

import express from 'express';
import { decrypt } from '../modules/agente/agente.crypt.js';
import { EducaDFBrowser } from '../modules/agente/educadf/educadf.browser.js';
import { exportarPAPEducaDF, exportarNotasEducaDF } from '../modules/agente/educadf/educadf.pap.js';

const router = express.Router();

const LOCK_TTL_MS = 30 * 60 * 1000; // 30 minutos (fila de sessões + retries) — lock stale é ignorado

// ── Helpers ──────────────────────────────────────────────────────────────────
function getUserId(req) {
  return Number(req?.user?.id ?? req?.user?.usuario_id ?? req?.user?.usuarioId ?? 0);
}

function getEscolaId(req) {
  return Number(req?.user?.escola_id ?? 0);
}

// ── Busca credenciais EDUCADF do usuário logado ───────────────────────────────
async function buscarCredenciais(db, escolaId, usuarioId) {
  let rows;
  try {
    [rows] = await db.query(
      `SELECT id, educadf_login, educadf_senha_enc, educadf_senha_iv, educadf_senha_tag, perfil_id
       FROM agente_credenciais
       WHERE escola_id = ? AND usuario_id = ? AND ativo = 1
       ORDER BY updated_at DESC LIMIT 1`,
      [escolaId, usuarioId]
    );
  } catch {
    // fallback schema antigo (professor_id)
    [rows] = await db.query(
      `SELECT id, educadf_login, educadf_senha_enc, educadf_senha_iv, educadf_senha_tag, perfil_id
       FROM agente_credenciais
       WHERE escola_id = ? AND professor_id = ? AND ativo = 1
       ORDER BY updated_at DESC LIMIT 1`,
      [escolaId, usuarioId]
    );
  }
  const cred = rows?.[0] || null;
  if (!cred) return null;

  // Se o login salvo contiver '@' (e-mail preenchido por engano/autofill do navegador),
  // busca o CPF do professor na tabela usuarios para auto-recuperação e auto-heal da credencial
  if (String(cred.educadf_login || '').includes('@') && usuarioId) {
    try {
      const [[u]] = await db.query('SELECT cpf FROM usuarios WHERE id = ? LIMIT 1', [usuarioId]);
      const cpfLimpo = String(u?.cpf || '').replace(/\D/g, '');
      if (cpfLimpo.length === 11) {
        cred.loginAlternativoCpf = cpfLimpo;
        cred.onCpfFallbackSuccess = async (novoLogin) => {
          try {
            if (cred.id) {
              await db.query(
                'UPDATE agente_credenciais SET educadf_login = ?, updated_at = NOW() WHERE id = ?',
                [novoLogin, cred.id]
              );
            } else {
              await db.query(
                'UPDATE agente_credenciais SET educadf_login = ?, updated_at = NOW() WHERE escola_id = ? AND usuario_id = ? AND ativo = 1',
                [novoLogin, escolaId, usuarioId]
              );
            }
            console.log(`[agente-planos] ✅ AUTO-HEAL: educadf_login do usuario=${usuarioId} corrigido de e-mail para CPF (${novoLogin}).`);
          } catch (e) {
            console.warn('[agente-planos] Falha no auto-heal de educadf_login:', e.message);
          }
        };
      }
    } catch {}
  }

  return cred;
}

// ── Verifica e limpa lock stale ───────────────────────────────────────────────
function lockAtivo(plano) {
  if (!plano.agente_executando_desde) return false;
  const age = Date.now() - new Date(plano.agente_executando_desde).getTime();
  return age < LOCK_TTL_MS;
}

async function setLock(db, planoId) {
  // Limpa o erro da execução anterior: evita que o front exiba um erro "velho" enquanto a nova roda
  await db.query(
    'UPDATE planos_avaliacao SET agente_executando_desde = NOW(), agente_ultimo_erro = NULL WHERE id = ?',
    [planoId]
  ).catch(err => console.warn('[agente-planos] setLock:', err.message));
}

async function clearLock(db, planoId) {
  await db.query(
    'UPDATE planos_avaliacao SET agente_executando_desde = NULL WHERE id = ?',
    [planoId]
  ).catch(err => console.warn('[agente-planos] clearLock:', err.message));
}

// ── Busca nome do professor dono do plano ─────────────────────────────────────
async function buscarNomeProfessor(db, planoId, fallbackUsuarioId, perfil = 'professor') {
  // Se o usuário que está exportando for perfil 'professor', seu nome no EDUCADF
  // SEMPRE é a sua própria identidade (fallbackUsuarioId), pois um professor logado
  // no EDUCADF opera em seu próprio diário e seu nome já vem na lombada.
  if (perfil === 'professor' && fallbackUsuarioId) {
    try {
      const [[u]] = await db.query('SELECT nome FROM usuarios WHERE id = ? LIMIT 1', [fallbackUsuarioId]);
      if (u?.nome) return u.nome;
    } catch {}
  }

  // Se for coordenador/gestor, busca o professor criador do plano
  try {
    const [[prof]] = await db.query(
      `SELECT u.nome FROM usuarios u
       JOIN planos_avaliacao p ON p.usuario_id = u.id
       WHERE p.id = ? LIMIT 1`,
      [planoId]
    );
    if (prof?.nome) return prof.nome;
  } catch {}

  try {
    const [[u]] = await db.query('SELECT nome FROM usuarios WHERE id = ? LIMIT 1', [fallbackUsuarioId]);
    return u?.nome || '';
  } catch {}
  return '';
}

const PERFIL_MAP = { 1: 'professor', 2: 'secretario', 3: 'diretor' };

// ── Funções Auxiliares do Agente ──────────────────────────────────────────────
async function lerConfigAgente(db, escolaId) {
  const chaves = [
    'agente.educadf.escola_nome_busca',
    'agente.educadf.escola_nome_oficial',
    'agente.educadf.calendario_map',
  ];
  const [rows] = await db.query(
    `SELECT chave, valor FROM configuracoes_escola WHERE escola_id = ? AND chave IN (?)`,
    [escolaId, chaves]
  );
  const cfg = Object.fromEntries(rows.map(r => [r.chave, r.valor]));

  let escolaNomeBusca   = (cfg['agente.educadf.escola_nome_busca'] || '').trim();
  let escolaNomeOficial = (cfg['agente.educadf.escola_nome_oficial'] || '').trim();

  if (!escolaNomeBusca && !escolaNomeOficial && escolaId) {
    try {
      const [[esc]] = await db.query('SELECT nome FROM escolas WHERE id = ? LIMIT 1', [escolaId]);
      if (esc?.nome) {
        escolaNomeBusca   = String(esc.nome).trim();
        escolaNomeOficial = String(esc.nome).trim();
      }
    } catch {}
  }

  return {
    escolaNomeBusca,
    escolaNomeOficial,
    calendarioMap: cfg['agente.educadf.calendario_map'] ? JSON.parse(cfg['agente.educadf.calendario_map']) : {
      bimestral: { '1': 3, '2': 5, '3': 8, '4': 10 },
      semestral: { '1': 4, '2': 6, '3': 9, '4': 11 }
    },
  };
}

async function buscarTurmasOficiaisPlano(db, escolaId, nomeTurmaPlano, turnoPlano, turmaIdPlano = null, anoPlano = null) {
  const normTurma = (s) => String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[°ºª]/g, '').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').toUpperCase().trim();

  const alvoNorm = normTurma(nomeTurmaPlano);
  const turnoLow = String(turnoPlano || '').trim().toLowerCase();
  const tIdNum = turmaIdPlano ? Number(turmaIdPlano) : 0;
  const anoNum = anoPlano ? Number(anoPlano) : 0;

  const [todasTurmas] = await db.query(
    `SELECT nome, nome_oficial, regime, turno, ano, id
     FROM turmas
     WHERE escola_id = ?
     ORDER BY (id = ?) DESC,
              (? > 0 AND CAST(ano AS UNSIGNED) = ?) DESC,
              (LOWER(TRIM(COALESCE(turno, ''))) = ?) DESC,
              (TRIM(COALESCE(nome_oficial, '')) <> '') DESC,
              ano DESC, id DESC`,
    [escolaId, tIdNum, anoNum, anoNum, turnoLow]
  );

  const turmasRows = (todasTurmas || []).filter(r => {
    if (tIdNum > 0 && Number(r.id) === tIdNum) return true;
    if (String(r.nome || '').trim() === String(nomeTurmaPlano || '').trim()) return true;
    return alvoNorm && normTurma(r.nome) === alvoNorm;
  });

  const turmasOficiais = [...new Set(
    turmasRows
      .map(r => (r.nome_oficial || '').trim())
      .filter(Boolean)
  )];
  const turmaDb = turmasRows[0] || null;
  return {
    turmasOficiais,
    turmaOficial: turmasOficiais[0] || turmaDb?.nome || nomeTurmaPlano,
    regimeTurma: turmaDb?.regime || 'anual',
  };
}

async function buscarDisciplinaOficialPlano(db, escolaId, nomeDiscPlano, disciplinaIdPlano = null) {
  if (disciplinaIdPlano) {
    const [[byId]] = await db.query(
      `SELECT COALESCE(NULLIF(TRIM(d_ativa.nome_oficial), ''), NULLIF(TRIM(d.nome_oficial), '')) AS nome_oficial
         FROM disciplinas d
         LEFT JOIN disciplinas d_ativa ON d_ativa.id = d.mesclada_em
        WHERE d.id = ? AND d.escola_id = ?
        LIMIT 1`,
      [Number(disciplinaIdPlano), escolaId]
    );
    if (byId?.nome_oficial) return String(byId.nome_oficial).trim();
  }
  const [[discDb]] = await db.query(
    `SELECT COALESCE(NULLIF(TRIM(d_ativa.nome_oficial), ''), NULLIF(TRIM(d.nome_oficial), '')) AS nome_oficial
       FROM disciplinas d
       LEFT JOIN disciplinas d_ativa ON d_ativa.id = d.mesclada_em
      WHERE TRIM(d.nome) = TRIM(?) AND d.escola_id = ?
      ORDER BY (d.mesclada_em IS NULL) DESC, (TRIM(COALESCE(d.nome_oficial, '')) <> '') DESC, d.id DESC
      LIMIT 1`,
    [nomeDiscPlano, escolaId]
  );
  return discDb?.nome_oficial || null;
}

function toIsoDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const dt = new Date(s);
  if (!isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return null;
}

function calcularDataMediaIso(dataInicioIso, dataFimIso) {
  if (!dataInicioIso || !dataFimIso) return null;
  const t1 = new Date(`${dataInicioIso}T12:00:00Z`).getTime();
  const t2 = new Date(`${dataFimIso}T12:00:00Z`).getTime();
  if (isNaN(t1) || isNaN(t2) || t2 < t1) return dataInicioIso;
  const mid = new Date(Math.round((t1 + t2) / 2));
  return mid.toISOString().slice(0, 10);
}

/**
 * Lê os períodos de Bimestres (1..4) e Semestres (1..2) definidos pelo Diretor
 * no módulo Direção > Governança (tabela governanca_ano_letivo_periodos).
 */
async function lerPeriodosGovernanca(db, escolaId, anoLetivo, bimestreStr) {
  const ano = Number(anoLetivo) || new Date().getFullYear();
  const bimNum = parseInt(String(bimestreStr || '').replace(/\D/g, ''), 10) || 0;
  const fallbackSemestre = bimNum >= 3 ? 2 : 1;

  try {
    const [rows] = await db.query(
      `SELECT tipo, numero, data_inicio, data_fim
       FROM governanca_ano_letivo_periodos
       WHERE escola_id = ? AND ano_letivo = ?
       ORDER BY tipo ASC, numero ASC`,
      [escolaId, ano]
    );

    const bimestres = [];
    const semestres = [];
    for (const r of rows || []) {
      const dataInicio = toIsoDateOnly(r.data_inicio);
      const dataFim = toIsoDateOnly(r.data_fim);
      if (!dataInicio || !dataFim) continue;
      const item = {
        tipo: r.tipo,
        numero: Number(r.numero),
        dataInicio,
        dataFim,
        dataMedia: calcularDataMediaIso(dataInicio, dataFim),
      };
      if (r.tipo === 'bimestre') bimestres.push(item);
      else if (r.tipo === 'semestre') semestres.push(item);
    }

    const periodoBimestre = bimestres.find(b => b.numero === bimNum) || null;

    // Determina a qual semestre o bimestre pertence pelas datas da Governança (maior interseção de dias)
    let semestreNumero = fallbackSemestre;
    if (periodoBimestre && semestres.length > 0) {
      const bIni = new Date(`${periodoBimestre.dataInicio}T00:00:00Z`).getTime();
      const bFim = new Date(`${periodoBimestre.dataFim}T00:00:00Z`).getTime();
      let melhorOverlap = -1;
      for (const s of semestres) {
        const sIni = new Date(`${s.dataInicio}T00:00:00Z`).getTime();
        const sFim = new Date(`${s.dataFim}T00:00:00Z`).getTime();
        const iniMax = Math.max(bIni, sIni);
        const fimMin = Math.min(bFim, sFim);
        const overlap = fimMin >= iniMax ? (fimMin - iniMax) : -1;
        if (overlap > melhorOverlap) {
          melhorOverlap = overlap;
          semestreNumero = s.numero;
        }
      }
    }

    const periodoSemestre = semestres.find(s => s.numero === semestreNumero) || null;

    return {
      anoLetivo: ano,
      bimestreNumero: bimNum,
      semestreNumero,
      periodoBimestre,
      periodoSemestre,
      bimestres,
      semestres,
    };
  } catch (err) {
    console.warn(`[agente-planos] Falha ao consultar governanca_ano_letivo_periodos: ${err.message}`);
    return {
      anoLetivo: ano,
      bimestreNumero: bimNum,
      semestreNumero: fallbackSemestre,
      periodoBimestre: null,
      periodoSemestre: null,
      bimestres: [],
      semestres: [],
    };
  }
}

const MAX_TENTATIVAS_PORTAL = 3;
const DELAY_RETRY_PORTAL_MS = [15_000, 30_000, 60_000];
const CODIGOS_RETRY = ['PORTAL_INDISPONIVEL', 'PORTAL_TIMEOUT', 'TIMEOUT_LOGIN', 'LOGIN_TIMEOUT'];
const RE_MSG_RETRY = /net::ERR_|ERR_CONNECTION|ECONNRESET|ETIMEDOUT|Timeout \d+ms exceeded|portal pode estar lento|indispon[ií]vel|congestionad/i;

const CODIGOS_NAO_RETENTAR = [
  'INVALID_CREDENTIALS',
  'COMPONENTE_NAO_ENCONTRADO',
  'DIARIO_COMPONENTE_DIVERGENTE',
  'DIARIO_COMPONENTE_NAO_CONFIRMADO',
  'PROFESSOR_NAO_VINCULADO',
  'DIARIO_FECHADO',
  'ESTRUTURA_DIARIO',
  'CONFIG_ESCOLA_AUSENTE',
];

function deveRetentar(resultado) {
  if (!resultado || resultado.ok) return false;
  if (CODIGOS_NAO_RETENTAR.includes(resultado.errorCode)) return false;
  return CODIGOS_RETRY.includes(resultado.errorCode) || RE_MSG_RETRY.test(String(resultado.message || ''));
}

async function executarComRetry(db, planoId, msgPrefix, fn) {
  for (let tentativa = 1; tentativa <= MAX_TENTATIVAS_PORTAL; tentativa++) {
    let resultado;
    try {
      resultado = await fn();
    } catch (err) {
      resultado = { ok: false, message: err.message, errorCode: err.errorCode };
    }
    if (!deveRetentar(resultado)) {
      return resultado;
    }
    if (tentativa < MAX_TENTATIVAS_PORTAL) {
      const delay = DELAY_RETRY_PORTAL_MS[tentativa - 1];
      console.log(`[agente-planos] ${msgPrefix} Portal instável (tentativa ${tentativa}/${MAX_TENTATIVAS_PORTAL}). Aguardando ${delay/1000}s...`);
      await db.query(
        `UPDATE planos_avaliacao SET agente_ultimo_erro = ? WHERE id = ?`,
        [`Portal instável. Tentativa ${tentativa}/${MAX_TENTATIVAS_PORTAL}. Retentando em ${delay/1000}s.`, planoId]
      ).catch(() => {});
      await new Promise(r => setTimeout(r, delay));
    } else {
      return resultado;
    }
  }
}

// ============================================================================
// POST /api/agente-planos/:id/exportar-estrutura
// ============================================================================
router.post('/:id/exportar-estrutura', async (req, res) => {
  const db        = req.db;            // pool ref — válido após res.json()
  const planoId   = Number(req.params.id);
  const escolaId  = getEscolaId(req);
  const usuarioId = getUserId(req);

  try {
    if (!planoId || !escolaId || !usuarioId)
      return res.status(400).json({ ok: false, error: 'Parâmetros inválidos.' });

    // ── 1. Busca plano ───────────────────────────────────────────────────────
    const [[plano]] = await db.query(
      'SELECT * FROM planos_avaliacao WHERE id = ? AND escola_id = ?',
      [planoId, escolaId]
    );
    if (!plano) return res.status(404).json({ ok: false, error: 'Plano não encontrado.' });

    if (plano.status !== 'APROVADO' && plano.status !== 'ENVIADO') {
      return res.status(400).json({
        ok: false,
        error: `Apenas planos APROVADOS ou ENVIADOS podem ser exportados. Status: ${plano.status}`,
      });
    }

    // ── 2. Lock de concorrência ──────────────────────────────────────────────
    if (lockAtivo(plano)) {
      return res.status(423).json({
        ok: false,
        codigo: 'EM_EXECUCAO',
        error: 'Este plano já está sendo exportado. Aguarde a conclusão.',
        executando_desde: plano.agente_executando_desde,
      });
    }

    // ── 3. Busca itens ────────────────────────────────────────────────────────────────────────
    const [itens] = await db.query(
      'SELECT * FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC', [planoId]
    );
    if (!itens || itens.length === 0) {
      return res.status(422).json({
        ok: false,
        error: 'Este plano não possui itens de avaliação cadastrados.',
      });
    }

    // Fallback de data por bimestre: prioriza a data média do período configurado na Governança,
    // ou dia 15 do mês de referência (1º Bim → 15/mar, 2º Bim → 15/mai, 3º Bim → 15/ago, 4º Bim → 15/nov)
    const bimN = String(plano.bimestre || '').replace(/\D/g, '');
    const anoPlano = plano.ano || new Date().getFullYear();
    const governanca = await lerPeriodosGovernanca(db, escolaId, anoPlano, plano.bimestre);
    const BIM_MONTH_MAP = { '1': '03', '2': '05', '3': '08', '4': '11' };
    const mesFallback = BIM_MONTH_MAP[bimN] || '03';
    const dataFallback = governanca.periodoBimestre?.dataMedia || `${anoPlano}-${mesFallback}-15`;

    // ── 3.5. Buscar Gabarito para Fallback Secundário ─────────────────────────────────────────
    // Caso algum item fixo_direcao (Prova Bimestral) não tenha data_inicio no banco,
    // tentamos encontrar a data_aplicacao no gabarito_avaliacoes correspondente à disciplina.
    let dataGabaritoSecundario = null;
    try {
      const [gabs] = await db.query(
        `SELECT data_aplicacao, disciplinas_config 
         FROM gabarito_avaliacoes 
         WHERE escola_id = ? 
           AND bimestre LIKE ? 
           AND data_aplicacao IS NOT NULL
         ORDER BY criado_em DESC`,
        [escolaId, `%${bimN}%`]
      );
      // Procurar o gabarito que contém a disciplina deste plano
      for (const gab of gabs) {
        if (gab.disciplinas_config) {
          const dConfig = typeof gab.disciplinas_config === 'string' ? JSON.parse(gab.disciplinas_config) : gab.disciplinas_config;
          if (Array.isArray(dConfig)) {
            const ids = dConfig.map(d => d.disciplina_id).filter(Boolean);
            if (ids.length > 0) {
               const [rows] = await db.query('SELECT nome FROM disciplinas WHERE id IN (?)', [ids]);
               const nomesDisc = rows.map(r => r.nome.toUpperCase());
               if (nomesDisc.includes(String(plano.disciplina || '').toUpperCase())) {
                 dataGabaritoSecundario = gab.data_aplicacao;
                 break;
               }
            }
          }
        }
      }
    } catch (e) {
      console.warn(`[agente-planos] Falha ao buscar fallback secundário no gabarito: ${e.message}`);
    }

    // Monta array de itens com data resolvida (data_inicio do banco ou fallback por bimestre)
    // E deduplica por nome da atividade para garantir que sub-divisões do PAP não criem colunas duplicadas
    const itensComDataMap = new Map();
    itens.forEach((item, index) => {
      // CRÍTICO: o nomeAtividade aqui é a CHAVE de deduplicação, e é o nome que será
      // enviado ao Playwright da Etapa 1 para criar a coluna no EDUCADF.
      // A Etapa 2 deve usar o mesmo fallback para encontrar a coluna pelo nome.
      let nomeBase = (item.atividade || '').trim();
      if (!nomeBase) {
        nomeBase = item.tipo_avaliacao ? `${item.tipo_avaliacao} (${index + 1})` : `Avaliação ${index + 1}`;
      }
      let nomeAtividade = nomeBase;
      let sufixo = 2;
      while (itensComDataMap.has(nomeAtividade)) {
        nomeAtividade = `${nomeBase} ${sufixo++}`;
      }

      let dataResolvida = item.data_inicio;
      
      if (!dataResolvida) {
        if (item.fixo_direcao && dataGabaritoSecundario) {
           dataResolvida = dataGabaritoSecundario;
           console.log(`[agente-planos] item "${nomeAtividade}": data_inicio null   fallback secundário gabarito: ${dataResolvida}`);
        } else {
           dataResolvida = dataFallback;
           console.log(`[agente-planos] item "${nomeAtividade}": data_inicio null   fallback genérico: ${dataResolvida}`);
        }
      }

      itensComDataMap.set(nomeAtividade, {
        atividade:      nomeAtividade,
        tipo_avaliacao: item.tipo_avaliacao,
        data_inicio:    dataResolvida,
        data:           dataResolvida,
        descricao:      item.descricao,
        nota_total:     item.nota_total,
        fixo_direcao:   !!item.fixo_direcao,
      });
    });
    const itensComData = Array.from(itensComDataMap.values());

    // ── 4. Credenciais ───────────────────────────────────────────────────────
    const cred = await buscarCredenciais(db, escolaId, usuarioId);
    if (!cred) {
      return res.status(422).json({
        ok: false, error: 'Credenciais EDUCADF não configuradas.', codigo: 'SEM_CREDENCIAIS',
      });
    }
    let senhaPlain;
    try {
      senhaPlain = decrypt(cred.educadf_senha_enc, cred.educadf_senha_iv, cred.educadf_senha_tag);
    } catch {
      return res.status(422).json({
        ok: false, error: 'Credenciais desatualizadas. Salve novamente.', codigo: 'CREDENCIAIS_CORROMPIDAS',
      });
    }

    const perfil        = PERFIL_MAP[cred.perfil_id] || 'professor';
    const professorNome = await buscarNomeProfessor(db, planoId, usuarioId, perfil);

    // Busca nomes oficiais da turma e disciplina priorizando chaves relacionais imutáveis (turma_id / disciplina_id)
    const { turmasOficiais, turmaOficial, regimeTurma } = await buscarTurmasOficiaisPlano(
      db, escolaId, plano.turmas, plano.turno, plano.turma_id, plano.ano
    );
    const disciplinaOficial = await buscarDisciplinaOficialPlano(
      db, escolaId, plano.disciplina, plano.disciplina_id
    );

    const configAgente = await lerConfigAgente(db, escolaId);

    const dadosPlano = {
      turmas:            plano.turmas,
      turno:             plano.turno,
      turmaOficial:      turmaOficial,
      turmasOficiais:    turmasOficiais,
      disciplina:        plano.disciplina,
      disciplinaOficial: disciplinaOficial,
      bimestre:          plano.bimestre,
      ano:               plano.ano,
      professorNome,
      itens:             itensComData,
      escola:            { nomeBusca: configAgente.escolaNomeBusca, nomeOficial: configAgente.escolaNomeOficial },
      calendarioMap:     configAgente.calendarioMap,
      regimeTurma:       regimeTurma,
      governanca:        governanca,
    };

    // ── 5. SET lock + resposta imediata 202 ──────────────────────────────────
    await setLock(db, planoId);
    res.status(202).json({ ok: true, status: 'running', message: 'Exportação iniciada.' });

    // ── 6. Playwright em background ──────────────────────────────────────────
    (async () => {
      let resultado;
      try {
        console.log(`[agente-planos] ▶ Estrutura plano=${planoId} | ${plano.turmas} | ${plano.bimestre}`);
        resultado = await executarComRetry(db, planoId, 'Estrutura', async () => {
          return await EducaDFBrowser.withSession(
            async (session) => exportarPAPEducaDF(
              session,
              {
                login: cred.educadf_login,
                senha: senhaPlain,
                perfil,
                loginAlternativoCpf: cred.loginAlternativoCpf || null,
                onCpfFallbackSuccess: cred.onCpfFallbackSuccess || null,
              },
              dadosPlano
            ),
            { escolaId, professorId: usuarioId, headless: true }
          );
        });

        const totalEsperado = dadosPlano.itens.length;
        const totalConfirmado = (resultado.totalCriados || 0) + (resultado.totalJaExistia || 0);
        const migracaoCompleta = resultado.ok && (totalConfirmado === totalEsperado);

        if (migracaoCompleta) {
          // UPDATE primário: sempre funciona (colunas garantidas)
          await db.query(
            `UPDATE planos_avaliacao
                SET agente_exportado_em    = NOW(),
                    agente_executando_desde = NULL,
                    agente_ultimo_erro      = NULL
              WHERE id = ?`,
            [planoId]
          ).catch(e => console.warn('[agente-planos] UPDATE estrutura (base):', e.message));

          db.query(
            `UPDATE planos_avaliacao SET agente_exportado_resultado = 'CRIADO' WHERE id = ?`,
            [planoId]
          ).catch(() => {});

          console.log(`[agente-planos] ✅ Estrutura plano=${planoId} (Completa: ${totalConfirmado}/${totalEsperado})`);
        } else {
          let erroMsg = (resultado.message || 'Erro desconhecido no agente').substring(0, 500);
          if (resultado.ok && totalConfirmado < totalEsperado) {
             erroMsg = `Migração parcial: ${totalConfirmado}/${totalEsperado} procedimento(s) confirmado(s) no EDUCADF.`;
          }
          // Grava mensagem de erro para exibição ao usuário
          await db.query(
            `UPDATE planos_avaliacao SET agente_executando_desde = NULL, agente_ultimo_erro = ? WHERE id = ?`,
            [erroMsg, planoId]
          ).catch(async () => { await clearLock(db, planoId); });
          console.warn(`[agente-planos] ❌ Estrutura plano=${planoId}: ${erroMsg}`);
        }

        // Auditoria
        db.query(
          `INSERT INTO agente_audit_log (execucao_id, acao, detalhe, screenshot_path, duracao_ms)
           VALUES (0, 'EXPORTAR_PAP', ?, ?, ?)`,
          [JSON.stringify({ plano_id: planoId, ok: resultado.ok }), resultado.screenshotPath || null, resultado.durationMs || 0]
        ).catch(() => {});

      } catch (err) {
        console.error(`[agente-planos] ERRO Playwright estrutura plano=${planoId}:`, err.message);
        await clearLock(db, planoId);
      }
    })();

  } catch (err) {
    console.error(`[agente-planos] ERRO exportar-estrutura plano=${planoId}:`, err.message);
    return res.status(500).json({ ok: false, error: `Erro interno: ${err.message}` });
  }
});

// ============================================================================
// POST /api/agente-planos/:id/exportar-notas
// ============================================================================
router.post('/:id/exportar-notas', async (req, res) => {
  const db        = req.db;
  const planoId   = Number(req.params.id);
  const escolaId  = getEscolaId(req);
  const usuarioId = getUserId(req);

  try {
    if (!planoId || !escolaId || !usuarioId)
      return res.status(400).json({ ok: false, error: 'Parâmetros inválidos.' });

    // ── 1. Busca plano ───────────────────────────────────────────────────────
    const [[plano]] = await db.query(
      'SELECT * FROM planos_avaliacao WHERE id = ? AND escola_id = ?',
      [planoId, escolaId]
    );
    if (!plano) return res.status(404).json({ ok: false, error: 'Plano não encontrado.' });

    if (plano.status !== 'APROVADO' && plano.status !== 'ENVIADO') {
      return res.status(400).json({
        ok: false,
        error: `Apenas planos APROVADOS ou ENVIADOS podem ter notas exportadas. Status: ${plano.status}`,
      });
    }

    if (!plano.agente_exportado_em) {
      return res.status(422).json({
        ok: false,
        error: 'A estrutura ainda não foi exportada (Etapa 1). Execute a Etapa 1 primeiro.',
      });
    }

    // ── 2. Lock de concorrência ──────────────────────────────────────────────
    if (lockAtivo(plano)) {
      return res.status(423).json({
        ok: false,
        codigo: 'EM_EXECUCAO',
        error: 'As notas deste plano já estão sendo exportadas. Aguarde.',
        executando_desde: plano.agente_executando_desde,
      });
    }

    // ── 3. Busca itens do plano ──────────────────────────────────────────────
    const [itens] = await db.query(
      'SELECT * FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC', [planoId]
    );
    if (!itens || !itens.length) {
      return res.status(422).json({
        ok: false, error: 'Plano não possui itens de avaliação.',
      });
    }

    // ── 4. Busca alunos com notas (agrega sub-colunas via SUM por atividade) ──
    let notasRaw = [];
    try {
      const turnoFiltro = String(plano.turno || '').trim();
      const [rows] = await db.query(`
        SELECT
          nd.item_idx,
          nd.oportunidade_idx,
          a.codigo        AS re,
          a.estudante     AS nome,
          a.nome_registro AS nome_registro,
          nd.nota,
          nd.cor
        FROM notas_diario nd
        JOIN alunos a ON a.id = nd.aluno_id
        LEFT JOIN turmas t_nd ON t_nd.id = nd.turma_id
        WHERE nd.plano_id = ?
          AND nd.nota IS NOT NULL
          AND (a.status = 'ativo' OR a.status IS NULL)
          AND (
            ? = ''
            OR t_nd.id IS NULL
            OR LOWER(TRIM(CONVERT(COALESCE(t_nd.turno, '') USING utf8mb4))) COLLATE utf8mb4_unicode_ci
               = LOWER(TRIM(CONVERT(? USING utf8mb4))) COLLATE utf8mb4_unicode_ci
          )
      `, [planoId, turnoFiltro, turnoFiltro]);
      notasRaw = rows || [];
    } catch (e) {
      console.warn('[agente-planos] Erro ao buscar notas_diario:', e.message);
    }

    // Agrupa e soma as notas por "Atividade" (o nome da coluna consolidada no EDUCADF)
    const notasPorAtividade = {}; // { 'Caderno': { '1234': {re, nome, nota} } }

    const notasMap = {};
    for (const r of notasRaw) {
      const alunoKey = String(r.re || r.nome);
      if (!notasMap[alunoKey]) {
        notasMap[alunoKey] = {
          re: String(r.re || ''),
          nome: String(r.nome || ''),
          nome_registro: String(r.nome_registro || ''),
          itens: {}
        };
      }
      if (!notasMap[alunoKey].itens[r.item_idx]) {
        notasMap[alunoKey].itens[r.item_idx] = {};
      }
      notasMap[alunoKey].itens[r.item_idx][r.oportunidade_idx] = {
        nota: Number(r.nota),
        cor: r.cor
      };
    }

    for (const [alunoKey, alunoData] of Object.entries(notasMap)) {
      itens.forEach((itemDef, itemIdx) => {
        const itemNotas = alunoData.itens[itemIdx];
        if (!itemNotas) return;

        const atividadeNome = (itemDef.atividade || itemDef.tipo_avaliacao || 'Avaliação Bimestral').trim();
        if (!notasPorAtividade[atividadeNome]) {
          notasPorAtividade[atividadeNome] = {};
        }

        const freq = Number(itemDef.oportunidades) || 1;
        let totalItem = 0;

        for (let opIdx = 0; opIdx < freq; opIdx++) {
          const entryOrig = itemNotas[opIdx];
          const isAusente = entryOrig?.cor === "ausente";
          const numOrig = (!isAusente && entryOrig && !isNaN(entryOrig.nota)) ? entryOrig.nota : null;

          const rcOpIdx = freq > 1 ? 100 + opIdx : 1;
          const entryRC = itemNotas[rcOpIdx] || (freq === 1 ? itemNotas[100] : null);
          const numRC = (entryRC && !isNaN(entryRC.nota)) ? entryRC.nota : null;

          const rcpOpIdx = freq > 1 ? 200 + opIdx : 2;
          const entryRCp = itemNotas[rcpOpIdx] || (freq === 1 ? itemNotas[200] : null);
          const numRCp = (entryRCp && !isNaN(entryRCp.nota)) ? entryRCp.nota : null;

          if (isAusente) {
            if (numRCp !== null) totalItem += numRCp;
            continue;
          }

          const candidatos = [numOrig, numRC, numRCp].filter(n => n !== null);
          if (candidatos.length > 0) {
            totalItem += Math.max(...candidatos);
          }
        }

        if (!notasPorAtividade[atividadeNome][alunoKey]) {
          notasPorAtividade[atividadeNome][alunoKey] = {
            re: alunoData.re,
            nome: alunoData.nome,
            nota: 0
          };
        }
        notasPorAtividade[atividadeNome][alunoKey].nota += totalItem;
      });
    }

    const colunas = Object.keys(notasPorAtividade).map(nomeColuna => {
       const alunosMap = notasPorAtividade[nomeColuna];
       const alunosArray = Object.values(alunosMap).map(a => ({
          re: a.re,
          nome: a.nome,
          nota: Number(a.nota.toFixed(1))
       })).sort((a, b) => a.nome.localeCompare(b.nome));
       return {
          nomeColuna,
          alunos: alunosArray
       };
    });

    if (colunas.length === 0 || colunas.every(c => c.alunos.length === 0)) {
      return res.status(422).json({
        ok: false,
        error: 'Nenhuma nota encontrada para este plano. Verifique se as notas foram lançadas.',
      });
    }

    // ── 5. Credenciais ───────────────────────────────────────────────────────
    const cred = await buscarCredenciais(db, escolaId, usuarioId);
    if (!cred) {
      return res.status(422).json({
        ok: false, error: 'Credenciais EDUCADF não configuradas.', codigo: 'SEM_CREDENCIAIS',
      });
    }
    let senhaPlain;
    try {
      senhaPlain = decrypt(cred.educadf_senha_enc, cred.educadf_senha_iv, cred.educadf_senha_tag);
    } catch {
      return res.status(422).json({
        ok: false, error: 'Credenciais desatualizadas. Salve novamente.', codigo: 'CREDENCIAIS_CORROMPIDAS',
      });
    }

    const perfil        = PERFIL_MAP[cred.perfil_id] || 'professor';
    const professorNome = await buscarNomeProfessor(db, planoId, usuarioId, perfil);

    // Busca nomes oficiais da turma e disciplina priorizando chaves relacionais imutáveis (turma_id / disciplina_id)
    const { turmasOficiais, turmaOficial, regimeTurma } = await buscarTurmasOficiaisPlano(
      db, escolaId, plano.turmas, plano.turno, plano.turma_id, plano.ano
    );
    const disciplinaOficial = await buscarDisciplinaOficialPlano(
      db, escolaId, plano.disciplina, plano.disciplina_id
    );

    const configAgente = await lerConfigAgente(db, escolaId);
    const governanca = await lerPeriodosGovernanca(db, escolaId, plano.ano || new Date().getFullYear(), plano.bimestre);

    const dadosPlano = {
      turmas:            plano.turmas,
      turno:             plano.turno,
      turmaOficial:      turmaOficial,
      turmasOficiais:    turmasOficiais,
      disciplina:        plano.disciplina,
      disciplinaOficial: disciplinaOficial,
      bimestre:          plano.bimestre,
      ano:               plano.ano,
      professorNome,
      colunas:           colunas,
      escola:            { nomeBusca: configAgente.escolaNomeBusca, nomeOficial: configAgente.escolaNomeOficial },
      calendarioMap:     configAgente.calendarioMap,
      regimeTurma:       regimeTurma,
      governanca:        governanca,
    };

    // ── 6. SET lock + resposta imediata 202 ──────────────────────────────────
    await setLock(db, planoId);
    res.status(202).json({ ok: true, status: 'running', message: 'Exportação de notas iniciada.' });

    // ── 7. Playwright em background ──────────────────────────────────────────
    (async () => {
      let resultado;
      try {
        console.log(`[agente-planos] ▶ Notas plano=${planoId} | ${plano.turmas} | ${colunas.length} colunas mapeadas`);
        resultado = await executarComRetry(db, planoId, 'Notas', async () => {
          return await EducaDFBrowser.withSession(
            async (session) => exportarNotasEducaDF(
              session,
              {
                login: cred.educadf_login,
                senha: senhaPlain,
                perfil,
                loginAlternativoCpf: cred.loginAlternativoCpf || null,
                onCpfFallbackSuccess: cred.onCpfFallbackSuccess || null,
              },
              dadosPlano
            ),
            { escolaId, professorId: usuarioId, headless: true }
          );
        });

        if (resultado.ok) {
          // UPDATE primário: sempre funciona
          await db.query(
            `UPDATE planos_avaliacao
                SET agente_notas_exportadas_em = NOW(),
                    agente_executando_desde      = NULL,
                    agente_ultimo_erro           = NULL
              WHERE id = ?`,
            [planoId]
          ).catch(e => console.warn('[agente-planos] UPDATE notas (base):', e.message));

          // UPDATE secundário: tenta gravar JSON de resultado
          const statsJson = JSON.stringify({
            totalPreenchidos:     resultado.totalPreenchidos,
            totalErros:           resultado.totalErros,
            alunosNaoEncontrados: resultado.alunosNaoEncontrados || [],
            alunosDesabilitados:  resultado.alunosDesabilitados  || [],
          });
          db.query(
            `UPDATE planos_avaliacao SET agente_notas_resultado_json = ? WHERE id = ?`,
            [statsJson, planoId]
          ).catch(() => {/* coluna agente_notas_resultado_json pode não existir ainda */});

          console.log(`[agente-planos] ✅ Notas plano=${planoId} (${resultado.totalPreenchidos} alunos, ${resultado.totalErros} erros)`);
        } else {
          const erroMsg = (resultado.message || 'Erro desconhecido no agente').substring(0, 500);
          await db.query(
            `UPDATE planos_avaliacao SET agente_executando_desde = NULL, agente_ultimo_erro = ? WHERE id = ?`,
            [erroMsg, planoId]
          ).catch(async () => { await clearLock(db, planoId); });
          console.warn(`[agente-planos] ❌ Notas plano=${planoId}: ${erroMsg}`);
        }

      } catch (err) {
        console.error(`[agente-planos] ERRO Playwright notas plano=${planoId}:`, err.message);
        await clearLock(db, planoId);
      }
    })();

  } catch (err) {
    console.error(`[agente-planos] ERRO exportar-notas plano=${planoId}:`, err.message);
    return res.status(500).json({ ok: false, error: `Erro interno: ${err.message}` });
  }
});

export default router;
