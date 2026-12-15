import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import typescript from "typescript";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeRequire = createRequire(import.meta.url);

function resolveTsFile(fromDir, specifier) {
  const base = specifier.startsWith("@/")
    ? resolve(repositoryRoot, "src", specifier.slice(2))
    : resolve(fromDir, specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), resolve(base, "index.tsx")]) {
    if (existsSync(candidate) && !candidate.endsWith("/")) {
      return candidate;
    }
  }
  return null;
}

/**
 * Loads a TypeScript module with isolated dependency mocks while recursively transpiling
 * unmocked `@/` and relative `.ts`/`.tsx` imports.
 */
export function loadTsModule(targetPath, mocks = {}, baseDir = repositoryRoot) {
  const cache = new Map();
  const entryPath = resolveTsFile(baseDir, targetPath) ?? resolve(baseDir, targetPath);
  const entryDir = dirname(entryPath);
  const resolvedMocks = new Map();
  const bareMocks = new Map();
  for (const [key, value] of Object.entries(mocks)) {
    if (key.startsWith("@/") || key.startsWith(".")) {
      const resolvedKey = resolveTsFile(entryDir, key);
      if (resolvedKey) {
        resolvedMocks.set(resolvedKey, value);
      } else {
        bareMocks.set(key, value);
      }
    } else {
      bareMocks.set(key, value);
    }
  }

  function loadFile(filePath) {
    if (cache.has(filePath)) return cache.get(filePath).exports;
    const { outputText } = typescript.transpileModule(readFileSync(filePath, "utf8"), {
      compilerOptions: {
        module: typescript.ModuleKind.CommonJS,
        target: typescript.ScriptTarget.ES2022,
        esModuleInterop: true,
        jsx: typescript.JsxEmit.ReactJSX
      }
    });
    const compiled = { exports: {} };
    cache.set(filePath, compiled);
    const currentDir = dirname(filePath);
    const localRequire = (specifier) => {
      if (bareMocks.has(specifier)) return bareMocks.get(specifier);
      if (specifier.startsWith("@/") || specifier.startsWith(".")) {
        const resolved = resolveTsFile(currentDir, specifier);
        if (resolved) {
          if (resolvedMocks.has(resolved)) return resolvedMocks.get(resolved);
          return loadFile(resolved);
        }
      }
      return nativeRequire(specifier);
    };
    new Function("require", "module", "exports", outputText)(localRequire, compiled, compiled.exports);
    return compiled.exports;
  }

  return loadFile(entryPath);
}
