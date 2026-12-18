import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = new URL("../src/", import.meta.url)
const files = readdirSync(root, { recursive: true })
  .filter(name => name.endsWith(".ts") && !name.endsWith(".d.ts"))
  .map(name => name.replaceAll("\\", "/"))
  .sort()

function measure(files) {
  let physical = 0, code = 0, blank = 0
  for (const name of files) {
    const path = fileURLToPath(new URL(name, root))
    const source = readFileSync(path, "utf8")
    const lines = source.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    physical += lines.length
    blank += lines.filter(line => !line.trim()).length
    // Walk parsed tokens to avoid treating // in strings or regexes as comments.
    const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
    const active = new Set()
    function visit(node) {
      if (ts.isToken(node)) {
        if (node.kind === ts.SyntaxKind.EndOfFileToken) return
        const first = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line
        const last = tree.getLineAndCharacterOfPosition(Math.max(0, node.end - 1)).line
        for (let i = first; i <= last; i++) if (lines[i]?.trim()) active.add(i)
      } else {
        for (const child of node.getChildren(tree)) visit(child)
      }
    }
    visit(tree)
    code += active.size
  }
  return { files: files.length, physical, code, commentsOnly: physical - code - blank, blank }
}

const runtime = measure(files.filter(file => !file.startsWith("__tests__/")))
const tests = measure(files.filter(file => file.startsWith("__tests__/")))
const total = Object.fromEntries(Object.keys(runtime).map(key => [key, runtime[key] + tests[key]]))
console.table({ runtime, tests, total })
console.log(files.filter(file => file.endsWith(".test.ts")).length, "test files. Run npm test for the case count.")
