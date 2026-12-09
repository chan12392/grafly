import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { extractFile, nativeReady } from "../dist/graph/extract.js";

const require = createRequire(import.meta.url);

test("named node classes answer .type without the native getter", { skip: !nativeReady("python") }, () => {
    const { SyntaxNode } = require("tree-sitter");
    const native = Object.getOwnPropertyDescriptor(SyntaxNode.prototype, "type").get;
    const grammar = require("tree-sitter-python");
    const cls = grammar.nodeSubclasses.find(c => c && c.name === "FunctionDefinitionNode");
    assert.equal(Object.getOwnPropertyDescriptor(cls.prototype, "type")?.value, "function_definition");

    const Parser = require("tree-sitter");
    const parser = new Parser();
    parser.setLanguage(grammar);
    const tree = parser.parse("class A:\n    def f(self, x):\n        return [y for y in x if y]\n");
    const stack = [tree.rootNode];
    let seen = 0;
    while (stack.length) {
        const node = stack.pop();
        assert.equal(node.type, native.call(node));
        seen++;
        stack.push(...node.children);
    }
    assert.ok(seen > 20);
    const out = extractFile("a.py", "def f(x):\n    return g(x)\n", "python");
    assert.ok(out.nodes.some(n => n.label === "f" || String(n.id).endsWith("f")));
});

test("named node classes reuse their child list across walks", { skip: !nativeReady("python") }, () => {
    const Parser = require("tree-sitter");
    const parser = new Parser();
    parser.setLanguage(require("tree-sitter-python"));
    const root = parser.parse("def f(x):\n    return g(x)\n").rootNode;
    const fn = root.namedChildren[0];
    assert.equal(fn.type, "function_definition");
    assert.equal(fn.namedChildren, fn.namedChildren);
    assert.deepEqual(fn.namedChildren.map(c => c.type), ["identifier", "parameters", "block"]);
});
