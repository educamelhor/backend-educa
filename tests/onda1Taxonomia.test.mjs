// tests/onda1Taxonomia.test.mjs
// ============================================================================
// Suíte Automatizada de Regressão — Taxonomia Canônica BNCC / Onda 1 (2027)
// Protege `CATALOGO_CANONICO_BNCC` e a ordem de precedência/desambiguação de
// `inferirCodigoCanonicoDisciplina` em `services/onda1Fundacao2027Service.js`.
// Execução: node --test tests/onda1Taxonomia.test.mjs
// ============================================================================

import test, { describe, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../db.js";
import {
  CATALOGO_CANONICO_BNCC,
  inferirCodigoCanonicoDisciplina,
} from "../services/onda1Fundacao2027Service.js";

after(async () => {
  if (pool && typeof pool.end === "function") {
    await pool.end().catch(() => {});
  }
});

describe("CATALOGO_CANONICO_BNCC — Integridade Estrutural e Cobertura Nacional", () => {
  test("não possui códigos canônicos duplicados nem entradas malformadas", () => {
    assert.ok(Array.isArray(CATALOGO_CANONICO_BNCC), "CATALOGO_CANONICO_BNCC deve ser um array");
    assert.ok(CATALOGO_CANONICO_BNCC.length >= 21, "Catálogo deve conter todas as entradas oficiais e diversificadas");

    const vistos = new Set();
    for (const item of CATALOGO_CANONICO_BNCC) {
      assert.equal(typeof item.codigo, "string", "codigo deve ser string");
      assert.ok(item.codigo.trim().length > 0, "codigo não pode ser vazio");
      assert.equal(item.codigo, item.codigo.trim().toUpperCase(), `codigo '${item.codigo}' deve ser UPPERCASE canônico`);
      assert.equal(typeof item.area, "string", `area ausente em ${item.codigo}`);
      assert.ok(item.area.trim().length > 0, `area vazia em ${item.codigo}`);
      assert.equal(typeof item.label, "string", `label ausente em ${item.codigo}`);
      assert.ok(item.label.trim().length > 0, `label vazio em ${item.codigo}`);
      assert.equal(typeof item.rotulo, "string", `rotulo ausente em ${item.codigo}`);
      assert.ok(item.rotulo.trim().length > 0, `rotulo vazio em ${item.codigo}`);

      assert.equal(
        vistos.has(item.codigo),
        false,
        `Código canônico duplicado detectado em CATALOGO_CANONICO_BNCC: ${item.codigo}`
      );
      vistos.add(item.codigo);
    }
  });

  test("contém obrigatoriamente as 13 disciplinas oficiais BNCC + componentes 2026/2027 e autonomia escolar", () => {
    const codigosPresentes = new Set(CATALOGO_CANONICO_BNCC.map((c) => c.codigo));

    const trezeDisciplinasOficiaisBncc = [
      "LGG_LP",
      "LGG_ING",
      "LGG_ART",
      "LGG_EDF",
      "MAT_MAT",
      "CNT_CIE",
      "CNT_BIO",
      "CNT_FIS",
      "CNT_QUI",
      "CHS_HIS",
      "CHS_GEO",
      "CHS_FIL",
      "CHS_SOC",
    ];

    const componentesObrigatoriosOnda1 = [
      "COMP_DIGITAL",
      "CHS_CIDADANIA",
      "PD_LEITURA",
      "PD_MATEMATICA",
      "PD_INTEGRADOR",
      "PV_VIDA",
      "IFA_ITINERARIO",
      "ELETIVA_CUSTOM",
      "MAT_GEOM",
      "ER_REL",
      "PD_I",
      "PD_II",
      "PD_III",
    ];

    for (const cod of [...trezeDisciplinasOficiaisBncc, ...componentesObrigatoriosOnda1]) {
      assert.equal(
        codigosPresentes.has(cod),
        true,
        `Código obrigatório '${cod}' ausente em CATALOGO_CANONICO_BNCC`
      );
    }
  });
});

describe("inferirCodigoCanonicoDisciplina — Desambiguação e Precedência de Fronteira", () => {
  test("desambigua Educação Física (LGG_EDF) vs Física (CNT_FIS) vs Química (CNT_QUI) vs compostos", () => {
    const casos = [
      { entrada: { nome: "Educação Física" }, esperado: "LGG_EDF" },
      { entrada: { nome: "EDUCAÇÃO FÍSICA" }, esperado: "LGG_EDF" },
      { entrada: { nome: "Ed. Física" }, esperado: "LGG_EDF" },
      { entrada: { nome: "Educ. Fisica" }, esperado: "LGG_EDF" },
      { entrada: { nome: "Física" }, esperado: "CNT_FIS" },
      { entrada: { nome: "FIS" }, esperado: "CNT_FIS" },
      { entrada: { nome: "Química" }, esperado: "CNT_QUI" },
      { entrada: { nome: "QUI" }, esperado: "CNT_QUI" },
      // Compostos interdisciplinares não podem sequestrar Física ou Química puras
      { entrada: { nome: "Bioquímica" }, esperado: "ELETIVA_CUSTOM" },
      { entrada: { nome: "BIOQUIMICA" }, esperado: "ELETIVA_CUSTOM" },
      { entrada: { nome: "Físico-Química" }, esperado: "ELETIVA_CUSTOM" },
    ];

    for (const { entrada, esperado } of casos) {
      assert.equal(
        inferirCodigoCanonicoDisciplina(entrada),
        esperado,
        `Falha ao classificar ${JSON.stringify(entrada)}`
      );
    }
  });

  test("desambigua Ciências (CNT_CIE) vs Computação / Educação Digital e Midiática (COMP_DIGITAL)", () => {
    const casos = [
      { entrada: { nome: "Ciências" }, esperado: "CNT_CIE" },
      { entrada: { nome: "Ciências da Natureza" }, esperado: "CNT_CIE" },
      { entrada: { nome: "CN" }, esperado: "CNT_CIE" },
      { entrada: { nome: "Computação" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Ciência da Computação" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Ciências da Computação" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Pensamento Computacional" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Educação Digital e Midiática" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Educação Digital" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Cultura Digital" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Letramento Digital" }, esperado: "COMP_DIGITAL" },
      { entrada: { nome: "Educação Midiática" }, esperado: "COMP_DIGITAL" },
    ];

    for (const { entrada, esperado } of casos) {
      assert.equal(
        inferirCodigoCanonicoDisciplina(entrada),
        esperado,
        `Falha ao classificar ${JSON.stringify(entrada)}`
      );
    }
  });

  test("classifica Cidadania/Educação Política (CHS_CIDADANIA) sem sequestrar História ou Geografia", () => {
    const casos = [
      { entrada: { nome: "Educação Política" }, esperado: "CHS_CIDADANIA" },
      { entrada: { nome: "Direitos da Cidadania" }, esperado: "CHS_CIDADANIA" },
      { entrada: { nome: "Direitos Humanos" }, esperado: "CHS_CIDADANIA" },
      { entrada: { nome: "Cidadania" }, esperado: "CHS_CIDADANIA" },
      { entrada: { nome: "Ética e Cidadania" }, esperado: "CHS_CIDADANIA" },
      // Disciplinas base com sufixo transversal jamais podem ser sequestradas por CHS_CIDADANIA
      { entrada: { nome: "História e Cidadania" }, esperado: "CHS_HIS" },
      { entrada: { nome: "Geografia e Cidadania" }, esperado: "CHS_GEO" },
      { entrada: { nome: "Sociologia e Cidadania" }, esperado: "CHS_SOC" },
      { entrada: { nome: "Filosofia e Cidadania" }, esperado: "CHS_FIL" },
      // História da Arte não pode colidir nem com História pura nem com Artes pura se protegida
      { entrada: { nome: "História" }, esperado: "CHS_HIS" },
      { entrada: { nome: "Geografia" }, esperado: "CHS_GEO" },
    ];

    for (const { entrada, esperado } of casos) {
      assert.equal(
        inferirCodigoCanonicoDisciplina(entrada),
        esperado,
        `Falha ao classificar ${JSON.stringify(entrada)}`
      );
    }
  });

  test("prioriza Parte Diversificada específica (PD_LEITURA, PD_MATEMATICA, PD_INTEGRADOR) antes de LGG_LP e MAT_MAT", () => {
    const casos = [
      { entrada: { nome: "Práticas de Leitura e Escrita" }, esperado: "PD_LEITURA" },
      { entrada: { nome: "Leitura e Escrita" }, esperado: "PD_LEITURA" },
      { entrada: { nome: "Oficina de Língua Portuguesa" }, esperado: "PD_LEITURA" },
      { entrada: { nome: "Oficina de Português" }, esperado: "PD_LEITURA" },
      { entrada: { nome: "Práticas de Língua Portuguesa" }, esperado: "PD_LEITURA" },
      { entrada: { nome: "Língua Portuguesa" }, esperado: "LGG_LP" },
      { entrada: { nome: "LP" }, esperado: "LGG_LP" },
      { entrada: { nome: "Práticas de Matemática" }, esperado: "PD_MATEMATICA" },
      { entrada: { nome: "Prática de Matemática" }, esperado: "PD_MATEMATICA" },
      { entrada: { nome: "Oficina de Matemática" }, esperado: "PD_MATEMATICA" },
      { entrada: { nome: "Matemática" }, esperado: "MAT_MAT" },
      { entrada: { nome: "MAT" }, esperado: "MAT_MAT" },
      { entrada: { nome: "Projeto Integrador" }, esperado: "PD_INTEGRADOR" },
      { entrada: { nome: "Projetos Integradores", tipo: "PROJETO" }, esperado: "PD_INTEGRADOR" },
    ];

    for (const { entrada, esperado } of casos) {
      assert.equal(
        inferirCodigoCanonicoDisciplina(entrada),
        esperado,
        `Falha ao classificar ${JSON.stringify(entrada)}`
      );
    }
  });

  test("classifica Projeto de Vida (PV_VIDA), Itinerários (IFA_ITINERARIO) e Geometria (MAT_GEOM)", () => {
    const casos = [
      { entrada: { nome: "Projeto de Vida" }, esperado: "PV_VIDA" },
      { entrada: { nome: "Projeto de Vida", tipo: "PROJETO" }, esperado: "PV_VIDA" },
      { entrada: { nome: "PV" }, esperado: "PV_VIDA" },
      { entrada: { nome: "IFA - Física Aplicada", tipo: "IFA" }, esperado: "IFA_ITINERARIO" },
      { entrada: { nome: "IFA - Física Aplicada", tipo: "REGULAR" }, esperado: "IFA_ITINERARIO" },
      { entrada: { nome: "PCA - Ciências Humanas" }, esperado: "IFA_ITINERARIO" },
      { entrada: { nome: "Aprofundamento em Química", tipo: "IFA" }, esperado: "IFA_ITINERARIO" },
      { entrada: { nome: "Geometria" }, esperado: "MAT_GEOM" },
      { entrada: { nome: "Desenho Geométrico" }, esperado: "MAT_GEOM" },
      // Geometria no nome local prevalece mesmo quando nome_oficial aponta para Matemática
      { entrada: { nome: "Geometria", nome_oficial: "Matemática" }, esperado: "MAT_GEOM" },
    ];

    for (const { entrada, esperado } of casos) {
      assert.equal(
        inferirCodigoCanonicoDisciplina(entrada),
        esperado,
        `Falha ao classificar ${JSON.stringify(entrada)}`
      );
    }
  });

  test("classifica Eletivas (ELETIVA_CUSTOM vs precedência BNCC Computação) e Parte Diversificada I/II/III", () => {
    // Eletiva genérica (sem radical BNCC Computação/PD específico) -> ELETIVA_CUSTOM
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Eletiva de Robótica", tipo: "ELETIVA" }),
      "ELETIVA_CUSTOM"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Teatro e Expressão Corporal", tipo: "ELETIVA" }),
      "ELETIVA_CUSTOM"
    );

    // Comportamento real documentado no serviço (bloco 1.5 antes de tipo === 'ELETIVA'):
    // se o nome contiver explicitamente o eixo BNCC "Computação", COMP_DIGITAL prevalece sobre tipo ELETIVA,
    // exceto quando codigo_canonico explícito ELETIVA_CUSTOM é informado.
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Eletiva de Computação", tipo: "ELETIVA" }),
      "COMP_DIGITAL"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({
        nome: "Eletiva de Computação",
        tipo: "ELETIVA",
        codigo_canonico: "ELETIVA_CUSTOM",
      }),
      "ELETIVA_CUSTOM"
    );

    // Parte Diversificada I, II e III
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Parte Diversificada I", tipo: "PARTE_DIVERSIFICADA" }),
      "PD_I"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Parte Diversificada II", tipo: "PARTE_DIVERSIFICADA" }),
      "PD_II"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "Parte Diversificada III", tipo: "PARTE_DIVERSIFICADA" }),
      "PD_III"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "PD 2", tipo: "PARTE_DIVERSIFICADA" }),
      "PD_II"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({ nome: "PD 3", tipo: "PARTE_DIVERSIFICADA" }),
      "PD_III"
    );
  });

  test("codigo_canonico explícito válido sempre prevalece sobre o nome; código inválido faz fallback para inferência", () => {
    assert.equal(
      inferirCodigoCanonicoDisciplina({
        nome: "Física",
        tipo: "REGULAR",
        codigo_canonico: "LGG_EDF",
      }),
      "LGG_EDF"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({
        nome: "Disciplina Local Customizada",
        codigo_canonico: "  chs_his  ",
      }),
      "CHS_HIS"
    );
    assert.equal(
      inferirCodigoCanonicoDisciplina({
        nome: "Física",
        codigo_canonico: "CODIGO_INEXISTENTE_999",
      }),
      "CNT_FIS"
    );
  });
});
