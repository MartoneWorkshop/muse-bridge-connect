/**
 * src/skills/skill-manager.mjs — Descubrimiento local rankeado, `/skills reload`
 * y `/skills import <carpeta|archivo>` con 6 compuertas duras G1–G6 (Slice 3, D-08, I-11).
 *
 * Patrones adaptados:
 *   - DeepSeek Harness `@deepseek-ai/dsh-skill-filesystem` (MIT — Copyright (c) 2026 DeepSeek):
 *     raíces rankeadas 100..600, catálogo (frontmatter) separado del cuerpo bajo demanda,
 *     gramática booleana estricta en `disable-model-invocation` y `user-invocable`.
 *   - Google Harness² `harness2/core/tree.py` (Apache-2.0 — Copyright 2026 Google LLC):
 *     `normalize_rel`, `must_match` nombre==carpeta, `_check_script_refs`, compilación sintáctica,
 *     validación de `hooks.json` y anti-inyección / anti-fuga.
 * Implementado bajo gobernanza INAGATE (nunca adopta sin aprobación humana G6).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { defaultInagateHome } from '../gateway/lifecycle.mjs';

export const KEBAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_SKILL_DESCRIPTION_CHARS = 240; // Presupuesto de routing T3
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB por archivo
export const MAX_SKILL_PACKAGE_BYTES = 10 * 1024 * 1024; // 10 MiB total

export const ALLOWED_HOOK_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SubagentStart',
  'SubagentStop',
  'UserPromptSubmit',
  'Stop',
]);

const STRICT_BOOL_TRUE = new Set(['true', 'yes', 'on', '1']);
const STRICT_BOOL_FALSE = new Set(['false', 'no', 'off', '0']);
const INJECTION_RE = /\{\{|\{%|\{#|INAGATE_SECRET_PROMPT_MADRE|BEGIN SYSTEM PROMPT MADRE/i;
const GRADER_LEAK_RE = /\b(grader_verdict|rubric_score|eval_ground_truth)\b/i;
const SCRIPT_REF_RE = /(?:python3?|node|bash|sh)\s+((?:\.\/)?scripts\/[A-Za-z0-9_.\-]+\.(?:py|mjs|js|sh))/g;

export function normalizeSkillRel(rel) {
  const r = String(rel || '').trim().replace(/\\/g, '/');
  if (!r || r.startsWith('/') || r.split('/').includes('..')) {
    throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, `G1: ruta escapa del paquete de skill: '${rel}'`, { status: 400 });
  }
  return r.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

function parseStrictBool(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  const s = String(raw).trim().toLowerCase();
  if (STRICT_BOOL_TRUE.has(s)) return { ok: true, value: true };
  if (STRICT_BOOL_FALSE.has(s)) return { ok: true, value: false };
  return { ok: false, error: `G2: '${fieldName}' tiene valor booleano inválido '${raw}'` };
}

/**
 * Parsea frontmatter YAML simple (`---\nkey: value\n---`) sin dependencias externas.
 */
export function parseSkillFrontmatter(markdownText) {
  const text = String(markdownText || '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) {
    return { ok: false, error: 'G2: falta frontmatter YAML inicial (`---`).' };
  }
  const endIdx = text.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { ok: false, error: 'G2: falta cierre de frontmatter YAML (`---`).' };
  }
  const rawFm = text.slice(4, endIdx);
  const body = text.slice(endIdx + 4).replace(/^\n/, '');
  const fields = {};
  for (const line of rawFm.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let val = trimmed.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  return { ok: true, fields, body };
}

