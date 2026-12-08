// services/pdafPdfService.js
// ============================================================================
// GERADOR OFICIAL DO DEMONSTRATIVO PDAF EM PDF PRÊMIUM (PADRÃO SEI-GDF / UNIAG)
// - A4 Paisagem (841.89 x 595.28 pt), margem limpa, tipografia executiva
// - Identificação completa: GDF / SEEDF / Regional (CRE) / Escola / UEx / CNPJ
// - Quadro Contábil Matricial: Saldo Anterior -> Entradas -> Disponível -> Despesas -> Saldo Reprogramado
// - Detalhamento por Portaria / Emenda / Rendimentos Mensais / Recursos Próprios
// - Relação Analítica de Despesas Realizadas com quebra inteligente e repetição de cabeçalho
// - Quadro de Saldo Reprogramado p/ Período Seguinte + QR Code + SHA-256 + Página X de Y
// ============================================================================

import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import crypto from "crypto";
import fs from "fs";
import path, { dirname as _dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = _dirname(__filename);

// Paleta Institucional GDF / SEEDF — Exclusivamente HEX (regra PDFKit)
const COR = Object.freeze({
  NAVY: "#0f2942",
  AZUL_INST: "#1e3a5f",
  AZUL_ACCENT: "#1d4ed8",
  AZUL_CLARO: "#eff6ff",
  AZUL_BORDA: "#bfdbfe",
  VIOLETA: "#6d28d9",
  VIOLETA_CLARO: "#f5f3ff",
  VIOLETA_BORDA: "#ddd6fe",
  AMBAR: "#b45309",
  AMBAR_CLARO: "#fffbeb",
  AMBAR_BORDA: "#fde68a",
  ESMERALDA: "#047857",
  ESMERALDA_ESCURO: "#064e3b",
  ESMERALDA_CLARO: "#ecfdf5",
  ESMERALDA_BORDA: "#a7f3d0",
  TEAL: "#0f766e",
  TEAL_CLARO: "#f0fdfa",
  TEAL_BORDA: "#99f6e4",
  ROSE: "#be123c",
  ROSE_CLARO: "#fff1f2",
  ROSE_BORDA: "#fecdd3",
  DOURADO: "#b8860b",
  BRANCO: "#ffffff",
  ZEBRA: "#f8fafc",
  HEADER_SUAVE: "#f1f5f9",
  BORDA: "#cbd5e1",
  BORDA_SUAVE: "#e2e8f0",
  TEXTO: "#0f172a",
  TEXTO_SEC: "#334155",
  TEXTO_SUAVE: "#64748b",
  RODAPE: "#94a3b8",
});

const STATUS_LABELS = Object.freeze({
  EM_ELABORACAO: "Em elaboração",
  ENVIADO_UNIAG: "Enviado à UNIAG",
  EM_ANALISE: "Em análise UNIAG",
  EM_DILIGENCIA: "Em diligência",
  VALIDADO_SEI: "Validado p/ SEI",
  CONFERIDO_UNIAG: "Conferido UNIAG (aguardando Chefe)",
});

const PAGE_W = 841.89;
const PAGE_H = 595.28;
const MARGIN_L = 26;
const MARGIN_R = 26;
const MARGIN_T = 24;
const MARGIN_B = 30;
const PW = PAGE_W - MARGIN_L - MARGIN_R; // ~789.89 pt
const SAFE_BOTTOM_Y = PAGE_H - 38;

function toCents(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.round(val * 100) : 0;
  }
  let s = String(val).trim().replace(/[R$\s]/g, "");
  if (!s) return 0;
  if (s.includes(",") && s.includes(".")) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (s.includes(",")) {
    s = s.replace(",", ".");
  }
  const num = Number(s);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
}

function centsToDecimal(cents) {
  const safe = Math.abs(cents) === 0 ? 0 : cents;
  return Number((safe / 100).toFixed(2));
}

function fmtBRL(valor) {
  const num = Number(valor || 0);
  const abs = Math.abs(num);
  const formatted = abs.toLocaleString("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < -0.005 ? `-R$ ${formatted}` : `R$ ${formatted}`;
}

function fmtBRLCompact(valor) {
  const num = Number(valor || 0);
  if (Math.abs(num) < 0.005) return "—";
  return fmtBRL(num);
}

function fmtDataBR(iso) {
  if (!iso) return "—";
  const s = String(iso).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const [y, m, d] = s.split("-");
  return `${d}/${m}/${y}`;
}

function resolveLogoInput(logoCandidate, fallbackRelPath) {
  if (Buffer.isBuffer(logoCandidate) && logoCandidate.length > 0) {
    return logoCandidate;
  }
  if (typeof logoCandidate === "string" && logoCandidate.trim() && fs.existsSync(logoCandidate)) {
    return logoCandidate;
  }
  if (fallbackRelPath) {
    const absFallback = path.resolve(__dirname, "..", fallbackRelPath);
    if (fs.existsSync(absFallback)) return absFallback;
  }
  return null;
}

function drawSafeImage(doc, imgSource, x, y, opts, fallbackSource = null) {
  const candidates = [imgSource, fallbackSource].filter(Boolean);
  for (const src of candidates) {
    try {
      doc.image(src, x, y, opts);
      return true;
    } catch {
      // Tenta próximo fallback se imagem estiver corrompida/não suportada
    }
  }
  return false;
}

// ══════════════════════════════════════════════════════════════════════════════
// FUNÇÃO PURA: Balanço Contábil Trimestral (Anterior -> Entradas -> Despesas -> Reprogramado)
// Garante em centavos inteiros:
//   anterior + entradas === disponivel
//   disponivel - despesas === reprogramado
// ══════════════════════════════════════════════════════════════════════════════
export function calcularBalancoTrimestralPdf(dadosPdaf, trimestre) {
  const exercicio = Number(dadosPdaf?.exercicio || new Date().getFullYear());
  const tri = [1, 2, 3, 4].includes(Number(trimestre)) ? Number(trimestre) : 1;
  const tData = dadosPdaf?.trimestres?.[tri] || {};
  const prevTri = tri > 1 ? dadosPdaf?.trimestres?.[tri - 1] || null : null;

  const labelOrigemAnterior =
    tri > 1
      ? `Transportado do ${tri - 1}º Trimestre/${exercicio}`
      : exercicio === 2025
      ? "Saldo Reprogramado de 2024 (Marco Zero)"
      : `Reprogramado do 4º Trimestre/${exercicio - 1}`;

  const labelDestinoReprogramado =
    tri < 4
      ? `${tri + 1}º Trimestre/${exercicio}`
      : `1º Trimestre/${exercicio + 1} (Exercício Seguinte)`;

  // 1) SALDO ANTERIOR (centavos inteiros)
  let antOrdCustCents = 0;
  let antOrdCapCents = 0;
  let antEmeCustCents = 0;
  let antEmeCapCents = 0;
  let antRenCustCents = 0;
  let antRenCapCents = 0;

  if (tri > 1 && prevTri) {
    antOrdCustCents = toCents(prevTri.ordinario?.totais?.saldo_custeio);
    antOrdCapCents = toCents(prevTri.ordinario?.totais?.saldo_capital);
    antEmeCustCents = toCents(prevTri.emendas?.totais?.saldo_custeio);
    antEmeCapCents = toCents(prevTri.emendas?.totais?.saldo_capital);
    antRenCustCents = toCents(prevTri.rendimentos?.saldo_custeio);
    antRenCapCents = toCents(prevTri.rendimentos?.saldo_capital);
  } else {
    for (const l of tData.ordinario?.linhas || []) {
      if (l.eh_reprogramado || l.eh_transporte_anual) {
        const baseCust = toCents(l.credito_custeio) - toCents(l.ressarcimento_custeio);
        const baseCap = toCents(l.credito_capital) - toCents(l.ressarcimento_capital);
        antOrdCustCents += Math.max(0, baseCust);
        antOrdCapCents += Math.max(0, baseCap);
      }
    }
    for (const l of tData.emendas?.linhas || []) {
      if (l.eh_reprogramado || l.eh_transporte_anual) {
        const baseCust = toCents(l.credito_custeio) - toCents(l.ressarcimento_custeio);
        const baseCap = toCents(l.credito_capital) - toCents(l.ressarcimento_capital);
        antEmeCustCents += Math.max(0, baseCust);
        antEmeCapCents += Math.max(0, baseCap);
      }
    }
    antRenCustCents = toCents(tData.rendimentos?.saldo_anterior_custeio);
    antRenCapCents = toCents(tData.rendimentos?.saldo_anterior_capital);
  }

  // 2) TOTAL DISPONÍVEL NO TRIMESTRE (Saldo Anterior + Novas Entradas/Rendimentos/Recursos Próprios)
  const dispOrdCustCents = toCents(tData.ordinario?.totais?.credito_custeio);
  const dispOrdCapCents = toCents(tData.ordinario?.totais?.credito_capital);
  const dispEmeCustCents = toCents(tData.emendas?.totais?.credito_custeio);
  const dispEmeCapCents = toCents(tData.emendas?.totais?.credito_capital);
  const dispRenCustCents = toCents(tData.rendimentos?.credito_custeio);
  const dispRenCapCents = toCents(tData.rendimentos?.credito_capital);

  // 3) DESPESAS EXECUTADAS NO TRIMESTRE
  const despOrdCustCents = toCents(tData.ordinario?.totais?.despesa_custeio);
  const despOrdCapCents = toCents(tData.ordinario?.totais?.despesa_capital);
  const despEmeCustCents = toCents(tData.emendas?.totais?.despesa_custeio);
  const despEmeCapCents = toCents(tData.emendas?.totais?.despesa_capital);
  const despRenCustCents = toCents(tData.rendimentos?.despesa_custeio);
  const despRenCapCents = toCents(tData.rendimentos?.despesa_capital);

  // 4) ENTRADAS DO TRIMESTRE = Disponível - Anterior (garantia aritmética)
  const entOrdCustCents = dispOrdCustCents - antOrdCustCents;
  const entOrdCapCents = dispOrdCapCents - antOrdCapCents;
  const entEmeCustCents = dispEmeCustCents - antEmeCustCents;
  const entEmeCapCents = dispEmeCapCents - antEmeCapCents;
  const entRenCustCents = dispRenCustCents - antRenCustCents;
  const entRenCapCents = dispRenCapCents - antRenCapCents;

  // 5) SALDO REPROGRAMADO = Disponível - Despesas (garantia aritmética)
  const repOrdCustCents = dispOrdCustCents - despOrdCustCents;
  const repOrdCapCents = dispOrdCapCents - despOrdCapCents;
  const repEmeCustCents = dispEmeCustCents - despEmeCustCents;
  const repEmeCapCents = dispEmeCapCents - despEmeCapCents;
  const repRenCustCents = dispRenCustCents - despRenCustCents;
  const repRenCapCents = dispRenCapCents - despRenCapCents;

  const buildBloco = (oc, ok, ec, ek, rc, rk) => {
    const oTot = oc + ok;
    const eTot = ec + ek;
    const rTot = rc + rk;
    const totCust = oc + ec + rc;
    const totCap = ok + ek + rk;
    return {
      ordinario: {
        custeio: centsToDecimal(oc),
        capital: centsToDecimal(ok),
        total: centsToDecimal(oTot),
      },
      emenda: {
        custeio: centsToDecimal(ec),
        capital: centsToDecimal(ek),
        total: centsToDecimal(eTot),
      },
      rendimento: {
        custeio: centsToDecimal(rc),
        capital: centsToDecimal(rk),
        total: centsToDecimal(rTot),
      },
      total_custeio: centsToDecimal(totCust),
      total_capital: centsToDecimal(totCap),
      total_geral: centsToDecimal(totCust + totCap),
    };
  };

  return {
    exercicio,
    trimestre: tri,
    labelOrigemAnterior,
    labelDestinoReprogramado,
    anterior: buildBloco(
      antOrdCustCents,
      antOrdCapCents,
      antEmeCustCents,
      antEmeCapCents,
      antRenCustCents,
      antRenCapCents
    ),
    entradas: buildBloco(
      entOrdCustCents,
      entOrdCapCents,
      entEmeCustCents,
      entEmeCapCents,
      entRenCustCents,
      entRenCapCents
    ),
    disponivel: buildBloco(
      dispOrdCustCents,
      dispOrdCapCents,
      dispEmeCustCents,
      dispEmeCapCents,
      dispRenCustCents,
      dispRenCapCents
    ),
    despesas: buildBloco(
      despOrdCustCents,
      despOrdCapCents,
      despEmeCustCents,
      despEmeCapCents,
      despRenCustCents,
      despRenCapCents
    ),
    reprogramado: buildBloco(
      repOrdCustCents,
      repOrdCapCents,
      repEmeCustCents,
      repEmeCapCents,
      repRenCustCents,
      repRenCapCents
    ),
  };
}

function gerarHashAutenticacaoTri(dadosPdaf, balanco, tData) {
  const resumoAssinatura = {
    escola_id: dadosPdaf?.escola_id || dadosPdaf?.uex?.escola_id || 0,
    cnpj: dadosPdaf?.uex?.cnpj || "",
    exercicio: balanco.exercicio,
    trimestre: balanco.trimestre,
    anterior: balanco.anterior.total_geral,
    entradas: balanco.entradas.total_geral,
    despesas: balanco.despesas.total_geral,
    reprogramado: balanco.reprogramado.total_geral,
    qtd_despesas: (tData?.despesas || []).length,
    qtd_rp: (tData?.recursos_proprios || []).length,
  };
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(resumoAssinatura))
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
}

