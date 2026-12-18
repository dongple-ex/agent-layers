import fs from 'node:fs';
import path from 'node:path';
import { splitFrontmatter } from './formats/frontmatter.js';
import { parseJsonc } from './formats/jsonc.js';
import { parseTomlValue } from './formats/toml.js';
import { isPlainObject, splitPathKey } from './formats/jsonmerge.js';
import { readText, listFiles, listDirs, isDir, isFile, isProbablyText, normalizeEol, fileMode } from './util/fsx.js';

const OS_TAGS = ['windows', 'macos', 'linux'];

export function osTagOf(fileName) {
  const m = /@(windows|macos|linux)(?=\.|$)/.exec(fileName);
  return m ? m[1] : null;
}

export function stripOsTag(fileName) {
  return fileName.replace(/@(windows|macos|linux)(?=\.|$)/, '');
}

export function matchesOs(fileName, os) {
  const tag = osTagOf(fileName);
  return !tag || tag === os;
}

function baseId(fileName) {
  return stripOsTag(fileName).replace(/\.tmpl$/, '').replace(/\.(md|mdc|txt)$/, '');
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function layerFileLister(layerDir, skipped) {
  const rootReal = realpathOrNull(layerDir);
  return (dir, opts) => listFiles(dir, opts).filter((f) => {
    if (!f.link) {
      return true;
    }
    const real = realpathOrNull(f.abs);
    const rel = real && rootReal ? path.relative(rootReal, real) : null;
    const inside = Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && isFile(real);
    if (!inside) {
      skipped.push(f.abs);
    }
    return inside;
  });
}

function readFileContent(abs) {
  const buf = fs.readFileSync(abs);
  if (isProbablyText(buf)) {
    return normalizeEol(buf.toString('utf8').replace(/^﻿/, ''));
  }
  return buf;
}

function loadInstructions(dir, os, files) {
  const out = [];
  for (const f of files(dir, { recursive: false })) {
    const name = path.basename(f.abs);
    if (!/\.md(\.tmpl)?$/.test(stripOsTag(name)) || !matchesOs(name, os)) {
      continue;
    }
    const text = readText(f.abs).text;
    const { data, body } = splitFrontmatter(text);
    out.push({
      id: baseId(name),
      file: f.abs,
      template: name.endsWith('.tmpl'),
      data,
      body: body.replace(/\s+$/, '\n'),
      paths: [].concat(data.paths || data.globs || data.applyTo || []).filter(Boolean),
      description: data.description || '',
      targets: data.targets ? [].concat(data.targets) : null,
      exclude: data.exclude ? [].concat(data.exclude) : [],
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function loadSkills(dir, lister) {
  const out = [];
  for (const name of listDirs(dir)) {
    const skillDir = path.join(dir, name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    const listed = lister(skillDir);
    const has = (n) => listed.some((f) => f.rel.toLowerCase() === n.toLowerCase());
    if (!has('SKILL.md')) {
      continue;
    }
    const r = readText(skillFile);
    if (!r) {
      continue;
    }
    const { data } = splitFrontmatter(r.text);
    const files = listed.map((f) => ({ rel: f.rel, content: readFileContent(f.abs), mode: fileMode(f.abs) }));
    const sidecarText = has('agent-layers.jsonc') ? readText(path.join(skillDir, 'agent-layers.jsonc')) : null;
    const sidecar = sidecarText ? parseJsonc(sidecarText.text, path.join(skillDir, 'agent-layers.jsonc')) : {};
    const targets = sidecar.targets || data['agent-layers-targets'];
    out.push({
      name,
      dir: skillDir,
      data,
      description: data.description || '',
      targets: targets ? [].concat(targets) : null,
      targetsFile: sidecar.targets ? path.join(skillDir, 'agent-layers.jsonc') : skillFile,
      files,
    });
  }
  return out;
}

function loadMarkdownItems(dir, os, files) {
  const out = [];
  for (const f of files(dir, { recursive: false })) {
    const name = path.basename(f.abs);
    if (!/\.md$/.test(stripOsTag(name)) || !matchesOs(name, os)) {
      continue;
    }
    const raw = readText(f.abs).text;
    const { data, body } = splitFrontmatter(raw);
    out.push({
      name: baseId(name),
      file: f.abs,
      raw,
      data,
      body,
      description: data.description || '',
      targets: data.targets ? [].concat(data.targets) : null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function loadMcp(dir, os, files) {
  const out = [];
  for (const f of files(dir, { recursive: false })) {
    const name = path.basename(f.abs);
    if (!/\.jsonc?$/.test(stripOsTag(name)) || !matchesOs(name, os)) {
      continue;
    }
    const def = parseJsonc(readText(f.abs).text, f.abs);
    const serverName = def.name || stripOsTag(name).replace(/\.jsonc?$/, '');
    if (def.enabled === false) {
      continue;
    }
    if (typeof serverName !== 'string' || serverName.startsWith('-') || /[\u0000-\u001f\u007f-\u009f]/.test(serverName)) {
      throw new Error(`${f.abs}: MCP server name ${JSON.stringify(serverName)} must not start with "-" or contain control characters`);
    }
    out.push({ name: serverName, file: f.abs, def });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function loadSettings(dir, os, files) {
  const out = {};
  for (const f of files(dir, { recursive: false })) {
    const name = path.basename(f.abs);
    if (!matchesOs(name, os)) {
      continue;
    }
    const clean = stripOsTag(name);
    const m = /^([a-z0-9-]+)\.(jsonc?|toml)$/.exec(clean);
    if (!m) {
      continue;
    }
    const text = readText(f.abs).text;
    const value = m[2] === 'toml' ? parseTomlValue(text) : parseJsonc(text, f.abs);
    (out[m[1]] ||= []).push({ file: f.abs, format: m[2] === 'toml' ? 'toml' : 'json', os: osTagOf(name), value });
  }
  for (const list of Object.values(out)) {
    list.sort((a, b) => Number(Boolean(a.os)) - Number(Boolean(b.os)) || a.file.localeCompare(b.file));
  }
  return out;
}

function loadForget(dir, os, files) {
  const out = [];
  for (const f of files(dir, { recursive: false })) {
    const name = path.basename(f.abs);
    if (!matchesOs(name, os) || !/^_forget\.jsonc?$/.test(stripOsTag(name))) {
      continue;
    }
    const data = parseJsonc(readText(f.abs).text, f.abs);
    if (!isPlainObject(data)) {
      throw new Error(`${f.abs}: must map agent ids to lists of setting keys, for example { "codex": ["model"] }`);
    }
    for (const [agent, keys] of Object.entries(data)) {
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string' || !k.trim())) {
        throw new Error(`${f.abs}: "${agent}" must be a list of setting keys`);
      }
      for (const key of keys) {
        out.push({ agent, key, path: splitPathKey(key), file: f.abs, os: osTagOf(name) });
      }
    }
  }
  return out;
}

function loadFiles(dir, os, files) {
  const out = {};
  for (const adapterId of listDirs(dir)) {
    const root = path.join(dir, adapterId);
    for (const f of files(root)) {
      const parts = f.rel.split('/');
      const last = parts[parts.length - 1];
      if (!matchesOs(last, os)) {
        continue;
      }
      parts[parts.length - 1] = stripOsTag(last).replace(/\.tmpl$/, '');
      (out[adapterId] ||= []).push({ rel: parts.join('/'), abs: f.abs, template: last.endsWith('.tmpl'), mode: fileMode(f.abs) });
    }
  }
  return out;
}

export function loadLayer(dir, name, os) {
  if (!isDir(dir)) {
    return { name, dir, missing: true, instructions: [], skills: [], commands: [], agents: [], mcp: [], settings: {}, forget: [], files: {}, skipped: [] };
  }
  const skipped = [];
  const files = layerFileLister(dir, skipped);
  return {
    name,
    dir,
    missing: false,
    instructions: loadInstructions(path.join(dir, 'instructions'), os, files),
    skills: loadSkills(path.join(dir, 'skills'), files),
    commands: loadMarkdownItems(path.join(dir, 'commands'), os, files),
    agents: loadMarkdownItems(path.join(dir, 'agents'), os, files),
    mcp: loadMcp(path.join(dir, 'mcp'), os, files),
    settings: loadSettings(path.join(dir, 'settings'), os, files),
    forget: loadForget(path.join(dir, 'settings'), os, files),
    files: loadFiles(path.join(dir, 'files'), os, files),
    skipped,
  };
}

export function loadUserLayers(ctx, manifest, onMissing) {
  const layers = [];
  for (const e of manifest.extends) {
    if (!e.dir) {
      continue;
    }
    if (!isDir(e.dir)) {
      if (e.optional) {
        onMissing(`extends layer "${e.name}" not found at ${e.dir}; skipped`);
        continue;
      }
      throw new Error(`extends layer "${e.name}" not found at ${e.dir}${e.git ? ` (run "agent-layers sync" to clone ${e.git}; if it is already cloned, check "path")` : ''}`);
    }
    layers.push({ ...loadLayer(e.dir, e.name, ctx.os), extendsLayer: true });
  }
  layers.push(loadLayer(manifest.baseDir, 'base', ctx.os));
  return layers;
}

export function mergeLayers(layers) {
  const merged = { layers: layers.map((l) => l.name), instructions: [], skills: [], commands: [], agents: [], mcp: [], settings: {}, forget: layers.flatMap((l) => (l.forget || []).map((f) => ({ ...f, layer: l.name }))), files: {}, shadowed: [], skipped: layers.flatMap((l) => l.skipped || []) };
  const owners = new Map();
  const shadow = (key, name, layer, over) => {
    const owner = owners.get(`${key}\0${name}`);
    merged.shadowed.push({ kind: key, name, by: layer.name, over, overExtends: Boolean(owner && owner !== layer && owner.extendsLayer) });
  };
  const byName = (key, item, layer) => {
    const list = merged[key];
    const idx = list.findIndex((x) => x.name === item.name);
    if (idx >= 0) {
      shadow(key, item.name, layer, list[idx].layer);
      list[idx] = { ...item, layer: layer.name };
    } else {
      list.push({ ...item, layer: layer.name });
    }
    owners.set(`${key}\0${item.name}`, layer);
  };
  for (const layer of layers) {
    for (const ins of layer.instructions) {
      const idx = merged.instructions.findIndex((x) => x.id === ins.id);
      if (idx >= 0) {
        shadow('instructions', ins.id, layer, merged.instructions[idx].layer);
        merged.instructions[idx] = { ...ins, layer: layer.name };
      } else {
        merged.instructions.push({ ...ins, layer: layer.name });
      }
      owners.set(`instructions\0${ins.id}`, layer);
    }
    layer.skills.forEach((s) => byName('skills', s, layer));
    layer.commands.forEach((s) => byName('commands', s, layer));
    layer.agents.forEach((s) => byName('agents', s, layer));
    layer.mcp.forEach((s) => byName('mcp', s, layer));
    for (const [adapterId, list] of Object.entries(layer.settings)) {
      (merged.settings[adapterId] ||= []).push(...list.map((x) => ({ ...x, layer: layer.name })));
    }
    for (const [adapterId, list] of Object.entries(layer.files)) {
      const target = (merged.files[adapterId] ||= []);
      for (const f of list) {
        const idx = target.findIndex((x) => x.rel === f.rel);
        if (idx >= 0) {
          target[idx] = { ...f, layer: layer.name };
        } else {
          target.push({ ...f, layer: layer.name });
        }
      }
    }
  }
  return merged;
}

export { OS_TAGS };
