// utils/curriculoOficialSeedService.js
// ============================================================================
// EDUCA.MELHOR — Serviço Idempotente de Seed do Catálogo Curricular v3.0
// Usado tanto pelo script CLI (`scripts/seed_curriculo_oficial_v3.js`) quanto
// pela verificação idempotente no boot do backend (`db.js`, com GET_LOCK).
// ============================================================================

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  VERSAO_CATALOGO_OFICIAL,
  construirMapaAliasesOficiais,
  garantirSchemaCurriculoOficial,
  resolverCurriculoSlugOficialPorNome,
} from "./curriculoOficialHelper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MASTER_CATALOGO_PATH =
  "c:\\projetos\\educa-material-didatico\\_planejamento-mestre\\catalogo_conteudos_v3.json";
const BUNDLED_CATALOGO_PATH = path.resolve(
  __dirname,
  "../data/catalogo_conteudos_v3.json"
);

export const EXPECTED_COUNTS_V3 = {
  disciplinas: 13,
  capitulos: 549,
  topicos: 1113,
  subtopicos: 1521,
  topicos_total: 2634,
  bncc: 1115,
};

export function resolverCaminhoCatalogoV3(customPath = null) {
  const candidates = [
    customPath,
    process.env.CATALOGO_V3_PATH,
    MASTER_CATALOGO_PATH,
    BUNDLED_CATALOGO_PATH,
  ].filter(Boolean);

  for (const p of candidates) {
    const resolved = path.resolve(p);
    if (fs.existsSync(resolved)) return resolved;
  }
  return null;
}

export async function consultarContagensCurriculoV3(db, versao = VERSAO_CATALOGO_OFICIAL) {
  const [[cDisc]] = await db.query(
    `SELECT COUNT(*) AS n FROM curriculo_oficial_disciplinas WHERE versao_catalogo = ?`,
    [versao]
  );
  const [[cCap]] = await db.query(
    `SELECT COUNT(*) AS n FROM curriculo_oficial_capitulos WHERE versao_catalogo = ?`,
    [versao]
  );
  const [[cTop]] = await db.query(
    `SELECT
       COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN nivel = 'TOPICO' THEN 1 ELSE 0 END), 0) AS topicos,
       COALESCE(SUM(CASE WHEN nivel = 'SUBTOPICO' THEN 1 ELSE 0 END), 0) AS subtopicos
     FROM curriculo_oficial_topicos
     WHERE versao_catalogo = ?`,
    [versao]
  );
  const [[cBncc]] = await db.query(
    `SELECT COUNT(*) AS n FROM curriculo_oficial_bncc WHERE versao_catalogo = ?`,
    [versao]
  );

  return {
    disciplinas: Number(cDisc?.n || 0),
    capitulos: Number(cCap?.n || 0),
    topicos: Number(cTop?.topicos || 0),
    subtopicos: Number(cTop?.subtopicos || 0),
    topicos_total: Number(cTop?.total || 0),
    bncc: Number(cBncc?.n || 0),
  };
}

export function contagensBatemV3(counts) {
  return (
    counts.disciplinas === EXPECTED_COUNTS_V3.disciplinas &&
    counts.capitulos === EXPECTED_COUNTS_V3.capitulos &&
    counts.topicos === EXPECTED_COUNTS_V3.topicos &&
    counts.subtopicos === EXPECTED_COUNTS_V3.subtopicos &&
    counts.topicos_total === EXPECTED_COUNTS_V3.topicos_total &&
    counts.bncc === EXPECTED_COUNTS_V3.bncc
  );
}

/**
 * Executa o seed transacional idempotente do Catálogo Curricular v3.0
 * e faz o backfill canônico exato de `disciplinas.curriculo_slug_oficial`.
 *
 * @param {import('mysql2/promise').Pool} pool
 * @param {{ force?: boolean, catalogoPath?: string, logger?: Console }} opts
 */