// ══════════════════════════════════════════════════════════════════════════════
// GERADOR PRINCIPAL DO BUFFER PDF PRÊMIUM PARA O PORTAL SEI-GDF
// ══════════════════════════════════════════════════════════════════════════════
export async function gerarBufferPdfPdaf(
  dadosPdaf,
  { trimestre = 1, modo = "trimestre", logos = null } = {}
) {
  const exercicio = Number(dadosPdaf?.exercicio || new Date().getFullYear());
  const uex = dadosPdaf?.uex || {};
  const trimestresRenderizar =
    String(modo || "").toLowerCase() === "anual"
      ? [1, 2, 3, 4]
      : [[1, 2, 3, 4].includes(Number(trimestre)) ? Number(trimestre) : 1];

  const brasaoGdfPath = resolveLogoInput(
    null,
    "assets/images/brasao-gdf.png"
  );
  const logoEsq = resolveLogoInput(
    logos?.left || logos?.logoLeft,
    "assets/images/brasao-gdf.png"
  );
  const logoDir = resolveLogoInput(
    logos?.right || logos?.logoRight,
    "assets/images/logo-escola-right.png"
  );

  const nomeEscolaCabecalho = uex.escola_apelido &&
    uex.escola_nome &&
    uex.escola_apelido !== uex.escola_nome
      ? `${uex.escola_nome} — ${uex.escola_apelido}`
      : uex.escola_nome || uex.escola_apelido || uex.nome_uex || "UNIDADE ESCOLAR";

  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margins: { top: MARGIN_T, bottom: MARGIN_B, left: MARGIN_L, right: MARGIN_R },
    bufferPages: true,
    info: {
      Title: `Demonstrativo Oficial PDAF — ${exercicio}`,
      Author: "EDUCA.MELHOR — Gestão Financeira Escolar PDAF",
      Subject: "Prestação de Contas Trimestral PDAF / SEI-GDF",
      Creator: "EDUCA.MELHOR",
    },
  });

  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));

  const pdfDonePromise = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const pageMeta = []; // Metadados por página p/ rodapé preciso sem quebrar paginação
  let currentFooterMeta = {
    labelTri: `${trimestresRenderizar[0]}º Trimestre/${exercicio}`,
    hash: "",
    uexNome: uex.nome_uex || nomeEscolaCabecalho,
  };

  const trackCurrentPage = () => {
    const r = doc.bufferedPageRange();
    const idx = r.start + r.count - 1;
    pageMeta[idx] = { ...currentFooterMeta };
  };

  // Utilitários de desenho
  const drawContinuationHeader = (tri) => {
    const topY = MARGIN_T;
    doc
      .rect(MARGIN_L, topY, PW, 22)
      .fillColor(COR.NAVY)
      .fill();
    doc
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .fillColor(COR.BRANCO)
      .text(
        `GDF / SEEDF • ${String(uex.regional_nome || "COORDENAÇÃO REGIONAL DE ENSINO").toUpperCase()} • ${String(
          uex.nome_uex || nomeEscolaCabecalho
        ).toUpperCase()}`,
        MARGIN_L + 8,
        topY + 7,
        { width: PW - 220, lineBreak: false }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .fillColor(COR.AMBAR_BORDA)
      .text(
        `${tri}º TRIMESTRE / ${exercicio} (Continuação)`,
        MARGIN_L + PW - 210,
        topY + 7,
        { width: 202, align: "right", lineBreak: false }
      );
    doc.y = topY + 28;
  };

  const drawDespesasHeader = (colsDesp, yStart) => {
    const hHdr = 22;
    doc.rect(MARGIN_L, yStart, PW, hHdr).fillColor(COR.NAVY).fill();
    let cx = MARGIN_L;
    colsDesp.forEach((col, i) => {
      if (i > 0) {
        doc
          .moveTo(cx, yStart)
          .lineTo(cx, yStart + hHdr)
          .strokeColor(COR.AZUL_INST)
          .lineWidth(0.5)
          .stroke();
      }
      doc
        .font("Helvetica-Bold")
        .fontSize(6.4)
        .fillColor(COR.BRANCO)
        .text(col.label, cx + 3, yStart + 6, {
          width: col.w - 6,
          align: col.align || "left",
        });
      cx += col.w;
    });
    return yStart + hHdr;
  };

  const drawSectionHeading = (titulo, corBarra = COR.NAVY) => {
    const y = doc.y;
    doc.rect(MARGIN_L, y, 4, 14).fillColor(corBarra).fill();
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(COR.NAVY)
      .text(titulo, MARGIN_L + 9, y + 2, { width: PW - 10, lineBreak: false });
    doc.y = y + 18;
  };

  const ensureSpace = (neededH, { tri, repeatDespesasHeader = null } = {}) => {
    if (doc.y + neededH <= SAFE_BOTTOM_Y) return false;
    doc.addPage();
    trackCurrentPage();
    drawContinuationHeader(tri);
    if (repeatDespesasHeader) {
      doc.y = drawDespesasHeader(repeatDespesasHeader, doc.y);
    }
    return true;
  };

  const measureText = (txt, font, size, width) => {
    doc.font(font).fontSize(size);
    return doc.heightOfString(String(txt ?? "—"), {
      width: Math.max(10, width),
      lineGap: 1.2,
    });
  };

  const datasPeriodoExtenso = {
    1: `01/01/${exercicio} a 31/03/${exercicio}`,
    2: `01/04/${exercicio} a 30/06/${exercicio}`,
    3: `01/07/${exercicio} a 30/09/${exercicio}`,
    4: `01/10/${exercicio} a 31/12/${exercicio}`,
  };

  for (let tIdx = 0; tIdx < trimestresRenderizar.length; tIdx++) {
    const tri = trimestresRenderizar[tIdx];
    const tData = dadosPdaf?.trimestres?.[tri] || {};
    const balanco = calcularBalancoTrimestralPdf(dadosPdaf, tri);
    const hashAuth = gerarHashAutenticacaoTri(dadosPdaf, balanco, tData);

    currentFooterMeta = {
      labelTri: `${tri}º Trimestre/${exercicio}`,
      hash: hashAuth,
      uexNome: uex.nome_uex || nomeEscolaCabecalho,
    };

    if (tIdx > 0) {
      doc.addPage();
    }
    trackCurrentPage();

    // ════════════════════════════════════════════════════════════════════════
    // 1. CABEÇALHO INSTITUCIONAL OFICIAL GDF / SEEDF / CRE / ESCOLA / UEx
    // ════════════════════════════════════════════════════════════════════════
    const hdrTop = MARGIN_T;
    const logoSize = 48;
    if (logoEsq) {
      drawSafeImage(
        doc,
        logoEsq,
        MARGIN_L,
        hdrTop,
        { fit: [logoSize, logoSize], align: "center", valign: "center" },
        brasaoGdfPath
      );
    }
    if (logoDir) {
      drawSafeImage(
        doc,
        logoDir,
        MARGIN_L + PW - logoSize,
        hdrTop,
        { fit: [logoSize, logoSize], align: "center", valign: "center" }
      );
    }

    const hx = MARGIN_L + logoSize + 12;
    const hw = PW - (logoSize + 12) * 2;

    doc
      .font("Helvetica-Bold")
      .fontSize(8)
      .fillColor(COR.AZUL_INST)
      .text("GOVERNO DO DISTRITO FEDERAL", hx, hdrTop + 1, {
        width: hw,
        align: "center",
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COR.NAVY)
      .text(
        "SECRETARIA DE ESTADO DE EDUCAÇÃO DO DISTRITO FEDERAL — SEEDF",
        hx,
        hdrTop + 11,
        { width: hw, align: "center" }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(COR.AZUL_ACCENT)
      .text(
        String(
          uex.regional_nome || "COORDENAÇÃO REGIONAL DE ENSINO"
        ).toUpperCase(),
        hx,
        hdrTop + 22,
        { width: hw, align: "center" }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(10)
      .fillColor(COR.NAVY)
      .text(nomeEscolaCabecalho.toUpperCase(), hx, hdrTop + 33, {
        width: hw,
        align: "center",
      });

    let curY = hdrTop + 50;
    doc
      .moveTo(MARGIN_L, curY)
      .lineTo(MARGIN_L + PW, curY)
      .strokeColor(COR.DOURADO)
      .lineWidth(1.8)
      .stroke();
    curY += 3;
    doc
      .moveTo(MARGIN_L, curY)
      .lineTo(MARGIN_L + PW, curY)
      .strokeColor(COR.NAVY)
      .lineWidth(0.7)
      .stroke();
    curY += 7;

    // Faixa Executiva: Dados da Caixa Escolar (UEx) + Card de Competência e SEI
    const idBoxH = 48;
    const rightCardW = 240;
    const leftCardW = PW - rightCardW - 8;

    doc
      .roundedRect(MARGIN_L, curY, leftCardW, idBoxH, 5)
      .fillAndStroke(COR.ZEBRA, COR.BORDA);

    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.TEXTO_SUAVE)
      .text("UNIDADE EXECUTORA (CAIXA ESCOLAR)", MARGIN_L + 10, curY + 6, {
        width: 240,
        lineBreak: false,
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(9.5)
      .fillColor(COR.NAVY)
      .text(
        String(uex.nome_uex || nomeEscolaCabecalho).toUpperCase(),
        MARGIN_L + 10,
        curY + 15,
        { width: leftCardW - 20, lineBreak: false }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .fillColor(COR.TEXTO_SEC)
      .text(
        `CNPJ: ${uex.cnpj || "Não informado"}`,
        MARGIN_L + 10,
        curY + 28,
        { width: 170, lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor(COR.TEXTO_SEC)
      .text(
        `Direção / Presidência UEx: ${uex.diretor_nome || "Não vinculado"}`,
        MARGIN_L + 185,
        curY + 28,
        { width: leftCardW - 195, lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(7)
      .fillColor(COR.TEXTO_SUAVE)
      .text(
        `Endereço: ${uex.endereco || "Não informado"}`,
        MARGIN_L + 10,
        curY + 37.5,
        { width: leftCardW - 20, lineBreak: false }
      );

    // Card Direito: Competência Trimestral & Status SEI/UNIAG
    const rightX = MARGIN_L + leftCardW + 8;
    doc.roundedRect(rightX, curY, rightCardW, idBoxH, 5).fillColor(COR.NAVY).fill();
    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.AMBAR_BORDA)
      .text("DEMONSTRATIVO OFICIAL PDAF • SEI-GDF", rightX + 10, curY + 6, {
        width: rightCardW - 20,
        align: "right",
        lineBreak: false,
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(11)
      .fillColor(COR.BRANCO)
      .text(`${tri}º TRIMESTRE / ${exercicio}`, rightX + 10, curY + 16, {
        width: rightCardW - 20,
        align: "right",
        lineBreak: false,
      });
    const statusLabel = STATUS_LABELS[tData.status] || "Em elaboração";
    const procSei = tData.prestacao?.processo_sei_prestacao
      ? ` • SEI: ${tData.prestacao.processo_sei_prestacao}`
      : "";
    doc
      .font("Helvetica")
      .fontSize(7)
      .fillColor(COR.BORDA_SUAVE)
      .text(
        `Vigência: ${datasPeriodoExtenso[tri]}`,
        rightX + 10,
        curY + 29,
        { width: rightCardW - 20, align: "right", lineBreak: false }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.ESMERALDA_BORDA)
      .text(
        `Status: ${statusLabel}${procSei}`,
        rightX + 10,
        curY + 38,
        { width: rightCardW - 20, align: "right", lineBreak: false }
      );

    doc.y = curY + idBoxH + 10;

    // ════════════════════════════════════════════════════════════════════════
    // 2. BLOCO 1 — 4 CARDS DA EQUAÇÃO CONTÁBIL TRIMESTRAL
    // ════════════════════════════════════════════════════════════════════════
    const cardGap = 8;
    const cardW = (PW - cardGap * 3) / 4;
    const cardH = 48;
    const kpiY = doc.y;
    const qtdComprasLogicas = new Set(
      (tData.despesas || []).map((d) =>
        d.grupo_rateio_uid ? `G_${d.grupo_rateio_uid}` : `D_${d.id}`
      )
    ).size;

    const kpis = [
      {
        titulo: "(A) SALDO ANTERIOR",
        valor: fmtBRL(balanco.anterior.total_geral),
        detalhe: balanco.labelOrigemAnterior,
        sub: `Cust: ${fmtBRL(balanco.anterior.total_custeio)} | Cap: ${fmtBRL(balanco.anterior.total_capital)}`,
        bg: COR.ZEBRA,
        borda: COR.BORDA,
        accent: COR.AZUL_INST,
        valColor: COR.NAVY,
      },
      {
        titulo: "(+) ENTRADAS NO TRIMESTRE",
        valor: fmtBRL(balanco.entradas.total_geral),
        detalhe: "Portarias + Emendas + Rend. + Rec. Próprios",
        sub: `Cust: ${fmtBRL(balanco.entradas.total_custeio)} | Cap: ${fmtBRL(balanco.entradas.total_capital)}`,
        bg: COR.AZUL_CLARO,
        borda: COR.AZUL_BORDA,
        accent: COR.AZUL_ACCENT,
        valColor: COR.AZUL_INST,
      },
      {
        titulo: "(-) DESPESAS EXECUTADAS",
        valor: fmtBRL(balanco.despesas.total_geral),
        detalhe: `${qtdComprasLogicas} compra(s) / ${(tData.despesas || []).length} lançamento(s)`,
        sub: `Cust: ${fmtBRL(balanco.despesas.total_custeio)} | Cap: ${fmtBRL(balanco.despesas.total_capital)}`,
        bg: COR.ROSE_CLARO,
        borda: COR.ROSE_BORDA,
        accent: COR.ROSE,
        valColor: COR.ROSE,
      },
      {
        titulo: "(=) SALDO REPROGRAMADO",
        valor: fmtBRL(balanco.reprogramado.total_geral),
        detalhe: `P/ ${balanco.labelDestinoReprogramado}`,
        sub: `Cust: ${fmtBRL(balanco.reprogramado.total_custeio)} | Cap: ${fmtBRL(balanco.reprogramado.total_capital)}`,
        bg: COR.ESMERALDA_CLARO,
        borda: COR.ESMERALDA_BORDA,
        accent: COR.ESMERALDA,
        valColor: COR.ESMERALDA_ESCURO,
      },
    ];

    kpis.forEach((k, i) => {
      const kx = MARGIN_L + i * (cardW + cardGap);
      doc.roundedRect(kx, kpiY, cardW, cardH, 4).fillAndStroke(k.bg, k.borda);
      doc.rect(kx, kpiY, 4, cardH).fillColor(k.accent).fill();
      doc
        .font("Helvetica-Bold")
        .fontSize(6.6)
        .fillColor(COR.TEXTO_SUAVE)
        .text(k.titulo, kx + 9, kpiY + 5, { width: cardW - 14, lineBreak: false });
      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .fillColor(k.valColor)
        .text(k.valor, kx + 9, kpiY + 14.5, { width: cardW - 14, lineBreak: false });
      doc
        .font("Helvetica-Bold")
        .fontSize(6.2)
        .fillColor(COR.TEXTO_SEC)
        .text(k.detalhe, kx + 9, kpiY + 29, { width: cardW - 14, lineBreak: false });
      doc
        .font("Helvetica")
        .fontSize(6.2)
        .fillColor(COR.TEXTO_SUAVE)
        .text(k.sub, kx + 9, kpiY + 37.5, { width: cardW - 14, lineBreak: false });
    });

    doc.y = kpiY + cardH + 12;

    // ════════════════════════════════════════════════════════════════════════
    // 3. BLOCO 2 — QUADRO MATRICIAL DE SALDOS POR FONTE E MODALIDADE (5b & 5d)
    // ════════════════════════════════════════════════════════════════════════
    ensureSpace(195, { tri });
    drawSectionHeading(
      `1. DEMONSTRATIVO CONSOLIDADO — SALDO ANTERIOR, ENTRADAS, DESPESAS E REPROGRAMAÇÃO PARA O ${balanco.labelDestinoReprogramado.toUpperCase()}`,
      COR.NAVY
    );

    const colsMatriz = [
      { label: "FONTE DE RECURSO / MODALIDADE", w: 240, align: "left" },
      { label: "SALDO ANTERIOR", w: 110, align: "right" },
      { label: "(+) ENTRADAS NO TRI", w: 110, align: "right" },
      { label: "TOTAL DISPONÍVEL", w: 110, align: "right" },
      { label: "(-) DESPESAS NO TRI", w: 110, align: "right" },
      { label: "(=) REPROGRAMADO", w: 110, align: "right" },
    ];

    let mY = doc.y;
    const mHdrH = 19;
    doc.rect(MARGIN_L, mY, PW, mHdrH).fillColor(COR.NAVY).fill();
    let mX = MARGIN_L;
    colsMatriz.forEach((c, idx) => {
      if (idx > 0) {
        doc
          .moveTo(mX, mY)
          .lineTo(mX, mY + mHdrH)
          .strokeColor(COR.AZUL_INST)
          .lineWidth(0.5)
          .stroke();
      }
      doc
        .font("Helvetica-Bold")
        .fontSize(6.8)
        .fillColor(COR.BRANCO)
        .text(c.label, mX + 5, mY + 6, {
          width: c.w - 10,
          align: c.align,
          lineBreak: false,
        });
      mX += c.w;
    });
    mY += mHdrH;

    const linhasMatriz = [
      {
        label: "PDAF Ordinário — Custeio",
        ant: balanco.anterior.ordinario.custeio,
        ent: balanco.entradas.ordinario.custeio,
        disp: balanco.disponivel.ordinario.custeio,
        desp: balanco.despesas.ordinario.custeio,
        rep: balanco.reprogramado.ordinario.custeio,
      },
      {
        label: "PDAF Ordinário — Capital",
        ant: balanco.anterior.ordinario.capital,
        ent: balanco.entradas.ordinario.capital,
        disp: balanco.disponivel.ordinario.capital,
        desp: balanco.despesas.ordinario.capital,
        rep: balanco.reprogramado.ordinario.capital,
      },
      {
        label: "Emendas Parlamentares — Custeio",
        ant: balanco.anterior.emenda.custeio,
        ent: balanco.entradas.emenda.custeio,
        disp: balanco.disponivel.emenda.custeio,
        desp: balanco.despesas.emenda.custeio,
        rep: balanco.reprogramado.emenda.custeio,
      },
      {
        label: "Emendas Parlamentares — Capital",
        ant: balanco.anterior.emenda.capital,
        ent: balanco.entradas.emenda.capital,
        disp: balanco.disponivel.emenda.capital,
        desp: balanco.despesas.emenda.capital,
        rep: balanco.reprogramado.emenda.capital,
      },
      {
        label: "Rendimentos de Aplicação Financeira — Custeio",
        ant: balanco.anterior.rendimento.custeio,
        ent: balanco.entradas.rendimento.custeio,
        disp: balanco.disponivel.rendimento.custeio,
        desp: balanco.despesas.rendimento.custeio,
        rep: balanco.reprogramado.rendimento.custeio,
      },
      {
        label: "Rendimentos de Aplicação Financeira — Capital",
        ant: balanco.anterior.rendimento.capital,
        ent: balanco.entradas.rendimento.capital,
        disp: balanco.disponivel.rendimento.capital,
        desp: balanco.despesas.rendimento.capital,
        rep: balanco.reprogramado.rendimento.capital,
      },
      {
        label: "SUBTOTAL MODALIDADE CUSTEIO",
        ant: balanco.anterior.total_custeio,
        ent: balanco.entradas.total_custeio,
        disp: balanco.disponivel.total_custeio,
        desp: balanco.despesas.total_custeio,
        rep: balanco.reprogramado.total_custeio,
        tipo: "subtotal_cust",
      },
      {
        label: "SUBTOTAL MODALIDADE CAPITAL",
        ant: balanco.anterior.total_capital,
        ent: balanco.entradas.total_capital,
        disp: balanco.disponivel.total_capital,
        desp: balanco.despesas.total_capital,
        rep: balanco.reprogramado.total_capital,
        tipo: "subtotal_cap",
      },
      {
        label: "TOTAL GERAL DA UNIDADE EXECUTORA (CAIXA ESCOLAR)",
        ant: balanco.anterior.total_geral,
        ent: balanco.entradas.total_geral,
        disp: balanco.disponivel.total_geral,
        desp: balanco.despesas.total_geral,
        rep: balanco.reprogramado.total_geral,
        tipo: "total_geral",
      },
    ];

    linhasMatriz.forEach((row, idx) => {
      const rowH = row.tipo === "total_geral" ? 19 : 16;
      const isTotalGeral = row.tipo === "total_geral";
      const isSub =
        row.tipo === "subtotal_cust" || row.tipo === "subtotal_cap";
      const bg = isTotalGeral
        ? COR.NAVY
        : row.tipo === "subtotal_cust"
        ? COR.AZUL_CLARO
        : row.tipo === "subtotal_cap"
        ? COR.ESMERALDA_CLARO
        : idx % 2 === 1
        ? COR.ZEBRA
        : COR.BRANCO;

      doc.rect(MARGIN_L, mY, PW, rowH).fillAndStroke(bg, COR.BORDA_SUAVE);

      const textColor = isTotalGeral
        ? COR.BRANCO
        : isSub
        ? COR.NAVY
        : COR.TEXTO;
      const fontName =
        isTotalGeral || isSub ? "Helvetica-Bold" : "Helvetica";
      const vals = [row.ant, row.ent, row.disp, row.desp, row.rep];

      let cx = MARGIN_L;
      doc
        .font(fontName)
        .fontSize(7.2)
        .fillColor(textColor)
        .text(row.label, cx + 6, mY + (isTotalGeral ? 5.5 : 4.5), {
          width: colsMatriz[0].w - 12,
          lineBreak: false,
        });
      cx += colsMatriz[0].w;

      vals.forEach((v, vIdx) => {
        const w = colsMatriz[vIdx + 1].w;
        const valColor = isTotalGeral
          ? vIdx === 4
            ? COR.ESMERALDA_BORDA
            : COR.BRANCO
          : vIdx === 3 && Number(v) > 0
          ? COR.ROSE
          : vIdx === 4
          ? COR.ESMERALDA_ESCURO
          : textColor;
        doc
          .font(
            isTotalGeral || isSub || vIdx === 4
              ? "Helvetica-Bold"
              : "Helvetica"
          )
          .fontSize(7.2)
          .fillColor(valColor)
          .text(fmtBRL(v), cx + 5, mY + (isTotalGeral ? 5.5 : 4.5), {
            width: w - 10,
            align: "right",
            lineBreak: false,
          });
        cx += w;
      });

      mY += rowH;
    });

    doc.y = mY + 12;

    // ════════════════════════════════════════════════════════════════════════
    // 4. BLOCO 3 — POSIÇÃO INDIVIDUALIZADA POR PORTARIA, EMENDA E RENDIMENTOS
    // ════════════════════════════════════════════════════════════════════════
    const todasPortariasTri = [
      ...(tData.ordinario?.linhas || []),
      ...(tData.emendas?.linhas || []),
    ];

    ensureSpace(80, { tri });
    drawSectionHeading(
      `2. EXECUÇÃO INDIVIDUALIZADA POR PORTARIA, EMENDA PARLAMENTAR E RENDIMENTOS — ${tri}º TRIMESTRE/${exercicio}`,
      COR.AZUL_ACCENT
    );

    const colsPort = [
      { label: "CATEGORIA", w: 56, align: "left" },
      { label: "Nº PORTARIA", w: 60, align: "left" },
      { label: "CRÉD. CONTA", w: 52, align: "center" },
      { label: "IDENTIFICAÇÃO / PARLAMENTAR / ORIGEM", w: 142, align: "left" },
      { label: "DISP. CUST.", w: 68, align: "right" },
      { label: "DISP. CAP.", w: 68, align: "right" },
      { label: "DESP. CUST.", w: 68, align: "right" },
      { label: "DESP. CAP.", w: 68, align: "right" },
      { label: "REPR. CUST.", w: 68, align: "right" },
      { label: "REPR. CAP.", w: 68, align: "right" },
      { label: "SALDO FINAL", w: 72, align: "right" },
    ];

    const drawPortHeader = (yStart) => {
      const h = 19;
      doc.rect(MARGIN_L, yStart, PW, h).fillColor(COR.NAVY).fill();
      let px = MARGIN_L;
      colsPort.forEach((c, idx) => {
        if (idx > 0) {
          doc
            .moveTo(px, yStart)
            .lineTo(px, yStart + h)
            .strokeColor(COR.AZUL_INST)
            .lineWidth(0.5)
            .stroke();
        }
        doc
          .font("Helvetica-Bold")
          .fontSize(6.1)
          .fillColor(COR.BRANCO)
          .text(c.label, px + 3, yStart + 6, {
            width: c.w - 6,
            align: c.align,
            lineBreak: false,
          });
        px += c.w;
      });
      return yStart + h;
    };

    doc.y = drawPortHeader(doc.y);

    if (todasPortariasTri.length === 0) {
      doc
        .rect(MARGIN_L, doc.y, PW, 22)
        .fillAndStroke(COR.ZEBRA, COR.BORDA_SUAVE);
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor(COR.TEXTO_SUAVE)
        .text(
          `Nenhuma Portaria de PDAF Ordinário ou Emenda Parlamentar vigente no ${tri}º Trimestre/${exercicio}.`,
          MARGIN_L + 8,
          doc.y + 7,
          { width: PW - 16, align: "center", lineBreak: false }
        );
      doc.y += 22;
    } else {
      todasPortariasTri.forEach((l, idx) => {
        const ehEme = String(l.tipo || "").toUpperCase() === "EMENDA";
        const tags = [];
        if (ehEme && l.deputado) tags.push(`Dep.: ${l.deputado}`);
        if (l.eh_recurso_proprio_sistema) tags.push("Rubrica Recursos Próprios");
        else if (l.eh_transporte_anual) tags.push(`Transp. ${l.ano_transporte_origem || exercicio - 1}`);
        else if (l.eh_reprogramado) tags.push("Reprog. 2024");
        else if (l.origem_credito?.startsWith("SALDO_TRI_")) tags.push(`Transp. ${tri - 1}º Tri`);

        const rpSum = Number(l.ressarcimento_custeio || 0) + Number(l.ressarcimento_capital || 0);
        if (rpSum > 0 && !l.eh_recurso_proprio_sistema) {
          tags.push(`+ Rec. Próprios (${fmtBRL(rpSum)})`);
        }
        if (
          Math.round(Number(l.saldo_total || 0) * 100) === 0 &&
          Math.round((Number(l.credito_custeio || 0) + Number(l.credito_capital || 0)) * 100) > 0
        ) {
          tags.push("ZERADA");
        }

        const descFull = `${l.titulo_portaria || `PORT ${l.numero_portaria}`}${
          tags.length ? `\n[${tags.join(" • ")}]` : ""
        }`;
        const hDesc = measureText(descFull, "Helvetica", 6.4, colsPort[3].w - 6);
        const rowH = Math.max(18, Math.ceil(hDesc) + 7);

        if (doc.y + rowH > SAFE_BOTTOM_Y) {
          doc.addPage();
          trackCurrentPage();
          drawContinuationHeader(tri);
          doc.y = drawPortHeader(doc.y);
        }

        const rY = doc.y;
        const bg = ehEme
          ? idx % 2 === 0
            ? COR.VIOLETA_CLARO
            : COR.BRANCO
          : idx % 2 === 1
          ? COR.ZEBRA
          : COR.BRANCO;

        doc.rect(MARGIN_L, rY, PW, rowH).fillAndStroke(bg, COR.BORDA_SUAVE);

        let px = MARGIN_L;
        doc
          .font("Helvetica-Bold")
          .fontSize(6.3)
          .fillColor(ehEme ? COR.VIOLETA : COR.AZUL_ACCENT)
          .text(ehEme ? "Emenda" : "Ordinário", px + 3, rY + 5, {
            width: colsPort[0].w - 6,
            lineBreak: false,
          });
        px += colsPort[0].w;

        doc
          .font("Helvetica-Bold")
          .fontSize(6.6)
          .fillColor(COR.TEXTO)
          .text(String(l.numero_portaria || "—"), px + 3, rY + 5, {
            width: colsPort[1].w - 6,
            lineBreak: false,
          });
        px += colsPort[1].w;

        doc
          .font("Helvetica")
          .fontSize(6.3)
          .fillColor(COR.TEXTO_SEC)
          .text(fmtDataBR(l.data_credito_efetiva), px + 3, rY + 5, {
            width: colsPort[2].w - 6,
            align: "center",
            lineBreak: false,
          });
        px += colsPort[2].w;

        doc
          .font("Helvetica")
          .fontSize(6.4)
          .fillColor(COR.TEXTO)
          .text(descFull, px + 3, rY + 4, {
            width: colsPort[3].w - 6,
            lineGap: 1.1,
          });
        px += colsPort[3].w;

        const nums = [
          { v: l.credito_custeio, cor: COR.TEXTO_SEC, bold: false },
          { v: l.credito_capital, cor: COR.TEXTO_SEC, bold: false },
          { v: l.despesa_custeio, cor: Number(l.despesa_custeio) > 0 ? COR.ROSE : COR.TEXTO_SUAVE, bold: false },
          { v: l.despesa_capital, cor: Number(l.despesa_capital) > 0 ? COR.ROSE : COR.TEXTO_SUAVE, bold: false },
          { v: l.saldo_custeio, cor: COR.TEXTO, bold: true },
          { v: l.saldo_capital, cor: COR.TEXTO, bold: true },
          { v: l.saldo_total, cor: COR.ESMERALDA_ESCURO, bold: true },
        ];
        nums.forEach((nItem, nIdx) => {
          const wCol = colsPort[4 + nIdx].w;
          doc
            .font(nItem.bold ? "Helvetica-Bold" : "Helvetica")
            .fontSize(6.3)
            .fillColor(nItem.cor)
            .text(fmtBRL(nItem.v || 0), px + 3, rY + 5, {
              width: wCol - 6,
              align: "right",
              lineBreak: false,
            });
          px += wCol;
        });

        doc.y = rY + rowH;
      });
    }

    // Faixa resumo dos Rendimentos Mensais de Aplicação Financeira
    ensureSpace(44, { tri });
    const rendY = doc.y + 5;
    const rendH = 32;
    const rObj = tData.rendimentos || {};
    const mesesRend = Array.isArray(rObj.meses) ? rObj.meses : [];
    const textoMeses = mesesRend
      .map(
        (m) =>
          `${m.label}: ${fmtBRL(m.valor)} (${
            m.natureza === "CAPITAL" ? "Cap." : "Cust."
          })`
      )
      .join("   |   ");
    const rpRendTot = Number(rObj.ressarcimento_total || 0);

    doc
      .roundedRect(MARGIN_L, rendY, PW, rendH, 4)
      .fillAndStroke(COR.AMBAR_CLARO, COR.AMBAR_BORDA);
    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.AMBAR)
      .text(
        `RENDIMENTOS DE APLICAÇÃO FINANCEIRA (${tri}º TRIMESTRE)  •  Anterior: ${fmtBRL(
          rObj.saldo_anterior || 0
        )} (Cust: ${fmtBRL(rObj.saldo_anterior_custeio || 0)} | Cap: ${fmtBRL(
          rObj.saldo_anterior_capital || 0
        )})${
          rpRendTot > 0 ? `  •  + Rec. Próprios: ${fmtBRL(rpRendTot)}` : ""
        }`,
        MARGIN_L + 8,
        rendY + 5,
        { width: PW - 210, lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(6.8)
      .fillColor(COR.TEXTO)
      .text(
        textoMeses || "Sem rendimentos mensais informados neste trimestre.",
        MARGIN_L + 8,
        rendY + 17,
        { width: PW - 260, lineBreak: false }
      );
    doc
      .font("Helvetica-Bold")
      .fontSize(7.5)
      .fillColor(COR.ESMERALDA_ESCURO)
      .text(
        `Saldo Reprogramado Rend.: ${fmtBRL(rObj.saldo_final || 0)}`,
        MARGIN_L + PW - 245,
        rendY + 6,
        { width: 237, align: "right", lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(6.6)
      .fillColor(COR.TEXTO_SEC)
      .text(
        `Desp. Rend.: Cust ${fmtBRL(rObj.despesa_custeio || 0)} | Cap ${fmtBRL(
          rObj.despesa_capital || 0
        )}`,
        MARGIN_L + PW - 245,
        rendY + 17,
        { width: 237, align: "right", lineBreak: false }
      );
    doc.y = rendY + rendH + 8;

    // 4.1 Sub-tabela Recursos Próprios (somente se houver no trimestre)
    const rpLista = Array.isArray(tData.recursos_proprios)
      ? tData.recursos_proprios
      : [];
    if (rpLista.length > 0) {
      ensureSpace(64, { tri });
      drawSectionHeading(
        `2.1. RESSARCIMENTOS / RECOMPOSIÇÕES COM RECURSOS PRÓPRIOS — ${tri}º TRIMESTRE/${exercicio}`,
        COR.TEAL
      );

      const colsRp = [
        { label: "DATA DEPÓSITO", w: 72, align: "center" },
        { label: "FONTE RECOMPOSTA", w: 165, align: "left" },
        { label: "MODALIDADE", w: 68, align: "center" },
        { label: "VALOR (R$)", w: 85, align: "right" },
        { label: "COMPROV.", w: 60, align: "center" },
        { label: "MOTIVO / JUSTIFICATIVA DO GESTOR", w: 340, align: "left" },
      ];

      const rpHdrY = doc.y;
      doc.rect(MARGIN_L, rpHdrY, PW, 18).fillColor(COR.TEAL).fill();
      let rpx = MARGIN_L;
      colsRp.forEach((c) => {
        doc
          .font("Helvetica-Bold")
          .fontSize(6.3)
          .fillColor(COR.BRANCO)
          .text(c.label, rpx + 4, rpHdrY + 5.5, {
            width: c.w - 8,
            align: c.align,
            lineBreak: false,
          });
        rpx += c.w;
      });
      doc.y = rpHdrY + 18;

      rpLista.forEach((rp, idx) => {
        const hMot = measureText(rp.motivo || "—", "Helvetica", 6.6, colsRp[5].w - 8);
        const rH = Math.max(17, Math.ceil(hMot) + 7);
        if (doc.y + rH > SAFE_BOTTOM_Y) {
          doc.addPage();
          trackCurrentPage();
          drawContinuationHeader(tri);
        }
        const yRow = doc.y;
        doc
          .rect(MARGIN_L, yRow, PW, rH)
          .fillAndStroke(idx % 2 === 1 ? COR.TEAL_CLARO : COR.BRANCO, COR.TEAL_BORDA);

        let cx = MARGIN_L;
        doc
          .font("Helvetica-Bold")
          .fontSize(6.6)
          .fillColor(COR.TEXTO)
          .text(fmtDataBR(rp.data_deposito), cx + 4, yRow + 5, {
            width: colsRp[0].w - 8,
            align: "center",
            lineBreak: false,
          });
        cx += colsRp[0].w;

        doc
          .font("Helvetica-Bold")
          .fontSize(6.6)
          .fillColor(COR.TEAL)
          .text(rp.destino_label || rp.destino_tipo || "—", cx + 4, yRow + 5, {
            width: colsRp[1].w - 8,
            lineBreak: false,
          });
        cx += colsRp[1].w;

        doc
          .font("Helvetica-Bold")
          .fontSize(6.5)
          .fillColor(rp.natureza === "CAPITAL" ? COR.ESMERALDA : COR.AZUL_ACCENT)
          .text(rp.natureza === "CAPITAL" ? "Capital" : "Custeio", cx + 4, yRow + 5, {
            width: colsRp[2].w - 8,
            align: "center",
            lineBreak: false,
          });
        cx += colsRp[2].w;

        doc
          .font("Helvetica-Bold")
          .fontSize(6.8)
          .fillColor(COR.ESMERALDA_ESCURO)
          .text(`+ ${fmtBRL(rp.valor)}`, cx + 4, yRow + 5, {
            width: colsRp[3].w - 8,
            align: "right",
            lineBreak: false,
          });
        cx += colsRp[3].w;

        const temCp = Array.isArray(rp.documentos) && rp.documentos.length > 0;
        doc
          .font("Helvetica-Bold")
          .fontSize(6.3)
          .fillColor(temCp ? COR.ESMERALDA : COR.AMBAR)
          .text(temCp ? "Anexado" : "Pendente", cx + 4, yRow + 5, {
            width: colsRp[4].w - 8,
            align: "center",
            lineBreak: false,
          });
        cx += colsRp[4].w;

        doc
          .font("Helvetica")
          .fontSize(6.6)
          .fillColor(COR.TEXTO_SEC)
          .text(rp.motivo || "—", cx + 4, yRow + 4, {
            width: colsRp[5].w - 8,
            lineGap: 1.1,
          });

        doc.y = yRow + rH;
      });
      doc.y += 10;
    }

    // ════════════════════════════════════════════════════════════════════════
    // 5. BLOCO 4 — TABELA ANALÍTICA DOS LANÇAMENTOS (DESPESAS REALIZADAS) (5c)
    // ════════════════════════════════════════════════════════════════════════
    const despesasTri = Array.isArray(tData.despesas) ? tData.despesas : [];
    ensureSpace(75, { tri });
    drawSectionHeading(
      `3. RELAÇÃO ANALÍTICA DE DESPESAS REALIZADAS (LANÇAMENTOS DO TRIMESTRE) — ${tri}º TRIMESTRE/${exercicio}`,
      COR.NAVY
    );

    const colsDesp = [
      { label: "COMPRA", w: 38, align: "center" },
      { label: "DATA\nPAGTO", w: 50, align: "center" },
      { label: "Nº OS / DOC. FISCAL", w: 76, align: "left" },
      { label: "FORNECEDOR / RAZÃO SOCIAL", w: 124, align: "left" },
      { label: "CNPJ / CPF", w: 80, align: "center" },
      { label: "DESCRIÇÃO GERAL DA COMPRA / SERVIÇO", w: 148, align: "left" },
      { label: "FONTE /\nPORTARIA", w: 62, align: "center" },
      { label: "PROC.\nINCORP.", w: 56, align: "center" },
      { label: "CUSTEIO (R$)", w: 61, align: "right" },
      { label: "CAPITAL (R$)", w: 61, align: "right" },
      { label: "DOSSIÊ", w: 34, align: "center" },
    ];

    doc.y = drawDespesasHeader(colsDesp, doc.y);

    if (despesasTri.length === 0) {
      const emptyH = 28;
      doc
        .rect(MARGIN_L, doc.y, PW, emptyH)
        .fillAndStroke(COR.ZEBRA, COR.BORDA_SUAVE);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(COR.TEXTO_SUAVE)
        .text(
          `Nenhuma despesa liquidada no ${tri}º Trimestre/${exercicio}. O saldo disponível integral permanece reprogramado para o período seguinte.`,
          MARGIN_L + 10,
          doc.y + 9.5,
          { width: PW - 20, align: "center", lineBreak: false }
        );
      doc.y += emptyH + 10;
    } else {
      let somaDespCustCents = 0;
      let somaDespCapCents = 0;

      despesasTri.forEach((d, idx) => {
        const osDocText = [d.ordem_servico_orcamentos, d.documento_fiscal]
          .filter(Boolean)
          .join("\n") || "—";
        const compraTxt = d.grupo_rateio_uid ? `${d.compra}\n(Rateio)` : `${d.compra || "—"}`;
        const fornecedorTxt = d.fornecedor || "—";
        const descTxt = d.descricao_geral || "—";
        const procTxt = d.processo_incorporacao || "—";

        const docs = Array.isArray(d.documentos) ? d.documentos : [];
        const flagsDocs = [
          docs.some((x) => x.tipo_doc === "OS_ORCAMENTOS") ? "OS" : null,
          docs.some((x) => x.tipo_doc === "NOTA_FISCAL") ? "NF" : null,
          docs.some((x) => x.tipo_doc === "COMPROVANTE") ? "CP" : null,
        ].filter(Boolean);
        const dossieLabel = flagsDocs.length === 3 ? "3/3 OK" : flagsDocs.length > 0 ? flagsDocs.join("·") : "0/3";

        const maxTextH = Math.max(
          measureText(compraTxt, "Helvetica-Bold", 6.5, colsDesp[0].w - 6),
          measureText(osDocText, "Helvetica", 6.2, colsDesp[2].w - 6),
          measureText(fornecedorTxt, "Helvetica-Bold", 6.4, colsDesp[3].w - 6),
          measureText(descTxt, "Helvetica", 6.4, colsDesp[5].w - 6),
          measureText(procTxt, "Helvetica", 6.1, colsDesp[7].w - 6)
        );
        const rowH = Math.max(18, Math.ceil(maxTextH) + 8);

        ensureSpace(rowH, { tri, repeatDespesasHeader: colsDesp });

        const yRow = doc.y;
        const bg = idx % 2 === 1 ? COR.ZEBRA : COR.BRANCO;
        doc.rect(MARGIN_L, yRow, PW, rowH).fillAndStroke(bg, COR.BORDA_SUAVE);

        let dx = MARGIN_L;
        // 1) Compra
        doc
          .font("Helvetica-Bold")
          .fontSize(6.5)
          .fillColor(COR.NAVY)
          .text(compraTxt, dx + 3, yRow + 4, {
            width: colsDesp[0].w - 6,
            align: "center",
          });
        dx += colsDesp[0].w;

        // 2) Data
        doc
          .font("Helvetica")
          .fontSize(6.4)
          .fillColor(COR.TEXTO_SEC)
          .text(fmtDataBR(d.data_pagamento), dx + 2, yRow + 5, {
            width: colsDesp[1].w - 4,
            align: "center",
            lineBreak: false,
          });
        dx += colsDesp[1].w;

        // 3) OS / NF
        doc
          .font("Helvetica")
          .fontSize(6.2)
          .fillColor(COR.TEXTO)
          .text(osDocText, dx + 3, yRow + 4, {
            width: colsDesp[2].w - 6,
            lineGap: 1.1,
          });
        dx += colsDesp[2].w;

        // 4) Fornecedor
        doc
          .font("Helvetica-Bold")
          .fontSize(6.4)
          .fillColor(COR.TEXTO)
          .text(fornecedorTxt, dx + 3, yRow + 4, {
            width: colsDesp[3].w - 6,
            lineGap: 1.1,
          });
        dx += colsDesp[3].w;

        // 5) CNPJ / CPF
        doc
          .font("Helvetica")
          .fontSize(6.1)
          .fillColor(COR.TEXTO_SEC)
          .text(d.cnpj_cpf || "—", dx + 2, yRow + 5, {
            width: colsDesp[4].w - 4,
            align: "center",
            lineBreak: false,
          });
        dx += colsDesp[4].w;

        // 6) Descrição
        doc
          .font("Helvetica")
          .fontSize(6.4)
          .fillColor(COR.TEXTO_SEC)
          .text(descTxt, dx + 3, yRow + 4, {
            width: colsDesp[5].w - 6,
            lineGap: 1.1,
          });
        dx += colsDesp[5].w;

        // 7) Fonte / Portaria
        doc
          .font("Helvetica-Bold")
          .fontSize(6.3)
          .fillColor(
            d.fonte_recurso === "EMENDA"
              ? COR.VIOLETA
              : d.fonte_recurso === "RENDIMENTO"
              ? COR.AMBAR
              : COR.AZUL_ACCENT
          )
          .text(d.fonte_codigo || d.fonte_recurso || "—", dx + 2, yRow + 5, {
            width: colsDesp[6].w - 4,
            align: "center",
            lineBreak: false,
          });
        dx += colsDesp[6].w;

        // 8) Proc Incorporação
        doc
          .font("Helvetica")
          .fontSize(6.1)
          .fillColor(COR.TEXTO_SEC)
          .text(procTxt, dx + 2, yRow + 4, {
            width: colsDesp[7].w - 4,
            align: "center",
          });
        dx += colsDesp[7].w;

        // 9) Custeio
        const vcCents = toCents(d.valor_custeio);
        const vkCents = toCents(d.valor_capital);
        somaDespCustCents += vcCents;
        somaDespCapCents += vkCents;

        doc
          .font(vcCents > 0 ? "Helvetica-Bold" : "Helvetica")
          .fontSize(6.3)
          .fillColor(vcCents > 0 ? COR.NAVY : COR.TEXTO_SUAVE)
          .text(fmtBRLCompact(d.valor_custeio), dx + 3, yRow + 5, {
            width: colsDesp[8].w - 6,
            align: "right",
            lineBreak: false,
          });
        dx += colsDesp[8].w;

        // 10) Capital
        doc
          .font(vkCents > 0 ? "Helvetica-Bold" : "Helvetica")
          .fontSize(6.3)
          .fillColor(vkCents > 0 ? COR.ESMERALDA_ESCURO : COR.TEXTO_SUAVE)
          .text(fmtBRLCompact(d.valor_capital), dx + 3, yRow + 5, {
            width: colsDesp[9].w - 6,
            align: "right",
            lineBreak: false,
          });
        dx += colsDesp[9].w;

        // 11) Dossiê
        doc
          .font("Helvetica-Bold")
          .fontSize(6)
          .fillColor(flagsDocs.length === 3 ? COR.ESMERALDA : COR.AMBAR)
          .text(dossieLabel, dx + 2, yRow + 5, {
            width: colsDesp[10].w - 4,
            align: "center",
            lineBreak: false,
          });

        doc.y = yRow + rowH;
      });

      // Linha de Totalização de Despesas
      ensureSpace(22, { tri, repeatDespesasHeader: colsDesp });
      const totY = doc.y;
      const totH = 20;
      const somaDespCust = centsToDecimal(somaDespCustCents);
      const somaDespCap = centsToDecimal(somaDespCapCents);
      const somaDespGeral = centsToDecimal(somaDespCustCents + somaDespCapCents);

      doc
        .rect(MARGIN_L, totY, PW, totH)
        .fillAndStroke(COR.HEADER_SUAVE, COR.BORDA);

      const xInicioTotais =
        MARGIN_L +
        colsDesp.slice(0, 8).reduce((acc, c) => acc + c.w, 0);

      doc
        .font("Helvetica-Bold")
        .fontSize(7.3)
        .fillColor(COR.NAVY)
        .text(
          `TOTAL DE DESPESAS EXECUTADAS NO ${tri}º TRIMESTRE/${exercicio} (Geral: ${fmtBRL(
            somaDespGeral
          )}):`,
          MARGIN_L + 8,
          totY + 6,
          { width: xInicioTotais - MARGIN_L - 14, align: "right", lineBreak: false }
        );
      doc
        .font("Helvetica-Bold")
        .fontSize(7.2)
        .fillColor(COR.AZUL_INST)
        .text(fmtBRL(somaDespCust), xInicioTotais + 3, totY + 6, {
          width: colsDesp[8].w - 6,
          align: "right",
          lineBreak: false,
        });
      doc
        .font("Helvetica-Bold")
        .fontSize(7.2)
        .fillColor(COR.ESMERALDA_ESCURO)
        .text(
          fmtBRL(somaDespCap),
          xInicioTotais + colsDesp[8].w + 3,
          totY + 6,
          { width: colsDesp[9].w - 6, align: "right", lineBreak: false }
        );
      doc.y = totY + totH + 12;
    }

    // ════════════════════════════════════════════════════════════════════════
    // 6. BLOCO 5 — SALDO REPROGRAMADO P/ PERÍODO SEGUINTE + ASSINATURAS + QR CODE (5d)
    // ════════════════════════════════════════════════════════════════════════
    ensureSpace(130, { tri });
    drawSectionHeading(
      `4. SALDO REPROGRAMADO PARA O ${balanco.labelDestinoReprogramado.toUpperCase()} & AUTENTICAÇÃO SEI-GDF`,
      COR.ESMERALDA
    );

    const repY = doc.y;
    const repBoxH = 38;
    const qrPayload = JSON.stringify({
      sistema: "EDUCA.MELHOR",
      modulo: "PDAF-SEI",
      escola: uex.escola_apelido || uex.escola_nome || uex.nome_uex,
      cnpj: uex.cnpj || "",
      exercicio,
      trimestre: tri,
      reprogramado_total: balanco.reprogramado.total_geral,
      sha256: hashAuth,
    });
    const qrBuffer = await QRCode.toBuffer(qrPayload, {
      type: "png",
      width: 96,
      margin: 1,
      color: { dark: COR.NAVY, light: COR.BRANCO },
    });

    const qrColW = 74;
    const repMainW = PW - qrColW - 10;

    doc
      .roundedRect(MARGIN_L, repY, repMainW, repBoxH, 5)
      .fillAndStroke(COR.ESMERALDA_CLARO, COR.ESMERALDA_BORDA);

    const blocosRep = [
      {
        titulo: "ORDINÁRIO REPROGRAMADO",
        tot: fmtBRL(balanco.reprogramado.ordinario.total),
        sub: `Cust: ${fmtBRL(balanco.reprogramado.ordinario.custeio)} | Cap: ${fmtBRL(
          balanco.reprogramado.ordinario.capital
        )}`,
        cor: COR.AZUL_INST,
      },
      {
        titulo: "EMENDAS REPROGRAMADAS",
        tot: fmtBRL(balanco.reprogramado.emenda.total),
        sub: `Cust: ${fmtBRL(balanco.reprogramado.emenda.custeio)} | Cap: ${fmtBRL(
          balanco.reprogramado.emenda.capital
        )}`,
        cor: COR.VIOLETA,
      },
      {
        titulo: "RENDIMENTOS REPROGRAMADOS",
        tot: fmtBRL(balanco.reprogramado.rendimento.total),
        sub: `Cust: ${fmtBRL(balanco.reprogramado.rendimento.custeio)} | Cap: ${fmtBRL(
          balanco.reprogramado.rendimento.capital
        )}`,
        cor: COR.AMBAR,
      },
      {
        titulo: `TOTAL P/ ${tri < 4 ? `${tri + 1}º TRI/${exercicio}` : `1º TRI/${exercicio + 1}`}`,
        tot: fmtBRL(balanco.reprogramado.total_geral),
        sub: `Cust: ${fmtBRL(balanco.reprogramado.total_custeio)} | Cap: ${fmtBRL(
          balanco.reprogramado.total_capital
        )}`,
        cor: COR.ESMERALDA_ESCURO,
      },
    ];
    const subColW = repMainW / 4;
    blocosRep.forEach((b, bIdx) => {
      const bx = MARGIN_L + bIdx * subColW;
      if (bIdx > 0) {
        doc
          .moveTo(bx, repY + 5)
          .lineTo(bx, repY + repBoxH - 5)
          .strokeColor(COR.ESMERALDA_BORDA)
          .lineWidth(0.7)
          .stroke();
      }
      doc
        .font("Helvetica-Bold")
        .fontSize(6.2)
        .fillColor(COR.TEXTO_SUAVE)
        .text(b.titulo, bx + 6, repY + 5, { width: subColW - 12, align: "center", lineBreak: false });
      doc
        .font("Helvetica-Bold")
        .fontSize(9.5)
        .fillColor(b.cor)
        .text(b.tot, bx + 6, repY + 14.5, { width: subColW - 12, align: "center", lineBreak: false });
      doc
        .font("Helvetica")
        .fontSize(6)
        .fillColor(COR.TEXTO_SEC)
        .text(b.sub, bx + 6, repY + 27, { width: subColW - 12, align: "center", lineBreak: false });
    });

    // Bloco Assinaturas + QR Code de Autenticidade
    const sigY = repY + repBoxH + 14;
    const sigSpanW = repMainW;
    const eachSigW = (sigSpanW - 36) / 2;

    doc
      .font("Helvetica")
      .fontSize(6.8)
      .fillColor(COR.TEXTO_SEC)
      .text(
        `Declaramos para fins de prestação de contas junto à ${
          uex.regional_nome || "Coordenação Regional de Ensino"
        } / SEEDF (Processo SEI) que os saldos reprogramados e lançamentos acima conferem fielmente com os extratos bancários e documentos comprobatórios arquivados nesta Unidade Executora.`,
        MARGIN_L,
        sigY - 4,
        { width: sigSpanW, lineGap: 1.2 }
      );

    const lineSigY = sigY + 34;
    doc
      .moveTo(MARGIN_L, lineSigY)
      .lineTo(MARGIN_L + eachSigW, lineSigY)
      .strokeColor(COR.TEXTO_SEC)
      .lineWidth(0.7)
      .stroke();
    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.NAVY)
      .text(
        uex.diretor_nome || "Presidência da UEx / Direção Escolar",
        MARGIN_L,
        lineSigY + 3,
        { width: eachSigW, align: "center", lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(6.3)
      .fillColor(COR.TEXTO_SUAVE)
      .text(
        `${uex.nome_uex || nomeEscolaCabecalho} • CNPJ ${uex.cnpj || "—"}`,
        MARGIN_L,
        lineSigY + 12.5,
        { width: eachSigW, align: "center", lineBreak: false }
      );

    const sig2X = MARGIN_L + eachSigW + 36;
    doc
      .moveTo(sig2X, lineSigY)
      .lineTo(sig2X + eachSigW, lineSigY)
      .strokeColor(COR.TEXTO_SEC)
      .lineWidth(0.7)
      .stroke();
    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(COR.NAVY)
      .text(
        `Conferência Técnica — UNIAG / ${
          uex.regional_apelido || uex.regional_nome || "CRE / SEEDF"
        }`,
        sig2X,
        lineSigY + 3,
        { width: eachSigW, align: "center", lineBreak: false }
      );
    doc
      .font("Helvetica")
      .fontSize(6.3)
      .fillColor(COR.TEXTO_SUAVE)
      .text(
        tData.prestacao?.analisado_por
          ? `Analisado por: ${tData.prestacao.analisado_por}`
          : "Aguardando despacho / autuação SEI",
        sig2X,
        lineSigY + 12.5,
        { width: eachSigW, align: "center", lineBreak: false }
      );

    // QR Code lateral direito
    const qrBoxX = MARGIN_L + repMainW + 10;
    const qrBoxH = 98;
    doc
      .roundedRect(qrBoxX, repY, qrColW, qrBoxH, 5)
      .fillAndStroke(COR.BRANCO, COR.BORDA);
    drawSafeImage(doc, qrBuffer, qrBoxX + 7, repY + 5, {
      width: 60,
      height: 60,
    });
    doc
      .font("Helvetica-Bold")
      .fontSize(5.5)
      .fillColor(COR.NAVY)
      .text("SELO DIGITAL", qrBoxX + 2, repY + 68, {
        width: qrColW - 4,
        align: "center",
        lineBreak: false,
      });
    doc
      .font("Helvetica-Bold")
      .fontSize(5.8)
      .fillColor(COR.ESMERALDA)
      .text(hashAuth, qrBoxX + 2, repY + 76.5, {
        width: qrColW - 4,
        align: "center",
        lineBreak: false,
      });
    doc
      .font("Helvetica")
      .fontSize(5)
      .fillColor(COR.TEXTO_SUAVE)
      .text("EDUCA.MELHOR", qrBoxX + 2, repY + 85.5, {
        width: qrColW - 4,
        align: "center",
        lineBreak: false,
      });

    doc.y = repY + qrBoxH + 6;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 7. NUMERAÇÃO GLOBAL DE PÁGINAS E RODAPÉ INSTITUCIONAL (SEM PÁGINAS EXTRAS)
  // ══════════════════════════════════════════════════════════════════════════
  const range = doc.bufferedPageRange();
  const totalPages = range.count;
  const geradoEm = `${new Date().toLocaleDateString("pt-BR")} às ${new Date().toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  })}`;

  for (let i = range.start; i < range.start + totalPages; i++) {
    doc.switchToPage(i);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    const meta = pageMeta[i] || currentFooterMeta;
    const lineY = PAGE_H - 25;
    const textY = PAGE_H - 20;

    doc
      .moveTo(MARGIN_L, lineY)
      .lineTo(MARGIN_L + PW, lineY)
      .strokeColor(COR.BORDA)
      .lineWidth(0.5)
      .stroke();

    doc
      .font("Helvetica")
      .fontSize(6.3)
      .fillColor(COR.RODAPE)
      .text(
        `EDUCA.MELHOR • Prestação de Contas PDAF / SEI-GDF • ${meta.labelTri} • Gerado em ${geradoEm}`,
        MARGIN_L,
        textY,
        { width: PW - 240, align: "left", lineBreak: false }
      );

    doc
      .font("Helvetica-Bold")
      .fontSize(6.3)
      .fillColor(COR.TEXTO_SUAVE)
      .text(
        `Hash SHA-256: ${meta.hash}   •   Página ${i - range.start + 1} de ${totalPages}`,
        MARGIN_L + PW - 240,
        textY,
        { width: 240, align: "right", lineBreak: false }
      );

    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  return pdfDonePromise;
}
