// routes/sala_recursos_pdf.js
// Gera PDFs do módulo Sala de Recursos (AEE):
//   1) gerarPdfAdequacaoSEEDF       -> Exclusivo para rede PUBLICA_SEEDF (HTTP 403 para PRIVADA)
//   2) gerarPdfAdequacaoCurricular  -> Modelo Institucional 100% White-Label com logomarca da escola
//   3) gerarPdfProntuarioAEE        -> Prontuário Integrado Multi-Rede (PNEEI, Lei 14.254/21, Lei 15.100/25)
import PDFDocument from "pdfkit";
import { PassThrough } from "stream";
import pool from "../db.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import { inferirPerfilInstitucionalEscola } from "../services/politicaSecretariaService.js";

const AZUL_ESCURO = "#1e3a5f";
const VERDE_ESCURO = "#065f46";
const CINZA_TEXTO = "#374151";
const CINZA_LABEL = "#6b7280";
const BORDA = "#cbd5e1";
const DOURADO = "#b8860b";

const ENQUADRAMENTO_LABELS = {
  EDUCACAO_ESPECIAL_LBI:
    "Público da Educação Especial — LBI (Lei nº 13.146/2015 e Decreto nº 12.686/2025)",
  TRANSTORNO_FUNCIONAL_LEI_14254:
    "Transtorno Funcional de Aprendizagem — Dislexia/TDAH (Lei nº 14.254/2021)",
  ESTUDO_CASO_EM_AVALIACAO:
    "Estudo de Caso Pedagógico em Curso (Decreto nº 12.686/2025 e Portaria MEC nº 421/2026)",
};

const RECURSOS_PROVA_LABELS = {
  LEDOR: "Auxílio Ledor",
  TRANSCRITOR: "Auxílio Transcritor",
  PROVA_AMPLIADA: "Prova com Fonte Ampliada",
  ENUNCIADOS_SIMPLIFICADOS: "Enunciados Objetivos/Fragmentados",
  SALA_REDUZIDA_SILENCIOSA: "Sala Silenciosa / Estímulo Reduzido",
  APOIO_VISUAL_TABUADA: "Apoio Visual / Material Concreto",
  AVALIACAO_ORAL_ALTERNATIVA: "Avaliação Oral / Comunicação Alternativa",
};

function formatDate(val) {
  if (!val) return "—";
  try {
    const s = String(val).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [y, m, d] = s.split("-");
      return `${d}/${m}/${y}`;
    }
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("pt-BR");
  } catch {
    return "—";
  }
}

