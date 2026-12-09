// services/pdafMergeService.js
// ============================================================================
// Mescla os vários arquivos de UM mesmo card do Dossiê PDAF (OS / NF / CP)
// em um único PDF para visualização (escola e UNIAG).
//  - PDF      -> páginas copiadas integralmente (ordem de envio)
//  - JPG/PNG  -> embutidos em página A4, centralizados e proporcionais
//  - Outras imagens (WEBP, HEIC, TIFF, GIF...) -> convertidas para PNG via sharp
//  - XML / formatos não visualizáveis / PDF corrompido -> página de aviso com o nome
// O arquivo original de cada anexo permanece intacto no armazenamento.
// ============================================================================

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import sharp from "sharp";

const A4 = [595.28, 841.89];
const MARGEM = 28;

function ehPdf(buf, mime) {
  return (
    String(mime || "").toLowerCase().includes("pdf") ||
    (buf && buf.length > 4 && buf.subarray(0, 5).toString("latin1") === "%PDF-")
  );
}

function ehJpeg(buf) {
  return buf && buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function ehPng(buf) {
  return (
    buf && buf.length > 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  );
}

// pdf-lib usa fontes WinAnsi: remove caracteres fora desse conjunto
function textoSeguro(s) {
  return String(s || "")
    .normalize("NFC")
    .replace(/[^\x20-\x7E\u00A0-\u00FF]/g, "?");
}

function adicionarPaginaAviso(pdf, fonte, fonteBold, titulo, nomeArquivo, detalhe) {
  const page = pdf.addPage(A4);
  const [w, h] = A4;
  page.drawRectangle({
    x: MARGEM, y: h / 2 - 90, width: w - MARGEM * 2, height: 180,
    color: rgb(1, 0.97, 0.9), borderColor: rgb(0.85, 0.6, 0.15), borderWidth: 1,
  });
  page.drawText(textoSeguro(titulo), {
    x: MARGEM + 20, y: h / 2 + 50, size: 14, font: fonteBold, color: rgb(0.55, 0.3, 0.02),
  });
  page.drawText(textoSeguro(`Arquivo: ${nomeArquivo}`).slice(0, 95), {
    x: MARGEM + 20, y: h / 2 + 18, size: 10, font: fonte, color: rgb(0.2, 0.2, 0.25),
  });
  page.drawText(textoSeguro(detalhe).slice(0, 110), {
    x: MARGEM + 20, y: h / 2 - 6, size: 9, font: fonte, color: rgb(0.35, 0.35, 0.4),
  });
  page.drawText(
    textoSeguro("O arquivo original permanece salvo no dossie e pode ser baixado individualmente."),
    { x: MARGEM + 20, y: h / 2 - 30, size: 9, font: fonte, color: rgb(0.35, 0.35, 0.4) }
  );
}

async function adicionarImagem(pdf, buf) {
  let img;
  if (ehJpeg(buf)) {
    img = await pdf.embedJpg(buf);
  } else if (ehPng(buf)) {
    img = await pdf.embedPng(buf);
  } else {
    const png = await sharp(buf, { failOn: "none" }).rotate().png().toBuffer();
    img = await pdf.embedPng(png);
  }
  const [w, h] = A4;
  const maxW = w - MARGEM * 2;
  const maxH = h - MARGEM * 2;
  const escala = Math.min(maxW / img.width, maxH / img.height, 1);
  const dw = img.width * escala;
  const dh = img.height * escala;
  const page = pdf.addPage(A4);
  page.drawImage(img, { x: (w - dw) / 2, y: (h - dh) / 2, width: dw, height: dh });
}

/**
 * @param {Array<{ nome_original: string, mime_type: string, buffer: Buffer }>} arquivos
 * @returns {Promise<{ buffer: Buffer, paginas: number, avisos: string[] }>}
 */
export async function mesclarArquivosDossiePdaf(arquivos = []) {
  const pdf = await PDFDocument.create();
  const fonte = await pdf.embedFont(StandardFonts.Helvetica);
  const fonteBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const avisos = [];

  for (const arq of arquivos) {
    const nome = arq?.nome_original || "arquivo";
    const buf = arq?.buffer;
    const mime = String(arq?.mime_type || "").toLowerCase();

    if (!buf || buf.length === 0) {
      avisos.push(nome);
      adicionarPaginaAviso(pdf, fonte, fonteBold, "Arquivo vazio ou indisponivel", nome, "Nao foi possivel ler o conteudo deste anexo.");
      continue;
    }

    try {
      if (ehPdf(buf, mime)) {
        const origem = await PDFDocument.load(buf, { ignoreEncryption: true });
        const paginas = await pdf.copyPages(origem, origem.getPageIndices());
        paginas.forEach((p) => pdf.addPage(p));
        continue;
      }
      if (mime.startsWith("image/") || ehJpeg(buf) || ehPng(buf)) {
        await adicionarImagem(pdf, buf);
        continue;
      }
      avisos.push(nome);
      adicionarPaginaAviso(
        pdf, fonte, fonteBold,
        mime.includes("xml") || /\.xml$/i.test(nome)
          ? "Arquivo XML (NF-e) - sem visualizacao grafica"
          : "Formato sem visualizacao grafica",
        nome,
        `Tipo: ${mime || "desconhecido"}.`
      );
    } catch (err) {
      avisos.push(nome);
      adicionarPaginaAviso(
        pdf, fonte, fonteBold,
        "Nao foi possivel incorporar este arquivo",
        nome,
        `Arquivo protegido ou corrompido (${String(err?.message || "erro").slice(0, 60)}).`
      );
    }
  }

  if (pdf.getPageCount() === 0) {
    adicionarPaginaAviso(pdf, fonte, fonteBold, "Nenhum arquivo para exibir", "-", "");
  }

  const bytes = await pdf.save();
  return { buffer: Buffer.from(bytes), paginas: pdf.getPageCount(), avisos };
}
