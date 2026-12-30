// routes/conselho-pdf.js
// Gera PDF institucional (Ata & Resumo) do Conselho de Classe — 100% White-Label Multi-Rede
import { Router } from "express";
import PDFDocument from "pdfkit";
import { PassThrough } from "stream";
import pool from "../db.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import { ensureConselhoSchema } from "./conselho.js";
import {
  anoLetivoPadrao,
  resolverPoliticaAvaliativaTurma,
} from "../utils/politicaAvaliativaService.js";

const router = Router();

const AZUL = "#1e3a5f";
const CINZA = "#555555";
const CINZA_CLARO = "#f8fafc";
const BORDER = "#e2e8f0";
const DOURADO = "#b8860b";

const PERFIL_LABEL = {
  professor: "Professor",
  coordenador: "Coordenador",
  coordenador_pedagogico: "Coordenador Pedagógico",
  diretor: "Diretor",
  vice_diretor: "Vice-Diretor",
  supervisor: "Supervisor",
  pedagogo: "Pedagogo",
};

const DELIBERACAO_STYLE = {
  APROVADO: { label: "APROVADO", bg: "#dcfce7", text: "#166534", border: "#86efac" },
  APROVADO_CONSELHO: { label: "APROVADO PELO CONSELHO", bg: "#d1fae5", text: "#065f46", border: "#6ee7b7" },
  PROGRESSAO_CONTINUADA_CICLO: { label: "PROGRESSÃO CONTINUADA (CICLO)", bg: "#ccfbf1", text: "#115e59", border: "#5eead4" },
  APROVADO_COM_DEPENDENCIA: { label: "PROGRESSÃO PARCIAL / DEPENDÊNCIA", bg: "#fef3c7", text: "#92400e", border: "#fcd34d" },
  RETIDO_RENDIMENTO: { label: "RETIDO POR RENDIMENTO", bg: "#fee2e2", text: "#991b1b", border: "#fca5a5" },
  RETIDO_INFREQUENCIA: { label: "RETIDO POR INFREQUÊNCIA", bg: "#ffe4e6", text: "#9f1239", border: "#fda4af" },
  PROMOVIDO_RELATORIO_DESCRITIVO: { label: "PROMOVIDO — RELATÓRIO DESCRITIVO", bg: "#dcfce7", text: "#166534", border: "#86efac" },
  RECLASSIFICADO: { label: "RECLASSIFICADO", bg: "#dbeafe", text: "#1e40af", border: "#93c5fd" },
};

