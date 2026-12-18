import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const USAGE = 'Usage: node scripts/check-plugin-esm.mjs [--root DIR] [--plugins-dir DIR] [--help]';
const ts = createRequire(path.join(repoRoot, 'packages/cli/package.json'))('typescript');
const excludedDirectories = new Set(['node_modules', '.git']);
const execFileAsync = promisify(execFile);
const syntaxConcurrency = 8;

function* pluginModules(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name)) yield* pluginModules(file);
    if (entry.isFile() && path.extname(file) === '.mjs') yield file;
  }
}

function* bindingNames(name) {
  if (ts.isIdentifier(name)) {
    yield name.text;
  } else {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) yield* bindingNames(element.name);
    }
  }
}

function isRelative(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

function isInjectedReader(pluginsDir, importer, target) {
  const relative = path.relative(pluginsDir, importer);
  const [plugin, ...insidePlugin] = relative.split(path.sep);
  if (plugin === '..' || path.isAbsolute(relative) || insidePlugin.length === 0) return false;
  const pluginDir = path.join(pluginsDir, plugin);
  const manifestPath = path.join(pluginDir, '.agents-plugin/plugin.json');
  if (!statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return false;
  const { nativeTools, command, artifacts } = readJson(manifestPath);

  // Match the authoring validator's manifest-scoped injection paths.
  if (nativeTools && target === path.resolve(pluginDir, nativeTools.reader ?? '.aw/native-tool-reader.mjs')) return true;
  if (command?.sourceDir) {
    const commandDir = path.resolve(pluginDir, command.sourceDir);
    if (importer.startsWith(commandDir + path.sep)) {
      if (command.runtimeConfig && target === path.join(commandDir, '.aw/command-runtime-config.mjs')) return true;
      if (nativeTools?.consumers?.some(({ kind }) => kind === 'plugin-command')
        && target === path.join(commandDir, '.aw/native-tool-reader.mjs')) return true;
    }
  }
  return (artifacts?.sourceDirs ?? []).some((sourceDir) => {
    const skillDir = path.resolve(pluginDir, sourceDir);
    return importer.startsWith(skillDir + path.sep)
      && target === path.join(skillDir, 'scripts/aw-runtime-config.mjs');
  });
}

async function checkSyntax(file) {
  try {
    await execFileAsync(process.execPath, ['--check', file]);
  } catch (error) {
    const syntaxError = error.stderr?.match(/^SyntaxError: .+$/m);
    if (error.code !== 1 || !syntaxError) throw error;
    const line = error.stderr.slice(0, syntaxError.index)
      .match(/(?:^|\n).+:(\d+)\r?\n[^\n]*\n[ \t^]*\r?\n(?:\r?\n)*$/)?.[1] ?? 1;
    return { line, message: syntaxError[0] };
  }
}

async function checkModules(root, pluginsDir) {
  const modules = new Map();
  const packageTypes = new Map();
  const display = (file) => path.relative(root, file).split(path.sep).join('/');
  let errors = 0;

  function isEsmModule(file, stopRoot) {
    const ext = path.extname(file);
    if (ext === '.mjs') return true;
    if (ext !== '.js') return false;

    function hasModulePackage(directory) {
      if (packageTypes.has(directory)) return packageTypes.get(directory);
      const packageFile = path.join(directory, 'package.json');
      const parent = path.dirname(directory);
      const isModule = statSync(packageFile, { throwIfNoEntry: false })?.isFile()
        ? readJson(packageFile).type === 'module'
        : directory !== stopRoot && directory !== parent && hasModulePackage(parent);
      packageTypes.set(directory, isModule);
      return isModule;
    }

    return hasModulePackage(path.dirname(file));
  }

  function report(source, position, message) {
    const { line } = source.getLineAndCharacterOfPosition(position);
    console.error(`${display(source.fileName)}:${line + 1}: ${message}`);
    errors++;
  }

  function load(file, syntaxError) {
    const module = { syntaxError, exports: new Map(), stars: [], references: [] };
    modules.set(file, module);
    if (syntaxError) {
      console.error(`${display(file)}:${syntaxError.line}: ${syntaxError.message}`);
      errors++;
      return module;
    }

    // Node validates the syntax. Use TypeScript only to walk the module's declarations.
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    module.source = source;

    function reference(node, specifier) {
      const ref = { names: [], target: specifier };
      if (!isRelative(specifier)) return ref;
      const target = fileURLToPath(new URL(specifier, pathToFileURL(file)));
      ref.target = target;
      if (statSync(target, { throwIfNoEntry: false })?.isFile()) {
        ref.checkable = isEsmModule(target, root);
      } else if (!isInjectedReader(pluginsDir, file, target)) {
        report(source, node.getStart(source), `Missing relative module ${display(target)} (${specifier})`);
      }
      module.references.push({ node, ref });
      return ref;
    }

    const imports = new Map();
    const localAliases = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const { importClause: clause } = statement;
        const ref = reference(statement, statement.moduleSpecifier.text);
        if (clause?.name) {
          ref.names.push('default');
          imports.set(clause.name.text, { ref, name: 'default' });
        }
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          imports.set(bindings.name.text, { ref, name: null });
        } else {
          for (const element of bindings?.elements ?? []) {
            const name = (element.propertyName ?? element.name).text;
            ref.names.push(name);
            imports.set(element.name.text, { ref, name });
          }
        }
      } else if (ts.isExportDeclaration(statement)) {
        const ref = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
          ? reference(statement, statement.moduleSpecifier.text)
          : undefined;
        const clause = statement.exportClause;
        if (!clause && ref) {
          module.stars.push(ref);
        } else if (clause && ts.isNamespaceExport(clause)) {
          module.exports.set(clause.name.text, { ref, name: null });
        } else {
          for (const element of clause?.elements ?? []) {
            const name = (element.propertyName ?? element.name).text;
            if (ref) {
              ref.names.push(name);
              module.exports.set(element.name.text, { ref, name });
            } else {
              localAliases.push([element.name.text, name]);
            }
          }
        }
      } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        module.exports.set('default', { name: null });
      } else if (statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
        if (statement.modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) {
          module.exports.set('default', { name: statement.name?.text ?? null });
        } else if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            for (const name of bindingNames(declaration.name)) module.exports.set(name, { name });
          }
        } else if (statement.name) {
          module.exports.set(statement.name.text, { name: statement.name.text });
        }
      }
    }
    for (const [exported, local] of localAliases) {
      module.exports.set(exported, imports.get(local) ?? { name: local });
    }
    return module;
  }

  function resolveBindings(file, name, visited = new Set(), resolution = { bindings: new Set(), hasOpaqueStar: false }) {
    // Track module/name pairs for cycles and binding identities for ambiguous export stars.
    const visit = JSON.stringify([file, name]);
    if (visited.has(visit)) return resolution;
    visited.add(visit);
    const module = modules.get(file);
    const binding = module.exports.get(name);
    if (binding) {
      const { ref, name: original } = binding;
      if (ref?.checkable && original !== null) {
        resolveBindings(ref.target, original, visited, resolution);
      } else {
        const identity = !ref ? ['local', file, original]
          : original === null ? ['remote', file, ref.target, original] : ['remote', ref.target, original];
        resolution.bindings.add(JSON.stringify(identity));
      }
    } else if (name !== 'default') {
      for (const ref of module.stars) {
        if (ref.checkable) resolveBindings(ref.target, name, visited, resolution);
        else resolution.hasOpaqueStar = true;
      }
    }
    return resolution;
  }

  function exportNames(file, names = new Set(), visited = new Set()) {
    if (visited.has(file)) return names;
    const isEntry = visited.size === 0;
    visited.add(file);
    const module = modules.get(file);
    for (const name of module.exports.keys()) {
      if (isEntry || name !== 'default') names.add(name);
    }
    for (const ref of module.stars) {
      if (ref.checkable) exportNames(ref.target, names, visited);
    }
    return names;
  }

  const files = [...pluginModules(pluginsDir)].sort();
  const pending = new Set(files);
  while (pending.size > 0) {
    const batch = [];
    for (const file of pending) {
      batch.push(file);
      if (batch.length === syntaxConcurrency) break;
    }
    const diagnostics = await Promise.all(batch.map(checkSyntax));
    for (const [index, file] of batch.entries()) {
      pending.delete(file);
      const { references } = load(file, diagnostics[index]);
      for (const { ref } of references) {
        if (ref.checkable && !modules.has(ref.target)) pending.add(ref.target);
      }
    }
  }
  for (const { source, references } of modules.values()) {
    for (const { node, ref } of references) {
      if (!ref.checkable || modules.get(ref.target).syntaxError) continue;
      const missing = [...new Set(ref.names)].filter((name) => {
        const { bindings, hasOpaqueStar } = resolveBindings(ref.target, name);
        return bindings.size > 1 || (bindings.size === 0 && !hasOpaqueStar);
      });
      if (missing.length === 0) continue;
      const available = [...exportNames(ref.target)]
        .filter((name) => resolveBindings(ref.target, name).bindings.size === 1).sort();
      for (const name of missing) {
        report(source, node.getStart(source),
          `No unambiguous export ${JSON.stringify(name)} in ${display(ref.target)}. Available exports: ${available.join(', ') || 'none'}`);
      }
    }
  }
  if (errors === 0) console.log(`Checked ${files.length} plugin .mjs files.`);
  return errors === 0 ? 0 : 1;
}

function resolveDirectoryOption(flag, rawValue, baseDir) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    throw new RangeError(`Invalid ${flag} "${rawValue ?? ''}". Expected an existing directory.`);
  }
  const resolved = baseDir ? path.resolve(baseDir, rawValue) : path.resolve(rawValue);
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid ${flag} "${rawValue}". Expected an existing directory.`);
  }
  return resolved;
}

try {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'plugins-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(USAGE);
    process.exitCode = 0;
  } else {
    const root = values.root === undefined
      ? path.resolve(repoRoot)
      : resolveDirectoryOption('--root', values.root);
    const pluginsDir = resolveDirectoryOption('--plugins-dir', values['plugins-dir'] ?? 'plugins', root);
    process.exitCode = await checkModules(root, pluginsDir);
  }
} catch (error) {
  const isCliUsageError = error instanceof RangeError
    || (error instanceof Error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_'));
  console.error(error instanceof Error ? error.message : String(error));
  if (isCliUsageError) console.error(USAGE);
  process.exitCode = isCliUsageError ? 2 : 1;
}
