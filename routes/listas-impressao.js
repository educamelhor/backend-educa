// routes/listas-impressao.js
// ============================================================================
// Gera PDF das listas de impressão (Assinatura Prova, Chamada, etc.)
// Cabeçalho institucional idêntico ao Relatório de Registros Disciplinares.
// ============================================================================

import { Router } from "express";
import PDFDocument from "pdfkit";
import { PassThrough } from "stream";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";
import pool from "../db.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import {
  reconciliarNotasComModulacao,
  sincronizarDiarioParaBoletim,
  consolidarNotasDaTurma,
  consolidarRegistrosNotasTurma,
} from "../utils/disciplinasHelper.js";

const router = Router();
const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Helpers ────────────────────────────────────────────────────────────
function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

function bimestreCalendarioPadrao() {
  const m = new Date().getMonth() + 1;
  if (m === 4 || m === 5) return 1;
  if (m === 6 || m === 7 || m === 8) return 2;
  if (m === 9 || m === 10) return 3;
  if (m === 11 || m === 12) return 4;
  return 1;
}

function extrairNumeroBimestre(bimRaw, fallbackNum = bimestreCalendarioPadrao()) {
  const m = String(bimRaw || "").match(/([1-4])/);
  return m ? Number(m[1]) : fallbackNum;
}

async function obterBimestreAtualEscola(escola_id, anoLetivo = anoLetivoPadrao()) {
  const fallback = bimestreCalendarioPadrao();
  if (!escola_id) return fallback;
  try {
    const [rows] = await pool.query(
      `SELECT numero,
              DATE_FORMAT(data_inicio, '%Y-%m-%d') AS data_inicio,
              DATE_FORMAT(data_fim, '%Y-%m-%d') AS data_fim
         FROM governanca_ano_letivo_periodos
        WHERE escola_id = ? AND ano_letivo = ? AND tipo = 'bimestre'
        ORDER BY numero ASC`,
      [escola_id, anoLetivo]
    );
    if (!rows || rows.length === 0) return fallback;

    const hojeIso = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
    }).format(new Date());

    const vigente = rows.find(
      (r) => r.data_inicio && r.data_fim && hojeIso >= r.data_inicio && hojeIso <= r.data_fim
    );
    if (vigente && Number(vigente.numero) >= 1 && Number(vigente.numero) <= 4) {
      return Number(vigente.numero);
    }

    const iniciados = rows.filter((r) => r.data_inicio && hojeIso >= r.data_inicio);
    if (iniciados.length > 0) {
      const ultimo = Number(iniciados[iniciados.length - 1].numero);
      if (ultimo >= 1 && ultimo <= 4) return ultimo;
    }
  } catch {
    // Fallback silencioso para calendário padrão se a tabela não existir ou oscilar
  }
  return fallback;
}

const round2Pdf = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

function calcularPontosFaltantesPdf(media, soma) {
  if (media === null || media === undefined || Number.isNaN(Number(media))) return null;
  const mediaR = round2Pdf(media);
  if (mediaR >= 5.0) return 0;
  const somaAtual = soma !== undefined && soma !== null ? Number(soma) : mediaR * 4;
  return round2Pdf(Math.max(0.01, 20.0 - somaAtual));
}

function drawCheckmarkPdf(doc, x, y, size = 7.5, color = "#15803d") {
  doc.save();
  doc.lineWidth(1.5).strokeColor(color).lineCap("round").lineJoin("round");
  doc
    .moveTo(x, y + size * 0.52)
    .lineTo(x + size * 0.36, y + size * 0.88)
    .lineTo(x + size, y + size * 0.16)
    .stroke();
  doc.restore();
}

function drawGoldMedalPdf(doc, cx, cy, r = 3.2) {
  doc.save();
  doc.circle(cx, cy, r).fillAndStroke("#facc15", "#ca8a04");
  doc.circle(cx, cy, r * 0.45).fill("#fef08a");
  doc.restore();
}

async function consolidarNotasAteBimestre(poolDb, { escola_id, turma_id, alunoIds, ano, bimestreAte }) {
  if (!alunoIds || alunoIds.length === 0) {
    return { disciplinas: [], mediasMap: {}, somasMap: {} };
  }

  if (!bimestreAte || Number(bimestreAte) >= 4) {
    let res = await consolidarNotasDaTurma(poolDb, {
      escola_id,
      turma_id,
      alunoIds,
      ano,
      incluirModulacaoSemNota: false,
    });
    if (!res.disciplinas || res.disciplinas.length === 0) {
      res = await consolidarNotasDaTurma(poolDb, {
        escola_id,
        turma_id,
        alunoIds,
        ano,
        incluirModulacaoSemNota: true,
      });
    }
    return res;
  }

  const placeholders = alunoIds.map(() => "?").join(",");
  const paramsNotas = [...alunoIds, ano, Number(bimestreAte)];

  const queryCatalogo = async () => {
    try {
      const [rows] = await poolDb.query(
        `SELECT id, nome, nome_oficial, abreviatura, mesclada_em, escola_id FROM disciplinas WHERE escola_id = ?`,
        [escola_id]
      );
      return rows;
    } catch {
      const [rows] = await poolDb.query(
        `SELECT id, nome, nome_oficial, abreviatura, NULL AS mesclada_em, escola_id FROM disciplinas WHERE escola_id = ?`,
        [escola_id]
      );
      return rows;
    }
  };

  const queryModulacao = async () => {
    try {
      const [rows] = await poolDb.query(
        `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura, d.mesclada_em, d.escola_id
           FROM modulacao mo
           JOIN disciplinas d ON d.id = mo.disciplina_id
          WHERE mo.turma_id = ? AND mo.escola_id = ?`,
        [turma_id, escola_id]
      );
      return rows;
    } catch {
      return [];
    }
  };

  const queryCargas = async () => {
    try {
      const [rows] = await poolDb.query(
        `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura, d.mesclada_em, d.escola_id
           FROM turma_cargas tc
           JOIN disciplinas d ON d.id = tc.disciplina_id
          WHERE tc.turma_id = ? AND d.escola_id = ?`,
        [turma_id, escola_id]
      );
      return rows;
    } catch {
      return [];
    }
  };

  const queryNotasAte = async () => {
    try {
      const [rows] = await poolDb.query(
        `SELECT n.id, n.escola_id AS nota_escola_id, n.aluno_id, n.bimestre, n.disciplina_id,
                n.nota, n.faltas, n.data_lancamento,
                d.nome AS disc_nome, d.nome_oficial AS disc_nome_oficial,
                d.abreviatura AS disc_abreviatura, d.mesclada_em AS disc_mesclada_em,
                d.escola_id AS disc_escola_id
           FROM notas n
           JOIN disciplinas d ON d.id = n.disciplina_id
          WHERE n.aluno_id IN (${placeholders})
            AND n.ano = ?
            AND n.nota IS NOT NULL
            AND n.bimestre <= ?`,
        paramsNotas
      );
      return rows;
    } catch {
      const [rows] = await poolDb.query(
        `SELECT n.id, n.escola_id AS nota_escola_id, n.aluno_id, n.bimestre, n.disciplina_id,
                n.nota, n.faltas, n.data_lancamento,
                d.nome AS disc_nome, d.nome_oficial AS disc_nome_oficial,
                d.abreviatura AS disc_abreviatura, NULL AS disc_mesclada_em,
                d.escola_id AS disc_escola_id
           FROM notas n
           JOIN disciplinas d ON d.id = n.disciplina_id
          WHERE n.aluno_id IN (${placeholders})
            AND n.ano = ?
            AND n.nota IS NOT NULL
            AND n.bimestre <= ?`,
        paramsNotas
      );
      return rows;
    }
  };

  const [catalogoEscola, modDiscs, cargasDiscs, rawNotas] = await Promise.all([
    queryCatalogo(),
    queryModulacao(),
    queryCargas(),
    queryNotasAte(),
  ]);

  let res = consolidarRegistrosNotasTurma({
    escola_id,
    catalogoEscola,
    modDiscs,
    cargasDiscs,
    rawNotas,
    incluirModulacaoSemNota: false,
  });
  if (!res.disciplinas || res.disciplinas.length === 0) {
    res = consolidarRegistrosNotasTurma({
      escola_id,
      catalogoEscola,
      modDiscs,
      cargasDiscs,
      rawNotas,
      incluirModulacaoSemNota: true,
    });
  }
  return res;
}

function fmtDataBr(iso) {
  if (!iso) return "—";
  // Evita problema de fuso: split direto na string YYYY-MM-DD
  const parts = String(iso).split("-");
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return String(iso);
}