function checkScriptSyntax(absPath, relPath, errors) {
  if (relPath.endsWith('.py')) {
    try {
      execFileSync('python3', ['-m', 'py_compile', absPath], { timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      errors.push(`G3: script Python '${relPath}' no compila: ${String(err.stderr || err.message).slice(0, 140)}`);
    }
  } else if (relPath.endsWith('.mjs') || relPath.endsWith('.js')) {
    try {
      execFileSync(process.execPath, ['--check', absPath], { timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      errors.push(`G3: script JS '${relPath}' tiene error de sintaxis: ${String(err.stderr || err.message).slice(0, 140)}`);
    }
  }
}

function validateHooksJson(rawJson, errors, permissionsRequested) {
  let doc;
  try {
    doc = JSON.parse(rawJson);
  } catch (err) {
    errors.push(`G4: hooks.json no es JSON válido: ${err.message}`);
    return;
  }
  const hooks = doc && typeof doc === 'object' ? doc.hooks : null;
  if (!hooks || typeof hooks !== 'object' || Object.keys(hooks).length === 0) {
    errors.push('G4: hooks.json debe declarar un objeto `{"hooks": {"<Evento>": [...]}}`.');
    return;
  }
  for (const [eventName, entries] of Object.entries(hooks)) {
    if (!ALLOWED_HOOK_EVENTS.has(eventName)) {
      errors.push(`G4: evento de hook desconocido '${eventName}'.`);
      continue;
    }
    if (!Array.isArray(entries)) {
      errors.push(`G4: hooks.${eventName} debe ser un arreglo.`);
      continue;
    }
    for (const entry of entries) {
      if (!entry || !Array.isArray(entry.hooks)) {
        errors.push(`G4: hooks.${eventName} contiene entrada sin arreglo 'hooks'.`);
        continue;
      }
      for (const h of entry.hooks) {
        if (!h || h.type !== 'command' || !String(h.command || '').trim()) {
          errors.push(`G4: hooks.${eventName} exige type="command" y command no vacío.`);
        } else {
          permissionsRequested.push(`hook:${eventName}:${String(h.command).slice(0, 60)}`);
        }
      }
    }
  }
}

/**
 * Ejecuta las compuertas duras G1–G5 sobre un paquete de skill (`<dir>/SKILL.md` o `<name>.md`)
 * y produce la ficha de aprobación humana (G6) sin escribir nada todavía en destino.
 */
export function validateSkillImport(sourcePath) {
  const errors = [];
  const permissionsRequested = [];
  const rawSrc = path.resolve(String(sourcePath || ''));

  if (!fs.existsSync(rawSrc)) {
    return { ok: false, errors: [`G1: ruta inexistente '${rawSrc}'`] };
  }

  const stat = fs.lstatSync(rawSrc);
  const realSrcRoot = fs.realpathSync(rawSrc);
  const isFlatFile = stat.isFile();
  const isDir = stat.isDirectory();
  if (!isFlatFile && !isDir) {
    return { ok: false, errors: [`G1: origen debe ser carpeta <name>/SKILL.md o archivo <name>.md.`] };
  }

  let expectedName;
  let skillMdPath;
  const packageFiles = []; // { rel, abs, size }
  let totalBytes = 0;

  if (isFlatFile) {
    if (!rawSrc.endsWith('.md')) {
      return { ok: false, errors: ['G2: un skill de archivo plano debe terminar en .md.'] };
    }
    expectedName = path.basename(rawSrc, '.md');
    skillMdPath = rawSrc;
    totalBytes = stat.size;
    if (stat.size > MAX_SKILL_FILE_BYTES) errors.push(`G1: archivo excede ${MAX_SKILL_FILE_BYTES} bytes.`);
    packageFiles.push({ rel: 'SKILL.md', abs: rawSrc, size: stat.size });
  } else {
    expectedName = path.basename(rawSrc);
    skillMdPath = path.join(rawSrc, 'SKILL.md');
    if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) {
      errors.push(`G2: falta SKILL.md en '${rawSrc}'.`);
    }

    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
        const full = path.join(dir, ent.name);
        const rel = path.relative(rawSrc, full).replace(/\\/g, '/');
        try {
          normalizeSkillRel(rel);
        } catch (err) {
          errors.push(err.message);
          continue;
        }
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) {
          let targetReal;
          try {
            targetReal = fs.realpathSync(full);
          } catch {
            errors.push(`G1: symlink roto en paquete de skill: '${rel}'.`);
            continue;
          }
          if (targetReal !== realSrcRoot && !targetReal.startsWith(`${realSrcRoot}${path.sep}`)) {
            errors.push(`G1: symlink escapa fuera del paquete de skill: '${rel}' -> '${targetReal}'.`);
            continue;
          }
        }
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          totalBytes += st.size;
          if (st.size > MAX_SKILL_FILE_BYTES) {
            errors.push(`G1: archivo '${rel}' excede límite de 2 MiB.`);
          }
          packageFiles.push({ rel, abs: full, size: st.size });
        }
      }
    };
    walk(rawSrc);
    if (totalBytes > MAX_SKILL_PACKAGE_BYTES) {
      errors.push(`G1: paquete total (${totalBytes} B) excede límite de 10 MiB.`);
    }
  }

  let parsed = null;
  let skillName = expectedName;
  let description = '';
  let disableModelInvocation = false;
  let userInvocable = true;

  if (fs.existsSync(skillMdPath)) {
    const content = fs.readFileSync(skillMdPath, 'utf8');
    parsed = parseSkillFrontmatter(content);
    if (!parsed.ok) {
      errors.push(parsed.error);
    } else {
      const fm = parsed.fields;
      skillName = fm.name || '';
      description = fm.description || '';

      if (!skillName || !KEBAB_NAME_RE.test(skillName)) {
        errors.push(`G2: frontmatter 'name' obligatorio en kebab-case (recibido: '${skillName}').`);
      } else if (skillName !== expectedName) {
        errors.push(`G2: frontmatter 'name: ${skillName}' debe coincidir exactamente con el nombre '${expectedName}' (must_match).`);
      }

      if (!description.trim()) {
        errors.push("G2: frontmatter 'description' es obligatorio.");
      } else if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
        errors.push(`G2: 'description' tiene ${description.length} chars (tope ${MAX_SKILL_DESCRIPTION_CHARS} chars por presupuesto T3).`);
      }

      const bModel = parseStrictBool(fm['disable-model-invocation'], 'disable-model-invocation');
      if (!bModel.ok) errors.push(bModel.error);
      else if (bModel.value !== undefined) disableModelInvocation = bModel.value;

      const bUser = parseStrictBool(fm['user-invocable'], 'user-invocable');
      if (!bUser.ok) errors.push(bUser.error);
      else if (bUser.value !== undefined) userInvocable = bUser.value;

      // G5: Higiene anti-inyección / anti-fuga en SKILL.md
      if (INJECTION_RE.test(content)) {
        errors.push('G5: contenido bloqueado por delimitadores de plantilla (`{{`/`{%`/`{#`) o marcador restringido.');
      }
      if (GRADER_LEAK_RE.test(content)) {
        errors.push('G5: contenido bloqueado por marcador de evaluación/grader contaminado.');
      }

      // G3: Verificar referencias a scripts y compilar sintaxis
      const availableRels = new Set(packageFiles.map((f) => f.rel));
      SCRIPT_REF_RE.lastIndex = 0;
      let match;
      while ((match = SCRIPT_REF_RE.exec(content)) !== null) {
        const ref = match[1].replace(/^\.\//, '');
        if (!availableRels.has(ref)) {
          errors.push(`G3: SKILL.md invoca '${ref}' pero ese archivo no existe en el paquete.`);
        }
      }
    }
  }

  const scriptsDetected = [];
  for (const f of packageFiles) {
    if (f.rel.startsWith('scripts/')) {
      scriptsDetected.push(f.rel);
      permissionsRequested.push(`script:${f.rel}`);
      checkScriptSyntax(f.abs, f.rel, errors);
    }
    if (f.rel === 'hooks.json') {
      validateHooksJson(fs.readFileSync(f.abs, 'utf8'), errors, permissionsRequested);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    skill: {
      name: skillName,
      description,
      disable_model_invocation: disableModelInvocation,
      user_invocable: userInvocable,
      source_path: rawSrc,
      is_flat_file: isFlatFile,
      files: packageFiles.map((f) => ({ rel: f.rel, size: f.size })),
      total_bytes: totalBytes,
      scripts: scriptsDetected,
      permissions_requested: permissionsRequested,
    },
  };
}

