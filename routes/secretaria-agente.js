// apps/educa-backend/routes/secretaria-agente.js
// ============================================================================
// ROTAS REST — MÓDULO AGENTE AUTÔNOMO DA SECRETARIA (SEEDF PDF Parser)
// ============================================================================

import { Router } from "express";
import multer from "multer";
import pool from "../db.js";
import {
  resolverDisciplina,
  reconciliarNotasComModulacao,
  sincronizarDiarioParaBoletim,
} from "../utils/disciplinasHelper.js";
import { mapearBloqueiosDisciplinasTurma } from "../utils/diarioBloqueioHelper.js";
import {
  extrairPaginasPdf,
  segmentarAlunos,
  extrairTabelaAluno,
} from "../utils/boletimEducadfParser.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // até 50 MB por PDF em lote
});

function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

/**
 * Helper to ensure req.user exists and has a school ID
 */
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ ok: false, message: "Acesso negado: escola não definida." });
  }
  next();
}

/**
 * Consolida múltiplas ocorrências da mesma disciplina (`discId`) dentro do boletim
 * de um mesmo estudante (comum no Ensino Médio Semestral/Remanejado do EDUCADF, onde
 * o PDF traz 1 linha com 1º/2º Bim, outra com 3º/4º Bim e/ou sub-tabela de Itinerário vazia).
 */
function consolidarCelulaBimestre(ocorrencias, bimNum) {
  let notaEscolhida = null;
  let notaRawEscolhida = null;
  let secaoNota = Infinity;
  let maxFaltas = null;

  for (const oc of ocorrencias) {
    const cel = oc.cel;
    if (!cel) continue;

    if (cel.faltas !== null && cel.faltas !== undefined) {
      if (maxFaltas === null || cel.faltas > maxFaltas) {
        maxFaltas = cel.faltas;
      }
    }

    if (cel.nota !== null && cel.nota !== undefined) {
      if (notaEscolhida === null) {
        notaEscolhida = cel.nota;
        notaRawEscolhida = cel.notaRaw;
        secaoNota = oc.secao;
      } else if (notaEscolhida === 0 && cel.nota > 0 && oc.secao <= secaoNota) {
        // Prioriza nota real (> 0) sobre eventual linha espelho zerada
        notaEscolhida = cel.nota;
        notaRawEscolhida = cel.notaRaw;
        secaoNota = oc.secao;
      }
    }
  }

  return {
    nota: notaEscolhida,
    notaRaw: notaRawEscolhida,
    faltas: maxFaltas,
  };
}

/**
 * Persiste (ou remove) a célula do bimestre selecionado de UMA disciplina de UM aluno,
 * utilizando `existente` pré-carregado em memória para evitar queries desnecessárias em células vazias.
 */
async function gravarCelula(
  conn,
  {
    escola_id,
    alunoId,
    ano,
    bim,
    discId,
    cel,
    existente,
    faltasActive,
    notaNullable,
    preservarSeVazio,
  }
) {
  const temNota = cel.nota !== null;
  const temFaltas = cel.faltas !== null;

  if (!temNota) {
    if (preservarSeVazio) {
      return { acao: "preservado" };
    }

    // Faltas sem nota (somente quando a coluna `nota` aceita NULL e há faltas > 0 ou registradas)
    if (notaNullable && faltasActive && temFaltas && (cel.faltas > 0 || existente)) {
      const [r] = await conn.query(
        `INSERT INTO notas (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, faltas, data_lancamento)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NOW())
         ON DUPLICATE KEY UPDATE nota = NULL, faltas = VALUES(faltas), data_lancamento = NOW()`,
        [escola_id, alunoId, ano, bim, discId, cel.faltas]
      );
      return { acao: !existente && r.affectedRows === 1 ? "inserido" : "atualizado", semNota: true, faltas: cel.faltas };
    }

    // Se já não existia registro no banco para este aluno/disciplina/bimestre, zero round-trip SQL!
    if (!existente) {
      return { acao: "vazio" };
    }

    let afetadas = 0;
    if (!faltasActive && notaNullable && existente.faltas !== null && Number(existente.faltas) > 0) {
      if (existente.nota !== null) {
        const [u] = await conn.query(
          `UPDATE notas SET nota = NULL
            WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ? AND disciplina_id = ?`,
          [escola_id, alunoId, ano, bim, discId]
        );
        afetadas += u.affectedRows || 0;
      }
    } else {
      const [d] = await conn.query(
        `DELETE FROM notas
          WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ? AND disciplina_id = ?`,
        [escola_id, alunoId, ano, bim, discId]
      );
      afetadas += d.affectedRows || 0;
    }
    return { acao: afetadas > 0 ? "removido" : "vazio" };
  }

  const faltasVal = faltasActive ? (temFaltas ? cel.faltas : 0) : 0;
  const sql = faltasActive
    ? `INSERT INTO notas (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, faltas, data_lancamento)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE nota = VALUES(nota), faltas = VALUES(faltas), data_lancamento = NOW()`
    : `INSERT INTO notas (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, faltas, data_lancamento)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE nota = VALUES(nota), data_lancamento = NOW()`;
  await conn.query(sql, [escola_id, alunoId, ano, bim, discId, cel.nota, faltasVal]);
  return { acao: existente ? "atualizado" : "inserido", faltas: faltasVal };
}