// ══════════════════════════════════════════════════════════════════════════
// Rota POR TURNO: GET /api/listas-impressao/por-turno/:turno
// Gera PDF unificado com TODAS as turmas de um turno.
// Cada turma inicia em nova página com cabeçalho institucional completo.
// ══════════════════════════════════════════════════════════════════════════
router.get("/por-turno/:turno", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const turnoParam = decodeURIComponent(req.params.turno);
    const {
      tipo = "assinatura_prova",
      titulo: tituloParam,
      data: dataParam,
      linhas: linhasParam,
    } = req.query;

    const anoLetivo = anoLetivoPadrao();

    // ── Dados da escola ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade, estado FROM escolas WHERE id = ?",
      [escola_id]
    );

    // ── Todas as turmas do turno ──
    const [turmasRaw] = await pool.query(
      "SELECT id, nome, turno, ano, serie FROM turmas WHERE escola_id = ? AND ano = ? AND turno = ? ORDER BY nome ASC",
      [escola_id, anoLetivo, turnoParam]
    );
    if (!turmasRaw.length) return res.status(404).json({ error: "Nenhuma turma encontrada para este turno." });

    // ── Buscar alunos de cada turma ──
    const turmasComAlunos = [];
    for (const turma of turmasRaw) {
      const [alunos] = await pool.query(
        `SELECT a.id, a.codigo, a.estudante
         FROM matriculas m
         INNER JOIN alunos a ON a.id = m.aluno_id
         WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
         ORDER BY a.estudante ASC`,
        [turma.id, escola_id, anoLetivo]
      );
      turmasComAlunos.push({ turma, alunos });
    }

    const TITULOS_PADRAO = {
      assinatura_prova: "LISTA DE ASSINATURA — PROVA",
      chamada: "LISTA DE CHAMADA",
      assinatura_geral: "LISTA DE ASSINATURA — GERAL",
      branco: "LISTA EM BRANCO",
    };

    const titulo = tituloParam
      ? tituloParam.toUpperCase()
      : TITULOS_PADRAO[tipo] || "LISTA PARA IMPRESSÃO";

    const dataAplicacao =
      dataParam ||
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const dataFormatada = fmtDataBr(dataAplicacao);
    const qtdLinhas = Number(linhasParam) || 30;

    // ── Logos ──
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════
    // GERAR PDF UNIFICADO
    // ══════════════════════════════════════════════════════════════════
    const L = 40;
    const R = 40;
    const PW = 595.28 - L - R;
    const PAGE_H = 841.89;
    const FOOTER_Y = PAGE_H - 25;
    const MAX_Y = FOOTER_Y - 15;

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 30, bottom: 0, left: L, right: R },
      autoFirstPage: false,
      info: {
        Title: `${titulo} — ${turnoParam} (Todas as turmas)`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: titulo,
      },
    });

    res.setHeader("Content-Type", "application/pdf");
    const nomeArquivo = `lista_${tipo}_${turnoParam.replace(/\s+/g, "_")}_todas_turmas.pdf`;
    res.setHeader("Content-Disposition", `inline; filename="${nomeArquivo}"`);

    const pdfChunks = [];
    const { PassThrough } = await import("stream");
    const passThrough = new PassThrough();
    passThrough.on("data", (chunk) => pdfChunks.push(chunk));
    doc.pipe(passThrough);

    let pageNum = 0;

    // ── Cores ──
    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555";

    // ── Funções auxiliares ──
    function drawFooterTurno(turmaLabel) {
      doc
        .font("Helvetica")
        .fontSize(6.5)
        .fillColor("#aaa")
        .text(
          `${titulo} • ${turmaLabel} • ${turnoParam} • Documento gerado pelo EDUCA.MELHOR • Página ${pageNum}`,
          L,
          FOOTER_Y,
          { width: PW, align: "center", lineBreak: false }
        );
    }

    function ensureSpaceTurno(needed, turmaLabel) {
      if (doc.y + needed > MAX_Y) {
        drawFooterTurno(turmaLabel);
        doc.addPage();
        pageNum++;
        doc.y = 30;
      }
    }

    // ══════════════════════════════════════════════════════════════════
    // CAPA DO TURNO (primeira página premium)
    // ══════════════════════════════════════════════════════════════════
    doc.addPage();
    pageNum++;

    // Fundo decorativo gradiente simulado
    doc.rect(0, 0, 595.28, 841.89).fill("#f8fafc");
    // Barra superior
    doc.rect(0, 0, 595.28, 6).fill(COR_DOURADO);
    doc.rect(0, 6, 595.28, 3).fill(COR_AZUL);

    // Logos centralizados
    const logoSize = 72;
    if (hasLogoLeft) {
      doc.image(logoLeft, 595.28 / 2 - logoSize - 30, 80, { width: logoSize, height: logoSize });
    }
    if (hasLogoRight) {
      doc.image(logoRight, 595.28 / 2 + 30, 80, { width: logoSize, height: logoSize });
    }

    // Textos da capa
    let capY = 175;
    doc.font("Helvetica-Bold").fontSize(11).fillColor(COR_AZUL)
      .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", 0, capY, { width: 595.28, align: "center" });
    capY += 16;
    doc.font("Helvetica-Bold").fontSize(10).fillColor(COR_AZUL)
      .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, 0, capY, { width: 595.28, align: "center" });
    capY += 16;
    const escolaNomeCapa = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
    doc.font("Helvetica-Bold").fontSize(11).fillColor(COR_AZUL)
      .text(escolaNomeCapa.toUpperCase(), 0, capY, { width: 595.28, align: "center" });
    capY += 14;
    doc.font("Helvetica").fontSize(8).fillColor(COR_CINZA)
      .text(escola?.endereco || "", 0, capY, { width: 595.28, align: "center" });

    // Linhas decorativas
    capY += 20;
    doc.moveTo(120, capY).lineTo(595.28 - 120, capY).strokeColor(COR_DOURADO).lineWidth(2.5).stroke();
    capY += 5;
    doc.moveTo(120, capY).lineTo(595.28 - 120, capY).strokeColor(COR_AZUL).lineWidth(1).stroke();

    // Título principal
    capY += 35;
    doc.font("Helvetica-Bold").fontSize(22).fillColor(COR_AZUL)
      .text(titulo, 0, capY, { width: 595.28, align: "center" });

    // Badge turno
    capY += 45;
    const badgeW = 240;
    const badgeH = 40;
    const badgeX = (595.28 - badgeW) / 2;
    doc.roundedRect(badgeX, capY, badgeW, badgeH, 8).fill(COR_AZUL);
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#fff")
      .text(`TURNO ${turnoParam.toUpperCase()}`, badgeX, capY + 11, { width: badgeW, align: "center" });

    // Resumo
    capY += badgeH + 40;

    const totalAlunos = turmasComAlunos.reduce((acc, t) => acc + t.alunos.length, 0);

    // Card de resumo
    const cardW = 360;
    const cardX = (595.28 - cardW) / 2;
    const cardH = 110;
    doc.roundedRect(cardX, capY, cardW, cardH, 6).fill("#f0f4ff");
    doc.roundedRect(cardX, capY, cardW, cardH, 6).strokeColor("#c7d2fe").lineWidth(0.8).stroke();

    doc.font("Helvetica-Bold").fontSize(10).fillColor(COR_AZUL)
      .text("RESUMO DO TURNO", cardX, capY + 12, { width: cardW, align: "center" });

    const resumoY = capY + 32;
    const resumoItems = [
      { label: "Turmas:", value: `${turmasComAlunos.length} turma(s)` },
      { label: "Total de Alunos:", value: `${totalAlunos} aluno(s)` },
      { label: "Data:", value: dataFormatada },
      { label: "Ano Letivo:", value: String(anoLetivo) },
    ];

    resumoItems.forEach((item, i) => {
      const ry = resumoY + i * 17;
      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text(item.label, cardX + 40, ry, { width: 130, lineBreak: false });
      doc.font("Helvetica").fontSize(9).fillColor("#334155")
        .text(item.value, cardX + 175, ry, { width: 160, lineBreak: false });
    });

    // Lista de turmas no resumo
    capY += cardH + 25;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
      .text("TURMAS INCLUÍDAS:", 0, capY, { width: 595.28, align: "center" });
    capY += 16;

    // Grid de turmas na capa
    const chipW = 90;
    const chipH = 22;
    const chipGap = 6;
    const maxPerRow = Math.floor((cardW + chipGap) / (chipW + chipGap));
    turmasComAlunos.forEach((item, i) => {
      const row = Math.floor(i / maxPerRow);
      const col = i % maxPerRow;
      const totalRowItems = Math.min(maxPerRow, turmasComAlunos.length - row * maxPerRow);
      const rowW = totalRowItems * chipW + (totalRowItems - 1) * chipGap;
      const rowX = (595.28 - rowW) / 2;
      const cx = rowX + col * (chipW + chipGap);
      const cy = capY + row * (chipH + chipGap);

      doc.roundedRect(cx, cy, chipW, chipH, 4).fill("#e0e7ff");
      doc.font("Helvetica-Bold").fontSize(8).fillColor(COR_AZUL)
        .text(item.turma.nome, cx, cy + 7, { width: chipW, align: "center", lineBreak: false });
    });

    // Barra inferior capa
    doc.rect(0, 841.89 - 9, 595.28, 3).fill(COR_AZUL);
    doc.rect(0, 841.89 - 6, 595.28, 6).fill(COR_DOURADO);

    drawFooterTurno("CAPA");

    // ══════════════════════════════════════════════════════════════════
    // PÁGINAS POR TURMA
    // ══════════════════════════════════════════════════════════════════
    for (let t = 0; t < turmasComAlunos.length; t++) {
      const { turma, alunos } = turmasComAlunos[t];

      // Nova página para cada turma
      doc.addPage();
      pageNum++;

      // ── Cabeçalho institucional ──
      const headerTop = doc.y;
      const hLogoSize = 58;

      if (hasLogoLeft) {
        doc.image(logoLeft, L, headerTop, { width: hLogoSize, height: hLogoSize });
      }
      if (hasLogoRight) {
        doc.image(logoRight, L + PW - hLogoSize, headerTop, { width: hLogoSize, height: hLogoSize });
      }

      const hx = L + hLogoSize + 8;
      const hw = PW - (hLogoSize + 8) * 2;

      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 4, { width: hw, align: "center" });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COR_AZUL)
        .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
      const nomeCompleto = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
      doc.font("Helvetica").fontSize(7.5).fillColor(COR_CINZA)
        .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

      doc.y = headerTop + hLogoSize + 4;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
      doc.y += 3;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
      doc.y += 8;

      // ── Título ──
      doc.font("Helvetica-Bold").fontSize(14).fillColor(COR_AZUL)
        .text(titulo, L, doc.y, { width: PW, align: "center" });
      doc.y += 6;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#ccc").lineWidth(0.5).stroke();
      doc.y += 6;

      // ── Badge da turma (destaque premium) ──
      const turBadgeY = doc.y;
      const turBadgeH = 22;
      doc.roundedRect(L, turBadgeY, PW, turBadgeH, 4).fill(COR_AZUL);
      // Indicador de posição
      doc.font("Helvetica").fontSize(7).fillColor("#94a3b8")
        .text(`TURMA ${t + 1} DE ${turmasComAlunos.length}`, L + 8, turBadgeY + 7, { width: 100, lineBreak: false });
      // Nome da turma centralizado
      doc.font("Helvetica-Bold").fontSize(10).fillColor("#fff")
        .text(turma.nome, L, turBadgeY + 5, { width: PW, align: "center", lineBreak: false });
      // Quantidade de alunos
      doc.font("Helvetica").fontSize(7).fillColor("#94a3b8")
        .text(`${alunos.length} aluno(s)`, L + PW - 108, turBadgeY + 7, { width: 100, align: "right", lineBreak: false });
      doc.y = turBadgeY + turBadgeH + 6;

      // ── Identificação da turma ──
      const infoY = doc.y;
      const infoH = 18;
      doc.roundedRect(L, infoY, PW, infoH, 3).fill("#f0f4ff");
      doc.roundedRect(L, infoY, PW, infoH, 3).strokeColor("#c7d2fe").lineWidth(0.5).stroke();

      const infoTextY = infoY + 5;
      const colW = PW / 5;
      const infoCols = [
        { label: "Turma:", value: turma.nome },
        { label: "Turno:", value: turma.turno },
        { label: "Ano Letivo:", value: String(anoLetivo) },
        { label: "Data:", value: dataFormatada },
        { label: "Total:", value: `${tipo === "branco" ? qtdLinhas : alunos.length} aluno(s)` },
      ];
      infoCols.forEach((col, i) => {
        const cx = L + colW * i + 6;
        doc.font("Helvetica-Bold").fontSize(7).fillColor(COR_AZUL)
          .text(col.label, cx, infoTextY, { width: colW - 12, lineBreak: false, continued: true });
        doc.font("Helvetica").fontSize(7).fillColor("#334155")
          .text(` ${col.value}`, { lineBreak: false });
      });
      doc.y = infoY + infoH + 8;

      // ══════════════════════════════════════════════════════════════
      // TABELA DE CONTEÚDO
      // ══════════════════════════════════════════════════════════════
      if (tipo === "assinatura_prova") {
        const COL_RE_W = 42;
        const COL_SIGN_W = 260;
        const COL_NOME_W = PW - COL_RE_W - COL_SIGN_W;
        const TH = 16;
        const TR = 22;

        const thY = doc.y;
        doc.rect(L, thY, PW, TH).fill(COR_AZUL);
        let tx = L;
        [
          { text: "RE", w: COL_RE_W, align: "center" },
          { text: "NOME DO ESTUDANTE", w: COL_NOME_W, align: "left" },
          { text: "ASSINATURA", w: COL_SIGN_W, align: "center" },
        ].forEach((col) => {
          doc.font("Helvetica-Bold").fontSize(8).fillColor("#fff")
            .text(col.text, tx + 4, thY + 4, { width: col.w - 8, align: col.align, lineBreak: false });
          tx += col.w;
        });
        doc.y = thY + TH;

        alunos.forEach((a, i) => {
          ensureSpaceTurno(TR + 2, turma.nome);
          const rowY = doc.y;
          if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
          doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.moveTo(L + COL_RE_W, rowY).lineTo(L + COL_RE_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.moveTo(L + COL_RE_W + COL_NOME_W, rowY).lineTo(L + COL_RE_W + COL_NOME_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.font("Helvetica-Bold").fontSize(8).fillColor(COR_AZUL)
            .text(String(a.codigo || "—"), L + 2, rowY + 7, { width: COL_RE_W - 4, align: "center", lineBreak: false });
          doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
            .text(a.estudante || "—", L + COL_RE_W + 6, rowY + 7, { width: COL_NOME_W - 12, lineBreak: false });
          doc.y = rowY + TR;
        });

        doc.y += 8;
        ensureSpaceTurno(60, turma.nome);
        const sigW = 200;
        const sigLineY = doc.y + 35;
        doc.moveTo(L + 10, sigLineY).lineTo(L + 10 + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
        doc.font("Helvetica").fontSize(8).fillColor("#334155")
          .text("Aplicador(a)", L + 10, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });
        doc.moveTo(L + PW - sigW - 10, sigLineY).lineTo(L + PW - 10, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
        doc.font("Helvetica").fontSize(8).fillColor("#334155")
          .text("Coordenador(a)", L + PW - sigW - 10, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });

      } else if (tipo === "chamada") {
        const COL_N_W = 28;
        const COL_P_W = 24;
        const COL_F_W = 24;
        const COL_OBS_W = 100;
        const COL_NOME_W = PW - COL_N_W - COL_P_W - COL_F_W - COL_OBS_W;
        const TH = 16;
        const TR = 18;

        const thY = doc.y;
        doc.rect(L, thY, PW, TH).fill(COR_AZUL);
        let tx = L;
        [
          { text: "Nº", w: COL_N_W, align: "center" },
          { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
          { text: "P", w: COL_P_W, align: "center" },
          { text: "F", w: COL_F_W, align: "center" },
          { text: "OBSERVAÇÃO", w: COL_OBS_W, align: "center" },
        ].forEach((col) => {
          doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
            .text(col.text, tx + 2, thY + 5, { width: col.w - 4, align: col.align, lineBreak: false });
          tx += col.w;
        });
        doc.y = thY + TH;

        alunos.forEach((a, i) => {
          ensureSpaceTurno(TR + 2, turma.nome);
          const rowY = doc.y;
          if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
          doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          let bx = L + COL_N_W;
          [COL_NOME_W, COL_P_W, COL_F_W].forEach((w) => {
            doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
            bx += w;
          });
          doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.font("Helvetica").fontSize(8).fillColor("#334155")
            .text(String(i + 1), L + 1, rowY + 5, { width: COL_N_W - 2, align: "center", lineBreak: false });
          doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
            .text(a.estudante || "—", L + COL_N_W + 4, rowY + 5, { width: COL_NOME_W - 8, lineBreak: false });
          doc.y = rowY + TR;
        });

        doc.y += 4;
        doc.font("Helvetica").fontSize(8).fillColor("#64748b")
          .text("Legenda: P = Presente | F = Falta", L, doc.y, { width: PW });

      } else if (tipo === "assinatura_geral") {
        const COL_N_W = 28;
        const COL_SIGN_W = 130;
        const COL_NOME_W = PW - COL_N_W - COL_SIGN_W * 2;
        const TH = 16;
        const TR = 22;

        const thY = doc.y;
        doc.rect(L, thY, PW, TH).fill(COR_AZUL);
        let tx = L;
        [
          { text: "Nº", w: COL_N_W, align: "center" },
          { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
          { text: "ASSINATURA ALUNO", w: COL_SIGN_W, align: "center" },
          { text: "ASSINATURA RESPONSÁVEL", w: COL_SIGN_W, align: "center" },
        ].forEach((col) => {
          doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
            .text(col.text, tx + 2, thY + 5, { width: col.w - 4, align: col.align, lineBreak: false });
          tx += col.w;
        });
        doc.y = thY + TH;

        alunos.forEach((a, i) => {
          ensureSpaceTurno(TR + 2, turma.nome);
          const rowY = doc.y;
          if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
          doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          let bx = L + COL_N_W;
          doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          bx += COL_NOME_W;
          doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          bx += COL_SIGN_W;
          doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.font("Helvetica").fontSize(8).fillColor("#334155")
            .text(String(i + 1), L + 1, rowY + 7, { width: COL_N_W - 2, align: "center", lineBreak: false });
          doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
            .text(a.estudante || "—", L + COL_N_W + 4, rowY + 7, { width: COL_NOME_W - 8, lineBreak: false });
          doc.y = rowY + TR;
        });

      } else if (tipo === "branco") {
        const COL_N_W = 28;
        const COL_OBS_W = 120;
        const COL_NOME_W = PW - COL_N_W - COL_OBS_W;
        const TH = 16;
        const TR = 20;

        const thY = doc.y;
        doc.rect(L, thY, PW, TH).fill(COR_AZUL);
        let tx = L;
        [
          { text: "Nº", w: COL_N_W, align: "center" },
          { text: "NOME", w: COL_NOME_W, align: "left" },
          { text: "OBSERVAÇÃO", w: COL_OBS_W, align: "center" },
        ].forEach((col) => {
          doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
            .text(col.text, tx + 2, thY + 5, { width: col.w - 4, align: col.align, lineBreak: false });
          tx += col.w;
        });
        doc.y = thY + TH;

        for (let n = 1; n <= qtdLinhas; n++) {
          ensureSpaceTurno(TR + 2, turma.nome);
          const rowY = doc.y;
          if (n % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
          doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.moveTo(L + COL_N_W, rowY).lineTo(L + COL_N_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.moveTo(L + COL_N_W + COL_NOME_W, rowY).lineTo(L + COL_N_W + COL_NOME_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          doc.font("Helvetica").fontSize(8).fillColor("#334155")
            .text(String(n), L + 1, rowY + 6, { width: COL_N_W - 2, align: "center", lineBreak: false });
          doc.y = rowY + TR;
        }
      }

      // Rodapé da página da turma
      drawFooterTurno(turma.nome);
    }

    // ── Finalize PDF ──
    passThrough.on("end", () => {
      const pdfBuffer = Buffer.concat(pdfChunks);
      res.setHeader("Content-Length", pdfBuffer.length);
      res.end(pdfBuffer);
    });
    doc.end();
  } catch (err) {
    console.error("[LISTAS-IMPRESSAO] Erro ao gerar PDF por turno:", err);
    if (!res.headersSent) res.status(500).json({ error: "Erro ao gerar lista por turno." });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// GET /api/listas-impressao/bimestre-atual
// Retorna o bimestre atual da escola (via Governança ou fallback calendário)
// ══════════════════════════════════════════════════════════════════════════
router.get("/bimestre-atual", async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    const ano = Number(req.query.ano) || anoLetivoPadrao();
    const numero = await obterBimestreAtualEscola(escola_id, ano);
    return res.json({
      ok: true,
      numero,
      label: `${numero}º Bimestre`,
      ano,
    });
  } catch (err) {
    const fallback = bimestreCalendarioPadrao();
    return res.json({
      ok: true,
      numero: fallback,
      label: `${fallback}º Bimestre`,
      ano: anoLetivoPadrao(),
    });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// LISTA DE NOTAS FALTANTES (A4 PAISAGEM — CABEÇALHO PREMIUM + TABELA CONSELHO)
// GET /api/listas-impressao/notas-faltantes/:turmaId
// ══════════════════════════════════════════════════════════════════════════
router.get("/notas-faltantes/:turmaId", async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    const { turmaId } = req.params;
    const {
      bimestre: bimestreParam,
      ano: anoParam,
      data: dataParam,
      titulo: tituloParam,
    } = req.query;

    const anoLetivo = Number(anoParam) || anoLetivoPadrao();
    const bimestreNum = bimestreParam
      ? extrairNumeroBimestre(bimestreParam)
      : await obterBimestreAtualEscola(escola_id, anoLetivo);
    const bimestreLabel = `${bimestreNum}º Bimestre`;

    const titulo = tituloParam && String(tituloParam).trim()
      ? String(tituloParam).trim().toUpperCase()
      : "LISTA DE NOTAS FALTANTES";

    const dataAplicacao =
      dataParam ||
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const dataFormatada = fmtDataBr(dataAplicacao);

    // ── 1) Dados da escola e da turma ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade, estado FROM escolas WHERE id = ?",
      [escola_id]
    );

    const [[turma]] = await pool.query(
      "SELECT id, nome, turno, ano, serie FROM turmas WHERE id = ? AND escola_id = ?",
      [turmaId, escola_id]
    );
    if (!turma) {
      return res.status(404).json({ error: "Turma não encontrada." });
    }

    // ── 2) Sincroniza notas do Diário e reconcilia modulação (mesmo motor do Conselho de Classe) ──
    await reconciliarNotasComModulacao(pool, escola_id, { turma_id: Number(turmaId) }).catch(() => {});
    await sincronizarDiarioParaBoletim(pool, escola_id, { turma_id: Number(turmaId), ano: anoLetivo }).catch(() => {});

    // ── 3) Alunos matriculados na turma (mesma consulta de Pedagógico -> Conselho -> Média Anual) ──
    const [alunos] = await pool.query(
      `SELECT DISTINCT a.id, a.estudante AS nome, a.codigo
         FROM matriculas m
         JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ?
        ORDER BY a.estudante ASC`,
      [turmaId, escola_id, anoLetivo]
    );

    const alunoIds = alunos.map((a) => a.id);

    // ── 4) Consolidação canônica de disciplinas, médias e somas até o bimestre selecionado ──
    const { disciplinas, mediasMap, somasMap } = await consolidarNotasAteBimestre(pool, {
      escola_id,
      turma_id: Number(turmaId),
      alunoIds,
      ano: anoLetivo,
      bimestreAte: bimestreNum,
    });

    // ── 5) Logos institucionais da escola ──
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════════
    // 6) GERAÇÃO DO PDF PREMIUM EM FORMATO PAISAGEM (A4 LANDSCAPE)
    // ══════════════════════════════════════════════════════════════════════
    const L = 28;
    const R = 28;
    const PAGE_W = 841.89;
    const PAGE_H = 595.28;
    const PW = PAGE_W - L - R; // 785.89 pt
    const FOOTER_Y = PAGE_H - 19;
    const CONTENT_MAX_Y = FOOTER_Y - 8;

    const COR_AZUL = "#1e3a5f";
    const COR_TABELA = "#1e3a8a";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555555";

    const doc = new PDFDocument({
      size: "A4",
      layout: "landscape",
      margins: { top: 18, bottom: 0, left: L, right: R },
      bufferPages: true,
      info: {
        Title: `${titulo} — ${turma.nome} — ${bimestreLabel} (${anoLetivo})`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: "Lista de Notas Faltantes (Meta 5,0)",
      },
    });

    const chunks = [];
    const passThrough = new PassThrough();
    passThrough.on("data", (c) => chunks.push(c));
    doc.pipe(passThrough);

    const drawHeaderInstitucional = () => {
      const headerTop = 18;
      const logoSize = 48;

      if (hasLogoLeft && logoLeft) {
        doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
      }
      if (hasLogoRight && logoRight) {
        doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });
      }

      const hx = L + logoSize + 10;
      const hw = PW - (logoSize + 10) * 2;

      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 2, { width: hw, align: "center" });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COR_AZUL)
        .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
      const nomeCompleto = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
      doc.font("Helvetica").fontSize(7.5).fillColor(COR_CINZA)
        .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

      doc.y = Math.max(doc.y + 5, headerTop + logoSize + 4);

      // Linhas decorativas duplas (padrão oficial das Listas de Impressão)
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
      doc.y += 2.5;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
      doc.y += 6;
    };

    const drawIdentificacaoELegenda = () => {
      // Título centralizado (padrão Print 2)
      doc.font("Helvetica-Bold").fontSize(13).fillColor(COR_AZUL)
        .text(titulo, L, doc.y, { width: PW, align: "center" });
      doc.y += 3;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#cccccc").lineWidth(0.5).stroke();
      doc.y += 5;

      // Faixa de identificação azul-clara arredondada (padrão Print 2)
      const infoY = doc.y;
      const infoH = 18;
      doc.roundedRect(L, infoY, PW, infoH, 3).fill("#f0f4ff");
      doc.roundedRect(L, infoY, PW, infoH, 3).strokeColor("#c7d2fe").lineWidth(0.5).stroke();

      const infoCols = [
        { label: "Turma:", value: turma.nome || "—" },
        { label: "Turno:", value: turma.turno || "—" },
        { label: "Bimestre:", value: bimestreLabel },
        { label: "Ano Letivo:", value: String(anoLetivo) },
        { label: "Data:", value: dataFormatada },
        { label: "Total:", value: `${alunos.length} aluno(s)` },
      ];
      const colW = PW / infoCols.length;
      const infoTextY = infoY + 5.5;
      infoCols.forEach((col, i) => {
        const cx = L + colW * i + 6;
        doc.font("Helvetica-Bold").fontSize(7).fillColor(COR_AZUL)
          .text(col.label, cx, infoTextY, { width: colW - 10, lineBreak: false, continued: true });
        doc.font("Helvetica").fontSize(7).fillColor("#334155")
          .text(` ${col.value}`, { lineBreak: false });
      });
      doc.y = infoY + infoH + 5;

      // Legenda da tabela de Pontos Faltantes (padrão Print 3)
      const legY = doc.y;
      const legItems = [
        { bg: "#dcfce7", border: "#86efac", text: "#15803d", label: "Meta atingida (Média >= 5,0)", isCheck: true },
        { bg: "#fee2e2", border: "#fca5a5", text: "#b91c1c", label: "Pontos faltantes para média 5,0", isCheck: false },
      ];
      let curX = L;
      for (const it of legItems) {
        doc.roundedRect(curX, legY + 1, 10, 10, 2).fillAndStroke(it.bg, it.border);
        if (it.isCheck) {
          drawCheckmarkPdf(doc, curX + 1.8, legY + 2.2, 6.2, "#15803d");
        }
        doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#475569")
          .text(it.label, curX + 13, legY + 2.5, { lineBreak: false });
        curX += doc.font("Helvetica-Bold").fontSize(6.8).widthOfString(it.label) + 26;
      }

      const notaMeta = bimestreNum < 4
        ? `Acumulado até o ${bimestreLabel}  •  Meta anual: 20 pontos acumulados (5,0 × 4 bimestres)`
        : "Meta anual: 20 pontos acumulados (5,0 × 4 bimestres)";
      doc.font("Helvetica-Oblique").fontSize(6.8).fillColor("#64748b")
        .text(notaMeta, L, legY + 2.5, { width: PW, align: "right", lineBreak: false });

      doc.y = legY + 14;
    };

    drawHeaderInstitucional();
    drawIdentificacaoELegenda();

    // ── Cálculo das larguras de coluna ──
    const colNumW = 22;
    const numDisc = disciplinas.length;
    let discColW = 46;
    let colNomeW = PW - colNumW;

    if (numDisc > 0) {
      const maxDiscW = 54;
      const minDiscW = 32;
      discColW = Math.floor((PW - colNumW - 195) / numDisc);
      if (discColW > maxDiscW) discColW = maxDiscW;
      if (discColW < minDiscW) discColW = minDiscW;
      colNomeW = PW - colNumW - discColW * numDisc;
    }

    const fitSigla = (raw) => {
      const base = String(raw || "").trim().toUpperCase();
      if (!base) return "—";
      doc.font("Helvetica-Bold").fontSize(6.8);
      if (doc.widthOfString(base) <= discColW - 4) return base;
      let s = base;
      while (s.length > 3 && doc.widthOfString(s) > discColW - 4) {
        s = s.slice(0, -1);
      }
      return s;
    };

    const drawTableHeader = (y) => {
      const thH = 16;
      doc.rect(L, y, colNumW, thH).fillAndStroke(COR_TABELA, COR_TABELA);
      doc.font("Helvetica-Bold").fontSize(7).fillColor("#ffffff")
        .text("Nº", L, y + 4.5, { width: colNumW, align: "center", lineBreak: false });

      doc.rect(L + colNumW, y, colNomeW, thH).fillAndStroke(COR_TABELA, COR_TABELA);
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#ffffff")
        .text("ESTUDANTE", L + colNumW + 6, y + 4.2, { width: colNomeW - 12, align: "left", lineBreak: false });

      let x = L + colNumW + colNomeW;
      for (const d of disciplinas) {
        doc.rect(x, y, discColW, thH).fillAndStroke(COR_TABELA, COR_TABELA);
        const sigla = fitSigla(d.abreviatura || d.nome);
        doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#ffffff")
          .text(sigla, x + 1, y + 4.5, { width: discColW - 2, align: "center", lineBreak: false });
        x += discColW;
      }
      return thH;
    };

    let currentY = doc.y;
    currentY += drawTableHeader(currentY);

    // Altura adaptativa para caber turmas de até ~33 alunos em página única sem espremer
    const rowH =
      alunos.length <= 24 ? 14.2 :
      alunos.length <= 29 ? 13.0 :
      alunos.length <= 34 ? 11.6 : 13.0;
    const textOffsetY = Math.max(2.2, (rowH - 7.2) / 2);

    const abrirNovaPaginaContinuacao = () => {
      doc.addPage();
      drawHeaderInstitucional();
      const cY = doc.y;
      doc.roundedRect(L, cY, PW, 16, 3).fillAndStroke("#f0f4ff", "#c7d2fe");
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(COR_AZUL)
        .text(`${titulo} — ${turma.nome} (Continuação)`, L + 8, cY + 4.2, { lineBreak: false });
      doc.font("Helvetica").fontSize(7).fillColor("#475569")
        .text(`Turno: ${turma.turno || "—"}   •   Bimestre: ${bimestreLabel}   •   Ano Letivo: ${anoLetivo}`, L, cY + 4.5, {
          width: PW - 8,
          align: "right",
          lineBreak: false,
        });
      doc.y = cY + 20;
      currentY = doc.y;
      currentY += drawTableHeader(currentY);
    };

    if (alunos.length === 0) {
      doc.rect(L, currentY, PW, 30).fillAndStroke("#f8fafc", "#cbd5e1");
      doc.font("Helvetica").fontSize(9).fillColor("#64748b")
        .text("Nenhum estudante matriculado encontrado nesta turma.", L, currentY + 10, { width: PW, align: "center" });
      currentY += 30;
    } else if (disciplinas.length === 0) {
      doc.rect(L, currentY, PW, 30).fillAndStroke("#f8fafc", "#cbd5e1");
      doc.font("Helvetica").fontSize(9).fillColor("#64748b")
        .text(`Nenhuma nota ou disciplina modulada encontrada para a turma ${turma.nome} em ${anoLetivo}.`, L, currentY + 10, {
          width: PW,
          align: "center",
        });
      currentY += 30;
    } else {
      for (let i = 0; i < alunos.length; i++) {
        const aluno = alunos[i];
        const nSeq = String(i + 1).padStart(2, "0");

        if (currentY + rowH > CONTENT_MAX_Y) {
          abrirNovaPaginaContinuacao();
        }

        const rowBg = i % 2 === 0 ? "#ffffff" : "#f8fafc";

        // Mesma regra de destaque do ModalMediaAnual.jsx (Print 3): todas as médias lançadas >= 7,0
        const mediasDoAluno = disciplinas
          .map((d) => mediasMap[`${aluno.id}_${d.id}`])
          .filter((m) => m !== undefined && m !== null);
        const isDestaque = mediasDoAluno.length > 0 && mediasDoAluno.every((m) => Number(m) >= 7.0);

        // Nº
        doc.rect(L, currentY, colNumW, rowH).fillAndStroke("#f1f5f9", "#e2e8f0");
        doc.font("Helvetica-Bold").fontSize(6.6).fillColor("#475569")
          .text(nSeq, L, currentY + textOffsetY, { width: colNumW, align: "center", lineBreak: false });

        // Estudante
        const studentBg = isDestaque ? "#f0fdf4" : rowBg;
        const studentText = isDestaque ? "#15803d" : "#1e293b";
        doc.rect(L + colNumW, currentY, colNomeW, rowH).fillAndStroke(studentBg, "#e2e8f0");

        let nomeOffsetX = L + colNumW + 5;
        let nomeMaxW = colNomeW - 10;
        if (isDestaque) {
          drawGoldMedalPdf(doc, L + colNumW + 8, currentY + rowH / 2, 3.1);
          nomeOffsetX = L + colNumW + 15;
          nomeMaxW = colNomeW - 20;
        }
        doc.font(isDestaque ? "Helvetica-Bold" : "Helvetica").fontSize(7.1).fillColor(studentText)
          .text(String(aluno.nome || "—").toUpperCase(), nomeOffsetX, currentY + textOffsetY, {
            width: nomeMaxW,
            lineBreak: false,
            ellipsis: true,
          });

        // Células de Pontos Faltantes por disciplina
        let cellX = L + colNumW + colNomeW;
        for (const d of disciplinas) {
          const key = `${aluno.id}_${d.id}`;
          const media = mediasMap[key];
          const soma = somasMap[key];
          const pontos = calcularPontosFaltantesPdf(media, soma);

          if (media === undefined || media === null) {
            doc.rect(cellX, currentY, discColW, rowH).fillAndStroke("#f8fafc", "#e2e8f0");
            doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#94a3b8")
              .text("—", cellX, currentY + textOffsetY, { width: discColW, align: "center", lineBreak: false });
          } else if (pontos === 0) {
            doc.rect(cellX, currentY, discColW, rowH).fillAndStroke("#dcfce7", "#e2e8f0");
            const ckSize = Math.min(7.4, rowH - 4.2);
            drawCheckmarkPdf(doc, cellX + discColW / 2 - ckSize / 2, currentY + (rowH - ckSize) / 2, ckSize, "#15803d");
          } else {
            doc.rect(cellX, currentY, discColW, rowH).fillAndStroke("#fee2e2", "#e2e8f0");
            doc.font("Helvetica-Bold").fontSize(7.1).fillColor("#b91c1c")
              .text(pontos.toFixed(2).replace(".", ","), cellX, currentY + textOffsetY, {
                width: discColW,
                align: "center",
                lineBreak: false,
              });
          }
          cellX += discColW;
        }

        currentY += rowH;
      }

      // Linha institucional de resumo por disciplina
      const resumoH = 14.5;
      if (currentY + resumoH > CONTENT_MAX_Y) {
        abrirNovaPaginaContinuacao();
      }

      doc.rect(L, currentY, colNumW + colNomeW, resumoH).fillAndStroke("#fee2e2", "#fca5a5");
      doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#b91c1c")
        .text("TOTAL COM PONTOS FALTANTES (< 5,0):", L + 6, currentY + 3.8, {
          width: colNumW + colNomeW - 12,
          align: "right",
          lineBreak: false,
        });

      let rx = L + colNumW + colNomeW;
      for (const d of disciplinas) {
        let qtdFaltantes = 0;
        for (const a of alunos) {
          const k = `${a.id}_${d.id}`;
          const m = mediasMap[k];
          const s = somasMap[k];
          const p = calcularPontosFaltantesPdf(m, s);
          if (p !== null && p > 0) qtdFaltantes++;
        }
        doc.rect(rx, currentY, discColW, resumoH).fillAndStroke("#fee2e2", "#fca5a5");
        doc.font("Helvetica-Bold").fontSize(7).fillColor("#b91c1c")
          .text(String(qtdFaltantes), rx, currentY + 3.8, { width: discColW, align: "center", lineBreak: false });
        rx += discColW;
      }
      currentY += resumoH;
    }

    // ── Rodapés com paginação "Página X de Y" ──
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.moveTo(L, FOOTER_Y - 3).lineTo(L + PW, FOOTER_Y - 3).strokeColor("#cbd5e1").lineWidth(0.4).stroke();
      doc.font("Helvetica").fontSize(6.5).fillColor("#64748b")
        .text(
          `${titulo} • Turma: ${turma.nome} • ${bimestreLabel} • ${alunos.length} estudante(s) · ${disciplinas.length} disciplina(s) • Documento gerado pelo EDUCA.MELHOR • Página ${i + 1} de ${range.count}`,
          L,
          FOOTER_Y,
          { width: PW, align: "center", lineBreak: false }
        );
    }

    const pdfEnded = new Promise((resolve) => passThrough.on("end", resolve));
    doc.end();
    await pdfEnded;

    const pdfBuffer = Buffer.concat(chunks);
    const nomeTurmaArq = String(turma.nome || "turma")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, "_")
      .replace(/[^a-zA-Z0-9_-]/g, "");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="lista_notas_faltantes_${nomeTurmaArq}_${bimestreNum}bim_${anoLetivo}.pdf"`
    );
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.end(pdfBuffer);
  } catch (err) {
    console.error("[LISTA-NOTAS-FALTANTES] Erro ao gerar PDF:", err);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Erro ao gerar Lista de Notas Faltantes." });
    }
  }
});

function normTextoSimples(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function extrairChaveSerie(serieOuNome) {
  const txt = normTextoSimples(serieOuNome).replace(/[º°ª]/g, " ");
  const mSerie = txt.match(/\b([1-3])\s*serie\b/);
  if (mSerie) return `${mSerie[1]}_serie`;
  const mAno = txt.match(/\b([1-9])\s*ano\b/);
  if (mAno) return `${mAno[1]}_ano`;
  return txt.replace(/\s+/g, "_");
}

// ══════════════════════════════════════════════════════════════════════════
// LISTA DE RANKING (A4 RETRATO — TURNO / SÉRIE / TURMA • BIMESTRE OU ANUAL)
// GET /api/listas-impressao/ranking
// ══════════════════════════════════════════════════════════════════════════
router.get("/ranking", async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    const {
      turno: turnoParam,
      serie: serieParam,
      turma_id: turmaIdParam,
      periodo: periodoParam,
      bimestre: bimestreLegadoParam,
      ano: anoParam,
      data: dataParam,
      titulo: tituloParam,
    } = req.query;

    const anoLetivo = Number(anoParam) || anoLetivoPadrao();
    const periodoRaw = String(periodoParam || bimestreLegadoParam || "").trim();
    const isAnual = /anual|acumulado/i.test(periodoRaw);
    const bimestreNum = isAnual
      ? null
      : periodoRaw
      ? extrairNumeroBimestre(periodoRaw)
      : await obterBimestreAtualEscola(escola_id, anoLetivo);
    const periodoLabel = isAnual ? "Acumulado Anual" : `${bimestreNum}º Bimestre`;

    const dataAplicacao =
      dataParam ||
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const dataFormatada = fmtDataBr(dataAplicacao);

    // ── 1) Dados da escola ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade, estado FROM escolas WHERE id = ?",
      [escola_id]
    );

    // ── 2) Resolver turmas do escopo (Turma > Série > Turno) ──
    const [todasTurmasAno] = await pool.query(
      "SELECT id, nome, turno, serie, etapa, ano FROM turmas WHERE escola_id = ? AND ano = ? ORDER BY serie ASC, nome ASC",
      [escola_id, anoLetivo]
    );

    let turmasAlvo = todasTurmasAno;
    if (turmaIdParam) {
      turmasAlvo = todasTurmasAno.filter((t) => Number(t.id) === Number(turmaIdParam));
    } else {
      if (turnoParam) {
        const turnoNorm = normTextoSimples(turnoParam);
        turmasAlvo = turmasAlvo.filter((t) => normTextoSimples(t.turno) === turnoNorm);
      }
      if (serieParam) {
        const chaveAlvo = extrairChaveSerie(serieParam);
        turmasAlvo = turmasAlvo.filter(
          (t) => extrairChaveSerie(t.serie || t.nome) === chaveAlvo
        );
      }
    }

    if (!turmasAlvo.length) {
      return res.status(404).json({ error: "Nenhuma turma encontrada para o filtro selecionado." });
    }

    const turnoDisplay = turnoParam || turmasAlvo[0]?.turno || "—";
    const serieDisplay = serieParam || turmasAlvo[0]?.serie || "—";
    const isEscopoTurma = Boolean(turmaIdParam) && turmasAlvo.length === 1;
    const isEscopoSerie = !isEscopoTurma && Boolean(serieParam);

    const escopoCurto = isEscopoTurma
      ? turmasAlvo[0].nome
      : isEscopoSerie
      ? `${String(serieDisplay).toUpperCase()} — ${String(turnoDisplay).toUpperCase()}`
      : `TURNO ${String(turnoDisplay).toUpperCase()}`;

    const escopoDetalhe = isEscopoTurma
      ? turmasAlvo[0].nome
      : isEscopoSerie
      ? `${serieDisplay} (${turmasAlvo.length} turma${turmasAlvo.length !== 1 ? "s" : ""})`
      : `${turnoDisplay} (${turmasAlvo.length} turma${turmasAlvo.length !== 1 ? "s" : ""})`;

    const titulo =
      tituloParam && String(tituloParam).trim()
        ? String(tituloParam).trim().toUpperCase()
        : `LISTA DE RANKING — ${escopoCurto}`;

    // ── 3) Sincronizar Diário -> Boletim apenas quando escopado a 1 turma individual
    // (evita varrer ~150 mil células de todas as 40 turmas da escola em escopo de Série/Turno, o que estourava 30s no container)
    if (isEscopoTurma) {
      await reconciliarNotasComModulacao(pool, escola_id, {
        turma_id: Number(turmasAlvo[0].id),
      }).catch(() => {});
      await sincronizarDiarioParaBoletim(pool, escola_id, {
        ano: anoLetivo,
        turma_id: Number(turmasAlvo[0].id),
        bimestre: isAnual ? null : bimestreNum,
      }).catch(() => {});
    }

    // ── 4) Buscar alunos ativos das turmas do escopo (consulta única) ──
    const turmaIds = turmasAlvo.map((t) => Number(t.id));
    const [alunosRaw] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante, m.turma_id, t.nome AS turma_nome, t.serie AS turma_serie, t.turno AS turma_turno
         FROM matriculas m
         INNER JOIN alunos a ON a.id = m.aluno_id
         INNER JOIN turmas t ON t.id = m.turma_id
        WHERE m.escola_id = ?
          AND m.ano_letivo = ?
          AND m.turma_id IN (?)
          AND (m.status IS NULL OR UPPER(m.status) NOT IN ('INATIVO', 'INATIVA', 'EXCLUIDO', 'TRANSFERIDO'))
        ORDER BY a.estudante ASC`,
      [escola_id, anoLetivo, turmaIds]
    );

    const alunosMap = new Map();
    for (const row of alunosRaw) {
      const aid = Number(row.id);
      if (!alunosMap.has(aid)) {
        alunosMap.set(aid, {
          id: aid,
          codigo: row.codigo || "—",
          estudante: row.estudante || "—",
          turma_id: row.turma_id,
          turma_nome: row.turma_nome || "—",
          turma_serie: row.turma_serie || "",
          turma_turno: row.turma_turno || "",
        });
      }
    }
    const alunos = [...alunosMap.values()];

    if (alunos.length === 0) {
      return res.status(404).json({ error: "Nenhum estudante matriculado encontrado para o filtro selecionado." });
    }

    // ── 5) Buscar notas em consulta indexada simples e deduplicar em memória (< 1ms, sem filesort/GROUP BY pesado) ──
    const alunoIds = alunos.map((a) => a.id);
    const notasParams = isAnual ? [alunoIds, anoLetivo] : [alunoIds, anoLetivo, bimestreNum];
    const [notasRows] = await pool.query(
      `SELECT n.aluno_id,
              d.nome AS disc_nome,
              n.bimestre,
              n.nota
         FROM notas n
         INNER JOIN disciplinas d ON d.id = n.disciplina_id
        WHERE n.aluno_id IN (?)
          AND n.ano = ?
          AND n.nota IS NOT NULL
          ${isAnual ? "" : "AND n.bimestre = ?"}`,
      notasParams
    );

    // Deduplica por (aluno_id, disciplina_normalizada, bimestre) mantendo a maior nota caso haja IDs legados equivalentes
    const dedupNotaMap = new Map();
    for (const r of notasRows) {
      const val = Number(r.nota);
      if (Number.isNaN(val)) continue;
      const chave = `${r.aluno_id}|${normTextoSimples(r.disc_nome)}|${r.bimestre}`;
      const prev = dedupNotaMap.get(chave);
      if (!prev || val > prev.nota) {
        dedupNotaMap.set(chave, { aluno_id: Number(r.aluno_id), nota: val });
      }
    }

    const statsPorAluno = new Map();
    for (const aid of alunoIds) {
      statsPorAluno.set(aid, { soma: 0, qtd: 0 });
    }
    for (const item of dedupNotaMap.values()) {
      const st = statsPorAluno.get(item.aluno_id);
      if (!st) continue;
      st.soma += item.nota;
      st.qtd += 1;
    }

    // ── 6) Ordenar e calcular posição oficial de Ranking (empate técnico compartilha posição) ──
    const comNotas = [];
    const semNotas = [];
    for (const a of alunos) {
      const st = statsPorAluno.get(a.id) || { soma: 0, qtd: 0 };
      if (st.qtd > 0) {
        const pontos = Math.round(st.soma * 100) / 100;
        const media = Math.round((st.soma / st.qtd) * 100) / 100;
        comNotas.push({ ...a, hasNotas: true, pontos, media, qtdNotas: st.qtd });
      } else {
        semNotas.push({ ...a, hasNotas: false, pontos: 0, media: 0, qtdNotas: 0, posicao: null });
      }
    }

    comNotas.sort((a, b) => {
      if (Math.abs(b.pontos - a.pontos) >= 0.005) return b.pontos - a.pontos;
      if (Math.abs(b.media - a.media) >= 0.005) return b.media - a.media;
      return String(a.estudante).localeCompare(String(b.estudante), "pt-BR");
    });

    for (let i = 0; i < comNotas.length; i++) {
      if (i > 0 && Math.abs(comNotas[i].pontos - comNotas[i - 1].pontos) < 0.005) {
        comNotas[i].posicao = comNotas[i - 1].posicao;
      } else {
        comNotas[i].posicao = i + 1;
      }
    }

    semNotas.sort((a, b) => String(a.estudante).localeCompare(String(b.estudante), "pt-BR"));
    const classificados = [...comNotas, ...semNotas];

    // ── 7) Logos institucionais ──
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════════
    // 8) GERAÇÃO DO PDF PREMIUM A4 RETRATO
    // ══════════════════════════════════════════════════════════════════════
    const L = 36;
    const R = 36;
    const PAGE_W = 595.28;
    const PAGE_H = 841.89;
    const PW = PAGE_W - L - R; // 523.28 pt
    const FOOTER_Y = PAGE_H - 24;
    const MAX_Y = FOOTER_Y - 12;

    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555555";
    const COR_VERDE = "#166534";
    const COR_VERDE_BG = "#dcfce7";
    const COR_VERMELHO = "#991b1b";
    const COR_VERMELHO_BG = "#fee2e2";

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 28, bottom: 0, left: L, right: R },
      bufferPages: true,
      info: {
        Title: `${titulo} — ${periodoLabel} (${anoLetivo})`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: "Lista Oficial de Ranking",
      },
    });

    const pdfChunks = [];
    const passThrough = new PassThrough();
    passThrough.on("data", (c) => pdfChunks.push(c));
    doc.pipe(passThrough);

    const drawHeaderRetrato = () => {
      const headerTop = 28;
      const logoSize = 54;

      if (hasLogoLeft && logoLeft) doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
      if (hasLogoRight && logoRight) doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });

      const hx = L + logoSize + 8;
      const hw = PW - (logoSize + 8) * 2;

      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 3, { width: hw, align: "center" });
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COR_AZUL)
        .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
      const nomeCompleto = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
      doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
        .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
      doc.font("Helvetica").fontSize(7.5).fillColor(COR_CINZA)
        .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

      doc.y = Math.max(doc.y + 5, headerTop + logoSize + 4);
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
      doc.y += 3;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
      doc.y += 8;
    };

    drawHeaderRetrato();

    // Título principal
    doc.font("Helvetica-Bold").fontSize(13).fillColor(COR_AZUL)
      .text(titulo, L, doc.y, { width: PW, align: "center" });
    doc.y += 4;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#cccccc").lineWidth(0.5).stroke();
    doc.y += 6;

    // Faixa de identificação institucional (#f0f4ff)
    const infoY = doc.y;
    const infoH = 20;
    doc.roundedRect(L, infoY, PW, infoH, 3).fillAndStroke("#f0f4ff", "#c7d2fe");

    const infoCols = [
      { label: isEscopoTurma ? "Turma:" : isEscopoSerie ? "Série:" : "Escopo:", value: escopoDetalhe },
      { label: "Turno:", value: String(turnoDisplay) },
      { label: "Período:", value: periodoLabel },
      { label: "Data:", value: dataFormatada },
      { label: "Estudantes:", value: String(classificados.length) },
    ];
    const infoColW = PW / infoCols.length;
    infoCols.forEach((col, i) => {
      const cx = L + infoColW * i + 5;
      doc.font("Helvetica-Bold").fontSize(6.8).fillColor(COR_AZUL)
        .text(col.label, cx, infoY + 6, { width: infoColW - 8, lineBreak: false, continued: true });
      doc.font("Helvetica").fontSize(6.8).fillColor("#334155")
        .text(` ${col.value}`, { lineBreak: false });
    });
    doc.y = infoY + infoH + 7;

    // Cards de estatísticas resumo
    const maiorPontuacao = comNotas.length > 0 ? comNotas[0].pontos : 0;
    const mediaPontosEscopo = comNotas.length > 0
      ? comNotas.reduce((acc, r) => acc + r.pontos, 0) / comNotas.length
      : 0;
    const mediaGeralNotas = comNotas.length > 0
      ? comNotas.reduce((acc, r) => acc + r.media, 0) / comNotas.length
      : 0;
    const qtdMediaAprov = comNotas.filter((r) => r.media >= 5.0).length;
    const pctAprov = comNotas.length > 0 ? Math.round((qtdMediaAprov / comNotas.length) * 100) : 0;

    const statY = doc.y;
    const statH = 23;
    const statW = PW / 5;
    const statsCards = [
      { label: "Avaliados", value: `${comNotas.length}/${classificados.length}`, cor: COR_AZUL, bg: "#f0f4ff", border: "#c7d2fe" },
      { label: "1º Lugar (Pontos)", value: comNotas.length ? maiorPontuacao.toFixed(1) : "—", cor: "#92400e", bg: "#fef3c7", border: "#fcd34d" },
      { label: "Média de Pontos", value: comNotas.length ? mediaPontosEscopo.toFixed(1) : "—", cor: COR_AZUL, bg: "#f0f4ff", border: "#c7d2fe" },
      { label: "Média Geral", value: comNotas.length ? mediaGeralNotas.toFixed(1) : "—", cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
      { label: "Média >= 5,0", value: comNotas.length ? `${qtdMediaAprov} (${pctAprov}%)` : "—", cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
    ];
    statsCards.forEach((s, i) => {
      const sx = L + statW * i + (i > 0 ? 3 : 0);
      const sw = statW - (i > 0 ? 3 : 0);
      doc.roundedRect(sx, statY, sw, statH, 3).fillAndStroke(s.bg, s.border);
      doc.font("Helvetica").fontSize(6).fillColor(s.cor)
        .text(s.label, sx + 2, statY + 3, { width: sw - 4, align: "center", lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(8.8).fillColor(s.cor)
        .text(s.value, sx + 2, statY + 10.5, { width: sw - 4, align: "center", lineBreak: false });
    });
    doc.y = statY + statH + 9;

    // ── Configuração das colunas da Tabela de Ranking ──
    const COL_POS_W = 38;
    const COL_RE_W = 50;
    const COL_TURMA_W = 68;
    const COL_PONTOS_W = 54;
    const COL_MEDIA_W = 52;
    const COL_NOME_W = PW - COL_POS_W - COL_RE_W - COL_TURMA_W - COL_PONTOS_W - COL_MEDIA_W;
    const TH = 17;
    const TR = 18;

    const drawRankingTableHeader = (y) => {
      doc.rect(L, y, PW, TH).fill(COR_AZUL);
      let tx = L;
      [
        { text: "POS.", w: COL_POS_W, align: "center" },
        { text: "RE", w: COL_RE_W, align: "center" },
        { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
        { text: "TURMA", w: COL_TURMA_W, align: "center" },
        { text: "PONTOS", w: COL_PONTOS_W, align: "center" },
        { text: "MÉDIA", w: COL_MEDIA_W, align: "center" },
      ].forEach((col) => {
        doc.font("Helvetica-Bold").fontSize(7.2).fillColor("#ffffff")
          .text(col.text, tx + 3, y + 4.8, { width: col.w - 6, align: col.align, lineBreak: false });
        tx += col.w;
      });
      doc.y = y + TH;
    };

    const abrirNovaPaginaRanking = () => {
      doc.addPage();
      drawHeaderRetrato();
      const cY = doc.y;
      doc.roundedRect(L, cY, PW, 16, 3).fillAndStroke("#f0f4ff", "#c7d2fe");
      doc.font("Helvetica-Bold").fontSize(7.2).fillColor(COR_AZUL)
        .text(`${titulo} (Continuação)`, L + 8, cY + 4.2, { lineBreak: false });
      doc.font("Helvetica").fontSize(6.8).fillColor("#475569")
        .text(`${periodoLabel}  •  Ano Letivo ${anoLetivo}`, L, cY + 4.5, { width: PW - 8, align: "right", lineBreak: false });
      doc.y = cY + 20;
      drawRankingTableHeader(doc.y);
    };

    drawRankingTableHeader(doc.y);

    classificados.forEach((r, i) => {
      if (doc.y + TR > MAX_Y) {
        abrirNovaPaginaRanking();
      }

      const rowY = doc.y;
      const isTop1 = r.hasNotas && r.posicao === 1;
      const isTop2 = r.hasNotas && r.posicao === 2;
      const isTop3 = r.hasNotas && r.posicao === 3;
      const isPodium = isTop1 || isTop2 || isTop3;

      // Fundo da linha (destaque sutil dourado no 1º lugar, zebrado nas demais)
      if (isTop1) {
        doc.rect(L, rowY, PW, TR).fill("#fffbeb");
      } else if (i % 2 === 0) {
        doc.rect(L, rowY, PW, TR).fill("#f8fafc");
      }

      doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.35).stroke();

      // Divisórias verticais sutis
      let bx = L;
      [COL_POS_W, COL_RE_W, COL_NOME_W, COL_TURMA_W, COL_PONTOS_W].forEach((w) => {
        bx += w;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.3).stroke();
      });

      const cy = rowY + 5.2;

      // 1) Posição (badge especial para Top 1, 2, 3)
      if (!r.hasNotas) {
        doc.font("Helvetica").fontSize(7.5).fillColor("#94a3b8")
          .text("—", L, cy, { width: COL_POS_W, align: "center", lineBreak: false });
      } else if (isPodium) {
        const podCfg = isTop1
          ? { bg: "#fef3c7", border: "#f59e0b", cor: "#92400e" }
          : isTop2
          ? { bg: "#e2e8f0", border: "#94a3b8", cor: "#1e293b" }
          : { bg: "#ffedd5", border: "#fb923c", cor: "#9a3412" };
        doc.roundedRect(L + 5, rowY + 2.5, COL_POS_W - 10, TR - 5, 3).fillAndStroke(podCfg.bg, podCfg.border);
        doc.font("Helvetica-Bold").fontSize(7.8).fillColor(podCfg.cor)
          .text(`${r.posicao}º`, L + 5, rowY + 5, { width: COL_POS_W - 10, align: "center", lineBreak: false });
      } else {
        doc.font("Helvetica-Bold").fontSize(7.5).fillColor(COR_AZUL)
          .text(`${r.posicao}º`, L, cy, { width: COL_POS_W, align: "center", lineBreak: false });
      }

      // 2) RE
      const xRe = L + COL_POS_W;
      doc.font("Helvetica-Bold").fontSize(7.3).fillColor(COR_AZUL)
        .text(String(r.codigo || "—"), xRe + 2, cy, { width: COL_RE_W - 4, align: "center", lineBreak: false });

      // 3) Estudante
      const xNome = xRe + COL_RE_W;
      doc.font(isPodium ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor(isTop1 ? "#78350f" : "#1e293b")
        .text(String(r.estudante || "—").toUpperCase(), xNome + 5, cy, {
          width: COL_NOME_W - 10,
          lineBreak: false,
          ellipsis: true,
        });

      // 4) Turma
      const xTurma = xNome + COL_NOME_W;
      doc.font("Helvetica").fontSize(7.1).fillColor("#475569")
        .text(String(r.turma_nome || "—"), xTurma + 2, cy, {
          width: COL_TURMA_W - 4,
          align: "center",
          lineBreak: false,
          ellipsis: true,
        });

      // 5) Pontos
      const xPontos = xTurma + COL_TURMA_W;
      const pPillX = xPontos + 4;
      const pPillW = COL_PONTOS_W - 8;
      doc.roundedRect(pPillX, rowY + 3, pPillW, TR - 6, 3).fill(r.hasNotas ? "#eff6ff" : "#f1f5f9");
      doc.font("Helvetica-Bold").fontSize(8).fillColor(r.hasNotas ? "#1d4ed8" : "#94a3b8")
        .text(r.hasNotas ? r.pontos.toFixed(1) : "—", pPillX, rowY + 5, { width: pPillW, align: "center", lineBreak: false });

      // 6) Média
      const xMedia = xPontos + COL_PONTOS_W;
      const mPillX = xMedia + 4;
      const mPillW = COL_MEDIA_W - 8;
      const aprov = r.media >= 5.0;
      const mBg = r.hasNotas ? (aprov ? COR_VERDE_BG : COR_VERMELHO_BG) : "#f1f5f9";
      const mCor = r.hasNotas ? (aprov ? COR_VERDE : COR_VERMELHO) : "#94a3b8";
      doc.roundedRect(mPillX, rowY + 3, mPillW, TR - 6, 3).fill(mBg);
      doc.font("Helvetica-Bold").fontSize(8).fillColor(mCor)
        .text(r.hasNotas ? r.media.toFixed(1) : "—", mPillX, rowY + 5, { width: mPillW, align: "center", lineBreak: false });

      doc.y = rowY + TR;
    });

    // Borda inferior da tabela
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(1).stroke();
    doc.y += 14;

    // Assinaturas institucionais
    if (doc.y + 60 > MAX_Y) {
      doc.addPage();
      drawHeaderRetrato();
      doc.y += 10;
    }
    const sigW = 185;
    const sigLineY = doc.y + 28;
    const sigNames = ["Direção / Coordenação Pedagógica", "Secretaria Escolar"];
    [L + 20, L + PW - sigW - 20].forEach((sx, idx) => {
      doc.moveTo(sx, sigLineY).lineTo(sx + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#475569")
        .text(sigNames[idx], sx, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });
    });

    // Rodapés numerados "Página X de Y"
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.moveTo(L, FOOTER_Y - 3).lineTo(L + PW, FOOTER_Y - 3).strokeColor("#cbd5e1").lineWidth(0.4).stroke();
      doc.font("Helvetica").fontSize(6.5).fillColor("#64748b")
        .text(
          `${titulo} • ${periodoLabel} (${anoLetivo}) • Documento gerado pelo EDUCA.MELHOR • Página ${i + 1} de ${range.count}`,
          L,
          FOOTER_Y,
          { width: PW, align: "center", lineBreak: false }
        );
    }

    const ended = new Promise((resolve) => passThrough.on("end", resolve));
    doc.end();
    await ended;

    const pdfBuffer = Buffer.concat(pdfChunks);
    const slugEscopo = String(escopoCurto || "ranking")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, "_")
      .replace(/[^a-zA-Z0-9_-]/g, "");
    const slugPeriodo = isAnual ? "anual" : `${bimestreNum}bim`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="lista_ranking_${slugEscopo}_${slugPeriodo}_${anoLetivo}.pdf"`
    );
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.end(pdfBuffer);
  } catch (err) {
    console.error("[LISTA-RANKING] Erro ao gerar PDF:", err);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Erro ao gerar Lista de Ranking." });
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════
// LISTA DE PROFESSORES (Quadro Funcional & Folha de Assinatura Docente)
// GET /api/listas-impressao/professores
// Query params:
//   turno:            todos (default) | Matutino | Vespertino | Noturno | Integral
//   incluir_integral: 1 (default) | 0 — inclui docentes de 2 turnos que atuam no turno filtrado
//   vinculo:          todos (default) | efetivo | temporario (ou contrato) | outros
//   status:           ativos (default) | inativos | todos
//   abrangencia:      regencia (default) | ampliado (inclui Sala de Recursos/Coordenação Pedagógica)
//   modelo:           quadro (default) | assinatura
//   titulo:           Título customizado (opcional)
//   data:             YYYY-MM-DD (opcional — default: hoje em America/Sao_Paulo)
// ══════════════════════════════════════════════════════════════════════════
const MOCK_ADM_STAFF_IDS_PDF = new Set([
  "adm-terc-1",
  "adm-terc-2",
  "adm-terc-3",
  "adm-serv-4",
]);

function limparCpfDocentePdf(v) {
  return String(v || "").replace(/\D/g, "").slice(0, 14);
}

function mascararCpfLgpdPdf(cpfRaw) {
  const d = limparCpfDocentePdf(cpfRaw);
  if (d.length !== 11) return "";
  return `${d.slice(0, 3)}.***.***-${d.slice(9, 11)}`;
}

function normalizarNomeChaveDocentePdf(v) {
  return String(v || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizarTurnoDocentePdf(raw) {
  const s = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  if (s.includes("mat") && s.includes("not")) return "Matutino e Noturno";
  if (s.includes("vesp") && s.includes("not")) return "Vespertino e Noturno";
  if ((s.includes("mat") && s.includes("vesp")) || s.includes("int") || s.includes("diurno")) {
    return "Integral";
  }
  if (s.includes("mat") || s === "m") return "Matutino";
  if (s.includes("vesp") || s === "v" || s.includes("tarde")) return "Vespertino";
  if (s.includes("not") || s === "n" || s.includes("noite")) return "Noturno";
  return String(raw || "").trim();
}

function extrairTurnosAtuacaoDocentePdf(turnoLabel, turnosExtras = []) {
  const set = new Set();
  const addFromLabel = (lbl) => {
    const t = normalizarTurnoDocentePdf(lbl);
    if (!t) return;
    if (t === "Integral") {
      set.add("Matutino");
      set.add("Vespertino");
    } else if (t === "Matutino e Noturno") {
      set.add("Matutino");
      set.add("Noturno");
    } else if (t === "Vespertino e Noturno") {
      set.add("Vespertino");
      set.add("Noturno");
    } else if (t === "Matutino" || t === "Vespertino" || t === "Noturno") {
      set.add(t);
    }
  };
  addFromLabel(turnoLabel);
  for (const ex of turnosExtras) addFromLabel(ex);
  return set;
}

function mapFuncaoCategoriaDocentePdf(funcaoNorm) {
  const f = String(funcaoNorm || "").toLowerCase().trim();
  if (f === "professor" || f === "docente") return "professor";
  if (
    f.includes("diretor") ||
    f.includes("vice") ||
    f.includes("supervisor")
  ) {
    return "direcao";
  }
  if (
    f.includes("coord") ||
    f.includes("pedag") ||
    f.includes("orient") ||
    f.includes("aee") ||
    f.includes("recurso") ||
    f.includes("psicolog")
  ) {
    return "pedagogico";
  }
  if (f.includes("secret") || f.includes("admin")) return "administrativo";
  if (f.includes("discip") || f.includes("monitor") || f.includes("comand")) return "disciplinar";
  if (f.includes("vigil") || f.includes("terc")) return "terceirizado";
  return "apoio";
}

function mapFuncaoLabelDocentePdf(funcaoNorm) {
  const f = String(funcaoNorm || "").toLowerCase().trim();
  const mapa = {
    professor: "Professor(a) Regente",
    coordenador: "Coordenador(a) Pedagógico",
    coordenacao: "Coordenador(a) Pedagógico",
    orientador: "Orientador(a) Educacional",
    sala_recursos: "Professor(a) Sala de Recursos (AEE)",
    aee: "Professor(a) Sala de Recursos (AEE)",
    diretor: "Diretor(a)",
    vice_diretor: "Vice-Diretor(a)",
    supervisor: "Supervisor(a)",
    secretaria: "Secretário(a) Escolar",
  };
  return mapa[f] || (f ? f.charAt(0).toUpperCase() + f.slice(1) : "Servidor(a)");
}

function classificarVinculoDocentePdf(vinculoRaw) {
  const v = String(vinculoRaw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  if (!v || v === "efetivo" || v === "readaptado") {
    return {
      grupo: "efetivo",
      badge: "EFETIVO",
      cor: "#166534",
      bg: "#dcfce7",
      border: "#86efac",
    };
  }
  if (v.includes("temp") || v.includes("contrat") || v.includes("subst")) {
    return {
      grupo: "temporario",
      badge: "CONTRATO",
      cor: "#92400e",
      bg: "#fef3c7",
      border: "#fcd34d",
    };
  }
  if (v.includes("volunt")) {
    return {
      grupo: "outros",
      badge: "VOLUNT.",
      cor: "#4338ca",
      bg: "#e0e7ff",
      border: "#a5b4fc",
    };
  }
  if (v.includes("comiss")) {
    return {
      grupo: "outros",
      badge: "COMISS.",
      cor: "#6d28d9",
      bg: "#ede9fe",
      border: "#c4b5fd",
    };
  }
  if (v.includes("estag")) {
    return {
      grupo: "outros",
      badge: "ESTÁGIO",
      cor: "#0f766e",
      bg: "#ccfbf1",
      border: "#5eead4",
    };
  }
  return {
    grupo: "outros",
    badge: v.slice(0, 9).toUpperCase() || "OUTRO",
    cor: "#475569",
    bg: "#f1f5f9",
    border: "#cbd5e1",
  };
}

function formatarMatriculaOuCpfDocentePdf(matriculaRaw, cpfRaw) {
  const mat = String(matriculaRaw || "").trim();
  const ehPlaceholderInterno = /^(PROF|CAD|EQ)-\d+$/i.test(mat);
  if (mat && !ehPlaceholderInterno && mat !== "—") {
    return mat;
  }
  const cpfMasc = mascararCpfLgpdPdf(cpfRaw);
  return cpfMasc || "—";
}

function limparDisciplinasAtuacaoDocentePdf({ disciplinas = [], subcargo = "", cargo = "", categoria = "professor" }) {
  const listaLimpa = [];
  const seen = new Set();
  const pushItem = (txt) => {
    const t = String(txt || "").replace(/\.\.\.+$/, "").trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      listaLimpa.push(t);
    }
  };

  for (const d of disciplinas) pushItem(d);

  if (listaLimpa.length === 0 && subcargo) {
    String(subcargo)
      .split(/[,;/]/)
      .forEach((p) => pushItem(p));
  }

  if (listaLimpa.length === 0 && cargo) {
    const partes = String(cargo).split("—");
    if (partes.length > 1) {
      partes
        .slice(1)
        .join("—")
        .split(/[,;]/)
        .forEach((p) => pushItem(p));
    } else if (categoria === "pedagogico") {
      pushItem(cargo);
    }
  }

  if (listaLimpa.length === 0) {
    return categoria === "pedagogico" ? "Coord. / Apoio Pedagógico" : "Regência";
  }
  return listaLimpa.join(", ");
}

async function carregarDocentesUnificadosEscola(escolaId) {
  const [
    [profsRows],
    [vincsRows],
    [modRows],
    [cadRows],
    [admRows],
    [usrRows],
  ] = await Promise.all([
    pool.query(
      `SELECT p.id, p.cpf, p.nome, p.turno, p.status, p.aulas, d.nome AS disciplina_nome
         FROM professores p
         LEFT JOIN disciplinas d ON d.id = p.disciplina_id
        WHERE p.escola_id = ?
        ORDER BY p.id ASC`,
      [escolaId]
    ),
    pool
      .query(
        `SELECT pv.professor_id, pv.turno, pv.aulas, pv.status, d.nome AS disciplina_nome
           FROM professor_vinculos pv
           INNER JOIN professores p ON p.id = pv.professor_id
           LEFT JOIN disciplinas d ON d.id = pv.disciplina_id
          WHERE p.escola_id = ? AND (pv.status IS NULL OR pv.status = 'ativo')`,
        [escolaId]
      )
      .catch(() => [[]]),
    pool
      .query(
        `SELECT DISTINCT mo.professor_id, t.turno, d.nome AS disciplina_nome
           FROM modulacao mo
           INNER JOIN disciplinas d ON d.id = mo.disciplina_id
           LEFT JOIN turmas t ON t.id = mo.turma_id
          WHERE mo.escola_id = ?`,
        [escolaId]
      )
      .catch(() => [[]]),
    pool
      .query(
        `SELECT id, nome, cpf, funcao, ativo
           FROM cadastro_membros_escola
          WHERE escola_id = ?`,
        [escolaId]
      )
      .catch(() => [[]]),
    pool
      .query(
        `SELECT servidor_uid, tipo_registro, cpf, nome, matricula, categoria, vinculo, ativo, excluido, dados_json
           FROM administrativo_servidores
          WHERE escola_id = ?
          ORDER BY id ASC`,
        [escolaId]
      )
      .catch(() => [[]]),
    pool
      .query(
        `SELECT cpf, perfil
           FROM usuarios
          WHERE escola_id = ? AND (ativo IS NULL OR ativo = 1)`,
        [escolaId]
      )
      .catch(() => [[]]),
  ]);

  const perfisGestaoPorCpf = new Map();
  for (const usr of usrRows || []) {
    const c = limparCpfDocentePdf(usr.cpf);
    const pf = String(usr.perfil || "").toLowerCase().trim();
    if (!c || !pf) continue;
    if (["diretor", "vice_diretor", "secretaria", "administrativo"].includes(pf)) {
      perfisGestaoPorCpf.set(c, pf);
    }
  }

  const vincPorProf = new Map();
  for (const v of vincsRows || []) {
    if (!vincPorProf.has(v.professor_id)) vincPorProf.set(v.professor_id, []);
    vincPorProf.get(v.professor_id).push(v);
  }

  const modPorProf = new Map();
  for (const m of modRows || []) {
    if (!m.professor_id) continue;
    if (!modPorProf.has(m.professor_id)) modPorProf.set(m.professor_id, []);
    modPorProf.get(m.professor_id).push(m);
  }

  const overrides = {};
  const customStaff = [];
  const customByCpf = new Map();

  for (const row of admRows || []) {
    const uid = String(row.servidor_uid || "");
    if (!uid || MOCK_ADM_STAFF_IDS_PDF.has(uid)) continue;
    let parsed = {};
    try {
      parsed = row.dados_json ? JSON.parse(row.dados_json) : {};
    } catch {
      parsed = {};
    }
    if (!parsed || typeof parsed !== "object") parsed = {};

    if (row.tipo_registro === "override" || uid.startsWith("sys-") || uid.startsWith("cpf:")) {
      overrides[uid] = {
        ...parsed,
        id: uid,
        ...(Number(row.excluido) === 1 ? { _deleted: true } : {}),
      };
    } else if (Number(row.excluido) !== 1 && !parsed._deleted) {
      const itemCustom = {
        ...parsed,
        id: uid,
        cpf: limparCpfDocentePdf(parsed.cpf || row.cpf),
        nome: parsed.nome || row.nome || "Professor(a)",
        matricula: parsed.matricula || row.matricula || "",
        categoria: parsed.categoria || row.categoria || "",
        vinculo: parsed.vinculo || row.vinculo || "efetivo",
        ativo:
          parsed.ativo !== undefined
            ? Boolean(parsed.ativo)
            : Number(row.ativo) === 1,
      };
      customStaff.push(itemCustom);
      if (itemCustom.cpf) {
        customByCpf.set(itemCustom.cpf, itemCustom);
      }
    }
  }

  const mapaPorChave = new Map();

  // 1) Professores cadastrados em `professores`
  for (const p of profsRows || []) {
    const cpfLimpo = limparCpfDocentePdf(p.cpf);
    const chave = cpfLimpo ? `cpf:${cpfLimpo}` : `prof:${p.id}`;
    const pVincs = vincPorProf.get(p.id) || [];
    const pMods = modPorProf.get(p.id) || [];

    const turnosSet = new Set(
      pVincs.map((v) => normalizarTurnoDocentePdf(v.turno)).filter(Boolean)
    );
    if (turnosSet.size === 0) {
      pMods.forEach((m) => {
        const tn = normalizarTurnoDocentePdf(m.turno);
        if (tn) turnosSet.add(tn);
      });
    }
    if (p.turno) {
      const tn = normalizarTurnoDocentePdf(p.turno);
      if (tn) turnosSet.add(tn);
    }
    const turnosArr = [...turnosSet];

    const disciplinasSet = new Set(
      pVincs.map((v) => v.disciplina_nome).filter(Boolean)
    );
    if (disciplinasSet.size === 0) {
      pMods.forEach((m) => {
        if (m.disciplina_nome) disciplinasSet.add(m.disciplina_nome);
      });
    }
    if (disciplinasSet.size === 0 && p.disciplina_nome) {
      disciplinasSet.add(p.disciplina_nome);
    }
    const disciplinasArr = [...disciplinasSet];

    const totalAulas = pVincs.reduce(
      (acc, v) => acc + (Number(v.aulas) || 0),
      Number(p.aulas) || 0
    );
    const chInferida = totalAulas > 0 && totalAulas <= 20 ? "20h" : "40h";

    const temMat = turnosArr.some((t) => t.includes("Matutino") || t === "Integral");
    const temVesp = turnosArr.some((t) => t.includes("Vespertino") || t === "Integral");
    const temNot = turnosArr.some((t) => t.includes("Noturno"));

    let turnoLabel = "Integral";
    if (chInferida === "20h") {
      if (temNot && !temMat && !temVesp) turnoLabel = "Noturno";
      else if (temVesp && !temMat) turnoLabel = "Vespertino";
      else turnoLabel = "Matutino";
    } else {
      if (temMat && temNot && !temVesp) turnoLabel = "Matutino e Noturno";
      else if (temVesp && temNot && !temMat) turnoLabel = "Vespertino e Noturno";
      else if (temNot && !temMat && !temVesp) turnoLabel = "Noturno";
      else if (temMat && !temVesp && !temNot && turnosArr.length === 1) turnoLabel = "Matutino";
      else if (temVesp && !temMat && !temNot && turnosArr.length === 1) turnoLabel = "Vespertino";
      else turnoLabel = "Integral";
    }

    const pAtivo = p.status
      ? String(p.status).toLowerCase() !== "inativo"
      : true;

    if (mapaPorChave.has(chave)) {
      const prev = mapaPorChave.get(chave);
      const mergedDiscs = [...new Set([...(prev.disciplinas || []), ...disciplinasArr])];
      const mergedTurnos = [...new Set([...(prev.turnosOriginais || []), ...turnosArr])];
      mapaPorChave.set(chave, {
        ...prev,
        id: pAtivo ? `sys-prof-${p.id}` : prev.id,
        altIds: [...(prev.altIds || []), `sys-prof-${p.id}`],
        ativo: prev.ativo || pAtivo,
        disciplinas: mergedDiscs,
        turnosOriginais: mergedTurnos,
      });
      continue;
    }

    mapaPorChave.set(chave, {
      id: `sys-prof-${p.id}`,
      altIds: [`sys-prof-${p.id}`],
      nome: p.nome || "Professor(a)",
      cpf: cpfLimpo,
      matricula: `PROF-${p.id}`,
      cargo:
        disciplinasArr.length > 0
          ? `Professor(a) — ${disciplinasArr.join(", ")}`
          : "Professor(a) Regente",
      subcargo: "",
      categoria: "professor",
      vinculo: "efetivo",
      carga_horaria: chInferida,
      turno: turnoLabel,
      turnosOriginais: turnosArr,
      disciplinas: disciplinasArr,
      ativo: pAtivo,
    });
  }

  // 2) Membros de `cadastro_membros_escola` (enriquece função ou adiciona docentes/pedagógicos)
  for (const m of cadRows || []) {
    const funcaoNorm = String(m.funcao || "").toLowerCase().trim();
    if (funcaoNorm === "aluno" || funcaoNorm === "responsavel") continue;

    const cpfLimpo = limparCpfDocentePdf(m.cpf);
    const chave = cpfLimpo ? `cpf:${cpfLimpo}` : `cad:${m.id}`;

    if (mapaPorChave.has(chave)) {
      const atual = mapaPorChave.get(chave);
      const cargoExtra = mapFuncaoLabelDocentePdf(funcaoNorm);
      if (!String(atual.cargo || "").includes(cargoExtra) && funcaoNorm !== "professor") {
        atual.cargo = `${cargoExtra} / ${atual.cargo}`;
        atual.categoria = mapFuncaoCategoriaDocentePdf(funcaoNorm);
      }
      continue;
    }

    mapaPorChave.set(chave, {
      id: `sys-cad-${m.id}`,
      altIds: [`sys-cad-${m.id}`],
      nome: m.nome || "Servidor(a)",
      cpf: cpfLimpo,
      matricula: `CAD-${m.id}`,
      cargo: mapFuncaoLabelDocentePdf(funcaoNorm),
      subcargo: "",
      categoria: mapFuncaoCategoriaDocentePdf(funcaoNorm),
      vinculo: "efetivo",
      carga_horaria: "40h",
      turno: "Integral",
      turnosOriginais: ["Integral"],
      disciplinas: [],
      ativo: Number(m.ativo ?? 1) === 1,
    });
  }

  // 3) Aplica overrides da ficha funcional (`administrativo_servidores`)
  const listaSistema = [];
  const cpfsSistema = new Set();
  const nomesSistema = new Set();

  for (const u of mapaPorChave.values()) {
    let ov = overrides[u.id] || null;
    if (!ov && Array.isArray(u.altIds)) {
      for (const aid of u.altIds) {
        if (overrides[aid]) {
          ov = overrides[aid];
          break;
        }
      }
    }
    if (!ov && u.cpf && overrides[`cpf:${u.cpf}`]) {
      ov = overrides[`cpf:${u.cpf}`];
    }
    const temOverrideExplicito = Boolean(ov);
    ov = ov || {};
    if (ov._deleted) continue;

    const customMatch = !temOverrideExplicito && u.cpf ? customByCpf.get(u.cpf) : null;

    const turnoEfetivo = normalizarTurnoDocentePdf(
      ov.turno || customMatch?.turno || u.turno || "Integral"
    );
    const turnosAtuacao = ov.turno
      ? extrairTurnosAtuacaoDocentePdf(ov.turno)
      : extrairTurnosAtuacaoDocentePdf(turnoEfetivo, u.turnosOriginais || []);

    let categoriaInferida = u.categoria || "professor";
    if (
      !ov.categoria &&
      !customMatch?.categoria &&
      categoriaInferida === "professor" &&
      (!u.disciplinas || u.disciplinas.length === 0) &&
      u.cpf &&
      perfisGestaoPorCpf.has(u.cpf)
    ) {
      categoriaInferida = mapFuncaoCategoriaDocentePdf(perfisGestaoPorCpf.get(u.cpf));
    }

    const itemFinal = {
      id: u.id,
      nome: String(ov.nome || customMatch?.nome || u.nome || "Professor(a)").trim(),
      cpf: limparCpfDocentePdf(ov.cpf || u.cpf),
      matricula: ov.matricula || customMatch?.matricula || u.matricula || "",
      categoria: ov.categoria || customMatch?.categoria || categoriaInferida,
      vinculo: ov.vinculo || customMatch?.vinculo || u.vinculo || "efetivo",
      carga_horaria: ov.carga_horaria || customMatch?.carga_horaria || u.carga_horaria || "40h",
      turno: turnoEfetivo || "Integral",
      turnosAtuacao,
      cargo: ov.cargo || customMatch?.cargo || u.cargo || "",
      subcargo: ov.subcargo || customMatch?.subcargo || u.subcargo || "",
      disciplinas: u.disciplinas || [],
      ativo:
        ov.ativo !== undefined
          ? Boolean(ov.ativo)
          : u.ativo !== undefined
          ? Boolean(u.ativo)
          : true,
    };

    listaSistema.push(itemFinal);
    if (itemFinal.cpf) cpfsSistema.add(itemFinal.cpf);
    nomesSistema.add(normalizarNomeChaveDocentePdf(itemFinal.nome));
  }

  // 4) Anexa docentes cadastrados diretamente no Módulo Administrativo (`customStaff`) sem duplicar CPF/Nome
  const listaCustom = [];
  for (const c of customStaff) {
    if (c.cpf && cpfsSistema.has(c.cpf)) continue;
    if (!c.cpf && nomesSistema.has(normalizarNomeChaveDocentePdf(c.nome))) continue;

    const turnoEfetivo = normalizarTurnoDocentePdf(c.turno || "Integral");
    listaCustom.push({
      id: c.id,
      nome: String(c.nome || "Professor(a)").trim(),
      cpf: c.cpf,
      matricula: c.matricula || "",
      categoria: c.categoria || "professor",
      vinculo: c.vinculo || "efetivo",
      carga_horaria: c.carga_horaria || "40h",
      turno: turnoEfetivo || "Integral",
      turnosAtuacao: extrairTurnosAtuacaoDocentePdf(turnoEfetivo),
      cargo: c.cargo || "",
      subcargo: c.subcargo || "",
      disciplinas: [],
      ativo: Boolean(c.ativo),
    });
  }

  return [...listaSistema, ...listaCustom].sort((a, b) =>
    String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR", {
      sensitivity: "base",
    })
  );
}

router.get("/professores", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const {
      turno: turnoQuery = "todos",
      incluir_integral: incluirIntegralQuery = "1",
      vinculo: vinculoQuery = "todos",
      status: statusQuery = "ativos",
      abrangencia: abrangenciaQuery = "regencia",
      modelo: modeloQuery = "quadro",
      titulo: tituloParam,
      data: dataParam,
    } = req.query;

    const anoLetivo = anoLetivoPadrao();
    const turnoNorm =
      String(turnoQuery || "todos").toLowerCase() === "todos"
        ? "todos"
        : normalizarTurnoDocentePdf(turnoQuery);
    const incluirIntegral = String(incluirIntegralQuery) !== "0";
    const vinculoFiltro = String(vinculoQuery || "todos")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
    const statusFiltro = String(statusQuery || "ativos").toLowerCase().trim();
    const abrangencia = String(abrangenciaQuery || "regencia").toLowerCase().trim();
    const isAssinatura = String(modeloQuery || "quadro").toLowerCase().trim() === "assinatura";

    // 1) Dados da escola, logos e quadro unificado de servidores em paralelo
    const [[[escola]], logosObj, todosServidores] = await Promise.all([
      pool.query(
        "SELECT id, nome, apelido, endereco, cidade, estado FROM escolas WHERE id = ?",
        [escola_id]
      ),
      getEscolaLogos(escola_id),
      carregarDocentesUnificadosEscola(escola_id),
    ]);

    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = logosObj;

    // 2) Filtrar por Abrangência (Regência vs Regência + Pedagógico/Sala de Recursos)
    const categoriasAceitas =
      abrangencia === "ampliado"
        ? new Set(["professor", "pedagogico"])
        : new Set(["professor"]);

    const filtrados = todosServidores
      .filter((s) => {
        if (!categoriasAceitas.has(String(s.categoria || "professor").toLowerCase())) {
          return false;
        }
        if (statusFiltro === "ativos" && !s.ativo) return false;
        if (statusFiltro === "inativos" && s.ativo) return false;

        const vincInfo = classificarVinculoDocentePdf(s.vinculo);
        if (vinculoFiltro === "efetivo" && vincInfo.grupo !== "efetivo") return false;
        if (
          (vinculoFiltro === "temporario" || vinculoFiltro === "contrato") &&
          vincInfo.grupo !== "temporario"
        ) {
          return false;
        }
        if (vinculoFiltro === "outros" && vincInfo.grupo !== "outros") return false;

        if (turnoNorm !== "todos") {
          const isMultiTurno =
            s.turno === "Integral" ||
            String(s.turno || "").includes(" e ") ||
            (s.turnosAtuacao && s.turnosAtuacao.size >= 2);

          if (turnoNorm === "Integral") {
            if (!isMultiTurno) return false;
          } else if (incluirIntegral) {
            if (!s.turnosAtuacao || !s.turnosAtuacao.has(turnoNorm)) return false;
          } else {
            if (s.turno !== turnoNorm) return false;
          }
        }

        return true;
      })
      .map((s) => ({
        ...s,
        vincInfo: classificarVinculoDocentePdf(s.vinculo),
        matriculaExibicao: formatarMatriculaOuCpfDocentePdf(s.matricula, s.cpf),
        atuacaoExibicao: limparDisciplinasAtuacaoDocentePdf(s),
      }));

    if (filtrados.length === 0) {
      return res.status(404).json({
        error: "Nenhum professor encontrado para os filtros selecionados.",
      });
    }

    // 3) Metadados e Rótulos do Cabeçalho
    const tituloPadrao = isAssinatura
      ? "LISTA DE ASSINATURA — PROFESSORES"
      : "LISTA DE PROFESSORES";
    const titulo = tituloParam ? String(tituloParam).trim().toUpperCase() : tituloPadrao;

    const dataAplicacao =
      dataParam ||
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const dataFormatada = fmtDataBr(dataAplicacao);

    const turnoDisplay =
      turnoNorm === "todos"
        ? "Todos os Turnos"
        : turnoNorm === "Integral"
        ? "Integral (2 Turnos)"
        : incluirIntegral
        ? `${turnoNorm} (+ Integral)`
        : `Só ${turnoNorm}`;

    const vinculoDisplay =
      vinculoFiltro === "efetivo"
        ? "Efetivos"
        : vinculoFiltro === "temporario" || vinculoFiltro === "contrato"
        ? "Contrato Temporário"
        : vinculoFiltro === "outros"
        ? "Outros Vínculos"
        : "Todos os Vínculos";

    const statusDisplay =
      statusFiltro === "inativos"
        ? "Inativos"
        : statusFiltro === "todos"
        ? "Ativos e Inativos"
        : "Ativos";

    // 4) Estatísticas do grupo listado
    const totalDocentes = filtrados.length;
    const qtdEfetivos = filtrados.filter((d) => d.vincInfo.grupo === "efetivo").length;
    const qtdTemporarios = filtrados.filter((d) => d.vincInfo.grupo === "temporario").length;
    const qtd40h = filtrados.filter((d) => String(d.carga_horaria || "").includes("40")).length;
    const qtd20h = filtrados.filter((d) => String(d.carga_horaria || "").includes("20")).length;
    const qtdOutrosCh = Math.max(0, totalDocentes - qtd40h - qtd20h);
    const pctEfetivos = Math.round((qtdEfetivos / totalDocentes) * 100);
    const pctTemporarios = Math.round((qtdTemporarios / totalDocentes) * 100);

    // ══════════════════════════════════════════════════════════════════════
    // 5) GERAÇÃO DO PDF PREMIUM A4 RETRATO
    // ══════════════════════════════════════════════════════════════════════
    const L = 36;
    const R = 36;
    const PAGE_W = 595.28;
    const PAGE_H = 841.89;
    const PW = PAGE_W - L - R; // 523.28 pt
    const FOOTER_Y = PAGE_H - 24;
    const MAX_Y = FOOTER_Y - 12;

    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555555";
    const COR_VERDE = "#166534";
    const COR_VERDE_BG = "#dcfce7";

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 28, bottom: 0, left: L, right: R },
      bufferPages: true,
      info: {
        Title: `${titulo} (${anoLetivo})`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: "Relação Oficial do Corpo Docente",
      },
    });

    const pdfChunks = [];
    const passThrough = new PassThrough();
    passThrough.on("data", (c) => pdfChunks.push(c));
    doc.pipe(passThrough);

    const drawHeaderDocentes = () => {
      const headerTop = 28;
      const logoSize = 54;

      if (hasLogoLeft && logoLeft) {
        doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
      }
      if (hasLogoRight && logoRight) {
        doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });
      }

      const hx = L + logoSize + 8;
      const hw = PW - (logoSize + 8) * 2;

      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(COR_AZUL)
        .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 3, {
          width: hw,
          align: "center",
        });
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(COR_AZUL)
        .text(
          `COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`,
          hx,
          doc.y + 1,
          { width: hw, align: "center" }
        );
      const nomeCompleto = escola?.apelido
        ? `${escola.nome} — ${escola.apelido}`
        : escola?.nome || "";
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(COR_AZUL)
        .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(COR_CINZA)
        .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

      doc.y = Math.max(doc.y + 5, headerTop + logoSize + 4);
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
      doc.y += 3;
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
      doc.y += 8;
    };

    drawHeaderDocentes();

    // Título principal
    doc
      .font("Helvetica-Bold")
      .fontSize(13)
      .fillColor(COR_AZUL)
      .text(titulo, L, doc.y, { width: PW, align: "center" });
    doc.y += 4;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#cccccc").lineWidth(0.5).stroke();
    doc.y += 6;

    // Faixa de identificação institucional (#f0f4ff)
    const infoY = doc.y;
    const infoH = 20;
    doc.roundedRect(L, infoY, PW, infoH, 3).fillAndStroke("#f0f4ff", "#c7d2fe");

    const infoCols = [
      { label: "Turno:", value: turnoDisplay },
      { label: "Vínculo:", value: vinculoDisplay },
      { label: "Situação:", value: statusDisplay },
      { label: "Data:", value: dataFormatada },
      { label: "Total:", value: `${totalDocentes} docente(s)` },
    ];
    const infoColW = PW / infoCols.length;
    infoCols.forEach((col, i) => {
      const cx = L + infoColW * i + 5;
      doc
        .font("Helvetica-Bold")
        .fontSize(6.7)
        .fillColor(COR_AZUL)
        .text(col.label, cx, infoY + 6.2, {
          width: infoColW - 8,
          lineBreak: false,
          continued: true,
        });
      doc
        .font("Helvetica")
        .fontSize(6.7)
        .fillColor("#334155")
        .text(` ${col.value}`, { lineBreak: false });
    });
    doc.y = infoY + infoH + 7;

    // Cards de estatísticas resumo
    const statY = doc.y;
    const statH = 23;
    const statW = PW / 5;
    const statsCards = [
      {
        label: "Docentes Listados",
        value: String(totalDocentes),
        cor: COR_AZUL,
        bg: "#f0f4ff",
        border: "#c7d2fe",
      },
      {
        label: "Efetivos (SEEDF)",
        value: `${qtdEfetivos} (${pctEfetivos}%)`,
        cor: COR_VERDE,
        bg: COR_VERDE_BG,
        border: "#86efac",
      },
      {
        label: "Contrato Temp.",
        value: `${qtdTemporarios} (${pctTemporarios}%)`,
        cor: "#92400e",
        bg: "#fef3c7",
        border: "#fcd34d",
      },
      {
        label: "Regime 40h",
        value: String(qtd40h),
        cor: "#1d4ed8",
        bg: "#eff6ff",
        border: "#bfdbfe",
      },
      {
        label: qtdOutrosCh > 0 ? "Regime 20h / 30h" : "Regime 20h",
        value: String(qtd20h + qtdOutrosCh),
        cor: "#334155",
        bg: "#f8fafc",
        border: "#cbd5e1",
      },
    ];
    statsCards.forEach((s, i) => {
      const sx = L + statW * i + (i > 0 ? 3 : 0);
      const sw = statW - (i > 0 ? 3 : 0);
      doc.roundedRect(sx, statY, sw, statH, 3).fillAndStroke(s.bg, s.border);
      doc
        .font("Helvetica")
        .fontSize(6)
        .fillColor(s.cor)
        .text(s.label, sx + 2, statY + 3, { width: sw - 4, align: "center", lineBreak: false });
      doc
        .font("Helvetica-Bold")
        .fontSize(8.8)
        .fillColor(s.cor)
        .text(s.value, sx + 2, statY + 10.5, { width: sw - 4, align: "center", lineBreak: false });
    });
    doc.y = statY + statH + 9;

    // ── Configuração das colunas da Tabela (Modo Quadro Docente vs Modo Assinatura) ──
    const COL_N_W = 24;
    const COL_MAT_W = isAssinatura ? 64 : 66;
    const COL_VINC_W = isAssinatura ? 54 : 58;
    const COL_TURNO_W = isAssinatura ? 62 : 76;
    const COL_EXTRA_W = isAssinatura ? 155 : 124; // Assinatura vs Componente(s)/Atuação
    const COL_NOME_W = PW - COL_N_W - COL_MAT_W - COL_VINC_W - COL_TURNO_W - COL_EXTRA_W;
    const TH = 17;
    const TR = isAssinatura ? 22 : 18.5;

    const drawDocentesTableHeader = (y) => {
      doc.rect(L, y, PW, TH).fill(COR_AZUL);
      let tx = L;
      const cols = [
        { text: "Nº", w: COL_N_W, align: "center" },
        { text: "MATRÍC. / CPF", w: COL_MAT_W, align: "center" },
        { text: "PROFESSOR(A)", w: COL_NOME_W, align: "left" },
        { text: "VÍNCULO", w: COL_VINC_W, align: "center" },
        { text: isAssinatura ? "TURNO" : "TURNO / CH", w: COL_TURNO_W, align: "center" },
        { text: isAssinatura ? "ASSINATURA" : "COMPONENTE(S) / ATUAÇÃO", w: COL_EXTRA_W, align: isAssinatura ? "center" : "left" },
      ];
      cols.forEach((col) => {
        doc
          .font("Helvetica-Bold")
          .fontSize(7)
          .fillColor("#ffffff")
          .text(col.text, tx + 3, y + 5, { width: col.w - 6, align: col.align, lineBreak: false });
        tx += col.w;
      });
      doc.y = y + TH;
    };

    const abrirNovaPaginaDocentes = () => {
      doc.addPage();
      drawHeaderDocentes();
      const cY = doc.y;
      doc.roundedRect(L, cY, PW, 16, 3).fillAndStroke("#f0f4ff", "#c7d2fe");
      doc
        .font("Helvetica-Bold")
        .fontSize(7.2)
        .fillColor(COR_AZUL)
        .text(`${titulo} (Continuação)`, L + 8, cY + 4.2, { lineBreak: false });
      doc
        .font("Helvetica")
        .fontSize(6.8)
        .fillColor("#475569")
        .text(`${turnoDisplay}  •  ${vinculoDisplay}  •  Ano Letivo ${anoLetivo}`, L, cY + 4.5, {
          width: PW - 8,
          align: "right",
          lineBreak: false,
        });
      doc.y = cY + 20;
      drawDocentesTableHeader(doc.y);
    };

    drawDocentesTableHeader(doc.y);

    filtrados.forEach((d, i) => {
      const sufixoInativo = statusFiltro === "todos" && !d.ativo ? " (INATIVO)" : "";
      const textoNome = `${String(d.nome || "—").toUpperCase()}${sufixoInativo}`;

      doc.font("Helvetica").fontSize(7.6);
      const hNomeRaw = doc.heightOfString(textoNome, { width: COL_NOME_W - 10 });
      const hNome = Math.min(18.5, Math.max(9, hNomeRaw));

      let hExtra = 9;
      if (!isAssinatura) {
        doc.font("Helvetica").fontSize(6.9);
        const hExtraRaw = doc.heightOfString(d.atuacaoExibicao, { width: COL_EXTRA_W - 8 });
        hExtra = Math.min(18.5, Math.max(8.5, hExtraRaw));
      }

      const maxContentH = Math.max(hNome, hExtra);
      const rowH = isAssinatura
        ? Math.max(22, maxContentH + 7.5)
        : Math.max(18, maxContentH + 6.5);

      if (doc.y + rowH > MAX_Y) {
        abrirNovaPaginaDocentes();
      }

      const rowY = doc.y;
      if (i % 2 === 0) {
        doc.rect(L, rowY, PW, rowH).fill("#f8fafc");
      }

      doc
        .moveTo(L, rowY + rowH)
        .lineTo(L + PW, rowY + rowH)
        .strokeColor("#cbd5e1")
        .lineWidth(0.35)
        .stroke();

      // Divisórias verticais
      let bx = L;
      [COL_N_W, COL_MAT_W, COL_NOME_W, COL_VINC_W, COL_TURNO_W].forEach((w) => {
        bx += w;
        doc
          .moveTo(bx, rowY)
          .lineTo(bx, rowY + rowH)
          .strokeColor("#cbd5e1")
          .lineWidth(0.3)
          .stroke();
      });

      const cySingle = rowY + (rowH - 8) / 2 + 0.5;

      // 1) Nº
      doc
        .font("Helvetica")
        .fontSize(7.2)
        .fillColor("#64748b")
        .text(String(i + 1), L + 1, cySingle, {
          width: COL_N_W - 2,
          align: "center",
          lineBreak: false,
        });

      // 2) Matrícula / CPF mascarado
      const xMat = L + COL_N_W;
      doc
        .font("Helvetica-Bold")
        .fontSize(7)
        .fillColor(COR_AZUL)
        .text(d.matriculaExibicao, xMat + 2, cySingle, {
          width: COL_MAT_W - 4,
          height: 9,
          align: "center",
          lineBreak: false,
          ellipsis: true,
        });

      // 3) Nome do Professor(a) (1 ou 2 linhas centralizadas verticalmente, sem corte)
      const xNome = xMat + COL_MAT_W;
      const yNome = rowY + (rowH - hNome) / 2 + 0.3;
      doc
        .font("Helvetica")
        .fontSize(7.6)
        .fillColor(d.ativo ? "#1e293b" : "#94a3b8")
        .text(textoNome, xNome + 5, yNome, {
          width: COL_NOME_W - 10,
          height: hNome + 1.5,
          ellipsis: true,
        });

      // 4) Vínculo (Badge colorido Efetivo vs Contrato)
      const xVinc = xNome + COL_NOME_W;
      const badgeH = 12.5;
      const badgeY = rowY + (rowH - badgeH) / 2;
      const badgeX = xVinc + 4;
      const badgeW = COL_VINC_W - 8;
      doc
        .roundedRect(badgeX, badgeY, badgeW, badgeH, 3)
        .fillAndStroke(d.vincInfo.bg, d.vincInfo.border);
      doc
        .font("Helvetica-Bold")
        .fontSize(6.3)
        .fillColor(d.vincInfo.cor)
        .text(d.vincInfo.badge, badgeX, badgeY + 3.2, {
          width: badgeW,
          align: "center",
          lineBreak: false,
        });

      // 5) Turno / CH
      const xTurno = xVinc + COL_VINC_W;
      const turnoCurto =
        d.turno === "Matutino e Noturno"
          ? "Mat./Not."
          : d.turno === "Vespertino e Noturno"
          ? "Vesp./Not."
          : d.turno || "—";
      const textoTurnoCol = isAssinatura
        ? turnoCurto
        : `${turnoCurto}${d.carga_horaria ? ` • ${d.carga_horaria}` : ""}`;
      doc
        .font("Helvetica")
        .fontSize(7)
        .fillColor("#334155")
        .text(textoTurnoCol, xTurno + 2, cySingle, {
          width: COL_TURNO_W - 4,
          height: 9,
          align: "center",
          lineBreak: false,
          ellipsis: true,
        });

      // 6) Componente(s) / Atuação OU Campo em branco p/ Assinatura
      const xExtra = xTurno + COL_TURNO_W;
      if (!isAssinatura) {
        const yExtra = rowY + (rowH - hExtra) / 2 + 0.3;
        doc
          .font("Helvetica")
          .fontSize(6.9)
          .fillColor("#475569")
          .text(d.atuacaoExibicao, xExtra + 4, yExtra, {
            width: COL_EXTRA_W - 8,
            height: hExtra + 1.5,
            ellipsis: true,
          });
      }

      doc.y = rowY + rowH;
    });

    // Borda inferior da tabela
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(1).stroke();
    doc.y += 10;

    // Assinaturas institucionais no rodapé final
    if (doc.y + 44 > MAX_Y) {
      doc.addPage();
      drawHeaderDocentes();
      const cY = doc.y;
      doc.roundedRect(L, cY, PW, 16, 3).fillAndStroke("#f0f4ff", "#c7d2fe");
      doc
        .font("Helvetica-Bold")
        .fontSize(7.2)
        .fillColor(COR_AZUL)
        .text(`${titulo} — Encerramento (${totalDocentes} docentes listados)`, L + 8, cY + 4.2, {
          lineBreak: false,
        });
      doc.y = cY + 26;
    }
    const sigW = 185;
    const sigLineY = doc.y + 24;
    const sigNames = ["Direção / Vice-Direção", "Coordenação Pedagógica / Secretaria"];
    [L + 20, L + PW - sigW - 20].forEach((sx, idx) => {
      doc.moveTo(sx, sigLineY).lineTo(sx + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor("#475569")
        .text(sigNames[idx], sx, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });
    });

    // Rodapés numerados "Página X de Y"
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc
        .moveTo(L, FOOTER_Y - 3)
        .lineTo(L + PW, FOOTER_Y - 3)
        .strokeColor("#cbd5e1")
        .lineWidth(0.4)
        .stroke();
      doc
        .font("Helvetica")
        .fontSize(6.5)
        .fillColor("#64748b")
        .text(
          `${titulo} • ${turnoDisplay} • ${vinculoDisplay} (${anoLetivo}) • Documento gerado pelo EDUCA.MELHOR • Página ${i + 1} de ${range.count}`,
          L,
          FOOTER_Y,
          { width: PW, align: "center", lineBreak: false }
        );
    }

    const ended = new Promise((resolve) => passThrough.on("end", resolve));
    doc.end();
    await ended;

    const pdfBuffer = Buffer.concat(pdfChunks);
    const slugTurno = String(turnoNorm || "todos")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, "_");
    const slugVinc = String(vinculoFiltro || "todos").replace(/[^a-z0-9_-]/g, "");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="lista_professores_${slugTurno}_${slugVinc}_${anoLetivo}.pdf"`
    );
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.end(pdfBuffer);
  } catch (err) {
    console.error("[LISTA-PROFESSORES] Erro ao gerar PDF:", err);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Erro ao gerar Lista de Professores." });
    }
  }
});

