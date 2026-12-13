## Installation

### Language Server

#### VS Code
This fork publishes its own extension build with each release. Install the
`pyright-dtf.vsix` asset from the
[latest DTF release](https://github.com/yinbailiang/pyright-dtf/releases):

```bash
code --install-extension pyright-dtf.vsix
```

Pylance does not support declarative type functions, so use the DTF extension
build when checking code that uses them.

#### Vim
Vim/neovim users can install [coc-pyright](https://github.com/fannheyward/coc-pyright), the Pyright extension for coc.nvim.

Alternatively, [ALE](https://github.com/dense-analysis/ale) will automatically check your code with Pyright if added to the linters list.

#### Sublime Text
Sublime text users can install the [LSP-pyright](https://github.com/sublimelsp/LSP-pyright) plugin from [package control](https://packagecontrol.io/packages/LSP-pyright).

#### Emacs
Emacs users can install [eglot](https://github.com/joaotavora/eglot) or [lsp-mode](https://github.com/emacs-lsp/lsp-mode) with [lsp-pyright](https://github.com/emacs-lsp/lsp-pyright).

#### PyCharm
PyCharm users can enable native Pyright support in the settings.
For more information, refer to [PyCharm documentation](https://www.jetbrains.com/help/pycharm/lsp-tools.html#pyright).

### Command-line

#### Python Package
The pip wrapper for this fork is published from the
[pyright-dtf-python repository](https://github.com/yinbailiang/pyright-dtf-python).
The wheel bundles the matching `pyright-dtf` CLI. Like upstream pyright, it uses
an existing Node.js runtime when available and otherwise installs a private Node
with `nodeenv` on first run.

`pip install pyright-dtf`

Once installed, you can run the tool from the command line as follows:
`pyright-dtf <options>`


#### NPM Package
There is no npm registry publication for this fork. Install the CLI from the
GitHub release tarball instead; a recent version of node is required (see
[nodejs.org](https://nodejs.org)).

```bash
npm install -g ./pyright-dtf-cli-<version>.tgz
```

Then run `pyright-dtf <options>`.

To update to the latest version:
`sudo npm update -g pyright`

