// services/pdafExtratoRendimentoExtractor.js
// ============================================================================
// EXTRATOR DETERMINÍSTICO DE EXTRATOS MENSAIS DE RENTABILIDADE (BRB / PDAF)
// - Interpreta o modelo padronizado de Extrato do Cartão BRB PDAF ("CARGA RENTABILIDADE")
//   e variações de extratos bancários/aplicação financeira (Rendimento / Rentabilidade).
// - Reconstrói linhas quebradas pelo pdf-parse (ex.: "15:32:\n59", textos em 2 linhas,
//   colunas coladas como "032916/01/2026 11:20:01CARGA RENTABILIDADER$ 3.649,07").
// - Identifica automaticamente o Exercício (ano), Mês (1..12) e Trimestre (1..4) de cada PDF,
//   ignorando compras no cartão ("-R$ ...", "CARTAO *...") e aportes de portaria
//   ("CARGA DE CRÉDITO GDF").
// ============================================================================

import crypto from "crypto";
import pdfParse from "pdf-parse/lib/pdf-parse.js";

const NOMES_MESES_PT = Object.freeze({
  1: "Janeiro",
  2: "Fevereiro",
  3: "Março",
  4: "Abril",
  5: "Maio",
  6: "Junho",
  7: "Julho",
  8: "Agosto",
  9: "Setembro",
  10: "Outubro",
  11: "Novembro",
  12: "Dezembro",
});

function removerAcentosUpper(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
}

