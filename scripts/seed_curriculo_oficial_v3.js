// scripts/seed_curriculo_oficial_v3.js
// ============================================================================
// EDUCA.MELHOR — CLI de Seed Idempotente do Catálogo Curricular Oficial v3.0
// Executa UPSERT transacional no MySQL e valida estritamente:
//   13 disciplinas | 549 capítulos | 2.634 tópicos/subtópicos | 1.115 BNCC
// ============================================================================

import pool from "../db.js";
import { executarSeedCurriculoOficialV3 } from "../utils/curriculoOficialSeedService.js";

async function main() {
  const res = await executarSeedCurriculoOficialV3(pool, {
    force: true,
    catalogoPath: process.env.CATALOGO_V3_PATH || null,
    logger: console,
  });

  console.log("=================================================================");
  console.log("✅ SEED CURRÍCULO OFICIAL v3.0 FINALIZADO:", JSON.stringify(res.contagens));
  console.log("=================================================================");
}

main()
  .then(async () => {
    await pool.end();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error("[SEED_V3] ERRO FATAL:", err);
    try {
      await pool.end();
    } catch {}
    process.exit(1);
  });