function parseJsonArraySafe(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function formatarResumoAdaptacoesProva(cfg) {
  if (!cfg) return "Conforme adequação curricular por componente";
  const partes = [];
  const pct = Number(cfg.tempo_adicional_prova_pct || 0);
  const mins = Number(cfg.tempo_adicional_prova_minutos || 0);
  if (pct > 0 && mins > 0) {
    partes.push(`Tempo adicional: +${pct}% (${mins} min)`);
  } else if (pct > 0) {
    partes.push(`Tempo adicional: +${pct}%`);
  } else if (mins > 0) {
    partes.push(`Tempo adicional: +${mins} min`);
  }

  const recursos = parseJsonArraySafe(cfg.recursos_prova_json).map(
    (r) => RECURSOS_PROVA_LABELS[r] || r
  );
  if (recursos.length > 0) {
    partes.push(recursos.join(", "));
  }

  if (Number(cfg.autoriza_dispositivo_assistivo_lei_15100) === 1) {
    const fin = cfg.finalidade_dispositivo_lei_15100
      ? ` (${cfg.finalidade_dispositivo_lei_15100})`
      : "";
    partes.push(`Dispositivo assistivo/saúde autorizado — Lei nº 15.100/2025${fin}`);
  }

  return partes.length > 0 ? partes.join("  •  ") : "Conforme adequação curricular por componente";
}

/**
 * Resolve de forma determinística o perfil institucional da escola (PUBLICA_SEEDF vs PRIVADA vs outras redes).
 */
export async function obterPerfilInstitucionalSalaRecursos(escolaId, dbConn = pool) {
  const db = dbConn || pool;
  const escId = Number(escolaId);
  let escolaRow = {};
  const configsMap = new Map();

  if (escId > 0) {
    try {
      const [[row]] = await db.query(
        `SELECT e.*,
                emc.modo_contratacao AS emc_modo_contratacao,
                emc.tipo_rede AS emc_tipo_rede
           FROM escolas e
           LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
          WHERE e.id = ?
          LIMIT 1`,
        [escId]
      );
      if (row) escolaRow = row;
    } catch {
      const [[rowFallback]] = await db.query("SELECT * FROM escolas WHERE id = ? LIMIT 1", [escId]);
      if (rowFallback) escolaRow = rowFallback;
    }

    try {
      const [cfgRows] = await db.query(
        `SELECT chave, valor
           FROM configuracoes_escola
          WHERE escola_id = ?
            AND chave LIKE 'institucional.%'`,
        [escId]
      );
      for (const r of cfgRows || []) {
        if (r?.chave) configsMap.set(String(r.chave), String(r.valor ?? ""));
      }
    } catch {
      // Silencioso caso tabela configuracoes_escola não exista no ambiente de teste
    }
  }

  const perfil = inferirPerfilInstitucionalEscola(escolaRow, configsMap);
  return {
    ...perfil,
    escola: escolaRow,
  };
}

/**
 * Obtém logomarcas da unidade escolar garantindo isolamento White-Label absoluto:
 * Escolas não vinculadas à SEEDF jamais recebem fallback do Brasão do GDF.
 */
async function obterLogosSanitizadasEscola(escolaId, ehPublicaSeedf) {
  const rawLogos = await getEscolaLogos(escolaId);
  if (ehPublicaSeedf) return rawLogos;

  const isFallbackLocalAsset = (asset) =>
    typeof asset === "string" &&
    (asset.includes("brasao-gdf") || asset.includes("logo-escola-right"));

  const cleanLeft = isFallbackLocalAsset(rawLogos?.left) ? null : rawLogos?.left || null;
  const cleanRight = isFallbackLocalAsset(rawLogos?.right) ? null : rawLogos?.right || null;

  return {
    logoLeft: cleanLeft,
    logoRight: cleanRight,
    hasLogoLeft: Boolean(cleanLeft),
    hasLogoRight: Boolean(cleanRight),
    left: cleanLeft,
    right: cleanRight,
    hasLeft: Boolean(cleanLeft),
    hasRight: Boolean(cleanRight),
  };
}

// ─── Cabeçalho Institucional Multi-Rede (White-Label para PRIVADA / Oficial para PUBLICA_SEEDF) ──
function drawInstitutionalHeader(doc, escola, logos, perfil, L, PW, compact = false) {
  const top = doc.y;
  const sz = compact ? 42 : 50;
  const ehSeedf = Boolean(perfil?.eh_publica_seedf);

  if (logos?.hasLeft && logos.left) {
    try {
      doc.image(logos.left, L, top, { fit: [sz, sz] });
    } catch {
      // Ignora imagem inválida
    }
  }
  if (logos?.hasRight && logos.right) {
    try {
      doc.image(logos.right, L + PW - sz, top, { fit: [sz, sz] });
    } catch {
      // Ignora imagem inválida
    }
  }

  const hx = L + sz + 8;
  const hw = PW - (sz + 8) * 2;
  const nomeEscola = escola?.apelido
    ? `${escola.nome} (${escola.apelido})`
    : escola?.nome || "UNIDADE DE ENSINO";

  if (ehSeedf) {
    doc
      .font("Helvetica-Bold")
      .fontSize(compact ? 8 : 8.5)
      .fillColor(AZUL_ESCURO)
      .text("GOVERNO DO DISTRITO FEDERAL — SECRETARIA DE ESTADO DE EDUCAÇÃO", hx, top + 2, {
        width: hw,
        align: "center",
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(compact ? 7.5 : 8)
      .fillColor(AZUL_ESCURO)
      .text(
        `COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "BRASÍLIA").toUpperCase()}`,
        hx,
        doc.y + 1,
        { width: hw, align: "center" }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(compact ? 8.5 : 9)
      .fillColor(AZUL_ESCURO)
      .text(nomeEscola.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
    doc
      .font("Helvetica")
      .fontSize(7)
      .fillColor(CINZA_LABEL)
      .text(escola?.endereco || "Distrito Federal — Brasil", hx, doc.y + 1, {
        width: hw,
        align: "center",
      });
  } else {
    // 100% White-Label para Escolas Particulares e outras redes
    doc
      .font("Helvetica-Bold")
      .fontSize(compact ? 10 : 11)
      .fillColor(AZUL_ESCURO)
      .text(nomeEscola.toUpperCase(), hx, top + 5, { width: hw, align: "center" });

    const docIdent = [
      escola?.cnpj ? `CNPJ: ${escola.cnpj}` : null,
      escola?.codigo_inep ? `INEP: ${escola.codigo_inep}` : null,
    ]
      .filter(Boolean)
      .join("  •  ");

    if (docIdent) {
      doc
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor(CINZA_TEXTO)
        .text(docIdent, hx, doc.y + 1, { width: hw, align: "center" });
    }

    const endPartes = [
      escola?.endereco || null,
      escola?.cidade
        ? `${escola.cidade}${escola?.estado ? `/${escola.estado}` : ""}`
        : null,
    ]
      .filter(Boolean)
      .join("  •  ");

    if (endPartes) {
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(CINZA_LABEL)
        .text(endPartes, hx, doc.y + 1, { width: hw, align: "center" });
    }
  }

  doc.y = Math.max(doc.y + 4, top + sz + 4);
  doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(DOURADO).lineWidth(1.8).stroke();
  doc.y += 2.5;
  doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(AZUL_ESCURO).lineWidth(0.8).stroke();
  doc.y += compact ? 5 : 8;
}

// ─── Rodapé Institucional Multi-Rede ──────────────────────────────────────────
function drawInstitutionalFooter(doc, pageNum, perfil, escola, L, PW, PAGE_H) {
  const footY = PAGE_H - 26;
  const ehSeedf = Boolean(perfil?.eh_publica_seedf);
  const labelEsq = ehSeedf
    ? "SISTEMA EDUCA.MELHOR — Módulo Sala de Recursos / AEE (Padrão SEEDF)"
    : `${(escola?.apelido || escola?.nome || "UNIDADE ESCOLAR").toUpperCase()} — Inclusão Escolar & Atendimento Educacional Especializado`;

  doc.moveTo(L, footY).lineTo(L + PW, footY).strokeColor(BORDA).lineWidth(0.5).stroke();
  doc
    .font("Helvetica")
    .fontSize(6.8)
    .fillColor(CINZA_LABEL)
    .text(labelEsq, L, footY + 4, { width: PW * 0.65, align: "left", lineBreak: false });
  doc
    .font("Helvetica")
    .fontSize(6.8)
    .fillColor(CINZA_LABEL)
    .text(
      `Página ${pageNum} • Emissão: ${new Date().toLocaleDateString("pt-BR")} às ${new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`,
      L,
      footY + 4,
      { width: PW, align: "right", lineBreak: false }
    );
}

// Helper compartilhado para extrair o índice numérico de período/bimestre/trimestre (1 a 4)
function getPeriodoNum(periodoStr) {
  if (!periodoStr) return 4;
  const s = String(periodoStr).toLowerCase();
  if (s.includes("anual") || s.includes("todos")) return 4;
  const m = s.match(/([1-4])/);
  return m ? parseInt(m[1], 10) : 4;
}

function cleanBulletText(t) {
  if (!t) return "—";
  let s = String(t).replace(/^\.\s*\n?/, "").trim();
  if (!s) return "—";
  if (s.includes("• ") && !s.startsWith("• ") && !s.startsWith("- ")) {
    s = "• " + s;
  }
  return s;
}

// ─── 1. GERAÇÃO DO PDF DE ADEQUAÇÃO CURRICULAR (PADRÃO OFICIAL SEEDF) ─────────
// EXCLUSIVO PARA ESCOLAS DA REDE PUBLICA_SEEDF (Bloqueado por HTTP 403 para PRIVADA)
export async function gerarPdfAdequacaoSEEDF({
  escolaId,
  alunoId: rawAlunoId = null,
  adequacaoId = null,
  anoLetivo: rawAnoLetivo = new Date().getFullYear(),
  bimestre: rawBimestre = "",
  disciplina: rawDisciplina = "",
  professorRegente: rawProfessorRegente = "",
  emBranco = false,
}) {
  const perfil = await obterPerfilInstitucionalSalaRecursos(escolaId);
  if (!perfil.eh_publica_seedf) {
    const err = new Error(
      "A ficha padronizada da SEEDF é exclusiva da rede pública do Distrito Federal (PUBLICA_SEEDF). Utilize o modelo institucional da unidade escolar."
    );
    err.statusCode = 403;
    err.code = "SEEDF_ONLY";
    throw err;
  }

  let alunoId = rawAlunoId;
  let anoLetivo = rawAnoLetivo;
  let bimestre = rawBimestre;
  let disciplina = rawDisciplina;
  let professorRegente = rawProfessorRegente;

  let aluno = null;
  let laudos = [];
  let aeeCfg = null;
  let adeq = null;

  if (adequacaoId) {
    const [[adeqDb]] = await pool.query(
      `SELECT ac.*, t.nome AS turma_nome, t.turno AS turma_turno, t.serie AS turma_serie
         FROM aee_adequacoes_curriculares ac
         INNER JOIN alunos a ON a.id = ac.aluno_id
         LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.escola_id = ac.escola_id AND m.ano_letivo = ac.ano_letivo
         LEFT JOIN turmas t ON t.id = m.turma_id
        WHERE ac.id = ? AND ac.escola_id = ?
        LIMIT 1`,
      [adequacaoId, escolaId]
    );
    if (adeqDb) {
      adeq = adeqDb;
      alunoId = adeq.aluno_id;
      anoLetivo = adeq.ano_letivo || anoLetivo;
      bimestre = adeq.bimestre || bimestre;
      disciplina = adeq.disciplina || disciplina;
      professorRegente = adeq.professor_regente || professorRegente;
    }
  }

  if (alunoId) {
    const [[alunoDb]] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante,
              DATE_FORMAT(a.data_nascimento, '%Y-%m-%d') AS data_nascimento,
              t.id AS turma_id, t.nome AS turma_nome, t.turno AS turma_turno, t.serie AS turma_serie
         FROM alunos a
         LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.escola_id = a.escola_id AND m.ano_letivo = ?
         LEFT JOIN turmas t ON t.id = m.turma_id
        WHERE a.id = ? AND a.escola_id = ?
        LIMIT 1`,
      [anoLetivo, alunoId, escolaId]
    );
    aluno = alunoDb || null;

    if (aluno) {
      const [laudosDb] = await pool.query(
        "SELECT cid, diagnostico FROM aee_laudos WHERE aluno_id = ? AND escola_id = ? ORDER BY id DESC",
        [alunoId, escolaId]
      );
      laudos = laudosDb || [];

      const [[cfgDb]] = await pool.query(
        "SELECT * FROM aee_alunos_config WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ? LIMIT 1",
        [alunoId, escolaId, anoLetivo]
      );
      aeeCfg = cfgDb || null;
    }
  }

  const targetBimestreNum = getPeriodoNum(bimestre || adeq?.bimestre || "4");

  let listaAdequacoes = [];
  if (!emBranco && alunoId && disciplina) {
    const [allAdeqs] = await pool.query(
      `SELECT * FROM aee_adequacoes_curriculares
        WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ? AND disciplina = ?
        ORDER BY CASE
          WHEN bimestre LIKE '%1%' THEN 1
          WHEN bimestre LIKE '%2%' THEN 2
          WHEN bimestre LIKE '%3%' THEN 3
          WHEN bimestre LIKE '%4%' THEN 4
          ELSE 5
        END ASC`,
      [alunoId, escolaId, anoLetivo, disciplina]
    );

    listaAdequacoes = (allAdeqs || []).filter(
      (a) => getPeriodoNum(a.bimestre) <= targetBimestreNum
    );
  }

  if (listaAdequacoes.length === 0 && adeq) {
    listaAdequacoes = [adeq];
  }

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        layout: "landscape",
        margins: { top: 20, bottom: 20, left: 24, right: 24 },
        bufferPages: true,
      });

      const pass = new PassThrough();
      const chunks = [];
      pass.on("data", (c) => chunks.push(c));
      pass.on("end", () => resolve(Buffer.concat(chunks)));
      pass.on("error", reject);
      doc.pipe(pass);

      const L = 24;
      const R = 24;
      const PW = 841.89 - L - R;
      const PAGE_H = 595.28;

      const PRETO = "#000000";
      const CINZA_PAUTA = "#d1d5db";
      const FUNDO_CABECALHO = "#f8fafc";

      let fallbackEnquadramento = "Estudo de Caso Pedagógico (Decreto nº 12.686/2025)";
      if (aeeCfg?.enquadramento_legal === "TRANSTORNO_FUNCIONAL_LEI_14254") {
        fallbackEnquadramento = `Lei nº 14.254/2021 (${aeeCfg.subcategoria_transtorno || "Transtorno Funcional de Aprendizagem"})`;
      } else if (aeeCfg?.subcategoria_transtorno) {
        fallbackEnquadramento = `${aeeCfg.subcategoria_transtorno} (Estudo de Caso / AEE)`;
      }

      const cidsText =
        laudos.length > 0
          ? laudos
              .map((l) => (l.cid ? `CID ${l.cid} (${l.diagnostico || ""})` : l.diagnostico))
              .filter(Boolean)
              .join("; ")
          : emBranco
          ? "____________________________________________________________"
          : fallbackEnquadramento;

      const studentBoxY = 20;
      const studentBoxH = 44;
      doc.rect(L, studentBoxY, PW, studentBoxH).fillAndStroke("#ffffff", PRETO);

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("ESTUDANTE:", L + 6, studentBoxY + 5, { width: 70 });
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(PRETO)
        .text(
          aluno?.estudante ||
            (emBranco
              ? "____________________________________________________________________"
              : "—"),
          L + 76,
          studentBoxY + 5,
          { width: PW * 0.58, lineBreak: false }
        );

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("CÓDIGO / MATRÍCULA:", L + PW * 0.68, studentBoxY + 5, { width: 120 });
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(PRETO)
        .text(
          String(aluno?.codigo || (emBranco ? "____________" : "—")),
          L + PW * 0.68 + 122,
          studentBoxY + 5,
          { width: PW * 0.3 - 122 }
        );

      const turmaStr = aluno?.turma_nome
        ? `${aluno.turma_nome} (${aluno.turma_turno || ""})`
        : emBranco
        ? "____________________"
        : "—";
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("TURMA / TURNO:", L + 6, studentBoxY + 18, { width: 95 });
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text(turmaStr, L + 101, studentBoxY + 18, { width: PW * 0.45 });

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("DATA DE NASC.:", L + PW * 0.68, studentBoxY + 18, { width: 90 });
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text(formatDate(aluno?.data_nascimento), L + PW * 0.68 + 92, studentBoxY + 18, {
          width: 80,
        });

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("DIAGNÓSTICO / CID:", L + 6, studentBoxY + 31, { width: 105 });
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text(cidsText, L + 111, studentBoxY + 31, { width: PW - 117, lineBreak: false });

      const sec8Top = studentBoxY + studentBoxH + 4;
      const sec8H = 40;
      doc.rect(L, sec8Top, PW, sec8H).fillAndStroke(FUNDO_CABECALHO, PRETO);

      const serie = String(aluno?.turma_serie || aluno?.turma_nome || "").toLowerCase();
      const isInfantil = serie.includes("infantil") || serie.includes("creche");
      const isIniciais =
        /1[ºª\s]|2[ºª\s]|3[ºª\s]|4[ºª\s]|5[ºª\s]/.test(serie) &&
        !serie.includes("ensino médio");
      const isFinais = /6[ºª\s]|7[ºª\s]|8[ºª\s]|9[ºª\s]/.test(serie);
      const isMedio =
        serie.includes("médio") || (/1ª|2ª|3ª/.test(serie) && serie.includes("méd"));

      const checkInfantil = isInfantil ? "( X )" : "(   )";
      const checkIniciais = isIniciais ? "( X )" : "(   )";
      const checkFinais =
        isFinais || (!isInfantil && !isIniciais && !isMedio) ? "( X )" : "(   )";
      const checkMedio = isMedio ? "( X )" : "(   )";

      let vigenciaTexto = "";
      if (emBranco) {
        vigenciaTexto = "1°, 2°, 3° E 4° BIMESTRES";
      } else if (targetBimestreNum === 1) {
        vigenciaTexto = "1º BIMESTRE";
      } else if (targetBimestreNum === 2) {
        vigenciaTexto = "1º E 2º BIMESTRES";
      } else if (targetBimestreNum === 3) {
        vigenciaTexto = "1º AO 3º BIMESTRE";
      } else if (targetBimestreNum === 4) {
        vigenciaTexto = "1º AO 4º BIMESTRE (ANUAL)";
      } else {
        vigenciaTexto = (bimestre || "1º AO 4º BIMESTRE").toUpperCase();
      }

      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(PRETO)
        .text("8. ADEQUAÇÕES CURRICULARES", L + 6, sec8Top + 4, { width: PW - 12 });

      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text(
          `ETAPA:   ${checkInfantil} Educação Infantil     ${checkIniciais} Ensino Fundamental - Anos Iniciais     ${checkFinais} Ensino Fundamental - Anos Finais     ${checkMedio} Ensino Médio`,
          L + 6,
          sec8Top + 16,
          { width: PW - 12 }
        );

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text(
          "Período de vigência da Adequação Curricular (Bimestral): ",
          L + 6,
          sec8Top + 27,
          { continued: true }
        );
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(PRETO).text(vigenciaTexto.toUpperCase());

      const sec9Top = sec8Top + sec8H;
      const sec9H = 30;
      doc.rect(L, sec9Top, PW, sec9H).fillAndStroke("#ffffff", PRETO);

      const discNome =
        disciplina ||
        adeq?.disciplina ||
        (emBranco
          ? "____________________________________________________________________"
          : "Todas as Áreas / Geral");
      const profNome =
        professorRegente ||
        adeq?.professor_regente ||
        (emBranco
          ? "____________________________________________________________________"
          : "—");

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("9. Áreas do conhecimento/Componentes Curriculares: ", L + 6, sec9Top + 4, {
          continued: true,
        });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(PRETO).text(discNome);

      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(PRETO)
        .text("PROFESSOR RESPONSÁVEL: ", L + 6, sec9Top + 16, { continued: true });
      doc.font("Helvetica").fontSize(8.5).fillColor(PRETO).text(profNome);

      const colW = PW / 4;
      const gridHeaderTop = sec9Top + sec9H;
      const gridHeaderH = 32;

      const colHeaders = [
        {
          title: "Objetivos para as aprendizagens",
          sub: "(Descrever o foco principal do processo de ensino-aprendizagem)",
        },
        {
          title: "Conteúdos/Unidades Didáticas",
          sub: "(Mencionar os conteúdos a serem trabalhados)",
        },
        {
          title: "Estratégias Pedagógicas/ Recursos Didáticos",
          sub: "(Metodologias, tecnologia assistiva e adequações)",
        },
        {
          title: "Estratégias de Avaliação para a aprendizagem",
          sub: "(Portfólios, observações, diário de bordo, linha do tempo, etc.)",
        },
      ];

      colHeaders.forEach((col, i) => {
        const colX = L + i * colW;
        doc.rect(colX, gridHeaderTop, colW, gridHeaderH).fillAndStroke(FUNDO_CABECALHO, PRETO);
        doc
          .font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(PRETO)
          .text(col.title, colX + 4, gridHeaderTop + 3, { width: colW - 8, align: "center" });
        doc
          .font("Helvetica-Oblique")
          .fontSize(6.5)
          .fillColor(PRETO)
          .text(col.sub, colX + 4, gridHeaderTop + 14, { width: colW - 8, align: "center" });
      });

      const contentTop = gridHeaderTop + gridHeaderH;
      const bottomLimit = PAGE_H - 20;
      const availableContentH = bottomLimit - contentTop;

      if (emBranco || listaAdequacoes.length === 0) {
        colHeaders.forEach((_, i) => {
          const colX = L + i * colW;
          doc.rect(colX, contentTop, colW, availableContentH).fillAndStroke("#ffffff", PRETO);
          const lineGap = 16;
          for (
            let ly = contentTop + lineGap;
            ly < contentTop + availableContentH - 4;
            ly += lineGap
          ) {
            doc
              .moveTo(colX + 3, ly)
              .lineTo(colX + colW - 3, ly)
              .strokeColor(CINZA_PAUTA)
              .lineWidth(0.5)
              .stroke();
          }
        });
        doc.y = contentTop + availableContentH;
      } else {
        const totalRows = listaAdequacoes.length;
        const fontSize = totalRows > 2 ? 7 : 7.5;
        const lineGap = totalRows > 2 ? 1.2 : 1.35;

        doc.font("Helvetica").fontSize(fontSize);
        const rowHeights = [];

        listaAdequacoes.forEach((itemAdeq) => {
          const c1 = cleanBulletText(itemAdeq.habilidades_prioritarias);
          const c2 = cleanBulletText(
            itemAdeq.conteudos_adaptados || itemAdeq.metodologias_estrategias
          );
          const c3 = cleanBulletText(
            itemAdeq.recursos_didaticos || itemAdeq.metodologias_estrategias
          );
          const c4 = cleanBulletText(itemAdeq.avaliacao_adaptada);

          const h1 =
            doc.heightOfString(c1, { width: colW - 12, lineGap }) + (totalRows > 1 ? 14 : 0);
          const h2 = doc.heightOfString(c2, { width: colW - 12, lineGap }) + 16;
          const h3 =
            doc.heightOfString(c3, { width: colW - 12, lineGap }) + (totalRows > 1 ? 14 : 0);
          const h4 =
            doc.heightOfString(c4, { width: colW - 12, lineGap }) + (totalRows > 1 ? 14 : 0);

          const maxH = Math.max(h1, h2, h3, h4, 45) + 14;
          rowHeights.push(maxH);
        });

        const totalRequiredH = rowHeights.reduce((a, b) => a + b, 0);
        let adjustedRowHeights = [...rowHeights];
        if (totalRequiredH < availableContentH) {
          const extraSpace = availableContentH - totalRequiredH;
          const extraPerRow = extraSpace / totalRows;
          adjustedRowHeights = rowHeights.map((h) => h + extraPerRow);
        }

        let currentY = contentTop;
        listaAdequacoes.forEach((itemAdeq, idx) => {
          const rowH = adjustedRowHeights[idx];
          const bimNome = (itemAdeq.bimestre || `${idx + 1}º Bimestre`).toUpperCase();

          const c1 = cleanBulletText(itemAdeq.habilidades_prioritarias);
          const c2 = cleanBulletText(
            itemAdeq.conteudos_adaptados || itemAdeq.metodologias_estrategias
          );
          const c3 = cleanBulletText(
            itemAdeq.recursos_didaticos || itemAdeq.metodologias_estrategias
          );
          const c4 = cleanBulletText(itemAdeq.avaliacao_adaptada);

          for (let i = 0; i < 4; i++) {
            const colX = L + i * colW;
            doc.rect(colX, currentY, colW, rowH).fillAndStroke("#ffffff", PRETO);
          }

          const col1X = L;
          let yCursor1 = currentY + 6;
          if (totalRows > 1) {
            doc
              .font("Helvetica-Bold")
              .fontSize(fontSize)
              .fillColor(PRETO)
              .text(`${bimNome}:`, col1X + 6, yCursor1, { width: colW - 12 });
            yCursor1 = doc.y + 2;
          }
          doc
            .font("Helvetica")
            .fontSize(fontSize)
            .fillColor(PRETO)
            .text(c1, col1X + 6, yCursor1, { width: colW - 12, align: "justify", lineGap });

          const col2X = L + colW;
          doc
            .font("Helvetica-Bold")
            .fontSize(fontSize)
            .fillColor(PRETO)
            .text(`${bimNome}:`, col2X + 6, currentY + 6, { width: colW - 12 });
          doc
            .font("Helvetica")
            .fontSize(fontSize)
            .fillColor(PRETO)
            .text(c2, col2X + 6, doc.y + 2, { width: colW - 12, align: "justify", lineGap });

          const col3X = L + 2 * colW;
          let yCursor3 = currentY + 6;
          if (totalRows > 1) {
            doc
              .font("Helvetica-Bold")
              .fontSize(fontSize)
              .fillColor(PRETO)
              .text(`${bimNome}:`, col3X + 6, yCursor3, { width: colW - 12 });
            yCursor3 = doc.y + 2;
          }
          doc
            .font("Helvetica")
            .fontSize(fontSize)
            .fillColor(PRETO)
            .text(c3, col3X + 6, yCursor3, { width: colW - 12, align: "justify", lineGap });

          const col4X = L + 3 * colW;
          let yCursor4 = currentY + 6;
          if (totalRows > 1) {
            doc
              .font("Helvetica-Bold")
              .fontSize(fontSize)
              .fillColor(PRETO)
              .text(`${bimNome}:`, col4X + 6, yCursor4, { width: colW - 12 });
            yCursor4 = doc.y + 2;
          }
          doc
            .font("Helvetica")
            .fontSize(fontSize)
            .fillColor(PRETO)
            .text(c4, col4X + 6, yCursor4, { width: colW - 12, align: "justify", lineGap });

          currentY += rowH;
        });

        doc.y = currentY;
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ─── 2. GERAÇÃO DO PDF INSTITUCIONAL WHITE-LABEL DE ADEQUAÇÃO CURRICULAR ──────
// Utilizado por Escolas Particulares (PRIVADA) e como ficha institucional própria da escola
// Aceita tanto (adequacaoId, escolaId) quanto ({ escolaId, alunoId, adequacaoId, anoLetivo, bimestre, disciplina, professorRegente, emBranco })
export async function gerarPdfAdequacaoCurricular(adequacaoIdOrOpts, escolaIdArg) {
  let opts = {};
  if (adequacaoIdOrOpts && typeof adequacaoIdOrOpts === "object") {
    opts = { ...adequacaoIdOrOpts };
  } else {
    opts = {
      adequacaoId: adequacaoIdOrOpts ? Number(adequacaoIdOrOpts) : null,
      escolaId: Number(escolaIdArg),
      emBranco: false,
    };
  }

  const escolaId = Number(opts.escolaId);
  let alunoId = opts.alunoId ? Number(opts.alunoId) : null;
  const adequacaoId = opts.adequacaoId ? Number(opts.adequacaoId) : null;
  let anoLetivo = Number(opts.anoLetivo) || new Date().getFullYear();
  let bimestre = opts.bimestre || "";
  let disciplina = opts.disciplina || "";
  let professorRegente = opts.professorRegente || "";
  const emBranco = Boolean(opts.emBranco);

  const perfil = await obterPerfilInstitucionalSalaRecursos(escolaId);
  const escola = perfil.escola || {};
  // Na ficha institucional white-label, se a escola for PRIVADA (ou não-SEEDF), usa exclusivamente a logomarca própria da escola
  const logos = await obterLogosSanitizadasEscola(escolaId, perfil.eh_publica_seedf);

  let aluno = null;
  let aeeCfg = null;
  let adeq = null;

  if (adequacaoId) {
    const [[adeqDb]] = await pool.query(
      `SELECT ac.*, t.nome AS turma_nome, t.turno AS turma_turno, t.serie AS turma_serie
         FROM aee_adequacoes_curriculares ac
         INNER JOIN alunos a ON a.id = ac.aluno_id
         LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.escola_id = ac.escola_id AND m.ano_letivo = ac.ano_letivo
         LEFT JOIN turmas t ON t.id = m.turma_id
        WHERE ac.id = ? AND ac.escola_id = ?
        LIMIT 1`,
      [adequacaoId, escolaId]
    );
    if (adeqDb) {
      adeq = adeqDb;
      alunoId = adeq.aluno_id;
      anoLetivo = adeq.ano_letivo || anoLetivo;
      bimestre = adeq.bimestre || bimestre;
      disciplina = adeq.disciplina || disciplina;
      professorRegente = adeq.professor_regente || professorRegente;
    }
  }

  if (alunoId) {
    const [[alunoDb]] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante,
              DATE_FORMAT(a.data_nascimento, '%Y-%m-%d') AS data_nascimento,
              t.id AS turma_id, t.nome AS turma_nome, t.turno AS turma_turno, t.serie AS turma_serie
         FROM alunos a
         LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.escola_id = a.escola_id AND m.ano_letivo = ?
         LEFT JOIN turmas t ON t.id = m.turma_id
        WHERE a.id = ? AND a.escola_id = ?
        LIMIT 1`,
      [anoLetivo, alunoId, escolaId]
    );
    aluno = alunoDb || null;

    if (aluno) {
      const [[cfgDb]] = await pool.query(
        "SELECT * FROM aee_alunos_config WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ? LIMIT 1",
        [alunoId, escolaId, anoLetivo]
      );
      aeeCfg = cfgDb || null;
    }
  }

  const targetPeriodoNum = getPeriodoNum(bimestre || adeq?.bimestre || "4");

  let listaAdequacoes = [];
  if (!emBranco && alunoId && disciplina) {
    const [allAdeqs] = await pool.query(
      `SELECT * FROM aee_adequacoes_curriculares
        WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ? AND disciplina = ?
        ORDER BY CASE
          WHEN bimestre LIKE '%1%' THEN 1
          WHEN bimestre LIKE '%2%' THEN 2
          WHEN bimestre LIKE '%3%' THEN 3
          WHEN bimestre LIKE '%4%' THEN 4
          ELSE 5
        END ASC`,
      [alunoId, escolaId, anoLetivo, disciplina]
    );
    listaAdequacoes = (allAdeqs || []).filter(
      (a) => getPeriodoNum(a.bimestre) <= targetPeriodoNum
    );
  }

  if (listaAdequacoes.length === 0 && adeq) {
    listaAdequacoes = [adeq];
  }

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        layout: "landscape",
        margins: { top: 22, bottom: 26, left: 26, right: 26 },
        bufferPages: true,
      });

      const pass = new PassThrough();
      const chunks = [];
      pass.on("data", (c) => chunks.push(c));
      pass.on("end", () => resolve(Buffer.concat(chunks)));
      pass.on("error", reject);
      doc.pipe(pass);

      const L = 26;
      const PW = 841.89 - L * 2;
      const PAGE_H = 595.28;

      // Força cabeçalho institucional limpo com a logomarca da própria unidade escolar
      const perfilWhiteLabel = { ...perfil, eh_publica_seedf: false };
      drawInstitutionalHeader(doc, escola, logos, perfilWhiteLabel, L, PW, true);

      // Faixa de Título Institucional
      const titleY = doc.y;
      doc.rect(L, titleY, PW, 20).fill(AZUL_ESCURO);
      doc
        .font("Helvetica-Bold")
        .fontSize(9.5)
        .fillColor("#ffffff")
        .text(
          `PLANO INSTITUCIONAL DE ADEQUAÇÃO CURRICULAR E FLEXIBILIZAÇÃO AVALIATIVA • ANO LETIVO ${anoLetivo}`,
          L + 8,
          titleY + 5,
          { width: PW - 16, align: "center", lineBreak: false }
        );
      doc.y = titleY + 24;

      // Quadro de Identificação Pedagógica e Legal (Sem exigir CID clínico — Decreto nº 12.686/2025 & LGPD)
      const boxY = doc.y;
      const boxH = 54;
      doc.rect(L, boxY, PW, boxH).fillAndStroke("#f8fafc", BORDA);

      const enquadramentoKey = aeeCfg?.enquadramento_legal || "ESTUDO_CASO_EM_AVALIACAO";
      const enquadramentoTxt = emBranco
        ? "________________________________________________________________"
        : ENQUADRAMENTO_LABELS[enquadramentoKey] || ENQUADRAMENTO_LABELS.ESTUDO_CASO_EM_AVALIACAO;

      const adaptacoesProvaTxt = emBranco
        ? "________________________________________________________________"
        : formatarResumoAdaptacoesProva(aeeCfg);

      // Linha 1
      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("ESTUDANTE:", L + 8, boxY + 6);
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(
          aluno?.estudante ||
            (emBranco ? "________________________________________________________" : "—"),
          L + 66,
          boxY + 6,
          { width: PW * 0.42, lineBreak: false }
        );

      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("MATRÍCULA:", L + PW * 0.52, boxY + 6);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(CINZA_TEXTO)
        .text(String(aluno?.codigo || (emBranco ? "__________" : "—")), L + PW * 0.52 + 56, boxY + 6);

      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("TURMA / TURNO:", L + PW * 0.68, boxY + 6);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(CINZA_TEXTO)
        .text(
          aluno?.turma_nome
            ? `${aluno.turma_nome} (${aluno.turma_turno || "—"})`
            : emBranco
            ? "________________"
            : "—",
          L + PW * 0.68 + 74,
          boxY + 6,
          { width: PW * 0.32 - 80, lineBreak: false }
        );

      // Linha 2
      const discNome =
        disciplina ||
        adeq?.disciplina ||
        (emBranco ? "______________________________" : "Geral / Multidisciplinar");
      const profNome =
        professorRegente ||
        adeq?.professor_regente ||
        (emBranco ? "______________________________" : "—");
      const vigenciaLabel = emBranco
        ? "Anual / Períodos Letivos"
        : listaAdequacoes.length > 1
        ? listaAdequacoes.map((a) => a.bimestre).join(" • ")
        : bimestre || adeq?.bimestre || `Ano Letivo ${anoLetivo}`;

      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("COMPONENTE:", L + 8, boxY + 19);
      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_TEXTO)
        .text(discNome, L + 74, boxY + 19, { width: PW * 0.26, lineBreak: false });

      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("DOCENTE:", L + PW * 0.36, boxY + 19);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(CINZA_TEXTO)
        .text(profNome, L + PW * 0.36 + 48, boxY + 19, { width: PW * 0.28, lineBreak: false });

      doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL_ESCURO).text("VIGÊNCIA:", L + PW * 0.68, boxY + 19);
      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(VERDE_ESCURO)
        .text(vigenciaLabel, L + PW * 0.68 + 48, boxY + 19, {
          width: PW * 0.32 - 54,
          lineBreak: false,
        });

      // Linha 3: Base Legal & Adaptações Avaliativas
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(AZUL_ESCURO).text("AMPARO LEGAL:", L + 8, boxY + 32);
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(CINZA_TEXTO)
        .text(enquadramentoTxt, L + 82, boxY + 32, { width: PW - 90, lineBreak: false });

      doc
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor(AZUL_ESCURO)
        .text("ACESSIBILIDADE & PROVAS:", L + 8, boxY + 43);
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(CINZA_TEXTO)
        .text(adaptacoesProvaTxt, L + 125, boxY + 43, { width: PW - 133, lineBreak: false });

      // Grade Institucional de 4 Colunas
      const gridTop = boxY + boxH + 6;
      const gridHeaderH = 30;
      const colW = PW / 4;

      const colHeaders = [
        {
          title: "1. Objetivos de Aprendizagem",
          sub: "Habilidades e metas prioritárias para o estudante",
        },
        {
          title: "2. Conteúdos e Unidades",
          sub: "Objetos de conhecimento flexibilizados no período",
        },
        {
          title: "3. Metodologias e Recursos",
          sub: "Estratégias didáticas, mediação e tecnologia assistiva",
        },
        {
          title: "4. Avaliação Adaptada",
          sub: "Instrumentos, tempo adicional e critérios qualitativos",
        },
      ];

      colHeaders.forEach((col, i) => {
        const colX = L + i * colW;
        doc.rect(colX, gridTop, colW, gridHeaderH).fillAndStroke("#eff6ff", AZUL_ESCURO);
        doc
          .font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(AZUL_ESCURO)
          .text(col.title, colX + 4, gridTop + 4, { width: colW - 8, align: "center" });
        doc
          .font("Helvetica-Oblique")
          .fontSize(6.5)
          .fillColor(CINZA_LABEL)
          .text(col.sub, colX + 4, gridTop + 15, { width: colW - 8, align: "center" });
      });

      const contentTop = gridTop + gridHeaderH;
      const signatureBlockH = 34;
      const bottomLimit = PAGE_H - 30 - signatureBlockH;
      const availableContentH = Math.max(120, bottomLimit - contentTop);

      if (emBranco || listaAdequacoes.length === 0) {
        colHeaders.forEach((_, i) => {
          const colX = L + i * colW;
          doc.rect(colX, contentTop, colW, availableContentH).fillAndStroke("#ffffff", BORDA);
          const pautaGap = 16;
          for (
            let ly = contentTop + pautaGap;
            ly < contentTop + availableContentH - 4;
            ly += pautaGap
          ) {
            doc
              .moveTo(colX + 4, ly)
              .lineTo(colX + colW - 4, ly)
              .strokeColor("#e2e8f0")
              .lineWidth(0.5)
              .stroke();
          }
        });
        doc.y = contentTop + availableContentH;
      } else {
        const totalRows = listaAdequacoes.length;
        const fontSize = totalRows > 2 ? 7 : 7.5;
        const lineGap = totalRows > 2 ? 1.15 : 1.3;

        doc.font("Helvetica").fontSize(fontSize);
        const rowHeights = listaAdequacoes.map((itemAdeq) => {
          const c1 = cleanBulletText(itemAdeq.habilidades_prioritarias);
          const c2 = cleanBulletText(
            itemAdeq.conteudos_adaptados || itemAdeq.metodologias_estrategias
          );
          const c3 = cleanBulletText(
            itemAdeq.recursos_didaticos || itemAdeq.metodologias_estrategias
          );
          const c4 = cleanBulletText(itemAdeq.avaliacao_adaptada);

          const h1 = doc.heightOfString(c1, { width: colW - 12, lineGap }) + 16;
          const h2 = doc.heightOfString(c2, { width: colW - 12, lineGap }) + 16;
          const h3 = doc.heightOfString(c3, { width: colW - 12, lineGap }) + 16;
          const h4 = doc.heightOfString(c4, { width: colW - 12, lineGap }) + 16;

          return Math.max(h1, h2, h3, h4, 42) + 10;
        });

        const totalRequiredH = rowHeights.reduce((a, b) => a + b, 0);
        let adjustedRowHeights = [...rowHeights];
        if (totalRequiredH < availableContentH) {
          const extraPerRow = (availableContentH - totalRequiredH) / totalRows;
          adjustedRowHeights = rowHeights.map((h) => h + extraPerRow);
        }

        let currentY = contentTop;
        listaAdequacoes.forEach((itemAdeq, idx) => {
          const rowH = adjustedRowHeights[idx];
          const perLabel = String(itemAdeq.bimestre || `${idx + 1}ª Etapa`).toUpperCase();

          // Quebra de página automática se exceder o limite da folha
          if (currentY + rowH > PAGE_H - 34 && idx > 0) {
            doc.addPage();
            drawInstitutionalHeader(doc, escola, logos, perfilWhiteLabel, L, PW, true);
            currentY = doc.y + 4;
          }

          const colsText = [
            cleanBulletText(itemAdeq.habilidades_prioritarias),
            cleanBulletText(itemAdeq.conteudos_adaptados || itemAdeq.metodologias_estrategias),
            cleanBulletText(itemAdeq.recursos_didaticos || itemAdeq.metodologias_estrategias),
            cleanBulletText(itemAdeq.avaliacao_adaptada),
          ];

          for (let i = 0; i < 4; i++) {
            const colX = L + i * colW;
            doc.rect(colX, currentY, colW, rowH).fillAndStroke("#ffffff", BORDA);
            doc
              .font("Helvetica-Bold")
              .fontSize(fontSize)
              .fillColor(AZUL_ESCURO)
              .text(`${perLabel}:`, colX + 6, currentY + 5, { width: colW - 12 });
            doc
              .font("Helvetica")
              .fontSize(fontSize)
              .fillColor(CINZA_TEXTO)
              .text(colsText[i], colX + 6, doc.y + 1.5, {
                width: colW - 12,
                align: "left",
                lineGap,
              });
          }

          currentY += rowH;
        });

        doc.y = currentY;
      }

      // Linhas de Assinatura Institucional
      const sigY = PAGE_H - 44;
      const sigW = (PW - 60) / 3;
      const sigLabels = [
        "Professor(a) Regente",
        "Atendimento Educacional Especializado (AEE)",
        "Coordenação Pedagógica / Direção",
      ];
      sigLabels.forEach((lbl, idx) => {
        const sx = L + idx * (sigW + 30);
        doc.moveTo(sx, sigY).lineTo(sx + sigW, sigY).strokeColor(CINZA_LABEL).lineWidth(0.6).stroke();
        doc
          .font("Helvetica")
          .fontSize(7)
          .fillColor(CINZA_LABEL)
          .text(lbl, sx, sigY + 3, { width: sigW, align: "center", lineBreak: false });
      });

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        drawInstitutionalFooter(doc, i + 1, perfilWhiteLabel, escola, L, PW, PAGE_H);
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ─── 3. GERAÇÃO DO PDF DE PRONTUÁRIO COMPLETO DO ALUNO AEE (MULTI-REDE) ─────────
export async function gerarPdfProntuarioAEE(
  alunoId,
  escolaId,
  anoLetivo = new Date().getFullYear()
) {
  const perfil = await obterPerfilInstitucionalSalaRecursos(escolaId);
  const logos = await obterLogosSanitizadasEscola(escolaId, perfil.eh_publica_seedf);

  const [[aluno]] = await pool.query(
    `SELECT a.id, a.codigo, a.estudante,
            DATE_FORMAT(a.data_nascimento, '%Y-%m-%d') AS data_nascimento,
            a.sexo, a.atendimento_diferencial,
            t.nome AS turma_nome, t.turno AS turma_turno, t.serie AS turma_serie,
            e.nome AS escola_nome, e.apelido AS escola_apelido, e.cidade AS escola_cidade,
            e.estado AS escola_estado, e.endereco AS escola_endereco, e.cnpj AS escola_cnpj,
            e.codigo_inep AS escola_codigo_inep
       FROM alunos a
       INNER JOIN escolas e ON e.id = a.escola_id
       LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.escola_id = a.escola_id AND m.ano_letivo = ?
       LEFT JOIN turmas t ON t.id = m.turma_id
      WHERE a.id = ? AND a.escola_id = ?
      LIMIT 1`,
    [anoLetivo, alunoId, escolaId]
  );

  if (!aluno) throw new Error("Estudante não encontrado.");

  const [laudos] = await pool.query(
    `SELECT tipo_documento, titulo, cid, diagnostico, medico_nome, medico_crm,
            medico_especialidade, DATE_FORMAT(data_laudo, '%Y-%m-%d') AS data_laudo, medicamentos
       FROM aee_laudos
      WHERE aluno_id = ? AND escola_id = ?
      ORDER BY id DESC`,
    [alunoId, escolaId]
  );

  const [[cfg]] = await pool.query(
    `SELECT *
       FROM aee_alunos_config
      WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ?
      LIMIT 1`,
    [alunoId, escolaId, anoLetivo]
  );

  const [[pdi]] = await pool.query(
    `SELECT *
       FROM aee_pdi
      WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ?
      LIMIT 1`,
    [alunoId, escolaId, anoLetivo]
  );

  const [adequacoes] = await pool.query(
    `SELECT disciplina, bimestre, professor_regente, habilidades_prioritarias,
            metodologias_estrategias, recursos_didaticos, avaliacao_adaptada
       FROM aee_adequacoes_curriculares
      WHERE aluno_id = ? AND escola_id = ? AND ano_letivo = ?
      ORDER BY bimestre, disciplina`,
    [alunoId, escolaId, anoLetivo]
  );

  const [atendimentos] = await pool.query(
    `SELECT DATE_FORMAT(data_atendimento, '%Y-%m-%d') AS data_atendimento,
            presenca, tipo_sessao, atividades_realizadas, evolucao_observacoes, registrado_por
       FROM aee_atendimentos
      WHERE aluno_id = ? AND escola_id = ?
      ORDER BY data_atendimento DESC
      LIMIT 20`,
    [alunoId, escolaId]
  );

  const escola = {
    nome: aluno.escola_nome,
    apelido: aluno.escola_apelido,
    cidade: aluno.escola_cidade,
    estado: aluno.escola_estado,
    endereco: aluno.escola_endereco,
    cnpj: aluno.escola_cnpj,
    codigo_inep: aluno.escola_codigo_inep,
  };

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 30, bottom: 40, left: 36, right: 36 },
        bufferPages: true,
      });

      const pass = new PassThrough();
      const chunks = [];
      pass.on("data", (c) => chunks.push(c));
      pass.on("end", () => resolve(Buffer.concat(chunks)));
      pass.on("error", reject);
      doc.pipe(pass);

      const L = 36;
      const R = 36;
      const PW = 595.28 - L - R;
      const PAGE_H = 841.89;

      const checkPageBreak = (neededHeight) => {
        if (doc.y + neededHeight > PAGE_H - 50) {
          doc.addPage();
        }
      };

      // 1. Cabeçalho Institucional Multi-Rede
      drawInstitutionalHeader(doc, escola, logos, perfil, L, PW, false);

      // 2. Título
      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .fillColor(AZUL_ESCURO)
        .text("PRONTUÁRIO INTEGRADO — INCLUSÃO ESCOLAR E AEE", L, doc.y, {
          width: PW,
          align: "center",
        });
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(VERDE_ESCURO)
        .text(`RELATÓRIO INSTITUCIONAL DO ESTUDANTE • ANO LETIVO ${anoLetivo}`, L, doc.y + 2, {
          width: PW,
          align: "center",
        });
      doc.y += 10;

      // 3. Identificação
      doc.rect(L, doc.y, PW, 15).fillAndStroke("#f1f5f9", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(AZUL_ESCURO)
        .text("1. IDENTIFICAÇÃO DO ESTUDANTE", L + 6, doc.y + 3);
      doc.y += 18;

      const infoBoxY = doc.y;
      doc.rect(L, infoBoxY, PW, 58).fillAndStroke("#ffffff", BORDA);

      doc.font("Helvetica-Bold").fontSize(8).fillColor(CINZA_LABEL).text("Nome:", L + 8, infoBoxY + 6);
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(aluno.estudante, L + 40, infoBoxY + 6);

      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Matrícula:", L + PW * 0.65, infoBoxY + 6);
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(String(aluno.codigo || "—"), L + PW * 0.65 + 48, infoBoxY + 6);

      doc.font("Helvetica-Bold").fontSize(8).fillColor(CINZA_LABEL).text("Turma:", L + 8, infoBoxY + 22);
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(`${aluno.turma_nome || "—"} (${aluno.turma_turno || "—"})`, L + 44, infoBoxY + 22);

      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Nascimento:", L + PW * 0.65, infoBoxY + 22);
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(formatDate(aluno.data_nascimento), L + PW * 0.65 + 60, infoBoxY + 22);

      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Atendimento:", L + 8, infoBoxY + 38);
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor(CINZA_TEXTO)
        .text(
          `${cfg?.tipo_atendimento || "Acompanhamento Pedagógico / AEE"} (${cfg?.turno_atendimento || "Contraturno"}) • Especialista: ${cfg?.professor_aee || "—"}`,
          L + 70,
          infoBoxY + 38,
          { width: PW - 78, lineBreak: false }
        );

      doc.y = infoBoxY + 68;

      // 4. Enquadramento Legal (PNEEI / Lei 14.254) e Acessibilidade (Lei 15.100/2025)
      doc.rect(L, doc.y, PW, 15).fillAndStroke("#f1f5f9", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(AZUL_ESCURO)
        .text("2. ENQUADRAMENTO LEGAL, PROVAS ADAPTADAS E ACESSIBILIDADE", L + 6, doc.y + 3);
      doc.y += 18;

      const legalBoxY = doc.y;
      const enquadKey = cfg?.enquadramento_legal || "ESTUDO_CASO_EM_AVALIACAO";
      const enquadTexto =
        ENQUADRAMENTO_LABELS[enquadKey] || ENQUADRAMENTO_LABELS.ESTUDO_CASO_EM_AVALIACAO;
      const lei15100Ativa = Number(cfg?.autoriza_dispositivo_assistivo_lei_15100) === 1;

      doc.rect(L, legalBoxY, PW, 62).fillAndStroke("#ffffff", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Enquadramento:", L + 8, legalBoxY + 6);
      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(AZUL_ESCURO)
        .text(
          cfg?.subcategoria_transtorno
            ? `${enquadTexto} • [${cfg.subcategoria_transtorno}]`
            : enquadTexto,
          L + 82,
          legalBoxY + 6,
          { width: PW - 90, lineBreak: false }
        );

      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Provas / Avaliações:", L + 8, legalBoxY + 24);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(CINZA_TEXTO)
        .text(formatarResumoAdaptacoesProva(cfg), L + 96, legalBoxY + 24, {
          width: PW - 104,
          lineBreak: false,
        });

      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(CINZA_LABEL)
        .text("Lei nº 15.100/2025:", L + 8, legalBoxY + 42);
      doc
        .font("Helvetica-Bold")
        .fontSize(8)
        .fillColor(lei15100Ativa ? VERDE_ESCURO : CINZA_TEXTO)
        .text(
          lei15100Ativa
            ? `AUTORIZADO — Exceção legal p/ dispositivo assistivo ou saúde (${cfg?.finalidade_dispositivo_lei_15100 || "Art. 3º, II e III"})`
            : "Sem exceção específica de porte de dispositivo eletrônico cadastrada",
          L + 96,
          legalBoxY + 42,
          { width: PW - 104, lineBreak: false }
        );

      doc.y = legalBoxY + 72;

      // 5. Estudo de Caso & Documentos Comprobatórios (PNEEI — laudo clínico não condicionante)
      doc.rect(L, doc.y, PW, 15).fillAndStroke("#f1f5f9", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(AZUL_ESCURO)
        .text("3. ESTUDO DE CASO E DOCUMENTOS COMPROBATÓRIOS", L + 6, doc.y + 3);
      doc.y += 18;

      if (pdi?.estudo_caso_pedagogico || pdi?.diagnostico_pedagogico) {
        const sinteseEstudo = String(
          pdi.estudo_caso_pedagogico || pdi.diagnostico_pedagogico
        ).slice(0, 320);
        const ecBoxY = doc.y;
        doc.rect(L, ecBoxY, PW, 38).fillAndStroke("#f8fafc", BORDA);
        doc
          .font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(VERDE_ESCURO)
          .text("Síntese do Estudo de Caso / PDI:", L + 8, ecBoxY + 5);
        doc
          .font("Helvetica")
          .fontSize(7.5)
          .fillColor(CINZA_TEXTO)
          .text(sinteseEstudo, L + 8, ecBoxY + 17, { width: PW - 16, height: 18 });
        doc.y = ecBoxY + 42;
      }

      if (laudos.length === 0) {
        const emptyLaudoY = doc.y;
        doc.rect(L, emptyLaudoY, PW, 26).fillAndStroke("#ffffff", BORDA);
        doc
          .font("Helvetica-Oblique")
          .fontSize(7.8)
          .fillColor(CINZA_LABEL)
          .text(
            "Atendimento assegurado por Estudo de Caso Pedagógico (Decreto nº 12.686/2025, Portaria MEC nº 421/2026 e Nota Técnica MEC nº 04/2014 — laudo clínico fechado não condicionante).",
            L + 8,
            emptyLaudoY + 5,
            { width: PW - 16 }
          );
        doc.y = emptyLaudoY + 32;
      } else {
        laudos.forEach((l) => {
          checkPageBreak(42);
          const lBoxY = doc.y;
          doc.rect(L, lBoxY, PW, 36).fillAndStroke("#ffffff", BORDA);
          const cabLaudo = l.cid
            ? `${l.tipo_documento || "Documento"} — CID ${l.cid}: ${l.diagnostico || l.titulo || ""}`
            : `${l.tipo_documento || "Documento"}: ${l.titulo || l.diagnostico || "Registro pedagógico/clínico"}`;
          doc
            .font("Helvetica-Bold")
            .fontSize(8.2)
            .fillColor(AZUL_ESCURO)
            .text(cabLaudo, L + 8, lBoxY + 6, { width: PW - 16, lineBreak: false });
          doc
            .font("Helvetica")
            .fontSize(7.5)
            .fillColor(CINZA_LABEL)
            .text(
              `Profissional: ${l.medico_nome || "—"} (Reg: ${l.medico_crm || "—"}) • Especialidade: ${l.medico_especialidade || "—"} • Emissão: ${formatDate(l.data_laudo)}`,
              L + 8,
              lBoxY + 20,
              { width: PW - 16, lineBreak: false }
            );
          doc.y = lBoxY + 40;
        });
      }

      // 6. Adequações Registradas
      checkPageBreak(50);
      doc.rect(L, doc.y, PW, 15).fillAndStroke("#f1f5f9", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(AZUL_ESCURO)
        .text(`4. ADEQUAÇÕES CURRICULARES (${adequacoes.length} cadastradas no ano)`, L + 6, doc.y + 3);
      doc.y += 18;

      if (adequacoes.length === 0) {
        const adEmptyY = doc.y;
        doc.rect(L, adEmptyY, PW, 22).fillAndStroke("#ffffff", BORDA);
        doc
          .font("Helvetica-Oblique")
          .fontSize(8)
          .fillColor(CINZA_LABEL)
          .text("Nenhuma adequação curricular registrada para este ano letivo.", L + 8, adEmptyY + 6);
        doc.y = adEmptyY + 28;
      } else {
        adequacoes.forEach((ad) => {
          checkPageBreak(40);
          const aBoxY = doc.y;
          doc.rect(L, aBoxY, PW, 32).fillAndStroke("#ffffff", BORDA);
          doc
            .font("Helvetica-Bold")
            .fontSize(8)
            .fillColor(AZUL_ESCURO)
            .text(`${ad.bimestre} — ${ad.disciplina}`, L + 8, aBoxY + 5);
          doc
            .font("Helvetica")
            .fontSize(7.5)
            .fillColor(CINZA_LABEL)
            .text(
              `Docente: ${ad.professor_regente || "—"} • Objetivos: ${String(ad.habilidades_prioritarias || "—").replace(/\s+/g, " ").slice(0, 78)}...`,
              L + 8,
              aBoxY + 18,
              { width: PW - 16, lineBreak: false }
            );
          doc.y = aBoxY + 36;
        });
      }

      // 7. Atendimentos Recentes
      checkPageBreak(50);
      doc.rect(L, doc.y, PW, 15).fillAndStroke("#f1f5f9", BORDA);
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(AZUL_ESCURO)
        .text(`5. REGISTRO RECENTE DE ATENDIMENTOS (Últimos ${atendimentos.length})`, L + 6, doc.y + 3);
      doc.y += 18;

      if (atendimentos.length === 0) {
        const atEmptyY = doc.y;
        doc.rect(L, atEmptyY, PW, 22).fillAndStroke("#ffffff", BORDA);
        doc
          .font("Helvetica-Oblique")
          .fontSize(8)
          .fillColor(CINZA_LABEL)
          .text("Nenhum atendimento registrado até o momento.", L + 8, atEmptyY + 6);
        doc.y = atEmptyY + 28;
      } else {
        atendimentos.forEach((at) => {
          checkPageBreak(35);
          const atBoxY = doc.y;
          doc.rect(L, atBoxY, PW, 30).fillAndStroke("#ffffff", BORDA);
          const presencaBadge = Number(at.presenca) === 1 ? "PRESENTE" : "FALTOU";
          doc
            .font("Helvetica-Bold")
            .fontSize(7.5)
            .fillColor(Number(at.presenca) === 1 ? VERDE_ESCURO : "#b91c1c")
            .text(
              `[${presencaBadge}] ${formatDate(at.data_atendimento)} — ${at.tipo_sessao || "Individual"} (${at.registrado_por || "AEE"})`,
              L + 8,
              atBoxY + 5
            );
          doc
            .font("Helvetica")
            .fontSize(7.5)
            .fillColor(CINZA_TEXTO)
            .text(
              `Atividades: ${String(at.atividades_realizadas || "—").replace(/\s+/g, " ").slice(0, 95)}`,
              L + 8,
              atBoxY + 16,
              { width: PW - 16, lineBreak: false }
            );
          doc.y = atBoxY + 34;
        });
      }

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        drawInstitutionalFooter(doc, i + 1, perfil, escola, L, PW, PAGE_H);
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
