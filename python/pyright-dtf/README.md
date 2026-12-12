# pyright-dtf

Pyright with declarative type functions (DTF) support, installable with pip.

This package bundles the CLI build from the
[pyright-dtf](https://github.com/yinbailiang/pyright-dtf) fork, so it does not
need npm or an upstream package download at install time. A Node.js runtime
(>= 18) must be available on `PATH`; set `PYRIGHT_DTF_NODE` to use a specific
executable.

```console
pip install pyright-dtf
pyright-dtf --version
pyright-dtf path/to/project
```

The language server is available as `pyright-dtf-langserver`.

## Building the wheel

The bundled CLI is generated from the TypeScript sources, not checked in:

```console
bash python/pyright-dtf/build_bundle.sh
cd python/pyright-dtf
uv build
```

`build_bundle.sh` packs `packages/pyright` (production build) and copies the
result into `src/pyright_dtf/_cli`.
