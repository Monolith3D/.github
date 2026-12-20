"""Parse source supplied as data. Never load modules from the inspected tree."""
import ast
import hashlib
import json
import sys


def inspect(text):
    out = {'names': [], 'functions': [], 'imports': [], 'strings': [], 'lists': []}
    try:
        tree = ast.parse(text)
    except SyntaxError as exc:
        return {**out, 'error': f'{exc.msg} on line {exc.lineno}'}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out['names'].append([node.name, node.lineno])
            body = node.body
            if ast.get_docstring(node, clean=False) is not None:
                body = body[1:]
            if len(body) >= 3 and sum(1 for stmt in body for _ in ast.walk(stmt)) >= 48:
                code = ast.dump(ast.Module(body=body, type_ignores=[]))
                out['functions'].append([hashlib.sha256(code.encode()).hexdigest(), node.name, node.lineno])
        if isinstance(node, ast.ImportFrom):
            out['imports'].append([('.' * node.level) + (node.module or ''), node.lineno])
        if isinstance(node, ast.Import):
            out['imports'].extend([alias.name, node.lineno] for alias in node.names)
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and len(node.value) < 160:
            out['strings'].append([node.value, node.lineno])
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            values = [x.value for x in node.elts if isinstance(x, ast.Constant) and isinstance(x.value, str)]
            if len(values) >= 2:
                out['lists'].append([values, node.lineno])
    return out


if __name__ == '__main__':
    json.dump([inspect(s) for s in json.load(sys.stdin)], sys.stdout)