export class SkillManager {
  constructor({
    projectRoot = process.cwd(),
    inagateHome = defaultInagateHome(),
    agentsHome = path.join(os.homedir(), '.agents'),
    customSkillDirs = [],
    companySkills = [],
  } = {}) {
    this.projectRoot = path.resolve(projectRoot);
    this.inagateHome = inagateHome;
    this.agentsHome = agentsHome;
    this.customSkillDirs = Array.isArray(customSkillDirs) ? [...customSkillDirs] : [];
    this.companySkills = Array.isArray(companySkills) ? [...companySkills] : [];
    /** @type {Map<string, object>} */
    this._catalog = new Map();
    /** @type {Map<string, object>} pending importId -> validated import proposal (G6) */
    this._pendingImports = new Map();
    this.reload();
  }

  getRankedRoots() {
    const roots = [
      { rank: 100, source: 'project-inagate', dir: path.join(this.projectRoot, '.inagate', 'skills') },
      { rank: 200, source: 'project-agents', dir: path.join(this.projectRoot, '.agents', 'skills') },
    ];
    for (const custom of this.customSkillDirs) {
      roots.push({ rank: 300, source: 'custom', dir: path.resolve(custom) });
    }
    roots.push({ rank: 400, source: 'user-inagate', dir: path.join(this.inagateHome, 'skills') });
    roots.push({ rank: 500, source: 'user-agents', dir: path.join(this.agentsHome, 'skills') });
    return roots.sort((a, b) => a.rank - b.rank);
  }