export async function executarSeedCurriculoOficialV3(pool, opts = {}) {
  const { force = false, catalogoPath = null, logger = console } = opts;

  await garantirSchemaCurriculoOficial(pool);

  // Se não for forçado (ex.: boot do servidor), checa se já está 100% populado
  if (!force) {
    try {
      const atuais = await consultarContagensCurriculoV3(pool, VERSAO_CATALOGO_OFICIAL);
      if (contagensBatemV3(atuais)) {
        // Ainda garante backfill de novas disciplinas criadas recentemente
        await backfillDisciplinasSlugOficial(pool, null, logger);
        return { skipped: true, contagens: atuais };
      }
    } catch {
      // prossegue para o seed
    }
  }

  const absPath = resolverCaminhoCatalogoV3(catalogoPath);
  if (!absPath) {
    throw new Error("catalogo_conteudos_v3.json não encontrado no host nem em data/.");
  }

  const catalogo = JSON.parse(fs.readFileSync(absPath, "utf8"));
  const versao = String(catalogo.versao_catalogo || VERSAO_CATALOGO_OFICIAL);
  const disciplinas = Array.isArray(catalogo.disciplinas) ? catalogo.disciplinas : [];
  const capitulos = Array.isArray(catalogo.capitulos) ? catalogo.capitulos : [];
  const bnccList = Array.isArray(catalogo.bncc) ? catalogo.bncc : [];

  const conn = await pool.getConnection();
  let lockAdquirido = false;

  try {
    // Lock distribuído no MySQL para evitar corrida entre réplicas na subida
    const [[lockRow]] = await conn.query(
      `SELECT GET_LOCK('educa_seed_curriculo_oficial_v3', 15) AS locked`
    );
    lockAdquirido = Number(lockRow?.locked) === 1;
    if (!lockAdquirido) {
      logger.warn("[SEED_V3] Outra instância já está executando o seed; pulando.");
      return { skipped: true, reason: "lock_busy" };
    }

    // Re-checa após adquirir lock (double-checked locking)
    if (!force) {
      const atuais = await consultarContagensCurriculoV3(conn, versao);
      if (contagensBatemV3(atuais)) {
        await backfillDisciplinasSlugOficial(conn, disciplinas, logger);
        return { skipped: true, contagens: atuais };
      }
    }

    logger.log(`[SEED_V3] Iniciando seed transacional a partir de: ${absPath}`);
    await conn.beginTransaction();

    // 1) Disciplinas (13)
    for (let i = 0; i < disciplinas.length; i++) {
      const d = disciplinas[i];
      await conn.query(
        `INSERT INTO curriculo_oficial_disciplinas (
           slug, nome, area, cor_hex, icone_svg,
           series_json, aliases_canonicos_json,
           volumes_total, capitulos_total, bncc_total,
           ordem, versao_catalogo
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           nome = VALUES(nome),
           area = VALUES(area),
           cor_hex = VALUES(cor_hex),
           icone_svg = VALUES(icone_svg),
           series_json = VALUES(series_json),
           aliases_canonicos_json = VALUES(aliases_canonicos_json),
           volumes_total = VALUES(volumes_total),
           capitulos_total = VALUES(capitulos_total),
           bncc_total = VALUES(bncc_total),
           ordem = VALUES(ordem),
           versao_catalogo = VALUES(versao_catalogo)`,
        [
          d.slug,
          d.nome,
          d.area,
          d.cor_hex,
          d.icone_svg,
          JSON.stringify(d.series || []),
          JSON.stringify(d.aliases_canonicos || []),
          Number(d.volumes_total) || 0,
          Number(d.capitulos_total) || 0,
          Number(d.bncc_total) || 0,
          i + 1,
          versao,
        ]
      );
    }

    // 2) Capítulos (549) em lotes de 100
    const CAP_BATCH = 100;
    for (let i = 0; i < capitulos.length; i += CAP_BATCH) {
      const slice = capitulos.slice(i, i + CAP_BATCH);
      const values = slice.map((c) => {
        const mobileItem = c.mobile_item || {
          texto: `Capítulo ${String(c.capitulo_numero || "").padStart(2, "0")} — ${c.titulo}`,
          subitens: [],
        };
        return [
          c.id_canonico,
          c.disciplina_slug,
          c.disciplina_nome,
          c.etapa,
          c.serie_codigo,
          c.serie_label,
          Number(c.serie_ordem) || 0,
          Number(c.bimestre) || 1,
          c.volume_titulo || "",
          Number(c.capitulo_numero) || 1,
          c.titulo || "",
          JSON.stringify(c.codigos_bncc || []),
          JSON.stringify(c.descritores_saeb_enem || []),
          c.transversalidade_afro ? 1 : 0,
          c.transversalidade_indigena ? 1 : 0,
          Number(c.ordem) || 0,
          JSON.stringify(mobileItem),
          versao,
        ];
      });

      await conn.query(
        `INSERT INTO curriculo_oficial_capitulos (
           id_canonico, disciplina_slug, disciplina_nome,
           etapa, serie_codigo, serie_label, serie_ordem,
           bimestre, volume_titulo, capitulo_numero, titulo,
           codigos_bncc_json, descritores_saeb_enem_json,
           transversalidade_afro, transversalidade_indigena,
           ordem, mobile_item_json, versao_catalogo
         ) VALUES ?
         ON DUPLICATE KEY UPDATE
           disciplina_slug = VALUES(disciplina_slug),
           disciplina_nome = VALUES(disciplina_nome),
           etapa = VALUES(etapa),
           serie_codigo = VALUES(serie_codigo),
           serie_label = VALUES(serie_label),
           serie_ordem = VALUES(serie_ordem),
           bimestre = VALUES(bimestre),
           volume_titulo = VALUES(volume_titulo),
           capitulo_numero = VALUES(capitulo_numero),
           titulo = VALUES(titulo),
           codigos_bncc_json = VALUES(codigos_bncc_json),
           descritores_saeb_enem_json = VALUES(descritores_saeb_enem_json),
           transversalidade_afro = VALUES(transversalidade_afro),
           transversalidade_indigena = VALUES(transversalidade_indigena),
           ordem = VALUES(ordem),
           mobile_item_json = VALUES(mobile_item_json),
           versao_catalogo = VALUES(versao_catalogo)`,
        [values]
      );
    }

    // Mapeia id_canonico -> id em 1 única consulta (super rápido!)
    const [capIdRows] = await conn.query(
      `SELECT id, id_canonico FROM curriculo_oficial_capitulos WHERE versao_catalogo = ?`,
      [versao]
    );
    const capIdByCanonico = new Map(capIdRows.map((r) => [r.id_canonico, Number(r.id)]));

    // 3) Tópicos & Subtópicos (2.634) — limpa versão atual e insere em lotes de 300
    await conn.query(
      `DELETE FROM curriculo_oficial_topicos WHERE versao_catalogo = ?`,
      [versao]
    );

    const todasLinhasTopicos = [];
    for (const c of capitulos) {
      const capituloId = capIdByCanonico.get(c.id_canonico);
      if (!capituloId) continue;

      let ordemLinear = 0;
      for (const topico of c.topicos || []) {
        ordemLinear += 1;
        const tAfro = Boolean(
          topico.transversalidade_afro ||
            (topico.subtopicos || []).some((st) => st.transversalidade_afro)
        );
        const tIndigena = Boolean(
          topico.transversalidade_indigena ||
            (topico.subtopicos || []).some((st) => st.transversalidade_indigena)
        );
        todasLinhasTopicos.push([
          capituloId,
          String(topico.codigo || ""),
          "TOPICO",
          String(topico.texto || ""),
          tAfro ? 1 : 0,
          tIndigena ? 1 : 0,
          ordemLinear,
          versao,
        ]);

        for (const sub of topico.subtopicos || []) {
          ordemLinear += 1;
          todasLinhasTopicos.push([
            capituloId,
            String(sub.codigo || ""),
            "SUBTOPICO",
            String(sub.texto || ""),
            sub.transversalidade_afro ? 1 : 0,
            sub.transversalidade_indigena ? 1 : 0,
            ordemLinear,
            versao,
          ]);
        }
      }
    }

    const TOP_BATCH = 300;
    for (let i = 0; i < todasLinhasTopicos.length; i += TOP_BATCH) {
      const slice = todasLinhasTopicos.slice(i, i + TOP_BATCH);
      await conn.query(
        `INSERT INTO curriculo_oficial_topicos (
           capitulo_id, codigo_hierarquico, nivel, texto,
           transversalidade_afro, transversalidade_indigena,
           ordem, versao_catalogo
         ) VALUES ?`,
        [slice]
      );
    }

    // 4) Registros BNCC (1.115) em lotes de 200
    const BNCC_BATCH = 200;
    for (let i = 0; i < bnccList.length; i += BNCC_BATCH) {
      const slice = bnccList.slice(i, i + BNCC_BATCH);
      const values = slice.map((b) => [
        b.disciplina_slug,
        b.codigo,
        b.componente || "",
        b.etapa || "",
        b.serie || "",
        b.unidade_ou_competencia || "",
        b.objeto_conhecimento || "",
        b.descricao || "",
        b.volume || null,
        b.capitulo || null,
        b.descritores_saeb_enem || null,
        b.prerequisitos_interdisciplinares || null,
        b.status_normativo || "BNCC_OBRIGATORIO",
        versao,
      ]);

      await conn.query(
        `INSERT INTO curriculo_oficial_bncc (
           disciplina_slug, codigo, componente, etapa, serie,
           unidade_ou_competencia, objeto_conhecimento, descricao,
           volume, capitulo, descritores_saeb_enem,
           prerequisitos_interdisciplinares, status_normativo, versao_catalogo
         ) VALUES ?
         ON DUPLICATE KEY UPDATE
           componente = VALUES(componente),
           etapa = VALUES(etapa),
           serie = VALUES(serie),
           unidade_ou_competencia = VALUES(unidade_ou_competencia),
           objeto_conhecimento = VALUES(objeto_conhecimento),
           descricao = VALUES(descricao),
           volume = VALUES(volume),
           capitulo = VALUES(capitulo),
           descritores_saeb_enem = VALUES(descritores_saeb_enem),
           prerequisitos_interdisciplinares = VALUES(prerequisitos_interdisciplinares),
           status_normativo = VALUES(status_normativo),
           versao_catalogo = VALUES(versao_catalogo)`,
        [values]
      );
    }

    // 5) Backfill canônico exato em `disciplinas.curriculo_slug_oficial`
    const backfillResumo = await backfillDisciplinasSlugOficial(conn, disciplinas, logger);

    await conn.commit();

    // 6) Validação Fail-Closed
    const contagens = await consultarContagensCurriculoV3(conn, versao);
    if (!contagensBatemV3(contagens)) {
      throw new Error(
        `Divergência nas contagens finais v3.0: esperado=${JSON.stringify(
          EXPECTED_COUNTS_V3
        )}, obtido=${JSON.stringify(contagens)}`
      );
    }

    logger.log("[SEED_V3] Catálogo Oficial v3.0 validado no MySQL ✅", {
      contagens,
      backfillResumo,
    });

    return { skipped: false, contagens, backfillResumo };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    if (lockAdquirido) {
      try {
        await conn.query(`SELECT RELEASE_LOCK('educa_seed_curriculo_oficial_v3')`);
      } catch {}
    }
    conn.release();
  }
}

