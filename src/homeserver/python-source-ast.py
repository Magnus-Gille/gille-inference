"""Structural checks on llama.cpp converter sources, read with Python's own `ast` (INFER-553).

Called by `python-source-ast.ts` as `python3 -I -S -B`; the source is parsed, never executed. One
JSON request is read from stdin and one JSON answer is written to stdout. Every check is an
allowlist: a source that does not parse, or a form the check does not name, is "not proven".
"""

import ast
import json
import sys

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)

# Access to frames, namespaces and object graphs that can reach a binding without naming it.
REFLECTIVE_ACCESS = frozenset({
    "__dict__", "__globals__", "__builtins__", "builtins", "f_globals", "f_locals", "f_builtins",
    "currentframe", "_getframe", "gc", "ctypes", "get_referents", "get_referrers",
    "attrgetter", "methodcaller",
})
# Refused anywhere in the module that holds the map, as a name or as an attribute.
MAP_REFLECTIVE = REFLECTIVE_ACCESS | {
    "exec", "eval", "getattr", "setattr", "delattr", "globals", "locals", "vars",
    "__getattribute__", "__setattr__", "__delattr__", "modules",
}
# Refused anywhere in a converter module. The builtins count only as bare names (`self.vars` is an
# ordinary attribute); the rest also as attributes.
CONVERTER_BUILTINS = frozenset({"getattr", "setattr", "delattr", "globals", "vars", "exec", "eval"})
CONVERTER_ATTRIBUTES = REFLECTIVE_ACCESS | {"__setattr__", "__delattr__", "_model_classes"}

MAP_READ_METHODS = frozenset({"keys", "values", "items", "get", "copy"})


class Module:
    """A parsed module with parent links."""

    def __init__(self, source):
        self.tree = ast.parse(source)
        self.nodes = [self.tree]
        self.parent = {}  # meaningless for ctx nodes, which ast shares between expressions
        for node in self.nodes:  # grows while iterating: breadth-first, no recursion
            for child in ast.iter_child_nodes(node):
                self.parent[child] = node
                self.nodes.append(child)


def bound_names(node):
    """Names `node` itself binds, deletes or declares, as (name, is_plain_import) pairs."""
    if isinstance(node, ast.Name):
        return [] if isinstance(node.ctx, ast.Load) else [(node.id, False)]
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        out = []
        for alias in node.names:
            bound = alias.asname or alias.name.split(".")[0]
            out.append((bound, alias.asname is None))
        return out
    if isinstance(node, (*FUNCTIONS, ast.ClassDef)):
        return [(node.name, False)]
    if isinstance(node, ast.arg):
        return [(node.arg, False)]
    if isinstance(node, (ast.Global, ast.Nonlocal)):
        return [(name, False) for name in node.names]
    # By type name: Python 3.9 has no Match nodes, 3.11 no type parameters.
    field = {"ExceptHandler": "name", "MatchAs": "name", "MatchStar": "name", "MatchMapping": "rest",
             "TypeVar": "name", "ParamSpec": "name", "TypeVarTuple": "name"}.get(type(node).__name__)
    bound = getattr(node, field) if field else None
    return [(bound, False)] if bound else []


def mentioned(node):
    """Identifiers `node` itself mentions, as (identifier, is_attribute) pairs."""
    if isinstance(node, ast.Name):
        return [(node.id, False)]
    if isinstance(node, ast.Attribute):
        return [(node.attr, True)]
    if type(node).__name__ == "MatchClass":  # `case C(attr=x)` reads the attribute
        return [(attr, True) for attr in node.kwd_attrs]
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        parts = (getattr(node, "module", None) or "").split(".")
        for alias in node.names:
            parts += alias.name.split(".")
        return [(part, False) for part in parts]
    return []


# --- the module map in conversion/__init__.py -------------------------------------------------