// ── Rota principal: GET /api/listas-impressao/:turmaId ──────────────────
// Query params:
//   tipo:   assinatura_prova | chamada | assinatura_geral | branco
//   titulo: Título customizado (opcional)
//   data:   Data de aplicação (YYYY-MM-DD, opcional — default: hoje)
//   linhas: Nº de linhas para lista em branco (opcional, default: 30)
router.get("/:turmaId", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { turmaId } = req.params;
    const {
      tipo = "assinatura_prova",
      titulo: tituloParam,
      data: dataParam,
      linhas: linhasParam,
    } = req.query;

    const anoLetivo = anoLetivoPadrao();

    // ── Dados da escola ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade, estado FROM escolas WHERE id = ?",
      [escola_id]
    );

    // ── Dados da turma ──
    const [[turma]] = await pool.query(
      "SELECT id, nome, turno, ano, serie FROM turmas WHERE id = ? AND escola_id = ?",
      [turmaId, escola_id]
    );
    if (!turma) return res.status(404).json({ error: "Turma não encontrada." });

    // ── Alunos da turma (via matrícula, ano letivo) ──
    const [alunos] = await pool.query(
      `SELECT a.id, a.codigo, a.estudante
       FROM matriculas m
       INNER JOIN alunos a ON a.id = m.aluno_id
       WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
       ORDER BY a.estudante ASC`,
      [turmaId, escola_id, anoLetivo]
    );

    // ── Títulos por tipo ──
    const TITULOS_PADRAO = {
      assinatura_prova: "LISTA DE ASSINATURA — PROVA",
      chamada: "LISTA DE CHAMADA",
      assinatura_geral: "LISTA DE ASSINATURA — GERAL",
      branco: "LISTA EM BRANCO",
    };

    const titulo = tituloParam
      ? tituloParam.toUpperCase()
      : TITULOS_PADRAO[tipo] || "LISTA PARA IMPRESSÃO";

    const dataAplicacao =
      dataParam ||
      new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const dataFormatada = fmtDataBr(dataAplicacao);
    const qtdLinhas = Number(linhasParam) || 30;

    // ── Logos ────────────────────────────────────────────────────────
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════
    // GERAR PDF
    // ══════════════════════════════════════════════════════════════════
    const L = 40;
    const R = 40;
    const PW = 595.28 - L - R;
    const PAGE_H = 841.89;
    const FOOTER_Y = PAGE_H - 25;
    const MAX_Y = FOOTER_Y - 15;

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 30, bottom: 0, left: L, right: R },
      autoFirstPage: true,
      info: {
        Title: `${titulo} - ${turma.nome}`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: titulo,
      },
    });

    res.setHeader("Content-Type", "application/pdf");
    const nomeArquivo = `lista_${tipo}_${turma.nome.replace(/\s+/g, "_")}.pdf`;
    res.setHeader("Content-Disposition", `inline; filename="${nomeArquivo}"`);

    const pdfChunks = [];
    const { PassThrough } = await import("stream");
    const passThrough = new PassThrough();
    passThrough.on("data", (chunk) => pdfChunks.push(chunk));
    doc.pipe(passThrough);

    let pageNum = 1;

    // ── Cores ──
    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555";

    // ── Funções auxiliares ────────────────────────────────────────────
    function drawFooter() {
      doc
        .font("Helvetica")
        .fontSize(6.5)
        .fillColor("#aaa")
        .text(
          `${titulo} • ${turma.nome} • Documento gerado pelo EDUCA.MELHOR • Página ${pageNum}`,
          L,
          FOOTER_Y,
          { width: PW, align: "center", lineBreak: false }
        );
    }

    function drawLine(cor = "#ccc") {
      doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(cor).lineWidth(0.5).stroke();
    }

    function ensureSpace(needed) {
      if (doc.y + needed > MAX_Y) {
        drawFooter();
        doc.addPage();
        pageNum++;
        doc.y = 30;
      }
    }

    // ══════════════════════════════════════════════════════════════════
    // CABEÇALHO INSTITUCIONAL (idêntico ao Relatório Disciplinar)
    // ══════════════════════════════════════════════════════════════════
    const headerTop = doc.y;
    const logoSize = 58;

    if (hasLogoLeft) {
      doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
    }
    if (hasLogoRight) {
      doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });
    }

    const hx = L + logoSize + 8;
    const hw = PW - (logoSize + 8) * 2;

    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(COR_AZUL)
      .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 4, {
        width: hw,
        align: "center",
      });

    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COR_AZUL)
      .text(
        `COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`,
        hx,
        doc.y + 1,
        { width: hw, align: "center" }
      );

    const escolaNome = escola?.nome || "CENTRO DE ENSINO FUNDAMENTAL 04";
    const escolaApelido = escola?.apelido || "";
    const nomeCompleto = escolaApelido ? `${escolaNome} — ${escolaApelido}` : escolaNome;
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(COR_AZUL)
      .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });

    const enderecoEscola = escola?.endereco || "Endereço não cadastrado";
    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor(COR_CINZA)
      .text(enderecoEscola, hx, doc.y + 1, { width: hw, align: "center" });

    doc.y = headerTop + logoSize + 4;

    // Linhas decorativas
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
    doc.y += 3;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
    doc.y += 8;

    // TÍTULO
    doc
      .font("Helvetica-Bold")
      .fontSize(14)
      .fillColor(COR_AZUL)
      .text(titulo, L, doc.y, { width: PW, align: "center" });
    doc.y += 6;

    drawLine();
    doc.y += 6;

    // ══════════════════════════════════════════════════════════════════
    // IDENTIFICAÇÃO DA TURMA
    // ══════════════════════════════════════════════════════════════════
    const infoY = doc.y;
    const infoH = 18;

    // Fundo
    doc.roundedRect(L, infoY, PW, infoH, 3).fill("#f0f4ff");
    doc.roundedRect(L, infoY, PW, infoH, 3).strokeColor("#c7d2fe").lineWidth(0.5).stroke();

    // Textos
    const infoTextY = infoY + 5;
    const colW = PW / 5;

    const infoCols = [
      { label: "Turma:", value: turma.nome },
      { label: "Turno:", value: turma.turno },
      { label: "Ano Letivo:", value: String(anoLetivo) },
      { label: "Data:", value: dataFormatada },
      { label: "Total:", value: `${tipo === "branco" ? qtdLinhas : alunos.length} aluno(s)` },
    ];

    infoCols.forEach((col, i) => {
      const cx = L + colW * i + 6;
      doc
        .font("Helvetica-Bold")
        .fontSize(7)
        .fillColor(COR_AZUL)
        .text(col.label, cx, infoTextY, { width: colW - 12, lineBreak: false, continued: true });
      doc
        .font("Helvetica")
        .fontSize(7)
        .fillColor("#334155")
        .text(` ${col.value}`, { lineBreak: false });
    });

    doc.y = infoY + infoH + 8;

    // ══════════════════════════════════════════════════════════════════
    // TABELA DE CONTEÚDO (dependendo do tipo)
    // ══════════════════════════════════════════════════════════════════

    if (tipo === "assinatura_prova") {
      // ────── 3 colunas: RE | Nome do Estudante | Assinatura ──────
      const COL_RE_W = 42;
      const COL_SIGN_W = 260;
      const COL_NOME_W = PW - COL_RE_W - COL_SIGN_W;
      const TH = 16;
      const TR = 22;

      // Cabeçalho
      const thY = doc.y;
      doc.rect(L, thY, PW, TH).fill(COR_AZUL);
      let tx = L;
      const thTexts = [
        { text: "RE", w: COL_RE_W, align: "center" },
        { text: "NOME DO ESTUDANTE", w: COL_NOME_W, align: "left" },
        { text: "ASSINATURA", w: COL_SIGN_W, align: "center" },
      ];
      thTexts.forEach((col) => {
        doc
          .font("Helvetica-Bold")
          .fontSize(8)
          .fillColor("#fff")
          .text(col.text, tx + 4, thY + 4, {
            width: col.w - 8,
            align: col.align,
            lineBreak: false,
          });
        tx += col.w;
      });
      doc.y = thY + TH;

      // Linhas de dados
      alunos.forEach((a, i) => {
        ensureSpace(TR + 2);
        const rowY = doc.y;
        const isEven = i % 2 === 0;

        if (isEven) doc.rect(L, rowY, PW, TR).fill("#f8fafc");

        // Bordas horizontais
        doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        // Bordas verticais
        doc.moveTo(L + COL_RE_W, rowY).lineTo(L + COL_RE_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
        doc.moveTo(L + COL_RE_W + COL_NOME_W, rowY).lineTo(L + COL_RE_W + COL_NOME_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        // RE
        doc
          .font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(COR_AZUL)
          .text(String(a.codigo || "—"), L + 2, rowY + 7, {
            width: COL_RE_W - 4,
            align: "center",
            lineBreak: false,
          });

        // Nome
        doc
          .font("Helvetica")
          .fontSize(8.5)
          .fillColor("#1e293b")
          .text(a.estudante || "—", L + COL_RE_W + 6, rowY + 7, {
            width: COL_NOME_W - 12,
            lineBreak: false,
          });

        // Assinatura (vazio)
        doc.y = rowY + TR;
      });

      // Bordas externas da tabela
      const tableEndY = doc.y;
      doc.rect(L, doc.y - alunos.length * TR - TH, PW, alunos.length * TR + TH).strokeColor("#94a3b8").lineWidth(0.5).stroke();

      doc.y = tableEndY + 8;

      // ── Linhas de assinatura (Aplicador/Coordenador) ──
      ensureSpace(60);
      const sigW = 200;
      const sigLineY = doc.y + 35;

      // Aplicador(a)
      doc.moveTo(L + 10, sigLineY).lineTo(L + 10 + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#334155")
        .text("Aplicador(a)", L + 10, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });

      // Coordenador(a)
      doc.moveTo(L + PW - sigW - 10, sigLineY).lineTo(L + PW - 10, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#334155")
        .text("Coordenador(a)", L + PW - sigW - 10, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });

      doc.y = sigLineY + 20;

    } else if (tipo === "chamada") {
      // ────── 5 colunas: Nº | Estudante | P | F | Observação ──────
      const COL_N_W = 28;
      const COL_P_W = 24;
      const COL_F_W = 24;
      const COL_OBS_W = 100;
      const COL_NOME_W = PW - COL_N_W - COL_P_W - COL_F_W - COL_OBS_W;
      const TH = 16;
      const TR = 18;

      // Cabeçalho
      const thY2 = doc.y;
      doc.rect(L, thY2, PW, TH).fill(COR_AZUL);
      let tx = L;
      [
        { text: "Nº", w: COL_N_W, align: "center" },
        { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
        { text: "P", w: COL_P_W, align: "center" },
        { text: "F", w: COL_F_W, align: "center" },
        { text: "OBSERVAÇÃO", w: COL_OBS_W, align: "center" },
      ].forEach((col) => {
        doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
          .text(col.text, tx + 2, thY2 + 5, { width: col.w - 4, align: col.align, lineBreak: false });
        tx += col.w;
      });
      doc.y = thY2 + TH;

      alunos.forEach((a, i) => {
        ensureSpace(TR + 2);
        const rowY = doc.y;
        if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
        doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        // Bordas verticais
        let bx = L + COL_N_W;
        [COL_NOME_W, COL_P_W, COL_F_W].forEach((w) => {
          doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
          bx += w;
        });
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        doc.font("Helvetica").fontSize(8).fillColor("#334155")
          .text(String(i + 1), L + 1, rowY + 5, { width: COL_N_W - 2, align: "center", lineBreak: false });
        doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
          .text(a.estudante || "—", L + COL_N_W + 4, rowY + 5, { width: COL_NOME_W - 8, lineBreak: false });

        doc.y = rowY + TR;
      });

      doc.y += 4;
      doc.font("Helvetica").fontSize(8).fillColor("#64748b")
        .text("Legenda: P = Presente | F = Falta", L, doc.y, { width: PW });
      doc.y += 8;

    } else if (tipo === "assinatura_geral") {
      // ────── 4 colunas: Nº | Estudante | Assinatura Aluno | Assinatura Responsável ──────
      const COL_N_W = 28;
      const COL_SIGN_W = 130;
      const COL_NOME_W = PW - COL_N_W - COL_SIGN_W * 2;
      const TH = 16;
      const TR = 22;

      const thY3 = doc.y;
      doc.rect(L, thY3, PW, TH).fill(COR_AZUL);
      let tx = L;
      [
        { text: "Nº", w: COL_N_W, align: "center" },
        { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
        { text: "ASSINATURA ALUNO", w: COL_SIGN_W, align: "center" },
        { text: "ASSINATURA RESPONSÁVEL", w: COL_SIGN_W, align: "center" },
      ].forEach((col) => {
        doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
          .text(col.text, tx + 2, thY3 + 5, { width: col.w - 4, align: col.align, lineBreak: false });
        tx += col.w;
      });
      doc.y = thY3 + TH;

      alunos.forEach((a, i) => {
        ensureSpace(TR + 2);
        const rowY = doc.y;
        if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
        doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        let bx = L + COL_N_W;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
        bx += COL_NOME_W;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
        bx += COL_SIGN_W;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        doc.font("Helvetica").fontSize(8).fillColor("#334155")
          .text(String(i + 1), L + 1, rowY + 7, { width: COL_N_W - 2, align: "center", lineBreak: false });
        doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
          .text(a.estudante || "—", L + COL_N_W + 4, rowY + 7, { width: COL_NOME_W - 8, lineBreak: false });

        doc.y = rowY + TR;
      });

      doc.y += 4;

    } else if (tipo === "branco") {
      // ────── 3 colunas: Nº | Nome | Observação ──────
      const COL_N_W = 28;
      const COL_OBS_W = 120;
      const COL_NOME_W = PW - COL_N_W - COL_OBS_W;
      const TH = 16;
      const TR = 20;

      const thY4 = doc.y;
      doc.rect(L, thY4, PW, TH).fill(COR_AZUL);
      let tx = L;
      [
        { text: "Nº", w: COL_N_W, align: "center" },
        { text: "NOME", w: COL_NOME_W, align: "left" },
        { text: "OBSERVAÇÃO", w: COL_OBS_W, align: "center" },
      ].forEach((col) => {
        doc.font("Helvetica-Bold").fontSize(7).fillColor("#fff")
          .text(col.text, tx + 2, thY4 + 5, { width: col.w - 4, align: col.align, lineBreak: false });
        tx += col.w;
      });
      doc.y = thY4 + TH;

      for (let n = 1; n <= qtdLinhas; n++) {
        ensureSpace(TR + 2);
        const rowY = doc.y;
        if (n % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
        doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        doc.moveTo(L + COL_N_W, rowY).lineTo(L + COL_N_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();
        doc.moveTo(L + COL_N_W + COL_NOME_W, rowY).lineTo(L + COL_N_W + COL_NOME_W, rowY + TR).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        doc.font("Helvetica").fontSize(8).fillColor("#334155")
          .text(String(n), L + 1, rowY + 6, { width: COL_N_W - 2, align: "center", lineBreak: false });

        doc.y = rowY + TR;
      }

      doc.y += 4;
    }

    // ── Rodapé ──
    drawFooter();

    // ── Finalize PDF ──
    passThrough.on("end", () => {
      const pdfBuffer = Buffer.concat(pdfChunks);
      res.setHeader("Content-Length", pdfBuffer.length);
      res.end(pdfBuffer);
    });
    doc.end();
  } catch (err) {
    console.error("[LISTAS-IMPRESSAO] Erro ao gerar PDF:", err);
    if (!res.headersSent) res.status(500).json({ error: "Erro ao gerar lista para impressão." });
  }
});


// ══════════════════════════════════════════════════════════════════════════
// LISTA DE NOTAS
// ══════════════════════════════════════════════════════════════════════════

function normalizarChaveTurmaNotas(nome) {
  return String(nome || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, "")
    .replace(/[^a-zA-Z0-9]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function parseIdsJsonSeguro(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(Number).filter(Boolean);
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed.map(Number).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function inferirTurnoAvaliacaoNotas(av) {
  if (av?.turno) return String(av.turno).trim();
  const t = String(av?.titulo || "").toUpperCase();
  if (t.includes("MATUTINO")) return "Matutino";
  if (t.includes("VESPERTINO")) return "Vespertino";
  if (t.includes("NOTURNO")) return "Noturno";
  if (t.includes("INTEGRAL")) return "Integral";
  return null;
}

function resolverTurmaCanonicaNotas(nomeBruto, av, turmasEscola, anoPreferencial) {
  const chave = normalizarChaveTurmaNotas(nomeBruto);
  if (!chave || !Array.isArray(turmasEscola) || turmasEscola.length === 0) return null;

  const candidatas = turmasEscola.filter((t) => normalizarChaveTurmaNotas(t.nome) === chave);
  if (candidatas.length === 0) return null;

  const vinculadas = new Set(parseIdsJsonSeguro(av?.turmas_ids));
  const turnoAv = inferirTurnoAvaliacaoNotas(av);

  candidatas.sort((a, b) => {
    const vincA = vinculadas.has(Number(a.id)) ? 100 : 0;
    const vincB = vinculadas.has(Number(b.id)) ? 100 : 0;
    const anoA = Number(a.ano) === Number(anoPreferencial) ? 20 : 0;
    const anoB = Number(b.ano) === Number(anoPreferencial) ? 20 : 0;
    const turnoA = turnoAv && String(a.turno || "").toLowerCase() === turnoAv.toLowerCase() ? 10 : 0;
    const turnoB = turnoAv && String(b.turno || "").toLowerCase() === turnoAv.toLowerCase() ? 10 : 0;
    return (vincB + anoB + turnoB) - (vincA + anoA + turnoA);
  });

  return candidatas[0];
}

function sanitizarParteArquivoPdf(texto) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "") || "documento";
}

// GET /api/listas-impressao/notas/avaliacoes
// Lista avaliações que possuem gabaritos corrigidos (respostas salvas)
router.get("/notas/avaliacoes", async (req, res) => {
  try {
    const { escola_id } = req.user;

    const [rows] = await pool.query(
      `SELECT
         ga.id, ga.titulo, ga.bimestre, ga.tipo, ga.nota_total,
         ga.turno, ga.status, ga.created_at,
         COUNT(DISTINCT gr.id) AS total_respostas,
         COUNT(DISTINCT COALESCE(
           CAST(gr.turma_id AS CHAR),
           UPPER(TRIM(REPLACE(REPLACE(gr.turma_nome, '°', 'º'), 'ª', 'º')))
         )) AS total_turmas
       FROM gabarito_avaliacoes ga
       LEFT JOIN gabarito_respostas gr ON gr.avaliacao_id = ga.id AND gr.escola_id = ga.escola_id
       WHERE ga.escola_id = ?
         AND ga.status IN ('publicada', 'notas_importadas')
       GROUP BY ga.id
       HAVING total_respostas > 0
       ORDER BY ga.created_at DESC`,
      [escola_id]
    );

    res.json(rows);
  } catch (err) {
    console.error("[LISTA-NOTAS] Erro ao listar avaliações:", err);
    res.status(500).json({ error: "Erro ao carregar avaliações." });
  }
});

// GET /api/listas-impressao/notas/:avaliacaoId/turmas
// Lista turmas consolidadas com respostas para uma avaliação específica.
// Unifica automaticamente variações de grafia ('7° ANO I' vs '7º ANO I') e registros
// com turma_id nulo na mesma turma canônica, impedindo botões duplicados na UI.
router.get("/notas/:avaliacaoId/turmas", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { avaliacaoId } = req.params;
    const anoLetivo = anoLetivoPadrao();

    const [[av]] = await pool.query(
      "SELECT id, titulo, turno, turmas_ids FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [avaliacaoId, escola_id]
    );
    if (!av) return res.status(404).json({ error: "Avaliação não encontrada." });

    const [turmasEscola] = await pool.query(
      "SELECT id, nome, turno, ano, serie FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
      [escola_id]
    );
    const turmaPorId = new Map(turmasEscola.map((t) => [Number(t.id), t]));

    const [rows] = await pool.query(
      `SELECT
         gr.turma_nome,
         gr.turma_id,
         COUNT(gr.id) AS total_alunos_corrigidos
       FROM gabarito_respostas gr
       WHERE gr.avaliacao_id = ? AND gr.escola_id = ?
       GROUP BY gr.turma_nome, gr.turma_id
       HAVING total_alunos_corrigidos > 0`,
      [avaliacaoId, escola_id]
    );

    const consolidado = new Map();

    for (const r of rows) {
      const turmaDireta = r.turma_id ? turmaPorId.get(Number(r.turma_id)) : null;
      const turmaCanonica =
        turmaDireta || resolverTurmaCanonicaNotas(r.turma_nome, av, turmasEscola, anoLetivo);

      const chaveGrupo = turmaCanonica
        ? `id_${turmaCanonica.id}`
        : `nome_${normalizarChaveTurmaNotas(r.turma_nome) || "sem_turma"}`;

      const qtd = Number(r.total_alunos_corrigidos) || 0;
      if (!consolidado.has(chaveGrupo)) {
        consolidado.set(chaveGrupo, {
          lote_id: chaveGrupo,
          turma_nome: turmaCanonica?.nome || String(r.turma_nome || "Turma").trim(),
          turma_id: turmaCanonica?.id || null,
          turno: turmaCanonica?.turno || av.turno || null,
          total_alunos_corrigidos: qtd,
        });
      } else {
        consolidado.get(chaveGrupo).total_alunos_corrigidos += qtd;
      }
    }

    const resultado = Array.from(consolidado.values()).sort((a, b) =>
      String(a.turma_nome || "").localeCompare(String(b.turma_nome || ""), "pt-BR", { numeric: true })
    );

    res.json(resultado);
  } catch (err) {
    console.error("[LISTA-NOTAS] Erro ao listar turmas:", err);
    res.status(500).json({ error: "Erro ao carregar turmas." });
  }
});

// GET /api/listas-impressao/notas/:avaliacaoId/:turmaId
// Gera PDF da Lista de Notas para uma turma + avaliação
// Query params: turma_nome (nome textual da turma, alternativa ao turmaId)
router.get("/notas/:avaliacaoId/:turmaId", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { avaliacaoId, turmaId } = req.params;
    const { turma_nome: turmaNomeParam } = req.query;

    const anoLetivo = anoLetivoPadrao();

    // ── Dados da escola ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade FROM escolas WHERE id = ?",
      [escola_id]
    );

    // ── Dados da avaliação ──
    const [[av]] = await pool.query(
      "SELECT id, titulo, bimestre, nota_total, num_questoes, tipo, turno, turmas_ids FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [avaliacaoId, escola_id]
    );
    if (!av) return res.status(404).json({ error: "Avaliação não encontrada." });

    const [turmasEscola] = await pool.query(
      "SELECT id, nome, turno, serie, ano FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
      [escola_id]
    );

    // ── Dados da turma (resolução por ID ou por nome normalizado respeitando ano/turno) ──
    let turma = null;
    if (turmaId !== "por-nome" && !Number.isNaN(Number(turmaId))) {
      turma = turmasEscola.find((t) => Number(t.id) === Number(turmaId)) || null;
    }
    if (!turma && turmaNomeParam) {
      turma = resolverTurmaCanonicaNotas(turmaNomeParam, av, turmasEscola, anoLetivo);
    }

    const turmaLabel = turma?.nome || turmaNomeParam || "Turma";
    const turnoLabel = turma?.turno || inferirTurnoAvaliacaoNotas(av) || "";

    const chavesAceitas = new Set(
      [normalizarChaveTurmaNotas(turma?.nome), normalizarChaveTurmaNotas(turmaNomeParam)].filter(Boolean)
    );

    // ── Notas corrigidas da turma via gabarito (une match por FK turma_id + fallback normalizado p/ registros sem FK) ──
    const [todasRespostasAv] = await pool.query(
      `SELECT gr.codigo_aluno, gr.nome_aluno, gr.nota, gr.acertos, gr.turma_id, gr.turma_nome, gr.total_questoes
       FROM gabarito_respostas gr
       WHERE gr.avaliacao_id = ? AND gr.escola_id = ?
       ORDER BY gr.nome_aluno ASC`,
      [avaliacaoId, escola_id]
    );

    const respostas = todasRespostasAv
      .filter((r) => {
        if (turma?.id && Number(r.turma_id) === Number(turma.id)) return true;
        if (!r.turma_id && chavesAceitas.has(normalizarChaveTurmaNotas(r.turma_nome))) return true;
        if (!turma?.id && chavesAceitas.has(normalizarChaveTurmaNotas(r.turma_nome))) return true;
        return false;
      })
      .map((r) => ({
        ...r,
        total_questoes: Number(av.num_questoes) || Number(r.total_questoes) || 0,
      }));

    if (respostas.length === 0) {
      return res.status(404).json({ error: "Nenhuma nota encontrada para esta turma/avaliação." });
    }

    // ── Logos ──
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════
    // GERAR PDF
    // ══════════════════════════════════════════════════════════════════
    const L = 40;
    const R = 40;
    const PW = 595.28 - L - R;
    const PAGE_H = 841.89;
    const FOOTER_Y = PAGE_H - 25;
    const MAX_Y = FOOTER_Y - 15;

    const titulo = `LISTA DE NOTAS — ${av.titulo.toUpperCase()}`;

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 30, bottom: 0, left: L, right: R },
      autoFirstPage: true,
      info: {
        Title: `${titulo} - ${turmaLabel}`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: "Lista de Notas",
      },
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="lista_notas_${sanitizarParteArquivoPdf(turmaLabel)}_${sanitizarParteArquivoPdf(av.titulo)}.pdf"`
    );

    const pdfChunks = [];
    const { PassThrough } = await import("stream");
    const passThrough = new PassThrough();
    passThrough.on("data", (chunk) => pdfChunks.push(chunk));
    doc.pipe(passThrough);

    let pageNum = 1;

    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555";
    const COR_VERDE = "#166534";
    const COR_VERDE_BG = "#dcfce7";
    const COR_VERMELHO = "#991b1b";
    const COR_VERMELHO_BG = "#fee2e2";
    const COR_AMARELO = "#854d0e";
    const COR_AMARELO_BG = "#fef9c3";

    function drawFooter() {
      doc
        .font("Helvetica").fontSize(6.5).fillColor("#aaa")
        .text(
          `${titulo} • ${turmaLabel} • Documento gerado pelo EDUCA.MELHOR • Página ${pageNum}`,
          L, FOOTER_Y, { width: PW, align: "center", lineBreak: false }
        );
    }

    function ensureSpace(needed) {
      if (doc.y + needed > MAX_Y) {
        drawFooter();
        doc.addPage();
        pageNum++;
        doc.y = 30;
      }
    }

    // ── Cabeçalho Institucional Premium ──
    const headerTop = doc.y;
    const logoSize = 58;

    if (hasLogoLeft) doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
    if (hasLogoRight) doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });

    const hx = L + logoSize + 8;
    const hw = PW - (logoSize + 8) * 2;

    doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
      .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 4, { width: hw, align: "center" });
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COR_AZUL)
      .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
    const nomeCompleto = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
    doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
      .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
    doc.font("Helvetica").fontSize(7.5).fillColor(COR_CINZA)
      .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

    doc.y = headerTop + logoSize + 4;

    // Linhas decorativas duplas
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
    doc.y += 3;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
    doc.y += 8;

    // TÍTULO
    doc.font("Helvetica-Bold").fontSize(14).fillColor(COR_AZUL)
      .text(titulo, L, doc.y, { width: PW, align: "center" });
    doc.y += 4;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#ccc").lineWidth(0.5).stroke();
    doc.y += 6;

    // ── Faixa de identificação premium ──
    const infoY = doc.y;
    const infoH = 20;
    doc.roundedRect(L, infoY, PW, infoH, 3).fill("#f0f4ff");
    doc.roundedRect(L, infoY, PW, infoH, 3).strokeColor("#c7d2fe").lineWidth(0.5).stroke();

    const colW = PW / 5;
    const infoCols = [
      { label: "Turma:", value: turmaLabel },
      { label: "Turno:", value: turnoLabel },
      { label: "Bimestre:", value: av.bimestre || "—" },
      { label: "Total alunos:", value: String(respostas.length) },
      { label: "Ano Letivo:", value: String(anoLetivo) },
    ];
    const infoTextY = infoY + 6;
    infoCols.forEach((col, i) => {
      const cx = L + colW * i + 6;
      doc.font("Helvetica-Bold").fontSize(7).fillColor(COR_AZUL)
        .text(col.label, cx, infoTextY, { width: colW - 12, lineBreak: false, continued: true });
      doc.font("Helvetica").fontSize(7).fillColor("#334155")
        .text(` ${col.value}`, { lineBreak: false });
    });
    doc.y = infoY + infoH + 8;

    // ── Estatísticas resumo ──
    const notaMax = Number(av.nota_total) || 10;
    const notas = respostas.map(r => Number(r.nota) || 0);
    const media = notas.length ? (notas.reduce((a, b) => a + b, 0) / notas.length) : 0;
    const aprov = notas.filter(n => n >= notaMax * 0.5).length;
    const reprov = notas.length - aprov;
    const maiorNota = Math.max(...notas);
    const menorNota = Math.min(...notas);

    const statY = doc.y;
    const statH = 22;
    const statW = PW / 5;
    const stats = [
      { label: "Média da Turma", value: media.toFixed(1), cor: COR_AZUL, bg: "#f0f4ff", border: "#c7d2fe" },
      { label: "Aprovados", value: `${aprov} (${Math.round((aprov / notas.length) * 100)}%)`, cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
      { label: "Reprovados", value: `${reprov} (${Math.round((reprov / notas.length) * 100)}%)`, cor: COR_VERMELHO, bg: COR_VERMELHO_BG, border: "#fca5a5" },
      { label: "Maior Nota", value: maiorNota.toFixed(1), cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
      { label: "Menor Nota", value: menorNota.toFixed(1), cor: COR_VERMELHO, bg: COR_VERMELHO_BG, border: "#fca5a5" },
    ];
    stats.forEach((s, i) => {
      const sx = L + statW * i + (i > 0 ? 3 : 0);
      const sw = statW - (i > 0 ? 3 : 0);
      doc.roundedRect(sx, statY, sw, statH, 3).fill(s.bg);
      doc.roundedRect(sx, statY, sw, statH, 3).strokeColor(s.border).lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(6).fillColor(s.cor)
        .text(s.label, sx + 3, statY + 3, { width: sw - 6, align: "center", lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(9).fillColor(s.cor)
        .text(s.value, sx + 3, statY + 10, { width: sw - 6, align: "center", lineBreak: false });
    });
    doc.y = statY + statH + 10;

    // ════════════════════════════════════════════════════
    // TABELA DE NOTAS
    // ════════════════════════════════════════════════════
    const COL_N_W = 26;
    const COL_RE_W = 52;
    const COL_ACERTOS_W = 54;
    const COL_NOTA_W = 58;
    // COL_NOME_W absorve a largura que era da coluna SITUAÇÃO (removida)
    const COL_NOME_W = PW - COL_N_W - COL_RE_W - COL_ACERTOS_W - COL_NOTA_W;
    const TH = 16;
    const TR = 18;

    const thY = doc.y;
    doc.rect(L, thY, PW, TH).fill(COR_AZUL);
    let tx = L;
    [
      { text: "Nº", w: COL_N_W, align: "center" },
      { text: "RE", w: COL_RE_W, align: "center" },
      { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
      { text: "ACERTOS", w: COL_ACERTOS_W, align: "center" },
      { text: `NOTA (${notaMax})`, w: COL_NOTA_W, align: "center" },
    ].forEach((col) => {
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#fff")
        .text(col.text, tx + 3, thY + 4, { width: col.w - 6, align: col.align, lineBreak: false });
      tx += col.w;
    });
    doc.y = thY + TH;

    respostas.forEach((r, i) => {
      ensureSpace(TR + 2);
      const rowY = doc.y;
      const nota = Number(r.nota) || 0;
      const aprovado = nota >= notaMax * 0.5;

      // Linha zebrada
      if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
      doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.3).stroke();

      // Divisórias das colunas (sem a última — fim da tabela)
      let bx = L;
      [COL_N_W, COL_RE_W, COL_NOME_W, COL_ACERTOS_W].forEach(w => {
        bx += w;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.3).stroke();
      });

      const cy = rowY + 5;

      // Número
      doc.font("Helvetica").fontSize(7.5).fillColor("#64748b")
        .text(String(i + 1), L + 1, cy, { width: COL_N_W - 2, align: "center", lineBreak: false });

      // RE (código)
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(COR_AZUL)
        .text(String(r.codigo_aluno || "—"), L + COL_N_W + 2, cy, { width: COL_RE_W - 4, align: "center", lineBreak: false });

      // Nome
      doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
        .text(r.nome_aluno || "—", L + COL_N_W + COL_RE_W + 4, cy, { width: COL_NOME_W - 8, lineBreak: false });

      // Acertos
      const totalQ = Number(r.total_questoes) || 0;
      const acertos = Number(r.acertos) || 0;
      doc.font("Helvetica-Bold").fontSize(8).fillColor(aprovado ? COR_VERDE : COR_VERMELHO)
        .text(totalQ > 0 ? `${acertos}/${totalQ}` : String(acertos), L + COL_N_W + COL_RE_W + COL_NOME_W, cy, { width: COL_ACERTOS_W, align: "center", lineBreak: false });

      // Nota — badge colorido
      const bNotaX = L + COL_N_W + COL_RE_W + COL_NOME_W + COL_ACERTOS_W + 4;
      const bNotaW = COL_NOTA_W - 8;
      const bNotaH = TR - 6;
      const bNotaBg = aprovado ? COR_VERDE_BG : COR_VERMELHO_BG;
      const bNotaCor = aprovado ? COR_VERDE : COR_VERMELHO;
      doc.roundedRect(bNotaX, rowY + 3, bNotaW, bNotaH, 3).fill(bNotaBg);
      doc.font("Helvetica-Bold").fontSize(9).fillColor(bNotaCor)
        .text(nota.toFixed(1), bNotaX, rowY + 5, { width: bNotaW, align: "center", lineBreak: false });

      // Coluna SITUAÇÃO removida — nota de avaliação parcial não implica aprovação/reprovação

      doc.y = rowY + TR;
    });

    // Borda inferior da tabela
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(1).stroke();
    doc.y += 14;

    // ── Assinaturas ──
    ensureSpace(70);
    const sigW = 180;
    const sigLineY = doc.y + 30;
    const sigNames = ["Coordenador(a) Pedagógico(a)", "Professor(a) Responsável"];
    const sigPositions = [L + 20, L + PW - sigW - 20];
    sigPositions.forEach((sx, i) => {
      doc.moveTo(sx, sigLineY).lineTo(sx + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#475569")
        .text(sigNames[i], sx, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });
    });

    // ── Rodapé ──
    drawFooter();

    // ── Finalize PDF ──
    passThrough.on("end", () => {
      const pdfBuffer = Buffer.concat(pdfChunks);
      res.setHeader("Content-Length", pdfBuffer.length);
      res.end(pdfBuffer);
    });
    doc.end();
  } catch (err) {
    console.error("[LISTA-NOTAS] Erro ao gerar PDF:", err);
    if (!res.headersSent) res.status(500).json({ error: "Erro ao gerar Lista de Notas." });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// LISTA DE MÉDIAS
// ══════════════════════════════════════════════════════════════════════════
router.get("/medias/:turmaId", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { turmaId } = req.params;
    const { bimestre, ano, titulo: tituloParam } = req.query;

    const anoLetivo = ano || anoLetivoPadrao();
    const titulo = tituloParam ? tituloParam.toUpperCase() : `LISTA DE MÉDIAS — ${bimestre ? bimestre.toUpperCase() : ""}`;

    // ── Dados da escola ──
    const [[escola]] = await pool.query(
      "SELECT id, nome, apelido, endereco, cidade FROM escolas WHERE id = ?",
      [escola_id]
    );

    // ── Dados da turma ──
    const [[turma]] = await pool.query(
      "SELECT id, nome, turno, serie FROM turmas WHERE id = ? AND escola_id = ?",
      [turmaId, escola_id]
    );

    if (!turma) {
      return res.status(404).json({ error: "Turma não encontrada." });
    }

    const turmaLabel = turma.nome || "Turma";
    const turnoLabel = turma.turno || "";

    // ── Buscar alunos da turma ──
    const [alunos] = await pool.query(
      `SELECT a.id, a.codigo as codigo_aluno, a.estudante as nome_aluno
       FROM matriculas m
       INNER JOIN alunos a ON a.id = m.aluno_id
       WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
       ORDER BY a.estudante ASC`,
      [turmaId, escola_id, anoLetivo]
    );

    if (alunos.length === 0) {
      return res.status(404).json({ error: "Nenhum aluno encontrado para esta turma." });
    }

    const alunoIds = alunos.map(a => a.id);

    // ── Buscar notas do bimestre selecionado ──
    const [notasRaw] = await pool.query(
      `SELECT aluno_id, nota
       FROM notas
       WHERE aluno_id IN (?) AND bimestre = ? AND ano = ?`,
      [alunoIds, bimestre, anoLetivo]
    );

    // ── Calcular média por aluno ──
    const mapMedias = {};
    for (const id of alunoIds) {
      mapMedias[id] = { soma: 0, qtd: 0 };
    }
    for (const n of notasRaw) {
      const valor = Number(n.nota) || 0;
      mapMedias[n.aluno_id].soma += valor;
      mapMedias[n.aluno_id].qtd += 1;
    }

    const respostas = alunos.map(a => {
      const stats = mapMedias[a.id];
      const media = stats.qtd > 0 ? round2Pdf(stats.soma / stats.qtd) : 0;
      return {
        ...a,
        media,
        hasNotas: stats.qtd > 0
      };
    });

    // ── Logos ──
    const { logoLeft, logoRight, hasLogoLeft, hasLogoRight } = await getEscolaLogos(escola_id);

    // ══════════════════════════════════════════════════════════════════
    // GERAR PDF
    // ══════════════════════════════════════════════════════════════════
    const L = 40;
    const R = 40;
    const PW = 595.28 - L - R;
    const PAGE_H = 841.89;
    const FOOTER_Y = PAGE_H - 25;
    const MAX_Y = FOOTER_Y - 15;

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 30, bottom: 0, left: L, right: R },
      autoFirstPage: true,
      info: {
        Title: `${titulo} - ${turmaLabel}`,
        Author: "EDUCA.MELHOR — Sistema Educacional",
        Subject: "Lista de Médias",
      },
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="lista_medias_${turmaLabel.replace(/\s+/g, "_")}.pdf"`);

    const pdfChunks = [];
    const { PassThrough } = await import("stream");
    const passThrough = new PassThrough();
    passThrough.on("data", (chunk) => pdfChunks.push(chunk));
    doc.pipe(passThrough);

    let pageNum = 1;

    const COR_AZUL = "#1e3a5f";
    const COR_DOURADO = "#b8860b";
    const COR_CINZA = "#555";
    const COR_VERDE = "#166534";
    const COR_VERDE_BG = "#dcfce7";
    const COR_VERMELHO = "#991b1b";
    const COR_VERMELHO_BG = "#fee2e2";

    function drawFooter() {
      doc
        .font("Helvetica").fontSize(6.5).fillColor("#aaa")
        .text(
          `${titulo} • ${turmaLabel} • Documento gerado pelo EDUCA.MELHOR • Página ${pageNum}`,
          L, FOOTER_Y, { width: PW, align: "center", lineBreak: false }
        );
    }

    function ensureSpace(needed) {
      if (doc.y + needed > MAX_Y) {
        drawFooter();
        doc.addPage();
        pageNum++;
        doc.y = 30;
      }
    }

    // ── Cabeçalho Institucional Premium ──
    const headerTop = doc.y;
    const logoSize = 58;

    if (hasLogoLeft) doc.image(logoLeft, L, headerTop, { width: logoSize, height: logoSize });
    if (hasLogoRight) doc.image(logoRight, L + PW - logoSize, headerTop, { width: logoSize, height: logoSize });

    const hx = L + logoSize + 8;
    const hw = PW - (logoSize + 8) * 2;

    doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
      .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, headerTop + 4, { width: hw, align: "center" });
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(COR_AZUL)
      .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
    const nomeCompleto = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "");
    doc.font("Helvetica-Bold").fontSize(9).fillColor(COR_AZUL)
      .text(nomeCompleto.toUpperCase(), hx, doc.y + 1, { width: hw, align: "center" });
    doc.font("Helvetica").fontSize(7.5).fillColor(COR_CINZA)
      .text(escola?.endereco || "", hx, doc.y + 1, { width: hw, align: "center" });

    doc.y = headerTop + logoSize + 4;

    // Linhas decorativas duplas
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_DOURADO).lineWidth(2).stroke();
    doc.y += 3;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(0.8).stroke();
    doc.y += 8;

    // TÍTULO
    doc.font("Helvetica-Bold").fontSize(14).fillColor(COR_AZUL)
      .text(titulo, L, doc.y, { width: PW, align: "center" });
    doc.y += 4;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor("#ccc").lineWidth(0.5).stroke();
    doc.y += 6;

    // ── Faixa de identificação premium ──
    const infoY = doc.y;
    const infoH = 20;
    doc.roundedRect(L, infoY, PW, infoH, 3).fill("#f0f4ff");
    doc.roundedRect(L, infoY, PW, infoH, 3).strokeColor("#c7d2fe").lineWidth(0.5).stroke();

    const colW = PW / 5;
    const infoCols = [
      { label: "Turma:", value: turmaLabel },
      { label: "Turno:", value: turnoLabel },
      { label: "Bimestre:", value: bimestre || "—" },
      { label: "Total alunos:", value: String(respostas.length) },
      { label: "Ano Letivo:", value: String(anoLetivo) },
    ];
    const infoTextY = infoY + 6;
    infoCols.forEach((col, i) => {
      const cx = L + colW * i + 6;
      doc.font("Helvetica-Bold").fontSize(7).fillColor(COR_AZUL)
        .text(col.label, cx, infoTextY, { width: colW - 12, lineBreak: false, continued: true });
      doc.font("Helvetica").fontSize(7).fillColor("#334155")
        .text(` ${col.value}`, { lineBreak: false });
    });
    doc.y = infoY + infoH + 8;

    // ── Estatísticas resumo ──
    const mediasComNota = respostas.filter(r => r.hasNotas).map(r => r.media);
    const mediaTurma = mediasComNota.length ? (mediasComNota.reduce((a, b) => a + b, 0) / mediasComNota.length) : 0;
    const aprov = mediasComNota.filter(m => m >= 5.0).length;
    const reprov = mediasComNota.length - aprov;
    const maiorNota = mediasComNota.length ? Math.max(...mediasComNota) : 0;
    const menorNota = mediasComNota.length ? Math.min(...mediasComNota) : 0;
    const totalComNota = mediasComNota.length || 1; // prevent div by zero

    const statY = doc.y;
    const statH = 22;
    const statW = PW / 5;
    const stats = [
      { label: "Média da Turma", value: round2Pdf(mediaTurma).toFixed(2).replace(".", ","), cor: COR_AZUL, bg: "#f0f4ff", border: "#c7d2fe" },
      { label: "Aprovados", value: `${aprov} (${Math.round((aprov / totalComNota) * 100)}%)`, cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
      { label: "Reprovados", value: `${reprov} (${Math.round((reprov / totalComNota) * 100)}%)`, cor: COR_VERMELHO, bg: COR_VERMELHO_BG, border: "#fca5a5" },
      { label: "Maior Média", value: round2Pdf(maiorNota).toFixed(2).replace(".", ","), cor: COR_VERDE, bg: COR_VERDE_BG, border: "#86efac" },
      { label: "Menor Média", value: round2Pdf(menorNota).toFixed(2).replace(".", ","), cor: COR_VERMELHO, bg: COR_VERMELHO_BG, border: "#fca5a5" },
    ];
    stats.forEach((s, i) => {
      const sx = L + statW * i + (i > 0 ? 3 : 0);
      const sw = statW - (i > 0 ? 3 : 0);
      doc.roundedRect(sx, statY, sw, statH, 3).fill(s.bg);
      doc.roundedRect(sx, statY, sw, statH, 3).strokeColor(s.border).lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(6).fillColor(s.cor)
        .text(s.label, sx + 3, statY + 3, { width: sw - 6, align: "center", lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(9).fillColor(s.cor)
        .text(s.value, sx + 3, statY + 10, { width: sw - 6, align: "center", lineBreak: false });
    });
    doc.y = statY + statH + 10;

    // ════════════════════════════════════════════════════
    // TABELA DE MÉDIAS
    // ════════════════════════════════════════════════════
    const COL_N_W = 26;
    const COL_RE_W = 52;
    const COL_MEDIA_W = 60;
    const COL_NOME_W = PW - COL_N_W - COL_RE_W - COL_MEDIA_W;
    const TH = 16;
    const TR = 18;

    const thY = doc.y;
    doc.rect(L, thY, PW, TH).fill(COR_AZUL);
    let tx = L;
    [
      { text: "Nº", w: COL_N_W, align: "center" },
      { text: "RE", w: COL_RE_W, align: "center" },
      { text: "ESTUDANTE", w: COL_NOME_W, align: "left" },
      { text: `MÉDIA`, w: COL_MEDIA_W, align: "center" },
    ].forEach((col) => {
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#fff")
        .text(col.text, tx + 3, thY + 4, { width: col.w - 6, align: col.align, lineBreak: false });
      tx += col.w;
    });
    doc.y = thY + TH;

    respostas.forEach((r, i) => {
      ensureSpace(TR + 2);
      const rowY = doc.y;
      const nota = r.media;
      const aprovado = nota >= 5.0;

      // Linha zebrada
      if (i % 2 === 0) doc.rect(L, rowY, PW, TR).fill("#f8fafc");
      doc.moveTo(L, rowY + TR).lineTo(L + PW, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.3).stroke();

      // Divisórias das colunas (sem a última — fim da tabela)
      let bx = L;
      [COL_N_W, COL_RE_W, COL_NOME_W].forEach(w => {
        bx += w;
        doc.moveTo(bx, rowY).lineTo(bx, rowY + TR).strokeColor("#e2e8f0").lineWidth(0.3).stroke();
      });

      const cy = rowY + 5;

      // Número
      doc.font("Helvetica").fontSize(7.5).fillColor("#64748b")
        .text(String(i + 1), L + 1, cy, { width: COL_N_W - 2, align: "center", lineBreak: false });

      // RE (código)
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(COR_AZUL)
        .text(String(r.codigo_aluno || "—"), L + COL_N_W + 2, cy, { width: COL_RE_W - 4, align: "center", lineBreak: false });

      // Nome
      doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
        .text(r.nome_aluno || "—", L + COL_N_W + COL_RE_W + 4, cy, { width: COL_NOME_W - 8, lineBreak: false });

      // Média — badge colorido
      const bNotaX = L + COL_N_W + COL_RE_W + COL_NOME_W + 4;
      const bNotaW = COL_MEDIA_W - 8;
      const bNotaH = TR - 6;
      const bNotaBg = r.hasNotas ? (aprovado ? COR_VERDE_BG : COR_VERMELHO_BG) : "#f1f5f9";
      const bNotaCor = r.hasNotas ? (aprovado ? COR_VERDE : COR_VERMELHO) : "#64748b";
      doc.roundedRect(bNotaX, rowY + 3, bNotaW, bNotaH, 3).fill(bNotaBg);
      doc.font("Helvetica-Bold").fontSize(9).fillColor(bNotaCor)
        .text(r.hasNotas ? round2Pdf(nota).toFixed(2).replace(".", ",") : "—", bNotaX, rowY + 5, { width: bNotaW, align: "center", lineBreak: false });

      doc.y = rowY + TR;
    });

    // Borda inferior da tabela
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(COR_AZUL).lineWidth(1).stroke();
    doc.y += 14;

    // ── Assinaturas ──
    ensureSpace(70);
    const sigW = 180;
    const sigLineY = doc.y + 30;
    const sigNames = ["Coordenador(a) Pedagógico(a)", "Professor(a) Responsável"];
    const sigPositions = [L + 20, L + PW - sigW - 20];
    sigPositions.forEach((sx, i) => {
      doc.moveTo(sx, sigLineY).lineTo(sx + sigW, sigLineY).strokeColor("#334155").lineWidth(0.5).stroke();
      doc.font("Helvetica").fontSize(8).fillColor("#475569")
        .text(sigNames[i], sx, sigLineY + 3, { width: sigW, align: "center", lineBreak: false });
    });

    // ── Rodapé ──
    drawFooter();

    // ── Finalize PDF ──
    passThrough.on("end", () => {
      const pdfBuffer = Buffer.concat(pdfChunks);
      res.setHeader("Content-Length", pdfBuffer.length);
      res.end(pdfBuffer);
    });
    doc.end();
  } catch (err) {
    console.error("[LISTA-MEDIAS] Erro ao gerar PDF:", err);
    if (!res.headersSent) res.status(500).json({ error: "Erro ao gerar Lista de Médias." });
  }
});

export default router;