function parseJsonSafe(val, fallback = []) {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

// ─── Cabeçalho institucional multi-rede (White-Label para PRIVADA, oficial SEEDF para PUBLICA_SEEDF) ──
function drawHeader(doc, escola, logos, politica, L, PW) {
  const top = doc.y;
  const sz = 54;
  if (logos.hasLeft) doc.image(logos.left, L, top, { width: sz, height: sz });
  if (logos.hasRight) doc.image(logos.right, L + PW - sz, top, { width: sz, height: sz });

  const hx = L + sz + 8;
  const hw = PW - (sz + 8) * 2;
  const ehSeedf = Boolean(politica?.eh_publica_seedf);

  if (ehSeedf) {
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(AZUL)
      .text("SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL", hx, top + 4, { width: hw, align: "center" });
    doc.font("Helvetica-Bold").fontSize(8).fillColor(AZUL)
      .text(`COORDENAÇÃO REGIONAL DE ENSINO DE ${(escola?.cidade || "PLANALTINA").toUpperCase()}`, hx, doc.y + 1, { width: hw, align: "center" });
  } else {
    doc.y = top + 10;
  }

  const nome = escola?.apelido ? `${escola.nome} — ${escola.apelido}` : (escola?.nome || "UNIDADE ESCOLAR");
  doc.font("Helvetica-Bold").fontSize(ehSeedf ? 9 : 11).fillColor(AZUL)
    .text(nome.toUpperCase(), hx, ehSeedf ? doc.y + 1 : top + 10, { width: hw, align: "center" });

  const endTxt = [escola?.endereco, !ehSeedf && escola?.cidade ? escola.cidade : null].filter(Boolean).join("  •  ");
  if (endTxt) {
    doc.font("Helvetica").fontSize(7.5).fillColor(CINZA)
      .text(endTxt, hx, doc.y + 2, { width: hw, align: "center" });
  }

  doc.y = Math.max(doc.y + 6, top + sz + 4);
  doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(DOURADO).lineWidth(2).stroke();
  doc.y += 3;
  doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(AZUL).lineWidth(0.8).stroke();
  doc.y += 10;
}

// ─── Rodapé ──────────────────────────────────────────────────────────────────
function drawFooter(doc, pageNum, L, PW, PAGE_H) {
  const FOOTER_Y = PAGE_H - 25;
  doc.font("Helvetica").fontSize(6.5).fillColor("#aaa")
    .text(
      `Conselho de Classe — Ata & Resumo (Res. nº 2/2023–CEDF)  •  Gerado em ${new Date().toLocaleDateString("pt-BR")} às ${new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}  •  EDUCA.MELHOR  •  Página ${pageNum}`,
      L,
      FOOTER_Y,
      { width: PW, align: "center", lineBreak: false }
    );
}

// ─── GET /resumo-turma/pdf ─────────────────────────────────────────────────────
router.get("/resumo-turma/pdf", async (req, res) => {
  try {
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ ok: false, error: "escola_id ausente." });

    const { turma_id, ano_letivo, periodo = "FINAL" } = req.query;
    if (!turma_id) return res.status(400).json({ ok: false, error: "turma_id é obrigatório." });

    const db = req.db || pool;
    await ensureConselhoSchema(db);
    const ano = ano_letivo ? Number(ano_letivo) : anoLetivoPadrao();
    const periodoNorm = String(periodo || "FINAL").trim().toUpperCase() || "FINAL";

    // 1) Escola
    const [[escola]] = await db.query(
      "SELECT nome, apelido, endereco, cidade FROM escolas WHERE id = ? LIMIT 1",
      [escola_id]
    );

    // 2) Turma + Política Avaliativa
    const [[turmaInfo]] = await db.query(
      `SELECT id, nome, turno, serie FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
      [turma_id, escola_id]
    );
    if (!turmaInfo) return res.status(404).json({ ok: false, error: "Turma não encontrada." });

    const politica = await resolverPoliticaAvaliativaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: Number(turma_id),
    });

    // 3) Alunos ativos
    const [alunos] = await db.query(
      `SELECT a.id AS aluno_id, a.codigo, a.estudante AS nome
       FROM alunos a
       INNER JOIN matriculas m ON m.aluno_id = a.id AND m.turma_id = ? AND m.ano_letivo = ? AND m.status = 'ativo'
       WHERE a.escola_id = ?
       ORDER BY a.estudante ASC`,
      [turma_id, ano, escola_id]
    );

    // 4) Registros de conselho (escopados ao ano letivo) e Deliberações Finais
    const registrosPorAluno = {};
    const delibPorAlunoId = new Map();
    let presidenteAta = null;
    let dataFechamentoAta = null;

    if (alunos.length > 0) {
      const codigos = alunos.map((a) => a.codigo);
      const ph = codigos.map(() => "?").join(",");
      const [registros] = await db.query(
        `SELECT aluno_codigo, texto, usuario_nome, usuario_perfil, criado_em, periodo_numero
         FROM registro_conselho
         WHERE escola_id = ?
           AND turma_id = ?
           AND (ano_letivo = ? OR ano_letivo IS NULL)
           AND aluno_codigo IN (${ph})
           AND (excluido IS NULL OR excluido = 0)
         ORDER BY aluno_codigo ASC, criado_em ASC`,
        [escola_id, turma_id, ano, ...codigos]
      );
      for (const r of registros) {
        if (!registrosPorAluno[r.aluno_codigo]) registrosPorAluno[r.aluno_codigo] = [];
        registrosPorAluno[r.aluno_codigo].push(r);
      }

      const alunoIds = alunos.map((a) => Number(a.aluno_id));
      const phIds = alunoIds.map(() => "?").join(",");
      const [delibs] = await db.query(
        `SELECT *
           FROM conselho_deliberacoes_finais
          WHERE escola_id = ? AND ano_letivo = ? AND turma_id = ? AND periodo = ?
            AND aluno_id IN (${phIds})`,
        [escola_id, ano, turma_id, periodoNorm, ...alunoIds]
      );
      for (const d of delibs) {
        delibPorAlunoId.set(Number(d.aluno_id), d);
        if (d.ata_fechada_em && !dataFechamentoAta) dataFechamentoAta = d.ata_fechada_em;
        if (d.presidente_nome && !presidenteAta) presidenteAta = d.presidente_nome;
      }
    }

    // 5) Logos
    const logos = await getEscolaLogos(escola_id);

    // 6) Montar PDF
    const L = 40;
    const R = 40;
    const PW = 595.28 - L - R;
    const PAGE_H = 841.89;
    const CONTENT_MAX_Y = PAGE_H - 45;

    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 30, bottom: 0, left: L, right: R },
      autoFirstPage: true,
      info: {
        Title: `Conselho de Classe — Ata e Resumo — ${turmaInfo.nome} — ${ano}`,
        Author: "EDUCA.MELHOR",
        Subject: "Ata e Resumo do Conselho de Classe",
      },
    });

    const nomeTurmaArquivo = (turmaInfo.nome || "turma").replace(/\s/g, "_").replace(/[^a-zA-Z0-9_]/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Conselho_${nomeTurmaArquivo}_${ano}.pdf"`);

    const chunks = [];
    const pt = new PassThrough();
    pt.on("data", (c) => chunks.push(c));
    doc.pipe(pt);

    let pageNum = 1;
    const addFooter = () => drawFooter(doc, pageNum, L, PW, PAGE_H);
    const addPage = () => {
      addFooter();
      doc.addPage();
      pageNum++;
      drawHeader(doc, politica.escola || escola, logos, politica, L, PW);
    };

    // Cabeçalho da primeira página
    drawHeader(doc, politica.escola || escola, logos, politica, L, PW);

    // Título principal
    doc.font("Helvetica-Bold").fontSize(13).fillColor(AZUL)
      .text("CONSELHO DE CLASSE — ATA DE DELIBERAÇÃO & RESUMO", L, doc.y, { width: PW, align: "center" });
    doc.y += 4;
    doc.moveTo(L, doc.y).lineTo(L + PW, doc.y).strokeColor(DOURADO).lineWidth(1.5).stroke();
    doc.y += 8;

    // Info da turma + política vigente
    const infoH = 26;
    doc.roundedRect(L, doc.y, PW, infoH, 4).fill("#f0f4ff");
    doc.roundedRect(L, doc.y, PW, infoH, 4).strokeColor("#c7d2fe").lineWidth(0.5).stroke();
    const colW = PW / 4;
    const infoY = doc.y + 5;
    const regimeLabel =
      politica.regime_progressao === "RELATORIO_DESCRITIVO"
        ? "Relatório Descritivo"
        : `${politica.regime_progressao === "CICLOS" ? "Ciclos" : "Seriado"} (Média ${Number(politica.media_aprovacao).toFixed(1).replace(".", ",")})`;
    [
      ["Turma / Turno:", `${turmaInfo.nome} (${turmaInfo.turno || "—"})`],
      ["Ano Letivo:", String(ano)],
      ["Regime / Política:", regimeLabel],
      ["Status da Ata:", dataFechamentoAta ? "ENCERRADA / ASSINADA" : `EM ABERTO (${alunos.length} alunos)`],
    ].forEach(([lbl, val], i) => {
      doc.font("Helvetica-Bold").fontSize(6.5).fillColor(CINZA).text(lbl, L + colW * i + 6, infoY);
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(AZUL).text(val, L + colW * i + 6, infoY + 9, {
        width: colW - 10,
        lineBreak: false,
      });
    });
    doc.y += infoH + 12;

    // ─── Por aluno ─────────────────────────────────────────────────────────────
    for (let idx = 0; idx < alunos.length; idx++) {
      const aluno = alunos[idx];
      const regs = registrosPorAluno[aluno.codigo] || [];
      const delib = delibPorAlunoId.get(Number(aluno.aluno_id)) || null;
      const nSeq = String(idx + 1).padStart(2, "0");

      const estimativa = 38 + (delib ? 24 : 0) + (regs.length === 0 ? 22 : regs.length * 46) + 12;
      if (doc.y + estimativa > CONTENT_MAX_Y) addPage();

      // --- Card: cabeçalho do aluno ---
      const alunoHeaderH = 32;
      const headerY = doc.y;

      doc.roundedRect(L, headerY, PW, alunoHeaderH, 6).fill(AZUL);

      const circleR = 10;
      const circleX = L + 22;
      const circleY = headerY + alunoHeaderH / 2;
      doc.circle(circleX, circleY, circleR).lineWidth(1.2).strokeColor("rgba(255, 255, 255, 0.4)").stroke();

      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#ffffff")
        .text(nSeq, circleX - circleR, circleY - 4, { width: circleR * 2, align: "center", lineBreak: false });

      doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#ffffff")
        .text(aluno.nome.toUpperCase(), circleX + circleR + 10, headerY + 11, {
          width: PW - 210,
          lineBreak: false,
        });

      // Badge de Deliberação Final à direita no cabeçalho do estudante
      if (delib) {
        const st = DELIBERACAO_STYLE[delib.deliberacao_status] || {
          label: delib.deliberacao_status,
          bg: "#e2e8f0",
          text: "#1e293b",
          border: "#cbd5e1",
        };
        const badgeW = 166;
        const badgeX = L + PW - badgeW - 8;
        const badgeY = headerY + 7;
        doc.roundedRect(badgeX, badgeY, badgeW, 18, 4).fillAndStroke(st.bg, st.border);
        doc.font("Helvetica-Bold").fontSize(6.5).fillColor(st.text)
          .text(st.label, badgeX + 4, badgeY + 5.5, { width: badgeW - 8, align: "center", lineBreak: false });
      }

      doc.y = headerY + alunoHeaderH + 5;

      // Bloco de detalhes da Deliberação (dependências ou fundamentação em Ata)
      if (delib) {
        const deps = parseJsonSafe(delib.disciplinas_dependencia_json, []);
        const depsTxt =
          deps.length > 0
            ? `Componentes em Dependência (${deps.length}): ${deps.map((d) => d.nome).join(", ")}`
            : "";
        const fundTxt = delib.fundamentacao_pedagogica
          ? `Fundamentação em Ata: ${delib.fundamentacao_pedagogica}`
          : "";
        const extraTxt = [depsTxt, fundTxt].filter(Boolean).join("  |  ");
        if (extraTxt) {
          const hExtra = Math.max(18, doc.font("Helvetica").fontSize(7.5).heightOfString(extraTxt, { width: PW - 20 }) + 10);
          if (doc.y + hExtra > CONTENT_MAX_Y) addPage();
          const ey = doc.y;
          doc.rect(L, ey, PW, hExtra).fillAndStroke("#fffbeb", "#fde68a");
          doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#92400e")
            .text(extraTxt, L + 10, ey + 5, { width: PW - 20 });
          doc.y = ey + hExtra + 4;
        }
      }

      if (regs.length === 0) {
        doc.rect(L, doc.y, PW, 20).fill(CINZA_CLARO);
        doc.rect(L, doc.y, PW, 20).strokeColor(BORDER).lineWidth(0.5).stroke();
        doc.font("Helvetica").fontSize(8).fillColor("#94a3b8")
          .text("Nenhuma observação individual registrada pelos docentes.", L + 10, doc.y + 6, {
            width: PW - 20,
            lineBreak: false,
          });
        doc.y += 28;
      } else {
        for (const reg of regs) {
          const perfilLabel = PERFIL_LABEL[reg.usuario_perfil] || (reg.usuario_perfil || "Usuário");
          const dataFormatada = reg.criado_em
            ? new Date(reg.criado_em).toLocaleDateString("pt-BR", {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })
            : "—";

          const perfilCor =
            reg.usuario_perfil === "professor"
              ? "#3b82f6"
              : reg.usuario_perfil === "coordenador" || reg.usuario_perfil === "coordenador_pedagogico"
              ? "#10b981"
              : reg.usuario_perfil === "diretor" || reg.usuario_perfil === "vice_diretor"
              ? "#8b5cf6"
              : "#64748b";

          const textOpts = { width: PW - 24, lineGap: 2 };
          const textHeight = doc.font("Helvetica").fontSize(8.5).heightOfString(reg.texto || "", textOpts);
          const regH = Math.max(38, textHeight + 26);

          if (doc.y + regH + 6 > CONTENT_MAX_Y) addPage();

          const startY = doc.y;
          doc.rect(L, startY, PW, regH).fill("#f8fafc");
          doc.rect(L, startY, PW, regH).strokeColor(BORDER).lineWidth(0.5).stroke();
          doc.rect(L, startY, 4, regH).fill(perfilCor);

          doc.font("Helvetica").fontSize(8.5).fillColor("#1e293b")
            .text(reg.texto || "", L + 12, startY + 8, textOpts);

          const rodapeY = startY + regH - 14;
          const perTag = reg.periodo_numero ? `  •  ${reg.periodo_numero}º Período` : "";
          doc.font("Helvetica-Bold").fontSize(7).fillColor(perfilCor)
            .text(`${reg.usuario_nome || "—"}  •  ${perfilLabel}${perTag}`, L + 12, rodapeY, {
              width: PW / 2 + 30,
              lineBreak: false,
            });
          doc.font("Helvetica").fontSize(7).fillColor("#94a3b8")
            .text(dataFormatada, L + PW / 2 + 30, rodapeY, {
              width: PW / 2 - 42,
              align: "right",
              lineBreak: false,
            });

          doc.y = startY + regH + 6;
        }
        doc.y += 4;
      }
    }

    // Bloco final de assinatura da Ata do Conselho de Classe (Res. nº 2/2023–CEDF)
    if (doc.y + 68 > CONTENT_MAX_Y) addPage();
    doc.y += 12;
    const ataBoxY = doc.y;
    doc.roundedRect(L, ataBoxY, PW, 54, 4).fillAndStroke("#f8fafc", "#cbd5e1");
    const txtFechamento = dataFechamentoAta
      ? `Ata encerrada eletronicamente em ${new Date(dataFechamentoAta).toLocaleString("pt-BR")} — Presidente do Conselho: ${presidenteAta || "Direção / Coordenação"}`
      : "Ata em elaboração — pendente de encerramento formal pelo Presidente do Conselho de Classe.";
    doc.font("Helvetica-Bold").fontSize(7.5).fillColor(AZUL)
      .text("TERMO DE ENCERRAMENTO — CONSELHO DE CLASSE SOBERANO (Resolução nº 2/2023–CEDF)", L + 10, ataBoxY + 8, {
        width: PW - 20,
      });
    doc.font("Helvetica").fontSize(7.5).fillColor("#334155")
      .text(txtFechamento, L + 10, ataBoxY + 22, { width: PW - 20 });

    addFooter();
    doc.end();

    pt.on("end", () => {
      const buf = Buffer.concat(chunks);
      res.end(buf);
    });
    pt.on("error", (err) => {
      console.error("[CONSELHO-PDF] Stream error:", err);
      res.status(500).end();
    });
  } catch (err) {
    console.error("[CONSELHO-PDF] Erro:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Erro ao gerar PDF." });
  }
});

export default router;