function parseValorBrParaCentavos(valorRaw) {
  const s = String(valorRaw || "").trim();
  const negativo = /^-\s*/.test(s) || /\bD\s*$/i.test(s);
  const limpo = s
    .replace(/[+-]?\s*R\$\s*/gi, "")
    .replace(/[CD]\s*$/gi, "")
    .replace(/\s+/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  const n = Number(limpo);
  if (!Number.isFinite(n)) return 0;
  const cents = Math.round(Math.abs(n) * 100);
  return negativo ? -cents : cents;
}

function centavosParaDecimal(cents) {
  return Number((Number(cents || 0) / 100).toFixed(2));
}

function ehDescricaoRentabilidade(descricaoRaw) {
  const d = removerAcentosUpper(descricaoRaw)
    .replace(/\s+/g, " ")
    .trim();
  if (!d) return false;

  // Exclui explicitamente aportes de portaria GDF, compras em cartão, tarifas, impostos e estornos
  if (
    /\bCARGA\s+DE\s+CREDITO\s+GDF\b/.test(d) ||
    /\bCARTAO\s*\*/.test(d) ||
    /\b(?:ESTORNO|DEBITO|TARIFA|IOF|IRRF|SAQUE|COMPRA)\b/.test(d)
  ) {
    return false;
  }

  return (
    /\bCARGA\s+(?:DE\s+)?RENTABILIDADE\b/.test(d) ||
    /\bCREDITO\s+(?:DE\s+)?RENTABILIDADE\b/.test(d) ||
    /\bRENTABILIDADE\b/.test(d) ||
    /\bRENDIMENTOS?\s+(?:DE\s+)?(?:APLIC|POUPANCA|FUNDO|CDB|CONTA|LIQUIDO|BRUTO)\b/.test(d) ||
    /\bREMUNERACAO\s+(?:DE\s+)?APLIC/.test(d) ||
    /^RENDIMENTOS?$/.test(d)
  );
}

function validarDataBr(ddStr, mmStr, yyyyStr) {
  const dia = Number(ddStr);
  const mes = Number(mmStr);
  const ano = Number(yyyyStr);
  if (
    !Number.isInteger(dia) ||
    !Number.isInteger(mes) ||
    !Number.isInteger(ano) ||
    ano < 2020 ||
    ano > 2100 ||
    mes < 1 ||
    mes > 12 ||
    dia < 1 ||
    dia > 31
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(ano, mes - 1, dia));
  if (
    dt.getUTCFullYear() !== ano ||
    dt.getUTCMonth() !== mes - 1 ||
    dt.getUTCDate() !== dia
  ) {
    return null;
  }
  return {
    dia,
    mes,
    ano,
    trimestre: Math.ceil(mes / 3),
    dataIso: `${String(ano)}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`,
  };
}

/**
 * Extrai as transações e apura a rentabilidade mensal de um PDF de extrato BRB PDAF.
 * Suporta 1 mês por arquivo (padrão) ou múltiplos meses caso o usuário exporte um PDF trimestral.
 */
export async function extrairRendimentoExtratoPdfBuffer(
  pdfBuffer,
  nomeArquivo = "extrato.pdf"
) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 20) {
    return {
      ok: false,
      code: "ARQUIVO_VAZIO",
      message: `O arquivo "${nomeArquivo}" está vazio ou corrompido.`,
    };
  }

  const sha256 = crypto.createHash("sha256").update(pdfBuffer).digest("hex");

  let parsed;
  try {
    parsed = await pdfParse(pdfBuffer);
  } catch {
    return {
      ok: false,
      code: "PDF_INVALIDO",
      message: `Não foi possível ler o PDF "${nomeArquivo}". Verifique se é um arquivo PDF válido.`,
    };
  }

  const textoBruto = String(parsed?.text || "");
  if (!textoBruto.trim()) {
    return {
      ok: false,
      code: "PDF_SEM_CAMADA_TEXTO",
      message: `O arquivo "${nomeArquivo}" é uma imagem escaneada sem camada de texto digital. Exporte o PDF original diretamente do portal BRB PDAF.`,
    };
  }

  // Normalização para o layout padrão do Portal BRB PDAF:
  // Une quebras de linha no meio de horários ("15:32:\n59" -> "15:32:59") e descrições longas
  const textoLinear = textoBruto
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .replace(/(\d{2}\/\d{2}\/\d{4})\s*(\d{2}:\d{2}:)\s*(\d{2})/g, "$1 $2$3")
    .trim();

  const transacoes = [];

  // Padrão Primário: Extrato Cartão BRB PDAF -> [4 dígitos cartão opcional][DD/MM/YYYY] [HH:MM:SS] [Descrição] [[-]R$ X.XXX,XX]
  const rePadraoBrbCartao =
    /(?:(\d{4})\s*)?(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}:\d{2}:\d{2})\s*([\s\S]*?)\s*([+-]?\s*R\$\s*[\d.]+,\d{2})/gi;

  for (const m of textoLinear.matchAll(rePadraoBrbCartao)) {
    const cartao = m[1] ? String(m[1]).trim() : null;
    const dt = validarDataBr(m[2], m[3], m[4]);
    if (!dt) continue;
    const hora = String(m[5] || "").trim();
    const descricao = String(m[6] || "")
      .replace(/^Número do cartão\s*Data da transação\s*Descrição\s*Valor\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    const valorCents = parseValorBrParaCentavos(m[7]);
    const ehRent = valorCents > 0 && ehDescricaoRentabilidade(descricao);

    transacoes.push({
      cartao,
      ...dt,
      hora,
      descricao,
      valorCents,
      valor: centavosParaDecimal(valorCents),
      ehRentabilidade: ehRent,
    });
  }

  // Padrão Secundário (Fallback): Extratos bancários / fundos de aplicação sem coluna HH:MM:SS
  if (transacoes.length === 0) {
    const linhas = textoBruto
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const reLinhaBancaria =
      /(\d{2})\/(\d{2})\/(\d{4})\s+(.+?)\s+([+-]?\s*(?:R\$\s*)?[\d.]+,\d{2}\s*[CD]?)$/i;

    for (const ln of linhas) {
      const m = ln.match(reLinhaBancaria);
      if (!m) continue;
      const dt = validarDataBr(m[1], m[2], m[3]);
      if (!dt) continue;
      const descricao = String(m[4] || "").trim();
      const valorCents = parseValorBrParaCentavos(m[5]);
      const ehRent = valorCents > 0 && ehDescricaoRentabilidade(descricao);
      transacoes.push({
        cartao: null,
        ...dt,
        hora: null,
        descricao,
        valorCents,
        valor: centavosParaDecimal(valorCents),
        ehRentabilidade: ehRent,
      });
    }
  }

  if (transacoes.length === 0) {
    return {
      ok: false,
      code: "EXTRATO_SEM_TRANSACOES",
      message: `Não foi possível identificar lançamentos com data e valor em "${nomeArquivo}". Envie o Extrato oficial em PDF do BRB PDAF.`,
    };
  }

  // Agrupa as transações por competência mensal (ano + mês)
  const porCompetencia = new Map();
  for (const tx of transacoes) {
    const chave = `${tx.ano}_${String(tx.mes).padStart(2, "0")}`;
    if (!porCompetencia.has(chave)) {
      porCompetencia.set(chave, {
        ano: tx.ano,
        mes: tx.mes,
        trimestre: tx.trimestre,
        mes_nome: NOMES_MESES_PT[tx.mes] || `Mês ${tx.mes}`,
        label: `${String(tx.mes).padStart(2, "0")}/${tx.ano}`,
        totalTransacoesMes: 0,
        valorCents: 0,
        lancamentosRentabilidade: [],
      });
    }
    const bucket = porCompetencia.get(chave);
    bucket.totalTransacoesMes += 1;
    if (tx.ehRentabilidade) {
      bucket.valorCents += tx.valorCents;
      bucket.lancamentosRentabilidade.push({
        cartao: tx.cartao,
        data_iso: tx.dataIso,
        hora: tx.hora,
        descricao: tx.descricao,
        valor: tx.valor,
      });
    }
  }

  // Se o PDF tem múltiplos meses mas apenas 1 mês possui CARGA RENTABILIDADE
  // (ou se cada mês tem suas próprias transações), ordena cronologicamente
  const todosMeses = Array.from(porCompetencia.values())
    .sort((a, b) => a.ano - b.ano || a.mes - b.mes)
    .map((b) => ({
      ano: b.ano,
      mes: b.mes,
      trimestre: b.trimestre,
      mes_nome: b.mes_nome,
      label: b.label,
      valorCents: b.valorCents,
      valor: centavosParaDecimal(b.valorCents),
      qtdLancamentosRentabilidade: b.lancamentosRentabilidade.length,
      dataCreditoIso:
        b.lancamentosRentabilidade.length > 0
          ? b.lancamentosRentabilidade[b.lancamentosRentabilidade.length - 1].data_iso
          : null,
      lancamentosRentabilidade: b.lancamentosRentabilidade,
      totalTransacoesMes: b.totalTransacoesMes,
    }));

  // Se um extrato mensal trouxe 1 dia residual do mês anterior/seguinte sem rentabilidade,
  // prioriza o(s) mês(es) que efetivamente têm rentabilidade (ou o mês majoritário se valor=0)
  const mesesComRentabilidade = todosMeses.filter((m) => m.qtdLancamentosRentabilidade > 0);
  let mesesEfetivos = mesesComRentabilidade;
  if (mesesEfetivos.length === 0) {
    const mesDominante = [...todosMeses].sort(
      (a, b) => b.totalTransacoesMes - a.totalTransacoesMes
    )[0];
    mesesEfetivos = mesDominante ? [mesDominante] : [];
  }

  return {
    ok: true,
    sha256,
    paginas: Number(parsed?.numpages || 1),
    total_transacoes_lidas: transacoes.length,
    meses: mesesEfetivos,
  };
}