def dict_literal_value(module, name, key):
    """The string `name[key]` holds, or None when it is not proven (see python-source-ast.ts)."""
    for node in module.nodes:
        if any(word in MAP_REFLECTIVE for word, _ in mentioned(node)):
            return None
        if isinstance(node, ast.ImportFrom) and any(a.name in ("*", name) for a in node.names):
            return None

    # Exactly one binding of the map: a plain or annotated assignment in the module body.
    assignment = None
    for statement in module.tree.body:
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            target = statement.targets[0]
        elif isinstance(statement, ast.AnnAssign) and statement.value is not None:
            target = statement.target
        else:
            continue
        if isinstance(target, ast.Name) and target.id == name:
            assignment = (statement, target)
            break
    if assignment is None:
        return None
    statement, target = assignment
    for node in module.nodes:
        if node is not target and any(bound == name for bound, _ in bound_names(node)):
            return None

    tracked = {name}
    names, attributes = {}, set()
    for node in module.nodes:
        if isinstance(node, ast.Name):
            names.setdefault(node.id, []).append(node)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            attributes.update(node.names)
        else:
            attributes.update(word for word, is_attribute in mentioned(node) if is_attribute)
    pending = [name]
    while pending:
        current = pending.pop()
        # `X.<alias>` may be the same object (`sys.modules[...].MAP`), and a `global <alias>`
        # moves the alias between scopes: neither is followed.
        if current in attributes:
            return None
        for node in names.get(current, []):
            if node is target:
                continue
            if isinstance(node.ctx, ast.Store):
                # Rebinding an alias leaves the map alone; `alias |= ...` does not.
                if isinstance(module.parent[node], ast.AugAssign):
                    return None
                continue
            if isinstance(node.ctx, ast.Del):
                return None
            if is_map_read(module, node):
                continue
            aliases = alias_targets(module, node)
            if aliases is None:
                return None
            for alias in aliases:
                if alias not in tracked:
                    tracked.add(alias)
                    pending.append(alias)

    if not isinstance(statement.value, ast.Dict):
        return None
    value = None
    for entry_key, entry_value in zip(statement.value.keys, statement.value.values):
        if string_constant(entry_key) is None or string_constant(entry_value) is None:
            return None  # includes `**other`, whose key is None
        if entry_key.value == key:
            value = entry_value.value  # Python keeps the last duplicate
    return value


def string_constant(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def is_map_read(module, node):
    """The use of the map at `node` only reads it, and does not pass the map itself on."""
    parent = module.parent[node]
    outer = module.parent.get(parent)
    if isinstance(parent, ast.Attribute):
        return (parent.attr in MAP_READ_METHODS and isinstance(outer, ast.Call) and outer.func is parent)
    if isinstance(parent, ast.Subscript) and parent.value is node:
        return (isinstance(parent.ctx, ast.Load)
                and not isinstance(outer, (ast.Attribute, ast.Subscript, ast.Call)))
    if isinstance(parent, ast.Compare):
        # `k in MAP`; as an operand of ==, or as the left operand of a further link, the other
        # side's dunder methods would receive the map.
        return parent.comparators[-1] is node and isinstance(parent.ops[-1], (ast.In, ast.NotIn))
    if isinstance(parent, (ast.For, ast.AsyncFor, ast.comprehension)):
        return parent.iter is node
    return False


def alias_targets(module, node):
    """Names bound to the map itself by `a = MAP`, `a = b = MAP` or `a = B if c else MAP`."""
    parent = module.parent[node]
    while isinstance(parent, ast.IfExp) and node is not parent.test:
        node, parent = parent, module.parent[parent]
    if isinstance(parent, ast.Assign):
        targets = parent.targets
    elif isinstance(parent, ast.AnnAssign) and parent.value is node:
        targets = [parent.target]
    else:
        return None
    if not all(isinstance(target, ast.Name) for target in targets):
        return None
    # A class-body name is an attribute of the class (or, in an Enum, a member that wraps it).
    scope = module.parent[parent]
    while not isinstance(scope, (*FUNCTIONS, ast.ClassDef, ast.Module)):
        scope = module.parent[scope]
    return None if isinstance(scope, ast.ClassDef) else [target.id for target in targets]


# --- converter classes in conversion/<module>.py ----------------------------------------------


def executed_nodes(statements):
    """Every node evaluated when `statements` run: all but the bodies of functions they define."""
    stack = list(statements)
    while stack:
        node = stack.pop()
        yield node
        for field, value in ast.iter_fields(node):
            if field == "body" and isinstance(node, FUNCTIONS):
                continue
            if isinstance(value, ast.AST):
                stack.append(value)
            elif isinstance(value, list):
                stack.extend(item for item in value if isinstance(item, ast.AST))


def is_dotted(node, *parts):
    """`node` is exactly the plain chain `a.b.c`."""
    for part in reversed(parts[1:]):
        if not (isinstance(node, ast.Attribute) and node.attr == part):
            return False
        node = node.value
    return isinstance(node, ast.Name) and node.id == parts[0]


def registered_names(decorator):
    """The names in `@ModelBase.register("A", ...)` with only string constants, or None."""
    if not (isinstance(decorator, ast.Call) and is_dotted(decorator.func, "ModelBase", "register")):
        return None
    names = [string_constant(arg) for arg in decorator.args]
    return names if names and not decorator.keywords and None not in names else None


def is_example(decorator):
    return isinstance(decorator, ast.Call) and is_dotted(decorator.func, "ModelBase", "example")


def has_known_decorators(cls):
    return all(registered_names(d) is not None or is_example(d) for d in cls.decorator_list)


def base_names(cls):
    """Plain base-class names, or None for a dotted or computed base or any keyword (metaclass)."""
    if cls.keywords or not all(isinstance(base, ast.Name) for base in cls.bases):
        return None
    return [base.id for base in cls.bases]


def module_is_modelled(module, *fixed_names):
    """No reflective access, no write to any `.model_arch`, no rebinding of `fixed_names`."""
    for node in module.nodes:
        for word, is_attribute in mentioned(node):
            if word in CONVERTER_ATTRIBUTES or (word in CONVERTER_BUILTINS and not is_attribute):
                return False
        if isinstance(node, ast.Attribute) and node.attr == "model_arch" and not isinstance(node.ctx, ast.Load):
            return False
        if isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names):
            return False
        if any(bound in fixed_names and not plain for bound, plain in bound_names(node)):
            return False
    return not any(isinstance(node, ast.Name) and node.id == "locals"
                   for node in executed_nodes(module.tree.body))