/**
 * POST /api/secretaria/agente/importar-boletim
 * Ingestão real e análise de múltiplos PDFs de boletins padrão SEEDF (Fundamental e Médio).
 */
router.post("/importar-boletim", verificarEscola, upload.array("files"), async (req, res) => {
  const { escola_id } = req.user;
  const { bimestre, lancarFaltas, ano } = req.body || {};

  const bimNum = parseInt(bimestre || "1", 10);
  const anoNum = parseInt(ano || String(anoLetivoPadrao()), 10);
  const faltasActive = lancarFaltas === "true" || lancarFaltas === true;

  const logs = [];
  logs.push("🤖 [Agente] Inicializando pipeline autônomo...");
  logs.push(
    `⚙️ [Agente] Parâmetros: Ano=${anoNum} | Bimestre=${bimNum}º | Lançar Faltas=${faltasActive ? "SIM" : "NÃO"}`
  );

  if (![1, 2, 3, 4].includes(bimNum)) {
    logs.push(`❌ [Agente] Bimestre inválido: ${bimestre}.`);
    return res.status(400).json({ ok: false, logs, message: "Bimestre inválido." });
  }

  if (!req.files || req.files.length === 0) {
    logs.push("❌ [Agente] Erro: Nenhum arquivo PDF foi enviado.");
    return res.status(400).json({ ok: false, logs, message: "Nenhum arquivo enviado." });
  }

  // 1. Carregar mapeamento de disciplinas da escola em memória
  let disciplinasEscola = [];
  try {
    const [rows] = await pool.query(
      "SELECT id, nome, nome_oficial, abreviatura FROM disciplinas WHERE escola_id = ?",
      [escola_id]
    );
    disciplinasEscola = rows;
    logs.push(`🔗 [Agente] Carregadas ${disciplinasEscola.length} disciplina(s) cadastradas para a escola.`);
  } catch (err) {
    console.error("Erro ao carregar disciplinas:", err);
    logs.push("❌ [Agente] Erro ao buscar correspondência de disciplinas no banco.");
    return res.status(500).json({ ok: false, logs, message: "Erro de banco de dados." });
  }

  let totalInseridos = 0;
  let totalAtualizados = 0;
  let totalRemovidos = 0;
  let totalNaoImportados = 0;
  let totalIgnoradosInativos = 0;
  let totalFalhas = 0;
  let totalAlunos = 0;

  const conn = await pool.getConnection();

  // Caches por turma para eliminar N+1 queries
  const turmaDisciplinasMap = new Map();
  const turmaBloqueiosMap = new Map();
  const turmasAfetadas = new Set();

  try {
    let notaNullable = false;
    try {
      const [colRows] = await conn.query(
        `SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notas' AND COLUMN_NAME = 'nota' LIMIT 1`
      );
      notaNullable = colRows?.[0]?.n === "YES";
    } catch {
      /* assume NOT NULL */
    }

    for (const file of req.files) {
      logs.push(
        `📂 [Agente] Lendo e mapeando arquivo: ${file.originalname} (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`
      );

      let paginas;
      try {
        paginas = await extrairPaginasPdf(file.buffer);
      } catch (pdfErr) {
        logs.push(`❌ [Agente] Erro ao processar estrutura binária de ${file.originalname}: ${pdfErr.message}`);
        totalFalhas++;
        continue;
      }

      const alunosPdf = segmentarAlunos(paginas);
      logs.push(
        `🔍 [Agente] PDF carregado: ${paginas.length} página(s), ${alunosPdf.length} estudante(s) detectado(s).`
      );
      if (alunosPdf.length === 0) {
        logs.push(
          '❌ [Agente] Nenhum boletim de estudante reconhecido neste arquivo (cabeçalho "Nome do(a) Estudante:" ausente).'
        );
        totalFalhas++;
        continue;
      }

      const etapaArquivo = alunosPdf[0].etapa;
      logs.push(
        `🏷️ [Agente] Etapa detectada no arquivo: ${
          etapaArquivo === "MEDIO" ? "ENSINO MÉDIO" : "ENSINO FUNDAMENTAL"
        }`
      );
      logs.push(
        "📐 [Agente] Leitura dinâmica por coordenadas das colunas: cada nota/falta é ancorada ao seu bimestre."
      );

      // ── Pré-resolução EM LOTE (1 query) de todos os estudantes do PDF ───────
      const listaRes = [
        ...new Set(
          alunosPdf
            .map((a) => (a.re ? String(a.re) : null))
            .filter(Boolean)
        ),
      ];

      const dbAlunoAtivoPorRe = new Map();
      const dbAlunoInativoPorRe = new Map();
      const contagemTurmasPdf = new Map();

      if (listaRes.length > 0) {
        const [dbAlunosRows] = await conn.query(
          `SELECT a.id, a.codigo, a.estudante, a.status,
                  COALESCE(m.turma_id, a.turma_id) AS turma_id
             FROM alunos a
             LEFT JOIN matriculas m
               ON m.aluno_id = a.id
              AND m.ano_letivo = ?
              AND m.escola_id = ?
              AND m.status = 'ativo'
            WHERE a.escola_id = ?
              AND a.codigo IN (?)`,
          [anoNum, escola_id, escola_id, listaRes]
        );

        for (const row of dbAlunosRows) {
          const reKey = String(row.codigo);
          const isAtivo = !row.status || String(row.status).toLowerCase() === "ativo";
          if (isAtivo) {
            dbAlunoAtivoPorRe.set(reKey, row);
          } else if (!dbAlunoInativoPorRe.has(reKey)) {
            dbAlunoInativoPorRe.set(reKey, row);
          }
        }
      }

      for (const al of alunosPdf) {
        if (!al.re) continue;
        const dbA = dbAlunoAtivoPorRe.get(String(al.re));
        if (dbA?.turma_id) {
          const tId = Number(dbA.turma_id);
          contagemTurmasPdf.set(tId, (contagemTurmasPdf.get(tId) || 0) + 1);
        }
      }

      let turmaPredominanteId = null;
      let maxTurmaCount = 0;
      let totalComTurma = 0;
      for (const [tId, cnt] of contagemTurmasPdf.entries()) {
        totalComTurma += cnt;
        if (cnt > maxTurmaCount) {
          maxTurmaCount = cnt;
          turmaPredominanteId = tId;
        }
      }
      if (maxTurmaCount < 3 || maxTurmaCount / Math.max(1, totalComTurma) < 0.5) {
        turmaPredominanteId = null;
      }

      // ── Pré-carrega EM LOTE (1 query) as notas atuais no bimestre dos alunos encontrados ──
      const idsAlunosEncontrados = [...dbAlunoAtivoPorRe.values()].map((a) => Number(a.id));
      const notasExistentesMap = new Map();
      if (idsAlunosEncontrados.length > 0) {
        const [notasAtuaisRows] = await conn.query(
          `SELECT id, aluno_id, disciplina_id, nota, faltas
             FROM notas
            WHERE escola_id = ? AND ano = ? AND bimestre = ?
              AND aluno_id IN (?)`,
          [escola_id, anoNum, bimNum, idsAlunosEncontrados]
        );
        for (const nRow of notasAtuaisRows) {
          notasExistentesMap.set(`${nRow.aluno_id}_${nRow.disciplina_id}`, nRow);
        }
      }

      for (const al of alunosPdf) {
        if (!al.nome || !al.re) {
          logs.push(
            `⚠️ [Agente] Página ${al.paginaInicial}: não foi possível identificar estudante (Nome/RE). Pulando.`
          );
          continue;
        }
        if (al.anoLetivo && al.anoLetivo !== anoNum) {
          logs.push(
            `⚠️ [Agente] ${al.nome} (RE: ${al.re}): ano letivo do boletim (${al.anoLetivo}) difere do ano da importação (${anoNum}). Não importado.`
          );
          totalFalhas++;
          continue;
        }

        const dbA = dbAlunoAtivoPorRe.get(String(al.re));
        if (!dbA) {
          const inativoLocal = dbAlunoInativoPorRe.get(String(al.re));
          if (al.situacaoMatriculaInativa || inativoLocal) {
            totalIgnoradosInativos++;
            logs.push(
              `ℹ️ [Agente] ${al.nome} (RE: ${al.re}): ignorado — estudante inativado/transferido (${
                al.situacaoMatriculaInativa || "inativo no cadastro da escola"
              }).`
            );
          } else {
            totalFalhas++;
            logs.push(`❌ [Agente] Estudante "${al.nome}" (RE: ${al.re}) não encontrado como ativo no banco!`);
          }
          continue;
        }

        totalAlunos++;
        if (dbA.turma_id) {
          turmasAfetadas.add(Number(dbA.turma_id));
        }

        const alunoTransferidoDeTurma = Boolean(
          (turmaPredominanteId && dbA.turma_id && Number(dbA.turma_id) !== Number(turmaPredominanteId)) ||
            al.situacaoMatriculaInativa
        );

        logs.push(
          `👤 [Agente${al.etapa === "MEDIO" ? " Médio" : ""}] Importando: ${dbA.estudante} (RE: ${al.re} | ID: ${
            dbA.id
          }${dbA.turma_id ? ` | Turma: ${dbA.turma_id}` : ""}${
            alunoTransferidoDeTurma
              ? " | ⚠️ Histórico de transferência/desagrupamento → células vazias não apagarão notas da turma atual"
              : ""
          })`
        );

        // Carrega modulação e mapa de bloqueios da turma (1 vez por turma)
        let disciplinasTurma = [];
        let bloqueiosTurma = {};
        if (dbA.turma_id) {
          const tIdNum = Number(dbA.turma_id);
          if (!turmaDisciplinasMap.has(tIdNum)) {
            const [turmaDiscs] = await conn.query(
              `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura
                 FROM modulacao m
                 JOIN disciplinas d ON d.id = m.disciplina_id
                WHERE m.turma_id = ? AND m.escola_id = ?`,
              [tIdNum, escola_id]
            );
            turmaDisciplinasMap.set(tIdNum, turmaDiscs);
          }
          disciplinasTurma = turmaDisciplinasMap.get(tIdNum);

          if (!turmaBloqueiosMap.has(tIdNum)) {
            const mapaBloq = await mapearBloqueiosDisciplinasTurma(conn, {
              escolaId: escola_id,
              turmaId: tIdNum,
              ano: anoNum,
              bimestre: bimNum,
              disciplinas: disciplinasEscola,
            });
            turmaBloqueiosMap.set(tIdNum, mapaBloq);
          }
          bloqueiosTurma = turmaBloqueiosMap.get(tIdNum) || {};
        }

        const tabela = extrairTabelaAluno(al);
        if (tabela.erros.length > 0) {
          logs.push(
            `❌ [Agente] Layout do boletim de ${dbA.estudante} não reconhecido: ${tabela.erros.join(
              " | "
            )} Nenhuma alteração foi feita para este aluno.`
          );
          totalFalhas++;
          continue;
        }

        // Fundamental: só a tabela principal (as seguintes repetem disciplinas com "0,00").
        // Médio: FGB + todos os Itinerários/Unidades Curriculares.
        const linhas =
          al.etapa === "MEDIO" ? tabela.linhas : tabela.linhas.filter((l) => l.secao === 0);

        // ── Passo 1: Resolve disciplinas e agrupa linhas repetidas do mesmo discId ──
        // Isso evita que uma 2ª linha semestral ou sub-tabela espelho apague/ignore a nota real.
        const gruposPorDiscId = new Map();
        const nomesSemMapeamento = new Set();

        for (const linha of linhas) {
          const discNameRaw = linha.nomeRaw;
          const rotulo = (discNameRaw || "(sem nome)").padEnd(26);

          if (linha.invalida) {
            logs.push(`  ⚠️ ${rotulo} | Não importado (leitura duvidosa): ${linha.anomalias.join("; ")}`);
            totalNaoImportados++;
            continue;
          }

          let discObj = null;
          if (disciplinasTurma && disciplinasTurma.length > 0) {
            discObj = resolverDisciplina(discNameRaw, disciplinasTurma);
          }
          if (!discObj) {
            discObj = resolverDisciplina(discNameRaw, disciplinasEscola);
          }
          const discId = discObj ? Number(discObj.id) : null;

          if (!discId) {
            if (!nomesSemMapeamento.has(discNameRaw)) {
              nomesSemMapeamento.add(discNameRaw);
              logs.push(
                `  ⚠️ Ignorado: "${discNameRaw}" (sem mapeamento na escola. Vincule em Secretaria > Disciplinas > Mapeamento Global)`
              );
            }
            continue;
          }

          if (!gruposPorDiscId.has(discId)) {
            gruposPorDiscId.set(discId, {
              discId,
              discObj,
              nomeExibicao: discNameRaw,
              avisos: [],
              ocorrencias: [],
            });
          }
          const grupo = gruposPorDiscId.get(discId);
          if (linha.avisos && linha.avisos.length > 0) {
            grupo.avisos.push(...linha.avisos);
          }
          grupo.ocorrencias.push({
            secao: linha.secao,
            cel: linha.bim[bimNum],
          });
        }

        if (gruposPorDiscId.size === 0) {
          logs.push(
            `  ⚠️ Nenhuma disciplina processada para ${dbA.estudante}. Verifique os logs de "Ignorado" acima.`
          );
          continue;
        }

        // ── Passo 2: Grava cada disciplina consolidada do estudante ──────────
        for (const grupo of gruposPorDiscId.values()) {
          const { discId, nomeExibicao, avisos, ocorrencias } = grupo;
          const rotulo = (nomeExibicao || "(sem nome)").padEnd(26);

          if (avisos.length > 0) {
            logs.push(`  ℹ️ ${rotulo} | Atenção: ${[...new Set(avisos)].join("; ")}`);
          }

          const cel = consolidarCelulaBimestre(ocorrencias, bimNum);
          const existente = notasExistentesMap.get(`${dbA.id}_${discId}`) || null;

          // Proteção Zero-Trust: diários fechados/bloqueados não têm suas notas sobrescritas pela importação PDF da Secretaria
          if (dbA.turma_id && bloqueiosTurma[discId]?.bloqueado) {
            if (faltasActive && cel.faltas !== null && existente) {
              await conn.query(
                `UPDATE notas SET faltas = ?
                  WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ? AND disciplina_id = ?`,
                [cel.faltas, escola_id, dbA.id, anoNum, bimNum, discId]
              );
            }
            logs.push(
              `  🔒 ${rotulo} | ${bimNum}º Bim: diário bloqueado — nota preservada (ajustável somente pela Direção no Conselho de Classe).`
            );
            continue;
          }

          const r = await gravarCelula(conn, {
            escola_id,
            alunoId: dbA.id,
            ano: anoNum,
            bim: bimNum,
            discId,
            cel,
            existente,
            faltasActive,
            notaNullable,
            preservarSeVazio: alunoTransferidoDeTurma,
          });

          // Mantém mapa em memória sincronizado caso haja outro PDF na mesma requisição
          if (r.acao === "inserido" || r.acao === "atualizado") {
            notasExistentesMap.set(`${dbA.id}_${discId}`, {
              aluno_id: dbA.id,
              disciplina_id: discId,
              nota: cel.nota,
              faltas: faltasActive ? (cel.faltas ?? 0) : existente?.faltas ?? 0,
            });
          } else if (r.acao === "removido") {
            notasExistentesMap.delete(`${dbA.id}_${discId}`);
          }

          const notaDisplay =
            cel.nota === null
              ? "—"
              : /^[A-Z]{2}$/.test(cel.notaRaw || "")
              ? `${cel.notaRaw} (${cel.nota.toFixed(1)})`
              : cel.nota.toFixed(2);

          const faltasLog = faltasActive ? (r.faltas ?? cel.faltas ?? 0) : "preservadas";
          if (r.acao === "inserido") {
            totalInseridos++;
            logs.push(`  ✔ ${rotulo} | ${bimNum}º Bim: ${notaDisplay} | Faltas: ${faltasLog}`);
          } else if (r.acao === "atualizado") {
            totalAtualizados++;
            logs.push(`  🔄 ${rotulo} | ${bimNum}º Bim: ${notaDisplay} | Faltas: ${faltasLog} (Atualizado)`);
          } else if (r.acao === "removido") {
            totalRemovidos++;
            logs.push(`  🗑️ ${rotulo} | ${bimNum}º Bim vazio no EDUCADF — nota existente removida do sistema.`);
          } else if (r.acao === "preservado") {
            logs.push(
              `  🛡️ ${rotulo} | ${bimNum}º Bim vazio no PDF anterior — nota da matrícula ativa preservada.`
            );
          } else {
            logs.push(`  ⏭️ ${rotulo} | ${bimNum}º bim não lançado neste PDF.`);
          }
        }
      }
    }

    // ── Reconciliação e sincronização com Diário ESCOPADAS às turmas do PDF ──
    try {
      let reconciliadas = 0;
      let syncTotal = 0;
      for (const tId of turmasAfetadas) {
        reconciliadas += await reconciliarNotasComModulacao(conn, escola_id, { turma_id: tId });
        const syncDiario = await sincronizarDiarioParaBoletim(conn, escola_id, {
          turma_id: tId,
          ano: anoNum,
          bimestre: bimNum,
        });
        syncTotal += (syncDiario.inseridas || 0) + (syncDiario.atualizadas || 0);
      }
      if (reconciliadas > 0) {
        logs.push(
          `🔄 [Agente] ${reconciliadas} nota(s) reconciliada(s) automaticamente com a modulação da turma.`
        );
      }
      if (syncTotal > 0) {
        logs.push(
          `📒 [Agente] ${syncTotal} nota(s) sincronizada(s)/preservada(s) a partir dos Diários dos Professores.`
        );
      }
    } catch (recErr) {
      console.error("Erro na reconciliação/sincronização pós-importação:", recErr);
    }

    logs.push("══════════════════════════════════════════════");
    logs.push("📊 RELATÓRIO FINAL DE EXECUÇÃO DO AGENTE");
    logs.push("══════════════════════════════════════════════");
    logs.push(`   Registros Inseridos   : ${totalInseridos}`);
    logs.push(`   Registros Atualizados : ${totalAtualizados}`);
    logs.push(`   Notas Removidas (vazio no EDUCADF): ${totalRemovidos}`);
    logs.push(`   Linhas Não Importadas (leitura duvidosa): ${totalNaoImportados}`);
    if (totalIgnoradosInativos > 0) {
      logs.push(`   Inativos/Transferidos Ignorados: ${totalIgnoradosInativos}`);
    }
    logs.push(`   Total de Falhas/Erros : ${totalFalhas}`);
    logs.push(`   Estudantes Processados: ${totalAlunos}`);
    logs.push("══════════════════════════════════════════════");
    logs.push("🎉 [Agente] Rotina de importação finalizada com sucesso!");

    return res.json({
      ok: true,
      logs,
      stats: {
        inseridos: totalInseridos,
        atualizados: totalAtualizados,
        removidos: totalRemovidos,
        naoImportados: totalNaoImportados,
        ignoradosInativos: totalIgnoradosInativos,
        falhas: totalFalhas,
        alunos: totalAlunos,
      },
      message: "Importação concluída com sucesso.",
    });
  } catch (globalErr) {
    console.error("Erro fatal no agente:", globalErr);
    logs.push(`❌ [Agente] Erro fatal no pipeline de importação: ${globalErr.message}`);
    return res.status(500).json({ ok: false, logs, message: "Erro fatal durante o processamento." });
  } finally {
    conn.release();
  }
});

export default router;
