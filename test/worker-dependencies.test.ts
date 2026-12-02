import { globSync, readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { graphlib } from "@dagrejs/dagre";
import { parseSync, Visitor } from "vite";
import { expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));

function localImportPath(file: string, specifier: string) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolve(dirname(file), specifier);
  }

  if (specifier.startsWith("@/") || specifier.startsWith("#app/")) {
    return resolve(sourceRoot, specifier.slice(specifier.indexOf("/") + 1));
  }
}

function runtimeImports(file: string) {
  const { module, program } = parseSync(file, readFileSync(file, "utf8"));

  const imports = module.staticImports
    .filter(({ entries }) => entries.length === 0 || entries.some(({ isType }) => !isType))
    .map(({ moduleRequest }) => moduleRequest.value);

  for (const { entries } of module.staticExports) {
    for (const { isType, moduleRequest } of entries) {
      if (!isType && moduleRequest) {
        imports.push(moduleRequest.value);
      }
    }
  }

  new Visitor({
    ImportExpression({ source }) {
      if (source.type === "Literal") {
        imports.push(String(source.value));
      }
    },
  }).visit(program);

  return imports;
}

it("keeps Worker and shared modules acyclic, including lazy imports", () => {
  const files = globSync("{worker,shared}/**/*.ts", {
    cwd: sourceRoot,
    exclude: ["**/*.d.ts"],
  });

  const modules = new Map(files.map((file) => [resolve(sourceRoot, file), file]));

  const graph = new graphlib.Graph<never, never, never>();

  for (const [file, name] of modules) {
    for (const specifier of runtimeImports(file)) {
      const target = localImportPath(file, specifier);

      if (!target) {
        continue;
      }

      const extension = extname(target);
      let dependency = modules.get(target);

      if (extension === "") {
        dependency ??= modules.get(`${target}.ts`) ?? modules.get(resolve(target, "index.ts"));
      } else if (extension === ".js") {
        dependency ??= modules.get(`${target.slice(0, -extension.length)}.ts`);
      }

      if (dependency) {
        graph.setEdge(name, dependency);
      }
    }
  }

  expect(graphlib.alg.findCycles(graph)).toEqual([]);
});