def class_arch_state(cls, arch):
    """How the class body binds `model_arch`.

    "exact": one direct `model_arch = gguf.MODEL_ARCH.<arch>`; "untouched": no binding at all;
    "invalid": anything else, including a binding in a compound statement, which runs when the
    class is created.
    """
    direct = []
    for statement in cls.body:
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            direct.append((statement.targets[0], statement.value))
        elif isinstance(statement, ast.AnnAssign):
            direct.append((statement.target, statement.value))
    values = {}
    for target, value in direct:
        if isinstance(target, ast.Name) and target.id == "model_arch":
            values[target] = value
    # An assignment expression can hide in a default, annotation or decorator evaluated in this scope.
    if any(isinstance(node, ast.NamedExpr) and node.target.id == "model_arch"
           for node in executed_nodes(cls.body)):
        return "invalid"
    count = 0
    stack = list(cls.body)
    while stack:
        node = stack.pop()
        if node in values:
            if values[node] is not None:  # `model_arch: T` alone binds nothing
                count += 1
                if not is_dotted(values[node], "gguf", "MODEL_ARCH", arch):
                    return "invalid"
            continue
        if any(bound == "model_arch" for bound, _ in bound_names(node)):
            return "invalid"
        # Nested scopes bind their own names, and only assignment expressions bind from inside one.
        if not isinstance(node, (*FUNCTIONS, ast.ClassDef, ast.Lambda, ast.comprehension)):
            stack.extend(ast.iter_child_nodes(node))
    if count > 1:
        return "invalid"
    return "exact" if count == 1 else "untouched"


def module_classes(module, name=None):
    return [s for s in module.tree.body if isinstance(s, ast.ClassDef) and name in (None, s.name)]


def class_emits(module, class_name, arch):
    if not module_is_modelled(module, "ModelBase"):
        return False
    classes = module_classes(module, class_name)
    if not classes:
        return False
    # The class may be named at import time only as itself or as a base of another module class, so
    # no import-time code can alias, wrap or replace it.
    as_base = {base for cls in module_classes(module) for base in cls.bases}
    for node in executed_nodes(module.tree.body):
        if ("model_arch", True) in mentioned(node):
            return False
        if isinstance(node, ast.Name) and node.id == class_name and node not in as_base:
            return False
    for node in module.nodes:
        if node not in classes and any(bound == class_name for bound, _ in bound_names(node)):
            return False
    return all(base_names(cls) is not None and has_known_decorators(cls)
               and class_arch_state(cls, arch) == "exact" for cls in classes)


def class_registers(module, architecture, class_name):
    if not module_is_modelled(module, "ModelBase", "MmprojModel"):
        return False
    classes = module_classes(module)
    # Every `.register` in the module is a decorator this check understands.
    understood = {d.func for cls in classes for d in cls.decorator_list if registered_names(d) is not None}
    if any(("register", True) in mentioned(node) and node not in understood for node in module.nodes):
        return False

    bindings = {}
    for node in module.nodes:
        for bound, _ in bound_names(node):
            bindings[bound] = bindings.get(bound, 0) + 1
    by_name = {cls.name: cls for cls in classes}

    def is_projector(name):
        """`name` is a module class whose every ancestor chain ends in the imported MmprojModel."""
        pending, seen = [name], set()
        while pending:
            current = pending.pop()
            if current == "MmprojModel" or current in seen:
                continue
            seen.add(current)
            cls = by_name.get(current)
            if cls is None or bindings[current] != 1 or not base_names(cls):
                return False
            if class_arch_state(cls, "MMPROJ") == "invalid":
                return False
            pending.extend(base_names(cls))
        return True

    found = False
    for cls in classes:
        registers = any(architecture in (registered_names(d) or []) for d in cls.decorator_list)
        if cls.name == class_name:
            if not registers or not has_known_decorators(cls):
                return False
            found = True
        elif registers and not (has_known_decorators(cls) and is_projector(cls.name)):
            return False
    return found


CHECKS = {
    "dictLiteralValue": dict_literal_value,
    "classEmits": class_emits,
    "classRegisters": class_registers,
}


def main():
    request = json.load(sys.stdin)
    try:
        module = Module(request["source"])
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        answer = None  # not parseable by this interpreter: not proven
    else:
        answer = CHECKS[request["check"]](module, *request["args"])
    json.dump({"answer": answer}, sys.stdout)


if __name__ == "__main__":
    main()