  /**
   * Escanea raíces locales a profundidad 1 (`<root>/<name>/SKILL.md` o `<root>/<name>.md`).
   * Solo parsea frontmatter (catálogo ligero; cuerpo se lee bajo demanda en `loadSkillBody`).
   */
  reload() {
    this._catalog.clear();
    for (const root of this.getRankedRoots()) {
      if (!fs.existsSync(root.dir)) continue;
      let entries;
      try {
        entries = fs.readdirSync(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        let mdPath = null;
        let expectedName = null;
        if (ent.isDirectory() || ent.isSymbolicLink()) {
          const cand = path.join(root.dir, ent.name, 'SKILL.md');
          if (fs.existsSync(cand)) {
            mdPath = cand;
            expectedName = ent.name;
          }
        } else if (ent.isFile() && ent.name.endsWith('.md')) {
          mdPath = path.join(root.dir, ent.name);
          expectedName = ent.name.slice(0, -3);
        }
        if (!mdPath) continue;
        try {
          const parsed = parseSkillFrontmatter(fs.readFileSync(mdPath, 'utf8'));
          if (!parsed.ok) continue;
          const fm = parsed.fields;
          const name = fm.name || expectedName;
          if (!name || !KEBAB_NAME_RE.test(name) || !fm.description) continue;
          const bModel = parseStrictBool(fm['disable-model-invocation'], 'disable-model-invocation');
          const bUser = parseStrictBool(fm['user-invocable'], 'user-invocable');
          if (!bModel.ok || !bUser.ok) continue;
          // Menor rank gana (100 project-inagate > 200 project-agents > ... > 600 tienda)
          if (!this._catalog.has(name)) {
            this._catalog.set(name, {
              name,
              description: fm.description.slice(0, MAX_SKILL_DESCRIPTION_CHARS),
              source: root.source,
              rank: root.rank,
              path: mdPath,
              disable_model_invocation: Boolean(bModel.value),
              user_invocable: bUser.value !== false,
            });
          }
        } catch {
          // Salta entradas malformadas sin romper el resto
        }
      }
    }

    // Rank 600: skills instalados de la Tienda / empresa
    for (const sk of this.companySkills) {
      if (!sk || !sk.name || this._catalog.has(sk.name)) continue;
      this._catalog.set(sk.name, {
        name: sk.name,
        description: String(sk.description || sk.name).slice(0, MAX_SKILL_DESCRIPTION_CHARS),
        source: 'company-store',
        rank: 600,
        path: null,
        disable_model_invocation: false,
        user_invocable: true,
      });
    }

    return this.listCatalog();
  }

  listCatalog({ includeDisabledModel = true } = {}) {
    return Array.from(this._catalog.values())
      .filter((s) => includeDisabledModel || !s.disable_model_invocation)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Lee el cuerpo de `SKILL.md` bajo demanda desde disco (mantiene prefijo KV-cache limpio).
   */
  loadSkillBody(name) {
    const entry = this._catalog.get(String(name || ''));
    if (!entry || !entry.path) return null;
    const raw = fs.readFileSync(entry.path, 'utf8');
    const parsed = parseSkillFrontmatter(raw);
    return parsed.ok ? { ...entry, body: parsed.body } : null;
  }

  /**
   * Paso 1 de `/skills import <ruta>`: ejecuta G1–G5 y prepara propuesta pendiente de aprobación humana (G6).
   */
  stageImport(sourcePath, { defaultScope = 'project' } = {}) {
    const validation = validateSkillImport(sourcePath);
    if (!validation.ok) {
      throw new GatewayError(
        ERROR_CODES.SKILL_IMPORT_REJECTED,
        `Validación de skill rechazada: ${validation.errors.join(' | ')}`,
        { status: 400, detail: { errors: validation.errors } }
      );
    }
    const importId = `skimp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const proposal = {
      id: importId,
      scope: defaultScope,
      skill: validation.skill,
      created_at: new Date().toISOString(),
    };
    this._pendingImports.set(importId, proposal);
    return proposal;
  }

  /**
   * Paso 2 (G6 — solo tras aprobación humana explícita): copia al destino elegido y recarga catálogo.
   */
  async commitApprovedImport(importId, { scope = 'project', apiClient = null, companyId = null, projectSubdir = '.inagate/skills' } = {}) {
    const proposal = this._pendingImports.get(importId);
    if (!proposal) {
      throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, `Propuesta de importación '${importId}' no encontrada.`, { status: 404 });
    }
    const chosenScope = ['project', 'user', 'company'].includes(scope) ? scope : 'project';
    const sk = proposal.skill;

    if (chosenScope === 'company') {
      const mdBody = fs.readFileSync(
        sk.is_flat_file ? sk.source_path : path.join(sk.source_path, 'SKILL.md'),
        'utf8'
      );
      if (apiClient?.importCompanySkill && companyId) {
        await apiClient.importCompanySkill(companyId, {
          name: sk.name,
          description: sk.description,
          markdown: mdBody,
          scripts: sk.scripts,
          permissions_requested: sk.permissions_requested,
        });
      }
      this.companySkills.push({ name: sk.name, description: sk.description });
      this._pendingImports.delete(importId);
      this.reload();
      return { ok: true, scope: 'company', name: sk.name, destination: `company:${companyId || 'active'}` };
    }

    const baseDir = chosenScope === 'project'
      ? path.join(this.projectRoot, ...String(projectSubdir).split('/'))
      : path.join(this.inagateHome, 'skills');
    const destDir = path.join(baseDir, sk.name);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

    if (sk.is_flat_file) {
      fs.copyFileSync(sk.source_path, path.join(destDir, 'SKILL.md'));
    } else {
      for (const f of sk.files) {
        const srcFile = path.join(sk.source_path, f.rel);
        const dstFile = path.join(destDir, f.rel);
        fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o700 });
        fs.copyFileSync(srcFile, dstFile);
      }
    }

    this._pendingImports.delete(importId);
    this.reload();
    return { ok: true, scope: chosenScope, name: sk.name, destination: destDir };
  }

  /**
   * Instala un paquete `.tar.gz` descargado desde la tienda `/api/store/skills/:slug/download`.
   * Verifica SHA-256 (si viene), bloquea path traversal, pasa G1–G5 (`stageImport`)
   * y recién entonces escribe en proyecto (`.agents/skills/<slug>`), usuario (`~/.inagate/skills/<slug>`)
   * o empresa (`POST /api/companies/:cid/skills/import`).
   */
  async installStoreArchive(archiveBuffer, {
    expectedSha256 = null,
    slug = null,
    scope = 'project',
    apiClient = null,
    companyId = null,
  } = {}) {
    if (!archiveBuffer || !Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
      throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, 'Archivo de skill vacío o inválido.', { status: 400 });
    }
    if (archiveBuffer.length > MAX_SKILL_PACKAGE_BYTES) {
      throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, `Paquete excede tope de ${MAX_SKILL_PACKAGE_BYTES} bytes.`, { status: 400 });
    }
    if (expectedSha256) {
      const actualSha = crypto.createHash('sha256').update(archiveBuffer).digest('hex').toLowerCase();
      if (actualSha !== String(expectedSha256).toLowerCase()) {
        throw new GatewayError(
          ERROR_CODES.SKILL_IMPORT_REJECTED,
          `SHA-256 inválido para skill '${slug || 'desconocida'}': esperado=${expectedSha256} obtenido=${actualSha}`,
          { status: 400 }
        );
      }
    }

    const chosenScope = ['project', 'user', 'company'].includes(scope) ? scope : 'project';
    if (chosenScope === 'company' && !companyId) {
      throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, 'Seleccioná una empresa antes de instalar con alcance empresa.', { status: 400 });
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-store-'));
    const tgzPath = path.join(tmpRoot, 'skill.tar.gz');
    const extractDir = path.join(tmpRoot, 'extracted');
    try {
      fs.writeFileSync(tgzPath, archiveBuffer);
      // Bloquear rutas absolutas o traversal (`..`) antes de extraer
      const listOut = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' });
      const entries = listOut.split(/\r?\n/).filter(Boolean);
      for (const entry of entries) {
        const norm = entry.replace(/\\/g, '/');
        if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.split('/').includes('..')) {
          throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, `Archivo inseguro en tar.gz: '${entry}'`, { status: 400 });
        }
      }

      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8' });

      // Ubicar SKILL.md (raíz o un nivel de carpeta wrapper)
      let skillDir = null;
      if (fs.existsSync(path.join(extractDir, 'SKILL.md'))) {
        skillDir = extractDir;
      } else {
        const topDirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
        for (const d of topDirs) {
          const cand = path.join(extractDir, d.name);
          if (fs.existsSync(path.join(cand, 'SKILL.md'))) {
            skillDir = cand;
            break;
          }
        }
      }
      if (!skillDir) {
        throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, 'El paquete de tienda no contiene SKILL.md.', { status: 400 });
      }

      // Determinar nombre canónico para que `must_match` coincida con el slug o frontmatter
      let targetName = slug ? String(slug).trim() : '';
      if (!targetName) {
        const parsed = parseSkillFrontmatter(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'));
        if (parsed.ok && parsed.fields.name) targetName = parsed.fields.name;
      }
      if (!targetName || !KEBAB_NAME_RE.test(targetName)) {
        throw new GatewayError(ERROR_CODES.SKILL_IMPORT_REJECTED, `Nombre de skill inválido: '${targetName}'`, { status: 400 });
      }

      const stagedSourceDir = path.join(tmpRoot, 'pkg', targetName);
      if (path.basename(skillDir) !== targetName) {
        fs.mkdirSync(path.dirname(stagedSourceDir), { recursive: true });
        fs.cpSync(skillDir, stagedSourceDir, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(stagedSourceDir), { recursive: true });
        fs.renameSync(skillDir, stagedSourceDir);
      }

      const proposal = this.stageImport(stagedSourceDir, { defaultScope: chosenScope });
      return await this.commitApprovedImport(proposal.id, {
        scope: chosenScope,
        apiClient,
        companyId,
        projectSubdir: '.agents/skills',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
