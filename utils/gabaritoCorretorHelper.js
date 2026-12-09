// ============================================================================
// HELPER UNIFICADO DE IDENTIDADE & GOVERNANÇA DE CORRETORES (MÓDULO GABARITO)
// ============================================================================
// Resolve de forma determinística e sem colisão de IDs entre `professores.id`
// e `usuarios.id` quem é o corretor vinculado a cada `gabarito_lotes`,
// suportando:
//   - Troca imediata de professor corretor (mesmo com correção parcial em andamento)
//   - Perfis reais do banco: coordenacao, coordenador, supervisor_pedagogico,
//     supervisor, orientador, vice_diretor, diretor, apoio, sala_recurso
//   - Servidores com múltiplos vínculos/contas (ex.: Vice-Diretor + Professor)
//   - Coluna dedicada `corretor_usuario_id` em `gabarito_lotes` com backfill automático
// ============================================================================

export const PERFIS_GESTAO_GABARITO = new Set([
  "diretor",
  "vice_diretor",
  "coordenador",
  "coordenacao",
  "supervisor",
  "supervisor_pedagogico",
  "orientador",
  "orientacao",
  "admin",
  "super_admin",
  "admin_global",
]);

export const PERFIS_ELEGIVEIS_CORRETOR = [
  "diretor",
  "vice_diretor",
  "coordenador",
  "coordenacao",
  "supervisor",
  "supervisor_pedagogico",
  "orientador",
  "orientacao",
  "apoio",
  "sala_recurso",
];

export function limparCpf(val) {
  return String(val || "").replace(/\D/g, "");
}