export async function backfillDisciplinasSlugOficial(dbConn, disciplinasJson = null, logger = console) {
  const mapaAliases = construirMapaAliasesOficiais(disciplinasJson);
  let discRows = [];
  try {
    const [rows] = await dbConn.query(
      `SELECT id, nome, tipo, modo_oferta, curriculo_slug_oficial FROM disciplinas`
    );
    discRows = rows || [];
  } catch {
    try {
      const [rowsFb] = await dbConn.query(
        `SELECT id, nome, 'REGULAR' AS tipo, 'TURMA' AS modo_oferta, curriculo_slug_oficial FROM disciplinas`
      );
      discRows = rowsFb || [];
    } catch (err) {
      logger.warn("[SEED_V3] Backfill disciplinas skip:", err.message);
      return { total: 0, atualizadas: 0, oficiais: 0, diversificadas: 0 };
    }
  }

  let atualizadas = 0;
  let oficiais = 0;
  let diversificadas = 0;
  const porSlug = {};

  for (const d of discRows) {
    const tipo = String(d.tipo || "REGULAR").trim().toUpperCase();
    const modo = String(d.modo_oferta || "TURMA").trim().toUpperCase();
    const isDiversificada =
      modo === "AGRUPAMENTO" || ["IFA", "ELETIVA", "PROJETO"].includes(tipo);

    const novoSlug = isDiversificada
      ? null
      : resolverCurriculoSlugOficialPorNome(d.nome, mapaAliases);

    if (novoSlug) {
      oficiais += 1;
      porSlug[novoSlug] = (porSlug[novoSlug] || 0) + 1;
    } else {
      diversificadas += 1;
    }

    if ((d.curriculo_slug_oficial || null) !== novoSlug) {
      await dbConn.query(
        `UPDATE disciplinas SET curriculo_slug_oficial = ? WHERE id = ?`,
        [novoSlug, Number(d.id)]
      );
      atualizadas += 1;
    }
  }

  return {
    total: discRows.length,
    atualizadas,
    oficiais,
    diversificadas,
    porSlug,
  };
}