export function normalizarNomePessoa(val) {
  return String(val || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isPerfilGestaoGabarito(perfil) {
  const norm = String(perfil || "").toLowerCase().trim();
  return PERFIS_GESTAO_GABARITO.has(norm);
}

let schemaMigrationPromise = null;

/**
 * Garante a coluna `corretor_usuario_id` em `gabarito_lotes` e faz backfill
 * seguro para lotes existentes sem colisão entre `professores.id` e `usuarios.id`.
 */
export function ensureGabaritoCorretorSchema(pool) {
  if (schemaMigrationPromise) return schemaMigrationPromise;

  schemaMigrationPromise = (async () => {
    try {
      const [cols] = await pool.query(
        `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'gabarito_lotes'
            AND COLUMN_NAME = 'corretor_usuario_id'`
      );
      if (!cols || cols.length === 0) {
        await pool.query(
          `ALTER TABLE gabarito_lotes
             ADD COLUMN corretor_usuario_id INT NULL DEFAULT NULL
             AFTER professor_id`
        );
      }

      // Backfill 1: professor_id aponta para `professores` da mesma escola -> vincula usuario ativo de mesmo CPF na escola
      await pool.query(
        `UPDATE gabarito_lotes l
           JOIN professores p
             ON p.id = l.professor_id AND p.escola_id = l.escola_id
           JOIN usuarios u
             ON u.escola_id = l.escola_id
            AND u.ativo = 1
            AND REPLACE(REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), ' ', ''), '/', '') =
                REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '')
            AND REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '') != ''
            SET l.corretor_usuario_id = u.id
          WHERE l.corretor_usuario_id IS NULL
            AND l.professor_id IS NOT NULL`
      ).catch(() => {});

      // Backfill 2: professor_id não existe em `professores` da escola, mas existe em `usuarios` da escola (gestor/coord legado)
      await pool.query(
        `UPDATE gabarito_lotes l
           LEFT JOIN professores p
             ON p.id = l.professor_id AND p.escola_id = l.escola_id
           JOIN usuarios u
             ON u.id = l.professor_id AND u.escola_id = l.escola_id
            SET l.corretor_usuario_id = u.id
          WHERE l.corretor_usuario_id IS NULL
            AND l.professor_id IS NOT NULL
            AND p.id IS NULL`
      ).catch(() => {});
    } catch (err) {
      console.warn("[gabaritoCorretorHelper] Aviso ao garantir schema corretor_usuario_id:", err?.message || err);
    }
  })();

  return schemaMigrationPromise;
}

/**
 * Resolve todos os identificadores válidos do usuário logado na escola ativa:
 * - usuarioId, nome, cleanCpf, perfil, isGestao
 * - relatedUsuarioIds (próprio usuario_id + contas irmãs de mesmo CPF na escola)
 * - professorIds (todos os IDs na tabela `professores` da escola pelo CPF + cura segura por nome único)
 */
export async function resolverIdentidadeCorretorLogado(db, req) {
  await ensureGabaritoCorretorSchema(db);

  const escolaId = Number(
    req.escola_id ||
      req.user?.escola_id ||
      (req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : 0)
  ) || null;

  const usuarioId = Number(
    req.user?.usuario_id ||
      req.user?.usuarioId ||
      req.user?.id ||
      req.user?.user_id ||
      req.user?.id_usuario ||
      req.user?.uid ||
      req.user?.sub ||
      req.user?.user?.id ||
      req.user?.usuario?.id ||
      0
  ) || null;

  let cpf = req.user?.cpf || null;
  let nome = req.user?.nome || null;
  let perfil = String(req.user?.perfil || req.user?.role || "").toLowerCase().trim();

  if (usuarioId) {
    const [urows] = await db.query(
      "SELECT id, nome, cpf, perfil FROM usuarios WHERE id = ? LIMIT 1",
      [usuarioId]
    );
    if (urows?.[0]) {
      cpf = urows[0].cpf || cpf;
      nome = urows[0].nome || nome;
      if (urows[0].perfil) {
        perfil = String(urows[0].perfil).toLowerCase().trim();
      }
    }
  }

  const cleanCpf = limparCpf(cpf);
  const nomeNorm = normalizarNomePessoa(nome);
  const isGestao = isPerfilGestaoGabarito(perfil);

  const relatedUsuarioIdsSet = new Set();
  if (usuarioId) relatedUsuarioIdsSet.add(Number(usuarioId));

  const professorIdsSet = new Set();

  if (escolaId) {
    if (cleanCpf) {
      // 1. Contas irmãs em `usuarios` na mesma escola com mesmo CPF (ex.: vice_diretor + professor)
      const [uSiblings] = await db.query(
        `SELECT id FROM usuarios
          WHERE escola_id = ?
            AND REPLACE(REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?`,
        [escolaId, cleanCpf]
      );
      for (const u of uSiblings || []) {
        if (u.id) relatedUsuarioIdsSet.add(Number(u.id));
      }

      // 2. Todos os registros em `professores` na mesma escola com mesmo CPF (ativos ou inativos)
      const [pRows] = await db.query(
        `SELECT id FROM professores
          WHERE escola_id = ?
            AND REPLACE(REPLACE(REPLACE(REPLACE(cpf, '.', ''), '-', ''), ' ', ''), '/', '') = ?
          ORDER BY id`,
        [escolaId, cleanCpf]
      );
      for (const p of pRows || []) {
        if (p.id) professorIdsSet.add(Number(p.id));
      }
    }

    // 3. Cura segura para gestor/servidor com nome completo único na escola cujo CPF de login diverge do cadastro de professor
    if (nomeNorm && nomeNorm.split(" ").length >= 2) {
      const [profsEscola] = await db.query(
        "SELECT id, nome, cpf FROM professores WHERE escola_id = ?",
        [escolaId]
      );
      const matchesNome = (profsEscola || []).filter(
        (p) => normalizarNomePessoa(p.nome) === nomeNorm
      );
      if (matchesNome.length > 0) {
        const cpfsDistintos = new Set(
          matchesNome.map((m) => limparCpf(m.cpf)).filter(Boolean)
        );
        // Só associa se houver no máximo 1 pessoa (1 CPF) com esse nome completo exato na tabela professores da escola
        if (cpfsDistintos.size <= 1) {
          for (const m of matchesNome) {
            if (m.id) professorIdsSet.add(Number(m.id));
          }
        }
      }
    }
  }

  return {
    escolaId,
    usuarioId,
    nome: nome || "",
    nomeNorm,
    cleanCpf,
    perfil,
    isGestao,
    relatedUsuarioIds: Array.from(relatedUsuarioIdsSet),
    professorIds: Array.from(professorIdsSet),
  };
}

/**
 * Avalia se um lote (linha de `gabarito_lotes` enriquecida com `prof_table_id` e `prof_cpf`)
 * está vinculado ao usuário logado (`identidade`).
 */
export function loteVinculadoAoUsuario(lote, identidade) {
  if (!lote || !identidade) return false;

  const corrUserId = Number(lote.corretor_usuario_id || 0);
  if (corrUserId > 0 && identidade.relatedUsuarioIds.includes(corrUserId)) {
    return true;
  }

  const profId = Number(lote.professor_id || 0);
  if (profId > 0) {
    if (identidade.professorIds.includes(profId)) {
      return true;
    }

    const loteProfCpf = limparCpf(lote.prof_cpf);
    if (loteProfCpf && identidade.cleanCpf && loteProfCpf === identidade.cleanCpf) {
      return true;
    }

    // Apenas quando `professor_id` NÃO corresponde a um registro da tabela `professores` desta escola,
    // ele representa um `usuarios.id` salvo diretamente (evita colisão `professores.id=239` vs `usuarios.id=239`).
    const temProfNaEscola = Number(lote.prof_table_id || 0) > 0;
    if (!temProfNaEscola && identidade.relatedUsuarioIds.includes(profId)) {
      return true;
    }
  }

  return false;
}
